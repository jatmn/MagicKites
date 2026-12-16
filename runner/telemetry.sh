#!/bin/sh
# Runner telemetry: every ten seconds, report what only the container knows
# to the manager. It sends numbers, job IDs and executable names only, never
# environment variables, command lines or file paths. A failing or killed
# reporter never affects the agent or a job: a report the manager doesn't
# take is dropped, except finished-job records, which are kept until the
# manager accepts or refuses them.
#
# The hooks and bootstrap supervisor keep one file per job under jobs/,
# named by job ID, and the current job's ID in `current`. A finished job's
# file gains a `finished=` line and wakes the reporter, so back-to-back and
# last jobs aren't missed.
#
# Environment: BK_BUNNY_TELEMETRY_URL, BK_BUNNY_TELEMETRY_TOKEN and Bunny's
# BUNNYNET_MC_PODID. The rest are test seams with image defaults.
set -u

unset token next
url=${BK_BUNNY_TELEMETRY_URL-}
token=${BK_BUNNY_TELEMETRY_TOKEN-}
pod=${BUNNYNET_MC_PODID-}
manager=
if [ "${1-}" = --supervisor ]; then
    manager=${MAGICKITES_MANAGER_URL-}
    case $manager in https://?*) ;; *) exit 0 ;; esac
    app=${BUNNYNET_MC_APPID-}
    runner=${MAGICKITES_RUNNER_ID-}
    IFS= read -r token || exit 0
    exec 0</dev/null
    case $app in ''|*[!A-Za-z0-9._-]*) exit 0 ;; esac
    case $runner in ''|*[!A-Za-z0-9._-]*) exit 0 ;; esac
    case $token in *[!A-Za-z0-9_-]*) exit 0 ;; esac
    url=$manager/v1/runner/telemetry
    renew_at=0
fi
state=${BK_BUNNY_TELEMETRY_STATE:-/var/lib/buildkite-agent/telemetry}
limit_file=${BK_BUNNY_TELEMETRY_LIMIT_FILE:-$state/supervisor.state}
cleanup_file=${BK_BUNNY_CLEANUP_STATE:-$state/cleanup.state}
limit_enforcement=${BK_BUNNY_LIMIT_ENFORCEMENT-}
cgroup=${BK_BUNNY_TELEMETRY_CGROUP:-/sys/fs/cgroup}
job_cpu_cgroup=${BK_BUNNY_JOB_CPU_CGROUP:-$cgroup}
proc=${BK_BUNNY_TELEMETRY_PROC:-/proc}
builds=${BK_BUNNY_TELEMETRY_BUILDS:-/var/lib/buildkite-agent/builds}
interval=${BK_BUNNY_TELEMETRY_INTERVAL:-10}
# Stop after this many rounds; 0 runs until the container stops.
rounds=${BK_BUNNY_TELEMETRY_ROUNDS:-0}

[ -n "$pod" ] || exit 0
if [ "${1-}" != --managed ]; then
    [ -n "$url" ] && [ -n "$token" ] || exit 0
fi
case $pod in *[!A-Za-z0-9._-]*) exit 0 ;; esac
umask 077
mkdir -p "$state/jobs" || exit 0
trap 'exit 0' TERM INT
# A finished job wakes the reporter early; the signal only ends the wait.
trap ':' USR1
printf '%s\n' "$$" > "$state/reporter.pid"

# Keep the supervisor credential out of the job's state directory, curl argv and child environments.
supervisor_post() {
    printf 'header = "Authorization: Bearer %s"\nheader = "X-MagicKites-Runner-Id: %s"\nheader = "X-MagicKites-App-Id: %s"\n' \
        "$token" "$runner" "$app" | curl -q --silent --proto '=https' --config - --max-time 3 --connect-timeout 2 \
            --header 'Content-Type: application/json' "$@" 2>/dev/null
}

if [ -z "$manager" ] && [ "${1-}" != --managed ]; then
    config=$state/curl.conf
    printf 'header = "Authorization: Bearer %s"\nheader = "Content-Type: application/json"\n' "$token" > "$config" || exit 0
    unset BK_BUNNY_TELEMETRY_TOKEN token
else
    # The job hooks use this file as the telemetry-enabled marker. No supervisor secret goes here.
    : > "$state/curl.conf" || exit 0
fi

# Set _ret to a whole number as JSON: digits only, at most 15 of them, no leading zeros, or null.
whole_val() {
    case $1 in
        ''|*[!0-9]*|????????????????*) _ret=null ;;
        *)
            _w=${1#"${1%%[!0]*}"}
            _ret=${_w:-0}
            ;;
    esac
}

# Set _ret to a whole number from a file, or null.
number_val() {
    _n=
    if [ -f "$1" ] && { IFS= read -r _n < "$1" 2>/dev/null || [ -n "$_n" ]; }; then
        whole_val "$_n"
    else
        _ret=null
    fi
}

# Set _ret to the number after a key in "key value" lines, such as cgroup v2 stat files.
field_val() {
    _ret=null
    [ -f "$1" ] || return 0
    while read -r _fname _frest || [ -n "$_fname" ]; do
        if [ "$_fname" = "$2" ]; then
            whole_val "$_frest"
            return 0
        fi
    done < "$1"
}

# Read usage_usec and throttled_usec from a cgroup v2 cpu.stat file in a single pass.
read_cpu_stat() {
    cpu=null
    pod_throttled=null
    [ -f "$1" ] || return 0
    while read -r _cname _crest || [ -n "$_cname" ]; do
        case $_cname in
            usage_usec) whole_val "$_crest"; cpu=$_ret ;;
            throttled_usec) whole_val "$_crest"; pod_throttled=$_ret ;;
        esac
        [ "$cpu" != null ] && [ "$pod_throttled" != null ] && break
    done < "$1"
}

# Read post-job cleanup state (written by bunny-cleanup-job) in a single pass.
read_cleanup_state() {
    cleanup_outcome=
    post_cleanup_bytes=null
    ephemeral_used_bytes=null
    [ -f "$1" ] && [ -r "$1" ] || return 0
    while IFS='=' read -r _ck _cv || [ -n "$_ck" ]; do
        case $_ck in
            outcome)
                case $_cv in ok|failed) cleanup_outcome=$_cv ;; esac
                ;;
            post_cleanup_bytes) whole_val "$_cv"; post_cleanup_bytes=$_ret ;;
            ephemeral_used_bytes) whole_val "$_cv"; ephemeral_used_bytes=$_ret ;;
        esac
    done < "$1" 2>/dev/null
}

# Read per-job supervisor state (written by bunny-limit-job) in a single pass.
read_supervisor_state() {
    sup_enforcement=
    sup_job_id=
    sup_active=0
    sup_rss=null
    sup_peak=null
    sup_oom=null
    sup_cpu_usec=null
    sup_throttled_usec=null
    [ -f "$1" ] && [ -r "$1" ] || return 0
    while IFS='=' read -r _sname _sval || [ -n "$_sname" ]; do
        case $_sname in
            enforcement) sup_enforcement=$_sval ;;
            job_id) sup_job_id=$_sval ;;
            active) sup_active=$_sval ;;
            rss_bytes) whole_val "$_sval"; sup_rss=$_ret ;;
            peak_rss_bytes) whole_val "$_sval"; sup_peak=$_ret ;;
            oom_kills) whole_val "$_sval"; sup_oom=$_ret ;;
            cpu_usec) whole_val "$_sval"; sup_cpu_usec=$_ret ;;
            throttled_usec) whole_val "$_sval"; sup_throttled_usec=$_ret ;;
        esac
    done < "$1" 2>/dev/null
}

# Set _ret to a key's value in a job file, or empty when missing.
job_value_val() {
    _ret=
    [ -f "$1" ] || return 0
    while IFS='=' read -r _jname _jrest || [ -n "$_jname" ]; do
        if [ "$_jname" = "$2" ]; then
            _ret=$_jrest
            return 0
        fi
    done < "$1"
}

# Set _ret to $1 minus $2 for JSON numbers, or null when either is null.
difference_val() {
    if [ "$1" = null ] || [ "$2" = null ]; then _ret=null; else _ret=$(($1 - $2)); fi
}

# Set _ret to a non-negative difference, or null: counters that went backwards mean nothing.
increase_val() {
    difference_val "$1" "$2"
    case $_ret in null|-*) _ret=null ;; esac
}

# Set _ret to microseconds formatted as seconds with three decimals, or null.
seconds_val() {
    case $1 in
        null|-*) _ret=null ;;
        *)
            _ms=$((($1 / 1000) % 1000))
            if [ "$_ms" -lt 10 ]; then _ms="00$_ms"
            elif [ "$_ms" -lt 100 ]; then _ms="0$_ms"
            fi
            _ret="$(($1 / 1000000)).$_ms"
            ;;
    esac
}

# Set _ret to the builds directory's size; bounded in time, since a big tree is slow to walk.
builds_bytes_val() {
    _kb=$(timeout 5 du -sk "$builds" 2>/dev/null) || _kb=
    _kb=${_kb%%	*}
    _kb=${_kb%% *}
    whole_val "$_kb"
    case $_ret in null) ;; *) _ret=$((_ret * 1024)) ;; esac
}

# Set _ret to a JSON array of executables still running while no job is: up to ten unique names, safe characters only.
leftovers_val() {
    _lseen='|'
    _llist=
    _lcount=0
    for _lcomm in "$proc"/[0-9]*/comm; do
        _lname=
        [ -r "$_lcomm" ] || continue
        IFS= read -r _lname < "$_lcomm" 2>/dev/null || [ -n "$_lname" ] || continue
        case $_lname in
            # The agent, shells and the reporter's own tools aren't leftovers.
            buildkite-agent|bash|sh|dash|sleep|cat|du|curl|sort|head|tail|tr|sed|timeout|tini|dumb-init|bunny-*) continue ;;
            *[!A-Za-z0-9._+-]*|'') continue ;;
        esac
        case $_lseen in *"|$_lname|"*) continue ;; esac
        _lseen="$_lseen$_lname|"
        _llist="$_llist${_llist:+,}\"$_lname\""
        _lcount=$((_lcount + 1))
        [ "$_lcount" -ge 10 ] && break
    done
    _ret="[$_llist]"
}

uuid_pattern='[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'

# True while a job other than the tracked one has started: running now, or finished and still
# waiting in its file.
newer_job() {
    now_current=
    if [ -r "$state/current" ]; then
        IFS= read -r now_current < "$state/current" 2>/dev/null || [ -n "$now_current" ] || now_current=
    fi
    # shellcheck disable=SC2254 # the pattern is a glob on purpose
    case $now_current in $uuid_pattern) [ "$now_current" != "$tracked" ] && return 0 ;; esac
    for candidate in "$state/jobs"/*; do
        name=${candidate##*/}
        # shellcheck disable=SC2254
        case $name in $uuid_pattern) [ -f "$candidate" ] && [ "$name" != "$tracked" ] && return 0 ;; esac
    done
    return 1
}

# The job whose counters are being followed, and their values when it was first seen.
tracked=
tracked_quota=
base_cpu=null base_oom=null base_throttled=null base_builds=null
peak=null
size=null
builds_dirty=1
pod_sup_oom=0
pod_sup_throttled_usec=0
counted_sup_job=
round=0
: >> "$state/finished"
while :; do
    round=$((round + 1))
    number_val "$cgroup/memory.current"; memory=$_ret
    field_val "$cgroup/memory.events" oom_kill; oom=$_ret
    read_cpu_stat "$cgroup/cpu.stat"
    read_supervisor_state "$limit_file"
    read_cleanup_state "$cleanup_file"
    enforcement=$limit_enforcement
    [ -z "$enforcement" ] && [ -n "$sup_enforcement" ] && enforcement=$sup_enforcement
    case $enforcement in cgroup-v2|supervisor|none) ;; *) enforcement= ;; esac
    if [ "$memory" = null ] && [ "$sup_active" = 1 ] && [ "$sup_rss" != null ]; then
        memory=$sup_rss
    fi
    quota_throttled=$pod_throttled
    sample_throttled=$pod_throttled
    if [ "$job_cpu_cgroup" != "$cgroup" ]; then
        field_val "$job_cpu_cgroup/cpu.stat" throttled_usec; quota_throttled=$_ret
        # A prepared quota applies only after the job reports attachment.
        _jcg=
        if [ -r "$state/job-cpu-cgroup" ]; then
            IFS= read -r _jcg < "$state/job-cpu-cgroup" 2>/dev/null || [ -n "$_jcg" ] || _jcg=
        fi
        if [ "$_jcg" = "$job_cpu_cgroup" ]; then
            sample_throttled=$quota_throttled
        fi
    fi
    throttled=$pod_throttled
    [ "$tracked_quota" = 1 ] && throttled=$quota_throttled
    pressure=null
    if [ -f "$cgroup/memory.pressure" ]; then
        while read -r _pkind _pavg _ || [ -n "$_pkind" ]; do
            if [ "$_pkind" = some ]; then
                pressure=${_pavg#avg10=}
                break
            fi
        done < "$cgroup/memory.pressure"
    fi
    case $pressure in [0-9]*.[0-9]*) case $pressure in *[!0-9.]*|*.*.*) pressure=null ;; esac ;; *) pressure=null ;; esac
    current=
    if [ -r "$state/current" ]; then
        IFS= read -r current < "$state/current" 2>/dev/null || [ -n "$current" ] || current=
    fi
    # shellcheck disable=SC2254 # the pattern is a glob on purpose
    case $current in $uuid_pattern) ;; *) current= ;; esac
    # This round's numbers belong to the tracked job only while no newer job has started, including one
    # that started and finished since the last round and so left only its job file.
    quiet=1
    newer_job && quiet=
    # Directory sizes are read once a minute while active, on first sample, and after any job activity
    # (including a short job that started and finished between samples); skip repeated du walks when idle.
    if [ -n "$tracked" ] || [ -n "$current" ] || [ -z "$quiet" ]; then builds_dirty=1; fi
    if [ $((round % 6)) -eq 1 ] && [ "$builds_dirty" = 1 ]; then
        builds_bytes_val; size=$_ret
        if [ -z "$tracked" ] && [ -z "$current" ] && [ -n "$quiet" ]; then builds_dirty=0; fi
    fi
    if [ -n "$tracked" ] && [ -n "$quiet" ] && [ "$memory" != null ] && { [ "$peak" = null ] || [ "$memory" -gt "$peak" ]; }; then
        peak=$memory
    fi
    if [ -n "$tracked" ] && [ -n "$quiet" ] && [ "$sup_job_id" = "$tracked" ] && [ "$sup_peak" != null ] && { [ "$peak" = null ] || [ "$sup_peak" -gt "$peak" ]; }; then
        peak=$sup_peak
    fi

    # Every finished job becomes one record, before a newer job takes over the counters. A job never
    # seen running gets no measurements unless the in-container supervisor captured them.
    for file in "$state/jobs"/*; do
        [ -f "$file" ] || continue
        id=${file##*/}
        # Published job files only: a hook's temporary file is the hook's to rename.
        # shellcheck disable=SC2254
        case $id in $uuid_pattern) ;; *) continue ;; esac
        job_value_val "$file" finished; whole_val "$_ret"; finished=$_ret
        [ "$finished" = null ] && continue
        job_value_val "$file" started; whole_val "$_ret"; started=$_ret
        job_value_val "$file" checkout-end; whole_val "$_ret"; _cend=$_ret
        job_value_val "$file" checkout-start; whole_val "$_ret"; _cstart=$_ret
        increase_val "$_cend" "$_cstart"; checkout=$_ret
        job_value_val "$file" artifact-end; whole_val "$_ret"; _aend=$_ret
        job_value_val "$file" artifact-start; whole_val "$_ret"; _astart=$_ret
        increase_val "$_aend" "$_astart"; artifact=$_ret
        # The job cgroup's own OOM counter is available even between samples.
        job_value_val "$file" job-oom-end; whole_val "$_ret"; _oend=$_ret
        job_value_val "$file" job-oom-start; whole_val "$_ret"; _ostart=$_ret
        increase_val "$_oend" "$_ostart"; job_oom=$_ret
        # Supervisor-captured stats (available even without cgroup v2 or between samples).
        job_value_val "$file" supervisor-peak-bytes; whole_val "$_ret"; _sup_peak=$_ret
        job_value_val "$file" supervisor-oom-kills; whole_val "$_ret"; _sup_oom=$_ret
        job_value_val "$file" supervisor-cpu-usec; whole_val "$_ret"; _sup_cpu=$_ret
        job_value_val "$file" supervisor-throttled-usec; whole_val "$_ret"; _sup_thr=$_ret
        if [ "$_sup_oom" != null ]; then
            pod_sup_oom=$((pod_sup_oom + _sup_oom))
            counted_sup_job=$id
        fi
        if [ "$_sup_thr" != null ]; then
            pod_sup_throttled_usec=$((pod_sup_throttled_usec + _sup_thr))
            counted_sup_job=$id
        fi
        if [ "$job_oom" = null ] && [ "$_sup_oom" != null ]; then
            job_oom=$_sup_oom
        fi
        if [ "$id" = "$tracked" ]; then
            # The counters the finish hook read as the job ended; without them, this round's, unless a
            # newer job has run since. The builds directory is measured only while no newer job has.
            job_value_val "$file" cpu-usec; whole_val "$_ret"; end_cpu=$_ret
            job_value_val "$file" oom-kill; whole_val "$_ret"; end_oom=$_ret
            job_value_val "$file" throttled-usec; whole_val "$_ret"; end_throttled=$_ret
            growth=null
            if [ -n "$quiet" ]; then
                [ "$end_cpu" = null ] && end_cpu=$cpu
                [ "$end_oom" = null ] && end_oom=$oom
                [ "$end_throttled" = null ] && end_throttled=$throttled
                builds_bytes_val; size=$_ret
                difference_val "$size" "$base_builds"; growth=$_ret
                # The walk can take seconds; a job that started meanwhile may have written to the tree.
                newer_job && growth=null
            fi
            if [ "$job_oom" = null ]; then
                increase_val "$end_oom" "$base_oom"; job_oom=$_ret
            fi
            increase_val "$end_cpu" "$base_cpu"; seconds_val "$_ret"; _cpu_s=$_ret
            increase_val "$end_throttled" "$base_throttled"; seconds_val "$_ret"; _thr_s=$_ret
            if [ "$_sup_peak" != null ] && { [ "$peak" = null ] || [ "$_sup_peak" -gt "$peak" ]; }; then
                peak=$_sup_peak
            fi
            if [ "$_cpu_s" = null ] && [ "$_sup_cpu" != null ]; then
                seconds_val "$_sup_cpu"; _cpu_s=$_ret
            fi
            if [ "$_thr_s" = null ] && [ "$_sup_thr" != null ]; then
                seconds_val "$_sup_thr"; _thr_s=$_ret
            fi
            measured="\"peakMemoryBytes\":$peak,\"cpuSeconds\":$_cpu_s,\"diskGrowthBytes\":$growth,\"throttledSeconds\":$_thr_s"
            tracked=
        else
            seconds_val "$_sup_cpu"; _u_cpu_s=$_ret
            seconds_val "$_sup_thr"; _u_thr_s=$_ret
            measured="\"peakMemoryBytes\":$_sup_peak,\"cpuSeconds\":$_u_cpu_s,\"diskGrowthBytes\":null,\"throttledSeconds\":$_u_thr_s"
        fi
        if [ "$started" != null ] && [ "$finished" -ge "$started" ]; then
            printf '{"id":"%s","startedAt":%s,"finishedAt":%s,%s,"oomKills":%s,"checkoutSeconds":%s,"artifactSeconds":%s}\n' \
                "$id" "$started" "$finished" "$measured" "$job_oom" "$checkout" "$artifact" >> "$state/finished"
        fi
        rm -f "$file"
    done
    if [ -n "$current" ] && [ "$current" != "$tracked" ] && [ -f "$state/jobs/$current" ]; then
        # A job seen for the first time: follow its counters from here.
        tracked=$current
        job_value_val "$state/jobs/$tracked" job-cpu-quota; tracked_quota=$_ret
        base_cpu=$cpu base_oom=$oom base_throttled=$pod_throttled peak=$memory
        if [ "$sup_job_id" = "$tracked" ] && [ "$sup_peak" != null ] && { [ "$peak" = null ] || [ "$sup_peak" -gt "$peak" ]; }; then
            peak=$sup_peak
        fi
        [ "$tracked_quota" = 1 ] && base_throttled=$quota_throttled
        builds_bytes_val; size=$_ret
        base_builds=$size
    fi

    # Keep at most 100 unsent records. Each report carries the oldest three, and only those are dropped
    # once taken, so an outage longer than three jobs still sends every record.
    sent=0
    finished_records=
    if [ -s "$state/finished" ]; then
        tail -n 100 "$state/finished" > "$state/finished.tmp" && mv "$state/finished.tmp" "$state/finished"
        head -n 3 "$state/finished" > "$state/batch"
        sent=$(wc -l < "$state/batch" | tr -d ' ')
        finished_records=$(tr '\n' ',' < "$state/batch" | sed 's/,$//')
    fi

    job=null
    if [ -n "$tracked" ]; then
        increase_val "$cpu" "$base_cpu"; seconds_val "$_ret"; _job_cpu_s=$_ret
        if [ "$_job_cpu_s" = null ] && [ "$sup_job_id" = "$tracked" ] && [ "$sup_cpu_usec" != null ]; then
            seconds_val "$sup_cpu_usec"; _job_cpu_s=$_ret
        fi
        job="{\"id\":\"$tracked\",\"peakMemoryBytes\":$peak,\"cpuSeconds\":$_job_cpu_s}"
    fi
    left='[]'
    if [ -z "$current" ]; then
        leftovers_val; left=$_ret
    fi
    sample_oom=$oom
    if [ "$sample_oom" = null ] && [ "$sup_oom" != null ]; then
        if [ -n "$sup_job_id" ] && [ "$sup_job_id" = "$counted_sup_job" ]; then
            sample_oom=$pod_sup_oom
        else
            sample_oom=$((pod_sup_oom + sup_oom))
        fi
    elif [ "$sample_oom" = null ] && [ "$pod_sup_oom" -gt 0 ]; then
        sample_oom=$pod_sup_oom
    fi
    if [ "$sample_throttled" = null ] && [ "$sup_throttled_usec" != null ]; then
        if [ -n "$sup_job_id" ] && [ "$sup_job_id" = "$counted_sup_job" ]; then
            sample_throttled=$pod_sup_throttled_usec
        else
            sample_throttled=$((pod_sup_throttled_usec + sup_throttled_usec))
        fi
    elif [ "$sample_throttled" = null ] && [ "$pod_sup_throttled_usec" -gt 0 ]; then
        sample_throttled=$pod_sup_throttled_usec
    fi
    seconds_val "$sample_throttled"; _sample_thr_s=$_ret
    _enf_field=
    if [ -n "$enforcement" ]; then
        _enf_field=",\"limitEnforcement\":\"$enforcement\""
    fi
    _cleanup_fields=
    if [ -n "$cleanup_outcome" ]; then
        _cleanup_fields="$_cleanup_fields,\"cleanupOutcome\":\"$cleanup_outcome\""
    fi
    if [ "$post_cleanup_bytes" != null ]; then
        _cleanup_fields="$_cleanup_fields,\"postCleanupBytes\":$post_cleanup_bytes"
    fi
    if [ "$ephemeral_used_bytes" != null ]; then
        _cleanup_fields="$_cleanup_fields,\"ephemeralUsedBytes\":$ephemeral_used_bytes"
    fi
    printf '{"pod":"%s","sample":{"memoryBytes":%s,"memoryPressure":%s,"oomKills":%s,"throttledSeconds":%s,"buildsBytes":%s,"leftovers":%s%s%s},"job":%s,"finished":[%s]}' \
        "$pod" "$memory" "$pressure" "$sample_oom" "$_sample_thr_s" "$size" "$left" "$_enf_field" "$_cleanup_fields" "$job" "$finished_records" > "$state/report.json"

    # Short timeouts, and no ~/.curlrc (-q), which job code could write. Accepted: the records are
    # done. Refused as malformed: they never will be, so drop them. Otherwise keep them for later.
    if [ "${1-}" = --managed ]; then
        # The work-order supervisor owns renewal and HTTPS. Use its private pipes
        # so neither the reporter nor a job needs the rotating credential.
        cat "$state/report.json" || exit 0
        printf '\n'
        # A finish hook can send USR1 while the request is in flight. Some
        # shells interrupt read with the same status as EOF on that signal.
        woke=0
        trap 'woke=1' USR1
        while ! IFS= read -r status; do
            [ "$woke" = 1 ] || exit 0
            woke=0
        done
        trap ':' USR1
    elif [ -n "$manager" ]; then
        # Rotate on first contact, then ten minutes into each fifteen-minute lifetime.
        # A transient failure leaves the current token in use and retries on the next report.
        now=$(date +%s)
        if [ "$now" -ge "$renew_at" ]; then
            next=$(supervisor_post --fail --data '' "$manager/v1/runner/renew") || next=
            case $next in
                *[!A-Za-z0-9_-]*) ;;
                *) if [ "${#next}" -eq 43 ]; then token=$next; renew_at=$((now + 600)); fi ;;
            esac
        fi
        status=$(supervisor_post --output /dev/null --write-out '%{http_code}' --data-binary "@$state/report.json" "$url") || status=000
    else
        status=$(curl -q --silent --output /dev/null --write-out '%{http_code}' --max-time 3 --connect-timeout 2 \
            --config "$config" --data-binary "@$state/report.json" "$url" 2>/dev/null) || status=000
    fi
    case $status in
        2[0-9][0-9]) ;;
        [1-5][0-9][0-9]) printf 'Runner telemetry report failed (HTTP %s).\n' "$status" >&2 ;;
        *) printf '%s\n' 'Runner telemetry could not reach the manager.' >&2 ;;
    esac
    if [ "$sent" -gt 0 ]; then
        case $status in
            2??|400|413) tail -n +$((sent + 1)) "$state/finished" > "$state/finished.tmp" && mv "$state/finished.tmp" "$state/finished" ;;
        esac
    fi

    [ "$rounds" -gt 0 ] && [ "$round" -ge "$rounds" ] && exit 0
    if [ "$interval" != 0 ]; then
        sleep "$interval" & wait $! 2>/dev/null
        kill $! 2>/dev/null
    fi
done

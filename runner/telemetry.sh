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

url=${BK_BUNNY_TELEMETRY_URL-}
token=${BK_BUNNY_TELEMETRY_TOKEN-}
pod=${BUNNYNET_MC_PODID-}
state=${BK_BUNNY_TELEMETRY_STATE:-/var/lib/buildkite-agent/telemetry}
cgroup=${BK_BUNNY_TELEMETRY_CGROUP:-/sys/fs/cgroup}
job_cpu_cgroup=${BK_BUNNY_JOB_CPU_CGROUP:-$cgroup}
proc=${BK_BUNNY_TELEMETRY_PROC:-/proc}
builds=${BK_BUNNY_TELEMETRY_BUILDS:-/var/lib/buildkite-agent/builds}
interval=${BK_BUNNY_TELEMETRY_INTERVAL:-10}
# Stop after this many rounds; 0 runs until the container stops.
rounds=${BK_BUNNY_TELEMETRY_ROUNDS:-0}

[ -n "$url" ] && [ -n "$token" ] && [ -n "$pod" ] || exit 0
case $pod in *[!A-Za-z0-9._-]*) exit 0 ;; esac
umask 077
mkdir -p "$state/jobs" || exit 0
trap 'exit 0' TERM INT
# A finished job wakes the reporter early; the signal only ends the wait.
trap ':' USR1
printf '%s\n' "$$" > "$state/reporter.pid"

# The token goes in a curl config file, so it never appears on a command line,
# and leaves the environment of everything the reporter starts.
config=$state/curl.conf
printf 'header = "Authorization: Bearer %s"\nheader = "Content-Type: application/json"\n' "$token" > "$config" || exit 0
unset BK_BUNNY_TELEMETRY_TOKEN token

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
        [ -r "$_lcomm" ] && { IFS= read -r _lname < "$_lcomm" 2>/dev/null || [ -n "$_lname" ]; } || continue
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
round=0
: >> "$state/finished"
while :; do
    round=$((round + 1))
    number_val "$cgroup/memory.current"; memory=$_ret
    field_val "$cgroup/memory.events" oom_kill; oom=$_ret
    read_cpu_stat "$cgroup/cpu.stat"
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

    # Every finished job becomes one record, before a newer job takes over the counters. A job never
    # seen running gets no measurements.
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
            measured="\"peakMemoryBytes\":$peak,\"cpuSeconds\":$_cpu_s,\"diskGrowthBytes\":$growth,\"throttledSeconds\":$_thr_s"
            tracked=
        else
            measured='"peakMemoryBytes":null,"cpuSeconds":null,"diskGrowthBytes":null,"throttledSeconds":null'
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
        job="{\"id\":\"$tracked\",\"peakMemoryBytes\":$peak,\"cpuSeconds\":$_job_cpu_s}"
    fi
    left='[]'
    if [ -z "$current" ]; then
        leftovers_val; left=$_ret
    fi
    seconds_val "$sample_throttled"; _sample_thr_s=$_ret
    printf '{"pod":"%s","sample":{"memoryBytes":%s,"memoryPressure":%s,"oomKills":%s,"throttledSeconds":%s,"buildsBytes":%s,"leftovers":%s},"job":%s,"finished":[%s]}' \
        "$pod" "$memory" "$pressure" "$oom" "$_sample_thr_s" "$size" "$left" "$job" "$finished_records" > "$state/report.json"

    # Short timeouts, and no ~/.curlrc (-q), which job code could write. Accepted: the records are
    # done. Refused as malformed: they never will be, so drop them. Otherwise keep them for later.
    status=$(curl -q --silent --output /dev/null --write-out '%{http_code}' --max-time 3 --connect-timeout 2 \
        --config "$config" --data-binary "@$state/report.json" "$url" 2>/dev/null) || status=000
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

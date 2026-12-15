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

# A whole number as JSON: digits only, at most 15 of them, no leading zeros, or null.
whole() {
    case $1 in
        ''|*[!0-9]*|????????????????*) printf 'null' ;;
        *)
            _w=${1#"${1%%[!0]*}"}
            printf '%s' "${_w:-0}"
            ;;
    esac
}

# A whole number from a file, or null.
number() {
    _n=
    if [ -f "$1" ] && { IFS= read -r _n < "$1" 2>/dev/null || [ -n "$_n" ]; }; then
        whole "$_n"
    else
        printf 'null'
    fi
}

# The number after a key in "key value" lines, such as cgroup v2 stat files.
field() {
    [ -f "$1" ] || { printf 'null'; return; }
    whole "$(while read -r name rest; do [ "$name" = "$2" ] && printf '%s' "$rest" && break; done < "$1")"
}

# A key's value in a job file.
job_value() {
    [ -f "$1" ] || return 0
    while IFS='=' read -r name rest; do [ "$name" = "$2" ] && printf '%s' "$rest" && break; done < "$1"
}

# $1 minus $2 for JSON numbers, or null when either is null.
difference() {
    if [ "$1" = null ] || [ "$2" = null ]; then printf 'null'; else printf '%s' $(($1 - $2)); fi
}

# A non-negative difference, or null: counters that went backwards mean nothing.
increase() {
    value=$(difference "$1" "$2")
    case $value in null|-*) printf 'null' ;; *) printf '%s' "$value" ;; esac
}

# Microseconds to seconds with three decimals, or null.
seconds() {
    case $1 in null|-*) printf 'null' ;; *) printf '%d.%03d' $(($1 / 1000000)) $((($1 / 1000) % 1000)) ;; esac
}

# The builds directory's size; bounded in time, since a big tree is slow to walk.
builds_bytes() {
    kilobytes=$(timeout 5 du -sk "$builds" 2>/dev/null | { read -r size _ && printf '%s' "$size"; }) || kilobytes=
    case $(whole "$kilobytes") in null) printf 'null' ;; *) printf '%s' $(($(whole "$kilobytes") * 1024)) ;; esac
}

# Executables still running while no job is: up to ten names, safe characters only.
leftovers() {
    for comm in "$proc"/[0-9]*/comm; do
        name=
        [ -r "$comm" ] && { IFS= read -r name < "$comm" 2>/dev/null || [ -n "$name" ]; } || continue
        case $name in
            # The agent, shells and the reporter's own tools aren't leftovers.
            buildkite-agent|bash|sh|dash|sleep|cat|du|curl|sort|head|tail|tr|sed|timeout|tini|dumb-init|bunny-*) continue ;;
            *[!A-Za-z0-9._+-]*|'') continue ;;
        esac
        printf '%s\n' "$name"
    done | sort -u | head -n 10 | {
        list=
        while read -r name; do list="$list${list:+,}\"$name\""; done
        printf '[%s]' "$list"
    }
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
    memory=$(number "$cgroup/memory.current")
    oom=$(field "$cgroup/memory.events" oom_kill)
    cpu=$(field "$cgroup/cpu.stat" usage_usec)
    pod_throttled=$(field "$cgroup/cpu.stat" throttled_usec)
    quota_throttled=$pod_throttled
    sample_throttled=$pod_throttled
    if [ "$job_cpu_cgroup" != "$cgroup" ]; then
        quota_throttled=$(field "$job_cpu_cgroup/cpu.stat" throttled_usec)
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
    pressure=$( [ -f "$cgroup/memory.pressure" ] && while read -r kind avg _; do
        [ "$kind" = some ] && printf '%s' "${avg#avg10=}" && break
    done < "$cgroup/memory.pressure")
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
        size=$(builds_bytes)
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
        finished=$(whole "$(job_value "$file" finished)")
        [ "$finished" = null ] && continue
        started=$(whole "$(job_value "$file" started)")
        checkout=$(increase "$(whole "$(job_value "$file" checkout-end)")" "$(whole "$(job_value "$file" checkout-start)")")
        artifact=$(increase "$(whole "$(job_value "$file" artifact-end)")" "$(whole "$(job_value "$file" artifact-start)")")
        # The job cgroup's own OOM counter is available even between samples.
        job_oom=$(increase "$(whole "$(job_value "$file" job-oom-end)")" "$(whole "$(job_value "$file" job-oom-start)")")
        if [ "$id" = "$tracked" ]; then
            # The counters the finish hook read as the job ended; without them, this round's, unless a
            # newer job has run since. The builds directory is measured only while no newer job has.
            end_cpu=$(whole "$(job_value "$file" cpu-usec)")
            end_oom=$(whole "$(job_value "$file" oom-kill)")
            end_throttled=$(whole "$(job_value "$file" throttled-usec)")
            growth=null
            if [ -n "$quiet" ]; then
                [ "$end_cpu" = null ] && end_cpu=$cpu
                [ "$end_oom" = null ] && end_oom=$oom
                [ "$end_throttled" = null ] && end_throttled=$throttled
                size=$(builds_bytes)
                growth=$(difference "$size" "$base_builds")
                # The walk can take seconds; a job that started meanwhile may have written to the tree.
                newer_job && growth=null
            fi
            [ "$job_oom" = null ] && job_oom=$(increase "$end_oom" "$base_oom")
            measured=$(printf '"peakMemoryBytes":%s,"cpuSeconds":%s,"diskGrowthBytes":%s,"throttledSeconds":%s' \
                "$peak" "$(seconds "$(increase "$end_cpu" "$base_cpu")")" "$growth" \
                "$(seconds "$(increase "$end_throttled" "$base_throttled")")")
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
        tracked_quota=$(job_value "$state/jobs/$tracked" job-cpu-quota)
        base_cpu=$cpu base_oom=$oom base_throttled=$pod_throttled peak=$memory
        [ "$tracked_quota" = 1 ] && base_throttled=$quota_throttled
        size=$(builds_bytes)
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
        job=$(printf '{"id":"%s","peakMemoryBytes":%s,"cpuSeconds":%s}' "$tracked" "$peak" "$(seconds "$(increase "$cpu" "$base_cpu")")")
    fi
    left='[]'
    [ -z "$current" ] && left=$(leftovers)
    printf '{"pod":"%s","sample":{"memoryBytes":%s,"memoryPressure":%s,"oomKills":%s,"throttledSeconds":%s,"buildsBytes":%s,"leftovers":%s},"job":%s,"finished":[%s]}' \
        "$pod" "$memory" "$pressure" "$oom" "$(seconds "$sample_throttled")" "$size" "$left" "$job" "$finished_records" > "$state/report.json"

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

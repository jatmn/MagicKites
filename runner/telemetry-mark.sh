#!/bin/sh
# Called by the global hooks and memory-capped bootstrap supervisor: record the
# current job and its phase times in one file per job, so a job that ends
# just before the next starts is still reported. It does nothing when
# telemetry is off. A failed mark is reported by the hook without failing the job.
state=${BK_BUNNY_TELEMETRY_STATE:-/var/lib/buildkite-agent/telemetry}
# The reporter writes its curl config when it starts; without it, telemetry is off.
[ -f "$state/curl.conf" ] || exit 0
[ -d "$state/jobs" ] || exit 1
now=$(date +%s) || exit 1
job=${BUILDKITE_JOB_ID-}
case $job in *[!0-9a-f-]*|'') exit 0 ;; esac
file=$state/jobs/$job
counter() { [ -f "$2" ] && while read -r name value _; do [ "$name" = "$1" ] && printf '%s' "$value" && break; done < "$2"; }
failed=0
case ${1-} in
    job-start)
        # Keep the latest attachment for samples even when a job finishes between rounds.
        job_cpu_cgroup=${BK_BUNNY_JOB_CPU_CGROUP-}
        job_memory_cgroup=${BK_BUNNY_JOB_MEMORY_CGROUP-}
        {
            printf 'started=%s\n' "$now" &&
            if [ -n "$job_cpu_cgroup" ]; then printf 'job-cpu-quota=1\n'; fi &&
            if [ -n "$job_memory_cgroup" ]; then
                printf 'job-oom-start=%s\n' "$(counter oom_kill "$job_memory_cgroup/memory.events")"
            fi
        } > "$file.tmp" 2>/dev/null &&
            mv "$file.tmp" "$file" 2>/dev/null &&
            printf '%s\n' "$job_cpu_cgroup" > "$state/job-cpu-cgroup.tmp" 2>/dev/null &&
            mv "$state/job-cpu-cgroup.tmp" "$state/job-cpu-cgroup" 2>/dev/null &&
            printf '%s\n' "$job" > "$state/current" 2>/dev/null || exit 1
        ;;
    checkout-start|checkout-end|artifact-start|artifact-end)
        [ -f "$file" ] && printf '%s=%s\n' "$1" "$now" >> "$file" 2>/dev/null || exit 1
        ;;
    finished)
        # Snapshot the same counters the reporter used while the job was running.
        cgroup=${BK_BUNNY_TELEMETRY_CGROUP:-/sys/fs/cgroup}
        job_cpu_cgroup=${BK_BUNNY_JOB_CPU_CGROUP:-$cgroup}
        job_memory_cgroup=${2-}
        if [ -n "$job_memory_cgroup" ]; then
            # A failed attachment or a bootstrap that never started has no job to finish.
            [ -f "$file" ] || exit 0
            if grep -qx 'job-cpu-quota=1' "$file"; then job_cpu_cgroup=$job_memory_cgroup; fi
        elif [ -f "$file" ] && grep -q '^job-oom-start=' "$file"; then
            # The supervisor will finish this record after even a group OOM.
            exit 0
        fi
        [ -f "$file" ] && {
            printf 'cpu-usec=%s\noom-kill=%s\nthrottled-usec=%s\n' \
                "$(counter usage_usec "$cgroup/cpu.stat")" "$(counter oom_kill "$cgroup/memory.events")" \
                "$(counter throttled_usec "$job_cpu_cgroup/cpu.stat")" &&
            if [ -n "$job_memory_cgroup" ]; then
                printf 'job-oom-end=%s\n' "$(counter oom_kill "$job_memory_cgroup/memory.events")"
            fi &&
            printf 'finished=%s\n' "$now"
        } >> "$file" 2>/dev/null || failed=1
        if [ "$(cat "$state/current" 2>/dev/null)" = "$job" ]; then rm -f "$state/current" || failed=1; fi
        # Wake the reporter so the record goes out before the runner might stop.
        reporter=$(cat "$state/reporter.pid" 2>/dev/null) && case $reporter in ''|*[!0-9]*) ;; *) kill -USR1 "$reporter" 2>/dev/null ;; esac
        ;;
esac
exit "$failed"

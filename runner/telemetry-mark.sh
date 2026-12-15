#!/bin/sh
# Called by the global hooks and memory-capped bootstrap supervisor: record the
# current job and its phase times in one file per job, so a job that ends
# just before the next starts is still reported. It does nothing when
# telemetry is off. A failed mark is reported by the hook without failing the job.
state=${BK_BUNNY_TELEMETRY_STATE:-/var/lib/buildkite-agent/telemetry}
# The reporter writes its curl config when it starts; without it, telemetry is off.
[ -f "$state/curl.conf" ] || exit 0
[ -d "$state/jobs" ] || exit 1
job=${BUILDKITE_JOB_ID-}
case $job in *[!0-9a-f-]*|'') exit 0 ;; esac
file=$state/jobs/$job

counter_val=
read_counter() {
    counter_val=
    [ -f "$2" ] && [ -r "$2" ] || return 0
    while read -r _name _value _ || [ -n "$_name" ]; do
        if [ "$_name" = "$1" ]; then
            counter_val=$_value
            break
        fi
    done < "$2" 2>/dev/null
}

line_val=
read_line() {
    line_val=
    [ -f "$1" ] && [ -r "$1" ] || return 1
    IFS= read -r line_val < "$1" 2>/dev/null || [ -n "$line_val" ]
}

failed=0
case ${1-} in
    job-start)
        now=$(date +%s) || exit 1
        # Keep the latest attachment for samples even when a job finishes between rounds.
        job_cpu_cgroup=${BK_BUNNY_JOB_CPU_CGROUP-}
        job_memory_cgroup=${BK_BUNNY_JOB_MEMORY_CGROUP-}
        job_oom_start=
        if [ -n "$job_memory_cgroup" ]; then
            read_counter oom_kill "$job_memory_cgroup/memory.events"
            job_oom_start=$counter_val
        fi
        {
            printf 'started=%s\n' "$now" &&
            if [ -n "$job_cpu_cgroup" ]; then printf 'job-cpu-quota=1\n'; fi &&
            if [ -n "$job_memory_cgroup" ]; then
                printf 'job-oom-start=%s\n' "$job_oom_start"
            fi
        } > "$file.tmp" 2>/dev/null &&
            mv "$file.tmp" "$file" 2>/dev/null || exit 1
        jcg_unchanged=0
        if [ -f "$state/job-cpu-cgroup" ] && [ -r "$state/job-cpu-cgroup" ]; then
            if IFS= read -r _jcg < "$state/job-cpu-cgroup" 2>/dev/null && [ "$_jcg" = "$job_cpu_cgroup" ]; then
                jcg_unchanged=1
            fi
        fi
        if [ "$jcg_unchanged" -eq 0 ]; then
            printf '%s\n' "$job_cpu_cgroup" > "$state/job-cpu-cgroup.tmp" 2>/dev/null &&
                mv "$state/job-cpu-cgroup.tmp" "$state/job-cpu-cgroup" 2>/dev/null || exit 1
        fi
        printf '%s\n' "$job" > "$state/current" 2>/dev/null || exit 1
        ;;
    checkout-start|checkout-end|artifact-start|artifact-end)
        [ -f "$file" ] || exit 1
        now=$(date +%s) || exit 1
        printf '%s=%s\n' "$1" "$now" >> "$file" 2>/dev/null || exit 1
        ;;
    finished)
        # Snapshot the same counters the reporter used while the job was running.
        cgroup=${BK_BUNNY_TELEMETRY_CGROUP:-/sys/fs/cgroup}
        job_cpu_cgroup=${BK_BUNNY_JOB_CPU_CGROUP:-$cgroup}
        job_memory_cgroup=${2-}
        has_file=0
        has_cpu_quota=0
        has_oom_start=0
        if [ -f "$file" ]; then
            has_file=1
            if [ -r "$file" ]; then
                while IFS= read -r _line || [ -n "$_line" ]; do
                    case $_line in
                        'job-cpu-quota=1') has_cpu_quota=1 ;;
                        job-oom-start=*) has_oom_start=1 ;;
                    esac
                done < "$file" 2>/dev/null
            fi
        fi
        if [ -n "$job_memory_cgroup" ]; then
            # A failed attachment or a bootstrap that never started has no job to finish.
            [ "$has_file" -eq 1 ] || exit 0
            [ "$has_cpu_quota" -eq 1 ] && job_cpu_cgroup=$job_memory_cgroup
        elif [ "$has_oom_start" -eq 1 ]; then
            # The supervisor will finish this record after even a group OOM.
            exit 0
        fi
        if [ "$has_file" -eq 1 ]; then
            now=$(date +%s) || exit 1
            cpu_usec=
            throttled_usec=
            if [ "$job_cpu_cgroup" = "$cgroup" ]; then
                if [ -f "$cgroup/cpu.stat" ] && [ -r "$cgroup/cpu.stat" ]; then
                    while read -r _name _value _ || [ -n "$_name" ]; do
                        case $_name in
                            usage_usec) [ -z "$cpu_usec" ] && cpu_usec=$_value ;;
                            throttled_usec) [ -z "$throttled_usec" ] && throttled_usec=$_value ;;
                        esac
                        [ -n "$cpu_usec" ] && [ -n "$throttled_usec" ] && break
                    done < "$cgroup/cpu.stat" 2>/dev/null
                fi
            else
                read_counter usage_usec "$cgroup/cpu.stat"
                cpu_usec=$counter_val
                read_counter throttled_usec "$job_cpu_cgroup/cpu.stat"
                throttled_usec=$counter_val
            fi
            read_counter oom_kill "$cgroup/memory.events"
            oom_kill=$counter_val
            job_oom_end=
            if [ -n "$job_memory_cgroup" ]; then
                read_counter oom_kill "$job_memory_cgroup/memory.events"
                job_oom_end=$counter_val
            fi
            {
                printf 'cpu-usec=%s\noom-kill=%s\nthrottled-usec=%s\n' \
                    "$cpu_usec" "$oom_kill" "$throttled_usec" &&
                if [ -n "$job_memory_cgroup" ]; then
                    printf 'job-oom-end=%s\n' "$job_oom_end"
                fi &&
                printf 'finished=%s\n' "$now"
            } >> "$file" 2>/dev/null || failed=1
        else
            failed=1
        fi
        if read_line "$state/current" && [ "$line_val" = "$job" ]; then
            rm -f "$state/current" || failed=1
        fi
        # Wake the reporter so the record goes out before the runner might stop.
        if read_line "$state/reporter.pid"; then
            case $line_val in ''|*[!0-9]*) ;; *) kill -USR1 "$line_val" 2>/dev/null ;; esac
        fi
        ;;
esac
exit "$failed"

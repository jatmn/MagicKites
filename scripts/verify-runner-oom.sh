#!/bin/bash
set -euo pipefail

cgroup=/sys/fs/cgroup

if [[ ${0##*/} == curl ]]; then
    # Record the real reporter's payload without sending it over the network.
    while (( $# )); do
        if [[ $1 == --data-binary ]]; then
            cp -- "${2#@}" "$BK_BUNNY_TELEMETRY_STATE/latest.tmp"
            mv -- "$BK_BUNNY_TELEMETRY_STATE/latest.tmp" "$BK_BUNNY_TELEMETRY_STATE/latest"
            printf '503'
            exit 0
        fi
        shift
    done
    exit 1
fi

skip() {
    printf 'Skipping delegated memory OOM smoke test (%s).\n' "$1"
    exit 77
}

wait_for_report() {
    local attempt
    for ((attempt = 0; attempt < 120; attempt++)); do
        if grep -E -q -- "$1" "$BK_BUNNY_TELEMETRY_STATE/latest" 2>/dev/null; then return 0; fi
        sleep 0.05
    done
    printf 'Expected telemetry report to match %s. Last report:\n' "$1" >&2
    cat "$BK_BUNNY_TELEMETRY_STATE/latest" >&2
    return 1
}

case ${1-} in
    setup)
        # Only change permissions inside the private, memory-limited test cgroup.
        if [[ $(stat -f -c %T "$cgroup") != cgroup2fs ||
              $(</proc/self/cgroup) != '0::/' || ! -r $cgroup/memory.max ||
              $(<"$cgroup/memory.max") != "$((256 * 1024 * 1024))" ]]; then
            skip 'private cgroup v2 with the test container memory limit unavailable'
        fi
        mount -o remount,bind,rw "$cgroup" 2>/dev/null ||
            skip 'container cgroup mount cannot be made writable'
        controllers=$(<"$cgroup/cgroup.controllers")
        [[ " $controllers " == *" memory "* ]] || skip 'memory controller unavailable'
        uid=$(id -u buildkite-agent)
        gid=$(id -g buildkite-agent)
        chown "$uid:$gid" "$cgroup" "$cgroup/cgroup.procs" "$cgroup/cgroup.subtree_control" 2>/dev/null ||
            skip 'container cgroup cannot be delegated to the runner'
        exec setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs \
            /usr/local/bin/bunny-buildkite-entrypoint start
        ;;
    start)
        # Mirror the agent's native bootstrap invocation. This test's
        # generated cgroup path contains no spaces or quote characters.
        read -r -a bootstrap <<< "${BUILDKITE_BOOTSTRAP_SCRIPT_PATH:?expected the limited job bootstrap}"
        [[ ${bootstrap[0]} == /usr/local/bin/bunny-buildkite-bootstrap && ${bootstrap[1]} == --job-cgroup ]]
        job_group=${bootstrap[2]//\'/}
        bootstrap[2]=$job_group
        agent_membership=$(</proc/self/cgroup)
        [[ $agent_membership == 0::/magickites-agent.* && $job_group == "$cgroup"/magickites-jobs.* ]]
        agent_group="$cgroup/${agent_membership#0::/}"
        [[ $(<"$job_group/memory.max") == "$((64 * 1024 * 1024))" ]]
        [[ $(<"$agent_group/memory.max") == max ]]
        printf '%s\n' 'Offline agent started outside the 64 MiB job cgroup.'

        export BK_BUNNY_TELEMETRY_STATE="$TMPDIR/oom-smoke"
        mkdir -p "$BK_BUNNY_TELEMETRY_STATE/bin"
        ln -s /usr/local/bin/buildkite-agent "$BK_BUNNY_TELEMETRY_STATE/bin/curl"
        PATH="$BK_BUNNY_TELEMETRY_STATE/bin:$PATH" \
            BK_BUNNY_TELEMETRY_URL=https://telemetry.example.test \
            BK_BUNNY_TELEMETRY_TOKEN=fixture-token BUNNYNET_MC_PODID=fixture-pod \
            BK_BUNNY_TELEMETRY_INTERVAL=1 /usr/local/bin/bunny-telemetry-reporter >/dev/null 2>&1 &
        reporter=$!
        trap 'kill "$reporter" 2>/dev/null || true; wait "$reporter" || true' EXIT
        wait_for_report '"job":null,"finished":\[\]'

        export VERIFY_JOB_CGROUP="0::${job_group#"$cgroup"}"
        oom_job=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa
        next_job=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb
        before=$(awk '$1 == "oom_kill" { print $2 }' "$job_group/memory.events")
        status=0
        BUILDKITE_JOB_ID=$oom_job "${bootstrap[@]}" exceed || status=$?
        after=$(awk '$1 == "oom_kill" { print $2 }' "$job_group/memory.events")
        [[ $(</proc/self/cgroup) == "$agent_membership" ]]
        printf 'Job 1 exit %s, job cgroup oom_kill %s -> %s. Agent survived.\n' "$status" "$before" "$after"
        [[ $status == 137 && $after -gt $before ]]
        wait_for_report "\"job\":null,\"finished\":\[\{\"id\":\"$oom_job\"[^}]*\"oomKills\":$((after - before))[,}]"
        [[ ! -e $BK_BUNNY_TELEMETRY_STATE/current ]]
        [[ $(grep -oF "\"id\":\"$oom_job\"" "$BK_BUNNY_TELEMETRY_STATE/latest") == "\"id\":\"$oom_job\"" ]]
        printf '%s\n' 'Telemetry reported job 1 finished with OOM kills and no current job.'

        BUILDKITE_JOB_ID=$next_job "${bootstrap[@]}" next
        [[ $(</proc/self/cgroup) == "$agent_membership" ]]
        wait_for_report "\"id\":\"$next_job\"[^}]*\"oomKills\":0[,}]"
        printf '%s\n' 'Job 2 completed on the same agent and telemetry reported no OOM kills for it.'

        chmod u-w "$job_group/cgroup.procs"
        status=0
        output=$("${bootstrap[@]}" must-not-launch 2>&1) || status=$?
        printf '%s\n' "$output"
        [[ $status == 1 &&
           $output == *'job failed before launch because it could not join its required memory cgroup'* &&
           $output != *'Unexpected job launch'* ]]
        ;;
    bootstrap)
        if [[ $2 == must-not-launch ]]; then
            printf '%s\n' 'Unexpected job launch' >&2
            exit 99
        fi
        [[ $(</proc/self/cgroup) == "$VERIFY_JOB_CGROUP" ]]
        /etc/buildkite-agent/hooks/environment
        case $2 in
            exceed)
                wait_for_report "\"job\":\{\"id\":\"$BUILDKITE_JOB_ID\""
                # A kill of just the allocator would be swallowed. Only an
                # OOM kill of the entire job can fail this bootstrap.
                bash -c 'printf -v block "%*s" "$((128 * 1024 * 1024))" ""' || true
                ;;
            next) : ;;
            *) exit 64 ;;
        esac
        /etc/buildkite-agent/hooks/pre-exit
        ;;
    *) exit 64 ;;
esac

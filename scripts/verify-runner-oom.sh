#!/bin/bash
set -euo pipefail

cgroup=/sys/fs/cgroup

skip() {
    printf 'Skipping delegated memory OOM smoke test (%s).\n' "$1"
    exit 77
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

        export VERIFY_JOB_CGROUP="0::${job_group#"$cgroup"}"
        before=$(awk '$1 == "oom_kill" { print $2 }' "$job_group/memory.events")
        status=0
        "${bootstrap[@]}" exceed || status=$?
        after=$(awk '$1 == "oom_kill" { print $2 }' "$job_group/memory.events")
        [[ $(</proc/self/cgroup) == "$agent_membership" ]]
        printf 'Job 1 exit %s, job cgroup oom_kill %s -> %s. Agent survived.\n' "$status" "$before" "$after"
        "${bootstrap[@]}" next
        printf '%s\n' 'Job 2 completed on the same agent.'
        [[ $status == 137 && $after -gt $before ]]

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
        case $2 in
            exceed)
                # A kill of just the allocator would be swallowed. Only an
                # OOM kill of the entire job can fail this bootstrap.
                bash -c 'printf -v block "%*s" "$((128 * 1024 * 1024))" ""' || true
                ;;
            next) : ;;
            *) exit 64 ;;
        esac
        ;;
    *) exit 64 ;;
esac

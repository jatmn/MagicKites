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

job_termination() {
    /usr/bin/python3 -I -c '
import subprocess
import sys

status = subprocess.run(sys.argv[1:], check=False).returncode
print(f"signal {-status}" if status < 0 else f"exit {status}")
' "$@"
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
    supervisor)
        # Non-root container with read-only cgroup: exercises the in-container supervisor fallback.
        exec /usr/local/bin/bunny-buildkite-entrypoint start
        ;;
    start)
        # Mirror the agent's native bootstrap invocation. This test's
        # generated paths contain no spaces or quote characters.
        read -r -a bootstrap <<< "${BUILDKITE_BOOTSTRAP_SCRIPT_PATH:?expected the limited job bootstrap}"
        if [[ ${bootstrap[0]} == /usr/local/bin/bunny-limit-job ]]; then
            [[ ${BK_BUNNY_LIMIT_ENFORCEMENT-} == supervisor ]]
            [[ "${bootstrap[*]}" == *'--cpu-millis 1000'* && "${bootstrap[*]}" == *'--memory-mib 64'* && "${bootstrap[*]}" == *'-- /usr/local/bin/bunny-buildkite-bootstrap'* ]]
            printf '%s\n' 'Offline agent started with in-container job limit supervisor.'

            export BK_BUNNY_TELEMETRY_STATE="$TMPDIR/supervisor-oom-smoke"
            mkdir -p "$BK_BUNNY_TELEMETRY_STATE/bin"
            ln -s /usr/local/bin/buildkite-agent "$BK_BUNNY_TELEMETRY_STATE/bin/curl"
            PATH="$BK_BUNNY_TELEMETRY_STATE/bin:$PATH" \
                BK_BUNNY_TELEMETRY_URL=https://telemetry.example.test \
                BK_BUNNY_TELEMETRY_TOKEN=fixture-token BUNNYNET_MC_PODID=fixture-pod \
                BK_BUNNY_TELEMETRY_INTERVAL=0.1 /usr/local/bin/bunny-telemetry-reporter >/dev/null 2>&1 &
            reporter=$!
            trap 'kill "$reporter" 2>/dev/null || true; wait "$reporter" || true' EXIT
            wait_for_report '"limitEnforcement":"supervisor".*"job":null,"finished":\[\]'

            sup_oom_job=dddddddd-dddd-4ddd-8ddd-dddddddddddd
            sup_ok_job=eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee
            oom_log="$TMPDIR/supervisor-oom.log"
            BUILDKITE_JOB_ID=$sup_oom_job "${bootstrap[@]}" supervisor-workers 2>"$oom_log"
            cat "$oom_log"
            grep -q 'Out of memory: Killed process ' "$oom_log"
            grep -q 'limit:64MiB' "$oom_log"
            wait_for_report "\"job\":null,\"finished\":\[\{\"id\":\"$sup_oom_job\"[^}]*\"oomKills\":1[,}]"
            [[ ! -e $BK_BUNNY_TELEMETRY_STATE/current ]]
            printf '%s\n' 'Supervisor killed only the runaway worker; parent and 3 siblings survived and telemetry reported 1 OOM kill.'

            BUILDKITE_JOB_ID=$sup_ok_job "${bootstrap[@]}" supervisor-ok
            wait_for_report "\"id\":\"$sup_ok_job\"[^}]*\"oomKills\":0[,}]"
            printf '%s\n' 'Normal supervised job completed with affinity and hints and 0 OOM kills.'
            exit 0
        fi
        [[ ${bootstrap[0]} == /usr/local/bin/bunny-supervise-bootstrap &&
           ${bootstrap[2]} == /usr/local/bin/bunny-buildkite-bootstrap &&
           ${bootstrap[3]} == --job-cgroup && ${bootstrap[5]} == --require-memory-cgroup &&
           ${bootstrap[1]} == "${bootstrap[4]}" ]]
        job_group=${bootstrap[1]//\'/}
        bootstrap[1]=$job_group
        bootstrap[4]=$job_group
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
            BK_BUNNY_TELEMETRY_INTERVAL=0.1 /usr/local/bin/bunny-telemetry-reporter >/dev/null 2>&1 &
        reporter=$!
        trap 'kill "$reporter" 2>/dev/null || true; wait "$reporter" || true' EXIT
        wait_for_report '"job":null,"finished":\[\]'

        export VERIFY_JOB_CGROUP="0::${job_group#"$cgroup"}"
        oom_job=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa
        next_job=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb
        exit_job=cccccccc-cccc-4ccc-8ccc-cccccccccccc
        before=$(awk '$1 == "oom_kill" { print $2 }' "$job_group/memory.events")
        termination=$(BUILDKITE_JOB_ID=$oom_job job_termination "${bootstrap[@]}" exceed)
        after=$(awk '$1 == "oom_kill" { print $2 }' "$job_group/memory.events")
        [[ $(</proc/self/cgroup) == "$agent_membership" ]]
        printf 'Job 1 termination: %s, job cgroup oom_kill %s -> %s. Agent survived.\n' "$termination" "$before" "$after"
        [[ $termination == 'signal 9' && $after -gt $before ]]
        wait_for_report "\"job\":null,\"finished\":\[\{\"id\":\"$oom_job\"[^}]*\"oomKills\":$((after - before))[,}]"
        [[ ! -e $BK_BUNNY_TELEMETRY_STATE/current ]]
        [[ $(grep -oF "\"id\":\"$oom_job\"" "$BK_BUNNY_TELEMETRY_STATE/latest") == "\"id\":\"$oom_job\"" ]]
        printf '%s\n' 'Telemetry reported job 1 finished with OOM kills and no current job.'

        BUILDKITE_JOB_ID=$next_job "${bootstrap[@]}" next
        [[ $(</proc/self/cgroup) == "$agent_membership" ]]
        wait_for_report "\"id\":\"$next_job\"[^}]*\"oomKills\":0[,}]"
        printf '%s\n' 'Job 2 completed on the same agent and telemetry reported no OOM kills for it.'

        termination=$(BUILDKITE_JOB_ID=$exit_job job_termination "${bootstrap[@]}" exit-137)
        [[ $termination == 'exit 137' ]]
        wait_for_report "\"job\":null,\"finished\":\[.*\"id\":\"$exit_job\"[^}]*\"oomKills\":0[,}]"
        [[ ! -e $BK_BUNNY_TELEMETRY_STATE/current ]]
        [[ $(grep -oF "\"id\":\"$exit_job\"" "$BK_BUNNY_TELEMETRY_STATE/latest") == "\"id\":\"$exit_job\"" ]]
        printf '%s\n' 'Job 3 returned an ordinary exit 137 and telemetry reported it finished.'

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
        if [[ $2 == supervisor-workers || $2 == supervisor-ok ]]; then
            /etc/buildkite-agent/hooks/environment
            case $2 in
                supervisor-workers)
                    /usr/bin/python3 -I -c '
import os, subprocess, sys, time

small_code = "import time; buf = bytearray(2 * 1024 * 1024); time.sleep(0.8); print(\"alive\")"
big_code = "import time; buf = bytearray(110 * 1024 * 1024); buf[0::4096] = bytes(len(buf)//4096); time.sleep(5)"
smalls = [subprocess.Popen([sys.executable, "-I", "-c", small_code], stdout=subprocess.PIPE) for _ in range(3)]
big = subprocess.Popen([sys.executable, "-I", "-c", big_code])
big_rc = big.wait(timeout=10)
assert big_rc == -9, f"expected big worker SIGKILL (-9), got {big_rc}"
for p in smalls:
    out, _ = p.communicate(timeout=10)
    assert p.returncode == 0 and out.strip() == b"alive", f"sibling failed: {p.returncode} {out!r}"
'
                    ;;
                supervisor-ok)
                    [[ $(nproc) == 1 ]]
                    [[ ${MAGICKITES_MEMORY_LIMIT_MIB-} == 64 ]]
                    [[ ${CARGO_BUILD_JOBS-} == 1 ]]
                    [[ ${MAKEFLAGS-} == -j1 ]]
                    ;;
            esac
            /etc/buildkite-agent/hooks/pre-exit
            exit 0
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
            exit-137) exit 137 ;;
            *) exit 64 ;;
        esac
        /etc/buildkite-agent/hooks/pre-exit
        ;;
    annotate) exit 0 ;;
    *) exit 64 ;;
esac

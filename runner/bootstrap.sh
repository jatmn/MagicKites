#!/bin/bash
set -euo pipefail

# These flags come from the agent's bootstrap command, separate from job env.
# Move before starting checkout, hooks or job commands so they inherit the limit.
unset BK_BUNNY_JOB_CPU_CGROUP
unset BK_BUNNY_JOB_MEMORY_CGROUP
job_group=
require_memory_cgroup=false
if [[ ${1-} == --job-cgroup ]]; then
    job_group=$2
    shift 2
    if [[ ${1-} == --require-memory-cgroup ]]; then
        require_memory_cgroup=true
        shift
    fi
fi

if [[ -n $job_group ]]; then
    if [[ -w $job_group/cgroup.procs ]] && { printf '%s\n' "$$" > "$job_group/cgroup.procs"; } 2>/dev/null; then
        if { IFS=' ' read -r quota _ < "$job_group/cpu.max"; } 2>/dev/null && [[ $quota =~ ^[1-9][0-9]*$ ]]; then
            export BK_BUNNY_JOB_CPU_CGROUP="$job_group"
        fi
        if $require_memory_cgroup; then export BK_BUNNY_JOB_MEMORY_CGROUP="$job_group"; fi
    elif $require_memory_cgroup; then
        printf '%s\n' 'bunny runner: job failed before launch because it could not join its required memory cgroup' >&2
        exit 1
    else
        printf '%s\n' 'bunny runner: warning: job could not join its resource cgroup' >&2
    fi
fi

# Clear leftovers from the previous job, even if it was interrupted.
job_tmp_root=/var/lib/buildkite-agent/tmp/job
if [[ -e $job_tmp_root || -L $job_tmp_root ]]; then
    if ! /usr/bin/rm -rf -- "$job_tmp_root" 2>/dev/null; then
        if [[ ! -L $job_tmp_root && -d $job_tmp_root ]]; then
            # Restore owner access before descending into read-only directories.
            /usr/bin/find -P "$job_tmp_root" -type d ! -perm -0700 \
                -exec /usr/bin/chmod u+rwx -- {} \;
        fi
        /usr/bin/rm -rf -- "$job_tmp_root"
    fi
fi
/usr/bin/mkdir -m 0700 -- "$job_tmp_root"
TMPDIR=$(/usr/bin/mktemp -d -- "$job_tmp_root/tmp.XXXXXXXX")
export TMPDIR

exec /usr/local/bin/buildkite-agent bootstrap "$@"

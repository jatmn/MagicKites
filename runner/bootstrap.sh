#!/bin/bash
set -euo pipefail

# The runner accepts one job at a time. Clear leftovers before the next
# bootstrap, even if the previous job was interrupted.
job_tmp_root=/var/lib/buildkite-agent/tmp/job
/usr/bin/rm -rf -- "$job_tmp_root"
/usr/bin/mkdir -m 0700 -- "$job_tmp_root"
TMPDIR=$(/usr/bin/mktemp -d -- "$job_tmp_root/tmp.XXXXXXXX")
export TMPDIR

exec /usr/local/bin/buildkite-agent bootstrap "$@"

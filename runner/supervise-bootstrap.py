#!/usr/bin/python3 -I
"""Finish telemetry outside the job cgroup, then preserve the native wait result."""

import signal
import subprocess
import sys


def wait_for_bootstrap(_signum, _frame):
    # Buildkite signals the process group. Let the child handle its own signal.
    pass


def main():
    job_group, *bootstrap = sys.argv[1:]
    for signum in (signal.SIGHUP, signal.SIGINT, signal.SIGQUIT, signal.SIGTERM, signal.SIGUSR1, signal.SIGUSR2):
        signal.signal(signum, wait_for_bootstrap)

    try:
        status = subprocess.run(bootstrap, check=False).returncode
    except OSError as error:
        print("Runner could not launch the job bootstrap.", file=sys.stderr)
        return 127 if isinstance(error, FileNotFoundError) else 126

    try:
        marked = subprocess.run(
            ["/usr/local/bin/bunny-telemetry-mark", "finished", job_group],
            stderr=subprocess.DEVNULL,
            check=False,
        ).returncode == 0
    except OSError:
        marked = False
    if not marked:
        print("Runner telemetry could not record finished.", file=sys.stderr)

    if status >= 0:
        return status

    signum = -status
    if signum != signal.SIGKILL:
        signal.signal(signum, signal.SIG_DFL)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, {signum})
    signal.raise_signal(signum)
    raise RuntimeError(f"Runner bootstrap supervisor survived signal {signum}.")


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/python3 -I
"""In-container job resource supervisor for environments without writable cgroup v2.

Supervises a job's process tree at 50 ms granularity using /proc:
- Pins CPU affinity and exports unset toolchain sizing hints (pipeline overrides win).
- Enforces CPU limits via a token bucket (0.2 CPU-second burst) with SIGSTOP/SIGCONT.
- Enforces memory limits via an emulated single-victim kernel OOM killer.
- Resumes any paused processes before forwarding termination signals.
- Writes per-job telemetry stats for bunny-telemetry-reporter and bunny-telemetry-mark.
"""

from __future__ import annotations

import argparse
import ctypes
import math
import os
import re
import resource
import select
import shutil
import signal
import subprocess
import sys
import time
from dataclasses import dataclass

PR_SET_PDEATHSIG = 1
PR_SET_CHILD_SUBREAPER = 36

DEFAULT_POLL_MS = 50
CPU_BURST_SECONDS = 0.2
OOM_VICTIM_GRACE_SECONDS = 0.5
TELEMETRY_WRITE_INTERVAL = 1.0
ANNOTATE_TIMEOUT_SECONDS = 5.0
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


@dataclass
class ProcInfo:
    pid: int
    comm: str
    state: str
    ppid: int
    pgrp: int
    utime: int
    stime: int
    cutime: int
    cstime: int
    starttime: int
    vm_size_kb: int
    vm_rss_kb: int
    anon_rss_kb: int
    accounted_kb: int
    oom_score_adj: int

    @property
    def key(self) -> tuple[int, int]:
        return (self.pid, self.starttime)

    @property
    def self_ticks(self) -> int:
        return self.utime + self.stime

    @property
    def child_ticks(self) -> int:
        return self.cutime + self.cstime


def _load_libc() -> ctypes.CDLL | None:
    try:
        return ctypes.CDLL(None, use_errno=True)
    except OSError:
        return None


def set_child_subreaper(libc: ctypes.CDLL | None) -> bool:
    if libc is None:
        return False
    try:
        return int(libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)) == 0
    except (AttributeError, OSError, ctypes.ArgumentError):
        return False


def parse_positive_int(raw: str, name: str) -> int:
    try:
        value = int(raw, 10)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"{name} must be a positive integer") from exc
    if value <= 0:
        raise argparse.ArgumentTypeError(f"{name} must be a positive integer")
    return value


def parse_args(argv: list[str]) -> tuple[argparse.Namespace, list[str]]:
    opt_args: list[str] = []
    cmd: list[str] = []
    value_opts = {"--cpu-millis", "--memory-mib", "--telemetry-file", "--poll-ms"}
    i = 0
    found_sep = False
    while i < len(argv):
        arg = argv[i]
        if arg == "--":
            cmd = argv[i + 1 :]
            found_sep = True
            break
        opt_args.append(arg)
        if arg in value_opts and i + 1 < len(argv):
            opt_args.append(argv[i + 1])
            i += 2
            continue
        i += 1

    parser = argparse.ArgumentParser(
        prog="bunny-limit-job",
        usage="bunny-limit-job [--cpu-millis N] [--memory-mib M] [--telemetry-file PATH] -- <command> [args...]",
    )
    parser.add_argument("--cpu-millis", type=lambda s: parse_positive_int(s, "--cpu-millis"))
    parser.add_argument("--memory-mib", type=lambda s: parse_positive_int(s, "--memory-mib"))
    parser.add_argument("--telemetry-file", default=None)
    parser.add_argument(
        "--poll-ms",
        type=lambda s: parse_positive_int(s, "--poll-ms"),
        default=DEFAULT_POLL_MS,
    )

    try:
        opts = parser.parse_args(opt_args)
    except SystemExit as exc:
        code = exc.code if isinstance(exc.code, int) else 64
        sys.exit(0 if code == 0 else 64)

    if not found_sep or not cmd:
        print(
            "bunny-limit-job: missing command after '--'",
            file=sys.stderr,
        )
        sys.exit(64)

    return opts, cmd


def build_child_env(
    base_env: dict[str, str],
    cpu_millis: int | None,
    memory_mib: int | None,
) -> dict[str, str]:
    env = dict(base_env)
    env["BK_BUNNY_LIMIT_SUPERVISED"] = "1"
    env["BK_BUNNY_LIMIT_ENFORCEMENT"] = "supervisor"

    def set_if_unset(key: str, value: str) -> None:
        if key not in env:
            env[key] = value

    n_cpus: int | None = None
    if cpu_millis is not None:
        n_cpus = max(1, math.ceil(cpu_millis / 1000))
        set_if_unset("CARGO_BUILD_JOBS", str(n_cpus))
        set_if_unset("MAKEFLAGS", f"-j{n_cpus}")
        set_if_unset("CMAKE_BUILD_PARALLEL_LEVEL", str(n_cpus))
        set_if_unset("DOTNET_PROCESSOR_COUNT", str(n_cpus))

    if memory_mib is not None:
        set_if_unset("MAGICKITES_MEMORY_LIMIT_MIB", str(memory_mib))
        gomem_mib = max(1, (memory_mib * 9) // 10)
        set_if_unset("GOMEMLIMIT", f"{gomem_mib}MiB")
        node_mib = max(1, (memory_mib * 3) // 4)
        set_if_unset("NODE_OPTIONS", f"--max-old-space-size={node_mib}")
        dotnet_bytes = max(1, (memory_mib * 1024 * 1024 * 3) // 4)
        set_if_unset("DOTNET_GCHeapHardLimit", f"{dotnet_bytes:x}")

    java_parts: list[str] = []
    if memory_mib is not None:
        java_parts.append(f"-XX:MaxRAM={memory_mib}m")
    if n_cpus is not None:
        java_parts.append(f"-XX:ActiveProcessorCount={n_cpus}")
    if java_parts:
        set_if_unset("JAVA_TOOL_OPTIONS", " ".join(java_parts))

    return env


def compute_cpu_affinity(cpu_millis: int | None) -> set[int] | None:
    if cpu_millis is None:
        return None
    n_cpus = max(1, math.ceil(cpu_millis / 1000))
    try:
        avail = sorted(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        return None
    if not avail or n_cpus >= len(avail):
        return None
    return set(avail[:n_cpus])


def _read_proc_stat(pid: int) -> tuple[str, str, int, int, int, int, int, int, int, int, int] | None:
    try:
        with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="replace") as fh:
            data = fh.read()
    except OSError:
        return None
    lparen = data.find("(")
    rparen = data.rfind(")")
    if lparen == -1 or rparen == -1 or rparen <= lparen:
        return None
    comm = data[lparen + 1 : rparen]
    rest = data[rparen + 2 :].split()
    if len(rest) < 22:
        return None
    try:
        state = rest[0]
        ppid = int(rest[1])
        pgrp = int(rest[2])
        utime = int(rest[11])
        stime = int(rest[12])
        cutime = int(rest[13])
        cstime = int(rest[14])
        starttime = int(rest[19])
        vsize = int(rest[20])
        rss_pages = int(rest[21])
    except ValueError:
        return None
    return (comm, state, ppid, pgrp, utime, stime, cutime, cstime, starttime, vsize, rss_pages)


def _read_proc_status(pid: int) -> tuple[int | None, int | None, int | None]:
    vm_size_kb: int | None = None
    vm_rss_kb: int | None = None
    anon_rss_kb: int | None = None
    try:
        with open(f"/proc/{pid}/status", "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if line.startswith("VmSize:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        vm_size_kb = int(parts[1])
                elif line.startswith("VmRSS:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        vm_rss_kb = int(parts[1])
                elif line.startswith("RssAnon:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        anon_rss_kb = int(parts[1])
    except (OSError, ValueError):
        pass
    return vm_size_kb, vm_rss_kb, anon_rss_kb


def _read_proc_pss_kb(pid: int) -> int | None:
    try:
        with open(f"/proc/{pid}/smaps_rollup", "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if line.startswith("Pss:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        return int(parts[1])
    except (OSError, ValueError):
        pass
    return None


def _read_oom_score_adj(pid: int) -> int:
    try:
        with open(f"/proc/{pid}/oom_score_adj", "r", encoding="utf-8") as fh:
            return int(fh.read().strip())
    except (OSError, ValueError):
        return 0


def read_job_tree(
    my_pid: int,
    child_pid: int,
    child_pgid: int | None,
    ignored_pids: set[int],
    page_size: int,
) -> dict[int, ProcInfo]:
    stats: dict[int, tuple[str, str, int, int, int, int, int, int, int, int, int]] = {}
    children_by_ppid: dict[int, list[int]] = {}
    try:
        entries = os.listdir("/proc")
    except OSError:
        return {}

    for entry in entries:
        if not entry.isdigit():
            continue
        pid = int(entry)
        if pid == my_pid or pid == 1 or pid in ignored_pids:
            continue
        parsed = _read_proc_stat(pid)
        if parsed is None:
            continue
        stats[pid] = parsed
        ppid = parsed[2]
        children_by_ppid.setdefault(ppid, []).append(pid)

    roots: list[int] = []
    if child_pid in stats:
        roots.append(child_pid)
    for pid in children_by_ppid.get(my_pid, ()):
        if pid not in roots:
            roots.append(pid)
    if child_pgid is not None:
        for pid, parsed in stats.items():
            if parsed[3] == child_pgid and pid not in roots:
                roots.append(pid)

    tree_pids: set[int] = set()
    queue = list(roots)
    while queue:
        pid = queue.pop()
        if pid in tree_pids or pid == my_pid or pid == 1 or pid in ignored_pids:
            continue
        tree_pids.add(pid)
        for child in children_by_ppid.get(pid, ()):
            if child not in tree_pids:
                queue.append(child)

    result: dict[int, ProcInfo] = {}
    for pid in tree_pids:
        parsed = stats.get(pid)
        if parsed is None:
            continue
        comm, state, ppid, pgrp, utime, stime, cutime, cstime, starttime, vsize, rss_pages = parsed
        if state == "Z":
            continue
        vm_size_kb, vm_rss_kb, anon_rss_kb = _read_proc_status(pid)
        if vm_size_kb is None:
            vm_size_kb = max(0, vsize // 1024)
        if vm_rss_kb is None:
            vm_rss_kb = max(0, (rss_pages * page_size) // 1024)
        if anon_rss_kb is None:
            anon_rss_kb = vm_rss_kb
        pss_kb = _read_proc_pss_kb(pid)
        accounted_kb = pss_kb if pss_kb is not None else anon_rss_kb
        oom_score_adj = _read_oom_score_adj(pid)
        result[pid] = ProcInfo(
            pid=pid,
            comm=comm,
            state=state,
            ppid=ppid,
            pgrp=pgrp,
            utime=utime,
            stime=stime,
            cutime=cutime,
            cstime=cstime,
            starttime=starttime,
            vm_size_kb=vm_size_kb,
            vm_rss_kb=vm_rss_kb,
            anon_rss_kb=anon_rss_kb,
            accounted_kb=accounted_kb,
            oom_score_adj=oom_score_adj,
        )
    return result


def decode_wait_status(raw_status: int) -> int:
    if os.WIFEXITED(raw_status):
        return os.WEXITSTATUS(raw_status)
    if os.WIFSIGNALED(raw_status):
        return -os.WTERMSIG(raw_status)
    return 1


def write_telemetry_file(
    path: str | None,
    *,
    job_id: str,
    active: bool,
    rss_bytes: int,
    peak_rss_bytes: int,
    oom_kills: int,
    cpu_seconds: float,
    throttled_seconds: float,
) -> None:
    if not path:
        return
    parent = os.path.dirname(path)
    if parent:
        try:
            os.makedirs(parent, exist_ok=True)
        except OSError:
            return
    tmp_path = f"{path}.tmp.{os.getpid()}"
    cpu_usec = max(0, int(round(cpu_seconds * 1_000_000)))
    throttled_usec = max(0, int(round(throttled_seconds * 1_000_000)))
    content = (
        "enforcement=supervisor\n"
        f"job_id={job_id}\n"
        f"active={'1' if active else '0'}\n"
        f"rss_bytes={max(0, int(rss_bytes))}\n"
        f"peak_rss_bytes={max(0, int(peak_rss_bytes))}\n"
        f"oom_kills={max(0, int(oom_kills))}\n"
        f"cpu_usec={cpu_usec}\n"
        f"throttled_usec={throttled_usec}\n"
        f"throttled_seconds={max(0.0, throttled_seconds):.3f}\n"
    )
    try:
        with open(tmp_path, "w", encoding="utf-8") as fh:
            fh.write(content)
        os.replace(tmp_path, path)
    except OSError:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


def start_oom_annotation(
    victim: ProcInfo,
    memory_mib: int,
    job_id: str,
) -> subprocess.Popen[bytes] | None:
    if not job_id:
        return None
    agent_bin = shutil.which("buildkite-agent")
    if not agent_bin:
        return None
    body = (
        f"Process `{victim.comm}` (PID {victim.pid}) was terminated by the MagicKites "
        f"job memory supervisor after exceeding the configured {memory_mib} MiB memory limit "
        f"(total-vm: {victim.vm_size_kb} kB, anon-rss: {victim.anon_rss_kb} kB)."
    ).encode("utf-8")
    try:
        proc = subprocess.Popen(
            [agent_bin, "annotate", "--style", "warning", "--context", "magickites-oom"],
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        if proc.stdin is not None:
            try:
                proc.stdin.write(body)
                proc.stdin.close()
            except OSError:
                pass
        return proc
    except OSError:
        return None


def resolve_telemetry_file(explicit: str | None, job_id: str) -> tuple[str | None, str]:
    state_dir = os.environ.get("BK_BUNNY_TELEMETRY_STATE", "/var/lib/buildkite-agent/telemetry")
    if explicit:
        return explicit, state_dir
    env_file = os.environ.get("BK_BUNNY_TELEMETRY_LIMIT_FILE")
    if env_file:
        return env_file, state_dir
    if job_id and UUID_RE.match(job_id) and os.path.isfile(os.path.join(state_dir, "curl.conf")):
        return os.path.join(state_dir, "supervisor.state"), state_dir
    return None, state_dir


def send_signal_safe(pid: int, sig: int) -> None:
    try:
        os.kill(pid, sig)
    except (ProcessLookupError, PermissionError, OSError):
        pass


def send_signal_pg_safe(pgid: int, sig: int) -> bool:
    try:
        os.killpg(pgid, sig)
        return True
    except (ProcessLookupError, PermissionError, OSError):
        return False


def main() -> int:
    opts, cmd = parse_args(sys.argv[1:])
    cpu_millis: int | None = opts.cpu_millis
    memory_mib: int | None = opts.memory_mib
    poll_interval = opts.poll_ms / 1000.0

    my_pid = os.getpid()
    page_size = os.sysconf("SC_PAGE_SIZE")
    clk_tck = float(os.sysconf("SC_CLK_TCK"))
    libc = _load_libc()
    set_child_subreaper(libc)

    raw_job_id = os.environ.get("BUILDKITE_JOB_ID", "")
    job_id = raw_job_id if UUID_RE.match(raw_job_id) else ""
    telemetry_file, state_dir = resolve_telemetry_file(opts.telemetry_file, job_id)

    child_env = build_child_env(os.environ, cpu_millis, memory_mib)
    target_cpus = compute_cpu_affinity(cpu_millis)

    # Set up self-pipe for instant signal/SIGCHLD wakeup.
    wake_r, wake_w = os.pipe()
    os.set_blocking(wake_r, False)
    os.set_blocking(wake_w, False)
    prev_wakeup_fd = signal.set_wakeup_fd(wake_w, warn_on_full_buffer=False)

    pending_signals: list[int] = []

    def handle_term_signal(signum: int, _frame: object) -> None:
        pending_signals.append(signum)

    def handle_sigchld(_signum: int, _frame: object) -> None:
        pass

    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, handle_term_signal)
    signal.signal(signal.SIGCHLD, handle_sigchld)

    def child_preexec() -> None:
        try:
            os.setpgrp()
        except OSError:
            pass
        if libc is not None:
            try:
                libc.prctl(PR_SET_PDEATHSIG, int(signal.SIGKILL), 0, 0, 0)
            except (AttributeError, OSError, ctypes.ArgumentError):
                pass
        if target_cpus is not None:
            try:
                os.sched_setaffinity(0, target_cpus)
            except (AttributeError, OSError):
                pass

    try:
        child = subprocess.Popen(
            cmd,
            env=child_env,
            preexec_fn=child_preexec,
        )
    except OSError as error:
        print(f"bunny-limit-job: failed to launch command: {error}", file=sys.stderr)
        signal.set_wakeup_fd(prev_wakeup_fd)
        os.close(wake_r)
        os.close(wake_w)
        return 127 if isinstance(error, FileNotFoundError) else 126

    child_pid = child.pid
    child_pgid: int | None = child_pid
    ignored_pids: set[int] = {my_pid}

    # Monitoring state
    peak_rss_bytes = 0
    current_rss_bytes = 0
    oom_kills = 0
    throttled_seconds = 0.0
    total_cpu_seconds = 0.0
    cpu_rate = (cpu_millis / 1000.0) if cpu_millis is not None else 0.0
    cpu_budget = CPU_BURST_SECONDS
    paused = False
    paused_pids: set[int] = set()
    termination_requested = False

    # CPU delta tracking across process lifetimes (prevents double-counting while capturing short-lived workers)
    prev_self_ticks: dict[tuple[int, int], int] = {}
    prev_child_ticks: dict[tuple[int, int], int] = {}
    prev_ppid: dict[tuple[int, int], int] = {}
    pending_credit_by_ppid: dict[int, int] = {}

    recently_killed: dict[tuple[int, int], float] = {}
    annotated = False
    annotate_proc: subprocess.Popen[bytes] | None = None
    annotate_started_at = 0.0

    child_exited = False
    child_returncode = 0

    now = time.monotonic()
    last_tick = now
    last_telemetry_write = 0.0

    write_telemetry_file(
        telemetry_file,
        job_id=job_id,
        active=True,
        rss_bytes=0,
        peak_rss_bytes=0,
        oom_kills=0,
        cpu_seconds=0.0,
        throttled_seconds=0.0,
    )
    last_telemetry_write = now

    def resume_all(current_pids: set[int] | None = None) -> None:
        nonlocal paused
        targets = set(paused_pids)
        if current_pids:
            targets.update(current_pids)
        if child_pgid is not None:
            send_signal_pg_safe(child_pgid, signal.SIGCONT)
        for pid in targets:
            send_signal_safe(pid, signal.SIGCONT)
        paused_pids.clear()
        paused = False

    def reap_children() -> None:
        nonlocal child_exited, child_returncode, annotate_proc
        while True:
            try:
                reaped_pid, raw_status = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                break
            if reaped_pid == 0:
                break
            if reaped_pid == child_pid:
                child_exited = True
                child_returncode = decode_wait_status(raw_status)
                child.returncode = child_returncode
            elif annotate_proc is not None and reaped_pid == annotate_proc.pid:
                annotate_proc.returncode = decode_wait_status(raw_status)
                ignored_pids.discard(reaped_pid)
                annotate_proc = None

    try:
        while not child_exited:
            # Reap any exited children immediately.
            reap_children()
            if child_exited:
                break

            # Handle termination signals immediately: resume paused tree first!
            if pending_signals:
                sigs = list(pending_signals)
                pending_signals.clear()
                termination_requested = True
                tree = read_job_tree(my_pid, child_pid, child_pgid, ignored_pids, page_size)
                resume_all(set(tree.keys()))
                for sig in sigs:
                    pg_sent = child_pgid is not None and send_signal_pg_safe(child_pgid, sig)
                    if not pg_sent:
                        send_signal_safe(child_pid, sig)
                    for pid, proc in tree.items():
                        if not pg_sent or proc.pgrp != child_pgid:
                            send_signal_safe(pid, sig)

            now = time.monotonic()
            dt = max(0.0, now - last_tick)
            last_tick = now

            # Clean up expired annotation process if it hung.
            if annotate_proc is not None and (now - annotate_started_at) >= ANNOTATE_TIMEOUT_SECONDS:
                send_signal_safe(annotate_proc.pid, signal.SIGKILL)

            # Prune expired OOM victim grace entries.
            if recently_killed:
                recently_killed = {
                    k: t for k, t in recently_killed.items() if (now - t) < OOM_VICTIM_GRACE_SECONDS
                }

            tree = read_job_tree(my_pid, child_pid, child_pgid, ignored_pids, page_size)

            # Reap again in case child exited during /proc scan.
            reap_children()
            if child_exited:
                break

            # --- CPU accounting ---
            current_keys = {proc.key for proc in tree.values()}
            for dead_key in list(prev_self_ticks.keys()):
                if dead_key not in current_keys:
                    dead_total = prev_self_ticks.pop(dead_key, 0) + prev_child_ticks.pop(dead_key, 0)
                    dead_ppid = prev_ppid.pop(dead_key, 0)
                    if dead_ppid > 0 and dead_total > 0:
                        pending_credit_by_ppid[dead_ppid] = (
                            pending_credit_by_ppid.get(dead_ppid, 0) + dead_total
                        )

            delta_ticks = 0
            for proc in tree.values():
                key = proc.key
                old_self = prev_self_ticks.get(key, 0)
                if proc.self_ticks >= old_self:
                    delta_ticks += proc.self_ticks - old_self
                prev_self_ticks[key] = proc.self_ticks

                old_child = prev_child_ticks.get(key, 0)
                raw_child_delta = max(0, proc.child_ticks - old_child)
                if raw_child_delta > 0:
                    credit = min(raw_child_delta, pending_credit_by_ppid.get(proc.pid, 0))
                    if credit > 0:
                        pending_credit_by_ppid[proc.pid] -= credit
                        if pending_credit_by_ppid[proc.pid] == 0:
                            del pending_credit_by_ppid[proc.pid]
                    delta_ticks += raw_child_delta - credit
                prev_child_ticks[key] = proc.child_ticks
                prev_ppid[key] = proc.ppid

            delta_cpu_seconds = delta_ticks / clk_tck
            total_cpu_seconds += delta_cpu_seconds

            # --- Memory accounting & emulated kernel OOM killer ---
            # Use Proportional Set Size (smaps_rollup Pss) with RssAnon fallback so shared
            # executable and library pages are never double-counted across worker processes.
            total_rss_bytes = sum(proc.accounted_kb * 1024 for proc in tree.values())
            current_rss_bytes = total_rss_bytes
            if total_rss_bytes > peak_rss_bytes:
                peak_rss_bytes = total_rss_bytes

            if memory_mib is not None:
                limit_bytes = memory_mib * 1024 * 1024
                effective_rss_bytes = sum(
                    proc.accounted_kb * 1024
                    for proc in tree.values()
                    if proc.key not in recently_killed
                )
                if effective_rss_bytes > limit_bytes:
                    limit_kb = memory_mib * 1024
                    candidates = [
                        proc
                        for proc in tree.values()
                        if proc.key not in recently_killed
                        and proc.pid != my_pid
                        and proc.pid != 1
                        and proc.oom_score_adj > -1000
                    ]
                    if candidates:
                        victim = max(
                            candidates,
                            key=lambda p: (
                                p.accounted_kb + (p.oom_score_adj * limit_kb) / 1000.0,
                                p.pid != child_pid,
                                p.accounted_kb,
                                p.pid,
                            ),
                        )
                        send_signal_safe(victim.pid, signal.SIGKILL)
                        recently_killed[victim.key] = now
                        oom_kills += 1
                        sys.stderr.write(
                            f"Out of memory: Killed process {victim.pid} ({victim.comm}) "
                            f"total-vm:{victim.vm_size_kb}kB, anon-rss:{victim.anon_rss_kb}kB, "
                            f"limit:{memory_mib}MiB\n"
                        )
                        sys.stderr.flush()
                        write_telemetry_file(
                            telemetry_file,
                            job_id=job_id,
                            active=True,
                            rss_bytes=current_rss_bytes,
                            peak_rss_bytes=peak_rss_bytes,
                            oom_kills=oom_kills,
                            cpu_seconds=total_cpu_seconds,
                            throttled_seconds=throttled_seconds,
                        )
                        last_telemetry_write = now
                        if not annotated and job_id:
                            annotated = True
                            annotate_proc = start_oom_annotation(victim, memory_mib, job_id)
                            if annotate_proc is not None:
                                ignored_pids.add(annotate_proc.pid)
                                annotate_started_at = now

            # --- CPU budget throttling ---
            if cpu_millis is not None and not termination_requested:
                cpu_budget = min(CPU_BURST_SECONDS, cpu_budget + dt * cpu_rate)
                cpu_budget -= delta_cpu_seconds
                live_pids = set(tree.keys())
                if paused:
                    throttled_seconds += dt
                    if cpu_budget >= 0.0:
                        resume_all(live_pids)
                    else:
                        new_pids = live_pids - paused_pids
                        for pid in new_pids:
                            send_signal_safe(pid, signal.SIGSTOP)
                            paused_pids.add(pid)
                elif cpu_budget < 0.0 and live_pids:
                    for pid in live_pids:
                        send_signal_safe(pid, signal.SIGSTOP)
                        paused_pids.add(pid)
                    paused = True

            # Periodic telemetry snapshot while running.
            if telemetry_file and (now - last_telemetry_write) >= TELEMETRY_WRITE_INTERVAL:
                write_telemetry_file(
                    telemetry_file,
                    job_id=job_id,
                    active=True,
                    rss_bytes=current_rss_bytes,
                    peak_rss_bytes=peak_rss_bytes,
                    oom_kills=oom_kills,
                    cpu_seconds=total_cpu_seconds,
                    throttled_seconds=throttled_seconds,
                )
                last_telemetry_write = now

            # Sleep until next tick or signal/SIGCHLD wakeup.
            elapsed = time.monotonic() - now
            wait_for = max(0.0, poll_interval - elapsed)
            if wait_for > 0.0 and not pending_signals:
                try:
                    ready, _, _ = select.select([wake_r], [], [], wait_for)
                except InterruptedError:
                    ready = []
                if ready:
                    while True:
                        try:
                            if not os.read(wake_r, 64):
                                break
                        except BlockingIOError:
                            break
    finally:
        resume_all()
        if annotate_proc is not None:
            try:
                annotate_proc.wait(timeout=0.5)
            except subprocess.TimeoutExpired:
                send_signal_safe(annotate_proc.pid, signal.SIGKILL)
                try:
                    annotate_proc.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    pass
        try:
            rusage = resource.getrusage(resource.RUSAGE_CHILDREN)
            rusage_cpu = rusage.ru_utime + rusage.ru_stime
            if rusage_cpu > total_cpu_seconds:
                total_cpu_seconds = rusage_cpu
        except OSError:
            pass

        write_telemetry_file(
            telemetry_file,
            job_id=job_id,
            active=False,
            rss_bytes=0,
            peak_rss_bytes=peak_rss_bytes,
            oom_kills=oom_kills,
            cpu_seconds=total_cpu_seconds,
            throttled_seconds=throttled_seconds,
        )
        signal.set_wakeup_fd(prev_wakeup_fd)
        os.close(wake_r)
        os.close(wake_w)

    # Notify bunny-telemetry-mark when telemetry is active for this Buildkite job.
    mark_bin = os.environ.get("BK_BUNNY_TELEMETRY_MARK", "/usr/local/bin/bunny-telemetry-mark")
    if (
        job_id
        and telemetry_file
        and os.path.isfile(os.path.join(state_dir, "curl.conf"))
        and os.access(mark_bin, os.X_OK)
    ):
        try:
            marked = (
                subprocess.run(
                    [mark_bin, "finished", "--supervisor", telemetry_file],
                    stderr=subprocess.DEVNULL,
                    check=False,
                ).returncode
                == 0
            )
        except OSError:
            marked = False
        if not marked:
            print("Runner telemetry could not record finished.", file=sys.stderr)

    if child_returncode >= 0:
        return child_returncode

    signum = -child_returncode
    if signum != signal.SIGKILL:
        signal.signal(signum, signal.SIG_DFL)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, {signum})
    signal.raise_signal(signum)
    raise RuntimeError(f"Runner job limit supervisor survived signal {signum}.")


if __name__ == "__main__":
    sys.exit(main())

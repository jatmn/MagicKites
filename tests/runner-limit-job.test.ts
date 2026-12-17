import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";

const limitJob = new URL("../runner/limit-job.py", import.meta.url).pathname;
const cleanup: string[] = [];

afterEach(() => {
  for (const dir of cleanup.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

function parseKv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.trim().split("\n")) {
    const idx = line.indexOf("=");
    if (idx > 0) out[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return out;
}

test("emulated OOM killer kills only the single runaway worker while parent and 3 siblings survive", () => {
  const dir = tempDir("limit-job-oom-");
  const telemetryFile = join(dir, "supervisor.state");
  const annotateLog = join(dir, "annotate.log");
  const binDir = join(dir, "bin");
  mkdirSync(binDir);
  writeFileSync(
    join(binDir, "buildkite-agent"),
    `#!/bin/sh
printf 'args=%s\\n' "$*" > "${annotateLog}"
cat >> "${annotateLog}"
`,
    { mode: 0o755 },
  );

  // Parent spawns 3 small siblings (~2 MiB each) and 1 runaway worker (~128 MiB) under a 128 MiB limit.
  // 128 MiB gives ample headroom for 4 Python processes' shared VmRSS (~40-65 MiB across distros) while
  // guaranteeing that the 128 MiB runaway worker pushes total RSS well over the cap and is the sole victim.
  const driver = `
import subprocess, sys, time

small_code = "import time; b = bytearray(2 * 1024 * 1024); b[0::4096] = b'\\\\x01' * (len(b)//4096); time.sleep(0.8); print('sibling-ok')"
big_code = "import time; b = bytearray(128 * 1024 * 1024); b[0::4096] = b'\\\\x01' * (len(b)//4096); time.sleep(5)"

smalls = [subprocess.Popen([sys.executable, "-I", "-c", small_code], stdout=subprocess.PIPE) for _ in range(3)]
big = subprocess.Popen([sys.executable, "-I", "-c", big_code])

big_rc = big.wait(timeout=10)
print(f"big_rc={big_rc}")
for idx, p in enumerate(smalls):
    out, _ = p.communicate(timeout=10)
    print(f"sibling_{idx}={p.returncode}:{out.decode().strip()}")
`;

  const result = Bun.spawnSync(
    [
      "python3",
      "-I",
      limitJob,
      "--memory-mib",
      "128",
      "--telemetry-file",
      telemetryFile,
      "--",
      "python3",
      "-I",
      "-c",
      driver,
    ],
    {
      env: {
        PATH: `${binDir}:${process.env.PATH}`,
        BUILDKITE_JOB_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      },
    },
  );

  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  expect(result.exitCode).toBe(0);
  expect(stdout).toContain("big_rc=-9\n");
  expect(stdout).toContain("sibling_0=0:sibling-ok\n");
  expect(stdout).toContain("sibling_1=0:sibling-ok\n");
  expect(stdout).toContain("sibling_2=0:sibling-ok\n");
  expect(stderr).toMatch(
    /Out of memory: Killed process \d+ \([^)]+\) total-vm:\d+kB, anon-rss:\d+kB, limit:128MiB\n/,
  );

  const kv = parseKv(readFileSync(telemetryFile, "utf8"));
  expect(kv.enforcement).toBe("supervisor");
  expect(kv.active).toBe("0");
  expect(kv.oom_kills).toBe("1");
  expect(Number(kv.peak_rss_bytes)).toBeGreaterThan(128 * 1024 * 1024);

  expect(existsSync(annotateLog)).toBe(true);
  const annotated = readFileSync(annotateLog, "utf8");
  expect(annotated).toContain(
    "args=annotate --style warning --context magickites-oom",
  );
  expect(annotated).toContain("128 MiB");
}, 15_000);

test("does not false-OOM idle multi-worker trees whose shared VmRSS exceeds the limit while PSS stays within budget", () => {
  const dir = tempDir("limit-job-shared-pss-");
  const telemetryFile = join(dir, "supervisor.state");

  // 16 idle Python workers + parent share ~6-9 MiB of interpreter/libc pages each (~140+ MiB VmRSS total)
  // while their combined PSS/RssAnon stays around ~50 MiB, well under the 96 MiB cap.
  const driver = `
import os, subprocess, sys, time

procs = [subprocess.Popen([sys.executable, "-I", "-c", "import time; time.sleep(0.5)"]) for _ in range(16)]
time.sleep(0.25)
total_vmrss_kb = 0
for pid in [os.getpid(), *(p.pid for p in procs)]:
    with open(f"/proc/{pid}/status", "r", encoding="utf-8") as fh:
        for line in fh:
            if line.startswith("VmRSS:"):
                total_vmrss_kb += int(line.split()[1])
                break
codes = [p.wait(timeout=10) for p in procs]
print(f"total_vmrss_kb={total_vmrss_kb}")
print(f"nonzero={sum(1 for c in codes if c != 0)}")
`;

  const result = Bun.spawnSync(
    [
      "python3",
      "-I",
      limitJob,
      "--memory-mib",
      "96",
      "--telemetry-file",
      telemetryFile,
      "--",
      "python3",
      "-I",
      "-c",
      driver,
    ],
    { env: { PATH: process.env.PATH } },
  );

  expect(result.exitCode).toBe(0);
  expect(result.stderr.toString()).not.toContain("Out of memory:");
  const out = parseKv(result.stdout.toString());
  // Confirm combined VmRSS really exceeded 96 MiB so the test genuinely guards against VmRSS overcounting.
  expect(Number(out.total_vmrss_kb)).toBeGreaterThan(96 * 1024);
  expect(out.nonzero).toBe("0");

  const kv = parseKv(readFileSync(telemetryFile, "utf8"));
  expect(kv.enforcement).toBe("supervisor");
  expect(kv.active).toBe("0");
  expect(kv.oom_kills).toBe("0");
  expect(Number(kv.peak_rss_bytes)).toBeGreaterThan(0);
  expect(Number(kv.peak_rss_bytes)).toBeLessThan(96 * 1024 * 1024);
}, 15_000);

test("kills an orphaned grandchild caught by PR_SET_CHILD_SUBREAPER when it exceeds memory limit", () => {
  const dir = tempDir("limit-job-orphan-");
  const telemetryFile = join(dir, "supervisor.state");
  const pidFile = join(dir, "orphan.pid");

  const driver = `
import os, subprocess, sys, time

orphan_code = """
import os, time
with open(${JSON.stringify(pidFile)}, "w") as f:
    f.write(str(os.getpid()))
b = bytearray(128 * 1024 * 1024)
b[0::4096] = b'\\\\x01' * (len(b)//4096)
time.sleep(5)
"""
# Double-fork via intermediate child that exits immediately so grandchild is reparented to subreaper.
launcher = f"import subprocess, sys; subprocess.Popen([sys.executable, '-I', '-c', {orphan_code!r}])"
subprocess.run([sys.executable, "-I", "-c", launcher], check=True)
# Wait up to 4s for supervisor to OOM-kill the orphaned grandchild.
deadline = time.monotonic() + 4.0
orphan_pid = None
while time.monotonic() < deadline:
    if orphan_pid is None:
        try:
            with open(${JSON.stringify(pidFile)}) as f:
                raw = f.read().strip()
                if raw:
                    orphan_pid = int(raw)
        except OSError:
            pass
    if orphan_pid is not None:
        try:
            os.kill(orphan_pid, 0)
        except ProcessLookupError:
            print("orphan_killed=1")
            sys.exit(0)
    time.sleep(0.05)
print("orphan_killed=0")
sys.exit(1)
`;

  const result = Bun.spawnSync(
    [
      "python3",
      "-I",
      limitJob,
      "--memory-mib",
      "96",
      "--telemetry-file",
      telemetryFile,
      "--",
      "python3",
      "-I",
      "-c",
      driver,
    ],
    { env: { PATH: process.env.PATH } },
  );

  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("orphan_killed=1\n");
  expect(result.stderr.toString()).toContain("Out of memory: Killed process ");
  const kv = parseKv(readFileSync(telemetryFile, "utf8"));
  expect(Number(kv.oom_kills)).toBeGreaterThanOrEqual(1);
}, 15_000);

test("enforces CPU budget via SIGSTOP/SIGCONT throttling and pins CPU affinity", () => {
  const dir = tempDir("limit-job-cpu-");
  const telemetryFile = join(dir, "supervisor.state");

  // Run four busy processes for 2.5 wall seconds under a 50m (0.05 core) limit. The supervisor pins the
  // job to one CPU that other work may share. Throttling needs the job to get more than ~0.14 of that
  // CPU; four processes against M other busy tasks get about 4/(4+M), which holds until M is ~24.
  const burner = `
import os, time
aff = sorted(os.sched_getaffinity(0))

def burn():
    start = time.monotonic()
    x = 0
    while time.monotonic() - start < 2.5:
        x += 1

start_wall = time.monotonic()
start_cpu = time.process_time()
children = []
for _ in range(3):
    pid = os.fork()
    if pid == 0:
        burn()
        os._exit(0)
    children.append(pid)
burn()
elapsed_cpu = time.process_time() - start_cpu
for pid in children:
    _, _, usage = os.wait4(pid, 0)
    elapsed_cpu += usage.ru_utime + usage.ru_stime
elapsed_wall = time.monotonic() - start_wall
print(f"affinity_count={len(aff)}")
print(f"wall={elapsed_wall:.3f}")
print(f"cpu={elapsed_cpu:.3f}")
`;

  const result = Bun.spawnSync(
    [
      "python3",
      "-I",
      limitJob,
      "--cpu-millis",
      "50",
      "--telemetry-file",
      telemetryFile,
      "--",
      "python3",
      "-I",
      "-c",
      burner,
    ],
    { env: { PATH: process.env.PATH } },
  );

  expect(result.exitCode).toBe(0);
  const out = parseKv(result.stdout.toString());
  expect(Number(out.affinity_count)).toBe(1);
  // With 0.05 rate + 0.2 burst over 2.5s wall time, the whole job's CPU time should stay well below 0.6s
  // (expected ~0.33s; unthrottled it would be ~2.5s).
  expect(Number(out.cpu)).toBeLessThan(0.6);
  expect(Number(out.cpu)).toBeGreaterThan(0.15);

  const kv = parseKv(readFileSync(telemetryFile, "utf8"));
  expect(kv.enforcement).toBe("supervisor");
  expect(kv.active).toBe("0");
  expect(Number(kv.throttled_seconds)).toBeGreaterThan(0.2);
  expect(Number(kv.throttled_usec)).toBeGreaterThan(200_000);
  expect(Number(kv.cpu_usec)).toBeGreaterThan(100_000);

  // When host has >= 2 CPUs, --cpu-millis 1500 pins to ceil(1500/1000) = 2 CPUs.
  const hostCpus = cpus().length;
  const affCheck = Bun.spawnSync(
    [
      "python3",
      "-I",
      limitJob,
      "--cpu-millis",
      "1500",
      "--",
      "python3",
      "-I",
      "-c",
      "import os; print(len(os.sched_getaffinity(0)))",
    ],
    { env: { PATH: process.env.PATH } },
  );
  expect(affCheck.exitCode).toBe(0);
  expect(Number(affCheck.stdout.toString().trim())).toBe(Math.min(2, hostCpus));
}, 15_000);

test("sets unset toolchain size hints, respects pipeline overrides, and keeps RLIMIT_AS off", () => {
  const probe = `
import json, os, resource
keys = [
    "CARGO_BUILD_JOBS",
    "MAKEFLAGS",
    "CMAKE_BUILD_PARALLEL_LEVEL",
    "DOTNET_PROCESSOR_COUNT",
    "MAGICKITES_MEMORY_LIMIT_MIB",
    "GOMEMLIMIT",
    "NODE_OPTIONS",
    "DOTNET_GCHeapHardLimit",
    "JAVA_TOOL_OPTIONS",
    "BK_BUNNY_LIMIT_ENFORCEMENT",
    "BK_BUNNY_LIMIT_SUPERVISED",
]
data = {k: os.environ.get(k) for k in keys}
data["rlimit_as"] = list(resource.getrlimit(resource.RLIMIT_AS))
print(json.dumps(data))
`;

  // 1. Both CPU and memory limits, no overrides.
  const defaults = Bun.spawnSync(
    [
      "python3",
      "-I",
      limitJob,
      "--cpu-millis",
      "1500",
      "--memory-mib",
      "1024",
      "--",
      "python3",
      "-I",
      "-c",
      probe,
    ],
    { env: { PATH: process.env.PATH } },
  );
  expect(defaults.exitCode).toBe(0);
  const d = JSON.parse(defaults.stdout.toString());
  expect(d).toMatchObject({
    CARGO_BUILD_JOBS: "2",
    MAKEFLAGS: "-j2",
    CMAKE_BUILD_PARALLEL_LEVEL: "2",
    DOTNET_PROCESSOR_COUNT: "2",
    MAGICKITES_MEMORY_LIMIT_MIB: "1024",
    GOMEMLIMIT: "921MiB",
    NODE_OPTIONS: "--max-old-space-size=768",
    DOTNET_GCHeapHardLimit: (768 * 1024 * 1024).toString(16),
    JAVA_TOOL_OPTIONS: "-XX:MaxRAM=1024m -XX:ActiveProcessorCount=2",
    BK_BUNNY_LIMIT_ENFORCEMENT: "supervisor",
    BK_BUNNY_LIMIT_SUPERVISED: "1",
  });
  expect(d.rlimit_as[0]).toBe(-1);

  // 2. Pipeline overrides win for every hint.
  const overrides = {
    CARGO_BUILD_JOBS: "7",
    MAKEFLAGS: "-j1 --silent",
    CMAKE_BUILD_PARALLEL_LEVEL: "4",
    DOTNET_PROCESSOR_COUNT: "4",
    MAGICKITES_MEMORY_LIMIT_MIB: "512",
    GOMEMLIMIT: "400MiB",
    NODE_OPTIONS: "--max-old-space-size=256",
    DOTNET_GCHeapHardLimit: "10000000",
    JAVA_TOOL_OPTIONS: "-Xmx256m",
  };
  const overridden = Bun.spawnSync(
    [
      "python3",
      "-I",
      limitJob,
      "--cpu-millis",
      "1500",
      "--memory-mib",
      "1024",
      "--",
      "python3",
      "-I",
      "-c",
      probe,
    ],
    { env: { PATH: process.env.PATH, ...overrides } },
  );
  expect(overridden.exitCode).toBe(0);
  expect(JSON.parse(overridden.stdout.toString())).toMatchObject(overrides);

  // 3. CPU-only leaves memory hints unset.
  const cpuOnly = Bun.spawnSync(
    [
      "python3",
      "-I",
      limitJob,
      "--cpu-millis",
      "2000",
      "--",
      "python3",
      "-I",
      "-c",
      probe,
    ],
    { env: { PATH: process.env.PATH } },
  );
  expect(cpuOnly.exitCode).toBe(0);
  expect(JSON.parse(cpuOnly.stdout.toString())).toMatchObject({
    CARGO_BUILD_JOBS: "2",
    MAKEFLAGS: "-j2",
    JAVA_TOOL_OPTIONS: "-XX:ActiveProcessorCount=2",
    MAGICKITES_MEMORY_LIMIT_MIB: null,
    GOMEMLIMIT: null,
    NODE_OPTIONS: null,
    DOTNET_GCHeapHardLimit: null,
  });

  // 4. Memory-only leaves CPU hints unset.
  const memOnly = Bun.spawnSync(
    [
      "python3",
      "-I",
      limitJob,
      "--memory-mib",
      "512",
      "--",
      "python3",
      "-I",
      "-c",
      probe,
    ],
    { env: { PATH: process.env.PATH } },
  );
  expect(memOnly.exitCode).toBe(0);
  expect(JSON.parse(memOnly.stdout.toString())).toMatchObject({
    CARGO_BUILD_JOBS: null,
    MAKEFLAGS: null,
    CMAKE_BUILD_PARALLEL_LEVEL: null,
    DOTNET_PROCESSOR_COUNT: null,
    MAGICKITES_MEMORY_LIMIT_MIB: "512",
    GOMEMLIMIT: "460MiB",
    NODE_OPTIONS: "--max-old-space-size=384",
    JAVA_TOOL_OPTIONS: "-XX:MaxRAM=512m",
  });
});

test("resumes a SIGSTOP-throttled job tree before forwarding SIGTERM so cancellation completes cleanly", async () => {
  const dir = tempDir("limit-job-sigterm-");
  const marker = join(dir, "cancelled");
  const telemetryFile = join(dir, "supervisor.state");

  const worker = `
import signal, sys

def on_term(_sig, _frame):
    with open(${JSON.stringify(marker)}, "w") as f:
        f.write("clean-cancel\\n")
    sys.exit(42)

signal.signal(signal.SIGTERM, on_term)
x = 0
while True:
    x += 1
`;

  const proc = Bun.spawn(
    [
      "python3",
      "-I",
      limitJob,
      "--cpu-millis",
      "100",
      "--telemetry-file",
      telemetryFile,
      "--",
      "python3",
      "-I",
      "-c",
      worker,
    ],
    { env: { PATH: process.env.PATH } },
  );

  // Give the burner >350ms to burn its 0.2s burst and enter SIGSTOP throttling.
  await Bun.sleep(450);
  proc.kill("SIGTERM");

  const exitCode = await Promise.race([
    proc.exited,
    Bun.sleep(3000).then(() => {
      proc.kill("SIGKILL");
      return -999;
    }),
  ]);

  expect(exitCode).toBe(42);
  expect(readFileSync(marker, "utf8")).toBe("clean-cancel\n");
  const kv = parseKv(readFileSync(telemetryFile, "utf8"));
  expect(kv.active).toBe("0");
});

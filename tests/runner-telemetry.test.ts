import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const reporter = new URL("../runner/telemetry.sh", import.meta.url).pathname;
const mark = new URL("../runner/telemetry-mark.sh", import.meta.url).pathname;
const job = "0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f";
const token = "fixture-telemetry-token";
const cleanup: string[] = [];
afterEach(() => {
  for (const directory of cleanup.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** Fake cgroup, /proc and builds trees, and a curl that records each request and can run a step between rounds. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "runner-telemetry-"));
  cleanup.push(root);
  const dirs = Object.fromEntries(
    ["cgroup", "proc", "builds", "state", "bin", "posts"].map((name) => {
      const path = join(root, name);
      mkdirSync(path, { recursive: true });
      return [name, path];
    }),
  ) as Record<"cgroup" | "proc" | "builds" | "state" | "bin" | "posts", string>;
  writeFileSync(join(dirs.cgroup, "memory.current"), "1000\n");
  writeFileSync(
    join(dirs.cgroup, "memory.events"),
    "low 0\nhigh 0\noom 2\noom_kill 2\n",
  );
  writeFileSync(
    join(dirs.cgroup, "cpu.stat"),
    "usage_usec 5000000\nuser_usec 4000000\nthrottled_usec 1500000\n",
  );
  writeFileSync(
    join(dirs.cgroup, "memory.pressure"),
    "some avg10=1.25 avg60=0.50 avg300=0.10 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
  );
  for (const [pid, name] of [
    ["1", "buildkite-agent"],
    ["20", "node"],
    ["21", "bash"],
    ["22", "bad name"],
    ["23", "bunny-telemetry"],
  ] as const) {
    mkdirSync(join(dirs.proc, pid));
    writeFileSync(join(dirs.proc, pid, "comm"), `${name}\n`);
  }
  writeFileSync(join(dirs.builds, "file"), "x".repeat(5000));
  // The fake curl copies its config, payload and environment, runs $ON_POST with the call number, and answers 503 for
  // the calls in $FAIL_CALLS, 400 for those in $REFUSE_CALLS and 204 otherwise.
  writeFileSync(
    join(dirs.bin, "curl"),
    `#!/bin/sh
n=$(ls "${dirs.posts}" | grep -c '^payload-'); n=$((n + 1))
env > "${dirs.posts}/env-$n"
while [ $# -gt 0 ]; do
  case $1 in --config) cp "$2" "${dirs.posts}/config-$n"; shift ;; --data-binary) cp "\${2#@}" "${dirs.posts}/payload-$n.json"; shift ;; --write-out|--output|--max-time|--connect-timeout) shift ;; esac
  shift
done
[ -n "\${ON_POST-}" ] && sh "$ON_POST" "$n"
case " \${FAIL_CALLS-} " in *" $n "*) printf 503; exit 0 ;; esac
case " \${REFUSE_CALLS-} " in *" $n "*) printf 400; exit 0 ;; esac
printf 204
`,
    { mode: 0o755 },
  );
  const run = (env: Record<string, string> = {}, bootstrap?: string) =>
    Bun.spawnSync(["sh", reporter, ...(bootstrap ? ["--supervisor"] : [])], {
      ...(bootstrap ? { stdin: Buffer.from(bootstrap + "\n") } : {}),
      env: {
        PATH: `${dirs.bin}:${process.env.PATH}`,
        BK_BUNNY_TELEMETRY_URL: "https://ci-admin.example.test/v1/telemetry",
        BK_BUNNY_TELEMETRY_TOKEN: token,
        BUNNYNET_MC_PODID: "pod-1",
        BK_BUNNY_TELEMETRY_STATE: dirs.state,
        BK_BUNNY_TELEMETRY_CGROUP: dirs.cgroup,
        BK_BUNNY_TELEMETRY_PROC: dirs.proc,
        BK_BUNNY_TELEMETRY_BUILDS: dirs.builds,
        BK_BUNNY_TELEMETRY_INTERVAL: "0",
        BK_BUNNY_TELEMETRY_ROUNDS: "1",
        ...env,
      },
    });
  const payloads = () =>
    readdirSync(dirs.posts)
      .filter((name) => name.startsWith("payload-"))
      .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]))
      .map((name) => JSON.parse(readFileSync(join(dirs.posts, name), "utf8")));
  /** A shell line that runs the hooks' mark script for a job, as a hook would. */
  const marks = (job: string, ...events: string[]) =>
    events
      .map(
        (event) =>
          `BK_BUNNY_TELEMETRY_STATE="${dirs.state}" BK_BUNNY_TELEMETRY_CGROUP="${dirs.cgroup}" BUILDKITE_JOB_ID=${job} sh "${mark}" ${event}`,
      )
      .join("\n");
  return { ...dirs, root, run, payloads, marks };
}

test("does nothing unless the manager set it up", () => {
  const f = fixture();
  expect(f.run({ BK_BUNNY_TELEMETRY_TOKEN: "" }).exitCode).toBe(0);
  expect(f.run({ BUNNYNET_MC_PODID: "" }).exitCode).toBe(0);
  expect(f.payloads()).toEqual([]);
});

test("reports the container's numbers and leftover executables, with the token only in the curl config", () => {
  const f = fixture();
  expect(f.run().exitCode).toBe(0);
  const [payload] = f.payloads();
  expect(payload).toEqual({
    pod: "pod-1",
    sample: {
      memoryBytes: 1000,
      memoryPressure: 1.25,
      oomKills: 2,
      throttledSeconds: 1.5,
      buildsBytes: expect.any(Number),
      leftovers: ["node"],
    },
    job: null,
    finished: [],
  });
  expect(payload.sample.buildsBytes).toBeGreaterThanOrEqual(4096);
  expect(readFileSync(join(f.posts, "config-1"), "utf8")).toContain(
    `Authorization: Bearer ${token}`,
  );
  expect(readFileSync(join(f.posts, "payload-1.json"), "utf8")).not.toContain(
    token,
  );
  // Nothing the reporter starts gets the token in its environment.
  expect(readFileSync(join(f.posts, "env-1"), "utf8")).not.toContain(token);
});

test("reports back-to-back jobs once each, measuring the one it saw run, and keeps records until they are taken", () => {
  const f = fixture();
  const other = "1f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f";
  const step = join(f.root, "step.sh");
  writeFileSync(
    step,
    `case $1 in
  1) ${f.marks(job, "job-start", "checkout-start", "checkout-end").replaceAll("\n", "; ")} ;;
  2) printf '6000000\\n' > "${f.cgroup}/memory.current"; ${f.marks(job, "finished").replaceAll("\n", "; ")}; ${f.marks(other, "job-start", "finished").replaceAll("\n", "; ")} ;;
esac
exit 0
`,
  );
  // The third report isn't taken, the fourth is.
  const result = f.run({
    BK_BUNNY_TELEMETRY_ROUNDS: "5",
    ON_POST: step,
    FAIL_CALLS: "3",
  });
  expect(result.exitCode).toBe(0);
  expect(result.stderr.toString()).toContain(
    "Runner telemetry report failed (HTTP 503).",
  );
  expect(result.stderr.toString()).not.toContain(token);
  const [first, second, third, fourth, fifth] = f.payloads();
  expect(first).toMatchObject({ job: null, finished: [] });
  expect(second).toMatchObject({
    job: { id: job, peakMemoryBytes: 1000, cpuSeconds: 0 },
    sample: { leftovers: [] },
  });
  const records = [
    // The memory sample after the other job ran isn't this job's, so its peak is the one seen while it ran.
    expect.objectContaining({
      id: job,
      peakMemoryBytes: 1000,
      cpuSeconds: 0,
      oomKills: 0,
      diskGrowthBytes: null,
      checkoutSeconds: expect.any(Number),
    }),
    // Started and finished between two reports: recorded, but with no measurements.
    expect.objectContaining({
      id: other,
      peakMemoryBytes: null,
      cpuSeconds: null,
      diskGrowthBytes: null,
    }),
  ];
  expect(third.finished).toEqual(expect.arrayContaining(records));
  expect(third.finished).toHaveLength(2);
  expect(fourth.finished).toEqual(third.finished);
  expect(fifth).toMatchObject({ job: null, finished: [] });
});

test("a job's record keeps its own counters when the next job starts before the next report", () => {
  const f = fixture();
  const next = "2f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f";
  const step = join(f.root, "step.sh");
  const cpu = (usec: number) =>
    `printf 'usage_usec ${usec}\\nthrottled_usec 1500000\\n' > "${f.cgroup}/cpu.stat"`;
  writeFileSync(
    step,
    `case $1 in
  1) ${f.marks(job, "job-start").replaceAll("\n", "; ")} ;;
  2) ${cpu(7_000_000)}; ${f.marks(job, "finished").replaceAll("\n", "; ")}; ${cpu(9_000_000)}; ${f.marks(next, "job-start").replaceAll("\n", "; ")} ;;
esac
exit 0
`,
  );
  expect(
    f.run({ BK_BUNNY_TELEMETRY_ROUNDS: "3", ON_POST: step }).exitCode,
  ).toBe(0);
  const third = f.payloads()[2];
  // Two seconds of CPU were the first job's; the next job's are its own, and the builds directory is now the next job's.
  expect(third.finished).toEqual([
    expect.objectContaining({ id: job, cpuSeconds: 2, diskGrowthBytes: null }),
  ]);
  expect(third.job).toMatchObject({ id: next, cpuSeconds: 0 });
});

test("a short job between two reports keeps the builds directory out of the previous job's record", () => {
  const f = fixture();
  const short = "3f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f";
  const step = join(f.root, "step.sh");
  writeFileSync(
    step,
    `case $1 in
  1) ${f.marks(job, "job-start").replaceAll("\n", "; ")} ;;
  2) ${f.marks(job, "finished").replaceAll("\n", "; ")}; ${f.marks(short, "job-start", "finished").replaceAll("\n", "; ")} ;;
esac
exit 0
`,
  );
  expect(
    f.run({ BK_BUNNY_TELEMETRY_ROUNDS: "3", ON_POST: step }).exitCode,
  ).toBe(0);
  const records = f.payloads()[2].finished as Array<{
    id: string;
    diskGrowthBytes: number | null;
    cpuSeconds: number | null;
  }>;
  expect(records.find(({ id }) => id === job)).toMatchObject({
    diskGrowthBytes: null,
    cpuSeconds: 0,
  });
});

test("a job that starts during the builds-directory walk keeps its writes out of the previous job's record", () => {
  const f = fixture();
  const next = "4f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f";
  const flag = join(f.root, "start-during-du");
  // A du that, once flagged, starts the next job while it walks the tree.
  writeFileSync(
    join(f.bin, "du"),
    `#!/bin/sh
if [ -f "${flag}" ]; then rm -f "${flag}"; ${f.marks(next, "job-start").replaceAll("\n", "; ")}; fi
printf '8\\t%s\\n' "$3"
`,
    { mode: 0o755 },
  );
  const step = join(f.root, "step.sh");
  writeFileSync(
    step,
    `case $1 in
  1) ${f.marks(job, "job-start").replaceAll("\n", "; ")} ;;
  2) ${f.marks(job, "finished").replaceAll("\n", "; ")}; : > "${flag}" ;;
esac
exit 0
`,
  );
  expect(
    f.run({ BK_BUNNY_TELEMETRY_ROUNDS: "3", ON_POST: step }).exitCode,
  ).toBe(0);
  const third = f.payloads()[2];
  expect(third.finished).toEqual([
    expect.objectContaining({ id: job, cpuSeconds: 0, diskGrowthBytes: null }),
  ]);
});

test("a hook's temporary job file is left for the hook to rename", () => {
  const f = fixture();
  mkdirSync(join(f.state, "jobs"), { recursive: true });
  writeFileSync(join(f.state, "jobs", `${job}.tmp`), "started=1\n");
  expect(f.run().exitCode).toBe(0);
  expect(existsSync(join(f.state, "jobs", `${job}.tmp`))).toBe(true);
});

test("an outage longer than three jobs still sends every record, three at a time", () => {
  const f = fixture();
  const ids = [1, 2, 3, 4].map(
    (n) => `${n}f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f`,
  );
  const step = join(f.root, "step.sh");
  writeFileSync(
    step,
    `[ "$1" = 1 ] && { ${ids.map((id) => f.marks(id, "job-start", "finished").replaceAll("\n", "; ")).join("; ")}; }; exit 0\n`,
  );
  expect(
    f.run({ BK_BUNNY_TELEMETRY_ROUNDS: "5", ON_POST: step, FAIL_CALLS: "2" })
      .exitCode,
  ).toBe(0);
  const [, second, third, fourth, fifth] = f.payloads();
  const sent = (payload: { finished: Array<{ id: string }> }) =>
    payload.finished.map(({ id }) => id);
  expect(sent(second)).toHaveLength(3);
  // The failed batch is sent again, then the fourth record, then nothing.
  expect(sent(third)).toEqual(sent(second));
  expect([...sent(third), ...sent(fourth)].sort()).toEqual([...ids].sort());
  expect(sent(fifth)).toEqual([]);
});

test("a record the manager refuses as malformed is dropped rather than resent forever", () => {
  const f = fixture();
  const step = join(f.root, "step.sh");
  writeFileSync(
    step,
    `[ "$1" = 1 ] && { ${f.marks(job, "job-start", "finished").replaceAll("\n", "; ")}; }; exit 0\n`,
  );
  expect(
    f.run({ BK_BUNNY_TELEMETRY_ROUNDS: "3", ON_POST: step, REFUSE_CALLS: "2" })
      .exitCode,
  ).toBe(0);
  const [, second, third] = f.payloads();
  expect(second.finished).toHaveLength(1);
  expect(third.finished).toEqual([]);
});

test("the hooks' mark script keeps one file per job, and does nothing with telemetry off", () => {
  const f = fixture();
  // The reporter's config and jobs directory mark telemetry as on.
  writeFileSync(join(f.state, "curl.conf"), "");
  mkdirSync(join(f.state, "jobs"));
  const call = (event: string, env: Record<string, string> = {}) =>
    Bun.spawnSync(["sh", mark, event], {
      env: {
        PATH: process.env.PATH,
        BK_BUNNY_TELEMETRY_STATE: f.state,
        BUILDKITE_JOB_ID: job,
        ...env,
      },
    }).exitCode;
  // The hook can report a skipped write once telemetry is enabled.
  expect(call("checkout-start")).toBe(1);
  expect(call("job-start")).toBe(0);
  expect(readFileSync(join(f.state, "current"), "utf8")).toBe(`${job}\n`);
  expect(call("checkout-start")).toBe(0);
  expect(call("finished", { BK_BUNNY_TELEMETRY_CGROUP: f.cgroup })).toBe(0);
  const lines = readFileSync(join(f.state, "jobs", job), "utf8")
    .trim()
    .split("\n");
  expect(lines.map((line) => line.split("=")[0])).toEqual([
    "started",
    "checkout-start",
    "cpu-usec",
    "oom-kill",
    "throttled-usec",
    "finished",
  ]);
  // The container's counters as the job ended.
  expect(lines.slice(2, 5)).toEqual([
    "cpu-usec=5000000",
    "oom-kill=2",
    "throttled-usec=1500000",
  ]);
  expect(existsSync(join(f.state, "current"))).toBe(false);
  // A job ID that isn't one is ignored; so is everything with telemetry off.
  expect(call("job-start", { BUILDKITE_JOB_ID: "../../etc" })).toBe(0);
  expect(readdirSync(join(f.state, "jobs"))).toEqual([job]);
  rmSync(join(f.state, "curl.conf"));
  expect(
    call("job-start", {
      BUILDKITE_JOB_ID: "2f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f",
    }),
  ).toBe(0);
  expect(readdirSync(join(f.state, "jobs"))).toEqual([job]);
});

test("each global hook marks its own job phase", () => {
  const hooks = new URL("../runner/hooks/", import.meta.url).pathname;
  const events = Object.fromEntries(
    readdirSync(hooks).map((name) => [
      name,
      readFileSync(join(hooks, name), "utf8").match(
        /bunny-telemetry-mark (\S+)/,
      )![1],
    ]),
  );
  expect(events).toEqual({
    environment: "job-start",
    "pre-checkout": "checkout-start",
    "post-checkout": "checkout-end",
    "pre-artifact": "artifact-start",
    "post-artifact": "artifact-end",
    "pre-exit": "finished",
  });
});

test("reports the supervised job's own OOM delta even if it ended between samples", () => {
  const f = fixture();
  const leaf = join(f.cgroup, "job");
  mkdirSync(leaf);
  const oomEvents = join(leaf, "memory.events");
  writeFileSync(oomEvents, "oom_kill 2\n");
  writeFileSync(join(f.state, "curl.conf"), "");
  mkdirSync(join(f.state, "jobs"));
  const call = (...args: string[]) =>
    Bun.spawnSync(["sh", mark, ...args], {
      env: {
        PATH: process.env.PATH,
        BK_BUNNY_TELEMETRY_STATE: f.state,
        BK_BUNNY_TELEMETRY_CGROUP: f.cgroup,
        BK_BUNNY_JOB_MEMORY_CGROUP: leaf,
        BUILDKITE_JOB_ID: job,
      },
    }).exitCode;
  expect(call("job-start")).toBe(0);
  expect(call("finished")).toBe(0);
  expect(readFileSync(join(f.state, "current"), "utf8")).toBe(`${job}\n`);
  expect(readFileSync(join(f.state, "jobs", job), "utf8")).not.toContain(
    "finished=",
  );

  writeFileSync(oomEvents, "oom_kill 5\n");
  expect(call("finished", leaf)).toBe(0);
  expect(existsSync(join(f.state, "current"))).toBe(false);
  expect(f.run().exitCode).toBe(0);
  expect(f.payloads()[0]).toMatchObject({
    job: null,
    finished: [
      expect.objectContaining({
        id: job,
        finishedAt: expect.any(Number),
        oomKills: 3,
        cpuSeconds: null,
      }),
    ],
  });
});

test.each([
  [true, false],
  [false, false],
  [true, true],
  [false, true],
])(
  "uses matching quota counters with CPU attachment %s and memory supervision %s",
  (attached, supervised) => {
    const f = fixture();
    const leaf = join(f.cgroup, "job");
    mkdirSync(leaf);
    const stat = join(leaf, "cpu.stat");
    writeFileSync(stat, `throttled_usec ${4_500_000}\n`);
    const step = join(f.root, "step");
    writeFileSync(
      step,
      `
${attached ? "" : "unset BK_BUNNY_JOB_CPU_CGROUP"}
${supervised ? `export BK_BUNNY_JOB_MEMORY_CGROUP="${leaf}"` : ""}
case "$1" in
  1) ${f.marks(job, "job-start")} ;;
  2) printf 'throttled_usec %s\\n' ${7_500_000} > "${stat}"
     printf 'usage_usec %s\\nthrottled_usec %s\\n' ${5_000_000} ${2_500_000} > "${join(f.cgroup, "cpu.stat")}"
     ${supervised ? "unset BK_BUNNY_JOB_CPU_CGROUP;" : ""}
     ${f.marks(job, "finished")}${supervised ? ` "${leaf}"` : ""} ;;
esac
`,
    );
    const result = f.run({
      ON_POST: step,
      BK_BUNNY_TELEMETRY_ROUNDS: "3",
      BK_BUNNY_JOB_CPU_CGROUP: leaf,
    });
    expect(result.exitCode).toBe(0);
    const [first, running, finished] = f.payloads();
    expect(running.sample.throttledSeconds).toBe(attached ? 4.5 : 1.5);
    expect(finished.sample.throttledSeconds).toBe(attached ? 7.5 : 2.5);
    expect(first.sample).toMatchObject({
      memoryBytes: 1000,
      throttledSeconds: 1.5,
    });
    expect(finished.finished).toEqual([
      expect.objectContaining({ id: job, throttledSeconds: attached ? 3 : 1 }),
    ]);
  },
);

test("a brief job that cannot attach switches the sampled counter back to the pod", () => {
  const f = fixture();
  const leaf = join(f.cgroup, "job");
  mkdirSync(leaf);
  writeFileSync(join(leaf, "cpu.stat"), `throttled_usec ${4_500_000}\n`);
  const step = join(f.root, "step");
  const unattached = crypto.randomUUID();
  writeFileSync(
    step,
    `case "$1" in
  1)
     ${f.marks(job, "job-start", "finished")}
     ;;
  2) unset BK_BUNNY_JOB_CPU_CGROUP
     ${f.marks(unattached, "job-start", "finished")}
     ;;
esac
`,
  );
  const result = f.run({
    ON_POST: step,
    BK_BUNNY_TELEMETRY_ROUNDS: "3",
    BK_BUNNY_JOB_CPU_CGROUP: leaf,
  });
  expect(result.exitCode).toBe(0);
  expect(f.payloads().map(({ sample }) => sample.throttledSeconds)).toEqual([
    1.5, 4.5, 1.5,
  ]);
});

test("leftovers deduplicates and caps at 10 unique names in pure POSIX sh without sort or head", () => {
  const f = fixture();
  // Create 12 unique leftover executables plus duplicates; block sort and head to prove zero forks to them.
  for (let i = 1; i <= 12; i++) {
    mkdirSync(join(f.proc, `${100 + i}`));
    writeFileSync(join(f.proc, `${100 + i}`, "comm"), `worker-${i}\n`);
  }
  mkdirSync(join(f.proc, "200"));
  writeFileSync(join(f.proc, "200", "comm"), "worker-1\n");
  mkdirSync(join(f.proc, "201"));
  writeFileSync(join(f.proc, "201", "comm"), "node\n");
  for (const tool of ["sort", "head"]) {
    writeFileSync(
      join(f.bin, tool),
      `#!/bin/sh\necho "unexpected ${tool} invocation" >&2\nexit 99\n`,
      { mode: 0o755 },
    );
  }
  const result = f.run();
  expect(result.exitCode).toBe(0);
  expect(result.stderr.toString()).not.toContain("unexpected");
  const [{ sample }] = f.payloads();
  expect(sample.leftovers).toHaveLength(10);
  expect(new Set(sample.leftovers).size).toBe(10);
});

test("reports supervisor stats and enforcement mode when cgroup v2 files are absent", () => {
  const f = fixture();
  const emptyCgroup = join(f.root, "no-cgroup");
  mkdirSync(emptyCgroup);
  const supFile = join(f.state, "supervisor.state");
  const shortJob = "5f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f";
  const step = join(f.root, "step.sh");
  writeFileSync(
    step,
    `case "$1" in
  1)
    cat > "${supFile}" <<'EOF'
enforcement=supervisor
job_id=${job}
active=1
rss_bytes=33554432
peak_rss_bytes=50331648
oom_kills=1
cpu_usec=2500000
throttled_usec=750000
throttled_seconds=0.750
EOF
    BK_BUNNY_TELEMETRY_STATE="${f.state}" BK_BUNNY_TELEMETRY_CGROUP="${emptyCgroup}" BK_BUNNY_LIMIT_SUPERVISED=1 BUILDKITE_JOB_ID=${job} sh "${mark}" job-start
    ;;
  2)
    # pre-exit skips when limit-supervised=1 so bunny-limit-job writes the final metrics.
    BK_BUNNY_TELEMETRY_STATE="${f.state}" BK_BUNNY_TELEMETRY_CGROUP="${emptyCgroup}" BUILDKITE_JOB_ID=${job} sh "${mark}" finished
    cat > "${supFile}" <<'EOF'
enforcement=supervisor
job_id=${job}
active=0
rss_bytes=0
peak_rss_bytes=67108864
oom_kills=1
cpu_usec=3200000
throttled_usec=1250000
throttled_seconds=1.250
EOF
    BK_BUNNY_TELEMETRY_STATE="${f.state}" BK_BUNNY_TELEMETRY_CGROUP="${emptyCgroup}" BUILDKITE_JOB_ID=${job} sh "${mark}" finished --supervisor "${supFile}"
    # Also simulate a short supervised job that starts and finishes between samples.
    cat > "${supFile}" <<'EOF'
enforcement=supervisor
job_id=${shortJob}
active=0
rss_bytes=0
peak_rss_bytes=16777216
oom_kills=2
cpu_usec=500000
throttled_usec=250000
throttled_seconds=0.250
EOF
    BK_BUNNY_TELEMETRY_STATE="${f.state}" BK_BUNNY_TELEMETRY_CGROUP="${emptyCgroup}" BK_BUNNY_LIMIT_SUPERVISED=1 BUILDKITE_JOB_ID=${shortJob} sh "${mark}" job-start
    BK_BUNNY_TELEMETRY_STATE="${f.state}" BK_BUNNY_TELEMETRY_CGROUP="${emptyCgroup}" BUILDKITE_JOB_ID=${shortJob} sh "${mark}" finished --supervisor "${supFile}"
    ;;
esac
exit 0
`,
  );

  const result = f.run({
    BK_BUNNY_TELEMETRY_CGROUP: emptyCgroup,
    BK_BUNNY_LIMIT_ENFORCEMENT: "supervisor",
    BK_BUNNY_TELEMETRY_ROUNDS: "3",
    ON_POST: step,
  });
  expect(result.exitCode).toBe(0);
  const [idle, running, finished] = f.payloads();
  expect(idle.sample).toMatchObject({
    memoryBytes: null,
    oomKills: null,
    throttledSeconds: null,
    limitEnforcement: "supervisor",
  });
  expect(running.sample).toMatchObject({
    memoryBytes: 33554432,
    oomKills: 1,
    throttledSeconds: 0.75,
    limitEnforcement: "supervisor",
  });
  expect(running.job).toEqual({
    id: job,
    peakMemoryBytes: 50331648,
    cpuSeconds: 2.5,
  });
  expect(finished.sample).toMatchObject({
    oomKills: 3,
    throttledSeconds: 1.5,
    limitEnforcement: "supervisor",
  });
  expect(finished.finished).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: job,
        peakMemoryBytes: 67108864,
        cpuSeconds: 3.2,
        oomKills: 1,
        throttledSeconds: 1.25,
      }),
      expect.objectContaining({
        id: shortJob,
        peakMemoryBytes: 16777216,
        cpuSeconds: 0.5,
        oomKills: 2,
        throttledSeconds: 0.25,
      }),
    ]),
  );
});

test("reports unenforced limit status when configured limits could not be enforced", () => {
  const f = fixture();
  expect(f.run({ BK_BUNNY_LIMIT_ENFORCEMENT: "none" }).exitCode).toBe(0);
  const [payload] = f.payloads();
  expect(payload.sample.limitEnforcement).toBe("none");
});

test("the supervisor rotates before reporting and keeps both credentials out of curl arguments and disk", () => {
  const f = fixture();
  const original = "a".repeat(43);
  const replacement = "b".repeat(43);
  writeFileSync(
    join(f.bin, "curl"),
    `#!/bin/sh
args="$*"
input=$(cat)
case "$args $(env)" in *"${original}"*|*"${replacement}"*) exit 1 ;; esac
case "$input" in *"X-MagicKites-Runner-Id: runner-a"*"X-MagicKites-App-Id: app-a"*) ;; *) exit 1 ;; esac
case "$args" in
    *https://ci.example.test/v1/runner/renew)
        case $input in *"Bearer ${original}"*) printf 'renew\\n' >> "${f.posts}/requests"; printf %s '${replacement}' ;; esac ;;
    *https://ci.example.test/v1/runner/telemetry)
        case $input in *"Bearer ${replacement}"*) printf 'report\\n' >> "${f.posts}/requests"; printf 204 ;; esac ;;
esac
`,
    { mode: 0o755 },
  );
  const env = {
    MAGICKITES_MANAGER_URL: "https://ci.example.test",
    MAGICKITES_RUNNER_ID: "runner-a",
    BUNNYNET_MC_APPID: "app-a",
    BK_BUNNY_TELEMETRY_ROUNDS: "2",
    BK_BUNNY_TELEMETRY_URL: "",
    BK_BUNNY_TELEMETRY_TOKEN: "",
  };
  expect(
    f.run(
      { ...env, MAGICKITES_MANAGER_URL: "http://ci.example.test" },
      original,
    ).exitCode,
  ).toBe(0);
  expect(existsSync(join(f.posts, "requests"))).toBe(false);
  const result = f.run(env, original);
  expect(result.exitCode).toBe(0);
  expect(result.stderr.toString()).toBe("");
  // The hooks use this file as their telemetry-enabled marker. It must never hold a supervisor token.
  expect(
    Bun.spawnSync(["sh", mark, "job-start"], {
      env: {
        PATH: process.env.PATH,
        BK_BUNNY_TELEMETRY_STATE: f.state,
        BUILDKITE_JOB_ID: job,
      },
    }).exitCode,
  ).toBe(0);
  expect(readFileSync(join(f.state, "current"), "utf8")).toBe(`${job}\n`);
  expect(readFileSync(join(f.state, "curl.conf"), "utf8")).toBe("");
  expect(readFileSync(join(f.posts, "requests"), "utf8")).toBe(
    "renew\nreport\nreport\n",
  );
});

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const reporter = new URL("../runner/telemetry.sh", import.meta.url).pathname;
const mark = new URL("../runner/telemetry-mark.sh", import.meta.url).pathname;
const job = "0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f";
const token = "fixture-telemetry-token";
const cleanup: string[] = [];
afterEach(() => {
  for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** Fake cgroup, /proc and builds trees, and a curl that records each request and can run a step between rounds. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "runner-telemetry-"));
  cleanup.push(root);
  const dirs = Object.fromEntries(["cgroup", "proc", "builds", "state", "bin", "posts"].map((name) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return [name, path];
  })) as Record<"cgroup" | "proc" | "builds" | "state" | "bin" | "posts", string>;
  writeFileSync(join(dirs.cgroup, "memory.current"), "1000\n");
  writeFileSync(join(dirs.cgroup, "memory.events"), "low 0\nhigh 0\noom 2\noom_kill 2\n");
  writeFileSync(join(dirs.cgroup, "cpu.stat"), "usage_usec 5000000\nuser_usec 4000000\nthrottled_usec 1500000\n");
  writeFileSync(join(dirs.cgroup, "memory.pressure"), "some avg10=1.25 avg60=0.50 avg300=0.10 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");
  for (const [pid, name] of [["1", "buildkite-agent"], ["20", "node"], ["21", "bash"], ["22", "bad name"], ["23", "bunny-telemetry"]]) {
    mkdirSync(join(dirs.proc, pid));
    writeFileSync(join(dirs.proc, pid, "comm"), `${name}\n`);
  }
  writeFileSync(join(dirs.builds, "file"), "x".repeat(5000));
  // The fake curl copies its config, payload and environment, runs $ON_POST with the call number, and answers 503 for
  // the calls in $FAIL_CALLS, 400 for those in $REFUSE_CALLS and 204 otherwise.
  writeFileSync(join(dirs.bin, "curl"), `#!/bin/sh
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
`, { mode: 0o755 });
  const run = (env: Record<string, string> = {}) => Bun.spawnSync(["sh", reporter], {
    env: {
      PATH: `${dirs.bin}:${process.env.PATH}`,
      BK_BUNNY_TELEMETRY_URL: "https://ci-admin.example.test/v1/telemetry", BK_BUNNY_TELEMETRY_TOKEN: token, BUNNYNET_MC_PODID: "pod-1",
      BK_BUNNY_TELEMETRY_STATE: dirs.state, BK_BUNNY_TELEMETRY_CGROUP: dirs.cgroup, BK_BUNNY_TELEMETRY_PROC: dirs.proc,
      BK_BUNNY_TELEMETRY_BUILDS: dirs.builds, BK_BUNNY_TELEMETRY_INTERVAL: "0", BK_BUNNY_TELEMETRY_ROUNDS: "1", ...env,
    },
  });
  const payloads = () => readdirSync(dirs.posts).filter((name) => name.startsWith("payload-"))
    .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]))
    .map((name) => JSON.parse(readFileSync(join(dirs.posts, name), "utf8")));
  /** A shell line that runs the hooks' mark script for a job, as a hook would. */
  const marks = (job: string, ...events: string[]) => events
    .map((event) => `BK_BUNNY_TELEMETRY_STATE="${dirs.state}" BUILDKITE_JOB_ID=${job} sh "${mark}" ${event}`).join("\n");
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
    sample: { memoryBytes: 1000, memoryPressure: 1.25, oomKills: 2, throttledSeconds: 1.5, buildsBytes: expect.any(Number), leftovers: ["node"] },
    job: null,
    finished: [],
  });
  expect(payload.sample.buildsBytes).toBeGreaterThanOrEqual(4096);
  expect(readFileSync(join(f.posts, "config-1"), "utf8")).toContain(`Authorization: Bearer ${token}`);
  expect(readFileSync(join(f.posts, "payload-1.json"), "utf8")).not.toContain(token);
  // Nothing the reporter starts gets the token in its environment.
  expect(readFileSync(join(f.posts, "env-1"), "utf8")).not.toContain(token);
});

test("reports back-to-back jobs once each, measuring the one it saw run, and keeps records until they are taken", () => {
  const f = fixture();
  const other = "1f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f";
  const step = join(f.root, "step.sh");
  writeFileSync(step, `case $1 in
  1) ${f.marks(job, "job-start", "checkout-start", "checkout-end").replaceAll("\n", "; ")} ;;
  2) printf '6000000\\n' > "${f.cgroup}/memory.current"; ${f.marks(job, "finished").replaceAll("\n", "; ")}; ${f.marks(other, "job-start", "finished").replaceAll("\n", "; ")} ;;
esac
exit 0
`);
  // The third report isn't taken, the fourth is.
  expect(f.run({ BK_BUNNY_TELEMETRY_ROUNDS: "5", ON_POST: step, FAIL_CALLS: "3" }).exitCode).toBe(0);
  const [first, second, third, fourth, fifth] = f.payloads();
  expect(first).toMatchObject({ job: null, finished: [] });
  expect(second).toMatchObject({ job: { id: job, peakMemoryBytes: 1000, cpuSeconds: 0 }, sample: { leftovers: [] } });
  const records = [
    expect.objectContaining({ id: job, peakMemoryBytes: 6000000, cpuSeconds: 0, oomKills: 0, checkoutSeconds: expect.any(Number) }),
    // Started and finished between two reports: recorded, but with no measurements.
    expect.objectContaining({ id: other, peakMemoryBytes: null, cpuSeconds: null, diskGrowthBytes: null }),
  ];
  expect(third.finished).toEqual(expect.arrayContaining(records));
  expect(third.finished).toHaveLength(2);
  expect(fourth.finished).toEqual(third.finished);
  expect(fifth).toMatchObject({ job: null, finished: [] });
});

test("a record the manager refuses as malformed is dropped rather than resent forever", () => {
  const f = fixture();
  const step = join(f.root, "step.sh");
  writeFileSync(step, `[ "$1" = 1 ] && { ${f.marks(job, "job-start", "finished").replaceAll("\n", "; ")}; }; exit 0\n`);
  expect(f.run({ BK_BUNNY_TELEMETRY_ROUNDS: "3", ON_POST: step, REFUSE_CALLS: "2" }).exitCode).toBe(0);
  const [, second, third] = f.payloads();
  expect(second.finished).toHaveLength(1);
  expect(third.finished).toEqual([]);
});

test("the hooks' mark script keeps one file per job, and does nothing with telemetry off", () => {
  const f = fixture();
  // The reporter's config and jobs directory mark telemetry as on.
  writeFileSync(join(f.state, "curl.conf"), "");
  mkdirSync(join(f.state, "jobs"));
  const call = (event: string, env: Record<string, string> = {}) => Bun.spawnSync(["sh", mark, event], {
    env: { PATH: process.env.PATH, BK_BUNNY_TELEMETRY_STATE: f.state, BUILDKITE_JOB_ID: job, ...env },
  }).exitCode;
  expect(call("job-start")).toBe(0);
  expect(readFileSync(join(f.state, "current"), "utf8")).toBe(`${job}\n`);
  expect(call("checkout-start")).toBe(0);
  expect(call("finished")).toBe(0);
  const keys = readFileSync(join(f.state, "jobs", job), "utf8").trim().split("\n").map((line) => line.split("=")[0]);
  expect(keys).toEqual(["started", "checkout-start", "finished"]);
  expect(existsSync(join(f.state, "current"))).toBe(false);
  // A job ID that isn't one is ignored; so is everything with telemetry off.
  expect(call("job-start", { BUILDKITE_JOB_ID: "../../etc" })).toBe(0);
  expect(readdirSync(join(f.state, "jobs"))).toEqual([job]);
  rmSync(join(f.state, "curl.conf"));
  expect(call("job-start", { BUILDKITE_JOB_ID: "2f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f" })).toBe(0);
  expect(readdirSync(join(f.state, "jobs"))).toEqual([job]);
});

test("each global hook marks its own job phase", () => {
  const hooks = new URL("../runner/hooks/", import.meta.url).pathname;
  const events = Object.fromEntries(readdirSync(hooks).map((name) => [name, readFileSync(join(hooks, name), "utf8").match(/bunny-telemetry-mark (\S+)/)![1]]));
  expect(events).toEqual({
    environment: "job-start", "pre-checkout": "checkout-start", "post-checkout": "checkout-end",
    "pre-artifact": "artifact-start", "post-artifact": "artifact-end", "pre-exit": "finished",
  });
});

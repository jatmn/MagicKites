import { afterAll, beforeAll, expect, test } from "bun:test";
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

const root = mkdtempSync(join(tmpdir(), "runner-supervisor-"));
const cert = join(root, "cert.pem");
const key = join(root, "key.pem");
const bootstrap = "a".repeat(43);
const buildkite = {
  action: "run",
  claimId: "a",
  source: "buildkite",
  jobId: "0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f",
  agentToken: "order-only",
};
const github = {
  action: "run",
  claimId: "b",
  source: "github",
  runnerName: "jit-name",
  jitConfig: "encodedJIT==",
};

beforeAll(() => {
  const result = Bun.spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
    "-keyout",
    key,
    "-out",
    cert,
  ]);
  expect(result.exitCode).toBe(0);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Options {
  env?: Record<string, string | undefined>;
  cancel?: boolean;
  signal?: boolean;
  rejectFinish?: boolean;
  drain?: boolean;
  failCleanup?: boolean;
  idleSignal?: boolean;
  rotate?: boolean;
  adoptAfterSeconds?: number;
  longJob?: boolean;
  wakeReporter?: boolean;
  ignoreStop?: boolean;
  rejectHeartbeat?: boolean;
  crashReporter?: boolean;
  detachedHelper?: boolean;
  noChildList?: boolean;
}

async function run(orders: object[], options: Options = {}) {
  const dir = mkdtempSync(join(root, "case-"));
  const state = join(dir, "telemetry");
  const tmp = join(dir, "tmp");
  const trace = join(dir, "trace");
  const clock = join(dir, "elapsed");
  const file = (name: string) =>
    readFileSync(join(import.meta.dir, "../runner", name), "utf8");
  const executable = (name: string, text: string) =>
    writeFileSync(join(dir, name), text, { mode: 0o755 });
  for (const path of [
    "tmp",
    "builds",
    "system",
    "home",
    "telemetry",
    "actions",
    "actions/bin",
    "actions/externals",
  ]) {
    mkdirSync(join(dir, path));
  }

  // Replace image-owned paths. Exercise the real mode switch, wrappers, reporter and cleanup.
  executable(
    "bunny-buildkite-entrypoint",
    file("entrypoint.sh")
      .replaceAll("/usr/local/bin/", dir + "/")
      .replaceAll("/etc/buildkite-agent/runner-release", join(dir, "release")),
  );
  writeFileSync(join(dir, "release"), "test\n");
  executable(
    "bunny-github-actions-entrypoint",
    file("github-actions-entrypoint.sh"),
  );
  const reporter = file("telemetry.sh");
  executable(
    "bunny-telemetry-reporter",
    options.crashReporter
      ? reporter.replace(
          "#!/bin/sh",
          '#!/bin/sh\nif mkdir "$TEST/first-reporter" 2>/dev/null; then exit 1; fi',
        )
      : reporter,
  );
  executable(
    "bunny-runner-supervisor",
    file("supervisor.py")
      .replace("/usr/local/bin/", dir + "/")
      .replace(
        "/proc/thread-self/children",
        options.noChildList
          ? join(dir, "missing")
          : "/proc/thread-self/children",
      )
      .replace(
        "STOP_SECONDS = 30",
        options.ignoreStop ? "STOP_SECONDS = 0.15" : "STOP_SECONDS = 30",
      )
      .replace(
        // Advance the supervisor clock by its actual requested waits.
        "self.stopping = threading.Event()",
        options.adoptAfterSeconds === undefined
          ? "self.stopping = threading.Event()"
          : `self.stopping = threading.Event()
        self.elapsed = 0
        def advance(seconds):
            self.elapsed += seconds
            with open(os.path.join(os.environ["TEST"], "elapsed"), "w") as clock:
                print(self.elapsed, file=clock)
        self.stopping.wait = advance
        time.monotonic = lambda: self.elapsed`,
      )
      .replace("HEARTBEAT_SECONDS = 5", "HEARTBEAT_SECONDS = 0.15")
      .replace("REPORTER_RETRY_SECONDS = 5", "REPORTER_RETRY_SECONDS = 0.1")
      .replace("self.stopping.wait(1 << attempt)", "self.stopping.wait(0.05)")
      .replace(
        "RENEW_SECONDS = 600",
        options.rotate ? "RENEW_SECONDS = 0.1" : "RENEW_SECONDS = 600",
      ),
  );
  executable(
    "pre-exit",
    file("hooks/pre-exit").replaceAll("/usr/local/bin/", dir + "/"),
  );
  executable("cleanup", file("cleanup-job.sh"));
  executable(
    "bunny-cleanup-job",
    [
      "#!/bin/bash",
      "set -eu",
      "[[ -z ${BUILDKITE_AGENT_TOKEN-}${GITHUB_ACTIONS_JIT_CONFIG-}${MAGICKITES_RUNNER_TOKEN-} ]]",
      'if [[ $* == --pre-job ]]; then exec "$TEST/cleanup" "$@"; fi',
      "[[ $* == --post-job ]]",
      'if [[ -e $TEST/active ]]; then ! kill -0 "$(tail -1 "$TEST/pids")" 2>/dev/null || exit 1; fi',
      'echo cleanup >> "$TEST/trace"',
      'if [[ -e $TEST/helper ]]; then [[ ! -e /proc/$(cat "$TEST/helper") ]] || exit 1; fi',
      options.failCleanup ? "exit 1" : 'exec "$TEST/cleanup" "$@"',
    ].join("\n"),
  );
  const start = [
    "#!/bin/bash",
    "set -eu",
    'echo $$ >> "$TEST/pids"',
    "[[ -z ${MAGICKITES_RUNNER_TOKEN-}${MAGICKITES_RUNNER_FD-}${GITHUB_ACTIONS_TOKEN-}${BK_BUNNY_TELEMETRY_TOKEN-} ]]",
    'mkdir "$TEST/active"',
    "trap 'rmdir \"$TEST/active\"' EXIT",
    "trap 'echo stopped >> \"$TEST/trace\"; exit 15' TERM",
  ];
  const wait = [
    "if [[ $TEST_WAIT == 1 ]]; then while true; do sleep .02; done; fi",
  ];
  executable(
    "buildkite-agent-entrypoint",
    [
      ...start,
      '[[ "$*" == "start --acquire-job ' +
        buildkite.jobId +
        ' --reflect-exit-status" ]]',
      ...(options.detachedHelper
        ? [
            `setsid sh -c 'echo $$ > "$TEST/helper"; exec sleep 2' </dev/null >/dev/null 2>&1 &`,
            "for i in {1..100}; do [[ -s $TEST/helper ]] && break; sleep .01; done",
            "[[ -s $TEST/helper ]]",
          ]
        : []),
      ...(options.ignoreStop ? ["trap '' TERM"] : []),
      '[[ "$BUILDKITE_AGENT_TAGS" == "bunny-app-id=app,bunny-pod-id=pod,bunny-region=DE,runner-release=test" ]]',
      "[[ $BUILDKITE_AGENT_QUEUE == my-queue && $BUILDKITE_AGENT_SPAWN == 1 && $BUILDKITE_AGENT_TOKEN == order-only ]]",
      "[[ -z ${GITHUB_ACTIONS_JIT_CONFIG-} ]]",
      'echo buildkite >> "$TEST/trace"',
      ...wait,
      'touch "$BK_BUNNY_BUILDS_DIR/checkout"',
      '"$TEST/pre-exit"',
      "exit 7",
    ].join("\n"),
  );
  executable("actions/bin/Runner.Listener", "#!/bin/sh\nexit 0\n");
  executable("actions/run-helper.sh.template", "#!/bin/sh\nexit 0\n");
  executable(
    "actions/run.sh",
    [
      ...start,
      '[[ "$*" == "--jitconfig encodedJIT==" && $GITHUB_ACTIONS_RUNNER_NAME == jit-name ]]',
      "[[ -z ${GITHUB_ACTIONS_JIT_CONFIG-}${BUILDKITE_AGENT_TOKEN-} && ! -e $BK_BUNNY_BUILDS_DIR/checkout ]]",
      '[[ $0 == "$BK_BUNNY_TMP_DIR"/job/actions.*/run.sh ]]',
      'touch "$(dirname "$0")/.runner"',
      'echo github >> "$TEST/trace"',
      ...wait,
      ...(options.longJob
        ? [
            "while [[ ! -e $TEST/confirmed ]]; do sleep .02; done",
            'echo completed >> "$TEST/trace"',
          ]
        : []),
      "exit 0",
    ].join("\n"),
  );

  let token = bootstrap;
  let renewals = 0;
  let renewAttempts = 0;
  let renewalSeconds = 0;
  let telemetry = 0;
  let rejectedTelemetry = 0;
  const firstSample = Promise.withResolvers<void>();
  const nextClaim = Promise.withResolvers<void>();
  const secondSample = Promise.withResolvers<void>();
  let claims = 0;
  let badProofs = 0;
  let refused = false;
  const reports: Record<string, unknown>[] = [];
  const timeline = () =>
    existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key: Bun.file(key), cert: Bun.file(cert) },
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const proof = req.headers.get("authorization");
      if (
        req.method !== "POST" ||
        proof !== "Bearer " + token ||
        req.headers.get("x-magickites-runner-id") !== "runner" ||
        req.headers.get("x-magickites-app-id") !== "app"
      ) {
        badProofs++;
        return new Response(null, { status: 401 });
      }
      if (path === "/v1/runner/renew") {
        renewAttempts++;
        if (existsSync(clock))
          renewalSeconds = Number(readFileSync(clock, "utf8"));
        if (renewalSeconds < (options.adoptAfterSeconds ?? 0))
          return new Response(null, { status: 401 });
        if (options.rotate && renewals === 1)
          await Promise.race([firstSample.promise, proc.exited]);
        token = String(++renewals).padStart(43, "b");
        return new Response(token);
      }
      const body = (await req.json()) as Record<string, unknown>;
      if (path === "/v1/runner/telemetry" && body.pod === "pod") {
        const { signal } = req;
        // Delay authentication across renewal and cleanup. Dispatch must reach
        // the next claim while the reporter is still waiting for its reply.
        if (options.rotate && renewals === 1) {
          firstSample.resolve();
          await Promise.race([nextClaim.promise, proc.exited]);
        }
        if (proof !== "Bearer " + token) {
          if (!signal.aborted) rejectedTelemetry++;
          return new Response(null, { status: 401 });
        }
        telemetry++;
        if (telemetry === 2) secondSample.resolve();
        if (options.wakeReporter && telemetry === 1) {
          process.kill(
            Number(readFileSync(join(state, "reporter.pid"), "utf8").trim()),
            "SIGUSR1",
          );
          await Bun.sleep(80);
        }
        return new Response(null, { status: 204 });
      }
      if (
        path === "/v1/runner/claim" &&
        body.waitSeconds === 20 &&
        body.podId === "pod"
      ) {
        claims++;
        if (claims === 2) nextClaim.resolve();
        if (options.idleSignal) {
          proc.kill("SIGTERM");
          await Bun.sleep(150);
        }
        const next = orders.shift();
        if (next instanceof Response) return next;
        // Draining terminates the independent reporter. Let the two jobs run
        // freely, then require its next sample before sending the final drain.
        if (!next && options.wakeReporter)
          await Promise.race([secondSample.promise, proc.exited]);
        return Response.json(next ?? { action: "drain" });
      }
      if (path === "/v1/runner/report") {
        reports.push(body);
        if (body.event === "heartbeat" && options.longJob) {
          if (reports.length === 2) return new Response(github.jitConfig);
          writeFileSync(join(dir, "confirmed"), "");
          return new Response(null, { status: 204 });
        }
        if (body.event === "heartbeat" && options.rejectHeartbeat)
          return new Response(null, { status: 503 });
        if (body.event === "heartbeat" && timeline().length) {
          if (options.crashReporter && !telemetry)
            return Response.json({ action: "continue" });
          if (options.signal) proc.kill("SIGTERM");
          if (options.cancel) return Response.json({ action: "cancel" });
        }
        if (body.event === "finished" && !refused && options.rejectFinish) {
          refused = true;
          return new Response(null, { status: 503 });
        }
        return Response.json({ action: options.drain ? "drain" : "continue" });
      }
      return new Response(null, { status: 400 });
    },
  });
  const proc = Bun.spawn([join(dir, "bunny-buildkite-entrypoint"), "start"], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: join(dir, "home"),
      TMPDIR: tmp,
      TEST: dir,
      TEST_WAIT:
        options.cancel || options.signal || options.rejectHeartbeat ? "1" : "0",
      SSL_CERT_FILE: cert,
      RUNNER_MODE: "supervised",
      MAGICKITES_MANAGER_URL: server.url.origin,
      MAGICKITES_RUNNER_TOKEN: bootstrap,
      MAGICKITES_RUNNER_ID: "runner",
      BUNNYNET_MC_APPID: "app",
      BUNNYNET_MC_PODID: "pod",
      BUNNYNET_MC_REGION: "DE",
      BUILDKITE_AGENT_QUEUE: "my-queue",
      BK_BUNNY_BUILDS_DIR: join(dir, "builds"),
      BK_BUNNY_TMP_DIR: tmp,
      BK_BUNNY_SYSTEM_TMP_DIR: join(dir, "system"),
      BK_BUNNY_TELEMETRY_INTERVAL: options.wakeReporter ? "0.1" : "10",
      BK_BUNNY_TELEMETRY_STATE: state,
      BK_BUNNY_TELEMETRY_BUILDS: join(dir, "builds"),
      GITHUB_ACTIONS_RUNNER_DIR: join(dir, "actions"),
      GITHUB_ACTIONS_WORK_DIR: join(dir, "builds"),
      BUNNY_CLEANUP_SCRIPT: join(dir, "bunny-cleanup-job"),
      ...options.env,
    },
  });
  const timeout = setTimeout(() => proc.kill("SIGTERM"), 4000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const output = stdout + stderr + JSON.stringify(reports);
    for (const value of [
      bootstrap,
      token,
      buildkite.agentToken,
      github.jitConfig,
    ])
      expect(output).not.toContain(value);
    expect(badProofs).toBe(0);
    const pids = join(dir, "pids");
    if (existsSync(pids)) {
      for (const pid of readFileSync(pids, "utf8").trim().split("\n"))
        expect(existsSync("/proc/" + pid)).toBeFalse();
    }
    if (existsSync(join(state, "curl.conf")))
      expect(readFileSync(join(state, "curl.conf"), "utf8")).toBe("");
    if (!options.failCleanup && existsSync(join(tmp, "job")))
      expect(readdirSync(join(tmp, "job"))).toEqual([]);
    return {
      code,
      diagnostic: stderr.trim().split("\n").at(-1),
      claims,
      renewals,
      renewAttempts,
      renewalSeconds,
      telemetry,
      rejectedTelemetry,
      reports,
      timeline: timeline(),
    };
  } finally {
    clearTimeout(timeout);
    await server.stop(true);
  }
}

test("supervised startup refuses an image without the Actions listener before check-in", async () => {
  const result = await run([github], {
    env: { GITHUB_ACTIONS_RUNNER_DIR: join(root, "missing") },
  });
  expect(result).toMatchObject({
    code: 64,
    renewAttempts: 0,
    claims: 0,
    timeline: [],
  });
});

test("one provider at a time, exact acquisition and single JIT launch, cleanup before reuse and idempotent finish retries", async () => {
  const result = await run(
    [new Response(null, { status: 503 }), buildkite, github],
    { rejectFinish: true, wakeReporter: true },
  );
  expect(result).toMatchObject({
    code: 0,
    renewals: 1,
    claims: 4,
    timeline: ["buildkite", "cleanup", "github", "cleanup"],
  });
  expect(result.telemetry).toBeGreaterThan(1);
  const finish = (claimId: string, exitStatus: number) => ({
    claimId,
    event: "finished",
    exitStatus,
    cancelled: false,
    cleanupOk: true,
  });
  expect(result.reports.filter(({ event }) => event !== "heartbeat")).toEqual([
    { claimId: "a", event: "started" },
    finish("a", 7),
    finish("a", 7),
    { claimId: "b", event: "started" },
    finish("b", 0),
  ]);
});

test("manager cancellation reaches the running agent after renewal and cleanup precedes the next poll", async () => {
  const result = await run([buildkite], { cancel: true, rotate: true });
  expect(result.renewals).toBeGreaterThan(1);
  expect(result).toMatchObject({
    code: 0,
    claims: 2,
    rejectedTelemetry: 1,
    timeline: ["buildkite", "stopped", "cleanup"],
  });
  expect(result.reports.at(-1)).toEqual({
    claimId: "a",
    event: "finished",
    exitStatus: 15,
    cancelled: true,
    cleanupOk: true,
  });
});

test("a GitHub job survives a malformed first heartbeat reply and completes after confirmation", async () => {
  const result = await run([github], { longJob: true });
  expect(result).toMatchObject({
    code: 0,
    timeline: ["github", "completed", "cleanup"],
  });
  expect(result.reports.map(({ event }) => event).slice(0, 3)).toEqual([
    "started",
    "heartbeat",
    "heartbeat",
  ]);
  expect(result.reports.at(-1)).toEqual({
    claimId: "b",
    event: "finished",
    exitStatus: 0,
    cancelled: false,
    cleanupOk: true,
  });
});

test("a restarted supervisor stops retrying a rotated bootstrap and explains why", async () => {
  const result = await run([], { adoptAfterSeconds: Infinity });
  expect(result).toMatchObject({
    code: 1,
    claims: 0,
    renewals: 0,
    renewalSeconds: 120,
  });
  expect(result.diagnostic).toMatch(
    /^bunny runner: .*renew.*401.*bootstrap.*cleanupOk=unknown$/,
  );
});

test("SIGTERM drains the GitHub wrapper and never asks for another order", async () => {
  const result = await run([github, buildkite], { signal: true });
  expect(result).toMatchObject({
    code: 0,
    claims: 1,
    timeline: ["github", "stopped", "cleanup"],
  });
  expect(result.reports.at(-1)).toMatchObject({
    event: "finished",
    cancelled: true,
    cleanupOk: true,
  });
});

test("manager drain lets the current job finish, and idle SIGTERM ignores a late offer", async () => {
  expect(await run([github, buildkite], { drain: true })).toMatchObject({
    code: 0,
    claims: 1,
    timeline: ["github", "cleanup"],
  });
  expect(await run([github], { idleSignal: true })).toMatchObject({
    code: 0,
    claims: 1,
    timeline: [],
  });
});

test("persistent disk pressure prevents the Actions listener and the next claim", async () => {
  const result = await run([github, buildkite], {
    env: { BK_BUNNY_EPHEMERAL_LIMIT_BYTES: "1", BUILDKITE_PLUGINS_PATH: root },
  });
  expect(result).toMatchObject({ code: 1, claims: 1, timeline: ["cleanup"] });
  expect(result.reports.at(-1)).toMatchObject({
    exitStatus: 1,
    cleanupOk: false,
  });
});

test("cleanup failure reports the original status and prevents warm reuse", async () => {
  const result = await run([buildkite, github], { failCleanup: true });
  expect(result).toMatchObject({
    code: 1,
    claims: 1,
    timeline: ["buildkite", "cleanup"],
  });
  expect(result.reports.at(-1)).toMatchObject({
    exitStatus: 7,
    cleanupOk: false,
  });
  expect(result.diagnostic).toMatch(
    /^bunny runner: .*exitStatus=7 .*cleanupOk=false reap=ok cleanup=exit-1$/,
  );
});

test("malformed or mixed orders and static credentials never launch a provider", async () => {
  for (const order of [
    { ...buildkite, jobId: "not-a-uuid" },
    { ...github, agentToken: "invalid" },
    { ...github, jitConfig: "" },
  ]) {
    expect(await run([order])).toMatchObject({
      code: 1,
      claims: 1,
      timeline: ["cleanup"],
    });
  }
  for (const env of [
    { GITHUB_ACTIONS_TOKEN: "static" },
    { BUILDKITE_AGENT_TOKEN: "static" },
    { MAGICKITES_MANAGER_URL: "http://localhost" },
  ]) {
    expect(await run([buildkite], { env })).toMatchObject({
      code: 64,
      claims: 0,
      timeline: [],
    });
  }
});

test("initial renewal waits for app adoption, and a rejected current credential stops further claims", async () => {
  const result = await run([new Response(null, { status: 401 }), github], {
    adoptAfterSeconds: 45,
  });
  expect(result).toMatchObject({
    code: 1,
    claims: 1,
    renewals: 1,
    timeline: [],
  });
});

test("a forced stop reports SIGKILL and retires the container even after successful cleanup", async () => {
  const result = await run([buildkite, github], {
    cancel: true,
    ignoreStop: true,
  });
  expect(result).toMatchObject({
    code: 0,
    claims: 1,
    timeline: ["buildkite", "cleanup"],
  });
  expect(result.reports.at(-1)).toMatchObject({
    exitStatus: 137,
    cancelled: true,
    cleanupOk: true,
  });
});

test("the supervisor is non-dumpable before it reads the bootstrap input and fails closed if setup fails", () => {
  const result = Bun.spawnSync(
    [
      "/usr/bin/python3",
      "-I",
      "-c",
      `
import ctypes, runpy, sys
module = runpy.run_path(sys.argv[1])
prctl = ctypes.CDLL(None).prctl
class Probe:
    buffer = property(lambda self: self)
    def readline(self, limit):
        assert prctl(3, 0, 0, 0, 0) == 0  # PR_GET_DUMPABLE
        return b"a" * 43
    def close(self):
        pass
sys.stdin = Probe()
module["Manager"]()
ctypes.CDLL = lambda *args, **kwargs: type("Denied", (), {"prctl": lambda *args: -1})()
class Unreadable:
    @property
    def buffer(self):
        raise AssertionError("read input before protection")
sys.stdin = Unreadable()
assert module["main"]() == 64
`,
      join(import.meta.dir, "../runner/supervisor.py"),
    ],
    {
      env: {
        MAGICKITES_MANAGER_URL: "https://localhost",
        MAGICKITES_RUNNER_ID: "runner",
        BUNNYNET_MC_APPID: "app",
      },
    },
  );
  expect(result.exitCode).toBe(0);
});

test("exhausted heartbeat retries cancel the running job, report cleanup and retire the runner", async () => {
  const result = await run([buildkite, github], { rejectHeartbeat: true });
  expect(
    result.reports.filter((row) => row.event === "heartbeat"),
  ).toHaveLength(3);
  expect(result.diagnostic).toMatch(
    /^bunny runner: .*report.*503.*heartbeat.*cleanupOk=true/,
  );
  expect(result).toMatchObject({
    code: 1,
    claims: 1,
    timeline: ["buildkite", "stopped", "cleanup"],
  });
  expect(result.reports.at(-1)).toMatchObject({
    event: "finished",
    cancelled: true,
    cleanupOk: true,
  });
});

test("a crashed reporter restarts while the same job is running", async () => {
  const result = await run([buildkite], { crashReporter: true, cancel: true });
  expect(result.telemetry).toBeGreaterThan(0);
  expect(result).toMatchObject({
    code: 0,
    claims: 2,
    timeline: ["buildkite", "stopped", "cleanup"],
  });
});

test("detached job helpers are reaped before workspace cleanup and reuse", async () => {
  const result = await run([buildkite, github], { detachedHelper: true });
  expect(result).toMatchObject({
    code: 0,
    claims: 3,
    timeline: ["buildkite", "cleanup", "github", "cleanup"],
  });
  expect(
    result.reports
      .filter((row) => row.event === "finished")
      .map((row) => row.cleanupOk),
  ).toEqual([true, true]);
});

test("a child already reaped after the snapshot requires a fresh scan", () => {
  const result = Bun.spawnSync([
    "/usr/bin/python3",
    "-I",
    "-c",
    `
import io, runpy, subprocess, sys
from unittest.mock import patch
reap = runpy.run_path(sys.argv[1])["reap_helpers"]
gone = subprocess.Popen(["true"])
gone.wait()
snapshots = [io.StringIO(str(gone.pid)), io.StringIO("")]
with patch("builtins.open", side_effect=snapshots) as children:
    assert reap(None) == "ok"
    assert children.call_count == 2
`,
    join(import.meta.dir, "../runner/supervisor.py"),
  ]);
  expect(result.exitCode).toBe(0);
});

test("missing child process information fails cleanup and prevents reuse", async () => {
  const result = await run([buildkite, github], { noChildList: true });
  expect(result).toMatchObject({
    code: 1,
    claims: 1,
    timeline: ["buildkite", "cleanup"],
  });
  expect(result.diagnostic).toMatch(
    /^bunny runner: .*exitStatus=7 .*cleanupOk=false reap=FileNotFoundError cleanup=ok$/,
  );
  expect(result.reports.at(-1)).toMatchObject({
    event: "finished",
    exitStatus: 7,
    cleanupOk: false,
  });
});

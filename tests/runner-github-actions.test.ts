import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const entrypointScript = resolve(repoRoot, "runner/entrypoint.sh");
const ghaEntrypointScript = resolve(
  repoRoot,
  "runner/github-actions-entrypoint.sh",
);
const cleanupScript = resolve(repoRoot, "runner/cleanup-job.sh");

const SECRET_TOKEN = "ghp_super_secret_token_12345";
const SECRET_JIT = "SECRET_JIT_CONFIG_VALUE";

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | null;
  accept: string | null;
  apiVersion: string | null;
  body: unknown;
}

type FakeServerMode =
  | { kind: "ok"; runnerId?: number; jitConfig?: string }
  | { kind: "http-error"; status: number; body: string }
  | { kind: "invalid-json" }
  | { kind: "missing-fields"; payload: Record<string, unknown> };

let server: ReturnType<typeof Bun.serve>;
let apiBaseUrl: string;
let serverMode: FakeServerMode = { kind: "ok" };
let onDeleteRequest: (() => void) | null = null;
let recordedRequests: RecordedRequest[] = [];
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const jsonText = (text: string, status: number) =>
  new Response(text, {
    status,
    headers: { "Content-Type": "application/json" },
  });

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      let body: unknown = null;
      if (req.method === "POST") {
        const text = await req.text();
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
      recordedRequests.push({
        method: req.method,
        path: url.pathname,
        authorization: req.headers.get("authorization"),
        accept: req.headers.get("accept"),
        apiVersion: req.headers.get("x-github-api-version"),
        body,
      });

      if (
        req.method === "POST" &&
        url.pathname.endsWith("/actions/runners/generate-jitconfig")
      ) {
        if (serverMode.kind === "http-error") {
          return jsonText(serverMode.body, serverMode.status);
        }
        if (serverMode.kind === "invalid-json") {
          return jsonText("{not valid json", 201);
        }
        if (serverMode.kind === "missing-fields") {
          return Response.json(serverMode.payload, { status: 201 });
        }
        const parsed = (body && typeof body === "object" ? body : {}) as {
          name?: string;
        };
        return Response.json(
          {
            runner: {
              id: serverMode.runnerId ?? 42,
              name: parsed.name ?? "test-runner",
              os: "linux",
              status: "offline",
            },
            encoded_jit_config: serverMode.jitConfig ?? SECRET_JIT,
          },
          { status: 201 },
        );
      }

      if (
        req.method === "DELETE" &&
        /\/actions\/runners\/\d+$/.test(url.pathname)
      ) {
        onDeleteRequest?.();
        return new Response(null, { status: 204 });
      }

      return new Response("Not Found", { status: 404 });
    },
  });
  apiBaseUrl = `http://127.0.0.1:${server.port}`;
});

afterEach(() => {
  serverMode = { kind: "ok" };
  onDeleteRequest = null;
  recordedRequests = [];
  for (const dir of tempDirs.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  server?.stop(true);
});

type Sandbox = ReturnType<typeof createRunnerSandbox>;

function createRunnerSandbox(
  opts: { waitForSignal?: boolean; exitCode?: number } = {},
) {
  const root = createTempDir("gha-runner-test-");
  const box = {
    root,
    runnerDir: join(root, "actions-runner"),
    workDir: join(root, "work"),
    tmpDir: join(root, "tmp"),
    sysTmpDir: join(root, "sys-tmp"),
    homeDir: join(root, "home"),
    stateDir: join(root, "telemetry"),
    runnerLog: join(root, "runner-args.log"),
    runnerEnvLog: join(root, "runner-env.log"),
    signalLog: join(root, "runner-signal.log"),
    readyFile: join(root, "runner.ready"),
    timelineLog: join(root, "timeline.log"),
    listenerPidFile: join(root, "listener.pid"),
    cleanupWrapper: join(root, "cleanup-wrapper.sh"),
  };
  const { runnerDir, workDir, tmpDir, timelineLog } = box;
  for (const d of [
    join(runnerDir, "bin"),
    workDir,
    join(tmpDir, "job"),
    box.sysTmpDir,
    box.homeDir,
    box.stateDir,
  ])
    mkdirSync(d, { recursive: true });

  writeFileSync(
    box.cleanupWrapper,
    `#!/bin/sh
[ "$1" != --post-job ] || printf 'cleanup-start\\n' >> "${timelineLog}"
exec "${cleanupScript}" "$@"
`,
    { mode: 0o755 },
  );

  if (opts.waitForSignal) {
    // Realistic 3-process stub mirroring upstream actions/runner v2.339.0:
    // run.sh -> run-helper.sh -> bin/Runner.Listener.
    // Just like upstream v2.339.0, run.sh ONLY traps TERM/INT and forwards
    // kill -INT -$PID to the run-helper.sh + Runner.Listener process group when
    // RUNNER_MANUALLY_TRAP_SIG is non-empty.
    writeFileSync(
      join(runnerDir, "run.sh"),
      `#!/bin/bash
DIR="$( cd -P "$( dirname "\${BASH_SOURCE[0]}" )" && pwd )"

run() {
    while :; do
        cp -f "$DIR"/run-helper.sh.template "$DIR"/run-helper.sh
        "$DIR"/run-helper.sh "$@"
        exit 0
    done
}

runWithManualTrap() {
    set -m
    trap 'kill -INT -$PID' INT TERM
    while :; do
        cp -f "$DIR"/run-helper.sh.template "$DIR"/run-helper.sh
        "$DIR"/run-helper.sh "$@" &
        PID=$!
        wait $PID
        returnCode=$?
        trap - INT TERM
        wait $PID
        exit $returnCode
    done
}

if [[ -z "\${RUNNER_MANUALLY_TRAP_SIG-}" ]]; then
    run "$@"
else
    runWithManualTrap "$@"
fi
`,
      { mode: 0o755 },
    );

    writeFileSync(
      join(runnerDir, "run-helper.sh.template"),
      `#!/bin/bash
DIR="$( cd -P "$( dirname "\${BASH_SOURCE[0]}" )" && pwd )"
"$DIR"/bin/Runner.Listener run "$@"
exit $?
`,
      { mode: 0o755 },
    );

    writeFileSync(
      join(runnerDir, "bin", "Runner.Listener"),
      `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$$" > "${box.listenerPidFile}"
printf '%s\\n' "$@" >> "${box.runnerLog}"
env > "${box.runnerEnvLog}"
mkdir -p "${workDir}/job-checkout"
printf 'ephemeral-data' > "${workDir}/job-checkout/file.txt"
on_sig() {
    printf 'caught=%s\\n' "$1" > "${box.signalLog}"
    printf 'listener-signal:%s\\n' "$1" >> "${timelineLog}"
    sleep 0.15
    if [[ -f "${workDir}/job-checkout/file.txt" ]]; then
        printf 'work-intact-during-shutdown\\n' >> "${timelineLog}"
    else
        printf 'work-wiped-early\\n' >> "${timelineLog}"
    fi
    printf 'listener-exited\\n' >> "${timelineLog}"
    exit 0
}
trap 'on_sig INT' INT
trap 'on_sig TERM' TERM
printf 'ready\\n' > "${box.readyFile}"
while true; do
    sleep 0.1 &
    wait $! || true
done
`,
      { mode: 0o755 },
    );
  } else {
    writeFileSync(
      join(runnerDir, "run.sh"),
      `#!/bin/bash
set -euo pipefail
if [[ "\${1-}" == --version ]]; then
    printf '2.339.0\\n'
    exit 0
fi
printf '%s\\n' "$@" >> "${box.runnerLog}"
env > "${box.runnerEnvLog}"
mkdir -p "${workDir}/job-checkout/locked"
printf 'ephemeral-data' > "${workDir}/job-checkout/locked/artifact.bin"
chmod 0444 "${workDir}/job-checkout/locked/artifact.bin"
chmod 0555 "${workDir}/job-checkout/locked"
printf 'scratch' > "${tmpDir}/job/scratch.tmp"
exit ${opts.exitCode ?? 0}
`,
      { mode: 0o755 },
    );
  }

  return box;
}

function baseEnv(
  box: Sandbox,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: box.homeDir,
    RUNNER_MODE: "github-actions",
    BUNNY_GITHUB_ACTIONS_ENTRYPOINT: ghaEntrypointScript,
    BUNNY_CLEANUP_SCRIPT: cleanupScript,
    GITHUB_API_URL: apiBaseUrl,
    GITHUB_ACTIONS_RUNNER_DIR: box.runnerDir,
    GITHUB_ACTIONS_WORK_DIR: box.workDir,
    BK_BUNNY_TMP_DIR: box.tmpDir,
    BK_BUNNY_JOB_TMP_DIR: join(box.tmpDir, "job"),
    BK_BUNNY_SYSTEM_TMP_DIR: box.sysTmpDir,
    BK_BUNNY_TELEMETRY_STATE: box.stateDir,
    ...extra,
  };
}

function assertNoSecretsLeaked(stdout: string, stderr: string) {
  const combined = `${stdout}\n${stderr}`;
  expect(combined).not.toContain(SECRET_TOKEN);
  expect(combined).not.toContain(SECRET_JIT);
  expect(combined).not.toMatch(/Bearer\s+\S+/i);
  expect(combined).not.toMatch(/Authorization\s*:/i);
}

/** Run the entrypoint to its end. Its output must never hold a secret. */
async function start(box: Sandbox, extra: Record<string, string> = {}) {
  const proc = Bun.spawn(["bash", entrypointScript, "start"], {
    env: baseEnv(box, extra),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  assertNoSecretsLeaked(stdout, stderr);
  return { exitCode, stderr };
}

const tokenEnv = { GITHUB_ACTIONS_TOKEN: SECRET_TOKEN };

const orgEnv = (org = "example-org") => ({
  ...tokenEnv,
  GITHUB_ACTIONS_SCOPE: "org",
  GITHUB_ACTIONS_ORG: org,
});

const lines = (path: string) => readFileSync(path, "utf8").trim().split("\n");

/** The runner started once, with only the JIT config as its arguments. */
const expectStarted = (box: Sandbox) =>
  expect(lines(box.runnerLog)).toEqual(["--jitconfig", SECRET_JIT]);

/** Nothing registered and the runner never started. */
function expectNotStarted(box: Sandbox) {
  expect(recordedRequests).toHaveLength(0);
  expect(existsSync(box.runnerLog)).toBe(false);
}

function expectRegistered(path: string, body: Record<string, unknown>) {
  expect(recordedRequests).toEqual([
    {
      method: "POST",
      path: `${path}/actions/runners/generate-jitconfig`,
      authorization: `Bearer ${SECRET_TOKEN}`,
      accept: "application/vnd.github+json",
      apiVersion: "2022-11-28",
      body,
    },
  ]);
}

test("disk still full after cleanup blocks Actions registration and launch", async () => {
  const box = createRunnerSandbox();
  const result = await start(box, {
    ...orgEnv(),
    BK_BUNNY_EPHEMERAL_LIMIT_BYTES: "1",
    RUNNER_TOOL_CACHE: box.runnerDir,
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("refusing job");
  expectNotStarted(box);
});

test("a stop during the Actions disk check skips registration and launch", async () => {
  const box = createRunnerSandbox();
  writeFileSync(box.cleanupWrapper, '#!/bin/bash\nkill -TERM "$PPID"\n');
  const result = await start(box, {
    ...orgEnv(),
    BUNNY_CLEANUP_SCRIPT: box.cleanupWrapper,
  });
  expect(result.exitCode).toBe(0);
  expectNotStarted(box);
});

test("the disk guard sweeps a relative work folder below the Actions installation before launch", async () => {
  const box = createRunnerSandbox();
  const work = join(box.runnerDir, "_work");
  mkdirSync(work);
  writeFileSync(join(work, "stale"), "a".repeat(2 * 1024 ** 2));
  writeFileSync(
    join(box.runnerDir, "run.sh"),
    '#!/bin/bash\n[[ ! -e "$(dirname "$0")/_work/stale" ]]\n',
  );
  const result = await start(box, {
    GITHUB_ACTIONS_WORK_DIR: "_work",
    GITHUB_ACTIONS_JIT_CONFIG: SECRET_JIT,
    BK_BUNNY_EPHEMERAL_LIMIT_BYTES: String(1024 ** 2),
  });
  expect(result.exitCode, result.stderr).toBe(0);
});

test("org-scope JIT registration starts runner with --jitconfig, scrubs token from runner env, runs post-job cleanup, and exits 0", async () => {
  const box = createRunnerSandbox();
  const result = await start(box, {
    ...orgEnv(),
    GITHUB_ACTIONS_RUNNER_NAME: "magickites-org-01",
    GITHUB_ACTIONS_LABELS: "self-hosted, linux, x64, magickites-custom",
    GITHUB_ACTIONS_RUNNER_GROUP_ID: "7",
  });

  expect(result.exitCode, result.stderr).toBe(0);
  expectRegistered("/orgs/example-org", {
    name: "magickites-org-01",
    runner_group_id: 7,
    labels: ["self-hosted", "linux", "x64", "magickites-custom"],
    work_folder: box.workDir,
  });
  expectStarted(box);

  // Runner process environment must NOT contain registration secrets.
  const runnerEnv = readFileSync(box.runnerEnvLog, "utf8");
  expect(runnerEnv).not.toContain("GITHUB_ACTIONS_TOKEN=");
  expect(runnerEnv).not.toContain("GITHUB_ACTIONS_TOKEN_FILE=");
  expect(runnerEnv).not.toContain("GITHUB_ACTIONS_JIT_CONFIG=");
  expect(runnerEnv).not.toContain(SECRET_TOKEN);

  // Real cleanup-job.sh wiped job checkout (including read-only dirs) and job tmp.
  expect(existsSync(join(box.workDir, "job-checkout"))).toBe(false);
  expect(existsSync(join(box.tmpDir, "job", "scratch.tmp"))).toBe(false);
  expect(readFileSync(join(box.stateDir, "cleanup.state"), "utf8")).toContain(
    "outcome=ok",
  );
});

test("repo-scope JIT registration uses /repos/{owner}/{repo} endpoint with default labels and runner group 1", async () => {
  const box = createRunnerSandbox();
  const result = await start(box, {
    GITHUB_ACTIONS_TOKEN: SECRET_TOKEN,
    GITHUB_ACTIONS_SCOPE: "repo",
    GITHUB_ACTIONS_REPO: "octocat/hello-world",
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expectRegistered("/repos/octocat/hello-world", {
    name: expect.stringMatching(/./),
    runner_group_id: 1,
    labels: ["self-hosted", "linux", "x64", "magickites"],
    work_folder: box.workDir,
  });
  expectStarted(box);
  expect(existsSync(join(box.workDir, "job-checkout"))).toBe(false);
});

test("reads the token from GITHUB_ACTIONS_TOKEN_FILE", async () => {
  const box = createRunnerSandbox();
  const tokenFile = join(box.root, "gh-token");
  writeFileSync(tokenFile, `  ${SECRET_TOKEN}\n`, { mode: 0o600 });
  const result = await start(box, {
    GITHUB_ACTIONS_TOKEN_FILE: tokenFile,
    GITHUB_ACTIONS_SCOPE: "org",
    GITHUB_ACTIONS_ORG: "file-org",
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(recordedRequests).toHaveLength(1);
  expect(recordedRequests[0]!.authorization).toBe(`Bearer ${SECRET_TOKEN}`);
  const runnerEnv = readFileSync(box.runnerEnvLog, "utf8");
  expect(runnerEnv).not.toContain(SECRET_TOKEN);
  expect(runnerEnv).not.toContain("GITHUB_ACTIONS_TOKEN_FILE=");
});

test("a JIT config from GITHUB_ACTIONS_JIT_CONFIG_FILE starts the runner without registering", async () => {
  const box = createRunnerSandbox();
  const jitFile = join(box.root, "jit-config");
  writeFileSync(jitFile, `${SECRET_JIT}\n`, { mode: 0o600 });
  const result = await start(box, { GITHUB_ACTIONS_JIT_CONFIG_FILE: jitFile });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(recordedRequests).toHaveLength(0);
  expectStarted(box);
  expect(readFileSync(box.runnerEnvLog, "utf8")).not.toContain(
    "GITHUB_ACTIONS_JIT_CONFIG",
  );
  expect(existsSync(join(box.workDir, "job-checkout"))).toBe(false);
});

const httpError = (status: number, message: string): FakeServerMode => ({
  kind: "http-error",
  status,
  body: JSON.stringify({ message }),
});

test.each<[string, FakeServerMode, string]>([
  [
    "HTTP 401 with echoed secret in error body",
    httpError(
      401,
      `Bad credentials for Authorization: Bearer ${SECRET_TOKEN} (${SECRET_TOKEN})`,
    ),
    "HTTP 401",
  ],
  [
    "HTTP 403 forbidden",
    httpError(403, "Resource not accessible by integration"),
    "HTTP 403",
  ],
  [
    "HTTP 500 server error",
    httpError(500, "Internal Server Error"),
    "HTTP 500",
  ],
  ["invalid JSON response", { kind: "invalid-json" }, "invalid JSON"],
  [
    "missing encoded_jit_config in response",
    { kind: "missing-fields", payload: { runner: { id: 42 } } },
    "missing runner.id or encoded_jit_config",
  ],
  [
    "missing runner.id in response",
    {
      kind: "missing-fields",
      payload: { runner: {}, encoded_jit_config: SECRET_JIT },
    },
    "missing runner.id or encoded_jit_config",
  ],
])(
  "failed registration (%s) exits non-zero with redacted error and never starts runner",
  async (_name, mode, expectedDiag) => {
    serverMode = mode;
    const box = createRunnerSandbox();
    const result = await start(box, orgEnv());
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(expectedDiag);
    expect(existsSync(box.runnerLog)).toBe(false);
  },
);

test.each<[string, Record<string, string>, string[]]>([
  [
    "missing credentials and scope",
    {},
    ["GITHUB_ACTIONS_TOKEN", "GITHUB_ACTIONS_SCOPE"],
  ],
  [
    "an unknown scope",
    { ...tokenEnv, GITHUB_ACTIONS_SCOPE: "enterprise" },
    ["GITHUB_ACTIONS_SCOPE must be org or repo"],
  ],
  [
    "org scope without an organization",
    { ...tokenEnv, GITHUB_ACTIONS_SCOPE: "org" },
    ["GITHUB_ACTIONS_ORG"],
  ],
  [
    "a repository without an owner",
    {
      ...tokenEnv,
      GITHUB_ACTIONS_SCOPE: "repo",
      GITHUB_ACTIONS_REPO: "invalid-repo-without-slash",
    },
    ["GITHUB_ACTIONS_REPO must be in owner/repo format"],
  ],
  [
    "a 65-character runner name",
    { ...orgEnv(), GITHUB_ACTIONS_RUNNER_NAME: "r".repeat(65) },
    ["GITHUB_ACTIONS_RUNNER_NAME must be at most 64 characters"],
  ],
  [
    "an unknown RUNNER_MODE",
    { ...tokenEnv, RUNNER_MODE: "unknown-ci-mode" },
    ["RUNNER_MODE must be buildkite or github-actions"],
  ],
])("rejects %s without starting runner", async (_name, env, messages) => {
  const box = createRunnerSandbox();
  const result = await start(box, env);
  expect(result.exitCode).toBe(64);
  for (const message of messages) expect(result.stderr).toContain(message);
  expectNotStarted(box);
});

test.each([
  {
    signal: "SIGTERM" as const,
    scope: "org",
    env: orgEnv("signal-org"),
    expectedDelete: "/orgs/signal-org/actions/runners/42",
  },
  {
    signal: "SIGINT" as const,
    scope: "repo",
    env: {
      ...tokenEnv,
      GITHUB_ACTIONS_SCOPE: "repo",
      GITHUB_ACTIONS_REPO: "octocat/signal-repo",
    },
    expectedDelete: "/repos/octocat/signal-repo/actions/runners/42",
  },
])(
  "forwards $signal through run.sh -> run-helper.sh -> Runner.Listener, waits for listener exit, then DELETEs registration and cleans up ($scope scope)",
  async ({ signal, env, expectedDelete }) => {
    const box = createRunnerSandbox({ waitForSignal: true });
    onDeleteRequest = () => {
      appendFileSync(box.timelineLog, "api-delete\n");
    };
    const proc = Bun.spawn(["bash", entrypointScript, "start"], {
      env: baseEnv(box, {
        ...env,
        BUNNY_CLEANUP_SCRIPT: box.cleanupWrapper,
      }),
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      for (let i = 0; i < 200 && !existsSync(box.readyFile); i++) {
        await Bun.sleep(20);
      }
      expect(existsSync(box.readyFile)).toBe(true);

      const listenerPid = Number(
        readFileSync(box.listenerPidFile, "utf8").trim(),
      );
      expect(listenerPid).toBeGreaterThan(0);

      proc.kill(signal);
      const exitCode = await proc.exited;
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();

      expect(exitCode, stderr).toBe(0);
      assertNoSecretsLeaked(stdout, stderr);

      // Upstream run.sh (RUNNER_MANUALLY_TRAP_SIG=1) translates both TERM and INT
      // into kill -INT -$PID for run-helper.sh + Runner.Listener.
      expect(readFileSync(box.signalLog, "utf8").trim()).toBe("caught=INT");

      // Verify exact ordering: Runner.Listener receives signal and finishes graceful
      // shutdown with workDir intact BEFORE DELETE deregistration and cleanup run.
      expect(lines(box.timelineLog)).toEqual([
        "listener-signal:INT",
        "work-intact-during-shutdown",
        "listener-exited",
        "api-delete",
        "cleanup-start",
      ]);

      // Confirm Runner.Listener process is no longer alive.
      expect(() => process.kill(listenerPid, 0)).toThrow();

      expect(recordedRequests.map((r) => `${r.method} ${r.path}`)).toEqual([
        `POST ${expectedDelete.replace(/\/42$/, "/generate-jitconfig")}`,
        `DELETE ${expectedDelete}`,
      ]);
      expect(recordedRequests[1]!.authorization).toBe(`Bearer ${SECRET_TOKEN}`);

      // Post-job cleanup wiped the work checkout after listener exited.
      expect(existsSync(join(box.workDir, "job-checkout"))).toBe(false);
      expect(
        readFileSync(join(box.stateDir, "cleanup.state"), "utf8"),
      ).toContain("outcome=ok");
    } finally {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Already exited
      }
      if (existsSync(box.listenerPidFile)) {
        const pid = Number(readFileSync(box.listenerPidFile, "utf8").trim());
        if (pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already exited
          }
        }
      }
    }
  },
);

test("wraps actions/runner with bunny-limit-job when CPU or memory limits are configured", async () => {
  const box = createRunnerSandbox();
  const limitLog = join(box.root, "limit-job.log");
  const fakeLimitJob = join(box.root, "fake-limit-job");
  writeFileSync(
    fakeLimitJob,
    `#!/bin/bash
set -euo pipefail
args=()
while [[ $# -gt 0 && $1 != -- ]]; do
    args+=("$1")
    shift
done
shift
printf '%s\\n' "\${args[@]}" > "${limitLog}"
exec "$@"
`,
    { mode: 0o755 },
  );

  const result = await start(box, {
    ...orgEnv("limited-org"),
    BK_BUNNY_JOB_CPU_MILLIS: "1500",
    BK_BUNNY_JOB_MEMORY_MIB: "2048",
    BUNNY_LIMIT_JOB: fakeLimitJob,
  });

  expect(result.exitCode, result.stderr).toBe(0);
  expect(lines(limitLog)).toEqual([
    "--cpu-millis",
    "1500",
    "--memory-mib",
    "2048",
  ]);
  expectStarted(box);
});

test("Buildkite mode remains the default when RUNNER_MODE is unset or set to buildkite", () => {
  const dir = createTempDir("gha-default-bk-");
  const patchedEntrypoint = join(dir, "entrypoint");
  const fakeUpstream = join(dir, "upstream");
  writeFileSync(fakeUpstream, '#!/bin/sh\nprintf "upstream-arg=%s\\n" "$@"\n', {
    mode: 0o755,
  });
  chmodSync(fakeUpstream, 0o755);
  writeFileSync(
    patchedEntrypoint,
    readFileSync(entrypointScript, "utf8").replace(
      "exec /usr/local/bin/buildkite-agent-entrypoint",
      `exec "${fakeUpstream}"`,
    ),
    { mode: 0o755 },
  );

  for (const modeEnv of [{}, { RUNNER_MODE: "buildkite" }]) {
    const ver = Bun.spawnSync(["bash", patchedEntrypoint, "--version"], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...modeEnv },
    });
    expect(ver.exitCode).toBe(0);
    expect(ver.stdout.toString()).toBe("upstream-arg=--version\n");

    const startMissing = Bun.spawnSync(["bash", patchedEntrypoint, "start"], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...modeEnv },
    });
    expect(startMissing.exitCode).toBe(64);
    expect(startMissing.stderr.toString()).toContain(
      "BUILDKITE_AGENT_TOKEN BUILDKITE_AGENT_QUEUE",
    );
  }
});

test("docs/github-actions-mode.md documents configuration and avoids prose ceiling wording", () => {
  const docPath = resolve(repoRoot, "docs/github-actions-mode.md");
  expect(existsSync(docPath)).toBe(true);
  const content = readFileSync(docPath, "utf8");
  expect(content).toContain("RUNNER_MODE=github-actions");
  expect(content).toContain("github-actions-runner");
  expect(content).toContain("GITHUB_ACTIONS_TOKEN_FILE");
  expect(content).toContain("GITHUB_ACTIONS_JIT_CONFIG");
  expect(content).toContain("generate-jitconfig");
  const proseOnly = content
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ");
  expect(proseOnly).not.toMatch(/\bceilings?\b/i);
});

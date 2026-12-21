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
          return new Response(serverMode.body, {
            status: serverMode.status,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (serverMode.kind === "invalid-json") {
          return new Response("{not valid json", {
            status: 201,
            headers: { "Content-Type": "application/json" },
          });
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

interface Sandbox {
  root: string;
  runnerDir: string;
  workDir: string;
  tmpDir: string;
  sysTmpDir: string;
  homeDir: string;
  stateDir: string;
  runnerLog: string;
  runnerEnvLog: string;
  signalLog: string;
  readyFile: string;
  timelineLog: string;
  listenerPidFile: string;
  cleanupWrapper: string;
}

function createRunnerSandbox(
  opts: { waitForSignal?: boolean; exitCode?: number } = {},
): Sandbox {
  const root = createTempDir("gha-runner-test-");
  const runnerDir = join(root, "actions-runner");
  const runnerBinDir = join(runnerDir, "bin");
  const workDir = join(root, "work");
  const tmpDir = join(root, "tmp");
  const sysTmpDir = join(root, "sys-tmp");
  const homeDir = join(root, "home");
  const stateDir = join(root, "telemetry");
  for (const d of [
    runnerDir,
    runnerBinDir,
    workDir,
    join(tmpDir, "job"),
    sysTmpDir,
    homeDir,
    stateDir,
  ]) {
    mkdirSync(d, { recursive: true });
  }

  const runnerLog = join(root, "runner-args.log");
  const runnerEnvLog = join(root, "runner-env.log");
  const signalLog = join(root, "runner-signal.log");
  const readyFile = join(root, "runner.ready");
  const timelineLog = join(root, "timeline.log");
  const listenerPidFile = join(root, "listener.pid");
  const cleanupWrapper = join(root, "cleanup-wrapper.sh");

  writeFileSync(
    cleanupWrapper,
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
      join(runnerBinDir, "Runner.Listener"),
      `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$$" > "${listenerPidFile}"
printf '%s\\n' "$@" >> "${runnerLog}"
env > "${runnerEnvLog}"
mkdir -p "${workDir}/job-checkout"
printf 'ephemeral-data' > "${workDir}/job-checkout/file.txt"
on_sig() {
    printf 'caught=%s\\n' "$1" > "${signalLog}"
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
printf 'ready\\n' > "${readyFile}"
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
printf '%s\\n' "$@" >> "${runnerLog}"
env > "${runnerEnvLog}"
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

  return {
    root,
    runnerDir,
    workDir,
    tmpDir,
    sysTmpDir,
    homeDir,
    stateDir,
    runnerLog,
    runnerEnvLog,
    signalLog,
    readyFile,
    timelineLog,
    listenerPidFile,
    cleanupWrapper,
  };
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

async function runEntrypoint(
  args: string[],
  env: Record<string, string>,
  script: string = entrypointScript,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bash", script, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

function assertNoSecretsLeaked(stdout: string, stderr: string) {
  const combined = `${stdout}\n${stderr}`;
  expect(combined).not.toContain(SECRET_TOKEN);
  expect(combined).not.toContain(SECRET_JIT);
  expect(combined).not.toMatch(/Bearer\s+\S+/i);
  expect(combined).not.toMatch(/Authorization\s*:/i);
}

test("disk still full after cleanup blocks Actions registration and launch", async () => {
  const box = createRunnerSandbox();
  const result = await runEntrypoint(
    ["start"],
    baseEnv(box, {
      GITHUB_ACTIONS_TOKEN: SECRET_TOKEN,
      GITHUB_ACTIONS_SCOPE: "org",
      GITHUB_ACTIONS_ORG: "example-org",
      BK_BUNNY_EPHEMERAL_LIMIT_BYTES: "1",
      RUNNER_TOOL_CACHE: box.runnerDir,
    }),
  );
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("refusing job");
  assertNoSecretsLeaked(result.stdout, result.stderr);
  expect(recordedRequests).toHaveLength(0);
  expect(existsSync(box.runnerLog)).toBe(false);
});

test("a stop during the Actions disk check skips registration and launch", async () => {
  const box = createRunnerSandbox();
  writeFileSync(box.cleanupWrapper, '#!/bin/bash\nkill -TERM "$PPID"\n');
  const result = await runEntrypoint(
    ["start"],
    baseEnv(box, {
      GITHUB_ACTIONS_TOKEN: SECRET_TOKEN,
      GITHUB_ACTIONS_SCOPE: "org",
      GITHUB_ACTIONS_ORG: "example-org",
      BUNNY_CLEANUP_SCRIPT: box.cleanupWrapper,
    }),
  );
  expect(result.exitCode).toBe(0);
  expect(recordedRequests).toHaveLength(0);
  expect(existsSync(box.runnerLog)).toBe(false);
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
  const result = await runEntrypoint(
    ["start"],
    baseEnv(box, {
      GITHUB_ACTIONS_WORK_DIR: "_work",
      GITHUB_ACTIONS_JIT_CONFIG: SECRET_JIT,
      BK_BUNNY_EPHEMERAL_LIMIT_BYTES: String(1024 ** 2),
    }),
  );
  expect(result.exitCode, result.stderr).toBe(0);
});

test("org-scope JIT registration starts runner with --jitconfig, scrubs token from runner env, runs post-job cleanup, and exits 0", async () => {
  const box = createRunnerSandbox();
  const result = await runEntrypoint(
    ["start"],
    baseEnv(box, {
      GITHUB_ACTIONS_TOKEN: SECRET_TOKEN,
      GITHUB_ACTIONS_SCOPE: "org",
      GITHUB_ACTIONS_ORG: "example-org",
      GITHUB_ACTIONS_RUNNER_NAME: "magickites-org-01",
      GITHUB_ACTIONS_LABELS: "self-hosted, linux, x64, magickites-custom",
      GITHUB_ACTIONS_RUNNER_GROUP_ID: "7",
    }),
  );

  expect(result.exitCode, result.stderr).toBe(0);
  assertNoSecretsLeaked(result.stdout, result.stderr);

  expect(recordedRequests).toHaveLength(1);
  expect(recordedRequests[0]).toEqual({
    method: "POST",
    path: "/orgs/example-org/actions/runners/generate-jitconfig",
    authorization: `Bearer ${SECRET_TOKEN}`,
    accept: "application/vnd.github+json",
    apiVersion: "2022-11-28",
    body: {
      name: "magickites-org-01",
      runner_group_id: 7,
      labels: ["self-hosted", "linux", "x64", "magickites-custom"],
      work_folder: box.workDir,
    },
  });

  // Runner was invoked once with --jitconfig <encoded_jit_config>.
  expect(readFileSync(box.runnerLog, "utf8").trim().split("\n")).toEqual([
    "--jitconfig",
    SECRET_JIT,
  ]);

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
  const result = await runEntrypoint(
    ["start"],
    baseEnv(box, {
      GITHUB_ACTIONS_TOKEN: SECRET_TOKEN,
      GITHUB_ACTIONS_SCOPE: "repo",
      GITHUB_ACTIONS_REPO: "octocat/hello-world",
    }),
  );

  expect(result.exitCode, result.stderr).toBe(0);
  assertNoSecretsLeaked(result.stdout, result.stderr);

  expect(recordedRequests).toHaveLength(1);
  expect(recordedRequests[0]!.method).toBe("POST");
  expect(recordedRequests[0]!.path).toBe(
    "/repos/octocat/hello-world/actions/runners/generate-jitconfig",
  );
  expect(recordedRequests[0]!.authorization).toBe(`Bearer ${SECRET_TOKEN}`);
  const reqBody = recordedRequests[0]!.body as Record<string, unknown>;
  expect(reqBody.runner_group_id).toBe(1);
  expect(reqBody.labels).toEqual(["self-hosted", "linux", "x64", "magickites"]);
  expect(reqBody.work_folder).toBe(box.workDir);
  expect(typeof reqBody.name).toBe("string");
  expect((reqBody.name as string).length).toBeGreaterThan(0);

  expect(readFileSync(box.runnerLog, "utf8").trim().split("\n")).toEqual([
    "--jitconfig",
    SECRET_JIT,
  ]);
  expect(existsSync(join(box.workDir, "job-checkout"))).toBe(false);
});

test("supports mounted credential files (GITHUB_ACTIONS_TOKEN_FILE and GITHUB_ACTIONS_JIT_CONFIG_FILE)", async () => {
  const box = createRunnerSandbox();
  const tokenFile = join(box.root, "gh-token");
  writeFileSync(tokenFile, `  ${SECRET_TOKEN}\n`, { mode: 0o600 });

  const fromTokenFile = await runEntrypoint(
    ["start"],
    baseEnv(box, {
      GITHUB_ACTIONS_TOKEN_FILE: tokenFile,
      GITHUB_ACTIONS_SCOPE: "org",
      GITHUB_ACTIONS_ORG: "file-org",
    }),
  );
  expect(fromTokenFile.exitCode, fromTokenFile.stderr).toBe(0);
  assertNoSecretsLeaked(fromTokenFile.stdout, fromTokenFile.stderr);
  expect(recordedRequests).toHaveLength(1);
  expect(recordedRequests[0]!.authorization).toBe(`Bearer ${SECRET_TOKEN}`);
  expect(readFileSync(box.runnerEnvLog, "utf8")).not.toContain(SECRET_TOKEN);
  expect(readFileSync(box.runnerEnvLog, "utf8")).not.toContain(
    "GITHUB_ACTIONS_TOKEN_FILE=",
  );

  // Pre-minted JIT config file skips POST generate-jitconfig completely.
  recordedRequests = [];
  const box2 = createRunnerSandbox();
  const jitFile = join(box2.root, "jit-config");
  writeFileSync(jitFile, `${SECRET_JIT}\n`, { mode: 0o600 });

  const fromJitFile = await runEntrypoint(
    ["start"],
    baseEnv(box2, {
      GITHUB_ACTIONS_JIT_CONFIG_FILE: jitFile,
    }),
  );
  expect(fromJitFile.exitCode, fromJitFile.stderr).toBe(0);
  assertNoSecretsLeaked(fromJitFile.stdout, fromJitFile.stderr);
  expect(recordedRequests).toHaveLength(0);
  expect(readFileSync(box2.runnerLog, "utf8").trim().split("\n")).toEqual([
    "--jitconfig",
    SECRET_JIT,
  ]);
  expect(readFileSync(box2.runnerEnvLog, "utf8")).not.toContain(
    "GITHUB_ACTIONS_JIT_CONFIG",
  );
  expect(existsSync(join(box2.workDir, "job-checkout"))).toBe(false);
});

test.each([
  {
    name: "HTTP 401 with echoed secret in error body",
    mode: {
      kind: "http-error" as const,
      status: 401,
      body: JSON.stringify({
        message: `Bad credentials for Authorization: Bearer ${SECRET_TOKEN} (${SECRET_TOKEN})`,
      }),
    },
    expectedDiag: "HTTP 401",
  },
  {
    name: "HTTP 403 forbidden",
    mode: {
      kind: "http-error" as const,
      status: 403,
      body: JSON.stringify({
        message: "Resource not accessible by integration",
      }),
    },
    expectedDiag: "HTTP 403",
  },
  {
    name: "HTTP 500 server error",
    mode: {
      kind: "http-error" as const,
      status: 500,
      body: JSON.stringify({ message: "Internal Server Error" }),
    },
    expectedDiag: "HTTP 500",
  },
  {
    name: "invalid JSON response",
    mode: { kind: "invalid-json" as const },
    expectedDiag: "invalid JSON",
  },
  {
    name: "missing encoded_jit_config in response",
    mode: { kind: "missing-fields" as const, payload: { runner: { id: 42 } } },
    expectedDiag: "missing runner.id or encoded_jit_config",
  },
  {
    name: "missing runner.id in response",
    mode: {
      kind: "missing-fields" as const,
      payload: { runner: {}, encoded_jit_config: SECRET_JIT },
    },
    expectedDiag: "missing runner.id or encoded_jit_config",
  },
])(
  "failed registration ($name) exits non-zero with redacted error and never starts runner",
  async ({ mode, expectedDiag }) => {
    serverMode = mode;
    const box = createRunnerSandbox();

    const result = await runEntrypoint(
      ["start"],
      baseEnv(box, {
        GITHUB_ACTIONS_TOKEN: SECRET_TOKEN,
        GITHUB_ACTIONS_SCOPE: "org",
        GITHUB_ACTIONS_ORG: "example-org",
      }),
    );

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(expectedDiag);
    assertNoSecretsLeaked(result.stdout, result.stderr);
    expect(existsSync(box.runnerLog)).toBe(false);
  },
);

test("rejects missing or invalid GitHub Actions config and unknown RUNNER_MODE without starting runner", () => {
  const box = createRunnerSandbox();

  const missingCreds = Bun.spawnSync(["bash", entrypointScript, "start"], {
    env: baseEnv(box),
  });
  expect(missingCreds.exitCode).toBe(64);
  expect(missingCreds.stderr.toString()).toContain("GITHUB_ACTIONS_TOKEN");
  expect(missingCreds.stderr.toString()).toContain("GITHUB_ACTIONS_SCOPE");
  expect(existsSync(box.runnerLog)).toBe(false);

  const badScope = Bun.spawnSync(["bash", entrypointScript, "start"], {
    env: baseEnv(box, {
      GITHUB_ACTIONS_TOKEN: SECRET_TOKEN,
      GITHUB_ACTIONS_SCOPE: "enterprise",
    }),
  });
  expect(badScope.exitCode).toBe(64);
  expect(badScope.stderr.toString()).toContain(
    "GITHUB_ACTIONS_SCOPE must be org or repo",
  );
  assertNoSecretsLeaked(badScope.stdout.toString(), badScope.stderr.toString());
  expect(existsSync(box.runnerLog)).toBe(false);

  const missingOrg = Bun.spawnSync(["bash", entrypointScript, "start"], {
    env: baseEnv(box, {
      GITHUB_ACTIONS_TOKEN: SECRET_TOKEN,
      GITHUB_ACTIONS_SCOPE: "org",
    }),
  });
  expect(missingOrg.exitCode).toBe(64);
  expect(missingOrg.stderr.toString()).toContain("GITHUB_ACTIONS_ORG");
  expect(existsSync(box.runnerLog)).toBe(false);

  const badRepo = Bun.spawnSync(["bash", entrypointScript, "start"], {
    env: baseEnv(box, {
      GITHUB_ACTIONS_TOKEN: SECRET_TOKEN,
      GITHUB_ACTIONS_SCOPE: "repo",
      GITHUB_ACTIONS_REPO: "invalid-repo-without-slash",
    }),
  });
  expect(badRepo.exitCode).toBe(64);
  expect(badRepo.stderr.toString()).toContain(
    "GITHUB_ACTIONS_REPO must be in owner/repo format",
  );
  expect(existsSync(box.runnerLog)).toBe(false);

  const longName = Bun.spawnSync(["bash", entrypointScript, "start"], {
    env: baseEnv(box, {
      GITHUB_ACTIONS_TOKEN: SECRET_TOKEN,
      GITHUB_ACTIONS_SCOPE: "org",
      GITHUB_ACTIONS_ORG: "example-org",
      GITHUB_ACTIONS_RUNNER_NAME: "r".repeat(65),
    }),
  });
  expect(longName.exitCode).toBe(64);
  expect(longName.stderr.toString()).toContain(
    "GITHUB_ACTIONS_RUNNER_NAME must be at most 64 characters",
  );
  assertNoSecretsLeaked(longName.stdout.toString(), longName.stderr.toString());
  expect(existsSync(box.runnerLog)).toBe(false);

  const unknownMode = Bun.spawnSync(["bash", entrypointScript, "start"], {
    env: baseEnv(box, {
      RUNNER_MODE: "unknown-ci-mode",
      GITHUB_ACTIONS_TOKEN: SECRET_TOKEN,
    }),
  });
  expect(unknownMode.exitCode).toBe(64);
  expect(unknownMode.stderr.toString()).toContain(
    "RUNNER_MODE must be buildkite or github-actions",
  );
  assertNoSecretsLeaked(
    unknownMode.stdout.toString(),
    unknownMode.stderr.toString(),
  );
  expect(existsSync(box.runnerLog)).toBe(false);
});

test.each([
  {
    signal: "SIGTERM" as const,
    scope: "org" as const,
    target: "signal-org",
    expectedDelete: "/orgs/signal-org/actions/runners/42",
  },
  {
    signal: "SIGINT" as const,
    scope: "repo" as const,
    target: "octocat/signal-repo",
    expectedDelete: "/repos/octocat/signal-repo/actions/runners/42",
  },
])(
  "forwards $signal through run.sh -> run-helper.sh -> Runner.Listener, waits for listener exit, then DELETEs registration and cleans up ($scope scope)",
  async ({ signal, scope, target, expectedDelete }) => {
    const box = createRunnerSandbox({ waitForSignal: true });
    onDeleteRequest = () => {
      appendFileSync(box.timelineLog, "api-delete\n");
    };
    const scopeEnv: Record<string, string> =
      scope === "org"
        ? { GITHUB_ACTIONS_SCOPE: "org", GITHUB_ACTIONS_ORG: target }
        : { GITHUB_ACTIONS_SCOPE: "repo", GITHUB_ACTIONS_REPO: target };

    const proc = Bun.spawn(["bash", entrypointScript, "start"], {
      env: baseEnv(box, {
        GITHUB_ACTIONS_TOKEN: SECRET_TOKEN,
        BUNNY_CLEANUP_SCRIPT: box.cleanupWrapper,
        ...scopeEnv,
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
      expect(readFileSync(box.timelineLog, "utf8").trim().split("\n")).toEqual([
        "listener-signal:INT",
        "work-intact-during-shutdown",
        "listener-exited",
        "api-delete",
        "cleanup-start",
      ]);

      // Confirm Runner.Listener process is no longer alive.
      let listenerAlive = false;
      try {
        process.kill(listenerPid, 0);
        listenerAlive = true;
      } catch {
        listenerAlive = false;
      }
      expect(listenerAlive).toBe(false);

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

  const result = await runEntrypoint(
    ["start"],
    baseEnv(box, {
      GITHUB_ACTIONS_TOKEN: SECRET_TOKEN,
      GITHUB_ACTIONS_SCOPE: "org",
      GITHUB_ACTIONS_ORG: "limited-org",
      BK_BUNNY_JOB_CPU_MILLIS: "1500",
      BK_BUNNY_JOB_MEMORY_MIB: "2048",
      BUNNY_LIMIT_JOB: fakeLimitJob,
    }),
  );

  expect(result.exitCode, result.stderr).toBe(0);
  assertNoSecretsLeaked(result.stdout, result.stderr);
  expect(readFileSync(limitLog, "utf8").trim().split("\n")).toEqual([
    "--cpu-millis",
    "1500",
    "--memory-mib",
    "2048",
  ]);
  expect(readFileSync(box.runnerLog, "utf8").trim().split("\n")).toEqual([
    "--jitconfig",
    SECRET_JIT,
  ]);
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

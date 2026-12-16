import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const builderEntrypointPath = resolve(repoRoot, "runner/builder-entrypoint.sh");
const smokeBuilderPath = resolve(repoRoot, "runner/smoke-builder.sh");
const dockerfilePath = resolve(repoRoot, "runner/Dockerfile");
const versionsPath = resolve(repoRoot, "runner/versions.env");
const verifyScriptPath = resolve(repoRoot, "scripts/verify.sh");
const workflowPath = resolve(repoRoot, ".github/workflows/verify.yml");
const fixturesDir = resolve(repoRoot, "tests/fixtures/builder");

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(path: string, content: string): string {
  writeFileSync(path, content, { encoding: "utf8" });
  chmodSync(path, 0o755);
  return path;
}

function parseVersionsEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq > 0) {
      result[line.slice(0, eq)] = line.slice(eq + 1);
    }
  }
  return result;
}

interface MockFixture {
  root: string;
  binDir: string;
  logDir: string;
  subuidPath: string;
  subgidPath: string;
  runtimeDir: string;
  stateDir: string;
  dockerConfigDir: string;
  env: Record<string, string>;
}

function createBuilderMocks(
  options: {
    probeFail?: boolean;
    probeStderr?: string;
    agentExitCode?: number;
    agentSleepSeconds?: number;
  } = {},
): MockFixture {
  const root = makeTempDir("magickites-builder-test-");
  const binDir = join(root, "bin");
  const logDir = join(root, "logs");
  const subuidPath = join(root, "etc/subuid");
  const subgidPath = join(root, "etc/subgid");
  const runtimeDir = join(root, "run/buildkit");
  const stateDir = join(root, "state/buildkit");
  const dockerConfigDir = join(root, "home/.docker");

  Bun.spawnSync([
    "mkdir",
    "-p",
    binDir,
    logDir,
    join(root, "etc"),
    join(root, "home"),
  ]);

  const setprivBin = writeExecutable(
    join(binDir, "mock-setpriv"),
    `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$*" >> "${logDir}/setpriv.log"
while (( $# > 0 )); do
  if [[ "$1" == "--" ]]; then
    shift
    break
  fi
  shift
done
exec "$@"
`,
  );

  const rootlesskitBin = writeExecutable(
    join(binDir, "mock-rootlesskit"),
    `#!/bin/bash
set -euo pipefail
test -z "\${MAGICKITES_RUNNER_TOKEN-}\${MAGICKITES_RUNNER_FD-}" || exit 97
printf '%s\\n' "$*" >> "${logDir}/rootlesskit.log"
# Detect probe invocation (/bin/sh -c ...) vs buildkitd invocation.
for arg in "$@"; do
  if [[ "$arg" == "/bin/sh" ]]; then
    if [[ "${options.probeFail ? "1" : "0"}" == "1" ]]; then
      printf '%s\\n' "${options.probeStderr ?? "newuidmap: write to uid_map failed: Operation not permitted (EINVAL)"}" >&2
      exit 1
    fi
    exit 0
  fi
done
while (( $# > 0 )); do
  if [[ "$1" == "--" ]]; then
    shift
    break
  fi
  shift
done
exec "$@"
`,
  );

  const buildkitdBin = writeExecutable(
    join(binDir, "mock-buildkitd"),
    `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$*" >> "${logDir}/buildkitd.args"
printf '%s\\n' "$$" > "${logDir}/buildkitd.pid"
printf 'GOMEMLIMIT=%s\\n' "\${GOMEMLIMIT-}" > "${logDir}/buildkitd.env"
sock=""
while (( $# > 0 )); do
  if [[ "$1" == "--addr" ]]; then
    sock="\${2#unix://}"
    shift 2
    continue
  fi
  shift
done
if [[ -n "$sock" ]]; then
  touch "$sock"
fi
trap 'printf "stopped\\n" > "${logDir}/buildkitd.stopped"; exit 0' TERM INT
while true; do
  sleep 0.1
done
`,
  );

  const buildctlBin = writeExecutable(
    join(binDir, "mock-buildctl"),
    `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$*" >> "${logDir}/buildctl.log"
sock=""
while (( $# > 0 )); do
  if [[ "$1" == "--addr" ]]; then
    sock="\${2#unix://}"
    shift 2
    continue
  fi
  shift
done
test -e "$sock"
printf 'ID\\tPLATFORMS\\noci\\tlinux/amd64\\n'
`,
  );

  const dockerBin = writeExecutable(
    join(binDir, "mock-docker"),
    `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$*" >> "${logDir}/docker.log"
printf 'DOCKER_CONFIG=%s\\n' "\${DOCKER_CONFIG-}" >> "${logDir}/docker.env"
exit 0
`,
  );

  const limitJobBin = writeExecutable(
    join(binDir, "mock-limit-job"),
    `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$*" >> "${logDir}/limit-job.log"
while (( $# > 0 )); do
  if [[ "$1" == "--" ]]; then
    shift
    break
  fi
  shift
done
exec "$@"
`,
  );

  const agentEntrypoint = writeExecutable(
    join(binDir, "mock-agent-entrypoint"),
    `#!/bin/bash
set -euo pipefail
test -z "\${MAGICKITES_RUNNER_TOKEN-}" || exit 98
if [[ \${MAGICKITES_RUNNER_FD-} == 9 ]]; then
  IFS= read -r bootstrap <&9
  [[ $bootstrap == shared-fixture ]] || exit 99
  touch "${logDir}/bootstrap-read"
fi
printf '%s\\n' "$*" > "${logDir}/agent.args"
printf 'BUILDKIT_HOST=%s\\nDOCKER_CONFIG=%s\\nBUILDX_BUILDER=%s\\nBK_BUNNY_JOB_CPU_MILLIS=%s\\nBK_BUNNY_JOB_MEMORY_MIB=%s\\n' \\
  "\${BUILDKIT_HOST-}" "\${DOCKER_CONFIG-}" "\${BUILDX_BUILDER-}" "\${BK_BUNNY_JOB_CPU_MILLIS-}" "\${BK_BUNNY_JOB_MEMORY_MIB-}" \\
  > "${logDir}/agent.env"
${
  options.agentSleepSeconds
    ? `trap 'printf "agent-term\\n" > "${logDir}/agent.term"; exit 143' TERM INT
printf '%s\\n' "$$" > "${logDir}/agent.pid"
sleep ${options.agentSleepSeconds} &
wait $!`
    : `exit ${options.agentExitCode ?? 0}`
}
`,
  );

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    BK_BUILDER_USER: "buildkite-agent",
    BK_BUILDER_UID: "10001",
    BK_BUILDER_GID: "10001",
    BK_BUILDER_HOME: join(root, "home"),
    BK_BUILDER_SUBUID_FILE: subuidPath,
    BK_BUILDER_SUBGID_FILE: subgidPath,
    BK_BUILDER_RUNTIME_DIR: runtimeDir,
    BK_BUILDER_STATE_DIR: stateDir,
    BK_BUILDER_DOCKER_CONFIG: dockerConfigDir,
    BK_BUILDER_READY_TIMEOUT: "5",
    BK_BUILDER_SETPRIV_BIN: setprivBin,
    BK_BUILDER_ROOTLESSKIT_BIN: rootlesskitBin,
    BK_BUILDER_BUILDKITD_BIN: buildkitdBin,
    BK_BUILDER_BUILDCTL_BIN: buildctlBin,
    BK_BUILDER_DOCKER_BIN: dockerBin,
    BK_BUILDER_LIMIT_JOB: limitJobBin,
    BK_BUILDER_AGENT_ENTRYPOINT: agentEntrypoint,
  };

  return {
    root,
    binDir,
    logDir,
    subuidPath,
    subgidPath,
    runtimeDir,
    stateDir,
    dockerConfigDir,
    env,
  };
}

test("runner/Dockerfile, runner/versions.env, vendored fixtures, and CI scripts wire builder-runner cleanly", () => {
  const versions = parseVersionsEnv(readFileSync(versionsPath, "utf8"));
  const requiredBuilderKeys = [
    "BUILDKIT_VERSION",
    "BUILDKIT_SHA256",
    "ROOTLESSKIT_VERSION",
    "ROOTLESSKIT_SHA256",
    "DOCKER_CLI_VERSION",
    "DOCKER_CLI_SHA256",
    "DOCKER_BUILDX_VERSION",
    "DOCKER_BUILDX_SHA256",
  ];
  for (const key of requiredBuilderKeys) {
    expect(versions[key], `missing ${key} in runner/versions.env`).toBeTruthy();
    if (key.endsWith("_SHA256")) {
      expect(versions[key]).toMatch(/^[0-9a-f]{64}$/);
    }
  }

  const dockerfile = readFileSync(dockerfilePath, "utf8");
  expect(dockerfile).toContain("FROM base AS builder-runner");
  expect(dockerfile).toContain("bunny-builder-entrypoint");
  expect(dockerfile).toContain(
    'ENTRYPOINT ["/usr/local/bin/bunny-builder-entrypoint"]',
  );
  expect(dockerfile).toContain("uidmap");
  expect(dockerfile).toContain("fuse-overlayfs");

  for (const scriptPath of [
    builderEntrypointPath,
    smokeBuilderPath,
    verifyScriptPath,
  ]) {
    const syntax = Bun.spawnSync(["bash", "-n", scriptPath]);
    expect(syntax.exitCode, syntax.stderr.toString()).toBe(0);
  }

  const nonrootOwner = readFileSync(
    join(fixturesDir, "Dockerfile.nonroot-owner"),
    "utf8",
  );
  expect(nonrootOwner).toContain("/etc/shadow");
  expect(nonrootOwner).toContain("0:42");
  expect(nonrootOwner).toContain("chown 0:42");

  const suppGroups = readFileSync(
    join(fixturesDir, "Dockerfile.supp-groups"),
    "utf8",
  );
  expect(suppGroups).toContain("groupadd");
  expect(suppGroups).toContain("chgrp");
  expect(suppGroups).toContain("id -G");

  const secretsCache = readFileSync(
    join(fixturesDir, "Dockerfile.secrets-cache"),
    "utf8",
  );
  expect(secretsCache).toContain("--mount=type=secret,id=github_token");
  expect(secretsCache).toContain(
    "--mount=type=cache,target=/var/cache/fixture",
  );
  expect(secretsCache).toContain("test ! -e /run/secrets/github_token");

  const verifyScript = readFileSync(verifyScriptPath, "utf8");
  expect(verifyScript).toContain("runner/smoke-builder.sh");

  const workflow = readFileSync(workflowPath, "utf8");
  expect(workflow).toContain("scripts/verify.sh builder");
});

test("builder-entrypoint.sh configures /etc/subuid and /etc/subgid idempotently while preserving other entries", () => {
  const fixture = createBuilderMocks();
  writeFileSync(
    fixture.subuidPath,
    "otheruser:200000:65536\nbuildkite-agent:50000:1000\n",
    "utf8",
  );
  writeFileSync(fixture.subgidPath, "otheruser:200000:65536\n", "utf8");

  const first = Bun.spawnSync(["bash", builderEntrypointPath, "start"], {
    env: fixture.env,
  });
  expect(first.exitCode, first.stderr.toString()).toBe(0);

  const expected = "otheruser:200000:65536\nbuildkite-agent:100000:65536\n";
  expect(readFileSync(fixture.subuidPath, "utf8")).toBe(expected);
  expect(readFileSync(fixture.subgidPath, "utf8")).toBe(expected);

  // Second run must keep files identical (idempotent).
  const second = Bun.spawnSync(["bash", builderEntrypointPath, "start"], {
    env: fixture.env,
  });
  expect(second.exitCode, second.stderr.toString()).toBe(0);
  expect(readFileSync(fixture.subuidPath, "utf8")).toBe(expected);
  expect(readFileSync(fixture.subgidPath, "utf8")).toBe(expected);
});

test("builder-entrypoint.sh fails clearly without starting buildkitd when subordinate ID mapping is unavailable", () => {
  const fixture = createBuilderMocks({
    probeFail: true,
    probeStderr: "newuidmap: write to uid_map failed: Invalid argument",
  });

  const result = Bun.spawnSync(["bash", builderEntrypointPath, "start"], {
    env: fixture.env,
  });
  expect(result.exitCode).not.toBe(0);

  const stderr = result.stderr.toString();
  expect(stderr).toContain("subordinate UID/GID");
  expect(stderr).toContain("EINVAL");
  expect(stderr).toContain("buildkitd was NOT started");
  expect(stderr).toContain("docs/remote-builder.md");
  expect(stderr).toContain("#199");

  // Critical invariant: buildkitd and agent must never have been started.
  expect(existsSync(join(fixture.logDir, "buildkitd.pid"))).toBe(false);
  expect(existsSync(join(fixture.logDir, "agent.args"))).toBe(false);
});

test("the builder hands the supervisor bootstrap only to the agent wrapper over a descriptor", () => {
  const fixture = createBuilderMocks();
  const result = Bun.spawnSync(["bash", builderEntrypointPath, "start"], {
    env: { ...fixture.env, MAGICKITES_RUNNER_TOKEN: "shared-fixture" },
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(existsSync(join(fixture.logDir, "bootstrap-read"))).toBe(true);
});

test("builder-entrypoint.sh starts rootless buildkitd, configures buildx remote driver, drops to non-root, and tears down cleanly", () => {
  const fixture = createBuilderMocks({ agentExitCode: 0 });

  const result = Bun.spawnSync(
    ["bash", builderEntrypointPath, "start", "--tags", "builder=1"],
    {
      env: fixture.env,
    },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);

  // Runtime dir must be 0700.
  expect(statSync(fixture.runtimeDir).mode & 0o777).toBe(0o700);

  // buildkitd received rootless flags and local Unix socket.
  const bkArgs = readFileSync(join(fixture.logDir, "buildkitd.args"), "utf8");
  expect(bkArgs).toContain("--rootless");
  expect(bkArgs).toContain(
    `--addr unix://${fixture.runtimeDir}/buildkitd.sock`,
  );
  expect(bkArgs).toContain(`--root ${fixture.stateDir}`);
  expect(bkArgs).toContain("--oci-worker-no-process-sandbox");

  // docker buildx remote builder wired against local socket under DOCKER_CONFIG.
  const dockerLog = readFileSync(join(fixture.logDir, "docker.log"), "utf8");
  expect(dockerLog).toContain(
    `buildx create --name magickites-local --driver remote --use unix://${fixture.runtimeDir}/buildkitd.sock`,
  );
  expect(readFileSync(join(fixture.logDir, "docker.env"), "utf8")).toContain(
    `DOCKER_CONFIG=${fixture.dockerConfigDir}`,
  );

  // Agent received exported BuildKit/Buildx env vars and exact args.
  const agentEnv = readFileSync(join(fixture.logDir, "agent.env"), "utf8");
  expect(agentEnv).toContain(
    `BUILDKIT_HOST=unix://${fixture.runtimeDir}/buildkitd.sock`,
  );
  expect(agentEnv).toContain(`DOCKER_CONFIG=${fixture.dockerConfigDir}`);
  expect(agentEnv).toContain("BUILDX_BUILDER=magickites-local");
  expect(readFileSync(join(fixture.logDir, "agent.args"), "utf8").trim()).toBe(
    "start --tags builder=1",
  );

  // Privilege drop: rootlesskit/buildkitd ran without --no-new-privs; agent job ran WITH --no-new-privs.
  const setprivLines = readFileSync(join(fixture.logDir, "setpriv.log"), "utf8")
    .trim()
    .split("\n");
  const buildkitdDrop = setprivLines.find(
    (line) =>
      line.includes("mock-rootlesskit") && line.includes("mock-buildkitd"),
  );
  expect(buildkitdDrop).toBeDefined();
  expect(buildkitdDrop).toContain(
    "--reuid=10001 --regid=10001 --clear-groups --",
  );
  expect(buildkitdDrop).not.toContain("--no-new-privs");

  const agentDrop = setprivLines.find((line) =>
    line.includes("mock-agent-entrypoint"),
  );
  expect(agentDrop).toBeDefined();
  expect(agentDrop).toContain(
    "--reuid=10001 --regid=10001 --clear-groups --no-new-privs --",
  );

  // buildkitd was cleanly terminated on exit and socket removed.
  expect(existsSync(join(fixture.logDir, "buildkitd.stopped"))).toBe(true);
  expect(existsSync(join(fixture.runtimeDir, "buildkitd.sock"))).toBe(false);
});

test("builder-entrypoint.sh applies pool CPU/memory limits (both CPU_MILLIS and CPU_CORES) to buildkitd", () => {
  // Case 1: BK_BUNNY_JOB_CPU_MILLIS + BK_BUNNY_JOB_MEMORY_MIB
  const f1 = createBuilderMocks();
  const r1 = Bun.spawnSync(["bash", builderEntrypointPath, "start"], {
    env: {
      ...f1.env,
      BK_BUNNY_JOB_CPU_MILLIS: "2500",
      BK_BUNNY_JOB_MEMORY_MIB: "4096",
    },
  });
  expect(r1.exitCode, r1.stderr.toString()).toBe(0);
  expect(readFileSync(join(f1.logDir, "limit-job.log"), "utf8")).toContain(
    "--cpu-millis 2500 --memory-mib 4096 --",
  );
  expect(readFileSync(join(f1.logDir, "buildkitd.args"), "utf8")).toContain(
    "--oci-max-parallelism=3",
  );
  expect(readFileSync(join(f1.logDir, "buildkitd.env"), "utf8")).toContain(
    "GOMEMLIMIT=3686MiB",
  );

  // Case 2: BK_BUNNY_JOB_CPU_CORES + BK_BUNNY_JOB_MEMORY_MIB (exported as BK_BUNNY_JOB_CPU_MILLIS to agent)
  const f2 = createBuilderMocks();
  const r2 = Bun.spawnSync(["bash", builderEntrypointPath, "start"], {
    env: {
      ...f2.env,
      BK_BUNNY_JOB_CPU_CORES: "1.5",
      BK_BUNNY_JOB_MEMORY_MIB: "2048",
    },
  });
  expect(r2.exitCode, r2.stderr.toString()).toBe(0);
  expect(readFileSync(join(f2.logDir, "limit-job.log"), "utf8")).toContain(
    "--cpu-millis 1500 --memory-mib 2048 --",
  );
  expect(readFileSync(join(f2.logDir, "buildkitd.args"), "utf8")).toContain(
    "--oci-max-parallelism=2",
  );
  expect(readFileSync(join(f2.logDir, "buildkitd.env"), "utf8")).toContain(
    "GOMEMLIMIT=1843MiB",
  );
  expect(readFileSync(join(f2.logDir, "agent.env"), "utf8")).toContain(
    "BK_BUNNY_JOB_CPU_MILLIS=1500",
  );
});

test("builder-entrypoint.sh propagates agent exit status and tears down buildkitd on SIGTERM", async () => {
  const fFail = createBuilderMocks({ agentExitCode: 64 });
  const rFail = Bun.spawnSync(["bash", builderEntrypointPath, "start"], {
    env: fFail.env,
  });
  expect(rFail.exitCode).toBe(64);
  expect(existsSync(join(fFail.logDir, "buildkitd.stopped"))).toBe(true);

  const fSig = createBuilderMocks({ agentSleepSeconds: 30 });
  const proc = Bun.spawn(["bash", builderEntrypointPath, "start"], {
    env: fSig.env,
    stdout: "pipe",
    stderr: "pipe",
  });

  const agentPidFile = join(fSig.logDir, "agent.pid");
  const deadline = Date.now() + 5000;
  while (!existsSync(agentPidFile) && Date.now() < deadline) {
    await Bun.sleep(50);
  }
  expect(existsSync(agentPidFile)).toBe(true);

  proc.kill("SIGTERM");
  const exitCode = await proc.exited;
  expect(exitCode).toBe(143);
  expect(existsSync(join(fSig.logDir, "agent.term"))).toBe(true);
  expect(existsSync(join(fSig.logDir, "buildkitd.stopped"))).toBe(true);
});

test("builder-entrypoint.sh --version fast path drops privileges without touching subuid or starting buildkitd", () => {
  const fixture = createBuilderMocks();
  const fastSetpriv = writeExecutable(
    join(fixture.binDir, "fast-setpriv"),
    `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$*" > "${fixture.logDir}/fast-setpriv.log"
printf 'buildkite-agent version 4.13.0\\n'
`,
  );

  const result = Bun.spawnSync(["bash", builderEntrypointPath, "--version"], {
    env: {
      ...fixture.env,
      BK_BUILDER_AGENT_ENTRYPOINT: "/usr/local/bin/bunny-buildkite-entrypoint",
      BK_BUILDER_SETPRIV_BIN: fastSetpriv,
    },
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim()).toBe(
    "buildkite-agent version 4.13.0",
  );
  expect(
    readFileSync(join(fixture.logDir, "fast-setpriv.log"), "utf8"),
  ).toContain(
    "--reuid=10001 --regid=10001 --clear-groups --no-new-privs -- /usr/local/bin/bunny-buildkite-entrypoint --version",
  );
  expect(existsSync(fixture.subuidPath)).toBe(false);
  expect(existsSync(join(fixture.logDir, "rootlesskit.log"))).toBe(false);
  expect(existsSync(join(fixture.logDir, "buildkitd.pid"))).toBe(false);
});

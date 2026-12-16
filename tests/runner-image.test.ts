import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const versionsPath = resolve(repoRoot, "runner/versions.env");
const dockerfilePath = resolve(repoRoot, "runner/Dockerfile");
const smokeScriptPath = resolve(repoRoot, "runner/smoke-image.sh");
const verifyScriptPath = resolve(repoRoot, "scripts/verify.sh");
const workflowPath = resolve(repoRoot, ".github/workflows/verify.yml");
const docsPath = resolve(repoRoot, "docs/runner-image.md");

function parseVersionsEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    expect(eq).toBeGreaterThan(0);
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    expect(result[key]).toBeUndefined();
    result[key] = value;
  }
  return result;
}

interface DockerStage {
  name: string;
  from: string;
  lines: string[];
}

function parseDockerfileStages(content: string): DockerStage[] {
  const stages: DockerStage[] = [];
  let current: DockerStage | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const match = trimmed.match(/^FROM\s+(\S+)\s+AS\s+(\S+)$/i);
    if (match) {
      const [, from = "", name = ""] = match;
      current = { from, name, lines: [] };
      stages.push(current);
    } else if (current) {
      current.lines.push(trimmed);
    }
  }
  return stages;
}

test("runner/versions.env pins every base digest, toolchain version, and SHA256 checksum", () => {
  const versions = parseVersionsEnv(readFileSync(versionsPath, "utf8"));

  const requiredKeys = [
    "BUILDKITE_AGENT_VERSION",
    "BUILDKITE_AGENT_IMAGE",
    "CRANE_VERSION",
    "CRANE_SHA256",
    "BUN_VERSION",
    "BUN_TOOLCHAIN_IMAGE",
    "RUSTUP_VERSION",
    "RUSTUP_INIT_SHA256",
    "RUST_TOOLCHAIN_VERSION",
    "SCCACHE_VERSION",
    "SCCACHE_SHA256",
    "NODE22_VERSION",
    "NODE22_SHA256",
    "NODE24_VERSION",
    "NODE24_SHA256",
    "NODE26_VERSION",
    "NODE26_SHA256",
    "NODE_DEFAULT_MAJOR",
    "COREPACK_VERSION",
    "COREPACK_SHA256",
    "PNPM_VERSION",
    "PNPM_SHA256",
    "STYLUA_VERSION",
    "STYLUA_SHA256",
    "ACTIONLINT_VERSION",
    "ACTIONLINT_SHA256",
    "RUFF_VERSION",
    "RUFF_SHA256",
    "GO_VERSION",
    "GO_SHA256",
    "CONAN_VERSION",
    "BUILDKIT_VERSION",
    "BUILDKIT_SHA256",
    "ROOTLESSKIT_VERSION",
    "ROOTLESSKIT_SHA256",
    "DOCKER_CLI_VERSION",
    "DOCKER_CLI_SHA256",
    "DOCKER_BUILDX_VERSION",
    "DOCKER_BUILDX_SHA256",
    "GITHUB_ACTIONS_RUNNER_VERSION",
    "GITHUB_ACTIONS_RUNNER_SHA256",
    "GH_VERSION",
    "GH_SHA256",
  ];

  for (const key of requiredKeys) {
    expect(versions[key], `missing ${key} in runner/versions.env`).toBeTruthy();
  }

  for (const [key, value] of Object.entries(versions)) {
    if (key.endsWith("_SHA256")) {
      expect(value, `${key} must be a 64-character hex SHA256`).toMatch(
        /^[0-9a-f]{64}$/,
      );
    }
    if (key.endsWith("_IMAGE")) {
      expect(value, `${key} must be digest-pinned`).toMatch(
        /@sha256:[0-9a-f]{64}$/,
      );
    }
  }
});

test("runner/Dockerfile builds one shared image and keeps every target non-root", () => {
  const versions = parseVersionsEnv(readFileSync(versionsPath, "utf8"));
  const dockerfile = readFileSync(dockerfilePath, "utf8");
  const stages = parseDockerfileStages(dockerfile);
  const byName = new Map(stages.map((s) => [s.name, s]));

  expect(byName.get("base")?.from).toBe(versions.BUILDKITE_AGENT_IMAGE);
  expect(byName.get("bun-toolchain")?.from).toBe(versions.BUN_TOOLCHAIN_IMAGE);

  // Runner images differ from the shared image only in runner mode, never in language.
  expect(stages.map((s) => s.name)).toEqual([
    "project",
    "bun-toolchain",
    "base",
    "builder-runner",
    "github-actions-runner",
    "runner",
  ]);
  for (const target of ["builder-runner", "github-actions-runner", "runner"]) {
    expect(
      byName.get(target)?.from,
      `${target} builds on the shared image`,
    ).toBe("base");
  }

  // Default build without --target builds the shared runner image.
  expect(stages[stages.length - 1]?.name).toBe("runner");

  const baseLines = byName.get("base")?.lines ?? [];
  const base = baseLines.join("\n");
  // Every common toolchain lives in the shared image.
  for (const tool of [
    "build-essential",
    "clang",
    "lld",
    "pkg-config",
    "libssl-dev",
    "cmake",
    "ninja-build",
    "lua5.2",
    "luarocks",
    "lua-check",
    "pipx",
    "shellcheck",
    "COPY --from=bun-toolchain /usr/local/bin/bun /usr/local/bin/bun",
    "go${GO_VERSION}.linux-amd64.tar.gz",
    "install_node 22",
    "install_node 24",
    "install_node 26",
    "pnpm-linux-x64.tar.gz",
    "corepack-${COREPACK_VERSION}.tgz",
    "rustup-init",
    "-c clippy -c rustfmt",
    "sccache",
    "gh_${GH_VERSION}_linux_amd64",
    "go-containerregistry_Linux_x86_64.tar.gz",
    "stylua-linux-x86_64.zip",
    "actionlint_${ACTIONLINT_VERSION}_linux_amd64.tar.gz",
    "ruff-x86_64-unknown-linux-gnu.tar.gz",
    "conan==${CONAN_VERSION}",
    "RUNNER_TOOL_CACHE=/opt/hostedtoolcache",
  ]) {
    expect(base, `shared image installs ${tool}`).toContain(tool);
  }
  // base explicitly sets non-root USER and keeps ENTRYPOINT intact.
  const baseUsers = baseLines.filter((l) => /^USER\s+/i.test(l));
  expect(baseUsers[baseUsers.length - 1]).toBe(
    "USER buildkite-agent:buildkite-agent",
  );
  expect(baseLines).toContain(
    'ENTRYPOINT ["/usr/local/bin/bunny-buildkite-entrypoint"]',
  );

  // The GitHub Actions image and the default target end as non-root buildkite-agent
  // and keep the base ENTRYPOINT. The in-pod builder starts as root by design.
  for (const stageName of ["github-actions-runner", "runner"]) {
    const lines = byName.get(stageName)?.lines ?? [];
    const userLines = lines.filter((l) => /^USER\s+/i.test(l));
    if (userLines.length > 0) {
      expect(
        userLines[userLines.length - 1],
        `stage ${stageName} must end as non-root buildkite-agent`,
      ).toBe("USER buildkite-agent:buildkite-agent");
    }
    expect(
      lines.some((l) => /^ENTRYPOINT\s+/i.test(l)),
      `stage ${stageName} must not override base ENTRYPOINT`,
    ).toBe(false);
  }
});

test("smoke script, verify script, and CI workflow wire the shared runner image cleanly", () => {
  const ghaEntrypointPath = resolve(
    repoRoot,
    "runner/github-actions-entrypoint.sh",
  );
  for (const scriptPath of [
    smokeScriptPath,
    verifyScriptPath,
    ghaEntrypointPath,
  ]) {
    const syntax = Bun.spawnSync(["bash", "-n", scriptPath]);
    expect(syntax.exitCode, syntax.stderr.toString()).toBe(0);
  }

  const workflow = Bun.YAML.parse(readFileSync(workflowPath, "utf8")) as {
    jobs: {
      verify?: { outputs?: Record<string, string> };
      "runner-image"?: {
        needs?: string | string[];
        permissions?: Record<string, string>;
        steps?: Array<{ uses?: string; run?: string }>;
      };
    };
  };

  expect(workflow.jobs.verify?.outputs?.runner).toBe(
    "${{ steps.changes.outputs.runner }}",
  );
  const imageJob = workflow.jobs["runner-image"];
  expect(imageJob).toBeDefined();
  expect(imageJob?.permissions).toEqual({ contents: "read" });
  const usesCheckout = imageJob?.steps?.find((s) =>
    s.uses?.startsWith("actions/checkout@"),
  );
  expect(usesCheckout?.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
  const runSmoke = imageJob?.steps?.find((s) =>
    s.run?.includes("scripts/verify.sh runner-image"),
  );
  expect(runSmoke).toBeDefined();
});

test("docs/runner-image.md reflects every pinned version from runner/versions.env", () => {
  const versions = parseVersionsEnv(readFileSync(versionsPath, "utf8"));
  const docs = readFileSync(docsPath, "utf8");

  const documentedVersions = [
    "BUILDKITE_AGENT_VERSION",
    "CRANE_VERSION",
    "BUN_VERSION",
    "RUSTUP_VERSION",
    "RUST_TOOLCHAIN_VERSION",
    "SCCACHE_VERSION",
    "NODE22_VERSION",
    "NODE24_VERSION",
    "NODE26_VERSION",
    "COREPACK_VERSION",
    "PNPM_VERSION",
    "STYLUA_VERSION",
    "ACTIONLINT_VERSION",
    "RUFF_VERSION",
    "GO_VERSION",
    "CONAN_VERSION",
    "BUILDKIT_VERSION",
    "ROOTLESSKIT_VERSION",
    "DOCKER_CLI_VERSION",
    "DOCKER_BUILDX_VERSION",
    "GITHUB_ACTIONS_RUNNER_VERSION",
    "GH_VERSION",
  ];

  for (const key of documentedVersions) {
    const ver = versions[key] ?? `missing ${key}`;
    expect(
      docs,
      `docs/runner-image.md should document pinned version ${ver}`,
    ).toContain(ver);
  }

  const proseOnly = docs
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ");
  expect(proseOnly.toLowerCase()).not.toContain("ceiling");
});

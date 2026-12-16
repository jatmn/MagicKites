import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const versionsPath = resolve(repoRoot, "runner/versions.env");
const dockerfilePath = resolve(repoRoot, "runner/Dockerfile");
const smokeScriptPath = resolve(repoRoot, "runner/smoke-variants.sh");
const verifyScriptPath = resolve(repoRoot, "scripts/verify.sh");
const workflowPath = resolve(repoRoot, ".github/workflows/verify.yml");
const docsPath = resolve(repoRoot, "docs/runner-variants.md");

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
      current = { from: match[1]!, name: match[2]!, lines: [] };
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

test("runner/Dockerfile matches versions.env digests and keeps every runner variant non-root", () => {
  const versions = parseVersionsEnv(readFileSync(versionsPath, "utf8"));
  const dockerfile = readFileSync(dockerfilePath, "utf8");
  const stages = parseDockerfileStages(dockerfile);
  const byName = new Map(stages.map((s) => [s.name, s]));

  expect(byName.get("base")?.from).toBe(versions.BUILDKITE_AGENT_IMAGE);
  expect(byName.get("bun-toolchain")?.from).toBe(versions.BUN_TOOLCHAIN_IMAGE);

  const expectedVariants = [
    "base",
    "bun-runner",
    "rust-runner",
    "node-runner",
    "lua-runner",
    "cpp-runner",
    "cpp-openwrt-runner",
    "github-actions-runner",
    "pullfrog-runner",
    "runner",
  ];
  for (const stageName of expectedVariants) {
    expect(byName.has(stageName), `missing stage ${stageName}`).toBe(true);
  }

  // Default build without --target must still build the lean runner stage.
  expect(stages[stages.length - 1]?.name).toBe("runner");

  // base must explicitly set non-root USER and keep ENTRYPOINT intact.
  const baseUsers = byName
    .get("base")!
    .lines.filter((l) => /^USER\s+/i.test(l));
  expect(baseUsers[baseUsers.length - 1]).toBe(
    "USER buildkite-agent:buildkite-agent",
  );
  expect(byName.get("base")!.lines).toContain(
    'ENTRYPOINT ["/usr/local/bin/bunny-buildkite-entrypoint"]',
  );

  // Every downstream variant stage either inherits buildkite-agent without switching
  // USER or switches back to buildkite-agent:buildkite-agent as its final USER.
  for (const stageName of expectedVariants.filter((n) => n !== "base")) {
    const stage = byName.get(stageName)!;
    const userLines = stage.lines.filter((l) => /^USER\s+/i.test(l));
    if (userLines.length > 0) {
      expect(
        userLines[userLines.length - 1],
        `stage ${stageName} must end as non-root buildkite-agent`,
      ).toBe("USER buildkite-agent:buildkite-agent");
    }
    expect(
      stage.lines.some((l) => /^ENTRYPOINT\s+/i.test(l)),
      `stage ${stageName} must not override base ENTRYPOINT`,
    ).toBe(false);
  }
});

test("smoke script, verify script, and CI workflow wire runner-variants cleanly", () => {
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
      "runner-variants"?: {
        needs?: string | string[];
        permissions?: Record<string, string>;
        steps?: Array<{ uses?: string; run?: string }>;
      };
    };
  };

  expect(workflow.jobs.verify?.outputs?.runner).toBe(
    "${{ steps.changes.outputs.runner }}",
  );
  const variantJob = workflow.jobs["runner-variants"];
  expect(variantJob).toBeDefined();
  expect(variantJob?.permissions).toEqual({ contents: "read" });
  const usesCheckout = variantJob?.steps?.find((s) =>
    s.uses?.startsWith("actions/checkout@"),
  );
  expect(usesCheckout?.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
  const runSmoke = variantJob?.steps?.find((s) =>
    s.run?.includes("scripts/verify.sh runner-variants"),
  );
  expect(runSmoke).toBeDefined();
});

test("docs/runner-variants.md reflects every pinned version from runner/versions.env", () => {
  const versions = parseVersionsEnv(readFileSync(versionsPath, "utf8"));
  const docs = readFileSync(docsPath, "utf8");

  const documentedVersions = [
    versions.BUILDKITE_AGENT_VERSION!,
    versions.CRANE_VERSION!,
    versions.BUN_VERSION!,
    versions.RUSTUP_VERSION!,
    versions.RUST_TOOLCHAIN_VERSION!,
    versions.SCCACHE_VERSION!,
    versions.NODE22_VERSION!,
    versions.NODE24_VERSION!,
    versions.NODE26_VERSION!,
    versions.COREPACK_VERSION!,
    versions.PNPM_VERSION!,
    versions.STYLUA_VERSION!,
    versions.ACTIONLINT_VERSION!,
    versions.RUFF_VERSION!,
    versions.GO_VERSION!,
    versions.CONAN_VERSION!,
    versions.BUILDKIT_VERSION!,
    versions.ROOTLESSKIT_VERSION!,
    versions.DOCKER_CLI_VERSION!,
    versions.DOCKER_BUILDX_VERSION!,
    versions.GITHUB_ACTIONS_RUNNER_VERSION!,
    versions.GH_VERSION!,
  ];

  for (const ver of documentedVersions) {
    expect(
      docs,
      `docs/runner-variants.md should document pinned version ${ver}`,
    ).toContain(ver);
  }

  const proseOnly = docs
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ");
  expect(proseOnly.toLowerCase()).not.toContain("ceiling");
});

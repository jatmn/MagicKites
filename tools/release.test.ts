import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  managerImageReference,
  parseReleaseManifest,
  runnerImageReference,
} from "./release";

const runnerManifest = {
  schemaVersion: 1,
  version: "0.1.0-rc.1",
  repository: "registry.example.test:5000/team/buildkite-runner",
  platform: "linux/amd64",
  digest: "sha256:" + "7".repeat(64),
  agentVersion:
    "buildkite-agent version 4.13.0+15562.44352d98d86a766f6d554fed7916c7a248476510",
  sourceCommit: "5".repeat(40),
  templateAsset: "runner.json",
};

const managerMetadata = {
  managerDigest: "sha256:" + "3".repeat(64),
  managerTemplateAsset: "manager.json",
};

test("parses runner-only and bundled prereleases into pinned image references", () => {
  const runner = parseReleaseManifest(runnerManifest);
  expect(runnerImageReference(runner)).toBe(
    runnerManifest.repository + "@" + runnerManifest.digest,
  );
  expect(managerImageReference(runner)).toBeUndefined();

  const bundled = parseReleaseManifest({
    ...runnerManifest,
    ...managerMetadata,
  });
  expect(managerImageReference(bundled)).toBe(
    runnerManifest.repository + "-manager@" + managerMetadata.managerDigest,
  );
});

const malformedManifests: Array<[Record<string, unknown>, string]> = [
  [{ schemaVersion: 2 }, "unsupported release schemaVersion"],
  [{ version: "0.01.0" }, "SemVer"],
  [{ version: "0.1.0-01" }, "SemVer"],
  [{ version: "0.1.0\n" }, "SemVer"],
  [{ platform: "linux/arm64" }, "linux/amd64"],
  [{ digest: "sha256:ABC" }, "SHA-256"],
  [
    { repository: "registry.example.test/team/runner:latest" },
    "without a tag or digest",
  ],
  [{ repository: "team/runner" }, "registry-qualified"],
  [
    { repository: "https://registry.example.test/team/runner" },
    "registry-qualified",
  ],
  [{ sourceCommit: "abcdef" }, "full lowercase Git commit SHA"],
  [{ templateAsset: "../runner.json" }, "templateAsset must be runner.json"],
  [{ agentVersion: "unverified" }, "Buildkite version"],
  [{ managerDigest: managerMetadata.managerDigest }, "present together"],
  [
    { managerTemplateAsset: managerMetadata.managerTemplateAsset },
    "present together",
  ],
  [{ token: "unused-test-value" }, "unsupported field"],
];

for (const [patch, diagnostic] of malformedManifests) {
  test(
    "rejects bad release metadata for " +
      Object.keys(patch).join(", ") +
      " (" +
      diagnostic +
      ")",
    () => {
      expect(() =>
        parseReleaseManifest({ ...runnerManifest, ...patch }),
      ).toThrow(diagnostic);
    },
  );
}

const cli = join(import.meta.dir, "release.ts");

function git(directory: string, ...args: string[]) {
  const result = Bun.spawnSync({
    cmd: [
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=Release Test",
      "-c",
      "user.email=release-test@example.test",
      ...args,
    ],
    cwd: directory,
  });
  if (result.exitCode) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function releaseCommand(directory: string, ...args: string[]) {
  return Bun.spawnSync({
    cmd: [process.execPath, cli, ...args],
    cwd: directory,
  });
}

async function withCheckout(
  run: (directory: string, commit: string) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "release-schema-test-"));
  try {
    const templates = join(directory, "templates");
    await mkdir(templates);
    for (const name of ["runner.json", "manager.json"]) {
      await copyFile(
        join(import.meta.dir, "../templates", name),
        join(templates, name),
      );
    }
    git(directory, "init", "-q");
    git(directory, "add", "templates");
    git(
      directory,
      "commit",
      "-qm",
      "Add installation templates",
      "--no-gpg-sign",
    );
    git(
      directory,
      "tag",
      "-a",
      "v" + runnerManifest.version,
      "-m",
      "Test release",
      "--no-sign",
    );
    await run(directory, git(directory, "rev-parse", "HEAD"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("generates both digest-pinned templates from the tagged commit and verifies the asset set", async () => {
  await withCheckout(async (directory, commit) => {
    await writeFile(
      join(directory, "templates/runner.json"),
      "uncommitted changes",
    );
    await writeFile(
      join(directory, "input.json"),
      JSON.stringify({
        ...runnerManifest,
        ...managerMetadata,
        sourceCommit: commit,
      }),
    );

    const generation = releaseCommand(
      directory,
      "generate",
      "--manifest",
      "input.json",
      "--out",
      "assets",
    );
    expect(generation.stderr.toString()).toBe("");
    expect(generation.exitCode).toBe(0);

    const runner = JSON.parse(
      await readFile(join(directory, "assets/runner.json"), "utf8"),
    );
    const manager = JSON.parse(
      await readFile(join(directory, "assets/manager.json"), "utf8"),
    );
    expect(runner.containers[0].image).toBe(
      runnerManifest.repository + "@" + runnerManifest.digest,
    );
    expect(runner.endpoints).toEqual([]);
    expect(manager.containers[0].image).toBe(
      runnerManifest.repository + "-manager@" + managerMetadata.managerDigest,
    );
    expect(manager.endpoints).toEqual([
      { kind: "cdn", container: "manager", port: 3000 },
    ]);
    expect(manager.containers[0].environment.BK_BUNNY_WRITES.default).toBe(
      "off",
    );
    const environment = manager.containers[0].environment;
    expect(environment.BUILDKITE_API_TOKEN).toEqual({
      required: false,
      secret: true,
    });
    expect(environment.BUILDKITE_ORG).toEqual({
      required: false,
      secret: false,
    });
    expect(environment.BUNNY_API_KEY.documentation).toContain(
      "/docs/bunny-api-key.md",
    );
    for (const key of [
      "BUNNY_DNS_API_KEY",
      "BUNNY_PULLZONE_API_KEY",
      "RUNNER_HTTPS_PROXY_SECRET",
    ]) {
      expect(environment[key]).toEqual({ required: false, secret: true });
      expect(runner.containers[0].environment[key]).toBeUndefined();
    }
    expect(manager.containers[0].environment.BK_BUNNY_WEBHOOK_SECRET).toEqual({
      required: false,
      secret: true,
    });
    for (const key of [
      "PUBLIC_EXTRA_HOSTS",
      "BUNNY_CNAME_TARGET",
      "RUNNER_HTTPS_PROXY_IPS",
      "BK_BUNNY_TRIM_IDLE",
      "BK_BUNNY_PARALLEL_STARTS",
      "SESSION_IDLE_TIMEOUT_SECONDS",
      "SESSION_MAX_LIFETIME_SECONDS",
    ]) {
      expect(manager.containers[0].environment[key]).toEqual({
        required: false,
        secret: false,
      });
    }
    expect(
      releaseCommand(directory, "validate", "--directory", "assets").exitCode,
    ).toBe(0);

    const overwrite = releaseCommand(
      directory,
      "generate",
      "--manifest",
      "input.json",
      "--out",
      "assets",
    );
    expect(overwrite.exitCode).toBe(1);
    expect(
      releaseCommand(directory, "validate", "--directory", "assets").exitCode,
    ).toBe(0);

    const managerPath = join(directory, "assets/manager.json");
    const safeManagerTemplate = await readFile(managerPath, "utf8");
    manager.containers[0].environment.BK_BUNNY_WEBHOOK_SECRET.secret = false;
    await writeFile(managerPath, JSON.stringify(manager));
    const exposed = releaseCommand(
      directory,
      "validate",
      "--directory",
      "assets",
    );
    expect(exposed.exitCode).toBe(1);
    expect(exposed.stderr.toString()).toContain(
      "invalid environment prompt for BK_BUNNY_WEBHOOK_SECRET",
    );

    // Pinned templates from before the webhook remain valid with their original checksums.
    const sumsPath = join(directory, "assets/SHA256SUMS");
    const sums = await readFile(sumsPath, "utf8");
    const sha = (content: string) =>
      createHash("sha256").update(content).digest("hex");
    environment.BUILDKITE_API_TOKEN.required = true;
    environment.BUILDKITE_ORG.required = true;
    delete environment.BK_BUNNY_WEBHOOK_SECRET;
    delete environment.BUNNY_API_KEY.documentation;
    delete environment.BUNNY_DNS_API_KEY;
    delete environment.BUNNY_DNS_ZONE_ID;
    delete environment.BUNNY_PULLZONE_API_KEY;
    delete environment.BUNNY_PULLZONE_ID;
    delete environment.PUBLIC_EXTRA_HOSTS;
    delete environment.RUNNER_HTTPS_PROXY_IPS;
    delete environment.RUNNER_HTTPS_PROXY_SECRET;
    delete environment.BUNNY_CNAME_TARGET;
    const previous = JSON.stringify(manager);
    await writeFile(managerPath, previous);
    await writeFile(
      sumsPath,
      sums.replace(sha(safeManagerTemplate), sha(previous)),
    );
    expect(
      releaseCommand(directory, "validate", "--directory", "assets").exitCode,
    ).toBe(0);
    await writeFile(sumsPath, sums);

    await writeFile(
      managerPath,
      safeManagerTemplate.replace('"default": "off"', '"default": "on"'),
    );
    const writesOn = releaseCommand(
      directory,
      "validate",
      "--directory",
      "assets",
    );
    expect(writesOn.exitCode).toBe(1);
    expect(writesOn.stderr.toString()).toContain(
      "manager writes must default to off",
    );

    await writeFile(
      managerPath,
      safeManagerTemplate.replace('"kind": "cdn"', '"kind": "anycast"'),
    );
    const publicEndpoint = releaseCommand(
      directory,
      "validate",
      "--directory",
      "assets",
    );
    expect(publicEndpoint.exitCode).toBe(1);
    expect(publicEndpoint.stderr.toString()).toContain(
      "requires one CDN endpoint",
    );
    await writeFile(managerPath, safeManagerTemplate);

    await writeFile(
      join(directory, "assets/runner.json"),
      JSON.stringify(runner),
    );
    const changedBytes = releaseCommand(
      directory,
      "validate",
      "--directory",
      "assets",
    );
    expect(changedBytes.exitCode).toBe(1);
    expect(changedBytes.stderr.toString()).toContain("checksums do not match");
  });
});

test("rejects manifests from the wrong tag and generates a runner-only asset set", async () => {
  await withCheckout(async (directory, commit) => {
    await writeFile(
      join(directory, "input.json"),
      JSON.stringify(runnerManifest),
    );
    const generation = releaseCommand(
      directory,
      "generate",
      "--manifest",
      "input.json",
      "--out",
      "assets",
    );
    expect(generation.exitCode).toBe(1);
    expect(generation.stderr.toString()).toContain("must match the local");
    expect(existsSync(join(directory, "assets"))).toBe(false);

    await writeFile(
      join(directory, "input.json"),
      JSON.stringify({ ...runnerManifest, sourceCommit: commit }),
    );
    expect(
      releaseCommand(
        directory,
        "generate",
        "--manifest",
        "input.json",
        "--out",
        "assets",
      ).exitCode,
    ).toBe(0);
    expect(existsSync(join(directory, "assets/manager.json"))).toBe(false);
    expect(
      releaseCommand(directory, "validate", "--directory", "assets").exitCode,
    ).toBe(0);

    for (const name of ["manager.json", "unlisted.txt"]) {
      const extra = join(directory, "assets", name);
      await writeFile(extra, "not a declared release asset");
      const validation = releaseCommand(
        directory,
        "validate",
        "--directory",
        "assets",
      );
      expect(validation.exitCode).toBe(1);
      expect(validation.stderr.toString()).toContain("unexpected entry");
      await rm(extra);
    }

    await rm(join(directory, "assets/runner.json"));
    await mkdir(join(directory, "assets/runner.json"));
    const validation = releaseCommand(
      directory,
      "validate",
      "--directory",
      "assets",
    );
    expect(validation.exitCode).toBe(1);
    expect(validation.stderr.toString()).toContain(
      "runner template must be a regular file",
    );
  });
});

test("publishes a complete asset directory once when two generators race", async () => {
  await withCheckout(async (directory, commit) => {
    await writeFile(
      join(directory, "input.json"),
      JSON.stringify({
        ...runnerManifest,
        ...managerMetadata,
        sourceCommit: commit,
      }),
    );
    const cmd = [
      process.execPath,
      cli,
      "generate",
      "--manifest",
      "input.json",
      "--out",
      "assets",
    ];
    const first = Bun.spawn({ cmd, cwd: directory, stderr: "pipe" });
    const second = Bun.spawn({ cmd, cwd: directory, stderr: "pipe" });
    const statuses = await Promise.all([first.exited, second.exited]);
    expect(statuses.sort()).toEqual([0, 1]);
    expect(
      (await readdir(directory)).some((name) =>
        name.startsWith(".release-assets-"),
      ),
    ).toBe(false);
    expect(
      releaseCommand(directory, "validate", "--directory", "assets").exitCode,
    ).toBe(0);

    await mkdir(join(directory, "reserved"));
    expect(
      releaseCommand(
        directory,
        "generate",
        "--manifest",
        "input.json",
        "--out",
        "reserved",
      ).exitCode,
    ).toBe(1);
    expect(await readdir(join(directory, "reserved"))).toEqual([]);
  });
});

test("rejects an asset changed after validation reads it", async () => {
  await withCheckout(async (directory, commit) => {
    await writeFile(
      join(directory, "input.json"),
      JSON.stringify({ ...runnerManifest, sourceCommit: commit }),
    );
    expect(
      releaseCommand(
        directory,
        "generate",
        "--manifest",
        "input.json",
        "--out",
        "assets",
      ).exitCode,
    ).toBe(0);

    const preload = join(directory, "mutate-after-read.ts");
    await writeFile(
      preload,
      `
      import { mock } from "bun:test";
      import * as original from "node:fs/promises";
      import { basename } from "node:path";

      const fs = { ...original };
      mock.module("node:fs/promises", () => ({
        ...fs,
        async readFile(path: string) {
          const bytes = await fs.readFile(path);
          if (basename(path) === "runner.json") await fs.appendFile(path, "\\n");
          return bytes;
        },
      }));
    `,
    );
    const validation = Bun.spawnSync({
      cmd: [
        process.execPath,
        "--preload",
        preload,
        cli,
        "validate",
        "--directory",
        "assets",
      ],
      cwd: directory,
    });
    expect(validation.exitCode).toBe(1);
    expect(validation.stderr.toString()).toContain(
      "release directory changed during validation",
    );
  });
});

test("requires the tagged templates locally in a partial clone", async () => {
  await withCheckout(async (directory, commit) => {
    git(directory, "config", "uploadpack.allowFilter", "true");
    const partial = join(directory, "partial");
    git(
      directory,
      "clone",
      "--no-checkout",
      "--filter=blob:none",
      pathToFileURL(directory).href,
      partial,
    );
    await writeFile(
      join(partial, "input.json"),
      JSON.stringify({ ...runnerManifest, sourceCommit: commit }),
    );
    const tracePath = join(partial, "trace.log");
    const generation = Bun.spawnSync({
      cmd: [
        process.execPath,
        cli,
        "generate",
        "--manifest",
        "input.json",
        "--out",
        "assets",
      ],
      cwd: partial,
      env: { ...process.env, GIT_TRACE: tracePath },
    });
    expect(generation.exitCode).toBe(1);
    expect(generation.stderr.toString()).toContain(
      "could not read the tagged runner template from local Git objects",
    );
    expect(await readFile(tracePath, "utf8")).not.toContain("git fetch");
    expect(existsSync(join(partial, "assets"))).toBe(false);
  });
});

test("rejects unsafe runner template fields before publication and omits secret values from errors", async () => {
  await withCheckout(async (directory, commit) => {
    await writeFile(
      join(directory, "input.json"),
      JSON.stringify({ ...runnerManifest, sourceCommit: commit }),
    );
    expect(
      releaseCommand(
        directory,
        "generate",
        "--manifest",
        "input.json",
        "--out",
        "assets",
      ).exitCode,
    ).toBe(0);

    const templatePath = join(directory, "assets/runner.json");
    const generated = await readFile(templatePath, "utf8");
    const secret = "dummy-stored-token";
    const pinnedImage = runnerManifest.repository + "@" + runnerManifest.digest;
    const invalidTemplates: ReadonlyArray<readonly [string, string]> = [
      [
        generated.replace(
          '"secret": true',
          '"secret": true, "default": "' + secret + '"',
        ),
        "unsupported field",
      ],
      [
        generated.replace(
          '"BUILDKITE_AGENT_TOKEN": {',
          '"BUILDKITE_AGENT_TOKEN": "' +
            secret +
            '", "BUILDKITE_AGENT_TOKEN": {',
        ),
        "duplicate field",
      ],
      [
        generated.replace(
          '"endpoints": []',
          '"endpoints": [{ "kind": "cdn", "port": 3000 }]',
        ),
        "0 endpoints",
      ],
      [
        generated.replace('"registryId": {', '"registryId": { "id": 42,'),
        "unsupported field",
      ],
      [
        generated.replace(pinnedImage, runnerManifest.repository + ":latest"),
        "digest-pinned reference",
      ],
    ];
    for (const [changed, diagnostic] of invalidTemplates) {
      await writeFile(templatePath, changed);
      const result = releaseCommand(
        directory,
        "validate",
        "--directory",
        "assets",
      );
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(diagnostic);
      expect(result.stderr.toString()).not.toContain(secret);
    }
  });
});

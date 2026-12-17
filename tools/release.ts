import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import {
  lstat,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

export {
  checkedRecord,
  commitPattern,
  digestPattern,
  managerImageReference,
  matches,
  parseReleaseManifest,
  ReleaseError,
  runnerImageReference,
  validRepository,
  versionPattern,
  type ReleaseManifest,
} from "../packages/providers/release-manifest";
import {
  checkedRecord,
  managerImageReference,
  parseReleaseManifest,
  ReleaseError,
  runnerImageReference,
  type ReleaseManifest,
} from "../packages/providers/release-manifest";

type TemplateKind = "runner" | "manager";

const webhookKey = "BK_BUNNY_WEBHOOK_SECRET";
const sessionKeys = [
  "SESSION_IDLE_TIMEOUT_SECONDS",
  "SESSION_MAX_LIFETIME_SECONDS",
];
const domainKeys = [
  "PUBLIC_EXTRA_HOSTS",
  "BUNNY_CNAME_TARGET",
  "RUNNER_HTTPS_PROXY_IPS",
  "RUNNER_HTTPS_PROXY_SECRET",
];
const zoneKeys = [
  "BUNNY_DNS_API_KEY",
  "BUNNY_DNS_ZONE_ID",
  "BUNNY_PULLZONE_API_KEY",
  "BUNNY_PULLZONE_ID",
];
const managerExtensions = [
  ...zoneKeys,
  ...domainKeys,
  "BK_BUNNY_TRIM_IDLE",
  "BK_BUNNY_PARALLEL_STARTS",
  webhookKey,
  ...sessionKeys,
];
const environmentKeys = {
  runner: [
    "BUILDKITE_AGENT_TOKEN",
    "BUILDKITE_AGENT_QUEUE",
    "BUILDKITE_AGENT_NAME",
  ],
  manager: [
    "PUBLIC_URL",
    "GITHUB_CLIENT_ID",
    "GITHUB_CLIENT_SECRET",
    "SESSION_KEY",
    "SECRETS_KEY",
    "BK_BUNNY_GRANTS",
    "BUNNY_API_KEY",
    "BUILDKITE_API_TOKEN",
    "BUILDKITE_ORG",
    "BUNNY_DATABASE_URL",
    "BUNNY_DATABASE_AUTH_TOKEN",
    "BK_BUNNY_WRITES",
    "BK_BUNNY_VERIFIED",
    "BK_BUNNY_RELEASE_REPOSITORY",
    "BK_BUNNY_RELEASE_CHANNEL",
    "BK_BUNNY_RELEASE_REGISTRY_ID",
    "BK_BUNNY_UPGRADE_SMOKE_PIPELINE",
  ],
};

// Variables an installation may leave unset.
const buildkitePair = ["BUILDKITE_API_TOKEN", "BUILDKITE_ORG"];
const optionalKeys = new Set([
  ...managerExtensions,
  ...buildkitePair,
  "BUILDKITE_AGENT_NAME",
  "BK_BUNNY_VERIFIED",
  "BK_BUNNY_RELEASE_REPOSITORY",
  "BK_BUNNY_RELEASE_CHANNEL",
  "BK_BUNNY_RELEASE_REGISTRY_ID",
  "BK_BUNNY_UPGRADE_SMOKE_PIPELINE",
]);

const secretKeys = new Set([
  "RUNNER_HTTPS_PROXY_SECRET",
  "BUILDKITE_AGENT_TOKEN",
  "GITHUB_CLIENT_SECRET",
  "SESSION_KEY",
  "SECRETS_KEY",
  "BUNNY_API_KEY",
  "BUNNY_DNS_API_KEY",
  "BUNNY_PULLZONE_API_KEY",
  "BUILDKITE_API_TOKEN",
  "BUNNY_DATABASE_AUTH_TOKEN",
  webhookKey,
]);

function validateTemplate(value: unknown, kind: TemplateKind, image?: string) {
  const template = checkedRecord(value, `${kind} template`, [
    "schemaVersion",
    "kind",
    "scaling",
    "baseRegion",
    "registryId",
    "terminationGracePeriodSeconds",
    "containers",
    "endpoints",
    "volumes",
  ]);
  if (template.schemaVersion !== 1 || template.kind !== kind)
    throw new ReleaseError(`invalid ${kind} template schema or kind`);

  const scaling = checkedRecord(template.scaling, `${kind} scaling`, [
    "min",
    "max",
  ]);
  if (scaling.min !== 1 || scaling.max !== 1)
    throw new ReleaseError(`${kind} template requires exactly one replica`);
  for (const field of ["baseRegion", "registryId"] as const) {
    const selection = checkedRecord(template[field], `${kind} ${field}`, [
      "required",
    ]);
    if (selection.required !== true)
      throw new ReleaseError(`${kind} ${field} requires operator input`);
  }
  if (template.terminationGracePeriodSeconds !== 30)
    throw new ReleaseError(
      `${kind} requires a 30-second termination grace period`,
    );
  if (!Array.isArray(template.volumes) || template.volumes.length !== 0)
    throw new ReleaseError(`${kind} cannot declare volumes`);

  const endpointCount = kind === "manager" ? 1 : 0;
  if (
    !Array.isArray(template.endpoints) ||
    template.endpoints.length !== endpointCount
  ) {
    throw new ReleaseError(
      `${kind} template must declare ${endpointCount} endpoints`,
    );
  }
  if (kind === "manager") {
    const endpoint = checkedRecord(template.endpoints[0], "manager endpoint", [
      "kind",
      "container",
      "port",
    ]);
    if (
      endpoint.kind !== "cdn" ||
      endpoint.container !== "manager" ||
      endpoint.port !== 3000
    ) {
      throw new ReleaseError(
        "manager requires one CDN endpoint for its HTTP server on port 3000",
      );
    }
  }

  if (!Array.isArray(template.containers) || template.containers.length !== 1) {
    throw new ReleaseError(`${kind} template requires exactly one container`);
  }
  const containerKeys = ["name", "environment"];
  if (image !== undefined) containerKeys.push("image");
  const container = checkedRecord(
    template.containers[0],
    `${kind} container`,
    containerKeys,
  );
  if (container.name !== kind)
    throw new ReleaseError(`${kind} container name must match the template`);
  if (image !== undefined && container.image !== image) {
    throw new ReleaseError(
      `${kind} image must match the manifest's digest-pinned reference`,
    );
  }

  // Older pinned releases can predate the burst, webhook, session timeout or domain settings.
  const extra = kind === "manager" ? managerExtensions : [];
  const environment = checkedRecord(
    container.environment,
    `${kind} environment`,
    environmentKeys[kind],
    extra,
  );
  const legacy =
    image !== undefined &&
    extra.every((key) => !Object.hasOwn(environment, key));
  const optionalInPinned = new Set([
    webhookKey,
    ...sessionKeys,
    ...zoneKeys,
    ...domainKeys,
  ]);
  // Older pinned manager templates require both Buildkite prompts.
  const pinnedPair =
    image !== undefined &&
    kind === "manager" &&
    buildkitePair.every(
      (key) =>
        (environment[key] as { required?: unknown } | null)?.required === true,
    );
  for (const key of legacy
    ? environmentKeys[kind]
    : [...environmentKeys[kind], ...extra]) {
    if (
      image !== undefined &&
      optionalInPinned.has(key) &&
      !Object.hasOwn(environment, key)
    )
      continue;
    const writesSwitch = key === "BK_BUNNY_WRITES";
    const promptFields = writesSwitch
      ? ["required", "secret", "default"]
      : ["required", "secret"];
    const docs = key === "BUNNY_API_KEY";
    const prompt = checkedRecord(
      environment[key],
      key,
      promptFields,
      docs ? ["documentation"] : [],
    );
    if (
      docs &&
      (image === undefined || prompt.documentation !== undefined) &&
      prompt.documentation !==
        "https://github.com/jatmn/MagicKites/blob/main/docs/bunny-api-key.md"
    ) {
      throw new ReleaseError("invalid Bunny permission guide");
    }
    const required =
      !optionalKeys.has(key) || (pinnedPair && buildkitePair.includes(key));
    if (prompt.required !== required || prompt.secret !== secretKeys.has(key)) {
      throw new ReleaseError(`invalid environment prompt for ${key}`);
    }
    if (writesSwitch && prompt.default !== "off")
      throw new ReleaseError("manager writes must default to off");
  }
  return { template, container };
}

function pinTemplate(
  value: unknown,
  kind: TemplateKind,
  image: string,
): unknown {
  const { template, container } = validateTemplate(value, kind);
  return { ...template, containers: [{ ...container, image }] };
}

function countObjectFields(json: string): number {
  // A colon directly after a JSON string literal marks an object field.
  return (json.match(/"(?:[^"\\]|\\.)*"\s*:?/g) ?? []).filter((token) =>
    token.endsWith(":"),
  ).length;
}

function decodeJson(content: string, label: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new ReleaseError(`${label} must contain valid JSON`);
  }
  if (countObjectFields(content) !== countObjectFields(JSON.stringify(value))) {
    throw new ReleaseError(`${label} contains a duplicate field`);
  }
  return value;
}

async function readText(path: string, label: string): Promise<string> {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      await readFile(path),
    );
  } catch {
    throw new ReleaseError(`could not read ${label}`);
  }
}

function prettyJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function checksums(assets: ReadonlyMap<string, string>): string {
  return [...assets]
    .map(
      ([name, content]) =>
        `${createHash("sha256").update(content).digest("hex")}  ${name}\n`,
    )
    .join("");
}

function readLocalGit(args: string[]) {
  return Bun.spawnSync({
    cmd: ["git", ...args],
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    stderr: "ignore",
    timeout: 5_000,
  });
}

function verifySourceTag(release: ReleaseManifest) {
  const tagRef = `refs/tags/v${release.version}^{commit}`;
  const result = readLocalGit([
    "rev-parse",
    "--verify",
    "--end-of-options",
    tagRef,
  ]);
  if (
    result.exitCode !== 0 ||
    result.stdout.toString().trim() !== release.sourceCommit
  ) {
    throw new ReleaseError(
      "release version and sourceCommit must match the local v<version> Git tag",
    );
  }
}

function readTaggedTemplate(
  release: ReleaseManifest,
  kind: TemplateKind,
): unknown {
  const result = readLocalGit([
    "cat-file",
    "blob",
    `${release.sourceCommit}:templates/${kind}.json`,
  ]);
  if (result.exitCode !== 0) {
    throw new ReleaseError(
      `could not read the tagged ${kind} template from local Git objects`,
    );
  }
  return decodeJson(result.stdout.toString(), `${kind} template`);
}

async function writeAssets(
  directory: string,
  assets: ReadonlyMap<string, string>,
) {
  let staging: string;
  try {
    staging = await mkdtemp(join(dirname(directory), ".release-assets-"));
  } catch {
    throw new ReleaseError("could not create a new output directory");
  }

  try {
    for (const [name, content] of assets) {
      await writeFile(join(staging, name), content, { flag: "wx" });
    }
    await lstat(directory).then(
      () => {
        throw new ReleaseError("output directory already exists");
      },
      (error) => {
        if (error.code !== "ENOENT") throw error;
      },
    );
    // The caller reserves this output path because POSIX rename can replace an empty directory.
    await rename(staging, directory);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    if (error instanceof ReleaseError) throw error;
    throw new ReleaseError("could not write or publish the release assets");
  }
}

async function generateAssets(manifestPath: string, directory: string) {
  const release = parseReleaseManifest(
    decodeJson(
      await readText(manifestPath, "release manifest"),
      "release manifest",
    ),
  );
  verifySourceTag(release);

  const assets = new Map([["release.json", prettyJson(release)]]);
  const runner = readTaggedTemplate(release, "runner");
  assets.set(
    release.templateAsset,
    prettyJson(pinTemplate(runner, "runner", runnerImageReference(release))),
  );

  const managerImage = managerImageReference(release);
  if (managerImage && release.managerTemplateAsset) {
    const manager = readTaggedTemplate(release, "manager");
    assets.set(
      release.managerTemplateAsset,
      prettyJson(pinTemplate(manager, "manager", managerImage)),
    );
  }

  assets.set("SHA256SUMS", checksums(assets));
  await writeAssets(directory, assets);
}

function sameFile(before: BigIntStats, after: BigIntStats | undefined) {
  return (
    after !== undefined &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

async function validateAssets(directory: string) {
  const originalDirectory = await stat(directory, { bigint: true }).catch(
    () => undefined,
  );
  if (!originalDirectory?.isDirectory())
    throw new ReleaseError("could not read the release directory");

  const files = new Map<string, BigIntStats>();
  async function readAsset(name: string, label: string) {
    const path = join(directory, name);
    const originalFile = await lstat(path, { bigint: true }).catch(
      () => undefined,
    );
    if (!originalFile?.isFile())
      throw new ReleaseError(
        `${label} must be a regular file in the release directory`,
      );
    files.set(path, originalFile);
    return readText(path, label);
  }

  const manifest = await readAsset("release.json", "release manifest");
  const release = parseReleaseManifest(
    decodeJson(manifest, "release manifest"),
  );
  const assets = new Map([["release.json", manifest]]);
  const expectedNames = new Set([
    "release.json",
    release.templateAsset,
    "SHA256SUMS",
  ]);
  if (release.managerTemplateAsset)
    expectedNames.add(release.managerTemplateAsset);

  const names = await readdir(directory).catch(() => {
    throw new ReleaseError("could not list the release directory");
  });
  if (names.some((name) => !expectedNames.has(name))) {
    throw new ReleaseError("release directory contains an unexpected entry");
  }

  const runner = await readAsset(release.templateAsset, "runner template");
  validateTemplate(
    decodeJson(runner, "runner template"),
    "runner",
    runnerImageReference(release),
  );
  assets.set(release.templateAsset, runner);

  const managerImage = managerImageReference(release);
  if (managerImage && release.managerTemplateAsset) {
    const manager = await readAsset(
      release.managerTemplateAsset,
      "manager template",
    );
    validateTemplate(
      decodeJson(manager, "manager template"),
      "manager",
      managerImage,
    );
    assets.set(release.managerTemplateAsset, manager);
  }

  const expected = await readAsset("SHA256SUMS", "SHA256SUMS");
  if (expected !== checksums(assets))
    throw new ReleaseError("release asset checksums do not match");

  // Check the paths again after validating the captured bytes to detect edits or replacements.
  const unchanged = await Promise.all(
    [...files].map(async ([path, before]) =>
      sameFile(
        before,
        await lstat(path, { bigint: true }).catch(() => undefined),
      ),
    ),
  );
  const finalDirectory = await stat(directory, { bigint: true }).catch(
    () => undefined,
  );
  if (
    unchanged.includes(false) ||
    !sameFile(originalDirectory, finalDirectory)
  ) {
    throw new ReleaseError("release directory changed during validation");
  }
}

const usage = [
  "bun tools/release.ts generate --manifest <json> --out <new-directory>",
  "bun tools/release.ts validate --directory <existing-directory>",
].join("\n");

async function main(args: string[]) {
  const [command, ...options] = args;
  if (command === "--help" && options.length === 0) {
    console.log(usage);
    return;
  }

  if (command === "generate") {
    const { values } = parseArgs({
      args: options,
      options: { manifest: { type: "string" }, out: { type: "string" } },
    });
    if (values.manifest && values.out) {
      await generateAssets(values.manifest, values.out);
      return;
    }
  }
  if (command === "validate") {
    const { values } = parseArgs({
      args: options,
      options: { directory: { type: "string" } },
    });
    if (values.directory) {
      await validateAssets(values.directory);
      return;
    }
  }

  throw new ReleaseError(usage);
}

if (import.meta.main) {
  try {
    await main(Bun.argv.slice(2));
  } catch (error) {
    console.error(
      error instanceof ReleaseError ? `release: ${error.message}` : usage,
    );
    process.exitCode = 1;
  }
}

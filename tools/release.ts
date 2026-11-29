import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

export type ReleaseManifest = {
  schemaVersion: 1;
  version: string;
  repository: string;
  platform: "linux/amd64";
  digest: string;
  agentVersion: string;
  sourceCommit: string;
  templateAsset: "runner.json";
} & (
  | { managerDigest?: never; managerTemplateAsset?: never }
  | { managerDigest: string; managerTemplateAsset: "manager.json" }
);

type TemplateKind = "runner" | "manager";

const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const commitPattern = /^[0-9a-f]{40}$/;

class ReleaseError extends Error {}

function checkedRecord(
  value: unknown,
  label: string,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ReleaseError(`${label} must be an object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      throw new ReleaseError(`${label} is missing ${key}`);
    }
  }
  if (Object.keys(record).some((key) => !required.includes(key) && !optional.includes(key))) {
    throw new ReleaseError(`${label} contains an unsupported field`);
  }
  return record;
}

function matches(value: unknown, pattern: RegExp): value is string {
  // JavaScript's dollar anchor can match before a final newline.
  return typeof value === "string" && pattern.exec(value)?.[0] === value;
}

function validRepository(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 255) return false;

  const [authority, ...path] = value.split("/");
  const registry = /^(\[[0-9a-f:]+\]|[0-9a-z][0-9a-z.-]*)(?::([0-9]{1,5}))?$/.exec(authority);
  if (!registry || registry[0] !== authority || path.length === 0) return false;

  const [, host, port] = registry;
  if (port && (Number(port) < 1 || Number(port) > 65535)) return false;
  if (host.startsWith("[")) {
    if (isIP(host.slice(1, -1)) !== 6) return false;
  } else {
    if (host !== "localhost" && !host.includes(".") && !port) return false;
    const labelPattern = /^[0-9a-z](?:[0-9a-z-]{0,61}[0-9a-z])?$/;
    if (!host.split(".").every((label) => matches(label, labelPattern))) return false;
  }

  const componentPattern = /^[0-9a-z]+(?:(?:[._]|__|-+)[0-9a-z]+)*$/;
  return path.every((component) => matches(component, componentPattern));
}

export function parseReleaseManifest(value: unknown): ReleaseManifest {
  const manifest = checkedRecord(
    value,
    "release manifest",
    ["schemaVersion", "version", "repository", "platform", "digest", "agentVersion", "sourceCommit", "templateAsset"],
    ["managerDigest", "managerTemplateAsset"],
  );
  const { schemaVersion, version, repository, platform, digest, agentVersion, sourceCommit, templateAsset } = manifest;

  if (schemaVersion !== 1) throw new ReleaseError("unsupported release schemaVersion");
  if (!matches(version, versionPattern)) throw new ReleaseError("release version must be SemVer");
  if (!validRepository(repository)) throw new ReleaseError("repository must be registry-qualified without a tag or digest");
  if (platform !== "linux/amd64") throw new ReleaseError("release platform must be linux/amd64");
  if (!matches(digest, digestPattern)) throw new ReleaseError("digest must be a lowercase SHA-256 digest");
  const reportedVersion = typeof agentVersion === "string"
    ? /^buildkite-agent version ([^ ,]+)(?:, build [0-9a-f]{7,64})?$/.exec(agentVersion)
    : null;
  if (typeof agentVersion !== "string"
    || !matches(reportedVersion?.[0] === agentVersion ? reportedVersion[1] : agentVersion, versionPattern)) {
    throw new ReleaseError("agentVersion must be a Buildkite version or version report");
  }
  if (!matches(sourceCommit, commitPattern)) throw new ReleaseError("sourceCommit must be a full lowercase Git commit SHA");
  if (templateAsset !== "runner.json") throw new ReleaseError("templateAsset must be runner.json");

  const release = { schemaVersion, version, repository, platform, digest, agentVersion, sourceCommit, templateAsset } as const;
  const hasManagerDigest = Object.hasOwn(manifest, "managerDigest");
  const hasManagerTemplate = Object.hasOwn(manifest, "managerTemplateAsset");
  if (hasManagerDigest !== hasManagerTemplate) {
    throw new ReleaseError("managerDigest and managerTemplateAsset must be present together");
  }
  if (!hasManagerDigest) return release;
  if (!matches(manifest.managerDigest, digestPattern)) throw new ReleaseError("managerDigest must be a lowercase SHA-256 digest");
  if (manifest.managerTemplateAsset !== "manager.json") throw new ReleaseError("managerTemplateAsset must be manager.json");
  if (!validRepository(`${repository}-manager`)) throw new ReleaseError("manager repository name is too long");

  return { ...release, managerDigest: manifest.managerDigest, managerTemplateAsset: manifest.managerTemplateAsset };
}

export function runnerImageReference(release: ReleaseManifest): string {
  return `${release.repository}@${release.digest}`;
}

export function managerImageReference(release: ReleaseManifest): string | undefined {
  if (release.managerDigest) return `${release.repository}-manager@${release.managerDigest}`;
}

const environmentKeys = {
  runner: ["BUILDKITE_AGENT_TOKEN", "BUILDKITE_AGENT_QUEUE", "BUILDKITE_AGENT_NAME"],
  manager: [
    "PUBLIC_URL", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "SESSION_KEY", "SECRETS_KEY",
    "BK_BUNNY_GRANTS", "BUNNY_API_KEY", "BUILDKITE_API_TOKEN", "BUILDKITE_ORG",
    "BUNNY_DATABASE_URL", "BUNNY_DATABASE_AUTH_TOKEN", "BK_BUNNY_WRITES", "BK_BUNNY_VERIFIED",
  ],
};

// Variables an installation may leave unset.
const optionalKeys = new Set(["BUILDKITE_AGENT_NAME", "BK_BUNNY_VERIFIED"]);

const secretKeys = new Set([
  "BUILDKITE_AGENT_TOKEN", "GITHUB_CLIENT_SECRET", "SESSION_KEY", "SECRETS_KEY",
  "BUNNY_API_KEY", "BUILDKITE_API_TOKEN", "BUNNY_DATABASE_AUTH_TOKEN",
]);

function validateTemplate(value: unknown, kind: TemplateKind, image?: string) {
  const template = checkedRecord(
    value,
    `${kind} template`,
    ["schemaVersion", "kind", "scaling", "baseRegion", "registryId", "terminationGracePeriodSeconds", "containers", "endpoints", "volumes"],
  );
  if (template.schemaVersion !== 1 || template.kind !== kind) throw new ReleaseError(`invalid ${kind} template schema or kind`);

  const scaling = checkedRecord(template.scaling, `${kind} scaling`, ["min", "max"]);
  if (scaling.min !== 1 || scaling.max !== 1) throw new ReleaseError(`${kind} template requires exactly one replica`);
  for (const field of ["baseRegion", "registryId"] as const) {
    const selection = checkedRecord(template[field], `${kind} ${field}`, ["required"]);
    if (selection.required !== true) throw new ReleaseError(`${kind} ${field} requires operator input`);
  }
  if (template.terminationGracePeriodSeconds !== 30) throw new ReleaseError(`${kind} requires a 30-second termination grace period`);
  if (!Array.isArray(template.volumes) || template.volumes.length !== 0) throw new ReleaseError(`${kind} cannot declare volumes`);

  const endpointCount = kind === "manager" ? 1 : 0;
  if (!Array.isArray(template.endpoints) || template.endpoints.length !== endpointCount) {
    throw new ReleaseError(`${kind} template must declare ${endpointCount} endpoints`);
  }
  if (kind === "manager") {
    const endpoint = checkedRecord(template.endpoints[0], "manager endpoint", ["kind", "container", "port"]);
    if (endpoint.kind !== "cdn" || endpoint.container !== "manager" || endpoint.port !== 3000) {
      throw new ReleaseError("manager requires one CDN endpoint for its HTTP server on port 3000");
    }
  }

  if (!Array.isArray(template.containers) || template.containers.length !== 1) {
    throw new ReleaseError(`${kind} template requires exactly one container`);
  }
  const containerKeys = ["name", "environment"];
  if (image !== undefined) containerKeys.push("image");
  const container = checkedRecord(template.containers[0], `${kind} container`, containerKeys);
  if (container.name !== kind) throw new ReleaseError(`${kind} container name must match the template`);
  if (image !== undefined && container.image !== image) {
    throw new ReleaseError(`${kind} image must match the manifest's digest-pinned reference`);
  }

  const environment = checkedRecord(container.environment, `${kind} environment`, environmentKeys[kind]);
  for (const key of environmentKeys[kind]) {
    const writesSwitch = key === "BK_BUNNY_WRITES";
    const promptFields = writesSwitch ? ["required", "secret", "default"] : ["required", "secret"];
    const prompt = checkedRecord(environment[key], key, promptFields);
    if (prompt.required !== !optionalKeys.has(key) || prompt.secret !== secretKeys.has(key)) {
      throw new ReleaseError(`invalid environment prompt for ${key}`);
    }
    if (writesSwitch && prompt.default !== "off") throw new ReleaseError("manager writes must default to off");
  }
  return { template, container };
}

function pinTemplate(value: unknown, kind: TemplateKind, image: string): unknown {
  const { template, container } = validateTemplate(value, kind);
  return { ...template, containers: [{ ...container, image }] };
}

function countObjectFields(json: string): number {
  // A colon directly after a JSON string literal marks an object field.
  return (json.match(/"(?:[^"\\]|\\.)*"\s*:?/g) ?? []).filter((token) => token.endsWith(":")).length;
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
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(path));
  } catch {
    throw new ReleaseError(`could not read ${label}`);
  }
}

function prettyJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function checksums(assets: ReadonlyMap<string, string>): string {
  return [...assets].map(([name, content]) => `${createHash("sha256").update(content).digest("hex")}  ${name}\n`).join("");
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
  const result = readLocalGit(["rev-parse", "--verify", "--end-of-options", tagRef]);
  if (result.exitCode !== 0 || result.stdout.toString().trim() !== release.sourceCommit) {
    throw new ReleaseError("release version and sourceCommit must match the local v<version> Git tag");
  }
}

function readTaggedTemplate(release: ReleaseManifest, kind: TemplateKind): unknown {
  const result = readLocalGit(["cat-file", "blob", `${release.sourceCommit}:templates/${kind}.json`]);
  if (result.exitCode !== 0) {
    throw new ReleaseError(`could not read the tagged ${kind} template from local Git objects`);
  }
  return decodeJson(result.stdout.toString(), `${kind} template`);
}

async function writeAssets(directory: string, assets: ReadonlyMap<string, string>) {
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
      () => { throw new ReleaseError("output directory already exists"); },
      (error) => { if (error.code !== "ENOENT") throw error; },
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
  const release = parseReleaseManifest(decodeJson(await readText(manifestPath, "release manifest"), "release manifest"));
  verifySourceTag(release);

  const assets = new Map([["release.json", prettyJson(release)]]);
  const runner = readTaggedTemplate(release, "runner");
  assets.set(release.templateAsset, prettyJson(pinTemplate(runner, "runner", runnerImageReference(release))));

  const managerImage = managerImageReference(release);
  if (managerImage && release.managerTemplateAsset) {
    const manager = readTaggedTemplate(release, "manager");
    assets.set(release.managerTemplateAsset, prettyJson(pinTemplate(manager, "manager", managerImage)));
  }

  assets.set("SHA256SUMS", checksums(assets));
  await writeAssets(directory, assets);
}

function sameFile(before: BigIntStats, after: BigIntStats | undefined) {
  return after !== undefined && before.dev === after.dev && before.ino === after.ino
    && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

async function validateAssets(directory: string) {
  const originalDirectory = await stat(directory, { bigint: true }).catch(() => undefined);
  if (!originalDirectory?.isDirectory()) throw new ReleaseError("could not read the release directory");

  const files = new Map<string, BigIntStats>();
  async function readAsset(name: string, label: string) {
    const path = join(directory, name);
    const originalFile = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!originalFile?.isFile()) throw new ReleaseError(`${label} must be a regular file in the release directory`);
    files.set(path, originalFile);
    return readText(path, label);
  }

  const manifest = await readAsset("release.json", "release manifest");
  const release = parseReleaseManifest(decodeJson(manifest, "release manifest"));
  const assets = new Map([["release.json", manifest]]);
  const expectedNames = new Set(["release.json", release.templateAsset, "SHA256SUMS"]);
  if (release.managerTemplateAsset) expectedNames.add(release.managerTemplateAsset);

  const names = await readdir(directory).catch(() => {
    throw new ReleaseError("could not list the release directory");
  });
  if (names.some((name) => !expectedNames.has(name))) {
    throw new ReleaseError("release directory contains an unexpected entry");
  }

  const runner = await readAsset(release.templateAsset, "runner template");
  validateTemplate(decodeJson(runner, "runner template"), "runner", runnerImageReference(release));
  assets.set(release.templateAsset, runner);

  const managerImage = managerImageReference(release);
  if (managerImage && release.managerTemplateAsset) {
    const manager = await readAsset(release.managerTemplateAsset, "manager template");
    validateTemplate(decodeJson(manager, "manager template"), "manager", managerImage);
    assets.set(release.managerTemplateAsset, manager);
  }

  const expected = await readAsset("SHA256SUMS", "SHA256SUMS");
  if (expected !== checksums(assets)) throw new ReleaseError("release asset checksums do not match");

  // Check the paths again after validating the captured bytes to detect edits or replacements.
  const unchanged = await Promise.all([...files].map(async ([path, before]) =>
    sameFile(before, await lstat(path, { bigint: true }).catch(() => undefined)),
  ));
  const finalDirectory = await stat(directory, { bigint: true }).catch(() => undefined);
  if (unchanged.includes(false) || !sameFile(originalDirectory, finalDirectory)) {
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
    const { values } = parseArgs({ args: options, options: { manifest: { type: "string" }, out: { type: "string" } } });
    if (values.manifest && values.out) {
      await generateAssets(values.manifest, values.out);
      return;
    }
  }
  if (command === "validate") {
    const { values } = parseArgs({ args: options, options: { directory: { type: "string" } } });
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
    console.error(error instanceof ReleaseError ? `release: ${error.message}` : usage);
    process.exitCode = 1;
  }
}

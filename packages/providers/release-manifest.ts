import { isIP } from "node:net";

/**
 * The release manifest (`release.json`) published with each release: the
 * project's schema, parsed and validated. The release tool writes it; the
 * manager's update check and the quickstart read it.
 */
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

export const versionPattern =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;
export const digestPattern = /^sha256:[0-9a-f]{64}$/;
export const commitPattern = /^[0-9a-f]{40}$/;

export class ReleaseError extends Error {}

export function checkedRecord(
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
  if (
    Object.keys(record).some(
      (key) => !required.includes(key) && !optional.includes(key),
    )
  ) {
    throw new ReleaseError(`${label} contains an unsupported field`);
  }
  return record;
}

export function matches(value: unknown, pattern: RegExp): value is string {
  // JavaScript's dollar anchor can match before a final newline.
  return typeof value === "string" && pattern.exec(value)?.[0] === value;
}

export function validRepository(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 255) return false;

  const [authority, ...path] = value.split("/");
  if (!authority) return false;
  const registry =
    /^(\[[0-9a-f:]+\]|[0-9a-z][0-9a-z.-]*)(?::([0-9]{1,5}))?$/.exec(authority);
  if (!registry || registry[0] !== authority || path.length === 0) return false;

  const [, host, port] = registry;
  if (!host) return false;
  if (port && (Number(port) < 1 || Number(port) > 65535)) return false;
  if (host.startsWith("[")) {
    if (isIP(host.slice(1, -1)) !== 6) return false;
  } else {
    if (host !== "localhost" && !host.includes(".") && !port) return false;
    const labelPattern = /^[0-9a-z](?:[0-9a-z-]{0,61}[0-9a-z])?$/;
    if (!host.split(".").every((label) => matches(label, labelPattern)))
      return false;
  }

  const componentPattern = /^[0-9a-z]+(?:(?:[._]|__|-+)[0-9a-z]+)*$/;
  return path.every((component) => matches(component, componentPattern));
}

export function parseReleaseManifest(value: unknown): ReleaseManifest {
  const manifest = checkedRecord(
    value,
    "release manifest",
    [
      "schemaVersion",
      "version",
      "repository",
      "platform",
      "digest",
      "agentVersion",
      "sourceCommit",
      "templateAsset",
    ],
    ["managerDigest", "managerTemplateAsset"],
  );
  const {
    schemaVersion,
    version,
    repository,
    platform,
    digest,
    agentVersion,
    sourceCommit,
    templateAsset,
  } = manifest;

  if (schemaVersion !== 1)
    throw new ReleaseError("unsupported release schemaVersion");
  if (!matches(version, versionPattern))
    throw new ReleaseError("release version must be SemVer");
  if (!validRepository(repository))
    throw new ReleaseError(
      "repository must be registry-qualified without a tag or digest",
    );
  if (platform !== "linux/amd64")
    throw new ReleaseError("release platform must be linux/amd64");
  if (!matches(digest, digestPattern))
    throw new ReleaseError("digest must be a lowercase SHA-256 digest");
  const reportedVersion =
    typeof agentVersion === "string"
      ? /^buildkite-agent version ([^ ,]+)(?:, build [0-9a-f]{7,64})?$/.exec(
          agentVersion,
        )
      : null;
  if (
    typeof agentVersion !== "string" ||
    !matches(
      reportedVersion?.[0] === agentVersion ? reportedVersion[1] : agentVersion,
      versionPattern,
    )
  ) {
    throw new ReleaseError(
      "agentVersion must be a Buildkite version or version report",
    );
  }
  if (!matches(sourceCommit, commitPattern))
    throw new ReleaseError(
      "sourceCommit must be a full lowercase Git commit SHA",
    );
  if (templateAsset !== "runner.json")
    throw new ReleaseError("templateAsset must be runner.json");

  const release = {
    schemaVersion,
    version,
    repository,
    platform,
    digest,
    agentVersion,
    sourceCommit,
    templateAsset,
  } as const;
  const hasManagerDigest = Object.hasOwn(manifest, "managerDigest");
  const hasManagerTemplate = Object.hasOwn(manifest, "managerTemplateAsset");
  if (hasManagerDigest !== hasManagerTemplate) {
    throw new ReleaseError(
      "managerDigest and managerTemplateAsset must be present together",
    );
  }
  if (!hasManagerDigest) return release;
  if (!matches(manifest.managerDigest, digestPattern))
    throw new ReleaseError("managerDigest must be a lowercase SHA-256 digest");
  if (manifest.managerTemplateAsset !== "manager.json")
    throw new ReleaseError("managerTemplateAsset must be manager.json");
  if (!validRepository(`${repository}-manager`))
    throw new ReleaseError("manager repository name is too long");

  return {
    ...release,
    managerDigest: manifest.managerDigest,
    managerTemplateAsset: manifest.managerTemplateAsset,
  };
}

export function runnerImageReference(release: ReleaseManifest): string {
  return `${release.repository}@${release.digest}`;
}

export function managerImageReference(
  release: ReleaseManifest,
): string | undefined {
  if (release.managerDigest)
    return `${release.repository}-manager@${release.managerDigest}`;
}

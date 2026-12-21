import type { RoutingBackendId } from "./contracts.ts";

export interface RunnerResourceLimits {
  cpuMillis?: number;
  memoryMiB?: number;
}

/**
 * Stored per-runner-row resource limits (`runners.resource_limits_json`),
 * optionally carrying pod-packing metadata when provisioned as a packed
 * multi-container or multi-replica app.
 */
export interface StoredRunnerLimits extends RunnerResourceLimits {
  /** Startup proof captured at create intent. An empty list distinguishes a plain app from an older row. */
  sidecarPins?: { name: string; image: { digest: string } }[];
  containersPerPod?: number;
  replicas?: number;
  packingAppIndex?: number;
  packingRole?: "primary" | "remainder";
}

/** Total Buildkite runner agents represented by one stored runner app row. */
export function runnerCapacityFromLimits(
  limits?: StoredRunnerLimits | null,
): number {
  const containers =
    typeof limits?.containersPerPod === "number" &&
    Number.isSafeInteger(limits.containersPerPod) &&
    limits.containersPerPod >= 1
      ? limits.containersPerPod
      : 1;
  const replicas =
    typeof limits?.replicas === "number" &&
    Number.isSafeInteger(limits.replicas) &&
    limits.replicas >= 1
      ? limits.replicas
      : 1;
  return containers * replicas;
}

export interface RunnerResourceOverride extends RunnerResourceLimits {
  slot: number;
}

export interface PoolRunnerResources {
  limits: RunnerResourceLimits;
  overrides: RunnerResourceOverride[];
  /** Optional cap on how many runner containers are packed into one pod (>= 1). Defaults to full packing when omitted. */
  maxRunnersPerPod?: number;
}

export interface ContainerReadinessProbe {
  type: "tcp" | "http";
  port: number;
  path?: string;
  initialDelaySeconds?: number;
  periodSeconds?: number;
  timeoutSeconds?: number;
  failureThreshold?: number;
}

export interface PoolVolumeMount {
  volumeName: string;
  mountPath: string;
}

export interface PoolExtraContainer {
  name: string;
  registryId: string;
  image: {
    namespace: string;
    name: string;
    tag: string;
    digest: string;
  };
  /** Write-only input (and legacy read fallback); encrypted at rest and never returned by APIs. */
  environment?: Record<string, string>;
  /** Sorted environment variable names configured on this container (keys only, never values). */
  environmentKeys?: string[];
  /** Existing configured environment variable names to preserve untouched on pool edits. */
  keepEnvironmentKeys?: string[];
  /** Server-side AES-256-GCM ciphertext stored in `pools.extra_containers_json`; never returned by APIs. */
  sealedEnvironment?: string;
  cpuMillis: number;
  memoryMiB: number;
  readinessProbe?: ContainerReadinessProbe;
  volumeMounts?: PoolVolumeMount[];
}

export interface PoolVolume {
  name: string;
  sizeGb: number;
  runnerMountPath?: string;
}

export interface PoolRemoteBuilder {
  /** Optional remote Docker daemon endpoint (`DOCKER_HOST`), e.g. `tcp://builder.internal:2376`. */
  dockerHost?: string;
  /** Optional remote BuildKit endpoint (`BUILDKIT_HOST`), e.g. `tls://buildkit.internal:1234`. */
  buildkitHost?: string;
  /** Write-only builder credential env vars; encrypted at rest and never returned by APIs. */
  credentials?: Record<string, string>;
  /** Sorted credential variable names configured on this builder (keys only, never values). */
  credentialKeys?: string[];
  /** Whether one or more encrypted builder credentials are saved (safe read-only indicator). */
  credentialsConfigured?: boolean;
  /** Existing saved credential variable names to preserve untouched on pool edits. */
  keepCredentialKeys?: string[];
  /** Server-side AES-256-GCM ciphertext stored in `pools.remote_builder_json`; never returned by APIs. */
  sealedCredentials?: string;
}

/**
 * Strict allowlist of credential environment variable names permitted on a pool's
 * remote builder. Reserved Buildkite, runner, POSIX, and linker variables (such as
 * `BUILDKITE_AGENT_TOKEN`, `PATH`, `LD_PRELOAD`, `DOCKER_HOST`, `BUILDKIT_HOST`)
 * are never permitted here.
 */
export const ALLOWED_REMOTE_BUILDER_CREDENTIAL_KEYS = [
  "BUILDKIT_TLS_CA",
  "BUILDKIT_TLS_CERT",
  "BUILDKIT_TLS_KEY",
  "BUILDKIT_TLS_SERVER_NAME",
  "BUILDKIT_AUTH_TOKEN",
  "BUILDKIT_BEARER_TOKEN",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "DOCKER_TLS_CA",
  "DOCKER_TLS_CERT",
  "DOCKER_TLS_KEY",
  "DOCKER_AUTH_CONFIG",
  "BUILDX_BUILDER_TOKEN",
  "BUILDX_BUILDER_SSH_KEY",
  "BUILDX_BUILDER_KNOWN_HOSTS",
  "REMOTE_BUILDER_TOKEN",
] as const;

export type RemoteBuilderCredentialKey =
  (typeof ALLOWED_REMOTE_BUILDER_CREDENTIAL_KEYS)[number];

const allowedRemoteBuilderCredentialKeySet = new Set<string>(
  ALLOWED_REMOTE_BUILDER_CREDENTIAL_KEYS,
);

export function isAllowedRemoteBuilderCredentialKey(
  key: string,
): key is RemoteBuilderCredentialKey {
  return allowedRemoteBuilderCredentialKeySet.has(key);
}

export interface PodResourceCeiling {
  cpuMillis: number;
  memoryBytes: number;
}

export type RunnerPresetId = "slim" | "compact" | "standard" | "large" | "xl";

export interface RunnerImageRef {
  registryId: string;
  namespace: string;
  name: string;
  tag: string;
  /** Exact Linux AMD64 digest of the pool's pinned release. */
  digest: string;
}

/** Resolve the Bunny runner image reference for a pool's pinned shared image. */
export function resolvePoolRunnerImage(pool: {
  registryId: string;
  desiredVersion: string;
  image: { namespace: string; name: string; digest: string } | null;
}): RunnerImageRef | null {
  if (!pool.image) return null;
  return {
    registryId: pool.registryId,
    namespace: pool.image.namespace,
    name: pool.image.name,
    tag: pool.desiredVersion,
    digest: pool.image.digest,
  };
}

/**
 * Whether a stored release pin is a real SHA-256 image digest. Runners started
 * from a removed toolchain variant may still carry a synthetic `tag:...` pin.
 */
export function isImageDigestPin(
  pin: string | null | undefined,
): pin is string {
  return typeof pin === "string" && pin.startsWith("sha256:");
}

export interface RunnerPresetDefinition {
  id: RunnerPresetId;
  name: string;
  cpuMillis: number;
  memoryMiB: number;
  ephemeralGiB: number;
  githubLabel: string;
  /** Optional recommendation shown as a tooltip on the preset choice. */
  tooltip?: string;
}

/** An admin-defined runner size, shown by name wherever its spec appears. */
export interface NamedRunnerSize {
  name: string;
  cpuMillis: number;
  memoryMiB: number;
}

/** Admin → Settings → Runner sizes: named sizes and the built-in presets hidden from size choices. */
export interface RunnerSizeSettings {
  namedSizes: NamedRunnerSize[];
  hiddenPresets: RunnerPresetId[];
}

export interface DerivedRunnerSize {
  presetId: RunnerPresetId | "named" | "custom";
  name: string;
  specLabel: string;
  label: string;
}

export const bytesPerMiB = 2 ** 20;
export const bytesPerGiB = 2 ** 30;
/** Standard Bunny Magic Containers per-pod hard maximum: 8 vCPU / 32 GiB. */
export const defaultPodResourceCeiling: PodResourceCeiling = {
  cpuMillis: 8_000,
  memoryBytes: 32 * 2 ** 30,
};
/** Trial accounts have the smallest documented Bunny allocation: 1 vCPU / 4 GiB. */
export const minimumPodResourceCeiling: PodResourceCeiling = {
  cpuMillis: 1_000,
  memoryBytes: 4 * 2 ** 30,
};
/** Fixed temporary disk per container on Bunny Magic Containers (wiped on replacement). */
export const ephemeralStorageLimitGiB = 10;
export const ephemeralStorageLimitBytes =
  ephemeralStorageLimitGiB * bytesPerGiB;
export const ephemeralStorageWarningRatio = 0.8;
export const ephemeralStorageCriticalRatio = 0.9;
/**
 * Bunny Magic Containers hard persistent volume limits and published pricing/throughput.
 * Source: https://bunny.net/docs/magic-containers/pricing (checked 2026-12-14).
 */
export const maxPersistentVolumesPerApp = 2;
export const minPersistentVolumeSizeGb = 1;
export const maxPersistentVolumeSizeGb = 100;
export const persistentVolumeUsdPerGbMonth = 0.1;
export const persistentVolumeMicrodollarsPerGbMonth = 100_000;
export const persistentVolumeThroughputMBps = 10;
export const maxExtraContainersPerApp = 4;
export const maxRunnerSlot = 1_000;
/** Default Bunny Magic Containers replica limit per app in a single region (overridable via config/provider limits). */
export const defaultMaxReplicasPerAppPerRegion = 10;
/** Default RAM headroom (2 GiB) reserved when packing multiple runners into one pod for OS + RAM-backed `/tmp`. */
export const defaultMultiRunnerHeadroomMiB = 2_048;

/**
 * Shared runner size presets aligned with GitHub-hosted Linux runner shapes,
 * plus a lightweight Compact size for agent workloads such as Pullfrog.
 * Every built-in preset fits within Bunny's standard per-pod maximum (8 vCPU / 32 GiB / 10 GiB ephemeral disk).
 */
export const RUNNER_SIZE_PRESETS: ReadonlyArray<RunnerPresetDefinition> = [
  {
    id: "slim",
    name: "Slim",
    cpuMillis: 1_000,
    memoryMiB: 5_120,
    ephemeralGiB: ephemeralStorageLimitGiB,
    githubLabel: "like ubuntu-slim",
  },
  {
    id: "compact",
    name: "Compact",
    cpuMillis: 2_000,
    memoryMiB: 2_048,
    ephemeralGiB: ephemeralStorageLimitGiB,
    githubLabel: "lightweight / Pullfrog",
    tooltip: "Recommended for Pullfrog",
  },
  {
    id: "standard",
    name: "Standard",
    cpuMillis: 2_000,
    memoryMiB: 8_192,
    ephemeralGiB: ephemeralStorageLimitGiB,
    githubLabel: "like ubuntu-latest (private)",
  },
  {
    id: "large",
    name: "Large",
    cpuMillis: 4_000,
    memoryMiB: 16_384,
    ephemeralGiB: ephemeralStorageLimitGiB,
    githubLabel: "like ubuntu-latest (public) / 4-core",
  },
  {
    id: "xl",
    name: "XL",
    cpuMillis: 8_000,
    memoryMiB: 32_768,
    ephemeralGiB: ephemeralStorageLimitGiB,
    githubLabel: "like 8-core larger",
  },
];

export const defaultRunnerSizeSettings: RunnerSizeSettings = {
  namedSizes: [],
  hiddenPresets: [],
};
export const maxNamedRunnerSizes = 20;
export const maxRunnerSizeNameLength = 32;
const runnerSizeNamePattern = /^[A-Za-z0-9][A-Za-z0-9 ._()+-]*$/;
/** Names the size displays already use for other sizes. */
const reservedRunnerSizeNames = new Set(
  [
    ...RUNNER_SIZE_PRESETS.map((preset) => preset.name),
    "Custom",
    "No limit",
    "Bunny maximum",
    "Unknown",
  ].map((name) => name.toLowerCase()),
);

/** The built-in presets an admin has not hidden, in preset order. */
export function visibleRunnerSizePresets(
  settings: Pick<RunnerSizeSettings, "hiddenPresets">,
): RunnerPresetDefinition[] {
  const hidden = new Set<string>(settings.hiddenPresets);
  return RUNNER_SIZE_PRESETS.filter((preset) => !hidden.has(preset.id));
}

/** Visible presets and named sizes that fit within the per-runner limit. */
export function selectableRunnerSizeCount(
  settings: RunnerSizeSettings,
  ceiling: PodResourceCeiling,
): number {
  return [...visibleRunnerSizePresets(settings), ...settings.namedSizes].filter(
    (size) => invalidRunnerLimit(size, ceiling) === undefined,
  ).length;
}

export interface RunnerSizeSettingsIssue {
  field: string;
  message: string;
}

function sizeSettingsIssue(field: string, message: string) {
  return { issue: { field, message } };
}

/**
 * Validate an Admin → Settings runner size document against the per-runner
 * limit. Named sizes need a unique name and a spec that no other size uses,
 * and at least one size must remain selectable.
 */
export function parseRunnerSizeSettings(
  input: unknown,
  ceiling: PodResourceCeiling,
): { value: RunnerSizeSettings } | { issue: RunnerSizeSettingsIssue } {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return sizeSettingsIssue(
      "namedSizes",
      "Send named sizes and hidden presets.",
    );
  const body = input as Record<string, unknown>;
  const rawSizes = body.namedSizes ?? [];
  const rawHidden = body.hiddenPresets ?? [];
  if (!Array.isArray(rawSizes))
    return sizeSettingsIssue("namedSizes", "Send named sizes as a list.");
  if (rawSizes.length > maxNamedRunnerSizes)
    return sizeSettingsIssue(
      "namedSizes",
      `Keep at most ${maxNamedRunnerSizes} named sizes.`,
    );
  const presetIds = new Set<string>(RUNNER_SIZE_PRESETS.map(({ id }) => id));
  if (
    !Array.isArray(rawHidden) ||
    rawHidden.some((id) => typeof id !== "string" || !presetIds.has(id))
  )
    return sizeSettingsIssue(
      "hiddenPresets",
      "Choose built-in sizes to hide by ID.",
    );
  const hiddenPresets = RUNNER_SIZE_PRESETS.map(({ id }) => id).filter((id) =>
    rawHidden.includes(id),
  );
  const maxMemoryMiB = Math.floor(ceiling.memoryBytes / bytesPerMiB);
  const namedSizes: NamedRunnerSize[] = [];
  for (const [index, raw] of rawSizes.entries()) {
    const field = `namedSizes.${index}`;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
      return sizeSettingsIssue(field, "Enter a name, CPU and memory.");
    const entry = raw as Record<string, unknown>;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (
      !name ||
      name.length > maxRunnerSizeNameLength ||
      !runnerSizeNamePattern.test(name)
    )
      return sizeSettingsIssue(
        `${field}.name`,
        `Enter a name of up to ${maxRunnerSizeNameLength} letters, numbers, spaces or . _ ( ) + -`,
      );
    if (reservedRunnerSizeNames.has(name.toLowerCase()))
      return sizeSettingsIssue(
        `${field}.name`,
        `${name} is a built-in size name.`,
      );
    if (
      namedSizes.some(
        (other) => other.name.toLowerCase() === name.toLowerCase(),
      )
    )
      return sizeSettingsIssue(
        `${field}.name`,
        `Another size is already named ${name}.`,
      );
    const size = {
      name,
      cpuMillis: entry.cpuMillis as number,
      memoryMiB: entry.memoryMiB as number,
    };
    if (
      typeof entry.cpuMillis !== "number" ||
      invalidRunnerLimit(size, ceiling) === "cpuMillis"
    )
      return sizeSettingsIssue(
        `${field}.cpuMillis`,
        `Enter CPU in increments of 0.001 cores, up to ${formatCores(ceiling.cpuMillis / 1_000)}.`,
      );
    if (
      typeof entry.memoryMiB !== "number" ||
      invalidRunnerLimit(size, ceiling) === "memoryMiB"
    )
      return sizeSettingsIssue(
        `${field}.memoryMiB`,
        `Enter memory as whole MB, up to ${formatMemoryMiB(maxMemoryMiB)}.`,
      );
    const sameSpec =
      RUNNER_SIZE_PRESETS.find(
        (other) =>
          other.cpuMillis === size.cpuMillis &&
          other.memoryMiB === size.memoryMiB,
      ) ??
      namedSizes.find(
        (other) =>
          other.cpuMillis === size.cpuMillis &&
          other.memoryMiB === size.memoryMiB,
      );
    if (sameSpec)
      return sizeSettingsIssue(
        `${field}.memoryMiB`,
        `${sameSpec.name} already uses this CPU and memory.`,
      );
    namedSizes.push(size);
  }
  const value = { namedSizes, hiddenPresets };
  if (selectableRunnerSizeCount(value, ceiling) === 0)
    return sizeSettingsIssue(
      "hiddenPresets",
      "Keep at least one size that fits the per-runner limit.",
    );
  return { value };
}

export function formatCores(cores: number): string {
  const rounded = Math.round(cores * 1_000) / 1_000;
  return `${rounded} ${rounded === 1 ? "core" : "cores"}`;
}

export function formatMemoryMiB(mib: number): string {
  if (mib >= 1_024 && mib % 256 === 0)
    return `${Math.round((mib / 1_024) * 100) / 100} GB`;
  if (mib >= 1_024) return `${mib} MB (${(mib / 1_024).toFixed(1)} GB)`;
  return `${mib} MB`;
}

/**
 * Derive a canonical runner size descriptor from effective CPU/memory limits.
 * Matches shared presets (Slim / Compact / Standard / Large / XL), then the
 * admin's named sizes, or falls back to `"Custom · X cores / Y GB"`. Returns
 * null when neither limit is set.
 */
export function deriveRunnerSize(
  limits?: RunnerResourceLimits | null,
  fallbackCeiling?: PodResourceCeiling,
  namedSizes: readonly NamedRunnerSize[] = [],
): DerivedRunnerSize | null {
  const cpuMillis = limits?.cpuMillis ?? fallbackCeiling?.cpuMillis;
  const memoryMiB =
    limits?.memoryMiB ??
    (fallbackCeiling
      ? Math.floor(fallbackCeiling.memoryBytes / bytesPerMiB)
      : undefined);
  if (cpuMillis === undefined && memoryMiB === undefined) return null;
  if (cpuMillis !== undefined && memoryMiB !== undefined) {
    const preset = RUNNER_SIZE_PRESETS.find(
      (entry) => entry.cpuMillis === cpuMillis && entry.memoryMiB === memoryMiB,
    );
    const specLabel = `${formatCores(cpuMillis / 1_000)} / ${formatMemoryMiB(memoryMiB)}`;
    if (preset) {
      return {
        presetId: preset.id,
        name: preset.name,
        specLabel,
        label: `${preset.name} · ${specLabel}`,
      };
    }
    const named = namedSizes.find(
      (entry) => entry.cpuMillis === cpuMillis && entry.memoryMiB === memoryMiB,
    );
    if (named) {
      return {
        presetId: "named",
        name: named.name,
        specLabel,
        label: `${named.name} · ${specLabel}`,
      };
    }
    return {
      presetId: "custom",
      name: "Custom",
      specLabel,
      label: `Custom · ${specLabel}`,
    };
  }
  const specLabel =
    cpuMillis !== undefined
      ? formatCores(cpuMillis / 1_000)
      : formatMemoryMiB(memoryMiB!);
  return {
    presetId: "custom",
    name: "Custom",
    specLabel,
    label: `Custom · ${specLabel}`,
  };
}

export function deriveSizeLabel(
  limits?: RunnerResourceLimits | null,
  fallbackCeiling?: PodResourceCeiling,
  namedSizes?: readonly NamedRunnerSize[],
): string | null {
  return deriveRunnerSize(limits, fallbackCeiling, namedSizes)?.label ?? null;
}

/** Canonical size key: CPU millicores plus memory MiB (e.g. "2000m/8192Mi"; "-" for an unset limit). */
export function runnerSizeKey(limits: RunnerResourceLimits): string {
  return `${limits.cpuMillis ?? "-"}m/${limits.memoryMiB ?? "-"}Mi`;
}

const sizeLabelCpu = /(\d+(?:\.\d+)?)\s*(?:vCPUs?|cores?)\b/i;
const sizeLabelMemory = /(\d+(?:\.\d+)?)\s*(GiB|GB|MiB|MB)\b/;

/**
 * Recover the CPU and memory limits from a stored size label, in the current
 * format ("Standard · 2 cores / 8 GB", "Custom · 1536 MB (1.5 GB)") or the
 * legacy one ("Custom · 1 vCPU / 1 GiB"). Returns null when the label carries
 * no spec (such as "Unknown").
 */
export function parseRunnerSizeLabel(
  label: string,
): RunnerResourceLimits | null {
  const cpu = sizeLabelCpu.exec(label);
  const memory = sizeLabelMemory.exec(label);
  if (!cpu && !memory) return null;
  const limits: RunnerResourceLimits = {};
  if (cpu) limits.cpuMillis = Math.round(Number(cpu[1]) * 1_000);
  if (memory) {
    const [, amount, unit] = memory;
    limits.memoryMiB = Math.round(
      Number(amount) * (unit?.startsWith("G") ? 1_024 : 1),
    );
  }
  return limits;
}

/**
 * The canonical key and display label for any stored size label, so differently
 * spelled labels for the same spec group together. A spec matching a preset or
 * a named size takes that name. Labels without a spec keep their trimmed text
 * as both key and label.
 */
export function canonicalRunnerSize(
  sizeLabel: string,
  namedSizes?: readonly NamedRunnerSize[],
): {
  key: string;
  label: string;
} {
  const label = sizeLabel.trim();
  const limits = parseRunnerSizeLabel(label);
  return limits
    ? {
        key: runnerSizeKey(limits),
        label: deriveSizeLabel(limits, undefined, namedSizes) ?? label,
      }
    : { key: label, label };
}

/** The canonical display label for a stored size label (see `canonicalRunnerSize`). */
export function canonicalRunnerSizeLabel(
  sizeLabel: string,
  namedSizes?: readonly NamedRunnerSize[],
): string {
  return canonicalRunnerSize(sizeLabel, namedSizes).label;
}

/** Short display name for compact count summaries (e.g. "Standard · 2 cores / 8 GB" -> "Standard"). */
export function shortSizeName(sizeLabel: string | null | undefined): string {
  if (!sizeLabel) return "No limit";
  const sep = sizeLabel.indexOf(" · ");
  return sep > 0 ? sizeLabel.slice(0, sep) : sizeLabel;
}

export interface RunnerSizeCount {
  key: string;
  label: string;
  shortName: string;
  /** `shortName`, or the full label when another size shares that name (such as two custom sizes). */
  displayName: string;
  count: number;
}

/**
 * Sum counts per canonical size key, sorted by preset order, then named sizes,
 * then label. Specs without a preset or named size share one "Custom" entry. A
 * blank label counts as "No limit".
 */
export function groupRunnerSizeCounts(
  entries: Iterable<{ label: string | null | undefined; count: number }>,
  namedSizes: readonly NamedRunnerSize[] = [],
): RunnerSizeCount[] {
  const map = new Map<string, { label: string; count: number }>();
  for (const entry of entries) {
    const canonical = canonicalRunnerSize(
      entry.label && entry.label.trim() ? entry.label : "No limit",
      namedSizes,
    );
    const size =
      shortSizeName(canonical.label) === "Custom"
        ? { key: "custom", label: "Custom" }
        : canonical;
    const existing = map.get(size.key);
    if (existing) existing.count += entry.count;
    else map.set(size.key, { label: size.label, count: entry.count });
  }
  const presetOrder = new Map<string, number>(
    [...RUNNER_SIZE_PRESETS, ...namedSizes, { name: "Custom" }].map(
      (size, index) => [size.name, index],
    ),
  );
  const counts = [...map.entries()]
    .map(([key, { label, count }]) => ({
      key,
      label,
      shortName: shortSizeName(label),
      count,
    }))
    .sort((a, b) => {
      const ao = presetOrder.get(a.shortName) ?? presetOrder.size;
      const bo = presetOrder.get(b.shortName) ?? presetOrder.size;
      return ao - bo || a.label.localeCompare(b.label);
    });
  const shortCounts = new Map<string, number>();
  for (const entry of counts)
    shortCounts.set(
      entry.shortName,
      (shortCounts.get(entry.shortName) ?? 0) + 1,
    );
  return counts.map(({ key, label, shortName, count }) => ({
    key,
    label,
    shortName,
    displayName: (shortCounts.get(shortName) ?? 0) > 1 ? label : shortName,
    count,
  }));
}

/** Group runner size labels into sorted count entries and a compact string such as "3 × Slim, 1 × Standard". */
export function summarizeRunnerSizes(
  sizeLabels: readonly (string | null | undefined)[],
  namedSizes?: readonly NamedRunnerSize[],
): {
  counts: Array<{ label: string; shortName: string; count: number }>;
  summary: string;
} {
  const grouped = groupRunnerSizeCounts(
    sizeLabels.map((label) => ({ label, count: 1 })),
    namedSizes,
  );
  return {
    counts: grouped.map(({ label, shortName, count }) => ({
      label,
      shortName,
      count,
    })),
    summary: grouped
      .map(({ displayName, count }) => `${count} × ${displayName}`)
      .join(", "),
  };
}

/**
 * Strip plaintext environment values and sealed ciphertexts from extra containers
 * before returning them in API responses, Fleet snapshots, or audit logs.
 */
export function redactExtraContainers(
  containers: readonly PoolExtraContainer[] | undefined,
): PoolExtraContainer[] | undefined {
  if (!containers) return undefined;
  return containers.map(
    ({
      environment,
      sealedEnvironment: _sealed,
      keepEnvironmentKeys,
      environmentKeys,
      ...rest
    }) => {
      const keys = new Set<string>([
        ...(environmentKeys ?? []),
        ...(keepEnvironmentKeys ?? []),
        ...Object.keys(environment ?? {}),
      ]);
      const sortedKeys = [...keys].sort();
      return {
        ...rest,
        ...(sortedKeys.length ? { environmentKeys: sortedKeys } : {}),
      };
    },
  );
}

/**
 * Strip plaintext credential values and sealed ciphertexts from remote builder
 * settings before returning them in API responses, Fleet snapshots, or audit logs.
 */
export function redactRemoteBuilder(
  builder: PoolRemoteBuilder | null | undefined,
): PoolRemoteBuilder | undefined {
  if (!builder) return undefined;
  const keys = new Set<string>([
    ...(builder.credentialKeys ?? []),
    ...(builder.keepCredentialKeys ?? []),
    ...Object.keys(builder.credentials ?? {}),
  ]);
  const sortedKeys = [...keys].sort();
  if (!builder.dockerHost && !builder.buildkitHost && sortedKeys.length === 0) {
    return undefined;
  }
  return {
    ...(builder.dockerHost ? { dockerHost: builder.dockerHost } : {}),
    ...(builder.buildkitHost ? { buildkitHost: builder.buildkitHost } : {}),
    credentialsConfigured: sortedKeys.length > 0,
    ...(sortedKeys.length ? { credentialKeys: sortedKeys } : {}),
  };
}

export function isRemoteBuilderEmpty(
  builder: PoolRemoteBuilder | null | undefined,
): boolean {
  if (!builder) return true;
  return (
    builder.dockerHost === undefined &&
    builder.buildkitHost === undefined &&
    (!builder.credentials || Object.keys(builder.credentials).length === 0) &&
    (!builder.keepCredentialKeys || builder.keepCredentialKeys.length === 0) &&
    (!builder.credentialKeys || builder.credentialKeys.length === 0) &&
    !builder.sealedCredentials
  );
}

const maxRemoteBuilderEndpointLength = 512;
const maxRemoteBuilderCredentialValueLength = 65_536;
const remoteBuilderDisallowedChars = /[\s\x00-\x1f\x7f`$"';|&<>()\\]/;
const remoteBuilderSchemePattern = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/;
const dnsLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const ipv4Pattern =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const ipv6BodyPattern = /^[0-9a-fA-F:]+$/;
const sshUsernamePattern = /^[A-Za-z0-9._-]{1,64}$/;
const allowedRemoteBuilderSchemes = new Set(["tcp", "tls", "ssh"]);

function isValidRemoteBuilderHost(host: string): boolean {
  if (!host || host.length > 253) return false;
  if (host.startsWith("[") && host.endsWith("]")) {
    const inner = host.slice(1, -1);
    return (
      inner.length >= 2 && inner.includes(":") && ipv6BodyPattern.test(inner)
    );
  }
  if (ipv4Pattern.test(host)) return true;
  const labels = host.split(".");
  if (labels.some((label) => !dnsLabelPattern.test(label))) return false;
  // Reject all-numeric last label (invalid DNS TLD / malformed IPv4 like 1.2.3.999).
  const last = labels[labels.length - 1]!;
  return !/^\d+$/.test(last);
}

function parseRemoteHostPort(
  hostPort: string,
  requirePort: boolean,
): { host: string; port?: number } | null {
  if (!hostPort) return null;
  let host: string;
  let portText: string | undefined;
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close < 0) return null;
    host = hostPort.slice(0, close + 1);
    const rest = hostPort.slice(close + 1);
    if (rest === "") {
      portText = undefined;
    } else if (rest.startsWith(":")) {
      portText = rest.slice(1);
    } else {
      return null;
    }
  } else {
    const firstColon = hostPort.indexOf(":");
    const lastColon = hostPort.lastIndexOf(":");
    if (firstColon !== lastColon) return null;
    if (firstColon >= 0) {
      host = hostPort.slice(0, firstColon);
      portText = hostPort.slice(firstColon + 1);
    } else {
      host = hostPort;
    }
  }
  if (!isValidRemoteBuilderHost(host)) return null;
  if (portText === undefined) {
    return requirePort ? null : { host };
  }
  if (!/^\d{1,5}$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return null;
  return { host, port };
}

function validateRemoteBuilderEndpoint(
  value: unknown,
  kind: "dockerHost" | "buildkitHost",
): PodLayoutIssue | null {
  const field = `remoteBuilder.${kind}`;
  const label = kind === "dockerHost" ? "DOCKER_HOST" : "BUILDKIT_HOST";
  if (typeof value !== "string" || value.trim().length === 0) {
    return {
      field,
      code: "invalid-remote-builder",
      message: `Enter a non-empty ${label} endpoint or omit it.`,
    };
  }
  if (
    value.length > maxRemoteBuilderEndpointLength ||
    remoteBuilderDisallowedChars.test(value)
  ) {
    return {
      field,
      code: "invalid-remote-builder",
      message: `${label} cannot contain spaces, control characters, or shell punctuation.`,
    };
  }
  const match = remoteBuilderSchemePattern.exec(value);
  if (!match) {
    return {
      field,
      code: "invalid-remote-builder",
      message: `${label} must be a valid remote endpoint URL (for example ${kind === "dockerHost" ? "tcp://builder.internal:2376" : "tls://buildkit.internal:1234"}).`,
    };
  }
  const scheme = match[1]!;
  const rest = match[2]!;
  if (!allowedRemoteBuilderSchemes.has(scheme)) {
    return {
      field,
      code: "invalid-remote-builder",
      message: `${label} must use tcp://, tls://, or ssh://.`,
    };
  }
  if (rest.includes("#")) {
    return {
      field,
      code: "invalid-remote-builder",
      message: `${label} cannot include a URL fragment.`,
    };
  }

  const slashIdx = rest.indexOf("/");
  const queryIdx = rest.indexOf("?");
  if (slashIdx >= 0 && (queryIdx < 0 || slashIdx < queryIdx)) {
    return {
      field,
      code: "invalid-remote-builder",
      message: `${label} cannot include a path after the host.`,
    };
  }
  const authority = queryIdx >= 0 ? rest.slice(0, queryIdx) : rest;
  const query = queryIdx >= 0 ? rest.slice(queryIdx + 1) : undefined;

  if (query !== undefined) {
    return {
      field,
      code: "invalid-remote-builder",
      message: `${label} cannot include query parameters for ${scheme}:// endpoints.`,
    };
  }

  if (scheme === "tcp" || scheme === "tls") {
    if (authority.includes("@")) {
      return {
        field,
        code: "invalid-remote-builder",
        message: `${label} must not embed credentials in the endpoint URL. Store credentials separately.`,
      };
    }
    if (!parseRemoteHostPort(authority, true)) {
      return {
        field,
        code: "invalid-remote-builder",
        message: `${label} must include a valid host and port (for example ${scheme}://builder.internal:${scheme === "tls" ? "1234" : "2376"}).`,
      };
    }
    return null;
  }

  // ssh://[user@]host[:port] — allow optional SSH login username, never passwords or ":".
  let hostPort = authority;
  if (authority.includes("@")) {
    const firstAt = authority.indexOf("@");
    const lastAt = authority.lastIndexOf("@");
    if (firstAt !== lastAt) {
      return {
        field,
        code: "invalid-remote-builder",
        message: `${label} must not embed credentials in the endpoint URL. Store credentials separately.`,
      };
    }
    const userinfo = authority.slice(0, firstAt);
    hostPort = authority.slice(firstAt + 1);
    if (!userinfo || userinfo.includes(":")) {
      return {
        field,
        code: "invalid-remote-builder",
        message: `${label} must not embed credentials in the endpoint URL. Store credentials separately.`,
      };
    }
    if (!sshUsernamePattern.test(userinfo)) {
      return {
        field,
        code: "invalid-remote-builder",
        message: `${label} has an invalid SSH username.`,
      };
    }
  }
  if (!parseRemoteHostPort(hostPort, false)) {
    return {
      field,
      code: "invalid-remote-builder",
      message: `${label} must include a valid host and optional port (for example ssh://builder@builder.internal:22).`,
    };
  }
  return null;
}

/**
 * Validate a pool's optional remote image builder endpoints and credential keys.
 * Rejects malformed URLs, control characters, shell metacharacters, embedded
 * credentials in URLs, and disallowed/reserved environment variable names.
 */
export function validateRemoteBuilder(
  builder: PoolRemoteBuilder | null | undefined,
): PodLayoutIssue[] {
  if (builder === null || builder === undefined) return [];
  if (typeof builder !== "object" || Array.isArray(builder)) {
    return [
      {
        field: "remoteBuilder",
        code: "invalid-remote-builder",
        message: "Remote image builder settings must be an object.",
      },
    ];
  }
  const issues: PodLayoutIssue[] = [];
  if (builder.dockerHost !== undefined) {
    const issue = validateRemoteBuilderEndpoint(
      builder.dockerHost,
      "dockerHost",
    );
    if (issue) issues.push(issue);
  }
  if (builder.buildkitHost !== undefined) {
    const issue = validateRemoteBuilderEndpoint(
      builder.buildkitHost,
      "buildkitHost",
    );
    if (issue) issues.push(issue);
  }
  let hasCredentials = Boolean(builder.sealedCredentials);
  if (builder.credentials !== undefined) {
    if (
      typeof builder.credentials !== "object" ||
      builder.credentials === null ||
      Array.isArray(builder.credentials)
    ) {
      issues.push({
        field: "remoteBuilder.credentials",
        code: "invalid-remote-builder",
        message:
          "Builder credentials must be a map of variable names to string values.",
      });
    } else {
      const entries = Object.entries(builder.credentials);
      if (entries.length > 0) hasCredentials = true;
      for (const [key, value] of entries) {
        if (!isAllowedRemoteBuilderCredentialKey(key)) {
          issues.push({
            field: "remoteBuilder.credentials",
            code: "invalid-remote-builder",
            message: `Credential variable "${key}" isn't allowed for a remote image builder.`,
          });
          break;
        }
        if (
          typeof value !== "string" ||
          value.length === 0 ||
          value.includes("\0") ||
          value.length > maxRemoteBuilderCredentialValueLength
        ) {
          issues.push({
            field: "remoteBuilder.credentials",
            code: "invalid-remote-builder",
            message: `Credential "${key}" must be a non-empty value without null bytes.`,
          });
          break;
        }
      }
    }
  }
  for (const keyListField of [
    "credentialKeys",
    "keepCredentialKeys",
  ] as const) {
    const list = builder[keyListField];
    if (list === undefined) continue;
    if (
      !Array.isArray(list) ||
      list.some(
        (key) =>
          typeof key !== "string" || !isAllowedRemoteBuilderCredentialKey(key),
      )
    ) {
      issues.push({
        field: `remoteBuilder.${keyListField}`,
        code: "invalid-remote-builder",
        message:
          "Remote image builder credential list includes a disallowed variable name.",
      });
    } else if (list.length > 0) {
      hasCredentials = true;
    }
  }
  if (
    hasCredentials &&
    builder.dockerHost === undefined &&
    builder.buildkitHost === undefined
  ) {
    issues.push({
      field: "remoteBuilder.buildkitHost",
      code: "invalid-remote-builder",
      message:
        "Set a DOCKER_HOST or BUILDKIT_HOST endpoint when saving builder credentials.",
    });
  }
  return issues;
}

const containerNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const volumeNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const registryIdPattern = /^(?:[0-9]{1,20}|dockerhub|github)$/;
const imagePartPattern = /^[a-z0-9]+(?:[./_-]{1,2}[a-z0-9]+)*$/;
const imageTagPattern = /^[a-zA-Z0-9]+(?:[._-]{1,2}[a-zA-Z0-9]+)*$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const envNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const mountPathPattern = /^\/[^\0]*$/;
function validMountPath(path: unknown): path is string {
  if (
    typeof path !== "string" ||
    path.length < 2 ||
    path.length > 256 ||
    !mountPathPattern.test(path)
  )
    return false;
  return !path.split("/").some((segment) => segment === "..");
}

function formatCoresForMessage(cpuMillis: number): string {
  const cores = Math.round((cpuMillis / 1_000) * 1_000) / 1_000;
  return `${cores} ${cores === 1 ? "core" : "cores"}`;
}

/**
 * Validate a runner container's limits against the active per-pod maximum.
 * Never skips validation for previously saved values (no grandfather bypass).
 */
export function invalidRunnerLimit(
  limits: RunnerResourceLimits,
  ceiling: PodResourceCeiling,
): keyof RunnerResourceLimits | undefined {
  const { cpuMillis, memoryMiB } = limits;
  if (
    cpuMillis !== undefined &&
    (!Number.isSafeInteger(cpuMillis) ||
      cpuMillis < 1 ||
      cpuMillis > ceiling.cpuMillis)
  ) {
    return "cpuMillis";
  }
  if (
    memoryMiB !== undefined &&
    (!Number.isSafeInteger(memoryMiB) ||
      memoryMiB < 1 ||
      memoryMiB > Math.floor(ceiling.memoryBytes / bytesPerMiB))
  ) {
    return "memoryMiB";
  }
}

/**
 * Parse stored `runner_resources_json` while stripping any legacy multi-agent
 * spawn fields so existing pool rows remain readable after enforcing one agent
 * per container.
 */
export function parseStoredRunnerResources(raw: string): PoolRunnerResources {
  const parsed = JSON.parse(raw) as {
    limits?: Record<string, unknown>;
    overrides?: Array<Record<string, unknown>>;
    maxRunnersPerPod?: unknown;
  };
  const pickLimits = (
    source: Record<string, unknown> | undefined,
  ): RunnerResourceLimits => {
    const out: RunnerResourceLimits = {};
    if (typeof source?.cpuMillis === "number") out.cpuMillis = source.cpuMillis;
    if (typeof source?.memoryMiB === "number") out.memoryMiB = source.memoryMiB;
    return out;
  };
  const overrides: RunnerResourceOverride[] = Array.isArray(parsed?.overrides)
    ? parsed.overrides
        .filter(
          (entry): entry is Record<string, unknown> & { slot: number } =>
            typeof entry === "object" &&
            entry !== null &&
            typeof entry.slot === "number",
        )
        .map((entry) => ({ slot: entry.slot, ...pickLimits(entry) }))
    : [];
  const maxRunnersPerPod =
    typeof parsed?.maxRunnersPerPod === "number" &&
    Number.isSafeInteger(parsed.maxRunnersPerPod) &&
    parsed.maxRunnersPerPod >= 1 &&
    parsed.maxRunnersPerPod <= maxRunnerSlot
      ? parsed.maxRunnersPerPod
      : undefined;
  return {
    limits: pickLimits(parsed?.limits),
    overrides,
    ...(maxRunnersPerPod !== undefined ? { maxRunnersPerPod } : {}),
  };
}

export function resolveRunnerLimits(
  resources: PoolRunnerResources | undefined,
  slot: number,
): RunnerResourceLimits {
  const override = resources?.overrides.find((entry) => entry.slot === slot);
  const cpuMillis = override?.cpuMillis ?? resources?.limits.cpuMillis;
  const memoryMiB = override?.memoryMiB ?? resources?.limits.memoryMiB;
  return {
    ...(cpuMillis === undefined ? {} : { cpuMillis }),
    ...(memoryMiB === undefined ? {} : { memoryMiB }),
  };
}

export function estimatePersistentVolumeMonthlyUsd(
  volumes: readonly PoolVolume[] | undefined,
): number {
  if (!volumes?.length) return 0;
  const totalGb = volumes.reduce(
    (sum, volume) =>
      sum +
      (Number.isFinite(volume.sizeGb) && volume.sizeGb > 0 ? volume.sizeGb : 0),
    0,
  );
  return Math.round(totalGb * persistentVolumeUsdPerGbMonth * 100) / 100;
}

export function estimatePersistentVolumeMonthlyMicrodollars(
  volumes: readonly PoolVolume[] | undefined,
): number {
  if (!volumes?.length) return 0;
  return volumes.reduce(
    (sum, volume) =>
      sum +
      (Number.isSafeInteger(volume.sizeGb) && volume.sizeGb > 0
        ? volume.sizeGb * persistentVolumeMicrodollarsPerGbMonth
        : 0),
    0,
  );
}

export interface PodLayoutIssue {
  field: string;
  code: string;
  message: string;
}

export interface PodLayoutInput {
  runnerLimits?: RunnerResourceLimits;
  runnerEphemeralGiB?: number;
  extraContainers?: readonly PoolExtraContainer[];
  volumes?: readonly PoolVolume[];
}

/**
 * Validate a single pod's layout (runner + extraContainers + volumes) against
 * the active per-pod hard maximum. Used by pool create/configuration routes,
 * the engine before createRunnerApp, Fleet health flags, and preset CI tests.
 */
export function validatePodLayout(
  layout: PodLayoutInput,
  ceiling: PodResourceCeiling = defaultPodResourceCeiling,
): PodLayoutIssue[] {
  const issues: PodLayoutIssue[] = [];
  const maxCpuMillis = ceiling.cpuMillis;
  const maxMemoryMiB = Math.floor(ceiling.memoryBytes / bytesPerMiB);
  const runnerLimits = layout.runnerLimits ?? {};
  const extraContainers = layout.extraContainers ?? [];
  const volumes = layout.volumes ?? [];

  if (runnerLimits.cpuMillis !== undefined) {
    if (
      !Number.isSafeInteger(runnerLimits.cpuMillis) ||
      runnerLimits.cpuMillis < 1
    ) {
      issues.push({
        field: "runnerResources.limits.cpuMillis",
        code: "invalid-runner-cpu",
        message: `Enter runner maximum CPU in increments of 0.001 cores, up to ${formatCoresForMessage(maxCpuMillis)}.`,
      });
    } else if (runnerLimits.cpuMillis > maxCpuMillis) {
      issues.push({
        field: "runnerResources.limits.cpuMillis",
        code: "runner-cpu-exceeds-maximum",
        message: `Runner CPU (${formatCoresForMessage(runnerLimits.cpuMillis)}) is above Bunny's maximum (${formatCoresForMessage(maxCpuMillis)}).`,
      });
    }
  }

  if (runnerLimits.memoryMiB !== undefined) {
    if (
      !Number.isSafeInteger(runnerLimits.memoryMiB) ||
      runnerLimits.memoryMiB < 1
    ) {
      issues.push({
        field: "runnerResources.limits.memoryMiB",
        code: "invalid-runner-memory",
        message: `Enter runner maximum memory as whole MB, up to ${maxMemoryMiB} MB.`,
      });
    } else if (runnerLimits.memoryMiB > maxMemoryMiB) {
      issues.push({
        field: "runnerResources.limits.memoryMiB",
        code: "runner-memory-exceeds-maximum",
        message: `Runner memory (${formatMemoryMiB(runnerLimits.memoryMiB)}) is above Bunny's maximum (${formatMemoryMiB(maxMemoryMiB)}).`,
      });
    }
  }

  if (
    layout.runnerEphemeralGiB !== undefined &&
    (!Number.isFinite(layout.runnerEphemeralGiB) ||
      layout.runnerEphemeralGiB <= 0 ||
      layout.runnerEphemeralGiB > ephemeralStorageLimitGiB)
  ) {
    issues.push({
      field: "runnerResources.limits.ephemeralGiB",
      code: "ephemeral-disk-exceeds-maximum",
      message: `Runner temporary disk (${layout.runnerEphemeralGiB} GB) is above Bunny's fixed ${ephemeralStorageLimitGiB} GB limit.`,
    });
  }

  // Validate volumes (hard limit: at most 2 volumes per app, 1..100 GB each).
  const volumeNames = new Set<string>();
  const runnerMountPaths = new Set<string>();
  if (volumes.length > maxPersistentVolumesPerApp) {
    issues.push({
      field: "volumes",
      code: "too-many-volumes",
      message: `At most ${maxPersistentVolumesPerApp} persistent volumes are allowed per app (got ${volumes.length}).`,
    });
  }
  volumes.forEach((volume, index) => {
    const prefix = `volumes[${index}]`;
    if (
      typeof volume.name !== "string" ||
      !volumeNamePattern.test(volume.name) ||
      volumeNames.has(volume.name)
    ) {
      issues.push({
        field: `${prefix}.name`,
        code: "invalid-volume-name",
        message: `Volume ${index + 1} needs a unique lowercase name (letters, digits and hyphens).`,
      });
    } else {
      volumeNames.add(volume.name);
    }
    if (
      !Number.isSafeInteger(volume.sizeGb) ||
      volume.sizeGb < minPersistentVolumeSizeGb ||
      volume.sizeGb > maxPersistentVolumeSizeGb
    ) {
      issues.push({
        field: `${prefix}.sizeGb`,
        code: "invalid-volume-size",
        message: `Volume "${volume.name || index + 1}" size must be a whole number from ${minPersistentVolumeSizeGb} to ${maxPersistentVolumeSizeGb} GB.`,
      });
    }
    if (volume.runnerMountPath !== undefined && volume.runnerMountPath !== "") {
      if (
        !validMountPath(volume.runnerMountPath) ||
        runnerMountPaths.has(volume.runnerMountPath)
      ) {
        issues.push({
          field: `${prefix}.runnerMountPath`,
          code: "invalid-volume-mount",
          message: `Volume "${volume.name || index + 1}" mount path must be a unique absolute path without "..".`,
        });
      } else {
        runnerMountPaths.add(volume.runnerMountPath);
      }
    }
  });

  // Validate extra containers.
  if (extraContainers.length > maxExtraContainersPerApp) {
    issues.push({
      field: "extraContainers",
      code: "too-many-extra-containers",
      message: `At most ${maxExtraContainersPerApp} extra services are allowed per runner.`,
    });
  }

  const containerNames = new Set<string>(["runner"]);
  let extraCpuMillis = 0;
  let extraMemoryMiB = 0;

  extraContainers.forEach((container, index) => {
    const prefix = `extraContainers[${index}]`;
    if (
      typeof container.name !== "string" ||
      !containerNamePattern.test(container.name) ||
      containerNames.has(container.name)
    ) {
      issues.push({
        field: `${prefix}.name`,
        code: "invalid-container-name",
        message:
          container.name === "runner"
            ? `Extra service ${index + 1} cannot reuse the reserved name "runner".`
            : `Extra service ${index + 1} needs a unique lowercase name (letters, digits and hyphens).`,
      });
    } else {
      containerNames.add(container.name);
    }

    if (
      typeof container.registryId !== "string" ||
      !registryIdPattern.test(container.registryId)
    ) {
      issues.push({
        field: `${prefix}.registryId`,
        code: "invalid-container-registry",
        message: `Extra service "${container.name || index + 1}" needs a valid Bunny registry ID, "dockerhub", or "github".`,
      });
    }

    const image = container.image;
    if (
      !image ||
      typeof image.namespace !== "string" ||
      image.namespace.length > 100 ||
      !imagePartPattern.test(image.namespace)
    ) {
      issues.push({
        field: `${prefix}.image.namespace`,
        code: "invalid-container-image",
        message: `Extra service "${container.name || index + 1}" needs a valid image owner.`,
      });
    }
    if (
      !image ||
      typeof image.name !== "string" ||
      image.name.length > 100 ||
      !imagePartPattern.test(image.name)
    ) {
      issues.push({
        field: `${prefix}.image.name`,
        code: "invalid-container-image",
        message: `Extra service "${container.name || index + 1}" needs a valid image name.`,
      });
    }
    if (
      !image ||
      typeof image.tag !== "string" ||
      image.tag.length > 128 ||
      !imageTagPattern.test(image.tag)
    ) {
      issues.push({
        field: `${prefix}.image.tag`,
        code: "invalid-container-image",
        message: `Extra service "${container.name || index + 1}" needs a valid image version name.`,
      });
    }
    if (
      !image ||
      typeof image.digest !== "string" ||
      !digestPattern.test(image.digest)
    ) {
      issues.push({
        field: `${prefix}.image.digest`,
        code: "invalid-container-digest",
        message: `Extra service "${container.name || index + 1}" needs an exact Linux AMD64 image version (sha256:…).`,
      });
    }

    if (container.environment !== undefined) {
      if (
        typeof container.environment !== "object" ||
        container.environment === null ||
        Array.isArray(container.environment)
      ) {
        issues.push({
          field: `${prefix}.environment`,
          code: "invalid-container-env",
          message: `Extra service "${container.name || index + 1}" environment must be a list of key-value pairs.`,
        });
      } else {
        for (const [key, value] of Object.entries(container.environment)) {
          if (
            !envNamePattern.test(key) ||
            typeof value !== "string" ||
            value.includes("\0")
          ) {
            issues.push({
              field: `${prefix}.environment`,
              code: "invalid-container-env",
              message: `Extra service "${container.name || index + 1}" has an invalid environment variable "${key}".`,
            });
            break;
          }
          if (
            (key === "BUILDKITE_AGENT_SPAWN" &&
              value !== "" &&
              value !== "1") ||
            ((key === "BUILDKITE_AGENT_SPAWN_PER_CPU" ||
              key === "BUILDKITE_AGENT_SPAWN_WITH_PRIORITY") &&
              value !== "")
          ) {
            issues.push({
              field: `${prefix}.environment`,
              code: "invalid-container-spawn",
              message: `Extra service "${container.name || index + 1}" cannot run multiple Buildkite agents per service (each service runs at most one agent).`,
            });
            break;
          }
        }
      }
    }

    for (const keyListField of [
      "environmentKeys",
      "keepEnvironmentKeys",
    ] as const) {
      const list = container[keyListField];
      if (list === undefined) continue;
      if (
        !Array.isArray(list) ||
        list.some((key) => typeof key !== "string" || !envNamePattern.test(key))
      ) {
        issues.push({
          field: `${prefix}.${keyListField}`,
          code: "invalid-container-env",
          message: `Extra service "${container.name || index + 1}" has an invalid environment variable name.`,
        });
      }
    }

    if (
      !Number.isSafeInteger(container.cpuMillis) ||
      container.cpuMillis < 1 ||
      container.cpuMillis > maxCpuMillis
    ) {
      issues.push({
        field: `${prefix}.cpuMillis`,
        code: "invalid-container-cpu",
        message: `Extra service "${container.name || index + 1}" CPU must be between 0.001 and ${formatCoresForMessage(maxCpuMillis)}.`,
      });
    } else {
      extraCpuMillis += container.cpuMillis;
    }

    if (
      !Number.isSafeInteger(container.memoryMiB) ||
      container.memoryMiB < 1 ||
      container.memoryMiB > maxMemoryMiB
    ) {
      issues.push({
        field: `${prefix}.memoryMiB`,
        code: "invalid-container-memory",
        message: `Extra service "${container.name || index + 1}" memory must be a whole number from 1 to ${maxMemoryMiB} MB.`,
      });
    } else {
      extraMemoryMiB += container.memoryMiB;
    }

    if (container.readinessProbe !== undefined) {
      const probe = container.readinessProbe;
      const validType = probe.type === "tcp" || probe.type === "http";
      const validPort =
        Number.isSafeInteger(probe.port) &&
        probe.port >= 1 &&
        probe.port <= 65_535;
      const validPath =
        probe.type !== "http" ||
        probe.path === undefined ||
        (typeof probe.path === "string" &&
          probe.path.startsWith("/") &&
          probe.path.length <= 256 &&
          !probe.path.includes("\0"));
      const validTimings = [
        probe.initialDelaySeconds,
        probe.periodSeconds,
        probe.timeoutSeconds,
        probe.failureThreshold,
      ].every(
        (value) =>
          value === undefined ||
          (Number.isSafeInteger(value) && value >= 1 && value <= 3_600),
      );
      if (!validType || !validPort || !validPath || !validTimings) {
        issues.push({
          field: `${prefix}.readinessProbe`,
          code: "invalid-readiness-probe",
          message: `Extra service "${container.name || index + 1}" has an invalid readiness check configuration.`,
        });
      }
    }

    if (container.volumeMounts !== undefined) {
      const seenPaths = new Set<string>();
      for (const mount of container.volumeMounts) {
        if (
          !volumeNames.has(mount.volumeName) ||
          !validMountPath(mount.mountPath) ||
          seenPaths.has(mount.mountPath)
        ) {
          issues.push({
            field: `${prefix}.volumeMounts`,
            code: "invalid-volume-mount",
            message: `Extra service "${container.name || index + 1}" mount "${mount.mountPath}" must reference a configured volume with a unique absolute path.`,
          });
          break;
        }
        seenPaths.add(mount.mountPath);
      }
    }
  });

  // Validate summed CPU and memory across runner + all extra containers.
  if (extraContainers.length > 0) {
    if (
      runnerLimits.cpuMillis !== undefined &&
      Number.isSafeInteger(runnerLimits.cpuMillis) &&
      runnerLimits.cpuMillis >= 1
    ) {
      const totalCpuMillis = runnerLimits.cpuMillis + extraCpuMillis;
      if (totalCpuMillis > maxCpuMillis) {
        issues.push({
          field: "extraContainers",
          code: "pod-cpu-exceeds-maximum",
          message: `Total CPU (${formatCoresForMessage(totalCpuMillis)} across runner and extra services) is above Bunny's maximum (${formatCoresForMessage(maxCpuMillis)}).`,
        });
      }
    } else if (extraCpuMillis >= maxCpuMillis) {
      issues.push({
        field: "extraContainers",
        code: "pod-cpu-exceeds-maximum",
        message: `Extra services use ${formatCoresForMessage(extraCpuMillis)}, leaving no CPU room within Bunny's maximum (${formatCoresForMessage(maxCpuMillis)}).`,
      });
    }

    if (
      runnerLimits.memoryMiB !== undefined &&
      Number.isSafeInteger(runnerLimits.memoryMiB) &&
      runnerLimits.memoryMiB >= 1
    ) {
      const totalMemoryMiB = runnerLimits.memoryMiB + extraMemoryMiB;
      if (totalMemoryMiB > maxMemoryMiB) {
        issues.push({
          field: "extraContainers",
          code: "pod-memory-exceeds-maximum",
          message: `Total memory (${formatMemoryMiB(totalMemoryMiB)} across runner and extra services) is above Bunny's maximum (${formatMemoryMiB(maxMemoryMiB)}).`,
        });
      }
    } else if (extraMemoryMiB >= maxMemoryMiB) {
      issues.push({
        field: "extraContainers",
        code: "pod-memory-exceeds-maximum",
        message: `Extra services use ${formatMemoryMiB(extraMemoryMiB)}, leaving no memory room within Bunny's maximum (${formatMemoryMiB(maxMemoryMiB)}).`,
      });
    }
  }

  return issues;
}

/**
 * Validate an entire pool configuration (pool default limits, every slot override,
 * extra containers, and persistent volumes) against the active per-pod maximum.
 */
export function validatePoolResources(
  input: {
    runnerResources?: PoolRunnerResources;
    extraContainers?: readonly PoolExtraContainer[];
    volumes?: readonly PoolVolume[];
  },
  ceiling: PodResourceCeiling = defaultPodResourceCeiling,
): PodLayoutIssue[] {
  const issues = validatePodLayout(
    {
      ...(input.runnerResources?.limits !== undefined
        ? { runnerLimits: input.runnerResources.limits }
        : {}),
      ...(input.extraContainers !== undefined
        ? { extraContainers: input.extraContainers }
        : {}),
      ...(input.volumes !== undefined ? { volumes: input.volumes } : {}),
    },
    ceiling,
  );

  const maxRunnersPerPod = input.runnerResources?.maxRunnersPerPod;
  if (
    maxRunnersPerPod !== undefined &&
    (!Number.isSafeInteger(maxRunnersPerPod) ||
      maxRunnersPerPod < 1 ||
      maxRunnersPerPod > maxRunnerSlot)
  ) {
    issues.push({
      field: "runnerResources.maxRunnersPerPod",
      code: "invalid-max-runners-per-pod",
      message: `Enter max runners per group as a whole number from 1 to ${maxRunnerSlot}.`,
    });
  }

  for (const override of input.runnerResources?.overrides ?? []) {
    const resolved = resolveRunnerLimits(input.runnerResources, override.slot);
    const overrideIssues = validatePodLayout(
      {
        runnerLimits: resolved,
        ...(input.extraContainers !== undefined
          ? { extraContainers: input.extraContainers }
          : {}),
        volumes: [],
      },
      ceiling,
    );
    for (const issue of overrideIssues) {
      if (
        issue.field.startsWith("extraContainers") &&
        issues.some(
          (existing) =>
            existing.code === issue.code && existing.message === issue.message,
        )
      ) {
        continue;
      }
      if (
        issue.field === "runnerResources.limits.cpuMillis" ||
        issue.field === "runnerResources.limits.memoryMiB" ||
        issue.code === "pod-cpu-exceeds-maximum" ||
        issue.code === "pod-memory-exceeds-maximum"
      ) {
        issues.push({
          field: issue.field.includes("memory")
            ? "runnerResources.overrides.memoryMiB"
            : "runnerResources.overrides.cpuMillis",
          code: issue.code,
          message: `Slot ${override.slot}: ${issue.message}`,
        });
      }
    }
  }

  return issues;
}

export interface PodHeadroomSummary {
  maxCpuMillis: number;
  maxMemoryMiB: number;
  runnerCpuMillis: number;
  runnerMemoryMiB: number;
  extraCpuMillis: number;
  extraMemoryMiB: number;
  totalCpuMillis: number;
  totalMemoryMiB: number;
  remainingCpuMillis: number;
  remainingMemoryMiB: number;
  containerCount: number;
  ephemeralPerContainerGiB: number;
  volumeCount: number;
  maxVolumes: number;
  totalVolumeGb: number;
  volumeMonthlyUsd: number;
  overLimit: boolean;
  issues: PodLayoutIssue[];
}

export function computePodHeadroom(
  layout: PodLayoutInput,
  ceiling: PodResourceCeiling = defaultPodResourceCeiling,
): PodHeadroomSummary {
  const maxCpuMillis = ceiling.cpuMillis;
  const maxMemoryMiB = Math.floor(ceiling.memoryBytes / bytesPerMiB);
  const extraContainers = layout.extraContainers ?? [];
  const volumes = layout.volumes ?? [];
  const extraCpuMillis = extraContainers.reduce(
    (sum, entry) =>
      sum +
      (Number.isFinite(entry.cpuMillis) && entry.cpuMillis > 0
        ? entry.cpuMillis
        : 0),
    0,
  );
  const extraMemoryMiB = extraContainers.reduce(
    (sum, entry) =>
      sum +
      (Number.isFinite(entry.memoryMiB) && entry.memoryMiB > 0
        ? entry.memoryMiB
        : 0),
    0,
  );
  const runnerCpuMillis =
    layout.runnerLimits?.cpuMillis ??
    Math.max(0, maxCpuMillis - extraCpuMillis);
  const runnerMemoryMiB =
    layout.runnerLimits?.memoryMiB ??
    Math.max(0, maxMemoryMiB - extraMemoryMiB);
  const totalCpuMillis = runnerCpuMillis + extraCpuMillis;
  const totalMemoryMiB = runnerMemoryMiB + extraMemoryMiB;
  const remainingCpuMillis = maxCpuMillis - totalCpuMillis;
  const remainingMemoryMiB = maxMemoryMiB - totalMemoryMiB;
  const totalVolumeGb = volumes.reduce(
    (sum, entry) =>
      sum +
      (Number.isFinite(entry.sizeGb) && entry.sizeGb > 0 ? entry.sizeGb : 0),
    0,
  );
  const issues = validatePodLayout(layout, ceiling);

  return {
    maxCpuMillis,
    maxMemoryMiB,
    runnerCpuMillis,
    runnerMemoryMiB,
    extraCpuMillis,
    extraMemoryMiB,
    totalCpuMillis,
    totalMemoryMiB,
    remainingCpuMillis,
    remainingMemoryMiB,
    containerCount: 1 + extraContainers.length,
    ephemeralPerContainerGiB: ephemeralStorageLimitGiB,
    volumeCount: volumes.length,
    maxVolumes: maxPersistentVolumesPerApp,
    totalVolumeGb,
    volumeMonthlyUsd: estimatePersistentVolumeMonthlyUsd(volumes),
    overLimit:
      issues.length > 0 || remainingCpuMillis < 0 || remainingMemoryMiB < 0,
    issues,
  };
}

export interface PodPackingLimits {
  /** Maximum CPU cores per pod (e.g. 8 on standard accounts, 1 on trial). */
  maxPodCpuCores: number;
  /** Maximum memory per pod in MiB (e.g. 32768 on standard accounts, 4096 on trial). */
  maxPodMemoryMiB: number;
  /** Maximum replicas per app in a single region (e.g. 10 on Bunny Magic Containers). */
  maxReplicasPerAppPerRegion: number;
}

export interface RunnerPackingSidecar {
  name?: string;
  cpuMillis: number;
  memoryMiB: number;
}

export interface PodPackingHeadroom {
  cpuMillis?: number;
  memoryMiB?: number;
}

export interface RunnerPackingInput {
  /** GitHub and shared pools require an independent supervisor credential per app. */
  routingBackend?: RoutingBackendId;
  /** Requested maximum number of runners (>= 0; 0 yields an empty plan). */
  runnerCount: number;
  /** Optional preset ID from RUNNER_SIZE_PRESETS (alternative to explicit CPU/memory). */
  presetId?: RunnerPresetId;
  /** Per-runner CPU in millicores. */
  cpuMillis?: number;
  /** Per-runner CPU in cores (alternative to cpuMillis). */
  cpuCores?: number;
  /** Per-runner memory in MiB. */
  memoryMiB?: number;
  /** Optional sidecar containers sharing the pod's CPU and memory (each gets its own 10 GiB disk). */
  extraContainers?: readonly RunnerPackingSidecar[];
  /** Optional target region code (e.g. "DE", "LA"). */
  region?: string;
  /** Optional cap on runner containers packed per pod (>= 1). Defaults to full packing when omitted. */
  maxRunnersPerPod?: number;
  /**
   * Optional pod headroom (CPU/RAM reserved for pod overhead and RAM-backed `/tmp`).
   * When omitted, single-runner pods may use the full pod limit while multi-runner pods
   * reserve `defaultMultiRunnerHeadroomMiB` (2 GiB) of memory.
   */
  podHeadroom?: PodPackingHeadroom;
  /** Provider/config pod and replica limits (never hard-coded inside the algorithm). */
  limits?: PodPackingLimits;
}

export type RunnerPackingErrorCode =
  | "invalid-runner-count"
  | "invalid-runner-size"
  | "invalid-max-runners-per-pod"
  | "invalid-limits"
  | "invalid-headroom"
  | "invalid-sidecar"
  | "size-exceeds-pod-limit";

export interface RunnerPackingError {
  ok: false;
  code: RunnerPackingErrorCode;
  message: string;
  detail?: {
    requiredCpuMillis?: number;
    availableCpuMillis?: number;
    requiredMemoryMiB?: number;
    availableMemoryMiB?: number;
  };
}

export interface PlannedRunnerApp {
  /** 1-based app index within the plan. */
  index: number;
  /** "primary" for full-sized packed pods, "remainder" for the smaller tail app. */
  role: "primary" | "remainder";
  /** Number of Buildkite runner containers inside each pod of this app (1 agent per container). */
  containersPerPod: number;
  /** Number of extra sidecar containers inside each pod of this app. */
  sidecarContainersPerPod: number;
  /** Total containers inside each pod (`containersPerPod + sidecarContainersPerPod`). */
  totalContainersPerPod: number;
  /** Maximum pod replicas for this app in the target region (1..limits.maxReplicasPerAppPerRegion). */
  replicas: number;
  /** Maximum runners provided by this app (`containersPerPod * replicas`). */
  runners: number;
  /** Scaling step when adding or removing one pod replica of this app. */
  scaleStep: number;
  /** Total allocated CPU cores per pod (runners + sidecars). */
  podCpuCores: number;
  /** Total allocated memory per pod in MiB (runners + sidecars). */
  podMemoryMiB: number;
  /** Total maximum CPU cores across all replicas of this app. */
  totalCpuCores: number;
  /** Total maximum memory in MiB across all replicas of this app. */
  totalMemoryMiB: number;
  /** Fixed ephemeral disk per container in GiB (10 GiB on Bunny Magic Containers). */
  diskGiBPerContainer: number;
}

export interface RunnerPackingPlan {
  ok: true;
  region: string | null;
  requestedRunners: number;
  runnerCpuMillis: number;
  runnerMemoryMiB: number;
  sidecarCount: number;
  sidecarCpuMillis: number;
  sidecarMemoryMiB: number;
  /** Maximum runners that fit in one pod before applying `maxRunnersPerPod`. */
  maxFitPerPod: number;
  /** Effective cap on runners per pod after applying `maxRunnersPerPod` (when set). */
  effectiveMaxRunnersPerPod: number;
  /** Primary pod runner count (0 when requestedRunners === 0). */
  runnersPerPod: number;
  /** Remainder pod runner count (0 when requestedRunners divides evenly). */
  remainderRunners: number;
  /** Planned apps forming the pool's maximum layout. */
  apps: PlannedRunnerApp[];
  totalApps: number;
  totalPods: number;
  totalRunners: number;
  totalCpuCores: number;
  totalMemoryMiB: number;
  diskGiBPerContainer: number;
  headroomUsed: { cpuMillis: number; memoryMiB: number };
  limitsUsed: PodPackingLimits;
}

export type RunnerPackingResult = RunnerPackingPlan | RunnerPackingError;

export function podPackingLimitsFromCeiling(
  ceiling: PodResourceCeiling = defaultPodResourceCeiling,
  maxReplicasPerAppPerRegion = defaultMaxReplicasPerAppPerRegion,
): PodPackingLimits {
  return {
    maxPodCpuCores: ceiling.cpuMillis / 1_000,
    maxPodMemoryMiB: Math.floor(ceiling.memoryBytes / bytesPerMiB),
    maxReplicasPerAppPerRegion,
  };
}

function roundCpuCoresFromMillis(millis: number): number {
  return Math.round(millis) / 1_000;
}

/**
 * Plan the Bunny apps, runner containers per pod, and replicas per app for a
 * requested maximum runner count and per-runner size.
 *
 * Placement rules:
 * - One Buildkite agent per runner container (each gets its own 10 GiB disk).
 * - Runner containers and sidecars in one pod share the pod's CPU and memory
 *   minus configured headroom.
 * - Replicas copy the whole pod up to `limits.maxReplicasPerAppPerRegion`.
 * - Prefer fewest apps: pack identical full pods up to `effectiveMaxRunnersPerPod`,
 *   split full pods across apps at the replica limit, and add at most one smaller
 *   remainder app when `runnerCount % runnersPerPod > 0`.
 */
export function planRunnerPacking(
  input: RunnerPackingInput,
): RunnerPackingResult {
  const limits: PodPackingLimits =
    input.limits ?? podPackingLimitsFromCeiling();
  if (
    !Number.isFinite(limits.maxPodCpuCores) ||
    limits.maxPodCpuCores <= 0 ||
    !Number.isFinite(limits.maxPodMemoryMiB) ||
    limits.maxPodMemoryMiB < 1 ||
    !Number.isSafeInteger(limits.maxReplicasPerAppPerRegion) ||
    limits.maxReplicasPerAppPerRegion < 1
  ) {
    return {
      ok: false,
      code: "invalid-limits",
      message:
        "Per-unit CPU, memory, and replica limits must be positive numbers.",
    };
  }

  const maxPodCpuMillis = Math.floor(limits.maxPodCpuCores * 1_000);
  const maxPodMemoryMiB = Math.floor(limits.maxPodMemoryMiB);
  if (maxPodCpuMillis < 1 || maxPodMemoryMiB < 1) {
    return {
      ok: false,
      code: "invalid-limits",
      message: "Per-unit CPU and memory limits must be positive.",
    };
  }

  if (!Number.isSafeInteger(input.runnerCount) || input.runnerCount < 0) {
    return {
      ok: false,
      code: "invalid-runner-count",
      message: "Requested runner count must be a whole number of 0 or more.",
    };
  }

  if (
    input.maxRunnersPerPod !== undefined &&
    (!Number.isSafeInteger(input.maxRunnersPerPod) ||
      input.maxRunnersPerPod < 1)
  ) {
    return {
      ok: false,
      code: "invalid-max-runners-per-pod",
      message: "Max runners per group must be a whole number of at least 1.",
    };
  }

  const extraContainers = input.extraContainers ?? [];
  let sidecarCpuMillis = 0;
  let sidecarMemoryMiB = 0;
  for (const sidecar of extraContainers) {
    if (
      !Number.isFinite(sidecar.cpuMillis) ||
      sidecar.cpuMillis < 1 ||
      !Number.isFinite(sidecar.memoryMiB) ||
      sidecar.memoryMiB < 1
    ) {
      return {
        ok: false,
        code: "invalid-sidecar",
        message: `Extra service${sidecar.name ? ` "${sidecar.name}"` : ""} must have positive CPU and memory shares.`,
      };
    }
    sidecarCpuMillis += Math.round(sidecar.cpuMillis);
    sidecarMemoryMiB += Math.round(sidecar.memoryMiB);
  }

  let explicitHeadroom: { cpuMillis: number; memoryMiB: number } | null = null;
  if (input.podHeadroom !== undefined) {
    const cpu = input.podHeadroom.cpuMillis ?? 0;
    const mem = input.podHeadroom.memoryMiB ?? 0;
    if (!Number.isFinite(cpu) || cpu < 0 || !Number.isFinite(mem) || mem < 0) {
      return {
        ok: false,
        code: "invalid-headroom",
        message: "Reserved CPU and memory buffer must be 0 or greater.",
      };
    }
    explicitHeadroom = {
      cpuMillis: Math.round(cpu),
      memoryMiB: Math.round(mem),
    };
  }

  let preset: RunnerPresetDefinition | undefined;
  if (input.presetId !== undefined) {
    preset = RUNNER_SIZE_PRESETS.find((entry) => entry.id === input.presetId);
    if (!preset) {
      return {
        ok: false,
        code: "invalid-runner-size",
        message: `Unrecognized runner size preset "${String(input.presetId)}".`,
      };
    }
  }

  const hasExplicitCpu =
    input.cpuMillis !== undefined || input.cpuCores !== undefined;
  const hasExplicitMemory = input.memoryMiB !== undefined;

  let runnerMemoryMiB: number | undefined;
  if (input.memoryMiB !== undefined) {
    if (!Number.isFinite(input.memoryMiB) || input.memoryMiB < 1) {
      return {
        ok: false,
        code: "invalid-runner-size",
        message: "Runner memory must be a positive number.",
      };
    }
    runnerMemoryMiB = Math.round(input.memoryMiB);
  } else if (preset) {
    runnerMemoryMiB = preset.memoryMiB;
  }

  let runnerCpuMillis: number;
  if (input.cpuMillis !== undefined) {
    if (!Number.isFinite(input.cpuMillis) || input.cpuMillis < 1) {
      return {
        ok: false,
        code: "invalid-runner-size",
        message: "Runner CPU must be a positive number.",
      };
    }
    runnerCpuMillis = Math.round(input.cpuMillis);
  } else if (input.cpuCores !== undefined) {
    if (
      !Number.isFinite(input.cpuCores) ||
      input.cpuCores <= 0 ||
      Math.round(input.cpuCores * 1_000) < 1
    ) {
      return {
        ok: false,
        code: "invalid-runner-size",
        message: "Runner CPU must be a positive number.",
      };
    }
    runnerCpuMillis = Math.round(input.cpuCores * 1_000);
  } else if (preset) {
    runnerCpuMillis = preset.cpuMillis;
  } else if (hasExplicitMemory && runnerMemoryMiB !== undefined) {
    // Memory-only sizing: derive proportional CPU using the standard 4 GiB / vCPU ratio.
    const derivedCores = Math.max(
      0.25,
      Math.min(limits.maxPodCpuCores, runnerMemoryMiB / 4_096),
    );
    runnerCpuMillis = Math.max(1, Math.round(derivedCores * 1_000));
  } else {
    runnerCpuMillis = Math.max(
      1,
      maxPodCpuMillis - sidecarCpuMillis - (explicitHeadroom?.cpuMillis ?? 0),
    );
  }

  if (runnerMemoryMiB === undefined) {
    if (hasExplicitCpu) {
      // CPU-only sizing: derive proportional memory using the standard 4 GiB / vCPU ratio.
      runnerMemoryMiB = Math.max(
        1,
        Math.min(
          maxPodMemoryMiB,
          Math.round((runnerCpuMillis / 1_000) * 4_096),
        ),
      );
    } else {
      runnerMemoryMiB = Math.max(
        1,
        maxPodMemoryMiB - sidecarMemoryMiB - (explicitHeadroom?.memoryMiB ?? 0),
      );
    }
  }

  const supervised =
    input.routingBackend === "github" || input.routingBackend === "shared";
  const rawAvailCpuMillis = maxPodCpuMillis - sidecarCpuMillis;
  const rawAvailMemoryMiB = maxPodMemoryMiB - sidecarMemoryMiB;

  let maxFitPerPod: number;
  let headroomUsed: { cpuMillis: number; memoryMiB: number };

  if (explicitHeadroom !== null) {
    const availCpuMillis = rawAvailCpuMillis - explicitHeadroom.cpuMillis;
    const availMemoryMiB = rawAvailMemoryMiB - explicitHeadroom.memoryMiB;
    if (availCpuMillis < runnerCpuMillis || availMemoryMiB < runnerMemoryMiB) {
      const reqCpu =
        runnerCpuMillis + sidecarCpuMillis + explicitHeadroom.cpuMillis;
      const reqMem =
        runnerMemoryMiB + sidecarMemoryMiB + explicitHeadroom.memoryMiB;
      return {
        ok: false,
        code: "size-exceeds-pod-limit",
        message: `One runner${extraContainers.length ? " plus extra services" : ""} (${formatCores(reqCpu / 1_000)} / ${formatMemoryMiB(reqMem)}) exceeds the per-unit limit (${formatCores(maxPodCpuMillis / 1_000)} / ${formatMemoryMiB(maxPodMemoryMiB)}).`,
        detail: {
          requiredCpuMillis: runnerCpuMillis,
          availableCpuMillis: Math.max(0, availCpuMillis),
          requiredMemoryMiB: runnerMemoryMiB,
          availableMemoryMiB: Math.max(0, availMemoryMiB),
        },
      };
    }
    maxFitPerPod = Math.min(
      Math.floor(availCpuMillis / runnerCpuMillis),
      Math.floor(availMemoryMiB / runnerMemoryMiB),
    );
    headroomUsed = explicitHeadroom;
  } else {
    if (
      rawAvailCpuMillis < runnerCpuMillis ||
      rawAvailMemoryMiB < runnerMemoryMiB
    ) {
      const reqCpu = runnerCpuMillis + sidecarCpuMillis;
      const reqMem = runnerMemoryMiB + sidecarMemoryMiB;
      return {
        ok: false,
        code: "size-exceeds-pod-limit",
        message: `One runner${extraContainers.length ? " plus extra services" : ""} (${formatCores(reqCpu / 1_000)} / ${formatMemoryMiB(reqMem)}) exceeds the per-unit limit (${formatCores(maxPodCpuMillis / 1_000)} / ${formatMemoryMiB(maxPodMemoryMiB)}).`,
        detail: {
          requiredCpuMillis: runnerCpuMillis,
          availableCpuMillis: Math.max(0, rawAvailCpuMillis),
          requiredMemoryMiB: runnerMemoryMiB,
          availableMemoryMiB: Math.max(0, rawAvailMemoryMiB),
        },
      };
    }
    const rawFit = Math.min(
      Math.floor(rawAvailCpuMillis / runnerCpuMillis),
      Math.floor(rawAvailMemoryMiB / runnerMemoryMiB),
    );
    if (rawFit <= 1 || supervised) {
      maxFitPerPod = 1;
      headroomUsed = { cpuMillis: 0, memoryMiB: 0 };
    } else {
      const bufferMiB =
        maxPodMemoryMiB > defaultMultiRunnerHeadroomMiB
          ? defaultMultiRunnerHeadroomMiB
          : 0;
      const bufferedAvailMem = rawAvailMemoryMiB - bufferMiB;
      const bufferedFit =
        bufferedAvailMem >= runnerMemoryMiB
          ? Math.min(
              Math.floor(rawAvailCpuMillis / runnerCpuMillis),
              Math.floor(bufferedAvailMem / runnerMemoryMiB),
            )
          : 1;
      maxFitPerPod = Math.max(1, bufferedFit);
      headroomUsed =
        maxFitPerPod > 1
          ? { cpuMillis: 0, memoryMiB: bufferMiB }
          : { cpuMillis: 0, memoryMiB: 0 };
    }
  }

  const effectiveMaxRunnersPerPod = supervised
    ? 1
    : Math.min(maxFitPerPod, input.maxRunnersPerPod ?? maxFitPerPod);

  const region = input.region?.trim() ? input.region.trim() : null;
  const limitsUsed: PodPackingLimits = {
    maxPodCpuCores: roundCpuCoresFromMillis(maxPodCpuMillis),
    maxPodMemoryMiB,
    maxReplicasPerAppPerRegion: supervised
      ? 1
      : limits.maxReplicasPerAppPerRegion,
  };

  if (input.runnerCount === 0) {
    return {
      ok: true,
      region,
      requestedRunners: 0,
      runnerCpuMillis,
      runnerMemoryMiB,
      sidecarCount: extraContainers.length,
      sidecarCpuMillis,
      sidecarMemoryMiB,
      maxFitPerPod,
      effectiveMaxRunnersPerPod,
      runnersPerPod: 0,
      remainderRunners: 0,
      apps: [],
      totalApps: 0,
      totalPods: 0,
      totalRunners: 0,
      totalCpuCores: 0,
      totalMemoryMiB: 0,
      diskGiBPerContainer: ephemeralStorageLimitGiB,
      headroomUsed,
      limitsUsed,
    };
  }

  const runnersPerPod = Math.min(input.runnerCount, effectiveMaxRunnersPerPod);
  const fullPods = Math.floor(input.runnerCount / runnersPerPod);
  const remainderRunners = input.runnerCount % runnersPerPod;
  const apps: PlannedRunnerApp[] = [];

  const pushApp = (
    role: "primary" | "remainder",
    containersPerPod: number,
    replicas: number,
  ) => {
    const podCpuMillis = containersPerPod * runnerCpuMillis + sidecarCpuMillis;
    const podMemoryMiB = containersPerPod * runnerMemoryMiB + sidecarMemoryMiB;
    const runners = containersPerPod * replicas;
    apps.push({
      index: apps.length + 1,
      role,
      containersPerPod,
      sidecarContainersPerPod: extraContainers.length,
      totalContainersPerPod: containersPerPod + extraContainers.length,
      replicas,
      runners,
      scaleStep: containersPerPod,
      podCpuCores: roundCpuCoresFromMillis(podCpuMillis),
      podMemoryMiB,
      totalCpuCores: roundCpuCoresFromMillis(podCpuMillis * replicas),
      totalMemoryMiB: podMemoryMiB * replicas,
      diskGiBPerContainer: ephemeralStorageLimitGiB,
    });
  };

  let remainingFullPods = fullPods;
  while (remainingFullPods > 0) {
    const replicas = Math.min(
      remainingFullPods,
      limitsUsed.maxReplicasPerAppPerRegion,
    );
    pushApp("primary", runnersPerPod, replicas);
    remainingFullPods -= replicas;
  }

  if (remainderRunners > 0) {
    pushApp("remainder", remainderRunners, 1);
  }

  const totalPods = apps.reduce((sum, app) => sum + app.replicas, 0);
  const totalRunners = apps.reduce((sum, app) => sum + app.runners, 0);
  const totalCpuMillis = apps.reduce(
    (sum, app) => sum + Math.round(app.totalCpuCores * 1_000),
    0,
  );
  const totalMemoryMiB = apps.reduce((sum, app) => sum + app.totalMemoryMiB, 0);

  return {
    ok: true,
    region,
    requestedRunners: input.runnerCount,
    runnerCpuMillis,
    runnerMemoryMiB,
    sidecarCount: extraContainers.length,
    sidecarCpuMillis,
    sidecarMemoryMiB,
    maxFitPerPod,
    effectiveMaxRunnersPerPod,
    runnersPerPod,
    remainderRunners,
    apps,
    totalApps: apps.length,
    totalPods,
    totalRunners,
    totalCpuCores: roundCpuCoresFromMillis(totalCpuMillis),
    totalMemoryMiB,
    diskGiBPerContainer: ephemeralStorageLimitGiB,
    headroomUsed,
    limitsUsed,
  };
}

export interface RunningPodContainerState {
  runnerId: string;
  busy: boolean;
  /** Optional timestamp (ms) when this runner became idle (for longest-idle pod selection). */
  idleSince?: number | null;
}

export interface RunningPodState {
  /** Stable identifier for this running pod / replica. */
  podId: string;
  /** 1-based planned app index matching `PlannedRunnerApp.index`. */
  appIndex: number;
  /** "primary" or "remainder" matching `PlannedRunnerApp.role`. */
  role: "primary" | "remainder";
  /** Runner containers currently hosted inside this pod. */
  containers: readonly RunningPodContainerState[];
}

export interface PodScaleUpAction {
  appIndex: number;
  role: "primary" | "remainder";
  addReplicas: number;
  runnersAdded: number;
}

export interface PodScaleDownAction {
  podId: string;
  appIndex: number;
  role: "primary" | "remainder";
  runnersRemoved: number;
}

export interface PodScalingDecision {
  direction: "up" | "down" | "steady";
  /** Desired runner count clamped to `[0, plan.totalRunners]`. */
  desiredRunners: number;
  /** Current total running runner containers across all active pods. */
  currentRunners: number;
  /** Resulting total runners after applying whole-pod actions. */
  targetRunners: number;
  /** Whole-pod replica additions (empty unless direction === "up"). */
  scaleUp: PodScaleUpAction[];
  /** Whole-pod removals in priority order (empty unless direction === "down"). */
  scaleDown: PodScaleDownAction[];
  /** Count of running pods blocked from removal because at least one sibling runner is busy. */
  blockedByBusySibling: number;
}

/** A pod is eligible for spin-down ONLY when every runner container inside it is idle. */
export function isPodIdle(pod: RunningPodState): boolean {
  return (
    pod.containers.length > 0 &&
    pod.containers.every((container) => !container.busy)
  );
}

/**
 * Select whole pods (replicas) to spin up to cover `desiredRunners` up to `plan.totalRunners`.
 * Prefers the smaller remainder app first for small queues (when the remainder pod covers
 * the remaining deficit), and fills up with primary pods up to each app's planned replica limit.
 */
export function selectPodsToScaleUp(
  plan: RunnerPackingPlan,
  runningPods: readonly RunningPodState[],
  desiredRunners: number,
): PodScaleUpAction[] {
  const clampedDesired = Math.max(
    0,
    Math.min(Math.floor(desiredRunners), plan.totalRunners),
  );
  const currentRunners = runningPods.reduce(
    (sum, pod) => sum + pod.containers.length,
    0,
  );
  let deficit = clampedDesired - currentRunners;
  if (deficit <= 0 || plan.apps.length === 0) return [];

  const activeByApp = new Map<number, number>();
  for (const pod of runningPods) {
    activeByApp.set(pod.appIndex, (activeByApp.get(pod.appIndex) ?? 0) + 1);
  }
  const remainingByApp = new Map<number, number>();
  for (const app of plan.apps) {
    remainingByApp.set(
      app.index,
      Math.max(0, app.replicas - (activeByApp.get(app.index) ?? 0)),
    );
  }

  const remainderApps = plan.apps.filter((app) => app.role === "remainder");
  const primaryApps = plan.apps.filter((app) => app.role === "primary");
  const additions = new Map<number, PodScaleUpAction>();

  const recordAdd = (app: PlannedRunnerApp) => {
    const left = remainingByApp.get(app.index) ?? 0;
    if (left <= 0) return false;
    remainingByApp.set(app.index, left - 1);
    const existing = additions.get(app.index);
    if (existing) {
      existing.addReplicas += 1;
      existing.runnersAdded += app.containersPerPod;
    } else {
      additions.set(app.index, {
        appIndex: app.index,
        role: app.role,
        addReplicas: 1,
        runnersAdded: app.containersPerPod,
      });
    }
    deficit -= app.containersPerPod;
    return true;
  };

  while (deficit > 0) {
    // Remainder-first-up for small queues or when the remainder pod finishes the remaining deficit.
    const fittingRemainder = remainderApps.find(
      (app) =>
        (remainingByApp.get(app.index) ?? 0) > 0 &&
        app.containersPerPod >= deficit,
    );
    if (fittingRemainder && recordAdd(fittingRemainder)) continue;

    const nextPrimary = primaryApps.find(
      (app) => (remainingByApp.get(app.index) ?? 0) > 0,
    );
    if (nextPrimary && recordAdd(nextPrimary)) continue;

    const anyRemainder = remainderApps.find(
      (app) => (remainingByApp.get(app.index) ?? 0) > 0,
    );
    if (anyRemainder && recordAdd(anyRemainder)) continue;

    break;
  }

  return [...additions.values()];
}

function podIdleTimestamp(pod: RunningPodState): number {
  let latest = -Infinity;
  for (const container of pod.containers) {
    if (
      typeof container.idleSince === "number" &&
      Number.isFinite(container.idleSince)
    ) {
      if (container.idleSince > latest) latest = container.idleSince;
    } else {
      return Infinity;
    }
  }
  return latest;
}

/**
 * Select whole idle pods to spin down toward `desiredRunners`.
 * - Never selects a pod with any busy runner container (busy sibling keeps the whole pod running).
 * - Removes primary pods BEFORE removing the smaller remainder pod (remainder scales last down to 0).
 */
export function selectPodsToScaleDown(
  plan: RunnerPackingPlan,
  runningPods: readonly RunningPodState[],
  desiredRunners: number,
): { scaleDown: PodScaleDownAction[]; blockedByBusySibling: number } {
  const clampedDesired = Math.max(
    0,
    Math.min(Math.floor(desiredRunners), plan.totalRunners),
  );
  const currentRunners = runningPods.reduce(
    (sum, pod) => sum + pod.containers.length,
    0,
  );
  if (clampedDesired >= currentRunners) {
    return { scaleDown: [], blockedByBusySibling: 0 };
  }

  const idlePods: RunningPodState[] = [];
  let busyPodCount = 0;
  for (const pod of runningPods) {
    if (isPodIdle(pod)) idlePods.push(pod);
    else if (pod.containers.length > 0) busyPodCount += 1;
  }

  // Primary pods first (higher appIndex first), remainder pod last, longest-idle first within role.
  idlePods.sort((a, b) => {
    if (a.role !== b.role) return a.role === "primary" ? -1 : 1;
    if (a.appIndex !== b.appIndex) return b.appIndex - a.appIndex;
    const aIdle = podIdleTimestamp(a);
    const bIdle = podIdleTimestamp(b);
    if (aIdle !== bIdle) return aIdle - bIdle;
    return a.podId.localeCompare(b.podId);
  });

  const scaleDown: PodScaleDownAction[] = [];
  let remainingRunners = currentRunners;
  for (const pod of idlePods) {
    if (remainingRunners <= clampedDesired) break;
    if (remainingRunners - pod.containers.length >= clampedDesired) {
      scaleDown.push({
        podId: pod.podId,
        appIndex: pod.appIndex,
        role: pod.role,
        runnersRemoved: pod.containers.length,
      });
      remainingRunners -= pod.containers.length;
    }
  }

  return {
    scaleDown,
    blockedByBusySibling: remainingRunners > clampedDesired ? busyPodCount : 0,
  };
}

/**
 * Compute whole-pod spin-up or spin-down scaling actions for a packed pool.
 * Supports scale-to-zero and scaling back up cleanly while honoring pod-level
 * busy-sibling safety and remainder-first-up / remainder-last-down priority.
 */
export function planPodScaling(
  plan: RunnerPackingPlan,
  runningPods: readonly RunningPodState[],
  desiredRunners: number,
): PodScalingDecision {
  const clampedDesired = Math.max(
    0,
    Math.min(Math.floor(desiredRunners), plan.totalRunners),
  );
  const currentRunners = runningPods.reduce(
    (sum, pod) => sum + pod.containers.length,
    0,
  );

  if (clampedDesired > currentRunners) {
    const scaleUp = selectPodsToScaleUp(plan, runningPods, clampedDesired);
    const added = scaleUp.reduce((sum, action) => sum + action.runnersAdded, 0);
    return {
      direction: added > 0 ? "up" : "steady",
      desiredRunners: clampedDesired,
      currentRunners,
      targetRunners: currentRunners + added,
      scaleUp,
      scaleDown: [],
      blockedByBusySibling: 0,
    };
  }

  if (clampedDesired < currentRunners) {
    const { scaleDown, blockedByBusySibling } = selectPodsToScaleDown(
      plan,
      runningPods,
      clampedDesired,
    );
    const removed = scaleDown.reduce(
      (sum, action) => sum + action.runnersRemoved,
      0,
    );
    return {
      direction: removed > 0 ? "down" : "steady",
      desiredRunners: clampedDesired,
      currentRunners,
      targetRunners: currentRunners - removed,
      scaleUp: [],
      scaleDown,
      blockedByBusySibling,
    };
  }

  return {
    direction: "steady",
    desiredRunners: clampedDesired,
    currentRunners,
    targetRunners: currentRunners,
    scaleUp: [],
    scaleDown: [],
    blockedByBusySibling: 0,
  };
}

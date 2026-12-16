export interface RunnerResourceLimits {
  cpuMillis?: number;
  memoryMiB?: number;
}

export interface RunnerResourceOverride extends RunnerResourceLimits {
  slot: number;
}

export interface PoolRunnerResources {
  limits: RunnerResourceLimits;
  overrides: RunnerResourceOverride[];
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

export interface PodResourceCeiling {
  cpuMillis: number;
  memoryBytes: number;
}

export type RunnerPresetId = "slim" | "standard" | "large" | "xl";

export interface RunnerPresetDefinition {
  id: RunnerPresetId;
  name: string;
  cpuMillis: number;
  memoryMiB: number;
  ephemeralGiB: number;
  githubLabel: string;
}

export interface DerivedRunnerSize {
  presetId: RunnerPresetId | "custom";
  name: string;
  specLabel: string;
  label: string;
}

export const bytesPerMiB = 2 ** 20;
export const bytesPerGiB = 2 ** 30;
/** Standard Bunny Magic Containers per-pod hard maximum: 8 vCPU / 32 GiB. */
export const defaultPodResourceCeiling: PodResourceCeiling = { cpuMillis: 8_000, memoryBytes: 32 * 2 ** 30 };
/** Trial accounts have the smallest documented Bunny allocation: 1 vCPU / 4 GiB. */
export const minimumPodResourceCeiling: PodResourceCeiling = { cpuMillis: 1_000, memoryBytes: 4 * 2 ** 30 };
/** Fixed temporary disk per container on Bunny Magic Containers (wiped on replacement). */
export const ephemeralStorageLimitGiB = 10;
export const ephemeralStorageLimitBytes = ephemeralStorageLimitGiB * bytesPerGiB;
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

/**
 * Shared runner size presets aligned with GitHub-hosted Linux runner shapes.
 * Every built-in preset fits within Bunny's standard per-pod maximum (8 vCPU / 32 GiB / 10 GiB ephemeral disk).
 */
export const RUNNER_SIZE_PRESETS: ReadonlyArray<RunnerPresetDefinition> = [
  { id: "slim", name: "Slim", cpuMillis: 1_000, memoryMiB: 5_120, ephemeralGiB: ephemeralStorageLimitGiB, githubLabel: "like ubuntu-slim" },
  { id: "standard", name: "Standard", cpuMillis: 2_000, memoryMiB: 8_192, ephemeralGiB: ephemeralStorageLimitGiB, githubLabel: "like ubuntu-latest (private)" },
  { id: "large", name: "Large", cpuMillis: 4_000, memoryMiB: 16_384, ephemeralGiB: ephemeralStorageLimitGiB, githubLabel: "like ubuntu-latest (public) / 4-core" },
  { id: "xl", name: "XL", cpuMillis: 8_000, memoryMiB: 32_768, ephemeralGiB: ephemeralStorageLimitGiB, githubLabel: "like 8-core larger" },
];

export function formatCores(cores: number): string {
  const rounded = Math.round(cores * 1_000) / 1_000;
  return `${rounded} ${rounded === 1 ? "core" : "cores"}`;
}

export function formatMemoryMiB(mib: number): string {
  if (mib >= 1_024 && mib % 256 === 0) return `${Math.round((mib / 1_024) * 100) / 100} GB`;
  if (mib >= 1_024) return `${mib} MB (${(mib / 1_024).toFixed(1)} GB)`;
  return `${mib} MB`;
}

/**
 * Derive a canonical runner size descriptor from effective CPU/memory limits.
 * Matches shared presets (Slim / Standard / Large / XL) or falls back to
 * `"Custom · X vCPU / Y GiB"`. Returns null when neither limit is set.
 */
export function deriveRunnerSize(
  limits?: RunnerResourceLimits | null,
  fallbackCeiling?: PodResourceCeiling,
): DerivedRunnerSize | null {
  const cpuMillis = limits?.cpuMillis ?? fallbackCeiling?.cpuMillis;
  const memoryMiB = limits?.memoryMiB ?? (fallbackCeiling ? Math.floor(fallbackCeiling.memoryBytes / bytesPerMiB) : undefined);
  if (cpuMillis === undefined && memoryMiB === undefined) return null;
  if (cpuMillis !== undefined && memoryMiB !== undefined) {
    const preset = RUNNER_SIZE_PRESETS.find((entry) => entry.cpuMillis === cpuMillis && entry.memoryMiB === memoryMiB);
    const specLabel = `${formatCores(cpuMillis / 1_000)} / ${formatMemoryMiB(memoryMiB)}`;
    if (preset) {
      return { presetId: preset.id, name: preset.name, specLabel, label: `${preset.name} · ${specLabel}` };
    }
    return { presetId: "custom", name: "Custom", specLabel, label: `Custom · ${specLabel}` };
  }
  const specLabel = cpuMillis !== undefined ? formatCores(cpuMillis / 1_000) : formatMemoryMiB(memoryMiB!);
  return { presetId: "custom", name: "Custom", specLabel, label: `Custom · ${specLabel}` };
}

export function deriveSizeLabel(
  limits?: RunnerResourceLimits | null,
  fallbackCeiling?: PodResourceCeiling,
): string | null {
  return deriveRunnerSize(limits, fallbackCeiling)?.label ?? null;
}

/** Short display name for compact count summaries (e.g. "Standard · 2 vCPU / 8 GiB" -> "Standard"). */
export function shortSizeName(sizeLabel: string | null | undefined): string {
  if (!sizeLabel) return "No limit";
  const sep = sizeLabel.indexOf(" · ");
  return sep > 0 ? sizeLabel.slice(0, sep) : sizeLabel;
}

/** Group runner size labels into sorted count entries and a compact string such as "3 × Slim, 1 × Standard". */
export function summarizeRunnerSizes(sizeLabels: readonly (string | null | undefined)[]): {
  counts: Array<{ label: string; shortName: string; count: number }>;
  summary: string;
} {
  const map = new Map<string, number>();
  for (const raw of sizeLabels) {
    const label = raw && raw.trim() ? raw : "No limit";
    map.set(label, (map.get(label) ?? 0) + 1);
  }
  const presetOrder = new Map<string, number>(RUNNER_SIZE_PRESETS.map((preset, index) => [preset.name, index]));
  const counts = [...map.entries()]
    .map(([label, count]) => ({ label, shortName: shortSizeName(label), count }))
    .sort((a, b) => {
      const ao = presetOrder.get(a.shortName) ?? 99;
      const bo = presetOrder.get(b.shortName) ?? 99;
      return ao - bo || a.label.localeCompare(b.label);
    });
  // If multiple distinct custom sizes exist, disambiguate with their spec label.
  const shortCounts = new Map<string, number>();
  for (const entry of counts) shortCounts.set(entry.shortName, (shortCounts.get(entry.shortName) ?? 0) + 1);
  const summary = counts.map(({ label, shortName, count }) => {
    const display = (shortCounts.get(shortName) ?? 0) > 1 ? label : shortName;
    return `${count} × ${display}`;
  }).join(", ");
  return { counts, summary };
}

/**
 * Strip plaintext environment values and sealed ciphertexts from extra containers
 * before returning them in API responses, Fleet snapshots, or audit logs.
 */
export function redactExtraContainers(
  containers: readonly PoolExtraContainer[] | undefined,
): PoolExtraContainer[] | undefined {
  if (!containers) return undefined;
  return containers.map(({ environment, sealedEnvironment: _sealed, keepEnvironmentKeys, environmentKeys, ...rest }) => {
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
  });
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
  if (typeof path !== "string" || path.length < 2 || path.length > 256 || !mountPathPattern.test(path)) return false;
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
  if (cpuMillis !== undefined && (!Number.isSafeInteger(cpuMillis) || cpuMillis < 1 || cpuMillis > ceiling.cpuMillis)) {
    return "cpuMillis";
  }
  if (memoryMiB !== undefined && (!Number.isSafeInteger(memoryMiB) || memoryMiB < 1 ||
      memoryMiB > Math.floor(ceiling.memoryBytes / bytesPerMiB))) {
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
  };
  const pickLimits = (source: Record<string, unknown> | undefined): RunnerResourceLimits => {
    const out: RunnerResourceLimits = {};
    if (typeof source?.cpuMillis === "number") out.cpuMillis = source.cpuMillis;
    if (typeof source?.memoryMiB === "number") out.memoryMiB = source.memoryMiB;
    return out;
  };
  const overrides: RunnerResourceOverride[] = Array.isArray(parsed?.overrides)
    ? parsed.overrides
      .filter((entry): entry is Record<string, unknown> & { slot: number } =>
        typeof entry === "object" && entry !== null && typeof entry.slot === "number")
      .map((entry) => ({ slot: entry.slot, ...pickLimits(entry) }))
    : [];
  return {
    limits: pickLimits(parsed?.limits),
    overrides,
  };
}

export function resolveRunnerLimits(resources: PoolRunnerResources | undefined, slot: number): RunnerResourceLimits {
  const override = resources?.overrides.find((entry) => entry.slot === slot);
  const cpuMillis = override?.cpuMillis ?? resources?.limits.cpuMillis;
  const memoryMiB = override?.memoryMiB ?? resources?.limits.memoryMiB;
  return {
    ...(cpuMillis === undefined ? {} : { cpuMillis }),
    ...(memoryMiB === undefined ? {} : { memoryMiB }),
  };
}

export function estimatePersistentVolumeMonthlyUsd(volumes: readonly PoolVolume[] | undefined): number {
  if (!volumes?.length) return 0;
  const totalGb = volumes.reduce((sum, volume) => sum + (Number.isFinite(volume.sizeGb) && volume.sizeGb > 0 ? volume.sizeGb : 0), 0);
  return Math.round(totalGb * persistentVolumeUsdPerGbMonth * 100) / 100;
}

export function estimatePersistentVolumeMonthlyMicrodollars(volumes: readonly PoolVolume[] | undefined): number {
  if (!volumes?.length) return 0;
  return volumes.reduce((sum, volume) => sum + (Number.isSafeInteger(volume.sizeGb) && volume.sizeGb > 0
    ? volume.sizeGb * persistentVolumeMicrodollarsPerGbMonth : 0), 0);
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
    if (!Number.isSafeInteger(runnerLimits.cpuMillis) || runnerLimits.cpuMillis < 1) {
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
    if (!Number.isSafeInteger(runnerLimits.memoryMiB) || runnerLimits.memoryMiB < 1) {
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

  if (layout.runnerEphemeralGiB !== undefined &&
      (!Number.isFinite(layout.runnerEphemeralGiB) || layout.runnerEphemeralGiB <= 0 || layout.runnerEphemeralGiB > ephemeralStorageLimitGiB)) {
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
    if (typeof volume.name !== "string" || !volumeNamePattern.test(volume.name) || volumeNames.has(volume.name)) {
      issues.push({
        field: `${prefix}.name`,
        code: "invalid-volume-name",
        message: `Volume ${index + 1} needs a unique lowercase name (letters, digits and hyphens).`,
      });
    } else {
      volumeNames.add(volume.name);
    }
    if (!Number.isSafeInteger(volume.sizeGb) || volume.sizeGb < minPersistentVolumeSizeGb || volume.sizeGb > maxPersistentVolumeSizeGb) {
      issues.push({
        field: `${prefix}.sizeGb`,
        code: "invalid-volume-size",
        message: `Volume "${volume.name || index + 1}" size must be a whole number from ${minPersistentVolumeSizeGb} to ${maxPersistentVolumeSizeGb} GB.`,
      });
    }
    if (volume.runnerMountPath !== undefined && volume.runnerMountPath !== "") {
      if (!validMountPath(volume.runnerMountPath) || runnerMountPaths.has(volume.runnerMountPath)) {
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
    if (typeof container.name !== "string" || !containerNamePattern.test(container.name) || containerNames.has(container.name)) {
      issues.push({
        field: `${prefix}.name`,
        code: "invalid-container-name",
        message: container.name === "runner"
          ? `Extra service ${index + 1} cannot reuse the reserved name "runner".`
          : `Extra service ${index + 1} needs a unique lowercase name (letters, digits and hyphens).`,
      });
    } else {
      containerNames.add(container.name);
    }

    if (typeof container.registryId !== "string" || !registryIdPattern.test(container.registryId)) {
      issues.push({
        field: `${prefix}.registryId`,
        code: "invalid-container-registry",
        message: `Extra service "${container.name || index + 1}" needs a valid Bunny registry ID, "dockerhub", or "github".`,
      });
    }

    const image = container.image;
    if (!image || typeof image.namespace !== "string" || image.namespace.length > 100 || !imagePartPattern.test(image.namespace)) {
      issues.push({
        field: `${prefix}.image.namespace`,
        code: "invalid-container-image",
        message: `Extra service "${container.name || index + 1}" needs a valid image owner.`,
      });
    }
    if (!image || typeof image.name !== "string" || image.name.length > 100 || !imagePartPattern.test(image.name)) {
      issues.push({
        field: `${prefix}.image.name`,
        code: "invalid-container-image",
        message: `Extra service "${container.name || index + 1}" needs a valid image name.`,
      });
    }
    if (!image || typeof image.tag !== "string" || image.tag.length > 128 || !imageTagPattern.test(image.tag)) {
      issues.push({
        field: `${prefix}.image.tag`,
        code: "invalid-container-image",
        message: `Extra service "${container.name || index + 1}" needs a valid image version name.`,
      });
    }
    if (!image || typeof image.digest !== "string" || !digestPattern.test(image.digest)) {
      issues.push({
        field: `${prefix}.image.digest`,
        code: "invalid-container-digest",
        message: `Extra service "${container.name || index + 1}" needs an exact Linux AMD64 image version (sha256:…).`,
      });
    }

    if (container.environment !== undefined) {
      if (typeof container.environment !== "object" || container.environment === null || Array.isArray(container.environment)) {
        issues.push({
          field: `${prefix}.environment`,
          code: "invalid-container-env",
          message: `Extra service "${container.name || index + 1}" environment must be a list of key-value pairs.`,
        });
      } else {
        for (const [key, value] of Object.entries(container.environment)) {
          if (!envNamePattern.test(key) || typeof value !== "string" || value.includes("\0")) {
            issues.push({
              field: `${prefix}.environment`,
              code: "invalid-container-env",
              message: `Extra service "${container.name || index + 1}" has an invalid environment variable "${key}".`,
            });
            break;
          }
          if ((key === "BUILDKITE_AGENT_SPAWN" && value !== "" && value !== "1") ||
              ((key === "BUILDKITE_AGENT_SPAWN_PER_CPU" || key === "BUILDKITE_AGENT_SPAWN_WITH_PRIORITY") && value !== "")) {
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

    for (const keyListField of ["environmentKeys", "keepEnvironmentKeys"] as const) {
      const list = container[keyListField];
      if (list === undefined) continue;
      if (!Array.isArray(list) || list.some((key) => typeof key !== "string" || !envNamePattern.test(key))) {
        issues.push({
          field: `${prefix}.${keyListField}`,
          code: "invalid-container-env",
          message: `Extra service "${container.name || index + 1}" has an invalid environment variable name.`,
        });
      }
    }

    if (!Number.isSafeInteger(container.cpuMillis) || container.cpuMillis < 1 || container.cpuMillis > maxCpuMillis) {
      issues.push({
        field: `${prefix}.cpuMillis`,
        code: "invalid-container-cpu",
        message: `Extra service "${container.name || index + 1}" CPU must be between 0.001 and ${formatCoresForMessage(maxCpuMillis)}.`,
      });
    } else {
      extraCpuMillis += container.cpuMillis;
    }

    if (!Number.isSafeInteger(container.memoryMiB) || container.memoryMiB < 1 || container.memoryMiB > maxMemoryMiB) {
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
      const validPort = Number.isSafeInteger(probe.port) && probe.port >= 1 && probe.port <= 65_535;
      const validPath = probe.type !== "http" || (probe.path === undefined || (typeof probe.path === "string" && probe.path.startsWith("/") && probe.path.length <= 256 && !probe.path.includes("\0")));
      const validTimings = ([
        probe.initialDelaySeconds, probe.periodSeconds, probe.timeoutSeconds, probe.failureThreshold,
      ]).every((value) => value === undefined || (Number.isSafeInteger(value) && value >= 1 && value <= 3_600));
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
        if (!volumeNames.has(mount.volumeName) || !validMountPath(mount.mountPath) || seenPaths.has(mount.mountPath)) {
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
    if (runnerLimits.cpuMillis !== undefined && Number.isSafeInteger(runnerLimits.cpuMillis) && runnerLimits.cpuMillis >= 1) {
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

    if (runnerLimits.memoryMiB !== undefined && Number.isSafeInteger(runnerLimits.memoryMiB) && runnerLimits.memoryMiB >= 1) {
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
  const issues = validatePodLayout({
    runnerLimits: input.runnerResources?.limits,
    extraContainers: input.extraContainers,
    volumes: input.volumes,
  }, ceiling);

  for (const override of input.runnerResources?.overrides ?? []) {
    const resolved = resolveRunnerLimits(input.runnerResources, override.slot);
    const overrideIssues = validatePodLayout({
      runnerLimits: resolved,
      extraContainers: input.extraContainers,
      volumes: [],
    }, ceiling);
    for (const issue of overrideIssues) {
      if (issue.field.startsWith("extraContainers") && issues.some((existing) => existing.code === issue.code && existing.message === issue.message)) {
        continue;
      }
      if (issue.field === "runnerResources.limits.cpuMillis" || issue.field === "runnerResources.limits.memoryMiB" || issue.code === "pod-cpu-exceeds-maximum" || issue.code === "pod-memory-exceeds-maximum") {
        issues.push({
          field: issue.field.includes("memory") ? "runnerResources.overrides.memoryMiB" : "runnerResources.overrides.cpuMillis",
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
  const extraCpuMillis = extraContainers.reduce((sum, entry) => sum + (Number.isFinite(entry.cpuMillis) && entry.cpuMillis > 0 ? entry.cpuMillis : 0), 0);
  const extraMemoryMiB = extraContainers.reduce((sum, entry) => sum + (Number.isFinite(entry.memoryMiB) && entry.memoryMiB > 0 ? entry.memoryMiB : 0), 0);
  const runnerCpuMillis = layout.runnerLimits?.cpuMillis ?? Math.max(0, maxCpuMillis - extraCpuMillis);
  const runnerMemoryMiB = layout.runnerLimits?.memoryMiB ?? Math.max(0, maxMemoryMiB - extraMemoryMiB);
  const totalCpuMillis = runnerCpuMillis + extraCpuMillis;
  const totalMemoryMiB = runnerMemoryMiB + extraMemoryMiB;
  const remainingCpuMillis = maxCpuMillis - totalCpuMillis;
  const remainingMemoryMiB = maxMemoryMiB - totalMemoryMiB;
  const totalVolumeGb = volumes.reduce((sum, entry) => sum + (Number.isFinite(entry.sizeGb) && entry.sizeGb > 0 ? entry.sizeGb : 0), 0);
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
    overLimit: issues.length > 0 || remainingCpuMillis < 0 || remainingMemoryMiB < 0,
    issues,
  };
}

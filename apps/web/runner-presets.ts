import {
  bytesPerMiB,
  ephemeralStorageLimitGiB,
  type PodResourceCeiling,
  type PoolExtraContainer,
  type PoolVolume,
  type RunnerResourceLimits,
} from "../../packages/control/store/runner-resources.ts";

export type RunnerPresetId = "slim" | "standard" | "large" | "xl";

export interface RunnerPresetDefinition {
  id: RunnerPresetId;
  name: string;
  cpuMillis: number;
  memoryMiB: number;
  ephemeralGiB: number;
  githubLabel: string;
}

export interface ResourcePreset extends RunnerPresetDefinition {
  available: boolean;
  unavailableReason: string | null;
  specLabel: string;
  label: string;
}

export interface RunnerLayoutTemplate {
  id: "single-runner" | "runner-postgres" | "runner-redis";
  name: string;
  description: string;
  runnerLimits: Required<RunnerResourceLimits>;
  runnerEphemeralGiB: number;
  extraContainers: readonly PoolExtraContainer[];
  volumes: readonly PoolVolume[];
}

export interface ResourceEnvelopeSummary {
  effectiveCpuCores: number | null;
  effectiveMemoryMiB: number | null;
  cpuInherited: boolean;
  memoryInherited: boolean;
  cpuSource: "explicit" | "pool" | "ceiling";
  memorySource: "explicit" | "cpu-default" | "pool" | "ceiling";
  memoryDefaultCapped: boolean;
  /** Bunny bills/allocates memory in 64 MiB increments. */
  memoryBlocks64MiB: number | null;
  ceilingCpuCores: number;
  ceilingMemoryMiB: number;
  cpuCeilingPercent: number | null;
  memoryCeilingPercent: number | null;
  sizing: "right-sized" | "near-ceiling" | "above-ceiling" | "invalid";
  poolMaxRunners: number | null;
  poolMaxCpuCores: number | null;
  poolMaxMemoryMiB: number | null;
  poolMaxMemoryBlocks64MiB: number | null;
}

/** Default memory ratio when an operator enters only custom CPU cores (4 GiB per vCPU). */
export const DEFAULT_MEMORY_MIB_PER_VCPU = 4_096;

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

/** Built-in pod layout templates (single-container default and common localhost sidecars). */
export const RUNNER_LAYOUT_TEMPLATES: ReadonlyArray<RunnerLayoutTemplate> = [
  {
    id: "single-runner",
    name: "Single container (runner only)",
    description: "Default single-container runner with 10 GiB fixed temporary disk.",
    runnerLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
    runnerEphemeralGiB: ephemeralStorageLimitGiB,
    extraContainers: [],
    volumes: [],
  },
  {
    id: "runner-postgres",
    name: "Runner + Postgres sidecar (localhost:5432)",
    description: "Buildkite runner paired with a Postgres 16 container reachable on localhost:5432.",
    runnerLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
    runnerEphemeralGiB: ephemeralStorageLimitGiB,
    extraContainers: [
      {
        name: "postgres",
        registryId: "dockerhub",
        image: {
          namespace: "library",
          name: "postgres",
          tag: "16-alpine",
          digest: "sha256:4a2f76c7e2c79d6c01f74f9e2f2f1e1a0b0c0d0e0f1a2b3c4d5e6f708192a3b4",
        },
        environment: {
          POSTGRES_USER: "ci",
          POSTGRES_PASSWORD: "ci",
          POSTGRES_DB: "ci_test",
        },
        cpuMillis: 1_000,
        memoryMiB: 2_048,
        ephemeralGiB: ephemeralStorageLimitGiB,
        readinessProbe: {
          type: "tcp",
          port: 5432,
          initialDelaySeconds: 5,
          periodSeconds: 5,
          timeoutSeconds: 2,
          failureThreshold: 6,
        },
      },
    ],
    volumes: [],
  },
  {
    id: "runner-redis",
    name: "Runner + Redis sidecar (localhost:6379)",
    description: "Buildkite runner paired with a Redis 7 container reachable on localhost:6379.",
    runnerLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
    runnerEphemeralGiB: ephemeralStorageLimitGiB,
    extraContainers: [
      {
        name: "redis",
        registryId: "dockerhub",
        image: {
          namespace: "library",
          name: "redis",
          tag: "7-alpine",
          digest: "sha256:9b1e5a4d3c2b1a0f8e7d6c5b4a39281716253443526170899a8b7c6d5e4f3a2b",
        },
        cpuMillis: 500,
        memoryMiB: 1_024,
        ephemeralGiB: ephemeralStorageLimitGiB,
        readinessProbe: {
          type: "tcp",
          port: 6379,
          initialDelaySeconds: 3,
          periodSeconds: 5,
          timeoutSeconds: 2,
          failureThreshold: 6,
        },
      },
    ],
    volumes: [],
  },
];

export function formatCores(cores: number): string {
  const rounded = Math.round(cores * 1_000) / 1_000;
  return `${rounded} vCPU`;
}

export function formatMemoryMiB(mib: number): string {
  if (mib >= 1_024 && mib % 256 === 0) return `${Math.round((mib / 1_024) * 100) / 100} GiB`;
  if (mib >= 1_024) return `${mib} MiB (${(mib / 1_024).toFixed(1)} GiB)`;
  return `${mib} MiB`;
}

export function parseCpuCores(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const cores = Number(trimmed);
  const millis = Math.round(cores * 1_000);
  return Number.isFinite(cores) && cores > 0 && Number.isSafeInteger(millis) && millis >= 1 && millis / 1_000 === cores
    ? cores : null;
}

export function parseMemoryMiB(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const mib = Number(trimmed);
  return Number.isSafeInteger(mib) && mib >= 1 ? mib : null;
}

/**
 * Compute default memory in MiB for a custom CPU core count (4 GiB per vCPU).
 * When a pod maximum is supplied, caps the default to the pod maximum memory.
 */
export function defaultMemoryMiBForCpu(
  cpuCores: number,
  ceiling?: PodResourceCeiling,
): { memoryMiB: number; capped: boolean } | null {
  if (!Number.isFinite(cpuCores) || cpuCores <= 0) return null;
  const raw = Math.max(1, Math.round(cpuCores * DEFAULT_MEMORY_MIB_PER_VCPU));
  if (!ceiling) return { memoryMiB: raw, capped: false };
  const maxMemoryMiB = Math.max(1, Math.floor(ceiling.memoryBytes / bytesPerMiB));
  if (raw > maxMemoryMiB) {
    return { memoryMiB: maxMemoryMiB, capped: true };
  }
  return { memoryMiB: raw, capped: false };
}

/**
 * Return the shared runner size presets evaluated against the current Bunny pod maximum
 * (minus any CPU/memory reserved by configured extra containers).
 * Presets that exceed the active maximum remain visible with `available: false` and a clear reason.
 */
export function runnerSizePresets(
  ceiling: PodResourceCeiling,
  reserved?: { cpuMillis?: number; memoryMiB?: number },
): ResourcePreset[] {
  const reservedCpu = Math.max(0, reserved?.cpuMillis ?? 0);
  const reservedMemory = Math.max(0, reserved?.memoryMiB ?? 0);
  const maxCpuMillis = Math.max(0, ceiling.cpuMillis - reservedCpu);
  const maxMemoryMiB = Math.max(0, Math.floor(ceiling.memoryBytes / bytesPerMiB) - reservedMemory);
  const hasReserved = reservedCpu > 0 || reservedMemory > 0;
  const scopeLabel = hasReserved ? "remaining pod maximum" : "pod maximum";
  return RUNNER_SIZE_PRESETS.map((preset) => {
    const cpuExceeded = preset.cpuMillis > maxCpuMillis;
    const memoryExceeded = preset.memoryMiB > maxMemoryMiB;
    const available = !cpuExceeded && !memoryExceeded;
    const unavailableReason = cpuExceeded && memoryExceeded
      ? `Exceeds ${scopeLabel} (${formatCores(maxCpuMillis / 1_000)} / ${formatMemoryMiB(maxMemoryMiB)})`
      : cpuExceeded
        ? `Exceeds ${scopeLabel} CPU (${formatCores(maxCpuMillis / 1_000)})`
        : memoryExceeded
          ? `Exceeds ${scopeLabel} memory (${formatMemoryMiB(maxMemoryMiB)})`
          : null;
    const specLabel = `${formatCores(preset.cpuMillis / 1_000)} / ${formatMemoryMiB(preset.memoryMiB)}`;
    const baseLabel = `${preset.name} · ${specLabel} (${preset.githubLabel})`;
    const label = unavailableReason ? `${baseLabel} — ${unavailableReason}` : baseLabel;
    return {
      ...preset,
      available,
      unavailableReason,
      specLabel,
      label,
    };
  });
}

export function firstAvailablePreset(
  ceiling: PodResourceCeiling,
  reserved?: { cpuMillis?: number; memoryMiB?: number },
): ResourcePreset | null {
  return runnerSizePresets(ceiling, reserved).find((preset) => preset.available) ?? null;
}

/** Compute the live per-runner and pool-wide provisioned resource envelope from current form values. */
export function computeResourceEnvelope(
  input: { cpuText: string; memoryText: string },
  ceiling: PodResourceCeiling,
  maxRunners?: number | null,
  inheritedLimits?: RunnerResourceLimits | null,
  options: { defaultMemoryForCpu?: boolean } = {},
): ResourceEnvelopeSummary {
  const ceilingCpuCores = ceiling.cpuMillis / 1_000;
  const ceilingMemoryMiB = Math.floor(ceiling.memoryBytes / bytesPerMiB);

  const cpuTrimmed = input.cpuText.trim();
  const cpuInherited = cpuTrimmed === "";
  const cpuSource: ResourceEnvelopeSummary["cpuSource"] = !cpuInherited ? "explicit"
    : inheritedLimits?.cpuMillis !== undefined ? "pool" : "ceiling";
  const effectiveCpuCores = !cpuInherited ? parseCpuCores(cpuTrimmed)
    : inheritedLimits?.cpuMillis !== undefined ? inheritedLimits.cpuMillis / 1_000 : ceilingCpuCores;

  const memTrimmed = input.memoryText.trim();
  const memoryInherited = memTrimmed === "";
  let memorySource: ResourceEnvelopeSummary["memorySource"];
  let effectiveMemoryMiB: number | null;
  let memoryDefaultCapped = false;
  if (!memoryInherited) {
    memorySource = "explicit";
    effectiveMemoryMiB = parseMemoryMiB(memTrimmed);
  } else if (inheritedLimits != null) {
    if (inheritedLimits.memoryMiB !== undefined) {
      memorySource = "pool";
      effectiveMemoryMiB = inheritedLimits.memoryMiB;
    } else {
      memorySource = "ceiling";
      effectiveMemoryMiB = ceilingMemoryMiB;
    }
  } else if (options.defaultMemoryForCpu !== false && !cpuInherited && effectiveCpuCores !== null) {
    const defaulted = defaultMemoryMiBForCpu(effectiveCpuCores, ceiling);
    memorySource = "cpu-default";
    effectiveMemoryMiB = defaulted ? defaulted.memoryMiB : ceilingMemoryMiB;
    memoryDefaultCapped = defaulted?.capped ?? false;
  } else {
    memorySource = "ceiling";
    effectiveMemoryMiB = ceilingMemoryMiB;
  }

  const memoryBlocks64MiB = effectiveMemoryMiB !== null ? Math.ceil(effectiveMemoryMiB / 64) : null;
  const cpuCeilingPercent = effectiveCpuCores !== null && ceilingCpuCores > 0
    ? Math.round((effectiveCpuCores / ceilingCpuCores) * 100) : null;
  const memoryCeilingPercent = effectiveMemoryMiB !== null && ceilingMemoryMiB > 0
    ? Math.round((effectiveMemoryMiB / ceilingMemoryMiB) * 100) : null;

  const invalid = effectiveCpuCores === null || effectiveMemoryMiB === null;
  const overCeiling = effectiveCpuCores !== null && effectiveMemoryMiB !== null
    && (effectiveCpuCores > ceilingCpuCores || effectiveMemoryMiB > ceilingMemoryMiB);
  const nearCeiling = !invalid && ((cpuCeilingPercent !== null && cpuCeilingPercent >= 85)
    || (memoryCeilingPercent !== null && memoryCeilingPercent >= 85));
  const sizing: ResourceEnvelopeSummary["sizing"] = invalid ? "invalid"
    : overCeiling ? "above-ceiling"
    : nearCeiling ? "near-ceiling" : "right-sized";

  const poolMaxRunners = maxRunners != null && Number.isSafeInteger(maxRunners) && maxRunners > 0 ? maxRunners : null;
  const poolMaxCpuCores = poolMaxRunners !== null && effectiveCpuCores !== null
    ? Math.round(effectiveCpuCores * poolMaxRunners * 1_000) / 1_000 : null;
  const poolMaxMemoryMiB = poolMaxRunners !== null && effectiveMemoryMiB !== null
    ? Math.round(effectiveMemoryMiB * poolMaxRunners) : null;
  const poolMaxMemoryBlocks64MiB = poolMaxRunners !== null && memoryBlocks64MiB !== null
    ? memoryBlocks64MiB * poolMaxRunners : null;

  return {
    effectiveCpuCores,
    effectiveMemoryMiB,
    cpuInherited,
    memoryInherited,
    cpuSource,
    memorySource,
    memoryDefaultCapped,
    memoryBlocks64MiB,
    ceilingCpuCores,
    ceilingMemoryMiB,
    cpuCeilingPercent,
    memoryCeilingPercent,
    sizing,
    poolMaxRunners,
    poolMaxCpuCores,
    poolMaxMemoryMiB,
    poolMaxMemoryBlocks64MiB,
  };
}

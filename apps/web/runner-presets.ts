import {
  bytesPerMiB,
  type PodResourceCeiling,
  type RunnerResourceLimits,
} from "../../packages/control/store/runner-resources.ts";

export type RunnerPresetId = "slim" | "standard" | "large" | "xl" | "2xl";

export interface RunnerPresetDefinition {
  id: RunnerPresetId;
  name: string;
  cpuMillis: number;
  memoryMiB: number;
  githubLabel: string;
}

export interface ResourcePreset extends RunnerPresetDefinition {
  available: boolean;
  unavailableReason: string | null;
  specLabel: string;
  label: string;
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

/** Shared runner size presets aligned with GitHub-hosted Linux runner shapes. */
export const RUNNER_SIZE_PRESETS: ReadonlyArray<RunnerPresetDefinition> = [
  { id: "slim", name: "Slim", cpuMillis: 1_000, memoryMiB: 5_120, githubLabel: "like ubuntu-slim" },
  { id: "standard", name: "Standard", cpuMillis: 2_000, memoryMiB: 8_192, githubLabel: "like ubuntu-latest (private)" },
  { id: "large", name: "Large", cpuMillis: 4_000, memoryMiB: 16_384, githubLabel: "like ubuntu-latest (public) / 4-core" },
  { id: "xl", name: "XL", cpuMillis: 8_000, memoryMiB: 32_768, githubLabel: "like 8-core larger" },
  { id: "2xl", name: "2XL", cpuMillis: 16_000, memoryMiB: 65_536, githubLabel: "like 16-core larger" },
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
 * Return the shared runner size presets evaluated against the current Bunny pod maximum.
 * Presets that exceed the pod maximum remain visible with `available: false` and a clear reason.
 */
export function runnerSizePresets(ceiling: PodResourceCeiling): ResourcePreset[] {
  const maxCpuMillis = Math.max(0, ceiling.cpuMillis);
  const maxMemoryMiB = Math.max(0, Math.floor(ceiling.memoryBytes / bytesPerMiB));
  return RUNNER_SIZE_PRESETS.map((preset) => {
    const cpuExceeded = preset.cpuMillis > maxCpuMillis;
    const memoryExceeded = preset.memoryMiB > maxMemoryMiB;
    const available = !cpuExceeded && !memoryExceeded;
    const unavailableReason = cpuExceeded && memoryExceeded
      ? `Exceeds pod maximum (${formatCores(maxCpuMillis / 1_000)} / ${formatMemoryMiB(maxMemoryMiB)})`
      : cpuExceeded
        ? `Exceeds pod maximum CPU (${formatCores(maxCpuMillis / 1_000)})`
        : memoryExceeded
          ? `Exceeds pod maximum memory (${formatMemoryMiB(maxMemoryMiB)})`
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

export function firstAvailablePreset(ceiling: PodResourceCeiling): ResourcePreset | null {
  return runnerSizePresets(ceiling).find((preset) => preset.available) ?? null;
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

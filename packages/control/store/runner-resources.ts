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

export interface PodResourceCeiling {
  cpuMillis: number;
  memoryBytes: number;
}

export const bytesPerMiB = 2 ** 20;
export const defaultPodResourceCeiling: PodResourceCeiling = { cpuMillis: 8_000, memoryBytes: 32 * 2 ** 30 };
// Trial accounts have the smallest documented Bunny allocation.
export const minimumPodResourceCeiling: PodResourceCeiling = { cpuMillis: 1_000, memoryBytes: 4 * 2 ** 30 };
export const maxRunnerSlot = 1_000;

export function invalidRunnerLimit(
  limits: RunnerResourceLimits,
  ceiling: PodResourceCeiling,
  saved?: RunnerResourceLimits,
): keyof RunnerResourceLimits | undefined {
  const { cpuMillis, memoryMiB } = limits;
  if (cpuMillis !== undefined && (!Number.isSafeInteger(cpuMillis) || cpuMillis < 1 ||
      (cpuMillis !== saved?.cpuMillis && cpuMillis > ceiling.cpuMillis))) {
    return "cpuMillis";
  }
  if (memoryMiB !== undefined && (!Number.isSafeInteger(memoryMiB) || memoryMiB < 1 ||
      (memoryMiB !== saved?.memoryMiB && memoryMiB > Math.floor(ceiling.memoryBytes / bytesPerMiB)))) {
    return "memoryMiB";
  }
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

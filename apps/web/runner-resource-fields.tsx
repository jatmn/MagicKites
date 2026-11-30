import {
  bytesPerMiB, invalidRunnerLimit,
  type PodResourceCeiling, type RunnerResourceLimits,
} from "../../packages/control/store/runner-resources.ts";

export function ResourceLimitFields({ ceiling, limits, prefix }: {
  ceiling: PodResourceCeiling; limits?: RunnerResourceLimits; prefix: string;
}) {
  const cpuMax = Math.max(ceiling.cpuMillis, limits?.cpuMillis ?? 0) / 1_000;
  const memoryMax = Math.max(Math.floor(ceiling.memoryBytes / bytesPerMiB), limits?.memoryMiB ?? 0);
  return <>
    <label className="field">CPU limit (cores)
      <input name={`${prefix}Cpu`} type="number" min={0.001} max={cpuMax} step={0.001}
        defaultValue={limits?.cpuMillis === undefined ? "" : limits.cpuMillis / 1_000} />
    </label>
    <label className="field">Memory limit (MiB)
      <input name={`${prefix}Memory`} type="number" min={1} max={memoryMax} step={1} defaultValue={limits?.memoryMiB} />
    </label>
  </>;
}

export function readResourceLimits(
  fields: FormData, prefix: string, ceiling: PodResourceCeiling, saved?: RunnerResourceLimits,
): RunnerResourceLimits {
  const cpu = fields.get(`${prefix}Cpu`);
  const memory = fields.get(`${prefix}Memory`);
  const result: RunnerResourceLimits = {};
  if (cpu) {
    const cores = Number(cpu);
    const millis = Math.round(cores * 1_000);
    result.cpuMillis = millis / 1_000 === cores ? millis : NaN;
  }
  if (memory) result.memoryMiB = Number(memory);
  // The surrounding form can save unrelated settings while keeping these values.
  const invalid = invalidRunnerLimit({
    cpuMillis: result.cpuMillis === saved?.cpuMillis ? undefined : result.cpuMillis,
    memoryMiB: result.memoryMiB === saved?.memoryMiB ? undefined : result.memoryMiB,
  }, ceiling);
  if (invalid === "cpuMillis") throw new Error(`Enter CPU in increments of 0.001 cores, up to ${ceiling.cpuMillis / 1_000} cores.`);
  if (invalid === "memoryMiB") throw new Error(`Enter memory as whole MiB, up to ${Math.floor(ceiling.memoryBytes / bytesPerMiB)} MiB.`);
  return result;
}

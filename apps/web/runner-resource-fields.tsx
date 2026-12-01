import type { ComponentProps } from "react";
import {
  bytesPerMiB, invalidRunnerLimit,
  type PodResourceCeiling, type RunnerResourceLimits,
} from "../../packages/control/store/runner-resources.ts";

/** A limit the form refused, naming the input to mark beside its message. */
export type LimitError = Error & { field?: string };

function LimitInput({ name, error, ...input }: ComponentProps<"input"> & { name: string; error?: string }) {
  return <>
    <input name={name} aria-invalid={error ? true : undefined} aria-describedby={error ? `${name}-error` : undefined} {...input} />
    {error && <span className="field-error" id={`${name}-error`}>{error}</span>}
  </>;
}

export function ResourceLimitFields({ ceiling, limits, prefix, errors = {} }: {
  ceiling: PodResourceCeiling; limits?: RunnerResourceLimits; prefix: string; errors?: Partial<Record<string, string>>;
}) {
  const cpuMax = Math.max(ceiling.cpuMillis, limits?.cpuMillis ?? 0) / 1_000;
  const memoryMax = Math.max(Math.floor(ceiling.memoryBytes / bytesPerMiB), limits?.memoryMiB ?? 0);
  return <>
    <label className="field">CPU limit (cores)
      <LimitInput name={`${prefix}Cpu`} error={errors[`${prefix}Cpu`]} type="number" min={0.001} max={cpuMax} step={0.001}
        defaultValue={limits?.cpuMillis === undefined ? "" : limits.cpuMillis / 1_000} />
    </label>
    <label className="field">Memory limit (MiB)
      <LimitInput name={`${prefix}Memory`} error={errors[`${prefix}Memory`]} type="number" min={1} max={memoryMax} step={1}
        defaultValue={limits?.memoryMiB} />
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
  const invalid = invalidRunnerLimit(result, ceiling, saved);
  if (invalid === "cpuMillis") {
    throw Object.assign(new Error(`Enter CPU in increments of 0.001 cores, up to ${ceiling.cpuMillis / 1_000} cores.`), { field: `${prefix}Cpu` });
  }
  if (invalid === "memoryMiB") {
    throw Object.assign(new Error(`Enter memory as whole MiB, up to ${Math.floor(ceiling.memoryBytes / bytesPerMiB)} MiB.`), { field: `${prefix}Memory` });
  }
  return result;
}

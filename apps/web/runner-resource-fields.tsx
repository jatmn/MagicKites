import { useState, type ComponentProps } from "react";
import {
  bytesPerMiB, invalidRunnerLimit,
  type PodResourceCeiling, type RunnerResourceLimits,
} from "../../packages/control/store/runner-resources.ts";
import { Button } from "./ui/button.tsx";

/** A limit the form refused, naming the input to mark beside its message. */
export type LimitError = Error & { field?: string };

export interface ResourcePreset {
  id: "small" | "standard" | "heavy";
  name: string;
  cpuMillis: number;
  memoryMiB: number;
  clamped: boolean;
  label: string;
}

export interface ResourceEnvelopeSummary {
  effectiveCpuCores: number | null;
  effectiveMemoryMiB: number | null;
  cpuInherited: boolean;
  memoryInherited: boolean;
  cpuSource: "explicit" | "pool" | "ceiling";
  memorySource: "explicit" | "pool" | "ceiling";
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

const rawPresets: ReadonlyArray<{ id: ResourcePreset["id"]; name: string; cpuMillis: number; memoryMiB: number }> = [
  { id: "small", name: "Small", cpuMillis: 1_000, memoryMiB: 1_024 },
  { id: "standard", name: "Standard", cpuMillis: 2_000, memoryMiB: 4_096 },
  { id: "heavy", name: "Heavy", cpuMillis: 4_000, memoryMiB: 8_192 },
];

function formatCores(cores: number): string {
  const rounded = Math.round(cores * 1_000) / 1_000;
  return `${rounded} vCPU`;
}

export function formatMemoryMiB(mib: number): string {
  if (mib >= 1_024 && mib % 256 === 0) return `${Math.round((mib / 1_024) * 100) / 100} GiB`;
  if (mib >= 1_024) return `${mib} MiB (${(mib / 1_024).toFixed(1)} GiB)`;
  return `${mib} MiB`;
}

function parseCpuCores(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const cores = Number(trimmed);
  const millis = Math.round(cores * 1_000);
  return Number.isFinite(cores) && cores > 0 && Number.isSafeInteger(millis) && millis >= 1 && millis / 1_000 === cores
    ? cores : null;
}

function parseMemoryMiB(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const mib = Number(trimmed);
  return Number.isSafeInteger(mib) && mib >= 1 ? mib : null;
}

function liveLimitsFromText(cpuText: string, memoryText: string): RunnerResourceLimits {
  const cpuCores = parseCpuCores(cpuText);
  const memoryMiB = parseMemoryMiB(memoryText);
  return {
    ...(cpuCores !== null ? { cpuMillis: Math.round(cpuCores * 1_000) } : {}),
    ...(memoryMiB !== null ? { memoryMiB } : {}),
  };
}

/** Return quick-preset chips clamped to the live Bunny pod ceiling so presets never exceed account limits. */
export function clampedResourcePresets(ceiling: PodResourceCeiling): ResourcePreset[] {
  const ceilingMemoryMiB = Math.max(1, Math.floor(ceiling.memoryBytes / bytesPerMiB));
  const ceilingCpuMillis = Math.max(1, ceiling.cpuMillis);
  return rawPresets.map((preset) => {
    const cpuMillis = Math.min(preset.cpuMillis, ceilingCpuMillis);
    const memoryMiB = Math.min(preset.memoryMiB, ceilingMemoryMiB);
    const clamped = cpuMillis < preset.cpuMillis || memoryMiB < preset.memoryMiB;
    const label = `${preset.name} ${formatCores(cpuMillis / 1_000)} / ${formatMemoryMiB(memoryMiB)}${clamped ? " (clamped)" : ""}`;
    return { id: preset.id, name: preset.name, cpuMillis, memoryMiB, clamped, label };
  });
}

/** Compute the live per-runner and pool-wide provisioned resource envelope from current form values. */
export function computeResourceEnvelope(
  input: { cpuText: string; memoryText: string },
  ceiling: PodResourceCeiling,
  maxRunners?: number | null,
  inheritedLimits?: RunnerResourceLimits | null,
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
  const memorySource: ResourceEnvelopeSummary["memorySource"] = !memoryInherited ? "explicit"
    : inheritedLimits?.memoryMiB !== undefined ? "pool" : "ceiling";
  const effectiveMemoryMiB = !memoryInherited ? parseMemoryMiB(memTrimmed)
    : inheritedLimits?.memoryMiB !== undefined ? inheritedLimits.memoryMiB : ceilingMemoryMiB;

  const memoryBlocks64MiB = effectiveMemoryMiB !== null ? Math.ceil(effectiveMemoryMiB / 64) : null;
  const cpuCeilingPercent = effectiveCpuCores !== null && ceilingCpuCores > 0
    ? Math.round((effectiveCpuCores / ceilingCpuCores) * 100) : null;
  const memoryCeilingPercent = effectiveMemoryMiB !== null && ceilingMemoryMiB > 0
    ? Math.round((effectiveMemoryMiB / ceilingMemoryMiB) * 100) : null;

  const invalid = effectiveCpuCores === null || effectiveMemoryMiB === null;
  const overCeiling = !invalid && (effectiveCpuCores > ceilingCpuCores || effectiveMemoryMiB > ceilingMemoryMiB);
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

function LimitInput({ name, error, ...input }: ComponentProps<"input"> & { name: string; error?: string }) {
  return <>
    <input name={name} aria-invalid={error ? true : undefined} aria-describedby={error ? `${name}-error` : undefined} {...input} />
    {error && <span className="field-error" id={`${name}-error`}>{error}</span>}
  </>;
}

export function ResourceLimitFields({ ceiling, limits, prefix, errors = {}, maxRunners, isOverride = false, inheritedLimits, onLimitsChange }: {
  ceiling: PodResourceCeiling;
  limits?: RunnerResourceLimits;
  prefix: string;
  errors?: Partial<Record<string, string>>;
  maxRunners?: number | null;
  isOverride?: boolean;
  inheritedLimits?: RunnerResourceLimits | null;
  onLimitsChange?: (limits: RunnerResourceLimits) => void;
}) {
  const [cpuText, setCpuText] = useState(limits?.cpuMillis === undefined ? "" : String(limits.cpuMillis / 1_000));
  const [memoryText, setMemoryText] = useState(limits?.memoryMiB === undefined ? "" : String(limits.memoryMiB));
  const updateValues = (nextCpu: string, nextMemory: string) => {
    setCpuText(nextCpu);
    setMemoryText(nextMemory);
    onLimitsChange?.(liveLimitsFromText(nextCpu, nextMemory));
  };
  const cpuMax = Math.max(ceiling.cpuMillis, limits?.cpuMillis ?? 0) / 1_000;
  const memoryMax = Math.max(Math.floor(ceiling.memoryBytes / bytesPerMiB), limits?.memoryMiB ?? 0);
  const presets = clampedResourcePresets(ceiling);
  const envelope = computeResourceEnvelope({ cpuText, memoryText }, ceiling, maxRunners, isOverride ? inheritedLimits : null);
  const emptyOverride = isOverride && cpuText.trim() === "" && memoryText.trim() === "";
  const sizingBadge = envelope.sizing === "invalid" ? { tone: "critical", label: "Invalid limit" }
    : emptyOverride ? { tone: "attention", label: "Set at least one limit" }
    : envelope.sizing === "above-ceiling" ? { tone: "critical", label: "Exceeds pod maximum" }
    : envelope.sizing === "near-ceiling" ? { tone: "attention", label: "Near pod maximum" }
    : { tone: "good", label: "Right-sized" };
  const cpuOrigin = envelope.cpuSource === "pool" ? " (inherited from pool)"
    : envelope.cpuSource === "ceiling" ? (isOverride ? " (inherited from pool)" : " (pod maximum)") : "";
  const memoryOrigin = envelope.memorySource === "pool" ? " (inherited from pool)"
    : envelope.memorySource === "ceiling" ? (isOverride ? " (inherited from pool)" : " (pod maximum)") : "";

  return <>
    <label className="field">Maximum CPU (cores)
      <LimitInput name={`${prefix}Cpu`} error={errors[`${prefix}Cpu`]} type="number" min={0.001} max={cpuMax} step={0.001}
        value={cpuText} onChange={(event) => updateValues(event.target.value, memoryText)} />
    </label>
    <label className="field">Maximum memory (MiB)
      <LimitInput name={`${prefix}Memory`} error={errors[`${prefix}Memory`]} type="number" min={1} max={memoryMax} step={1}
        value={memoryText} onChange={(event) => updateValues(cpuText, event.target.value)} />
    </label>
    <div className="col-span-full grid gap-2 rounded-md border border-[var(--border)] bg-[var(--surface)] p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>Provisioned envelope</strong>
        <span className={`badge ${sizingBadge.tone}`}>{sizingBadge.label}</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Quick resource presets">
        {presets.map((preset) => {
          const active = cpuText === String(preset.cpuMillis / 1_000) && memoryText === String(preset.memoryMiB);
          return <Button key={preset.id} variant={active ? "default" : "outline"}
            className="!min-h-7 !px-2.5 !py-1 !text-xs"
            onClick={() => updateValues(String(preset.cpuMillis / 1_000), String(preset.memoryMiB))}>
            {preset.label}
          </Button>;
        })}
        {!isOverride && (cpuText !== "" || memoryText !== "") && <Button variant="outline"
          className="!min-h-7 !px-2.5 !py-1 !text-xs"
          onClick={() => updateValues("", "")}>Use pod maximum</Button>}
      </div>
      <dl className="price-list">
        <div>
          <dt>Maximum CPU</dt>
          <dd>{envelope.effectiveCpuCores !== null
            ? `${Math.round(envelope.effectiveCpuCores * 1_000) / 1_000} cores${cpuOrigin}`
            : "Invalid"}
            {envelope.cpuCeilingPercent !== null && <span className="muted font-normal"> · {envelope.cpuCeilingPercent}% of pod maximum CPU</span>}
          </dd>
        </div>
        <div>
          <dt>Maximum memory</dt>
          <dd>{envelope.effectiveMemoryMiB !== null
            ? `${envelope.effectiveMemoryMiB} MiB${memoryOrigin}`
            : "Invalid"}
            {envelope.memoryBlocks64MiB !== null && <span className="muted font-normal"> · {envelope.memoryBlocks64MiB} × 64 MiB blocks</span>}
            {envelope.memoryCeilingPercent !== null && <span className="muted font-normal"> · {envelope.memoryCeilingPercent}% of pod maximum memory</span>}
          </dd>
        </div>
        {envelope.poolMaxRunners !== null && envelope.poolMaxCpuCores !== null && envelope.poolMaxMemoryMiB !== null && <div>
          <dt>Pool max envelope ({envelope.poolMaxRunners} {envelope.poolMaxRunners === 1 ? "runner" : "runners"})</dt>
          <dd>{envelope.poolMaxCpuCores} cores · {formatMemoryMiB(envelope.poolMaxMemoryMiB)}
            {envelope.poolMaxMemoryBlocks64MiB !== null && <span className="muted font-normal"> ({envelope.poolMaxMemoryBlocks64MiB} blocks)</span>}
          </dd>
        </div>}
      </dl>
    </div>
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

import { useState, type ComponentProps } from "react";
import {
  bytesPerMiB, ephemeralStorageLimitGiB, invalidRunnerLimit,
  type PodResourceCeiling, type PoolExtraContainer, type RunnerResourceLimits,
} from "../../packages/control/store/runner-resources.ts";
import {
  computeResourceEnvelope, defaultMemoryMiBForCpu, formatMemoryMiB, parseCpuCores, parseMemoryMiB, runnerSizePresets,
  type ResourceEnvelopeSummary, type ResourcePreset,
} from "./runner-presets.ts";
import { Button } from "./ui/button.tsx";

export {
  computeResourceEnvelope, formatMemoryMiB, runnerSizePresets,
  type ResourceEnvelopeSummary, type ResourcePreset,
};

/** A limit the form refused, naming the input to mark beside its message. */
export type LimitError = Error & { field?: string };

function liveLimitsFromText(
  cpuText: string,
  memoryText: string,
  ceiling: PodResourceCeiling,
  defaultMemoryForCpu: boolean,
): RunnerResourceLimits {
  const cpuCores = parseCpuCores(cpuText);
  const explicitMemoryMiB = parseMemoryMiB(memoryText);
  const memoryMiB = explicitMemoryMiB ?? (defaultMemoryForCpu && cpuCores !== null
    ? defaultMemoryMiBForCpu(cpuCores, ceiling)?.memoryMiB ?? null
    : null);
  return {
    ...(cpuCores !== null ? { cpuMillis: Math.round(cpuCores * 1_000) } : {}),
    ...(memoryMiB !== null ? { memoryMiB } : {}),
  };
}

function LimitInput({ name, error, ...input }: ComponentProps<"input"> & { name: string; error?: string }) {
  return <>
    <input name={name} aria-invalid={error ? true : undefined} aria-describedby={error ? `${name}-error` : undefined} {...input} />
    {error && <span className="field-error" id={`${name}-error`}>{error}</span>}
  </>;
}

export function ResourceLimitFields({ ceiling, limits, prefix, errors = {}, maxRunners, isOverride = false, inheritedLimits, extraContainers, onLimitsChange }: {
  ceiling: PodResourceCeiling;
  limits?: RunnerResourceLimits;
  prefix: string;
  errors?: Partial<Record<string, string>>;
  maxRunners?: number | null;
  isOverride?: boolean;
  inheritedLimits?: RunnerResourceLimits | null;
  extraContainers?: readonly PoolExtraContainer[];
  onLimitsChange?: (limits: RunnerResourceLimits) => void;
}) {
  const [cpuText, setCpuText] = useState(limits?.cpuMillis === undefined ? "" : String(limits.cpuMillis / 1_000));
  const [memoryText, setMemoryText] = useState(limits?.memoryMiB === undefined ? "" : String(limits.memoryMiB));
  const isUntouchedLegacyCpuOnly = (nextCpu: string, nextMemory: string) => {
    if (isOverride || limits?.cpuMillis === undefined || limits.memoryMiB !== undefined || nextMemory.trim() !== "") {
      return false;
    }
    const cores = parseCpuCores(nextCpu);
    return cores !== null && Math.round(cores * 1_000) === limits.cpuMillis;
  };
  const updateValues = (nextCpu: string, nextMemory: string) => {
    setCpuText(nextCpu);
    setMemoryText(nextMemory);
    onLimitsChange?.(liveLimitsFromText(nextCpu, nextMemory, ceiling, !isOverride && !isUntouchedLegacyCpuOnly(nextCpu, nextMemory)));
  };
  const reservedCpuMillis = (extraContainers ?? []).reduce((sum, entry) => sum + (Number.isFinite(entry.cpuMillis) && entry.cpuMillis > 0 ? entry.cpuMillis : 0), 0);
  const reservedMemoryMiB = (extraContainers ?? []).reduce((sum, entry) => sum + (Number.isFinite(entry.memoryMiB) && entry.memoryMiB > 0 ? entry.memoryMiB : 0), 0);
  // Never widen input bounds above the active pod maximum (no grandfather bypass).
  const cpuMax = Math.max(0.001, (ceiling.cpuMillis - reservedCpuMillis) / 1_000);
  const memoryMax = Math.max(1, Math.floor(ceiling.memoryBytes / bytesPerMiB) - reservedMemoryMiB);
  const presets = runnerSizePresets(ceiling, { cpuMillis: reservedCpuMillis, memoryMiB: reservedMemoryMiB });
  const legacyCpuOnlyUnchanged = isUntouchedLegacyCpuOnly(cpuText, memoryText);
  const defaultMemoryForCpu = !isOverride && !legacyCpuOnlyUnchanged;
  const envelope = computeResourceEnvelope(
    { cpuText, memoryText },
    ceiling,
    maxRunners,
    isOverride ? inheritedLimits : null,
    { defaultMemoryForCpu },
  );
  const parsedCpu = parseCpuCores(cpuText);
  const cpuMemoryDefault = defaultMemoryForCpu && parsedCpu !== null && memoryText.trim() === ""
    ? defaultMemoryMiBForCpu(parsedCpu, ceiling)
    : null;
  const memoryPlaceholder = isOverride
    ? "Inherit pool limit"
    : legacyCpuOnlyUnchanged
      ? "Pod maximum (unset)"
      : cpuMemoryDefault
        ? `${cpuMemoryDefault.memoryMiB} (4 GiB/vCPU default)`
        : "4 GiB/vCPU if CPU set";
  const emptyOverride = isOverride && cpuText.trim() === "" && memoryText.trim() === "";
  const sizingBadge = envelope.sizing === "invalid" ? { tone: "critical", label: "Invalid limit" }
    : emptyOverride ? { tone: "attention", label: "Set at least one limit" }
    : envelope.sizing === "above-ceiling" ? { tone: "critical", label: "Exceeds pod maximum" }
    : envelope.sizing === "near-ceiling" ? { tone: "attention", label: "Near pod maximum" }
    : { tone: "good", label: "Right-sized" };
  const cpuOrigin = envelope.cpuSource === "pool" ? " (inherited from pool)"
    : envelope.cpuSource === "ceiling" ? (isOverride ? " (inherited from pool)" : " (pod maximum)") : "";
  const memoryOrigin = envelope.memorySource === "pool" ? " (inherited from pool)"
    : envelope.memorySource === "cpu-default"
      ? (envelope.memoryDefaultCapped ? " (4 GiB/vCPU, capped to pod maximum)" : " (default 4 GiB/vCPU)")
    : envelope.memorySource === "ceiling" ? (isOverride ? " (inherited from pool)" : " (pod maximum)") : "";

  return <>
    <label className="field">Maximum CPU (cores)
      <LimitInput name={`${prefix}Cpu`} error={errors[`${prefix}Cpu`]} type="number" min={0.001} max={cpuMax} step={0.001}
        value={cpuText} onChange={(event) => updateValues(event.target.value, memoryText)} />
    </label>
    <label className="field">Maximum memory (MiB)
      <LimitInput name={`${prefix}Memory`} error={errors[`${prefix}Memory`]} type="number" min={1} max={memoryMax} step={1}
        placeholder={memoryPlaceholder}
        value={memoryText} onChange={(event) => updateValues(cpuText, event.target.value)} />
    </label>
    <div className="col-span-full grid gap-2 rounded-md border border-[var(--border)] bg-[var(--surface)] p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>Provisioned envelope</strong>
        <span className={`badge ${sizingBadge.tone}`}>{sizingBadge.label}</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Quick resource presets">
        {presets.map((preset) => {
          const active = preset.available && cpuText === String(preset.cpuMillis / 1_000) && memoryText === String(preset.memoryMiB);
          return <Button key={preset.id} variant={active ? "default" : "outline"}
            disabled={!preset.available}
            title={preset.unavailableReason ?? preset.githubLabel}
            aria-label={preset.label}
            className="!min-h-7 !px-2.5 !py-1 !text-xs !h-auto !text-left"
            onClick={() => {
              if (!preset.available) return;
              updateValues(String(preset.cpuMillis / 1_000), String(preset.memoryMiB));
            }}>
            <span>
              {preset.name} · {preset.specLabel}{" "}
              <span className={active ? "font-normal opacity-90" : "muted font-normal"}>({preset.githubLabel})</span>
              {preset.unavailableReason && <span className="muted font-normal"> — {preset.unavailableReason}</span>}
            </span>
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
        <div>
          <dt>Temporary disk</dt>
          <dd>{ephemeralStorageLimitGiB} GiB per container <span className="muted font-normal">(fixed, wiped on replacement; smaller than GitHub&apos;s 14 GB default)</span></dd>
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
  fields: FormData,
  prefix: string,
  ceiling: PodResourceCeiling,
  saved?: RunnerResourceLimits,
  options: { defaultMemoryForCpu?: boolean } = {},
): RunnerResourceLimits {
  const cpu = String(fields.get(`${prefix}Cpu`) ?? "").trim();
  const memory = String(fields.get(`${prefix}Memory`) ?? "").trim();
  const result: RunnerResourceLimits = {};
  if (cpu) {
    const cores = Number(cpu);
    const millis = Math.round(cores * 1_000);
    result.cpuMillis = millis / 1_000 === cores ? millis : NaN;
  }
  if (memory) {
    result.memoryMiB = Number(memory);
  } else if (
    options.defaultMemoryForCpu !== false
    && result.cpuMillis !== undefined
    && Number.isSafeInteger(result.cpuMillis)
    && result.cpuMillis >= 1
    && !(saved && saved.memoryMiB === undefined && saved.cpuMillis === result.cpuMillis)
  ) {
    const defaulted = defaultMemoryMiBForCpu(result.cpuMillis / 1_000, ceiling);
    if (defaulted) result.memoryMiB = defaulted.memoryMiB;
  }
  const invalid = invalidRunnerLimit(result, ceiling);
  if (invalid === "cpuMillis") {
    throw Object.assign(new Error(`Enter CPU in increments of 0.001 cores, up to ${ceiling.cpuMillis / 1_000} cores.`), { field: `${prefix}Cpu` });
  }
  if (invalid === "memoryMiB") {
    throw Object.assign(new Error(`Enter memory as whole MiB, up to ${Math.floor(ceiling.memoryBytes / bytesPerMiB)} MiB.`), { field: `${prefix}Memory` });
  }
  return result;
}

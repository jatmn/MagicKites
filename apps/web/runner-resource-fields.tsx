import { StatusBadge } from "./ui/badge.tsx";
import { Input } from "./ui/input.tsx";
import type { StatusTone } from "./ui/badge.tsx";
import {
  detailNoteClasses,
  fieldClasses,
  priceListClasses,
  fieldErrorClasses,
} from "./ui/form-section.tsx";
import { useState, type ComponentProps } from "react";
import {
  bytesPerMiB,
  ephemeralStorageLimitGiB,
  invalidRunnerLimit,
  type PodResourceCeiling,
  type PoolExtraContainer,
  type RunnerResourceLimits,
} from "../../packages/control/store/runner-resources.ts";
import { resourceFieldLabels } from "./dashboard-labels.ts";
import {
  computeResourceEnvelope,
  defaultMemoryMiBForCpu,
  parseCpuCores,
  parseMemoryMiB,
  runnerSizePresets,
  type ResourceEnvelopeSummary,
  type ResourcePreset,
} from "./runner-presets.ts";
import { Button } from "./ui/button.tsx";
import { Panel } from "./ui/card.tsx";
import { TooltipHint } from "./ui/tooltip.tsx";
import { ActionButton } from "./ui/icon-button.tsx";
import { InfoTip } from "./ui/info-tip.tsx";
import { formatMemoryMiB } from "./format.ts";
import { useRunnerSizeCatalog } from "./runner-size-settings.ts";

export {
  computeResourceEnvelope,
  runnerSizePresets,
  type ResourceEnvelopeSummary,
  type ResourcePreset,
};

/** A limit the form refused, naming the input to mark beside its message. */
export type LimitError = Error & { field?: string };

export const runnerLimitsGuideUrl =
  "https://github.com/jatmn/MagicKites/blob/main/docs/runner-limits.md";

function liveLimitsFromText(
  cpuText: string,
  memoryText: string,
  ceiling: PodResourceCeiling,
  defaultMemoryForCpu: boolean,
): RunnerResourceLimits {
  const cpuCores = parseCpuCores(cpuText);
  const explicitMemoryMiB = parseMemoryMiB(memoryText);
  const memoryMiB =
    explicitMemoryMiB ??
    (defaultMemoryForCpu && cpuCores !== null
      ? (defaultMemoryMiBForCpu(cpuCores, ceiling)?.memoryMiB ?? null)
      : null);
  return {
    ...(cpuCores !== null ? { cpuMillis: Math.round(cpuCores * 1_000) } : {}),
    ...(memoryMiB !== null ? { memoryMiB } : {}),
  };
}

function LimitInput({
  name,
  error,
  ...input
}: ComponentProps<"input"> & { name: string; error?: string | undefined }) {
  return (
    <>
      <Input
        name={name}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${name}-error` : undefined}
        {...input}
      />
      {error && (
        <span className={fieldErrorClasses} id={`${name}-error`}>
          {error}
        </span>
      )}
    </>
  );
}

export function ResourceLimitFields({
  ceiling,
  limits,
  prefix,
  errors = {},
  maxRunners,
  isOverride = false,
  inheritedLimits,
  extraContainers,
  onLimitsChange,
}: {
  ceiling: PodResourceCeiling;
  limits?: RunnerResourceLimits | undefined;
  prefix: string;
  errors?: Partial<Record<string, string>> | undefined;
  maxRunners?: number | null | undefined;
  isOverride?: boolean | undefined;
  inheritedLimits?: RunnerResourceLimits | null | undefined;
  extraContainers?: readonly PoolExtraContainer[] | undefined;
  onLimitsChange?: ((limits: RunnerResourceLimits) => void) | undefined;
}) {
  const [cpuText, setCpuText] = useState(
    limits?.cpuMillis === undefined ? "" : String(limits.cpuMillis / 1_000),
  );
  const [memoryText, setMemoryText] = useState(
    limits?.memoryMiB === undefined ? "" : String(limits.memoryMiB),
  );
  const isUntouchedLegacyCpuOnly = (nextCpu: string, nextMemory: string) => {
    if (
      isOverride ||
      limits?.cpuMillis === undefined ||
      limits.memoryMiB !== undefined ||
      nextMemory.trim() !== ""
    ) {
      return false;
    }
    const cores = parseCpuCores(nextCpu);
    return cores !== null && Math.round(cores * 1_000) === limits.cpuMillis;
  };
  const updateValues = (nextCpu: string, nextMemory: string) => {
    setCpuText(nextCpu);
    setMemoryText(nextMemory);
    onLimitsChange?.(
      liveLimitsFromText(
        nextCpu,
        nextMemory,
        ceiling,
        !isOverride && !isUntouchedLegacyCpuOnly(nextCpu, nextMemory),
      ),
    );
  };
  const reservedCpuMillis = (extraContainers ?? []).reduce(
    (sum, entry) =>
      sum +
      (Number.isFinite(entry.cpuMillis) && entry.cpuMillis > 0
        ? entry.cpuMillis
        : 0),
    0,
  );
  const reservedMemoryMiB = (extraContainers ?? []).reduce(
    (sum, entry) =>
      sum +
      (Number.isFinite(entry.memoryMiB) && entry.memoryMiB > 0
        ? entry.memoryMiB
        : 0),
    0,
  );
  // Never widen input bounds above the active pod maximum (no grandfather bypass).
  const cpuMax = Math.max(
    0.001,
    (ceiling.cpuMillis - reservedCpuMillis) / 1_000,
  );
  const memoryMax = Math.max(
    1,
    Math.floor(ceiling.memoryBytes / bytesPerMiB) - reservedMemoryMiB,
  );
  const sizeSettings = useRunnerSizeCatalog();
  const presets = runnerSizePresets(
    ceiling,
    { cpuMillis: reservedCpuMillis, memoryMiB: reservedMemoryMiB },
    sizeSettings,
  );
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
  const cpuMemoryDefault =
    defaultMemoryForCpu && parsedCpu !== null && memoryText.trim() === ""
      ? defaultMemoryMiBForCpu(parsedCpu, ceiling)
      : null;
  const memoryPlaceholder = isOverride
    ? "Use pool limit"
    : legacyCpuOnlyUnchanged
      ? "Bunny's maximum (not set)"
      : cpuMemoryDefault
        ? `${cpuMemoryDefault.memoryMiB} (4 GB/core default)`
        : "4 GB/core if CPU set";
  const emptyOverride =
    isOverride && cpuText.trim() === "" && memoryText.trim() === "";
  const sizingBadge: { tone: StatusTone; label: string } =
    envelope.sizing === "invalid"
      ? { tone: "critical", label: resourceFieldLabels.invalidLimit }
      : emptyOverride
        ? { tone: "attention", label: "Set at least one limit" }
        : envelope.sizing === "above-ceiling"
          ? { tone: "critical", label: resourceFieldLabels.aboveMax }
          : envelope.sizing === "near-ceiling"
            ? { tone: "attention", label: resourceFieldLabels.closeToMax }
            : { tone: "good", label: resourceFieldLabels.goodSize };
  const cpuOrigin =
    envelope.cpuSource === "pool"
      ? " (from pool)"
      : envelope.cpuSource === "ceiling"
        ? isOverride
          ? " (from pool)"
          : " (Bunny's maximum)"
        : "";
  const memoryOrigin =
    envelope.memorySource === "pool"
      ? " (from pool)"
      : envelope.memorySource === "cpu-default"
        ? envelope.memoryDefaultCapped
          ? " (4 GB/core, limited to Bunny's maximum)"
          : " (default 4 GB/core)"
        : envelope.memorySource === "ceiling"
          ? isOverride
            ? " (from pool)"
            : " (Bunny's maximum)"
          : "";

  const sizesLabelId = `${prefix}-quick-sizes`;

  return (
    <>
      <div className="col-span-full grid min-w-0 gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-[length:var(--text-sm)] font-semibold text-[var(--ink)]">
            <span id={sizesLabelId}>{resourceFieldLabels.quickSizes}</span>
            <InfoTip text={resourceFieldLabels.runnerLimitsNote} />
          </span>
          <span className="flex flex-wrap items-center gap-3 text-[length:var(--text-xs)]">
            <a
              href={runnerLimitsGuideUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              {resourceFieldLabels.runnerLimitsGuideLink}
            </a>
            {!isOverride && (cpuText !== "" || memoryText !== "") && (
              <ActionButton
                icon="reset"
                variant="outline"
                size="xs"
                onClick={() => updateValues("", "")}
              >
                {resourceFieldLabels.useBunnyMax}
              </ActionButton>
            )}
          </span>
        </div>
        <div
          className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8.5rem),1fr))] gap-1.5"
          role="group"
          aria-labelledby={sizesLabelId}
        >
          {presets.map((preset) => {
            const active =
              preset.available &&
              cpuText === String(preset.cpuMillis / 1_000) &&
              memoryText === String(preset.memoryMiB);
            return (
              <TooltipHint
                key={preset.id}
                text={
                  preset.unavailableReason ??
                  preset.tooltip ??
                  preset.githubLabel
                }
              >
                <Button
                  variant={active ? "default" : "outline"}
                  size="choice"
                  aria-pressed={active}
                  disabled={!preset.available}
                  aria-label={preset.label}
                  onClick={() => {
                    if (!preset.available) return;
                    updateValues(
                      String(preset.cpuMillis / 1_000),
                      String(preset.memoryMiB),
                    );
                  }}
                >
                  <span>{preset.name}</span>
                  <span className="font-normal">{preset.specLabel}</span>
                </Button>
              </TooltipHint>
            );
          })}
        </div>
      </div>
      <label className={fieldClasses}>
        {resourceFieldLabels.cpuLimitCores}
        <LimitInput
          name={`${prefix}Cpu`}
          error={errors[`${prefix}Cpu`]}
          type="number"
          min={0.001}
          max={cpuMax}
          step={0.001}
          value={cpuText}
          onChange={(event) => updateValues(event.target.value, memoryText)}
        />
      </label>
      <label className={fieldClasses}>
        {resourceFieldLabels.memoryLimitMb}
        <LimitInput
          name={`${prefix}Memory`}
          error={errors[`${prefix}Memory`]}
          type="number"
          min={1}
          max={memoryMax}
          step={1}
          placeholder={memoryPlaceholder}
          value={memoryText}
          onChange={(event) => updateValues(cpuText, event.target.value)}
        />
      </label>
      <div className="col-span-full grid min-w-0">
        <Panel data-panel="resulting-size">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong>{resourceFieldLabels.resultingSize}</strong>
            <StatusBadge tone={sizingBadge.tone}>
              {sizingBadge.label}
            </StatusBadge>
          </div>
          <dl className={priceListClasses}>
            <div>
              <dt>{resourceFieldLabels.cpuEachGets}</dt>
              <dd>
                {envelope.effectiveCpuCores !== null
                  ? `${Math.round(envelope.effectiveCpuCores * 1_000) / 1_000} ${envelope.effectiveCpuCores === 1 ? "core" : "cores"}${cpuOrigin}`
                  : "Invalid"}
                {envelope.cpuCeilingPercent !== null && (
                  <span className={detailNoteClasses}>
                    {envelope.cpuCeilingPercent}% of Bunny&apos;s maximum CPU
                  </span>
                )}
              </dd>
            </div>
            <div>
              <dt>{resourceFieldLabels.memoryEachGets}</dt>
              <dd>
                {envelope.effectiveMemoryMiB !== null
                  ? `${formatMemoryMiB(envelope.effectiveMemoryMiB)}${memoryOrigin}`
                  : "Invalid"}
                {(envelope.memoryBlocks64MiB !== null ||
                  envelope.memoryCeilingPercent !== null) && (
                  <span className={detailNoteClasses}>
                    {[
                      envelope.memoryBlocks64MiB !== null &&
                        `${envelope.memoryBlocks64MiB} × 64 MB blocks`,
                      envelope.memoryCeilingPercent !== null &&
                        `${envelope.memoryCeilingPercent}% of Bunny's maximum memory`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                )}
              </dd>
            </div>
            <div>
              <dt className="flex items-center gap-1.5">
                {resourceFieldLabels.tempDiskLabel}
                <InfoTip text={resourceFieldLabels.tempDiskTooltip} />
              </dt>
              <dd>
                {ephemeralStorageLimitGiB} GB per runner
                <span className={detailNoteClasses}>
                  {resourceFieldLabels.tempDiskNote}
                </span>
              </dd>
            </div>
            {envelope.poolMaxRunners !== null &&
              envelope.poolMaxCpuCores !== null &&
              envelope.poolMaxMemoryMiB !== null && (
                <div>
                  <dt>
                    Pool total ({envelope.poolMaxRunners}{" "}
                    {envelope.poolMaxRunners === 1 ? "runner" : "runners"})
                  </dt>
                  <dd>
                    {envelope.poolMaxCpuCores}{" "}
                    {envelope.poolMaxCpuCores === 1 ? "core" : "cores"} ·{" "}
                    {formatMemoryMiB(envelope.poolMaxMemoryMiB)}
                    {envelope.poolMaxMemoryBlocks64MiB !== null && (
                      <span className={detailNoteClasses}>
                        {envelope.poolMaxMemoryBlocks64MiB} × 64 MB blocks
                      </span>
                    )}
                  </dd>
                </div>
              )}
          </dl>
        </Panel>
      </div>
    </>
  );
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
    options.defaultMemoryForCpu !== false &&
    result.cpuMillis !== undefined &&
    Number.isSafeInteger(result.cpuMillis) &&
    result.cpuMillis >= 1 &&
    !(
      saved &&
      saved.memoryMiB === undefined &&
      saved.cpuMillis === result.cpuMillis
    )
  ) {
    const defaulted = defaultMemoryMiBForCpu(result.cpuMillis / 1_000, ceiling);
    if (defaulted) result.memoryMiB = defaulted.memoryMiB;
  }
  const invalid = invalidRunnerLimit(result, ceiling);
  if (invalid === "cpuMillis") {
    throw Object.assign(
      new Error(
        `Enter CPU in increments of 0.001 cores, up to ${ceiling.cpuMillis / 1_000} cores.`,
      ),
      { field: `${prefix}Cpu` },
    );
  }
  if (invalid === "memoryMiB") {
    throw Object.assign(
      new Error(
        `Enter memory as whole MB, up to ${Math.floor(ceiling.memoryBytes / bytesPerMiB)} MB.`,
      ),
      { field: `${prefix}Memory` },
    );
  }
  return result;
}

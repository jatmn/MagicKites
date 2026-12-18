import { StatusBadge } from "./ui/badge.tsx";
import { Input } from "./ui/input.tsx";
import type { StatusTone } from "./ui/badge.tsx";
import {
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

  return (
    <>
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
      <div className="col-span-full grid gap-2 rounded-md border border-[var(--border)] bg-[var(--surface)] p-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>{resourceFieldLabels.resultingSize}</strong>
          <StatusBadge tone={sizingBadge.tone}>{sizingBadge.label}</StatusBadge>
        </div>
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label="Quick runner sizes"
        >
          {presets.map((preset) => {
            const active =
              preset.available &&
              cpuText === String(preset.cpuMillis / 1_000) &&
              memoryText === String(preset.memoryMiB);
            return (
              <Button
                key={preset.id}
                variant={active ? "default" : "outline"}
                disabled={!preset.available}
                title={
                  preset.unavailableReason ??
                  preset.tooltip ??
                  preset.githubLabel
                }
                aria-label={preset.label}
                size="xs"
                onClick={() => {
                  if (!preset.available) return;
                  updateValues(
                    String(preset.cpuMillis / 1_000),
                    String(preset.memoryMiB),
                  );
                }}
              >
                <span className="text-left">
                  {preset.name} · {preset.specLabel}{" "}
                  <span
                    className={
                      active ? "font-normal opacity-90" : "muted font-normal"
                    }
                  >
                    ({preset.githubLabel})
                  </span>
                  {preset.unavailableReason && (
                    <span className="font-normal text-[var(--muted)]">
                      {" "}
                      — {preset.unavailableReason}
                    </span>
                  )}
                </span>
              </Button>
            );
          })}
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
        </div>
        <dl className={priceListClasses}>
          <div>
            <dt>{resourceFieldLabels.cpuEachGets}</dt>
            <dd>
              {envelope.effectiveCpuCores !== null
                ? `${Math.round(envelope.effectiveCpuCores * 1_000) / 1_000} ${envelope.effectiveCpuCores === 1 ? "core" : "cores"}${cpuOrigin}`
                : "Invalid"}
              {envelope.cpuCeilingPercent !== null && (
                <span className="font-normal text-[var(--muted)]">
                  {" "}
                  · {envelope.cpuCeilingPercent}% of Bunny&apos;s maximum CPU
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
              {envelope.memoryBlocks64MiB !== null && (
                <span className="font-normal text-[var(--muted)]">
                  {" "}
                  · {envelope.memoryBlocks64MiB} × 64 MB blocks
                </span>
              )}
              {envelope.memoryCeilingPercent !== null && (
                <span className="font-normal text-[var(--muted)]">
                  {" "}
                  · {envelope.memoryCeilingPercent}% of Bunny&apos;s maximum
                  memory
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt>
              {resourceFieldLabels.tempDiskLabel}{" "}
              <InfoTip text={resourceFieldLabels.tempDiskTooltip} />
            </dt>
            <dd>
              {ephemeralStorageLimitGiB} GB per runner{" "}
              <span className="font-normal text-[var(--muted)]">
                (fixed, wiped when the runner stops; smaller than GitHub&apos;s
                14 GB default)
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
                    <span className="font-normal text-[var(--muted)]">
                      {" "}
                      ({envelope.poolMaxMemoryBlocks64MiB} blocks)
                    </span>
                  )}
                </dd>
              </div>
            )}
        </dl>
        <div className="flex items-center gap-2">
          <InfoTip text={resourceFieldLabels.runnerLimitsNote} />{" "}
          <a
            href={runnerLimitsGuideUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            {resourceFieldLabels.runnerLimitsGuideLink}
          </a>
        </div>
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

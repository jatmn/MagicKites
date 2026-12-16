import { useId } from "react";
import {
  defaultMaxReplicasPerAppPerRegion,
  formatCores,
  formatMemoryMiB,
  maxRunnerSlot,
  planRunnerPacking,
  podPackingLimitsFromCeiling,
  type PodResourceCeiling,
  type PoolExtraContainer,
  type RunnerResourceLimits,
} from "../../packages/control/store/runner-resources.ts";
import { packingPlanLabels } from "./dashboard-labels.ts";
import { InfoTip } from "./ui/info-tip.tsx";

export interface RunnerPackingPreviewProps {
  runnerCount: number | null;
  runnerLimits?: RunnerResourceLimits | undefined;
  extraContainers?: readonly PoolExtraContainer[] | undefined;
  region?: string | undefined;
  ceiling: PodResourceCeiling;
  maxReplicasPerAppPerRegion?: number | undefined;
  /** Parsed numeric maxRunnersPerPod (used when not editing via maxRunnersPerPodText). */
  maxRunnersPerPod?: number | undefined;
  /** Controlled text value for the optional "Max runners per group" input. */
  maxRunnersPerPodText?: string | undefined;
  maxRunnersPerPodError?: string | undefined;
  maxRunnersPerPodInputName?: string | undefined;
  disabled?: boolean | undefined;
  onMaxRunnersPerPodChange?: ((value: string) => void) | undefined;
  onMaxRunnersPerPodBlur?: ((value: string) => void) | undefined;
}

export function parseMaxRunnersPerPodText(raw: string): {
  value?: number;
  error?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const parsed = Number(trimmed);
  if (
    !/^\d+$/.test(trimmed) ||
    !Number.isSafeInteger(parsed) ||
    parsed < 1 ||
    parsed > maxRunnerSlot
  ) {
    return {
      error: `Enter a whole number from 1 to ${maxRunnerSlot}, or leave blank.`,
    };
  }
  return { value: parsed };
}

export function RunnerPackingPreview({
  runnerCount,
  runnerLimits,
  extraContainers,
  region,
  ceiling,
  maxReplicasPerAppPerRegion = defaultMaxReplicasPerAppPerRegion,
  maxRunnersPerPod,
  maxRunnersPerPodText,
  maxRunnersPerPodError,
  maxRunnersPerPodInputName,
  disabled = false,
  onMaxRunnersPerPodChange,
  onMaxRunnersPerPodBlur,
}: RunnerPackingPreviewProps) {
  const inputId = useId();
  const parsedFromText =
    maxRunnersPerPodText !== undefined
      ? parseMaxRunnersPerPodText(maxRunnersPerPodText)
      : undefined;
  const effectiveMaxRunnersPerPod = parsedFromText
    ? parsedFromText.value
    : maxRunnersPerPod;
  const inputError = maxRunnersPerPodError ?? parsedFromText?.error;

  const sidecars = (extraContainers ?? [])
    .filter(
      (entry) =>
        Number.isFinite(entry.cpuMillis) &&
        entry.cpuMillis >= 1 &&
        Number.isFinite(entry.memoryMiB) &&
        entry.memoryMiB >= 1,
    )
    .map(({ name, cpuMillis, memoryMiB }) => ({ name, cpuMillis, memoryMiB }));

  const plan =
    runnerCount !== null && runnerCount >= 0
      ? planRunnerPacking({
          runnerCount,
          ...(runnerLimits?.cpuMillis !== undefined
            ? { cpuMillis: runnerLimits.cpuMillis }
            : {}),
          ...(runnerLimits?.memoryMiB !== undefined
            ? { memoryMiB: runnerLimits.memoryMiB }
            : {}),
          extraContainers: sidecars,
          ...(region !== undefined ? { region } : {}),
          ...(effectiveMaxRunnersPerPod !== undefined
            ? { maxRunnersPerPod: effectiveMaxRunnersPerPod }
            : {}),
          limits: podPackingLimitsFromCeiling(
            ceiling,
            maxReplicasPerAppPerRegion,
          ),
        })
      : null;

  const showInput =
    onMaxRunnersPerPodChange !== undefined ||
    maxRunnersPerPodInputName !== undefined;
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;

  return (
    <div
      className="grid gap-2 rounded-md border border-[var(--border)] bg-[var(--surface)] p-3 text-xs"
      aria-label={packingPlanLabels.heading}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>
          {packingPlanLabels.heading}{" "}
          <InfoTip text={packingPlanLabels.headingTooltip} />
        </strong>
        {plan && (
          <span className={`badge ${plan.ok ? "good" : "critical"}`}>
            {plan.ok
              ? packingPlanLabels.readyBadge
              : packingPlanLabels.cannotFitBadge}
          </span>
        )}
      </div>

      {showInput && (
        <div className="field">
          <label htmlFor={inputId}>
            {packingPlanLabels.maxRunnersPerGroupLabel}{" "}
            <InfoTip text={packingPlanLabels.maxRunnersPerGroupTooltip} />
          </label>
          <input
            id={inputId}
            name={maxRunnersPerPodInputName}
            type="number"
            min={1}
            max={maxRunnerSlot}
            step={1}
            disabled={disabled}
            placeholder={packingPlanLabels.maxRunnersPerGroupPlaceholder}
            value={
              maxRunnersPerPodText ??
              (maxRunnersPerPod !== undefined ? String(maxRunnersPerPod) : "")
            }
            aria-invalid={inputError ? true : undefined}
            aria-describedby={inputError ? `${hintId} ${errorId}` : hintId}
            onChange={(event) => onMaxRunnersPerPodChange?.(event.target.value)}
            onBlur={(event) => onMaxRunnersPerPodBlur?.(event.target.value)}
          />
          <p className="muted field-hint" id={hintId}>
            {packingPlanLabels.maxRunnersPerGroupHint}
          </p>
          {inputError && (
            <p className="field-error" id={errorId}>
              {inputError}
            </p>
          )}
        </div>
      )}

      {!plan && <p className="muted m-0">{packingPlanLabels.emptyHint}</p>}

      {plan && !plan.ok && (
        <div className="notice" data-tone="error" role="alert">
          {plan.message}
        </div>
      )}

      {plan && plan.ok && plan.totalRunners === 0 && (
        <p className="muted m-0">{packingPlanLabels.emptyHint}</p>
      )}

      {plan && plan.ok && plan.totalRunners > 0 && (
        <>
          <dl className="price-list">
            <div>
              <dt>{packingPlanLabels.appsLabel}</dt>
              <dd>
                {plan.totalApps} {plan.totalApps === 1 ? "app" : "apps"}
              </dd>
            </div>
            <div>
              <dt>
                {packingPlanLabels.scaleStepLabel}{" "}
                <InfoTip text={packingPlanLabels.scaleStepTooltip} />
              </dt>
              <dd>
                {plan.runnersPerPod}{" "}
                {plan.runnersPerPod === 1 ? "runner" : "runners"} per unit
                {plan.remainderRunners > 0 && (
                  <span className="muted font-normal">
                    {" "}
                    ({plan.remainderRunners}{" "}
                    {plan.remainderRunners === 1 ? "runner" : "runners"} in
                    remainder unit)
                  </span>
                )}
              </dd>
            </div>
            <div>
              <dt>{packingPlanLabels.totalUnitsLabel}</dt>
              <dd>
                {plan.totalPods} {plan.totalPods === 1 ? "unit" : "units"}
                <span className="muted font-normal">
                  {" "}
                  ({plan.totalRunners}{" "}
                  {plan.totalRunners === 1 ? "runner" : "runners"} max)
                </span>
              </dd>
            </div>
            <div>
              <dt>{packingPlanLabels.totalResourcesLabel}</dt>
              <dd>
                {formatCores(plan.totalCpuCores)} ·{" "}
                {formatMemoryMiB(plan.totalMemoryMiB)}
              </dd>
            </div>
          </dl>
          <ul className="m-0 grid gap-1 pl-4">
            {plan.apps.map((app) => (
              <li key={app.index}>
                <strong>
                  App {app.index}
                  {app.role === "remainder" ? " (remainder)" : ""}:
                </strong>{" "}
                {app.containersPerPod}{" "}
                {app.containersPerPod === 1 ? "runner" : "runners"} per unit
                {app.sidecarContainersPerPod > 0 && (
                  <>
                    {" "}
                    (+ {app.sidecarContainersPerPod} extra{" "}
                    {app.sidecarContainersPerPod === 1 ? "service" : "services"}
                    )
                  </>
                )}
                {" × "}
                {app.replicas} {app.replicas === 1 ? "replica" : "replicas"} ={" "}
                {app.runners} {app.runners === 1 ? "runner" : "runners"}{" "}
                <span className="muted">
                  ({formatCores(app.podCpuCores)} ·{" "}
                  {formatMemoryMiB(app.podMemoryMiB)} per unit)
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

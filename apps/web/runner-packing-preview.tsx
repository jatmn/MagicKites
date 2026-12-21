import type { RoutingBackendId } from "../../packages/control/store/contracts.ts";
import { StatusBadge } from "./ui/badge.tsx";
import { detailNoteClasses, priceListClasses } from "./ui/form-section.tsx";
import { Alert, EmptyState, FormField, Input, Panel } from "./ui/index.ts";
import { useId } from "react";
import {
  defaultMaxReplicasPerAppPerRegion,
  maxRunnerSlot,
  planRunnerPacking,
  podPackingLimitsFromCeiling,
  type PodResourceCeiling,
  type PoolExtraContainer,
  type RunnerResourceLimits,
} from "../../packages/control/store/runner-resources.ts";
import { packingPlanLabels } from "./dashboard-labels.ts";
import { InfoTip } from "./ui/info-tip.tsx";
import { formatCores, formatMemoryMiB } from "./format.ts";

export interface RunnerPackingPreviewProps {
  routingBackend?: RoutingBackendId;
  runnerCount: number | null;
  runnerLimits?: RunnerResourceLimits | undefined;
  extraContainers?: readonly PoolExtraContainer[] | undefined;
  region?: string | undefined;
  additionalRegions?: readonly string[] | undefined;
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
  routingBackend = "buildkite",
  runnerCount,
  runnerLimits,
  extraContainers,
  region,
  additionalRegions,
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
  const supervised = routingBackend !== "buildkite";
  const parsedFromText =
    !supervised && maxRunnersPerPodText !== undefined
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
          routingBackend,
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
    !supervised &&
    (onMaxRunnersPerPodChange !== undefined ||
      maxRunnersPerPodInputName !== undefined);
  const errorId = `${inputId}-error`;

  return (
    <Panel data-panel="planned-layout">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="flex items-center gap-1.5">
          {packingPlanLabels.heading}
          <InfoTip
            text={
              supervised
                ? "One runner per app. Each GitHub or shared runner needs its own supervisor credential."
                : packingPlanLabels.headingTooltip
            }
          />
        </strong>
        {plan && (
          <StatusBadge tone={plan.ok ? "good" : "critical"}>
            {plan.ok
              ? packingPlanLabels.readyBadge
              : packingPlanLabels.cannotFitBadge}
          </StatusBadge>
        )}
      </div>

      {showInput && (
        <FormField
          label={packingPlanLabels.maxRunnersPerGroupLabel}
          htmlFor={inputId}
          error={inputError}
          help={packingPlanLabels.maxRunnersPerGroupTooltip}
        >
          <Input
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
            aria-describedby={
              inputError ? `${errorId} ${inputId}-help` : `${inputId}-help`
            }
            onChange={(event) => onMaxRunnersPerPodChange?.(event.target.value)}
            onBlur={(event) => onMaxRunnersPerPodBlur?.(event.target.value)}
          />
        </FormField>
      )}

      {(!plan || (plan.ok && !plan.totalRunners)) && (
        <EmptyState message={packingPlanLabels.emptyHint} />
      )}
      {plan && !plan.ok && <Alert tone="critical">{plan.message}</Alert>}

      {plan && plan.ok && plan.totalRunners > 0 && (
        <dl className={priceListClasses}>
          <div>
            <dt>{packingPlanLabels.appsLabel}</dt>
            <dd>
              {plan.totalApps} {plan.totalApps === 1 ? "app" : "apps"}
            </dd>
          </div>
          <div>
            <dt className="flex items-center gap-1.5">
              {packingPlanLabels.scaleStepLabel}
              {!supervised && (
                <InfoTip text={packingPlanLabels.scaleStepTooltip} />
              )}
            </dt>
            <dd>
              {plan.runnersPerPod}{" "}
              {plan.runnersPerPod === 1 ? "runner" : "runners"} per unit
              {plan.remainderRunners > 0 && (
                <span className={detailNoteClasses}>
                  {plan.remainderRunners}{" "}
                  {plan.remainderRunners === 1 ? "runner" : "runners"} in
                  remainder unit
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt>{packingPlanLabels.totalUnitsLabel}</dt>
            <dd>
              {plan.totalPods} {plan.totalPods === 1 ? "unit" : "units"}
              <span className={detailNoteClasses}>
                {plan.totalRunners}{" "}
                {plan.totalRunners === 1 ? "runner" : "runners"} max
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
          {plan.region && !!additionalRegions?.length && (
            <div>
              <dt className="flex items-center gap-1.5">
                {packingPlanLabels.placement}
                <InfoTip text="These totals cover the whole pool. The manager places each new app in the region with the fewest occupied runner slots, using the order shown to break ties. Some regions may receive no apps." />
              </dt>
              <dd>
                {[plan.region, ...additionalRegions].join(", ")}
                <span className={detailNoteClasses}>
                  {supervised
                    ? packingPlanLabels.perApp
                    : packingPlanLabels.packedPlacement}
                </span>
              </dd>
            </div>
          )}
          {plan.apps.slice(0, supervised ? 1 : undefined).map((app) => (
            <div key={app.index}>
              <dt>
                {supervised ? "Each app" : `App ${app.index}`}
                {app.role === "remainder" ? " (remainder)" : ""}
              </dt>
              <dd>
                {app.runners} {app.runners === 1 ? "runner" : "runners"}
                <span className={detailNoteClasses}>
                  {app.replicas} {app.replicas === 1 ? "replica" : "replicas"} ×{" "}
                  {app.containersPerPod}{" "}
                  {app.containersPerPod === 1 ? "runner" : "runners"} per unit
                  {app.sidecarContainersPerPod > 0 &&
                    ` + ${app.sidecarContainersPerPod} extra ${app.sidecarContainersPerPod === 1 ? "service" : "services"}`}
                </span>
                <span className={detailNoteClasses}>
                  {formatCores(app.podCpuCores)} ·{" "}
                  {formatMemoryMiB(app.podMemoryMiB)} per unit
                </span>
              </dd>
            </div>
          ))}
        </dl>
      )}
    </Panel>
  );
}

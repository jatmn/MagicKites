import {
  bytesPerMiB,
  DEFAULT_RUNNER_IMAGE_VARIANT,
  estimatePersistentVolumeMonthlyUsd,
  persistentVolumeThroughputMBps,
  runnerImageVariantDefinition,
} from "../../packages/control/store/runner-resources.ts";
import {
  Component,
  createRef,
  memo,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { describePolicyIssues } from "../../packages/control/activity/policy.ts";
import { describeInventoryFailure } from "./activity-model.ts";
import { commandStripLabels, fleetSummaryLabels } from "./analytics-labels.ts";
import { fleetLabels, shellLabels } from "./dashboard-labels.ts";
import {
  bytes,
  containerStatusLabel,
  cores,
  count,
  describeProviderAuthIssue,
  displayAgent,
  downloadTextFile,
  formatDuration,
  formatStaleLifecycleLabel,
  matchesPoolAgent,
  metricFraction,
  poolDetailCounts,
  poolLimitEnforcement,
  poolOverview,
  poolStateLabels,
  type PoolState,
  resolveRowLifecycle,
  rowHealthBadges,
  rowNeedsAttention,
  runnerConfiguredLimits,
  runnerLimitEnforcement,
  runnerSizeLabel,
  runnerVersion,
  runnersToCsv,
  runnersToJson,
  safeJobUrl,
  sameRunnerRow,
  selectRows,
  type ContainerRow,
  type Filters,
  type FleetResponse,
  type Job,
  type LifecycleTone,
  type Pool,
  type QuickStatusFilter,
  type RunnerLifecycle,
  type RunnerState,
  type SortField,
} from "./fleet-model.ts";
import {
  dashboardHref,
  fleetPeriods,
  type FleetPeriod,
} from "./dashboard-navigation.ts";
import { Icon } from "./icons.tsx";
import {
  formatWaitSeconds,
  safeExternalJobUrl,
  type JobsResponse,
  type PoolQueueSummaryView,
  type PoolCurrentJobView,
} from "./jobs-model.ts";
import { PoolOverview } from "./pool-overview.tsx";
import { PoolHealthDetail } from "./pool-health.tsx";
import { Card, CardTitle } from "./ui/card.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { InfoTip, MissingDash } from "./ui/info-tip.tsx";

const clockListeners = new Set<() => void>();
let clockNow = Date.now();
let clockTimer: ReturnType<typeof setInterval> | undefined;

function tickClock() {
  if (typeof document !== "undefined" && document.hidden) return;
  clockNow = Date.now();
  for (const listener of clockListeners) listener();
}

function subscribeClock(listener: () => void) {
  clockListeners.add(listener);
  if (clockListeners.size === 1) {
    clockNow = Date.now();
    clockTimer = setInterval(tickClock, 1_000);
    if (typeof document !== "undefined")
      document.addEventListener("visibilitychange", tickClock);
  }
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0) {
      clearInterval(clockTimer);
      clockTimer = undefined;
      if (typeof document !== "undefined")
        document.removeEventListener("visibilitychange", tickClock);
    }
  };
}

export function useSecondClock(): number {
  return useSyncExternalStore(
    subscribeClock,
    () => clockNow,
    () => Date.now(),
  );
}

export const stateStyles: Record<RunnerState, LifecycleTone> = {
  Queued: "inactive",
  "Creating runner": "active",
  "Pulling image": "active",
  Booting: "active",
  "Connecting to Buildkite": "active",
  "Waiting for check-in": "active",
  Idle: "good",
  Reserved: "active",
  "Running job": "active",
  "Shutting down": "attention",
  Stopped: "inactive",
  Failed: "critical",
  "Status unavailable": "",
};
const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
const percent = new Intl.NumberFormat(undefined, {
  style: "percent",
  maximumFractionDigits: 1,
});

function formatPeriodLabel(period: FleetPeriod): string {
  return period.replace(/^(\d+)([hd])$/, "$1 $2");
}

export function formatUsage(
  value: number | null,
  limit: number | null,
  format: (n: number | null) => string,
) {
  if (limit === null) return value === null ? "—" : format(value);
  const formatted = `${value === null ? "—" : format(value)} / ${format(limit)}`;
  return value !== null && limit > 0
    ? `${formatted} (${percent.format(value / limit)})`
    : formatted;
}

export function FleetPeriodPicker({
  period,
  onChange,
}: {
  period: FleetPeriod;
  onChange: (period: FleetPeriod) => void;
}) {
  return (
    <div
      className="quick-filters fleet-period-picker"
      role="group"
      aria-label="Job count period"
    >
      {fleetPeriods.map((option) => (
        <button
          key={option}
          type="button"
          className="filter-pill"
          aria-pressed={period === option}
          onClick={() => onChange(option)}
        >
          {formatPeriodLabel(option)}
        </button>
      ))}
    </div>
  );
}

export function LimitAttentionBadge({
  ratio,
  metric,
}: {
  ratio: number | null;
  metric: "cpu" | "ram";
}) {
  if (ratio === null || !Number.isFinite(ratio) || ratio <= 0.9) return null;
  const pct = Math.round(ratio * 100);
  const name = metric === "cpu" ? "CPU" : "Memory";
  const over = ratio > 1;
  return (
    <Badge
      label={over ? "Over limit" : "Near limit"}
      tone={over ? "critical" : "attention"}
      title={`${name} use is at ${pct}% of the set limit`}
    />
  );
}

export function Badge({
  label,
  tone,
  title,
}: {
  label: string;
  tone?: string | undefined;
  title?: string | undefined;
}) {
  return (
    <span className={tone ? `badge ${tone}` : "badge"} title={title}>
      {label}
    </span>
  );
}

export function LocalTime({ value }: { value: number | null }) {
  if (value === null || !Number.isFinite(new Date(value).getTime()))
    return <MissingDash reason="Not reported" />;
  return (
    <time dateTime={new Date(value).toISOString()}>
      {dateTime.format(value)}
    </time>
  );
}

export function Stat({
  label,
  help,
  children,
}: {
  label: string;
  help?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div>
      <dt>
        {label}
        {help && (
          <>
            {" "}
            <InfoTip text={help} />
          </>
        )}
      </dt>
      <dd>{children}</dd>
    </div>
  );
}

export function MetricTrack({
  metric,
  label,
  value,
  limit,
  format,
}: {
  metric: "cpu" | "ram" | "jobs";
  label: string;
  value: number | null;
  limit: number | null;
  format: (n: number | null) => string;
}) {
  const fraction = metricFraction(value, limit);
  return fraction === null ? null : (
    <meter
      className="metric-track"
      data-metric={metric}
      min={0}
      max={1}
      value={fraction}
      aria-label={label}
      aria-valuetext={`${format(value)} of ${format(limit)}`}
    />
  );
}

function TotalCard({
  title,
  help,
  value,
  valueTitle,
  badge,
  details,
  chart,
  headerExtra,
}: {
  title: string;
  help?: string | undefined;
  value: string;
  valueTitle?: string | undefined;
  badge?: ReactNode;
  details: Record<string, string>;
  chart?: ReactNode;
  headerExtra?: ReactNode;
}) {
  return (
    <article className="total">
      <div className="total-head">
        <h2>
          {title}
          {help && (
            <>
              {" "}
              <InfoTip text={help} />
            </>
          )}
        </h2>
        {headerExtra}
      </div>
      <p className="total-value" title={valueTitle}>
        <span>{value}</span>
        {badge}
      </p>
      {chart}
      <dl>
        {Object.entries(details).map(([label, val]) => (
          <Stat key={label} label={label}>
            {val}
          </Stat>
        ))}
      </dl>
    </article>
  );
}

export function FleetTotals({
  values,
  period = "24h",
  onPeriodChange,
}: {
  values: FleetResponse["totals"];
  period?: FleetPeriod;
  onPeriodChange?: (period: FleetPeriod) => void;
}) {
  const agentCount = (value: number | null | undefined) =>
    value == null ? "Buildkite status unavailable" : count(value);
  const runnerCount = (value: number | null | undefined) =>
    value == null ? "No pools reporting" : count(value);
  const unreporting =
    values.unreportingPools ??
    Math.max(0, values.totalPools - values.observedPools);
  const zeroReporting = values.totalPools > 0 && values.observedPools === 0;
  const unreportingLabel =
    unreporting > 0
      ? `${unreporting} ${unreporting === 1 ? "pool" : "pools"} not reporting`
      : null;
  const jobsNow = values.jobsRunningNow ?? values.busyAgents;
  const configuredCpu = values.configuredCpuCores ?? null;
  const configuredRam = values.configuredRamBytes ?? null;
  const cpuUsedForLimit =
    configuredCpu !== null
      ? (values.configuredUsedCpuCores ?? values.cpuCores)
      : values.cpuCores;
  const ramUsedForLimit =
    configuredRam !== null
      ? (values.configuredUsedRamBytes ?? values.ramBytes)
      : values.ramBytes;
  const cpuRatio =
    cpuUsedForLimit !== null && configuredCpu !== null && configuredCpu > 0
      ? cpuUsedForLimit / configuredCpu
      : null;
  const ramRatio =
    ramUsedForLimit !== null && configuredRam !== null && configuredRam > 0
      ? ramUsedForLimit / configuredRam
      : null;
  const cpuSummary =
    cpuUsedForLimit === null
      ? "Waiting for CPU data"
      : formatUsage(cpuUsedForLimit, configuredCpu, cores);
  const ramSummary =
    ramUsedForLimit === null
      ? "Waiting for memory data"
      : formatUsage(ramUsedForLimit, configuredRam, bytes);
  const formatLimitCoverage = (
    configuredCount?: number,
    unconfiguredCount?: number,
  ): string | null => {
    if (!configuredCount || !unconfiguredCount || unconfiguredCount <= 0)
      return null;
    const total = configuredCount + unconfiguredCount;
    return `over ${count(configuredCount)} of ${count(total)} runners (${count(unconfiguredCount)} without limit)`;
  };
  const cpuCoverage = formatLimitCoverage(
    values.configuredCpuRunners,
    values.unconfiguredCpuRunners,
  );
  const ramCoverage = formatLimitCoverage(
    values.configuredRamRunners,
    values.unconfiguredRamRunners,
  );

  return (
    <>
      <TotalCard
        title={fleetSummaryLabels.activeRunners}
        help={fleetLabels.runnersSeenTooltip}
        value={runnerCount(values.activeRunners)}
        valueTitle={
          zeroReporting ? commandStripLabels.noPoolsReportingTooltip : undefined
        }
        badge={
          unreportingLabel ? (
            <Badge label={unreportingLabel} tone="attention" />
          ) : undefined
        }
        details={{
          [fleetSummaryLabels.targetRunners]:
            values.desiredRunners === null
              ? "No current scaling target"
              : count(values.desiredRunners),
          [fleetSummaryLabels.busy]: agentCount(values.busyAgents),
          [fleetSummaryLabels.idle]: agentCount(values.idleAgents),
          [fleetSummaryLabels.starting]: runnerCount(values.startingRunners),
          [fleetSummaryLabels.shuttingDown]: runnerCount(
            values.drainingRunners,
          ),
          ...(values.pausedAgents !== null && values.pausedAgents !== 0
            ? { [fleetSummaryLabels.paused]: agentCount(values.pausedAgents) }
            : {}),
          ...(values.unregisteredPods !== null && values.unregisteredPods !== 0
            ? {
                [fleetSummaryLabels.waitingForBuildkite]: runnerCount(
                  values.unregisteredPods,
                ),
              }
            : {}),
        }}
      />
      <TotalCard
        title={`${fleetSummaryLabels.jobsRun} (${formatPeriodLabel(period)})`}
        help="Completed Buildkite jobs across your pools in this period."
        headerExtra={
          onPeriodChange ? (
            <FleetPeriodPicker period={period} onChange={onPeriodChange} />
          ) : undefined
        }
        value={
          values.jobsRun == null
            ? "Job history unavailable"
            : count(values.jobsRun)
        }
        valueTitle={
          values.jobsRun == null
            ? "Completed job count isn't available right now."
            : undefined
        }
        details={{
          [fleetSummaryLabels.jobsRunningNow]: agentCount(jobsNow),
          ...(values.jobsPassed != null
            ? { Passed: agentCount(values.jobsPassed) }
            : {}),
          ...(values.jobsFailed != null
            ? { Failed: agentCount(values.jobsFailed) }
            : {}),
          ...(values.jobsCanceled != null && values.jobsCanceled > 0
            ? { Canceled: agentCount(values.jobsCanceled) }
            : {}),
          [fleetSummaryLabels.connectedRunners]: agentCount(
            values.connectedAgents,
          ),
        }}
      />
      <TotalCard
        title={fleetSummaryLabels.cpuInUse}
        help="Live CPU in use across running runners, compared to their limits."
        value={cpuSummary}
        valueTitle={
          zeroReporting
            ? commandStripLabels.noPoolsReportingTooltip
            : (cpuCoverage ?? undefined)
        }
        badge={<LimitAttentionBadge ratio={cpuRatio} metric="cpu" />}
        chart={
          <MetricTrack
            metric="cpu"
            label="Fleet CPU use compared to limit"
            value={cpuUsedForLimit}
            limit={configuredCpu}
            format={cores}
          />
        }
        details={{
          ...(configuredCpu !== null
            ? { [fleetSummaryLabels.allocated]: cores(configuredCpu) }
            : {
                "Bunny maximums":
                  values.cpuLimitCores === null
                    ? "Not reported by Bunny"
                    : cores(values.cpuLimitCores),
              }),
          ...(cpuCoverage ? { Coverage: cpuCoverage } : {}),
        }}
      />
      <TotalCard
        title={fleetSummaryLabels.memoryInUse}
        help="Live memory in use across running runners, compared to their limits."
        value={ramSummary}
        valueTitle={
          zeroReporting
            ? commandStripLabels.noPoolsReportingTooltip
            : (ramCoverage ?? undefined)
        }
        badge={<LimitAttentionBadge ratio={ramRatio} metric="ram" />}
        chart={
          <MetricTrack
            metric="ram"
            label="Fleet memory use compared to limit"
            value={ramUsedForLimit}
            limit={configuredRam}
            format={bytes}
          />
        }
        details={{
          ...(configuredRam !== null
            ? { [fleetSummaryLabels.allocated]: bytes(configuredRam) }
            : {
                "Bunny maximums":
                  values.ramLimitBytes === null
                    ? "Not reported by Bunny"
                    : bytes(values.ramLimitBytes),
              }),
          ...(ramCoverage ? { Coverage: ramCoverage } : {}),
        }}
      />
    </>
  );
}

function LiveElapsed({ since, prefix }: { since: number; prefix?: string }) {
  const now = useSecondClock();
  return (
    <span className="elapsed-time" title={new Date(since).toLocaleString()}>
      {prefix
        ? `${prefix} ${formatDuration(now - since)}`
        : formatDuration(now - since)}
    </span>
  );
}

export function JobLink({
  job,
  source,
}: {
  job: Job;
  source?: "buildkite" | "github" | undefined;
}) {
  const href = safeExternalJobUrl(job.webUrl, source);
  return href ? (
    <a
      className="job-link"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
    >
      <span>
        {job.label ||
          (source === "github"
            ? "Open job in GitHub"
            : "Open job in Buildkite")}
      </span>
      <Icon name="external" size={13} />
    </a>
  ) : (
    job.label || "Job label unavailable"
  );
}

function StaleLifecycleBadge({ lifecycle }: { lifecycle: RunnerLifecycle }) {
  const now = useSecondClock();
  const label =
    lifecycle.lastSeenAt !== null
      ? formatStaleLifecycleLabel(lifecycle.state, lifecycle.lastSeenAt, now)
      : lifecycle.label;
  const tone = lifecycle.tone ? `${lifecycle.tone} stale` : "stale";
  return (
    <Badge label={label} tone={tone} title={lifecycle.detail ?? undefined} />
  );
}

export function LifecycleBadge({ lifecycle }: { lifecycle: RunnerLifecycle }) {
  if (lifecycle.stale && lifecycle.lastSeenAt !== null) {
    return <StaleLifecycleBadge lifecycle={lifecycle} />;
  }
  return (
    <Badge
      label={lifecycle.label}
      tone={lifecycle.tone}
      title={lifecycle.detail ?? undefined}
    />
  );
}

function JobContent({
  agent,
  lifecycle,
}: {
  agent: Pick<NonNullable<ContainerRow["agent"]>, "job" | "activity"> | null;
  lifecycle?: RunnerLifecycle;
}) {
  if (agent?.job) {
    return (
      <span className="job-cell">
        <span>
          {lifecycle?.stale && "Last known: "}
          {agent.job.label || "Job label unavailable"}
        </span>
        {!lifecycle?.stale && agent.job.startedAt !== null && (
          <LiveElapsed since={agent.job.startedAt} />
        )}
      </span>
    );
  }
  if (lifecycle?.stale) return "Job status unavailable";
  if (agent?.activity === "busy" || lifecycle?.state === "Running job")
    return "Job details unavailable";
  if (
    agent?.activity === "idle" ||
    (lifecycle && lifecycle.state !== "Status unavailable")
  )
    return "No current job";
  return "Job status unavailable";
}

function QueueAgents({
  agents,
  heading = fleetLabels.unmanagedHeading,
}: {
  agents: NonNullable<Pool["queueAgents"]>;
  heading?: string;
}) {
  return (
    <section className="queue-agents">
      <h4>{heading}</h4>
      <ul>
        {agents.map((agent) => {
          const label =
            agent.supervisor && agent.paused
              ? "Paused"
              : agent.supervisor === "reserved"
                ? "Reserved"
                : agent.supervisor === "checked-in"
                  ? "Checked in"
                  : agent.paused
                    ? "Shutting down"
                    : agent.activity === "busy" || agent.job
                      ? "Running job"
                      : agent.activity === "idle"
                        ? "Idle"
                        : "Connected";
          const tone: LifecycleTone = agent.paused
            ? "attention"
            : agent.activity === "busy" || agent.job
              ? "active"
              : "good";
          return (
            <li key={agent.id}>
              <strong>{agent.name}</strong>
              <Badge label={label} tone={tone} />
              {!agent.managed && <Badge label={fleetLabels.unmanagedBadge} />}
              <small className="muted">
                {agent.region ? (
                  `Region ${agent.region}`
                ) : (
                  <MissingDash reason="Region wasn't reported by Buildkite" />
                )}
              </small>
              <small className="muted">
                {agent.managed
                  ? "Matches a pool, but Bunny didn't report a matching runner."
                  : fleetLabels.unmanagedMetricsUnavailable}
              </small>
              <small>
                Current job: <JobContent agent={agent} />
              </small>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export type PoolPowerState = { off: boolean; remaining: number };

/** The result of a pool power change. Turning on reports the scaling policy stored with the change. */
export async function powerChangeMessage(
  response: Response,
  turningOn: boolean,
): Promise<string> {
  if (response.status === 409)
    return "This pool changed while you were editing it. Check its latest status before trying again.";
  if (!response.ok) return "Couldn't turn this pool on or off.";
  if (!turningOn) return "Pool turned off. Follow shutdown progress here.";
  const { scalingPolicy } = (await response.json().catch(() => ({}))) as {
    scalingPolicy?: unknown;
  };
  if (scalingPolicy === "missing")
    return "Pool turned on. No scaling settings are saved, so no runners will start.";
  if (scalingPolicy === "invalid")
    return "Pool turned on. The saved scaling settings aren't valid, so no runners will start.";
  return scalingPolicy === "saved"
    ? "Pool turned on. Saved settings apply."
    : "Pool turned on.";
}

export type PoolWithPower = Pool & { power?: PoolPowerState };
export type PoolPowerTarget = Pick<
  PoolWithPower,
  "id" | "name" | "revision" | "power"
>;
export type PowerChanges = ReadonlyMap<
  string,
  { pending: boolean; message: string }
>;

export interface PowerControls<TPool extends PoolPowerTarget = PoolWithPower> {
  changes: PowerChanges;
  allowed: (off: boolean, id: string) => boolean;
  change: (pool: TPool, off: boolean, revision: number) => void;
  gates: FleetResponse["runnerActions"];
}

export function poolPowerBlocked(
  pool: Pick<PoolPowerTarget, "power">,
  gates: FleetResponse["runnerActions"],
): string | null {
  const power = pool.power;
  if (!power?.off || power.remaining <= 0) return null;
  if (gates?.writesEnabled === false)
    return "Runners will shut down once changes to Bunny are turned on.";
  if (gates?.missingRetirementChecks.length)
    return "The safety checks before removing runners need to pass before this pool can shut down.";
  return null;
}

export function PoolPowerSwitch<TPool extends PoolPowerTarget = PoolWithPower>({
  pool,
  controls,
}: {
  pool: TPool;
  controls?: PowerControls<TPool> | undefined;
}) {
  const { power, revision } = pool;
  if (!power) return null;
  const { off, remaining } = power;
  const state = !off ? "on" : remaining > 0 ? "draining" : "off";
  const label =
    state === "on" ? "On" : state === "draining" ? "Shutting down" : "Off";
  const pending = controls?.changes.get(pool.id)?.pending === true;
  const canToggle = Boolean(
    controls && revision !== null && controls.allowed(off, pool.id),
  );
  const detail =
    state === "draining"
      ? `Shutting down ${remaining} ${remaining === 1 ? "runner" : "runners"}`
      : undefined;
  const ariaLabel = detail
    ? `Pool ${pool.name} power (${detail})`
    : `Pool ${pool.name} power`;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={!off}
      aria-label={ariaLabel}
      aria-busy={pending || undefined}
      className="pool-power-switch"
      data-state={state}
      data-pending={pending ? "true" : undefined}
      data-readonly={!canToggle ? "true" : undefined}
      title={detail}
      disabled={!canToggle || pending}
      onClick={
        canToggle && !pending && revision !== null && controls
          ? () => controls.change(pool, off, revision)
          : undefined
      }
    >
      <span className="pool-power-track" aria-hidden="true">
        <span className="pool-power-thumb" />
      </span>
      <span className="pool-power-label">{label}</span>
    </button>
  );
}

export function PoolPowerFeedback<
  TPool extends PoolPowerTarget = PoolWithPower,
>({
  pool,
  controls,
}: {
  pool: TPool;
  controls?: PowerControls<TPool> | undefined;
}) {
  if (!pool.power) return null;
  const blocked = poolPowerBlocked(pool, controls?.gates);
  const message = controls?.changes.get(pool.id)?.message ?? "";
  return (
    <>
      {blocked && (
        <p className="notice pool-power-notice" data-tone="warning">
          {blocked}
        </p>
      )}
      <p className="muted pool-power-status" role="status">
        {message}
      </p>
    </>
  );
}

function PoolPower({
  pool,
  controls,
}: {
  pool: PoolWithPower;
  controls: PowerControls;
}) {
  if (!pool.power) return null;
  return (
    <div className="pool-power">
      <PoolPowerSwitch pool={pool} controls={controls} />
      <PoolPowerFeedback pool={pool} controls={controls} />
    </div>
  );
}

interface PoolActions {
  settings?: ((pool: Pool) => void) | undefined;
  configure?: ((pool: Pool) => void) | undefined;
  remove?: ((pool: Pool) => void) | undefined;
  deleting: ReadonlySet<string>;
  power: PowerControls;
}

function RouteBadge({ pool }: { pool: Pool }) {
  if (pool.routingBackend === "github") return <Badge label="GitHub" />;
  if (pool.routingBackend === "shared")
    return <Badge label="Shared · Buildkite and GitHub" />;
  return null;
}

export function PoolObservation({
  pool,
  includeWarnings = false,
}: {
  pool: PoolWithPower;
  includeWarnings?: boolean;
}) {
  const observed = pool.status === "observed";
  const status = !observed
    ? fleetLabels.cantCheckRunners
    : pool.observed === 0
      ? fleetLabels.noRunners
      : fleetLabels.runnersChecked;
  return (
    <span className="pool-badges">
      <RouteBadge pool={pool} />
      <Badge label={status} tone={observed ? undefined : "attention"} />
      {pool.imageVariant &&
        pool.imageVariant !== DEFAULT_RUNNER_IMAGE_VARIANT && (
          <Badge
            label={`${runnerImageVariantDefinition(pool.imageVariant).name} image`}
          />
        )}
      {pool.observationStale && (
        <Badge
          tone="attention"
          label={`Last checked ${formatDuration(pool.observationStale.ageMs)} ago`}
        />
      )}
      {pool.providerAuthErrors?.map((issue) => (
        <Badge
          key={`${issue.provider}-${issue.status}`}
          tone="critical"
          label={describeProviderAuthIssue(issue)}
        />
      ))}
      {pool.podLimitsExceeded?.length ? (
        <Badge tone="critical" label="Limits above Bunny's maximum" />
      ) : null}
      {includeWarnings && pool.control?.policyNotice && (
        <Badge tone="attention" label={fleetLabels.scalingNeedsAttention} />
      )}
      {includeWarnings && pool.control?.inventoryFailure && (
        <Badge tone="critical" label={fleetLabels.bunnyListFailed} />
      )}
    </span>
  );
}

const cpuPrecision = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 3,
});

function configuredCpu(millis: number | undefined) {
  if (millis === undefined) return "Not set";
  const value = millis / 1_000;
  return `${cpuPrecision.format(value)} ${value === 1 ? "core" : "cores"}`;
}

function configuredMemory(mib: number | undefined) {
  return mib === undefined ? "Not set" : bytes(mib * bytesPerMiB);
}

export function runnerResourceReadings(row: ContainerRow) {
  const { pod } = row;
  const limits = runnerConfiguredLimits(row);
  const configured = {
    cpuCores:
      limits.cpuCores ??
      pod.cpuLimitCores ??
      row.pool.podCeiling.cpuMillis / 1_000,
    ramBytes:
      limits.ramBytes ?? pod.ramLimitBytes ?? row.pool.podCeiling.memoryBytes,
  };
  const cpuRatio =
    pod.cpuCores !== null && configured.cpuCores > 0
      ? pod.cpuCores / configured.cpuCores
      : null;
  const ramRatio =
    pod.ramBytes !== null && configured.ramBytes > 0
      ? pod.ramBytes / configured.ramBytes
      : null;
  return {
    cpu: {
      used: pod.cpuCores,
      limit: configured.cpuCores,
      ratio: cpuRatio,
      podMaximum: limits.cpuCores === null,
      configured: configuredCpu(configured.cpuCores * 1_000),
    },
    ram: {
      used: pod.ramBytes,
      limit: configured.ramBytes,
      ratio: ramRatio,
      podMaximum: limits.ramBytes === null,
      configured: bytes(configured.ramBytes),
    },
  };
}

export function RunnerResourceReading({
  reading,
  metric,
}: {
  reading: ReturnType<typeof runnerResourceReadings>["cpu"];
  metric: "cpu" | "ram";
}) {
  const { used, limit, ratio, configured, podMaximum } = reading;
  const format = metric === "cpu" ? cores : bytes;
  return (
    <div
      className="runner-metric"
      title={`${podMaximum ? "Bunny pod maximum" : "Limit"} ${configured}`}
    >
      <span className="runner-metric-value">
        {used === null
          ? `Not reported / ${configured}`
          : formatUsage(used, limit, format)}
        <LimitAttentionBadge ratio={ratio} metric={metric} />
      </span>
      {podMaximum && <small className="muted">Bunny maximum</small>}
      <MetricTrack
        metric={metric}
        label={
          metric === "cpu"
            ? "Runner CPU use compared to limit"
            : "Runner memory use compared to limit"
        }
        value={used}
        limit={limit}
        format={format}
      />
    </div>
  );
}

export function RestartDetail({
  container,
}: {
  container: ContainerRow["container"];
}) {
  if (!container.restarts) return null;
  return (
    <small>
      {container.restartObservedAt !== undefined ? (
        <>
          Last restart detected{" "}
          <LocalTime value={container.restartObservedAt} />
        </>
      ) : (
        "Restart time unavailable"
      )}
      {" · "}
      {container.reason ??
        (container.exitCode !== null
          ? `Exit code ${container.exitCode}`
          : "Reason unavailable")}
    </small>
  );
}

function SettingsNotice({
  open,
  poolName,
  children,
}: {
  open?: (() => void) | undefined;
  poolName: string;
  children: ReactNode;
}) {
  return (
    <div className="notice policy-notice" data-tone="warning">
      <p>{children}</p>
      {open && (
        <IconButton
          icon="settings"
          size="card"
          label={`Open pool settings for ${poolName}`}
          tooltip={`Open settings for ${poolName}`}
          onClick={open}
        />
      )}
    </div>
  );
}

function poolRunningJobsFromFleet(pool: Pool): Array<{
  id: string;
  label: string;
  webUrl: string | null;
  startedAt: number | null;
  runnerName: string | null;
}> {
  const seen = new Set<string>();
  const jobs: Array<{
    id: string;
    label: string;
    webUrl: string | null;
    startedAt: number | null;
    runnerName: string | null;
  }> = [];
  for (const runner of pool.runners ?? []) {
    for (const pod of runner.pods) {
      const agent = pod.agent && pod.agent !== "unknown" ? pod.agent : null;
      if (agent?.job && !seen.has(agent.job.id)) {
        seen.add(agent.job.id);
        jobs.push({
          id: agent.job.id,
          label: agent.job.label,
          webUrl: agent.job.webUrl,
          startedAt: agent.job.startedAt,
          runnerName: runner.name,
        });
      }
    }
  }
  for (const agent of pool.queueAgents ?? []) {
    if (agent.job && !seen.has(agent.job.id)) {
      seen.add(agent.job.id);
      jobs.push({
        id: agent.job.id,
        label: agent.job.label,
        webUrl: agent.job.webUrl,
        startedAt: agent.job.startedAt,
        runnerName: agent.name,
      });
    }
  }
  return jobs;
}

function PoolCard({
  pool,
  actions,
  queueSummary,
  period = "24h",
}: {
  pool: Pool;
  actions: PoolActions;
  queueSummary?: PoolQueueSummaryView | undefined;
  period?: FleetPeriod | undefined;
}) {
  const overview = poolOverview(pool);
  const enforcement = poolLimitEnforcement(pool);
  const { settings } = actions;
  const openSettings = settings && (() => settings(pool));
  const { connected, busy } = poolDetailCounts(pool);
  const activeJobs: (Job & Pick<PoolCurrentJobView, "source">)[] = queueSummary
    ? queueSummary.currentJobs
    : poolRunningJobsFromFleet(pool);
  const leadJob = activeJobs[0] ?? null;
  const jobsPeriod = pool.jobs?.period ?? period;
  const routed =
    pool.routingBackend === "github" || pool.routingBackend === "shared";
  const jobsRunningNow = routed
    ? (queueSummary?.runningCount ?? null)
    : (pool.jobs?.runningNow ?? busy);
  const poolTotalCpu =
    overview.poolDesiredCpuCores !== null
      ? `${cores(overview.poolDesiredCpuCores)} (${count(pool.desired)} target${pool.effectiveOperatingMaximum !== undefined ? ` · max ${count(pool.effectiveOperatingMaximum)} runners` : ""})`
      : pool.effectiveOperatingMaximum !== undefined
        ? `Max ${count(pool.effectiveOperatingMaximum)} runners`
        : null;
  const poolTotalRam =
    overview.poolDesiredRamBytes !== null
      ? `${bytes(overview.poolDesiredRamBytes)} (${count(pool.desired)} target${pool.effectiveOperatingMaximum !== undefined ? ` · max ${count(pool.effectiveOperatingMaximum)} runners` : ""})`
      : pool.effectiveOperatingMaximum !== undefined
        ? `Max ${count(pool.effectiveOperatingMaximum)} runners`
        : null;
  return (
    <li className="pool-card">
      <div className="pool-heading">
        <h3>
          {pool.queue} · {pool.region}
        </h3>
        <PoolObservation pool={pool} />
      </div>
      <div className="pool-current-job" aria-label="Current job and queue">
        <div className="pool-current-job-main">
          <span className="pool-current-job-label">Current job:</span>
          {leadJob ? (
            <>
              <JobLink job={leadJob} source={leadJob.source} />
              {leadJob.startedAt !== null && (
                <LiveElapsed since={leadJob.startedAt} />
              )}
              {activeJobs.length > 1 && (
                <Badge label={`+${activeJobs.length - 1} more`} tone="active" />
              )}
            </>
          ) : routed && (!queueSummary || busy) ? (
            <Badge label="Job details unavailable" />
          ) : (
            <Badge label="Idle" tone="good" />
          )}
        </div>
        <div className="pool-current-job-queue">
          {queueSummary && (
            <>
              <Badge
                label={`Queue: ${count(queueSummary.queueDepth)}`}
                tone={queueSummary.queueDepth > 0 ? "attention" : undefined}
              />
              {queueSummary.oldestWaitSeconds !== null && (
                <Badge
                  label={`Oldest wait ${formatWaitSeconds(queueSummary.oldestWaitSeconds)}`}
                  tone={
                    queueSummary.waitThresholdExceeded ? "critical" : undefined
                  }
                />
              )}
              {queueSummary.intakePaused && (
                <Badge label="Intake paused" tone="attention" />
              )}
            </>
          )}
          <a href={dashboardHref({ section: "jobs", poolId: pool.id })}>
            Manage jobs →
          </a>
        </div>
      </div>
      <dl className="pool-details">
        <Stat label="Pool size">
          {overview.poolSize ? overview.poolSize.label : "No limit set"}
        </Stat>
        <Stat label="Runners by size">
          {pool.runners === null
            ? "Pool not reporting"
            : overview.runnersBySize.counts.length > 0
              ? overview.runnersBySize.summary
              : "None running"}
        </Stat>
        <Stat
          label={fleetSummaryLabels.targetRunners}
          help={fleetLabels.targetRunnersTooltip}
        >
          {pool.desired == null
            ? "No current scaling target"
            : count(pool.desired)}
          {pool.effectiveOperatingMaximum !== undefined && (
            <small> · max {count(pool.effectiveOperatingMaximum)}</small>
          )}
        </Stat>
        <Stat
          label={`${fleetSummaryLabels.jobsRun} (${formatPeriodLabel(jobsPeriod)})`}
        >
          {pool.jobs?.jobsRun == null
            ? "Job history unavailable"
            : count(pool.jobs.jobsRun)}
          <small>
            {jobsRunningNow !== null
              ? ` · ${count(jobsRunningNow)} running now`
              : ""}
            {pool.jobs?.passed != null && pool.jobs?.failed != null
              ? ` · ${count(pool.jobs.passed)} passed, ${count(pool.jobs.failed)} failed${pool.jobs.canceled ? `, ${count(pool.jobs.canceled)} canceled` : ""}`
              : ""}
          </small>
        </Stat>
        <Stat
          label="Runners busy / connected"
          help={fleetLabels.busyShareTooltip}
        >
          <div className="pool-metric">
            {busy == null || connected == null
              ? "Agent status unavailable"
              : `${count(busy)} / ${count(connected)}`}
            <MetricTrack
              metric="jobs"
              label="Share of connected runners that are busy"
              value={busy}
              limit={connected}
              format={count}
            />
          </div>
        </Stat>
        <Stat label={fleetLabels.poolCpuUse}>
          <div className="pool-metric">
            <span className="runner-metric-value">
              {formatUsage(overview.cpuCores, overview.cpuLimitCores, cores)}
              <LimitAttentionBadge ratio={overview.cpuRatio} metric="cpu" />
            </span>
            <small>
              Per-runner limit {configuredCpu(pool.resourceLimits?.cpuMillis)}
            </small>
            {poolTotalCpu && <small>Pool total {poolTotalCpu}</small>}
            <MetricTrack
              metric="cpu"
              label="Pool CPU use compared to limit"
              value={overview.cpuCores}
              limit={overview.cpuLimitCores}
              format={cores}
            />
          </div>
        </Stat>
        <Stat label={fleetLabels.poolMemoryUse}>
          <div className="pool-metric">
            <span className="runner-metric-value">
              {formatUsage(overview.ramBytes, overview.ramLimitBytes, bytes)}
              <LimitAttentionBadge ratio={overview.ramRatio} metric="ram" />
            </span>
            <small>
              Per-runner limit{" "}
              {configuredMemory(pool.resourceLimits?.memoryMiB)}
            </small>
            {poolTotalRam && <small>Pool total {poolTotalRam}</small>}
            <MetricTrack
              metric="ram"
              label="Pool memory use compared to limit"
              value={overview.ramBytes}
              limit={overview.ramLimitBytes}
              format={bytes}
            />
          </div>
        </Stat>
        {enforcement && (
          <Stat label="Limit enforcement">
            <Badge
              label={enforcement.label}
              tone={enforcement.tone}
              title={enforcement.title}
            />
          </Stat>
        )}
        {pool.extraContainers?.length ? (
          <Stat label="Services per runner">
            {1 + pool.extraContainers.length} (runner,{" "}
            {pool.extraContainers.map((entry) => entry.name).join(", ")})
          </Stat>
        ) : null}
        {pool.volumes?.length ? (
          <Stat label="Persistent volumes">
            {pool.volumes.reduce((sum, entry) => sum + entry.sizeGb, 0)} GB (
            {pool.volumes.length}{" "}
            {pool.volumes.length === 1 ? "volume" : "volumes"} · $
            {estimatePersistentVolumeMonthlyUsd(pool.volumes).toFixed(2)}/mo per
            runner · {persistentVolumeThroughputMBps} MB/s)
          </Stat>
        ) : null}
        {pool.remoteBuilder?.buildkitHost || pool.remoteBuilder?.dockerHost ? (
          <Stat label="Remote image builder">
            {[pool.remoteBuilder.buildkitHost, pool.remoteBuilder.dockerHost]
              .filter(Boolean)
              .join(" · ")}
            {pool.remoteBuilder.credentialsConfigured
              ? " (credentials saved)"
              : ""}
          </Stat>
        ) : null}
        <Stat label={fleetLabels.lastChecked}>
          <LocalTime value={pool.lastObservedAt} />
        </Stat>
      </dl>
      {pool.podLimitsExceeded?.length ? (
        <div className="notice policy-notice" data-tone="error" role="alert">
          <p>
            <strong>Saved limits are above Bunny's maximum.</strong> New runners
            won't start until Runner setup is updated:{" "}
            {pool.podLimitsExceeded[0]}
          </p>
          {actions.configure && (
            <IconButton
              icon="wrench"
              size="card"
              label={`${fleetLabels.runnerSetup} for ${pool.name}`}
              tooltip={`${fleetLabels.runnerSetup} — ${fleetLabels.runnerSetupTooltip}`}
              onClick={() => actions.configure?.(pool)}
            />
          )}
        </div>
      ) : null}
      {pool.desired !== null && pool.inFlight !== pool.desired && (
        <p className="notice">
          {pool.inFlight < pool.desired
            ? fleetLabels.belowTarget
            : fleetLabels.aboveTarget}
        </p>
      )}
      {pool.queueAgents === null && (
        <p className="notice" data-tone="warning">
          {routed
            ? "Runner registrations unavailable."
            : fleetLabels.buildkiteQueueUnavailable}
        </p>
      )}
      {pool.control?.policyNotice && (
        <SettingsNotice
          poolName={pool.name}
          // Only the fleet maximum is set outside the pool's settings.
          open={
            pool.control.policyNotice.issues.some(
              (issue) => issue !== "missing-fleet-ceiling",
            )
              ? openSettings
              : undefined
          }
        >
          {describePolicyIssues(pool.control.policyNotice.issues)}
        </SettingsNotice>
      )}
      {pool.capped && (
        <SettingsNotice poolName={pool.name} open={openSettings}>
          Scaling asks for {count(pool.capped.requested)} runners, but this
          pool's{" "}
          {pool.limitingPolicy === "adminCeiling"
            ? "maximum runners"
            : "maximum runners right now"}{" "}
          is {count(pool.capped.maximum)}.{" "}
          {openSettings && (
            <a
              href={dashboardHref({ section: "settings", limitPool: pool.id })}
            >
              View limit
            </a>
          )}
        </SettingsNotice>
      )}
      {pool.control?.inventoryFailure && (
        <p className="notice" data-tone="error">
          {describeInventoryFailure(pool.control.inventoryFailure)}
        </p>
      )}
      <PoolPower pool={pool} controls={actions.power} />
      <div className="pool-actions icon-group icon-group-card">
        {actions.settings && (
          <IconButton
            icon="settings"
            size="card"
            hasPopup="dialog"
            label={`Settings for ${pool.name}`}
            tooltip="Pool settings"
            onClick={() => actions.settings?.(pool)}
          />
        )}
        {actions.configure && (
          <IconButton
            icon="wrench"
            size="card"
            hasPopup="dialog"
            label={`${fleetLabels.runnerSetup} for ${pool.name}`}
            tooltip={`${fleetLabels.runnerSetup} — ${fleetLabels.runnerSetupTooltip}`}
            onClick={() => actions.configure?.(pool)}
          />
        )}
        {actions.remove && pool.observed === 0 && pool.revision !== null && (
          <IconButton
            icon="delete"
            size="card"
            tone="danger"
            label={`Delete empty pool ${pool.name}`}
            tooltip="Delete empty pool"
            disabled={actions.deleting.has(pool.id)}
            onClick={() => actions.remove?.(pool)}
          />
        )}
      </div>
      {overview.agentsWithoutContainer.length > 0 && (
        <QueueAgents agents={overview.agentsWithoutContainer} />
      )}
    </li>
  );
}

export function PoolsPanel({
  pool,
  actions,
  writesEnabled,
  status,
  queueSummary,
  jobs,
  onRunnerFilter,
  period = "24h",
  onPeriodChange,
}: {
  pool: Pool;
  actions: PoolActions;
  writesEnabled?: boolean | undefined;
  status: string;
  queueSummary?: PoolQueueSummaryView | undefined;
  jobs?: JobsResponse | undefined;
  onRunnerFilter?: ((state: PoolState) => void) | undefined;
  period?: FleetPeriod | undefined;
  onPeriodChange?: ((period: FleetPeriod) => void) | undefined;
}) {
  return (
    <Card aria-labelledby="pools-heading">
      <div className="section-heading">
        <CardTitle id="pools-heading">Pool overview</CardTitle>
        <div className="table-heading-actions">
          {onPeriodChange && (
            <FleetPeriodPicker period={period} onChange={onPeriodChange} />
          )}
          <a href={dashboardHref({ section: "pools", period })}>← All pools</a>
        </div>
        {writesEnabled === false && (
          <p className="muted">
            {shellLabels.writesOff}{" "}
            <InfoTip text={shellLabels.writesOffTooltip} />
          </p>
        )}
      </div>
      <p className="notice" role="status">
        {status}
      </p>
      <PoolOverview
        pool={pool}
        jobs={jobs}
        period={period}
        onRunnerFilter={onRunnerFilter}
      />
      <PoolHealthDetail poolId={pool.id} period={period} />
      <ul className="pools">
        <PoolCard
          key={pool.id}
          pool={pool}
          actions={actions}
          queueSummary={queueSummary}
          period={period}
        />
      </ul>
    </Card>
  );
}

const emptyFilters: Filters = {
  worker: "",
  pool: "",
  size: "",
  region: "",
  state: "",
  release: "",
  quickStatus: "",
};
type Filter = Exclude<keyof Filters, "worker" | "quickStatus">;
type Choice = readonly [string, string];

const numericCollator = new Intl.Collator(undefined, { numeric: true });

function choices(entries: Iterable<Choice>): Choice[] {
  return [...new Map(entries)].sort((a, b) =>
    numericCollator.compare(a[1], b[1]),
  );
}

function choiceNames(values: Iterable<string>): Choice[] {
  return choices([...values].map((name) => [name, name]));
}

function AgentState({ row }: { row: ContainerRow }) {
  const { pod, container } = row;
  const lifecycle = resolveRowLifecycle(row);
  const health = rowHealthBadges(row);
  const showContainerStatus =
    pod.id !== "" &&
    !container.ready &&
    lifecycle.state !== "Failed" &&
    lifecycle.state !== "Stopped" &&
    lifecycle.state !== "Pulling image" &&
    lifecycle.state !== "Creating runner" &&
    lifecycle.state !== "Booting";
  const containerLabel = showContainerStatus
    ? containerStatusLabel(container)
    : null;
  return (
    <>
      <div className="state-badges">
        <LifecycleBadge lifecycle={lifecycle} />
        {health.map((badge) => (
          <Badge
            key={badge.kind}
            label={badge.label}
            tone={badge.tone}
            title={badge.title}
          />
        ))}
      </div>
      {lifecycle.detail && <small>{lifecycle.detail}</small>}
      <RestartDetail container={container} />
      {containerLabel && (
        <small
          title={
            container.status && container.status !== containerLabel
              ? container.status
              : undefined
          }
        >
          {containerLabel}
        </small>
      )}
    </>
  );
}

const RunnerRow = memo(
  function RunnerRow({
    row,
    open,
  }: {
    row: ContainerRow;
    open: (row: ContainerRow) => void;
  }) {
    const resources = runnerResourceReadings(row);
    const enforcement = runnerLimitEnforcement(row);
    const lifecycle = resolveRowLifecycle(row);
    const shownAgent = displayAgent(row);
    const size = runnerSizeLabel(row);
    const jobHref = shownAgent?.job ? safeJobUrl(shownAgent.job.webUrl) : null;
    return (
      <tr data-row-key={row.key}>
        <td>
          <strong className="worker-name">{row.worker}</strong>
          <RouteBadge pool={row.pool} />
          <small>
            <a href={dashboardHref({ section: "pools", poolId: row.pool.id })}>
              {row.pool.name}
            </a>{" "}
            · {row.pod.region}
            {row.pod.containers.length > 1 && ` · ${row.container.name}`}
            {row.pod.firstSeenAt !== null && (
              <>
                {" "}
                · <LiveElapsed since={row.pod.firstSeenAt} prefix="Up" />
              </>
            )}
          </small>
        </td>
        <td>
          <span className="runner-size">{size}</span>
          {enforcement && (
            <small>
              Limits:{" "}
              {enforcement.status === "unverified" ? (
                "Awaiting limit report"
              ) : (
                <Badge
                  label={enforcement.label}
                  tone={enforcement.tone}
                  title={enforcement.title}
                />
              )}
            </small>
          )}
        </td>
        <td>
          <AgentState row={row} />
        </td>
        <td>
          <JobContent agent={shownAgent} lifecycle={lifecycle} />
        </td>
        <td>
          <RunnerResourceReading reading={resources.cpu} metric="cpu" />
        </td>
        <td>
          <RunnerResourceReading reading={resources.ram} metric="ram" />
        </td>
        <td>{runnerVersion(row.runner) || "Version not recorded"}</td>
        <td>
          <div className="icon-group icon-group-row">
            <IconButton
              className="worker-button"
              icon="info"
              size="row"
              hasPopup="dialog"
              label={`Inspect runner ${row.worker}`}
              tooltip="Runner details"
              onClick={() => open(row)}
            />
            {jobHref && (
              <IconButton
                icon="external"
                size="row"
                label={`Open job ${shownAgent?.job?.label || row.worker} in Buildkite`}
                tooltip="Open job in Buildkite"
                href={jobHref}
              />
            )}
          </div>
        </td>
      </tr>
    );
  },
  (prev, next) => prev.open === next.open && sameRunnerRow(prev.row, next.row),
);

type RunnerRowsProps = {
  rows: readonly ContainerRow[];
  open: (row: ContainerRow) => void;
  search: RefObject<HTMLInputElement | null>;
};
type RowFocus = { control: HTMLElement; rowKey: string };

class RunnerRows extends Component<RunnerRowsProps> {
  private readonly body = createRef<HTMLTableSectionElement>();

  // Read focus immediately before React mutates the table.
  override getSnapshotBeforeUpdate(): RowFocus | null {
    const control = document.activeElement;
    if (
      !(control instanceof HTMLElement) ||
      !this.body.current?.contains(control)
    )
      return null;
    const rowKey = control.closest("tr")?.dataset.rowKey;
    return rowKey === undefined ? null : { control, rowKey };
  }

  override componentDidUpdate(
    _props: RunnerRowsProps,
    _state: unknown,
    focus: RowFocus | null,
  ) {
    if (
      !focus ||
      focus.control.isConnected ||
      document.activeElement !== document.body
    )
      return;
    const row = Array.from(this.body.current?.rows ?? []).find(
      (entry) => entry.dataset.rowKey === focus.rowKey,
    );
    const control =
      row?.querySelector<HTMLButtonElement>(".worker-button") ??
      this.props.search.current;
    control?.focus({ preventScroll: true });
  }

  override render() {
    const { rows, open } = this.props;
    return (
      <tbody id="containers" ref={this.body}>
        {rows.map((row) => (
          <RunnerRow key={row.key} row={row} open={open} />
        ))}
      </tbody>
    );
  }
}

const runnerColumns: ReadonlyArray<{
  id: SortField | "job" | "actions";
  header: string;
  tooltip?: string;
  sortable: boolean;
}> = [
  {
    id: "worker",
    header: fleetLabels.columns.runner.label,
    tooltip: fleetLabels.columns.runner.tooltip,
    sortable: true,
  },
  {
    id: "size",
    header: fleetLabels.columns.size.label,
    tooltip: fleetLabels.columns.size.tooltip,
    sortable: true,
  },
  {
    id: "state",
    header: fleetLabels.columns.status.label,
    tooltip: fleetLabels.columns.status.tooltip,
    sortable: true,
  },
  {
    id: "job",
    header: fleetLabels.columns.job.label,
    tooltip: fleetLabels.columns.job.tooltip,
    sortable: false,
  },
  {
    id: "cpu",
    header: fleetLabels.columns.cpu.label,
    tooltip: fleetLabels.columns.cpu.tooltip,
    sortable: true,
  },
  {
    id: "ram",
    header: fleetLabels.columns.memory.label,
    tooltip: fleetLabels.columns.memory.tooltip,
    sortable: true,
  },
  {
    id: "release",
    header: fleetLabels.columns.version.label,
    tooltip: fleetLabels.columns.version.tooltip,
    sortable: true,
  },
  { id: "actions", header: "Actions", sortable: false },
];

export type RunnerTableState = {
  filter: Filters;
  sort: { id: SortField; desc: boolean };
};
export const initialRunnerTableState: RunnerTableState = {
  filter: emptyFilters,
  sort: { id: "worker", desc: false },
};

export function RunnerTable({
  rows,
  pools,
  completeCoverage,
  open,
  state,
  onChange,
}: {
  rows: ContainerRow[];
  pools: readonly Pool[];
  completeCoverage: boolean;
  open: (row: ContainerRow) => void;
  state: RunnerTableState;
  onChange: (state: RunnerTableState) => void;
}) {
  const { filter, sort } = state;
  const search = useRef<HTMLInputElement>(null);
  const setFilter = (filter: Filters) => onChange({ filter, sort });
  const setSort = (sort: RunnerTableState["sort"]) =>
    onChange({ filter, sort });
  const options = useMemo<Record<Filter, Choice[]>>(
    () => ({
      pool: choices(pools.map((pool) => [pool.id, pool.name])),
      size: choiceNames(rows.map((row) => runnerSizeLabel(row))),
      region: choiceNames(rows.map((row) => row.pod.region)),
      state: choiceNames(rows.map((row) => row.state)),
      release: choiceNames(
        rows.map((row) => runnerVersion(row.runner)).filter(Boolean),
      ),
    }),
    [pools, rows],
  );
  const activeFilter = useMemo(() => {
    const current = { ...filter };
    for (const key of Object.keys(options) as Filter[]) {
      if (!options[key].some(([value]) => value === current[key]))
        current[key] = "";
    }
    return current;
  }, [filter, options]);
  useEffect(() => {
    if (
      (Object.keys(filter) as Array<keyof Filters>).some(
        (key) => filter[key] !== activeFilter[key],
      )
    )
      setFilter(activeFilter);
  }, [activeFilter, filter]);

  const visible = useMemo(
    () =>
      selectRows(
        rows,
        activeFilter,
        sort.id,
        sort.desc ? "descending" : "ascending",
      ),
    [rows, activeFilter, sort.id, sort.desc],
  );
  const quickCounts = useMemo(() => {
    let busy = 0;
    let idle = 0;
    let draining = 0;
    let attention = 0;
    for (const row of rows) {
      if (row.state === "Running job") busy++;
      else if (row.state === "Idle") idle++;
      else if (row.state === "Shutting down") draining++;
      if (rowNeedsAttention(row)) attention++;
    }
    return { all: rows.length, busy, idle, draining, attention };
  }, [rows]);
  const quickStatus: QuickStatusFilter = activeFilter.quickStatus ?? "";
  const unmatched = useMemo(() => {
    if (
      !quickStatus.startsWith("pool-") ||
      pools.length !== 1 ||
      activeFilter.worker ||
      activeFilter.size ||
      activeFilter.region ||
      activeFilter.state ||
      activeFilter.release
    )
      return [];
    const represented = new Set(
      rows.flatMap((row) =>
        row.pool.runners && row.agent ? [row.agent.id] : [],
      ),
    );
    return (
      pools[0]!.queueAgents?.filter(
        (agent) =>
          !represented.has(agent.id) && matchesPoolAgent(agent, quickStatus),
      ) ?? []
    );
  }, [activeFilter, pools, quickStatus, rows]);
  const labels: Record<Filter, string> = {
    pool: "Pool",
    size: "Size",
    region: "Region",
    state: "Status",
    release: "Version",
  };
  const allOptionLabels: Record<Filter, string> = {
    pool: "All pools",
    size: "All sizes",
    region: "All regions",
    state: "All statuses",
    release: "All versions",
  };
  return (
    <Card className="runner-table" aria-labelledby="runners-heading">
      <div className="section-heading">
        <CardTitle id="runners-heading">Runners</CardTitle>
        <div className="table-heading-actions">
          <p className="muted" role="status">
            {rows.length > 0 || completeCoverage
              ? `${count(visible.length)} of ${count(rows.length)} runners`
              : fleetLabels.statusUnavailable}
          </p>
          {visible.length > 0 && (
            <div className="export-actions icon-group icon-group-toolbar">
              <IconButton
                icon="export-csv"
                size="toolbar"
                label="Export runners as CSV"
                tooltip="Export CSV"
                onClick={() =>
                  downloadTextFile(
                    "magickites-runners.csv",
                    runnersToCsv(visible),
                    "text/csv;charset=utf-8",
                  )
                }
              />
              <IconButton
                icon="export-json"
                size="toolbar"
                label="Export runners as JSON"
                tooltip="Export JSON"
                onClick={() =>
                  downloadTextFile(
                    "magickites-runners.json",
                    runnersToJson(visible),
                    "application/json;charset=utf-8",
                  )
                }
              />
            </div>
          )}
        </div>
      </div>
      {(rows.length > 0 || quickStatus.startsWith("pool-")) && (
        <div
          className="quick-filters"
          role="group"
          aria-label="Quick runner status filter"
        >
          {quickStatus.startsWith("pool-") && (
            <button
              type="button"
              className="filter-pill"
              aria-pressed="true"
              onClick={() => setFilter({ ...filter, quickStatus: "" })}
            >
              {poolStateLabels[quickStatus.slice(5) as PoolState]} ×
            </button>
          )}
          {(
            [
              ["", "All", quickCounts.all],
              ["busy", "Busy", quickCounts.busy],
              ["idle", "Idle", quickCounts.idle],
              ["draining", "Shutting down", quickCounts.draining],
              ["attention", "Needs attention", quickCounts.attention],
            ] as const
          ).map(([id, label, total]) => (
            <button
              key={id || "all"}
              type="button"
              className={`filter-pill${id === "attention" && total > 0 ? " filter-pill-attention" : ""}`}
              aria-pressed={quickStatus === id}
              onClick={() => setFilter({ ...filter, quickStatus: id })}
            >
              {label} <span className="pill-count">{count(total)}</span>
            </button>
          ))}
        </div>
      )}
      <div className="filters" hidden={!rows.length}>
        <label className="search">
          Search runners
          <input
            id="worker-search"
            ref={search}
            type="search"
            placeholder={fleetLabels.searchPlaceholder}
            autoComplete="off"
            value={filter.worker}
            onChange={(event) =>
              setFilter({ ...filter, worker: event.target.value })
            }
          />
        </label>
        {(Object.keys(labels) as Filter[])
          .filter((key) => options[key].length > 1 || activeFilter[key])
          .map((key) => (
            <label key={key}>
              {labels[key]}
              <select
                value={activeFilter[key]}
                onChange={(event) =>
                  setFilter({ ...filter, [key]: event.target.value })
                }
              >
                <option value="">{allOptionLabels[key]}</option>
                {options[key].map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          ))}
      </div>
      <div
        className="table-wrap"
        hidden={rows.length === 0}
        tabIndex={0}
        role="region"
        aria-label={fleetLabels.tableAriaLabel}
      >
        <table>
          <thead>
            <tr>
              {runnerColumns.map((column) => (
                <th
                  key={column.id}
                  scope="col"
                  aria-sort={
                    column.id === sort.id
                      ? sort.desc
                        ? "descending"
                        : "ascending"
                      : undefined
                  }
                >
                  {column.sortable ? (
                    <button
                      type="button"
                      onClick={() =>
                        setSort({
                          id: column.id as SortField,
                          desc: sort.id === column.id && !sort.desc,
                        })
                      }
                    >
                      {column.header}
                    </button>
                  ) : (
                    column.header
                  )}
                  {column.tooltip && (
                    <>
                      {" "}
                      <InfoTip text={column.tooltip} />
                    </>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <RunnerRows rows={visible} open={open} search={search} />
        </table>
      </div>
      {unmatched.length > 0 && (
        <QueueAgents
          agents={unmatched}
          heading="Matching agents without a runner row"
        />
      )}
      {!visible.length && !unmatched.length && (
        <div className="empty" role="status">
          <strong>
            {rows.length
              ? fleetLabels.noRunnersMatch
              : completeCoverage
                ? fleetLabels.noRunnersRunning
                : fleetLabels.somePoolsCantCheck}
          </strong>
          {rows.length > 0 ? (
            <IconButton
              icon="filter-clear"
              size="card"
              label="Clear filters"
              tooltip="Clear filters"
              onClick={() => {
                search.current?.focus();
                setFilter(emptyFilters);
              }}
            />
          ) : (
            <p>
              {completeCoverage ? (
                <a href="#/pools">Check pool status and scaling</a>
              ) : (
                fleetLabels.useRefreshAgain
              )}
            </p>
          )}
        </div>
      )}
    </Card>
  );
}

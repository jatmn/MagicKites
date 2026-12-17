import {
  bytesPerMiB,
  estimatePersistentVolumeMonthlyUsd,
  persistentVolumeThroughputMBps,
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
import { useQuery } from "@tanstack/react-query";
import type { AnalyticsDashboardResponse } from "../../packages/metrics/analytics.ts";
import { hasMeasurements } from "./analytics-model.ts";
import { fetchJson, queries } from "./queries.ts";
import {
  ActionButton,
  Button,
  EmptyState,
  Input,
  NativeSelect,
  PageHeader,
  StatusBadge,
  StatCard,
  StatCardGrid,
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
} from "./ui/index.ts";
import { fleetSummaryLabels } from "./analytics-labels.ts";
import { fleetLabels, shellLabels } from "./dashboard-labels.ts";
import {
  bytes,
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
  rowNeedsAttention,
  runnerConfiguredLimits,
  runnerSizeLabel,
  runnerVersion,
  runnersToCsv,
  runnersToJson,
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
      className="flex flex-wrap gap-1"
      role="group"
      aria-label="Job count period"
    >
      {fleetPeriods.map((option) => (
        <Button
          size="sm"
          variant={period === option ? "default" : "outline"}
          key={option}
          type="button"
          aria-pressed={period === option}
          onClick={() => onChange(option)}
        >
          {formatPeriodLabel(option)}
        </Button>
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

export function FleetTotals({
  values,
  period = "24h",
  onPeriodChange,
}: {
  values: FleetResponse["totals"];
  period?: FleetPeriod;
  onPeriodChange?: (period: FleetPeriod) => void;
}) {
  const path = `/v1/analytics?range=${period}&metrics=running,jobs,cpuCores,ramBytes&group=fleet`;
  const { data, isError } = useQuery(
    {
      queryKey: ["manager-history", path],
      queryFn: ({ signal }) =>
        fetchJson<AnalyticsDashboardResponse>(path, signal),
      staleTime: 30000,
      refetchInterval: 60000,
    },
    queries,
  );
  const chart = useQuery(
    {
      queryKey: ["manager-history", "fleet-chart"],
      queryFn: () => import("./analytics-chart.tsx"),
      enabled: !!data,
      staleTime: Infinity,
    },
    queries,
  );
  const FleetChart = chart.data?.AnalyticsChart;
  function trend(
    metric: "running" | "jobs" | "cpuCores" | "ramBytes",
    label: string,
    unit: string,
  ) {
    const series = data?.reports[metric];
    return FleetChart && series && hasMeasurements(series) ? (
      <FleetChart
        data={series}
        label={label}
        unit={unit}
        stacked={false}
        variant="spark"
      />
    ) : null;
  }
  function breakdown(entries: Record<string, number | null | undefined>) {
    return Object.entries(entries)
      .flatMap(([label, n]) => (n ? [count(n) + " " + label] : []))
      .join(", ");
  }
  const runnerDetail = breakdown({
    busy: values.busyAgents,
    idle: values.idleAgents,
    starting: values.startingRunners,
  });
  const jobsDetail = breakdown({
    passed: values.jobsPassed,
    failed: values.jobsFailed,
    canceled: values.jobsCanceled,
  });
  const missing =
    values.unreportingPools ?? values.totalPools - values.observedPools;
  function resource(
    label: string,
    used: number | null,
    limit: number | null | undefined,
    configuredUsed: number | null | undefined,
    configured: number | undefined,
    unconfigured: number | undefined,
    format: typeof cores,
    sparkline: ReactNode,
  ) {
    const covered = configuredUsed === undefined ? used : configuredUsed;
    const ratio = limit && covered != null ? covered / limit : null;
    const coverage =
      configured && unconfigured
        ? ` across ${count(configured)} of ${count(configured + unconfigured)} runners`
        : "";
    return (
      <StatCard
        label={label}
        value={format(used)}
        sparkline={sparkline}
        tone={ratio !== null && ratio >= 0.9 ? "attention" : "default"}
        detail={
          used === null
            ? "Waiting for runner readings"
            : ratio !== null
              ? percent.format(ratio) +
                " of configured limits" +
                (coverage ? " (partial)" : "")
              : undefined
        }
        help={
          limit && covered != null
            ? `${format(covered)} used against ${format(limit)} configured${coverage}.`
            : undefined
        }
        href={dashboardHref({ section: "history", tab: "resources", period })}
      />
    );
  }
  return (
    <>
      <PageHeader
        as="h2"
        title="Fleet"
        actions={
          <>
            {onPeriodChange && (
              <FleetPeriodPicker period={period} onChange={onPeriodChange} />
            )}
            <Button asChild size="sm">
              <a href="#/pools">Pools</a>
            </Button>
          </>
        }
      />
      <StatCardGrid>
        <StatCard
          label="Active runners"
          value={count(values.activeRunners ?? null)}
          href="#/runners"
          detail={
            values.activeRunners == null
              ? "No pools reporting"
              : runnerDetail ||
                (values.busyAgents == null
                  ? "Waiting for agent readings"
                  : undefined)
          }
          help={
            missing > 0
              ? `${count(missing)} ${missing === 1 ? "pool" : "pools"} not reporting.`
              : fleetLabels.runnersSeenTooltip
          }
          sparkline={trend("running", "Running runners", "runners")}
        />
        <StatCard
          label={`Jobs run (${formatPeriodLabel(period)})`}
          value={count(values.jobsRun ?? null)}
          detail={values.jobsRun == null ? "No job history yet" : jobsDetail}
          href="#/jobs/history"
          sparkline={trend("jobs", "Jobs run", "jobs")}
        />
        {resource(
          "CPU",
          values.cpuCores,
          values.configuredCpuCores,
          values.configuredUsedCpuCores,
          values.configuredCpuRunners,
          values.unconfiguredCpuRunners,
          cores,
          trend("cpuCores", "CPU", "cores"),
        )}
        {resource(
          "Memory",
          values.ramBytes,
          values.configuredRamBytes,
          values.configuredUsedRamBytes,
          values.configuredRamRunners,
          values.unconfiguredRamRunners,
          bytes,
          trend("ramBytes", "Memory", "GB"),
        )}
      </StatCardGrid>
      {(isError || chart.isError) && (
        <EmptyState
          tone="unavailable"
          message="Couldn’t load trends. Reload the page to retry."
        />
      )}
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
    job.label || "Unnamed job"
  );
}

function StaleLifecycleBadge({ lifecycle }: { lifecycle: RunnerLifecycle }) {
  const now = useSecondClock();
  const label =
    lifecycle.lastSeenAt !== null
      ? formatStaleLifecycleLabel(lifecycle.state, lifecycle.lastSeenAt, now)
      : lifecycle.label;
  return (
    <StatusBadge
      stale
      tone={lifecycle.tone || "attention"}
      title={lifecycle.detail ?? undefined}
    >
      {label}
    </StatusBadge>
  );
}

export function LifecycleBadge({ lifecycle }: { lifecycle: RunnerLifecycle }) {
  if (lifecycle.stale && lifecycle.lastSeenAt !== null)
    return <StaleLifecycleBadge lifecycle={lifecycle} />;
  return (
    <StatusBadge
      tone={lifecycle.tone || "attention"}
      title={lifecycle.detail ?? undefined}
    >
      {lifecycle.state === "Status unavailable" ? "Unknown" : lifecycle.label}
    </StatusBadge>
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
        "No restart time reported"
      )}
      {" · "}
      {container.reason ??
        (container.exitCode !== null
          ? `Exit code ${container.exitCode}`
          : "No reason reported")}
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

export function runnerHref({ runner, pod, container }: ContainerRow) {
  return dashboardHref({
    section: "runners",
    runnerId: runner.id,
    ...(runner.pods.length > 1 && { pod: pod.id }),
    ...(pod.containers.length > 1 && { container: container.name }),
  });
}

const RunnerRow = memo(
  function RunnerRow({ row }: { row: ContainerRow }) {
    const lifecycle = resolveRowLifecycle(row);
    const job = displayAgent(row)?.job;
    const name =
      row.pod.containers.length > 1
        ? row.worker + " · " + row.container.name
        : row.worker;
    return (
      <TableRow data-row-key={row.key}>
        <TableCell>
          <a href={runnerHref(row)}>{name}</a>
        </TableCell>
        <TableCell>
          <a
            title={
              row.pool.routingBackend === "github"
                ? "GitHub"
                : row.pool.routingBackend === "shared"
                  ? "Shared"
                  : undefined
            }
            href={dashboardHref({ section: "pools", poolId: row.pool.id })}
          >
            {row.pool.name}
          </a>
        </TableCell>
        <TableCell>
          <LifecycleBadge lifecycle={lifecycle} />
        </TableCell>
        <TableCell>{job ? <JobLink job={job} /> : "—"}</TableCell>
        <TableCell align="right">{cores(row.pod.cpuCores)}</TableCell>
        <TableCell align="right">{bytes(row.pod.ramBytes)}</TableCell>
        <TableCell>{runnerVersion(row.runner) || "—"}</TableCell>
      </TableRow>
    );
  },
  (prev, next) => sameRunnerRow(prev.row, next.row),
);

type RunnerRowsProps = {
  rows: readonly ContainerRow[];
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
      row?.querySelector<HTMLAnchorElement>("a") ?? this.props.search.current;
    control?.focus({ preventScroll: true });
  }

  override render() {
    const { rows } = this.props;
    return (
      <TableBody id="containers" ref={this.body}>
        {rows.map((row) => (
          <RunnerRow key={row.key} row={row} />
        ))}
      </TableBody>
    );
  }
}

const runnerColumns = [
  ["worker", "Runner"],
  ["pool", "Pool"],
  ["state", "Status"],
  ["job", "Job"],
  ["cpu", "CPU"],
  ["ram", "Memory"],
  ["release", "Version"],
] as const;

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
  state,
  onChange,
}: {
  rows: ContainerRow[];
  pools: readonly Pool[];
  completeCoverage: boolean;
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
    <div className="grid min-w-0 gap-3">
      <PageHeader
        title="Runners"
        as="h2"
        actions={
          <>
            {visible.length > 0 && (
              <div className="flex gap-1">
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
          </>
        }
      />
      {(rows.length > 0 || quickStatus.startsWith("pool-")) && (
        <div
          className="flex flex-wrap items-center gap-2"
          role="group"
          aria-label="Filter runners"
        >
          <div className="min-w-0 flex-1 basis-48">
            <Input
              type="search"
              id="worker-search"
              ref={search}
              aria-label="Search runners"
              placeholder={fleetLabels.searchPlaceholder}
              autoComplete="off"
              value={filter.worker}
              onChange={(event) =>
                setFilter({ ...filter, worker: event.target.value })
              }
            />
          </div>
          {(Object.keys(labels) as Filter[])
            .filter((key) => options[key].length > 1 || activeFilter[key])
            .map((key) => (
              <div key={key} className="max-w-full">
                <NativeSelect
                  aria-label={labels[key]}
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
                </NativeSelect>
              </div>
            ))}
          {quickStatus.startsWith("pool-") && (
            <Button
              size="sm"
              onClick={() => setFilter({ ...filter, quickStatus: "" })}
            >
              {poolStateLabels[quickStatus.slice(5) as PoolState]} ×
            </Button>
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
            <Button
              key={id}
              size="sm"
              variant={quickStatus === id ? "default" : "outline"}
              aria-pressed={quickStatus === id}
              onClick={() => setFilter({ ...filter, quickStatus: id })}
            >
              {total ? label + " " + count(total) : label}
            </Button>
          ))}
        </div>
      )}
      {visible.length > 0 && (
        <>
          {visible.some(
            (row) =>
              row.pod.cpuCores === null ||
              row.pod.ramBytes === null ||
              !runnerVersion(row.runner) ||
              row.state === "Status unavailable",
          ) && (
            <EmptyState message="Some readings weren’t reported. Check runner details." />
          )}
          <Table aria-label="Runners">
            <TableHeader>
              <TableRow>
                {runnerColumns.map(([id, label]) => (
                  <TableHead
                    key={id}
                    align={id === "cpu" || id === "ram" ? "right" : "left"}
                    aria-sort={
                      id === sort.id
                        ? sort.desc
                          ? "descending"
                          : "ascending"
                        : undefined
                    }
                  >
                    {id === "job" ? (
                      label
                    ) : (
                      <Button
                        variant="ghost"
                        onClick={() =>
                          setSort({ id, desc: sort.id === id && !sort.desc })
                        }
                      >
                        {label}
                      </Button>
                    )}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <RunnerRows rows={visible} search={search} />
          </Table>
        </>
      )}
      {unmatched.length > 0 && (
        <QueueAgents
          agents={unmatched}
          heading="Matching agents without a runner row"
        />
      )}
      {!visible.length && !unmatched.length && (
        <EmptyState
          message={
            rows.length
              ? fleetLabels.noRunnersMatch
              : completeCoverage
                ? fleetLabels.noRunnersRunning
                : "Couldn’t check runners. Refresh to retry."
          }
          action={
            rows.length ? (
              <ActionButton
                icon="filter-clear"
                variant="outline"
                onClick={() => {
                  search.current?.focus();
                  setFilter(emptyFilters);
                }}
              >
                Clear filters
              </ActionButton>
            ) : undefined
          }
          actionLabel={rows.length ? undefined : "View pools"}
          actionHref="#/pools"
        />
      )}
    </div>
  );
}

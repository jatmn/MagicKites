import { LabeledSwitch } from "./ui/switch.tsx";
import { noticeClasses } from "./ui/alert.tsx";
import { cn } from "./ui/cn.ts";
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
import { useQuery } from "@tanstack/react-query";
import type { AnalyticsDashboardResponse } from "../../packages/metrics/analytics.ts";
import { hasMeasurements } from "./analytics-model.ts";
import { fetchJson, queries } from "./queries.ts";
import {
  ActionButton,
  Alert,
  SideMenu,
  PageShell,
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
import { fleetLabels, shellLabels } from "./dashboard-labels.ts";
import {
  bytes,
  cores,
  count,
  displayAgent,
  downloadTextFile,
  formatDuration,
  formatStaleLifecycleLabel,
  matchesPoolAgent,
  metricFraction,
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
  type PoolSubpage,
} from "./dashboard-navigation.ts";
import { Icon } from "./icons.tsx";
import {
  safeExternalJobUrl,
  type JobsResponse,
  type PoolQueueSummaryView,
} from "./jobs-model.ts";
import { PoolOverview, runnerSegments } from "./pool-overview.tsx";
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
  tone?: LifecycleTone | undefined;
  title?: string | undefined;
}) {
  return (
    <StatusBadge tone={tone || "inactive"} title={title}>
      {label}
    </StatusBadge>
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
      className="block h-1.5 w-full min-w-12 appearance-none rounded-full border-0 bg-[var(--meter-track)] text-[var(--accent)] data-[metric=jobs]:text-[var(--info)] data-[metric=ram]:text-[var(--metric-ram)] [&::-moz-meter-bar]:rounded-full [&::-moz-meter-bar]:bg-current [&::-webkit-meter-bar]:h-full [&::-webkit-meter-bar]:rounded-full [&::-webkit-meter-bar]:border-0 [&::-webkit-meter-bar]:bg-[var(--meter-track)] [&::-webkit-meter-bar]:shadow-none [&::-webkit-meter-optimum-value]:rounded-full [&::-webkit-meter-optimum-value]:bg-current"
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
    <span
      className="text-[length:var(--text-xs)] whitespace-nowrap text-[var(--muted)] tabular-nums"
      title={new Date(since).toLocaleString()}
    >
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
      className="inline-flex items-center gap-1"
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
      <span className="inline-flex flex-wrap items-baseline gap-x-2 gap-y-1">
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
    <section className="my-3 text-[length:var(--text-sm)] [&_[data-slot=status-badge]]:ms-1.5 [&_small]:block">
      <h4>{heading}</h4>
      <ul className="my-1.5 list-none p-0">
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
            <li
              key={agent.id}
              className="border-t border-[var(--border)] py-1.5 wrap-anywhere"
            >
              <strong>{agent.name}</strong>
              <Badge label={label} tone={tone} />
              {!agent.managed && <Badge label={fleetLabels.unmanagedBadge} />}
              <small className="text-[var(--muted)]">
                {agent.region ? (
                  `Region ${agent.region}`
                ) : (
                  <MissingDash reason="Region wasn't reported by Buildkite" />
                )}
              </small>
              <small className="text-[var(--muted)]">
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
    return "Runner removal safety checks must pass before this pool shuts down.";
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
    <LabeledSwitch
      type="button"
      role="switch"
      checked={!off}
      aria-checked={!off}
      aria-label={ariaLabel}
      aria-busy={pending || undefined}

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
      {label}
    </LabeledSwitch>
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
        <p className={cn(noticeClasses, "basis-full")} data-tone="warning">
          {blocked}
        </p>
      )}
      <p
        className="basis-full text-[length:var(--text-sm)] text-[var(--muted)] empty:sr-only"
        role="status"
      >
        {message}
      </p>
    </>
  );
}

interface PoolActions {
  settings?: boolean;
  configure?: boolean;
  remove?: ((pool: Pool) => void) | undefined;
  deleting: ReadonlySet<string>;
  power: PowerControls;
}

const cpuPrecision = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 3,
});

function configuredCpu(millis: number | undefined) {
  if (millis === undefined) return "Not set";
  const value = millis / 1_000;
  return `${cpuPrecision.format(value)} ${value === 1 ? "core" : "cores"}`;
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

export function PoolsPanel({
  pool,
  actions,
  writesEnabled,
  status,
  queueSummary,
  jobs,
  period = "24h",
  onPeriodChange,
  subpage,
  children,
  queueError,
  alerts,
}: {
  pool: Pool;
  actions: PoolActions;
  writesEnabled?: boolean | undefined;
  status: string;
  queueSummary?: PoolQueueSummaryView | undefined;
  jobs?: JobsResponse | undefined;
  period?: FleetPeriod | undefined;
  onPeriodChange?: ((period: FleetPeriod) => void) | undefined;
  subpage?: PoolSubpage | undefined;
  children?: ReactNode;
  queueError?: string | undefined;
  alerts?: import("./activity-model.ts").AlertsPayload | undefined;
}) {
  const href = (destination: PoolSubpage) =>
    dashboardHref({
      section: "pools",
      poolId: pool.id,
      subpage: destination,
      ...(destination === "settings"
        ? { settingsSection: "scaling" as const }
        : {}),
    });
  const menu = [
    {
      id: "overview",
      label: "Overview",
      href: dashboardHref({ section: "pools", poolId: pool.id, period }),
    },
    { id: "runners", label: "Runners", href: href("runners") },
    { id: "jobs", label: "Jobs", href: href("jobs") },
    ...(actions.settings
      ? [{ id: "settings", label: "Settings", href: href("settings") }]
      : []),
    ...(actions.configure
      ? [
          {
            id: "runner-setup",
            label: "Runner setup",
            href: href("runner-setup"),
          },
        ]
      : []),
  ];
  const overview = poolOverview(pool);
  const counts = runnerSegments(pool);
  const state = pool.power?.off
    ? pool.power.remaining > 0
      ? "Shutting down"
      : "Off"
    : pool.status !== "observed" ||
        pool.observationStale ||
        !pool.runners ||
        counts.unknown
      ? "Needs attention"
      : counts.busy
        ? "Busy"
        : counts.starting
          ? "Starting"
          : counts.draining
            ? "Shutting down"
            : counts.paused
              ? "Paused"
              : "Idle";
  const metadata = [
    pool.routingBackend === "github" ? "GitHub" : pool.queue,
    pool.region,
    overview.poolSize?.label,
    overview.runnersBySize.counts.length
      ? overview.runnersBySize.summary
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <PageShell
      className="wrap-anywhere"
      header={
        <PageHeader
          as="h2"
          headingId="pools-heading"
          title={pool.name}
          status={
            <StatusBadge
              tone={
                state === "Needs attention"
                  ? "attention"
                  : state === "Idle"
                    ? "good"
                    : state === "Off"
                      ? "inactive"
                      : "active"
              }
            >
              {state}
            </StatusBadge>
          }
          actions={
            <>
              {!subpage && onPeriodChange && (
                <FleetPeriodPicker period={period} onChange={onPeriodChange} />
              )}
              <PoolPowerSwitch pool={pool} controls={actions.power} />
              <Button asChild variant="outline">
                <a href={dashboardHref({ section: "pools", period })}>
                  All pools
                </a>
              </Button>
            </>
          }
        />
      }
      subNav={
        <>
          {!subpage && (
            <div className="text-[length:var(--text-sm)] text-[var(--muted)]">
              {metadata}
            </div>
          )}
          <PoolPowerFeedback pool={pool} controls={actions.power} />
          {status && <Alert>{status}</Alert>}
          {writesEnabled === false && (
            <Alert tone="attention">
              {shellLabels.writesOff}{" "}
              <InfoTip text={shellLabels.writesOffTooltip} />
            </Alert>
          )}
        </>
      }
      sideMenu={
        <SideMenu
          ariaLabel="Pool pages"
          items={menu}
          activeId={subpage ?? "overview"}
        />
      }
    >
      {!subpage && (
        <PoolOverview
          pool={pool}
          jobs={jobs}
          period={period}
          queueSummary={queueSummary}
          queueError={queueError}
          alerts={alerts}
          canConfigure={!!actions.configure}
          canViewPolicy={!!actions.settings}
        />
      )}
      {children}
      {actions.remove &&
        pool.observed === 0 &&
        pool.revision !== null &&
        (subpage === "settings" || (!actions.settings && !subpage)) && (
          <div>
            <ActionButton
              icon="delete"
              variant="destructive"
              disabled={actions.deleting.has(pool.id)}
              onClick={() => actions.remove?.(pool)}
            >
              Delete empty pool
            </ActionButton>
          </div>
        )}
    </PageShell>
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
          <a
            className="in-[#pools-panel]:inline-flex in-[#pools-panel]:min-h-10 in-[#pools-panel]:min-w-11 in-[#pools-panel]:items-center"
            href={runnerHref(row)}
          >
            {name}
          </a>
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

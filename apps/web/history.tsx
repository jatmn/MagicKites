import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useId, useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  analyticsDimensions, analyticsMetrics, isRunnerReportedMetric, type AnalyticsChoices, type AnalyticsDimension,
  type AnalyticsFilter, type AnalyticsFilters, type AnalyticsMetric, type AnalyticsResponse,
  type AnalyticsDashboardResponse, type AnalyticsSummary, type AnalyticsEvent, type TrendPolarity,
} from "../../packages/metrics/analytics.ts";
import {
  analyticsCsv, analyticsDate, analyticsJsonReport, analyticsNumber, computeTrendDelta,
  formatDurationPair, formatDurationSeconds, formatPercent, formatTrendDelta, hasMeasurements,
  mergeChartReports, selectEventPanelIndex,
} from "./analytics-model.ts";
import { analyticsEventHref } from "./dashboard-navigation.ts";
import { formatBucket } from "./history-model.ts";
import { queries } from "./queries.ts";
import { Button } from "./ui/button.tsx";
import { formatMicrodollars } from "./usage-model.ts";

const AnalyticsChart = lazy(() => import("./analytics-chart.tsx")
  .then(({ AnalyticsChart }) => ({ default: AnalyticsChart }))
  .catch(() => ({ default: () => <p role="alert">Chart unavailable. Reload the page to retry.</p> })));

const ranges = {
  "5m": "Last 5 minutes", "30m": "Last 30 minutes", "1h": "Last hour", "5h": "Last 5 hours", "12h": "Last 12 hours", "24h": "Last 24 hours", "3d": "Last 3 days",
  "7d": "Last 7 days", "30d": "Last 30 days", "90d": "Last 90 days", "1y": "Last year", custom: "Custom range",
};
const filterKeys: AnalyticsFilter[] = ["pool", "runner", "region", "release"];
const metricGroups = {
  utilization: "Runners", registration: "Registration", jobs: "Buildkite jobs",
  jobTelemetry: "Job health (runner-reported)", resources: "Resources",
  operations: "Operations", lifetime: "Container lifetime", cost: "Cost",
};
const costOnly = (metric: AnalyticsMetric) => analyticsMetrics[metric].type === "cost";
type PoolChoice = { id: string; name: string };
type AnalyticsView = "overview" | "jobs" | "jobHealth" | "operations" | "containers" | "cost" | "detail";
type ChartPanel = { title: string; metrics: AnalyticsMetric[]; stack?: boolean };

const analyticsViews: Record<Exclude<AnalyticsView, "detail">, ChartPanel[]> = {
  overview: [
    { title: "CPU", metrics: ["cpuCores", "cpuPeak"] },
    { title: "Memory", metrics: ["ramBytes", "ramPeak"] },
    { title: "Runner state", metrics: ["running", "starting", "draining"], stack: true },
    { title: "Runner activity", metrics: ["busy", "idle", "paused"], stack: true },
    { title: "Egress", metrics: ["outboundBytes"], stack: true },
    { title: "Ephemeral storage", metrics: ["ephemeralStorageBytes"] },
  ],
  jobs: [
    { title: "Job outcomes", metrics: ["passed", "failed", "canceled"], stack: true },
    { title: "Timed-out jobs", metrics: ["timedOutJobs"] },
    { title: "Job duration & queue wait", metrics: ["duration", "queueWait"] },
    { title: "Time to registration", metrics: ["registration"] },
    { title: "Job success rate", metrics: ["successRate"] },
  ],
  jobHealth: [
    { title: "OOM kills", metrics: ["oomKills"], stack: true },
    { title: "CPU throttled time", metrics: ["cpuThrottled"], stack: true },
    { title: "Checkout & artifact overhead", metrics: ["checkoutSeconds", "artifactSeconds"] },
    { title: "Peak job memory & disk growth", metrics: ["jobPeakMemory", "jobDiskGrowth"] },
  ],
  operations: [
    { title: "Scale & outcomes", metrics: ["scale", "succeeded", "deferred"] },
    { title: "Errors & timeouts", metrics: ["errors", "timeouts"] },
  ],
  containers: [
    { title: "Observed running pods", metrics: ["activePods"], stack: true },
    { title: "Runner state", metrics: ["running", "starting", "draining"], stack: true },
    { title: "Runner activity", metrics: ["busy", "idle", "paused"], stack: true },
    { title: "Observed runner-hours", metrics: ["runnerHours"], stack: true },
    { title: "Completed container lifetime", metrics: ["lifetime"] },
  ],
  cost: [
    { title: "Cost per period", metrics: ["cost"], stack: true },
    { title: "Cumulative measured cost", metrics: ["cumulativeCost"] },
    { title: "Idle vs busy cost", metrics: ["idleCost", "busyCost"], stack: true },
    { title: "Unit cost", metrics: ["perJob", "perBuildMinute"] },
    { title: "Bunny monthly cost snapshot", metrics: ["providerCost"] },
  ],
};

const metricCoverage = {
  utilization: "Stored runner counts sample every five minutes. Busy and idle counts need readable Buildkite activity.",
  registration: "Time from the manager creating a runner record to its first verified Buildkite connection.",
  jobs: "From completed command jobs visible to Buildkite’s API for the managed agent. Unseen jobs and periods without reads can leave gaps.",
  jobTelemetry: "Self-reported by the runner after each job finishes. Shown for diagnostics only and never used for billing, scaling, or drains.",
  resources: "From Bunny pod measurements. Missing pod observations can leave gaps.",
  lifetime: "Container time uses the span between first and last observed Bunny minutes. Runner-hours sum those pod times. The runner-state chart uses the manager’s lifecycle records.",
  operations: "Uses recorded operation outcomes. Pool-wide operations can lack a runner, region, or release.",
  cost: "Uses measured Bunny usage and the rate card. Idle cost pairs five-minute usage with five-minute activity samples within retention. Build minutes are observed command-job run minutes.",
};

const nonStackableMetrics = new Set<AnalyticsMetric>([
  "queueWait", "registration", "lifetime", "duration", "successRate", "cpuPeak",
  "ramPeak", "perJob", "perBuildMinute", "cumulativeCost",
  "checkoutSeconds", "artifactSeconds", "jobPeakMemory", "jobDiskGrowth",
]);

async function fetchAnalytics<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.any([AbortSignal.timeout(9_000), signal]),
  });
  if (response.status === 401) throw new Error("Sign in again to view analytics.");
  if (response.status === 422) throw new Error("Too many series. Filter by pool, runner, region, or release, or select a shorter range.");
  if (response.status === 400) throw new Error("Choose a valid date range within retained history, up to one year.");
  if (!response.ok) throw new Error("Analytics is unavailable right now.");
  return await response.json() as T;
}

function triggerDownload(content: string, type: string, filename: string) {
  const file = new Blob([content], { type });
  const href = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

function downloadCsv(reports: AnalyticsDashboardResponse["reports"]) {
  const parts = Object.entries(reports).map(([key, data]) => analyticsCsv(data, key as AnalyticsMetric, analyticsMetrics[key as AnalyticsMetric].unit));
  const csv = parts.map((part, index) => index === 0 ? part : part.slice(part.indexOf("\r\n") + 2)).join("");
  const [single] = Object.keys(reports);
  triggerDownload(csv, "text/csv;charset=utf-8", Object.keys(reports).length === 1 ? `magickites-${single}.csv` : "magickites-analytics.csv");
}

function EventLinks({ events, moreEvents }: { events: AnalyticsEvent[]; moreEvents: boolean }) {
  if (!events.length) return null;
  return <details className="analytics-detail">
    <summary>Activity markers ({events.length}{moreEvents ? "+" : ""})</summary>
    <ul>{events.map((event) => <li key={event.id}>
      <a href={analyticsEventHref(event)}>{analyticsDate.format(event.at)} · {event.poolId} · {event.kind}</a>
      {" "} {event.action}{event.outcome ? ` · ${event.outcome}` : ""}
    </li>)}</ul>
    {moreEvents && <p className="muted">Showing the newest markers. Choose a shorter date range to see earlier events.</p>}
  </details>;
}

function RecentMeasurements({ data }: { data: AnalyticsResponse }) {
  const [open, setOpen] = useState(false);
  if (!data.current.length && !data.previous?.series.length) return null;
  const recent = (series: AnalyticsResponse["current"], from: number, period: string) =>
    series.flatMap(({ id, label, points }) => points.filter(({ value }) => value !== null).slice(-25).map((point) => ({
      ...point, key: `${period}:${id}:${point.at}`, label, period, time: Math.max(from, point.at),
    })));
  const rows = open ? [
    ...recent(data.current, data.from, "Current"),
    ...(data.previous ? recent(data.previous.series, data.previous.from, "Previous") : []),
  ].sort((a, b) => b.time - a.time).slice(0, 25) : [];
  return <details className="analytics-detail" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Recent plotted values</summary>
    {open && <div className="table-wrap" tabIndex={0} role="region" aria-label="Recent plotted values">
      <table><thead><tr>{["When", "Group", "Period", "Value"].map((label) => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{rows.map(({ key, label, time, period, value }) => <tr key={key}>
          <td>{analyticsDate.format(time)}</td><td>{label}</td><td>{period}</td><td>{analyticsNumber.format(value!)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </details>;
}

function ReportChart({ data, title, unit, stack, link }: {
  data: AnalyticsResponse; title: string; unit: string; stack: boolean; link: string;
}) {
  const separate = !!(data.previous && data.alignment === "native");
  const { previous } = data;
  const currentData = useMemo(() => (separate ? { ...data, previous: null } : data), [data, separate]);
  const previousData = useMemo(
    () => (separate && previous ? { ...data, ...previous, current: previous.series, previous: null, events: [] } : null),
    [data, previous, separate],
  );
  return <Suspense fallback={<div className="analytics-chart-frame">
    <div className="history-chart analytics-chart" />
    <p className="analytics-chart-empty" role="status">Loading chart…</p>
  </div>}>
    {separate && <p className="muted">Stored intervals use their original clock boundaries. The periods appear separately so different elapsed intervals are not overlaid.</p>}
    {separate && <p className="muted">Current period</p>}
    <AnalyticsChart data={currentData} label={title} unit={unit} stacked={stack} link={link} />
    {previousData && <>
      <p className="muted">Previous period</p>
      <AnalyticsChart data={previousData} label={`${title}, previous period`} unit={unit} stacked={stack} link={`${link}-previous`} />
    </>}
  </Suspense>;
}

function DeltaBadge({ current, previous, polarity, unit }: {
  current: number | null | undefined;
  previous: number | null | undefined;
  polarity: TrendPolarity;
  unit?: string;
}) {
  const delta = computeTrendDelta(current, previous, polarity);
  if (!delta) return null;
  const tone = delta.sentiment === "good" ? "good" : delta.sentiment === "bad" ? "critical" : "inactive";
  return <span className={`badge ${tone}`}>{formatTrendDelta(delta, unit)} vs prior</span>;
}

function StatCard({ label, value, empty, valueTitle, help, badges, detail }: {
  label: string;
  value: string;
  empty?: boolean;
  valueTitle?: string;
  help?: string;
  badges?: ReactNode;
  detail?: string;
}) {
  return <div>
    <dt>
      <span>{label}</span>
      {help && <span className="analytics-help" tabIndex={0} role="img" aria-label={help} title={help}>?</span>}
    </dt>
    <dd className="analytics-stat-value">
      <span className={empty ? "analytics-stat-empty" : undefined} title={valueTitle}
        aria-label={empty && valueTitle ? `${value}, ${valueTitle}` : undefined}>{value}</span>
      {badges}
    </dd>
    {detail && <dd className="analytics-stat-detail" title={detail}>{detail}</dd>}
  </div>;
}

export function DashboardSummary({ summary, canSeeCost, compare }: {
  summary: AnalyticsSummary | undefined; canSeeCost: boolean; compare: boolean;
}) {
  if (!summary) return null;
  const prev = compare ? summary.previous ?? null : null;
  const formatCost = (value: number | null, incomplete: boolean): { value: string; empty?: boolean; valueTitle?: string } => {
    if (value !== null) {
      const formatted = formatMicrodollars(Math.round(value * 1e6));
      return incomplete
        ? { value: `${formatted} · partial`, valueTitle: "Partial cost: some usage is missing measurements or a rate card." }
        : { value: formatted };
    }
    if (incomplete) {
      return { value: "—", empty: true, valueTitle: "Measured cost unavailable: missing usage measurements or a rate card." };
    }
    return { value: formatMicrodollars(0) };
  };
  const todayCost = formatCost(summary.todayCost, summary.todayCostIncomplete);
  const monthCost = formatCost(summary.monthCost, summary.monthCostIncomplete);
  const totalJobs = summary.totalJobs ?? 0;
  const jobBreakdown = totalJobs > 0
    ? `${summary.passedJobs ?? 0} passed · ${summary.failedJobs ?? 0} failed${summary.timedOutJobs ? ` (${summary.timedOutJobs} timed out)` : ""}${summary.canceledJobs ? ` · ${summary.canceledJobs} canceled` : ""}`
    : undefined;
  const durationPair = formatDurationPair(summary.durationP50Seconds, summary.durationP95Seconds);
  const queueWaitPair = formatDurationPair(summary.queueWaitP50Seconds, summary.queueWaitP95Seconds);
  const registrationPair = formatDurationPair(summary.registrationP50Seconds, summary.registrationP95Seconds);
  const idlePct = summary.idleShare == null ? null : summary.idleShare * 100;
  const prevIdlePct = prev?.idleShare == null ? null : prev.idleShare * 100;
  const oomText = `${analyticsNumber.format(summary.oomKills ?? 0)} OOM · ${formatDurationSeconds(summary.throttledSeconds ?? 0)}`;

  return <dl className="analytics-summary">
    <StatCard
      label="Current containers"
      value={analyticsNumber.format(summary.containers ?? 0)}
      help="Ready containers currently observed across live pools."
    />
    {canSeeCost && <>
      <StatCard
        label="Today’s measured cost (UTC)"
        value={todayCost.value}
        empty={todayCost.empty}
        valueTitle={todayCost.valueTitle}
        help="Measured Bunny usage priced by the active rate card since 00:00 UTC."
      />
      <StatCard
        label="Month-to-date measured cost"
        value={monthCost.value}
        empty={monthCost.empty}
        valueTitle={monthCost.valueTitle}
        help="Measured Bunny usage priced by the active rate card for the current UTC month."
      />
    </>}
    <StatCard
      label="Jobs in range"
      value={analyticsNumber.format(totalJobs)}
      help="Completed command jobs visible to Buildkite in the selected range."
      badges={<DeltaBadge current={summary.totalJobs} previous={prev?.totalJobs} polarity="neutral" />}
      detail={jobBreakdown}
    />
    <StatCard
      label="Success rate"
      value={formatPercent(summary.successRate)}
      empty={summary.successRate == null}
      valueTitle={summary.successRate == null ? "No non-canceled completed jobs in this range." : undefined}
      help="Share of non-canceled completed jobs that passed. Excludes canceled jobs."
      badges={<DeltaBadge current={summary.successRate} previous={prev?.successRate} polarity="higher-is-better" />}
    />
    <StatCard
      label="Job duration (p50 / p95)"
      value={durationPair ?? "—"}
      empty={durationPair === null}
      valueTitle={durationPair === null ? "No completed jobs in this range." : undefined}
      help="Median and 95th-percentile runtime of completed jobs in this range."
      badges={<DeltaBadge current={summary.durationP95Seconds} previous={prev?.durationP95Seconds} polarity="lower-is-better" unit="s" />}
      detail={summary.averageJobSeconds != null ? `Mean ${formatDurationSeconds(summary.averageJobSeconds)}` : undefined}
    />
    <StatCard
      label="Queue wait (p50 / p95)"
      value={queueWaitPair ?? "—"}
      empty={queueWaitPair === null}
      valueTitle={queueWaitPair === null ? "No completed jobs with queue wait times in this range." : undefined}
      help="Median and 95th-percentile time jobs waited before starting."
      badges={<DeltaBadge current={summary.queueWaitP95Seconds} previous={prev?.queueWaitP95Seconds} polarity="lower-is-better" unit="s" />}
    />
    <StatCard
      label="Registration (p50 / p95)"
      value={registrationPair ?? "—"}
      empty={registrationPair === null}
      valueTitle={registrationPair === null ? "No runner registrations in this range." : undefined}
      help="Median and 95th-percentile time from runner creation to first verified Buildkite connection."
      badges={<DeltaBadge current={summary.registrationP95Seconds} previous={prev?.registrationP95Seconds} polarity="lower-is-better" unit="s" />}
    />
    <StatCard
      label="Idle share"
      value={formatPercent(idlePct)}
      empty={idlePct == null}
      valueTitle={idlePct == null ? "No runner activity samples in this range." : undefined}
      help="Share of five-minute runner activity samples spent idle or paused."
      badges={<DeltaBadge current={idlePct} previous={prevIdlePct} polarity="lower-is-better" />}
    />
    <StatCard
      label="OOM / CPU throttle"
      value={oomText}
      help="Self-reported by runners (diagnostic only). Never used for billing, scaling, or drains."
      badges={<>
        <DeltaBadge current={summary.oomKills} previous={prev?.oomKills} polarity="lower-is-better" />
        <DeltaBadge current={summary.throttledSeconds} previous={prev?.throttledSeconds} polarity="lower-is-better" unit="s" />
      </>}
    />
  </dl>;
}

type ContainerSummary = Pick<AnalyticsSummary, "containersList" | "moreContainers" | "lifetimeCounts" | "observedRunnerHours">;

export function ContainerTimes({ summary }: { summary: ContainerSummary }) {
  const ended = summary.lifetimeCounts?.some((count) => count > 0);
  return <div className="analytics-lifetimes">
    <dl className="analytics-summary">
      <StatCard
        label="Total observed runner-hours in range"
        value={analyticsNumber.format(summary.observedRunnerHours ?? 0)}
        help="Sum of observed pod uptime overlapping the selected range."
      />
    </dl>
    <h3>Container lifetime distribution</h3>
    {ended ? <dl className="analytics-summary">
      {["Under 5 min", "5–30 min", "30 min–2 h", "2–12 h", "12 h or more"].map((label, index) => (
        <StatCard key={label} label={label} value={analyticsNumber.format(summary.lifetimeCounts![index] ?? 0)} />
      ))}
    </dl> : <p className="muted">No completed container lifetimes observed for these dates.</p>}
    <details className="analytics-detail">
      <summary>Observed uptime by container</summary>
      {summary.containersList?.length ? <div className="table-wrap" tabIndex={0} role="region" aria-label="Observed container uptime">
        <table><thead><tr>{["Container", "Runner", "Pool", "Hours observed", "Lifecycle"].map((label) => <th scope="col" key={label}>{label}</th>)}</tr></thead>
          <tbody>{summary.containersList.map(({ podId, runner, poolId, hours, ended }) => <tr key={podId}>
            <td>{podId}</td><td>{runner}</td><td>{poolId}</td><td>{analyticsNumber.format(hours)}</td><td>{ended ? "Completed" : "End unconfirmed"}</td>
          </tr>)}</tbody></table>
      </div> : <p className="muted">No observed container uptime for these filters and dates.</p>}
      {summary.moreContainers && <p className="muted">Showing the 50 longest observed lifetimes. Narrow the filters to inspect other containers.</p>}
    </details>
  </div>;
}

export function AnalyticsPanel({ title, metrics, stack, merged, runnerReported, seriesLimited, stacked, link }: {
  title: string;
  metrics: readonly AnalyticsMetric[];
  stack?: boolean;
  merged: AnalyticsResponse | undefined;
  runnerReported: boolean;
  seriesLimited: boolean;
  stacked: boolean;
  link: string;
}) {
  return <section className="analytics-panel" aria-label={title}>
    <div className="analytics-panel-head">
      <h3>{title}</h3>
      <div className="analytics-panel-meta">
        {runnerReported && <span className="badge attention">Runner-reported</span>}
        {merged && <span className="muted">{merged.source === "live" ? "Live" : "Stored"} · {formatBucket(merged.width)} bins</span>}
      </div>
    </div>
    {seriesLimited && <p className="muted">Filter the scope or choose a shorter range to see this breakdown.</p>}
    {merged && <ReportChart data={merged} title={title}
      unit={analyticsMetrics[metrics[0]!].unit} stack={stacked && !!stack} link={link} />}
  </section>;
}

/** History and monthly cost use the same authorized analytics and CSV contract. */
export function AnalyticsDashboard({ pools, active, billing, canSeeCost }: {
  pools: readonly PoolChoice[]; active: boolean; billing?: { from: number; to: number; pool: string; live?: boolean }; canSeeCost: boolean;
}) {
  const link = useId();
  const [view, setView] = useState<AnalyticsView>(billing ? "detail" : "overview");
  const [metric, setMetric] = useState<AnalyticsMetric>(billing ? "cost" : "runners");
  const [group, setGroup] = useState<AnalyticsDimension>("fleet");
  const [range, setRange] = useState<keyof typeof ranges>("24h");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [custom, setCustom] = useState<{ from: number; to: number }>();
  const [filters, setFilters] = useState<AnalyticsFilters>({});
  const [compare, setCompare] = useState(false);
  const [stacked, setStacked] = useState(false);
  const [showEvents, setShowEvents] = useState(true);
  const [rangeError, setRangeError] = useState("");
  const shownView = view === "cost" && !canSeeCost ? "overview" : view;
  const selected = !canSeeCost && costOnly(metric) ? "runners" : metric;
  const definition = analyticsMetrics[selected];
  const panels = shownView === "detail" ? [] : analyticsViews[shownView];
  const panelMetrics = [...new Set(panels.flatMap(({ metrics }) => metrics))];
  const interval = billing ?? (range === "custom" ? custom : undefined);
  const params = new URLSearchParams();
  if (interval) {
    params.set("from", String(interval.from));
    params.set("to", String(interval.to));
  } else params.set("range", range);
  const optionsParams = new URLSearchParams(params);
  if (compare) params.set("compare", "1");
  const ready = active && (billing ? billing.from < billing.to : range !== "custom" || custom !== undefined);
  const optionsPath = `/v1/analytics?${optionsParams}&options=1`;
  const livePoll = billing ? billing.live !== false : range !== "custom";
  const choices = useQuery({
    queryKey: ["manager-history", optionsPath],
    queryFn: ({ signal }) => fetchAnalytics<AnalyticsChoices>(optionsPath, signal),
    enabled: ready,
    staleTime: 30_000,
    refetchInterval: livePoll ? 60_000 : false,
  }, queries);
  if (shownView === "detail") params.set("metric", selected);
  else params.set("metrics", panelMetrics.join(","));
  params.set("group", group);
  for (const filter of filterKeys) {
    const value = filter === "pool" && billing ? billing.pool : filters[filter];
    if (value) params.set(filter, value);
  }
  const path = `/v1/analytics?${params}`;
  const summaryParams = new URLSearchParams(params);
  summaryParams.delete("metrics");
  summaryParams.delete("metric");
  summaryParams.delete("group");
  const summaryPath = `/v1/analytics?${summaryParams}&summary=1`;
  const containerPath = `/v1/analytics?${summaryParams}&containers=1`;
  const refresh = range === "5m" && !billing ? 10_000 : range === "30m" && !billing ? 30_000 : 60_000;
  const staleTime = Math.min(refresh, 30_000);
  const summary = useQuery({
    queryKey: ["manager-history", summaryPath],
    queryFn: ({ signal }) => fetchAnalytics<AnalyticsSummary>(summaryPath, signal),
    enabled: ready && !billing,
    staleTime,
    refetchInterval: livePoll ? 60_000 : false,
  }, queries);
  const containers = useQuery({
    queryKey: ["manager-history", containerPath],
    queryFn: ({ signal }) => fetchAnalytics<ContainerSummary>(containerPath, signal),
    enabled: ready && shownView === "containers",
    staleTime,
    refetchInterval: livePoll ? 60_000 : false,
  }, queries);
  const series = useQuery({
    queryKey: ["manager-history", path],
    queryFn: ({ signal }) => fetchAnalytics<AnalyticsResponse | AnalyticsDashboardResponse>(path, signal),
    enabled: ready,
    staleTime,
    refetchInterval: livePoll ? refresh : false,
  }, queries);
  const grid = series.data && "reports" in series.data ? series.data : undefined;
  const data = series.data && "current" in series.data ? series.data : undefined;
  const reports = useMemo<AnalyticsDashboardResponse["reports"]>(
    () => grid?.reports ?? (data ? { [selected]: data } : {}),
    [grid, data, selected],
  );
  const hasData = Object.values(reports).some(hasMeasurements);
  const allowStack = shownView === "detail"
    ? !nonStackableMetrics.has(selected) && group !== "fleet"
    : panels.some(({ stack }) => stack);
  const status = rangeError || (!ready ? !billing && range === "custom" ? "Choose a start and end." : "" : series.isError
    ? series.error.message : series.isPending ? "Loading analytics…" : hasData
      ? data ? `${definition.label} per ${formatBucket(data.width)} · gaps are missing data` : ""
      : "No measurements for these filters and dates.");
  const events = useMemo(() => data?.events ?? grid?.events ?? [], [data, grid]);
  const visibleEvents = useMemo(() => (showEvents ? events : []), [showEvents, events]);
  const detailData = useMemo(
    () => (data ? (showEvents ? data : { ...data, events: [] }) : undefined),
    [data, showEvents],
  );
  const mergedPanels = useMemo(() => {
    const base = panels.map((panel) => ({
      ...panel,
      merged: mergeChartReports(panel.metrics, reports, []),
      runnerReported: panel.metrics.some(isRunnerReportedMetric),
    }));
    const eventPanelIndex = selectEventPanelIndex(base.map(({ merged }) => merged));
    if (!visibleEvents.length || !base[eventPanelIndex]?.merged) return base;
    return base.map((panel, index) => (
      index === eventPanelIndex && panel.merged
        ? { ...panel, merged: { ...panel.merged, events: visibleEvents } }
        : panel
    ));
  }, [panels, reports, visibleEvents]);
  const ratesMissing = Object.values(reports).some(({ rateCardMissing }) => rateCardMissing);
  const hasPrior = Object.values(reports).find(({ previous }) => previous)?.previous;

  const downloadJson = () => {
    const json = analyticsJsonReport({
      view: shownView,
      group,
      range: billing ? `${billing.from}-${billing.to}` : range,
      filters: billing ? { ...filters, pool: billing.pool } : filters,
      summary: summary.data,
      events,
      reports,
    });
    const filename = shownView === "detail" ? `magickites-${selected}.json` : `magickites-analytics-${shownView}.json`;
    triggerDownload(json, "application/json;charset=utf-8", filename);
  };

  return <div className="analytics-dashboard">
    <div className="filters analytics-filters">
      <label>View<select value={shownView} onChange={(event) => setView(event.target.value as AnalyticsView)}>
        {!billing && <>
          <option value="overview">Overview</option>
          <option value="jobs">Jobs</option>
          <option value="jobHealth">Job health</option>
          <option value="operations">Operations</option>
          <option value="containers">Containers</option>
        </>}
        {canSeeCost && <option value="cost">Cost</option>}
        <option value="detail">Metric detail</option>
      </select></label>
      {shownView === "detail" && <label>Metric<select value={selected} onChange={(event) => setMetric(event.target.value as AnalyticsMetric)}>
        {Object.entries(metricGroups).map(([type, label]) => {
          if (billing ? type !== "cost" : type === "cost" && !canSeeCost) return null;
          return <optgroup key={type} label={label}>
            {Object.entries(analyticsMetrics).filter(([, m]) => m.type === type)
              .map(([id, m]) => <option key={id} value={id}>{m.label}</option>)}
          </optgroup>;
        })}
      </select></label>}
      <label>Breakdown<select value={group} onChange={(event) => setGroup(event.target.value as AnalyticsDimension)}>
        {Object.entries(analyticsDimensions).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      {!billing && <label>Range<select value={range} onChange={(event) => {
        setRange(event.target.value as keyof typeof ranges);
        setRangeError("");
      }}>{Object.entries(ranges).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>}
      {filterKeys.filter((id) => !billing || id !== "pool").map((id) => {
        const items = id === "pool" ? pools.map(({ id, name }) => ({ id, label: name }))
          : choices.data?.[id] ?? [];
        const missing = filters[id] && !items.some((item) => item.id === filters[id]) ? filters[id] : undefined;
        return <label key={id}>{analyticsDimensions[id]}<select value={filters[id] ?? ""} onChange={(event) => {
          setFilters({ ...filters, [id]: event.target.value || undefined });
        }}>
          <option value="">All</option>
          {missing && <option value={missing}>{missing}</option>}
          {items.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
        </select></label>;
      })}
    </div>
    {range === "custom" && !billing && <form className="filters analytics-filters" onSubmit={(event) => {
      event.preventDefault();
      const start = Date.parse(from);
      const end = Date.parse(to);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || end > Date.now() || end - start > 366 * 86_400_000) {
        setRangeError("Choose a start before the end, with at most one year ending today or earlier.");
      } else {
        setCustom({ from: start, to: end });
        setRangeError("");
      }
    }}>
      <label>From (local time)<input type="datetime-local" value={from} onChange={(event) => setFrom(event.target.value)} required /></label>
      <label>To (local time)<input type="datetime-local" value={to} onChange={(event) => setTo(event.target.value)} required /></label>
      <Button type="submit">Apply dates</Button>
    </form>}
    <div className="analytics-actions">
      <label><input type="checkbox" checked={compare} onChange={(event) => setCompare(event.target.checked)} /> Compare previous period</label>
      {allowStack && <label><input type="checkbox" checked={stacked} onChange={(event) => setStacked(event.target.checked)} /> Stacked view</label>}
      <label><input type="checkbox" checked={showEvents} onChange={(event) => setShowEvents(event.target.checked)} /> Event markers</label>
      {hasData && !series.isError && <>
        <Button onClick={() => downloadCsv(reports)}>Download CSV</Button>
        <Button onClick={downloadJson}>Download JSON</Button>
      </>}
    </div>
    <p className="muted analytics-status" role="status">{status}</p>
    {choices.isError && <p className="muted">Some historical filters are unavailable. <Button onClick={() => void choices.refetch()}>Retry filters</Button></p>}
    {series.isError && <Button onClick={() => void series.refetch()}>Retry analytics</Button>}
    {ratesMissing && <p>{billing ? "Add a rate card to price measured usage." : <a href="#/usage">Add a rate card in Usage</a>}</p>}
    {hasPrior && <p className="muted">Previous period · {analyticsDate.format(hasPrior.from)} to {analyticsDate.format(hasPrior.to)}</p>}
    {!billing && ready && <DashboardSummary summary={summary.data} canSeeCost={canSeeCost} compare={compare} />}
    {ready && shownView === "detail" && <p className="muted flex flex-wrap items-center gap-2">
      {isRunnerReportedMetric(selected) && <span className="badge attention">Runner-reported</span>}
      <span>{selected === "providerCost"
        ? "Latest Bunny monthly cost per app in each bucket. These snapshots are separate from rate-card estimates and forecasts."
        : metricCoverage[definition.type]}</span>
    </p>}
    {ready && shownView === "overview" && <p className="muted">Gaps indicate missing measurements.</p>}
    {ready && shownView === "jobs" && <p className="muted">{metricCoverage.jobs} Success rate excludes canceled jobs.</p>}
    {ready && shownView === "jobHealth" && <p className="muted flex flex-wrap items-center gap-2">
      <span className="badge attention">Runner-reported</span>
      <span>{metricCoverage.jobTelemetry}</span>
    </p>}
    {ready && shownView === "operations" && <p className="muted">{metricCoverage.operations}</p>}
    {ready && shownView === "containers" && <p className="muted">{metricCoverage.lifetime}</p>}
    {ready && shownView === "cost" && <p className="muted">{metricCoverage.cost} Cumulative measured cost omits missing intervals.</p>}
    {active && detailData && !series.isError && <>
      <ReportChart data={detailData} title={definition.label} unit={definition.unit} stack={stacked && allowStack} link={link} />
      <RecentMeasurements data={detailData} />
    </>}
    {active && grid && !series.isError && <div className="analytics-grid">
      {mergedPanels.map(({ title, metrics, stack, merged, runnerReported }) => (
        <AnalyticsPanel
          key={title}
          title={title}
          metrics={metrics}
          stack={stack}
          merged={merged}
          runnerReported={runnerReported}
          seriesLimited={grid.seriesLimited.some((m) => metrics.includes(m))}
          stacked={stacked}
          link={link}
        />
      ))}
    </div>}
    {active && shownView === "containers" && containers.data && <ContainerTimes summary={containers.data} />}
    {active && shownView === "containers" && containers.isError && <p className="muted">Container lifetimes are unavailable. <Button onClick={() => void containers.refetch()}>Retry lifetimes</Button></p>}
    {!series.isError && <EventLinks events={events} moreEvents={data?.moreEvents ?? grid?.moreEvents ?? false} />}
  </div>;
}

export function createHistory(container: HTMLElement) {
  const root = createRoot(container);
  let generation = 0;
  let pools: readonly PoolChoice[] | null = null;
  let active = false;
  let canSeeCost = false;
  function render() {
    if (!pools) return;
    root.render(<AnalyticsDashboard key={generation} pools={pools} active={active} canSeeCost={canSeeCost} />);
  }
  return {
    setPools(next: readonly PoolChoice[], usage: boolean) {
      pools = next;
      canSeeCost = usage;
      container.hidden = false;
      render();
    },
    setActive(next: boolean) {
      if (active === next) return;
      active = next;
      render();
    },
    hide() {
      generation++;
      pools = null;
      container.hidden = true;
      root.render(null);
      queries.removeQueries({ queryKey: ["manager-history"] });
    },
  };
}

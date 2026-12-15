import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useId, useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  analyticsDimensions, analyticsMetrics, isRunnerReportedMetric, type AnalyticsChoices, type AnalyticsDimension,
  type AnalyticsFilter, type AnalyticsFilters, type AnalyticsMetric, type AnalyticsResponse,
  type AnalyticsDashboardResponse, type AnalyticsSummary, type AnalyticsEvent, type TrendPolarity,
} from "../../packages/metrics/analytics.ts";
import { countOpenAlerts } from "./activity-model.ts";
import {
  analyticsKpiLabels, analyticsMetaLabels, analyticsPanelTitles, metricDisplay, metricGroupLabels,
} from "./analytics-labels.ts";
import {
  analyticsCsv, analyticsDate, analyticsJsonReport, analyticsNumber, computeTrendDelta,
  formatDurationPair, formatDurationSeconds, formatPercent, formatTrendDelta, hasMeasurements,
  mergeChartReports, selectEventPanelIndex,
} from "./analytics-model.ts";
import {
  analyticsEventHref, analyticsTabs, dashboardHref, type AnalyticsTab,
} from "./dashboard-navigation.ts";
import {
  collectFleetAttentionItems, formatDashCount, summarizeFleetHealth, useAlertsSnapshot,
} from "./dashboard-pages.tsx";
import type { FleetResponse } from "./fleet-model.ts";
import { Badge } from "./fleet-view.tsx";
import { formatBucket } from "./history-model.ts";
import { queries } from "./queries.ts";
import { Button } from "./ui/button.tsx";
import { TabBar } from "./ui/tabs.tsx";
import { formatMicrodollars } from "./usage-model.ts";

const AnalyticsChart = lazy(() => import("./analytics-chart.tsx")
  .then(({ AnalyticsChart }) => ({ default: AnalyticsChart }))
  .catch(() => ({ default: () => <p role="alert">Chart unavailable. Reload the page to retry.</p> })));

const ranges = {
  "5m": "Last 5 minutes", "30m": "Last 30 minutes", "1h": "Last hour", "5h": "Last 5 hours", "12h": "Last 12 hours", "24h": "Last 24 hours", "3d": "Last 3 days",
  "7d": "Last 7 days", "30d": "Last 30 days", "90d": "Last 90 days", "1y": "Last year", custom: "Custom range",
};
const allFilterKeys: readonly AnalyticsFilter[] = ["pool", "runner", "region", "release"];

const costOnly = (metric: AnalyticsMetric) => analyticsMetrics[metric].type === "cost";
type PoolChoice = { id: string; name: string };
type ChartPanel = { title: string; metrics: readonly AnalyticsMetric[]; stack?: boolean; help?: string };

const filtersByTab: Record<AnalyticsTab, readonly AnalyticsFilter[]> = {
  overview: ["pool", "runner", "region", "release"],
  jobs: ["pool", "runner", "release"],
  resources: ["pool", "runner", "region", "release"],
  runners: ["pool", "runner", "region", "release"],
  cost: ["pool", "region"],
  regions: ["pool", "region"],
  operations: ["pool", "runner", "region", "release"],
};

export function tabApplicableFilters(tab: AnalyticsTab): readonly AnalyticsFilter[] {
  return filtersByTab[tab];
}

export function visibleAnalyticsTabs(canSeeCost: boolean) {
  return canSeeCost ? analyticsTabs : analyticsTabs.filter(({ id }) => id !== "cost");
}

const jobPanels: readonly ChartPanel[] = [
  { title: analyticsPanelTitles.jobOutcomes, metrics: ["passed", "failed", "canceled"], stack: true },
  { title: analyticsPanelTitles.timedOutJobs, metrics: ["timedOutJobs"] },
  { title: analyticsPanelTitles.jobDurationWait, metrics: ["duration", "queueWait"] },
  { title: analyticsPanelTitles.jobSuccessRate, metrics: ["successRate"] },
];

const resourceCorePanels: readonly ChartPanel[] = [
  { title: analyticsPanelTitles.cpu, metrics: ["cpuCores", "cpuPeak"] },
  { title: analyticsPanelTitles.memory, metrics: ["ramBytes", "ramPeak"] },
  { title: analyticsPanelTitles.dataSentOut, metrics: ["outboundBytes"], stack: true, help: metricDisplay.outboundBytes.tooltip },
  { title: analyticsPanelTitles.runnerDisk, metrics: ["ephemeralStorageBytes"], help: metricDisplay.ephemeralStorageBytes.tooltip },
];

const jobHealthPanels: readonly ChartPanel[] = [
  { title: analyticsPanelTitles.oomStops, metrics: ["oomKills"], stack: true, help: metricDisplay.oomKills.tooltip },
  { title: analyticsPanelTitles.cpuSlowed, metrics: ["cpuThrottled"], stack: true, help: metricDisplay.cpuThrottled.tooltip },
  { title: analyticsPanelTitles.jobSetupTime, metrics: ["checkoutSeconds", "artifactSeconds"] },
  { title: analyticsPanelTitles.jobPeakMemoryDisk, metrics: ["jobPeakMemory", "jobDiskGrowth"] },
];

const runnerPanels: readonly ChartPanel[] = [
  { title: analyticsPanelTitles.runningContainers, metrics: ["activePods"], stack: true },
  { title: analyticsPanelTitles.runnerStatus, metrics: ["running", "starting", "draining"], stack: true },
  { title: analyticsPanelTitles.runnerActivity, metrics: ["busy", "idle", "paused"], stack: true },
  { title: analyticsPanelTitles.timeUntilReady, metrics: ["registration"], help: metricDisplay.registration.tooltip },
  { title: analyticsPanelTitles.runnerHours, metrics: ["runnerHours"], stack: true },
  { title: analyticsPanelTitles.containerLifetime, metrics: ["lifetime"] },
];

const costPanels: readonly ChartPanel[] = [
  { title: analyticsPanelTitles.spendPerPeriod, metrics: ["cost"], stack: true, help: metricDisplay.cost.tooltip },
  { title: analyticsPanelTitles.totalSpendOverTime, metrics: ["cumulativeCost"], help: metricDisplay.cumulativeCost.tooltip },
  { title: analyticsPanelTitles.idleVsBusySpend, metrics: ["idleCost", "busyCost"], stack: true },
  { title: analyticsPanelTitles.unitSpend, metrics: ["perJob", "perBuildMinute"] },
  { title: analyticsPanelTitles.bunnyBill, metrics: ["providerCost"], help: metricDisplay.providerCost.tooltip },
];

const operationPanels: readonly ChartPanel[] = [
  { title: analyticsPanelTitles.scalingResults, metrics: ["scale", "succeeded", "deferred"] },
  { title: analyticsPanelTitles.actionFailures, metrics: ["errors", "timeouts"] },
];

function regionPanels(canSeeCost: boolean): readonly ChartPanel[] {
  return [
    { title: analyticsPanelTitles.containersByRegion, metrics: ["activePods"], stack: true },
    { title: analyticsPanelTitles.cpuByRegion, metrics: ["cpuCores"] },
    { title: analyticsPanelTitles.memoryByRegion, metrics: ["ramBytes"] },
    { title: analyticsPanelTitles.dataSentByRegion, metrics: ["outboundBytes"], stack: true, help: metricDisplay.outboundBytes.tooltip },
    ...(canSeeCost ? [{ title: analyticsPanelTitles.spendByRegion, metrics: ["cost"] as const, stack: true, help: metricDisplay.cost.tooltip }] : []),
  ];
}

interface SparkTileSpec {
  id: string;
  title: string;
  tab: AnalyticsTab;
  metrics: readonly AnalyticsMetric[];
  unit: string;
  summaryText: (reports: AnalyticsDashboardResponse["reports"], summary: AnalyticsSummary | undefined) => string;
}

function latestPointValue(report: AnalyticsResponse | undefined): number | null {
  if (!report) return null;
  let latestAt = -1;
  let latestVal: number | null = null;
  for (const series of report.current) {
    for (const point of series.points) {
      if (point.value !== null && point.at >= latestAt) {
        latestAt = point.at;
        latestVal = point.value;
      }
    }
  }
  return latestVal;
}

function sumReportPoints(report: AnalyticsResponse | undefined): number | null {
  if (!report) return null;
  let total = 0;
  let count = 0;
  for (const series of report.current) {
    for (const point of series.points) {
      if (point.value !== null) {
        total += point.value;
        count++;
      }
    }
  }
  return count > 0 ? total : null;
}

function distinctSeriesCount(reports: AnalyticsDashboardResponse["reports"]): number {
  const ids = new Set<string>();
  for (const report of Object.values(reports)) {
    if (!report) continue;
    for (const series of report.current) {
      if (series.points.some(({ value }) => value !== null)) ids.add(series.id);
    }
  }
  return ids.size;
}

function overviewSparkSpecs(canSeeCost: boolean): readonly SparkTileSpec[] {
  const tiles: SparkTileSpec[] = [
    {
      id: "jobs",
      title: "Jobs",
      tab: "jobs",
      metrics: ["passed", "failed"],
      unit: "jobs",
      summaryText: (_r, s) => s ? `${analyticsNumber.format(s.totalJobs ?? 0)} jobs` : "—",
    },
    {
      id: "cpu",
      title: "CPU",
      tab: "resources",
      metrics: ["cpuCores"],
      unit: "cores",
      summaryText: (r) => {
        const val = latestPointValue(r.cpuCores);
        return val === null ? "—" : `${analyticsNumber.format(Math.round(val * 100) / 100)} cores`;
      },
    },
    {
      id: "memory",
      title: "Memory",
      tab: "resources",
      metrics: ["ramBytes"],
      unit: "GiB",
      summaryText: (r) => {
        const val = latestPointValue(r.ramBytes);
        return val === null ? "—" : `${analyticsNumber.format(Math.round(val * 100) / 100)} GiB`;
      },
    },
    {
      id: "runners",
      title: "Runners",
      tab: "runners",
      metrics: ["busy", "idle"],
      unit: "runners",
      summaryText: (_r, s) => s ? `${analyticsNumber.format(s.containers ?? 0)} active` : "—",
    },
  ];
  if (canSeeCost) {
    tiles.push({
      id: "cost",
      title: "Cost",
      tab: "cost",
      metrics: ["cost"],
      unit: "USD",
      summaryText: (r) => {
        const total = sumReportPoints(r.cost);
        return total === null ? "—" : formatMicrodollars(Math.round(total * 1e6));
      },
    });
  }
  tiles.push({
    id: "operations",
    title: "Operations",
    tab: "operations",
    metrics: ["scale", "errors"],
    unit: "operations",
    summaryText: (r) => {
      const scaled = sumReportPoints(r.scale);
      const errs = sumReportPoints(r.errors);
      if (scaled === null && errs === null) return "—";
      return `${analyticsNumber.format(scaled ?? 0)} changes · ${analyticsNumber.format(errs ?? 0)} failed`;
    },
  });
  return tiles;
}

const metricCoverage: Record<typeof analyticsMetrics[AnalyticsMetric]["type"], string> = {
  utilization: "Stored runner counts sample every five minutes. Busy and idle counts need readable Buildkite activity.",
  registration: "Time from creating a runner to its first verified Buildkite connection.",
  jobs: "From completed command jobs visible to Buildkite’s API. Unseen jobs and gaps without reads leave spaces.",
  jobTelemetry: analyticsMetaLabels.runnerReportedTooltip,
  resources: "From Bunny container measurements. Missing readings leave gaps.",
  lifetime: "Container runtime uses the span between first and last seen Bunny minutes. Runner hours sum those times.",
  operations: "Uses recorded lifecycle action outcomes. Pool-wide actions can lack a runner, region, or release.",
  cost: "Uses measured Bunny usage and the active rate card. Build minutes come from completed Buildkite command jobs.",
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

function ReportChart({ data, title, unit, stack, link, fullRange }: {
  data: AnalyticsResponse; title: string; unit: string; stack: boolean; link: string; fullRange: boolean;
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
    <AnalyticsChart data={currentData} label={title} unit={unit} stacked={stack} link={link} fullRange={fullRange} />
    {previousData && <>
      <p className="muted">Previous period</p>
      <AnalyticsChart data={previousData} label={`${title}, previous period`} unit={unit} stacked={stack} link={`${link}-previous`} fullRange={fullRange} />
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

export function StatCard({ label, value, empty, valueTitle, help, badges, detail, href, tone }: {
  label: string;
  value: string;
  empty?: boolean;
  valueTitle?: string;
  help?: string;
  badges?: ReactNode;
  detail?: string;
  href?: string;
  tone?: "good" | "attention" | "critical";
}) {
  const valueClass = empty
    ? "analytics-stat-empty"
    : tone ? `analytics-stat-tone-${tone}` : undefined;
  const body = <>
    <dt>
      <span>{label}</span>
      {help && <span className="analytics-help" tabIndex={0} role="img" aria-label={help} title={help}>?</span>}
    </dt>
    <dd className="analytics-stat-value">
      <span className={valueClass} title={valueTitle}
        aria-label={empty && valueTitle ? `${value}, ${valueTitle}` : undefined}>{value}</span>
      {badges}
    </dd>
    {detail && <dd className="analytics-stat-detail" title={detail}>{detail}</dd>}
  </>;
  if (href) {
    return <div className="analytics-stat-card analytics-stat-card-link">
      <a className="analytics-stat-link" href={href}>{body}</a>
    </div>;
  }
  return <div className="analytics-stat-card">{body}</div>;
}

function formatCostStat(value: number | null, incomplete: boolean): {
  value: string;
  empty?: boolean;
  valueTitle?: string;
  badges?: ReactNode;
} {
  if (value !== null) {
    const formatted = formatMicrodollars(Math.round(value * 1e6));
    return incomplete
      ? {
        value: formatted,
        badges: <span className="badge attention" title={analyticsMetaLabels.partialCostTooltip}>{analyticsMetaLabels.partialBadge}</span>,
      }
      : { value: formatted };
  }
  if (incomplete) {
    return { value: "—", empty: true, valueTitle: analyticsMetaLabels.missingCostTooltip };
  }
  return { value: formatMicrodollars(0) };
}

export function OverviewStatusHeader({ summary, fleet, canSeeCost, compare }: {
  summary: AnalyticsSummary | undefined;
  fleet?: FleetResponse | null;
  canSeeCost: boolean;
  compare: boolean;
}) {
  const alertState = useAlertsSnapshot();
  const alertData = alertState?.data;
  const { open, critical } = countOpenAlerts(alertData);
  const prev = compare ? summary?.previous ?? null : null;

  const health = fleet ? summarizeFleetHealth(fleet, alertData) : null;

  const runnerCount = fleet ? fleet.totals.readyPods : (summary ? (summary.containers ?? 0) : null);
  const runnersDetail = fleet
    ? (fleet.totals.busyAgents !== null && fleet.totals.idleAgents !== null
      ? `${fleet.totals.busyAgents} busy · ${fleet.totals.idleAgents} idle`
      : fleet.totals.readyPods === 0 ? "None active" : undefined)
    : undefined;

  const queueWaitPair = summary ? formatDurationPair(summary.queueWaitP50Seconds, summary.queueWaitP95Seconds) : null;
  const livePending = fleet && fleet.totals.desiredRunners !== null && fleet.totals.readyPods !== null
    ? Math.max(0, fleet.totals.desiredRunners - fleet.totals.readyPods)
    : null;
  const queueValue = livePending !== null ? formatDashCount(livePending) : (queueWaitPair ?? "—");
  const queueEmpty = livePending === null && queueWaitPair === null;
  const queueDetail = livePending !== null
    ? (queueWaitPair ? `Wait ${queueWaitPair}` : "No wait in range")
    : (queueWaitPair ? "Wait for a runner" : undefined);

  const totalJobs = summary?.totalJobs ?? 0;
  const jobsDetail = summary && totalJobs > 0
    ? `${formatPercent(summary.successRate)} passed · ${summary.failedJobs ?? 0} failed`
    : undefined;

  const alertsValue = alertData ? String(open) : "—";
  const alertsEmpty = !alertData;
  const alertsTitle = !alertData
    ? (alertState?.status === "error" ? "Alerts are unavailable right now." : "Loading open alerts.")
    : undefined;
  const alertsDetail = alertData
    ? (critical > 0 ? `${critical} critical` : open > 0 ? "Open alerts" : "No open alerts")
    : undefined;
  const alertsTone = critical > 0 ? "critical" : open > 0 ? "attention" : alertData ? "good" : undefined;

  const todayCost = summary ? formatCostStat(summary.todayCost, summary.todayCostIncomplete) : { value: "—", empty: true, valueTitle: "Loading cost data." };
  const monthCost = summary ? formatCostStat(summary.monthCost, summary.monthCostIncomplete) : { value: "—", empty: true, valueTitle: "Loading cost data." };

  return <dl className="analytics-summary analytics-overview-kpis">
    <StatCard
      label={analyticsKpiLabels.fleetHealth.label}
      value={health ? health.label : "—"}
      empty={!health}
      tone={health?.tone}
      valueTitle={health ? undefined : "Waiting for live fleet status."}
      help={analyticsKpiLabels.fleetHealth.tooltip}
      detail={health?.detail}
    />
    <StatCard
      label={analyticsKpiLabels.runners.label}
      value={runnerCount !== null ? analyticsNumber.format(runnerCount) : "—"}
      empty={runnerCount === null}
      valueTitle={runnerCount === null ? "Waiting for runner counts." : undefined}
      help={analyticsKpiLabels.runners.tooltip}
      detail={runnersDetail}
    />
    <StatCard
      label={analyticsKpiLabels.queueDepth.label}
      value={queueValue}
      empty={queueEmpty}
      valueTitle={queueEmpty ? "No pending runners or job wait times in this range." : undefined}
      help={analyticsKpiLabels.queueDepth.tooltip}
      detail={queueDetail}
    />
    <StatCard
      label={analyticsKpiLabels.jobs.label}
      value={summary ? analyticsNumber.format(totalJobs) : "—"}
      empty={!summary}
      valueTitle={!summary ? "Loading job totals." : undefined}
      help={analyticsKpiLabels.jobs.tooltip}
      badges={summary ? <DeltaBadge current={summary.totalJobs} previous={prev?.totalJobs} polarity="neutral" /> : undefined}
      detail={jobsDetail}
    />
    <StatCard
      label={analyticsKpiLabels.alerts.label}
      value={alertsValue}
      empty={alertsEmpty}
      tone={alertsTone}
      valueTitle={alertsTitle}
      help={analyticsKpiLabels.alerts.tooltip}
      detail={alertsDetail}
      href={dashboardHref({ section: "activity" })}
    />
    {canSeeCost && <>
      <StatCard
        label={analyticsKpiLabels.costToday.label}
        value={todayCost.value}
        empty={todayCost.empty}
        valueTitle={todayCost.valueTitle}
        badges={todayCost.badges}
        help={analyticsKpiLabels.costToday.tooltip}
      />
      <StatCard
        label={analyticsKpiLabels.costMonth.label}
        value={monthCost.value}
        empty={monthCost.empty}
        valueTitle={monthCost.valueTitle}
        badges={monthCost.badges}
        help={analyticsKpiLabels.costMonth.tooltip}
      />
    </>}
  </dl>;
}

/**
 * Full KPI summary component (plain-language labels, zeros for zero values,
 * em dashes with tooltips for uncomputable ratios/percentiles, partial badge for incomplete cost).
 */
export function DashboardSummary({ summary, canSeeCost, compare }: {
  summary: AnalyticsSummary | undefined; canSeeCost: boolean; compare: boolean;
}) {
  if (!summary) return null;
  const prev = compare ? summary.previous ?? null : null;
  const todayCost = formatCostStat(summary.todayCost, summary.todayCostIncomplete);
  const monthCost = formatCostStat(summary.monthCost, summary.monthCostIncomplete);
  const totalJobs = summary.totalJobs ?? 0;
  const jobBreakdown = totalJobs > 0
    ? `${summary.passedJobs ?? 0} passed · ${summary.failedJobs ?? 0} failed${summary.timedOutJobs ? ` (${summary.timedOutJobs} timed out)` : ""}${summary.canceledJobs ? ` · ${summary.canceledJobs} canceled` : ""}`
    : undefined;
  const durationPair = formatDurationPair(summary.durationP50Seconds, summary.durationP95Seconds);
  const queueWaitPair = formatDurationPair(summary.queueWaitP50Seconds, summary.queueWaitP95Seconds);
  const registrationPair = formatDurationPair(summary.registrationP50Seconds, summary.registrationP95Seconds);
  const idlePct = summary.idleShare == null ? null : summary.idleShare * 100;
  const prevIdlePct = prev?.idleShare == null ? null : prev.idleShare * 100;
  const limitHitsText = `${analyticsNumber.format(summary.oomKills ?? 0)} memory · ${formatDurationSeconds(summary.throttledSeconds ?? 0)} CPU`;

  return <dl className="analytics-summary">
    <StatCard
      label={analyticsKpiLabels.runningContainers.label}
      value={analyticsNumber.format(summary.containers ?? 0)}
      help={analyticsKpiLabels.runningContainers.tooltip}
    />
    {canSeeCost && <>
      <StatCard
        label={analyticsKpiLabels.costToday.label}
        value={todayCost.value}
        empty={todayCost.empty}
        valueTitle={todayCost.valueTitle}
        badges={todayCost.badges}
        help={analyticsKpiLabels.costToday.tooltip}
      />
      <StatCard
        label={analyticsKpiLabels.costMonth.label}
        value={monthCost.value}
        empty={monthCost.empty}
        valueTitle={monthCost.valueTitle}
        badges={monthCost.badges}
        help={analyticsKpiLabels.costMonth.tooltip}
      />
    </>}
    <StatCard
      label={analyticsKpiLabels.jobs.label}
      value={analyticsNumber.format(totalJobs)}
      help={analyticsKpiLabels.jobs.tooltip}
      badges={<DeltaBadge current={summary.totalJobs} previous={prev?.totalJobs} polarity="neutral" />}
      detail={jobBreakdown}
    />
    <StatCard
      label={analyticsKpiLabels.successRate.label}
      value={formatPercent(summary.successRate)}
      empty={summary.successRate == null}
      valueTitle={summary.successRate == null ? "No non-canceled completed jobs in this range." : undefined}
      help={analyticsKpiLabels.successRate.tooltip}
      badges={<DeltaBadge current={summary.successRate} previous={prev?.successRate} polarity="higher-is-better" />}
    />
    <StatCard
      label={analyticsKpiLabels.jobDuration.label}
      value={durationPair ?? "—"}
      empty={durationPair === null}
      valueTitle={durationPair === null ? "No completed jobs in this range." : undefined}
      help={analyticsKpiLabels.jobDuration.tooltip}
      badges={<DeltaBadge current={summary.durationP95Seconds} previous={prev?.durationP95Seconds} polarity="lower-is-better" unit="s" />}
      detail={summary.averageJobSeconds != null ? `Average ${formatDurationSeconds(summary.averageJobSeconds)}` : undefined}
    />
    <StatCard
      label={analyticsKpiLabels.queueWait.label}
      value={queueWaitPair ?? "—"}
      empty={queueWaitPair === null}
      valueTitle={queueWaitPair === null ? "No completed jobs with queue wait times in this range." : undefined}
      help={analyticsKpiLabels.queueWait.tooltip}
      badges={<DeltaBadge current={summary.queueWaitP95Seconds} previous={prev?.queueWaitP95Seconds} polarity="lower-is-better" unit="s" />}
    />
    <StatCard
      label={analyticsKpiLabels.timeUntilReady.label}
      value={registrationPair ?? "—"}
      empty={registrationPair === null}
      valueTitle={registrationPair === null ? "No new runners connected in this range." : undefined}
      help={analyticsKpiLabels.timeUntilReady.tooltip}
      badges={<DeltaBadge current={summary.registrationP95Seconds} previous={prev?.registrationP95Seconds} polarity="lower-is-better" unit="s" />}
    />
    <StatCard
      label={analyticsKpiLabels.timeSpentIdle.label}
      value={formatPercent(idlePct)}
      empty={idlePct == null}
      valueTitle={idlePct == null ? "No runner activity samples in this range." : undefined}
      help={analyticsKpiLabels.timeSpentIdle.tooltip}
      badges={<DeltaBadge current={idlePct} previous={prevIdlePct} polarity="lower-is-better" />}
    />
    <StatCard
      label={analyticsKpiLabels.limitHits.label}
      value={limitHitsText}
      help={analyticsKpiLabels.limitHits.tooltip}
      badges={<>
        <DeltaBadge current={summary.oomKills} previous={prev?.oomKills} polarity="lower-is-better" />
        <DeltaBadge current={summary.throttledSeconds} previous={prev?.throttledSeconds} polarity="lower-is-better" unit="s" />
      </>}
    />
  </dl>;
}

function DrilldownKpis({ tab, summary, reports, containers, canSeeCost, compare }: {
  tab: Exclude<AnalyticsTab, "overview">;
  summary: AnalyticsSummary | undefined;
  reports: AnalyticsDashboardResponse["reports"];
  containers: ContainerSummary | undefined;
  canSeeCost: boolean;
  compare: boolean;
}) {
  const prev = compare ? summary?.previous ?? null : null;
  if (tab === "jobs") {
    const totalJobs = summary?.totalJobs ?? 0;
    const jobBreakdown = summary && totalJobs > 0
      ? `${summary.passedJobs ?? 0} passed · ${summary.failedJobs ?? 0} failed${summary.timedOutJobs ? ` (${summary.timedOutJobs} timed out)` : ""}`
      : undefined;
    const durationPair = formatDurationPair(summary?.durationP50Seconds, summary?.durationP95Seconds);
    const queueWaitPair = formatDurationPair(summary?.queueWaitP50Seconds, summary?.queueWaitP95Seconds);
    return <dl className="analytics-summary analytics-tab-kpis">
      <StatCard label={analyticsKpiLabels.jobs.label} value={analyticsNumber.format(totalJobs)}
        help={analyticsKpiLabels.jobs.tooltip} detail={jobBreakdown}
        badges={<DeltaBadge current={summary?.totalJobs} previous={prev?.totalJobs} polarity="neutral" />} />
      <StatCard label={analyticsKpiLabels.successRate.label} value={formatPercent(summary?.successRate)}
        empty={summary?.successRate == null}
        valueTitle={summary?.successRate == null ? "No non-canceled completed jobs in this range." : undefined}
        help={analyticsKpiLabels.successRate.tooltip}
        badges={<DeltaBadge current={summary?.successRate} previous={prev?.successRate} polarity="higher-is-better" />} />
      <StatCard label={analyticsKpiLabels.jobDuration.label} value={durationPair ?? "—"}
        empty={durationPair === null}
        valueTitle={durationPair === null ? "No completed jobs in this range." : undefined}
        help={analyticsKpiLabels.jobDuration.tooltip}
        detail={summary?.averageJobSeconds != null ? `Average ${formatDurationSeconds(summary.averageJobSeconds)}` : undefined}
        badges={<DeltaBadge current={summary?.durationP95Seconds} previous={prev?.durationP95Seconds} polarity="lower-is-better" unit="s" />} />
      <StatCard label={analyticsKpiLabels.queueWait.label} value={queueWaitPair ?? "—"}
        empty={queueWaitPair === null}
        valueTitle={queueWaitPair === null ? "No completed jobs with queue wait times in this range." : undefined}
        help={analyticsKpiLabels.queueWait.tooltip}
        badges={<DeltaBadge current={summary?.queueWaitP95Seconds} previous={prev?.queueWaitP95Seconds} polarity="lower-is-better" unit="s" />} />
    </dl>;
  }
  if (tab === "resources") {
    const cpuLatest = latestPointValue(reports.cpuCores);
    const ramLatest = latestPointValue(reports.ramBytes);
    const diskLatest = latestPointValue(reports.ephemeralStorageBytes);
    const limitHitsText = `${analyticsNumber.format(summary?.oomKills ?? 0)} memory · ${formatDurationSeconds(summary?.throttledSeconds ?? 0)} CPU`;
    return <dl className="analytics-summary analytics-tab-kpis">
      <StatCard label={analyticsKpiLabels.cpuAverage.label}
        value={cpuLatest === null ? "—" : `${analyticsNumber.format(Math.round(cpuLatest * 100) / 100)} cores`}
        empty={cpuLatest === null}
        valueTitle={cpuLatest === null ? "No CPU measurements in this range." : undefined}
        help={analyticsKpiLabels.cpuAverage.tooltip} />
      <StatCard label={analyticsKpiLabels.memoryAverage.label}
        value={ramLatest === null ? "—" : `${analyticsNumber.format(Math.round(ramLatest * 100) / 100)} GiB`}
        empty={ramLatest === null}
        valueTitle={ramLatest === null ? "No memory measurements in this range." : undefined}
        help={analyticsKpiLabels.memoryAverage.tooltip} />
      <StatCard label={analyticsKpiLabels.runnerDisk.label}
        value={diskLatest === null ? "—" : `${analyticsNumber.format(Math.round(diskLatest * 100) / 100)} GiB`}
        empty={diskLatest === null}
        valueTitle={diskLatest === null ? "No temporary disk measurements in this range." : undefined}
        help={analyticsKpiLabels.runnerDisk.tooltip} />
      <StatCard label={analyticsKpiLabels.limitHits.label} value={limitHitsText}
        help={analyticsKpiLabels.limitHits.tooltip} />
    </dl>;
  }
  if (tab === "runners") {
    const registrationPair = formatDurationPair(summary?.registrationP50Seconds, summary?.registrationP95Seconds);
    const idlePct = summary?.idleShare == null ? null : summary.idleShare * 100;
    const prevIdlePct = prev?.idleShare == null ? null : prev.idleShare * 100;
    const runnerHours = containers ? (containers.observedRunnerHours ?? 0) : null;
    return <dl className="analytics-summary analytics-tab-kpis">
      <StatCard label={analyticsKpiLabels.runningContainers.label}
        value={analyticsNumber.format(summary?.containers ?? 0)}
        help={analyticsKpiLabels.runningContainers.tooltip} />
      <StatCard label={analyticsKpiLabels.timeUntilReady.label}
        value={registrationPair ?? "—"}
        empty={registrationPair === null}
        valueTitle={registrationPair === null ? "No new runners connected in this range." : undefined}
        help={analyticsKpiLabels.timeUntilReady.tooltip}
        badges={<DeltaBadge current={summary?.registrationP95Seconds} previous={prev?.registrationP95Seconds} polarity="lower-is-better" unit="s" />} />
      <StatCard label={analyticsKpiLabels.timeSpentIdle.label}
        value={formatPercent(idlePct)}
        empty={idlePct == null}
        valueTitle={idlePct == null ? "No runner activity samples in this range." : undefined}
        help={analyticsKpiLabels.timeSpentIdle.tooltip}
        badges={<DeltaBadge current={idlePct} previous={prevIdlePct} polarity="lower-is-better" />} />
      <StatCard label={analyticsKpiLabels.runnerHours.label}
        value={runnerHours === null ? "—" : `${analyticsNumber.format(runnerHours)} h`}
        empty={runnerHours === null}
        valueTitle={runnerHours === null ? "Loading runner hours." : undefined}
        help={analyticsKpiLabels.runnerHours.tooltip} />
    </dl>;
  }
  if (tab === "cost") {
    const todayCost = summary ? formatCostStat(summary.todayCost, summary.todayCostIncomplete) : { value: "—", empty: true, valueTitle: "Loading cost data." };
    const monthCost = summary ? formatCostStat(summary.monthCost, summary.monthCostIncomplete) : { value: "—", empty: true, valueTitle: "Loading cost data." };
    const idlePct = summary?.idleShare == null ? null : summary.idleShare * 100;
    return <dl className="analytics-summary analytics-tab-kpis">
      <StatCard label={analyticsKpiLabels.costToday.label} value={todayCost.value}
        empty={todayCost.empty} valueTitle={todayCost.valueTitle} badges={todayCost.badges}
        help={analyticsKpiLabels.costToday.tooltip} />
      <StatCard label={analyticsKpiLabels.costMonth.label} value={monthCost.value}
        empty={monthCost.empty} valueTitle={monthCost.valueTitle} badges={monthCost.badges}
        help={analyticsKpiLabels.costMonth.tooltip} />
      <StatCard label={analyticsKpiLabels.timeSpentIdle.label} value={formatPercent(idlePct)}
        empty={idlePct == null}
        valueTitle={idlePct == null ? "No runner activity samples in this range." : undefined}
        help={analyticsKpiLabels.timeSpentIdle.tooltip} />
      <StatCard label={analyticsKpiLabels.jobs.label} value={analyticsNumber.format(summary?.totalJobs ?? 0)}
        help={analyticsKpiLabels.jobs.tooltip} />
    </dl>;
  }
  if (tab === "regions") {
    const activeRegions = distinctSeriesCount(reports);
    const dataSent = sumReportPoints(reports.outboundBytes);
    const monthCost = summary ? formatCostStat(summary.monthCost, summary.monthCostIncomplete) : { value: "—", empty: true, valueTitle: "Loading cost data." };
    return <dl className="analytics-summary analytics-tab-kpis">
      <StatCard label={analyticsKpiLabels.activeRegions.label} value={analyticsNumber.format(activeRegions)}
        help={analyticsKpiLabels.activeRegions.tooltip} />
      <StatCard label={analyticsKpiLabels.runningContainers.label} value={analyticsNumber.format(summary?.containers ?? 0)}
        help={analyticsKpiLabels.runningContainers.tooltip} />
      <StatCard label={analyticsKpiLabels.dataSentOut.label}
        value={dataSent === null ? "0 GB" : `${analyticsNumber.format(Math.round(dataSent * 100) / 100)} GB`}
        help={analyticsKpiLabels.dataSentOut.tooltip} />
      {canSeeCost && <StatCard label={analyticsKpiLabels.costMonth.label} value={monthCost.value}
        empty={monthCost.empty} valueTitle={monthCost.valueTitle} badges={monthCost.badges}
        help={analyticsKpiLabels.costMonth.tooltip} />}
    </dl>;
  }
  // operations
  const scaled = sumReportPoints(reports.scale) ?? 0;
  const succeeded = sumReportPoints(reports.succeeded) ?? 0;
  const deferred = sumReportPoints(reports.deferred) ?? 0;
  const failedAndTimedOut = (sumReportPoints(reports.errors) ?? 0) + (sumReportPoints(reports.timeouts) ?? 0);
  return <dl className="analytics-summary analytics-tab-kpis">
    <StatCard label={analyticsKpiLabels.scalingChanges.label} value={analyticsNumber.format(scaled)}
      help={analyticsKpiLabels.scalingChanges.tooltip} />
    <StatCard label={analyticsKpiLabels.completedActions.label} value={analyticsNumber.format(succeeded)}
      help={analyticsKpiLabels.completedActions.tooltip} />
    <StatCard label={analyticsKpiLabels.delayedActions.label} value={analyticsNumber.format(deferred)}
      help={analyticsKpiLabels.delayedActions.tooltip} />
    <StatCard label={analyticsKpiLabels.failedActions.label} value={analyticsNumber.format(failedAndTimedOut)}
      tone={failedAndTimedOut > 0 ? "attention" : undefined}
      help={analyticsKpiLabels.failedActions.tooltip} />
  </dl>;
}

type ContainerSummary = Pick<AnalyticsSummary, "containersList" | "moreContainers" | "lifetimeCounts" | "observedRunnerHours">;

export function ContainerTimes({ summary }: { summary: ContainerSummary }) {
  const ended = summary.lifetimeCounts?.some((count) => count > 0);
  return <div className="analytics-lifetimes">
    <dl className="analytics-summary analytics-tab-kpis">
      <StatCard
        label={analyticsKpiLabels.runnerHours.label}
        value={analyticsNumber.format(summary.observedRunnerHours ?? 0)}
        help={analyticsKpiLabels.runnerHours.tooltip}
      />
    </dl>
    <h3>{analyticsPanelTitles.containerLifetime}</h3>
    {ended ? <dl className="analytics-summary analytics-tab-kpis">
      {["Under 5 min", "5–30 min", "30 min–2 h", "2–12 h", "12 h or more"].map((label, index) => (
        <StatCard key={label} label={label} value={analyticsNumber.format(summary.lifetimeCounts![index] ?? 0)} />
      ))}
    </dl> : <p className="muted">No completed containers in these dates.</p>}
    <details className="analytics-detail">
      <summary>Uptime by container</summary>
      {summary.containersList?.length ? <div className="table-wrap" tabIndex={0} role="region" aria-label="Container uptime">
        <table><thead><tr>{["Container", "Runner", "Pool", "Hours running", "Status"].map((label) => <th scope="col" key={label}>{label}</th>)}</tr></thead>
          <tbody>{summary.containersList.map(({ podId, runner, poolId, hours, ended }) => <tr key={podId}>
            <td>{podId}</td><td>{runner}</td><td>{poolId}</td><td>{analyticsNumber.format(hours)}</td><td>{ended ? "Completed" : "End unconfirmed"}</td>
          </tr>)}</tbody></table>
      </div> : <p className="muted">No container uptime for these filters and dates.</p>}
      {summary.moreContainers && <p className="muted">Showing the 50 longest container runtimes. Narrow the filters to inspect others.</p>}
    </details>
  </div>;
}

export function AnalyticsPanel({ title, metrics, stack, merged, runnerReported, seriesLimited, stacked, link, fullRange = false, help }: {
  title: string;
  metrics: readonly AnalyticsMetric[];
  stack?: boolean;
  merged: AnalyticsResponse | undefined;
  runnerReported: boolean;
  seriesLimited: boolean;
  stacked: boolean;
  link: string;
  fullRange?: boolean;
  help?: string;
}) {
  return <section className="analytics-panel" aria-label={title}>
    <div className="analytics-panel-head">
      <div className="analytics-panel-title">
        <h3>{title}</h3>
        {help && <span className="analytics-help" tabIndex={0} role="img" aria-label={help} title={help}>?</span>}
      </div>
      <div className="analytics-panel-meta">
        {runnerReported && <span className="badge attention" title={analyticsMetaLabels.runnerReportedTooltip}>
          {analyticsMetaLabels.runnerReportedBadge}
        </span>}
        {merged && <span className="muted">
          {merged.source === "live" ? "Live · " : ""}{analyticsMetaLabels.pointInterval(formatBucket(merged.width))}
        </span>}
      </div>
    </div>
    {seriesLimited && <p className="muted">Filter the scope or choose a shorter range to see this breakdown.</p>}
    {merged && <ReportChart data={merged} title={title}
      unit={analyticsMetrics[metrics[0]!].unit} stack={stacked && !!stack} link={link} fullRange={fullRange} />}
  </section>;
}

export function AnalyticsTabs({ activeTab, canSeeCost, onSelectTab }: {
  activeTab: AnalyticsTab;
  canSeeCost: boolean;
  onSelectTab: (tab: AnalyticsTab) => void;
}) {
  const tabs = visibleAnalyticsTabs(canSeeCost);
  return <TabBar
    tabs={tabs}
    activeTab={activeTab}
    onSelectTab={onSelectTab}
    hrefFor={(id) => dashboardHref({ section: "history", tab: id })}
    idPrefix="analytics"
    ariaLabel="Analytics sections"
    className="analytics-tabs"
    tabClassName="analytics-tab"
  />;
}

function OverviewNeedsAttention({ fleet }: { fleet?: FleetResponse | null }) {
  const alertState = useAlertsSnapshot();
  const items = collectFleetAttentionItems(fleet, alertState?.data);
  return <section className="analytics-attention" aria-label="Needs attention">
    <h3>Needs attention</h3>
    {items.length > 0 ? <ul className="analytics-attention-list">
      {items.map((item) => <li key={item.id} className="analytics-attention-item">
        <Badge tone={item.severity} label={item.severity === "critical" ? "Critical" : "Attention"} />
        <a href={item.href} className="analytics-attention-link">{item.label}</a>
        {item.detail && <span className="muted">{item.detail}</span>}
      </li>)}
    </ul> : <p className="muted">All pools and alerts look healthy.</p>}
  </section>;
}

/** History and monthly cost use the same authorized analytics and CSV contract. */
export function AnalyticsDashboard({
  pools, active, billing, canSeeCost, tab: controlledTab, onSelectTab, fleet,
}: {
  pools: readonly PoolChoice[];
  active: boolean;
  billing?: { from: number; to: number; pool: string; live?: boolean };
  canSeeCost: boolean;
  tab?: AnalyticsTab;
  onSelectTab?: (tab: AnalyticsTab) => void;
  fleet?: FleetResponse | null;
}) {
  const link = useId();
  const filterBarId = useId();
  const [internalTab, setInternalTab] = useState<AnalyticsTab>("overview");
  const [customMetric, setCustomMetric] = useState<AnalyticsMetric>(billing ? "cost" : "runners");
  const [group, setGroup] = useState<AnalyticsDimension>("fleet");
  const [range, setRange] = useState<keyof typeof ranges>("24h");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [custom, setCustom] = useState<{ from: number; to: number }>();
  const [filters, setFilters] = useState<AnalyticsFilters>({});
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [fullRange, setFullRange] = useState(false);
  const [compare, setCompare] = useState(false);
  const [stacked, setStacked] = useState(false);
  const [showEvents, setShowEvents] = useState(true);
  const [rangeError, setRangeError] = useState("");

  const requestedTab = controlledTab ?? internalTab;
  const shownTab: AnalyticsTab = requestedTab === "cost" && !canSeeCost ? "overview" : requestedTab;
  const selectTab = (next: AnalyticsTab) => {
    setInternalTab(next);
    onSelectTab?.(next);
  };

  const selectedMetric: AnalyticsMetric = !canSeeCost && costOnly(customMetric) ? "runners" : customMetric;
  const customDefinition = analyticsMetrics[selectedMetric];
  const effectiveGroup: AnalyticsDimension = !billing && shownTab === "regions" ? "region" : group;
  const applicableFilters = billing
    ? allFilterKeys.filter((id) => id !== "pool")
    : tabApplicableFilters(shownTab);

  const sparkSpecs = useMemo(() => overviewSparkSpecs(canSeeCost), [canSeeCost]);

  const tabPanels = useMemo((): readonly ChartPanel[] => {
    switch (shownTab) {
      case "jobs": return jobPanels;
      case "resources": return [...resourceCorePanels, ...jobHealthPanels];
      case "runners": return runnerPanels;
      case "cost": return costPanels;
      case "regions": return regionPanels(canSeeCost);
      case "operations": return operationPanels;
      default: return [];
    }
  }, [shownTab, canSeeCost]);

  const panelMetrics = useMemo(() => {
    if (shownTab === "overview") return [...new Set(sparkSpecs.flatMap(({ metrics }) => metrics))];
    return [...new Set(tabPanels.flatMap(({ metrics }) => metrics))];
  }, [shownTab, sparkSpecs, tabPanels]);

  const interval = billing ?? (range === "custom" ? custom : undefined);
  const baseParams = new URLSearchParams();
  if (interval) {
    baseParams.set("from", String(interval.from));
    baseParams.set("to", String(interval.to));
  } else baseParams.set("range", range);
  const optionsParams = new URLSearchParams(baseParams);
  if (compare) baseParams.set("compare", "1");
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

  const scopedParams = new URLSearchParams(baseParams);
  if (billing) {
    scopedParams.set("pool", billing.pool);
  }
  for (const filter of applicableFilters) {
    const value = filters[filter];
    if (value) scopedParams.set(filter, value);
  }

  const seriesParams = new URLSearchParams(scopedParams);
  if (billing) {
    seriesParams.set("metric", selectedMetric);
  } else {
    seriesParams.set("metrics", panelMetrics.join(","));
  }
  seriesParams.set("group", effectiveGroup);
  const path = `/v1/analytics?${seriesParams}`;

  const customParams = new URLSearchParams(scopedParams);
  customParams.set("metric", selectedMetric);
  customParams.set("group", effectiveGroup);
  const customMetricPath = `/v1/analytics?${customParams}`;

  const summaryPath = `/v1/analytics?${scopedParams}&summary=1`;
  const containerPath = `/v1/analytics?${scopedParams}&containers=1`;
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
    enabled: ready && !billing && shownTab === "runners",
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

  const customSeries = useQuery({
    queryKey: ["manager-history", customMetricPath],
    queryFn: ({ signal }) => fetchAnalytics<AnalyticsResponse>(customMetricPath, signal),
    enabled: ready && !billing && shownTab === "resources",
    staleTime,
    refetchInterval: livePoll ? refresh : false,
  }, queries);

  const grid = series.data && "reports" in series.data ? series.data : undefined;
  const billingData = series.data && "current" in series.data ? series.data : undefined;
  const reports = useMemo<AnalyticsDashboardResponse["reports"]>(
    () => grid?.reports ?? (billingData ? { [selectedMetric]: billingData } : {}),
    [grid, billingData, selectedMetric],
  );
  const hasData = Object.values(reports).some(hasMeasurements) || (shownTab === "resources" && hasMeasurements(customSeries.data));
  const allowStack = billing
    ? !nonStackableMetrics.has(selectedMetric) && effectiveGroup !== "fleet"
    : shownTab !== "overview" && tabPanels.some(({ stack }) => stack);
  const allowCustomStack = !nonStackableMetrics.has(selectedMetric) && effectiveGroup !== "fleet";

  const status = rangeError || (!ready ? !billing && range === "custom" ? "Choose a start and end." : "" : series.isError
    ? series.error.message : series.isPending ? "Loading analytics…" : "");

  const events = useMemo(() => billingData?.events ?? grid?.events ?? [], [billingData, grid]);
  const visibleEvents = useMemo(() => (showEvents ? events : []), [showEvents, events]);
  const detailData = useMemo(
    () => (billingData ? (showEvents ? billingData : { ...billingData, events: [] }) : undefined),
    [billingData, showEvents],
  );
  const customDetailData = useMemo(
    () => (customSeries.data ? (showEvents ? customSeries.data : { ...customSeries.data, events: [] }) : undefined),
    [customSeries.data, showEvents],
  );

  const mergedPanels = useMemo(() => {
    const base = tabPanels.map((panel) => ({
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
  }, [tabPanels, reports, visibleEvents]);

  const ratesMissing = Object.values(reports).some(({ rateCardMissing }) => rateCardMissing);
  const hasPrior = Object.values(reports).find(({ previous }) => previous)?.previous;

  const filterChoiceLabel = (id: AnalyticsFilter, value: string): string => {
    if (id === "pool") return pools.find((p) => p.id === value)?.name ?? value;
    return choices.data?.[id]?.find((item) => item.id === value)?.label ?? value;
  };

  const activeApplicableFilters = applicableFilters
    .filter((id) => Boolean(filters[id]))
    .map((id) => ({ id, value: filters[id]!, dimensionLabel: analyticsDimensions[id], valueLabel: filterChoiceLabel(id, filters[id]!) }));

  const exportReports: AnalyticsDashboardResponse["reports"] = shownTab === "resources" && customSeries.data
    ? { ...reports, [selectedMetric]: customSeries.data }
    : reports;

  const downloadJson = () => {
    const json = analyticsJsonReport({
      view: billing ? "billing" : shownTab,
      group: effectiveGroup,
      range: billing ? `${billing.from}-${billing.to}` : range,
      filters: billing ? { ...filters, pool: billing.pool } : filters,
      summary: summary.data,
      events,
      reports: exportReports,
    });
    const filename = billing ? `magickites-${selectedMetric}.json` : `magickites-analytics-${shownTab}.json`;
    triggerDownload(json, "application/json;charset=utf-8", filename);
  };

  const renderMetricPicker = () => (
    <label className="analytics-metric-picker">Metric
      <select value={selectedMetric} onChange={(event) => setCustomMetric(event.target.value as AnalyticsMetric)}>
        {(Object.entries(metricGroupLabels) as Array<[keyof typeof metricGroupLabels, string]>).map(([type, label]) => {
          if (billing ? type !== "cost" : type === "cost" && !canSeeCost) return null;
          return <optgroup key={type} label={label}>
            {Object.entries(analyticsMetrics).filter(([, m]) => m.type === type)
              .map(([id, m]) => <option key={id} value={id}>{m.label}</option>)}
          </optgroup>;
        })}
      </select>
    </label>
  );

  // Compact billing mode embedded in Usage's "Cost over time" disclosure.
  if (billing) {
    return <div className="analytics-dashboard analytics-billing">
      <div className="filters analytics-filters">
        {renderMetricPicker()}
        <label>Breakdown<select value={group} onChange={(event) => setGroup(event.target.value as AnalyticsDimension)}>
          {Object.entries(analyticsDimensions).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        {applicableFilters.map((id) => {
          const items = choices.data?.[id] ?? [];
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
      <div className="analytics-actions">
        <label><input type="checkbox" checked={compare} onChange={(event) => setCompare(event.target.checked)} /> Compare previous period</label>
        {allowStack && <label><input type="checkbox" checked={stacked} onChange={(event) => setStacked(event.target.checked)} /> Stacked</label>}
        <label><input type="checkbox" checked={showEvents} onChange={(event) => setShowEvents(event.target.checked)} /> Event markers</label>
        <label><input type="checkbox" checked={fullRange} onChange={(event) => setFullRange(event.target.checked)} /> {analyticsMetaLabels.fullRangeToggle}</label>
        {hasData && !series.isError && <>
          <Button onClick={() => downloadCsv(exportReports)}>Download CSV</Button>
          <Button onClick={downloadJson}>Download JSON</Button>
        </>}
      </div>
      <p className="muted analytics-status" role="status">{status}</p>
      {series.isError && <Button onClick={() => void series.refetch()}>Retry analytics</Button>}
      {ratesMissing && <p>Add a rate card to price measured usage.</p>}
      {active && detailData && !series.isError && <>
        <ReportChart data={detailData} title={customDefinition.label} unit={customDefinition.unit}
          stack={stacked && allowStack} link={link} fullRange={fullRange} />
        <RecentMeasurements data={detailData} />
      </>}
    </div>;
  }

  const coreResourcePanels = shownTab === "resources" ? mergedPanels.slice(0, resourceCorePanels.length) : mergedPanels;
  const healthResourcePanels = shownTab === "resources" ? mergedPanels.slice(resourceCorePanels.length) : [];

  return <div className="analytics-dashboard">
    <div className="analytics-header">
      <div className="analytics-header-controls">
        <label className="analytics-range-field">
          <span className="analytics-field-label">Range</span>
          <select value={range} onChange={(event) => {
            setRange(event.target.value as keyof typeof ranges);
            setRangeError("");
          }}>
            {Object.entries(ranges).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <Button type="button" className="analytics-header-toggle" aria-pressed={fullRange}
          onClick={() => setFullRange((prev) => !prev)}
          title="Show the entire selected range instead of fitting from the first data point">
          {analyticsMetaLabels.fullRangeToggle}
        </Button>
        <Button type="button" className="analytics-header-toggle" aria-expanded={filtersOpen}
          aria-controls={filterBarId} onClick={() => setFiltersOpen((prev) => !prev)}>
          Filters
          {activeApplicableFilters.length > 0 && <span className="analytics-filter-badge">{activeApplicableFilters.length}</span>}
        </Button>
      </div>
      <details className="analytics-overflow">
        <summary className="button secondary analytics-overflow-trigger">Options</summary>
        <div className="analytics-overflow-menu">
          <label><input type="checkbox" checked={compare} onChange={(event) => setCompare(event.target.checked)} /> Compare previous period</label>
          {allowStack && <label><input type="checkbox" checked={stacked} onChange={(event) => setStacked(event.target.checked)} /> Stacked</label>}
          <label><input type="checkbox" checked={showEvents} onChange={(event) => setShowEvents(event.target.checked)} /> Event markers</label>
          <div className="analytics-overflow-actions">
            <Button type="button" disabled={!hasData || series.isError} onClick={() => downloadCsv(exportReports)}>Download CSV</Button>
            <Button type="button" disabled={!hasData || series.isError} onClick={downloadJson}>Download JSON</Button>
          </div>
        </div>
      </details>
    </div>

    {range === "custom" && <form className="filters analytics-filters" onSubmit={(event) => {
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

    {activeApplicableFilters.length > 0 && <div className="analytics-filter-chips" role="list" aria-label="Active filters">
      {activeApplicableFilters.map(({ id, dimensionLabel, valueLabel }) => (
        <span key={id} className="analytics-filter-chip" role="listitem">
          <span>{dimensionLabel}: <strong>{valueLabel}</strong></span>
          <button type="button" className="analytics-chip-remove"
            aria-label={`Remove ${dimensionLabel} filter`}
            onClick={() => setFilters({ ...filters, [id]: undefined })}>×</button>
        </span>
      ))}
      {activeApplicableFilters.length > 1 && <button type="button" className="inline-link-button analytics-clear-filters"
        onClick={() => {
          const next = { ...filters };
          for (const { id } of activeApplicableFilters) next[id] = undefined;
          setFilters(next);
        }}>Clear filters</button>}
    </div>}

    {filtersOpen && <div id={filterBarId} className="analytics-filter-bar">
      <div className="filters analytics-filters">
        {shownTab !== "regions" && <label>Breakdown<select value={group} onChange={(event) => setGroup(event.target.value as AnalyticsDimension)}>
          {Object.entries(analyticsDimensions).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>}
        {applicableFilters.map((id) => {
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
    </div>}

    <AnalyticsTabs activeTab={shownTab} canSeeCost={canSeeCost} onSelectTab={selectTab} />

    <p className="muted analytics-status" role="status">{status}</p>
    {choices.isError && <p className="muted">Some historical filters are unavailable. <Button onClick={() => void choices.refetch()}>Retry filters</Button></p>}
    {series.isError && <Button onClick={() => void series.refetch()}>Retry analytics</Button>}
    {ratesMissing && <p><a href="#/usage">Add a rate card in Usage</a></p>}
    {hasPrior && <p className="muted">Previous period · {analyticsDate.format(hasPrior.from)} to {analyticsDate.format(hasPrior.to)}</p>}

    <div role="tabpanel" id={`analytics-panel-${shownTab}`} aria-labelledby={`analytics-tab-${shownTab}`} className="analytics-tab-panel">
      {shownTab === "overview" && ready && <>
        <OverviewStatusHeader summary={summary.data} fleet={fleet} canSeeCost={canSeeCost} compare={compare} />
        {active && !series.isError && <div className="analytics-spark-grid" aria-label="Trend previews">
          {sparkSpecs.map((spec) => {
            const merged = mergeChartReports(spec.metrics, reports, []);
            return <a
              key={spec.id}
              href={dashboardHref({ section: "history", tab: spec.tab })}
              className="analytics-spark-tile"
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                event.preventDefault();
                selectTab(spec.tab);
              }}
            >
              <div className="analytics-spark-head">
                <span className="analytics-spark-title">{spec.title}</span>
                <span className="analytics-spark-value">{spec.summaryText(reports, summary.data)}</span>
              </div>
              <Suspense fallback={<div className="analytics-chart-spark analytics-chart-spark-empty"><span className="muted">Loading…</span></div>}>
                {merged ? <AnalyticsChart data={merged} label={spec.title} unit={spec.unit} stacked={false}
                  fullRange={fullRange} variant="spark" />
                  : <div className="analytics-chart-spark analytics-chart-spark-empty"><span className="muted">Loading…</span></div>}
              </Suspense>
            </a>;
          })}
        </div>}
        <OverviewNeedsAttention fleet={fleet} />
      </>}

      {shownTab !== "overview" && ready && <>
        <DrilldownKpis
          tab={shownTab}
          summary={summary.data}
          reports={reports}
          containers={containers.data}
          canSeeCost={canSeeCost}
          compare={compare}
        />
        <p className="muted analytics-coverage-note">
          {shownTab === "jobs" && `${metricCoverage.jobs} Success rate excludes canceled jobs. ${analyticsMetaLabels.gapsNote}.`}
          {shownTab === "resources" && `${metricCoverage.resources} ${analyticsMetaLabels.gapsNote}.`}
          {shownTab === "runners" && `${metricCoverage.lifetime} ${analyticsMetaLabels.gapsNote}.`}
          {shownTab === "cost" && `${metricCoverage.cost} ${analyticsMetaLabels.gapsNote}.`}
          {shownTab === "regions" && `Grouped by Bunny region. ${analyticsMetaLabels.gapsNote}.`}
          {shownTab === "operations" && `${metricCoverage.operations} ${analyticsMetaLabels.gapsNote}.`}
        </p>

        {active && grid && !series.isError && <div className="analytics-grid">
          {coreResourcePanels.map(({ title, metrics, stack, merged, runnerReported, help }) => (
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
              fullRange={fullRange}
              help={help}
            />
          ))}
        </div>}

        {active && shownTab === "resources" && grid && !series.isError && <section className="analytics-subsection" aria-label="Job health">
          <div className="analytics-subsection-head">
            <h3>Job health</h3>
            <span className="badge attention" title={analyticsMetaLabels.runnerReportedTooltip}>
              {analyticsMetaLabels.runnerReportedBadge}
            </span>
          </div>
          <p className="muted analytics-coverage-note">{metricCoverage.jobTelemetry}</p>
          <div className="analytics-grid">
            {healthResourcePanels.map(({ title, metrics, stack, merged, runnerReported, help }) => (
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
                fullRange={fullRange}
                help={help}
              />
            ))}
          </div>
        </section>}

        {active && shownTab === "resources" && <section className="analytics-subsection" aria-label="Custom metric">
          <div className="analytics-subsection-head">
            <h3>Custom metric</h3>
            {renderMetricPicker()}
          </div>
          <p className="muted analytics-coverage-note">
            {isRunnerReportedMetric(selectedMetric) && <><span className="badge attention" title={analyticsMetaLabels.runnerReportedTooltip}>
              {analyticsMetaLabels.runnerReportedBadge}
            </span>{" "}</>}
            <span>{metricDisplay[selectedMetric].tooltip ?? metricCoverage[customDefinition.type]}</span>
          </p>
          {customSeries.isError && <p className="muted">{customSeries.error.message} <Button onClick={() => void customSeries.refetch()}>Retry metric</Button></p>}
          {customDetailData && !customSeries.isError && <div className="analytics-panel">
            <div className="analytics-panel-head">
              <div className="analytics-panel-title">
                <h4>{customDefinition.label}</h4>
              </div>
              <div className="analytics-panel-meta">
                <span className="muted">
                  {customDetailData.source === "live" ? "Live · " : ""}{analyticsMetaLabels.pointInterval(formatBucket(customDetailData.width))}
                </span>
              </div>
            </div>
            <ReportChart data={customDetailData} title={customDefinition.label} unit={customDefinition.unit}
              stack={stacked && allowCustomStack} link={`${link}-custom`} fullRange={fullRange} />
            <RecentMeasurements data={customDetailData} />
          </div>}
        </section>}

        {active && shownTab === "runners" && containers.data && <ContainerTimes summary={containers.data} />}
        {active && shownTab === "runners" && containers.isError && <p className="muted">Container runtimes are unavailable. <Button onClick={() => void containers.refetch()}>Retry</Button></p>}
      </>}
    </div>

    {!series.isError && <EventLinks events={events} moreEvents={billingData?.moreEvents ?? grid?.moreEvents ?? false} />}
  </div>;
}

type HistoryRoot = { render(node: ReactNode): void; unmount(): void };
export interface CreateHistoryOptions {
  createContainerRoot?: (container: HTMLElement) => HistoryRoot;
}

export function createHistory(container: HTMLElement, options?: CreateHistoryOptions) {
  const root = (options?.createContainerRoot ?? createRoot)(container);
  let generation = 0;
  let pools: readonly PoolChoice[] | null = null;
  let active = false;
  let canSeeCost = false;
  let tab: AnalyticsTab = "overview";
  let fleet: FleetResponse | null = null;

  function selectTab(next: AnalyticsTab) {
    const href = dashboardHref({ section: "history", tab: next });
    if (typeof window !== "undefined" && window.location.hash !== href) {
      window.location.hash = href;
    }
    if (tab !== next) {
      tab = next;
      render();
    }
  }

  function render() {
    if (!pools) return;
    root.render(<AnalyticsDashboard
      key={generation}
      pools={pools}
      active={active}
      canSeeCost={canSeeCost}
      tab={tab}
      onSelectTab={selectTab}
      fleet={fleet}
    />);
  }
  return {
    setPools(next: readonly PoolChoice[], usage: boolean) {
      pools = next;
      canSeeCost = usage;
      container.hidden = false;
      render();
    },
    setTab(next: AnalyticsTab) {
      if (tab === next) return;
      tab = next;
      render();
    },
    setFleet(next: FleetResponse | null) {
      if (fleet === next) return;
      fleet = next;
      if (active) render();
    },
    setActive(next: boolean) {
      if (active === next) return;
      active = next;
      render();
    },
    hide() {
      generation++;
      pools = null;
      fleet = null;
      tab = "overview";
      container.hidden = true;
      root.render(null);
      queries.removeQueries({ queryKey: ["manager-history"] });
    },
  };
}

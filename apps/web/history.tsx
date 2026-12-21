import { skipToken, useQuery } from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import {
  analyticsDimensions,
  analyticsMetrics,
  isRunnerReportedMetric,
  type AnalyticsChoices,
  type AnalyticsDimension,
  type AnalyticsFilter,
  type AnalyticsFilters,
  type AnalyticsMetric,
  type AnalyticsResponse,
  type AnalyticsDashboardResponse,
  type AnalyticsSummary,
  type AnalyticsEvent,
  type TrendPolarity,
} from "../../packages/metrics/analytics.ts";
import {
  countOpenAlerts,
  describeEventKind,
  describeOperationAction,
  type AlertSession,
} from "./activity-model.ts";
import {
  analyticsKpiLabels,
  analyticsMetaLabels,
  analyticsPanelTitles,
  metricDisplay,
  metricGroupLabels,
} from "./analytics-labels.ts";
import {
  analyticsCsv,
  analyticsJsonReport,
  computeTrendDelta,
  formatTrendDelta,
  hasMeasurements,
  mergeChartReports,
  mergeRunnerSizeSeries,
  selectEventPanelIndex,
  sumMeasuredPoints,
  sumReportPoints,
} from "./analytics-model.ts";
import {
  analyticsEventHref,
  analyticsTabs,
  dashboardHref,
  type AnalyticsTab,
  type FleetPeriod,
} from "./dashboard-navigation.ts";
import { AlertAttentionList } from "./alert-actions.tsx";
import {
  formatDashCount,
  summarizeFleetHealth,
  useAlertsSnapshot,
  useFleetAttentionItems,
} from "./dashboard-pages.tsx";
import type { FleetResponse } from "./fleet-model.ts";
import { Badge } from "./fleet-view.tsx";
import { Icon } from "./icons.tsx";
import { type PoolQueueSummaryView } from "./jobs-model.ts";
import { NetworkTrafficCard } from "./network-traffic.tsx";
import { queries } from "./queries.ts";
import { Button } from "./ui/button.tsx";
import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  StatCard as SharedStatCard,
  StatCardGrid,
  StatusBadge,
  EmptyState,
  UnavailableState,
  InfoTip,
  Input,
  NativeSelect,
  Disclosure,
  Table,
  TableHead,
  TableHeader,
  TableBody,
  TableRow,
  TableCell,
  Checkbox,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/index.ts";
import { ActionButton, IconButton } from "./ui/icon-button.tsx";
import { TabBar } from "./ui/tabs.tsx";
import {
  formatDisplaySizeLabel,
  groupDisplaySizeCounts,
  dateTime,
  oneDecimal,
  sixDecimals,
  formatDurationPair,
  formatDurationSeconds,
  formatPercent,
  formatBucket,
  formatWaitSeconds,
  formatDollars,
  formatHours,
} from "./format.ts";
import { useRunnerSizeCatalog } from "./runner-size-settings.ts";

const AnalyticsChart = lazy(() =>
  import("./analytics-chart.tsx")
    .then(({ AnalyticsChart }) => ({ default: AnalyticsChart }))
    .catch(() => ({
      default: () => (
        <UnavailableState
          message="Chart failed to load."
          actionLabel="Reload"
          onAction={() => location.reload()}
        />
      ),
    })),
);

const ranges = {
  "5m": "Last 5 minutes",
  "30m": "Last 30 minutes",
  "1h": "Last hour",
  "5h": "Last 5 hours",
  "12h": "Last 12 hours",
  "24h": "Last 24 hours",
  "3d": "Last 3 days",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  "1y": "Last year",
  custom: "Custom range",
};
const allFilterKeys: readonly AnalyticsFilter[] = [
  "pool",
  "runner",
  "size",
  "region",
  "release",
];

const costOnly = (metric: AnalyticsMetric) =>
  analyticsMetrics[metric].type === "cost";
type PoolChoice = { id: string; name: string };
type ChartPanel = {
  title: string;
  metrics: readonly AnalyticsMetric[];
  stack?: boolean | undefined;
  defaultStacked?: boolean | undefined;
  help?: string | undefined;
};

const filtersByTab: Record<AnalyticsTab, readonly AnalyticsFilter[]> = {
  overview: ["pool", "runner", "size", "region", "release"],
  jobs: ["pool", "runner", "size", "release"],
  resources: ["pool", "runner", "size", "region", "release"],
  runners: ["pool", "runner", "size", "region", "release"],
  cost: ["pool", "size", "region"],
  regions: ["pool", "size", "region"],
  operations: ["pool", "runner", "size", "region", "release"],
};

export function tabApplicableFilters(
  tab: AnalyticsTab,
): readonly AnalyticsFilter[] {
  return filtersByTab[tab];
}

export function visibleAnalyticsTabs(canSeeCost: boolean) {
  return canSeeCost
    ? analyticsTabs
    : analyticsTabs.filter(({ id }) => id !== "cost");
}

export const jobPanels: readonly ChartPanel[] = [
  {
    title: analyticsPanelTitles.jobOutcomes,
    metrics: ["passed", "failed", "canceled"],
    stack: true,
  },
  { title: analyticsPanelTitles.timedOutJobs, metrics: ["timedOutJobs"] },
  {
    title: analyticsPanelTitles.jobDurationWait,
    metrics: ["duration", "queueWait"],
  },
  {
    title: analyticsPanelTitles.timeUntilReady,
    metrics: ["registration"],
    help: metricDisplay.registration.tooltip,
  },
  { title: analyticsPanelTitles.jobSuccessRate, metrics: ["successRate"] },
];

const resourceCorePanels: readonly ChartPanel[] = [
  { title: analyticsPanelTitles.cpu, metrics: ["cpuCores", "cpuPeak"] },
  { title: analyticsPanelTitles.memory, metrics: ["ramBytes", "ramPeak"] },
  {
    title: analyticsPanelTitles.dataSentOut,
    metrics: ["outboundBytes"],
    stack: true,
    help: metricDisplay.outboundBytes.tooltip,
  },
  {
    title: analyticsPanelTitles.runnerDisk,
    metrics: ["ephemeralStorageBytes"],
    help: metricDisplay.ephemeralStorageBytes.tooltip,
  },
];

const jobHealthPanels: readonly ChartPanel[] = [
  {
    title: analyticsPanelTitles.oomStops,
    metrics: ["oomKills"],
    stack: true,
    help: metricDisplay.oomKills.tooltip,
  },
  {
    title: analyticsPanelTitles.cpuSlowed,
    metrics: ["cpuThrottled"],
    stack: true,
    help: metricDisplay.cpuThrottled.tooltip,
  },
  {
    title: analyticsPanelTitles.jobSetupTime,
    metrics: ["checkoutSeconds", "artifactSeconds"],
  },
  {
    title: analyticsPanelTitles.jobPeakMemoryDisk,
    metrics: ["jobPeakMemory", "jobDiskGrowth"],
  },
];

export const runnerPanels: readonly ChartPanel[] = [
  {
    title: analyticsPanelTitles.runningContainers,
    metrics: ["activePods"],
    stack: true,
  },
  {
    title: analyticsPanelTitles.runnerStatus,
    metrics: ["running", "starting", "draining"],
    stack: true,
  },
  {
    title: analyticsPanelTitles.runnerActivity,
    metrics: ["busy", "idle", "paused"],
    stack: true,
  },
  {
    title: analyticsPanelTitles.jobsOverTime,
    metrics: ["passed", "failed", "canceled"],
    stack: true,
    defaultStacked: true,
  },
  {
    title: analyticsPanelTitles.timeUntilReady,
    metrics: ["registration"],
    help: metricDisplay.registration.tooltip,
  },
  {
    title: analyticsPanelTitles.runnerHours,
    metrics: ["runnerHours"],
    stack: true,
  },
  { title: analyticsPanelTitles.containerLifetime, metrics: ["lifetime"] },
];

/** Analytics → Overview draws these as line charts, one line per series. */
export const overviewPanels = {
  runnersBySize: {
    title: analyticsPanelTitles.runnersBySize,
    metrics: ["runners"],
    stacked: false,
  },
  jobsOverTime: {
    title: analyticsPanelTitles.jobsOverTime,
    metrics: ["passed", "failed", "canceled"],
    stacked: false,
  },
} as const;

const costPanels: readonly ChartPanel[] = [
  {
    title: analyticsPanelTitles.spendPerPeriod,
    metrics: ["cost"],
    stack: true,
    help: metricDisplay.cost.tooltip,
  },
  {
    title: analyticsPanelTitles.totalSpendOverTime,
    metrics: ["cumulativeCost"],
    help: metricDisplay.cumulativeCost.tooltip,
  },
  {
    title: analyticsPanelTitles.idleVsBusySpend,
    metrics: ["idleCost", "busyCost"],
    stack: true,
  },
  {
    title: analyticsPanelTitles.unitSpend,
    metrics: ["perJob", "perBuildMinute"],
  },
  {
    title: analyticsPanelTitles.bunnyBill,
    metrics: ["providerCost"],
    help: metricDisplay.providerCost.tooltip,
  },
];

const operationPanels: readonly ChartPanel[] = [
  {
    title: analyticsPanelTitles.scalingResults,
    metrics: ["scale", "succeeded", "deferred"],
  },
  {
    title: analyticsPanelTitles.actionFailures,
    metrics: ["errors", "timeouts"],
  },
];

function regionPanels(canSeeCost: boolean): readonly ChartPanel[] {
  return [
    {
      title: analyticsPanelTitles.containersByRegion,
      metrics: ["activePods"],
      stack: true,
    },
    { title: analyticsPanelTitles.cpuByRegion, metrics: ["cpuCores"] },
    { title: analyticsPanelTitles.memoryByRegion, metrics: ["ramBytes"] },
    {
      title: analyticsPanelTitles.dataSentByRegion,
      metrics: ["outboundBytes"],
      stack: true,
      help: metricDisplay.outboundBytes.tooltip,
    },
    ...(canSeeCost
      ? [
          {
            title: analyticsPanelTitles.spendByRegion,
            metrics: ["cost"] as const,
            stack: true,
            help: metricDisplay.cost.tooltip,
          },
        ]
      : []),
  ];
}

interface SparkTileSpec {
  id: string;
  title: string;
  tab: AnalyticsTab;
  metrics: readonly AnalyticsMetric[];
  unit: string;
  summaryText: (
    reports: AnalyticsDashboardResponse["reports"],
    summary: AnalyticsSummary | undefined,
  ) => string;
}

function latestPointValue(
  report: AnalyticsResponse | undefined,
): number | null {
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

function distinctSeriesCount(
  reports: AnalyticsDashboardResponse["reports"],
): number {
  const ids = new Set<string>();
  for (const report of Object.values(reports)) {
    if (!report) continue;
    for (const series of report.current) {
      if (series.points.some(({ value }) => value !== null)) ids.add(series.id);
    }
  }
  return ids.size;
}

export function overviewSparkSpecs(
  canSeeCost: boolean,
): readonly SparkTileSpec[] {
  const tiles: SparkTileSpec[] = [
    {
      id: "cpu",
      title: "CPU",
      tab: "resources",
      metrics: ["cpuCores"],
      unit: "cores",
      summaryText: (r) => {
        const val = latestPointValue(r.cpuCores);
        return val === null
          ? "—"
          : `${sixDecimals.format(Math.round(val * 100) / 100)} cores`;
      },
    },
    {
      id: "memory",
      title: "Memory",
      tab: "resources",
      metrics: ["ramBytes"],
      unit: "GB",
      summaryText: (r) => {
        const val = latestPointValue(r.ramBytes);
        return val === null
          ? "—"
          : `${sixDecimals.format(Math.round(val * 100) / 100)} GB`;
      },
    },
    {
      id: "runners",
      title: "Runners",
      tab: "runners",
      metrics: ["running", "starting", "draining"],
      unit: "runners",
      summaryText: (_r, s) =>
        s ? `${sixDecimals.format(s.containers ?? 0)} active` : "—",
    },
    {
      id: "jobs",
      title: "Jobs",
      tab: "jobs",
      metrics: ["passed", "failed"],
      unit: "jobs",
      summaryText: (_r, s) =>
        s ? `${sixDecimals.format(s.totalJobs ?? 0)} jobs` : "—",
    },
    {
      id: "queueWait",
      title: "Queue wait",
      tab: "jobs",
      metrics: ["queueWait"],
      unit: "s",
      summaryText: (r, s) => {
        const pair = s
          ? formatDurationPair(s.queueWaitP50Seconds, s.queueWaitP95Seconds)
          : null;
        if (pair) return pair;
        const val = latestPointValue(r.queueWait);
        return val === null ? "—" : formatDurationSeconds(val);
      },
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
        return total === null ? "—" : formatDollars(total);
      },
    });
  }
  return tiles;
}

const filtersClasses =
  "analytics-filters grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] items-end gap-3 [&>label]:grid [&>label]:min-w-0 [&>label]:gap-1 [&>label]:text-[length:var(--text-sm)] [&>label]:font-semibold [&>label]:text-[var(--muted)] [&_select]:w-full";

const subsectionClasses =
  "analytics-subsection grid min-w-0 gap-3 border-t border-[var(--border)] pt-4";

const gridClasses =
  "analytics-grid grid grid-cols-1 gap-4 min-[1200px]:grid-cols-[repeat(2,minmax(min(100%,30rem),1fr))]";

const panelMetaClasses =
  "analytics-panel-meta inline-flex flex-wrap items-center gap-2 text-[length:var(--text-xs)]";

const panelClasses =
  "analytics-panel grid min-w-0 content-start gap-2 rounded-[var(--radius)] border border-[var(--border)] p-3 [&_h3]:m-0 [&_h3]:text-[length:var(--text-base)] [&_h4]:m-0 [&_h4]:text-[length:var(--text-base)]";

const chartSparkClasses =
  "analytics-chart-spark analytics-chart-spark-empty h-24 w-full border-0 bg-transparent flex items-center justify-center text-[length:var(--text-xs)]";

const statusClasses =
  "analytics-status text-[var(--muted)] text-[length:var(--text-sm)] empty:hidden";

const subsectionHeadClasses =
  "analytics-subsection-head flex min-w-0 flex-wrap items-center justify-between gap-3 [&_h3]:text-[length:var(--text-lg)]";

const panelHeadClasses =
  "analytics-panel-head flex flex-wrap items-baseline justify-between gap-x-3 gap-y-2";

const coverageByTab = {
  jobs: "Success rates for completed Buildkite jobs exclude cancellations, and gaps indicate missing readings.",
  resources: "Gaps indicate missing Bunny runner measurements.",
  runners:
    "Runner hours add up measured time between startup and shutdown on Bunny, excluding gaps.",
  cost: "Estimates combine measured Bunny usage, saved prices and completed Buildkite job minutes, excluding gaps.",
  regions:
    "Bunny measurements are grouped by region, with gaps for missing data.",
  operations:
    "Recorded runner and scaling actions exclude missing readings, and pool-wide actions span runners, regions and versions.",
} as const;

const nonStackableMetrics = new Set<AnalyticsMetric>([
  "queueWait",
  "registration",
  "lifetime",
  "duration",
  "successRate",
  "cpuPeak",
  "ramPeak",
  "perJob",
  "perBuildMinute",
  "cumulativeCost",
  "checkoutSeconds",
  "artifactSeconds",
  "jobPeakMemory",
  "jobDiskGrowth",
]);

async function fetchAnalytics<T>(
  path: string,
  signal: AbortSignal,
): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.any([AbortSignal.timeout(9_000), signal]),
  });
  if (response.status === 401)
    throw new Error("Sign in again to view analytics.");
  if (response.status === 422)
    throw new Error(
      "Too many series. Narrow filters or shorten the date range.",
    );
  if (response.status === 400)
    throw new Error(
      "Choose a valid date range within retained history, up to one year.",
    );
  if (!response.ok)
    throw new Error("Analytics request failed. Check your connection.");
  return (await response.json()) as T;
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
  const parts = Object.entries(reports).map(([key, data]) =>
    analyticsCsv(
      data,
      key as AnalyticsMetric,
      analyticsMetrics[key as AnalyticsMetric].unit,
    ),
  );
  const csv = parts
    .map((part, index) =>
      index === 0 ? part : part.slice(part.indexOf("\r\n") + 2),
    )
    .join("");
  const [single] = Object.keys(reports);
  triggerDownload(
    csv,
    "text/csv;charset=utf-8",
    Object.keys(reports).length === 1
      ? `magickites-${single}.csv`
      : "magickites-analytics.csv",
  );
}

function EventLinks({
  events,
  moreEvents,
}: {
  events: AnalyticsEvent[];
  moreEvents: boolean;
}) {
  if (!events.length) return null;
  return (
    <Disclosure
      label={`Activity markers (${events.length}${moreEvents ? "+" : ""})`}
    >
      <ul className="grid gap-1 ps-6">
        {events.map((event) => (
          <li key={event.id}>
            <a href={analyticsEventHref(event)}>
              {dateTime.format(event.at)} · {event.poolId} ·{" "}
              {describeEventKind(event.kind)}
            </a>{" "}
            · {describeOperationAction(event.action)}
          </li>
        ))}
      </ul>
      {moreEvents && (
        <span className="text-[var(--muted)]">
          Newest markers only{" "}
          <InfoTip text="Shorten the date range for earlier events." />
        </span>
      )}
    </Disclosure>
  );
}

function RecentMeasurements({ data }: { data: AnalyticsResponse }) {
  const [open, setOpen] = useState(false);
  if (!data.current.length && !data.previous?.series.length) return null;
  const recent = (
    series: AnalyticsResponse["current"],
    from: number,
    period: string,
  ) =>
    series.flatMap(({ id, label, points }) =>
      points
        .filter(({ value }) => value !== null)
        .slice(-25)
        .map((point) => ({
          ...point,
          key: `${period}:${id}:${point.at}`,
          label,
          period,
          time: Math.max(from, point.at),
        })),
    );
  const rows = open
    ? [
        ...recent(data.current, data.from, "Current"),
        ...(data.previous
          ? recent(data.previous.series, data.previous.from, "Previous")
          : []),
      ]
        .sort((a, b) => b.time - a.time)
        .slice(0, 25)
    : [];
  return (
    <Disclosure label="Recent data points" open={open} onOpenChange={setOpen}>
      {open && (
        <div
          className="min-w-0"
          tabIndex={0}
          role="region"
          aria-label="Recent data points"
        >
          <Table className="min-w-[32rem]">
            <TableHeader>
              <TableRow>
                {["When", "Group", "Period", "Value"].map((label) => (
                  <TableHead
                    key={label}
                    align={label === "Value" ? "right" : "left"}
                  >
                    {label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map(({ key, label, time, period, value }) => (
                <TableRow key={key}>
                  <TableCell className="whitespace-nowrap">
                    {dateTime.format(time)}
                  </TableCell>
                  <TableCell>{label}</TableCell>
                  <TableCell>{period}</TableCell>
                  <TableCell align="right">
                    {sixDecimals.format(value!)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </Disclosure>
  );
}

function ReportChart({
  data,
  title,
  unit,
  stack,
  link,
  fullRange,
}: {
  data: AnalyticsResponse;
  title: string;
  unit: string;
  stack: boolean;
  link: string;
  fullRange: boolean;
}) {
  const separate = !!(data.previous && data.alignment === "native");
  const { previous } = data;
  const currentData = useMemo(
    () => (separate ? { ...data, previous: null } : data),
    [data, separate],
  );
  const previousData = useMemo(
    () =>
      separate && previous
        ? {
            ...data,
            ...previous,
            current: previous.series,
            previous: null,
            events: [],
          }
        : null,
    [data, previous, separate],
  );
  if (!separate && !hasMeasurements(data) && data.events.length === 0) {
    return (
      <EmptyState
        layout="compact"
        message={analyticsMetaLabels.noMeasurements}
      />
    );
  }
  return (
    <Suspense
      fallback={
        <div className="analytics-chart-frame relative min-w-0">
          <div className="history-chart analytics-chart h-[clamp(18.75rem,28vw,24rem)] w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--muted)] [&_svg_text]:fill-current" />
          <div
            className="analytics-chart-empty pointer-events-none absolute inset-x-4 top-1/2 mx-auto w-fit max-w-[calc(100%-2rem)] -translate-y-1/2 rounded-full border border-[var(--border)] bg-[var(--paper)] px-3 py-1 text-center text-[length:var(--text-xs)] leading-[1.3] font-[550] text-[var(--muted)]"
            role="status"
          >
            Loading chart…
          </div>
        </div>
      }
    >
      {separate && <StatusBadge dot={false}>Current period</StatusBadge>}
      <AnalyticsChart
        data={currentData}
        label={title}
        unit={unit}
        stacked={stack}
        link={link}
        fullRange={fullRange}
      />
      {previousData && (
        <>
          <StatusBadge dot={false}>Previous period</StatusBadge>
          <AnalyticsChart
            data={previousData}
            label={`${title}, previous period`}
            unit={unit}
            stacked={stack}
            link={`${link}-previous`}
            fullRange={fullRange}
          />
        </>
      )}
    </Suspense>
  );
}

/** A runner can span multiple pods. Both live and stored readings cover the app. */
export function RunnerHistory({
  pool,
  runner,
  name,
}: {
  pool: string;
  runner: string;
  name: string;
}) {
  const link = useId();
  // Keep the selection warm across container changes with the same lifetime as the app's reports.
  const controls = ["runner-history-controls", pool, runner];
  const { data: selection } = useQuery<{
    range: string;
    metric: AnalyticsMetric;
  }>({ queryKey: controls, queryFn: skipToken }, queries);
  const range = selection?.range ?? "1h";
  const metric = selection?.metric ?? "cpuCores";
  const panel = resourceCorePanels.find(({ metrics }) => metrics[0] === metric);
  const path = `/v1/analytics?${new URLSearchParams({ pool, runner, range, metrics: panel?.metrics.join(",") ?? metric })}`;
  const refresh = range === "5m" ? 10_000 : 60_000;
  const { data, isError, refetch } = useQuery(
    {
      queryKey: ["manager-history", path],
      queryFn: async ({ signal }) => {
        const response = await fetchAnalytics<AnalyticsDashboardResponse>(
          path,
          signal,
        );
        // The default aggregate is labelled "Visible fleet". Use the filtered
        // runner in legends and CSV without fetching the entire runner roster.
        for (const report of Object.values(response.reports))
          for (const series of report.current) {
            series.id = runner;
            series.label = name;
          }
        return response;
      },
      staleTime: Math.min(refresh, 30_000),
      refetchInterval: refresh,
    },
    queries,
  );
  const chart = useMemo(
    () =>
      data &&
      panel &&
      mergeChartReports(panel.metrics, data.reports, data.events),
    [data, panel],
  );
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>Runner app history</CardTitle>
          <InfoTip text="Includes all copies of this runner app and their extra services. Stored peaks are the highest one-minute averages. Gaps can mean missing readings. For apps with multiple pods, older CPU and memory averages may be available without a simultaneous peak." />
          {chart && !isError && (
            <StatusBadge dot={false}>
              {chart.source === "live" ? "Live · " : ""}
              {analyticsMetaLabels.pointInterval(formatBucket(chart.width))}
            </StatusBadge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect
            aria-label="Runner resource"
            variant="compact"
            value={metric}
            onChange={(event) =>
              queries.setQueryData(controls, {
                range,
                metric: event.target.value,
              })
            }
          >
            {resourceCorePanels.map(({ title, metrics }) => (
              <option key={title} value={metrics[0]}>
                {title}
              </option>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="Runner history range"
            variant="compact"
            value={range}
            onChange={(event) =>
              queries.setQueryData(controls, {
                metric,
                range: event.target.value,
              })
            }
          >
            {Object.entries(ranges).map(
              ([id, label]) =>
                id !== "custom" && (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ),
            )}
          </NativeSelect>
          <IconButton
            icon="export-csv"
            label="Download runner measurements as CSV"
            size="toolbar"
            disabled={
              isError || !!data?.seriesLimited.length || !hasMeasurements(chart)
            }
            onClick={() => data && downloadCsv(data.reports)}
          />
        </div>
      </CardHeader>
      <CardContent>
        {isError ? (
          <UnavailableState
            message="Couldn’t load runner history."
            actionLabel="Retry"
            onAction={() => void refetch()}
          />
        ) : !data ? (
          <EmptyState message="Loading runner history…" />
        ) : (
          <>
            {data.seriesLimited.length ? (
              <UnavailableState
                message="Too many measurements."
                reason="Choose a shorter range."
              />
            ) : chart &&
              panel &&
              (hasMeasurements(chart) || chart.events.length) ? (
              <ReportChart
                data={chart}
                title={panel.title}
                unit={analyticsMetrics[metric].unit}
                stack={false}
                link={link}
                fullRange
              />
            ) : (
              <EmptyState
                message="No measurements for this runner."
                reason="Try another resource or a longer range."
              />
            )}
            <EventLinks events={data.events} moreEvents={data.moreEvents} />
          </>
        )}
      </CardContent>
    </Card>
  );
}

function DeltaBadge({
  current,
  previous,
  polarity,
  unit,
}: {
  current: number | null | undefined;
  previous: number | null | undefined;
  polarity: TrendPolarity;
  unit?: string;
}) {
  const delta = computeTrendDelta(current, previous, polarity);
  if (!delta) return null;
  const tone =
    delta.sentiment === "good"
      ? "good"
      : delta.sentiment === "bad"
        ? "critical"
        : "inactive";
  return (
    <StatusBadge tone={tone}>
      {formatTrendDelta(delta, unit)} vs prior
    </StatusBadge>
  );
}

export function StatCard({
  label,
  value,
  empty,
  valueTitle,
  help,
  badges,
  detail,
  wrapDetail,
  href,
  tone,
}: {
  label: string;
  value: string;
  empty?: boolean | undefined;
  valueTitle?: string | undefined;
  help?: string | undefined;
  badges?: ReactNode;
  detail?: string | undefined;
  wrapDetail?: boolean | undefined;
  href?: string | undefined;
  tone?: "good" | "attention" | "critical" | undefined;
}) {
  return (
    <SharedStatCard
      label={label}
      help={help}
      detail={detail}
      wrapDetail={wrapDetail}
      href={href}
      tone={empty ? undefined : tone}
      value={
        <>
          <span
            data-empty={empty || undefined}
            className={empty ? "cursor-help text-[var(--muted)]" : undefined}
            title={valueTitle}
            aria-label={
              empty && valueTitle ? `${value}, ${valueTitle}` : undefined
            }
          >
            {value}
          </span>
          {badges}
        </>
      }
    />
  );
}

function formatCostStat(
  value: number | null,
  incomplete: boolean,
): {
  value: string;
  empty?: boolean;
  valueTitle?: string;
  badges?: ReactNode;
} {
  if (value !== null) {
    const formatted = formatDollars(value);
    return incomplete
      ? {
          value: formatted,
          badges: (
            <StatusBadge
              tone="attention"
              title={analyticsMetaLabels.partialCostTooltip}
            >
              {analyticsMetaLabels.someUsageNotPriced}
            </StatusBadge>
          ),
        }
      : { value: formatted };
  }
  if (incomplete) {
    return {
      value: "—",
      empty: true,
      valueTitle: analyticsMetaLabels.missingCostTooltip,
    };
  }
  return { value: formatDollars(0) };
}

function formatRunnerStateDetail(
  totals: FleetResponse["totals"],
): string | undefined {
  const parts: string[] = [];
  if (totals.busyAgents !== null) parts.push(`${totals.busyAgents} busy`);
  if (totals.idleAgents !== null) parts.push(`${totals.idleAgents} idle`);
  if (parts.length > 0) return parts.join(" · ");
  return totals.readyPods === 0 ? "None active" : undefined;
}

export interface LiveQueueStats {
  queueDepth: number;
  oldestWaitSeconds: number | null;
  waitThresholdExceeded: boolean;
}

export function summarizeLiveQueue(
  queueSummaries: readonly PoolQueueSummaryView[] | undefined,
  poolFilter?: string,
): LiveQueueStats | undefined {
  if (!queueSummaries) return undefined;
  const scoped = poolFilter
    ? queueSummaries.filter((pool) => pool.poolId === poolFilter)
    : queueSummaries;
  if (scoped.length === 0)
    return {
      queueDepth: 0,
      oldestWaitSeconds: null,
      waitThresholdExceeded: false,
    };
  let queueDepth = 0;
  let oldestWaitSeconds: number | null = null;
  let waitThresholdExceeded = false;
  for (const pool of scoped) {
    queueDepth += pool.queueDepth;
    if (pool.oldestWaitSeconds !== null) {
      oldestWaitSeconds =
        oldestWaitSeconds === null
          ? pool.oldestWaitSeconds
          : Math.max(oldestWaitSeconds, pool.oldestWaitSeconds);
    }
    if (pool.waitThresholdExceeded) waitThresholdExceeded = true;
  }
  return { queueDepth, oldestWaitSeconds, waitThresholdExceeded };
}

export function OverviewStatusHeader({
  summary,
  fleet,
  canSeeCost,
  compare,
  liveQueue,
}: {
  summary: AnalyticsSummary | undefined;
  fleet?: FleetResponse | null | undefined;
  canSeeCost: boolean;
  compare: boolean;
  liveQueue?: LiveQueueStats | undefined;
}) {
  const alertState = useAlertsSnapshot();
  const alertData = alertState?.data;
  const { open, critical } = countOpenAlerts(alertData);
  const prev = compare ? (summary?.previous ?? null) : null;

  const health = fleet ? summarizeFleetHealth(fleet, alertData) : null;

  const runnerCount = fleet
    ? fleet.totals.readyPods
    : summary
      ? (summary.containers ?? 0)
      : null;
  const runnersDetail = fleet
    ? formatRunnerStateDetail(fleet.totals)
    : undefined;

  const transitions = [
    fleet?.totals.startingRunners
      ? `${fleet.totals.startingRunners} starting`
      : "",
    fleet?.totals.drainingRunners
      ? `${fleet.totals.drainingRunners} shutting down`
      : "",
  ].filter(Boolean);
  const runnerHelp = transitions.length
    ? `Live runner count across visible pools, with ${transitions.join(" and ")}.`
    : analyticsKpiLabels.runners.tooltip;

  const queueWaitPair = summary
    ? formatDurationPair(
        summary.queueWaitP50Seconds,
        summary.queueWaitP95Seconds,
      )
    : null;
  const livePending =
    liveQueue !== undefined
      ? liveQueue.queueDepth
      : fleet &&
          fleet.totals.desiredRunners !== null &&
          fleet.totals.readyPods !== null
        ? Math.max(0, fleet.totals.desiredRunners - fleet.totals.readyPods)
        : null;
  const queueValue = livePending !== null ? formatDashCount(livePending) : "—";
  const queueEmpty = livePending === null;
  const queueTone = liveQueue?.waitThresholdExceeded
    ? "critical"
    : liveQueue && liveQueue.queueDepth > 0
      ? "attention"
      : undefined;
  const queueBadges = liveQueue?.waitThresholdExceeded ? (
    <Badge tone="critical" label="Over threshold" />
  ) : undefined;
  const queueDetail = liveQueue
    ? liveQueue.oldestWaitSeconds !== null
      ? `Oldest wait ${formatWaitSeconds(liveQueue.oldestWaitSeconds)}`
      : queueWaitPair
        ? `Wait ${queueWaitPair}`
        : "No jobs waiting"
    : queueWaitPair
      ? `Wait ${queueWaitPair}`
      : livePending !== null
        ? "No wait in range"
        : undefined;

  const totalJobs = summary?.totalJobs ?? 0;
  const jobsDetail =
    summary && totalJobs > 0
      ? `${formatPercent(summary.successRate)} passed · ${summary.failedJobs ?? 0} failed`
      : undefined;

  const alertsValue = alertData ? String(open) : "—";
  const alertsEmpty = !alertData;
  const alertsTitle = !alertData
    ? alertState?.status === "error"
      ? "Alerts are unavailable right now."
      : "Loading open alerts."
    : undefined;
  const alertsDetail = alertData
    ? critical > 0
      ? `${critical} critical`
      : open > 0
        ? "Open alerts"
        : "No open alerts"
    : undefined;
  const alertsTone =
    critical > 0
      ? "critical"
      : open > 0
        ? "attention"
        : alertData
          ? "good"
          : undefined;

  const todayCost = summary
    ? formatCostStat(summary.todayCost, summary.todayCostIncomplete)
    : { value: "—", empty: true, valueTitle: "Loading cost data." };
  const monthCost = summary
    ? formatCostStat(summary.monthCost, summary.monthCostIncomplete)
    : { value: "—", empty: true, valueTitle: "Loading cost data." };
  const costBadges =
    monthCost.badges ??
    (todayCost.badges && !monthCost.empty ? todayCost.badges : undefined);
  const costDetail = summary ? `Today ${todayCost.value}` : undefined;

  return (
    <StatCardGrid
      columns={canSeeCost ? "overview" : "overview-compact"}
      role="region"
      aria-label="Status overview"
    >
      <StatCard
        label={analyticsKpiLabels.fleetHealth.label}
        value={health ? health.label : "—"}
        empty={!health}
        tone={health?.tone}
        valueTitle={health ? undefined : "Waiting for live fleet status."}
        help={analyticsKpiLabels.fleetHealth.tooltip}
        detail={health ? `${health.detail}. ${health.impact}` : undefined}
        wrapDetail
        href={health?.href}
      />
      <StatCard
        label={analyticsKpiLabels.runners.label}
        value={runnerCount !== null ? sixDecimals.format(runnerCount) : "—"}
        empty={runnerCount === null}
        valueTitle={
          runnerCount === null ? "Waiting for runner counts." : undefined
        }
        help={runnerHelp}
        detail={runnersDetail}
      />
      <StatCard
        label={analyticsKpiLabels.queueDepth.label}
        value={queueValue}
        empty={queueEmpty}
        tone={queueTone}
        badges={queueBadges}
        valueTitle={
          queueEmpty
            ? "Live count of jobs waiting is unavailable until fleet status loads."
            : undefined
        }
        help={analyticsKpiLabels.queueDepth.tooltip}
        detail={queueDetail}
        href={
          liveQueue !== undefined
            ? dashboardHref({ section: "jobs" })
            : undefined
        }
      />
      <StatCard
        label={analyticsKpiLabels.jobsRun.label}
        value={summary ? sixDecimals.format(totalJobs) : "—"}
        empty={!summary}
        valueTitle={!summary ? "Loading job totals." : undefined}
        help={analyticsKpiLabels.jobsRun.tooltip}
        badges={
          summary ? (
            <DeltaBadge
              current={summary.totalJobs}
              previous={prev?.totalJobs}
              polarity="neutral"
            />
          ) : undefined
        }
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
      {canSeeCost && (
        <StatCard
          label={analyticsKpiLabels.costMonth.label}
          value={monthCost.value}
          empty={monthCost.empty}
          valueTitle={monthCost.valueTitle}
          badges={costBadges}
          help={analyticsKpiLabels.costMonth.tooltip}
          detail={costDetail}
        />
      )}
    </StatCardGrid>
  );
}

function RunnersBySizeCard({
  report,
}: {
  report: AnalyticsResponse | undefined;
}) {
  // Named sizes from Settings rename matching specs once they load.
  useRunnerSizeCatalog();
  const card = {
    label: analyticsKpiLabels.runnersBySize.label,
    help: analyticsKpiLabels.runnersBySize.tooltip,
  };
  if (!report) return <StatCard {...card} value="—" empty />;
  const latest: Array<{ label: string; count: number }> = [];
  const peaks: Array<{ label: string; count: number }> = [];
  for (const series of report.current) {
    let lastVal: number | null = null;
    let peakVal = 0;
    for (let i = series.points.length - 1; i >= 0; i--) {
      const v = series.points[i]!.value;
      if (v !== null) {
        if (lastVal === null) lastVal = v;
        if (v > peakVal) peakVal = v;
      }
    }
    if (lastVal !== null && lastVal > 0)
      latest.push({ label: series.label, count: lastVal });
    if (peakVal > 0) peaks.push({ label: series.label, count: peakVal });
  }
  const sizes = groupDisplaySizeCounts(latest.length > 0 ? latest : peaks);
  if (sizes.length === 0) return <StatCard {...card} value="None in range" />;
  return (
    <SharedStatCard
      {...card}
      detail={`${sizes.length} ${sizes.length === 1 ? "size" : "sizes"} ${latest.length > 0 ? "in range" : "peak in range"}`}
      value={
        <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
          {sizes.map(({ key, label, displayName, count }) => (
            <li key={key}>
              <StatusBadge dot={false} title={label}>
                {`${oneDecimal.format(count)} × ${formatDisplaySizeLabel(displayName)}`}
              </StatusBadge>
            </li>
          ))}
        </ul>
      }
    />
  );
}

export function DrilldownKpis({
  tab,
  summary,
  reports,
  containers,
  canSeeCost,
  compare,
  liveQueue,
  runnersBySize,
}: {
  tab: Exclude<AnalyticsTab, "overview">;
  summary: AnalyticsSummary | undefined;
  reports: AnalyticsDashboardResponse["reports"];
  containers: ContainerSummary | undefined;
  canSeeCost: boolean;
  compare: boolean;
  liveQueue?: LiveQueueStats | undefined;
  fleet?: FleetResponse | null | undefined;
  runnersBySize?: AnalyticsResponse | undefined;
}) {
  const prev = compare ? (summary?.previous ?? null) : null;
  if (tab === "jobs") {
    const oldestWait =
      liveQueue?.oldestWaitSeconds != null
        ? formatWaitSeconds(liveQueue.oldestWaitSeconds)
        : null;
    const totalJobs = summary?.totalJobs ?? 0;
    const jobBreakdown =
      summary && totalJobs > 0
        ? `${summary.passedJobs ?? 0} passed · ${summary.failedJobs ?? 0} failed${summary.timedOutJobs ? ` (${summary.timedOutJobs} timed out)` : ""}`
        : undefined;
    const durationPair = formatDurationPair(
      summary?.durationP50Seconds,
      summary?.durationP95Seconds,
    );
    const queueWaitPair = formatDurationPair(
      summary?.queueWaitP50Seconds,
      summary?.queueWaitP95Seconds,
    );
    return (
      <StatCardGrid columns="metrics">
        <StatCard
          label={analyticsKpiLabels.jobs.label}
          value={sixDecimals.format(totalJobs)}
          help={analyticsKpiLabels.jobs.tooltip}
          detail={jobBreakdown}
          badges={
            <DeltaBadge
              current={summary?.totalJobs}
              previous={prev?.totalJobs}
              polarity="neutral"
            />
          }
        />
        <StatCard
          label={analyticsKpiLabels.successRate.label}
          value={formatPercent(summary?.successRate)}
          empty={summary?.successRate == null}
          valueTitle={
            summary?.successRate == null
              ? "No non-canceled completed jobs in this range."
              : undefined
          }
          help={analyticsKpiLabels.successRate.tooltip}
          badges={
            <DeltaBadge
              current={summary?.successRate}
              previous={prev?.successRate}
              polarity="higher-is-better"
            />
          }
        />
        <StatCard
          label={analyticsKpiLabels.jobDuration.label}
          value={durationPair ?? "—"}
          empty={durationPair === null}
          valueTitle={
            durationPair === null
              ? "No completed jobs in this range."
              : undefined
          }
          help={analyticsKpiLabels.jobDuration.tooltip}
          detail={
            summary?.averageJobSeconds != null
              ? `Average ${formatDurationSeconds(summary.averageJobSeconds)}`
              : undefined
          }
          badges={
            <DeltaBadge
              current={summary?.durationP95Seconds}
              previous={prev?.durationP95Seconds}
              polarity="lower-is-better"
              unit="s"
            />
          }
        />
        <StatCard
          label={analyticsKpiLabels.queueWait.label}
          value={queueWaitPair ?? "—"}
          empty={queueWaitPair === null}
          valueTitle={
            queueWaitPair === null
              ? "No completed jobs with queue wait times in this range."
              : undefined
          }
          help={analyticsKpiLabels.queueWait.tooltip}
          detail={
            liveQueue
              ? oldestWait !== null
                ? `${sixDecimals.format(liveQueue.queueDepth)} ${liveQueue.queueDepth === 1 ? "job" : "jobs"} · max ${oldestWait}`
                : `${sixDecimals.format(liveQueue.queueDepth)} waiting now`
              : undefined
          }
          badges={
            <>
              <DeltaBadge
                current={summary?.queueWaitP95Seconds}
                previous={prev?.queueWaitP95Seconds}
                polarity="lower-is-better"
                unit="s"
              />
              {liveQueue?.waitThresholdExceeded && (
                <Badge tone="critical" label="Over threshold" />
              )}
            </>
          }
        />
      </StatCardGrid>
    );
  }
  if (tab === "resources") {
    const cpuLatest = latestPointValue(reports.cpuCores);
    const ramLatest = latestPointValue(reports.ramBytes);
    const diskLatest = latestPointValue(reports.ephemeralStorageBytes);
    const limitHitsText = `${sixDecimals.format(summary?.oomKills ?? 0)} memory · ${formatDurationSeconds(summary?.throttledSeconds ?? 0)} CPU`;
    return (
      <StatCardGrid columns="metrics">
        <StatCard
          label={analyticsKpiLabels.cpuAverage.label}
          value={
            cpuLatest === null
              ? "—"
              : `${sixDecimals.format(Math.round(cpuLatest * 100) / 100)} cores`
          }
          empty={cpuLatest === null}
          valueTitle={
            cpuLatest === null
              ? "No CPU measurements in this range."
              : undefined
          }
          help={analyticsKpiLabels.cpuAverage.tooltip}
        />
        <StatCard
          label={analyticsKpiLabels.memoryAverage.label}
          value={
            ramLatest === null
              ? "—"
              : `${sixDecimals.format(Math.round(ramLatest * 100) / 100)} GB`
          }
          empty={ramLatest === null}
          valueTitle={
            ramLatest === null
              ? "No memory measurements in this range."
              : undefined
          }
          help={analyticsKpiLabels.memoryAverage.tooltip}
        />
        <StatCard
          label={analyticsKpiLabels.runnerDisk.label}
          value={
            diskLatest === null
              ? "—"
              : `${sixDecimals.format(Math.round(diskLatest * 100) / 100)} GB`
          }
          empty={diskLatest === null}
          valueTitle={
            diskLatest === null
              ? "No temporary disk measurements in this range."
              : undefined
          }
          help={analyticsKpiLabels.runnerDisk.tooltip}
        />
        <StatCard
          label={analyticsKpiLabels.limitHits.label}
          value={limitHitsText}
          help={analyticsKpiLabels.limitHits.tooltip}
        />
      </StatCardGrid>
    );
  }
  if (tab === "runners") {
    const registrationPair = formatDurationPair(
      summary?.registrationP50Seconds,
      summary?.registrationP95Seconds,
    );
    const idlePct = summary?.idleShare == null ? null : summary.idleShare * 100;
    const prevIdlePct = prev?.idleShare == null ? null : prev.idleShare * 100;
    const runnerHours = containers
      ? (containers.observedRunnerHours ?? 0)
      : null;
    const totalJobs = summary?.totalJobs ?? 0;
    const jobsDetail =
      summary && totalJobs > 0
        ? `${summary.passedJobs ?? 0} passed · ${summary.failedJobs ?? 0} failed`
        : undefined;
    return (
      <StatCardGrid columns="metrics">
        <StatCard
          label={analyticsKpiLabels.runningContainers.label}
          value={sixDecimals.format(summary?.containers ?? 0)}
          help={analyticsKpiLabels.runningContainers.tooltip}
        />
        <RunnersBySizeCard report={runnersBySize} />
        <StatCard
          label={analyticsKpiLabels.jobsRun.label}
          value={sixDecimals.format(totalJobs)}
          detail={jobsDetail}
          help={analyticsKpiLabels.jobsRun.tooltip}
          badges={
            <DeltaBadge
              current={summary?.totalJobs}
              previous={prev?.totalJobs}
              polarity="neutral"
            />
          }
        />
        <StatCard
          label={analyticsKpiLabels.timeUntilReady.label}
          value={registrationPair ?? "—"}
          empty={registrationPair === null}
          valueTitle={
            registrationPair === null
              ? "No new runners connected in this range."
              : undefined
          }
          help={analyticsKpiLabels.timeUntilReady.tooltip}
          badges={
            <DeltaBadge
              current={summary?.registrationP95Seconds}
              previous={prev?.registrationP95Seconds}
              polarity="lower-is-better"
              unit="s"
            />
          }
        />
        <StatCard
          label={analyticsKpiLabels.timeSpentIdle.label}
          value={formatPercent(idlePct)}
          empty={idlePct == null}
          valueTitle={
            idlePct == null
              ? "No runner activity samples in this range."
              : undefined
          }
          help={analyticsKpiLabels.timeSpentIdle.tooltip}
          badges={
            <DeltaBadge
              current={idlePct}
              previous={prevIdlePct}
              polarity="lower-is-better"
            />
          }
        />
        <StatCard
          label={analyticsKpiLabels.runnerHours.label}
          value={runnerHours === null ? "—" : formatHours(runnerHours)}
          empty={runnerHours === null}
          valueTitle={
            runnerHours === null ? "Loading runner hours." : undefined
          }
          help={analyticsKpiLabels.runnerHours.tooltip}
        />
      </StatCardGrid>
    );
  }
  if (tab === "cost") {
    const todayCost = summary
      ? formatCostStat(summary.todayCost, summary.todayCostIncomplete)
      : { value: "—", empty: true, valueTitle: "Loading cost data." };
    const monthCost = summary
      ? formatCostStat(summary.monthCost, summary.monthCostIncomplete)
      : { value: "—", empty: true, valueTitle: "Loading cost data." };
    const idlePct = summary?.idleShare == null ? null : summary.idleShare * 100;
    return (
      <StatCardGrid columns="metrics">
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
        <StatCard
          label={analyticsKpiLabels.timeSpentIdle.label}
          value={formatPercent(idlePct)}
          empty={idlePct == null}
          valueTitle={
            idlePct == null
              ? "No runner activity samples in this range."
              : undefined
          }
          help={analyticsKpiLabels.timeSpentIdle.tooltip}
        />
        <StatCard
          label={analyticsKpiLabels.jobs.label}
          value={sixDecimals.format(summary?.totalJobs ?? 0)}
          help={analyticsKpiLabels.jobs.tooltip}
        />
      </StatCardGrid>
    );
  }
  if (tab === "regions") {
    const activeRegions = distinctSeriesCount(reports);
    const dataSent = sumReportPoints(reports.outboundBytes);
    const monthCost = summary
      ? formatCostStat(summary.monthCost, summary.monthCostIncomplete)
      : { value: "—", empty: true, valueTitle: "Loading cost data." };
    return (
      <StatCardGrid columns="metrics">
        <StatCard
          label={analyticsKpiLabels.activeRegions.label}
          value={sixDecimals.format(activeRegions)}
          help={analyticsKpiLabels.activeRegions.tooltip}
        />
        <StatCard
          label={analyticsKpiLabels.runningContainers.label}
          value={sixDecimals.format(summary?.containers ?? 0)}
          help={analyticsKpiLabels.runningContainers.tooltip}
        />
        <StatCard
          label={analyticsKpiLabels.dataSentOut.label}
          value={
            dataSent === null
              ? "0 GB"
              : `${sixDecimals.format(Math.round(dataSent * 100) / 100)} GB`
          }
          help={analyticsKpiLabels.dataSentOut.tooltip}
        />
        {canSeeCost && (
          <StatCard
            label={analyticsKpiLabels.costMonth.label}
            value={monthCost.value}
            empty={monthCost.empty}
            valueTitle={monthCost.valueTitle}
            badges={monthCost.badges}
            help={analyticsKpiLabels.costMonth.tooltip}
          />
        )}
      </StatCardGrid>
    );
  }
  // operations
  const scaled = sumReportPoints(reports.scale) ?? 0;
  const succeeded = sumReportPoints(reports.succeeded) ?? 0;
  const deferred = sumReportPoints(reports.deferred) ?? 0;
  const failedAndTimedOut =
    (sumReportPoints(reports.errors) ?? 0) +
    (sumReportPoints(reports.timeouts) ?? 0);
  return (
    <StatCardGrid columns="metrics">
      <StatCard
        label={analyticsKpiLabels.scalingChanges.label}
        value={sixDecimals.format(scaled)}
        help={analyticsKpiLabels.scalingChanges.tooltip}
      />
      <StatCard
        label={analyticsKpiLabels.completedActions.label}
        value={sixDecimals.format(succeeded)}
        help={analyticsKpiLabels.completedActions.tooltip}
      />
      <StatCard
        label={analyticsKpiLabels.delayedActions.label}
        value={sixDecimals.format(deferred)}
        help={analyticsKpiLabels.delayedActions.tooltip}
      />
      <StatCard
        label={analyticsKpiLabels.failedActions.label}
        value={sixDecimals.format(failedAndTimedOut)}
        tone={failedAndTimedOut > 0 ? "attention" : undefined}
        help={analyticsKpiLabels.failedActions.tooltip}
      />
    </StatCardGrid>
  );
}

type ContainerSummary = Pick<
  AnalyticsSummary,
  "containersList" | "moreContainers" | "lifetimeCounts" | "observedRunnerHours"
>;

/** Runner lifetimes in their own section. Runner hours stay in the KPI row above. */
export function ContainerTimes({
  summary,
}: {
  summary: Omit<ContainerSummary, "observedRunnerHours">;
}) {
  const ended = summary.lifetimeCounts?.some((count) => count > 0);
  return (
    <section
      className={subsectionClasses}
      aria-label={analyticsPanelTitles.containerLifetime}
    >
      <div className={subsectionHeadClasses}>
        <h3>{analyticsPanelTitles.containerLifetime}</h3>
      </div>
      {ended ? (
        <StatCardGrid>
          {[
            "Under 5 min",
            "5–30 min",
            "30 min–2 h",
            "2–12 h",
            "12 h or more",
          ].map((label, index) => (
            <StatCard
              key={label}
              label={label}
              value={sixDecimals.format(summary.lifetimeCounts![index] ?? 0)}
            />
          ))}
        </StatCardGrid>
      ) : (
        <EmptyState
          message="No finished runners in this period."
          reason="Try a wider range."
        />
      )}
      <Disclosure label="Uptime by runner">
        {summary.containersList?.length ? (
          <div
            className="min-w-0"
            tabIndex={0}
            role="region"
            aria-label="Runner uptime"
          >
            <Table className="min-w-[32rem]">
              <TableHeader>
                <TableRow>
                  {["Runner", "Pool", "Hours running", "Status"].map(
                    (label) => (
                      <TableHead
                        key={label}
                        align={label === "Hours running" ? "right" : "left"}
                      >
                        {label}
                      </TableHead>
                    ),
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {summary.containersList.map(
                  ({ podId, runner, poolId, hours, ended }) => (
                    <TableRow key={podId}>
                      <TableCell>{runner}</TableCell>
                      <TableCell>{poolId}</TableCell>
                      <TableCell align="right">{formatHours(hours)}</TableCell>
                      <TableCell>
                        {ended ? "Finished" : "Still running or not confirmed"}
                      </TableCell>
                    </TableRow>
                  ),
                )}
              </TableBody>
            </Table>
          </div>
        ) : (
          <EmptyState
            message="No matching runner uptime."
            reason="Adjust filters or dates."
          />
        )}
        {summary.moreContainers && (
          <span className="text-[var(--muted)]">
            Top 50 by uptime{" "}
            <InfoTip text="Narrow the filters to see other runners." />
          </span>
        )}
      </Disclosure>
    </section>
  );
}

export function AnalyticsPanel({
  title,
  metrics,
  stack,
  merged,
  runnerReported,
  seriesLimited,
  stacked,
  link,
  fullRange = false,
  help,
}: {
  title: string;
  metrics: readonly AnalyticsMetric[];
  stack?: boolean | undefined;
  merged: AnalyticsResponse | undefined;
  runnerReported: boolean;
  seriesLimited: boolean;
  stacked: boolean;
  link: string;
  fullRange?: boolean | undefined;
  help?: string | undefined;
}) {
  return (
    <section className={panelClasses} aria-label={title}>
      <div className={panelHeadClasses}>
        <div
          data-slot="analytics-panel-title"
          className="inline-flex items-center gap-2"
        >
          <h3>{title}</h3>
          <InfoTip text={help} />
        </div>
        <div className={panelMetaClasses}>
          {runnerReported && (
            <StatusBadge
              tone="attention"
              title={analyticsMetaLabels.runnerReportedTooltip}
            >
              {analyticsMetaLabels.runnerReportedBadge}
            </StatusBadge>
          )}
          {merged && (
            <span className="text-[var(--muted)]">
              {merged.source === "live" ? "Live · " : ""}
              {analyticsMetaLabels.pointInterval(formatBucket(merged.width))}
            </span>
          )}
        </div>
      </div>
      {seriesLimited && (
        <UnavailableState
          message="Series limit reached."
          reason="Narrow the filters or date range."
        />
      )}
      {merged && (
        <ReportChart
          data={merged}
          title={title}
          unit={analyticsMetrics[metrics[0]!].unit}
          stack={stacked && !!stack}
          link={link}
          fullRange={fullRange}
        />
      )}
    </section>
  );
}

export function AnalyticsTabs({
  activeTab,
  canSeeCost,
  onSelectTab,
}: {
  activeTab: AnalyticsTab;
  canSeeCost: boolean;
  onSelectTab: (tab: AnalyticsTab) => void;
}) {
  const tabs = visibleAnalyticsTabs(canSeeCost);
  return (
    <TabBar
      tabs={tabs}
      activeTab={activeTab}
      onSelectTab={onSelectTab}
      hrefFor={(id) => dashboardHref({ section: "history", tab: id })}
      idPrefix="analytics"
      ariaLabel="Analytics sections"
      tabClassName="analytics-tab"
    />
  );
}

export function OverviewNeedsAttention({
  fleet,
  summary,
  session,
}: {
  session?: AlertSession | undefined;
  fleet?: FleetResponse | null | undefined;
  summary?: AnalyticsSummary | null | undefined;
}) {
  const items = useFleetAttentionItems(fleet, summary, session);
  return <AlertAttentionList items={items} session={session} />;
}

/** History and monthly cost use the same authorized analytics and CSV contract. */
export function AnalyticsDashboard({
  session,
  pools,
  active,
  billing,
  canSeeCost,
  tab: controlledTab,
  onSelectTab,
  fleet,
  queueSummaries,
  initialPool,
  initialPeriod,
}: {
  session?: AlertSession | undefined;
  pools: readonly PoolChoice[];
  active: boolean;
  billing?:
    | { from: number; to: number; pool: string; live?: boolean | undefined }
    | undefined;
  canSeeCost: boolean;
  tab?: AnalyticsTab | undefined;
  initialPool?: string | undefined;
  initialPeriod?: FleetPeriod | undefined;
  onSelectTab?: ((tab: AnalyticsTab) => void) | undefined;
  fleet?: FleetResponse | null | undefined;
  queueSummaries?: readonly PoolQueueSummaryView[] | undefined;
}) {
  const link = useId();
  const filterBarId = useId();
  const [internalTab, setInternalTab] = useState<AnalyticsTab>("overview");
  const [customMetric, setCustomMetric] = useState<AnalyticsMetric>(
    billing ? "cost" : "runners",
  );
  const [group, setGroup] = useState<AnalyticsDimension>("fleet");
  const [range, setRange] = useState<keyof typeof ranges>(
    initialPeriod ?? "24h",
  );
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [custom, setCustom] = useState<{ from: number; to: number }>();
  const [filters, setFilters] = useState<AnalyticsFilters>(
    initialPool ? { pool: initialPool } : {},
  );
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [fullRange, setFullRange] = useState(false);
  const [compare, setCompare] = useState(false);
  const [stacked, setStacked] = useState(false);
  const [showEvents, setShowEvents] = useState(true);
  const [rangeError, setRangeError] = useState("");

  const requestedTab = controlledTab ?? internalTab;
  const shownTab: AnalyticsTab =
    requestedTab === "cost" && !canSeeCost ? "overview" : requestedTab;
  const selectTab = (next: AnalyticsTab) => {
    setInternalTab(next);
    onSelectTab?.(next);
  };

  const selectedMetric: AnalyticsMetric =
    !canSeeCost && costOnly(customMetric) ? "runners" : customMetric;
  const customDefinition = analyticsMetrics[selectedMetric];
  const effectiveGroup: AnalyticsDimension =
    !billing && shownTab === "regions" ? "region" : group;
  const applicableFilters = billing
    ? allFilterKeys.filter((id) => id !== "pool")
    : tabApplicableFilters(shownTab);

  const sparkSpecs = useMemo(
    () => overviewSparkSpecs(canSeeCost),
    [canSeeCost],
  );

  const tabPanels = useMemo((): readonly ChartPanel[] => {
    switch (shownTab) {
      case "jobs":
        return jobPanels;
      case "resources":
        return [...resourceCorePanels, ...jobHealthPanels];
      case "runners":
        return runnerPanels;
      case "cost":
        return costPanels;
      case "regions":
        return regionPanels(canSeeCost);
      case "operations":
        return operationPanels;
      default:
        return [];
    }
  }, [shownTab, canSeeCost]);

  const panelMetrics = useMemo(() => {
    if (shownTab === "overview") {
      return [
        ...new Set([
          ...sparkSpecs.flatMap(({ metrics }) => metrics),
          "canceled" as const,
          "outboundBytes" as const,
        ]),
      ];
    }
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
  const ready =
    active &&
    (billing
      ? billing.from < billing.to
      : range !== "custom" || custom !== undefined);
  const optionsPath = `/v1/analytics?${optionsParams}&options=1`;
  const livePoll = billing ? billing.live !== false : range !== "custom";

  const choices = useQuery(
    {
      queryKey: ["manager-history", optionsPath],
      queryFn: ({ signal }) =>
        fetchAnalytics<AnalyticsChoices>(optionsPath, signal),
      enabled: ready,
      staleTime: 30_000,
      refetchInterval: livePoll ? 60_000 : false,
    },
    queries,
  );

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
  const runnersBySizeParams = new URLSearchParams(scopedParams);
  runnersBySizeParams.set("metric", "runners");
  runnersBySizeParams.set("group", "size");
  const runnersBySizePath = `/v1/analytics?${runnersBySizeParams}`;
  const refresh =
    range === "5m" && !billing
      ? 10_000
      : range === "30m" && !billing
        ? 30_000
        : 60_000;
  const staleTime = Math.min(refresh, 30_000);

  const summary = useQuery(
    {
      queryKey: ["manager-history", summaryPath],
      queryFn: ({ signal }) =>
        fetchAnalytics<AnalyticsSummary>(summaryPath, signal),
      enabled: ready && !billing,
      staleTime,
      refetchInterval: livePoll ? 60_000 : false,
    },
    queries,
  );

  const runnersBySizeQuery = useQuery(
    {
      queryKey: ["manager-history", runnersBySizePath],
      queryFn: ({ signal }) =>
        fetchAnalytics<AnalyticsResponse>(runnersBySizePath, signal),
      select: mergeRunnerSizeSeries,
      enabled:
        ready &&
        !billing &&
        (shownTab === "overview" || shownTab === "runners"),
      staleTime,
      refetchInterval: livePoll ? refresh : false,
    },
    queries,
  );

  const containers = useQuery(
    {
      queryKey: ["manager-history", containerPath],
      queryFn: ({ signal }) =>
        fetchAnalytics<ContainerSummary>(containerPath, signal),
      enabled: ready && !billing && shownTab === "runners",
      staleTime,
      refetchInterval: livePoll ? 60_000 : false,
    },
    queries,
  );

  const series = useQuery(
    {
      queryKey: ["manager-history", path],
      queryFn: ({ signal }) =>
        fetchAnalytics<AnalyticsResponse | AnalyticsDashboardResponse>(
          path,
          signal,
        ),
      enabled: ready,
      staleTime,
      refetchInterval: livePoll ? refresh : false,
    },
    queries,
  );

  const customSeries = useQuery(
    {
      queryKey: ["manager-history", customMetricPath],
      queryFn: ({ signal }) =>
        fetchAnalytics<AnalyticsResponse>(customMetricPath, signal),
      enabled: ready && !billing && shownTab === "resources",
      staleTime,
      refetchInterval: livePoll ? refresh : false,
    },
    queries,
  );

  const grid =
    series.data && "reports" in series.data ? series.data : undefined;
  const billingData =
    series.data && "current" in series.data ? series.data : undefined;
  const outboundTraffic = grid && sumMeasuredPoints(grid.reports.outboundBytes);
  const reports = useMemo<AnalyticsDashboardResponse["reports"]>(
    () =>
      grid?.reports ?? (billingData ? { [selectedMetric]: billingData } : {}),
    [grid, billingData, selectedMetric],
  );
  const hasData =
    Object.values(reports).some(hasMeasurements) ||
    (shownTab === "resources" && hasMeasurements(customSeries.data));
  const allowStack = billing
    ? !nonStackableMetrics.has(selectedMetric) && effectiveGroup !== "fleet"
    : shownTab !== "overview" && tabPanels.some(({ stack }) => stack);
  const allowCustomStack =
    !nonStackableMetrics.has(selectedMetric) && effectiveGroup !== "fleet";

  const status =
    rangeError ||
    (!ready
      ? !billing && range === "custom"
        ? "Choose a start and end."
        : ""
      : series.isError
        ? series.error.message
        : series.isPending
          ? "Loading analytics…"
          : "");

  const events = useMemo(
    () => billingData?.events ?? grid?.events ?? [],
    [billingData, grid],
  );
  const visibleEvents = useMemo(
    () => (showEvents ? events : []),
    [showEvents, events],
  );
  const detailData = useMemo(
    () =>
      billingData
        ? showEvents
          ? billingData
          : { ...billingData, events: [] }
        : undefined,
    [billingData, showEvents],
  );
  const customDetailData = useMemo(
    () =>
      customSeries.data
        ? showEvents
          ? customSeries.data
          : { ...customSeries.data, events: [] }
        : undefined,
    [customSeries.data, showEvents],
  );

  const mergedPanels = useMemo(() => {
    const base = tabPanels.map((panel) => ({
      ...panel,
      merged: mergeChartReports(panel.metrics, reports, []),
      runnerReported: panel.metrics.some(isRunnerReportedMetric),
    }));
    const eventPanelIndex = selectEventPanelIndex(
      base.map(({ merged }) => merged),
    );
    if (!visibleEvents.length || !base[eventPanelIndex]?.merged) return base;
    return base.map((panel, index) =>
      index === eventPanelIndex && panel.merged
        ? { ...panel, merged: { ...panel.merged, events: visibleEvents } }
        : panel,
    );
  }, [tabPanels, reports, visibleEvents]);

  const ratesMissing = Object.values(reports).some(
    ({ rateCardMissing }) => rateCardMissing,
  );
  const hasPrior = Object.values(reports).find(
    ({ previous }) => previous,
  )?.previous;

  const filterChoiceLabel = (id: AnalyticsFilter, value: string): string => {
    if (id === "pool") return pools.find((p) => p.id === value)?.name ?? value;
    return (
      choices.data?.[id]?.find((item) => item.id === value)?.label ?? value
    );
  };

  const activeApplicableFilters = applicableFilters
    .filter((id) => Boolean(filters[id]))
    .map((id) => ({
      id,
      value: filters[id]!,
      dimensionLabel: analyticsDimensions[id],
      valueLabel: filterChoiceLabel(id, filters[id]!),
    }));

  const exportReports: AnalyticsDashboardResponse["reports"] =
    shownTab === "resources" && customSeries.data
      ? { ...reports, [selectedMetric]: customSeries.data }
      : reports;

  const downloadJson = () => {
    const json = analyticsJsonReport({
      view: billing ? "billing" : shownTab,
      group: effectiveGroup,
      range: billing ? `${billing.from}-${billing.to}` : range,
      filters: billing ? { ...filters, pool: billing.pool } : filters,
      ...(summary.data !== undefined ? { summary: summary.data } : {}),
      events,
      reports: exportReports,
    });
    const filename = billing
      ? `magickites-${selectedMetric}.json`
      : `magickites-analytics-${shownTab}.json`;
    triggerDownload(json, "application/json;charset=utf-8", filename);
  };

  const renderMetricPicker = () => (
    <label className="analytics-metric-picker inline-flex max-w-full min-w-0 items-center gap-2 text-[length:var(--text-sm)] font-semibold text-[var(--muted)]">
      Metric
      <NativeSelect
        variant="compact"
        value={selectedMetric}
        onChange={(event) =>
          setCustomMetric(event.target.value as AnalyticsMetric)
        }
      >
        {(
          Object.entries(metricGroupLabels) as Array<
            [keyof typeof metricGroupLabels, string]
          >
        ).map(([type, label]) => {
          if (billing ? type !== "cost" : type === "cost" && !canSeeCost)
            return null;
          return (
            <optgroup key={type} label={label}>
              {Object.entries(analyticsMetrics)
                .filter(([, m]) => m.type === type)
                .map(([id, m]) => (
                  <option key={id} value={id}>
                    {m.label}
                  </option>
                ))}
            </optgroup>
          );
        })}
      </NativeSelect>
    </label>
  );

  // Compact billing mode embedded in Usage's "Cost over time" disclosure.
  if (billing) {
    return (
      <div
        data-slot="analytics-dashboard"
        className="analytics-billing grid min-w-0 grid-cols-1 gap-4 py-3"
      >
        <div className={filtersClasses}>
          {renderMetricPicker()}
          <label>
            Breakdown
            <NativeSelect
              value={group}
              onChange={(event) =>
                setGroup(event.target.value as AnalyticsDimension)
              }
            >
              {Object.entries(analyticsDimensions).map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </NativeSelect>
          </label>
          {applicableFilters.map((id) => {
            const items = choices.data?.[id] ?? [];
            const missing =
              filters[id] && !items.some((item) => item.id === filters[id])
                ? filters[id]
                : undefined;
            return (
              <label key={id}>
                {analyticsDimensions[id]}
                <NativeSelect
                  value={filters[id] ?? ""}
                  onChange={(event) => {
                    const next = { ...filters };
                    if (event.target.value) next[id] = event.target.value;
                    else delete next[id];
                    setFilters(next);
                  }}
                >
                  <option value="">All</option>
                  {missing && <option value={missing}>{missing}</option>}
                  {items.map(({ id, label }) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            );
          })}
        </div>
        <div className="analytics-actions flex flex-wrap items-center gap-x-4 gap-y-2 [&_label]:inline-flex [&_label]:items-center [&_label]:gap-2 [&_label]:text-[length:var(--text-sm)]">
          <label>
            <Checkbox
              checked={compare}
              onCheckedChange={(checked) => setCompare(checked === true)}
            />{" "}
            Compare previous period
          </label>
          {allowStack && (
            <label>
              <Checkbox
                checked={stacked}
                onCheckedChange={(checked) => setStacked(checked === true)}
              />{" "}
              Stacked
            </label>
          )}
          <label title="Show vertical markers on charts when scaling or runner actions happened.">
            <Checkbox
              checked={showEvents}
              onCheckedChange={(checked) => setShowEvents(checked === true)}
            />{" "}
            Show activity markers
          </label>
          <label>
            <Checkbox
              checked={fullRange}
              onCheckedChange={(checked) => setFullRange(checked === true)}
            />{" "}
            {analyticsMetaLabels.fullRangeToggle}
          </label>
          {hasData && !series.isError && (
            <div className="inline-flex items-center gap-2">
              <IconButton
                icon="export-csv"
                size="toolbar"
                label="Download analytics as CSV"
                tooltip="Download CSV"
                onClick={() => downloadCsv(exportReports)}
              />
              <IconButton
                icon="export-json"
                size="toolbar"
                label="Download analytics as JSON"
                tooltip="Download JSON"
                onClick={downloadJson}
              />
            </div>
          )}
        </div>
        {!series.isError && status && (
          <div className={statusClasses} role="status">
            {status}
          </div>
        )}
        {series.isError && (
          <UnavailableState
            message={series.error.message}
            actionLabel="Retry analytics"
            onAction={() => void series.refetch()}
          />
        )}
        {ratesMissing && (
          <UnavailableState
            message="Missing prices."
            actionLabel="Check Bunny settings"
            actionHref="#/settings/bunny"
          />
        )}
        {active && detailData && !series.isError && (
          <>
            <ReportChart
              data={detailData}
              title={customDefinition.label}
              unit={customDefinition.unit}
              stack={stacked && allowStack}
              link={link}
              fullRange={fullRange}
            />
            <RecentMeasurements data={detailData} />
          </>
        )}
      </div>
    );
  }

  const coreResourcePanels =
    shownTab === "resources"
      ? mergedPanels.slice(0, resourceCorePanels.length)
      : mergedPanels;
  const healthResourcePanels =
    shownTab === "resources"
      ? mergedPanels.slice(resourceCorePanels.length)
      : [];

  return (
    <div
      data-slot="analytics-dashboard"
      className="grid min-w-0 grid-cols-1 gap-4 py-3"
    >
      <div className="analytics-header flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="analytics-header-controls flex min-w-0 flex-wrap items-center gap-2">
          <label className="analytics-range-field inline-flex max-w-full min-w-0 items-center gap-2 text-[length:var(--text-sm)] font-semibold text-[var(--muted)]">
            <span>Range</span>
            <NativeSelect
              variant="compact"
              value={range}
              onChange={(event) => {
                setRange(event.target.value as keyof typeof ranges);
                setRangeError("");
              }}
            >
              {Object.entries(ranges).map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </NativeSelect>
          </label>
          <Button
            type="button"
            size="toolbar"
            aria-pressed={fullRange}
            onClick={() => setFullRange((prev) => !prev)}
            title="Show the entire selected range instead of fitting from the first data point"
          >
            {analyticsMetaLabels.fullRangeToggle}
          </Button>
          <IconButton
            icon="filter"
            size="toolbar"

            label={
              activeApplicableFilters.length > 0
                ? `Filters (${activeApplicableFilters.length} active)`
                : "Filters"
            }
            tooltip="Filters"
            expanded={filtersOpen}
            controls={filterBarId}
            badge={
              activeApplicableFilters.length > 0
                ? activeApplicableFilters.length
                : undefined
            }
            onClick={() => setFiltersOpen((prev) => !prev)}
          />
        </div>
        <div className="ms-auto">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="toolbar" title="Chart options and exports">
                <Icon name="more" size={16} />
                Options
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuCheckboxItem
                checked={compare}
                onCheckedChange={setCompare}
                onSelect={(event) => event.preventDefault()}
              >
                Compare previous period
              </DropdownMenuCheckboxItem>
              {allowStack && (
                <DropdownMenuCheckboxItem
                  checked={stacked}
                  onCheckedChange={setStacked}
                  onSelect={(event) => event.preventDefault()}
                >
                  Stacked
                </DropdownMenuCheckboxItem>
              )}
              <DropdownMenuCheckboxItem
                checked={showEvents}
                onCheckedChange={setShowEvents}
                onSelect={(event) => event.preventDefault()}
                title="Show vertical markers on charts when scaling or runner actions happened."
              >
                Show activity markers
              </DropdownMenuCheckboxItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={!hasData || series.isError}
                onSelect={() => downloadCsv(exportReports)}
              >
                <Icon name="export-csv" size={16} />
                Download CSV
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!hasData || series.isError}
                onSelect={downloadJson}
              >
                <Icon name="export-json" size={16} />
                Download JSON
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {range === "custom" && (
        <form
          className={filtersClasses}
          onSubmit={(event) => {
            event.preventDefault();
            const start = Date.parse(from);
            const end = Date.parse(to);
            if (
              !Number.isFinite(start) ||
              !Number.isFinite(end) ||
              start >= end ||
              end > Date.now() ||
              end - start > 366 * 86_400_000
            ) {
              setRangeError(
                "Choose a start before the end, with at most one year ending today or earlier.",
              );
            } else {
              setCustom({ from: start, to: end });
              setRangeError("");
            }
          }}
        >
          <label htmlFor={`${link}-from`}>
            From (local time)
            <Input
              id={`${link}-from`}
              type="datetime-local"
              value={from}
              onChange={(event) => setFrom(event.target.value)}
              required
            />
          </label>
          <label htmlFor={`${link}-to`}>
            To (local time)
            <Input
              id={`${link}-to`}
              type="datetime-local"
              value={to}
              onChange={(event) => setTo(event.target.value)}
              required
            />
          </label>
          <ActionButton icon="apply" type="submit" variant="default">
            Apply dates
          </ActionButton>
        </form>
      )}

      {activeApplicableFilters.length > 0 && (
        <div
          className="analytics-filter-chips flex min-w-0 flex-wrap items-center gap-2"
          role="list"
          aria-label="Active filters"
        >
          {activeApplicableFilters.map(({ id, dimensionLabel, valueLabel }) => (
            <span
              key={id}
              className="analytics-filter-chip inline-flex min-w-0 items-center gap-2 rounded-full bg-[var(--accent-soft)] px-2 py-1 text-[length:var(--text-xs)] wrap-anywhere text-[var(--accent)]"
              role="listitem"
            >
              <span>
                {dimensionLabel}: <strong>{valueLabel}</strong>
              </span>
              <IconButton
                icon="close"
                size="row"
                tone="ghost"
                className="analytics-chip-remove text-inherit"
                label={`Remove ${dimensionLabel} filter`}
                tooltip={`Remove ${dimensionLabel} filter`}
                onClick={() => {
                  const next = { ...filters };
                  delete next[id];
                  setFilters(next);
                }}
              />
            </span>
          ))}
          {activeApplicableFilters.length > 1 && (
            <IconButton
              icon="filter-clear"
              size="row"
              tone="ghost"
              className="analytics-clear-filters text-[length:var(--text-xs)]"
              label="Clear all filters"
              tooltip="Clear filters"
              onClick={() => {
                const next = { ...filters };
                for (const { id } of activeApplicableFilters) delete next[id];
                setFilters(next);
              }}
            />
          )}
        </div>
      )}

      {filtersOpen && (
        <div
          id={filterBarId}
          className="analytics-filter-bar rounded-[var(--radius)] bg-[var(--tile)] p-3"
        >
          <div className={filtersClasses}>
            {shownTab !== "regions" && (
              <label>
                Breakdown
                <NativeSelect
                  value={group}
                  onChange={(event) =>
                    setGroup(event.target.value as AnalyticsDimension)
                  }
                >
                  {Object.entries(analyticsDimensions).map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            )}
            {applicableFilters.map((id) => {
              const items =
                id === "pool"
                  ? pools.map(({ id, name }) => ({ id, label: name }))
                  : (choices.data?.[id] ?? []);
              const missing =
                filters[id] && !items.some((item) => item.id === filters[id])
                  ? filters[id]
                  : undefined;
              return (
                <label key={id}>
                  {analyticsDimensions[id]}
                  <NativeSelect
                    value={filters[id] ?? ""}
                    onChange={(event) => {
                      const next = { ...filters };
                      if (event.target.value) next[id] = event.target.value;
                      else delete next[id];
                      setFilters(next);
                    }}
                  >
                    <option value="">All</option>
                    {missing && <option value={missing}>{missing}</option>}
                    {items.map(({ id, label }) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
              );
            })}
          </div>
        </div>
      )}

      <AnalyticsTabs
        activeTab={shownTab}
        canSeeCost={canSeeCost}
        onSelectTab={selectTab}
      />

      {!series.isError && status && (
        <div className={statusClasses} role="status">
          {status}
        </div>
      )}
      {choices.isError && (
        <UnavailableState
          message="Historical filters failed to load."
          actionLabel="Retry filters"
          onAction={() => void choices.refetch()}
        />
      )}
      {series.isError && (
        <UnavailableState
          message={series.error.message}
          actionLabel="Retry analytics"
          onAction={() => void series.refetch()}
        />
      )}
      {ratesMissing && (
        <UnavailableState
          message="Missing prices."
          actionLabel="Check Bunny settings"
          actionHref="#/settings/bunny"
        />
      )}
      {hasPrior && (
        <div className="text-[var(--muted)]">{`Previous period · ${dateTime.format(hasPrior.from)} to ${dateTime.format(hasPrior.to)}`}</div>
      )}
      <div
        role="tabpanel"
        id={`analytics-panel-${shownTab}`}
        aria-labelledby={`analytics-tab-${shownTab}`}
        className="analytics-tab-panel grid min-w-0 grid-cols-1 gap-4"
      >
        {shownTab === "overview" && ready && (
          <>
            <OverviewStatusHeader
              summary={summary.data}
              fleet={fleet}
              canSeeCost={canSeeCost}
              compare={compare}
              liveQueue={summarizeLiveQueue(queueSummaries, filters.pool)}
            />
            <OverviewNeedsAttention
              fleet={fleet}
              summary={summary.data}
              session={session}
            />
            {active && !series.isError && (
              <div
                className="analytics-spark-grid grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-3"
                aria-label="Trend previews"
              >
                {sparkSpecs.map((spec) => {
                  const merged = mergeChartReports(spec.metrics, reports, []);
                  return (
                    <a
                      key={spec.id}
                      href={dashboardHref({
                        section: "history",
                        tab: spec.tab,
                      })}
                      className="analytics-spark-tile grid min-w-0 gap-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--tile)] p-3 text-inherit no-underline hover:border-[var(--accent-border)] hover:bg-[color-mix(in_srgb,var(--tile)_92%,var(--ink))]"
                      onClick={(event) => {
                        if (
                          event.metaKey ||
                          event.ctrlKey ||
                          event.shiftKey ||
                          event.altKey ||
                          event.button !== 0
                        )
                          return;
                        event.preventDefault();
                        selectTab(spec.tab);
                      }}
                    >
                      <div className="analytics-spark-head flex items-baseline justify-between gap-2">
                        <span className="analytics-spark-title text-[length:var(--text-sm)] font-[650] text-[var(--ink)]">
                          {spec.title}
                        </span>
                        <span className="analytics-spark-value text-[length:var(--text-xs)] font-semibold text-[var(--muted)] tabular-nums">
                          {spec.summaryText(reports, summary.data)}
                        </span>
                      </div>
                      <Suspense
                        fallback={
                          <div className={chartSparkClasses}>
                            <span className="text-[var(--muted)]">
                              Loading…
                            </span>
                          </div>
                        }
                      >
                        {merged ? (
                          <AnalyticsChart
                            data={merged}
                            label={spec.title}
                            unit={spec.unit}
                            stacked={false}
                            fullRange={fullRange}
                            variant="spark"
                          />
                        ) : (
                          <div className={chartSparkClasses}>
                            <span className="text-[var(--muted)]">
                              Loading…
                            </span>
                          </div>
                        )}
                      </Suspense>
                    </a>
                  );
                })}
              </div>
            )}
            <NetworkTrafficCard
              outboundGb={outboundTraffic?.total}
              partial={outboundTraffic?.partial}
              failed={series.isError}
            />
            {active && !series.isError && (
              <div
                className={gridClasses}
                aria-label="Runners and jobs over time"
              >
                <AnalyticsPanel
                  {...overviewPanels.runnersBySize}
                  merged={runnersBySizeQuery.data}
                  runnerReported={false}
                  seriesLimited={false}
                  link={`${link}-overview-size`}
                  fullRange={fullRange}
                  help={analyticsKpiLabels.runnersBySize.tooltip}
                />
                <AnalyticsPanel
                  {...overviewPanels.jobsOverTime}
                  merged={mergeChartReports(
                    overviewPanels.jobsOverTime.metrics,
                    reports,
                    [],
                  )}
                  runnerReported={false}
                  seriesLimited={Boolean(
                    grid?.seriesLimited.some(
                      (m) =>
                        m === "passed" || m === "failed" || m === "canceled",
                    ),
                  )}
                  link={`${link}-overview-jobs`}
                  fullRange={fullRange}
                  help={analyticsKpiLabels.jobsRun.tooltip}
                />
              </div>
            )}
          </>
        )}

        {shownTab !== "overview" && ready && (
          <>
            <DrilldownKpis
              tab={shownTab}
              summary={summary.data}
              reports={reports}
              containers={containers.data}
              canSeeCost={canSeeCost}
              compare={compare}
              liveQueue={summarizeLiveQueue(queueSummaries, filters.pool)}
              fleet={fleet}
              runnersBySize={runnersBySizeQuery.data}
            />
            <div className="flex flex-wrap items-center gap-2 text-[length:var(--text-sm)] text-[var(--muted)]">
              Data coverage <InfoTip text={coverageByTab[shownTab]} />
              {shownTab === "regions" && canSeeCost && (
                <a href={dashboardHref({ section: "usage", tab: "by-region" })}>
                  Compare regional prices in Costs →
                </a>
              )}
            </div>

            {active && grid && !series.isError && (
              <div className={gridClasses}>
                {shownTab === "runners" && (
                  <AnalyticsPanel
                    title={analyticsPanelTitles.runnersBySize}
                    metrics={["runners"]}
                    stack
                    merged={runnersBySizeQuery.data}
                    runnerReported={false}
                    seriesLimited={false}
                    stacked
                    link={`${link}-runners-size`}
                    fullRange={fullRange}
                    help={analyticsKpiLabels.runnersBySize.tooltip}
                  />
                )}
                {coreResourcePanels.map(
                  ({
                    title,
                    metrics,
                    stack,
                    defaultStacked,
                    merged,
                    runnerReported,
                    help,
                  }) => (
                    <AnalyticsPanel
                      key={title}
                      title={title}
                      metrics={metrics}
                      stack={stack}
                      merged={merged}
                      runnerReported={runnerReported}
                      seriesLimited={grid.seriesLimited.some((m) =>
                        metrics.includes(m),
                      )}
                      stacked={Boolean(defaultStacked || stacked)}
                      link={link}
                      fullRange={fullRange}
                      help={help}
                    />
                  ),
                )}
              </div>
            )}

            {active && shownTab === "resources" && grid && !series.isError && (
              <section className={subsectionClasses} aria-label="Job health">
                <div className={subsectionHeadClasses}>
                  <h3>Job health</h3>
                  <StatusBadge
                    tone="attention"
                    title={analyticsMetaLabels.runnerReportedTooltip}
                  >
                    {analyticsMetaLabels.runnerReportedBadge}
                  </StatusBadge>
                </div>

                <div className={gridClasses}>
                  {healthResourcePanels.map(
                    ({
                      title,
                      metrics,
                      stack,
                      merged,
                      runnerReported,
                      help,
                    }) => (
                      <AnalyticsPanel
                        key={title}
                        title={title}
                        metrics={metrics}
                        stack={stack}
                        merged={merged}
                        runnerReported={runnerReported}
                        seriesLimited={grid.seriesLimited.some((m) =>
                          metrics.includes(m),
                        )}
                        stacked={stacked}
                        link={link}
                        fullRange={fullRange}
                        help={help}
                      />
                    ),
                  )}
                </div>
              </section>
            )}

            {active && shownTab === "resources" && (
              <section className={subsectionClasses} aria-label="Custom metric">
                <div className={subsectionHeadClasses}>
                  <div className="inline-flex items-center gap-2">
                    <h3>Custom metric</h3>
                    <InfoTip text={metricDisplay[selectedMetric].tooltip} />
                  </div>
                  {renderMetricPicker()}
                </div>
                {isRunnerReportedMetric(selectedMetric) && (
                  <StatusBadge
                    tone="attention"
                    title={analyticsMetaLabels.runnerReportedTooltip}
                  >
                    {analyticsMetaLabels.runnerReportedBadge}
                  </StatusBadge>
                )}
                {customSeries.isError && (
                  <UnavailableState
                    message={customSeries.error.message}
                    actionLabel="Retry metric"
                    onAction={() => void customSeries.refetch()}
                  />
                )}
                {customDetailData && !customSeries.isError && (
                  <div className={panelClasses}>
                    <div className={panelHeadClasses}>
                      <div
                        data-slot="analytics-panel-title"
                        className="inline-flex items-center gap-2"
                      >
                        <h4>{customDefinition.label}</h4>
                      </div>
                      <div className={panelMetaClasses}>
                        <span className="text-[var(--muted)]">
                          {customDetailData.source === "live" ? "Live · " : ""}
                          {analyticsMetaLabels.pointInterval(
                            formatBucket(customDetailData.width),
                          )}
                        </span>
                      </div>
                    </div>
                    <ReportChart
                      data={customDetailData}
                      title={customDefinition.label}
                      unit={customDefinition.unit}
                      stack={stacked && allowCustomStack}
                      link={`${link}-custom`}
                      fullRange={fullRange}
                    />
                    <RecentMeasurements data={customDetailData} />
                  </div>
                )}
              </section>
            )}

            {active && shownTab === "runners" && containers.data && (
              <ContainerTimes summary={containers.data} />
            )}
            {active && shownTab === "runners" && containers.isError && (
              <UnavailableState
                message="Runner uptime failed to load."
                actionLabel="Retry uptime"
                onAction={() => void containers.refetch()}
              />
            )}
          </>
        )}
      </div>

      {!series.isError && (
        <EventLinks
          events={events}
          moreEvents={billingData?.moreEvents ?? grid?.moreEvents ?? false}
        />
      )}
    </div>
  );
}

type HistoryRoot = { render(node: ReactNode): void; unmount(): void };
export interface CreateHistoryOptions {
  createContainerRoot?: (container: HTMLElement) => HistoryRoot;
}

export function createHistory(
  container: HTMLElement,
  options?: CreateHistoryOptions,
) {
  const root = (options?.createContainerRoot ?? createRoot)(container);
  let generation = 0;
  let pools: readonly PoolChoice[] | null = null;
  let queueSummaries: readonly PoolQueueSummaryView[] | undefined;
  let active = false;
  let canSeeCost = false;
  let session: AlertSession | undefined;
  let tab: AnalyticsTab = "overview";
  let initialPool: string | undefined;
  let initialPeriod: FleetPeriod | undefined;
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
    root.render(
      <AnalyticsDashboard
        session={session}
        key={generation}
        initialPool={initialPool}
        initialPeriod={initialPeriod}
        pools={pools}
        active={active}
        canSeeCost={canSeeCost}
        tab={tab}
        onSelectTab={selectTab}
        fleet={fleet}
        queueSummaries={queueSummaries}
      />,
    );
  }
  return {
    setPools(
      next: readonly PoolChoice[],
      usage: boolean,
      viewer?: AlertSession,
    ) {
      session = viewer;
      pools = next;
      canSeeCost = usage;
      container.hidden = false;
      render();
    },
    setTab(next: AnalyticsTab, poolId?: string, period?: FleetPeriod) {
      if (
        poolId &&
        (!active || poolId !== initialPool || period !== initialPeriod)
      ) {
        initialPool = poolId;
        initialPeriod = period;
        generation++;
      } else if (tab === next) return;
      tab = next;
      render();
    },
    setFleet(next: FleetResponse | null) {
      if (fleet === next) return;
      fleet = next;
      if (active) render();
    },
    setQueueSummaries(next: readonly PoolQueueSummaryView[] | undefined) {
      queueSummaries = next;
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
      session = undefined;
      fleet = null;
      tab = "overview";
      initialPool = initialPeriod = undefined;
      queueSummaries = undefined;
      container.hidden = true;
      root.render(null);
      queries.removeQueries({ queryKey: ["manager-history"] });
    },
  };
}

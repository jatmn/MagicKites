import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useId, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  analyticsDimensions, analyticsMetrics, type AnalyticsChoices, type AnalyticsDimension,
  type AnalyticsFilter, type AnalyticsFilters, type AnalyticsMetric, type AnalyticsResponse,
  type AnalyticsDashboardResponse, type AnalyticsSummary, type AnalyticsEvent,
} from "../../packages/metrics/analytics.ts";
import { analyticsCsv, analyticsDate, analyticsNumber } from "./analytics-model.ts";
import { analyticsEventHref } from "./dashboard-navigation.ts";
import { formatBucket } from "./history-model.ts";
import { queries, read } from "./queries.ts";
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
  utilization: "Runners", registration: "Registration", jobs: "Buildkite jobs", resources: "Resources",
  operations: "Operations", lifetime: "Container lifetime", cost: "Cost",
};
const costOnly = (metric: AnalyticsMetric) => analyticsMetrics[metric].type === "cost";
type PoolChoice = { id: string; name: string };
type AnalyticsView = "overview" | "containers" | "jobs" | "cost" | "detail";
type ChartPanel = { title: string; metrics: AnalyticsMetric[]; stack?: boolean };
const analyticsViews: Record<Exclude<AnalyticsView, "detail">, ChartPanel[]> = {
  overview: [
    { title: "CPU", metrics: ["cpuCores", "cpuPeak"] },
    { title: "Memory", metrics: ["ramBytes", "ramPeak"] },
    { title: "Runner state", metrics: ["running", "starting", "draining"], stack: true },
    { title: "Runner activity", metrics: ["busy", "idle", "paused"], stack: true },
  ],
  containers: [
    { title: "Observed running pods", metrics: ["activePods"], stack: true },
    { title: "Runner state", metrics: ["running", "starting", "draining"], stack: true },
    { title: "Runner activity", metrics: ["busy", "idle", "paused"], stack: true },
    { title: "Observed runner-hours", metrics: ["runnerHours"], stack: true },
    { title: "Completed container lifetime", metrics: ["lifetime"] },
  ],
  jobs: [
    { title: "Completed jobs", metrics: ["jobs"], stack: true },
    { title: "Job duration", metrics: ["duration"] },
    { title: "Queue wait", metrics: ["queueWait"] },
    { title: "Job success rate", metrics: ["successRate"] },
  ],
  cost: [
    { title: "Cost per period", metrics: ["cost"], stack: true },
    { title: "Cumulative measured cost", metrics: ["cumulativeCost"] },
    { title: "Idle and busy cost", metrics: ["idleCost", "busyCost"], stack: true },
  ],
};


const metricCoverage = {
  utilization: "Stored runner counts sample every five minutes. Busy and idle counts need readable Buildkite activity.",
  registration: "Time from the manager creating a runner record to its first verified Buildkite connection.",
  jobs: "From completed command jobs visible to Buildkite’s API for the managed agent. Unseen jobs and periods without reads can leave gaps.",
  resources: "From Bunny pod measurements. Missing pod observations can leave gaps.",
  lifetime: "Container time uses the span between first and last observed Bunny minutes. Runner-hours sum those pod times. The runner-state chart uses the manager’s lifecycle records.",
  operations: "Uses recorded operation outcomes. Pool-wide operations can lack a runner, region, or release.",
  cost: "Uses measured Bunny usage and the rate card. Idle cost is estimated from sampled time without a job. Build minutes are observed command-job run minutes.",
};

async function fetchAnalytics<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await read(path, signal);
  if (response.status === 422) throw new Error("Too many series. Filter by pool, runner, region, or release, or select a shorter range.");
  if (response.status === 400) throw new Error("Choose a valid date range within retained history, up to one year.");
  if (!response.ok) throw new Error("Analytics is unavailable right now.");
  return await response.json() as T;
}

function downloadCsv(reports: AnalyticsDashboardResponse["reports"]) {
  const parts = Object.entries(reports).map(([key, data]) => analyticsCsv(data, key as AnalyticsMetric, analyticsMetrics[key as AnalyticsMetric].unit));
  const csv = parts.map((part, index) => index === 0 ? part : part.slice(part.indexOf("\r\n") + 2)).join("");
  const file = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const href = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = href;
  const [single] = Object.keys(reports);
  link.download = Object.keys(reports).length === 1 ? `magickites-${single}.csv` : "magickites-analytics.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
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

function hasMeasurements(data: AnalyticsResponse | undefined) {
  return !!data && [...data.current, ...(data.previous?.series ?? [])]
    .some(({ points }) => points.some(({ value }) => value !== null));
}

function mergeChartReports(metrics: AnalyticsMetric[], reports: AnalyticsDashboardResponse["reports"], events: AnalyticsEvent[]) {
  const available = metrics.flatMap((metric) => reports[metric] ? [{ metric, data: reports[metric]! }] : []);
  const first = available[0]?.data;
  if (!first) return undefined;
  const lines = (previous: boolean) => available.flatMap(({ metric, data }) =>
    (previous ? data.previous?.series ?? [] : data.current).map((series) => metrics.length === 1 ? series : {
      ...series, id: `${metric}:${series.id}`, label: `${analyticsMetrics[metric].label} · ${series.label}`,
    }));
  return { ...first, current: lines(false), previous: first.previous && { ...first.previous, series: lines(true) }, events,
    rateCardMissing: available.some(({ data }) => data.rateCardMissing) };
}

function ReportChart({ data, title, unit, stack, link }: {
  data: AnalyticsResponse; title: string; unit: string; stack: boolean; link: string;
}) {
  const separate = data.previous && data.alignment === "native";
  const { previous } = data;
  return <Suspense fallback={<p role="status">Loading chart…</p>}>
    {separate && <p className="muted">Stored intervals use their original clock boundaries. The periods appear separately so different elapsed intervals are not overlaid.</p>}
    {separate && <p className="muted">Current period</p>}
    <AnalyticsChart data={separate ? { ...data, previous: null } : data} label={title} unit={unit} stacked={stack} link={link} />
    {separate && previous && <>
      <p className="muted">Previous period</p>
      <AnalyticsChart data={{ ...data, ...previous, current: previous.series, previous: null, events: [] }}
        label={`${title}, previous period`} unit={unit} stacked={stack} link={`${link}-previous`} />
    </>}
  </Suspense>;
}

function DashboardSummary({ summary, canSeeCost }: { summary: AnalyticsSummary | undefined; canSeeCost: boolean }) {
  if (!summary) return null;
  const show = (value: number | null, unit = "") => value === null ? "Unknown" : `${analyticsNumber.format(value)}${unit}`;
  const money = (value: number | null, incomplete: boolean) => value === null ? "Unknown"
    : `${formatMicrodollars(Math.round(value * 1e6))}${incomplete ? " · partial coverage" : ""}`;
  return <dl className="analytics-summary">
    <div><dt>Current containers</dt><dd>{show(summary.containers)}</dd></div>
    {canSeeCost && <>
      <div><dt>Today’s measured cost (UTC)</dt><dd>{money(summary.todayCost, summary.todayCostIncomplete)}</dd></div>
      <div><dt>Month-to-date measured cost</dt><dd>{money(summary.monthCost, summary.monthCostIncomplete)}</dd></div>
    </>}
    <div><dt>Average job time in range</dt><dd>{show(summary.averageJobSeconds, " s")}</dd></div>
  </dl>;
}

function ContainerTimes({ summary }: { summary: Pick<AnalyticsSummary, "containersList" | "moreContainers" | "lifetimeCounts" | "observedRunnerHours"> }) {
  const ended = summary.lifetimeCounts?.some((count) => count > 0);
  return <div className="analytics-lifetimes">
    <dl className="analytics-summary"><div><dt>Total observed runner-hours in range</dt>
      <dd>{summary.observedRunnerHours == null ? "Unknown" : analyticsNumber.format(summary.observedRunnerHours)}</dd></div></dl>
    <h3>Container lifetime distribution</h3>
    {ended ? <dl className="analytics-summary">
      {["Under 5 min", "5–30 min", "30 min–2 h", "2–12 h", "12 h or more"].map((label, index) => (
        <div key={label}><dt>{label}</dt><dd>{summary.lifetimeCounts![index]}</dd></div>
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
    queryFn: ({ signal }) => fetchAnalytics<AnalyticsSummary>(containerPath, signal),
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
  const reports = grid?.reports ?? (data ? { [selected]: data } : {});
  const hasData = Object.values(reports).some(hasMeasurements);
  const allowStack = shownView === "detail" ? !["queueWait", "registration", "lifetime", "duration", "successRate", "cpuPeak",
    "ramPeak", "perJob", "perBuildMinute", "cumulativeCost"].includes(selected) && group !== "fleet" : panels.some(({ stack }) => stack);
  const status = rangeError || (!ready ? !billing && range === "custom" ? "Choose a start and end." : "" : series.isError
    ? series.error.message : series.isPending ? "Loading analytics…" : hasData
      ? data ? `${definition.label} per ${formatBucket(data.width)} · gaps are missing data` : ""
      : "No measurements for these filters and dates.");
  const events = data?.events ?? grid?.events ?? [];
  const ratesMissing = Object.values(reports).some(({ rateCardMissing }) => rateCardMissing);
  const hasPrior = Object.values(reports).find(({ previous }) => previous)?.previous;
  return <div className="analytics-dashboard">
    <div className="filters analytics-filters">
      <label>View<select value={shownView} onChange={(event) => setView(event.target.value as AnalyticsView)}>
        {!billing && <><option value="overview">Overview</option><option value="containers">Containers</option><option value="jobs">Jobs</option></>}
        {canSeeCost && <option value="cost">Cost charts</option>}
        <option value="detail">Metric detail</option>
      </select></label>
      {shownView === "detail" && <label>Metric<select value={selected} onChange={(event) => setMetric(event.target.value as AnalyticsMetric)}>
        {Object.entries(metricGroups).map(([type, label]) => {
          if (billing ? type !== "cost" : type === "cost" && !canSeeCost) return null;
          return <optgroup key={type} label={label}>
            {Object.entries(analyticsMetrics).filter(([, metric]) => metric.type === type)
              .map(([id, metric]) => <option key={id} value={id}>{metric.label}</option>)}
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
      {hasData && !series.isError && <Button onClick={() => downloadCsv(reports)}>Download CSV</Button>}
    </div>
    <p className="muted" role="status">{status}</p>
    {choices.isError && <p className="muted">Some historical filters are unavailable. <Button onClick={() => void choices.refetch()}>Retry filters</Button></p>}
    {series.isError && <Button onClick={() => void series.refetch()}>Retry analytics</Button>}
    {ratesMissing && <p>{billing ? "Add a rate card to price measured usage." : <a href="#/usage">Add a rate card in Usage</a>}</p>}
    {hasPrior && <p className="muted">Previous period · {analyticsDate.format(hasPrior.from)} to {analyticsDate.format(hasPrior.to)}</p>}
    {!billing && ready && <DashboardSummary summary={summary.data} canSeeCost={canSeeCost} />}
    {ready && shownView === "detail" && <p className="muted">{selected === "providerCost"
      ? "Latest Bunny monthly cost per app in each bucket. These snapshots are separate from rate-card estimates and forecasts."
      : metricCoverage[definition.type]}</p>}
    {ready && shownView === "overview" && <p className="muted">Gaps indicate missing measurements.</p>}
    {ready && shownView === "jobs" && <p className="muted">{metricCoverage.jobs} Success rate excludes canceled jobs.</p>}
    {ready && shownView === "containers" && <p className="muted">{metricCoverage.lifetime}</p>}
    {ready && shownView === "cost" && <p className="muted">Cumulative measured cost adds priced intervals. Missing intervals are omitted and can make the total incomplete.</p>}
    {data && !series.isError && <>
      {(hasData || events.length > 0) && <ReportChart data={data} title={definition.label} unit={definition.unit} stack={stacked && allowStack} link={link} />}
      <RecentMeasurements data={data} />
    </>}
    {grid && !series.isError && <div className="analytics-grid">
      {panels.map(({ title, metrics, stack }, index) => {
        const panel = mergeChartReports(metrics, reports, index === 0 ? events : []);
        const hasPanel = hasMeasurements(panel);
        return <section className="analytics-panel" key={title} aria-label={title}>
          <h3>{title}</h3>
          {grid.seriesLimited.some((metric) => metrics.includes(metric)) && <p className="muted">Filter the scope or choose a shorter range to see this breakdown.</p>}
          {!hasPanel && <p className="muted">No measurements for this range.</p>}
          {panel && <p className="muted">{panel.source === "live" ? "Live fleet observations" : "Stored history"} · {formatBucket(panel.width)} bins</p>}
          {panel && (hasPanel || panel.events.length > 0) && <ReportChart data={panel} title={title}
            unit={analyticsMetrics[metrics[0]!].unit} stack={stacked && !!stack} link={link} />}
        </section>;
      })}
    </div>}
    {shownView === "containers" && containers.data && <ContainerTimes summary={containers.data} />}
    {shownView === "containers" && containers.isError && <p className="muted">Container lifetimes are unavailable. <Button onClick={() => void containers.refetch()}>Retry lifetimes</Button></p>}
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

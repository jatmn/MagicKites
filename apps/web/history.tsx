import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  analyticsDimensions, analyticsMetrics, type AnalyticsChoices, type AnalyticsDimension,
  type AnalyticsFilter, type AnalyticsFilters, type AnalyticsMetric, type AnalyticsResponse,
} from "../../packages/metrics/analytics.ts";
import { AnalyticsChart, analyticsDate, analyticsNumber } from "./analytics-chart.tsx";
import { analyticsCsv } from "./analytics-model.ts";
import { analyticsEventHref } from "./dashboard-navigation.ts";
import { formatBucket } from "./history-model.ts";
import { queries, read } from "./queries.ts";
import { Button } from "./ui/button.tsx";
import { CardTitle } from "./ui/card.tsx";

const ranges = {
  "1h": "Last hour", "5h": "Last 5 hours", "12h": "Last 12 hours", "24h": "Last 24 hours", "3d": "Last 3 days",
  "7d": "Last 7 days", "30d": "Last 30 days", "90d": "Last 90 days", "1y": "Last year", custom: "Custom range",
};
const filterKeys: AnalyticsFilter[] = ["pool", "runner", "region", "release"];
const metricGroups = {
  utilization: "Runners", registration: "Registration", jobs: "Buildkite jobs", resources: "Resources",
  operations: "Operations", cost: "Cost",
};
const costOnly = (metric: AnalyticsMetric) => analyticsMetrics[metric].type === "cost";
type PoolChoice = { id: string; name: string };

const metricCoverage = {
  utilization: "Runner counts are sampled every five minutes. Busy and idle counts need readable Buildkite activity.",
  registration: "Time from the manager creating a runner record to its first verified Buildkite connection.",
  jobs: "From completed command jobs visible to Buildkite’s API for the managed agent. Unseen jobs and periods without reads can leave gaps.",
  resources: "From Bunny pod measurements. Missing pod observations can leave gaps.",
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

function downloadCsv(data: AnalyticsResponse, metric: AnalyticsMetric) {
  const file = new Blob([analyticsCsv(data, metric, analyticsMetrics[metric].unit)], { type: "text/csv;charset=utf-8" });
  const href = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = href;
  link.download = `magickites-${metric}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

function EventLinks({ data }: { data: AnalyticsResponse }) {
  if (!data.events.length) return null;
  return <details className="analytics-detail">
    <summary>Activity markers ({data.events.length}{data.moreEvents ? "+" : ""})</summary>
    <ul>{data.events.map((event) => <li key={event.id}>
      <a href={analyticsEventHref(event)}>{analyticsDate.format(event.at)} · {event.poolId} · {event.kind}</a>
      {" "} {event.action}{event.outcome ? ` · ${event.outcome}` : ""}
    </li>)}</ul>
    {data.moreEvents && <p className="muted">Showing the newest markers. Choose a shorter date range to see earlier events.</p>}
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

/** History and monthly cost use the same authorized analytics and CSV contract. */
export function AnalyticsDashboard({ pools, active, billing, canSeeCost }: {
  pools: readonly PoolChoice[]; active: boolean; billing?: { from: number; to: number; pool: string }; canSeeCost: boolean;
}) {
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
  const selected = !canSeeCost && costOnly(metric) ? "runners" : metric;
  const definition = analyticsMetrics[selected];
  const interval = billing ?? (range === "custom" ? custom : undefined);
  const params = new URLSearchParams();
  if (interval) {
    params.set("from", String(interval.from));
    params.set("to", String(interval.to));
  } else params.set("range", range);
  if (compare) params.set("compare", "1");
  const ready = active && (billing ? billing.from < billing.to : range !== "custom" || custom !== undefined);
  const optionsPath = `/v1/analytics?${params}&options=1`;
  const choices = useQuery({
    queryKey: ["manager-history", optionsPath],
    queryFn: ({ signal }) => fetchAnalytics<AnalyticsChoices>(optionsPath, signal),
    enabled: ready,
    refetchInterval: 60_000,
  }, queries);
  params.set("metric", selected);
  params.set("group", group);
  for (const filter of filterKeys) {
    const value = filter === "pool" && billing ? billing.pool : filters[filter];
    if (value) params.set(filter, value);
  }
  const path = `/v1/analytics?${params}`;
  const series = useQuery({
    queryKey: ["manager-history", path],
    queryFn: ({ signal }) => fetchAnalytics<AnalyticsResponse>(path, signal),
    enabled: ready,
    refetchInterval: 60_000,
  }, queries);
  const data = series.data;
  const hasData = !!data && [...data.current, ...(data.previous?.series ?? [])]
    .some(({ points }) => points.some(({ value }) => value !== null));
  const allowStack = !["queueWait", "registration", "duration", "perJob", "perBuildMinute"].includes(selected) && group !== "fleet";
  const status = rangeError || (!ready ? !billing && range === "custom" ? "Choose a start and end." : "" : series.isError
    ? series.error.message : series.isPending ? "Loading analytics…" : hasData
      ? `${definition.label} per ${formatBucket(data!.width)} · gaps are missing data`
      : "No measurements for these filters and dates.");
  return <div className="analytics-dashboard">
    <div className="filters analytics-filters">
      <label>Metric<select value={selected} onChange={(event) => setMetric(event.target.value as AnalyticsMetric)}>
        {Object.entries(metricGroups).map(([type, label]) => {
          if (billing ? type !== "cost" : type === "cost" && !canSeeCost) return null;
          return <optgroup key={type} label={label}>
            {Object.entries(analyticsMetrics).filter(([, metric]) => metric.type === type)
              .map(([id, metric]) => <option key={id} value={id}>{metric.label}</option>)}
          </optgroup>;
        })}
      </select></label>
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
      {data && hasData && !series.isError && <Button onClick={() => downloadCsv(data, selected)}>Download CSV</Button>}
    </div>
    <p className="muted" role="status">{status}</p>
    {choices.isError && <p className="muted">Some historical filters are unavailable. <Button onClick={() => void choices.refetch()}>Retry filters</Button></p>}
    {series.isError && <Button onClick={() => void series.refetch()}>Retry analytics</Button>}
    {data?.rateCardMissing && <p>{billing ? "Set a rate card below to price measured usage." : <a href="#/usage">Set a rate card in Usage / Billing</a>}</p>}
    {compare && data?.previous && <p className="muted">Previous period · {analyticsDate.format(data.previous.from)} to {analyticsDate.format(data.previous.to)}</p>}
    {ready && <p className="muted">{selected === "providerCost"
      ? "Latest Bunny monthly cost per app in each bucket. These snapshots are separate from rate-card estimates and forecasts."
      : metricCoverage[definition.type]}</p>}
    {data && !series.isError && <>
      {(hasData || data.events.length > 0) && <AnalyticsChart key={path} data={data} label={definition.label} unit={definition.unit} stacked={stacked && allowStack} />}
      <EventLinks data={data} />
      <RecentMeasurements data={data} />
    </>}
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
    root.render(<><CardTitle>Analytics</CardTitle><AnalyticsDashboard key={generation} pools={pools} active={active} canSeeCost={canSeeCost} /></>);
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

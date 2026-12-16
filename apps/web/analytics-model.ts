import {
  analyticsMetrics,
  computeTrendDelta,
  isRunnerReportedMetric,
  type AnalyticsDashboardResponse,
  type AnalyticsDimension,
  type AnalyticsEvent,
  type AnalyticsFilters,
  type AnalyticsMetric,
  type AnalyticsResponse,
  type AnalyticsSummary,
  type TrendDelta,
  type TrendPolarity,
} from "../../packages/metrics/analytics.ts";

export {
  computeTrendDelta,
  isRunnerReportedMetric,
  type TrendDelta,
  type TrendPolarity,
};

export const analyticsDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
export const analyticsNumber = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 6,
});
const compactPercent = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 1,
});
const compactDelta = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 1,
});

/** Escape a CSV cell per RFC 4180 and neutralize spreadsheet formula prefixes (including after leading whitespace). */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const raw = String(value);
  // Prevent names supplied by operators or providers from becoming formulas.
  const safe = /^[\t\r\n]|^\s*[=+@]|^\s*-(?!\d+(?:\.\d+)?$)/.test(raw)
    ? `'${raw}`
    : raw;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function analyticsCsv(
  report: AnalyticsResponse,
  metric: AnalyticsMetric,
  unit: string,
): string {
  const results = [
    {
      period: "current",
      from: report.from,
      to: report.to,
      series: report.current,
    },
  ];
  if (report.previous) results.push({ period: "previous", ...report.previous });
  const rows = results.flatMap(({ period, from, to, series }) =>
    series.flatMap(({ id, label, points }) =>
      points.map(({ at, to: bound, sourceFrom, sourceTo, value, samples }) =>
        [
          period,
          id,
          label,
          new Date(Math.max(at, from)).toISOString(),
          new Date(bound ?? Math.min(at + report.width, to)).toISOString(),
          metric,
          unit,
          value,
          samples,
          sourceFrom === undefined ? null : new Date(sourceFrom).toISOString(),
          sourceTo === undefined ? null : new Date(sourceTo).toISOString(),
        ]
          .map(csvCell)
          .join(","),
      ),
    ),
  );
  return (
    [
      "period,group_id,group,bucket_start_utc,bucket_end_utc,metric,unit,value,samples,source_start_utc,source_end_utc",
      ...rows,
    ].join("\r\n") + "\r\n"
  );
}

export function formatDurationSeconds(
  seconds: number | null | undefined,
): string {
  if (seconds == null || !Number.isFinite(seconds)) return "—";
  if (seconds < 60) return `${compactDelta.format(seconds)} s`;
  if (seconds < 3600) {
    const mins = Math.floor(seconds / 60);
    const secs = Math.round(seconds % 60);
    return secs === 60
      ? `${mins + 1} min`
      : secs === 0
        ? `${mins} min`
        : `${mins} min ${secs} s`;
  }
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.round((seconds % 3600) / 60);
  return mins === 60
    ? `${hrs + 1} h`
    : mins === 0
      ? `${hrs} h`
      : `${hrs} h ${mins} min`;
}

export function formatDurationPair(
  p50: number | null | undefined,
  p95: number | null | undefined,
): string | null {
  const first =
    p50 != null && Number.isFinite(p50) ? formatDurationSeconds(p50) : null;
  const second =
    p95 != null && Number.isFinite(p95) ? formatDurationSeconds(p95) : null;
  if (first === null && second === null) return null;
  return `${first ?? "—"} / ${second ?? "—"}`;
}

export function formatPercent(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${compactPercent.format(value)}%`;
}

export function formatTrendDelta(delta: TrendDelta, unit?: string): string {
  if (delta.direction === "flat") return "0%";
  const sign = delta.absolute > 0 ? "+" : "";
  if (delta.percent !== null)
    return `${sign}${compactDelta.format(delta.percent)}%`;
  const suffix = unit ? ` ${unit}` : "";
  return `${sign}${compactDelta.format(delta.absolute)}${suffix}`;
}

export function hasMeasurements(data: AnalyticsResponse | undefined): boolean {
  return (
    !!data &&
    [...data.current, ...(data.previous?.series ?? [])].some(({ points }) =>
      points.some(({ value }) => value !== null),
    )
  );
}

/** Pick the first panel with renderable measurements for event markers, falling back to the first defined panel or 0. */
export function selectEventPanelIndex(
  panels: readonly (AnalyticsResponse | undefined)[],
): number {
  const firstWithData = panels.findIndex(hasMeasurements);
  if (firstWithData >= 0) return firstWithData;
  const firstDefined = panels.findIndex((panel) => panel !== undefined);
  return firstDefined >= 0 ? firstDefined : 0;
}

/**
 * Merge multiple metric reports into one chart panel. In live 10s mode,
 * cpuCores/cpuPeak and ramBytes/ramPeak carry identical instantaneous samples,
 * so drop the redundant peak line when paired with its average.
 */
export function mergeChartReports(
  metrics: readonly AnalyticsMetric[],
  reports: AnalyticsDashboardResponse["reports"],
  events: AnalyticsEvent[],
): AnalyticsResponse | undefined {
  let available = metrics.flatMap((metric) =>
    reports[metric] ? [{ metric, data: reports[metric]! }] : [],
  );
  const first = available[0]?.data;
  if (!first) return undefined;
  if (first.source === "live") {
    const hasCpuAvg = available.some(({ metric }) => metric === "cpuCores");
    const hasRamAvg = available.some(({ metric }) => metric === "ramBytes");
    available = available.filter(
      ({ metric }) =>
        !(hasCpuAvg && metric === "cpuPeak") &&
        !(hasRamAvg && metric === "ramPeak"),
    );
  }
  const single = available.length === 1;
  const lines = (previous: boolean) =>
    available.flatMap(({ metric, data }) =>
      (previous ? (data.previous?.series ?? []) : data.current).map((series) =>
        single
          ? series
          : {
              ...series,
              id: `${metric}:${series.id}`,
              label: `${analyticsMetrics[metric].label} · ${series.label}`,
            },
      ),
    );
  return {
    ...first,
    current: lines(false),
    previous: first.previous && { ...first.previous, series: lines(true) },
    events,
    rateCardMissing: available.some(({ data }) => data.rateCardMissing),
  };
}

export function analyticsJsonReport(input: {
  exportedAt?: string;
  view: string;
  group: AnalyticsDimension;
  range: string;
  filters: AnalyticsFilters;
  summary?: AnalyticsSummary;
  events: readonly AnalyticsEvent[];
  reports: AnalyticsDashboardResponse["reports"];
}): string {
  const reports: Record<string, unknown> = {};
  for (const [key, data] of Object.entries(input.reports)) {
    if (!data) continue;
    const metric = key as AnalyticsMetric;
    const def = analyticsMetrics[metric];
    reports[metric] = {
      label: def.label,
      unit: def.unit,
      type: def.type,
      runnerReported: isRunnerReportedMetric(metric),
      ...data,
    };
  }
  return (
    JSON.stringify(
      {
        exportedAt: input.exportedAt ?? new Date().toISOString(),
        view: input.view,
        group: input.group,
        range: input.range,
        filters: input.filters,
        ...(input.summary ? { summary: input.summary } : {}),
        events: input.events,
        reports,
      },
      null,
      2,
    ) + "\n"
  );
}

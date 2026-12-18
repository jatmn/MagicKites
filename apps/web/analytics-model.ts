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
  type AnalyticsSeries,
  type AnalyticsSummary,
  type TrendDelta,
  type TrendPolarity,
} from "../../packages/metrics/analytics.ts";
import { canonicalRunnerSize } from "../../packages/control/store/runner-resources.ts";
import { oneDecimal } from "./format.ts";

export {
  computeTrendDelta,
  isRunnerReportedMetric,
  type TrendDelta,
  type TrendPolarity,
};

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

export function formatTrendDelta(delta: TrendDelta, unit?: string): string {
  if (delta.direction === "flat") return "0%";
  const sign = delta.absolute > 0 ? "+" : "";
  if (delta.percent !== null)
    return `${sign}${oneDecimal.format(delta.percent)}%`;
  const suffix = unit ? ` ${unit}` : "";
  return `${sign}${oneDecimal.format(delta.absolute)}${suffix}`;
}

export function hasMeasurements(data: AnalyticsResponse | undefined): boolean {
  return (
    !!data &&
    [...data.current, ...(data.previous?.series ?? [])].some(({ points }) =>
      points.some(({ value }) => value !== null),
    )
  );
}

/** The sum of every measured point in the current period, or null without measurements. */
export function sumReportPoints(
  report: AnalyticsResponse | undefined,
): number | null {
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

/** The measured total in the current period, and whether any bucket in it had no reading. */
export function sumMeasuredPoints(report: AnalyticsResponse | undefined): {
  total: number | null;
  partial: boolean;
} {
  const total = sumReportPoints(report);
  const partial =
    total !== null &&
    !!report?.current.some((series) =>
      series.points.some((point) => point.value === null),
    );
  return { total, partial };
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

function mergeSizeSeries(lines: readonly AnalyticsSeries[]): AnalyticsSeries[] {
  const merged = new Map<string, AnalyticsSeries>();
  for (const line of lines) {
    const size = canonicalRunnerSize(line.label);
    const existing = merged.get(size.key);
    if (!existing) {
      merged.set(size.key, {
        ...line,
        id: size.key,
        label: size.label,
        points: line.points.map((point) => ({ ...point })),
      });
      continue;
    }
    const byAt = new Map(existing.points.map((point) => [point.at, point]));
    for (const point of line.points) {
      const target = byAt.get(point.at);
      if (!target) {
        const copy = { ...point };
        existing.points.push(copy);
        byAt.set(copy.at, copy);
        continue;
      }
      target.samples += point.samples;
      if (point.value !== null)
        target.value = (target.value ?? 0) + point.value;
    }
    existing.points.sort((a, b) => a.at - b.at);
  }
  return [...merged.values()];
}

/**
 * Merge runner-count series whose size labels spell the same spec differently
 * (such as "1 vCPU / 1 GiB" and "1 core / 1 GB"), keyed by the canonical size
 * and labelled with its canonical label. Counts in the same bucket add up.
 */
export function mergeRunnerSizeSeries(
  report: AnalyticsResponse,
): AnalyticsResponse {
  return {
    ...report,
    current: mergeSizeSeries(report.current),
    previous: report.previous && {
      ...report.previous,
      series: mergeSizeSeries(report.previous.series),
    },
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

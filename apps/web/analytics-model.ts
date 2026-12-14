import type { AnalyticsMetric, AnalyticsResponse } from "../../packages/metrics/analytics.ts";

export const analyticsDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
export const analyticsNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 });

function csvField(value: string | number | null) {
  if (typeof value !== "string") return value ?? "";
  // Prevent names supplied by operators or providers from becoming formulas.
  const safe = /^[\t\r\n]|^\s*[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function analyticsCsv(report: AnalyticsResponse, metric: AnalyticsMetric, unit: string): string {
  const results = [{ period: "current", from: report.from, to: report.to, series: report.current }];
  if (report.previous) results.push({ period: "previous", ...report.previous });
  const rows = results.flatMap(({ period, from, to, series }) => series.flatMap(({ id, label, points }) =>
    points.map(({ at, to: bound, sourceFrom, sourceTo, value, samples }) => [
      period, id, label, new Date(Math.max(at, from)).toISOString(), new Date(bound ?? Math.min(at + report.width, to)).toISOString(),
      metric, unit, value, samples, sourceFrom === undefined ? null : new Date(sourceFrom).toISOString(),
      sourceTo === undefined ? null : new Date(sourceTo).toISOString(),
    ].map(csvField).join(","))));
  return ["period,group_id,group,bucket_start_utc,bucket_end_utc,metric,unit,value,samples,source_start_utc,source_end_utc", ...rows].join("\r\n") + "\r\n";
}

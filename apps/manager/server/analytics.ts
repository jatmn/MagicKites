import { analyticsDimensions, analyticsMetrics, type AnalyticsFilter, type AnalyticsMetric, type AnalyticsResponse, type AnalyticsSeries } from "../../../packages/metrics/analytics.ts";
import { bucketStart, isTimestamp, selectMetricsRange, type MetricsRangeRequest } from "../../../packages/metrics/ranges.ts";
import { analyticsEventLimit, readAnalyticsEvents } from "../../../packages/control/store/analytics-events.ts";
import { readAnalyticsChoices, readAnalyticsValues, TooManyAnalyticsSeries } from "../../../packages/control/store/analytics.ts";
import type { AnalyticsSelection } from "../../../packages/control/store/analytics-scope.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import type { GrantSummary } from "../auth/grants.ts";

const day = 86_400_000;
const maxRange = 366 * day;
const presets = new Set(["1h", "5h", "12h", "24h", "3d", "7d", "30d", "90d", "1y"]);
const dimensions = Object.keys(analyticsDimensions).filter((key): key is AnalyticsFilter => key !== "fleet");
const safeId = /^[^\x00-\x1f\x7f]{1,256}$/;

function reply(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

export async function readAnalytics(store: BatchRunner, grant: GrantSummary, params: URLSearchParams, now: number): Promise<Response> {
  const selection: AnalyticsSelection = { pools: grant.pools, group: "fleet", filters: {} };
  for (const dimension of dimensions) {
    const value = params.get(dimension);
    if (value !== null) {
      if (!safeId.test(value)) return reply({ error: "invalid-filter" }, 400);
      selection.filters[dimension] = value;
    }
  }
  if (selection.filters.pool && grant.pools !== "*" && !grant.pools.includes(selection.filters.pool)) {
    return reply({ error: "not-found" }, 404);
  }
  if (params.has("event")) {
    const id = params.get("event")!;
    const at = Number(params.get("at"));
    if (!params.has("at") || !safeId.test(id) || !isTimestamp(at) || at < 0 || at > now) return reply({ error: "invalid-event" }, 400);
    const [event] = await readAnalyticsEvents(store, selection, at, at + 1, id);
    return event ? reply({ event }) : reply({ error: "not-found" }, 404);
  }
  const group = params.get("group") ?? "fleet";
  if (!Object.hasOwn(analyticsDimensions, group)) return reply({ error: "invalid-group" }, 400);
  selection.group = group as AnalyticsSelection["group"];
  const metric = params.get("metric") ?? "runners";
  if (!Object.hasOwn(analyticsMetrics, metric)) return reply({ error: "invalid-metric" }, 400);
  if (analyticsMetrics[metric as AnalyticsMetric].type === "cost" &&
    !grant.capabilities.installation.includes("view-usage") && !grant.capabilities.pool.includes("view-usage")) {
    return reply({ error: "not-found" }, 404);
  }
  let request: MetricsRangeRequest;
  const preset = params.get("range") ?? (params.has("from") ? "custom" : "24h");
  if (presets.has(preset)) request = { preset: preset as Exclude<MetricsRangeRequest, { from: number } | { timeZone: string }>["preset"], now };
  else if (preset === "custom" && params.has("from") && params.has("to")) {
    const from = Number(params.get("from"));
    const to = Number(params.get("to"));
    if (from < 0 || to - from > maxRange) return reply({ error: "invalid-range" }, 400);
    request = { from, to, now };
  } else return reply({ error: "invalid-range" }, 400);

  let interval;
  try {
    interval = selectMetricsRange(request);
  } catch {
    return reply({ error: "invalid-range" }, 400);
  }
  // Runner sampling/usage are no finer than five minutes; hourly-priced
  // usage can never fill a bucket narrower than an hour.
  const definition = analyticsMetrics[metric as AnalyticsMetric];
  const width = Math.max(interval.bucketMilliseconds, definition.type === "cost" ? 3_600_000
    : definition.type === "utilization" || definition.type === "jobs" ? 300_000 : 60_000);
  const range = { ...interval, bucketMilliseconds: width, now };
  const compare = params.get("compare") === "1";
  const prior = { ...range, from: Math.max(0, 2 * range.from - range.to), to: range.from };
  const options = { ...selection, filters: {} };
  const choices = await readAnalyticsChoices(store, options, compare ? prior.from : range.from, range.to);
  if (params.get("options") === "1") return reply(choices);
  const labels = new Map((selection.group === "fleet" ? [{ id: "*", label: "Visible fleet" }] : choices[selection.group])
    .map(({ id, label }) => [id, label]));
  try {
    const [current, previous, events, rates] = await Promise.all([
      readAnalyticsValues(store, selection, range, metric as AnalyticsMetric),
      compare ? readAnalyticsValues(store, selection, prior, metric as AnalyticsMetric) : null,
      readAnalyticsEvents(store, selection, range.from, range.to),
      definition.type === "cost" && definition.field !== "providerCost" ? store.runBatch([{
        sql: "SELECT 1 AS rated FROM rate_cards WHERE effective_from < $to LIMIT 1", args: { $to: range.to },
      }]) : null,
    ]);
    const mapSeries = (values: typeof current, from: number, to: number): AnalyticsSeries[] => {
      const points = new Map<string, Map<number, typeof current[number]>>();
      for (const value of values) {
        if (!points.has(value.id)) points.set(value.id, new Map());
        points.get(value.id)!.set(value.at, value);
      }
      return [...points].sort(([a], [b]) => (labels.get(a) ?? a).localeCompare(labels.get(b) ?? b) || a.localeCompare(b))
        .map(([id, measurements]) => {
          const buckets: AnalyticsSeries["points"] = [];
          for (let at = bucketStart(from, width); at < to; at += width) {
            const point = measurements.get(at);
            buckets.push({ at, value: point?.value ?? null, samples: point?.samples ?? 0 });
          }
          return { id, label: labels.get(id) ?? id, points: buckets };
        });
    };
    const result: AnalyticsResponse = {
      from: range.from, to: range.to, width, current: mapSeries(current, range.from, range.to),
      previous: previous === null ? null : { from: prior.from, to: prior.to, series: mapSeries(previous, prior.from, prior.to) },
      events: events.slice(0, analyticsEventLimit), moreEvents: events.length > analyticsEventLimit,
      rateCardMissing: rates !== null && rates[0]!.length === 0,
    };
    return reply(result);
  } catch (error) {
    if (error instanceof TooManyAnalyticsSeries) return reply({ error: "too-many-series" }, 422);
    throw error;
  }
}

import type { AnalyticsLive } from "./analytics-live.ts";
import { readAnalytics } from "./analytics.ts";
import type { AuthenticatedPrincipal } from "../auth/github.ts";
import type { GitHubGrants } from "../auth/grants.ts";
import { metricDefinitions, rollupMinuteSeries, type MetricScope } from "../../../packages/metrics/rollup.ts";
import { planMetricsReads, selectMetricsRange, type MetricsRangeRequest } from "../../../packages/metrics/ranges.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import { readBuckets, readPodMinutes, type BucketRow, type StoredMetric } from "../../../packages/control/store/metrics.ts";

export interface MetricsRoutesOptions {
  readPrincipal(request: Request): Promise<AuthenticatedPrincipal | null>;
  grants: GitHubGrants;
  store: BatchRunner;
  now?: () => number;
  live?: AnalyticsLive;
}

const stored: StoredMetric[] = ["cpuCores", "ramBytes", "ephemeralStorageBytes", "outboundBytes"];
const rolling = new Set(["1m", "5m", "10m", "30m", "1h", "5h", "8h", "12h", "24h", "3d", "5d", "7d", "30d", "90d", "1y"]);
const calendar = new Set(["today", "this-week", "this-month", "this-year"]);

export interface SeriesPoint {
  bucketStart: number;
  average: number | null;
  peak: number | null;
  total: number | null;
  expectedMinutes: number;
  completeMinutes: number;
}

function reply(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

/** Combine stored tier rows into display buckets: averages weighted by complete minutes, the highest peak, summed totals. */
function combine(rows: readonly BucketRow[], width: number, from: number, to: number, sumScopes: boolean): SeriesPoint[] {
  const byBucket = new Map<number, BucketRow[]>();
  for (const row of rows) {
    const start = Math.floor(row.bucketStart / width) * width;
    let list = byBucket.get(start);
    if (!list) {
      list = [];
      byBucket.set(start, list);
    }
    list.push(row);
  }
  const points: SeriesPoint[] = [];
  for (let start = Math.floor(from / width) * width; start < to; start += width) {
    const members = byBucket.get(start) ?? [];
    if (!members.length) {
      // Missing history stays a gap, never zero.
      points.push({ bucketStart: start, average: null, peak: null, total: null, expectedMinutes: 0, completeMinutes: 0 });
      continue;
    }
    if (sumScopes) {
      // Several pools for one caller: sum their values per stored bucket. Stored
      // rows don't say which minutes each pool measured, so the sum is known
      // only when every pool measured every expected minute; otherwise it stays
      // unknown. Peaks can't be summed across pools, so they stay unknown.
      const perBucket = new Map<number, BucketRow[]>();
      for (const row of members) {
        let list = perBucket.get(row.bucketStart);
        if (!list) {
          list = [];
          perBucket.set(row.bucketStart, list);
        }
        list.push(row);
      }
      const sums = [...perBucket.values()].map((group) => {
        const full = group.every(({ average, completeMinutes, expectedMinutes }) => average !== null && completeMinutes === expectedMinutes);
        const expected = Math.max(...group.map(({ expectedMinutes }) => expectedMinutes));
        return {
          average: full ? group.reduce((sum, { average }) => sum + average!, 0) : null,
          total: full && group.every(({ total }) => total !== null) ? group.reduce((sum, { total }) => sum + total!, 0) : null,
          complete: full ? expected : 0,
          expected,
        };
      });
      const weighted = sums.filter(({ average, complete }) => average !== null && complete > 0);
      const weight = weighted.reduce((sum, { complete }) => sum + complete, 0);
      points.push({
        bucketStart: start,
        average: weight ? weighted.reduce((sum, { average, complete }) => sum + average! * complete, 0) / weight : null,
        peak: null,
        total: sums.every(({ total }) => total !== null) ? sums.reduce((sum, { total }) => sum + total!, 0) : null,
        expectedMinutes: sums.reduce((sum, { expected }) => sum + expected, 0),
        completeMinutes: sums.reduce((sum, { complete }) => sum + complete, 0),
      });
      continue;
    }
    const weighted = members.filter(({ average, completeMinutes }) => average !== null && completeMinutes > 0);
    const weight = weighted.reduce((sum, { completeMinutes }) => sum + completeMinutes, 0);
    const peaks = members.flatMap(({ peak }) => peak === null ? [] : [peak]);
    points.push({
      bucketStart: start,
      average: weight ? weighted.reduce((sum, row) => sum + row.average! * row.completeMinutes, 0) / weight : null,
      peak: peaks.length ? Math.max(...peaks) : null,
      total: members.every(({ total }) => total !== null) ? members.reduce((sum, { total }) => sum + total!, 0) : null,
      expectedMinutes: members.reduce((sum, { expectedMinutes }) => sum + expectedMinutes, 0),
      completeMinutes: members.reduce((sum, { completeMinutes }) => sum + completeMinutes, 0),
    });
  }
  return points;
}

/**
 * Join the points of consecutive read spans. Spans meet inside a display
 * bucket at calendar and custom boundaries, so the same bucket can come from
 * two spans: merge them, keeping a gap only where no span measured anything.
 */
function mergeSpans(points: readonly SeriesPoint[], width: number, from: number, to: number): SeriesPoint[] {
  const byStart = new Map<number, SeriesPoint[]>();
  for (const point of points) {
    if (point.bucketStart + width <= from || point.bucketStart >= to) continue;
    let list = byStart.get(point.bucketStart);
    if (!list) {
      list = [];
      byStart.set(point.bucketStart, list);
    }
    list.push(point);
  }
  return [...byStart].sort(([a], [b]) => a - b).map(([bucketStart, members]) => {
    if (members.length === 1) return members[0]!;
    const weighted = members.filter(({ average, completeMinutes }) => average !== null && completeMinutes > 0);
    const weight = weighted.reduce((sum, { completeMinutes }) => sum + completeMinutes, 0);
    const peaks = members.flatMap(({ peak }) => peak === null ? [] : [peak]);
    const covered = members.filter(({ expectedMinutes }) => expectedMinutes > 0);
    return {
      bucketStart,
      average: weight ? weighted.reduce((sum, point) => sum + point.average! * point.completeMinutes, 0) / weight : null,
      peak: peaks.length ? Math.max(...peaks) : null,
      total: covered.length && covered.every(({ total }) => total !== null) ? covered.reduce((sum, { total }) => sum + total!, 0) : null,
      expectedMinutes: members.reduce((sum, { expectedMinutes }) => sum + expectedMinutes, 0),
      completeMinutes: members.reduce((sum, { completeMinutes }) => sum + completeMinutes, 0),
    };
  });
}

/**
 * `GET /v1/metrics`: one metric's history at fleet, pool or pod scope over a
 * preset or custom range. The range picks the display bucket. Recent spans
 * roll up stored minutes; older spans read the coarser tiers. Pools outside
 * the caller's grant are left out before anything is aggregated.
 */
export function createMetricsRoutes(options: MetricsRoutesOptions) {
  const now = options.now ?? Date.now;
  return async function handle(request: Request): Promise<Response> {
    if (request.method !== "GET") return reply({ error: "method-not-allowed" }, 405);
    try {
      const user = await options.readPrincipal(request);
      if (!user) return reply({ error: "authentication-required" }, 401);
      const grant = options.grants.summarize(user.githubUserId);
      if (!grant) return reply({ error: "authentication-required" }, 401);
      const url = new URL(request.url);
      const params = url.searchParams;
      if (url.pathname === "/v1/analytics") return await readAnalytics(options.store, grant, params, now(), options.live);
      const metric = params.get("metric") as StoredMetric;
      if (!stored.includes(metric)) return reply({ error: "invalid-field", field: "metric" }, 400);
      const scopeKind = params.get("scope") ?? "fleet";
      const scopeId = params.get("id") ?? "";
      const time = now();

      let rangeRequest: MetricsRangeRequest;
      const preset = params.get("preset");
      if (preset && rolling.has(preset)) rangeRequest = { preset: preset as never, now: time };
      else if (preset && calendar.has(preset)) rangeRequest = { preset: preset as never, timeZone: params.get("timeZone") ?? "UTC", now: time };
      else if (!preset && params.has("from") && params.has("to")) {
        rangeRequest = { from: Number(params.get("from")), to: Number(params.get("to")), now: time };
      } else return reply({ error: "invalid-field", field: "preset" }, 400);
      let range;
      try {
        range = selectMetricsRange(rangeRequest);
      } catch {
        return reply({ error: "invalid-field", field: "range" }, 400);
      }

      // Resolve the scope to the pools it may read.
      const allPools = grant.pools === "*";
      let poolIds: "*" | string[] = allPools ? "*" : [...grant.pools];
      let scope: MetricScope = { kind: "fleet" };
      if (scopeKind === "pool") {
        if (!options.grants.allows(user.githubUserId, "view-status", { kind: "pool", poolId: scopeId })) {
          return reply({ error: "not-found" }, 404);
        }
        poolIds = [scopeId];
        scope = { kind: "pool", poolId: scopeId };
      } else if (scopeKind === "pod") {
        // A pod's pool comes from the store, and must be in the grant.
        const [podRows] = await options.store.runBatch([{
          sql: `SELECT runners.pool_id AS poolId FROM pods JOIN runners ON runners.runner_id = pods.runner_id
            WHERE pods.pod_id = $podId
              AND ($all = 1 OR runners.pool_id IN (SELECT value FROM json_each($poolIds)))
            LIMIT 1`,
          args: { $podId: scopeId, $all: poolIds === "*" ? 1 : 0, $poolIds: JSON.stringify(poolIds === "*" ? [] : poolIds) },
        }]);
        const pod = podRows![0];
        if (!pod) return reply({ error: "not-found" }, 404);
        poolIds = [String(pod.poolId)];
        scope = { kind: "pod", podId: scopeId };
      } else if (scopeKind !== "fleet") {
        return reply({ error: "invalid-field", field: "scope" }, 400);
      }

      const spanResults = await Promise.all(planMetricsReads(range, time).map(async (span): Promise<SeriesPoint[]> => {
        if (span.readTier === null) {
          return combine([], range.bucketMilliseconds, span.from, span.to, false);
        }
        if (span.readTier === "minute" || span.readTier === "live") {
          const { pods, rows } = await readPodMinutes(options.store, { poolIds, metric, from: span.from, to: span.to });
          const { points: rolled } = rollupMinuteSeries({
            metric, scope, allowedPoolIds: new Set(pods.map(({ poolId }) => poolId)), pods,
            samples: rows.map((row) => ({ ...row, source: "bunny-minute" as const })),
            from: span.from, to: span.to, now: time, bucketMilliseconds: range.bucketMilliseconds,
          });
          return rolled.map((point) => ({
            bucketStart: point.bucketStart, average: point.average, peak: point.peak, total: point.total,
            expectedMinutes: point.expectedMinutes, completeMinutes: point.completeMinutes,
          }));
        }
        const restrictedFleet = scope.kind === "fleet" && !allPools;
        // A caller with one pool sees that pool's rows as they are; only several pools are summed.
        const summed = restrictedFleet && (poolIds as string[]).length > 1;
        const rows = await readBuckets(options.store, {
          tier: span.readTier,
          scopeKind: restrictedFleet ? "pool" : scope.kind,
          scopeIds: restrictedFleet ? poolIds as string[] : [scope.kind === "pool" ? scope.poolId : scope.kind === "pod" ? scope.podId : "*"],
          metric, from: span.from, to: span.to,
        });
        return combine(rows, range.bucketMilliseconds, span.from, span.to, summed);
      }));
      const points = spanResults.flat();
      return reply({
        metric, unit: metricDefinitions[metric].unit, scope: { kind: scope.kind, id: scopeKind === "fleet" ? null : scopeId },
        from: range.from, to: range.to, bucketMilliseconds: range.bucketMilliseconds,
        // A memory bucket's stored total is block-minutes for the usage estimate, not a chart value.
        points: mergeSpans(points, range.bucketMilliseconds, range.from, range.to)
          .map((point) => metric === "ramBytes" ? { ...point, total: null } : point),
      });
    } catch {
      return reply({ error: "metrics-unavailable" }, 503);
    }
  };
}

import type { AnalyticsLive } from "./analytics-live.ts";
import { readAnalytics } from "./analytics.ts";
import type { AuthenticatedPrincipal } from "../auth/github.ts";
import type { GitHubGrants } from "../auth/grants.ts";
import { metricDefinitions, rollupMinuteSeries, type MetricScope, type PodHistory, type PodMinute } from "../../../packages/metrics/rollup.ts";
import { planMetricsReads, selectMetricsRange, type MetricsRangeRequest } from "../../../packages/metrics/ranges.ts";
import type { BatchRow, BatchRunner, BatchStatement } from "../../../packages/control/store/batch.ts";
import { confirmAfterMs, type BucketRow, type BucketTier, type StoredMetric } from "../../../packages/control/store/metrics.ts";

export interface MetricsRoutesOptions {
  readPrincipal(request: Request): Promise<AuthenticatedPrincipal | null>;
  grants: GitHubGrants;
  store: BatchRunner;
  now?: () => number;
  live?: AnalyticsLive;
}

const minuteMs = 60_000;
const stored = new Set<string>(["cpuCores", "ramBytes", "ephemeralStorageBytes", "outboundBytes"]);
const rolling = new Set(["1m", "5m", "10m", "30m", "1h", "5h", "8h", "12h", "24h", "3d", "5d", "7d", "30d", "90d", "1y"]);
const calendar = new Set(["today", "this-week", "this-month", "this-year"]);

const unconfirmedPodExpr = `(runners.state IN ('starting', 'ready', 'draining') AND coalesce((
  SELECT position FROM metric_watermarks WHERE name = 'collected:' || pods.app_id), 0) <= pods.last_seen_at + $confirm)`;
const readPodsSql = `SELECT pods.pod_id AS podId, runners.pool_id AS poolId, pods.region, pods.first_seen_at AS firstSeenAt,
    pods.last_seen_at AS lastSeenAt, ${unconfirmedPodExpr} AS unconfirmed,
    (SELECT agent_name FROM pod_registrations WHERE pod_registrations.pod_id = pods.pod_id
      ORDER BY last_seen_at DESC LIMIT 1) AS workerName
  FROM pods JOIN runners ON runners.runner_id = pods.runner_id
  WHERE (pods.last_seen_at >= $from - 60000 OR ${unconfirmedPodExpr}) AND pods.first_seen_at < $to
    AND ($all = 1 OR runners.pool_id IN (SELECT value FROM json_each($poolIds)))`;
const readPodMinutesSql = `SELECT pod_id AS podId, pool_id AS poolId, metric, minute_start AS minuteStart, value, partial,
    fetched_at AS fetchedAt
  FROM pod_minutes WHERE metric = $metric AND minute_start >= $from - 60000 AND minute_start < $to
    AND ($all = 1 OR pool_id IN (SELECT value FROM json_each($poolIds)))`;
const readBucketsSql = `SELECT tier, scope_kind AS scopeKind, scope_id AS scopeId, metric, bucket_start AS bucketStart, average, peak,
    total, expected_minutes AS expectedMinutes, complete_minutes AS completeMinutes, fetched_at AS fetchedAt
  FROM metric_buckets
  WHERE tier = $tier AND scope_kind = $kind AND scope_id IN (SELECT value FROM json_each($ids)) AND metric = $metric
    AND bucket_start >= $from AND bucket_start < $to
  ORDER BY bucket_start, scope_id`;

function parsePodLifetimes(rows: readonly BatchRow[], to: number): PodHistory[] {
  const ceilTo = Math.ceil(to / minuteMs) * minuteMs;
  return rows.map((pod) => ({
    podId: String(pod.podId),
    poolId: String(pod.poolId),
    region: String(pod.region),
    workerName: typeof pod.workerName === "string" ? pod.workerName : null,
    activeFrom: Math.floor(Number(pod.firstSeenAt) / minuteMs) * minuteMs,
    activeUntil: Math.max(
      Math.floor(Number(pod.lastSeenAt) / minuteMs) * minuteMs + minuteMs,
      Number(pod.unconfirmed) === 1 ? ceilTo : 0,
    ),
  }));
}

function parsePodMinutes(rows: readonly BatchRow[]): PodMinute[] {
  return rows.map((row) => ({
    podId: String(row.podId),
    metric: row.metric as StoredMetric,
    minuteStart: Number(row.minuteStart),
    value: row.value === null ? null : Number(row.value),
    partial: Number(row.partial) === 1,
    fetchedAt: Number(row.fetchedAt),
    source: "bunny-minute",
  }));
}

function parseBucketRows(rows: readonly BatchRow[]): BucketRow[] {
  return rows.map((row) => ({
    tier: row.tier as BucketTier,
    scopeKind: row.scopeKind as BucketRow["scopeKind"],
    scopeId: String(row.scopeId),
    metric: row.metric as StoredMetric,
    bucketStart: Number(row.bucketStart),
    average: row.average === null ? null : Number(row.average),
    peak: row.peak === null ? null : Number(row.peak),
    total: row.total === null ? null : Number(row.total),
    expectedMinutes: Number(row.expectedMinutes),
    completeMinutes: Number(row.completeMinutes),
    fetchedAt: Number(row.fetchedAt),
  }));
}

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
    const members = byBucket.get(start);
    if (!members || !members.length) {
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
      let weight = 0;
      let weightedSum = 0;
      let totalSum = 0;
      let allTotals = true;
      let expectedMinutes = 0;
      let completeMinutes = 0;
      for (const group of perBucket.values()) {
        let full = true;
        let groupAllTotals = true;
        let groupAvgSum = 0;
        let groupTotalSum = 0;
        let expected = group[0]!.expectedMinutes;
        for (const row of group) {
          if (row.expectedMinutes > expected) expected = row.expectedMinutes;
          if (row.average === null || row.completeMinutes !== row.expectedMinutes) full = false;
          else if (full) groupAvgSum += row.average;
          if (row.total === null) groupAllTotals = false;
          else if (full && groupAllTotals) groupTotalSum += row.total;
        }
        const complete = full ? expected : 0;
        if (full && complete > 0) {
          weight += complete;
          weightedSum += groupAvgSum * complete;
        }
        if (full && groupAllTotals) totalSum += groupTotalSum;
        else allTotals = false;
        expectedMinutes += expected;
        completeMinutes += complete;
      }
      points.push({
        bucketStart: start,
        average: weight ? weightedSum / weight : null,
        peak: null,
        total: allTotals ? totalSum : null,
        expectedMinutes,
        completeMinutes,
      });
      continue;
    }
    let weight = 0;
    let weightedSum = 0;
    let peak: number | null = null;
    let totalSum = 0;
    let allTotals = true;
    let expectedMinutes = 0;
    let completeMinutes = 0;
    for (const row of members) {
      if (row.average !== null && row.completeMinutes > 0) {
        weight += row.completeMinutes;
        weightedSum += row.average * row.completeMinutes;
      }
      if (row.peak !== null) peak = peak === null ? row.peak : Math.max(peak, row.peak);
      if (row.total === null) allTotals = false;
      else totalSum += row.total;
      expectedMinutes += row.expectedMinutes;
      completeMinutes += row.completeMinutes;
    }
    points.push({
      bucketStart: start,
      average: weight ? weightedSum / weight : null,
      peak,
      total: allTotals ? totalSum : null,
      expectedMinutes,
      completeMinutes,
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
    let weight = 0;
    let weightedSum = 0;
    let peak: number | null = null;
    let coveredCount = 0;
    let coveredTotals = true;
    let coveredTotalSum = 0;
    let expectedMinutes = 0;
    let completeMinutes = 0;
    for (const point of members) {
      if (point.average !== null && point.completeMinutes > 0) {
        weight += point.completeMinutes;
        weightedSum += point.average * point.completeMinutes;
      }
      if (point.peak !== null) peak = peak === null ? point.peak : Math.max(peak, point.peak);
      if (point.expectedMinutes > 0) {
        coveredCount++;
        if (point.total === null) coveredTotals = false;
        else coveredTotalSum += point.total;
      }
      expectedMinutes += point.expectedMinutes;
      completeMinutes += point.completeMinutes;
    }
    return {
      bucketStart,
      average: weight ? weightedSum / weight : null,
      peak,
      total: coveredCount > 0 && coveredTotals ? coveredTotalSum : null,
      expectedMinutes,
      completeMinutes,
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
      const rawMetric = params.get("metric") ?? "";
      if (!stored.has(rawMetric)) return reply({ error: "invalid-field", field: "metric" }, 400);
      const metric = rawMetric as StoredMetric;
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

      // Coalesce all tier spans into a single read batch for one round-trip and consistent snapshot.
      const spans = planMetricsReads(range, time);
      const restrictedFleet = scope.kind === "fleet" && !allPools;
      // A caller with one pool sees that pool's rows as they are; only several pools are summed.
      const summed = restrictedFleet && (poolIds as string[]).length > 1;
      const allFlag = poolIds === "*" ? 1 : 0;
      const poolIdsJson = JSON.stringify(poolIds === "*" ? [] : poolIds);
      const bucketScopeKind = restrictedFleet ? "pool" : scope.kind;
      const bucketScopeIdsJson = JSON.stringify(
        restrictedFleet ? poolIds as string[] : [scope.kind === "pool" ? scope.poolId : scope.kind === "pod" ? scope.podId : "*"],
      );

      const statements: BatchStatement[] = [];
      const plan: Array<{ kind: "gap" } | { kind: "minute"; podsIndex: number; rowsIndex: number } | { kind: "bucket"; index: number }> = [];
      for (const span of spans) {
        if (span.readTier === null) {
          plan.push({ kind: "gap" });
        } else if (span.readTier === "minute" || span.readTier === "live") {
          const podsIndex = statements.length;
          statements.push(
            {
              sql: readPodsSql,
              args: { $all: allFlag, $poolIds: poolIdsJson, $from: span.from, $to: span.to, $confirm: confirmAfterMs },
            },
            {
              sql: readPodMinutesSql,
              args: { $all: allFlag, $poolIds: poolIdsJson, $from: span.from, $to: span.to, $metric: metric },
            },
          );
          plan.push({ kind: "minute", podsIndex, rowsIndex: podsIndex + 1 });
        } else {
          const index = statements.length;
          statements.push({
            sql: readBucketsSql,
            args: {
              $tier: span.readTier, $kind: bucketScopeKind, $ids: bucketScopeIdsJson,
              $metric: metric, $from: span.from, $to: span.to,
            },
          });
          plan.push({ kind: "bucket", index });
        }
      }

      const batchResults = statements.length ? await options.store.runBatch(statements) : [];
      const points: SeriesPoint[] = [];
      for (let i = 0; i < spans.length; i++) {
        const span = spans[i]!;
        const entry = plan[i]!;
        if (entry.kind === "gap") {
          for (const point of combine([], range.bucketMilliseconds, span.from, span.to, false)) points.push(point);
        } else if (entry.kind === "minute") {
          const pods = parsePodLifetimes(batchResults[entry.podsIndex]!, span.to);
          const samples = parsePodMinutes(batchResults[entry.rowsIndex]!);
          const { points: rolled } = rollupMinuteSeries({
            metric, scope, allowedPoolIds: new Set(pods.map(({ poolId }) => poolId)), pods,
            samples, from: span.from, to: span.to, now: time, bucketMilliseconds: range.bucketMilliseconds,
          });
          for (const point of rolled) {
            points.push({
              bucketStart: point.bucketStart, average: point.average, peak: point.peak, total: point.total,
              expectedMinutes: point.expectedMinutes, completeMinutes: point.completeMinutes,
            });
          }
        } else {
          const rows = parseBucketRows(batchResults[entry.index]!);
          for (const point of combine(rows, range.bucketMilliseconds, span.from, span.to, summed)) points.push(point);
        }
      }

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

import { leaseGuard, type BatchRunner, type BatchStatement } from "./batch";
import type { LeaseIdentity } from "./contracts";

export type StoredMetric = "cpuCores" | "ramBytes" | "ephemeralStorageBytes" | "outboundBytes";
export type BucketTier = "five-minute" | "hourly" | "daily";

export interface PodMinuteRow {
  podId: string;
  poolId: string;
  metric: StoredMetric;
  minuteStart: number;
  value: number | null;
  partial: boolean;
  fetchedAt: number;
}

export interface PodRecord {
  podId: string;
  runnerId: string;
  appId: string;
  region: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

const minute = 60_000;

/**
 * Store provider minutes and the pods they belong to under the lease fence.
 * A revision replaces a stored minute only if it was fetched later, so
 * replaying an overlapping window changes nothing.
 */
export async function recordPodMinutes(
  store: BatchRunner,
  lease: LeaseIdentity,
  pods: readonly PodRecord[],
  rows: readonly PodMinuteRow[],
): Promise<void> {
  const statements: BatchStatement[] = [leaseGuard(lease)];
  for (const pod of pods) {
    statements.push({
      sql: `INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at)
        VALUES ($podId, $runnerId, $appId, $region, $first, $last)
        ON CONFLICT (pod_id) DO UPDATE SET first_seen_at = min(first_seen_at, excluded.first_seen_at),
          last_seen_at = max(last_seen_at, excluded.last_seen_at)`,
      args: {
        $podId: pod.podId, $runnerId: pod.runnerId, $appId: pod.appId, $region: pod.region,
        $first: pod.firstSeenAt, $last: pod.lastSeenAt,
      },
    });
  }
  for (const row of rows) {
    statements.push({
      sql: `INSERT INTO pod_minutes (pod_id, pool_id, metric, minute_start, value, partial, source, fetched_at)
        VALUES ($podId, $poolId, $metric, $minute, $value, $partial, 'bunny-minute', $fetchedAt)
        ON CONFLICT (pod_id, metric, minute_start) DO UPDATE SET value = excluded.value, partial = excluded.partial,
          fetched_at = excluded.fetched_at
        WHERE excluded.fetched_at >= pod_minutes.fetched_at`,
      args: {
        $podId: row.podId, $poolId: row.poolId, $metric: row.metric, $minute: row.minuteStart,
        $value: row.value, $partial: row.partial ? 1 : 0, $fetchedAt: row.fetchedAt,
      },
    });
  }
  await store.runBatch(statements);
}

export interface PodLifetime {
  podId: string;
  poolId: string;
  region: string;
  workerName: string | null;
  activeFrom: number;
  activeUntil: number;
}

/** Pods with minutes in the range, their lifetimes and stored minutes, for the given pools. */
export async function readPodMinutes(
  store: BatchRunner,
  query: { poolIds: "*" | readonly string[]; metric: StoredMetric; from: number; to: number },
): Promise<{ pods: PodLifetime[]; rows: PodMinuteRow[] }> {
  const args = {
    $all: query.poolIds === "*" ? 1 : 0, $poolIds: JSON.stringify(query.poolIds === "*" ? [] : query.poolIds),
    $metric: query.metric, $from: query.from, $to: query.to,
  };
  const selected = "($all = 1 OR pool_id IN (SELECT value FROM json_each($poolIds)))";
  const [pods, rows] = await store.runBatch([
    {
      sql: `SELECT pods.pod_id AS podId, runners.pool_id AS poolId, pods.region, pods.first_seen_at AS firstSeenAt,
          pods.last_seen_at AS lastSeenAt,
          (SELECT agent_name FROM pod_registrations WHERE pod_registrations.pod_id = pods.pod_id
            ORDER BY last_seen_at DESC LIMIT 1) AS workerName
        FROM pods JOIN runners ON runners.runner_id = pods.runner_id
        WHERE pods.last_seen_at >= $from - 60000 AND pods.first_seen_at < $to
          AND ($all = 1 OR runners.pool_id IN (SELECT value FROM json_each($poolIds)))`,
      args,
    },
    {
      sql: `SELECT pod_id AS podId, pool_id AS poolId, metric, minute_start AS minuteStart, value, partial,
          fetched_at AS fetchedAt
        FROM pod_minutes WHERE metric = $metric AND minute_start >= $from - 60000 AND minute_start < $to AND ${selected}`,
      args,
    },
  ]);
  return {
    pods: pods!.map((pod) => ({
      podId: String(pod.podId),
      poolId: String(pod.poolId),
      region: String(pod.region),
      workerName: typeof pod.workerName === "string" ? pod.workerName : null,
      activeFrom: Math.floor(Number(pod.firstSeenAt) / minute) * minute,
      // A pod is expected through the minute it was last seen in.
      activeUntil: Math.floor(Number(pod.lastSeenAt) / minute) * minute + minute,
    })),
    rows: rows!.map((row) => ({
      podId: String(row.podId),
      poolId: String(row.poolId),
      metric: row.metric as StoredMetric,
      minuteStart: Number(row.minuteStart),
      value: row.value === null ? null : Number(row.value),
      partial: Number(row.partial) === 1,
      fetchedAt: Number(row.fetchedAt),
    })),
  };
}

export interface BucketRow {
  tier: BucketTier;
  scopeKind: "fleet" | "pool" | "pod";
  scopeId: string;
  metric: StoredMetric;
  bucketStart: number;
  average: number | null;
  peak: number | null;
  total: number | null;
  expectedMinutes: number;
  completeMinutes: number;
  fetchedAt: number;
}

export async function recordBuckets(
  store: BatchRunner,
  lease: LeaseIdentity,
  rows: readonly BucketRow[],
  watermark: { name: string; position: number },
): Promise<void> {
  await store.runBatch([
    leaseGuard(lease),
    ...rows.map((row) => ({
      sql: `INSERT INTO metric_buckets (tier, scope_kind, scope_id, metric, bucket_start, average, peak, total,
          expected_minutes, complete_minutes, fetched_at)
        VALUES ($tier, $kind, $id, $metric, $start, $average, $peak, $total, $expected, $complete, $fetchedAt)
        ON CONFLICT (tier, scope_kind, scope_id, metric, bucket_start) DO UPDATE SET average = excluded.average,
          peak = excluded.peak, total = excluded.total, expected_minutes = excluded.expected_minutes,
          complete_minutes = excluded.complete_minutes, fetched_at = excluded.fetched_at`,
      args: {
        $tier: row.tier, $kind: row.scopeKind, $id: row.scopeId, $metric: row.metric, $start: row.bucketStart,
        $average: row.average, $peak: row.peak, $total: row.total, $expected: row.expectedMinutes,
        $complete: row.completeMinutes, $fetchedAt: row.fetchedAt,
      },
    })),
    {
      sql: `INSERT INTO metric_watermarks (name, position) VALUES ($name, $position)
        ON CONFLICT (name) DO UPDATE SET position = max(position, excluded.position)`,
      args: { $name: watermark.name, $position: watermark.position },
    },
  ]);
}

export async function readWatermark(store: BatchRunner, name: string): Promise<number | null> {
  const [rows] = await store.runBatch([{ sql: "SELECT position FROM metric_watermarks WHERE name = $name", args: { $name: name } }]);
  return rows![0] ? Number(rows![0].position) : null;
}

export async function readBuckets(
  store: BatchRunner,
  query: { tier: BucketTier; scopeKind: "fleet" | "pool" | "pod"; scopeIds: readonly string[]; metric: StoredMetric; from: number; to: number },
): Promise<BucketRow[]> {
  const [rows] = await store.runBatch([{
    sql: `SELECT tier, scope_kind AS scopeKind, scope_id AS scopeId, metric, bucket_start AS bucketStart, average, peak,
        total, expected_minutes AS expectedMinutes, complete_minutes AS completeMinutes, fetched_at AS fetchedAt
      FROM metric_buckets
      WHERE tier = $tier AND scope_kind = $kind AND scope_id IN (SELECT value FROM json_each($ids)) AND metric = $metric
        AND bucket_start >= $from AND bucket_start < $to
      ORDER BY bucket_start, scope_id`,
    args: {
      $tier: query.tier, $kind: query.scopeKind, $ids: JSON.stringify(query.scopeIds), $metric: query.metric,
      $from: query.from, $to: query.to,
    },
  }]);
  return rows!.map((row) => ({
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

/** Delete history past each tier's retention. */
export async function pruneMetrics(store: BatchRunner, lease: LeaseIdentity, now: number): Promise<void> {
  const day = 24 * 60 * minute;
  await store.runBatch([
    leaseGuard(lease),
    { sql: "DELETE FROM pod_minutes WHERE minute_start < $cutoff", args: { $cutoff: now - 2 * day } },
    { sql: "DELETE FROM metric_buckets WHERE tier = 'five-minute' AND bucket_start < $cutoff", args: { $cutoff: now - 35 * day } },
    { sql: "DELETE FROM metric_buckets WHERE tier = 'hourly' AND bucket_start < $cutoff", args: { $cutoff: now - 400 * day } },
    { sql: "DELETE FROM metric_buckets WHERE tier = 'daily' AND bucket_start < $cutoff", args: { $cutoff: now - 5 * 366 * day } },
  ]);
}

/** The oldest stored minute, where a tier with no watermark starts rolling up. */
export async function oldestMinute(store: BatchRunner): Promise<number | null> {
  const [rows] = await store.runBatch([{ sql: "SELECT min(minute_start) AS oldest FROM pod_minutes" }]);
  const oldest = rows![0]?.oldest;
  return oldest === null || oldest === undefined ? null : Number(oldest);
}

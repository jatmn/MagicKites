import {
  guard,
  leaseGuard,
  type BatchRow,
  type BatchRunner,
  type BatchStatement,
} from "./batch";
import type { LeaseIdentity } from "./contracts";

export type StoredMetric =
  "cpuCores" | "ramBytes" | "ephemeralStorageBytes" | "outboundBytes";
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
 * A read at least this long after a pod's last closed minute that didn't
 * list the pod shows it has stopped. It allows for Bunny reporting a closed
 * minute a little late.
 */
export const confirmAfterMs = 3 * minute;

/**
 * Bunny bills memory in 64 MB blocks. A pod's ramBytes bucket stores, as its
 * total, the block-minutes of its complete minutes (each minute rounded up to
 * whole blocks), so the figure adds up the same in every tier.
 */
export const ramBlockBytes = 64 * 1024 * 1024;

/**
 * Minutes are kept this long. A bucket whose whole window is newer can be
 * rolled up again from them; an older one is kept as it is.
 */
export const minuteRetentionMs = 48 * 60 * minute;

export const tierWidths: Record<BucketTier, number> = {
  "five-minute": 5 * minute,
  hourly: 60 * minute,
  daily: 24 * 60 * minute,
};

/** Changes when a reconciled runner disappears while a roll-up is reading its pods. */
export const missingAppRevision = "runner-app-removal-revision";

/** Invalidate affected roll-ups only where the full bucket can still be rebuilt. */
export function rewindPodRollups(
  through: number,
  ended: string,
  args: BatchStatement["args"],
): BatchStatement[] {
  return Object.entries(tierWidths).map(([tier, width]) => ({
    sql: `UPDATE metric_watermarks SET position = min(position, max($rebuildable, (
        SELECT min(last_seen_at + 60000) - min(last_seen_at + 60000) % $width ${ended})))
      WHERE name = $name AND EXISTS (SELECT 1 ${ended})`,
    args: {
      ...args,
      $width: width,
      $name: `rollup:${tier}`,
      $rebuildable: Math.ceil((through - minuteRetentionMs) / width) * width,
    },
  }));
}

/**
 * Store provider minutes and the pods they belong to under the lease fence,
 * and record how far the app has been collected. A minute is written only
 * when its value or partial flag changed, so `fetched_at` is when it last
 * changed. A changed minute in a bucket that was already rolled up moves
 * each tier's watermark back to that bucket, so the roll-up recomputes it.
 */
export async function recordPodMinutes(
  store: BatchRunner,
  lease: LeaseIdentity,
  pods: readonly PodRecord[],
  rows: readonly PodMinuteRow[],
  collected?: { appId: string; through: number },
): Promise<void> {
  const statements: BatchStatement[] = [leaseGuard(lease)];
  for (const pod of pods) {
    statements.push({
      sql: `INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at)
        VALUES ($podId, $runnerId, $appId, $region, $first, $last)
        ON CONFLICT (pod_id) DO UPDATE SET first_seen_at = min(first_seen_at, excluded.first_seen_at),
          last_seen_at = max(last_seen_at, excluded.last_seen_at)
        WHERE excluded.first_seen_at < pods.first_seen_at OR excluded.last_seen_at > pods.last_seen_at`,
      args: {
        $podId: pod.podId,
        $runnerId: pod.runnerId,
        $appId: pod.appId,
        $region: pod.region,
        $first: pod.firstSeenAt,
        $last: pod.lastSeenAt,
      },
    });
  }
  // A routine overlap contains dozens of minutes. Bind values in bounded
  // groups, preserving input order and the surrounding fenced transaction.
  for (let start = 0; start < rows.length; start += 32) {
    const args: Record<string, unknown> = {};
    const tuples = rows.slice(start, start + 32).map((row, i) => {
      const values = [
        row.podId,
        row.poolId,
        row.metric,
        row.minuteStart,
        row.value,
        row.partial ? 1 : 0,
        "bunny-minute",
        row.fetchedAt,
      ];
      const names = values.map((value, field) => {
        const key = `$v${i}_${field}`;
        args[key] = value;
        return key;
      });
      return "(" + names.join(",") + ")";
    });
    statements.push({
      sql: `INSERT INTO pod_minutes (pod_id, pool_id, metric, minute_start, value, partial, source, fetched_at)
        VALUES ${tuples.join(",")}
        ON CONFLICT (pod_id, metric, minute_start) DO UPDATE SET value = excluded.value, partial = excluded.partial,
          fetched_at = excluded.fetched_at
        WHERE excluded.fetched_at >= pod_minutes.fetched_at
          AND (pod_minutes.value IS NOT excluded.value OR pod_minutes.partial <> excluded.partial)`,
      args,
    });
  }
  // Bound the search to this batch's minutes so it reads only the rows just written.
  if (rows.length > 0) {
    const fetchedAt = [...new Set(rows.map(({ fetchedAt }) => fetchedAt))];
    let firstMinute = rows[0]!.minuteStart;
    let lastMinute = firstMinute;
    for (let i = 1; i < rows.length; i++) {
      const minuteStart = rows[i]!.minuteStart;
      if (minuteStart < firstMinute) firstMinute = minuteStart;
      if (minuteStart > lastMinute) lastMinute = minuteStart;
    }
    for (const [tier, width] of Object.entries(tierWidths)) {
      for (const at of fetchedAt) {
        statements.push({
          sql: `UPDATE metric_watermarks SET position = min(position, coalesce((
              SELECT min(minute_start) - min(minute_start) % $width FROM pod_minutes
              WHERE minute_start >= $first AND minute_start <= $last AND fetched_at = $fetchedAt), position))
            WHERE name = $name`,
          args: {
            $width: width,
            $fetchedAt: at,
            $name: `rollup:${tier}`,
            $first: firstMinute,
            $last: lastMinute,
          },
        });
      }
    }
  }
  if (collected) {
    // A successful read that no longer lists a pod ends its expected life at its last minute. Buckets
    // already rolled up while it was still expected are recomputed without it.
    const ended = `FROM pods WHERE app_id = $appId
      AND last_seen_at + $confirm >= coalesce((SELECT position FROM metric_watermarks WHERE name = $collected), 0)
      AND last_seen_at + $confirm < $through`;
    statements.push(
      ...rewindPodRollups(collected.through, ended, {
        $appId: collected.appId,
        $confirm: confirmAfterMs,
        $collected: `collected:${collected.appId}`,
        $through: collected.through,
      }),
    );
    statements.push({
      sql: `INSERT INTO metric_watermarks (name, position) VALUES ($name, $position)
        ON CONFLICT (name) DO UPDATE SET position = max(position, excluded.position)`,
      args: {
        $name: `collected:${collected.appId}`,
        $position: collected.through,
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

const unconfirmedPodSql = `(runners.state IN ('starting', 'ready', 'draining') AND coalesce((
  SELECT position FROM metric_watermarks WHERE name = 'collected:' || pods.app_id), 0) <= pods.last_seen_at + $confirm)`;

const selectedPoolSql =
  "($all = 1 OR pool_id IN (SELECT value FROM json_each($poolIds)))";

function parsePodLifetimeRows(
  rows: readonly BatchRow[],
  to: number,
  includeWorkerName: boolean,
): PodLifetime[] {
  const ceilTo = Math.ceil(to / minute) * minute;
  return rows.map((pod) => ({
    podId: String(pod.podId),
    poolId: String(pod.poolId),
    region: String(pod.region),
    workerName:
      includeWorkerName && typeof pod.workerName === "string"
        ? pod.workerName
        : null,
    activeFrom: Math.floor(Number(pod.firstSeenAt) / minute) * minute,
    activeUntil: Math.max(
      Math.floor(Number(pod.lastSeenAt) / minute) * minute + minute,
      Number(pod.unconfirmed) === 1 ? ceilTo : 0,
    ),
  }));
}

function parsePodMinuteRows(rows: readonly BatchRow[]): PodMinuteRow[] {
  return rows.map((row) => ({
    podId: String(row.podId),
    poolId: String(row.poolId),
    metric: row.metric as StoredMetric,
    minuteStart: Number(row.minuteStart),
    value: row.value === null ? null : Number(row.value),
    partial: Number(row.partial) === 1,
    fetchedAt: Number(row.fetchedAt),
  }));
}

function buildPodsStatement(
  pools: { $all: number; $poolIds: string; $from: number; $to: number },
  includeWorkerName: boolean,
): BatchStatement {
  const workerNameColumn = includeWorkerName
    ? `,
          (SELECT agent_name FROM pod_registrations WHERE pod_registrations.pod_id = pods.pod_id
            ORDER BY last_seen_at DESC LIMIT 1) AS workerName`
    : "";
  return {
    sql: `SELECT pods.pod_id AS podId, runners.pool_id AS poolId, pods.region, pods.first_seen_at AS firstSeenAt,
        pods.last_seen_at AS lastSeenAt, ${unconfirmedPodSql} AS unconfirmed${workerNameColumn}
      FROM pods JOIN runners ON runners.runner_id = pods.runner_id
      WHERE (pods.last_seen_at >= $from - 60000 OR ${unconfirmedPodSql}) AND pods.first_seen_at < $to
        AND ($all = 1 OR runners.pool_id IN (SELECT value FROM json_each($poolIds)))`,
    args: { ...pools, $confirm: confirmAfterMs },
  };
}

/** Build the two statements that read pod lifetimes and stored minutes for one metric. */
export function buildPodMinutesStatements(query: {
  poolIds: "*" | readonly string[];
  metric: StoredMetric;
  from: number;
  to: number;
}): [BatchStatement, BatchStatement] {
  // Bunny Database refuses parameters a statement doesn't use, so each statement gets its own.
  const pools = {
    $all: query.poolIds === "*" ? 1 : 0,
    $poolIds: JSON.stringify(query.poolIds === "*" ? [] : query.poolIds),
    $from: query.from,
    $to: query.to,
  };
  return [
    buildPodsStatement(pools, true),
    {
      sql: `SELECT pod_id AS podId, pool_id AS poolId, metric, minute_start AS minuteStart, value, partial,
          fetched_at AS fetchedAt
        FROM pod_minutes WHERE metric = $metric AND minute_start >= $from - 60000 AND minute_start < $to AND ${selectedPoolSql}`,
      args: { ...pools, $metric: query.metric },
    },
  ];
}

/** Parse the two result sets produced by `buildPodMinutesStatements`. */
export function parsePodMinutesResults(
  podsRows: readonly BatchRow[],
  minuteRows: readonly BatchRow[],
  to: number,
): { pods: PodLifetime[]; rows: PodMinuteRow[] } {
  return {
    pods: parsePodLifetimeRows(podsRows, to, true),
    rows: parsePodMinuteRows(minuteRows),
  };
}

/**
 * Pods alive in the range, their lifetimes and stored minutes, for the given
 * pools. A pod is expected from its first closed minute through its last.
 * While its runner is starting, ready or draining and no read of its app has
 * succeeded since that last minute, the pod might still be running, so it
 * stays expected through the range: a failing collection reads as missing
 * minutes rather than as no runner. A successful read that no longer lists
 * the pod ends it.
 */
export async function readPodMinutes(
  store: BatchRunner,
  query: {
    poolIds: "*" | readonly string[];
    metric: StoredMetric;
    from: number;
    to: number;
  },
): Promise<{ pods: PodLifetime[]; rows: PodMinuteRow[] }> {
  const [pods, rows] = await store.runBatch(buildPodMinutesStatements(query));
  return parsePodMinutesResults(pods!, rows!, query.to);
}

/** Read pod lifetimes and all four stored metrics for a window in a single batch. */
export async function readAllPodMinutes(
  store: BatchRunner,
  query: { poolIds: "*" | readonly string[]; from: number; to: number },
): Promise<{ pods: PodLifetime[]; rows: PodMinuteRow[] }> {
  const pools = {
    $all: query.poolIds === "*" ? 1 : 0,
    $poolIds: JSON.stringify(query.poolIds === "*" ? [] : query.poolIds),
    $from: query.from,
    $to: query.to,
  };
  const [pods, rows] = await store.runBatch([
    // Used strictly by rollupTiers, which discards workerName and only stores aggregate metric_buckets.
    buildPodsStatement(pools, false),
    {
      sql: `SELECT pod_id AS podId, pool_id AS poolId, metric, minute_start AS minuteStart, value, partial,
          fetched_at AS fetchedAt
        FROM pod_minutes WHERE minute_start >= $from - 60000 AND minute_start < $to AND ${selectedPoolSql}`,
      args: pools,
    },
  ]);
  return {
    pods: parsePodLifetimeRows(pods!, query.to, false),
    rows: parsePodMinuteRows(rows!),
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

const bucketInsertChunk = 32;

export async function recordBuckets(
  store: BatchRunner,
  lease: LeaseIdentity,
  rows: readonly BucketRow[],
  watermark: { name: string; position: number },
  bucket: { tier: BucketTier; start: number },
  removalRevision: number,
): Promise<void> {
  const inserts: BatchStatement[] = [];
  for (let offset = 0; offset < rows.length; offset += bucketInsertChunk) {
    const chunk = rows.slice(offset, offset + bucketInsertChunk);
    const args: Record<string, unknown> = {};
    const values = chunk
      .map((row, index) => {
        args[`$t${index}`] = row.tier;
        args[`$k${index}`] = row.scopeKind;
        args[`$i${index}`] = row.scopeId;
        args[`$m${index}`] = row.metric;
        args[`$s${index}`] = row.bucketStart;
        args[`$a${index}`] = row.average;
        args[`$p${index}`] = row.peak;
        args[`$o${index}`] = row.total;
        args[`$e${index}`] = row.expectedMinutes;
        args[`$c${index}`] = row.completeMinutes;
        args[`$f${index}`] = row.fetchedAt;
        return `($t${index}, $k${index}, $i${index}, $m${index}, $s${index}, $a${index}, $p${index}, $o${index}, $e${index}, $c${index}, $f${index})`;
      })
      .join(", ");
    inserts.push({
      sql: `INSERT INTO metric_buckets (tier, scope_kind, scope_id, metric, bucket_start, average, peak, total,
          expected_minutes, complete_minutes, fetched_at)
        VALUES ${values}
        ON CONFLICT (tier, scope_kind, scope_id, metric, bucket_start) DO UPDATE SET average = excluded.average,
          peak = excluded.peak, total = excluded.total, expected_minutes = excluded.expected_minutes,
          complete_minutes = excluded.complete_minutes, fetched_at = excluded.fetched_at`,
      args,
    });
  }
  await store.runBatch([
    leaseGuard(lease),
    guard(
      "metric-app-removal",
      `coalesce((SELECT position FROM metric_watermarks WHERE name = $name), 0) = $revision`,
      { $name: missingAppRevision, $revision: removalRevision },
    ),
    // A recomputed bucket replaces every row it had, so a pod no longer expected leaves no stale row.
    {
      sql: "DELETE FROM metric_buckets WHERE tier = $tier AND bucket_start = $start",
      args: { $tier: bucket.tier, $start: bucket.start },
    },
    ...inserts,
    {
      sql: `INSERT INTO metric_watermarks (name, position) VALUES ($name, $position)
        ON CONFLICT (name) DO UPDATE SET position = max(position, excluded.position)`,
      args: { $name: watermark.name, $position: watermark.position },
    },
  ]);
}

/** Start a watermark at a position if it has none, so an empty history still says how far it is measured. */
export async function startWatermark(
  store: BatchRunner,
  lease: LeaseIdentity,
  name: string,
  position: number,
): Promise<void> {
  await store.runBatch([
    leaseGuard(lease),
    {
      sql: "INSERT INTO metric_watermarks (name, position) VALUES ($name, $position) ON CONFLICT (name) DO NOTHING",
      args: { $name: name, $position: position },
    },
  ]);
}

export async function readWatermark(
  store: BatchRunner,
  name: string,
): Promise<number | null> {
  const [rows] = await store.runBatch([
    {
      sql: "SELECT position FROM metric_watermarks WHERE name = $name",
      args: { $name: name },
    },
  ]);
  return rows![0] ? Number(rows![0].position) : null;
}

export async function readWatermarks(
  store: BatchRunner,
  names: readonly string[],
): Promise<Map<string, number>> {
  if (!names.length) return new Map();
  const [rows] = await store.runBatch([
    {
      sql: "SELECT name, position FROM metric_watermarks WHERE name IN (SELECT value FROM json_each($names))",
      args: { $names: JSON.stringify(names) },
    },
  ]);
  return new Map(rows!.map((row) => [String(row.name), Number(row.position)]));
}

/** Build the statement that reads stored rolled-up buckets for a tier and scope set. */
export function buildBucketsStatement(query: {
  tier: BucketTier;
  scopeKind: "fleet" | "pool" | "pod";
  scopeIds: readonly string[];
  metric: StoredMetric;
  from: number;
  to: number;
}): BatchStatement {
  return {
    sql: `SELECT tier, scope_kind AS scopeKind, scope_id AS scopeId, metric, bucket_start AS bucketStart, average, peak,
        total, expected_minutes AS expectedMinutes, complete_minutes AS completeMinutes, fetched_at AS fetchedAt
      FROM metric_buckets
      WHERE tier = $tier AND scope_kind = $kind AND scope_id IN (SELECT value FROM json_each($ids)) AND metric = $metric
        AND bucket_start >= $from AND bucket_start < $to
      ORDER BY bucket_start, scope_id`,
    args: {
      $tier: query.tier,
      $kind: query.scopeKind,
      $ids: JSON.stringify(query.scopeIds),
      $metric: query.metric,
      $from: query.from,
      $to: query.to,
    },
  };
}

/** Parse the rows returned by `buildBucketsStatement`. */
export function parseBucketsResult(rows: readonly BatchRow[]): BucketRow[] {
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

export async function readBuckets(
  store: BatchRunner,
  query: {
    tier: BucketTier;
    scopeKind: "fleet" | "pool" | "pod";
    scopeIds: readonly string[];
    metric: StoredMetric;
    from: number;
    to: number;
  },
): Promise<BucketRow[]> {
  const [rows] = await store.runBatch([buildBucketsStatement(query)]);
  return parseBucketsResult(rows!);
}

/** Delete history past each tier's retention. */
export async function pruneMetrics(
  store: BatchRunner,
  lease: LeaseIdentity,
  now: number,
): Promise<void> {
  const day = 24 * 60 * minute;
  await store.runBatch([
    leaseGuard(lease),
    {
      sql: "DELETE FROM pod_minutes WHERE minute_start < $cutoff",
      args: { $cutoff: now - minuteRetentionMs },
    },
    // An app not collected for two days is gone or long past its backfill window.
    // A live runner's app keeps its last successful collection, however old: it is what shows its
    // pods confirmed gone. Only apps no longer running lose it.
    {
      sql: `DELETE FROM metric_watermarks WHERE name >= 'collected:' AND name < 'collected;' AND position < $cutoff
        AND substr(name, 11) NOT IN (SELECT app_id FROM runners WHERE deleted_at IS NULL AND app_id IS NOT NULL AND state IN ('creating', 'starting', 'ready', 'draining', 'deleting'))`,
      args: { $cutoff: now - 2 * day },
    },
    {
      sql: "DELETE FROM metric_buckets WHERE tier = 'five-minute' AND bucket_start < $cutoff",
      args: { $cutoff: now - 35 * day },
    },
    {
      sql: "DELETE FROM metric_buckets WHERE tier = 'hourly' AND bucket_start < $cutoff",
      args: { $cutoff: now - 400 * day },
    },
    {
      sql: "DELETE FROM metric_buckets WHERE tier = 'daily' AND bucket_start < $cutoff",
      args: { $cutoff: now - 5 * 366 * day },
    },
    {
      sql: "DELETE FROM runner_activity WHERE runner_id IN (SELECT runner_id FROM runners WHERE deleted_at IS NOT NULL)",
    },
    {
      sql: "DELETE FROM capacity_reservations WHERE covered_until < $reservationCutoff",
      args: { $reservationCutoff: now - day },
    },
    {
      sql: "DELETE FROM job_resources WHERE reported_at < $jobCutoff",
      args: { $jobCutoff: now - 400 * day },
    },
    {
      sql: `INSERT INTO metric_watermarks (name, position) VALUES ('metrics:pruned', $now)
        ON CONFLICT (name) DO UPDATE SET position = max(metric_watermarks.position, excluded.position)`,
      args: { $now: now },
    },
  ]);
}

/** The oldest stored minute, where a tier with no watermark starts rolling up. */
export async function oldestMinute(store: BatchRunner): Promise<number | null> {
  const [rows] = await store.runBatch([
    { sql: "SELECT min(minute_start) AS oldest FROM pod_minutes" },
  ]);
  const oldest = rows![0]?.oldest;
  return oldest === null || oldest === undefined ? null : Number(oldest);
}

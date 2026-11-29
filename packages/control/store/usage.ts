import { leaseGuard, type BatchRunner } from "./batch";
import type { LeaseIdentity } from "./contracts";
import { confirmAfterMs } from "./metrics";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

export interface RateCard {
  effectiveFrom: number;
  /** Microdollars per consumed core-hour. */
  cpuCoreHour: number;
  /** Microdollars per 64 MB memory block-hour. */
  ramBlockHour: number;
  /** Microdollars per GB of egress. */
  egressGb: number;
  actorId: string;
  changedAt: number;
}

export async function readRateCards(store: BatchRunner): Promise<RateCard[]> {
  const [rows] = await store.runBatch([{
    sql: `SELECT effective_from AS effectiveFrom, cpu_core_hour AS cpuCoreHour, ram_block_hour AS ramBlockHour,
        egress_gb AS egressGb, actor_id AS actorId, changed_at AS changedAt
      FROM rate_cards ORDER BY effective_from`,
  }]);
  return rows!.map((row) => ({
    effectiveFrom: Number(row.effectiveFrom), cpuCoreHour: Number(row.cpuCoreHour), ramBlockHour: Number(row.ramBlockHour),
    egressGb: Number(row.egressGb), actorId: String(row.actorId), changedAt: Number(row.changedAt),
  }));
}

/**
 * Add a rate card. Cards are never replaced, so a card for a time that
 * already has one is refused and the function returns false.
 */
export async function addRateCard(store: BatchRunner, card: RateCard): Promise<boolean> {
  const [, changed] = await store.runBatch([
    {
      sql: `INSERT INTO rate_cards (effective_from, cpu_core_hour, ram_block_hour, egress_gb, actor_id, changed_at)
        VALUES ($from, $cpu, $ram, $egress, $actor, $at) ON CONFLICT (effective_from) DO NOTHING`,
      args: {
        $from: card.effectiveFrom, $cpu: card.cpuCoreHour, $ram: card.ramBlockHour, $egress: card.egressGb,
        $actor: card.actorId, $at: card.changedAt,
      },
    },
    { sql: "SELECT changes() AS n" },
  ]);
  return Number(changed![0]?.n) === 1;
}

export interface CostSnapshot {
  appId: string;
  poolId: string;
  observedAt: number;
  monthlyCost: number;
}

/**
 * Store monthlyCost samples under the lease fence, record the attempt even
 * when no read succeeded, and drop samples past 400 days.
 */
export async function recordCostSnapshots(
  store: BatchRunner,
  lease: LeaseIdentity,
  snapshots: readonly CostSnapshot[],
  now: number,
): Promise<void> {
  await store.runBatch([
    leaseGuard(lease),
    {
      sql: `INSERT INTO metric_watermarks (name, position) VALUES ('cost-snapshots:attempted', $now)
        ON CONFLICT (name) DO UPDATE SET position = excluded.position`,
      args: { $now: now },
    },
    ...snapshots.map((snapshot) => ({
      sql: `INSERT INTO cost_snapshots (app_id, pool_id, observed_at, monthly_cost) VALUES ($app, $pool, $at, $cost)
        ON CONFLICT (app_id, observed_at) DO UPDATE SET monthly_cost = excluded.monthly_cost`,
      args: { $app: snapshot.appId, $pool: snapshot.poolId, $at: snapshot.observedAt, $cost: snapshot.monthlyCost },
    })),
    { sql: "DELETE FROM cost_snapshots WHERE observed_at < $cutoff", args: { $cutoff: now - 400 * day } },
  ]);
}

/** When cost sampling was last attempted, whether or not any read succeeded. */
export async function lastCostSnapshotAttempt(store: BatchRunner): Promise<number | null> {
  const [rows] = await store.runBatch([{ sql: "SELECT position AS at FROM metric_watermarks WHERE name = 'cost-snapshots:attempted'" }]);
  const at = rows![0]?.at;
  return at === null || at === undefined ? null : Number(at);
}

/** Each app's newest sample in a period, for the given pools. Samples are never summed over time. */
export async function latestCostSnapshots(
  store: BatchRunner,
  query: { poolIds: "*" | readonly string[]; from: number; to: number },
): Promise<CostSnapshot[]> {
  const [rows] = await store.runBatch([{
    sql: `SELECT app_id AS appId, pool_id AS poolId, observed_at AS observedAt, monthly_cost AS monthlyCost
      FROM cost_snapshots AS s
      WHERE observed_at >= $from AND observed_at < $to
        AND ($all OR pool_id IN (SELECT value FROM json_each($pools)))
        AND observed_at = (SELECT max(observed_at) FROM cost_snapshots
          WHERE app_id = s.app_id AND observed_at >= $from AND observed_at < $to)
      ORDER BY pool_id, app_id`,
    args: {
      $from: query.from, $to: query.to, $all: query.poolIds === "*" ? 1 : 0,
      $pools: JSON.stringify(query.poolIds === "*" ? [] : query.poolIds),
    },
  }]);
  return rows!.map((row) => ({
    appId: String(row.appId), poolId: String(row.poolId), observedAt: Number(row.observedAt), monthlyCost: Number(row.monthlyCost),
  }));
}

/**
 * The pods of the given pools alive in a period, expected from their first
 * closed minute through their last, and the newest successful collection of
 * their apps. A pod of a starting, ready or draining runner that no
 * successful read has confirmed gone stays expected through the period, so
 * an outage the roll-up can't rebuild still counts as missing.
 */
export async function readUsagePods(
  store: BatchRunner,
  query: { poolIds: "*" | readonly string[]; from: number; to: number },
): Promise<{ pods: Array<{ podId: string; poolId: string; region: string; activeFrom: number; activeUntil: number }>; lastCollectedAt: number | null }> {
  // Each statement gets only the parameters it uses, as Bunny Database requires.
  const pools = { $all: query.poolIds === "*" ? 1 : 0, $pools: JSON.stringify(query.poolIds === "*" ? [] : query.poolIds) };
  const unconfirmed = `(r.state IN ('starting', 'ready', 'draining') AND coalesce((
    SELECT position FROM metric_watermarks WHERE name = 'collected:' || p.app_id), 0) <= p.last_seen_at + $confirm)`;
  const [pods, collected] = await store.runBatch([
    {
      sql: `SELECT p.pod_id AS podId, r.pool_id AS poolId, p.region AS region, p.first_seen_at AS firstSeenAt,
          p.last_seen_at AS lastSeenAt, ${unconfirmed} AS unconfirmed
        FROM pods AS p JOIN runners AS r ON r.runner_id = p.runner_id
        WHERE (p.last_seen_at >= $from - 60000 OR ${unconfirmed}) AND p.first_seen_at < $to
          AND ($all OR r.pool_id IN (SELECT value FROM json_each($pools)))`,
      args: { ...pools, $from: query.from, $to: query.to, $confirm: confirmAfterMs },
    },
    {
      sql: `SELECT max(w.position) AS at FROM metric_watermarks AS w JOIN runners AS r ON w.name = 'collected:' || r.app_id
        WHERE ($all OR r.pool_id IN (SELECT value FROM json_each($pools)))`,
      args: pools,
    },
  ]);
  const at = collected![0]?.at;
  return {
    pods: pods!.map((row) => ({
      podId: String(row.podId), poolId: String(row.poolId), region: String(row.region),
      activeFrom: Math.floor(Number(row.firstSeenAt) / minute) * minute,
      activeUntil: Number(row.unconfirmed) === 1 ? query.to : Math.floor(Number(row.lastSeenAt) / minute) * minute + minute,
    })),
    lastCollectedAt: at === null || at === undefined ? null : Number(at),
  };
}

/**
 * Per pool, how many runners with an app have never had a successful collection: their usage is unknown,
 * so it can't count as zero.
 */
export async function unmeasuredApps(store: BatchRunner, poolIds: "*" | readonly string[], now: number): Promise<Map<string, number>> {
  const [rows] = await store.runBatch([{
    sql: `SELECT r.pool_id AS poolId, count(*) AS apps FROM runners AS r
      WHERE r.app_id IS NOT NULL AND r.state IN ('starting', 'ready', 'draining')
        AND NOT EXISTS (SELECT 1 FROM metric_watermarks WHERE name = 'collected:' || r.app_id)
        -- A runner created in the last few minutes simply hasn't had its first collection yet.
        AND r.created_at < $settled
        AND ($all OR r.pool_id IN (SELECT value FROM json_each($pools)))
      GROUP BY r.pool_id`,
    args: { $all: poolIds === "*" ? 1 : 0, $pools: JSON.stringify(poolIds === "*" ? [] : poolIds), $settled: now - 5 * 60_000 },
  }]);
  return new Map(rows!.map((row) => [String(row.poolId), Number(row.apps)]));
}

export interface PodUsageRow {
  /** For memory, the pod's 64 MB block-minutes. */
  total: number | null;
  podId: string;
  poolId: string;
  region: string;
  metric: "cpuCores" | "ramBytes" | "outboundBytes";
  tier: "five-minute" | "hourly";
  bucketStart: number;
  average: number | null;
  expectedMinutes: number;
  completeMinutes: number;
  fetchedAt: number;
}

/**
 * Per-pod buckets of one tier for the metrics the estimate prices, in the
 * given pools and period. Pods keep their pool through their runner, so a
 * deleted runner's history still counts.
 */
export async function readPodUsage(
  store: BatchRunner,
  query: { tier: PodUsageRow["tier"]; poolIds: "*" | readonly string[]; from: number; to: number },
): Promise<PodUsageRow[]> {
  if (query.from >= query.to) return [];
  const [rows] = await store.runBatch([{
    sql: `SELECT b.scope_id AS podId, r.pool_id AS poolId, p.region AS region, b.metric AS metric, b.tier AS tier,
        b.bucket_start AS bucketStart, b.average AS average, b.total AS total, b.expected_minutes AS expectedMinutes,
        b.complete_minutes AS completeMinutes, b.fetched_at AS fetchedAt
      FROM metric_buckets AS b
      JOIN pods AS p ON p.pod_id = b.scope_id
      JOIN runners AS r ON r.runner_id = p.runner_id
      WHERE b.scope_kind = 'pod' AND b.tier = $tier
        AND b.metric IN ('cpuCores', 'ramBytes', 'outboundBytes')
        AND b.bucket_start >= $from AND b.bucket_start < $to
        AND ($all OR r.pool_id IN (SELECT value FROM json_each($pools)))
      ORDER BY b.bucket_start, b.scope_id, b.metric`,
    args: {
      $tier: query.tier, $from: query.from, $to: query.to, $all: query.poolIds === "*" ? 1 : 0,
      $pools: JSON.stringify(query.poolIds === "*" ? [] : query.poolIds),
    },
  }]);
  return rows!.map((row) => ({
    podId: String(row.podId), poolId: String(row.poolId), region: String(row.region),
    metric: row.metric as PodUsageRow["metric"], tier: row.tier as PodUsageRow["tier"],
    bucketStart: Number(row.bucketStart), average: row.average === null ? null : Number(row.average),
    total: row.total === null ? null : Number(row.total),
    expectedMinutes: Number(row.expectedMinutes), completeMinutes: Number(row.completeMinutes), fetchedAt: Number(row.fetchedAt),
  }));
}

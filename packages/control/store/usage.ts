import {
  guard,
  GuardFailedError,
  leaseGuard,
  type BatchRunner,
  type BatchStatement,
} from "./batch";
import type { LeaseIdentity } from "./contracts";
import { confirmAfterMs } from "./metrics";
import { persistentVolumeMicrodollarsPerGbMonth } from "./runner-resources";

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

export interface RateCardHistoryEntry extends RateCard {
  id: number;
  status: "replaced" | "retired";
  retiredAt: number;
  retiredBy: string;
}

export interface BuiltinRateCardSnapshot {
  id: "bunny-default";
  cpuCoreHour: number;
  ramBlockHour: number;
  egressGb: number;
  updatedAt: string;
  source: string;
}

export async function readRateCards(store: BatchRunner): Promise<RateCard[]> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT effective_from AS effectiveFrom, cpu_core_hour AS cpuCoreHour, ram_block_hour AS ramBlockHour,
        egress_gb AS egressGb, actor_id AS actorId, changed_at AS changedAt
      FROM rate_cards ORDER BY effective_from`,
    },
  ]);
  return rows!.map((row) => ({
    effectiveFrom: Number(row.effectiveFrom),
    cpuCoreHour: Number(row.cpuCoreHour),
    ramBlockHour: Number(row.ramBlockHour),
    egressGb: Number(row.egressGb),
    actorId: String(row.actorId),
    changedAt: Number(row.changedAt),
  }));
}

/** Read replaced and retired custom rate cards, newest first, for auditability. */
export async function readRateCardHistory(
  store: BatchRunner,
  limit = 50,
): Promise<RateCardHistoryEntry[]> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT id, effective_from AS effectiveFrom, cpu_core_hour AS cpuCoreHour, ram_block_hour AS ramBlockHour,
        egress_gb AS egressGb, actor_id AS actorId, changed_at AS changedAt,
        status, retired_at AS retiredAt, retired_by AS retiredBy
      FROM rate_card_history ORDER BY retired_at DESC, id DESC LIMIT $limit`,
      args: { $limit: limit },
    },
  ]);
  return rows!.map((row) => ({
    id: Number(row.id),
    effectiveFrom: Number(row.effectiveFrom),
    cpuCoreHour: Number(row.cpuCoreHour),
    ramBlockHour: Number(row.ramBlockHour),
    egressGb: Number(row.egressGb),
    actorId: String(row.actorId),
    changedAt: Number(row.changedAt),
    status: row.status as "replaced" | "retired",
    retiredAt: Number(row.retiredAt),
    retiredBy: String(row.retiredBy),
  }));
}

/**
 * Add a rate card without replacing an existing one at the same timestamp.
 * Returns false if a card already exists at `card.effectiveFrom`.
 */
export async function addRateCard(
  store: BatchRunner,
  card: RateCard,
): Promise<boolean> {
  const [, changed] = await store.runBatch([
    {
      sql: `INSERT INTO rate_cards (effective_from, cpu_core_hour, ram_block_hour, egress_gb, actor_id, changed_at)
        VALUES ($from, $cpu, $ram, $egress, $actor, $at) ON CONFLICT (effective_from) DO NOTHING`,
      args: {
        $from: card.effectiveFrom,
        $cpu: card.cpuCoreHour,
        $ram: card.ramBlockHour,
        $egress: card.egressGb,
        $actor: card.actorId,
        $at: card.changedAt,
      },
    },
    { sql: "SELECT changes() AS n" },
  ]);
  return Number(changed![0]?.n) === 1;
}

/**
 * Add a custom rate card, or explicitly replace an existing one at
 * `options.replaceEffectiveFrom`. Plain adds refuse to overwrite an existing
 * active card at the same start (`action: "conflict"`). Replaced active cards
 * are archived in `rate_card_history` and audited in `rate_card_events`.
 */
export async function saveRateCard(
  store: BatchRunner,
  card: RateCard,
  options?: { replaceEffectiveFrom?: number },
): Promise<{
  action: "added" | "replaced" | "conflict";
  replaced: RateCard[];
}> {
  const replaceFrom = options?.replaceEffectiveFrom ?? null;
  if (replaceFrom === null) {
    try {
      await store.runBatch([
        guard(
          "rate-card-exists",
          "NOT EXISTS (SELECT 1 FROM rate_cards WHERE effective_from = $from)",
          { $from: card.effectiveFrom },
        ),
        {
          sql: `INSERT INTO rate_card_events (occurred_at, actor_type, actor_id, kind, detail_json)
            VALUES ($at, 'github', $actor, 'rate-card-added',
              json_object(
                'effectiveFrom', $from,
                'cpuCoreHour', $cpu,
                'ramBlockHour', $ram,
                'egressGb', $egress,
                'replacedEffectiveFroms', json('[]')
              ))`,
          args: {
            $from: card.effectiveFrom,
            $cpu: card.cpuCoreHour,
            $ram: card.ramBlockHour,
            $egress: card.egressGb,
            $actor: card.actorId,
            $at: card.changedAt,
          },
        },
        {
          sql: `INSERT INTO rate_cards (effective_from, cpu_core_hour, ram_block_hour, egress_gb, actor_id, changed_at)
            VALUES ($from, $cpu, $ram, $egress, $actor, $at)`,
          args: {
            $from: card.effectiveFrom,
            $cpu: card.cpuCoreHour,
            $ram: card.ramBlockHour,
            $egress: card.egressGb,
            $actor: card.actorId,
            $at: card.changedAt,
          },
        },
      ]);
    } catch (error) {
      if (error instanceof GuardFailedError)
        return { action: "conflict", replaced: [] };
      throw error;
    }
    return { action: "added", replaced: [] };
  }

  const guards = [
    guard(
      "rate-card-missing",
      "EXISTS (SELECT 1 FROM rate_cards WHERE effective_from = $replaceFrom)",
      { $replaceFrom: replaceFrom },
    ),
    ...(replaceFrom === card.effectiveFrom
      ? []
      : [
          guard(
            "rate-card-exists",
            "NOT EXISTS (SELECT 1 FROM rate_cards WHERE effective_from = $from)",
            { $from: card.effectiveFrom },
          ),
        ]),
  ];

  let results: Array<Array<Record<string, unknown>>>;
  try {
    results = await store.runBatch([
      ...guards,
      {
        sql: `SELECT effective_from AS effectiveFrom, cpu_core_hour AS cpuCoreHour, ram_block_hour AS ramBlockHour,
            egress_gb AS egressGb, actor_id AS actorId, changed_at AS changedAt
          FROM rate_cards WHERE effective_from = $replaceFrom ORDER BY effective_from`,
        args: { $replaceFrom: replaceFrom },
      },
      {
        sql: `INSERT INTO rate_card_events (occurred_at, actor_type, actor_id, kind, detail_json)
          SELECT $at, 'github', $actor, 'rate-card-replaced',
            json_object(
              'effectiveFrom', $from,
              'cpuCoreHour', $cpu,
              'ramBlockHour', $ram,
              'egressGb', $egress,
              'replacedEffectiveFroms', json_array($replaceFrom)
            )`,
        args: {
          $from: card.effectiveFrom,
          $replaceFrom: replaceFrom,
          $cpu: card.cpuCoreHour,
          $ram: card.ramBlockHour,
          $egress: card.egressGb,
          $actor: card.actorId,
          $at: card.changedAt,
        },
      },
      {
        sql: `INSERT INTO rate_card_history (
            effective_from, cpu_core_hour, ram_block_hour, egress_gb, actor_id, changed_at,
            status, retired_at, retired_by
          )
          SELECT effective_from, cpu_core_hour, ram_block_hour, egress_gb, actor_id, changed_at,
            'replaced', $at, $actor
          FROM rate_cards WHERE effective_from = $replaceFrom`,
        args: {
          $replaceFrom: replaceFrom,
          $at: card.changedAt,
          $actor: card.actorId,
        },
      },
      {
        sql: "DELETE FROM rate_cards WHERE effective_from = $replaceFrom",
        args: { $replaceFrom: replaceFrom },
      },
      {
        sql: `INSERT INTO rate_cards (effective_from, cpu_core_hour, ram_block_hour, egress_gb, actor_id, changed_at)
          VALUES ($from, $cpu, $ram, $egress, $actor, $at)`,
        args: {
          $from: card.effectiveFrom,
          $cpu: card.cpuCoreHour,
          $ram: card.ramBlockHour,
          $egress: card.egressGb,
          $actor: card.actorId,
          $at: card.changedAt,
        },
      },
    ]);
  } catch (error) {
    if (error instanceof GuardFailedError)
      return { action: "conflict", replaced: [] };
    throw error;
  }

  const superseded = results[guards.length]!;
  const replaced = superseded.map((row) => ({
    effectiveFrom: Number(row.effectiveFrom),
    cpuCoreHour: Number(row.cpuCoreHour),
    ramBlockHour: Number(row.ramBlockHour),
    egressGb: Number(row.egressGb),
    actorId: String(row.actorId),
    changedAt: Number(row.changedAt),
  }));
  return { action: "replaced", replaced };
}

/**
 * Retire an active custom rate card, archiving it into `rate_card_history` and
 * auditing the change in `budget_events`. Returns the retired card, or null if
 * no active custom card started at `effectiveFrom`.
 */
export async function retireRateCard(
  store: BatchRunner,
  input: { effectiveFrom: number; actorId: string; now: number },
): Promise<RateCard | null> {
  const [existing] = await store.runBatch([
    {
      sql: `SELECT effective_from AS effectiveFrom, cpu_core_hour AS cpuCoreHour, ram_block_hour AS ramBlockHour,
          egress_gb AS egressGb, actor_id AS actorId, changed_at AS changedAt
        FROM rate_cards WHERE effective_from = $from`,
      args: { $from: input.effectiveFrom },
    },
    {
      sql: `INSERT INTO rate_card_history (
          effective_from, cpu_core_hour, ram_block_hour, egress_gb, actor_id, changed_at,
          status, retired_at, retired_by
        )
        SELECT effective_from, cpu_core_hour, ram_block_hour, egress_gb, actor_id, changed_at,
          'retired', $now, $actor
        FROM rate_cards WHERE effective_from = $from`,
      args: {
        $from: input.effectiveFrom,
        $now: input.now,
        $actor: input.actorId,
      },
    },
    {
      sql: `INSERT INTO rate_card_events (occurred_at, actor_type, actor_id, kind, detail_json)
        SELECT $now, 'github', $actor, 'rate-card-retired',
          json_object(
            'effectiveFrom', effective_from,
            'cpuCoreHour', cpu_core_hour,
            'ramBlockHour', ram_block_hour,
            'egressGb', egress_gb
          )
        FROM rate_cards WHERE effective_from = $from`,
      args: {
        $from: input.effectiveFrom,
        $now: input.now,
        $actor: input.actorId,
      },
    },
    {
      sql: "DELETE FROM rate_cards WHERE effective_from = $from",
      args: { $from: input.effectiveFrom },
    },
  ]);

  const row = existing![0];
  if (!row) return null;
  return {
    effectiveFrom: Number(row.effectiveFrom),
    cpuCoreHour: Number(row.cpuCoreHour),
    ramBlockHour: Number(row.ramBlockHour),
    egressGb: Number(row.egressGb),
    actorId: String(row.actorId),
    changedAt: Number(row.changedAt),
  };
}

/**
 * Record the built-in Bunny default rate card version in SQLite. First boot
 * initializes the baseline quietly; subsequent changes to the built-in rates
 * or metadata record one `default-rate-card-updated` audit entry in
 * `budget_events` without duplicating across restarts or concurrent managers.
 */
export async function syncBuiltinRateCard(
  store: BatchRunner,
  card: BuiltinRateCardSnapshot,
  now: number,
): Promise<{
  status: "initialized" | "unchanged" | "updated";
  previous?: BuiltinRateCardSnapshot;
}> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT cpu_core_hour AS cpuCoreHour, ram_block_hour AS ramBlockHour, egress_gb AS egressGb,
        updated_at AS updatedAt, source
      FROM builtin_rate_card_state WHERE id = 'bunny-default'`,
    },
  ]);
  const current = rows![0];
  if (!current) {
    await store.runBatch([
      {
        sql: `INSERT INTO builtin_rate_card_state (id, cpu_core_hour, ram_block_hour, egress_gb, updated_at, source, synced_at)
        VALUES ('bunny-default', $cpu, $ram, $egress, $updatedAt, $source, $now)
        ON CONFLICT (id) DO NOTHING`,
        args: {
          $cpu: card.cpuCoreHour,
          $ram: card.ramBlockHour,
          $egress: card.egressGb,
          $updatedAt: card.updatedAt,
          $source: card.source,
          $now: now,
        },
      },
    ]);
    return { status: "initialized" };
  }
  const previous: BuiltinRateCardSnapshot = {
    id: "bunny-default",
    cpuCoreHour: Number(current.cpuCoreHour),
    ramBlockHour: Number(current.ramBlockHour),
    egressGb: Number(current.egressGb),
    updatedAt: String(current.updatedAt),
    source: String(current.source),
  };
  if (
    previous.cpuCoreHour === card.cpuCoreHour &&
    previous.ramBlockHour === card.ramBlockHour &&
    previous.egressGb === card.egressGb &&
    previous.updatedAt === card.updatedAt &&
    previous.source === card.source
  ) {
    return { status: "unchanged" };
  }
  const detail = JSON.stringify({
    id: card.id,
    cpuCoreHour: card.cpuCoreHour,
    ramBlockHour: card.ramBlockHour,
    egressGb: card.egressGb,
    updatedAt: card.updatedAt,
    source: card.source,
    previous: {
      cpuCoreHour: previous.cpuCoreHour,
      ramBlockHour: previous.ramBlockHour,
      egressGb: previous.egressGb,
      updatedAt: previous.updatedAt,
      source: previous.source,
    },
  });
  try {
    await store.runBatch([
      guard(
        "builtin-rate-card",
        `EXISTS (SELECT 1 FROM builtin_rate_card_state WHERE id = 'bunny-default'
          AND cpu_core_hour = $prevCpu AND ram_block_hour = $prevRam AND egress_gb = $prevEgress
          AND updated_at = $prevUpdatedAt AND source = $prevSource)`,
        {
          $prevCpu: previous.cpuCoreHour,
          $prevRam: previous.ramBlockHour,
          $prevEgress: previous.egressGb,
          $prevUpdatedAt: previous.updatedAt,
          $prevSource: previous.source,
        },
      ),
      {
        sql: `UPDATE builtin_rate_card_state
          SET cpu_core_hour = $cpu, ram_block_hour = $ram, egress_gb = $egress,
              updated_at = $updatedAt, source = $source, synced_at = $now
          WHERE id = 'bunny-default'`,
        args: {
          $cpu: card.cpuCoreHour,
          $ram: card.ramBlockHour,
          $egress: card.egressGb,
          $updatedAt: card.updatedAt,
          $source: card.source,
          $now: now,
        },
      },
      {
        sql: `INSERT INTO rate_card_events (occurred_at, actor_type, actor_id, kind, detail_json)
          VALUES ($now, 'system', 'manager', 'default-rate-card-updated', $detail)`,
        args: { $now: now, $detail: detail },
      },
    ]);
  } catch (error) {
    if (error instanceof GuardFailedError) return { status: "unchanged" };
    throw error;
  }
  return { status: "updated", previous };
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
const snapshotInsertChunk = 64;

export async function recordCostSnapshots(
  store: BatchRunner,
  lease: LeaseIdentity,
  snapshots: readonly CostSnapshot[],
  now: number,
): Promise<void> {
  const inserts: BatchStatement[] = [];
  for (
    let offset = 0;
    offset < snapshots.length;
    offset += snapshotInsertChunk
  ) {
    const chunk = snapshots.slice(offset, offset + snapshotInsertChunk);
    const args: Record<string, unknown> = {};
    const values = chunk
      .map((snapshot, index) => {
        args[`$app${index}`] = snapshot.appId;
        args[`$pool${index}`] = snapshot.poolId;
        args[`$at${index}`] = snapshot.observedAt;
        args[`$cost${index}`] = snapshot.monthlyCost;
        return `($app${index}, $pool${index}, $at${index}, $cost${index})`;
      })
      .join(", ");
    inserts.push({
      sql: `INSERT INTO cost_snapshots (app_id, pool_id, observed_at, monthly_cost) VALUES ${values}
        ON CONFLICT (app_id, observed_at) DO UPDATE SET monthly_cost = excluded.monthly_cost`,
      args,
    });
  }
  await store.runBatch([
    leaseGuard(lease),
    {
      sql: `INSERT INTO metric_watermarks (name, position) VALUES ('cost-snapshots:attempted', $now)
        ON CONFLICT (name) DO UPDATE SET position = excluded.position`,
      args: { $now: now },
    },
    ...inserts,
    {
      sql: "DELETE FROM cost_snapshots WHERE observed_at < $cutoff",
      args: { $cutoff: now - 400 * day },
    },
  ]);
}

/** When cost sampling was last attempted, whether or not any read succeeded. */
export async function lastCostSnapshotAttempt(
  store: BatchRunner,
): Promise<number | null> {
  const [rows] = await store.runBatch([
    {
      sql: "SELECT position AS at FROM metric_watermarks WHERE name = 'cost-snapshots:attempted'",
    },
  ]);
  const at = rows![0]?.at;
  return at === null || at === undefined ? null : Number(at);
}

export interface VolumeEstimate {
  from: number;
  through: number;
  gbHours: number | null;
  costMicrodollars: number | null;
  microdollarsPerGbMonth: number;
  unknownApps: number;
}

/** Price the requested volume capacity over each acknowledged app's lifetime.
 * Pool edits and pod restarts must not retroactively resize the allocation.
 * An accepted forced DELETE ends the estimate, but leaves a coverage gap in
 * its month. Earlier periods keep all of their previously confirmed hours. */
export async function readVolumeEstimate(
  store: BatchRunner,
  query: {
    poolIds: "*" | readonly string[];
    from: number;
    to: number;
    monthMs: number;
  },
): Promise<VolumeEstimate> {
  // Use equality for one pool. SQLite can otherwise prefer the fleet range
  // after ANALYZE because json_each does not expose the size of its input.
  const fleet = query.poolIds === "*";
  const single = !fleet && query.poolIds.length === 1;
  const scope = fleet
    ? ""
    : single
      ? "AND pool_id = $pools"
      : "AND pool_id IN (SELECT value FROM json_each($pools))";
  const [rows] = await store.runBatch([
    {
      sql: `SELECT total(volume_gb * max(0,
          min(coalesce(deleted_at, $to), $to) - max(app_acknowledged_at, $from))) AS gbMs,
        count(*) FILTER (WHERE volume_gb IS NULL OR app_acknowledged_at IS NULL
          OR (volume_end_unconfirmed = 1 AND deleted_at < $to)) AS unknownApps
      FROM runners
      WHERE (app_id IS NOT NULL OR deleted_at IS NULL)
        AND coalesce(app_acknowledged_at, created_at) < $to
        AND volume_gb IS NOT 0
        AND coalesce(deleted_at, 9223372036854775807) >= $from
        AND (deleted_at IS NOT $from OR volume_end_unconfirmed = 1)
        ${scope}`,
      args: {
        $from: query.from,
        $to: query.to,
        ...(fleet
          ? {}
          : {
              $pools: single ? query.poolIds[0] : JSON.stringify(query.poolIds),
            }),
      },
    },
  ]);
  const row = rows?.[0];
  if (!row) throw new Error("Missing volume aggregate");
  const gbMs = Number(row.gbMs);
  const unknownApps = Number(row.unknownApps);
  const missing = gbMs === 0 && unknownApps > 0;
  return {
    from: query.from,
    through: query.to,
    gbHours: missing ? null : gbMs / hour,
    costMicrodollars: missing
      ? null
      : Math.round(
          (gbMs / query.monthMs) * persistentVolumeMicrodollarsPerGbMonth,
        ),
    microdollarsPerGbMonth: persistentVolumeMicrodollarsPerGbMonth,
    unknownApps,
  };
}

/** Each app's newest sample in a period, for the given pools. Samples are never summed over time. */
export async function latestCostSnapshots(
  store: BatchRunner,
  query: { poolIds: "*" | readonly string[]; from: number; to: number },
): Promise<CostSnapshot[]> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT app_id AS appId, pool_id AS poolId, max(observed_at) AS observedAt, monthly_cost AS monthlyCost
      FROM cost_snapshots
      WHERE observed_at >= $from AND observed_at < $to
        AND ($all OR pool_id IN (SELECT value FROM json_each($pools)))
      GROUP BY app_id
      ORDER BY pool_id, app_id`,
      args: {
        $from: query.from,
        $to: query.to,
        $all: query.poolIds === "*" ? 1 : 0,
        $pools: JSON.stringify(query.poolIds === "*" ? [] : query.poolIds),
      },
    },
  ]);
  return rows!.map((row) => ({
    appId: String(row.appId),
    poolId: String(row.poolId),
    observedAt: Number(row.observedAt),
    monthlyCost: Number(row.monthlyCost),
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
): Promise<{
  pods: Array<{
    podId: string;
    poolId: string;
    region: string;
    size: string;
    activeFrom: number;
    activeUntil: number;
  }>;
  lastCollectedAt: number | null;
}> {
  // Each statement gets only the parameters it uses, as Bunny Database requires.
  const pools = {
    $all: query.poolIds === "*" ? 1 : 0,
    $pools: JSON.stringify(query.poolIds === "*" ? [] : query.poolIds),
  };
  const unconfirmed = `(r.state IN ('starting', 'ready', 'draining') AND coalesce((
    SELECT position FROM metric_watermarks WHERE name = 'collected:' || p.app_id), 0) <= p.last_seen_at + $confirm)`;
  const [pods, collected] = await store.runBatch([
    {
      sql: `SELECT p.pod_id AS podId, r.pool_id AS poolId, p.region AS region, coalesce(r.size_label, 'Unknown') AS size,
          p.first_seen_at AS firstSeenAt, p.last_seen_at AS lastSeenAt, ${unconfirmed} AS unconfirmed
        FROM pods AS p JOIN runners AS r ON r.runner_id = p.runner_id
        WHERE (p.last_seen_at >= $from - 60000 OR ${unconfirmed}) AND p.first_seen_at < $to
          AND ($all OR r.pool_id IN (SELECT value FROM json_each($pools)))`,
      args: {
        ...pools,
        $from: query.from,
        $to: query.to,
        $confirm: confirmAfterMs,
      },
    },
    {
      sql: `SELECT max(w.position) AS at FROM metric_watermarks AS w
        JOIN runners AS r ON r.app_id = substr(w.name, 11)
        WHERE w.name >= 'collected:' AND w.name < 'collected;'
          AND ($all OR r.pool_id IN (SELECT value FROM json_each($pools)))`,
      args: pools,
    },
  ]);
  const at = collected![0]?.at;
  return {
    pods: pods!.map((row) => ({
      podId: String(row.podId),
      poolId: String(row.poolId),
      region: String(row.region),
      size: String(row.size),
      activeFrom: Math.floor(Number(row.firstSeenAt) / minute) * minute,
      activeUntil:
        Number(row.unconfirmed) === 1
          ? query.to
          : Math.floor(Number(row.lastSeenAt) / minute) * minute + minute,
    })),
    lastCollectedAt: at === null || at === undefined ? null : Number(at),
  };
}

/**
 * Per pool, how many runners with an app have never had a successful collection: their usage is unknown,
 * so it can't count as zero.
 */
export async function unmeasuredApps(
  store: BatchRunner,
  poolIds: "*" | readonly string[],
  now: number,
): Promise<Map<string, number>> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT r.pool_id AS poolId, count(*) AS apps FROM runners AS r
      WHERE r.deleted_at IS NULL AND r.app_id IS NOT NULL AND r.state IN ('starting', 'ready', 'draining')
        AND NOT EXISTS (SELECT 1 FROM metric_watermarks WHERE name = 'collected:' || r.app_id)
        -- A runner created in the last few minutes simply hasn't had its first collection yet.
        AND r.created_at < $settled
        AND ($all OR r.pool_id IN (SELECT value FROM json_each($pools)))
      GROUP BY r.pool_id`,
      args: {
        $all: poolIds === "*" ? 1 : 0,
        $pools: JSON.stringify(poolIds === "*" ? [] : poolIds),
        $settled: now - 5 * 60_000,
      },
    },
  ]);
  return new Map(rows!.map((row) => [String(row.poolId), Number(row.apps)]));
}

export interface PodUsageRow {
  /** For memory, the pod's 64 MB block-minutes. */
  total: number | null;
  podId: string;
  poolId: string;
  region: string;
  size: string;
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
  query: {
    tier: PodUsageRow["tier"];
    poolIds: "*" | readonly string[];
    from: number;
    to: number;
  },
): Promise<PodUsageRow[]> {
  if (query.from >= query.to) return [];
  const [rows] = await store.runBatch([
    {
      sql: `SELECT b.scope_id AS podId, r.pool_id AS poolId, p.region AS region, coalesce(r.size_label, 'Unknown') AS size,
        b.metric AS metric, b.tier AS tier,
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
        $tier: query.tier,
        $from: query.from,
        $to: query.to,
        $all: query.poolIds === "*" ? 1 : 0,
        $pools: JSON.stringify(query.poolIds === "*" ? [] : query.poolIds),
      },
    },
  ]);
  return rows!.map((row) => ({
    podId: String(row.podId),
    poolId: String(row.poolId),
    region: String(row.region),
    size: String(row.size),
    metric: row.metric as PodUsageRow["metric"],
    tier: row.tier as PodUsageRow["tier"],
    bucketStart: Number(row.bucketStart),
    average: row.average === null ? null : Number(row.average),
    total: row.total === null ? null : Number(row.total),
    expectedMinutes: Number(row.expectedMinutes),
    completeMinutes: Number(row.completeMinutes),
    fetchedAt: Number(row.fetchedAt),
  }));
}

/**
 * Load all period estimation inputs in two batched roundtrips instead of seven
 * sequential queries: watermarks + rate cards + unmeasured apps first, then
 * hourly/five-minute buckets + pod lifetimes + last collected timestamp together.
 */
export async function readUsagePeriodInputs(
  store: BatchRunner,
  query: {
    poolIds: "*" | readonly string[];
    from: number;
    end: number;
    now: number;
  },
): Promise<{
  fiveMinuteMark: number | null;
  through: number;
  buckets: PodUsageRow[];
  pods: Array<{
    podId: string;
    poolId: string;
    region: string;
    size: string;
    activeFrom: number;
    activeUntil: number;
  }>;
  jobs: Array<{ poolId: string; size: string; jobs: number }>;
  lastCollectedAt: number | null;
  rateCards: RateCard[];
  unmeasured: Map<string, number>;
}> {
  const poolArgs = {
    $all: query.poolIds === "*" ? 1 : 0,
    $pools: JSON.stringify(query.poolIds === "*" ? [] : query.poolIds),
  };
  const [watermarks, rateRows, unmeasuredRows] = await store.runBatch([
    {
      sql: "SELECT name, position FROM metric_watermarks WHERE name IN ('rollup:five-minute', 'rollup:hourly')",
    },
    {
      sql: `SELECT effective_from AS effectiveFrom, cpu_core_hour AS cpuCoreHour, ram_block_hour AS ramBlockHour,
          egress_gb AS egressGb, actor_id AS actorId, changed_at AS changedAt
        FROM rate_cards ORDER BY effective_from`,
    },
    {
      sql: `SELECT r.pool_id AS poolId, count(*) AS apps FROM runners AS r
        WHERE r.deleted_at IS NULL AND r.app_id IS NOT NULL AND r.state IN ('starting', 'ready', 'draining')
          AND NOT EXISTS (SELECT 1 FROM metric_watermarks WHERE name = 'collected:' || r.app_id)
          AND r.created_at < $settled
          AND ($all OR r.pool_id IN (SELECT value FROM json_each($pools)))
        GROUP BY r.pool_id`,
      args: { ...poolArgs, $settled: query.now - 5 * 60_000 },
    },
  ]);
  const marks = new Map(
    watermarks!.map((row) => [String(row.name), Number(row.position)]),
  );
  const fiveMinuteMark = marks.get("rollup:five-minute") ?? null;
  const hourlyMark = marks.get("rollup:hourly") ?? query.from;
  const through = Math.max(
    query.from,
    Math.min(fiveMinuteMark ?? query.from, query.end, query.now),
  );
  const split = Math.max(
    query.from,
    Math.min(hourlyMark, Math.floor(through / hour) * hour),
  );

  const bucketSql = `SELECT b.scope_id AS podId, r.pool_id AS poolId, p.region AS region, coalesce(r.size_label, 'Unknown') AS size,
      b.metric AS metric, b.tier AS tier,
      b.bucket_start AS bucketStart, b.average AS average, b.total AS total, b.expected_minutes AS expectedMinutes,
      b.complete_minutes AS completeMinutes, b.fetched_at AS fetchedAt
    FROM metric_buckets AS b
    JOIN pods AS p ON p.pod_id = b.scope_id
    JOIN runners AS r ON r.runner_id = p.runner_id
    WHERE b.scope_kind = 'pod' AND b.tier = $tier
      AND b.metric IN ('cpuCores', 'ramBytes', 'outboundBytes')
      AND b.bucket_start >= $from AND b.bucket_start < $to
      AND ($all OR r.pool_id IN (SELECT value FROM json_each($pools)))`;
  const unconfirmed = `(r.state IN ('starting', 'ready', 'draining') AND coalesce((
    SELECT position FROM metric_watermarks WHERE name = 'collected:' || p.app_id), 0) <= p.last_seen_at + $confirm)`;

  const statements: BatchStatement[] = [];
  const hourlyIdx =
    query.from < split
      ? statements.push({
          sql: bucketSql,
          args: { ...poolArgs, $tier: "hourly", $from: query.from, $to: split },
        }) - 1
      : -1;
  const fiveIdx =
    split < through
      ? statements.push({
          sql: bucketSql,
          args: {
            ...poolArgs,
            $tier: "five-minute",
            $from: split,
            $to: through,
          },
        }) - 1
      : -1;
  const podsIdx =
    statements.push({
      sql: `SELECT p.pod_id AS podId, r.pool_id AS poolId, p.region AS region, coalesce(r.size_label, 'Unknown') AS size,
        p.first_seen_at AS firstSeenAt, p.last_seen_at AS lastSeenAt, ${unconfirmed} AS unconfirmed
      FROM pods AS p JOIN runners AS r ON r.runner_id = p.runner_id
      WHERE (p.last_seen_at >= $from - 60000 OR ${unconfirmed}) AND p.first_seen_at < $to
        AND ($all OR r.pool_id IN (SELECT value FROM json_each($pools)))`,
      args: {
        ...poolArgs,
        $from: query.from,
        $to: through,
        $confirm: confirmAfterMs,
      },
    }) - 1;
  const collectedIdx =
    statements.push({
      sql: `SELECT max(w.position) AS at FROM metric_watermarks AS w
      JOIN runners AS r ON r.app_id = substr(w.name, 11)
      WHERE w.name >= 'collected:' AND w.name < 'collected;'
        AND ($all OR r.pool_id IN (SELECT value FROM json_each($pools)))`,
      args: poolArgs,
    }) - 1;
  const jobsIdx =
    statements.push({
      sql: `SELECT a.pool_id AS poolId, coalesce(a.size_label, r.size_label, 'Unknown') AS size, count(*) AS jobs
      FROM analytics_jobs AS a LEFT JOIN runners AS r ON r.runner_id = a.runner_id
      WHERE a.finished_at >= $from AND a.finished_at < $to
        AND ($all OR a.pool_id IN (SELECT value FROM json_each($pools)))
      GROUP BY a.pool_id, coalesce(a.size_label, r.size_label, 'Unknown')`,
      args: {
        ...poolArgs,
        $from: query.from,
        $to: Math.min(query.end, query.now),
      },
    }) - 1;

  const results = await store.runBatch(statements);
  const mapBucket = (row: Record<string, unknown>): PodUsageRow => ({
    podId: String(row.podId),
    poolId: String(row.poolId),
    region: String(row.region),
    size: String(row.size),
    metric: row.metric as PodUsageRow["metric"],
    tier: row.tier as PodUsageRow["tier"],
    bucketStart: Number(row.bucketStart),
    average: row.average === null ? null : Number(row.average),
    total: row.total === null ? null : Number(row.total),
    expectedMinutes: Number(row.expectedMinutes),
    completeMinutes: Number(row.completeMinutes),
    fetchedAt: Number(row.fetchedAt),
  });
  const buckets: PodUsageRow[] = [
    ...(hourlyIdx >= 0 ? results[hourlyIdx]!.map(mapBucket) : []),
    ...(fiveIdx >= 0 ? results[fiveIdx]!.map(mapBucket) : []),
  ];
  const at = results[collectedIdx]![0]?.at;
  return {
    fiveMinuteMark,
    through,
    buckets,
    pods: results[podsIdx]!.map((row) => ({
      podId: String(row.podId),
      poolId: String(row.poolId),
      region: String(row.region),
      size: String(row.size),
      activeFrom: Math.floor(Number(row.firstSeenAt) / minute) * minute,
      activeUntil:
        Number(row.unconfirmed) === 1
          ? through
          : Math.floor(Number(row.lastSeenAt) / minute) * minute + minute,
    })),
    jobs: results[jobsIdx]!.map((row) => ({
      poolId: String(row.poolId),
      size: String(row.size),
      jobs: Number(row.jobs ?? 0),
    })),
    lastCollectedAt: at === null || at === undefined ? null : Number(at),
    rateCards: rateRows!.map((row) => ({
      effectiveFrom: Number(row.effectiveFrom),
      cpuCoreHour: Number(row.cpuCoreHour),
      ramBlockHour: Number(row.ramBlockHour),
      egressGb: Number(row.egressGb),
      actorId: String(row.actorId),
      changedAt: Number(row.changedAt),
    })),
    unmeasured: new Map(
      unmeasuredRows!.map((row) => [String(row.poolId), Number(row.apps)]),
    ),
  };
}

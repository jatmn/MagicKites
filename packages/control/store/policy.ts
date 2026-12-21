import type { RoutingBackendId } from "./contracts";
import { parseStoredScalingPolicy } from "../activity/policy.ts";
import {
  guard,
  GuardFailedError,
  type BatchRow,
  type BatchRunner,
} from "./batch";

export const fleetStopReason = "fleet-stop";
/** Force stop all runners: a fleet stop whose drains remove busy and paused runners at once. */
export const fleetForceStopReason = "fleet-force-stop";
export const fleetStopPredicate = `override_kind IS 'stop' AND override_until IS NULL
  AND (stop_reason IS '${fleetStopReason}' OR stop_reason IS '${fleetForceStopReason}')`;

const currentMode = (
  id: string,
) => `(SELECT CASE WHEN json_valid(scaling_json) THEN json_extract(scaling_json, '$.mode') END
    FROM capacity_policy WHERE scope_kind = 'pool' AND scope_id = ${id} ORDER BY revision DESC LIMIT 1)`;

const proposedMode = (scalingJson?: string) =>
  scalingJson === undefined
    ? currentMode("$poolId")
    : "json_extract($scaling, '$.mode')";

/** The source and destination remain occupied until the last old runner leaves.
 * Agents listen by key, while the API identifies queues by ID. */
export const activePoolQueues = `(
  WITH moving AS (
    SELECT DISTINCT pool_id, json_extract(previous_queue_json, '$.clusterId') AS cluster_id,
      json_extract(previous_queue_json, '$.queueId') AS queue_id, json_extract(previous_queue_json, '$.queueKey') AS queue_key
    FROM runners WHERE deleted_at IS NULL AND previous_queue_json IS NOT NULL
  )
  SELECT pool_id, cluster_id, queue_id, queue_key, pool_id IN (SELECT pool_id FROM moving) AS reserved
    FROM pools WHERE archived_at IS NULL AND cluster_id IS NOT NULL AND queue_id IS NOT NULL
  UNION ALL SELECT pool_id, cluster_id, queue_id, queue_key, 1 FROM moving
)`;

/** Resolve ownership across the installation before applying dashboard grants.
 * A queue key may be shared by different clusters, or an ID by fixed pools. */
export const ownedJobQueues = `(
  SELECT pool_id AS poolId, lower(queue_id) AS queueId, queue_key AS queueKey,
    count(*) OVER (PARTITION BY lower(queue_id)) AS idOwners,
    count(*) OVER (PARTITION BY queue_key) AS keyOwners
  FROM ${activePoolQueues}
)`;

/** Queue demand belongs to a single pool. Check both sides inside the write transaction. */
export function queueAssignmentGuard(
  poolId: string,
  change: {
    clusterId?: string | null;
    queueId?: string | null;
    queueKey?: string | null;
    scalingJson?: string;
  },
  rolling = false,
) {
  // A live move needs exclusive use of both queues until the last old app leaves.
  // A policy-only edit must always be able to leave Queue mode on an already shared queue.
  const mode = proposedMode(change.scalingJson);
  return guard(
    "queue-in-use",
    `NOT EXISTS (
    WITH requested AS (
      SELECT coalesce($cluster, (SELECT cluster_id FROM pools WHERE pool_id = $poolId)) AS cluster_id,
        coalesce($queue, (SELECT queue_id FROM pools WHERE pool_id = $poolId)) AS queue_id, $queueKey AS queue_key
      UNION ALL SELECT cluster_id, queue_id, queue_key FROM pools WHERE $roll = 1 AND pool_id = $poolId
    )
    SELECT 1 FROM ${activePoolQueues} AS other JOIN requested
      ON other.cluster_id = requested.cluster_id COLLATE NOCASE
        AND (other.queue_id = requested.queue_id COLLATE NOCASE
          OR (($roll = 1 OR other.reserved) AND other.queue_key = requested.queue_key COLLATE NOCASE))
    WHERE other.pool_id <> $poolId AND ($roll = 1 OR ${mode} = 'queue'
      OR ($queue IS NOT NULL AND (other.reserved OR ${currentMode("other.pool_id")} = 'queue')))
  )`,
    {
      $poolId: poolId,
      $roll: rolling ? 1 : 0,
      $cluster: change.clusterId ?? null,
      $queue: change.queueId ?? null,
      $queueKey: change.queueKey ?? null,
      ...(change.scalingJson === undefined
        ? {}
        : { $scaling: change.scalingJson }),
    },
  );
}

/** Settings and power changes share the same pool-scoped Activity read. */
export const poolSettingsEvents = `(
  SELECT pool_id, occurred_at, actor_type, actor_id, kind, before_json, after_json, rowid AS event_order FROM pool_events
  UNION ALL
  SELECT pool_id, occurred_at, 'github', actor_id, CASE WHEN power_off = 1 THEN 'power-off' ELSE 'power-on' END,
    json_object('off', 1 - power_off), json_object('off', power_off), rowid
  FROM pool_power_events
)`;

/** A pool's editable settings: schedule, override and the current capacity policy revision. */
export interface PoolPolicy {
  routingBackend?: RoutingBackendId;
  poolId: string;
  /** The pool settings revision that schedule and override edits must name. */
  revision: number;
  scheduleJson: string | null;
  override: {
    kind: "open" | "stop";
    count: number | null;
    until: number | null;
  } | null;
  fleetStop: boolean;
  powerOff: boolean;
  /** The capacity policy revision that limit and scaling edits must name. */
  policyRevision: number;
  adminCeiling: number | null;
  operatingMaximum: number | null;
  scalingJson: string | null;
  changedBy: string | null;
  changedAt: number | null;
}

const int = (value: unknown) =>
  value === null || value === undefined ? null : Number(value);

const poolPolicySql = `SELECT p.pool_id AS poolId, p.revision, p.schedule_json AS scheduleJson, p.override_kind AS overrideKind,
    p.override_count AS overrideCount, p.override_until AS overrideUntil, (${fleetStopPredicate}) AS fleetStop,
    p.power_off AS powerOff, p.routing_backend AS routingBackend,
    c.revision AS policyRevision, c.admin_ceiling AS adminCeiling, c.operating_maximum AS operatingMaximum,
    c.scaling_json AS scalingJson, c.actor_type || ':' || c.actor_id AS changedBy, c.changed_at AS changedAt
  FROM pools AS p
  LEFT JOIN capacity_policy AS c ON c.scope_kind = 'pool' AND c.scope_id = p.pool_id
    AND c.revision = (SELECT max(revision) FROM capacity_policy WHERE scope_kind = 'pool' AND scope_id = p.pool_id)
  WHERE p.pool_id = $poolId AND p.archived_at IS NULL`;

const poolEventsSql = `SELECT occurredAt, actorType, actorId, kind, beforeJson, afterJson FROM (
    SELECT occurredAt, actorType, actorId, kind, beforeJson, afterJson, eventOrder FROM (
      SELECT occurred_at AS occurredAt, actor_type AS actorType, actor_id AS actorId, kind, before_json AS beforeJson,
          after_json AS afterJson, rowid AS eventOrder
        FROM pool_events WHERE pool_id = $poolId ORDER BY occurred_at DESC, rowid DESC LIMIT $limit
    )
    UNION ALL
    SELECT occurredAt, actorType, actorId, kind, beforeJson, afterJson, eventOrder FROM (
      SELECT occurred_at AS occurredAt, 'github' AS actorType, actor_id AS actorId,
          CASE WHEN power_off = 1 THEN 'power-off' ELSE 'power-on' END AS kind,
          json_object('off', 1 - power_off) AS beforeJson, json_object('off', power_off) AS afterJson, rowid AS eventOrder
        FROM pool_power_events WHERE pool_id = $poolId ORDER BY occurred_at DESC, rowid DESC LIMIT $limit
    )
  ) ORDER BY occurredAt DESC, eventOrder DESC LIMIT $limit`;

function parsePoolPolicy(row: BatchRow): PoolPolicy {
  return {
    poolId: String(row.poolId),
    revision: Number(row.revision),
    routingBackend: row.routingBackend as RoutingBackendId,
    scheduleJson:
      typeof row.scheduleJson === "string" ? row.scheduleJson : null,
    override:
      row.overrideKind === "open" || row.overrideKind === "stop"
        ? {
            kind: row.overrideKind,
            count: int(row.overrideCount),
            until: int(row.overrideUntil),
          }
        : null,
    fleetStop: Number(row.fleetStop) === 1,
    powerOff: row.powerOff === 1,
    policyRevision:
      row.policyRevision === null || row.policyRevision === undefined
        ? 0
        : Number(row.policyRevision),
    adminCeiling: int(row.adminCeiling),
    operatingMaximum: int(row.operatingMaximum),
    scalingJson: typeof row.scalingJson === "string" ? row.scalingJson : null,
    changedBy:
      row.changedBy === null || row.changedBy === undefined
        ? null
        : String(row.changedBy),
    changedAt: int(row.changedAt),
  };
}

function parsePoolEvent(row: BatchRow) {
  return {
    occurredAt: Number(row.occurredAt),
    actor: `${row.actorType}:${row.actorId}`,
    kind: String(row.kind),
    before: JSON.parse(String(row.beforeJson)),
    after: JSON.parse(String(row.afterJson)),
  };
}

export type PoolScalingMode = "queue" | "fixed" | "activity" | "invalid" | null;

export interface PoolPolicySummary {
  readonly scalingMode: PoolScalingMode;
  readonly effectiveOperatingMaximum: number;
  readonly limitingPolicy: "adminCeiling" | "operatingMaximum" | "both" | null;
}

const poolPolicySummariesSql = `SELECT p.pool_id AS poolId, c.admin_ceiling AS adminCeiling,
    c.operating_maximum AS operatingMaximum, c.scaling_json AS scalingJson
  FROM pools AS p
  LEFT JOIN capacity_policy AS c ON c.scope_kind = 'pool' AND c.scope_id = p.pool_id
    AND c.revision = (SELECT max(revision) FROM capacity_policy WHERE scope_kind = 'pool' AND scope_id = p.pool_id)
  WHERE p.archived_at IS NULL AND ($all = 1 OR p.pool_id IN (SELECT value FROM json_each($pools)))`;

export function poolPolicySummariesStatement(poolIds: "*" | readonly string[]) {
  return {
    sql: poolPolicySummariesSql,
    args: {
      $all: poolIds === "*" ? 1 : 0,
      $pools: JSON.stringify(poolIds === "*" ? [] : poolIds),
    },
  };
}

export function parsePoolPolicySummaries(
  rows: readonly Record<string, unknown>[],
): Map<string, PoolPolicySummary> {
  const summaries = new Map<string, PoolPolicySummary>();
  for (const row of rows) {
    const ceiling = int(row.adminCeiling) ?? 0;
    const operatingMaximum = int(row.operatingMaximum);
    const effectiveOperatingMaximum = Math.min(
      operatingMaximum ?? ceiling,
      ceiling,
    );
    let scalingMode: PoolScalingMode = null;
    if (typeof row.scalingJson === "string") {
      try {
        scalingMode = parseStoredScalingPolicy(row.scalingJson).mode;
      } catch {
        scalingMode = "invalid";
      }
    }
    const limitingPolicy =
      int(row.adminCeiling) === null
        ? null
        : operatingMaximum === null || operatingMaximum > ceiling
          ? "adminCeiling"
          : operatingMaximum < ceiling
            ? "operatingMaximum"
            : "both";
    summaries.set(String(row.poolId), {
      scalingMode,
      effectiveOperatingMaximum,
      limitingPolicy,
    });
  }
  return summaries;
}

/** Read each selected pool's effective operating maximum and scaling mode for fleet views. */
export async function readPoolPolicySummaries(
  store: BatchRunner,
  poolIds: "*" | readonly string[],
): Promise<Map<string, PoolPolicySummary>> {
  const [rows] = await store.runBatch([poolPolicySummariesStatement(poolIds)]);
  return parsePoolPolicySummaries(rows!);
}

export async function readPoolPolicy(
  store: BatchRunner,
  poolId: string,
): Promise<PoolPolicy | null> {
  const [pools] = await store.runBatch([
    { sql: poolPolicySql, args: { $poolId: poolId } },
  ]);
  const pool = pools![0];
  return pool ? parsePoolPolicy(pool) : null;
}

/** Read a pool's settings policy and latest history events in a single batch snapshot. */
export async function readPoolPolicyWithEvents(
  store: BatchRunner,
  poolId: string,
  limit = 20,
) {
  const [pools, events] = await store.runBatch([
    { sql: poolPolicySql, args: { $poolId: poolId } },
    { sql: poolEventsSql, args: { $poolId: poolId, $limit: limit } },
  ]);
  const pool = pools![0];
  if (!pool) return null;
  return {
    policy: parsePoolPolicy(pool),
    events: events!.map(parsePoolEvent),
  };
}

/**
 * Replace a pool's schedule and manual override if they are still what the
 * editor read, and record who changed them. Operations also advance the
 * pool revision, so the check compares the settings themselves.
 */
export async function setPoolAvailability(
  store: BatchRunner,
  change: {
    poolId: string;
    expected: Pick<PoolPolicy, "scheduleJson" | "override" | "fleetStop">;
    scheduleJson: string | null;
    override: PoolPolicy["override"];
    kind: "schedule" | "override";
    actorId: string;
    now: number;
  },
): Promise<boolean> {
  const { expected } = change;
  try {
    await store.runBatch([
      {
        sql: `UPDATE pools SET schedule_json = $schedule, override_kind = $kind, override_count = $count,
            override_until = $until, revision = revision + 1,
            stop_reason = CASE WHEN $scheduleEdit THEN stop_reason END,
            stop_intent_at = CASE WHEN $scheduleEdit THEN stop_intent_at END
          WHERE pool_id = $poolId AND archived_at IS NULL AND schedule_json IS $oldSchedule AND override_kind IS $oldKind
            AND override_count IS $oldCount AND override_until IS $oldUntil
            AND (${fleetStopPredicate}) IS $oldFleetStop`,
        args: {
          $poolId: change.poolId,
          $schedule: change.scheduleJson,
          $kind: change.override?.kind ?? null,
          $count: change.override?.count ?? null,
          $until: change.override?.until ?? null,
          $oldSchedule: expected.scheduleJson,
          $oldKind: expected.override?.kind ?? null,
          $oldCount: expected.override?.count ?? null,
          $oldUntil: expected.override?.until ?? null,
          $scheduleEdit: change.kind === "schedule" ? 1 : 0,
          $oldFleetStop: expected.fleetStop ? 1 : 0,
        },
      },
      guard("settings", "changes() = 1"),
      {
        sql: `INSERT INTO pool_events (pool_id, occurred_at, actor_type, actor_id, kind, before_json, after_json)
          VALUES ($poolId, $now, 'github', $actor, $eventKind, $before, $after)`,
        args: {
          $poolId: change.poolId,
          $now: change.now,
          $actor: change.actorId,
          $eventKind: change.kind,
          $before: JSON.stringify({
            schedule:
              expected.scheduleJson && JSON.parse(expected.scheduleJson),
            override: expected.override,
          }),
          $after: JSON.stringify({
            schedule: change.scheduleJson && JSON.parse(change.scheduleJson),
            override: change.override,
          }),
        },
      },
    ]);
  } catch (error) {
    if (error instanceof GuardFailedError) return false;
    throw error;
  }
  return true;
}

/**
 * Turn a pool on or off: record the transition, apply it, and when the pool turns off supersede its pending
 * scale-ups. The power switch and pool deletion both use these statements, so the two stay alike. `where`
 * narrows the pool row the transition applies to, with any arguments it needs in `args`.
 */
export function poolPowerStatements({
  poolId,
  off,
  actorId,
  now,
  where,
  args: extra,
}: {
  poolId: string;
  off: boolean;
  actorId: string;
  now: number;
  where: string;
  args?: Record<string, string | number>;
}) {
  const match = `pool_id = $poolId AND ${where} AND power_off <> $off`;
  return [
    {
      // Record a real transition before its guarded update, in the same transaction.
      sql: `INSERT INTO pool_power_events (pool_id, occurred_at, actor_id, power_off)
        SELECT pool_id, $now, $actor, $off FROM pools WHERE ${match}`,
      args: {
        ...extra,
        $poolId: poolId,
        $off: Number(off),
        $now: now,
        $actor: actorId,
      },
    },
    {
      sql: `UPDATE pools SET power_off = $off, revision = revision + 1 WHERE ${match}`,
      args: { ...extra, $poolId: poolId, $off: Number(off) },
    },
    {
      sql: `UPDATE operations SET deadline = min(deadline, $now), next_at = min(next_at, $now), reason = 'superseded'
        WHERE changes() = 1 AND $off = 1 AND pool_id = $poolId AND finished_at IS NULL
          AND kind IN ('scale', 'replace-runner')
          AND json_extract(target_json, '$.shutdown') IS NOT 1`,
      args: { $poolId: poolId, $off: Number(off), $now: now },
    },
  ];
}

/**
 * Change the hold and shorten superseded actions without discarding provider readback.
 * A saved change also returns the scaling policy stored when it committed.
 */
export async function setPoolPower(
  store: BatchRunner,
  poolId: string,
  revision: number,
  off: boolean,
  actorId: string,
  now: number,
): Promise<
  | { outcome: "saved"; scalingJson: string | null }
  | "not-found"
  | "revision-conflict"
  | "pool-deleting"
> {
  try {
    const results = await store.runBatch([
      guard(
        "not-found",
        "EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND archived_at IS NULL)",
        { $poolId: poolId },
      ),
      guard(
        "revision-conflict",
        "EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND revision = $revision)",
        { $poolId: poolId, $revision: revision },
      ),
      // A pool being deleted stays off until it is archived.
      guard(
        "pool-deleting",
        "$off = 1 OR NOT EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND delete_requested_at IS NOT NULL)",
        { $poolId: poolId, $off: Number(off) },
      ),
      ...poolPowerStatements({
        poolId,
        off,
        actorId,
        now,
        where: "revision = $revision",
        args: { $revision: revision },
      }),
      {
        sql: `SELECT scaling_json AS scalingJson FROM capacity_policy
          WHERE scope_kind = 'pool' AND scope_id = $poolId ORDER BY revision DESC LIMIT 1`,
        args: { $poolId: poolId },
      },
    ]);
    const scalingJson = results.at(-1)?.[0]?.scalingJson;
    return {
      outcome: "saved",
      scalingJson: typeof scalingJson === "string" ? scalingJson : null,
    };
  } catch (error) {
    if (
      error instanceof GuardFailedError &&
      (error.guard === "revision-conflict" ||
        error.guard === "not-found" ||
        error.guard === "pool-deleting")
    )
      return error.guard;
    throw error;
  }
}

/**
 * Record a new pool capacity revision from the current one with some fields
 * changed, if the editor saw the current revision. Every revision is kept.
 */
export async function setPoolCapacity(
  store: BatchRunner,
  change: {
    poolId: string;
    expectedRevision: number;
    adminCeiling?: number;
    operatingMaximum?: number;
    scalingJson?: string;
    actorId: string;
    now: number;
  },
): Promise<number | null> {
  try {
    await store.runBatch([
      guard(
        "revision",
        `EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND archived_at IS NULL)
        AND coalesce((SELECT max(revision) FROM capacity_policy WHERE scope_kind = 'pool' AND scope_id = $poolId), 0) = $expected`,
        { $poolId: change.poolId, $expected: change.expectedRevision },
      ),
      ...(change.scalingJson !== undefined
        ? [queueAssignmentGuard(change.poolId, change)]
        : []),
      {
        sql: `WITH latest AS (
            SELECT admin_ceiling, operating_maximum, scaling_json
            FROM capacity_policy
            WHERE scope_kind = 'pool' AND scope_id = $poolId
            ORDER BY revision DESC LIMIT 1
          ),
          resolved AS (
            SELECT
              coalesce($ceiling, latest.admin_ceiling) AS ceiling,
              coalesce($operating, latest.operating_maximum) AS operating,
              coalesce($scaling, latest.scaling_json) AS scaling
            FROM (SELECT 1) LEFT JOIN latest ON 1 = 1
          )
          INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, operating_maximum, scaling_json,
              actor_type, actor_id, changed_at)
          SELECT 'pool', $poolId, $expected + 1, ceiling,
            -- A lowered ceiling also lowers the Manager's operating maximum; history keeps the old value.
            -- SQLite's min() is NULL if either side is, so treat a missing side as no limit.
            CASE
              WHEN ceiling IS NULL THEN operating
              WHEN operating IS NULL THEN NULL
              ELSE min(operating, ceiling)
            END,
            scaling,
            'github', $actor, $now
          FROM resolved`,
        args: {
          $poolId: change.poolId,
          $expected: change.expectedRevision,
          $ceiling: change.adminCeiling ?? null,
          $operating: change.operatingMaximum ?? null,
          $scaling: change.scalingJson ?? null,
          $actor: change.actorId,
          $now: change.now,
        },
      },
      // Advance the pool revision too, so an operation computed from the old policy, such as one a
      // control-loop pass is about to submit, fails admission.
      {
        sql: "UPDATE pools SET revision = revision + 1 WHERE pool_id = $poolId",
        args: { $poolId: change.poolId },
      },
    ]);
  } catch (error) {
    if (error instanceof GuardFailedError && error.guard === "revision")
      return null;
    throw error;
  }
  return change.expectedRevision + 1;
}

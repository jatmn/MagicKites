import { guard, GuardFailedError, type BatchRunner } from "./batch";

export const fleetStopReason = "fleet-stop";
export const fleetStopPredicate = `override_kind IS 'stop' AND override_until IS NULL AND stop_reason IS '${fleetStopReason}'`;

/** Queue demand belongs to a single pool. Check both sides inside the write transaction. */
export function queueAssignmentGuard(poolId: string, change: { clusterId?: string; queueId?: string; scalingJson?: string }) {
  const currentMode = (id: string) => `(SELECT CASE WHEN json_valid(scaling_json) THEN json_extract(scaling_json, '$.mode') END
    FROM capacity_policy WHERE scope_kind = 'pool' AND scope_id = ${id} ORDER BY revision DESC LIMIT 1)`;
  // A policy-only edit must always be able to leave Queue mode on an already shared queue.
  const mode = change.scalingJson === undefined ? currentMode("$poolId") : "json_extract($scaling, '$.mode')";
  return guard("queue-in-use", `NOT EXISTS (
    SELECT 1 FROM pools AS other
    WHERE other.pool_id <> $poolId AND other.archived_at IS NULL
      AND other.cluster_id = coalesce($cluster, (SELECT cluster_id FROM pools WHERE pool_id = $poolId)) COLLATE NOCASE
      AND other.queue_id = coalesce($queue, (SELECT queue_id FROM pools WHERE pool_id = $poolId)) COLLATE NOCASE
      AND (${mode} = 'queue' OR ($queue IS NOT NULL AND ${currentMode("other.pool_id")} = 'queue'))
  )`, {
    $poolId: poolId, $cluster: change.clusterId ?? null, $queue: change.queueId ?? null,
    ...(change.scalingJson === undefined ? {} : { $scaling: change.scalingJson }),
  });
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
  poolId: string;
  /** The pool settings revision that schedule and override edits must name. */
  revision: number;
  scheduleJson: string | null;
  override: { kind: "open" | "stop"; count: number | null; until: number | null } | null;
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

const int = (value: unknown) => value === null || value === undefined ? null : Number(value);

export async function readPoolPolicy(store: BatchRunner, poolId: string): Promise<PoolPolicy | null> {
  const [pools, policies] = await store.runBatch([
    {
      sql: `SELECT pool_id AS poolId, revision, schedule_json AS scheduleJson, override_kind AS overrideKind,
          override_count AS overrideCount, override_until AS overrideUntil, (${fleetStopPredicate}) AS fleetStop, power_off AS powerOff
        FROM pools WHERE pool_id = $poolId AND archived_at IS NULL`,
      args: { $poolId: poolId },
    },
    {
      sql: `SELECT revision, admin_ceiling AS adminCeiling, operating_maximum AS operatingMaximum,
          scaling_json AS scalingJson, actor_type || ':' || actor_id AS changedBy, changed_at AS changedAt
        FROM capacity_policy WHERE scope_kind = 'pool' AND scope_id = $poolId ORDER BY revision DESC LIMIT 1`,
      args: { $poolId: poolId },
    },
  ]);
  const pool = pools![0];
  if (!pool) return null;
  const policy = policies![0];
  return {
    poolId: String(pool.poolId),
    revision: Number(pool.revision),
    scheduleJson: typeof pool.scheduleJson === "string" ? pool.scheduleJson : null,
    override: pool.overrideKind === "open" || pool.overrideKind === "stop"
      ? { kind: pool.overrideKind, count: int(pool.overrideCount), until: int(pool.overrideUntil) }
      : null,
    fleetStop: Number(pool.fleetStop) === 1,
    powerOff: pool.powerOff === 1,
    policyRevision: policy ? Number(policy.revision) : 0,
    adminCeiling: policy ? int(policy.adminCeiling) : null,
    operatingMaximum: policy ? int(policy.operatingMaximum) : null,
    scalingJson: policy && typeof policy.scalingJson === "string" ? policy.scalingJson : null,
    changedBy: policy ? String(policy.changedBy) : null,
    changedAt: policy ? int(policy.changedAt) : null,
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
          $poolId: change.poolId, $schedule: change.scheduleJson,
          $kind: change.override?.kind ?? null, $count: change.override?.count ?? null, $until: change.override?.until ?? null,
          $oldSchedule: expected.scheduleJson, $oldKind: expected.override?.kind ?? null,
          $oldCount: expected.override?.count ?? null, $oldUntil: expected.override?.until ?? null,
          $scheduleEdit: change.kind === "schedule" ? 1 : 0, $oldFleetStop: expected.fleetStop ? 1 : 0,
        },
      },
      guard("settings", "changes() = 1"),
      {
        sql: `INSERT INTO pool_events (pool_id, occurred_at, actor_type, actor_id, kind, before_json, after_json)
          VALUES ($poolId, $now, 'github', $actor, $eventKind, $before, $after)`,
        args: {
          $poolId: change.poolId, $now: change.now, $actor: change.actorId, $eventKind: change.kind,
          $before: JSON.stringify({ schedule: expected.scheduleJson && JSON.parse(expected.scheduleJson), override: expected.override }),
          $after: JSON.stringify({ schedule: change.scheduleJson && JSON.parse(change.scheduleJson), override: change.override }),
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
 * Change the hold and shorten superseded actions without discarding provider readback.
 * A saved change also returns the scaling policy stored when it committed.
 */
export async function setPoolPower(
  store: BatchRunner, poolId: string, revision: number, off: boolean, actorId: string, now: number,
): Promise<{ outcome: "saved"; scalingJson: string | null } | "not-found" | "revision-conflict"> {
  const args = { $poolId: poolId, $revision: revision, $off: Number(off), $now: now };
  try {
    const results = await store.runBatch([
      guard("not-found", "EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND archived_at IS NULL)", { $poolId: poolId }),
      guard("revision-conflict", "EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND revision = $revision)",
        { $poolId: poolId, $revision: revision }),
      {
        // Record a real transition before its guarded update, in the same transaction.
        sql: `INSERT INTO pool_power_events (pool_id, occurred_at, actor_id, power_off)
          SELECT pool_id, $now, $actor, $off FROM pools WHERE pool_id = $poolId AND power_off <> $off`,
        args: { $poolId: poolId, $off: Number(off), $now: now, $actor: actorId },
      },
      {
        sql: `UPDATE pools SET power_off = $off, revision = revision + 1
          WHERE pool_id = $poolId AND revision = $revision AND power_off <> $off`,
        args: { $poolId: poolId, $revision: revision, $off: Number(off) },
      },
      {
        sql: `UPDATE operations SET deadline = min(deadline, $now), next_at = min(next_at, $now), reason = 'superseded'
          WHERE changes() = 1 AND $off = 1 AND pool_id = $poolId AND finished_at IS NULL
            AND kind IN ('scale', 'replace-runner')
            AND json_extract(target_json, '$.shutdown') IS NOT 1`,
        args: { $poolId: args.$poolId, $off: args.$off, $now: args.$now },
      },
      {
        sql: `SELECT scaling_json AS scalingJson FROM capacity_policy
          WHERE scope_kind = 'pool' AND scope_id = $poolId ORDER BY revision DESC LIMIT 1`,
        args: { $poolId: poolId },
      },
    ]);
    const scalingJson = results.at(-1)?.[0]?.scalingJson;
    return { outcome: "saved", scalingJson: typeof scalingJson === "string" ? scalingJson : null };
  } catch (error) {
    if (error instanceof GuardFailedError && (error.guard === "revision-conflict" || error.guard === "not-found")) return error.guard;
    throw error;
  }
}

/** The latest settings changes for a pool, newest first. */
export async function readPoolEvents(store: BatchRunner, poolId: string, limit = 20) {
  const [rows] = await store.runBatch([{
    sql: `SELECT occurred_at AS occurredAt, actor_type AS actorType, actor_id AS actorId, kind, before_json AS beforeJson,
        after_json AS afterJson
      FROM ${poolSettingsEvents} WHERE pool_id = $poolId ORDER BY occurred_at DESC, event_order DESC LIMIT $limit`,
    args: { $poolId: poolId, $limit: limit },
  }]);
  return rows!.map((row) => ({
    occurredAt: Number(row.occurredAt), actor: `${row.actorType}:${row.actorId}`, kind: String(row.kind),
    before: JSON.parse(String(row.beforeJson)), after: JSON.parse(String(row.afterJson)),
  }));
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
  const current = `(SELECT %s FROM capacity_policy WHERE scope_kind = 'pool' AND scope_id = $poolId ORDER BY revision DESC LIMIT 1)`;
  const pick = (column: string) => current.replace("%s", column);
  try {
    await store.runBatch([
      guard("revision", `EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND archived_at IS NULL)
        AND coalesce(${pick("revision")}, 0) = $expected`, { $poolId: change.poolId, $expected: change.expectedRevision }),
      ...(change.scalingJson !== undefined ? [queueAssignmentGuard(change.poolId, change)] : []),
      {
        sql: `INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, operating_maximum, scaling_json,
            actor_type, actor_id, changed_at)
          VALUES ('pool', $poolId, $expected + 1, coalesce($ceiling, ${pick("admin_ceiling")}),
            -- A lowered ceiling also lowers the Manager's operating maximum; history keeps the old value.
            -- SQLite's min() is NULL if either side is, so treat a missing side as no limit.
            CASE
              WHEN coalesce($ceiling, ${pick("admin_ceiling")}) IS NULL THEN coalesce($operating, ${pick("operating_maximum")})
              WHEN coalesce($operating, ${pick("operating_maximum")}) IS NULL THEN NULL
              ELSE min(coalesce($operating, ${pick("operating_maximum")}), coalesce($ceiling, ${pick("admin_ceiling")}))
            END,
            coalesce($scaling, ${pick("scaling_json")}),
            'github', $actor, $now)`,
        args: {
          $poolId: change.poolId, $expected: change.expectedRevision, $ceiling: change.adminCeiling ?? null,
          $operating: change.operatingMaximum ?? null, $scaling: change.scalingJson ?? null,
          $actor: change.actorId, $now: change.now,
        },
      },
      // Advance the pool revision too, so an operation computed from the old policy, such as one a
      // control-loop pass is about to submit, fails admission.
      { sql: "UPDATE pools SET revision = revision + 1 WHERE pool_id = $poolId", args: { $poolId: change.poolId } },
    ]);
  } catch (error) {
    if (error instanceof GuardFailedError && error.guard === "revision") return null;
    throw error;
  }
  return change.expectedRevision + 1;
}

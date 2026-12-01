import { parseStoredScalingPolicy, type PoolPolicyNotice } from "../activity/policy.ts";
import type { BatchRunner } from "./batch";
import type { InventoryFailure } from "./operations.ts";
import { poolSettingsEvents } from "./policy.ts";

export interface ActivityEntry {
  /** When it happened: the operation's latest step, or the event's time. */
  at: number;
  kind: "operation" | "settings" | "capacity" | "budget" | "release" | "control-loop";
  poolId: string | null;
  /** Who started it: `github:<id>` or `system:<name>`. */
  actor: string;
  /** What it was: the operation kind, settings change or budget event. */
  action: string;
  operation?: {
    id: string;
    phase: string;
    reason: string;
    target: unknown;
    errorCode: string | null;
    finished: boolean;
    uncertain: boolean;
    startedAt: number | null;
    lastOutcome: string | null;
    refusedRunner?: string;
    inventoryFailure?: InventoryFailure;
  };
  detail?: unknown;
}

const scope = (column: string) => `($all OR ${column} IN (SELECT value FROM json_each($pools)))`;
const inventoryFailure = "json_extract(o.progress_json, '$.inventoryFailure')";
const policyNotice = "CASE WHEN json_valid(a.snapshot_json) THEN json_extract(a.snapshot_json, '$.policyNotice') END";
const poolObservations = `
  FROM pool_activity AS a JOIN pools USING (pool_id)
  WHERE archived_at IS NULL AND ${scope("a.pool_id")}`;
const poolPolicyNotices = `
  SELECT a.pool_id AS poolId, ${policyNotice} AS notice ${poolObservations} AND (${policyNotice}) IS NOT NULL`;

// Match the budget tuple captured when the loop made its decision. A release clears hold_json
// without advancing hold_generation, so the presence of the hold matters as well as its generation.
const targetBudgetState = (kind: "fleet" | "pool", id: string) => {
  const filter = `scope_kind = '${kind}' AND scope_id = ${id}`;
  return `json_array(
    coalesce((SELECT max(revision) FROM budget_policy WHERE ${filter}), 0),
    coalesce((SELECT hold_generation FROM budget_state WHERE ${filter}), 0),
    coalesce((SELECT hold_json IS NOT NULL FROM budget_state WHERE ${filter}), 0))`;
};

function scopeArgs(poolIds: "*" | readonly string[]) {
  return { $all: poolIds === "*" ? 1 : 0, $pools: JSON.stringify(poolIds === "*" ? [] : poolIds) };
}

export interface PoolControlFacts {
  policyNotice?: PoolPolicyNotice;
  inventoryFailure?: InventoryFailure;
}

interface ObservedPoolControlFacts extends PoolControlFacts {
  capacityTarget?: {
    count: number; revision: number; observedAt: number;
    /** Set when the pool's ceiling or operating maximum holds it below what scaling asks for. */
    capped?: { requested: number; maximum: number };
  };
}

const runnerCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The latest control-loop target and reasons a pool may have trouble reaching it. */
export async function readPoolControlFacts(
  store: BatchRunner, poolIds: "*" | readonly string[],
): Promise<Map<string, ObservedPoolControlFacts>> {
  const args = scopeArgs(poolIds);
  const [observations, failures] = await store.runBatch([
    {
      sql: `SELECT a.pool_id AS poolId, ${policyNotice} AS notice, a.observed_at AS observedAt,
          CASE WHEN json_valid(a.snapshot_json) THEN json_extract(a.snapshot_json, '$.capacityTarget.count') END AS targetCount,
          CASE WHEN json_valid(a.snapshot_json) THEN json_extract(a.snapshot_json, '$.capacityTarget.revision') END AS targetRevision,
          CASE WHEN json_valid(a.snapshot_json) THEN json_extract(a.snapshot_json, '$.capacityTarget.capped.requested') END AS cappedRequested,
          CASE WHEN json_valid(a.snapshot_json) THEN json_extract(a.snapshot_json, '$.capacityTarget.capped.maximum') END AS cappedMaximum,
          CASE WHEN json_valid(a.snapshot_json) THEN
            json_extract(a.snapshot_json, '$.capacityTarget.budgets.fleet') = ${targetBudgetState("fleet", "'*'")}
            AND json_extract(a.snapshot_json, '$.capacityTarget.budgets.pool') = ${targetBudgetState("pool", "a.pool_id")}
          END AS targetBudgetsCurrent
        ${poolObservations}`,
      args,
    },
    {
      sql: `SELECT o.pool_id AS poolId, ${inventoryFailure} AS failure FROM operations AS o
        WHERE o.affects_capacity = 1 AND (o.finished_at IS NULL OR o.provider_effect_uncertain = 1)
          AND ${scope("o.pool_id")} AND ${inventoryFailure} IS NOT NULL ORDER BY o.activity_at DESC`,
      args,
    },
  ]);
  const facts = new Map<string, ObservedPoolControlFacts>();
  for (const row of observations!) {
    const current: ObservedPoolControlFacts = {};
    if (typeof row.notice === "string") current.policyNotice = JSON.parse(row.notice) as PoolPolicyNotice;
    const { targetCount, targetRevision, observedAt } = row;
    if (row.targetBudgetsCurrent === 1 && typeof targetCount === "number" && Number.isSafeInteger(targetCount) && targetCount >= 0 &&
        typeof targetRevision === "number" && Number.isSafeInteger(targetRevision) && typeof observedAt === "number") {
      const { cappedRequested: requested, cappedMaximum: maximum } = row;
      current.capacityTarget = {
        count: targetCount, revision: targetRevision, observedAt,
        ...(runnerCount(requested) && runnerCount(maximum) ? { capped: { requested, maximum } } : {}),
      };
    }
    if (current.policyNotice || current.capacityTarget) facts.set(String(row.poolId), current);
  }
  for (const row of failures!) {
    const id = String(row.poolId);
    const existing = facts.get(id);
    if (!existing?.inventoryFailure) facts.set(id, { ...existing, inventoryFailure: JSON.parse(String(row.failure)) as InventoryFailure });
  }
  return facts;
}

function savedScalingPolicy(json: unknown) {
  // An invalid historic revision must not hide current operations or the loop's policy error.
  try {
    return typeof json === "string" ? parseStoredScalingPolicy(json) : null;
  } catch {
    return null;
  }
}

/**
 * The newest operations, pool settings changes and budget events, newest
 * first, for the given pools. Fleet-wide budget events are included only for
 * a caller with every pool, since they cover every pool's spend.
 */
export async function readActivity(store: BatchRunner, poolIds: "*" | readonly string[], limit = 50): Promise<ActivityEntry[]> {
  const args = { ...scopeArgs(poolIds), $limit: limit };
  // The most recently active operations, by their latest step: the fleet's for a caller with every pool,
  // otherwise each granted pool's, all in the same statement as the rows so they describe one moment. For
  // each pool, the time of its Nth-newest step comes from the (pool_id, activity_at) index, and the pool's
  // operations at or after it are read from the same index; the fleet's come from the activity_at index.
  // Twice the feed's length per pool is plenty, since the final order uses the same time.
  const recentLimit = limit * 2;
  const recentCandidates = poolIds === "*"
    ? { sql: "SELECT rowid FROM operations WHERE activity_at IS NOT NULL ORDER BY activity_at DESC LIMIT $recentLimit", args: { $recentLimit: recentLimit } }
    : {
      // CROSS JOIN fixes the order in SQLite: the grant drives the lookup, whatever the planner's statistics say.
      sql: `SELECT recent.rowid FROM json_each($pools) AS granted CROSS JOIN operations AS recent ON recent.pool_id = granted.value
          AND recent.activity_at >= coalesce((SELECT nth.activity_at FROM operations AS nth WHERE nth.pool_id = granted.value
            AND nth.activity_at IS NOT NULL ORDER BY nth.activity_at DESC LIMIT 1 OFFSET $recentOffset), 0)`,
      args: { $recentOffset: recentLimit - 1 },
    };
  const [operations, settings, budgets, capacity, releases, policies, missingApps] = await store.runBatch([
    {
      // Candidates: every operation still running or being confirmed, and the most recently active ones by
      // their latest step, per pool for a caller with some pools and fleet-wide for one with all. Each comes
      // from an index, so the read stays bounded by what the feed shows however long history grows or however
      // quiet a pool is. They are then ordered by that same latest step.
      // The candidates are gathered first and drive the read through CROSS JOIN, which fixes the join order
      // in SQLite, so planner statistics can't turn it into a scan of every operation.
      sql: `WITH candidates (id) AS (
          SELECT rowid FROM operations WHERE finished_at IS NULL
          UNION SELECT rowid FROM operations WHERE affects_capacity = 1 AND (finished_at IS NULL OR provider_effect_uncertain = 1)
          UNION SELECT rowid FROM operations WHERE runner_id IS NOT NULL AND (finished_at IS NULL OR provider_effect_uncertain = 1)
          UNION SELECT * FROM (${recentCandidates.sql})
        )
        SELECT o.id, o.pool_id AS poolId, o.kind, o.target_json AS target, o.phase, o.initiator_type AS initiatorType,
          o.initiator_id AS initiatorId, o.reason, o.error_code AS errorCode, o.finished_at AS finishedAt,
          o.provider_effect_uncertain AS uncertain,
          (SELECT min(occurred_at) FROM operation_events WHERE operation_id = o.id) AS startedAt,
          coalesce(o.activity_at, o.finished_at, o.next_at) AS at,
          ${inventoryFailure} AS inventoryFailure,
          json_extract(o.progress_json, '$.refusedRunner') AS refusedRunner,
          (SELECT outcome_code FROM operation_events WHERE operation_id = o.id ORDER BY sequence DESC LIMIT 1) AS lastOutcome
        FROM candidates AS c CROSS JOIN operations AS o ON o.rowid = c.id
        WHERE ${scope("o.pool_id")}
        ORDER BY at DESC, o.rowid DESC LIMIT $limit`,
      args: { ...args, ...recentCandidates.args },
    },
    {
      sql: `SELECT pool_id AS poolId, occurred_at AS at, actor_type AS actorType, actor_id AS actorId, kind, after_json AS after
        FROM ${poolSettingsEvents} WHERE ${scope("pool_id")} ORDER BY occurred_at DESC, event_order DESC LIMIT $limit`,
      args,
    },
    {
      sql: `SELECT scope_kind AS scopeKind, scope_id AS scopeId, occurred_at AS at, actor_type AS actorType, actor_id AS actorId,
          kind, detail_json AS detail
        FROM budget_events
        WHERE (scope_kind = 'fleet' AND $all) OR (scope_kind = 'pool' AND ${scope("scope_id")})
        ORDER BY occurred_at DESC, rowid DESC LIMIT $limit`,
      args,
    },
    {
      sql: `SELECT scope_kind AS scopeKind, scope_id AS scopeId, revision, changed_at AS at, actor_type AS actorType, actor_id AS actorId,
          admin_ceiling AS adminCeiling, operating_maximum AS operatingMaximum, application_quota AS applicationQuota, scaling_json AS scaling
        FROM capacity_policy
        WHERE (scope_kind = 'fleet' AND $all) OR (scope_kind = 'pool' AND ${scope("scope_id")})
        ORDER BY changed_at DESC, rowid DESC LIMIT $limit`,
      args,
    },
    {
      sql: `SELECT pool_id AS poolId, revision, changed_at AS at, actor_id AS actorId, version, digest,
          previous_version AS previousVersion, previous_digest AS previousDigest, reduced_capacity AS reducedCapacity
        FROM pool_releases WHERE ${scope("pool_id")}
        ORDER BY changed_at DESC, revision DESC LIMIT $limit`,
      args,
    },
    { sql: `${poolPolicyNotices} ORDER BY json_extract(notice, '$.at') DESC LIMIT $limit`, args },
    {
      sql: `SELECT pool_id AS poolId, runner_id AS runnerId, planned_name AS runnerName, app_id AS appId, deleted_at AS at
        FROM runners WHERE app_missing = 1 AND ${scope("pool_id")} ORDER BY deleted_at DESC LIMIT $limit`,
      args,
    },
  ]);
  const entries: ActivityEntry[] = [
    ...operations!.map((row): ActivityEntry => ({
      at: Number(row.at), kind: "operation", poolId: String(row.poolId),
      actor: `${String(row.initiatorType)}:${String(row.initiatorId)}`, action: String(row.kind),
      operation: {
        id: String(row.id), phase: String(row.phase), reason: String(row.reason), target: JSON.parse(String(row.target)),
        errorCode: row.errorCode === null ? null : String(row.errorCode), finished: row.finishedAt !== null,
        uncertain: Number(row.uncertain) === 1, startedAt: row.startedAt === null ? null : Number(row.startedAt),
        lastOutcome: row.lastOutcome === null || row.lastOutcome === undefined ? null : String(row.lastOutcome),
        ...(typeof row.refusedRunner === "string" ? { refusedRunner: row.refusedRunner } : {}),
        ...(typeof row.inventoryFailure === "string" ? { inventoryFailure: JSON.parse(row.inventoryFailure) as InventoryFailure } : {}),
      },
    })),
    ...settings!.map((row): ActivityEntry => ({
      at: Number(row.at), kind: "settings", poolId: String(row.poolId), actor: `${String(row.actorType)}:${String(row.actorId)}`,
      action: String(row.kind), detail: JSON.parse(String(row.after)),
    })),
    ...capacity!.map((row): ActivityEntry => ({
      at: Number(row.at), kind: "capacity", poolId: row.scopeKind === "pool" ? String(row.scopeId) : null,
      actor: `${String(row.actorType)}:${String(row.actorId)}`, action: row.scopeKind === "pool" ? "pool-capacity" : "fleet-capacity",
      detail: {
        revision: Number(row.revision), adminCeiling: row.adminCeiling, operatingMaximum: row.operatingMaximum,
        applicationQuota: row.applicationQuota, scaling: savedScalingPolicy(row.scaling),
      },
    })),
    ...releases!.map((row): ActivityEntry => ({
      at: Number(row.at), kind: "release", poolId: String(row.poolId), actor: `github:${String(row.actorId)}`,
      action: "release-changed",
      detail: {
        revision: Number(row.revision), version: String(row.version), digest: String(row.digest),
        previousVersion: row.previousVersion === null ? null : String(row.previousVersion),
        previousDigest: row.previousDigest === null ? null : String(row.previousDigest),
        reducedCapacity: Number(row.reducedCapacity) === 1,
      },
    })),
    ...budgets!.map((row): ActivityEntry => ({
      at: Number(row.at), kind: "budget", poolId: row.scopeKind === "pool" ? String(row.scopeId) : null,
      actor: `${String(row.actorType)}:${String(row.actorId)}`, action: String(row.kind), detail: JSON.parse(String(row.detail)),
    })),
    ...missingApps!.map((row): ActivityEntry => ({
      at: Number(row.at), kind: "control-loop", poolId: String(row.poolId), actor: "system:manager",
      action: "runner-app-missing", detail: { runnerId: row.runnerId, runnerName: row.runnerName, appId: row.appId },
    })),
    ...policies!.map((row): ActivityEntry => {
      const notice = JSON.parse(String(row.notice)) as PoolPolicyNotice;
      return {
        at: notice.at, kind: "control-loop", poolId: String(row.poolId), actor: "system:control-loop",
        action: "scaling-paused", detail: notice.issues,
      };
    }),
  ];
  return entries.sort((a, b) => b.at - a.at).slice(0, limit);
}

export interface AlertFacts {
  /** The control loop's last heartbeat, or null before its first pass. */
  heartbeatAt: number | null;
  /** Unfinished operations well past their deadline, such as a drain waiting on a job. */
  overdue: Array<{ id: string; poolId: string; kind: string; deadline: number }>;
  /** Live registration verification errors and timeouts, scoped to the caller. */
  registration: Array<{ poolId: string; runnerId: string; runnerName: string; outcome: string }>;
  /** Recent control-loop read failures for pools visible to the caller. */
  controlFailures?: Array<{ poolId: string; observation: string | null; budget: string | null }>;
  /** True while a Bunny quota refusal holds admission until an Admin enters the quota again. */
  quotaHold: boolean;
  /** The database's size in bytes, or null where it can't be read. */
  databaseBytes: number | null;
}

/** A command sent just before its deadline reads back for up to this long afterwards; only later is it overdue. */
const readbackGraceMs = 15 * 60_000;

/** What the alerts need from the store, for the given pools. */
export async function readAlertFacts(store: BatchRunner, poolIds: "*" | readonly string[], now: number): Promise<AlertFacts> {
  const args = { $all: poolIds === "*" ? 1 : 0, $pools: JSON.stringify(poolIds === "*" ? [] : poolIds) };
  const [lease, overdue, quota, registration, controlFailures] = await store.runBatch([
    { sql: "SELECT last_heartbeat_at AS at FROM manager_lease WHERE id = 1" },
    {
      sql: `SELECT id, pool_id AS poolId, kind, deadline FROM operations
        WHERE finished_at IS NULL AND deadline < $overdue AND ${scope("pool_id")} ORDER BY deadline LIMIT 20`,
      args: { ...args, $overdue: now - readbackGraceMs },
    },
    {
      sql: `SELECT application_quota AS quota, actor_id AS actor FROM capacity_policy
        WHERE scope_kind = 'fleet' AND scope_id = '*' ORDER BY revision DESC LIMIT 1`,
    },
    {
      sql: `SELECT * FROM (
          SELECT r.pool_id AS poolId, r.runner_id AS runnerId, r.planned_name AS runnerName,
            'registration-timeout' AS outcome
          FROM runners AS r WHERE r.state = 'starting' AND r.registration_timeout IS NOT NULL AND ${scope("r.pool_id")}
          UNION ALL
          SELECT r.pool_id AS poolId, r.runner_id AS runnerId, r.planned_name AS runnerName,
            (SELECT outcome_code FROM operation_events WHERE operation_id = o.id ORDER BY sequence DESC LIMIT 1) AS outcome
          FROM operations AS o JOIN runners AS r ON r.runner_id = json_extract(o.progress_json, '$.runnerId')
            AND r.pool_id = o.pool_id
          WHERE o.affects_capacity = 1 AND o.finished_at IS NULL AND o.phase = 'verify'
            AND json_extract(o.progress_json, '$.step') = 'verify' AND ${scope("o.pool_id")}
        ) WHERE outcome = 'registration-timeout' OR outcome LIKE 'registration-unknown-%'
        ORDER BY poolId, runnerName`,
      args,
    },
    {
      sql: `SELECT poolId, observation, budget FROM (
          SELECT a.pool_id AS poolId,
            CASE WHEN json_valid(a.snapshot_json) THEN json_extract(a.snapshot_json, '$.observationFailure') END AS observation,
            CASE WHEN json_valid(a.snapshot_json) THEN json_extract(a.snapshot_json, '$.budgetFailure') END AS budget
          FROM pool_activity AS a JOIN pools USING (pool_id)
          WHERE archived_at IS NULL AND ${scope("a.pool_id")}
        ) WHERE observation IS NOT NULL OR budget IS NOT NULL`,
      args,
    },
  ]);
  const heartbeat = lease![0]?.at;
  const latest = quota![0];
  // SQLite and libSQL report pages; a database that refuses the question has no size alert.
  let databaseBytes: number | null = null;
  try {
    const [size] = await store.runBatch([{ sql: "SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()" }]);
    const bytes = size![0]?.bytes;
    databaseBytes = typeof bytes === "number" || typeof bytes === "bigint" ? Number(bytes) : null;
  } catch {
    databaseBytes = null;
  }
  return {
    heartbeatAt: heartbeat === null || heartbeat === undefined ? null : Number(heartbeat),
    overdue: overdue!.map((row) => ({ id: String(row.id), poolId: String(row.poolId), kind: String(row.kind), deadline: Number(row.deadline) })),
    registration: registration!.map((row) => ({
      poolId: String(row.poolId), runnerId: String(row.runnerId), runnerName: String(row.runnerName), outcome: String(row.outcome),
    })),
    controlFailures: controlFailures!.map((row) => ({
      poolId: String(row.poolId),
      observation: typeof row.observation === "string" ? row.observation : null,
      budget: typeof row.budget === "string" ? row.budget : null,
    })),
    quotaHold: latest !== undefined && Number(latest.quota) === 0 && latest.actor === "bunny-quota-error",
    databaseBytes,
  };
}

/** A runner's pool and app, to authorize and address a log query. */
export async function readRunnerApp(store: BatchRunner, runnerId: string): Promise<{ poolId: string; appId: string | null } | null> {
  const [rows] = await store.runBatch([{
    sql: "SELECT pool_id AS poolId, app_id AS appId FROM runners WHERE runner_id = $runnerId",
    args: { $runnerId: runnerId },
  }]);
  const row = rows![0];
  return row ? { poolId: String(row.poolId), appId: row.appId === null ? null : String(row.appId) } : null;
}

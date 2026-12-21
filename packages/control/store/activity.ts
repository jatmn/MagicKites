import { apiPressure } from "./api-usage.ts";
import {
  parseStoredScalingPolicy,
  type PoolPolicyNotice,
} from "../activity/policy.ts";
import type { BatchRow, BatchRunner, BatchStatement } from "./batch";
import { smokeRetryOutcome, type InventoryFailure } from "./operations.ts";
import { poolSettingsEvents } from "./policy.ts";

export interface ActivityEntry {
  /** When it happened: the operation's latest step, or the event's time. */
  at: number;
  kind:
    | "operation"
    | "settings"
    | "capacity"
    | "budget"
    | "release"
    | "control-loop";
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
    imageDrift?: { recorded: string; live: string };
    inventoryFailure?: InventoryFailure;
    /** The latest person who asked for its failed smoke check to run again, and when. */
    smokeRetry?: { actor: string; at: number };
  };
  detail?: unknown;
}

const scope = (column: string) =>
  `($all OR ${column} IN (SELECT value FROM json_each($pools)))`;
const inventoryFailure = "json_extract(o.progress_json, '$.inventoryFailure')";
const policyNotice = "json_extract(a.snapshot_json, '$.policyNotice')";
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
  return {
    $all: poolIds === "*" ? 1 : 0,
    $pools: JSON.stringify(poolIds === "*" ? [] : poolIds),
  };
}

export interface PoolControlFacts {
  policyNotice?: PoolPolicyNotice;
  inventoryFailure?: InventoryFailure;
}

interface ObservedPoolControlFacts extends PoolControlFacts {
  capacityTarget?: {
    count: number;
    revision: number;
    observedAt: number;
    /** Set when the pool's ceiling or operating maximum holds it below what scaling asks for. */
    capped?: { requested: number; maximum: number };
  };
}

const runnerCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function poolControlFactsStatements(
  poolIds: "*" | readonly string[],
): readonly [BatchStatement, BatchStatement] {
  const args = scopeArgs(poolIds);
  return [
    {
      sql: `SELECT a.pool_id AS poolId, ${policyNotice} AS notice, a.observed_at AS observedAt,
          json_extract(a.snapshot_json, '$.capacityTarget.count') AS targetCount,
          json_extract(a.snapshot_json, '$.capacityTarget.revision') AS targetRevision,
          json_extract(a.snapshot_json, '$.capacityTarget.capped.requested') AS cappedRequested,
          json_extract(a.snapshot_json, '$.capacityTarget.capped.maximum') AS cappedMaximum,
          (json_extract(a.snapshot_json, '$.capacityTarget.budgets.fleet') = ${targetBudgetState("fleet", "'*'")}
            AND json_extract(a.snapshot_json, '$.capacityTarget.budgets.pool') = ${targetBudgetState("pool", "a.pool_id")}) AS targetBudgetsCurrent
        ${poolObservations}`,
      args,
    },
    {
      sql: `SELECT o.pool_id AS poolId, ${inventoryFailure} AS failure FROM operations AS o
        WHERE o.affects_capacity = 1 AND (o.finished_at IS NULL OR o.provider_effect_uncertain = 1)
          AND ${scope("o.pool_id")} AND ${inventoryFailure} IS NOT NULL ORDER BY o.activity_at DESC`,
      args,
    },
  ];
}

export function parsePoolControlFacts(
  observations: readonly BatchRow[],
  failures: readonly BatchRow[],
): Map<string, ObservedPoolControlFacts> {
  const facts = new Map<string, ObservedPoolControlFacts>();
  for (const row of observations) {
    const current: ObservedPoolControlFacts = {};
    if (typeof row.notice === "string")
      current.policyNotice = JSON.parse(row.notice) as PoolPolicyNotice;
    const { targetCount, targetRevision, observedAt } = row;
    if (
      row.targetBudgetsCurrent === 1 &&
      typeof targetCount === "number" &&
      Number.isSafeInteger(targetCount) &&
      targetCount >= 0 &&
      typeof targetRevision === "number" &&
      Number.isSafeInteger(targetRevision) &&
      typeof observedAt === "number"
    ) {
      const { cappedRequested: requested, cappedMaximum: maximum } = row;
      current.capacityTarget = {
        count: targetCount,
        revision: targetRevision,
        observedAt,
        ...(runnerCount(requested) && runnerCount(maximum)
          ? { capped: { requested, maximum } }
          : {}),
      };
    }
    if (current.policyNotice || current.capacityTarget)
      facts.set(String(row.poolId), current);
  }
  for (const row of failures) {
    const id = String(row.poolId);
    const existing = facts.get(id);
    if (!existing?.inventoryFailure)
      facts.set(id, {
        ...existing,
        inventoryFailure: JSON.parse(String(row.failure)) as InventoryFailure,
      });
  }
  return facts;
}

/** The latest control-loop target and reasons a pool may have trouble reaching it. */
export async function readPoolControlFacts(
  store: BatchRunner,
  poolIds: "*" | readonly string[],
): Promise<Map<string, ObservedPoolControlFacts>> {
  const [observations, failures] = await store.runBatch(
    poolControlFactsStatements(poolIds),
  );
  return parsePoolControlFacts(observations!, failures!);
}

function savedScalingPolicy(json: unknown) {
  // An invalid historic revision must not hide current operations or the loop's policy error.
  try {
    return typeof json === "string" ? parseStoredScalingPolicy(json) : null;
  } catch {
    return null;
  }
}

export interface PodEvictionRecord {
  podId: string;
  poolId: string;
  runnerId: string;
  runnerName: string;
  reason: string;
  ephemeralBytes: number | null;
  ephemeralLimitBytes: number | null;
  occurredAt: number;
}

/** Record a distinct pod eviction event for Activity and Analytics (idempotent per pod ID). */
export async function recordPodEviction(
  store: BatchRunner,
  eviction: PodEvictionRecord,
): Promise<void> {
  await store.runBatch([
    {
      sql: `INSERT OR IGNORE INTO pod_evictions (
        pod_id, pool_id, runner_id, runner_name, reason, ephemeral_bytes, ephemeral_limit_bytes, occurred_at
      ) VALUES ($podId, $poolId, $runnerId, $runnerName, $reason, $ephemeralBytes, $ephemeralLimitBytes, $occurredAt)`,
      args: {
        $podId: eviction.podId,
        $poolId: eviction.poolId,
        $runnerId: eviction.runnerId,
        $runnerName: eviction.runnerName,
        $reason: eviction.reason,
        $ephemeralBytes: eviction.ephemeralBytes,
        $ephemeralLimitBytes: eviction.ephemeralLimitBytes,
        $occurredAt: eviction.occurredAt,
      },
    },
  ]);
}

/**
 * The newest operations, pool settings changes and budget events, newest
 * first, for the given pools. Fleet-wide budget events are included only for
 * a caller with every pool, since they cover every pool's spend.
 */
export async function readActivity(
  store: BatchRunner,
  poolIds: "*" | readonly string[],
  limit = 50,
): Promise<ActivityEntry[]> {
  const args = { ...scopeArgs(poolIds), $limit: limit };
  // The most recently active operations, by their latest step: the fleet's for a caller with every pool,
  // otherwise each granted pool's, all in the same statement as the rows so they describe one moment. For
  // each pool, the time of its Nth-newest step comes from the (pool_id, activity_at) index, and the pool's
  // operations at or after it are read from the same index; the fleet's come from the activity_at index.
  // Twice the feed's length per pool is plenty, since the final order uses the same time.
  const recentLimit = limit * 2;
  const recentCandidates =
    poolIds === "*"
      ? {
          sql: "SELECT rowid FROM operations WHERE activity_at IS NOT NULL ORDER BY activity_at DESC LIMIT $recentLimit",
          args: { $recentLimit: recentLimit },
        }
      : {
          // CROSS JOIN fixes the order in SQLite: the grant drives the lookup, whatever the planner's statistics say.
          sql: `SELECT recent.rowid FROM json_each($pools) AS granted CROSS JOIN operations AS recent ON recent.pool_id = granted.value
          AND recent.activity_at >= coalesce((SELECT nth.activity_at FROM operations AS nth WHERE nth.pool_id = granted.value
            AND nth.activity_at IS NOT NULL ORDER BY nth.activity_at DESC LIMIT 1 OFFSET $recentOffset), 0)`,
          args: { $recentOffset: recentLimit - 1 },
        };
  const [
    operations,
    settings,
    budgets,
    capacity,
    releases,
    policies,
    missingApps,
    rateCardEvents,
    podEvictions,
  ] = await store.runBatch([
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
          json_extract(o.progress_json, '$.imageDrift') AS imageDrift,
          (SELECT outcome_code FROM operation_events WHERE operation_id = o.id ORDER BY sequence DESC LIMIT 1) AS lastOutcome,
          (SELECT json_object('actor', initiator_type || ':' || initiator_id, 'at', occurred_at) FROM operation_events
            WHERE operation_id = o.id AND outcome_code = '${smokeRetryOutcome}'
            ORDER BY sequence DESC LIMIT 1) AS smokeRetry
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
    {
      sql: `${poolPolicyNotices} ORDER BY json_extract(notice, '$.at') DESC LIMIT $limit`,
      args,
    },
    {
      sql: `SELECT pool_id AS poolId, runner_id AS runnerId, planned_name AS runnerName, app_id AS appId, deleted_at AS at
        FROM runners WHERE app_missing = 1 AND ${scope("pool_id")} ORDER BY deleted_at DESC LIMIT $limit`,
      args,
    },
    {
      sql: `SELECT occurred_at AS at, actor_type AS actorType, actor_id AS actorId, kind, detail_json AS detail
        FROM rate_card_events WHERE $all ORDER BY occurred_at DESC, rowid DESC LIMIT $limit`,
      args: { $all: poolIds === "*" ? 1 : 0, $limit: limit },
    },
    {
      sql: `SELECT pod_id AS podId, pool_id AS poolId, runner_id AS runnerId, runner_name AS runnerName,
          reason, ephemeral_bytes AS ephemeralBytes, ephemeral_limit_bytes AS ephemeralLimitBytes, occurred_at AS at
        FROM pod_evictions WHERE ${scope("pool_id")} ORDER BY occurred_at DESC, pod_id DESC LIMIT $limit`,
      args,
    },
  ]);
  const entries: ActivityEntry[] = [
    ...operations!.map((row): ActivityEntry => ({
      at: Number(row.at),
      kind: "operation",
      poolId: String(row.poolId),
      actor: `${String(row.initiatorType)}:${String(row.initiatorId)}`,
      action: String(row.kind),
      operation: {
        id: String(row.id),
        phase: String(row.phase),
        reason: String(row.reason),
        target: JSON.parse(String(row.target)),
        errorCode: row.errorCode === null ? null : String(row.errorCode),
        finished: row.finishedAt !== null,
        uncertain: Number(row.uncertain) === 1,
        startedAt: row.startedAt === null ? null : Number(row.startedAt),
        lastOutcome:
          row.lastOutcome === null || row.lastOutcome === undefined
            ? null
            : String(row.lastOutcome),
        ...(typeof row.refusedRunner === "string"
          ? { refusedRunner: row.refusedRunner }
          : {}),
        ...(typeof row.imageDrift === "string"
          ? { imageDrift: JSON.parse(row.imageDrift) }
          : {}),
        ...(typeof row.smokeRetry === "string"
          ? {
              smokeRetry: JSON.parse(row.smokeRetry) as {
                actor: string;
                at: number;
              },
            }
          : {}),
        ...(typeof row.inventoryFailure === "string"
          ? {
              inventoryFailure: JSON.parse(
                row.inventoryFailure,
              ) as InventoryFailure,
            }
          : {}),
      },
    })),
    ...settings!.map((row): ActivityEntry => ({
      at: Number(row.at),
      kind: "settings",
      poolId: String(row.poolId),
      actor: `${String(row.actorType)}:${String(row.actorId)}`,
      action: String(row.kind),
      detail: JSON.parse(String(row.after)),
    })),
    ...capacity!.map((row): ActivityEntry => ({
      at: Number(row.at),
      kind: "capacity",
      poolId: row.scopeKind === "pool" ? String(row.scopeId) : null,
      actor: `${String(row.actorType)}:${String(row.actorId)}`,
      action: row.scopeKind === "pool" ? "pool-capacity" : "fleet-capacity",
      detail: {
        revision: Number(row.revision),
        adminCeiling: row.adminCeiling,
        operatingMaximum: row.operatingMaximum,
        applicationQuota: row.applicationQuota,
        scaling: savedScalingPolicy(row.scaling),
      },
    })),
    ...releases!.map((row): ActivityEntry => ({
      at: Number(row.at),
      kind: "release",
      poolId: String(row.poolId),
      actor: `github:${String(row.actorId)}`,
      action: "release-changed",
      detail: {
        revision: Number(row.revision),
        version: String(row.version),
        digest: String(row.digest),
        previousVersion:
          row.previousVersion === null ? null : String(row.previousVersion),
        previousDigest:
          row.previousDigest === null ? null : String(row.previousDigest),
        reducedCapacity: Number(row.reducedCapacity) === 1,
      },
    })),
    ...budgets!.map((row): ActivityEntry => ({
      at: Number(row.at),
      kind: "budget",
      poolId: row.scopeKind === "pool" ? String(row.scopeId) : null,
      actor: `${String(row.actorType)}:${String(row.actorId)}`,
      action: String(row.kind),
      detail: JSON.parse(String(row.detail)),
    })),
    ...rateCardEvents!.map((row): ActivityEntry => ({
      at: Number(row.at),
      kind: "budget",
      poolId: null,
      actor: `${String(row.actorType)}:${String(row.actorId)}`,
      action: String(row.kind),
      detail: JSON.parse(String(row.detail)),
    })),
    ...missingApps!.map((row): ActivityEntry => ({
      at: Number(row.at),
      kind: "control-loop",
      poolId: String(row.poolId),
      actor: "system:manager",
      action: "runner-app-missing",
      detail: {
        runnerId: row.runnerId,
        runnerName: row.runnerName,
        appId: row.appId,
      },
    })),
    ...policies!.map((row): ActivityEntry => {
      const notice = JSON.parse(String(row.notice)) as PoolPolicyNotice;
      return {
        at: notice.at,
        kind: "control-loop",
        poolId: String(row.poolId),
        actor: "system:control-loop",
        action: "scaling-paused",
        detail: notice.issues,
      };
    }),
    ...podEvictions!.map((row): ActivityEntry => ({
      at: Number(row.at),
      kind: "control-loop",
      poolId: String(row.poolId),
      actor: "system:manager",
      action: "pod-evicted",
      detail: {
        podId: String(row.podId),
        runnerId: String(row.runnerId),
        runnerName: String(row.runnerName),
        reason: String(row.reason),
        ephemeralBytes:
          row.ephemeralBytes === null ? null : Number(row.ephemeralBytes),
        ephemeralLimitBytes:
          row.ephemeralLimitBytes === null
            ? null
            : Number(row.ephemeralLimitBytes),
      },
    })),
  ];
  return entries.sort((a, b) => b.at - a.at).slice(0, limit);
}

export interface AlertFacts {
  githubStale?: number;
  apiPressure?: Array<{ provider: string; api: string; scope: string }>;
  /** The control loop's last heartbeat, or null before its first pass. */
  heartbeatAt: number | null;
  /** Unfinished operations well past their deadline, such as a drain waiting on a job. */
  overdue: Array<{
    id: string;
    poolId: string;
    kind: string;
    deadline: number;
  }>;
  /** Live registration verification errors and timeouts, scoped to the caller. */
  registration: Array<{
    poolId: string;
    runnerId: string;
    runnerName: string;
    outcome: string;
  }>;
  /** Recent control-loop read failures for pools visible to the caller. */
  controlFailures?: Array<{
    poolId: string;
    observation: string | null;
    budget: string | null;
  }>;
  /** True while a Bunny quota refusal holds admission until an Admin enters the quota again. */
  quotaHold: boolean;
  /** The database's size in bytes, or null where it can't be read. */
  databaseBytes: number | null;
}

/** A command sent just before its deadline reads back for up to this long afterwards; only later is it overdue. */
const readbackGraceMs = 15 * 60_000;

/** The database's size in bytes, or null where it can't be read. */
export async function readDatabaseBytes(
  store: BatchRunner,
): Promise<number | null> {
  // SQLite and libSQL report pages; a database that refuses the question has no size alert.
  try {
    const [size] = await store.runBatch([
      {
        sql: "SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()",
      },
    ]);
    const bytes = size![0]?.bytes;
    return typeof bytes === "number" || typeof bytes === "bigint"
      ? Number(bytes)
      : null;
  } catch {
    return null;
  }
}

/** What the alerts need from the store, for the given pools. */
export async function readAlertFacts(
  store: BatchRunner,
  poolIds: "*" | readonly string[],
  now: number,
  options?: { databaseBytes?: number | null },
): Promise<AlertFacts> {
  const args = {
    $all: poolIds === "*" ? 1 : 0,
    $pools: JSON.stringify(poolIds === "*" ? [] : poolIds),
  };
  const [
    lease,
    overdue,
    quota,
    registration,
    controlFailures,
    github,
    pressure,
  ] = await store.runBatch([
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
            json_extract(a.snapshot_json, '$.observationFailure') AS observation,
            json_extract(a.snapshot_json, '$.budgetFailure') AS budget
          FROM pool_activity AS a JOIN pools USING (pool_id)
          WHERE archived_at IS NULL AND ${scope("a.pool_id")}
        ) WHERE observation IS NOT NULL OR budget IS NOT NULL`,
      args,
    },
    {
      sql: `SELECT count(*) AS stale FROM github_repositories JOIN github_installations USING (installation_id)
            WHERE $all = 1 AND enabled = 1 AND suspended_at IS NULL AND coalesce(last_reconciled_at, reconcile_started_at) < $since`,
      args: { $all: args.$all, $since: now - 15 * 60_000 },
    },
    ...(poolIds === "*" ? [apiPressure(now)] : []),
  ]);
  const heartbeat = lease![0]?.at;
  const latest = quota![0];
  const databaseBytes =
    options && "databaseBytes" in options
      ? (options.databaseBytes ?? null)
      : await readDatabaseBytes(store);
  return {
    ...(pressure
      ? {
          apiPressure: pressure.map((row) => ({
            provider: String(row.provider),
            api: String(row.api),
            scope: String(row.scope),
          })),
        }
      : {}),
    githubStale: Number(github![0]?.stale ?? 0),
    heartbeatAt:
      heartbeat === null || heartbeat === undefined ? null : Number(heartbeat),
    overdue: overdue!.map((row) => ({
      id: String(row.id),
      poolId: String(row.poolId),
      kind: String(row.kind),
      deadline: Number(row.deadline),
    })),
    registration: registration!.map((row) => ({
      poolId: String(row.poolId),
      runnerId: String(row.runnerId),
      runnerName: String(row.runnerName),
      outcome: String(row.outcome),
    })),
    controlFailures: controlFailures!.map((row) => ({
      poolId: String(row.poolId),
      observation: typeof row.observation === "string" ? row.observation : null,
      budget: typeof row.budget === "string" ? row.budget : null,
    })),
    quotaHold:
      latest !== undefined &&
      Number(latest.quota) === 0 &&
      latest.actor === "bunny-quota-error",
    databaseBytes,
  };
}

/** A runner's pool and app, to authorize and address a log query. */
export async function readRunnerApp(
  store: BatchRunner,
  runnerId: string,
): Promise<{ poolId: string; appId: string | null } | null> {
  const [rows] = await store.runBatch([
    {
      sql: "SELECT pool_id AS poolId, app_id AS appId FROM runners WHERE runner_id = $runnerId",
      args: { $runnerId: runnerId },
    },
  ]);
  const row = rows![0];
  return row
    ? {
        poolId: String(row.poolId),
        appId: row.appId === null ? null : String(row.appId),
      }
    : null;
}

export type AlertSeverity = "critical" | "warning" | "info";
export type AlertLifecycleStatus =
  "open" | "acknowledged" | "resolved" | "dismissed";

export interface StoredAlertState {
  key: string;
  kind: string;
  severity: AlertSeverity;
  status: AlertLifecycleStatus;
  message: string;
  poolId: string | null;
  poolName: string | null;
  runnerId: string | null;
  runnerName: string | null;
  podId: string | null;
  link: string | null;
  count: number;
  firstSeenAt: number;
  lastSeenAt: number;
  lastEventFingerprint: string;
  acknowledgedBy: string | null;
  acknowledgedAt: number | null;
  dismissedBy: string | null;
  dismissedAt: number | null;
  resolvedAt: number | null;
}

export interface ActiveAlertInput {
  key: string;
  kind: string;
  severity: AlertSeverity;
  message: string;
  poolId?: string;
  poolName?: string;
  runnerId?: string;
  runnerName?: string;
  podId?: string;
  link?: string;
  eventFingerprint: string;
  count?: number;
}

export interface ReconciledAlert {
  key: string;
  kind: string;
  severity: AlertSeverity;
  status: "open" | "acknowledged" | "resolved";
  message: string;
  count: number;
  firstSeenAt: number;
  lastSeenAt: number;
  acknowledgedBy: string | null;
  acknowledgedAt: number | null;
  resolvedAt: number | null;
  poolId?: string;
  poolName?: string;
  runnerId?: string;
  runnerName?: string;
  podId?: string;
  link?: string;
}

export interface ReconcileAlertsOptions {
  /** Skip auto-resolving fleet/pool budget alerts when budget storage could not be read. */
  budgetsUnavailable?: boolean;
  /** Skip auto-resolving database-size when the database size pragma could not be read. */
  databaseBytesUnavailable?: boolean;
  /** Pool IDs whose Bunny observations failed, so pod/agent alerts for them are not falsely resolved. */
  unobservedPoolIds?: ReadonlySet<string>;
  /** Queue providers are observed separately from Bunny pods. */
  unobservedQueuePoolIds?: ReadonlySet<string>;
}

/** Fleet-wide alert kinds visible only to callers with wildcard (`*`) pool access. */
export const fleetOnlyAlertKinds = new Set([
  "github-reconcile-stale",
  "api-rate-limit",
  "inventory-startup-failed",
  "buildkite-jobs-unavailable",
  "bunny-statistics-permission-missing",
  "budget-hold",
  "budget-warning",
  "budget-usage-stale",
]);

const budgetAlertKinds = new Set([
  "budget-hold",
  "budget-warning",
  "budget-usage-stale",
]);
const poolObservationAlertKinds = new Set([
  "pod-failing",
  "pod-evicted",
  "container-unhealthy",
  "container-restarts",
  "storage-high",
  "agent-ambiguous",
  "unregistered-pod",
  "agent-disconnected",
  "agents-unknown",
]);
const resolvedVisibleWindowMs = 7 * 24 * 60 * 60_000;
const resolvedMaxReturned = 100;
const alertPruneAgeMs = 30 * 24 * 60 * 60_000;

const severityRank: Record<AlertSeverity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};
const activeStatusRank: Record<"open" | "acknowledged", number> = {
  open: 0,
  acknowledged: 1,
};

function parseStoredAlertRow(row: Record<string, unknown>): StoredAlertState {
  return {
    key: String(row.key),
    kind: String(row.kind),
    severity: String(row.severity) as AlertSeverity,
    status: String(row.status) as AlertLifecycleStatus,
    message: String(row.message),
    poolId:
      row.poolId === null || row.poolId === undefined
        ? null
        : String(row.poolId),
    poolName:
      row.poolName === null || row.poolName === undefined
        ? null
        : String(row.poolName),
    runnerId:
      row.runnerId === null || row.runnerId === undefined
        ? null
        : String(row.runnerId),
    runnerName:
      row.runnerName === null || row.runnerName === undefined
        ? null
        : String(row.runnerName),
    podId:
      row.podId === null || row.podId === undefined ? null : String(row.podId),
    link: row.link === null || row.link === undefined ? null : String(row.link),
    count: Number(row.count),
    firstSeenAt: Number(row.firstSeenAt),
    lastSeenAt: Number(row.lastSeenAt),
    lastEventFingerprint: String(row.lastEventFingerprint ?? ""),
    acknowledgedBy:
      row.acknowledgedBy === null || row.acknowledgedBy === undefined
        ? null
        : String(row.acknowledgedBy),
    acknowledgedAt:
      row.acknowledgedAt === null || row.acknowledgedAt === undefined
        ? null
        : Number(row.acknowledgedAt),
    dismissedBy:
      row.dismissedBy === null || row.dismissedBy === undefined
        ? null
        : String(row.dismissedBy),
    dismissedAt:
      row.dismissedAt === null || row.dismissedAt === undefined
        ? null
        : Number(row.dismissedAt),
    resolvedAt:
      row.resolvedAt === null || row.resolvedAt === undefined
        ? null
        : Number(row.resolvedAt),
  };
}

function toReconciledAlert(state: StoredAlertState): ReconciledAlert {
  return {
    key: state.key,
    kind: state.kind,
    severity: state.severity,
    status: state.status === "dismissed" ? "resolved" : state.status,
    message: state.message,
    count: state.count,
    firstSeenAt: state.firstSeenAt,
    lastSeenAt: state.lastSeenAt,
    acknowledgedBy: state.acknowledgedBy,
    acknowledgedAt: state.acknowledgedAt,
    resolvedAt: state.resolvedAt,
    ...(state.poolId !== null ? { poolId: state.poolId } : {}),
    ...(state.poolName !== null ? { poolName: state.poolName } : {}),
    ...(state.runnerId !== null ? { runnerId: state.runnerId } : {}),
    ...(state.runnerName !== null ? { runnerName: state.runnerName } : {}),
    ...(state.podId !== null ? { podId: state.podId } : {}),
    ...(state.link !== null ? { link: state.link } : {}),
  };
}

function canAutoResolve(
  state: StoredAlertState,
  options: ReconcileAlertsOptions,
): boolean {
  if (
    state.kind === "queue-wait-high" &&
    state.poolId !== null &&
    options.unobservedQueuePoolIds?.has(state.poolId)
  )
    return false;
  if (options.budgetsUnavailable && budgetAlertKinds.has(state.kind))
    return false;
  if (options.databaseBytesUnavailable && state.kind === "database-size")
    return false;
  if (
    state.poolId !== null &&
    options.unobservedPoolIds?.has(state.poolId) &&
    poolObservationAlertKinds.has(state.kind)
  ) {
    return false;
  }
  return true;
}

const selectAlertStateColumns = `
  SELECT alert_key AS key, kind, severity, status, message,
    pool_id AS poolId, pool_name AS poolName, runner_id AS runnerId, runner_name AS runnerName,
    pod_id AS podId, link, occurrence_count AS count, first_seen_at AS firstSeenAt,
    last_seen_at AS lastSeenAt, last_event_fingerprint AS lastEventFingerprint,
    acknowledged_by AS acknowledgedBy, acknowledged_at AS acknowledgedAt,
    dismissed_by AS dismissedBy, dismissed_at AS dismissedAt, resolved_at AS resolvedAt
  FROM alert_states`;

const upsertAlertStateSql = `
  INSERT INTO alert_states (
    alert_key, kind, severity, status, message,
    pool_id, pool_name, runner_id, runner_name, pod_id, link,
    occurrence_count, first_seen_at, last_seen_at, last_event_fingerprint,
    acknowledged_by, acknowledged_at, dismissed_by, dismissed_at, resolved_at
  ) VALUES (
    $key, $kind, $severity, $status, $message,
    $poolId, $poolName, $runnerId, $runnerName, $podId, $link,
    $count, $firstSeenAt, $lastSeenAt, $lastEventFingerprint,
    $acknowledgedBy, $acknowledgedAt, $dismissedBy, $dismissedAt, $resolvedAt
  )
  ON CONFLICT (alert_key) DO UPDATE SET
    kind = excluded.kind,
    severity = excluded.severity,
    status = excluded.status,
    message = excluded.message,
    pool_id = excluded.pool_id,
    pool_name = excluded.pool_name,
    runner_id = excluded.runner_id,
    runner_name = excluded.runner_name,
    pod_id = excluded.pod_id,
    link = excluded.link,
    occurrence_count = excluded.occurrence_count,
    first_seen_at = excluded.first_seen_at,
    last_seen_at = excluded.last_seen_at,
    last_event_fingerprint = excluded.last_event_fingerprint,
    acknowledged_by = excluded.acknowledged_by,
    acknowledged_at = excluded.acknowledged_at,
    dismissed_by = excluded.dismissed_by,
    dismissed_at = excluded.dismissed_at,
    resolved_at = excluded.resolved_at
`;

function upsertArgs(state: StoredAlertState) {
  return {
    $key: state.key,
    $kind: state.kind,
    $severity: state.severity,
    $status: state.status,
    $message: state.message,
    $poolId: state.poolId,
    $poolName: state.poolName,
    $runnerId: state.runnerId,
    $runnerName: state.runnerName,
    $podId: state.podId,
    $link: state.link,
    $count: state.count,
    $firstSeenAt: state.firstSeenAt,
    $lastSeenAt: state.lastSeenAt,
    $lastEventFingerprint: state.lastEventFingerprint,
    $acknowledgedBy: state.acknowledgedBy,
    $acknowledgedAt: state.acknowledgedAt,
    $dismissedBy: state.dismissedBy,
    $dismissedAt: state.dismissedAt,
    $resolvedAt: state.resolvedAt,
  };
}

function sameStoredState(a: StoredAlertState, b: StoredAlertState): boolean {
  return (
    a.kind === b.kind &&
    a.severity === b.severity &&
    a.status === b.status &&
    a.message === b.message &&
    a.poolId === b.poolId &&
    a.poolName === b.poolName &&
    a.runnerId === b.runnerId &&
    a.runnerName === b.runnerName &&
    a.podId === b.podId &&
    a.link === b.link &&
    a.count === b.count &&
    a.firstSeenAt === b.firstSeenAt &&
    a.lastSeenAt === b.lastSeenAt &&
    a.lastEventFingerprint === b.lastEventFingerprint &&
    a.acknowledgedBy === b.acknowledgedBy &&
    a.acknowledgedAt === b.acknowledgedAt &&
    a.dismissedBy === b.dismissedBy &&
    a.dismissedAt === b.dismissedAt &&
    a.resolvedAt === b.resolvedAt
  );
}

/**
 * Reconcile the live alert conditions visible to `poolIds` against persisted
 * alert lifecycle rows: open new conditions, bump count on genuinely new
 * occurrences without inflating on identical polling ticks, auto-resolve
 * cleared conditions, and reopen resolved/dismissed alerts when they recur.
 */
export async function reconcileAlertStates(
  store: BatchRunner,
  poolIds: "*" | readonly string[],
  activeAlerts: readonly ActiveAlertInput[],
  now: number,
  options: ReconcileAlertsOptions = {},
): Promise<{ active: ReconciledAlert[]; resolved: ReconciledAlert[] }> {
  const args = scopeArgs(poolIds);
  const [rows] = await store.runBatch([
    {
      sql: `${selectAlertStateColumns} WHERE $all OR pool_id IS NULL OR pool_id IN (SELECT value FROM json_each($pools))`,
      args,
    },
  ]);

  const existingByKey = new Map<string, StoredAlertState>();
  for (const raw of rows!) {
    const state = parseStoredAlertRow(raw);
    if (
      poolIds !== "*" &&
      state.poolId === null &&
      fleetOnlyAlertKinds.has(state.kind)
    )
      continue;
    existingByKey.set(state.key, state);
  }

  const nextByKey = new Map<string, StoredAlertState>();
  const changed: StoredAlertState[] = [];
  const activeKeys = new Set<string>();

  for (const incoming of activeAlerts) {
    activeKeys.add(incoming.key);
    const incomingCount = Math.max(1, incoming.count ?? 1);
    const existing = existingByKey.get(incoming.key);
    const common = {
      key: incoming.key,
      kind: incoming.kind,
      severity: incoming.severity,
      message: incoming.message,
      poolId: incoming.poolId ?? null,
      poolName: incoming.poolName ?? null,
      runnerId: incoming.runnerId ?? null,
      runnerName: incoming.runnerName ?? null,
      podId: incoming.podId ?? null,
      link: incoming.link ?? null,
    };

    let next: StoredAlertState;
    if (!existing) {
      next = {
        ...common,
        status: "open",
        count: incomingCount,
        firstSeenAt: now,
        lastSeenAt: now,
        lastEventFingerprint: incoming.eventFingerprint,
        acknowledgedBy: null,
        acknowledgedAt: null,
        dismissedBy: null,
        dismissedAt: null,
        resolvedAt: null,
      };
    } else if (existing.status === "resolved") {
      // Condition recurred after auto-resolution -> reopen to open and bump count.
      next = {
        ...common,
        status: "open",
        count: existing.count + incomingCount,
        firstSeenAt: existing.firstSeenAt,
        lastSeenAt: now,
        lastEventFingerprint: incoming.eventFingerprint,
        acknowledgedBy: null,
        acknowledgedAt: null,
        dismissedBy: null,
        dismissedAt: null,
        resolvedAt: null,
      };
    } else if (existing.status === "dismissed") {
      if (incoming.eventFingerprint !== existing.lastEventFingerprint) {
        // Newer occurrence (or recurrence after clearing) -> reopen to open.
        next = {
          ...common,
          status: "open",
          count: existing.count + incomingCount,
          firstSeenAt: existing.firstSeenAt,
          lastSeenAt: now,
          lastEventFingerprint: incoming.eventFingerprint,
          acknowledgedBy: null,
          acknowledgedAt: null,
          dismissedBy: null,
          dismissedAt: null,
          resolvedAt: null,
        };
      } else {
        // Same occurrence remains dismissed (hidden).
        next = {
          ...existing,
          ...common,
        };
      }
    } else {
      // Currently "open" or "acknowledged".
      const newOccurrence =
        incoming.eventFingerprint !== existing.lastEventFingerprint;
      next = {
        ...existing,
        ...common,
        count: newOccurrence
          ? Math.max(existing.count + 1, incomingCount)
          : Math.max(existing.count, incomingCount),
        lastSeenAt: newOccurrence ? now : existing.lastSeenAt,
        lastEventFingerprint: incoming.eventFingerprint,
      };
    }

    nextByKey.set(incoming.key, next);
    if (!existing || !sameStoredState(existing, next)) changed.push(next);
  }

  for (const [key, existing] of existingByKey) {
    if (activeKeys.has(key)) continue;
    if (
      (existing.status === "open" || existing.status === "acknowledged") &&
      canAutoResolve(existing, options)
    ) {
      const resolvedState: StoredAlertState = {
        ...existing,
        status: "resolved",
        resolvedAt: now,
        lastEventFingerprint: "",
      };
      nextByKey.set(key, resolvedState);
      changed.push(resolvedState);
    } else if (
      existing.status === "dismissed" &&
      existing.lastEventFingerprint !== "" &&
      canAutoResolve(existing, options)
    ) {
      // Mark dismissed alert as cleared so any future recurrence reopens it.
      const clearedDismissed: StoredAlertState = {
        ...existing,
        lastEventFingerprint: "",
        resolvedAt: existing.resolvedAt ?? now,
      };
      nextByKey.set(key, clearedDismissed);
      changed.push(clearedDismissed);
    } else {
      nextByKey.set(key, existing);
    }
  }

  if (changed.length > 0) {
    const pruneBefore = Math.max(0, now - alertPruneAgeMs);
    await store.runBatch([
      ...changed.map((state) => ({
        sql: upsertAlertStateSql,
        args: upsertArgs(state),
      })),
      {
        sql: `DELETE FROM alert_states
          WHERE status IN ('resolved', 'dismissed')
            AND coalesce(resolved_at, dismissed_at, last_seen_at) < $pruneBefore`,
        args: { $pruneBefore: pruneBefore },
      },
    ]);
  }

  const active: ReconciledAlert[] = [];
  const resolved: ReconciledAlert[] = [];
  const resolvedCutoff = now - resolvedVisibleWindowMs;

  for (const state of nextByKey.values()) {
    if (state.status === "dismissed") continue;
    if (state.status === "resolved") {
      if ((state.resolvedAt ?? state.lastSeenAt) >= resolvedCutoff) {
        resolved.push(toReconciledAlert(state));
      }
      continue;
    }
    active.push(toReconciledAlert(state));
  }

  active.sort(
    (a, b) =>
      activeStatusRank[a.status as "open" | "acknowledged"] -
        activeStatusRank[b.status as "open" | "acknowledged"] ||
      severityRank[a.severity] - severityRank[b.severity] ||
      b.lastSeenAt - a.lastSeenAt ||
      a.key.localeCompare(b.key),
  );
  resolved.sort(
    (a, b) =>
      (b.resolvedAt ?? b.lastSeenAt) - (a.resolvedAt ?? a.lastSeenAt) ||
      a.key.localeCompare(b.key),
  );

  return { active, resolved: resolved.slice(0, resolvedMaxReturned) };
}

/** Read persisted alert states by key to authorize mutations before updating them. */
export async function readAlertStatesByKeys(
  store: BatchRunner,
  keys: readonly string[],
): Promise<StoredAlertState[]> {
  if (!keys.length) return [];
  const [rows] = await store.runBatch([
    {
      sql: `${selectAlertStateColumns} WHERE alert_key IN (SELECT value FROM json_each($keys))`,
      args: { $keys: JSON.stringify(keys) },
    },
  ]);
  return rows!.map((row) => parseStoredAlertRow(row));
}

/** Persist acknowledgement for the specified alert keys. */
export async function acknowledgeAlertStates(
  store: BatchRunner,
  keys: readonly string[],
  actor: string,
  now: number,
): Promise<void> {
  if (!keys.length) return;
  await store.runBatch([
    {
      sql: `UPDATE alert_states
      SET status = 'acknowledged',
        acknowledged_by = CASE WHEN status = 'open' THEN $actor ELSE coalesce(acknowledged_by, $actor) END,
        acknowledged_at = CASE WHEN status = 'open' THEN $now ELSE coalesce(acknowledged_at, $now) END
      WHERE alert_key IN (SELECT value FROM json_each($keys)) AND status IN ('open', 'acknowledged')`,
      args: { $keys: JSON.stringify(keys), $actor: actor, $now: now },
    },
  ]);
}

/** Persist dismissal for the specified alert keys (hiding them until recurrence). */
export async function dismissAlertStates(
  store: BatchRunner,
  keys: readonly string[],
  actor: string,
  now: number,
): Promise<void> {
  if (!keys.length) return;
  await store.runBatch([
    {
      sql: `UPDATE alert_states
      SET status = 'dismissed', dismissed_by = $actor, dismissed_at = $now
      WHERE alert_key IN (SELECT value FROM json_each($keys))`,
      args: { $keys: JSON.stringify(keys), $actor: actor, $now: now },
    },
  ]);
}

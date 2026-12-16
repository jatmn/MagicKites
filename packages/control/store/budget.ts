import {
  guard,
  leaseGuard,
  GuardFailedError,
  type BatchRow,
  type BatchRunner,
  type BatchStatement,
} from "./batch";
import type { LeaseIdentity } from "./contracts";
import type { BudgetHold, BudgetMode, BudgetUsage } from "../budget/budget";

export type BudgetScopeKey =
  { kind: "fleet"; id: "*" } | { kind: "pool"; id: string };

export interface StoredBudgetPolicy {
  /** Zero while the scope has never had a budget. */
  revision: number;
  mode: BudgetMode;
  limitMicrodollars: number | null;
  reserveMicrodollars: number;
  warningMicrodollars: number | null;
  /** Fleet only: what each new runner reserves until usage covers it. */
  runnerAllowanceMicrodollars: number;
  actorId: string | null;
  changedAt: number | null;
}

export interface StoredBudget {
  scope: BudgetScopeKey;
  policy: StoredBudgetPolicy;
  hold: BudgetHold | null;
  holdGeneration: number;
  usage: BudgetUsage | null;
  evaluatedAt: number | null;
  /** Advances on every state write; zero before the first. */
  version: number;
  /** Allowances of creates not yet covered by measured usage. */
  reservedMicrodollars: number;
}

const noBudget: StoredBudgetPolicy = {
  revision: 0,
  mode: "warn",
  limitMicrodollars: null,
  reserveMicrodollars: 0,
  warningMicrodollars: null,
  runnerAllowanceMicrodollars: 0,
  actorId: null,
  changedAt: null,
};

const readBudgetsSelect = `SELECT s.kind, s.id,
    p.revision AS policyRevision, p.mode AS policyMode, p.limit_microdollars AS policyLimit,
    p.reserve_microdollars AS policyReserve, p.warning_microdollars AS policyWarning,
    p.runner_allowance_microdollars AS policyAllowance, p.actor_id AS policyActor, p.changed_at AS policyChangedAt,
    st.hold_json AS hold, coalesce(st.hold_generation, 0) AS holdGeneration, st.usage_json AS usage,
    st.evaluated_at AS evaluatedAt, coalesce(st.version, 0) AS version,
    (SELECT coalesce(sum(r.allowance_microdollars), 0) FROM capacity_reservations AS r
      WHERE r.scope_kind = s.kind AND r.scope_id = s.id AND r.released_at IS NULL
        AND r.covered_until > coalesce(json_extract(st.usage_json, '$.coveredThroughMs'), 0)) AS reserved
  FROM s LEFT JOIN budget_state AS st ON st.scope_kind = s.kind AND st.scope_id = s.id
  LEFT JOIN budget_policy AS p ON p.scope_kind = s.kind AND p.scope_id = s.id
    AND p.revision = (SELECT max(revision) FROM budget_policy WHERE scope_kind = s.kind AND scope_id = s.id)`;

/** The fleet's and the given pools' budgets, holds, last usage and outstanding reservations. */
export async function readBudgets(
  store: BatchRunner,
  poolIds: "*" | readonly string[],
): Promise<{ fleet: StoredBudget; pools: Map<string, StoredBudget> }> {
  let statement: BatchStatement;
  if (poolIds === "*") {
    statement = {
      sql: `WITH s(kind, id) AS (
          SELECT 'fleet', '*'
          UNION ALL SELECT 'pool', pool_id FROM pools WHERE archived_at IS NULL
        )
        ${readBudgetsSelect}`,
    };
  } else if (poolIds.length === 0) {
    statement = {
      sql: `WITH s(kind, id) AS (SELECT 'fleet', '*') ${readBudgetsSelect}`,
    };
  } else if (poolIds.length === 1) {
    statement = {
      sql: `WITH s(kind, id) AS (
          SELECT 'fleet', '*'
          UNION ALL SELECT 'pool', pool_id FROM pools WHERE pool_id = $poolId AND archived_at IS NULL
        )
        ${readBudgetsSelect}`,
      args: { $poolId: poolIds[0]! },
    };
  } else {
    statement = {
      sql: `WITH s(kind, id) AS (
          SELECT 'fleet', '*'
          UNION ALL SELECT 'pool', pool_id FROM pools WHERE archived_at IS NULL AND pool_id IN (SELECT value FROM json_each($pools))
        )
        ${readBudgetsSelect}`,
      args: { $pools: JSON.stringify(poolIds) },
    };
  }
  const [rows] = await store.runBatch([statement]);
  let fleet: StoredBudget | null = null;
  const pools = new Map<string, StoredBudget>();
  for (const row of rows!) {
    const policy: StoredBudgetPolicy =
      row.policyRevision !== null && row.policyRevision !== undefined
        ? {
            revision: Number(row.policyRevision),
            mode: row.policyMode as BudgetMode,
            limitMicrodollars:
              row.policyLimit === null ? null : Number(row.policyLimit),
            reserveMicrodollars: Number(row.policyReserve),
            warningMicrodollars:
              row.policyWarning === null ? null : Number(row.policyWarning),
            runnerAllowanceMicrodollars: Number(row.policyAllowance),
            actorId: String(row.policyActor),
            changedAt: Number(row.policyChangedAt),
          }
        : noBudget;
    const budget: StoredBudget = {
      scope:
        row.kind === "fleet"
          ? { kind: "fleet", id: "*" }
          : { kind: "pool", id: String(row.id) },
      policy,
      hold:
        typeof row.hold === "string"
          ? (JSON.parse(row.hold) as BudgetHold)
          : null,
      holdGeneration: Number(row.holdGeneration),
      usage:
        typeof row.usage === "string"
          ? (JSON.parse(row.usage) as BudgetUsage)
          : null,
      evaluatedAt:
        row.evaluatedAt === null || row.evaluatedAt === undefined
          ? null
          : Number(row.evaluatedAt),
      version: Number(row.version),
      reservedMicrodollars: Number(row.reserved),
    };
    if (budget.scope.kind === "fleet") fleet = budget;
    else pools.set(budget.scope.id, budget);
  }
  return { fleet: fleet!, pools };
}

/**
 * Save a new budget revision for a scope, if the editor saw the current one.
 * Returns the new revision, or null on a conflict.
 */
export async function setBudgetPolicy(
  store: BatchRunner,
  change: {
    scope: BudgetScopeKey;
    expectedRevision: number;
    mode: BudgetMode;
    limitMicrodollars: number | null;
    reserveMicrodollars: number;
    warningMicrodollars: number | null;
    runnerAllowanceMicrodollars: number;
    actorId: string;
    now: number;
  },
): Promise<number | null> {
  const args = {
    $kind: change.scope.kind,
    $id: change.scope.id,
    $expected: change.expectedRevision,
  };
  const detail = JSON.stringify({
    revision: change.expectedRevision + 1,
    mode: change.mode,
    limitMicrodollars: change.limitMicrodollars,
    reserveMicrodollars: change.reserveMicrodollars,
    warningMicrodollars: change.warningMicrodollars,
    runnerAllowanceMicrodollars: change.runnerAllowanceMicrodollars,
  });
  try {
    await store.runBatch([
      guard(
        "revision",
        `coalesce((SELECT max(revision) FROM budget_policy WHERE scope_kind = $kind AND scope_id = $id), 0) = $expected
        AND ($kind = 'fleet' OR EXISTS (SELECT 1 FROM pools WHERE pool_id = $id AND archived_at IS NULL))`,
        args,
      ),
      {
        sql: `INSERT INTO budget_policy (scope_kind, scope_id, revision, mode, limit_microdollars, reserve_microdollars,
            warning_microdollars, runner_allowance_microdollars, actor_id, changed_at)
          VALUES ($kind, $id, $expected + 1, $mode, $limit, $reserve, $warning, $allowance, $actor, $now)`,
        args: {
          ...args,
          $mode: change.mode,
          $limit: change.limitMicrodollars,
          $reserve: change.reserveMicrodollars,
          $warning: change.warningMicrodollars,
          $allowance: change.runnerAllowanceMicrodollars,
          $actor: change.actorId,
          $now: change.now,
        },
      },
      {
        sql: `INSERT INTO budget_events (scope_kind, scope_id, occurred_at, actor_type, actor_id, kind, detail_json)
          VALUES ($kind, $id, $now, 'github', $actor, 'policy-changed', $detail)`,
        args: {
          $kind: change.scope.kind,
          $id: change.scope.id,
          $now: change.now,
          $actor: change.actorId,
          $detail: detail,
        },
      },
      // Advance the scope's version, so a create or a control-loop evaluation judged on the old policy is refused.
      {
        sql: `INSERT INTO budget_state (scope_kind, scope_id, hold_json, hold_generation, usage_json, evaluated_at, version)
          VALUES ($kind, $id, NULL, 0, NULL, $now, 1)
          ON CONFLICT (scope_kind, scope_id) DO UPDATE SET version = budget_state.version + 1`,
        args: {
          $kind: change.scope.kind,
          $id: change.scope.id,
          $now: change.now,
        },
      },
    ]);
  } catch (error) {
    if (error instanceof GuardFailedError) return null;
    throw error;
  }
  return change.expectedRevision + 1;
}

export interface BudgetEvaluation {
  scope: BudgetScopeKey;
  /** The version read; the write is refused if anything changed the scope since. */
  expectedVersion: number;
  hold: BudgetHold | null;
  holdGeneration: number;
  usage: BudgetUsage | null;
  /** True when this evaluation latched a new hold, which is audited. */
  latched: boolean;
}

const maxEvaluationChunk = 100;

function hasDuplicateScopes(evaluations: readonly BudgetEvaluation[]): boolean {
  const seen = new Set<string>();
  for (const evaluation of evaluations) {
    const key = `${evaluation.scope.kind}:${evaluation.scope.id}`;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/**
 * Persist evaluated holds and usage under the lease fence. A scope changed
 * since it was read, such as by a hold release, fails the whole write; the
 * next pass evaluates again.
 */
export async function recordBudgetEvaluations(
  store: BatchRunner,
  lease: LeaseIdentity,
  evaluations: readonly BudgetEvaluation[],
  now: number,
): Promise<void> {
  const statements: BatchStatement[] = [leaseGuard(lease)];
  if (evaluations.length > 1 && !hasDuplicateScopes(evaluations)) {
    for (
      let offset = 0;
      offset < evaluations.length;
      offset += maxEvaluationChunk
    ) {
      const chunk = evaluations.slice(offset, offset + maxEvaluationChunk);
      const guardChecks: string[] = [];
      const guardArgs: Record<string, unknown> = {};
      const stateValues: string[] = [];
      const stateArgs: Record<string, unknown> = { $now: now };
      const eventValues: string[] = [];
      const eventArgs: Record<string, unknown> = { $now: now };

      for (let i = 0; i < chunk.length; i++) {
        const evaluation = chunk[i]!;
        const k = `$k${i}`;
        const id = `$i${i}`;
        const v = `$v${i}`;
        const h = `$h${i}`;
        const g = `$g${i}`;
        const u = `$u${i}`;
        guardChecks.push(
          `coalesce((SELECT version FROM budget_state WHERE scope_kind = ${k} AND scope_id = ${id}), 0) = ${v}`,
        );
        guardArgs[k] = evaluation.scope.kind;
        guardArgs[id] = evaluation.scope.id;
        guardArgs[v] = evaluation.expectedVersion;

        stateValues.push(`(${k}, ${id}, ${h}, ${g}, ${u}, $now, 1)`);
        stateArgs[k] = evaluation.scope.kind;
        stateArgs[id] = evaluation.scope.id;
        stateArgs[h] = evaluation.hold ? JSON.stringify(evaluation.hold) : null;
        stateArgs[g] = evaluation.holdGeneration;
        stateArgs[u] = evaluation.usage
          ? JSON.stringify(evaluation.usage)
          : null;

        if (evaluation.latched && evaluation.hold) {
          const e = eventValues.length;
          const ek = `$k${e}`;
          const ei = `$i${e}`;
          const ed = `$d${e}`;
          eventValues.push(
            `(${ek}, ${ei}, $now, 'system', 'control-loop', 'hold-latched', ${ed})`,
          );
          eventArgs[ek] = evaluation.scope.kind;
          eventArgs[ei] = evaluation.scope.id;
          eventArgs[ed] = JSON.stringify({
            ...evaluation.hold,
            holdGeneration: evaluation.holdGeneration,
          });
        }
      }

      statements.push(
        guard("budget-version", guardChecks.join(" AND "), guardArgs),
        {
          sql: `INSERT INTO budget_state (scope_kind, scope_id, hold_json, hold_generation, usage_json, evaluated_at, version)
            VALUES ${stateValues.join(", ")}
            ON CONFLICT (scope_kind, scope_id) DO UPDATE SET hold_json = excluded.hold_json,
              hold_generation = excluded.hold_generation, usage_json = excluded.usage_json,
              evaluated_at = excluded.evaluated_at, version = budget_state.version + 1`,
          args: stateArgs,
        },
      );
      if (eventValues.length > 0) {
        statements.push({
          sql: `INSERT INTO budget_events (scope_kind, scope_id, occurred_at, actor_type, actor_id, kind, detail_json)
            VALUES ${eventValues.join(", ")}`,
          args: eventArgs,
        });
      }
    }
    await store.runBatch(statements);
    return;
  }

  for (const evaluation of evaluations) {
    const args = { $kind: evaluation.scope.kind, $id: evaluation.scope.id };
    statements.push(
      guard(
        "budget-version",
        `coalesce((SELECT version FROM budget_state WHERE scope_kind = $kind AND scope_id = $id), 0) = $version`,
        { ...args, $version: evaluation.expectedVersion },
      ),
      {
        sql: `INSERT INTO budget_state (scope_kind, scope_id, hold_json, hold_generation, usage_json, evaluated_at, version)
          VALUES ($kind, $id, $hold, $generation, $usage, $now, 1)
          ON CONFLICT (scope_kind, scope_id) DO UPDATE SET hold_json = excluded.hold_json,
            hold_generation = excluded.hold_generation, usage_json = excluded.usage_json,
            evaluated_at = excluded.evaluated_at, version = budget_state.version + 1`,
        args: {
          ...args,
          $hold: evaluation.hold ? JSON.stringify(evaluation.hold) : null,
          $generation: evaluation.holdGeneration,
          $usage: evaluation.usage ? JSON.stringify(evaluation.usage) : null,
          $now: now,
        },
      },
    );
    if (evaluation.latched && evaluation.hold) {
      statements.push({
        sql: `INSERT INTO budget_events (scope_kind, scope_id, occurred_at, actor_type, actor_id, kind, detail_json)
          VALUES ($kind, $id, $now, 'system', 'control-loop', 'hold-latched', $detail)`,
        args: {
          ...args,
          $now: now,
          $detail: JSON.stringify({
            ...evaluation.hold,
            holdGeneration: evaluation.holdGeneration,
          }),
        },
      });
    }
  }
  await store.runBatch(statements);
}

/**
 * Clear a scope's hold after the caller checked fresh usage and the Admin's
 * acknowledgement. Refused (false) if the hold, its generation, the policy
 * revision or anything else about the scope changed since it was read.
 */
export async function clearBudgetHold(
  store: BatchRunner,
  release: {
    scope: BudgetScopeKey;
    expectedVersion: number;
    expectedHoldGeneration: number;
    expectedPolicyRevision: number;
    actorId: string;
    now: number;
    detail: unknown;
  },
): Promise<boolean> {
  const args = { $kind: release.scope.kind, $id: release.scope.id };
  try {
    await store.runBatch([
      guard(
        "budget-release",
        `EXISTS (SELECT 1 FROM budget_state WHERE scope_kind = $kind AND scope_id = $id
          AND version = $version AND hold_generation = $generation AND hold_json IS NOT NULL)
        AND coalesce((SELECT max(revision) FROM budget_policy WHERE scope_kind = $kind AND scope_id = $id), 0) = $revision`,
        {
          ...args,
          $version: release.expectedVersion,
          $generation: release.expectedHoldGeneration,
          $revision: release.expectedPolicyRevision,
        },
      ),
      {
        sql: "UPDATE budget_state SET hold_json = NULL, version = version + 1 WHERE scope_kind = $kind AND scope_id = $id",
        args,
      },
      {
        sql: `INSERT INTO budget_events (scope_kind, scope_id, occurred_at, actor_type, actor_id, kind, detail_json)
          VALUES ($kind, $id, $now, 'github', $actor, 'hold-released', $detail)`,
        args: {
          ...args,
          $now: release.now,
          $actor: release.actorId,
          $detail: JSON.stringify(release.detail),
        },
      },
    ]);
  } catch (error) {
    if (error instanceof GuardFailedError) return false;
    throw error;
  }
  return true;
}

const scopeEventsSql = `SELECT occurred_at AS at, actor_type AS actorType, actor_id AS actorId, kind, detail_json AS detail
  FROM budget_events WHERE scope_kind = $kind AND scope_id = $id ORDER BY occurred_at DESC, rowid DESC LIMIT $limit`;

const maxIndexedEventScopes = 32;

function parseBudgetEvent(row: BatchRow) {
  return {
    at: Number(row.at),
    actor: `${String(row.actorType)}:${String(row.actorId)}`,
    kind: String(row.kind),
    detail: JSON.parse(String(row.detail)) as unknown,
  };
}

export async function readBudgetEvents(
  store: BatchRunner,
  scope: BudgetScopeKey,
  limit = 20,
) {
  const [rows] = await store.runBatch([
    {
      sql: scopeEventsSql,
      args: { $kind: scope.kind, $id: scope.id, $limit: limit },
    },
  ]);
  return rows!.map(parseBudgetEvent);
}

/** Read the latest events for multiple budget scopes in a single batch. */
export async function readBudgetEventsForScopes(
  store: BatchRunner,
  scopes: readonly BudgetScopeKey[],
  limit = 20,
): Promise<
  Map<
    string,
    Array<{ at: number; actor: string; kind: string; detail: unknown }>
  >
> {
  const result = new Map<
    string,
    Array<{ at: number; actor: string; kind: string; detail: unknown }>
  >();
  if (!scopes.length) return result;
  const unique: Array<{ key: string; scope: BudgetScopeKey }> = [];
  for (const scope of scopes) {
    const key = `${scope.kind}:${scope.id}`;
    if (!result.has(key)) {
      result.set(key, []);
      unique.push({ key, scope });
    }
  }
  if (unique.length <= maxIndexedEventScopes) {
    const batches = await store.runBatch(
      unique.map(({ scope }) => ({
        sql: scopeEventsSql,
        args: { $kind: scope.kind, $id: scope.id, $limit: limit },
      })),
    );
    for (let i = 0; i < unique.length; i++) {
      result.set(unique[i]!.key, batches[i]!.map(parseBudgetEvent));
    }
    return result;
  }
  const includeFleet = unique.some(({ scope }) => scope.kind === "fleet");
  const poolIds = unique
    .filter(({ scope }) => scope.kind === "pool")
    .map(({ scope }) => scope.id);
  const predicates: string[] = [];
  const args: Record<string, unknown> = { $limit: limit };
  if (includeFleet)
    predicates.push("(scope_kind = 'fleet' AND scope_id = '*')");
  if (poolIds.length > 0) {
    predicates.push(
      "(scope_kind = 'pool' AND scope_id IN (SELECT value FROM json_each($pools)))",
    );
    args.$pools = JSON.stringify(poolIds);
  }
  const [rows] = await store.runBatch([
    {
      sql: `WITH ranked AS (
      SELECT scope_kind AS scopeKind, scope_id AS scopeId, occurred_at AS at,
        actor_type AS actorType, actor_id AS actorId, kind, detail_json AS detail,
        row_number() OVER (PARTITION BY scope_kind, scope_id ORDER BY occurred_at DESC, rowid DESC) AS rn
      FROM budget_events
      WHERE ${predicates.join(" OR ")}
    )
    SELECT scopeKind, scopeId, at, actorType, actorId, kind, detail
    FROM ranked WHERE rn <= $limit ORDER BY scopeKind, scopeId, rn`,
      args,
    },
  ]);
  for (const row of rows!) {
    const key = `${String(row.scopeKind)}:${String(row.scopeId)}`;
    result.get(key)?.push(parseBudgetEvent(row));
  }
  return result;
}

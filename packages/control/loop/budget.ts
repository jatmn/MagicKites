import {
  admitRunner,
  budgetStateOf,
  budgetUsageMaxAgeMs,
  budgetUsageOf,
  enforces,
} from "../budget/admission.ts";
import {
  evaluatePoolBudgets,
  utcBudgetPeriod,
  type BudgetDecision,
  type BudgetUsage,
} from "../budget/budget.ts";
import type { UsageTotals } from "../budget/usage.ts";
import type { PilotGate } from "../engine/engine.ts";
import type { BatchRunner } from "../store/batch.ts";
import {
  readBudgets,
  recordBudgetEvaluations,
  type BudgetEvaluation,
  type StoredBudget,
} from "../store/budget.ts";
import type { LeaseIdentity } from "../store/contracts.ts";
import { providerErrorKind } from "../../providers/http.ts";
import { measurePeriod } from "./usage.ts";

/** The budget policy and latched hold are independent of the pool revision. */
type TargetBudgetState = readonly [
  policyRevision: number,
  holdGeneration: number,
  held: 0 | 1,
];

function targetBudgetState(
  stored: StoredBudget,
  decision?: BudgetDecision,
): TargetBudgetState {
  const hold = decision ? decision.hold : stored.hold;
  return [
    stored.policy.revision,
    decision?.holdGeneration ?? stored.holdGeneration,
    hold === null ? 0 : 1,
  ];
}

/** What a pass may do with a pool under its budgets. */
export interface PoolBudget {
  /** False when a hold, missing usage or too little headroom stops new runners. */
  mayGrow: boolean;
  /** True under a shutdown hold on the fleet or the pool: drain it to zero. */
  shutdown: boolean;
  /** Why growth stops, for the pass's result. */
  reason: string | null;
  /** True when budgets couldn't be read: the pass neither submits nor supersedes anything. */
  unavailable?: boolean;
  /** True when a failed usage/evaluation attempt is holding back growth. */
  usageCheckFailed?: boolean;
  targetBudgets?: { fleet: TargetBudgetState; pool: TargetBudgetState };
}

const zeroTotals: UsageTotals = {
  coreHours: 0,
  ramBlockHours: 0,
  ramGbHours: 0,
  egressGb: 0,
  runnerHours: 0,
  expectedPodMinutes: 0,
  completePodMinutes: 0,
  unpricedPodMinutes: 0,
  pricedMinutes: { any: 0, cpu: 0, ram: 0, egress: 0 },
  cost: { cpu: 0, ram: 0, egress: 0, total: 0 },
};

const lastEvaluationKey = new WeakMap<object, string>();

interface BudgetInputStamp {
  fiveMinuteMark: number | null;
  hourlyMark: number | null;
  rateCount: number;
  rateMaxChanged: number | null;
  rateSig: string;
  collectedCount: number;
  collectedMax: number;
  collectedSum: number;
  unmeasuredByPool: string;
  podCount: number;
  podMaxLastSeen: number;
  activePodRunners: number;
  bucketMaxFetched: number;
}

async function readBudgetInputStamp(
  store: BatchRunner,
  periodStartMs: number,
  now: number,
): Promise<BudgetInputStamp> {
  const [watermarks, rates, collected, unmeasured, pods, buckets] =
    await store.runBatch([
      {
        sql: "SELECT name, position FROM metric_watermarks WHERE name IN ('rollup:five-minute', 'rollup:hourly')",
      },
      {
        sql: `SELECT count(*) AS count, max(changed_at) AS maxChanged,
          coalesce(group_concat(effective_from || ':' || cpu_core_hour || ':' || ram_block_hour || ':' || egress_gb || ':' || changed_at, ','), '') AS rateSig
        FROM (SELECT effective_from, cpu_core_hour, ram_block_hour, egress_gb, changed_at FROM rate_cards ORDER BY effective_from)`,
      },
      {
        sql: `SELECT count(*) AS count, coalesce(max(position), -1) AS maxPos, coalesce(sum(position), 0) AS sumPos
        FROM metric_watermarks WHERE name >= 'collected:' AND name < 'collected;'`,
      },
      {
        sql: `SELECT pool_id AS poolId, count(*) AS count FROM runners
        WHERE deleted_at IS NULL AND app_id IS NOT NULL AND state IN ('starting', 'ready', 'draining')
          AND created_at < $settled
          AND NOT EXISTS (SELECT 1 FROM metric_watermarks WHERE name = 'collected:' || app_id)
        GROUP BY pool_id
        ORDER BY pool_id`,
        args: { $settled: now - 5 * 60_000 },
      },
      {
        sql: `SELECT count(*) AS count, coalesce(max(p.last_seen_at), -1) AS maxLastSeen,
          coalesce(sum(CASE WHEN r.state IN ('starting', 'ready', 'draining') THEN 1 ELSE 0 END), 0) AS activeRunners
        FROM pods AS p JOIN runners AS r ON r.runner_id = p.runner_id`,
      },
      {
        sql: `SELECT coalesce(max(fetched_at), -1) AS maxFetched FROM metric_buckets
        WHERE scope_kind = 'pod' AND tier IN ('five-minute', 'hourly') AND bucket_start >= $periodStart`,
        args: { $periodStart: periodStartMs },
      },
    ]);
  const marks = new Map(
    watermarks!.map((row) => [String(row.name), Number(row.position)]),
  );
  const optNum = (value: unknown) =>
    value === null || value === undefined ? null : Number(value);
  return {
    fiveMinuteMark: marks.get("rollup:five-minute") ?? null,
    hourlyMark: marks.get("rollup:hourly") ?? null,
    rateCount: Number(rates![0]?.count ?? 0),
    rateMaxChanged: optNum(rates![0]?.maxChanged),
    rateSig: String(rates![0]?.rateSig ?? ""),
    collectedCount: Number(collected![0]?.count ?? 0),
    collectedMax: Number(collected![0]?.maxPos ?? -1),
    collectedSum: Number(collected![0]?.sumPos ?? 0),
    unmeasuredByPool: unmeasured!
      .map((row) => `${String(row.poolId)}=${Number(row.count)}`)
      .join(","),
    podCount: Number(pods![0]?.count ?? 0),
    podMaxLastSeen: Number(pods![0]?.maxLastSeen ?? -1),
    activePodRunners: Number(pods![0]?.activeRunners ?? 0),
    bucketMaxFetched: Number(buckets![0]?.maxFetched ?? -1),
  };
}

function budgetScopeSignature(
  stored: StoredBudget,
  override?: {
    version: number;
    holdGeneration: number;
    hasHold: boolean;
    evaluated: boolean;
  },
): string {
  const { policy } = stored;
  const version = override?.version ?? stored.version;
  const holdGeneration = override?.holdGeneration ?? stored.holdGeneration;
  const hasHold = override ? override.hasHold : stored.hold !== null;
  const evaluated = override ? override.evaluated : stored.evaluatedAt !== null;
  return [
    stored.scope.id,
    policy.revision,
    policy.changedAt ?? "",
    policy.mode,
    policy.limitMicrodollars ?? "",
    policy.reserveMicrodollars,
    policy.warningMicrodollars ?? "",
    policy.runnerAllowanceMicrodollars,
    version,
    holdGeneration,
    hasHold ? 1 : 0,
    evaluated ? 1 : 0,
  ].join(":");
}

function buildEvaluationKey(
  stamp: BudgetInputStamp,
  periodStartMs: number,
  through: number,
  verified: boolean,
  fleet: StoredBudget,
  pools: ReadonlyMap<string, StoredBudget>,
  overrides?: ReadonlyMap<
    string,
    {
      version: number;
      holdGeneration: number;
      hasHold: boolean;
      evaluated: boolean;
    }
  >,
): string {
  const poolSigs = [...pools.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, stored]) =>
      budgetScopeSignature(stored, overrides?.get(`pool:${id}`)),
    );
  return [
    periodStartMs,
    through,
    verified ? 1 : 0,
    stamp.fiveMinuteMark ?? "",
    stamp.hourlyMark ?? "",
    stamp.rateCount,
    stamp.rateMaxChanged ?? "",
    stamp.rateSig,
    stamp.collectedCount,
    stamp.collectedMax,
    stamp.collectedSum,
    stamp.unmeasuredByPool,
    stamp.podCount,
    stamp.podMaxLastSeen,
    stamp.activePodRunners,
    stamp.bucketMaxFetched,
    budgetScopeSignature(fleet, overrides?.get("fleet:*")),
    ...poolSigs,
  ].join("|");
}

/**
 * Evaluate the fleet's and every pool's budget against this month's usage,
 * persist latched holds and the usage they were judged with, and say what
 * each pool may do. A hold, once latched, stays until an Admin releases it.
 * If usage can't be measured, stored holds still apply and enforcing
 * budgets stop growth.
 */
export async function evaluateBudgets(
  deps: {
    store: BatchRunner;
    verified: ReadonlySet<PilotGate>;
    now(): number;
    log?: (event: string, detail: Record<string, string>) => void;
  },
  lease: LeaseIdentity,
): Promise<Map<string, PoolBudget>> {
  const now = deps.now();
  const { fleet, pools } = await readBudgets(deps.store, "*");
  const result = new Map<string, PoolBudget>();
  const fallback = () => {
    // Without fresh usage, keep stored holds and let only non-enforcing budgets grow.
    for (const [poolId, pool] of pools) {
      const shutdown =
        fleet.hold?.mode === "shutdown" || pool.hold?.mode === "shutdown";
      const held = fleet.hold !== null || pool.hold !== null;
      const mayGrow = !held && !enforces(fleet) && !enforces(pool);
      result.set(poolId, {
        mayGrow,
        shutdown,
        reason: mayGrow
          ? null
          : held
            ? "budget-hold"
            : "budget-usage-unavailable",
        ...(!mayGrow && !held ? { usageCheckFailed: true } : {}),
        targetBudgets: {
          fleet: targetBudgetState(fleet),
          pool: targetBudgetState(pool),
        },
      });
    }
    return result;
  };

  const period = utcBudgetPeriod(now);
  const verified = deps.verified.has("usage-estimate");
  const clock = { nowMs: now, maxUsageAgeMs: budgetUsageMaxAgeMs };

  let stamp: BudgetInputStamp;
  try {
    stamp = await readBudgetInputStamp(deps.store, period.startMs, now);
  } catch (error) {
    deps.log?.("budget-usage-measurement-error", {
      error: providerErrorKind(error),
    });
    return fallback();
  }
  const expectedThrough = Math.max(
    period.startMs,
    Math.min(stamp.fiveMinuteMark ?? period.startMs, period.endMs, now),
  );
  const inputKey = buildEvaluationKey(
    stamp,
    period.startMs,
    expectedThrough,
    verified,
    fleet,
    pools,
  );
  const allHaveStoredUsage =
    fleet.evaluatedAt !== null &&
    fleet.usage !== null &&
    [...pools.values()].every(
      (pool) => pool.evaluatedAt !== null && pool.usage !== null,
    );
  if (allHaveStoredUsage && lastEvaluationKey.get(deps.store) === inputKey) {
    let wouldLatch = false;
    for (const [poolId, stored] of pools) {
      const decision = evaluatePoolBudgets(
        budgetStateOf(fleet),
        budgetStateOf(stored),
        clock,
        null,
      );
      if (
        decision.fleet.holdGeneration !== fleet.holdGeneration ||
        decision.pool.holdGeneration !== stored.holdGeneration
      ) {
        wouldLatch = true;
        break;
      }
      const growth = admitRunner(fleet, stored, now);
      const denial =
        growth.decision.fleet.denial ?? growth.decision.pool.denial;
      result.set(poolId, {
        mayGrow: growth.admission !== null,
        shutdown: decision.requestShutdown,
        reason: denial ? `budget-${denial}` : null,
        targetBudgets: {
          fleet: targetBudgetState(fleet, decision.fleet),
          pool: targetBudgetState(stored, decision.pool),
        },
      });
    }
    if (!wouldLatch) return result;
    result.clear();
  }

  let measured;
  try {
    measured = await measurePeriod(deps.store, { poolIds: "*", period, now });
  } catch (error) {
    deps.log?.("budget-usage-measurement-error", {
      error: providerErrorKind(error),
    });
    return fallback();
  }
  // A live runner whose app has never been collected has unknown usage, so its scope isn't complete.
  const unmeasured = measured.unmeasured;
  const usageOf = (totals: UsageTotals, complete: boolean): BudgetUsage =>
    budgetUsageOf(
      totals,
      period,
      measured.estimate.through,
      measured.measured && complete,
      verified,
    );
  const fleetUsage = usageOf(measured.estimate.totals, unmeasured.size === 0);
  const poolUsage = new Map(
    measured.estimate.pools.map(({ poolId, ...totals }) => [
      poolId,
      usageOf(totals, !unmeasured.has(poolId)),
    ]),
  );

  const evaluations: BudgetEvaluation[] = [];
  const writtenOverrides = new Map<
    string,
    {
      version: number;
      holdGeneration: number;
      hasHold: boolean;
      evaluated: boolean;
    }
  >();
  const sameJson = (a: unknown, b: unknown) =>
    a === b || JSON.stringify(a) === JSON.stringify(b);
  const record = (
    stored: StoredBudget,
    decision: BudgetDecision,
    usage: BudgetUsage,
  ) => {
    const unchanged =
      stored.evaluatedAt !== null &&
      stored.holdGeneration === decision.holdGeneration &&
      sameJson(stored.hold, decision.hold) &&
      sameJson(stored.usage, usage);
    if (unchanged) return;
    evaluations.push({
      scope: stored.scope,
      expectedVersion: stored.version,
      hold: decision.hold,
      holdGeneration: decision.holdGeneration,
      usage,
      latched: decision.holdGeneration > stored.holdGeneration,
    });
    writtenOverrides.set(`${stored.scope.kind}:${stored.scope.id}`, {
      version: stored.version + 1,
      holdGeneration: decision.holdGeneration,
      hasHold: decision.hold !== null,
      evaluated: true,
    });
  };
  let fleetDecision: BudgetDecision | null = null;
  for (const [poolId, stored] of pools) {
    const usage =
      poolUsage.get(poolId) ?? usageOf(zeroTotals, !unmeasured.has(poolId));
    const withUsage = (
      budget: StoredBudget,
      value: BudgetUsage,
    ): StoredBudget => ({ ...budget, usage: value });
    const decision = evaluatePoolBudgets(
      budgetStateOf(fleet, fleetUsage),
      budgetStateOf(stored, usage),
      clock,
      null,
    );
    fleetDecision ??= decision.fleet;
    record(stored, decision.pool, usage);
    // Growth is judged as the engine will judge a create: with the new holds and this usage.
    const latest = (
      budget: StoredBudget,
      scope: BudgetDecision,
      value: BudgetUsage,
    ): StoredBudget => ({
      ...withUsage(budget, value),
      hold: scope.hold,
      holdGeneration: scope.holdGeneration,
    });
    const growth = admitRunner(
      latest(fleet, decision.fleet, fleetUsage),
      latest(stored, decision.pool, usage),
      now,
    );
    const denial = growth.decision.fleet.denial ?? growth.decision.pool.denial;
    result.set(poolId, {
      mayGrow: growth.admission !== null,
      shutdown: decision.requestShutdown,
      reason: denial ? `budget-${denial}` : null,
      targetBudgets: {
        fleet: targetBudgetState(fleet, decision.fleet),
        pool: targetBudgetState(stored, decision.pool),
      },
    });
  }
  // With no pools the fleet is still evaluated, so its hold and usage stay current.
  fleetDecision ??= evaluatePoolBudgets(
    budgetStateOf(fleet, fleetUsage),
    budgetStateOf(
      {
        ...fleet,
        scope: { kind: "pool", id: "-" },
        policy: { ...fleet.policy, mode: "warn", limitMicrodollars: null },
        hold: null,
        holdGeneration: 0,
      },
      null,
    ),
    clock,
    null,
  ).fleet;
  record(fleet, fleetDecision, fleetUsage);
  if (evaluations.length > 0) {
    try {
      await recordBudgetEvaluations(deps.store, lease, evaluations, now);
    } catch (error) {
      lastEvaluationKey.delete(deps.store);
      deps.log?.("budget-evaluation-write-error", {
        error: providerErrorKind(error),
      });
      // A release or policy edit raced this pass, so these decisions may be stale: act only on the holds as
      // stored, and evaluate again next pass. A shutdown never starts from a hold that wasn't saved.
      result.clear();
      return fallback();
    }
  }
  lastEvaluationKey.set(
    deps.store,
    buildEvaluationKey(
      stamp,
      period.startMs,
      measured.estimate.through,
      verified,
      fleet,
      pools,
      writtenOverrides,
    ),
  );
  return result;
}

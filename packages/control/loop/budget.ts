import { admitRunner, budgetStateOf, budgetUsageMaxAgeMs, budgetUsageOf, enforces } from "../budget/admission.ts";
import { evaluatePoolBudgets, utcBudgetPeriod, type BudgetDecision, type BudgetUsage } from "../budget/budget.ts";
import type { UsageTotals } from "../budget/usage.ts";
import type { PilotGate } from "../engine/engine.ts";
import type { BatchRunner } from "../store/batch.ts";
import { readBudgets, recordBudgetEvaluations, type BudgetEvaluation, type StoredBudget } from "../store/budget.ts";
import type { LeaseIdentity } from "../store/contracts.ts";
import { providerErrorKind } from "../../providers/http.ts";
import { measurePeriod } from "./usage.ts";

/** The budget policy and latched hold are independent of the pool revision. */
type TargetBudgetState = readonly [policyRevision: number, holdGeneration: number, held: 0 | 1];

function targetBudgetState(stored: StoredBudget, decision?: BudgetDecision): TargetBudgetState {
  const hold = decision ? decision.hold : stored.hold;
  return [stored.policy.revision, decision?.holdGeneration ?? stored.holdGeneration, hold === null ? 0 : 1];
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
  coreHours: 0, ramBlockHours: 0, ramGbHours: 0, egressGb: 0, runnerHours: 0, expectedPodMinutes: 0, completePodMinutes: 0,
  unpricedPodMinutes: 0, pricedMinutes: { any: 0, cpu: 0, ram: 0, egress: 0 }, cost: { cpu: 0, ram: 0, egress: 0, total: 0 },
};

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
      const shutdown = fleet.hold?.mode === "shutdown" || pool.hold?.mode === "shutdown";
      const held = fleet.hold !== null || pool.hold !== null;
      const mayGrow = !held && !enforces(fleet) && !enforces(pool);
      result.set(poolId, {
        mayGrow, shutdown, reason: mayGrow ? null : held ? "budget-hold" : "budget-usage-unavailable",
        ...(!mayGrow && !held ? { usageCheckFailed: true } : {}),
        targetBudgets: { fleet: targetBudgetState(fleet), pool: targetBudgetState(pool) },
      });
    }
    return result;
  };

  const period = utcBudgetPeriod(now);
  let measured;
  try {
    measured = await measurePeriod(deps.store, { poolIds: "*", period, now });
  } catch (error) {
    deps.log?.("budget-usage-measurement-error", { error: providerErrorKind(error) });
    return fallback();
  }
  const verified = deps.verified.has("usage-estimate");
  // A live runner whose app has never been collected has unknown usage, so its scope isn't complete.
  const unmeasured = measured.unmeasured;
  const usageOf = (totals: UsageTotals, complete: boolean): BudgetUsage =>
    budgetUsageOf(totals, period, measured.estimate.through, measured.measured && complete, verified);
  const fleetUsage = usageOf(measured.estimate.totals, unmeasured.size === 0);
  const poolUsage = new Map(measured.estimate.pools.map(({ poolId, ...totals }) => [poolId, usageOf(totals, !unmeasured.has(poolId))]));
  const clock = { nowMs: now, maxUsageAgeMs: budgetUsageMaxAgeMs };

  const evaluations: BudgetEvaluation[] = [];
  const sameJson = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
  const record = (stored: StoredBudget, decision: BudgetDecision, usage: BudgetUsage) => {
    const unchanged = stored.evaluatedAt !== null &&
      stored.holdGeneration === decision.holdGeneration &&
      sameJson(stored.hold, decision.hold) &&
      sameJson(stored.usage, usage);
    if (unchanged) return;
    evaluations.push({
      scope: stored.scope, expectedVersion: stored.version, hold: decision.hold, holdGeneration: decision.holdGeneration,
      usage, latched: decision.holdGeneration > stored.holdGeneration,
    });
  };
  let fleetDecision: BudgetDecision | null = null;
  for (const [poolId, stored] of pools) {
    const usage = poolUsage.get(poolId) ?? usageOf(zeroTotals, !unmeasured.has(poolId));
    const withUsage = (budget: StoredBudget, value: BudgetUsage): StoredBudget => ({ ...budget, usage: value });
    const decision = evaluatePoolBudgets(budgetStateOf(fleet, fleetUsage), budgetStateOf(stored, usage), clock, null);
    fleetDecision ??= decision.fleet;
    record(stored, decision.pool, usage);
    // Growth is judged as the engine will judge a create: with the new holds and this usage.
    const latest = (budget: StoredBudget, scope: BudgetDecision, value: BudgetUsage): StoredBudget =>
      ({ ...withUsage(budget, value), hold: scope.hold, holdGeneration: scope.holdGeneration });
    const growth = admitRunner(latest(fleet, decision.fleet, fleetUsage), latest(stored, decision.pool, usage), now);
    const denial = growth.decision.fleet.denial ?? growth.decision.pool.denial;
    result.set(poolId, {
      mayGrow: growth.admission !== null,
      shutdown: decision.requestShutdown,
      reason: denial ? `budget-${denial}` : null,
      targetBudgets: { fleet: targetBudgetState(fleet, decision.fleet), pool: targetBudgetState(stored, decision.pool) },
    });
  }
  // With no pools the fleet is still evaluated, so its hold and usage stay current.
  fleetDecision ??= evaluatePoolBudgets(budgetStateOf(fleet, fleetUsage), budgetStateOf({ ...fleet, scope: { kind: "pool", id: "-" }, policy: { ...fleet.policy, mode: "warn", limitMicrodollars: null }, hold: null, holdGeneration: 0 }, null), clock, null).fleet;
  record(fleet, fleetDecision, fleetUsage);
  if (evaluations.length > 0) {
    try {
      await recordBudgetEvaluations(deps.store, lease, evaluations, now);
    } catch (error) {
      deps.log?.("budget-evaluation-write-error", { error: providerErrorKind(error) });
      // A release or policy edit raced this pass, so these decisions may be stale: act only on the holds as
      // stored, and evaluate again next pass. A shutdown never starts from a hold that wasn't saved.
      result.clear();
      return fallback();
    }
  }
  return result;
}

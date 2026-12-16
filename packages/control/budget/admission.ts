import {
  evaluatePoolBudgets,
  type BudgetDecision,
  type BudgetPeriod,
  type BudgetState,
  type BudgetUsage,
  type PoolBudgetDecision,
} from "./budget.ts";
import type { UsageTotals } from "./usage.ts";
import type { StoredBudget } from "../store/budget.ts";

const minute = 60_000;
/** Usage covered less recently than this is stale, which stops growth under an enforcing budget. */
export const budgetUsageMaxAgeMs = 20 * minute;
/**
 * A new runner's allowance stays reserved this long: past the next
 * five-minute roll-up that measures it, plus the shutdown grace.
 */
export const reservationWindowMs = 15 * minute;
/** Usage counts as complete when this share of expected pod-minutes was measured and all of it priced. */
const completeCoverage = 0.95;

/**
 * Usage as a budget reads it. Measured spend is scaled up by the missing
 * share of minutes, so a gap never reads as money left. It is complete only
 * when nearly every expected minute was measured and every one priced, and
 * it is a validated estimate only once the operator recorded the
 * `usage-estimate` pilot check.
 */
export function budgetUsageOf(
  totals: UsageTotals,
  period: BudgetPeriod,
  through: number,
  measured: boolean,
  verified: boolean,
): BudgetUsage {
  const { expectedPodMinutes: expected, completePodMinutes: complete } = totals;
  const spend =
    complete > 0 && expected > complete
      ? Math.ceil((totals.cost.total * expected) / complete)
      : totals.cost.total;
  return {
    periodStartMs: period.startMs,
    coveredThroughMs: through,
    spendMicrodollars: spend,
    complete:
      measured &&
      totals.unpricedPodMinutes === 0 &&
      (expected === 0 || complete >= expected * completeCoverage),
    source: verified ? "validated-estimate" : "unverified",
  };
}

/** The evaluation input for a stored scope, with usage replaced when given. */
export function budgetStateOf(
  stored: StoredBudget,
  usage: BudgetUsage | null = stored.usage,
): BudgetState {
  const { policy } = stored;
  return {
    policy: {
      revision: policy.revision,
      mode: policy.mode,
      limitMicrodollars: policy.limitMicrodollars,
      reserveMicrodollars: policy.reserveMicrodollars,
      ...(policy.warningMicrodollars === null
        ? {}
        : { warningMicrodollars: policy.warningMicrodollars }),
    },
    usage,
    reservedMicrodollars: stored.reservedMicrodollars,
    hold: stored.hold,
    holdGeneration: stored.holdGeneration,
  };
}

/** Whether a scope's budget can stop growth, so it needs fresh, complete usage. */
export function enforces(stored: StoredBudget): boolean {
  return (
    stored.policy.mode !== "warn" && stored.policy.limitMicrodollars !== null
  );
}

/**
 * Admit one more runner in a pool against the fleet and pool budgets as
 * stored: their holds, the usage the control loop last evaluated, and
 * outstanding reservations. On admission it returns what the create commit
 * checks and reserves.
 */
export function admitRunner(
  fleet: StoredBudget,
  pool: StoredBudget,
  now: number,
): {
  decision: PoolBudgetDecision;
  admission: {
    poolId: string;
    fleetVersion: number;
    poolVersion: number;
    allowance: number;
    coveredUntil: number;
    fleetGross: number | null;
    poolGross: number | null;
  } | null;
} {
  const allowance = fleet.policy.runnerAllowanceMicrodollars;
  const decision = evaluatePoolBudgets(
    budgetStateOf(fleet),
    budgetStateOf(pool),
    { nowMs: now, maxUsageAgeMs: budgetUsageMaxAgeMs },
    allowance,
  );
  if (!decision.mayProceed) return { decision, admission: null };
  // Headroom is what's left after reservations, so the spendable amount before them is headroom plus reservations.
  const gross = (headroom: number | null, reserved: number) =>
    headroom === null ? null : headroom + reserved;
  return {
    decision,
    admission: {
      poolId: pool.scope.id,
      fleetVersion: fleet.version,
      poolVersion: pool.version,
      allowance,
      coveredUntil: now + reservationWindowMs,
      fleetGross: gross(
        decision.fleet.headroomMicrodollars,
        fleet.reservedMicrodollars,
      ),
      poolGross: gross(
        decision.pool.headroomMicrodollars,
        pool.reservedMicrodollars,
      ),
    },
  };
}

const noBudget = {
  revision: 0,
  mode: "warn" as const,
  limitMicrodollars: null,
  reserveMicrodollars: 0,
};

/**
 * One scope's standing for display: usage status, warning, headroom and hold,
 * judged on its stored usage. Nothing is latched or persisted.
 */
export function describeBudget(
  stored: StoredBudget,
  now: number,
): BudgetDecision {
  const clock = { nowMs: now, maxUsageAgeMs: budgetUsageMaxAgeMs };
  const other: BudgetState = {
    policy: noBudget,
    usage: null,
    reservedMicrodollars: 0,
    hold: null,
    holdGeneration: 0,
  };
  const decision =
    stored.scope.kind === "fleet"
      ? evaluatePoolBudgets(budgetStateOf(stored), other, clock, null).fleet
      : evaluatePoolBudgets(other, budgetStateOf(stored), clock, null).pool;
  return decision;
}

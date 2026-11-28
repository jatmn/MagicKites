export type BudgetMode = "warn" | "block" | "shutdown";
type EnforcingMode = Exclude<BudgetMode, "warn">;

export interface BudgetPeriod {
  readonly startMs: number;
  readonly endMs: number;
}

export function utcBudgetPeriod(nowMs: number): BudgetPeriod {
  const start = new Date(nowMs);
  start.setUTCDate(1);
  start.setUTCHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  if (![nowMs, start.getTime(), end.getTime()].every(Number.isSafeInteger)) {
    throw new RangeError("Expected a valid UTC timestamp in whole milliseconds");
  }
  return { startMs: start.getTime(), endMs: end.getTime() };
}

export interface BudgetPolicy {
  readonly revision: number;
  readonly mode: BudgetMode;
  readonly limitMicrodollars: number | null;
  readonly reserveMicrodollars: number;
  readonly warningMicrodollars?: number;
}

export interface BudgetUsage {
  readonly periodStartMs: number;
  readonly coveredThroughMs: number;
  readonly spendMicrodollars: number;
  readonly complete: boolean;
  readonly source: "verified-accrual" | "validated-estimate" | "unverified";
}

export interface BudgetHold {
  readonly mode: EnforcingMode;
  readonly latchedAtMs: number;
  readonly periodStartMs: number;
  readonly policyRevision: number;
  readonly reason: "zero-limit" | "exhausted";
  readonly spendMicrodollars: number | null;
  readonly coveredThroughMs: number | null;
}

export interface BudgetState {
  readonly policy: BudgetPolicy;
  readonly usage: BudgetUsage | null;
  readonly reservedMicrodollars: number;
  readonly hold: BudgetHold | null;
}

export interface BudgetClock {
  readonly nowMs: number;
  /** Maximum age of the usage coverage, regardless of when it was fetched. */
  readonly maxUsageAgeMs: number;
}

export type UsageStatus = "fresh" | "stale" | "missing" | "incomplete" | "wrong-period" | "unverified";
type Denial = "hold" | "usage-unavailable" | "insufficient-headroom";

export interface BudgetDecision {
  readonly period: BudgetPeriod;
  readonly usageStatus: UsageStatus;
  readonly warning: boolean;
  readonly hold: BudgetHold | null;
  /** Amount available for a new reservation, or null for a non-enforcing budget. */
  readonly headroomMicrodollars: number | null;
  readonly denial: Denial | null;
}

function nonnegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function checkInputs(state: BudgetState, clock: BudgetClock) {
  const { policy, reservedMicrodollars } = state;
  if (
    (policy.mode !== "warn" && policy.mode !== "block" && policy.mode !== "shutdown") ||
    !nonnegativeInteger(policy.revision) ||
    (policy.limitMicrodollars !== null && !nonnegativeInteger(policy.limitMicrodollars)) ||
    !nonnegativeInteger(policy.reserveMicrodollars) ||
    (policy.warningMicrodollars !== undefined && !nonnegativeInteger(policy.warningMicrodollars)) ||
    !nonnegativeInteger(reservedMicrodollars) ||
    !nonnegativeInteger(clock.maxUsageAgeMs)
  ) {
    throw new RangeError("Invalid budget mode, amount, policy revision, or usage age");
  }
}

function usageStatus(usage: BudgetUsage | null, period: BudgetPeriod, clock: BudgetClock): UsageStatus {
  if (!usage) return "missing";
  if (usage.periodStartMs !== period.startMs) return "wrong-period";
  if (usage.source !== "verified-accrual" && usage.source !== "validated-estimate") return "unverified";
  if (
    usage.complete !== true ||
    !nonnegativeInteger(usage.spendMicrodollars) ||
    !Number.isSafeInteger(usage.coveredThroughMs) ||
    usage.coveredThroughMs < period.startMs ||
    usage.coveredThroughMs > clock.nowMs
  ) return "incomplete";
  return clock.nowMs - usage.coveredThroughMs > clock.maxUsageAgeMs ? "stale" : "fresh";
}

/** Internal callers apply principal and scope authorization before changing budgets. */
function evaluateBudget(
  state: BudgetState,
  clock: BudgetClock,
  period: BudgetPeriod,
  increaseMicrodollars: number | null,
): BudgetDecision {
  checkInputs(state, clock);
  const status = usageStatus(state.usage, period, clock);
  const usage = status === "fresh" ? state.usage : null;
  const { limitMicrodollars: limit, reserveMicrodollars: reserve, mode, revision } = state.policy;
  // Subtraction keeps intermediate arithmetic within the safe integer range.
  const gross = limit === null || usage === null
    ? null
    : Math.max(0, Math.max(0, limit - reserve) - usage.spendMicrodollars);
  const exhausted = limit === 0 || gross === 0;
  const warning = limit !== null && (
    exhausted || (usage !== null && usage.spendMicrodollars >= (state.policy.warningMicrodollars ?? limit))
  );

  const hold = exhausted && mode !== "warn" &&
      (state.hold === null || (state.hold.mode === "block" && mode === "shutdown"))
    ? {
        mode,
        latchedAtMs: clock.nowMs,
        periodStartMs: period.startMs,
        policyRevision: revision,
        reason: limit === 0 ? "zero-limit" as const : "exhausted" as const,
        spendMicrodollars: usage?.spendMicrodollars ?? null,
        coveredThroughMs: usage?.coveredThroughMs ?? null,
      }
    : state.hold;

  let headroomMicrodollars: number | null = null;
  let denial: Denial | null = null;
  if (hold !== null) {
    headroomMicrodollars = 0;
    if (increaseMicrodollars !== null) denial = "hold";
  } else if (limit !== null && mode !== "warn") {
    headroomMicrodollars = gross === null ? 0 : Math.max(0, gross - state.reservedMicrodollars);
    if (increaseMicrodollars !== null) {
      if (gross === null) denial = "usage-unavailable";
      else if (state.reservedMicrodollars > gross || increaseMicrodollars > headroomMicrodollars) {
        denial = "insufficient-headroom";
      }
    }
  }

  return { period, usageStatus: status, warning, hold, headroomMicrodollars, denial };
}

export interface PoolBudgetDecision {
  readonly fleet: BudgetDecision;
  readonly pool: BudgetDecision;
  readonly mayProceed: boolean;
  readonly requestShutdown: boolean;
}

/**
 * Use the fleet and pool snapshots from the same atomic admission transaction.
 * A null increase denotes an operation that does not create capacity, such as a reduction.
 */
export function evaluatePoolBudgets(
  fleet: BudgetState,
  pool: BudgetState,
  clock: BudgetClock,
  increaseMicrodollars: number | null,
): PoolBudgetDecision {
  if (increaseMicrodollars !== null && !nonnegativeInteger(increaseMicrodollars)) {
    throw new RangeError("Expected a nonnegative safe integer for the proposed reservation");
  }
  const period = utcBudgetPeriod(clock.nowMs);
  const fleetDecision = evaluateBudget(fleet, clock, period, increaseMicrodollars);
  const poolDecision = evaluateBudget(pool, clock, period, increaseMicrodollars);
  return {
    fleet: fleetDecision,
    pool: poolDecision,
    mayProceed: fleetDecision.denial === null && poolDecision.denial === null,
    requestShutdown: fleetDecision.hold?.mode === "shutdown" || poolDecision.hold?.mode === "shutdown",
  };
}

export interface HoldAcknowledgement {
  readonly role: "read-only" | "manager" | "admin";
  readonly confirmed: boolean;
  readonly expectedPolicyRevision: number;
  readonly expectedHoldLatchedAtMs: number;
}

export type HoldRelease =
  | { readonly released: true; readonly hold: null }
  | { readonly released: false; readonly reason: "no-hold" | "acknowledgement-required" | "conflict" | "usage-unavailable" | "still-exhausted" };

/** Evaluate the acknowledged, authorized hold against current usage and policy before clearing it. */
export function releaseBudgetHold(
  state: BudgetState,
  clock: BudgetClock,
  acknowledgement: HoldAcknowledgement,
): HoldRelease {
  if (!state.hold) return { released: false, reason: "no-hold" };
  if (acknowledgement.role !== "admin" || !acknowledgement.confirmed) {
    return { released: false, reason: "acknowledgement-required" };
  }
  if (
    acknowledgement.expectedPolicyRevision !== state.policy.revision ||
    acknowledgement.expectedHoldLatchedAtMs !== state.hold.latchedAtMs
  ) return { released: false, reason: "conflict" };

  const decision = evaluateBudget({ ...state, hold: null }, clock, utcBudgetPeriod(clock.nowMs), null);
  if (decision.usageStatus !== "fresh") return { released: false, reason: "usage-unavailable" };
  if (decision.hold) return { released: false, reason: "still-exhausted" };
  return { released: true, hold: null };
}

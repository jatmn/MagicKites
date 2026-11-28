import { expect, test } from "bun:test";
import {
  evaluatePoolBudgets,
  releaseBudgetHold,
  utcBudgetPeriod,
  type BudgetClock,
  type BudgetHold,
  type BudgetPolicy,
  type BudgetState,
  type BudgetUsage,
  type HoldAcknowledgement,
  type UsageStatus,
} from "./budget.ts";

const clock: BudgetClock = {
  nowMs: Date.parse("2028-02-29T23:59:59.999Z"),
  maxUsageAgeMs: 60_000,
};
const march: BudgetClock = { ...clock, nowMs: clock.nowMs + 1 };

function measurement(spendMicrodollars: number, at = clock): BudgetUsage {
  return {
    periodStartMs: utcBudgetPeriod(at.nowMs).startMs,
    coveredThroughMs: at.nowMs - 1,
    source: "verified-accrual",
    spendMicrodollars,
    complete: true,
  };
}

function budget(policy: Partial<BudgetPolicy> = {}, state: Partial<Omit<BudgetState, "policy">> = {}): BudgetState {
  return {
    policy: {
      mode: "block",
      limitMicrodollars: 1_000,
      reserveMicrodollars: 200,
      revision: 1,
      ...policy,
    },
    reservedMicrodollars: 0,
    usage: measurement(500),
    hold: null,
    ...state,
  };
}

const disabled = budget({ limitMicrodollars: null }, { usage: null });

function held(state: BudgetState): BudgetHold {
  const hold = evaluatePoolBudgets(disabled, state, clock, null).pool.hold;
  if (!hold) throw new Error("Expected a budget hold");
  return hold;
}

test("uses unsurprising UTC month boundaries across leap day and year-end", () => {
  expect(utcBudgetPeriod(clock.nowMs)).toEqual({
    startMs: Date.parse("2028-02-01T00:00:00Z"),
    endMs: Date.parse("2028-03-01T00:00:00Z"),
  });
  expect(utcBudgetPeriod(march.nowMs).startMs).toBe(utcBudgetPeriod(clock.nowMs).endMs);
  expect(utcBudgetPeriod(Date.parse("2028-12-31T23:00:00Z")).endMs).toBe(Date.parse("2029-01-01T00:00:00Z"));
});

test.each([
  ["warn", true, false],
  ["block", false, false],
  ["shutdown", false, true],
] as const)("zero limit applies %s without a usage sample", (mode, mayProceed, requestShutdown) => {
  const state = budget({ mode, limitMicrodollars: 0 }, { usage: null });
  const decision = evaluatePoolBudgets(disabled, state, clock, 0);
  expect(decision).toMatchObject({ mayProceed, requestShutdown, pool: { warning: true, usageStatus: "missing" } });
  expect(decision.pool.hold?.reason ?? null).toBe(mode === "warn" ? null : "zero-limit");
  expect(evaluatePoolBudgets(disabled, state, clock, null).mayProceed).toBe(true);
});

test("warning thresholds and warn-mode exhaustion are informational", () => {
  const state = budget({ mode: "warn", warningMicrodollars: 500 });
  expect(evaluatePoolBudgets(state, disabled, clock, 2_000)).toMatchObject({
    mayProceed: true,
    requestShutdown: false,
    fleet: { warning: true, hold: null, headroomMicrodollars: null },
  });
  expect(evaluatePoolBudgets(
    budget({ mode: "warn" }, { usage: measurement(800) }), disabled, clock, 0,
  ).fleet).toMatchObject({ warning: true, hold: null, denial: null });
});

test("spend and reserve reaching the limit latches a hold with measured evidence", () => {
  const usage = measurement(800);
  const state = budget({ mode: "shutdown", revision: 2 }, { usage });
  expect(evaluatePoolBudgets(state, disabled, clock, 1)).toMatchObject({
    mayProceed: false,
    requestShutdown: true,
    fleet: {
      denial: "hold",
      hold: {
        mode: "shutdown",
        reason: "exhausted",
        policyRevision: 2,
        latchedAtMs: clock.nowMs,
        periodStartMs: usage.periodStartMs,
        spendMicrodollars: 800,
        coveredThroughMs: usage.coveredThroughMs,
      },
    },
    pool: { hold: null },
  });
});

test("reservations reduce admission headroom without advancing measured spend or latching exhaustion", () => {
  const state = budget({}, { reservedMicrodollars: 290 });
  expect(evaluatePoolBudgets(disabled, state, clock, 10).mayProceed).toBe(true);
  expect(evaluatePoolBudgets(disabled, state, clock, 11)).toMatchObject({
    mayProceed: false,
    requestShutdown: false,
    pool: { warning: false, hold: null, headroomMicrodollars: 10, denial: "insufficient-headroom" },
  });
  expect(evaluatePoolBudgets(disabled, budget({}, { reservedMicrodollars: 301 }), clock, 0).pool)
    .toMatchObject({ hold: null, denial: "insufficient-headroom" });
});

const unavailable: [UsageStatus, BudgetUsage | null][] = [
  ["missing", null],
  ["stale", { ...measurement(2_000), coveredThroughMs: clock.nowMs - clock.maxUsageAgeMs - 1 }],
  ["wrong-period", { ...measurement(2_000), periodStartMs: Date.parse("2028-01-01T00:00:00Z") }],
  ["incomplete", { ...measurement(2_000), complete: false }],
  ["incomplete", { ...measurement(2_000), coveredThroughMs: clock.nowMs + 1 }],
  ["incomplete", { ...measurement(2_000), spendMicrodollars: Number.MAX_SAFE_INTEGER + 1 }],
  ["unverified", { ...measurement(2_000), source: "unverified" }],
];

test.each(unavailable)("%s usage denies increases but cannot latch a hold", (usageStatus, usage) => {
  const state = budget({ mode: "shutdown" }, { usage });
  expect(evaluatePoolBudgets(state, disabled, clock, 1)).toMatchObject({
    mayProceed: false,
    requestShutdown: false,
    fleet: { usageStatus, denial: "usage-unavailable", hold: null },
  });
  expect(evaluatePoolBudgets(state, disabled, clock, null).mayProceed).toBe(true);
  expect(evaluatePoolBudgets(disabled, disabled, clock, 1).mayProceed).toBe(true);
});

test("preserves a fleet shutdown across month rollover, policy edits, and scheduled wake retries", () => {
  const state = budget({ mode: "shutdown" }, { usage: measurement(800) });
  const hold = held(state);
  const later = { ...state, policy: { ...state.policy, mode: "warn" as const, revision: 2 }, hold };
  for (const at of [clock, march, { ...march, nowMs: march.nowMs + 30_000 }]) {
    const decision = evaluatePoolBudgets(later, disabled, at, 1);
    expect(decision.fleet.hold).toEqual(hold);
    expect(decision).toMatchObject({ mayProceed: false, requestShutdown: true, pool: { hold: null } });
  }
  expect(evaluatePoolBudgets(disabled, disabled, march, 1).requestShutdown).toBe(false);
});

test("requires fresh proof of exhaustion to escalate a block hold to a shutdown", () => {
  const hold = held(budget({}, { usage: measurement(800) }));
  const revised = budget({ mode: "shutdown", limitMicrodollars: 700, revision: 2 }, { hold });
  expect(evaluatePoolBudgets({ ...revised, usage: null }, disabled, clock, 1))
    .toMatchObject({ requestShutdown: false, fleet: { hold } });
  const updated = evaluatePoolBudgets(revised, disabled, clock, 1);
  expect(updated).toMatchObject({ requestShutdown: true, fleet: { hold: { mode: "shutdown", policyRevision: 2 } } });
  expect(evaluatePoolBudgets({ ...revised, hold: updated.fleet.hold }, disabled, clock, 1).fleet.hold)
    .toEqual(updated.fleet.hold);
});

test("releases only the acknowledged current hold for an Admin with fresh current-month usage", () => {
  const hold = held(budget({ mode: "shutdown" }, { usage: measurement(800) }));
  const afterRollover = { ...march, nowMs: march.nowMs + 100 };
  const state = budget({ limitMicrodollars: 1_500, mode: "shutdown", revision: 2 }, {
    hold,
    usage: measurement(100, afterRollover),
  });
  const acknowledgement: HoldAcknowledgement = {
    role: "admin", confirmed: true, expectedPolicyRevision: 2, expectedHoldLatchedAtMs: hold.latchedAtMs,
  };
  for (const [ack, reason] of [
    [{ ...acknowledgement, role: "manager" }, "acknowledgement-required"],
    [{ ...acknowledgement, confirmed: false }, "acknowledgement-required"],
    [{ ...acknowledgement, expectedPolicyRevision: 1 }, "conflict"],
    [{ ...acknowledgement, expectedHoldLatchedAtMs: hold.latchedAtMs - 1 }, "conflict"],
  ] as const) {
    expect(releaseBudgetHold(state, afterRollover, ack)).toEqual({ released: false, reason });
  }
  for (const usage of [
    null,
    measurement(100),
    { ...measurement(100, afterRollover), complete: false },
  ]) {
    expect(releaseBudgetHold({ ...state, usage }, afterRollover, acknowledgement))
      .toEqual({ released: false, reason: "usage-unavailable" });
  }
  expect(releaseBudgetHold({ ...state, usage: measurement(1_300, afterRollover) }, afterRollover, acknowledgement))
    .toEqual({ released: false, reason: "still-exhausted" });
  expect(releaseBudgetHold(state, afterRollover, acknowledgement)).toEqual({ released: true, hold: null });
});

test("release of one hold does not clear another applicable budget", () => {
  const fleet = budget({ mode: "shutdown" }, { hold: held(budget({ mode: "shutdown" }, { usage: measurement(800) })) });
  const releasedPool = budget({ limitMicrodollars: 1_500 });
  expect(evaluatePoolBudgets(fleet, releasedPool, clock, 1))
    .toMatchObject({ mayProceed: false, requestShutdown: true, fleet: { denial: "hold" }, pool: { denial: null } });
});

test("computes headroom safely at maximum integer amounts", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const state = budget({ limitMicrodollars: max, reserveMicrodollars: max - 2 }, {
    usage: measurement(1),
    reservedMicrodollars: 1,
  });
  expect(evaluatePoolBudgets(state, disabled, clock, 1).fleet)
    .toMatchObject({ hold: null, headroomMicrodollars: 0, denial: "insufficient-headroom" });
  expect(held(budget({ limitMicrodollars: 1, reserveMicrodollars: max }, { usage: measurement(max) })).reason)
    .toBe("exhausted");
  expect(() => evaluatePoolBudgets(state, disabled, clock, 0.1)).toThrow(RangeError);
});

import { expect, test } from "bun:test";
import {
  evaluatePoolBudgets,
  releaseBudgetHold,
  utcBudgetPeriod,
  type BudgetClock,
  type BudgetPolicy,
  type BudgetScope,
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

function budget(
  policy: Partial<BudgetPolicy> = {},
  state: Partial<Omit<BudgetState, "policy">> = {},
): BudgetState {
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
    holdGeneration: 0,
    ...state,
  };
}

const disabled = budget({ limitMicrodollars: null }, { usage: null });

function held(state: BudgetState) {
  const { hold, holdGeneration } = evaluatePoolBudgets(
    disabled,
    state,
    clock,
    null,
  ).pool;
  if (!hold) throw new Error("Expected a budget hold");
  return { hold, holdGeneration };
}

test("uses unsurprising UTC month boundaries across leap day and year-end", () => {
  expect(utcBudgetPeriod(clock.nowMs)).toEqual({
    startMs: Date.parse("2028-02-01T00:00:00Z"),
    endMs: Date.parse("2028-03-01T00:00:00Z"),
  });
  expect(utcBudgetPeriod(march.nowMs).startMs).toBe(
    utcBudgetPeriod(clock.nowMs).endMs,
  );
  expect(utcBudgetPeriod(Date.parse("2028-12-31T23:00:00Z")).endMs).toBe(
    Date.parse("2029-01-01T00:00:00Z"),
  );
});

test.each([
  ["warn", true, false],
  ["block", false, false],
  ["shutdown", false, true],
] as const)(
  "zero limit applies %s without a usage sample",
  (mode, mayProceed, requestShutdown) => {
    const state = budget({ mode, limitMicrodollars: 0 }, { usage: null });
    const decision = evaluatePoolBudgets(disabled, state, clock, 0);
    expect(decision).toMatchObject({
      mayProceed,
      requestShutdown,
      pool: { warning: true, usageStatus: "missing" },
    });
    expect(decision.pool.hold?.reason ?? null).toBe(
      mode === "warn" ? null : "zero-limit",
    );
    expect(evaluatePoolBudgets(disabled, state, clock, null).mayProceed).toBe(
      true,
    );
  },
);

test("warning thresholds and warn-mode exhaustion are informational", () => {
  const state = budget({ mode: "warn", warningMicrodollars: 500 });
  expect(evaluatePoolBudgets(state, disabled, clock, 2_000)).toMatchObject({
    mayProceed: true,
    requestShutdown: false,
    fleet: { warning: true, hold: null, headroomMicrodollars: null },
  });
  expect(
    evaluatePoolBudgets(
      budget({ mode: "warn" }, { usage: measurement(800) }),
      disabled,
      clock,
      0,
    ).fleet,
  ).toMatchObject({ warning: true, hold: null, denial: null });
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

test("reserve alone proves exhaustion even without fresh usage", () => {
  const staleUsage = {
    ...measurement(500),
    coveredThroughMs: clock.nowMs - clock.maxUsageAgeMs - 1,
  };
  const fleet = budget(
    { mode: "shutdown", reserveMicrodollars: 1_000 },
    { usage: null },
  );
  const pool = budget({ reserveMicrodollars: 1_001 }, { usage: staleUsage });
  expect(evaluatePoolBudgets(fleet, pool, clock, 1)).toMatchObject({
    mayProceed: false,
    requestShutdown: true,
    fleet: {
      warning: true,
      usageStatus: "missing",
      hold: { reason: "exhausted", spendMicrodollars: null },
    },
    pool: {
      warning: true,
      usageStatus: "stale",
      hold: { reason: "exhausted", spendMicrodollars: null },
    },
  });
  expect(evaluatePoolBudgets(fleet, pool, clock, null).mayProceed).toBe(true);
  const warn = { ...pool, policy: { ...pool.policy, mode: "warn" as const } };
  expect(evaluatePoolBudgets(disabled, warn, clock, 1)).toMatchObject({
    mayProceed: true,
    requestShutdown: false,
    pool: { warning: true, hold: null },
  });
});

test("reservations reduce admission headroom without advancing measured spend or latching exhaustion", () => {
  const state = budget({}, { reservedMicrodollars: 290 });
  expect(evaluatePoolBudgets(disabled, state, clock, 10).mayProceed).toBe(true);
  expect(evaluatePoolBudgets(disabled, state, clock, 11)).toMatchObject({
    mayProceed: false,
    requestShutdown: false,
    pool: {
      warning: false,
      hold: null,
      headroomMicrodollars: 10,
      denial: "insufficient-headroom",
    },
  });
  expect(
    evaluatePoolBudgets(
      disabled,
      budget({}, { reservedMicrodollars: 301 }),
      clock,
      0,
    ).pool,
  ).toMatchObject({ hold: null, denial: "insufficient-headroom" });
});

test("rechecks an already-reserved increase against both budgets", () => {
  const state = budget();
  const amount = 300;
  expect(evaluatePoolBudgets(state, state, clock, amount).mayProceed).toBe(
    true,
  );

  const reserved = { ...state, reservedMicrodollars: amount };
  expect(evaluatePoolBudgets(reserved, reserved, clock, 0).mayProceed).toBe(
    true,
  );
  const higherSpend = { ...reserved, usage: measurement(501) };
  for (const [fleet, pool] of [
    [higherSpend, reserved],
    [reserved, higherSpend],
  ] as const) {
    const decision = evaluatePoolBudgets(fleet, pool, clock, 0);
    expect(decision).toMatchObject({
      mayProceed: false,
      requestShutdown: false,
    });
    expect(
      fleet === higherSpend ? decision.fleet : decision.pool,
    ).toMatchObject({
      hold: null,
      denial: "insufficient-headroom",
    });
  }
});

const unavailable: [UsageStatus, BudgetUsage | null][] = [
  ["missing", null],
  [
    "stale",
    {
      ...measurement(2_000),
      coveredThroughMs: clock.nowMs - clock.maxUsageAgeMs - 1,
    },
  ],
  [
    "wrong-period",
    {
      ...measurement(2_000),
      periodStartMs: Date.parse("2028-01-01T00:00:00Z"),
    },
  ],
  ["incomplete", { ...measurement(2_000), complete: false }],
  ["incomplete", { ...measurement(2_000), coveredThroughMs: clock.nowMs + 1 }],
  [
    "incomplete",
    { ...measurement(2_000), spendMicrodollars: Number.MAX_SAFE_INTEGER + 1 },
  ],
  ["unverified", { ...measurement(2_000), source: "unverified" }],
];

test.each(unavailable)(
  "%s usage denies increases without independent evidence of exhaustion",
  (usageStatus, usage) => {
    const state = budget({ mode: "shutdown" }, { usage });
    expect(evaluatePoolBudgets(state, disabled, clock, 1)).toMatchObject({
      mayProceed: false,
      requestShutdown: false,
      fleet: { usageStatus, denial: "usage-unavailable", hold: null },
    });
    expect(evaluatePoolBudgets(state, disabled, clock, null).mayProceed).toBe(
      true,
    );
    expect(evaluatePoolBudgets(disabled, disabled, clock, 1).mayProceed).toBe(
      true,
    );
  },
);

test("preserves a fleet shutdown across month rollover, policy edits, and scheduled wake retries", () => {
  const state = budget({ mode: "shutdown" }, { usage: measurement(800) });
  const currentHold = held(state);
  const later = {
    ...state,
    ...currentHold,
    policy: { ...state.policy, mode: "warn" as const, revision: 2 },
  };
  for (const at of [clock, march, { ...march, nowMs: march.nowMs + 30_000 }]) {
    const decision = evaluatePoolBudgets(later, disabled, at, 1);
    expect(decision.fleet).toMatchObject(currentHold);
    expect(decision).toMatchObject({
      mayProceed: false,
      requestShutdown: true,
      pool: { hold: null },
    });
  }
  expect(
    evaluatePoolBudgets(disabled, disabled, march, 1).requestShutdown,
  ).toBe(false);
});

test("escalates a block hold on known exhaustion and keeps the new generation on retry", () => {
  const currentHold = held(budget({}, { usage: measurement(800) }));
  const revised = budget(
    { mode: "shutdown", limitMicrodollars: 700, revision: 2 },
    currentHold,
  );
  expect(
    evaluatePoolBudgets({ ...revised, usage: null }, disabled, clock, 1),
  ).toMatchObject({ requestShutdown: false, fleet: currentHold });
  const updated = evaluatePoolBudgets(revised, disabled, clock, 1);
  const { hold, holdGeneration } = updated.fleet;
  expect(updated).toMatchObject({
    requestShutdown: true,
    fleet: {
      hold: { mode: "shutdown", policyRevision: 2 },
      holdGeneration: currentHold.holdGeneration + 1,
    },
  });
  expect(
    evaluatePoolBudgets(
      { ...revised, hold, holdGeneration },
      disabled,
      clock,
      1,
    ).fleet,
  ).toMatchObject({ hold, holdGeneration });
});

test("releases only the acknowledged current hold for an Admin with fresh current-month usage", () => {
  const currentHold = held(
    budget({ mode: "shutdown" }, { usage: measurement(800) }),
  );
  const afterRollover = { ...march, nowMs: march.nowMs + 100 };
  const scope = { kind: "pool", poolId: "runners" } as const;
  const state = {
    ...budget(
      { limitMicrodollars: 1_500, mode: "shutdown", revision: 2 },
      {
        ...currentHold,
        usage: measurement(100, afterRollover),
      },
    ),
    scope,
  };
  const acknowledgement: HoldAcknowledgement = {
    confirmed: true,
    expectedScope: scope,
    expectedPolicyRevision: 2,
    expectedHoldGeneration: currentHold.holdGeneration,
  };
  const authorize = (target: BudgetScope) =>
    target.kind === "pool" && target.poolId === "runners";
  expect(
    releaseBudgetHold(state, afterRollover, acknowledgement, () => false),
  ).toEqual({ released: false, reason: "acknowledgement-required" });
  const otherScope = { kind: "pool", poolId: "other" } as const;
  expect(
    releaseBudgetHold(
      { ...state, scope: otherScope },
      afterRollover,
      { ...acknowledgement, expectedScope: otherScope },
      authorize,
    ),
  ).toEqual({ released: false, reason: "acknowledgement-required" });
  for (const [ack, reason] of [
    [{ ...acknowledgement, confirmed: false }, "acknowledgement-required"],
    [{ ...acknowledgement, expectedPolicyRevision: 1 }, "conflict"],
  ] as const) {
    expect(releaseBudgetHold(state, afterRollover, ack, authorize)).toEqual({
      released: false,
      reason,
    });
  }
  for (const usage of [
    null,
    measurement(100),
    { ...measurement(100, afterRollover), complete: false },
  ]) {
    expect(
      releaseBudgetHold(
        { ...state, usage },
        afterRollover,
        acknowledgement,
        authorize,
      ),
    ).toEqual({ released: false, reason: "usage-unavailable" });
  }
  expect(
    releaseBudgetHold(
      { ...state, usage: measurement(1_300, afterRollover) },
      afterRollover,
      acknowledgement,
      authorize,
    ),
  ).toEqual({ released: false, reason: "still-exhausted" });
  expect(
    releaseBudgetHold(state, afterRollover, acknowledgement, authorize),
  ).toEqual({ released: true, hold: null });
});

test("confirmation applies only to the selected scope and hold generation", () => {
  const exhausted = budget({}, { usage: measurement(800) });
  const simultaneous = evaluatePoolBudgets(exhausted, exhausted, clock, null);
  const scope = { kind: "pool", poolId: "runners" } as const;
  const { hold, holdGeneration } = simultaneous.pool;
  expect(simultaneous.fleet).toMatchObject({ hold, holdGeneration });
  expect(hold).not.toBeNull();
  const state = {
    ...exhausted,
    usage: measurement(500),
    hold,
    holdGeneration,
    scope,
  };
  const acknowledgement: HoldAcknowledgement = {
    confirmed: true,
    expectedScope: scope,
    expectedPolicyRevision: 1,
    expectedHoldGeneration: holdGeneration,
  };
  for (const otherScope of [
    { kind: "installation" },
    { kind: "pool", poolId: "other" },
  ] as const) {
    expect(
      releaseBudgetHold(
        state,
        clock,
        { ...acknowledgement, expectedScope: otherScope },
        () => true,
      ),
    ).toEqual({ released: false, reason: "conflict" });
  }

  const release = releaseBudgetHold(state, clock, acknowledgement, () => true);
  expect(release).toEqual({ released: true, hold: null });
  if (!release.released) throw new Error("Expected the hold to release");
  const relatched = evaluatePoolBudgets(
    disabled,
    { ...exhausted, hold: release.hold, holdGeneration },
    clock,
    null,
  ).pool;
  expect(relatched).toMatchObject({
    hold: { latchedAtMs: hold?.latchedAtMs },
    holdGeneration: holdGeneration + 1,
  });
  const current = {
    ...state,
    hold: relatched.hold,
    holdGeneration: relatched.holdGeneration,
  };
  expect(
    releaseBudgetHold(current, clock, acknowledgement, () => true),
  ).toEqual({ released: false, reason: "conflict" });
});

test("release of one hold does not clear another applicable budget", () => {
  const fleet = budget(
    { mode: "shutdown" },
    held(budget({ mode: "shutdown" }, { usage: measurement(800) })),
  );
  const releasedPool = budget({ limitMicrodollars: 1_500 });
  expect(evaluatePoolBudgets(fleet, releasedPool, clock, 1)).toMatchObject({
    mayProceed: false,
    requestShutdown: true,
    fleet: { denial: "hold" },
    pool: { denial: null },
  });
});

test("computes headroom safely at maximum integer amounts", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const state = budget(
    { limitMicrodollars: max, reserveMicrodollars: max - 2 },
    {
      usage: measurement(1),
      reservedMicrodollars: 1,
    },
  );
  expect(evaluatePoolBudgets(state, disabled, clock, 1).fleet).toMatchObject({
    hold: null,
    headroomMicrodollars: 0,
    denial: "insufficient-headroom",
  });
  expect(
    held(
      budget(
        { limitMicrodollars: 1, reserveMicrodollars: max },
        { usage: measurement(max) },
      ),
    ).hold.reason,
  ).toBe("exhausted");
  expect(() => evaluatePoolBudgets(state, disabled, clock, 0.1)).toThrow(
    RangeError,
  );
});

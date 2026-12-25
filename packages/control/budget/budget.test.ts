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
  type HoldRelease,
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

const evaluate = (
  fleet: BudgetState,
  pool: BudgetState,
  increase: number | null,
  at = clock,
) => evaluatePoolBudgets(fleet, pool, at, increase);

type ScopedState = BudgetState & { readonly scope: BudgetScope };
/** Attempt a release of one hold, changing only what a case names. */
const releaser =
  (
    state: ScopedState,
    at: BudgetClock,
    acknowledgement: HoldAcknowledgement,
    authorize: (scope: BudgetScope) => boolean = () => true,
  ) =>
  (
    changes: Partial<ScopedState> = {},
    acknowledged: Partial<HoldAcknowledgement> = {},
    allow = authorize,
  ) =>
    releaseBudgetHold(
      { ...state, ...changes },
      at,
      { ...acknowledgement, ...acknowledged },
      allow,
    );

const refused = (reason: Extract<HoldRelease, { released: false }>["reason"]) =>
  ({ released: false, reason }) as const;

function held(state: BudgetState) {
  const { hold, holdGeneration } = evaluate(disabled, state, null).pool;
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
    const decision = evaluate(disabled, state, 0);
    expect(decision).toMatchObject({
      mayProceed,
      requestShutdown,
      pool: { warning: true, usageStatus: "missing" },
    });
    expect(decision.pool.hold?.reason ?? null).toBe(
      mode === "warn" ? null : "zero-limit",
    );
    expect(evaluate(disabled, state, null).mayProceed).toBe(true);
  },
);

test("warning thresholds and warn-mode exhaustion are informational", () => {
  const state = budget({ mode: "warn", warningMicrodollars: 500 });
  expect(evaluate(state, disabled, 2_000)).toMatchObject({
    mayProceed: true,
    requestShutdown: false,
    fleet: { warning: true, hold: null, headroomMicrodollars: null },
  });
  expect(
    evaluate(budget({ mode: "warn" }, { usage: measurement(800) }), disabled, 0)
      .fleet,
  ).toMatchObject({ warning: true, hold: null, denial: null });
});

test("spend and reserve reaching the limit latches a hold with measured evidence", () => {
  const usage = measurement(800);
  const state = budget({ mode: "shutdown", revision: 2 }, { usage });
  expect(evaluate(state, disabled, 1)).toMatchObject({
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
  expect(evaluate(fleet, pool, 1)).toMatchObject({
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
  expect(evaluate(fleet, pool, null).mayProceed).toBe(true);
  const warn = { ...pool, policy: { ...pool.policy, mode: "warn" as const } };
  expect(evaluate(disabled, warn, 1)).toMatchObject({
    mayProceed: true,
    requestShutdown: false,
    pool: { warning: true, hold: null },
  });
});

test("reservations reduce admission headroom without advancing measured spend or latching exhaustion", () => {
  const state = budget({}, { reservedMicrodollars: 290 });
  expect(evaluate(disabled, state, 10).mayProceed).toBe(true);
  expect(evaluate(disabled, state, 11)).toMatchObject({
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
    evaluate(disabled, budget({}, { reservedMicrodollars: 301 }), 0).pool,
  ).toMatchObject({ hold: null, denial: "insufficient-headroom" });
});

test("rechecks an already-reserved increase against both budgets", () => {
  const state = budget();
  const amount = 300;
  expect(evaluate(state, state, amount).mayProceed).toBe(true);

  const reserved = { ...state, reservedMicrodollars: amount };
  expect(evaluate(reserved, reserved, 0).mayProceed).toBe(true);
  const higherSpend = { ...reserved, usage: measurement(501) };
  for (const [fleet, pool] of [
    [higherSpend, reserved],
    [reserved, higherSpend],
  ] as const) {
    const decision = evaluate(fleet, pool, 0);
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

const spent = (changes: Partial<BudgetUsage>) => ({
  ...measurement(2_000),
  ...changes,
});
const unavailable: [UsageStatus, BudgetUsage | null][] = [
  ["missing", null],
  ["stale", spent({ coveredThroughMs: clock.nowMs - clock.maxUsageAgeMs - 1 })],
  [
    "wrong-period",
    spent({ periodStartMs: Date.parse("2028-01-01T00:00:00Z") }),
  ],
  ["incomplete", spent({ complete: false })],
  ["incomplete", spent({ coveredThroughMs: clock.nowMs + 1 })],
  ["incomplete", spent({ spendMicrodollars: Number.MAX_SAFE_INTEGER + 1 })],
  ["unverified", spent({ source: "unverified" })],
];

test.each(unavailable)(
  "%s usage denies increases without independent evidence of exhaustion",
  (usageStatus, usage) => {
    const state = budget({ mode: "shutdown" }, { usage });
    expect(evaluate(state, disabled, 1)).toMatchObject({
      mayProceed: false,
      requestShutdown: false,
      fleet: { usageStatus, denial: "usage-unavailable", hold: null },
    });
    expect(evaluate(state, disabled, null).mayProceed).toBe(true);
    expect(evaluate(disabled, disabled, 1).mayProceed).toBe(true);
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
    const decision = evaluate(later, disabled, 1, at);
    expect(decision.fleet).toMatchObject(currentHold);
    expect(decision).toMatchObject({
      mayProceed: false,
      requestShutdown: true,
      pool: { hold: null },
    });
  }
  expect(evaluate(disabled, disabled, 1, march).requestShutdown).toBe(false);
});

test("escalates a block hold on known exhaustion and keeps the new generation on retry", () => {
  const currentHold = held(budget({}, { usage: measurement(800) }));
  const revised = budget(
    { mode: "shutdown", limitMicrodollars: 700, revision: 2 },
    currentHold,
  );
  expect(evaluate({ ...revised, usage: null }, disabled, 1)).toMatchObject({
    requestShutdown: false,
    fleet: currentHold,
  });
  const updated = evaluate(revised, disabled, 1);
  const { hold, holdGeneration } = updated.fleet;
  expect(updated).toMatchObject({
    requestShutdown: true,
    fleet: {
      hold: { mode: "shutdown", policyRevision: 2 },
      holdGeneration: currentHold.holdGeneration + 1,
    },
  });
  expect(
    evaluate({ ...revised, hold, holdGeneration }, disabled, 1).fleet,
  ).toMatchObject({ hold, holdGeneration });
});

test("releases only the acknowledged current hold for an Admin with fresh current-month usage", () => {
  const currentHold = held(
    budget({ mode: "shutdown" }, { usage: measurement(800) }),
  );
  const afterRollover = { ...march, nowMs: march.nowMs + 100 };
  const scope: BudgetScope = { kind: "pool", poolId: "runners" };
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
  const release = releaser(
    state,
    afterRollover,
    {
      confirmed: true,
      expectedScope: scope,
      expectedPolicyRevision: 2,
      expectedHoldGeneration: currentHold.holdGeneration,
    },
    (target) => target.kind === "pool" && target.poolId === "runners",
  );
  const unacknowledged = refused("acknowledgement-required");
  expect(release({}, {}, () => false)).toEqual(unacknowledged);
  const other: BudgetScope = { kind: "pool", poolId: "other" };
  expect(release({ scope: other }, { expectedScope: other })).toEqual(
    unacknowledged,
  );
  expect(release({}, { confirmed: false })).toEqual(unacknowledged);
  expect(release({}, { expectedPolicyRevision: 1 })).toEqual(
    refused("conflict"),
  );
  for (const usage of [
    null,
    measurement(100),
    { ...measurement(100, afterRollover), complete: false },
  ])
    expect(release({ usage })).toEqual(refused("usage-unavailable"));
  expect(release({ usage: measurement(1_300, afterRollover) })).toEqual(
    refused("still-exhausted"),
  );
  expect(release()).toEqual({ released: true, hold: null });
});

test("confirmation applies only to the selected scope and hold generation", () => {
  const exhausted = budget({}, { usage: measurement(800) });
  const simultaneous = evaluate(exhausted, exhausted, null);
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
  const release = releaser(state, clock, {
    confirmed: true,
    expectedScope: scope,
    expectedPolicyRevision: 1,
    expectedHoldGeneration: holdGeneration,
  });
  for (const otherScope of [
    { kind: "installation" },
    { kind: "pool", poolId: "other" },
  ] as const) {
    expect(release({}, { expectedScope: otherScope })).toEqual(
      refused("conflict"),
    );
  }

  const released = release();
  expect(released).toEqual({ released: true, hold: null });
  if (!released.released) throw new Error("Expected the hold to release");
  const relatched = evaluate(
    disabled,
    { ...exhausted, hold: released.hold, holdGeneration },
    null,
  ).pool;
  expect(relatched).toMatchObject({
    hold: { latchedAtMs: hold?.latchedAtMs },
    holdGeneration: holdGeneration + 1,
  });
  expect(
    release({ hold: relatched.hold, holdGeneration: relatched.holdGeneration }),
  ).toEqual(refused("conflict"));
});

test("release of one hold does not clear another applicable budget", () => {
  const fleet = budget(
    { mode: "shutdown" },
    held(budget({ mode: "shutdown" }, { usage: measurement(800) })),
  );
  const releasedPool = budget({ limitMicrodollars: 1_500 });
  expect(evaluate(fleet, releasedPool, 1)).toMatchObject({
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
  expect(evaluate(state, disabled, 1).fleet).toMatchObject({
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
  expect(() => evaluate(state, disabled, 0.1)).toThrow(RangeError);
});

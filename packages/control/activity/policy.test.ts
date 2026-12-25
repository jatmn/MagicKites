import { expect, test } from "bun:test";
import {
  clampCapacity,
  observePool,
  parseScalingPolicy,
  poolDemand,
  PolicyFieldError,
  shutdownQuietDeadline,
  type PoolObservation,
  type PoolActivity,
} from "./policy.ts";

const minute = 60_000;
const config = {
  mode: "activity",
  idleMin: 2,
  busyTarget: 5,
  poolIdleMinutes: 60,
  shutdownQuietMinutes: 10,
  runnerRefreshMinutes: 120,
};
const policy = parseScalingPolicy(config, 6);

function time(localHHmm: string) {
  return Date.parse(`2026-11-28T${localHHmm}:00Z`);
}

/** A complete observation with no jobs, unless the case says otherwise. */
const observe = (
  previous: PoolActivity | null,
  observation: Partial<PoolObservation> & { observedAt: number },
) =>
  observePool(
    previous,
    {
      complete: true,
      activeJobIds: [],
      hiddenActiveJob: false,
      latestFinish: null,
      ...observation,
    },
    2 * minute,
  );

function sample(
  previous: PoolActivity | null,
  observedAt: number,
  latestFinish: number | null = null,
  jobIds: string[] = [],
  complete = true,
) {
  return observe(previous, {
    observedAt,
    complete,
    activeJobIds: jobIds,
    latestFinish,
  });
}

const quietDeadline = (activity: PoolActivity, since: number, now: number) =>
  shutdownQuietDeadline(activity, policy, since, now, 2 * minute);

function demand(
  activity: PoolActivity | null,
  now: number,
  managedCount: number,
  opening = false,
) {
  return poolDemand({
    policy,
    availability: { open: true, source: "schedule", target: 2 },
    activity,
    now,
    freshnessMs: 2 * minute,
    managedCount,
    opening,
    shutdownHold: false,
  });
}

test.each([
  ["idleMin", 0],
  ["busyTarget", 1],
  ["busyTarget", 7],
  ["poolIdleMinutes", 0],
  ["shutdownQuietMinutes", -1],
  ["runnerRefreshMinutes", 0],
])("reports field-level invalid policy values", (field, value) => {
  try {
    parseScalingPolicy({ ...config, [field]: value }, 6);
    throw new Error("Expected a policy field error");
  } catch (error) {
    expect(error).toBeInstanceOf(PolicyFieldError);
    expect(error).toHaveProperty("field", field);
  }
});

test("allows a zero shutdown delay and disables refresh in Fixed mode", () => {
  const fixed = {
    mode: "fixed" as const,
    fixedCount: 2,
    shutdownQuietMinutes: 0,
    runnerRefreshMinutes: null,
  };
  expect(parseScalingPolicy(fixed, 6)).toEqual(fixed);
  expect(() => parseScalingPolicy({ ...fixed, idleMin: 1 }, 6)).toThrow(
    PolicyFieldError,
  );
});

test("expands from two to five, then returns to two after the full idle hour", () => {
  const initial = sample(null, time("09:00"));
  expect(demand(initial, time("09:00"), 2, true).count).toBe(2);
  let current = sample(initial, time("09:05"), null, ["job-1"]);
  expect(demand(current, time("09:05"), 2)).toMatchObject({
    reason: "busy",
    count: 5,
  });
  for (let at = time("09:06"); at < time("09:30"); at += minute) {
    const next = sample(current, at, null, ["job-1"]);
    expect(next.generation).toBe(current.generation);
    current = next;
  }

  const latestFinish = time("09:30");
  for (let at = latestFinish; at < time("10:30"); at += minute) {
    current = sample(current, at, latestFinish);
  }
  expect(demand(current, time("10:29"), 5)).toEqual({
    count: 5,
    reason: "cooldown",
    nextAt: time("10:30"),
  });
  current = sample(current, time("10:30"), latestFinish);
  expect(demand(current, time("10:30"), 5)).toMatchObject({
    count: 2,
    reason: "warm",
  });
  expect(demand(null, time("15:00"), 5, true)).toMatchObject({
    count: 2,
    reason: "warm",
  });
});

test("a new job arriving at the timer boundary invalidates the due reduction", () => {
  let current = sample(null, time("09:30"), time("09:30"));
  for (let at = time("09:31"); at <= time("10:30"); at += minute) {
    current = sample(current, at, time("09:30"));
  }
  const generationAtDecision = current.generation;
  expect(demand(current, time("10:30"), 5).count).toBe(2);

  current = sample(current, time("10:30"), time("09:30"), ["job-2"]);
  expect(current.generation).toBeGreaterThan(generationAtDecision);
  expect(current.idleSince).toBeNull();
  expect(demand(current, time("10:30"), 5)).toMatchObject({
    count: 5,
    reason: "busy",
  });
  expect(quietDeadline(current, time("10:25"), time("10:30"))).toBeNull();

  for (let at = time("10:31"); at < time("10:34"); at += minute) {
    current = sample(current, at, time("09:30"), ["job-2"]);
  }
  current = sample(current, time("10:34"), time("10:34"));
  expect(demand(current, time("10:34"), 5).nextAt).toBe(time("11:34"));
  expect(quietDeadline(current, time("10:25"), time("10:34"))).toBe(
    time("10:44"),
  );
});

test("a completion between polls advances activity without an observed running job", () => {
  const previous = sample(null, time("10:29"), time("09:30"));
  const current = sample(previous, time("10:31"), time("10:30"));
  expect(current.generation).toBeGreaterThan(previous.generation);
  expect(current.idleSince).toBe(time("10:30"));
  expect(demand(current, time("10:31"), 5).nextAt).toBe(time("11:30"));
  expect(sample(current, time("10:30"), time("10:30"))).toBe(current);
});

test("a distinct job with the same finish time restarts both idle timers once", () => {
  const finish = time("10:00");
  const observedAt = finish + 500;
  const finished = (
    before: PoolActivity | null,
    at: number,
    ...latestFinishJobIds: string[]
  ) =>
    observe(before, {
      observedAt: at,
      latestFinish: finish,
      latestFinishJobIds,
    });
  const previous = finished(
    finished(null, finish, "job-a"),
    observedAt,
    "job-a",
  );
  const current = finished(previous, observedAt, "job-b");

  expect(current.generation).toBe(previous.generation + 1);
  expect(demand(current, observedAt, 5).nextAt).toBe(observedAt + 60 * minute);
  expect(quietDeadline(current, finish, observedAt)).toBe(
    observedAt + 10 * minute,
  );

  const restored: PoolActivity = JSON.parse(JSON.stringify(current));
  const noIdentities = sample(restored, time("10:01"), finish);
  const repeated = finished(
    noIdentities,
    time("10:02"),
    "job-b",
    "job-a",
    "job-a",
  );
  expect(repeated.generation).toBe(current.generation);
  expect(repeated.idleSince).toBe(observedAt);
});

test("a partial completion history cannot start either idle timer early", () => {
  const busy = sample(null, time("10:00"), null, ["job-a", "job-b"]);
  const idle = sample(busy, time("10:02"), time("10:00") + 30_000);
  expect(demand(idle, time("10:02"), 5).nextAt).toBe(time("11:02"));
  expect(quietDeadline(idle, time("10:00"), time("10:02"))).toBe(time("10:12"));

  const later = sample(idle, time("10:03"), time("10:01"));
  expect(later.idleSince).toBe(time("10:02"));
});

test("incomplete activity can request growth and holds already committed capacity", () => {
  const now = time("10:00");
  const active = sample(null, now, null, ["job"], false);
  for (const [managed, count] of [
    [2, 5],
    [8, 8],
  ] as const)
    expect(demand(active, now, managed)).toEqual({
      count,
      reason: "busy",
      nextAt: null,
    });
});

test("same-time observations can establish idleness after a job or incomplete poll", () => {
  const now = time("10:00");
  const busy = sample(null, now, null, ["job"]);
  const unknown = sample(null, now, null, [], false);
  for (const previous of [busy, unknown]) {
    const idle = sample(previous, now);
    expect(idle).toMatchObject({
      state: "idle",
      complete: true,
      idleSince: now,
    });
    expect(sample(idle, now)).toBe(idle);
  }
});

test.each([{ state: "unknown" as const }, { complete: false }])(
  "restored idle timestamp requires verified idle evidence (%j)",
  (change) => {
    const now = time("10:00");
    const activity = {
      ...sample(null, now),
      idleSince: time("08:00"),
      ...change,
    };
    expect(quietDeadline(activity, time("09:00"), now)).toBeNull();
    expect(demand(activity, now, 5)).toEqual({
      count: 5,
      reason: "unknown",
      nextAt: null,
    });
  },
);

test("a missing observation or long gap requires a fresh quiet interval", () => {
  const previous = sample(null, time("10:00"), time("09:30"));
  const missing = sample(previous, time("10:01"), null, [], false);
  expect(missing.generation).toBeGreaterThan(previous.generation);
  expect(demand(missing, time("10:01"), 5)).toEqual({
    count: 5,
    reason: "unknown",
    nextAt: null,
  });
  const recovered = sample(missing, time("10:02"), time("09:30"));
  expect(demand(recovered, time("10:02"), 5).nextAt).toBe(time("11:02"));
  const afterGap = sample(recovered, time("10:10"), time("09:30"));
  expect(demand(afterGap, time("10:10"), 5).nextAt).toBe(time("11:10"));
  expect(quietDeadline(afterGap, time("10:12"), time("10:13"))).toBeNull();
});

test("a known but restricted active job prevents cooldown", () => {
  const activity = observe(null, {
    observedAt: time("10:00"),
    hiddenActiveJob: true,
  });
  expect(demand(activity, time("10:00"), 2)).toMatchObject({
    count: 5,
    reason: "busy",
  });
});

test("shutdown hold, schedule closure and pinned override precede activity", () => {
  const now = time("10:00");
  const base = {
    policy,
    activity: sample(null, now, null, ["job"]),
    now,
    freshnessMs: 2 * minute,
    managedCount: 2,
    opening: false,
    shutdownHold: false,
  };
  const manual = { open: true, source: "override", target: 3 } as const;
  expect(poolDemand({ ...base, availability: manual }).count).toBe(3);
  expect(
    poolDemand({ ...base, availability: manual, shutdownHold: true }).reason,
  ).toBe("shutdown-hold");
  expect(poolDemand({ ...base, availability: { open: false } }).reason).toBe(
    "closed",
  );
});

test("clamps growth and reductions against pool, fleet, account and budget limits", () => {
  const limits = {
    perPoolAdmin: 6,
    perPoolOperating: 5,
    fleetRemainingForPool: 4,
    appQuotaRemainingForPool: 3,
    managedCount: 2,
    allowedIncreaseByBudget: null,
  };
  expect(clampCapacity(5, limits)).toBe(3);
  expect(clampCapacity(5, { ...limits, allowedIncreaseByBudget: 0 })).toBe(2);
  expect(clampCapacity(5, { ...limits, perPoolAdmin: 1 })).toBe(1);
  expect(clampCapacity(0, { ...limits, allowedIncreaseByBudget: 0 })).toBe(0);
  expect(clampCapacity(5, { ...limits, fleetRemainingForPool: -1 })).toBe(0);
});

test("observePool does not retain stray latestFinishJobIds from input sample", () => {
  const withoutFinish = observe(null, {
    observedAt: time("10:00"),
    latestFinishJobIds: ["orphan"],
  });
  expect(withoutFinish.latestFinish).toBeNull();
  expect(withoutFinish.latestFinishJobIds).toBeUndefined();
  expect("latestFinishJobIds" in withoutFinish).toBe(false);

  const { latestFinishJobIds: _omit, ...legacyPrevious } = sample(
    null,
    time("10:00"),
    time("10:00"),
  );
  const olderSample = observe(legacyPrevious, {
    observedAt: time("10:01"),
    latestFinish: time("09:55"),
    latestFinishJobIds: ["orphan-older"],
  });
  expect(olderSample.latestFinish).toBe(time("10:00"));
  expect(olderSample.latestFinishJobIds).toBeUndefined();
  expect("latestFinishJobIds" in olderSample).toBe(false);
});

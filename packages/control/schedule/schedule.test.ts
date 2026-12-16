import { expect, spyOn, test } from "bun:test";
import {
  evaluateSchedule,
  parseSchedule,
  preserveAvailabilityWhenDisabling,
  resolveAvailability,
  ScheduleFieldError,
} from "./schedule.ts";

const office = {
  timeZone: "America/Los_Angeles",
  weekdays: [5, 1, 2, 3, 4],
  startMinute: 9 * 60,
  endMinute: 17 * 60,
  openingTarget: 2,
};

function at(iso: string) {
  return Date.parse(iso);
}

test.each([
  ["timeZone", "Invalid/Zone"],
  ["timeZone", "+01:00"],
  ["weekdays", [1, 1]],
  ["weekdays", [0]],
  ["weekdays", []],
  ["weekdays", Array(1)],
  ["weekdays", Array(2).fill(1, 1)],
  ["endMinute", 9 * 60],
  ["endMinute", 8 * 60],
  ["startMinute", 1440],
  ["openingTarget", 0],
  ["openingTarget", 1.5],
])("rejects malformed %s with a field error", (field, item) => {
  try {
    parseSchedule({ ...office, [field]: item });
    throw new Error("Expected a schedule field error");
  } catch (error) {
    expect(error).toBeInstanceOf(ScheduleFieldError);
    expect(error).toHaveProperty("field", field);
  }
});

test("opening is inclusive, closing is exclusive and a missed weekend stop is reconciled", () => {
  const schedule = parseSchedule(office);
  const open = at("2026-11-27T17:00:00Z");
  const close = at("2026-11-28T01:00:00Z");
  const monday = at("2026-11-30T17:00:00Z");

  expect(evaluateSchedule(schedule, open - 1).open).toBe(false);
  const state = evaluateSchedule(schedule, open);
  expect(state).toMatchObject({
    open: true,
    openingTarget: 2,
    currentTransition: { kind: "open", at: open },
    nextTransition: { kind: "close", at: close },
  });
  expect(evaluateSchedule(schedule, close - 1).currentTransition.key).toBe(
    state.currentTransition.key,
  );
  expect(evaluateSchedule(schedule, close).open).toBe(false);
  expect(
    evaluateSchedule(parseSchedule(office), at("2026-11-29T20:32:15Z")),
  ).toMatchObject({
    open: false,
    openingTarget: null,
    currentTransition: { kind: "close", at: close },
    nextTransition: { kind: "open", at: monday },
  });
});

test("moves an opening in a DST gap to the first valid instant", () => {
  const schedule = parseSchedule({
    ...office,
    weekdays: [7],
    startMinute: 150,
    endMinute: 195,
  });
  const afterGap = at("2026-03-08T10:00:00Z");
  expect(evaluateSchedule(schedule, afterGap - 1).nextTransition).toMatchObject(
    { kind: "open", at: afterGap },
  );
  expect(evaluateSchedule(schedule, afterGap)).toMatchObject({
    open: true,
    currentTransition: { kind: "open", at: afterGap },
    nextTransition: { kind: "close", at: at("2026-03-08T10:15:00Z") },
  });
});

test("skips an entire window that falls inside a DST gap", () => {
  const schedule = parseSchedule({
    ...office,
    weekdays: [7],
    startMinute: 125,
    endMinute: 150,
  });
  expect(evaluateSchedule(schedule, at("2026-03-08T10:00:00Z"))).toMatchObject({
    open: false,
    currentTransition: { kind: "close", at: at("2026-03-01T10:30:00Z") },
    nextTransition: { kind: "open", at: at("2026-03-15T09:05:00Z") },
  });
});

test("a repeated hour has one continuous window and one close transition", () => {
  const spec = { ...office, weekdays: [7], startMinute: 75, endMinute: 105 };
  const firstOpen = at("2026-11-01T08:15:00Z");
  const lastClose = at("2026-11-01T09:45:00Z");
  const firstPass = evaluateSchedule(parseSchedule(spec), firstOpen);
  const afterClockChange = evaluateSchedule(
    parseSchedule(spec),
    at("2026-11-01T09:00:00Z"),
  );
  expect(firstPass).toMatchObject({
    open: true,
    currentTransition: { kind: "open", at: firstOpen },
    nextTransition: { kind: "close", at: lastClose },
  });
  expect(afterClockChange).toEqual(firstPass);
  expect(evaluateSchedule(parseSchedule(spec), lastClose).open).toBe(false);
});

test("transition identity uses the local occurrence even when its UTC offset differs", () => {
  const now = at("2026-11-27T20:00:00Z");
  const pacific = evaluateSchedule(parseSchedule(office), now);
  const arizona = evaluateSchedule(
    parseSchedule({ ...office, timeZone: "America/Phoenix" }),
    now,
  );

  expect(pacific.currentTransition.at).not.toBe(arizona.currentTransition.at);
  expect(pacific.nextTransition.at).not.toBe(arizona.nextTransition.at);
  expect(pacific.currentTransition.key).toBe(arizona.currentTransition.key);
  expect(pacific.nextTransition.key).toBe(arizona.nextTransition.key);
  expect(pacific.currentTransition.key).not.toBe(pacific.nextTransition.key);
  expect(
    evaluateSchedule(parseSchedule(office), at("2026-11-30T20:00:00Z"))
      .currentTransition.key,
  ).not.toBe(pacific.currentTransition.key);
});

test.each([
  {
    timeZone: "America/St_Johns",
    firstOpen: "2010-11-06T02:30:00Z",
    secondOpen: "2010-11-07T02:30:00Z",
    firstClose: "2010-11-07T03:00:00Z",
    lastClose: "2010-11-08T03:00:00Z",
  },
  {
    timeZone: "America/Nuuk",
    firstOpen: "2024-03-30T02:00:00Z",
    secondOpen: "2024-03-31T01:00:00Z",
    firstClose: "2024-03-31T01:00:00Z",
    lastClose: "2024-04-01T00:30:00Z",
  },
])(
  "adjacent windows that overlap or touch in $timeZone stay open",
  ({ timeZone, firstOpen, secondOpen, firstClose, lastClose }) => {
    const schedule = parseSchedule({
      ...office,
      timeZone,
      weekdays: [6, 7],
      startMinute: 0,
      endMinute: 1410,
    });
    const beforeOverlap = evaluateSchedule(schedule, at(secondOpen) - 1);
    expect(beforeOverlap).toMatchObject({
      open: true,
      currentTransition: { kind: "open", at: at(firstOpen) },
      nextTransition: { kind: "close", at: at(lastClose) },
    });
    const override = {
      kind: "stop",
      until: beforeOverlap.nextTransition.at,
    } as const;

    for (const now of [at(secondOpen), at(firstClose), at(lastClose) - 1]) {
      const state = evaluateSchedule(schedule, now);
      expect(state).toEqual(beforeOverlap);
      expect(resolveAvailability(state, override, now)).toEqual({
        open: false,
        source: "override",
      });
    }
    const closed = evaluateSchedule(schedule, at(lastClose));
    expect(closed.currentTransition).toEqual(beforeOverlap.nextTransition);
    expect(resolveAvailability(closed, override, at(lastClose))).toEqual({
      open: false,
      source: "schedule",
    });
  },
);

test("rejects invalid active override counts while ignoring an expired override", () => {
  const now = at("2026-11-27T20:00:00Z");
  const state = evaluateSchedule(parseSchedule(office), now);
  for (const count of [
    -1,
    0,
    1.5,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    const override = {
      kind: "open",
      count,
      until: state.nextTransition.at,
    } as const;
    expect(() => resolveAvailability(state, override, now)).toThrow(RangeError);
    expect(() =>
      resolveAvailability(null, { ...override, until: null }, now),
    ).toThrow(RangeError);
    expect(
      resolveAvailability(state, { ...override, until: now }, now),
    ).toEqual({ open: true, source: "schedule", target: office.openingTarget });
  }
});

test("an override expires at the boundary and schedule disable preserves open or off", () => {
  const schedule = parseSchedule(office);
  const now = at("2026-11-27T20:00:00Z");
  const opening = evaluateSchedule(schedule, now);
  const close = opening.nextTransition.at;
  const override = { kind: "open", until: close, count: 4 } as const;
  expect(resolveAvailability(opening, override, now)).toEqual({
    open: true,
    source: "override",
    target: 4,
  });

  const closed = evaluateSchedule(schedule, close);
  const afterExpiry = resolveAvailability(closed, override, close);
  expect(afterExpiry).toEqual({ open: false, source: "schedule" });
  expect(
    resolveAvailability(
      null,
      preserveAvailabilityWhenDisabling(afterExpiry),
      close,
    ),
  ).toEqual({
    open: false,
    source: "override",
  });
  expect(
    resolveAvailability(
      null,
      preserveAvailabilityWhenDisabling(
        resolveAvailability(opening, override, now),
      ),
      close,
    ),
  ).toEqual({ open: true, source: "override", target: null });
  expect(resolveAvailability(null, null, close)).toEqual({
    open: true,
    source: "always",
    target: null,
  });
});

test("caches frozen schedule state within a transition window and skips Temporal on hits", () => {
  const schedule = parseSchedule({ ...office, openingTarget: 7 });
  const open = at("2026-11-27T17:00:00Z");
  const close = at("2026-11-28T01:00:00Z");
  const first = evaluateSchedule(schedule, open);
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen(first.currentTransition)).toBe(true);
  expect(Object.isFrozen(first.nextTransition)).toBe(true);

  const fromEpoch = spyOn(Temporal.Instant, "fromEpochMilliseconds");
  try {
    expect(evaluateSchedule(schedule, open)).toBe(first);
    expect(evaluateSchedule(schedule, open + 60_000)).toBe(first);
    expect(evaluateSchedule(schedule, close - 1)).toBe(first);
    expect(fromEpoch).toHaveBeenCalledTimes(0);

    // Exact rollover at nextTransition.at recomputes and caches the new window.
    const closed = evaluateSchedule(schedule, close);
    expect(fromEpoch).toHaveBeenCalledTimes(1);
    expect(closed).not.toBe(first);
    expect(closed).toMatchObject({
      open: false,
      openingTarget: null,
      currentTransition: { kind: "close", at: close },
    });
    expect(evaluateSchedule(schedule, close + 1)).toBe(closed);
    expect(fromEpoch).toHaveBeenCalledTimes(1);

    // Backward clock jump before currentTransition.at recomputes the earlier window.
    const jumpedBack = evaluateSchedule(schedule, open + 1);
    expect(fromEpoch).toHaveBeenCalledTimes(2);
    expect(jumpedBack).toEqual(first);
    expect(evaluateSchedule(schedule, open + 2)).toBe(jumpedBack);
    expect(fromEpoch).toHaveBeenCalledTimes(2);

    // Non-integer timestamps bypass the cache and still throw RangeError.
    expect(() => evaluateSchedule(schedule, open + 0.5)).toThrow(RangeError);
  } finally {
    fromEpoch.mockRestore();
  }
});

test("schedule cache stays exact across DST gaps and repeated hours", () => {
  const gapSchedule = parseSchedule({
    ...office,
    weekdays: [7],
    startMinute: 150,
    endMinute: 195,
    openingTarget: 8,
  });
  const afterGap = at("2026-03-08T10:00:00Z");
  const gapClose = at("2026-03-08T10:15:00Z");
  const beforeGap = evaluateSchedule(gapSchedule, afterGap - 10_000);
  expect(evaluateSchedule(gapSchedule, afterGap - 1)).toBe(beforeGap);
  const openedAfterGap = evaluateSchedule(gapSchedule, afterGap);
  expect(openedAfterGap.open).toBe(true);
  expect(evaluateSchedule(gapSchedule, gapClose - 1)).toBe(openedAfterGap);
  expect(evaluateSchedule(gapSchedule, gapClose).open).toBe(false);

  const repeatSchedule = parseSchedule({
    ...office,
    weekdays: [7],
    startMinute: 75,
    endMinute: 105,
    openingTarget: 9,
  });
  const firstOpen = at("2026-11-01T08:15:00Z");
  const lastClose = at("2026-11-01T09:45:00Z");
  const duringRepeat = evaluateSchedule(repeatSchedule, firstOpen);
  expect(evaluateSchedule(repeatSchedule, at("2026-11-01T09:00:00Z"))).toBe(
    duringRepeat,
  );
  expect(evaluateSchedule(repeatSchedule, lastClose - 1)).toBe(duringRepeat);
  expect(evaluateSchedule(repeatSchedule, lastClose).open).toBe(false);
});

test("bounds the schedule evaluation cache to 256 entries with LRU eviction", () => {
  const now = at("2026-11-27T20:00:00Z");
  const hot = parseSchedule({ ...office, openingTarget: 10_000 });
  const cold = parseSchedule({ ...office, openingTarget: 10_001 });
  const hotFirst = evaluateSchedule(hot, now);
  const coldFirst = evaluateSchedule(cold, now);

  // Fill remaining 254 slots so the cache is at capacity (256), then touch `hot`.
  for (let i = 0; i < 254; i++) {
    evaluateSchedule(
      parseSchedule({ ...office, openingTarget: 10_002 + i }),
      now,
    );
  }
  expect(evaluateSchedule(hot, now)).toBe(hotFirst);

  // Inserting one more distinct schedule evicts `cold` (LRU) while retaining `hot`.
  evaluateSchedule(parseSchedule({ ...office, openingTarget: 20_000 }), now);
  expect(evaluateSchedule(hot, now)).toBe(hotFirst);
  const coldAfterEviction = evaluateSchedule(cold, now);
  expect(coldAfterEviction).not.toBe(coldFirst);
  expect(coldAfterEviction).toEqual(coldFirst);
});

test("caches IANA time zone canonicalization in parseSchedule without caching invalid zones", () => {
  const zone = "Pacific/Chatham";
  expect(parseSchedule({ ...office, timeZone: zone }).timeZone).toBe(
    "Pacific/Chatham",
  );

  const formatSpy = spyOn(Intl, "DateTimeFormat");
  try {
    expect(parseSchedule({ ...office, timeZone: zone }).timeZone).toBe(
      "Pacific/Chatham",
    );
    expect(formatSpy).toHaveBeenCalledTimes(0);

    expect(() =>
      parseSchedule({ ...office, timeZone: "Invalid/Not_A_Zone" }),
    ).toThrow(ScheduleFieldError);
    expect(() =>
      parseSchedule({ ...office, timeZone: "Invalid/Not_A_Zone" }),
    ).toThrow(ScheduleFieldError);
    expect(formatSpy).toHaveBeenCalledTimes(2);
  } finally {
    formatSpy.mockRestore();
  }
});

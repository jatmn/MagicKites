import { expect, test } from "bun:test";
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
  expect(evaluateSchedule(schedule, close - 1).currentTransition.key).toBe(state.currentTransition.key);
  expect(evaluateSchedule(schedule, close).open).toBe(false);
  expect(evaluateSchedule(parseSchedule(office), at("2026-11-29T20:32:15Z"))).toMatchObject({
    open: false,
    openingTarget: null,
    currentTransition: { kind: "close", at: close },
    nextTransition: { kind: "open", at: monday },
  });
});

test("moves an opening in a DST gap to the first valid instant", () => {
  const schedule = parseSchedule({ ...office, weekdays: [7], startMinute: 150, endMinute: 195 });
  const afterGap = at("2026-03-08T10:00:00Z");
  expect(evaluateSchedule(schedule, afterGap - 1).nextTransition).toMatchObject({ kind: "open", at: afterGap });
  expect(evaluateSchedule(schedule, afterGap)).toMatchObject({
    open: true,
    currentTransition: { kind: "open", at: afterGap },
    nextTransition: { kind: "close", at: at("2026-03-08T10:15:00Z") },
  });
});

test("skips an entire window that falls inside a DST gap", () => {
  const schedule = parseSchedule({ ...office, weekdays: [7], startMinute: 125, endMinute: 150 });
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
  const afterClockChange = evaluateSchedule(parseSchedule(spec), at("2026-11-01T09:00:00Z"));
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
  const arizona = evaluateSchedule(parseSchedule({ ...office, timeZone: "America/Phoenix" }), now);

  expect(pacific.currentTransition.at).not.toBe(arizona.currentTransition.at);
  expect(pacific.nextTransition.at).not.toBe(arizona.nextTransition.at);
  expect(pacific.currentTransition.key).toBe(arizona.currentTransition.key);
  expect(pacific.nextTransition.key).toBe(arizona.nextTransition.key);
  expect(pacific.currentTransition.key).not.toBe(pacific.nextTransition.key);
  expect(evaluateSchedule(parseSchedule(office), at("2026-11-30T20:00:00Z")).currentTransition.key)
    .not.toBe(pacific.currentTransition.key);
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
])("adjacent windows that overlap or touch in $timeZone stay open", ({
  timeZone, firstOpen, secondOpen, firstClose, lastClose,
}) => {
  const schedule = parseSchedule({ ...office, timeZone, weekdays: [6, 7], startMinute: 0, endMinute: 1410 });
  const beforeOverlap = evaluateSchedule(schedule, at(secondOpen) - 1);
  expect(beforeOverlap).toMatchObject({
    open: true,
    currentTransition: { kind: "open", at: at(firstOpen) },
    nextTransition: { kind: "close", at: at(lastClose) },
  });
  const override = { kind: "stop", until: beforeOverlap.nextTransition.at } as const;

  for (const now of [at(secondOpen), at(firstClose), at(lastClose) - 1]) {
    const state = evaluateSchedule(schedule, now);
    expect(state).toEqual(beforeOverlap);
    expect(resolveAvailability(state, override, now)).toEqual({ open: false, source: "override" });
  }
  const closed = evaluateSchedule(schedule, at(lastClose));
  expect(closed.currentTransition).toEqual(beforeOverlap.nextTransition);
  expect(resolveAvailability(closed, override, at(lastClose))).toEqual({ open: false, source: "schedule" });
});

test("rejects invalid active override counts while ignoring an expired override", () => {
  const now = at("2026-11-27T20:00:00Z");
  const state = evaluateSchedule(parseSchedule(office), now);
  for (const count of [-1, 0, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const override = { kind: "open", count, until: state.nextTransition.at } as const;
    expect(() => resolveAvailability(state, override, now)).toThrow(RangeError);
    expect(() => resolveAvailability(null, { ...override, until: null }, now)).toThrow(RangeError);
    expect(resolveAvailability(state, { ...override, until: now }, now))
      .toEqual({ open: true, source: "schedule", target: office.openingTarget });
  }
});

test("an override expires at the boundary and schedule disable preserves open or off", () => {
  const schedule = parseSchedule(office);
  const now = at("2026-11-27T20:00:00Z");
  const opening = evaluateSchedule(schedule, now);
  const close = opening.nextTransition.at;
  const override = { kind: "open", until: close, count: 4 } as const;
  expect(resolveAvailability(opening, override, now)).toEqual({ open: true, source: "override", target: 4 });

  const closed = evaluateSchedule(schedule, close);
  const afterExpiry = resolveAvailability(closed, override, close);
  expect(afterExpiry).toEqual({ open: false, source: "schedule" });
  expect(resolveAvailability(null, preserveAvailabilityWhenDisabling(afterExpiry), close)).toEqual({
    open: false, source: "override",
  });
  expect(resolveAvailability(null, preserveAvailabilityWhenDisabling(resolveAvailability(opening, override, now)), close))
    .toEqual({ open: true, source: "override", target: null });
  expect(resolveAvailability(null, null, close)).toEqual({ open: true, source: "always", target: null });
});

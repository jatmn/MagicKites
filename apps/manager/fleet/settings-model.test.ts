import { expect, test } from "bun:test";
import {
  describeAvailability, minutesToTime, policyFromFields, scheduleFromFields, timeToMinutes, type SettingsView,
} from "../../web/settings-model.ts";

test("converts form times to minutes and back", () => {
  expect(timeToMinutes("08:30")).toBe(510);
  expect(timeToMinutes("24:00")).toBeNull();
  expect(timeToMinutes("8:30")).toBeNull();
  expect(minutesToTime(1080)).toBe("18:00");
});

test("builds a schedule payload or names the field to fix", () => {
  const fields = { timeZone: "Europe/Berlin", weekdays: [5, 1, 1], start: "08:00", end: "18:00", openingTarget: "2" };
  expect(scheduleFromFields(fields)).toEqual({
    value: { timeZone: "Europe/Berlin", weekdays: [1, 5], startMinute: 480, endMinute: 1080, openingTarget: 2 },
  });
  expect(scheduleFromFields({ ...fields, weekdays: [] })).toMatchObject({ field: "weekdays" });
  expect(scheduleFromFields({ ...fields, end: "08:00" })).toMatchObject({ field: "endMinute" });
  expect(scheduleFromFields({ ...fields, openingTarget: "0" })).toMatchObject({ field: "openingTarget" });
  expect(scheduleFromFields({ ...fields, timeZone: " " })).toMatchObject({ field: "timeZone" });
});

test("builds Fixed and Activity policies with refresh off when left blank", () => {
  const fields = {
    mode: "activity", fixedCount: "1", idleMin: "2", busyTarget: "5", poolIdleMinutes: "60",
    shutdownQuietMinutes: "10", runnerRefreshMinutes: "",
  };
  expect(policyFromFields(fields)).toEqual({ value: {
    mode: "activity", idleMin: 2, busyTarget: 5, poolIdleMinutes: 60, shutdownQuietMinutes: 10, runnerRefreshMinutes: null,
  } });
  expect(policyFromFields({ ...fields, mode: "fixed", fixedCount: "3", runnerRefreshMinutes: "120" })).toEqual({ value: {
    mode: "fixed", fixedCount: 3, shutdownQuietMinutes: 10, runnerRefreshMinutes: 120,
  } });
  expect(policyFromFields({ ...fields, busyTarget: "1" })).toMatchObject({ field: "busyTarget" });
  expect(policyFromFields({ ...fields, shutdownQuietMinutes: "-1" })).toMatchObject({ field: "shutdownQuietMinutes" });
});

test("describes availability with its source and end", () => {
  const base: SettingsView = {
    poolId: "pool-a", revision: 1, settingsVersion: "v", policyRevision: 1, schedule: null, override: null,
    availability: { open: true, source: "schedule", target: 2 }, effectiveTarget: 2, nextTransition: { kind: "close", at: 1_000 },
    adminCeiling: 3, operatingMaximum: 3, effectiveOperatingMaximum: 3, scaling: null, effectiveScaling: null,
    changedBy: null, changedAt: null, history: [],
  };
  const at = (value: number) => `t${value}`;
  expect(describeAvailability(base, at)).toBe("Open (schedule, 2 runners) until t1000");
  expect(describeAvailability({ ...base, availability: { open: false, source: "override" }, override: { kind: "stop", count: null, until: 500 } }, at))
    .toBe("Stopped (manual) until t500");
  // A schedule-driven state ignores an override's end, and the target shown is the clamped one.
  expect(describeAvailability({ ...base, override: { kind: "stop", count: null, until: 500 }, effectiveTarget: 1 }, at))
    .toBe("Open (schedule, 1 runners) until t1000");
  expect(describeAvailability({ ...base, availability: { open: true, source: "always", target: null }, effectiveTarget: null, nextTransition: null }, at))
    .toBe("Open (no schedule)");
});

import { expect, test } from "bun:test";
import {
  describeAvailability, formatDurationMinutes, minutesToTime, policyFromFields, scheduleFromFields,
  summarizePoolBurstiness, timeToMinutes, type SettingsView,
} from "../../web/settings-model.ts";
import type { AnalyticsResponse } from "../../../packages/metrics/analytics.ts";
import { summarizeMaintenanceImpact } from "./maintenance-preview.ts";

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

test("summarizes 24h job burstiness and estimated daily idle hours saved without bridging gaps", () => {
  const width = 300_000; // 5 minutes
  const makeReport = (values: Array<number | null>): AnalyticsResponse => ({
    from: 0, to: values.length * width, width,
    current: [{
      id: "fleet", label: "Fleet",
      points: values.map((value, i) => ({ at: i * width, value, samples: value === null ? 0 : 1 })),
    }],
    previous: null, events: [], moreEvents: false, rateCardMissing: false,
  });

  // 2 bursts (2 buckets, 1 bucket) separated by 3 idle buckets, then a missing gap, then 2 idle buckets.
  const summary = summarizePoolBurstiness(makeReport([1, 2, 0, 0, 0, 1, 0, null, 0, 0]), 2, 2);
  expect(summary).toEqual({
    measuredBuckets: 9,
    activeBuckets: 3,
    activePercent: 33,
    longestIdleGapMinutes: 15, // missing gap splits idle runs (3*5=15m vs 2*5=10m)
    burstCount: 2,
    peakBusy: 2,
    observedHours: 0.8,
    // Idle buckets: 6 * 5m = 30m minus 2 post-burst cooldowns (2m each) = 26m saved per runner out of 45m observed
    // (26/60)*2 * (1440/45) = 27.733... -> 27.7h/day
    estimatedIdleHoursSavedPerDay: 27.7,
    baselineRunners: 2,
  });

  expect(summarizePoolBurstiness(makeReport([null, null]))).toBeNull();
  expect(summarizePoolBurstiness(makeReport([4 / 3, 0]))?.peakBusy).toBe(1.3);
  expect(formatDurationMinutes(0)).toBe("0m");
  expect(formatDurationMinutes(45)).toBe("45m");
  expect(formatDurationMinutes(120)).toBe("2h");
  expect(formatDurationMinutes(135)).toBe("2h 15m");
});

test("quantifies maintenance impact across pools, busy/idle runners, and deduplicated running jobs", () => {
  const pools = [
    { id: "pool-a", runners: [{ id: "r1", state: "ready" }, { id: "r2", state: "ready" }, { id: "r3", state: "draining" }] },
    { id: "pool-b", runners: [{ id: "r4", state: "ready" }] },
    { id: "pool-empty", runners: [] },
  ];
  const rows = [
    // r1 has two containers reporting the same job ID -> should count as 1 busy runner & 1 job.
    { runner: { id: "r1", state: "ready" }, state: "Busy", agent: { job: { id: "job-1", label: "build" } } },
    { runner: { id: "r1", state: "ready" }, state: "Busy", agent: { job: { id: "job-1", label: "build" } } },
    // r2 is idle with null agent job (must NOT be classified as busy!).
    { runner: { id: "r2", state: "ready" }, state: "Idle", agent: null },
    // r3 is draining while finishing a job with unavailable details.
    { runner: { id: "r3", state: "draining" }, state: "Busy", agent: null },
    // r4 is paused.
    { runner: { id: "r4", state: "ready" }, state: "Paused", agent: { job: null } },
  ];

  expect(summarizeMaintenanceImpact(pools, rows)).toEqual({
    poolsCount: 3,
    poolsWithRunners: 2,
    totalRunners: 4,
    busyRunners: 1,
    idleRunners: 1,
    drainingRunners: 1,
    pausedRunners: 1,
    otherRunners: 0,
    runningJobs: 2,
  });
});

import { expect, test } from "bun:test";
import { formatDurationMinutes } from "../../web/format.ts";
import {
  describeAvailability,
  describeScalingClamps,
  minutesToTime,
  policyFromFields,
  scalingFields,
  scheduleFromFields,
  summarizePoolBurstiness,
  timeToMinutes,
  type SettingsView,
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
  const fields = {
    timeZone: "Europe/Berlin",
    weekdays: [5, 1, 1],
    start: "08:00",
    end: "18:00",
    openingTarget: "2",
  };
  expect(scheduleFromFields(fields)).toEqual({
    value: {
      timeZone: "Europe/Berlin",
      weekdays: [1, 5],
      startMinute: 480,
      endMinute: 1080,
      openingTarget: 2,
    },
  });
  expect(scheduleFromFields({ ...fields, weekdays: [] })).toMatchObject({
    field: "weekdays",
  });
  expect(scheduleFromFields({ ...fields, end: "08:00" })).toMatchObject({
    field: "endMinute",
  });
  expect(scheduleFromFields({ ...fields, openingTarget: "0" })).toMatchObject({
    field: "openingTarget",
  });
  expect(scheduleFromFields({ ...fields, timeZone: " " })).toMatchObject({
    field: "timeZone",
  });
});

test("builds Fixed and Activity policies with refresh off when left blank", () => {
  const fields = {
    mode: "activity",
    fixedCount: "1",
    idleMin: "2",
    busyTarget: "5",
    poolIdleMinutes: "60",
    shutdownQuietMinutes: "10",
    runnerRefreshMinutes: "",
  };
  expect(policyFromFields(fields)).toEqual({
    value: {
      mode: "activity",
      idleMin: 2,
      busyTarget: 5,
      poolIdleMinutes: 60,
      shutdownQuietMinutes: 10,
      runnerRefreshMinutes: null,
    },
  });
  expect(
    policyFromFields({
      ...fields,
      mode: "fixed",
      fixedCount: "3",
      runnerRefreshMinutes: "120",
    }),
  ).toEqual({
    value: {
      mode: "fixed",
      fixedCount: 3,
      shutdownQuietMinutes: 10,
      runnerRefreshMinutes: 120,
    },
  });
  expect(policyFromFields({ ...fields, busyTarget: "1" })).toMatchObject({
    field: "busyTarget",
  });
  expect(
    policyFromFields({ ...fields, shutdownQuietMinutes: "-1" }),
  ).toMatchObject({ field: "shutdownQuietMinutes" });
  // An unconfigured pool starts with no mode and cannot silently build a Fixed or Activity policy.
  expect(scalingFields(null).mode).toBe("");
  expect(policyFromFields(scalingFields(null))).toEqual({
    error: "Choose a scaling mode before saving.",
    field: "mode",
  });
});

test("describes specific clamped scaling fields and which limit enforces them", () => {
  const labels = {
    fixedCount: "Runners (Fixed)",
    idleMin: "Minimum running while idle",
    busyTarget: "Target while jobs are running",
  };
  expect(
    describeScalingClamps(
      {
        scaling: null,
        effectiveScaling: null,
        operatingMaximum: 3,
        adminCeiling: 5,
        effectiveOperatingMaximum: 3,
      },
      labels,
    ),
  ).toEqual([]);
  expect(
    describeScalingClamps(
      {
        scaling: { mode: "fixed", fixedCount: 5 },
        effectiveScaling: { mode: "fixed", fixedCount: 3 },
        operatingMaximum: 3,
        adminCeiling: 5,
        effectiveOperatingMaximum: 3,
      },
      labels,
    ),
  ).toEqual([
    "Runners (Fixed) is saved as 5, limited to 3 by Maximum runners right now.",
  ]);
  expect(
    describeScalingClamps(
      {
        scaling: { mode: "fixed", fixedCount: 5 },
        effectiveScaling: { mode: "fixed", fixedCount: 2 },
        operatingMaximum: 4,
        adminCeiling: 2,
        effectiveOperatingMaximum: 2,
      },
      labels,
    ),
  ).toEqual([
    "Runners (Fixed) is saved as 5, limited to 2 by Maximum runners.",
  ]);
  expect(
    describeScalingClamps(
      {
        scaling: { mode: "activity", idleMin: 3, busyTarget: 6 },
        effectiveScaling: { mode: "activity", idleMin: 2, busyTarget: 2 },
        operatingMaximum: 2,
        adminCeiling: 2,
        effectiveOperatingMaximum: 2,
      },
      labels,
    ),
  ).toEqual([
    "Minimum running while idle is saved as 3, limited to 2 by both Maximum runners and Maximum runners right now.",
    "Target while jobs are running is saved as 6, limited to 2 by both Maximum runners and Maximum runners right now.",
  ]);
});

test("describes availability with its source and end", () => {
  const base: SettingsView = {
    poolId: "pool-a",
    revision: 1,
    settingsVersion: "v",
    policyRevision: 1,
    schedule: null,
    override: null,
    availability: { open: true, source: "schedule", target: 2 },
    effectiveTarget: 2,
    nextTransition: { kind: "close", at: 1_000 },
    adminCeiling: 3,
    operatingMaximum: 3,
    effectiveOperatingMaximum: 3,
    scaling: null,
    effectiveScaling: null,
    changedBy: null,
    changedAt: null,
    history: [],
  };
  const at = (value: number) => `t${value}`;
  expect(describeAvailability(base, at)).toBe(
    "Open (schedule, 2 runners) until t1000",
  );
  expect(
    describeAvailability(
      {
        ...base,
        availability: { open: false, source: "override" },
        override: { kind: "stop", count: null, until: 500 },
      },
      at,
    ),
  ).toBe("Stopped (manual) until t500");
  // A schedule-driven state ignores an override's end, and the target shown is the clamped one.
  expect(
    describeAvailability(
      {
        ...base,
        override: { kind: "stop", count: null, until: 500 },
        effectiveTarget: 1,
      },
      at,
    ),
  ).toBe("Open (schedule, 1 runners) until t1000");
  expect(
    describeAvailability(
      {
        ...base,
        availability: { open: true, source: "always", target: null },
        effectiveTarget: null,
        nextTransition: null,
      },
      at,
    ),
  ).toBe("Open (no schedule)");
});

test("summarizes 24h job burstiness and gates daily savings extrapolation on >= 12h observed", () => {
  const width = 300_000; // 5 minutes
  const makeReport = (values: Array<number | null>): AnalyticsResponse => ({
    from: 0,
    to: values.length * width,
    width,
    current: [
      {
        id: "fleet",
        label: "Fleet",
        points: values.map((value, i) => ({
          at: i * width,
          value,
          samples: value === null ? 0 : 1,
        })),
      },
    ],
    previous: null,
    events: [],
    moreEvents: false,
    rateCardMissing: false,
  });

  // < 12h observed: 2 bursts separated by 3 idle buckets, then a missing gap, then 2 idle buckets.
  // No daily savings extrapolation until >= 12h of valid observations exist.
  const shortSummary = summarizePoolBurstiness(
    makeReport([1, 2, 0, 0, 0, 1, 0, null, 0, 0]),
    2,
    2,
  );
  expect(shortSummary).toEqual({
    measuredBuckets: 9,
    activeBuckets: 3,
    activePercent: 33,
    longestIdleGapMinutes: 15, // missing gap splits idle runs (3*5=15m vs 2*5=10m)
    burstCount: 2,
    peakBusy: 2,
    observedHours: 0.8,
    estimatedIdleHoursSavedPerDay: null,
    baselineRunners: 2,
  });

  // Boundary check: 143 measured 5m buckets (11h 55m) still suppresses extrapolation; 144 (12h) enables it.
  const almost12h = [1, 2, ...Array<number>(141).fill(0)];
  expect(
    summarizePoolBurstiness(makeReport(almost12h), 2, 2)
      ?.estimatedIdleHoursSavedPerDay,
  ).toBeNull();

  // 144 measured buckets (12h) with 2 bursts (2 buckets, 1 bucket), a missing gap, and 141 idle buckets.
  const twelveHourValues: Array<number | null> = [
    1,
    2,
    0,
    0,
    0,
    1,
    null,
    ...Array<number>(138).fill(0),
  ];
  const fullSummary = summarizePoolBurstiness(
    makeReport(twelveHourValues),
    2,
    2,
  );
  expect(fullSummary).toEqual({
    measuredBuckets: 144,
    activeBuckets: 3,
    activePercent: 2,
    longestIdleGapMinutes: 138 * 5,
    burstCount: 2,
    peakBusy: 2,
    observedHours: 12,
    // Idle buckets: 141 * 5m = 705m minus 1 post-burst cooldown (2m; burst #2 is followed by null gap) = 703m saved per runner in 720m
    // (703/60)*2 * (1440/720) = 46.866... -> 46.9h/day
    estimatedIdleHoursSavedPerDay: 46.9,
    baselineRunners: 2,
  });

  expect(summarizePoolBurstiness(makeReport([null, null]))).toBeNull();
  expect(summarizePoolBurstiness(makeReport([4 / 3, 0]))?.peakBusy).toBe(1.3);
  expect(formatDurationMinutes(0)).toBe("0 min");
  expect(formatDurationMinutes(45)).toBe("45 min");
  expect(formatDurationMinutes(120)).toBe("2 h");
  expect(formatDurationMinutes(135)).toBe("2 h 15 min");
});

test("quantifies maintenance impact across pools, busy/idle runners, and deduplicated running jobs", () => {
  const pools = [
    {
      id: "pool-a",
      runners: [
        { id: "r1", state: "ready" },
        { id: "r2", state: "ready" },
        { id: "r3", state: "draining" },
      ],
    },
    { id: "pool-b", runners: [{ id: "r4", state: "ready" }] },
    { id: "pool-empty", runners: [] },
  ];
  const rows = [
    // r1 has two containers reporting the same job ID -> should count as 1 busy runner & 1 job.
    {
      runner: { id: "r1", state: "ready" },
      state: "Busy",
      agent: { job: { id: "job-1", label: "build" } },
    },
    {
      runner: { id: "r1", state: "ready" },
      state: "Busy",
      agent: { job: { id: "job-1", label: "build" } },
    },
    // r2 is idle with null agent job (must NOT be classified as busy!).
    { runner: { id: "r2", state: "ready" }, state: "Idle", agent: null },
    // r3 is draining while finishing a job with unavailable details.
    { runner: { id: "r3", state: "draining" }, state: "Busy", agent: null },
    // r4 is paused.
    {
      runner: { id: "r4", state: "ready" },
      state: "Paused",
      agent: { job: null },
    },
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

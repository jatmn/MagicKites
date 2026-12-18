import { expect, test } from "bun:test";
import type { AnalyticsResponse } from "../../packages/metrics/analytics.ts";
import {
  analyticsJsonReport,
  computeTrendDelta,
  formatTrendDelta,
  isRunnerReportedMetric,
  mergeChartReports,
  mergeRunnerSizeSeries,
} from "./analytics-model.ts";
import { historyLines } from "./history-model.ts";
import {
  formatDurationPair,
  formatDurationSeconds,
  formatPercent,
  formatBucket,
} from "./format.ts";

test("keeps missing data as gaps and distinguishes measured zeros", () => {
  const lines = historyLines([
    { bucketStart: 0, average: 1, peak: 2 },
    { bucketStart: 10, average: null, peak: null },
    { bucketStart: 20, average: 2, peak: 4 },
    { bucketStart: 30, average: 0, peak: 0 },
  ]);
  expect(lines).toEqual({
    average: [
      [0, 1],
      [10, null],
      [20, 2],
      [30, 0],
    ],
    peak: [
      [0, 2],
      [10, null],
      [20, 4],
      [30, 0],
    ],
    measured: 3,
  });
  expect(historyLines([])).toEqual({ average: [], peak: [], measured: 0 });
});

test("labels bucket sizes", () => {
  expect(formatBucket(10_000)).toBe("10 s");
  expect(formatBucket(300_000)).toBe("5 min");
  expect(formatBucket(7_200_000)).toBe("2 h");
  expect(formatBucket(86_400_000)).toBe("1 d");
});

test("computes period-over-period trend deltas with polarity and formats them", () => {
  const fasterQueue = computeTrendDelta(15, 20, "lower-is-better")!;
  expect(fasterQueue).toMatchObject({
    direction: "down",
    sentiment: "good",
    absolute: -5,
    percent: -25,
  });
  expect(formatTrendDelta(fasterQueue, "s")).toBe("-25%");

  const higherSuccess = computeTrendDelta(99, 90, "higher-is-better")!;
  expect(higherSuccess).toMatchObject({
    direction: "up",
    sentiment: "good",
    absolute: 9,
    percent: 10,
  });
  expect(formatTrendDelta(higherSuccess)).toBe("+10%");

  const newOoms = computeTrendDelta(3, 0, "lower-is-better")!;
  expect(newOoms).toMatchObject({
    direction: "up",
    sentiment: "bad",
    absolute: 3,
    percent: null,
  });
  expect(formatTrendDelta(newOoms)).toBe("+3");

  expect(computeTrendDelta(10, 10, "higher-is-better")).toMatchObject({
    direction: "flat",
    sentiment: "neutral",
    percent: 0,
  });
  expect(computeTrendDelta(null, 10, "lower-is-better")).toBeNull();
});

test("formats executive durations and percentages cleanly", () => {
  expect(formatDurationSeconds(null)).toBe("—");
  expect(formatDurationSeconds(0)).toBe("0 s");
  expect(formatDurationSeconds(12.44)).toBe("12.4 s");
  expect(formatDurationSeconds(135)).toBe("2 min 15 s");
  expect(formatDurationSeconds(3660)).toBe("1 h 1 min");
  expect(formatDurationPair(null, null)).toBeNull();
  expect(formatDurationPair(12.44, 135)).toBe("12.4 s / 2 min 15 s");
  expect(formatDurationPair(12.44, null)).toBe("12.4 s / —");
  expect(formatPercent(98.76)).toBe("98.8%");
  expect(formatPercent(undefined)).toBe("—");
});

test("deduplicates overlapping live cpuPeak/ramPeak lines while keeping both for stored data", () => {
  const makeReport = (
    source: "live" | "stored",
    val: number,
  ): AnalyticsResponse => ({
    from: 0,
    to: 60_000,
    width: 10_000,
    source,
    current: [
      {
        id: "*",
        label: "Visible fleet",
        points: [{ at: 0, to: 10_000, value: val, samples: 1 }],
      },
    ],
    previous: null,
    events: [],
    moreEvents: false,
    rateCardMissing: false,
  });
  const liveMerged = mergeChartReports(
    ["cpuCores", "cpuPeak"],
    {
      cpuCores: makeReport("live", 1.5),
      cpuPeak: makeReport("live", 1.5),
    },
    [],
  );
  expect(liveMerged!.current).toHaveLength(1);
  expect(liveMerged!.current[0]!.label).toBe("Visible fleet");

  const storedMerged = mergeChartReports(
    ["cpuCores", "cpuPeak"],
    {
      cpuCores: makeReport("stored", 1.5),
      cpuPeak: makeReport("stored", 3.2),
    },
    [],
  );
  expect(storedMerged!.current).toHaveLength(2);
  expect(storedMerged!.current.map(({ label }) => label)).toEqual([
    "CPU average · Visible fleet",
    "CPU peak · Visible fleet",
  ]);
});

test("exports structured JSON report preserving runnerReported metadata", () => {
  expect(isRunnerReportedMetric("oomKills")).toBe(true);
  expect(isRunnerReportedMetric("cpuCores")).toBe(false);
  const report: AnalyticsResponse = {
    from: 1000,
    to: 2000,
    width: 1000,
    source: "stored",
    current: [
      {
        id: "a",
        label: "a",
        points: [{ at: 1000, to: 2000, value: 2, samples: 1 }],
      },
    ],
    previous: null,
    events: [],
    moreEvents: false,
    rateCardMissing: false,
  };
  const parsed = JSON.parse(
    analyticsJsonReport({
      exportedAt: "2026-01-01T00:00:00.000Z",
      view: "jobHealth",
      group: "pool",
      range: "24h",
      filters: { pool: "a" },
      events: [],
      reports: { oomKills: report, cpuCores: report },
    }),
  );
  expect(parsed.exportedAt).toBe("2026-01-01T00:00:00.000Z");
  expect(parsed.reports.oomKills).toMatchObject({
    label: "Jobs stopped for running out of memory",
    unit: "jobs",
    runnerReported: true,
  });
  expect(parsed.reports.cpuCores).toMatchObject({
    label: "CPU average",
    unit: "cores",
    runnerReported: false,
  });
});

const point = (at: number, value: number | null) => ({
  at,
  to: at + 300_000,
  value,
  samples: value === null ? 0 : 1,
});

test("runner-count series for one size spec merge under its canonical key and label", () => {
  const report: AnalyticsResponse = {
    from: 0,
    to: 900_000,
    width: 300_000,
    source: "stored",
    current: [
      {
        id: "Custom · 1 vCPU / 1 GiB",
        label: "Custom · 1 vCPU / 1 GiB",
        points: [point(0, 1), point(300_000, 1), point(600_000, null)],
      },
      {
        id: "Custom · 1 core / 1 GB",
        label: "Custom · 1 core / 1 GB",
        points: [point(0, null), point(300_000, 1), point(600_000, 2)],
      },
      {
        id: "Standard · 2 cores / 8 GB",
        label: "Standard · 2 cores / 8 GB",
        points: [point(0, 2)],
      },
    ],
    previous: {
      from: -900_000,
      to: 0,
      series: [
        {
          id: "Custom · 1 vCPU / 1 GiB",
          label: "Custom · 1 vCPU / 1 GiB",
          points: [point(-900_000, 1)],
        },
        {
          id: "Custom · 1 core / 1 GB",
          label: "Custom · 1 core / 1 GB",
          points: [point(-900_000, 3)],
        },
      ],
    },
    events: [],
    moreEvents: false,
    rateCardMissing: false,
  };
  const merged = mergeRunnerSizeSeries(report);
  expect(
    merged.current.map(({ id, label, points }) => ({
      id,
      label,
      values: points.map(({ value }) => value),
    })),
  ).toEqual([
    {
      id: "1000m/1024Mi",
      label: "Custom · 1 core / 1 GB",
      values: [1, 2, 2],
    },
    {
      id: "2000m/8192Mi",
      label: "Standard · 2 cores / 8 GB",
      values: [2],
    },
  ]);
  expect(merged.current[0]?.points.map(({ samples }) => samples)).toEqual([
    1, 2, 1,
  ]);
  expect(merged.previous?.series.map(({ points }) => points[0]?.value)).toEqual(
    [4],
  );
  // The input report is left untouched.
  expect(report.current).toHaveLength(3);
  expect(report.current[0]?.points[1]?.value).toBe(1);
});

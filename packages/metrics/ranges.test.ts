import { expect, test } from "bun:test";
import {
  MAX_SERIES_POINTS,
  MINUTE_MS,
  planMetricsReads,
  selectMetricsRange,
  type MetricsRangeRequest,
  type MetricsTier,
} from "./ranges";

const now = Date.parse("2026-11-28T20:40:31.142Z");
const rolling: Array<
  [
    Extract<MetricsRangeRequest, { liveAvailable?: boolean }>["preset"],
    number,
    number,
    MetricsTier,
  ]
> = [
  ["1m", 1, 1, "minute"],
  ["5m", 5, 1, "minute"],
  ["10m", 10, 1, "minute"],
  ["30m", 30, 1, "minute"],
  ["1h", 60, 1, "minute"],
  ["5h", 300, 1, "minute"],
  ["8h", 480, 1, "minute"],
  ["12h", 720, 1, "minute"],
  ["24h", 1_440, 5, "five-minute"],
  ["3d", 4_320, 30, "five-minute"],
  ["5d", 7_200, 30, "five-minute"],
  ["7d", 10_080, 30, "five-minute"],
  ["30d", 43_200, 120, "hourly"],
  ["90d", 129_600, 360, "hourly"],
  ["1y", 525_600, 1440, "daily"],
];

for (const [preset, durationMinutes, bucketMinutes, tier] of rolling) {
  test("selects the documented rolling bucket for " + preset, () => {
    const range = selectMetricsRange({ preset, now });
    const firstBucket =
      Math.floor(range.from / range.bucketMilliseconds) *
      range.bucketMilliseconds;
    expect(range.readTier).toBe(tier);
    expect(range.bucketMilliseconds).toBe(bucketMinutes * MINUTE_MS);
    expect(range.to - range.from).toBe(durationMinutes * MINUTE_MS);
    expect(
      Math.ceil((range.to - firstBucket) / range.bucketMilliseconds),
    ).toBeLessThanOrEqual(MAX_SERIES_POINTS);
    expect(range.to).toBeLessThanOrEqual(now);
  });
}

test("selects 10-second live observations for the short rolling presets", () => {
  for (const preset of ["1m", "5m"] as const) {
    expect(
      selectMetricsRange({ preset, now, liveAvailable: true }),
    ).toMatchObject({
      bucketMilliseconds: 10_000,
      readTier: "live",
      to: Date.parse("2026-11-28T20:40:30Z"),
    });
  }
  const alignedNow = Date.parse("2026-11-28T20:40:30Z");
  const live = selectMetricsRange({
    preset: "10m",
    now: alignedNow,
    liveAvailable: true,
  });
  expect(live).toMatchObject({
    from: alignedNow - 10 * MINUTE_MS,
    to: alignedNow,
    readTier: "live",
  });
  expect(planMetricsReads(live, alignedNow)).toEqual([
    { from: alignedNow - 10 * MINUTE_MS, to: alignedNow, readTier: "live" },
  ]);
  const fallback = selectMetricsRange({
    preset: "10m",
    now,
    liveAvailable: true,
  });
  expect(fallback.readTier).toBe("minute");
  expect(fallback.to - fallback.from).toBe(10 * MINUTE_MS);
  expect(
    selectMetricsRange({ preset: "30m", now, liveAvailable: true }).readTier,
  ).toBe("minute");
});

test("uses named local calendar boundaries across daylight-saving transitions", () => {
  const timeZone = "America/Los_Angeles";
  const localNoonOnFallBack = Date.parse("2026-11-01T20:00:00Z");
  expect(
    selectMetricsRange({ preset: "today", timeZone, now: localNoonOnFallBack }),
  ).toMatchObject({
    from: Date.parse("2026-11-01T07:00:00Z"),
    to: localNoonOnFallBack,
    bucketMilliseconds: 5 * MINUTE_MS,
    readTier: "five-minute",
  });
  expect(
    selectMetricsRange({
      preset: "this-week",
      timeZone,
      now: localNoonOnFallBack,
    }),
  ).toMatchObject({
    from: Date.parse("2026-10-26T07:00:00Z"),
    bucketMilliseconds: 30 * MINUTE_MS,
    readTier: "five-minute",
  });
  expect(
    selectMetricsRange({ preset: "this-month", timeZone, now }),
  ).toMatchObject({
    from: Date.parse("2026-11-01T07:00:00Z"),
    bucketMilliseconds: 120 * MINUTE_MS,
    readTier: "hourly",
  });
  expect(
    selectMetricsRange({ preset: "this-year", timeZone, now }),
  ).toMatchObject({
    from: Date.parse("2026-01-01T08:00:00Z"),
    bucketMilliseconds: 1440 * MINUTE_MS,
    readTier: "daily",
  });
  expect(
    selectMetricsRange({
      preset: "today",
      timeZone: "America/Santiago",
      now: Date.parse("2026-09-06T13:00:00Z"),
    }).from,
  ).toBe(Date.parse("2026-09-06T04:00:00Z"));
  expect(() =>
    selectMetricsRange({ preset: "today", timeZone: "+06:00", now }),
  ).toThrow("named time zone");
});

test("keeps custom windows bounded and chooses read tiers by age as well as duration", () => {
  const day = 1440 * MINUTE_MS;
  expect(
    selectMetricsRange({ from: now - 20 * MINUTE_MS, to: now, now }),
  ).toMatchObject({
    bucketMilliseconds: MINUTE_MS,
    readTier: "minute",
  });
  expect(
    selectMetricsRange({
      from: now - 3 * day,
      to: now - 3 * day + 20 * MINUTE_MS,
      now,
    }),
  ).toMatchObject({
    bucketMilliseconds: 5 * MINUTE_MS,
    readTier: "five-minute",
  });
  expect(
    selectMetricsRange({ from: now - 60 * day, to: now - 59 * day, now }),
  ).toMatchObject({
    bucketMilliseconds: 120 * MINUTE_MS,
    readTier: "hourly",
  });
  expect(
    selectMetricsRange({ from: now - 4 * 365 * day, to: now, now }),
  ).toMatchObject({
    bucketMilliseconds: 7 * day,
    readTier: "daily",
  });
  expect(() =>
    selectMetricsRange({ from: now - 6 * 365 * day, to: now, now }),
  ).toThrow("retention");
  expect(() => selectMetricsRange({ from: now, to: now + 1, now })).toThrow(
    "invalid custom",
  );
});

test("reads a local year boundary from whole, finer UTC rows and exposes the sub-minute gap", () => {
  const now = Date.parse("2026-01-03T12:07:30Z");
  const range = selectMetricsRange({
    preset: "this-year",
    timeZone: "America/Los_Angeles",
    now,
  });
  const midnightUtc = Date.parse("2026-01-02T00:00:00Z");
  const nextMidnightUtc = Date.parse("2026-01-03T00:00:00Z");
  const noonUtc = Date.parse("2026-01-03T12:00:00Z");
  expect(planMetricsReads(range, now)).toEqual([
    {
      from: Date.parse("2026-01-01T08:00:00Z"),
      to: midnightUtc,
      readTier: "hourly",
    },
    { from: midnightUtc, to: nextMidnightUtc, readTier: "daily" },
    { from: nextMidnightUtc, to: noonUtc, readTier: "hourly" },
    { from: noonUtc, to: noonUtc + 5 * MINUTE_MS, readTier: "five-minute" },
    {
      from: noonUtc + 5 * MINUTE_MS,
      to: noonUtc + 7 * MINUTE_MS,
      readTier: "minute",
    },
    { from: noonUtc + 7 * MINUTE_MS, to: now, readTier: null },
  ]);
});

test("exposes a custom boundary gap when finer rows have expired", () => {
  const from = Date.parse("2025-01-01T08:00:00Z");
  const firstDailyRow = Date.parse("2025-01-02T00:00:00Z");
  const to = Date.parse("2025-01-03T00:00:00Z");
  const range = selectMetricsRange({ from, to, now });
  expect(planMetricsReads(range, now)).toEqual([
    { from, to: firstDailyRow, readTier: null },
    { from: firstDailyRow, to, readTier: "daily" },
  ]);
});

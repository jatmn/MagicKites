import { expect, test } from "bun:test";
import { MAX_SERIES_POINTS, MINUTE_MS, selectMetricsRange, type MetricsRangeRequest, type MetricsTier } from "./ranges";

const now = Date.parse("2026-11-28T20:40:31.142Z");
const rolling: Array<[Extract<MetricsRangeRequest, { liveAvailable?: boolean }>["preset"], number, MetricsTier]> = [
  ["1m", 1, "minute"],
  ["5m", 1, "minute"],
  ["10m", 1, "minute"],
  ["30m", 1, "minute"],
  ["1h", 1, "minute"],
  ["5h", 1, "minute"],
  ["8h", 1, "minute"],
  ["12h", 1, "minute"],
  ["24h", 5, "five-minute"],
  ["3d", 30, "five-minute"],
  ["5d", 30, "five-minute"],
  ["7d", 30, "five-minute"],
  ["30d", 120, "hourly"],
  ["90d", 360, "hourly"],
  ["1y", 1440, "daily"],
];

for (const [preset, minutes, tier] of rolling) {
  test("selects the documented rolling bucket for " + preset, () => {
    const range = selectMetricsRange({ preset, now });
    const firstBucket = Math.floor(range.from / range.bucketMilliseconds) * range.bucketMilliseconds;
    expect(range.readTier).toBe(tier);
    expect(range.bucketMilliseconds).toBe(minutes * MINUTE_MS);
    expect(Math.ceil((range.to - firstBucket) / range.bucketMilliseconds)).toBeLessThanOrEqual(MAX_SERIES_POINTS);
    expect(range.to).toBeLessThanOrEqual(now);
  });
}

test("selects 10-second live observations for the short rolling presets", () => {
  for (const preset of ["1m", "5m", "10m"] as const) {
    expect(selectMetricsRange({ preset, now, liveAvailable: true })).toMatchObject({
      bucketMilliseconds: 10_000,
      readTier: "live",
      to: Date.parse("2026-11-28T20:40:30Z"),
    });
  }
  expect(selectMetricsRange({ preset: "30m", now, liveAvailable: true }).readTier).toBe("minute");
});

test("uses named local calendar boundaries across daylight-saving transitions", () => {
  const timeZone = "America/Los_Angeles";
  const localNoonOnFallBack = Date.parse("2026-11-01T20:00:00Z");
  expect(selectMetricsRange({ preset: "today", timeZone, now: localNoonOnFallBack })).toMatchObject({
    from: Date.parse("2026-11-01T07:00:00Z"),
    to: localNoonOnFallBack,
    bucketMilliseconds: 5 * MINUTE_MS,
    readTier: "five-minute",
  });
  expect(selectMetricsRange({ preset: "this-week", timeZone, now: localNoonOnFallBack })).toMatchObject({
    from: Date.parse("2026-10-26T07:00:00Z"),
    bucketMilliseconds: 30 * MINUTE_MS,
    readTier: "five-minute",
  });
  expect(selectMetricsRange({ preset: "this-month", timeZone, now })).toMatchObject({
    from: Date.parse("2026-11-01T07:00:00Z"),
    bucketMilliseconds: 120 * MINUTE_MS,
    readTier: "hourly",
  });
  expect(selectMetricsRange({ preset: "this-year", timeZone, now })).toMatchObject({
    from: Date.parse("2026-01-01T08:00:00Z"),
    bucketMilliseconds: 1440 * MINUTE_MS,
    readTier: "daily",
  });
  expect(selectMetricsRange({
    preset: "today",
    timeZone: "America/Santiago",
    now: Date.parse("2026-09-06T13:00:00Z"),
  }).from).toBe(Date.parse("2026-09-06T04:00:00Z"));
  expect(() => selectMetricsRange({ preset: "today", timeZone: "+06:00", now })).toThrow("named time zone");
});

test("keeps custom windows bounded and chooses read tiers by age as well as duration", () => {
  const day = 1440 * MINUTE_MS;
  expect(selectMetricsRange({ from: now - 20 * MINUTE_MS, to: now, now })).toMatchObject({
    bucketMilliseconds: MINUTE_MS,
    readTier: "minute",
  });
  expect(selectMetricsRange({ from: now - 3 * day, to: now - 3 * day + 20 * MINUTE_MS, now })).toMatchObject({
    bucketMilliseconds: 5 * MINUTE_MS,
    readTier: "five-minute",
  });
  expect(selectMetricsRange({ from: now - 60 * day, to: now - 59 * day, now })).toMatchObject({
    bucketMilliseconds: 120 * MINUTE_MS,
    readTier: "hourly",
  });
  expect(selectMetricsRange({ from: now - 4 * 365 * day, to: now, now })).toMatchObject({
    bucketMilliseconds: 7 * day,
    readTier: "daily",
  });
  expect(() => selectMetricsRange({ from: now - 6 * 365 * day, to: now, now })).toThrow("retention");
  expect(() => selectMetricsRange({ from: now, to: now + 1, now })).toThrow("invalid custom");
});

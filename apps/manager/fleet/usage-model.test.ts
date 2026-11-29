import { expect, test } from "bun:test";
import { coveragePercent, describeForecast, formatMicrodollars, parseDollars, recentMonths } from "../../web/usage-model.ts";

test("formats microdollars and parses typed dollar prices exactly", () => {
  expect(formatMicrodollars(52_000)).toBe("$0.052");
  expect(formatMicrodollars(12_345_678)).toBe("$12.35");
  expect(parseDollars("0.02")).toBe(20_000);
  expect(parseDollars("$1.5")).toBe(1_500_000);
  expect(parseDollars("0.0000005")).toBeNull();
  expect(parseDollars("-1")).toBeNull();
  expect(parseDollars("")).toBeNull();
});

test("describes coverage and the forecast or why there is none", () => {
  expect(coveragePercent({ expectedPodMinutes: 0, completePodMinutes: 0 })).toBeNull();
  expect(coveragePercent({ expectedPodMinutes: 200, completePodMinutes: 199 })).toBe(99);
  expect(describeForecast({ forecast: { monthEndMicrodollars: 3_000_000, lookbackDays: 1 }, forecastUnavailable: null }))
    .toBe("$3.00 by month end, if the last 1 complete day continue");
  expect(describeForecast({ forecast: null, forecastUnavailable: "too-early" })).toContain("full day");
});

test("offers the current and previous twelve UTC months", () => {
  const months = recentMonths(Date.UTC(2027, 0, 15));
  expect(months).toHaveLength(13);
  expect([months[0], months[1], months[12]]).toEqual(["2027-01", "2026-12", "2026-01"]);
});

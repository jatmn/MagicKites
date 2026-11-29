import { expect, test } from "bun:test";
import { coveragePercent, describeForecast, formatMicrodollars, parseDollars, recentMonths } from "../../web/usage-model.ts";

test("formats microdollars and parses typed dollar prices exactly", () => {
  expect(formatMicrodollars(52_000)).toBe("$0.052");
  expect(formatMicrodollars(12_345_678)).toBe("$12.35");
  expect(parseDollars("0.02")).toBe(20_000);
  expect(parseDollars("$1.5")).toBe(1_500_000);
  expect(parseDollars("0.0000005")).toBeNull();
  expect(parseDollars("15000")).toBe(15_000_000_000);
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

test("describes a budget's standing, hold or why new runners wait", async () => {
  const { describeBudgetStanding } = await import("../../web/usage-model.ts");
  const base = {
    scope: { kind: "fleet" as const }, holdGeneration: 0, warning: false, exhausted: false, headroomMicrodollars: 400_000,
    effectiveAllowanceMicrodollars: 50_000,
    policy: { revision: 1, mode: "block" as const, limitMicrodollars: 1_000_000, reserveMicrodollars: 0, warningMicrodollars: null, runnerAllowanceMicrodollars: 0 },
    hold: null, usage: { spendMicrodollars: 600_000, coveredThroughMs: 0, complete: true, source: "validated-estimate" },
    usageStatus: "fresh" as const,
  };
  expect(describeBudgetStanding(base)).toBe("Spent $0.60 of $1.00 · $0.40 left for new runners.");
  expect(describeBudgetStanding({ ...base, usageStatus: "unverified" })).toContain("New runners wait: the estimate isn't verified");
  expect(describeBudgetStanding({ ...base, hold: { mode: "shutdown", latchedAtMs: Date.UTC(2027, 0, 2, 3, 4), reason: "exhausted", spendMicrodollars: 1 } }))
    .toBe("Shutdown hold since 2027-01-02 03:04 UTC: draining runners to zero. Spent $0.60 of $1.00.");
  expect(describeBudgetStanding({ ...base, policy: { ...base.policy, limitMicrodollars: null } })).toBe("No limit set.");
  // A latched hold stays in force after its limit is removed.
  expect(describeBudgetStanding({ ...base, policy: { ...base.policy, limitMicrodollars: null },
    hold: { mode: "block", latchedAtMs: Date.UTC(2027, 0, 2, 3, 4), reason: "exhausted", spendMicrodollars: 1 } })).toContain("Hold since 2027-01-02 03:04 UTC");
  expect(describeBudgetStanding({ ...base, effectiveAllowanceMicrodollars: 0 })).toContain("No per-runner reservation is set");
});

import { expect, test } from "bun:test";
import {
  formatMicrodollars,
  formatMicrodollarsPrecise,
} from "../../web/format.ts";
import { csvCell as sharedCsvCell } from "../../web/analytics-model.ts";
import {
  buildUsageCsv,
  buildUsageJson,
  computeBudgetRunway,
  coveragePercent,
  csvCell,
  dailyBurnRate,
  describeBudgetStanding,
  describeForecast,
  detectSpendAnomaly,
  parseDollars,
  recentMonths,
  regionalEgressForCode,
} from "../../web/usage-model.ts";

const hour = 3_600_000;
const day = 86_400_000;
const start = Date.UTC(2026, 10, 1);
const end = Date.UTC(2026, 11, 1);

const spendDay = (offset: number, total: number) => ({
  dayStart: start + offset * day,
  cost: { total },
});

test("formats microdollars and parses typed dollar prices exactly", () => {
  expect(formatMicrodollars(52_000)).toBe("$0.05");
  expect(formatMicrodollarsPrecise(52_000)).toBe("$0.052");
  expect(formatMicrodollars(12_345_678)).toBe("$12.35");
  expect(parseDollars("0.02")).toBe(20_000);
  expect(parseDollars("$1.5")).toBe(1_500_000);
  expect(parseDollars("0.0000005")).toBeNull();
  expect(parseDollars("15000")).toBe(15_000_000_000);
  expect(parseDollars("-1")).toBeNull();
  expect(parseDollars("")).toBeNull();
});

test("describes coverage and the forecast or why there is none", () => {
  expect(
    coveragePercent({ expectedPodMinutes: 0, completePodMinutes: 0 }),
  ).toBeNull();
  expect(
    coveragePercent({ expectedPodMinutes: 200, completePodMinutes: 199 }),
  ).toBe(99);
  expect(
    describeForecast({
      forecast: { monthEndMicrodollars: 3_000_000, lookbackDays: 1 },
      forecastUnavailable: null,
    }),
  ).toBe("$3.00 by month end, if the last 1 complete day continue");
  expect(
    describeForecast({ forecast: null, forecastUnavailable: "too-early" }),
  ).toContain("full day");
});

test("offers the current and previous twelve UTC months", () => {
  const months = recentMonths(Date.UTC(2027, 0, 15));
  expect(months).toHaveLength(13);
  expect([months[0], months[1], months[12]]).toEqual([
    "2027-01",
    "2026-12",
    "2026-01",
  ]);
});

test("describes a budget's standing, hold or why new runners wait", () => {
  const base = {
    scope: { kind: "fleet" as const },
    holdGeneration: 0,
    warning: false,
    exhausted: false,
    headroomMicrodollars: 400_000,
    effectiveAllowanceMicrodollars: 50_000,
    policy: {
      revision: 1,
      mode: "block" as const,
      limitMicrodollars: 1_000_000,
      reserveMicrodollars: 0,
      warningMicrodollars: null,
      runnerAllowanceMicrodollars: 0,
    },
    hold: null,
    usage: {
      spendMicrodollars: 600_000,
      coveredThroughMs: 0,
      complete: true,
      source: "validated-estimate",
    },
    usageStatus: "fresh" as const,
  };
  const hold = {
    latchedAtMs: Date.UTC(2027, 0, 2, 3, 4),
    reason: "exhausted" as const,
    spendMicrodollars: 1,
  };
  const unlimited = {
    ...base,
    policy: { ...base.policy, limitMicrodollars: null },
  };
  expect(describeBudgetStanding(base)).toBe(
    "Spent $0.60 of $1.00 · $0.40 left for new runners.",
  );
  expect(
    describeBudgetStanding({ ...base, usageStatus: "unverified" }),
  ).toContain(
    "New runners wait: the estimate hasn't been checked against Bunny's bill yet",
  );
  expect(
    describeBudgetStanding({ ...base, hold: { mode: "shutdown", ...hold } }),
  ).toBe(
    "Spending stopped since 2027-01-02 03:04 UTC: runners shutting down. Spent $0.60 of $1.00.",
  );
  expect(describeBudgetStanding(unlimited)).toBe("No limit set.");
  // A spending stop stays in force after its limit is removed.
  expect(
    describeBudgetStanding({ ...unlimited, hold: { mode: "block", ...hold } }),
  ).toContain("Spending stopped since 2027-01-02 03:04 UTC");
  expect(
    describeBudgetStanding({ ...base, effectiveAllowanceMicrodollars: 0 }),
  ).toContain("Nothing is set aside per new runner");

  // A spending stop from a previous UTC month explicitly tells the operator so it can be reviewed and lifted.
  const priorMonthHold = {
    ...base,
    hold: {
      mode: "block" as const,
      latchedAtMs: Date.UTC(2026, 11, 28, 14, 30),
      periodStartMs: Date.UTC(2026, 11, 1),
      reason: "exhausted" as const,
      spendMicrodollars: 1_000_000,
    },
  };
  const currentPeriodStart = Date.UTC(2027, 0, 1);
  expect(describeBudgetStanding(priorMonthHold, currentPeriodStart)).toContain(
    "Spending stopped in a previous UTC month (2026-12, 2026-12-28 14:30 UTC)",
  );
  expect(describeBudgetStanding(priorMonthHold, currentPeriodStart)).toContain(
    "reviewed and lifted",
  );
  // Same-month stop keeps the current-month phrasing.
  expect(
    describeBudgetStanding(
      {
        ...priorMonthHold,
        hold: { ...priorMonthHold.hold, periodStartMs: currentPeriodStart },
      },
      currentPeriodStart,
    ),
  ).toContain("Spending stopped since 2026-12-28 14:30 UTC");
});

test.each([
  ["DE", { zone: "Europe and North America", microdollarsPerGb: 10_000 }],
  ["SG", { zone: "Asia and Oceania", microdollarsPerGb: 30_000 }],
  ["BR", { zone: "South America", microdollarsPerGb: 45_000 }],
  ["ZA", { zone: "Middle East and Africa", microdollarsPerGb: 60_000 }],
  ["XX", null],
] as const)("maps the egress price of region %s", (code, expected) => {
  expect(regionalEgressForCode(code)).toEqual(expected);
});

test("computes runway, detects anomalies, and exports CSV/JSON", () => {
  const days = [
    ...Array.from({ length: 7 }, (_, i) => ({
      dayStart: start + i * day,
      runnerHours: 1,
      coreHours: 1,
      ramGbHours: 1,
      egressGb: 0.5,
      cost: { cpu: 800_000, ram: 100_000, egress: 100_000, total: 1_000_000 },
    })),
    {
      dayStart: start + 7 * day,
      runnerHours: 3,
      coreHours: 3,
      ramGbHours: 3,
      egressGb: 1,
      cost: { cpu: 2_000_000, ram: 300_000, egress: 100_000, total: 2_400_000 },
    },
  ];
  const through = start + 8 * day;
  expect(dailyBurnRate({ forecast: null, days, through })).toBe(1_200_000);
  expect(detectSpendAnomaly(days, through)).toMatchObject({
    multiplier: 2.4,
    deltaMicrodollars: 1_400_000,
  });
  expect(
    computeBudgetRunway({
      limitMicrodollars: 20_000_000,
      spendMicrodollars: 9_400_000,
      dailyAverageMicrodollars: 1_200_000,
      nowMs: through,
      periodEndMs: end,
    }),
  ).toMatchObject({
    status: "projected-overrun",
    projectedOverrunMicrodollars: 15_800_000,
  });

  const totals = {
    runnerHours: 10,
    coreHours: 10,
    ramGbHours: 10,
    egressGb: 4.5,
    cost: {
      cpu: 7_600_000,
      ram: 1_000_000,
      egress: 800_000,
      total: 9_400_000,
    },
  };
  const report = {
    period: { start, end, current: true },
    estimate: {
      through,
      totals,
      pools: [{ poolId: "pool-a", ...totals }],
      regions: [{ region: "DE", ...totals }],
      days,
      forecast: {
        monthEndMicrodollars: 35_800_000,
        lookbackDays: 7,
        dailyAverageMicrodollars: 1_200_000,
      },
    },
  };
  const csv = buildUsageCsv(report);
  expect(csv).toContain(
    "Section,Scope,Size,Runner hours,Jobs,CPU hours,Memory GB-hours,Data sent out (GB),CPU (USD),Memory (USD),Data sent out (USD),Total (USD)",
  );
  expect(csv).toContain("pool,pool-a,,10.0000,0");
  expect(csv).toContain("region,DE,,10.0000,0");
  expect(csv).toContain("day,2026-11-08,,3.0000,0");
  const json = JSON.parse(buildUsageJson(report)) as {
    anomaly: { multiplier: number } | null;
    dailyBurnRateMicrodollars: number;
    regions: unknown[];
    sizes: unknown[];
  };
  expect(json.dailyBurnRateMicrodollars).toBe(1_200_000);
  expect(json.anomaly?.multiplier).toBe(2.4);
  expect(json.regions).toHaveLength(1);
  expect(json.sizes).toEqual([]);
});

test("dailyBurnRate prefers the forecast and falls back to complete priced days", () => {
  // Forecast daily average takes precedence when present.
  expect(
    dailyBurnRate({
      forecast: { dailyAverageMicrodollars: 1_250_000 },
      days: [spendDay(0, 5_000_000)],
      through: start + 2 * day,
    }),
  ).toBe(1_250_000);

  // Fallback averages up to 7 trailing complete priced UTC days, ignoring unpriced-only and in-progress days.
  const days = [
    ...Array.from({ length: 9 }, (_, i) => spendDay(i, (i + 1) * 1_000_000)),
    { ...spendDay(9, 0), pricedMinutes: { any: 0 }, unpricedPodMinutes: 60 },
    spendDay(10, 99_000_000),
  ];
  expect(
    dailyBurnRate({
      forecast: null,
      days,
      through: start + 10 * day + 12 * hour,
    }),
  ).toBe(6_000_000);
  expect(
    dailyBurnRate({
      forecast: null,
      days: [spendDay(0, 1_000_000)],
      through: start + 12 * hour,
    }),
  ).toBeNull();
});

/** The runway on the eleventh day of the month. */
const runway = (
  limitMicrodollars: number | null,
  spendMicrodollars: number,
  dailyAverageMicrodollars: number | null,
) =>
  computeBudgetRunway({
    limitMicrodollars,
    spendMicrodollars,
    dailyAverageMicrodollars,
    nowMs: start + 10 * day,
    periodEndMs: end,
  });

test.each([
  [
    "a steady burn within the limit",
    100_000_000,
    20_000_000,
    2_000_000,
    {
      dailyBurnRateMicrodollars: 2_000_000,
      projectedMonthEndMicrodollars: 60_000_000,
      projectedOverrunMicrodollars: 0,
      daysRemainingInPeriod: 20,
      daysUntilExhaustion: 40,
      status: "on-track",
    },
  ],
  [
    "a burn that passes the limit this month",
    100_000_000,
    50_000_000,
    5_000_000,
    {
      dailyBurnRateMicrodollars: 5_000_000,
      projectedMonthEndMicrodollars: 150_000_000,
      projectedOverrunMicrodollars: 50_000_000,
      daysRemainingInPeriod: 20,
      daysUntilExhaustion: 10,
      status: "projected-overrun",
    },
  ],
  [
    "no burn",
    100_000_000,
    10_000_000,
    0,
    expect.objectContaining({ status: "on-track", daysUntilExhaustion: null }),
  ],
  [
    "a limit already passed",
    100_000_000,
    105_000_000,
    5_000_000,
    expect.objectContaining({
      status: "exceeded",
      daysUntilExhaustion: 0,
      projectedOverrunMicrodollars: 105_000_000,
    }),
  ],
  [
    "no limit",
    null,
    10_000_000,
    1_000_000,
    expect.objectContaining({ status: "insufficient-data" }),
  ],
  [
    "no burn rate",
    100_000_000,
    10_000_000,
    null,
    expect.objectContaining({ status: "insufficient-data" }),
  ],
])("computeBudgetRunway reports %s", (_, limit, spend, average, expected) => {
  expect(runway(limit, spend, average)).toEqual(expected);
});

test("detectSpendAnomaly needs 2x the baseline and $0.50 more, on a complete day", () => {
  const baseline = Array.from({ length: 7 }, (_, i) => spendDay(i, 1_000_000));
  expect(
    detectSpendAnomaly(
      [...baseline, spendDay(7, 2_400_000), spendDay(8, 500_000)],
      start + 8 * day + 4 * hour,
    ),
  ).toEqual({
    dayStart: start + 7 * day,
    spendMicrodollars: 2_400_000,
    baselineAverageMicrodollars: 1_000_000,
    baselineDays: 7,
    deltaMicrodollars: 1_400_000,
    multiplier: 2.4,
  });
  expect(
    detectSpendAnomaly([...baseline, spendDay(7, 1_990_000)], start + 8 * day),
  ).toBeNull();
  // Micro-spend noise below $0.50 floor does not trigger.
  expect(
    detectSpendAnomaly(
      [spendDay(0, 100_000), spendDay(1, 400_000)],
      start + 2 * day,
    ),
  ).toBeNull();
  // Exact 2x + $0.50 threshold triggers.
  expect(
    detectSpendAnomaly(
      [spendDay(0, 500_000), spendDay(1, 1_000_000)],
      start + 2 * day,
    ),
  ).toMatchObject({ multiplier: 2, deltaMicrodollars: 500_000 });
});

test("neutralizes CSV formula prefixes (including leading whitespace) while preserving negative numbers", () => {
  expect(csvCell).toBe(sharedCsvCell);
  expect(csvCell(null)).toBe("");
  expect(csvCell(undefined)).toBe("");
  expect(csvCell("=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0");
  expect(csvCell("  =1+1")).toBe("'  =1+1");
  expect(csvCell(" +SUM(A1:A2)")).toBe("' +SUM(A1:A2)");
  expect(csvCell(" -foo")).toBe("' -foo");
  expect(csvCell("+SUM(A1:A2)")).toBe("'+SUM(A1:A2)");
  expect(csvCell('@HYPERLINK("https://evil.test")')).toBe(
    '"\'@HYPERLINK(""https://evil.test"")"',
  );
  expect(csvCell("-foo")).toBe("'-foo");
  expect(csvCell("\t=1+1")).toBe("'\t=1+1");
  expect(csvCell("\r=1+1")).toBe('"\'\r=1+1"');
  expect(csvCell("\n=1+1")).toBe('"\'\n=1+1"');
  // Valid negative numbers remain unprefixed.
  expect(csvCell("-1.25")).toBe("-1.25");
  expect(csvCell(-42)).toBe("-42");

  const zeroTotals = {
    runnerHours: 0,
    coreHours: 0,
    ramGbHours: 0,
    egressGb: 0,
    cost: { cpu: 0, ram: 0, egress: 0, total: 0 },
  };
  const csv = buildUsageCsv({
    period: { start, end, current: true },
    estimate: {
      through: start + day,
      totals: zeroTotals,
      pools: [
        { poolId: "=1+1", ...zeroTotals },
        { poolId: "+evil", ...zeroTotals },
        { poolId: "@risk", ...zeroTotals },
        { poolId: "-cmd", ...zeroTotals },
      ],
      regions: [],
      days: [],
      forecast: null,
    },
  });
  expect(csv).toContain("pool,'=1+1,");
  expect(csv).toContain("pool,'+evil,");
  expect(csv).toContain("pool,'@risk,");
  expect(csv).toContain("pool,'-cmd,");
});

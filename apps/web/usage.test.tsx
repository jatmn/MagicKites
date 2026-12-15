import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { UsageTotals } from "../../packages/control/budget/usage.ts";
import type { BudgetView } from "./usage-model.ts";
import { BudgetRunwayStrip, DailySpendChart, RegionalUsageTable, SpendAnomalyBanner, UsageTable, type UsageResponse } from "./usage.tsx";

const unpriced: UsageTotals = {
  coreHours: 1.5, ramBlockHours: 48, ramGbHours: 3, egressGb: 0.2, runnerHours: 2,
  expectedPodMinutes: 120, completePodMinutes: 120, unpricedPodMinutes: 120,
  pricedMinutes: { any: 0, cpu: 0, ram: 0, egress: 0 }, cost: { cpu: 0, ram: 0, egress: 0, total: 0 },
};
const priced: UsageTotals = {
  ...unpriced, unpricedPodMinutes: 0,
  pricedMinutes: { any: 120, cpu: 120, ram: 120, egress: 120 }, cost: { cpu: 30_000, ram: 24_000, egress: 2_000, total: 56_000 },
};
const sum = (first: UsageTotals, second: UsageTotals): UsageTotals => ({
  ...first,
  runnerHours: first.runnerHours + second.runnerHours,
  expectedPodMinutes: first.expectedPodMinutes + second.expectedPodMinutes,
  unpricedPodMinutes: first.unpricedPodMinutes + second.unpricedPodMinutes,
  pricedMinutes: { any: 120, cpu: 120, ram: 120, egress: 120 },
  cost: priced.cost,
});
const estimate = (pools: Array<{ poolId: string } & UsageTotals>, totals: UsageTotals) =>
  ({ pools, totals } as Parameters<typeof UsageTable>[0]["estimate"]);

test("usage without a rate card says so once instead of filling cost cells with dashes", () => {
  const html = renderToStaticMarkup(<UsageTable estimate={estimate([{ poolId: "pool-a", ...unpriced }], unpriced)} />);
  expect(html).not.toContain(">Total</th>");
  expect(html).not.toContain("—");
  expect(html.match(/no rate card covers this usage/g)).toHaveLength(1);
});

test("an unpriced pool beside a priced one gets one note in its row", () => {
  const html = renderToStaticMarkup(<UsageTable estimate={estimate(
    [{ poolId: "pool-a", ...priced }, { poolId: "pool-b", ...unpriced }], sum(priced, unpriced))} />);
  expect(html).toContain(">Total</th>");
  expect(html).toContain('<td colSpan="4" class="table-note">Not priced</td>');
  expect(html).not.toContain("—");
  expect(html).toContain("2 runner-hours had no rate card and are not priced.");
});

test("runners without measurements aren't reported as missing a rate card", () => {
  const unmeasured = { ...unpriced, completePodMinutes: 0, unpricedPodMinutes: 0 };
  const html = renderToStaticMarkup(<UsageTable estimate={estimate([{ poolId: "pool-a", ...unmeasured }], unmeasured)} />);
  expect(html).toContain("these runners have no measurements to price yet");
  expect(html).not.toContain("no rate card");
});

test("renders spend anomaly banner, budget runway overrun warning, daily spend bars, and regional breakdown", () => {
  const day = 86_400_000;
  const start = Date.UTC(2026, 10, 1);
  const end = Date.UTC(2026, 11, 1);
  const through = start + 10 * day;

  const anomalyHtml = renderToStaticMarkup(<SpendAnomalyBanner anomaly={{
    dayStart: start + 7 * day,
    spendMicrodollars: 2_400_000,
    baselineAverageMicrodollars: 1_000_000,
    baselineDays: 7,
    deltaMicrodollars: 1_400_000,
    multiplier: 2.4,
  }} />);
  expect(anomalyHtml).toContain("Spend anomaly detected on 2026-11-08 UTC");
  expect(anomalyHtml).toContain("2.4x");
  expect(anomalyHtml).toContain("$2.40");
  expect(anomalyHtml).toContain("+$1.40");

  const usageData: UsageResponse = {
    period: { start, end, current: true },
    estimate: {
      through,
      totals: { ...priced, cost: { cpu: 30_000_000, ram: 15_000_000, egress: 5_000_000, total: 50_000_000 } },
      pools: [{ poolId: "pool-a", ...priced }],
      regions: [
        { region: "DE", ...priced, egressGb: 2.5 },
        { region: "SG", ...priced, egressGb: 1.2, cost: { cpu: 10_000, ram: 10_000, egress: 5_000, total: 25_000 } },
      ],
      days: [
        { dayStart: start, ...priced, cost: { cpu: 800_000, ram: 100_000, egress: 100_000, total: 1_000_000 } },
        { dayStart: start + day, ...priced, cost: { cpu: 2_000_000, ram: 300_000, egress: 100_000, total: 2_400_000 } },
      ],
      complete: true,
      forecast: { monthEndMicrodollars: 150_000_000, lookbackDays: 7, dailyAverageMicrodollars: 5_000_000 },
      forecastUnavailable: null,
      source: "validated-estimate",
      measured: true,
      lastCollectedAt: through,
    },
    rateCards: [],
    provider: { monthlyCost: null, apps: 0, observedAt: null, note: "" },
    assumptions: [],
  };
  const fleetBudget: BudgetView = {
    scope: { kind: "fleet" },
    policy: { revision: 1, mode: "block", limitMicrodollars: 100_000_000, reserveMicrodollars: 0, warningMicrodollars: null, runnerAllowanceMicrodollars: 0 },
    hold: null,
    effectiveAllowanceMicrodollars: 0,
    holdGeneration: 0,
    usage: { spendMicrodollars: 50_000_000, coveredThroughMs: through, complete: true, source: "validated-estimate" },
    usageStatus: "fresh",
    warning: false,
    headroomMicrodollars: 50_000_000,
    exhausted: false,
  };

  const runwayHtml = renderToStaticMarkup(<BudgetRunwayStrip data={usageData} budget={fleetBudget} />);
  expect(runwayHtml).toContain("$5.00/day");
  expect(runwayHtml).toContain("Projected overrun");
  expect(runwayHtml).toContain("$150.00 / $100.00");
  expect(runwayHtml).toContain("projected to reach $150.00 (+$50.00 over the $100.00 limit) by month end, exhausting the budget in 10 days.");

  // When burn rate is 0 but month-end projection exceeds limit, daysUntilExhaustion is null and must not format as 0 days.
  const zeroBurnOverrun: UsageResponse = {
    ...usageData,
    estimate: {
      ...usageData.estimate,
      forecast: { monthEndMicrodollars: 150_000_000, lookbackDays: 7, dailyAverageMicrodollars: 0 },
    },
  };
  const nullDaysHtml = renderToStaticMarkup(<BudgetRunwayStrip data={zeroBurnOverrun} budget={fleetBudget} />);
  expect(nullDaysHtml).toContain("projected to reach $150.00 (+$50.00 over the $100.00 limit) by month end.");
  expect(nullDaysHtml).not.toContain("exhausting the budget");
  expect(nullDaysHtml).not.toContain("0 days");

  const chartHtml = renderToStaticMarkup(<DailySpendChart days={usageData.estimate.days!} anomaly={{
    dayStart: start + day, spendMicrodollars: 2_400_000, baselineAverageMicrodollars: 1_000_000,
    baselineDays: 1, deltaMicrodollars: 1_400_000, multiplier: 2.4,
  }} />);
  expect(chartHtml).toContain("Daily spend trend (UTC)");
  expect(chartHtml).toContain('data-anomaly="true"');
  expect(chartHtml).toContain("2026-11-02 UTC");

  const regionsHtml = renderToStaticMarkup(<RegionalUsageTable regions={usageData.estimate.regions!} priced />);
  expect(regionsHtml).toContain("Regional cost &amp; egress breakdown");
  expect(regionsHtml).toContain("Europe and North America");
  expect(regionsHtml).toContain("Asia and Oceania");
  expect(regionsHtml).toContain("$0.03/GB");
});

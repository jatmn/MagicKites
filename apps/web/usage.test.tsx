import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { UsageTotals } from "../../packages/control/budget/usage.ts";
import type { BudgetView } from "./usage-model.ts";
import {
  BudgetRunwayStrip, createUsage, DailySpendChart, RegionalUsageTable, SpendAnomalyBanner, UsageDetails, UsageTable, UsageTabs,
  type UsageResponse,
} from "./usage.tsx";
import type { ReactElement } from "react";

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

  // Unpriced regional breakdown omits the Estimated cost column rather than filling it with dashes.
  const unpricedRegionsHtml = renderToStaticMarkup(<RegionalUsageTable regions={usageData.estimate.regions!} priced={false} />);
  expect(unpricedRegionsHtml).not.toContain("Estimated cost");
  expect(unpricedRegionsHtml).toContain("core-h");
  expect(unpricedRegionsHtml).toContain("GB-h");
});

test("UsageDetails splits sections into five tabs and shows the unpriced prompt once without repeating empty cost cards", () => {
  const day = 86_400_000;
  const start = Date.UTC(2026, 10, 1);
  const end = Date.UTC(2026, 11, 1);
  const through = start + 5 * day;

  const adminEditor = {
    session: {
      csrfToken: "csrf-token",
      capabilities: {
        installation: ["view-usage", "edit-budget-policy", "release-hold"],
        pool: ["view-usage", "edit-budget-policy", "release-hold"],
      },
    },
    reload: () => {},
    active: () => true,
    discard: () => {},
  };

  const budgets: BudgetView[] = [
    {
      scope: { kind: "fleet" },
      policy: { revision: 1, mode: "warn", limitMicrodollars: 100_000_000, reserveMicrodollars: 0, warningMicrodollars: null, runnerAllowanceMicrodollars: 0 },
      hold: null,
      effectiveAllowanceMicrodollars: 0,
      holdGeneration: 0,
      usage: null,
      usageStatus: "missing",
      warning: false,
      headroomMicrodollars: null,
      exhausted: false,
    },
    {
      scope: { kind: "pool", poolId: "pool-a" },
      policy: { revision: 1, mode: "block", limitMicrodollars: 40_000_000, reserveMicrodollars: 0, warningMicrodollars: null, runnerAllowanceMicrodollars: 0 },
      hold: null,
      effectiveAllowanceMicrodollars: 0,
      holdGeneration: 0,
      usage: null,
      usageStatus: "missing",
      warning: false,
      headroomMicrodollars: null,
      exhausted: false,
    },
  ];

  const unpricedData: UsageResponse = {
    period: { start, end, current: true },
    estimate: {
      through,
      totals: unpriced,
      pools: [{ poolId: "pool-a", ...unpriced }],
      regions: [{ region: "DE", ...unpriced, egressGb: 1.5 }],
      days: [{ dayStart: start, ...unpriced }],
      complete: true,
      forecast: null,
      forecastUnavailable: "unpriced",
      source: "unverified",
      measured: true,
      lastCollectedAt: through,
    },
    rateCards: [],
    provider: { monthlyCost: null, apps: 0, observedAt: null, note: "Provider note" },
    assumptions: ["Assumption A"],
  };

  // Tab bar renders all 5 URL-linked tabs.
  const tabsHtml = renderToStaticMarkup(<UsageTabs activeTab="by-pool" onSelectTab={() => {}} />);
  expect(tabsHtml).toContain('role="tablist"');
  expect(tabsHtml).toContain('href="#/usage/overview"');
  expect(tabsHtml).toContain('href="#/usage/by-pool"');
  expect(tabsHtml).toContain('href="#/usage/by-region"');
  expect(tabsHtml).toContain('href="#/usage/budgets"');
  expect(tabsHtml).toContain('href="#/usage/rates"');
  expect(tabsHtml).toContain('id="usage-tab-by-pool" role="tab" class="usage-tab" href="#/usage/by-pool" aria-selected="true"');

  const panelHtml = (html: string, id: string) => {
    const startTag = `<div role="tabpanel" id="usage-panel-${id}"`;
    const idx = html.indexOf(startTag);
    expect(idx).toBeGreaterThan(-1);
    const nextIdx = html.indexOf('<div role="tabpanel"', idx + startTag.length);
    return nextIdx === -1 ? html.slice(idx) : html.slice(idx, nextIdx);
  };
  const expectOnlyVisible = (html: string, active: string) => {
    for (const id of ["overview", "by-pool", "by-region", "budgets", "rates"]) {
      const fragment = panelHtml(html, id);
      const openTag = fragment.slice(0, fragment.indexOf(">") + 1);
      if (id === active) expect(openTag).not.toContain("hidden");
      else expect(openTag).toContain("hidden");
    }
  };

  // Unpriced Overview: compact prompt once with link to Rates; all 5 tabpanels stay mounted with only Overview visible.
  const overviewUnpriced = renderToStaticMarkup(
    <UsageDetails data={unpricedData} budgets={budgets} currentPeriodStart={start} pool="" tab="overview"
      onSelectTab={() => {}} editor={adminEditor} dirty={() => {}} notice={null} />,
  );
  expectOnlyVisible(overviewUnpriced, "overview");
  expect(overviewUnpriced.match(/Usage isn’t priced yet\./g)).toHaveLength(1);
  expect(overviewUnpriced).toContain('href="#/usage/rates"');
  const overviewUnpricedPanel = panelHtml(overviewUnpriced, "overview");
  expect(overviewUnpricedPanel).toContain("Measured");
  expect(overviewUnpricedPanel).toContain("Runner-hours");
  expect(overviewUnpricedPanel).not.toContain("No cost yet");
  expect(overviewUnpricedPanel).not.toContain("No forecast");
  expect(overviewUnpricedPanel).not.toContain("No samples");
  expect(overviewUnpricedPanel).not.toContain("No burn rate yet");

  // Unpriced By pool: shows pool resource usage without repeating the unpriced footnote.
  const byPoolUnpriced = renderToStaticMarkup(
    <UsageDetails data={unpricedData} budgets={budgets} currentPeriodStart={start} pool="" tab="by-pool"
      onSelectTab={() => {}} editor={adminEditor} dirty={() => {}} notice={null} />,
  );
  expectOnlyVisible(byPoolUnpriced, "by-pool");
  expect(byPoolUnpriced.match(/Usage isn’t priced yet\./g)).toHaveLength(1);
  const byPoolPanel = panelHtml(byPoolUnpriced, "by-pool");
  expect(byPoolPanel).toContain("pool-a");
  expect(byPoolPanel).toContain("Runner-hours");
  expect(byPoolPanel).not.toContain("no rate card covers this usage");

  // Unpriced By region: shows regional egress/usage without empty Estimated cost column.
  const byRegionUnpriced = renderToStaticMarkup(
    <UsageDetails data={unpricedData} budgets={budgets} currentPeriodStart={start} pool="" tab="by-region"
      onSelectTab={() => {}} editor={adminEditor} dirty={() => {}} notice={null} />,
  );
  expectOnlyVisible(byRegionUnpriced, "by-region");
  expect(byRegionUnpriced.match(/Usage isn’t priced yet\./g)).toHaveLength(1);
  const byRegionPanel = panelHtml(byRegionUnpriced, "by-region");
  expect(byRegionPanel).toContain("Regional cost &amp; egress breakdown");
  expect(byRegionPanel).toContain("DE");
  expect(byRegionPanel).not.toContain("Estimated cost");

  // Unpriced Budgets: shows fleet and per-pool budgets, while keeping Rates inline form mounted & hidden.
  const budgetsUnpriced = renderToStaticMarkup(
    <UsageDetails data={unpricedData} budgets={budgets} currentPeriodStart={start} pool="" tab="budgets"
      onSelectTab={() => {}} editor={adminEditor} dirty={() => {}} notice={null} />,
  );
  expectOnlyVisible(budgetsUnpriced, "budgets");
  expect(budgetsUnpriced.match(/Usage isn’t priced yet\./g)).toHaveLength(1);
  const budgetsPanel = panelHtml(budgetsUnpriced, "budgets");
  expect(budgetsPanel).toContain("Fleet (every pool)");
  expect(budgetsPanel).toContain("Pool pool-a");
  expect(panelHtml(budgetsUnpriced, "rates")).toContain("Add rate card");

  // Unpriced Rates: omits the link-to-Rates banner and reveals the inline rate card setup form directly.
  const ratesUnpriced = renderToStaticMarkup(
    <UsageDetails data={unpricedData} budgets={budgets} currentPeriodStart={start} pool="" tab="rates"
      onSelectTab={() => {}} editor={adminEditor} dirty={() => {}} notice={null} />,
  );
  expectOnlyVisible(ratesUnpriced, "rates");
  expect(ratesUnpriced).not.toContain("Usage isn’t priced yet.");
  expect(panelHtml(ratesUnpriced, "rates")).toContain("Add rate card");
  expect(panelHtml(ratesUnpriced, "rates")).toContain("Prefill Bunny USD defaults");

  // Priced Overview: shows month-to-date, forecast, burn rate, runway, and daily spend without unpriced banner or "No samples".
  const pricedData: UsageResponse = {
    ...unpricedData,
    estimate: {
      ...unpricedData.estimate,
      totals: { ...priced, cost: { cpu: 30_000_000, ram: 15_000_000, egress: 5_000_000, total: 50_000_000 } },
      pools: [{ poolId: "pool-a", ...priced }],
      regions: [{ region: "DE", ...priced, egressGb: 1.5 }],
      days: [{ dayStart: start, ...priced, cost: { cpu: 800_000, ram: 100_000, egress: 100_000, total: 1_000_000 } }],
      forecast: { monthEndMicrodollars: 120_000_000, lookbackDays: 5, dailyAverageMicrodollars: 4_000_000 },
      forecastUnavailable: null,
      source: "validated-estimate",
    },
    rateCards: [{ effectiveFrom: start, cpuCoreHour: 20_000, ramBlockHour: 313, egressGb: 10_000 }],
  };

  const overviewPriced = renderToStaticMarkup(
    <UsageDetails data={pricedData} budgets={budgets} currentPeriodStart={start} pool="" tab="overview"
      onSelectTab={() => {}} editor={adminEditor} dirty={() => {}} notice={null} />,
  );
  expectOnlyVisible(overviewPriced, "overview");
  expect(overviewPriced).not.toContain("Usage isn’t priced yet.");
  const overviewPricedPanel = panelHtml(overviewPriced, "overview");
  expect(overviewPricedPanel).toContain("Estimated month to date");
  expect(overviewPricedPanel).toContain("$50.00");
  expect(overviewPricedPanel).toContain("Forecast");
  expect(overviewPricedPanel).toContain("$120.00");
  expect(overviewPricedPanel).toContain("Burn rate &amp; budget runway");
  expect(overviewPricedPanel).toContain("Daily spend trend (UTC)");
  expect(overviewPricedPanel).not.toContain("No samples");

  // Priced Rates: shows saved rate card prices and "Add new prices" button.
  const ratesPriced = renderToStaticMarkup(
    <UsageDetails data={pricedData} budgets={budgets} currentPeriodStart={start} pool="" tab="rates"
      onSelectTab={() => {}} editor={adminEditor} dirty={() => {}} notice={null} />,
  );
  expectOnlyVisible(ratesPriced, "rates");
  const ratesPricedPanel = panelHtml(ratesPriced, "rates");
  expect(ratesPricedPanel).toContain("Add new prices");
  expect(ratesPricedPanel).toContain("$0.02");
  expect(ratesPricedPanel).toContain("$0.000313");
});

test("switching Usage tabs preserves inline rate-card dirty state so background refresh does not clobber edits", async () => {
  const start = Date.UTC(2026, 10, 1);
  const end = Date.UTC(2026, 11, 1);
  const unpricedData: UsageResponse = {
    period: { start, end, current: true },
    estimate: {
      through: start + 86_400_000,
      totals: unpriced,
      pools: [{ poolId: "pool-a", ...unpriced }],
      regions: [],
      days: [],
      complete: true,
      forecast: null,
      forecastUnavailable: "unpriced",
      source: "unverified",
      measured: true,
      lastCollectedAt: start + 86_400_000,
    },
    rateCards: [],
    provider: { monthlyCost: null, apps: 0, observedAt: null, note: "" },
    assumptions: [],
  };

  let lastRendered: ReactElement | null = null;
  let fetchCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetchCount++;
    const url = String(input);
    const body = url.startsWith("/v1/budgets") ? { period: { start, end }, budgets: [] } : unpricedData;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;

  try {
    const container = {
      hidden: false,
      querySelector: () => null,
      querySelectorAll: () => [],
    } as unknown as HTMLElement;
    const view = createUsage(container, {
      createContainerRoot: () => ({
        render(node) { lastRendered = node as ReactElement | null; },
        unmount() {},
      }),
    });
    view.setActive(true);
    view.show({
      csrfToken: "csrf-token",
      capabilities: { installation: ["view-usage", "edit-budget-policy"], pool: ["view-usage"] },
    }, [{ id: "pool-a", name: "Pool A" }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const initialFetches = fetchCount;
    expect(initialFetches).toBeGreaterThanOrEqual(2);

    const findDetails = (node: unknown): { props: { inlineDirty?: () => void; editor: { discard: () => void } } } | null => {
      if (!node || typeof node !== "object") return null;
      const el = node as { type?: unknown; props?: { children?: unknown; inlineDirty?: () => void; editor?: { discard: () => void } } };
      if (el.type === UsageDetails) return el as { props: { inlineDirty?: () => void; editor: { discard: () => void } } };
      const children = el.props?.children;
      if (Array.isArray(children)) {
        for (const child of children) {
          const found = findDetails(child);
          if (found) return found;
        }
      } else if (children) {
        return findDetails(children);
      }
      return null;
    };

    const details = findDetails(lastRendered);
    expect(details).not.toBeNull();
    // Mark inline rate-card form dirty, then switch tabs and discard an unrelated dialog.
    view.setTab("rates");
    details!.props.inlineDirty?.();
    view.setTab("overview");
    details!.props.editor.discard();

    // Background refresh must skip while inline rate-card edits remain unsaved.
    view.refresh();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchCount).toBe(initialFetches);

    view.hide();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

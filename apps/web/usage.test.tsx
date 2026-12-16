import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { UsageTotals } from "../../packages/control/budget/usage.ts";
import type { BudgetView } from "./usage-model.ts";
import {
  BudgetRunwayStrip,
  createUsage,
  DailySpendChart,
  RateCardForm,
  RegionalUsageTable,
  SpendAnomalyBanner,
  UsageDetails,
  UsageTable,
  UsageTabs,
  type UsageResponse,
} from "./usage.tsx";
import {
  buildUsageHistoryCsv,
  UsageHistoryPanel,
  type HistoryReport,
} from "./usage-history.tsx";
import { bunnyDefaultRateCardFallback } from "./usage-model.ts";
import type { ReactElement } from "react";

const unpriced: UsageTotals = {
  coreHours: 1.5,
  ramBlockHours: 48,
  ramGbHours: 3,
  egressGb: 0.2,
  runnerHours: 2,
  expectedPodMinutes: 120,
  completePodMinutes: 120,
  unpricedPodMinutes: 120,
  pricedMinutes: { any: 0, cpu: 0, ram: 0, egress: 0 },
  cost: { cpu: 0, ram: 0, egress: 0, total: 0 },
};
const priced: UsageTotals = {
  ...unpriced,
  unpricedPodMinutes: 0,
  pricedMinutes: { any: 120, cpu: 120, ram: 120, egress: 120 },
  cost: { cpu: 30_000, ram: 24_000, egress: 2_000, total: 56_000 },
};
const sum = (first: UsageTotals, second: UsageTotals): UsageTotals => ({
  ...first,
  runnerHours: first.runnerHours + second.runnerHours,
  expectedPodMinutes: first.expectedPodMinutes + second.expectedPodMinutes,
  unpricedPodMinutes: first.unpricedPodMinutes + second.unpricedPodMinutes,
  pricedMinutes: { any: 120, cpu: 120, ram: 120, egress: 120 },
  cost: priced.cost,
});
const estimate = (
  pools: Array<{ poolId: string } & UsageTotals>,
  totals: UsageTotals,
) => ({ pools, totals }) as Parameters<typeof UsageTable>[0]["estimate"];

test("usage without prices says so once instead of filling cost cells with dashes", () => {
  const html = renderToStaticMarkup(
    <UsageTable
      estimate={estimate([{ poolId: "pool-a", ...unpriced }], unpriced)}
    />,
  );
  expect(html).not.toContain(">Total</th>");
  expect(html).not.toContain("—");
  expect(html.match(/no Bunny prices cover this usage/g)).toHaveLength(1);
});

test("an unpriced pool beside a priced one gets one note in its row", () => {
  const html = renderToStaticMarkup(
    <UsageTable
      estimate={estimate(
        [
          { poolId: "pool-a", ...priced },
          { poolId: "pool-b", ...unpriced },
        ],
        sum(priced, unpriced),
      )}
    />,
  );
  expect(html).toContain(">Total</th>");
  expect(html).toContain(
    '<td colSpan="4" class="table-note">No price set</td>',
  );
  expect(html).not.toContain("—");
  expect(html).toContain(
    "2 runner hours had no price set and aren&#x27;t priced.",
  );
});

test("runners without measurements aren't reported as missing prices", () => {
  const unmeasured = {
    ...unpriced,
    completePodMinutes: 0,
    unpricedPodMinutes: 0,
  };
  const html = renderToStaticMarkup(
    <UsageTable
      estimate={estimate([{ poolId: "pool-a", ...unmeasured }], unmeasured)}
    />,
  );
  expect(html).toContain("these runners have no measurements to price yet");
  expect(html).not.toContain("no Bunny prices");
});

test("renders spend anomaly banner, budget runway overrun warning, daily spend bars, and regional breakdown", () => {
  const day = 86_400_000;
  const start = Date.UTC(2026, 10, 1);
  const end = Date.UTC(2026, 11, 1);
  const through = start + 10 * day;

  const anomalyHtml = renderToStaticMarkup(
    <SpendAnomalyBanner
      anomaly={{
        dayStart: start + 7 * day,
        spendMicrodollars: 2_400_000,
        baselineAverageMicrodollars: 1_000_000,
        baselineDays: 7,
        deltaMicrodollars: 1_400_000,
        multiplier: 2.4,
      }}
    />,
  );
  expect(anomalyHtml).toContain("Spend anomaly detected on 2026-11-08 UTC");
  expect(anomalyHtml).toContain("2.4x");
  expect(anomalyHtml).toContain("$2.40");
  expect(anomalyHtml).toContain("+$1.40");

  const usageData: UsageResponse = {
    period: { start, end, current: true },
    estimate: {
      through,
      totals: {
        ...priced,
        cost: {
          cpu: 30_000_000,
          ram: 15_000_000,
          egress: 5_000_000,
          total: 50_000_000,
        },
      },
      pools: [{ poolId: "pool-a", ...priced }],
      regions: [
        { region: "DE", ...priced, egressGb: 2.5 },
        {
          region: "SG",
          ...priced,
          egressGb: 1.2,
          cost: { cpu: 10_000, ram: 10_000, egress: 5_000, total: 25_000 },
        },
      ],
      days: [
        {
          dayStart: start,
          ...priced,
          cost: {
            cpu: 800_000,
            ram: 100_000,
            egress: 100_000,
            total: 1_000_000,
          },
        },
        {
          dayStart: start + day,
          ...priced,
          cost: {
            cpu: 2_000_000,
            ram: 300_000,
            egress: 100_000,
            total: 2_400_000,
          },
        },
      ],
      complete: true,
      forecast: {
        monthEndMicrodollars: 150_000_000,
        lookbackDays: 7,
        dailyAverageMicrodollars: 5_000_000,
      },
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
    policy: {
      revision: 1,
      mode: "block",
      limitMicrodollars: 100_000_000,
      reserveMicrodollars: 0,
      warningMicrodollars: null,
      runnerAllowanceMicrodollars: 0,
    },
    hold: null,
    effectiveAllowanceMicrodollars: 0,
    holdGeneration: 0,
    usage: {
      spendMicrodollars: 50_000_000,
      coveredThroughMs: through,
      complete: true,
      source: "validated-estimate",
    },
    usageStatus: "fresh",
    warning: false,
    headroomMicrodollars: 50_000_000,
    exhausted: false,
  };

  const runwayHtml = renderToStaticMarkup(
    <BudgetRunwayStrip data={usageData} budget={fleetBudget} />,
  );
  expect(runwayHtml).toContain("$5.00/day");
  expect(runwayHtml).toContain("Over pace");
  expect(runwayHtml).toContain("$150.00 / $100.00");
  expect(runwayHtml).toContain(
    "projected to reach $150.00 (+$50.00 over the $100.00 limit) by month end, running out in 10 days.",
  );

  // When burn rate is 0 but month-end projection exceeds limit, daysUntilExhaustion is null and must not format as 0 days.
  const zeroBurnOverrun: UsageResponse = {
    ...usageData,
    estimate: {
      ...usageData.estimate,
      forecast: {
        monthEndMicrodollars: 150_000_000,
        lookbackDays: 7,
        dailyAverageMicrodollars: 0,
      },
    },
  };
  const nullDaysHtml = renderToStaticMarkup(
    <BudgetRunwayStrip data={zeroBurnOverrun} budget={fleetBudget} />,
  );
  expect(nullDaysHtml).toContain(
    "projected to reach $150.00 (+$50.00 over the $100.00 limit) by month end.",
  );
  expect(nullDaysHtml).not.toContain("running out");
  expect(nullDaysHtml).not.toContain("0 days");

  const chartHtml = renderToStaticMarkup(
    <DailySpendChart
      days={usageData.estimate.days!}
      anomaly={{
        dayStart: start + day,
        spendMicrodollars: 2_400_000,
        baselineAverageMicrodollars: 1_000_000,
        baselineDays: 1,
        deltaMicrodollars: 1_400_000,
        multiplier: 2.4,
      }}
    />,
  );
  expect(chartHtml).toContain("Daily spending (UTC)");
  expect(chartHtml).toContain('data-anomaly="true"');
  expect(chartHtml).toContain("2026-11-02 UTC");

  const regionsHtml = renderToStaticMarkup(
    <RegionalUsageTable regions={usageData.estimate.regions!} priced />,
  );
  expect(regionsHtml).toContain("Cost and data sent out by region");
  expect(regionsHtml).toContain("Europe and North America");
  expect(regionsHtml).toContain("Asia and Oceania");
  expect(regionsHtml).toContain("$0.03/GB");

  // Unpriced regional breakdown omits the Estimated cost column rather than filling it with dashes.
  const unpricedRegionsHtml = renderToStaticMarkup(
    <RegionalUsageTable regions={usageData.estimate.regions!} priced={false} />,
  );
  expect(unpricedRegionsHtml).not.toContain("Estimated cost");
  expect(unpricedRegionsHtml).toContain("core-h");
  expect(unpricedRegionsHtml).toContain("GB-h");
});

test("UsageDetails splits monthly sections into tabs, prices immediately with Bunny default rates, and renders custom rate card management & history", () => {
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

  const viewerEditor = {
    ...adminEditor,
    session: {
      csrfToken: "csrf-token",
      capabilities: {
        installation: ["view-usage"],
        pool: ["view-usage"],
      },
    },
  };

  const budgets: BudgetView[] = [
    {
      scope: { kind: "fleet" },
      policy: {
        revision: 1,
        mode: "warn",
        limitMicrodollars: 100_000_000,
        reserveMicrodollars: 0,
        warningMicrodollars: null,
        runnerAllowanceMicrodollars: 0,
      },
      hold: null,
      effectiveAllowanceMicrodollars: 0,
      holdGeneration: 0,
      usage: {
        spendMicrodollars: 50_000_000,
        coveredThroughMs: through,
        complete: true,
        source: "validated-estimate",
      },
      usageStatus: "fresh",
      warning: false,
      headroomMicrodollars: 50_000_000,
      exhausted: false,
    },
    {
      scope: { kind: "pool", poolId: "pool-a" },
      policy: {
        revision: 1,
        mode: "block",
        limitMicrodollars: 40_000_000,
        reserveMicrodollars: 0,
        warningMicrodollars: null,
        runnerAllowanceMicrodollars: 0,
      },
      hold: null,
      effectiveAllowanceMicrodollars: 0,
      holdGeneration: 0,
      usage: {
        spendMicrodollars: 20_000_000,
        coveredThroughMs: through,
        complete: true,
        source: "validated-estimate",
      },
      usageStatus: "fresh",
      warning: false,
      headroomMicrodollars: 20_000_000,
      exhausted: false,
    },
  ];

  // Fresh install: zero custom cards, priced immediately by built-in Bunny default rates.
  const defaultPricedData: UsageResponse = {
    period: { start, end, current: true },
    estimate: {
      through,
      totals: {
        ...priced,
        cost: {
          cpu: 30_000_000,
          ram: 15_000_000,
          egress: 5_000_000,
          total: 50_000_000,
        },
      },
      pools: [{ poolId: "pool-a", ...priced }],
      regions: [{ region: "DE", ...priced, egressGb: 1.5 }],
      days: [
        {
          dayStart: start,
          ...priced,
          cost: {
            cpu: 800_000,
            ram: 100_000,
            egress: 100_000,
            total: 1_000_000,
          },
        },
      ],
      complete: true,
      pricingSource: "default",
      forecast: {
        monthEndMicrodollars: 120_000_000,
        lookbackDays: 5,
        dailyAverageMicrodollars: 4_000_000,
      },
      forecastUnavailable: null,
      source: "validated-estimate",
      measured: true,
      lastCollectedAt: through,
    },
    defaultRateCard: bunnyDefaultRateCardFallback,
    rateCards: [],
    rateCardHistory: [],
    provider: {
      monthlyCost: null,
      apps: 0,
      observedAt: null,
      note: "Provider note",
    },
    assumptions: ["Assumption A"],
  };

  // Tab bar renders all 5 URL-linked tabs.
  const tabsHtml = renderToStaticMarkup(
    <UsageTabs activeTab="by-pool" onSelectTab={() => {}} />,
  );
  expect(tabsHtml).toContain('role="tablist"');
  expect(tabsHtml).toContain('href="#/usage/overview"');
  expect(tabsHtml).toContain('href="#/usage/history"');
  expect(tabsHtml).toContain('href="#/usage/by-pool"');
  expect(tabsHtml).toContain('href="#/usage/by-region"');
  expect(tabsHtml).toContain('href="#/usage/budgets"');
  expect(tabsHtml).toContain('href="#/usage/rates"');
  expect(tabsHtml).toContain(
    'id="usage-tab-by-pool" role="tab" class="usage-tab" href="#/usage/by-pool" aria-selected="true"',
  );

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

  // Fresh install Overview: no unpriced banner; costs, forecast, burn rate, daily spend, and Bunny default label render immediately.
  const overviewDefault = renderToStaticMarkup(
    <UsageDetails
      data={defaultPricedData}
      budgets={budgets}
      currentPeriodStart={start}
      pool=""
      tab="overview"
      onSelectTab={() => {}}
      editor={adminEditor}
      dirty={() => {}}
      notice={null}
    />,
  );
  expectOnlyVisible(overviewDefault, "overview");
  expect(overviewDefault).not.toContain("Usage isn’t priced yet.");
  expect(overviewDefault).not.toContain("Set up rates");
  const overviewDefaultPanel = panelHtml(overviewDefault, "overview");
  expect(overviewDefaultPanel).toContain("Estimated month to date");
  expect(overviewDefaultPanel).toContain("$50.00");
  expect(overviewDefaultPanel).toContain("Forecast");
  expect(overviewDefaultPanel).toContain("$120.00");
  expect(overviewDefaultPanel).toContain("Priced with Bunny standard prices");
  expect(overviewDefaultPanel).toContain("Spending pace and budget");
  expect(overviewDefaultPanel).toContain("Daily spending (UTC)");

  // Fresh install Prices tab: shows built-in Bunny standard prices as Active with source link, updated date, and optional Add custom prices button.
  const ratesDefault = renderToStaticMarkup(
    <UsageDetails
      data={defaultPricedData}
      budgets={budgets}
      currentPeriodStart={start}
      pool=""
      tab="rates"
      onSelectTab={() => {}}
      editor={adminEditor}
      dirty={() => {}}
      notice={null}
    />,
  );
  expectOnlyVisible(ratesDefault, "rates");
  const ratesDefaultPanel = panelHtml(ratesDefault, "rates");
  expect(ratesDefaultPanel).toContain("Bunny standard prices");
  expect(ratesDefaultPanel).toContain("Active");
  expect(ratesDefaultPanel).toContain("Verified 2026-12-14");
  expect(ratesDefaultPanel).toContain(
    "https://bunny.net/docs/magic-containers/pricing",
  );
  expect(ratesDefaultPanel).toContain("$0.02");
  expect(ratesDefaultPanel).toContain("$0.005");
  expect(ratesDefaultPanel).toContain(
    "By region: EU/NA $0.01 · Asia/Oceania $0.03 · South America $0.045 · MEA &amp; other $0.06",
  );
  expect(ratesDefaultPanel).toContain("Add custom prices");
  expect(ratesDefaultPanel).not.toContain("Saved cards cannot be edited");

  // Active custom prices + mixed period + history: Bunny standard becomes Fallback, custom prices show Change & Remove for Admins, and history disclosure renders.
  const customPricedData: UsageResponse = {
    ...defaultPricedData,
    estimate: { ...defaultPricedData.estimate, pricingSource: "mixed" },
    rateCards: [
      {
        effectiveFrom: start,
        cpuCoreHour: 25_000,
        ramBlockHour: 400,
        egressGb: 15_000,
        changedAt: start,
      },
    ],
    rateCardHistory: [
      {
        id: 1,
        effectiveFrom: start,
        cpuCoreHour: 22_000,
        ramBlockHour: 350,
        egressGb: 12_000,
        changedAt: start - day,
        status: "replaced",
        retiredAt: start,
      },
    ],
  };

  const overviewMixed = renderToStaticMarkup(
    <UsageDetails
      data={customPricedData}
      budgets={budgets}
      currentPeriodStart={start}
      pool=""
      tab="overview"
      onSelectTab={() => {}}
      editor={adminEditor}
      dirty={() => {}}
      notice={null}
    />,
  );
  expect(panelHtml(overviewMixed, "overview")).toContain(
    "Priced with Bunny standard &amp; custom prices",
  );

  const ratesCustomAdmin = renderToStaticMarkup(
    <UsageDetails
      data={customPricedData}
      budgets={budgets}
      currentPeriodStart={start}
      pool=""
      tab="rates"
      onSelectTab={() => {}}
      editor={adminEditor}
      dirty={() => {}}
      notice={{ section: "rate-card", text: "Custom Bunny prices saved." }}
    />,
  );
  const ratesCustomPanel = panelHtml(ratesCustomAdmin, "rates");
  expect(ratesCustomPanel).toContain("Fallback");
  expect(ratesCustomPanel).toContain("Custom prices");
  expect(ratesCustomPanel).toContain("$0.025");
  expect(ratesCustomPanel).toContain("Change");
  expect(ratesCustomPanel).toContain("Remove");
  expect(ratesCustomPanel).toContain("Previous custom prices (1)");
  expect(ratesCustomPanel).toContain("Changed");
  expect(ratesCustomPanel).toContain('data-tone="success"');
  expect(ratesCustomPanel).toContain("Custom Bunny prices saved.");

  // Read-only viewers see the cards and history without Add / Change / Remove controls.
  const ratesCustomViewer = renderToStaticMarkup(
    <UsageDetails
      data={customPricedData}
      budgets={budgets}
      currentPeriodStart={start}
      pool=""
      tab="rates"
      onSelectTab={() => {}}
      editor={viewerEditor}
      dirty={() => {}}
      notice={null}
    />,
  );
  const viewerRatesPanel = panelHtml(ratesCustomViewer, "rates");
  expect(viewerRatesPanel).toContain("Custom prices");
  expect(viewerRatesPanel).not.toContain(">Add custom prices<");
  expect(viewerRatesPanel).not.toContain(">Change<");
  expect(viewerRatesPanel).not.toContain(">Remove<");

  // RateCardForm uses non-error info tone by default (never hardcoded data-tone="error"), omits "Saved cards cannot be edited", and prefills values when changing (converting memory to GB-hour).
  const addFormHtml = renderToStaticMarkup(
    <RateCardForm
      periodStart={start}
      hasExistingCards={false}
      defaultCard={bunnyDefaultRateCardFallback}
      editor={adminEditor}
    />,
  );
  expect(addFormHtml).toContain("Fill in Bunny&#x27;s standard prices");
  expect(addFormHtml).toContain('role="status" data-tone="info"');
  expect(addFormHtml).not.toContain('data-tone="error"');
  expect(addFormHtml).not.toContain("Saved cards cannot be edited");

  const replaceFormHtml = renderToStaticMarkup(
    <RateCardForm
      periodStart={start}
      hasExistingCards
      defaultCard={bunnyDefaultRateCardFallback}
      replacing={customPricedData.rateCards[0]}
      editor={adminEditor}
    />,
  );
  expect(replaceFormHtml).toContain("Change custom prices");
  expect(replaceFormHtml).toContain("Keep existing start");
  expect(replaceFormHtml).toContain('value="0.025"');
  expect(replaceFormHtml).toContain('value="0.0064"');
  expect(replaceFormHtml).toContain('value="0.015"');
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
    const body = url.startsWith("/v1/budgets")
      ? { period: { start, end }, budgets: [] }
      : unpricedData;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  try {
    const container = {
      hidden: false,
      querySelector: () => null,
      querySelectorAll: () => [],
    } as unknown as HTMLElement;
    const view = createUsage(container, {
      createContainerRoot: () => ({
        render(node) {
          lastRendered = node as ReactElement | null;
        },
        unmount() {},
      }),
    });
    view.setActive(true);
    view.show(
      {
        csrfToken: "csrf-token",
        capabilities: {
          installation: ["view-usage", "edit-budget-policy"],
          pool: ["view-usage"],
        },
      },
      [{ id: "pool-a", name: "Pool A" }],
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    const initialFetches = fetchCount;
    expect(initialFetches).toBeGreaterThanOrEqual(2);

    const findDetails = (
      node: unknown,
    ): {
      props: { inlineDirty?: () => void; editor: { discard: () => void } };
    } | null => {
      if (!node || typeof node !== "object") return null;
      const el = node as {
        type?: unknown;
        props?: {
          children?: unknown;
          inlineDirty?: () => void;
          editor?: { discard: () => void };
        };
      };
      if (el.type === UsageDetails)
        return el as {
          props: { inlineDirty?: () => void; editor: { discard: () => void } };
        };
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

test("UsageTable supports Group by Pool/Size drill-down and CSV/JSON exports include the size column", async () => {
  const { buildUsageCsv, buildUsageJson } = await import("./usage-model.ts");
  const slim: UsageTotals = {
    ...priced,
    runnerHours: 1,
    jobs: 4,
    coreHours: 0.5,
    ramGbHours: 1,
    egressGb: 0.1,
    expectedPodMinutes: 60,
    completePodMinutes: 60,
    cost: { cpu: 10_000, ram: 8_000, egress: 1_000, total: 19_000 },
  };
  const standard: UsageTotals = {
    ...priced,
    runnerHours: 1,
    jobs: 6,
    coreHours: 1.0,
    ramGbHours: 2,
    egressGb: 0.1,
    expectedPodMinutes: 60,
    completePodMinutes: 60,
    cost: { cpu: 20_000, ram: 16_000, egress: 1_000, total: 37_000 },
  };
  const poolA = {
    poolId: "pool-a",
    ...priced,
    jobs: 10,
    sizes: [
      { size: "Slim · 1 vCPU / 5 GiB", ...slim },
      { size: "Standard · 2 vCPU / 8 GiB", ...standard },
    ],
  };
  const est = {
    through: Date.UTC(2026, 10, 5),
    totals: { ...priced, jobs: 10 },
    pools: [poolA],
    sizes: [
      {
        size: "Slim · 1 vCPU / 5 GiB",
        ...slim,
        pools: [{ poolId: "pool-a", ...slim }],
      },
      {
        size: "Standard · 2 vCPU / 8 GiB",
        ...standard,
        pools: [{ poolId: "pool-a", ...standard }],
      },
    ],
    complete: true,
    forecast: null,
    forecastUnavailable: null,
    source: "validated-estimate" as const,
    measured: true,
    lastCollectedAt: Date.UTC(2026, 10, 5),
  };

  const byPoolHtml = renderToStaticMarkup(
    <UsageTable estimate={est} initialGroupBy="pool" />,
  );
  expect(byPoolHtml).toContain("Group by:");
  expect(byPoolHtml).toContain("Jobs");
  expect(byPoolHtml).toContain("pool-a");
  expect(byPoolHtml).toContain("Slim · 1 core / 5 GB");
  expect(byPoolHtml).toContain("Standard · 2 cores / 8 GB");
  expect(byPoolHtml).toContain("$0.019");
  expect(byPoolHtml).toContain("$0.037");
  expect(byPoolHtml).toContain("$0.056");

  const bySizeHtml = renderToStaticMarkup(
    <UsageTable estimate={est} initialGroupBy="size" />,
  );
  expect(bySizeHtml).toContain("Size / Pool");
  expect(bySizeHtml).toContain('aria-label="Costs by size"');
  expect(bySizeHtml).toContain("Slim · 1 core / 5 GB");
  expect(bySizeHtml).toContain("Standard · 2 cores / 8 GB");
  expect(bySizeHtml).toContain("pool-a");

  const report = {
    period: {
      start: Date.UTC(2026, 10, 1),
      end: Date.UTC(2026, 11, 1),
      current: true,
    },
    estimate: est,
  };
  const csv = buildUsageCsv(report);
  expect(csv).toContain(
    "Section,Scope,Size,Runner hours,Jobs,CPU hours,Memory GB-hours,Data sent out (GB),CPU (USD),Memory (USD),Data sent out (USD),Total (USD)",
  );
  expect(csv).toContain("pool-size,pool-a,Slim · 1 core / 5 GB,1.0000,4");
  expect(csv).toContain(
    "size,Standard · 2 cores / 8 GB,Standard · 2 cores / 8 GB,1.0000,6",
  );

  const json = JSON.parse(buildUsageJson(report)) as {
    pools: Array<{
      poolId: string;
      sizes: Array<{ size: string; jobs: number }>;
    }>;
    sizes: Array<{ size: string; jobs: number }>;
  };
  expect(json.pools[0]!.sizes.map((s) => [s.size, s.jobs])).toEqual([
    ["Slim · 1 vCPU / 5 GiB", 4],
    ["Standard · 2 vCPU / 8 GiB", 6],
  ]);
  expect(json.sizes.map((s) => [s.size, s.jobs])).toEqual([
    ["Slim · 1 vCPU / 5 GiB", 4],
    ["Standard · 2 vCPU / 8 GiB", 6],
  ]);
});

test("history exports the monthly and pool rows, marks the peak and compares adjacent months only", () => {
  const at = Date.UTC(2027, 0, 2, 1);
  const row = {
    runnerHours: 12.25,
    jobs: 3,
    jobMinutes: 42,
    peak: 4,
    peakAt: at,
    cost: 12_000_000,
    idleCost: 8_000_000,
    busyCost: 4_000_000,
    partial: false,
  };
  const prior = {
    ...row,
    peak: 3,
    peakAt: Date.UTC(2026, 11, 1),
    cost: 10_000_000,
    idleCost: null,
    busyCost: null,
  };
  const data: HistoryReport = {
    source: "unverified",
    months: [
      { ...row, month: "2027-01", pools: [{ ...row, poolId: "=A,B" }] },
      { ...prior, month: "2026-12", pools: [{ ...prior, poolId: "=A,B" }] },
      {
        ...prior,
        month: "2026-10",
        partial: true,
        peak: null,
        peakAt: null,
        cost: null,
        pools: [],
      },
    ],
    series: [
      { at: prior.peakAt, count: 3 },
      { at, count: 4 },
    ],
  };
  const html = renderToStaticMarkup(
    <UsageHistoryPanel data={data} open={() => {}} />,
  );
  for (const text of [
    "2027-01",
    "12.25",
    "42",
    "Peak 4",
    "2027-01-02 01:00",
    "+$2.00",
    "Partial",
    "Pools in 2027-01",
    "Open 2027-01 overview",
    "<circle",
    "<title>2027-01-02 01:00 UTC · 4 running</title>",
  ])
    expect(html).toContain(text);
  const csv = buildUsageHistoryCsv(data).trim().split("\r\n");
  expect(csv).toHaveLength(6);
  expect(csv[1]).toBe(
    "2027-01,,12.2500,3,42.0000,4,2027-01-02 01:00,12.000000,2.000000,8.000000,4.000000,Complete",
  );
  expect(csv[2]).toBe(csv[1]!.replace(",,", ',"\'=A,B",'));
  expect(csv[3]).toContain("10.000000,,,,Complete");
  expect(csv[5]).toEndWith(",,,,,,,Partial");
});

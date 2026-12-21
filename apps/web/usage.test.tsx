import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { UsageTotals } from "../../packages/control/budget/usage.ts";
import type { BudgetView } from "./usage-model.ts";
import {
  BudgetRunwayStrip,
  createUsage,
  DailySpendChart,
  idleCostQuery,
  idleCostRange,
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
import { Budgets } from "./budgets.tsx";
import { RateCardForm, PriceSettings } from "./bunny-prices.tsx";
import { bunnyDefaultRateCardFallback } from "./usage-model.ts";
import { queries } from "./queries.ts";
import { buildPoolLeaderboard, poolIdleTotal } from "./savings-model.ts";
import type { ReactElement } from "react";

/** Table body rows with whether each uses the group row style. */
function bodyRows(html: string) {
  return (html.split("<tbody")[1]?.split("</tbody>")[0] ?? "")
    .split("</tr>")
    .filter((row) => row.includes("<tr"))
    .map((row) => ({
      group: /<tr[^>]*data-variant="group"/.test(row),
      text: row.replace(/<[^>]*>/g, " ").replace(/\s+/g, " "),
    }));
}

const volumeEstimate = {
  from: Date.UTC(2026, 10, 1),
  through: Date.UTC(2026, 10, 5),
  gbHours: 720,
  costMicrodollars: 100_000,
  microdollarsPerGbMonth: 100_000,
  unknownApps: 1,
};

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
  expect(html.match(/No Bunny prices cover this usage/g)).toHaveLength(1);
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
  expect(html.match(/No price set/g)).toHaveLength(1);
  expect(html.match(/—/g)).toHaveLength(1);
  expect(html).toContain("2 runner hours without prices.");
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
  expect(html).toContain("No runner measurements to price yet");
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
  expect(anomalyHtml).toContain("2026-11-08 UTC");
  expect(anomalyHtml).toContain("2.4×");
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
  expect(runwayHtml).toContain("$100.00");
  expect(runwayHtml).toContain("Projected overrun $50.00");
  expect(runwayHtml).toContain("10 days");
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
  expect(nullDaysHtml).toContain("Projected overrun $50.00");
  expect(nullDaysHtml).toContain("No daily spending");
  expect(nullDaysHtml).not.toContain("running out");
  expect(nullDaysHtml).not.toContain(">0 days<");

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
  // A labelled Y axis from $0 to a round top above the $2.40 peak.
  expect(chartHtml.match(/data-axis-tick=/g)).toHaveLength(4);
  for (const label of ["$0.00", "$1.00", "$2.00", "$3.00"])
    expect(chartHtml).toContain(">" + label + "</text>");

  const regionsHtml = renderToStaticMarkup(
    <RegionalUsageTable regions={usageData.estimate.regions!} priced />,
  );
  expect(regionsHtml).toContain("Costs by region");
  expect(regionsHtml).toContain("Europe and North America");
  expect(regionsHtml).toContain("Asia and Oceania");
  expect(regionsHtml).toContain("$0.03/GB");
  // Each priced region's share of regional spend: $0.06 of $0.08 and $0.03 of $0.08.
  expect(regionsHtml).toContain(">Share of spend</th>");
  expect(regionsHtml.match(/data-slot="share-bar"/g)).toHaveLength(2);
  expect(regionsHtml).toContain("<span>69.1%</span>");
  expect(regionsHtml).toContain("<span>30.9%</span>");

  // Unpriced regional breakdown omits the Estimated cost column rather than filling it with dashes.
  const unpricedRegionsHtml = renderToStaticMarkup(
    <RegionalUsageTable regions={usageData.estimate.regions!} priced={false} />,
  );
  expect(unpricedRegionsHtml).not.toContain("Estimated cost");
  expect(unpricedRegionsHtml).not.toContain("Share of spend");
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
  expect(tabsHtml).not.toContain("budgets");
  expect(tabsHtml.match(/role="tab"/g)).toHaveLength(4);
  expect(tabsHtml).not.toContain('href="#/usage/rates"');
  expect(tabsHtml).toMatch(
    /id="usage-tab-by-pool" role="tab"[^>]*href="#\/usage\/by-pool" aria-selected="true"/,
  );

  // Fresh install Overview: no unpriced banner; costs, forecast, burn rate, daily spend, and Bunny default label render immediately.
  const overviewDefault = renderToStaticMarkup(
    <UsageDetails
      data={defaultPricedData}
      budgets={budgets}
      pool=""
      tab="overview"
    />,
  );
  expect(overviewDefault).not.toContain("Monthly budgets");
  expect(overviewDefault).not.toContain("Usage isn’t priced yet.");
  expect(overviewDefault).not.toContain("Set up rates");
  expect(overviewDefault).toContain("Idle cost");
  expect(overviewDefault).toContain("Estimated month to date");
  expect(overviewDefault).toContain("$50.00");
  expect(overviewDefault).toContain("Projected month");
  expect(overviewDefault).toContain("$120.00");
  expect(overviewDefault).toContain("Priced with Bunny standard prices");
  expect(overviewDefault).toContain("Spending pace and budget");
  expect(overviewDefault).toContain("Daily spending (UTC)");

  const bunnyReported = renderToStaticMarkup(
    <UsageDetails
      data={{
        ...defaultPricedData,
        provider: { ...defaultPricedData.provider, monthlyCost: 0.586 },
        volumeEstimate,
      }}
      budgets={budgets}
      pool=""
      tab="overview"
    />,
  );
  expect(bunnyReported).toContain("Bunny reported");
  expect(bunnyReported).toContain(">$0.59<");
  expect(bunnyReported).toContain("Volume estimate");
  expect(bunnyReported).toContain(">$0.10<");
  expect(bunnyReported).toContain("720 GB-hours · gaps");

  // The Prices editor moved out of Costs and still shows the default source and rates.
  expect(overviewDefault).not.toContain("Add custom prices");
  const ratesDefaultPanel = renderToStaticMarkup(
    <PriceSettings
      data={defaultPricedData}
      session={adminEditor.session}
      reload={async () => true}
    />,
  );
  expect(ratesDefaultPanel).toContain("Bunny standard prices");
  // Standard prices sit in the shared styled disclosure, collapsed by default.
  expect(ratesDefaultPanel).toMatch(
    /data-state="closed" data-slot="disclosure"[^]*?<span class="wrap-anywhere">Bunny standard prices · Active<\/span>/,
  );
  expect(ratesDefaultPanel).toContain("Active");
  expect(ratesDefaultPanel).toContain("Verified 2026-12-14");
  expect(ratesDefaultPanel).toContain(
    "https://bunny.net/docs/magic-containers/pricing",
  );
  expect(ratesDefaultPanel).toContain("$0.02");
  expect(ratesDefaultPanel).toContain("$0.005");
  for (const price of ["$0.01", "$0.03", "$0.045", "$0.06"])
    expect(ratesDefaultPanel).toContain(price);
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
      pool=""
      tab="overview"
    />,
  );
  expect(overviewMixed).toContain(
    "Priced with Bunny standard &amp; custom prices",
  );

  const ratesCustomPanel = renderToStaticMarkup(
    <PriceSettings
      data={customPricedData}
      session={adminEditor.session}
      reload={async () => true}
    />,
  );
  const stalePanel = renderToStaticMarkup(
    <PriceSettings
      stale
      data={customPricedData}
      session={adminEditor.session}
      reload={async () => true}
    />,
  );
  for (const action of ["Add custom prices", "Change", "Remove"]) {
    const buttons = (html: string) =>
      html
        .match(/<button\b[^>]*>[\s\S]*?<\/button>/g)
        ?.find((button) => button.includes(">" + action + "<"));
    expect(buttons(stalePanel)).toContain(' disabled=""');
    expect(buttons(ratesCustomPanel)).not.toContain(' disabled=""');
  }
  expect(ratesCustomPanel).toContain("Fallback");
  expect(ratesCustomPanel).toContain("Custom prices");
  expect(ratesCustomPanel).toContain("$0.025");
  expect(ratesCustomPanel).toContain("Change");
  expect(ratesCustomPanel).toContain("Remove");
  expect(ratesCustomPanel).toContain("Previous custom prices (1)");
  expect(ratesCustomPanel).toContain("Changed");
  const viewerRatesPanel = renderToStaticMarkup(
    <PriceSettings
      data={customPricedData}
      session={viewerEditor.session}
      reload={async () => true}
    />,
  );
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
      pending={false}
      save={() => {}}
      cancel={() => {}}
    />,
  );
  expect(addFormHtml).toContain("Fill in Bunny&#x27;s standard prices");
  expect(addFormHtml).toContain('data-slot="form-field"');
  expect(addFormHtml).not.toContain('data-tone="error"');
  expect(addFormHtml).not.toContain("Saved cards cannot be edited");

  const replaceFormHtml = renderToStaticMarkup(
    <RateCardForm
      periodStart={start}
      hasExistingCards
      defaultCard={bunnyDefaultRateCardFallback}
      replacing={customPricedData.rateCards[0]}
      pending={false}
      save={() => {}}
      cancel={() => {}}
    />,
  );
  expect(replaceFormHtml).toContain("Change custom prices");
  expect(replaceFormHtml).toContain("Keep existing start");
  expect(replaceFormHtml).toContain('value="0.025"');
  expect(replaceFormHtml).toContain('value="0.0064"');
  expect(replaceFormHtml).toContain('value="0.015"');
});

test("background refresh does not clobber dirty budget dialogs", async () => {
  const start = Date.UTC(2026, 10, 1);
  const end = Date.UTC(2026, 11, 1);
  let lastRendered: ReactElement | null = null;
  let nextRender: (() => void) | undefined;
  const rendered = () =>
    new Promise<void>((resolve) => {
      nextRender = resolve;
    });
  let fetchCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetchCount++;
    const url = String(input);
    expect(url).toBe("/v1/budgets");
    const body = { period: { start, end }, budgets: [] };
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
          nextRender?.();
          nextRender = undefined;
        },
        unmount() {},
      }),
    });
    view.setTab("budgets");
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
    await rendered();
    const initialFetches = fetchCount;
    expect(initialFetches).toBe(1);

    const findDetails = (
      node: unknown,
    ): {
      props: { editor: { open: () => void; discard: () => void } };
    } | null => {
      if (!node || typeof node !== "object") return null;
      const el = node as {
        type?: unknown;
        props?: {
          children?: unknown;
          dirty?: () => void;
          editor?: { discard: () => void };
        };
      };
      if (el.type === Budgets)
        return el as {
          props: { editor: { open: () => void; discard: () => void } };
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
    details!.props.editor.open();
    view.invalidatePrices();
    view.refresh();
    expect(fetchCount).toBe(initialFetches);
    details?.props.editor.discard();
    expect(findDetails(lastRendered)).toBeNull();
    await rendered();
    expect(fetchCount).toBe(initialFetches + 1);
    expect(findDetails(lastRendered)).not.toBeNull();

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
  expect(byPoolHtml).toContain("Group costs by");
  expect(byPoolHtml).toContain("Jobs");
  expect(byPoolHtml).toContain("pool-a");
  expect(byPoolHtml).toContain("Slim · 1 core / 5 GB");
  expect(byPoolHtml).toContain("Standard · 2 cores / 8 GB");
  // Rows and the pool total round separately from precise microdollars.
  expect(byPoolHtml).toContain(">$0.02<");
  expect(byPoolHtml).toContain(">$0.04<");
  expect(byPoolHtml).toContain(">$0.06<");
  expect(byPoolHtml).not.toContain("$0.019");

  const bySizeHtml = renderToStaticMarkup(
    <UsageTable estimate={est} initialGroupBy="size" />,
  );
  expect(bySizeHtml).toContain("Size and pool");
  expect(bySizeHtml).toContain('aria-label="Costs by size"');
  expect(bySizeHtml).toContain("Slim · 1 core / 5 GB");
  expect(bySizeHtml).toContain("Standard · 2 cores / 8 GB");
  expect(bySizeHtml).toContain("pool-a");

  // Parent rows use the shared group row shading; child rows stay plain.
  expect(bodyRows(byPoolHtml).map(({ group }) => group)).toEqual([
    true,
    false,
    false,
  ]);
  expect(bodyRows(byPoolHtml)[0]?.text).toContain("pool-a");
  expect(bodyRows(bySizeHtml).map(({ group }) => group)).toEqual([
    true,
    false,
    true,
    false,
  ]);
  expect(bodyRows(bySizeHtml)[0]?.text).toContain("Slim · 1 core / 5 GB");

  const report = {
    period: {
      start: Date.UTC(2026, 10, 1),
      end: Date.UTC(2026, 11, 1),
      current: true,
    },
    estimate: est,
    volumeEstimate,
  };
  const csv = buildUsageCsv(report);
  expect(csv.split("\n")[1]).toEndWith(",0.056000,720.0000,0.100000,1");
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
  expect(json).toMatchObject({ volumeEstimate });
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
    "Usage",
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
  // Collapsed months list no child rows, so none is shaded as a parent.
  expect(html).not.toContain('data-variant="group"');
  const csv = buildUsageHistoryCsv(data).trim().split("\r\n");
  expect(csv).toHaveLength(6);
  expect(csv[1]).toBe(
    "2027-01,,12.2500,3,42.0000,4,2027-01-02 01:00,12.000000,2.000000,8.000000,4.000000,Complete",
  );
  expect(csv[2]).toBe(csv[1]!.replace(",,", ',"\'=A,B",'));
  expect(csv[3]).toContain("10.000000,,,,Complete");
  expect(csv[5]).toEndWith(",,,,,,,Partial");
});

const withCost = (total: number): UsageTotals => ({
  ...priced,
  cost: { cpu: total, ram: 0, egress: 0, total },
});

test("pool and size cost rows show each row's share of spend, adding up to 100%", () => {
  const poolA = {
    poolId: "pool-a",
    ...withCost(30_000),
    sizes: [
      { size: "small", ...withCost(20_000) },
      { size: "large", ...withCost(10_000) },
    ],
  };
  const poolB = { poolId: "pool-b", ...withCost(10_000) };
  const table = estimate([poolA, poolB], withCost(40_000));
  const html = renderToStaticMarkup(<UsageTable estimate={table} />);
  expect(html).toContain(">Share of spend</th>");
  // Pool rows, then pool-a's size rows, as shares of all spend; the totals row has none.
  expect(
    [...html.matchAll(/data-slot="share-bar"[^>]*><span>([^<]+)</g)].map(
      (match) => match[1],
    ),
  ).toEqual(["75%", "50%", "25%", "25%"]);
  const bySize = renderToStaticMarkup(
    <UsageTable estimate={table} initialGroupBy="size" />,
  );
  expect(
    [...bySize.matchAll(/data-slot="share-bar"[^>]*><span>([^<]+)</g)].map(
      (match) => match[1],
    ),
  ).toContain("33.3%");
});

test("current month overview shows idle cost so far as the per-pool sum Savings uses, and a projection with its measured share", async () => {
  const day = 86_400_000;
  const start = Date.UTC(2026, 10, 1);
  const end = Date.UTC(2026, 11, 1);
  const through = start + 10 * day + 3 * 3_600_000;
  const days = Array.from({ length: 10 }, (_, index) => ({
    dayStart: start + index * day,
    ...priced,
    cost: { cpu: 2_000_000, ram: 0, egress: 0, total: 2_000_000 },
  }));
  const poolIds = ["pool-a", "pool-b", "pool-c"];
  const data: UsageResponse = {
    period: { start, end, current: true },
    estimate: {
      through,
      totals: {
        ...priced,
        expectedPodMinutes: 1_000,
        completePodMinutes: 860,
        cost: { cpu: 21_000_000, ram: 0, egress: 0, total: 21_000_000 },
      },
      pools: poolIds.map((poolId) => ({ poolId, ...priced })),
      days,
      complete: false,
      pricingSource: "default",
      forecast: null,
      forecastUnavailable: "insufficient-coverage",
      source: "unverified",
      measured: true,
      lastCollectedAt: through,
    },
    rateCards: [],
    provider: { monthlyCost: null, apps: 0, observedAt: null, note: "" },
    assumptions: [],
  };
  const range = idleCostRange(data);
  expect(range).toEqual({ from: start, to: through });
  const query = idleCostQuery("", range.from, range.to);
  // The same per-pool request Savings makes, not the fleet group that drops every interval one pool missed.
  const originalFetch = globalThis.fetch;
  let requested = "";
  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    requested = String(input);
    return Response.json({});
  }, originalFetch);
  try {
    await query.queryFn({ signal: new AbortController().signal });
  } finally {
    globalThis.fetch = originalFetch;
  }
  const params = new URLSearchParams(requested.split("?")[1]);
  expect(params.get("group")).toBe("pool");
  expect(params.get("metrics")).toBe("idleCost");
  const idleCost = (series: Record<string, Array<number | null>>) => ({
    from: range.from,
    to: range.to,
    width: 7_200_000,
    current: Object.entries(series).map(([id, values]) => ({
      id,
      label: id,
      points: values.map((value, index) => ({
        at: start + index * 7_200_000,
        value,
        samples: value === null ? 0 : 1,
      })),
    })),
    previous: null,
    events: [],
    moreEvents: false,
    rateCardMissing: false,
  });
  const idleReport = (series: Record<string, Array<number | null>>) => ({
    reports: { idleCost: idleCost(series) },
    seriesLimited: [],
    events: [],
    moreEvents: false,
  });
  const overview = (usage = data) =>
    renderToStaticMarkup(
      <UsageDetails data={usage} budgets={null} pool="" tab="overview" />,
    );
  try {
    expect(overview()).toContain("Loading idle cost…");
    // pool-a has a gap in its second interval and pool-c has no idle reading yet.
    const series = { "pool-a": [1.5, null, 0.25], "pool-b": [0.5] };
    queries.setQueryData(query.queryKey, idleReport(series));
    const html = overview();
    expect(html).toContain("Idle cost month to date");
    expect(html).toContain(">$2.25<");
    expect(html).toContain("Sum of 2 of 3 pools");
    expect(html).not.toContain("Partial month");
    // Savings totals the same per-pool rows to the same amount.
    const savingsRows = buildPoolLeaderboard(
      poolIds.map((id) => ({ id, name: id, region: "DE" })) as never,
      { idleCost: idleCost(series) },
    );
    expect(poolIdleTotal(savingsRows)).toEqual({
      amount: 2.25,
      pools: 2,
      listed: 3,
    });
    // Gaps block the manager's forecast, so the measured pace projects $21 + $2/day × 19.875 days.
    expect(html).toContain("Projected month");
    expect(html).toContain(">$60.75<");
    expect(html).toContain("86% measured");
    expect(html).not.toContain("measurement gaps");
    // Below 75% measured, a pace would run low, so the card stays blank and says why.
    const gappy = overview({
      ...data,
      estimate: {
        ...data.estimate,
        totals: { ...data.estimate.totals, completePodMinutes: 700 },
      },
    });
    expect(gappy).not.toContain(">$60.75<");
    expect(gappy).toContain("Too many measurement gaps · 70% measured");
    expect(gappy).toContain(
      'aria-label="A projection needs at least 75% of runner time measured."',
    );
    // No idle time was measured yet: the card says why it is blank.
    queries.setQueryData(
      query.queryKey,
      idleReport({ "pool-a": [null, null] }),
    );
    expect(overview()).toContain("No activity records yet");
  } finally {
    queries.removeQueries({ queryKey: ["manager-usage"] });
  }
  // Without a complete measured day there is no pace to project from.
  const firstDay = overview({
    ...data,
    estimate: { ...data.estimate, days: [], forecastUnavailable: null },
  });
  expect(firstDay).toContain("Needs one measured full day");
  queries.removeQueries({ queryKey: ["manager-usage"] });
});

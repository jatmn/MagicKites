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
import { analyticsReport, analyticsSeries } from "./tests/analytics-report.ts";
import { reactElements } from "./tests/find-react-element.ts";
import { hides, shows } from "./tests/markup.ts";

const day = 86_400_000;
const start = Date.UTC(2026, 10, 1);
const end = Date.UTC(2026, 11, 1);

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
  from: start,
  through: start + 4 * day,
  gbHours: 720,
  costMicrodollars: 100_000,
  microdollarsPerGbMonth: 100_000,
  unknownApps: 1,
};

const cost = (cpu: number, ram: number, egress: number) => ({
  cpu,
  ram,
  egress,
  total: cpu + ram + egress,
});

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
  cost: cost(0, 0, 0),
};
const priced: UsageTotals = {
  ...unpriced,
  unpricedPodMinutes: 0,
  pricedMinutes: { any: 120, cpu: 120, ram: 120, egress: 120 },
  cost: cost(30_000, 24_000, 2_000),
};
const sum = (first: UsageTotals, second: UsageTotals): UsageTotals => ({
  ...first,
  runnerHours: first.runnerHours + second.runnerHours,
  expectedPodMinutes: first.expectedPodMinutes + second.expectedPodMinutes,
  unpricedPodMinutes: first.unpricedPodMinutes + second.unpricedPodMinutes,
  pricedMinutes: { any: 120, cpu: 120, ram: 120, egress: 120 },
  cost: priced.cost,
});
const tableEstimate = (
  pools: Array<{ poolId: string } & UsageTotals>,
  totals: UsageTotals,
) => ({ pools, totals }) as Parameters<typeof UsageTable>[0]["estimate"];

type Estimate = UsageResponse["estimate"];

/** A measured November 2026 usage reply; each test names its totals, pools and forecast. */
const monthUsage = (
  estimate: Partial<Estimate> & Pick<Estimate, "through" | "totals" | "pools">,
  response: Partial<UsageResponse> = {},
): UsageResponse => ({
  period: { start, end, current: true },
  estimate: {
    complete: true,
    forecast: null,
    forecastUnavailable: null,
    source: "validated-estimate",
    measured: true,
    lastCollectedAt: estimate.through,
    ...estimate,
  },
  rateCards: [],
  provider: { monthlyCost: null, apps: 0, observedAt: null, note: "" },
  assumptions: [],
  ...response,
});

const budget = (
  scope: BudgetView["scope"],
  mode: "warn" | "block",
  limitMicrodollars: number,
  spendMicrodollars: number,
  coveredThroughMs: number,
): BudgetView => ({
  scope,
  policy: {
    revision: 1,
    mode,
    limitMicrodollars,
    reserveMicrodollars: 0,
    warningMicrodollars: null,
    runnerAllowanceMicrodollars: 0,
  },
  hold: null,
  effectiveAllowanceMicrodollars: 0,
  holdGeneration: 0,
  usage: {
    spendMicrodollars,
    coveredThroughMs,
    complete: true,
    source: "validated-estimate",
  },
  usageStatus: "fresh",
  warning: false,
  headroomMicrodollars: limitMicrodollars - spendMicrodollars,
  exhausted: false,
});

type TableProps = Parameters<typeof UsageTable>[0];

const renderTable = (
  estimate: TableProps["estimate"],
  initialGroupBy?: TableProps["initialGroupBy"],
) =>
  renderToStaticMarkup(
    <UsageTable
      estimate={estimate}
      {...(initialGroupBy && { initialGroupBy })}
    />,
  );

const renderOverview = (
  data: UsageResponse,
  budgets: BudgetView[] | null = null,
) =>
  renderToStaticMarkup(
    <UsageDetails data={data} budgets={budgets} pool="" tab="overview" />,
  );

/** Shares of spend in row order. */
const shares = (html: string) =>
  [...html.matchAll(/data-slot="share-bar"[^>]*><span>([^<]+)</g)].map(
    (match) => match[1],
  );

test("usage without prices says so once instead of filling cost cells with dashes", () => {
  const html = renderTable(
    tableEstimate([{ poolId: "pool-a", ...unpriced }], unpriced),
  );
  hides(html, ">Total</th>", "—");
  expect(html.match(/No Bunny prices cover this usage/g)).toHaveLength(1);
});

test("an unpriced pool beside a priced one gets one note in its row", () => {
  const html = renderTable(
    tableEstimate(
      [
        { poolId: "pool-a", ...priced },
        { poolId: "pool-b", ...unpriced },
      ],
      sum(priced, unpriced),
    ),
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
  const html = renderTable(
    tableEstimate([{ poolId: "pool-a", ...unmeasured }], unmeasured),
  );
  expect(html).toContain("No runner measurements to price yet");
  expect(html).not.toContain("no Bunny prices");
});

test("renders spend anomaly banner, budget runway overrun warning, daily spend bars, and regional breakdown", () => {
  const through = start + 10 * day;

  const anomaly = {
    spendMicrodollars: 2_400_000,
    baselineAverageMicrodollars: 1_000_000,
    deltaMicrodollars: 1_400_000,
    multiplier: 2.4,
  };
  const anomalyHtml = renderToStaticMarkup(
    <SpendAnomalyBanner
      anomaly={{ ...anomaly, dayStart: start + 7 * day, baselineDays: 7 }}
    />,
  );
  shows(anomalyHtml, "2026-11-08 UTC", "2.4×", "$2.40", "+$1.40");

  const forecast = {
    monthEndMicrodollars: 150_000_000,
    lookbackDays: 7,
    dailyAverageMicrodollars: 5_000_000,
  };
  const usageData = monthUsage({
    through,
    totals: { ...priced, cost: cost(30_000_000, 15_000_000, 5_000_000) },
    pools: [{ poolId: "pool-a", ...priced }],
    regions: [
      { region: "DE", ...priced, egressGb: 2.5 },
      {
        region: "SG",
        ...priced,
        egressGb: 1.2,
        cost: cost(10_000, 10_000, 5_000),
      },
    ],
    days: [
      { dayStart: start, ...priced, cost: cost(800_000, 100_000, 100_000) },
      {
        dayStart: start + day,
        ...priced,
        cost: cost(2_000_000, 300_000, 100_000),
      },
    ],
    forecast,
  });
  const fleetBudget = budget(
    { kind: "fleet" },
    "block",
    100_000_000,
    50_000_000,
    through,
  );
  const renderRunway = (data: UsageResponse) =>
    renderToStaticMarkup(
      <BudgetRunwayStrip data={data} budget={fleetBudget} />,
    );

  const runwayHtml = renderRunway(usageData);
  shows(runwayHtml, "$5.00/day", "Over pace", "$100.00");
  shows(runwayHtml, "Projected overrun $50.00", "10 days");
  // When burn rate is 0 but month-end projection exceeds limit, daysUntilExhaustion is null and must not format as 0 days.
  const nullDaysHtml = renderRunway({
    ...usageData,
    estimate: {
      ...usageData.estimate,
      forecast: { ...forecast, dailyAverageMicrodollars: 0 },
    },
  });
  shows(nullDaysHtml, "Projected overrun $50.00", "No daily spending");
  hides(nullDaysHtml, "running out", ">0 days<");

  const chartHtml = renderToStaticMarkup(
    <DailySpendChart
      days={usageData.estimate.days!}
      anomaly={{ ...anomaly, dayStart: start + day, baselineDays: 1 }}
    />,
  );
  shows(chartHtml, "Daily spending (UTC)", 'data-anomaly="true"');
  shows(chartHtml, "2026-11-02 UTC");
  // A labelled Y axis from $0 to a round top above the $2.40 peak.
  expect(chartHtml.match(/data-axis-tick=/g)).toHaveLength(4);
  for (const label of ["$0.00", "$1.00", "$2.00", "$3.00"])
    expect(chartHtml).toContain(">" + label + "</text>");

  const regionsHtml = renderToStaticMarkup(
    <RegionalUsageTable regions={usageData.estimate.regions!} priced />,
  );
  shows(regionsHtml, "Costs by region", "Europe and North America");
  shows(regionsHtml, "Asia and Oceania", "$0.03/GB");
  // Each priced region's share of regional spend: $0.06 of $0.08 and $0.03 of $0.08.
  expect(regionsHtml).toContain(">Share of spend</th>");
  expect(regionsHtml.match(/data-slot="share-bar"/g)).toHaveLength(2);
  shows(regionsHtml, "<span>69.1%</span>", "<span>30.9%</span>");

  // Unpriced regional breakdown omits the Estimated cost column rather than filling it with dashes.
  const unpricedRegionsHtml = renderToStaticMarkup(
    <RegionalUsageTable regions={usageData.estimate.regions!} priced={false} />,
  );
  hides(unpricedRegionsHtml, "Estimated cost", "Share of spend");
  shows(unpricedRegionsHtml, "core-h", "GB-h");
});

const usageSession = (extra: string[] = []) => ({
  csrfToken: "csrf-token",
  capabilities: {
    installation: ["view-usage", ...extra],
    pool: ["view-usage", ...extra],
  },
});

test("UsageDetails splits monthly sections into tabs, prices immediately with Bunny default rates, and renders custom rate card management & history", () => {
  const through = start + 5 * day;

  const admin = usageSession(["edit-budget-policy", "release-hold"]);
  const renderPrices = (
    data: UsageResponse,
    props: Partial<Parameters<typeof PriceSettings>[0]> = {},
  ) =>
    renderToStaticMarkup(
      <PriceSettings
        data={data}
        session={admin}
        reload={async () => true}
        {...props}
      />,
    );

  const budgets = [
    budget({ kind: "fleet" }, "warn", 100_000_000, 50_000_000, through),
    budget(
      { kind: "pool", poolId: "pool-a" },
      "block",
      40_000_000,
      20_000_000,
      through,
    ),
  ];

  // Fresh install: zero custom cards, priced immediately by built-in Bunny default rates.
  const defaultPricedData = monthUsage(
    {
      through,
      totals: { ...priced, cost: cost(30_000_000, 15_000_000, 5_000_000) },
      pools: [{ poolId: "pool-a", ...priced }],
      regions: [{ region: "DE", ...priced, egressGb: 1.5 }],
      days: [
        { dayStart: start, ...priced, cost: cost(800_000, 100_000, 100_000) },
      ],
      pricingSource: "default",
      forecast: {
        monthEndMicrodollars: 120_000_000,
        lookbackDays: 5,
        dailyAverageMicrodollars: 4_000_000,
      },
    },
    {
      defaultRateCard: bunnyDefaultRateCardFallback,
      rateCardHistory: [],
      provider: {
        monthlyCost: null,
        apps: 0,
        observedAt: null,
        note: "Provider note",
      },
      assumptions: ["Assumption A"],
    },
  );

  // Tab bar renders all 5 URL-linked tabs.
  const tabsHtml = renderToStaticMarkup(
    <UsageTabs activeTab="by-pool" onSelectTab={() => {}} />,
  );
  shows(tabsHtml, 'role="tablist"', 'href="#/usage/overview"');
  shows(tabsHtml, 'href="#/usage/history"', 'href="#/usage/by-pool"');
  shows(tabsHtml, 'href="#/usage/by-region"');
  hides(tabsHtml, "budgets");
  expect(tabsHtml.match(/role="tab"/g)).toHaveLength(4);
  expect(tabsHtml).not.toContain('href="#/usage/rates"');
  expect(tabsHtml).toMatch(
    /id="usage-tab-by-pool" role="tab"[^>]*href="#\/usage\/by-pool" aria-selected="true"/,
  );

  // Fresh install Overview: no unpriced banner; costs, forecast, burn rate, daily spend, and Bunny default label render immediately.
  const overviewDefault = renderOverview(defaultPricedData, budgets);
  hides(overviewDefault, "Monthly budgets", "Usage isn’t priced yet.");
  hides(overviewDefault, "Set up rates");
  shows(overviewDefault, "Idle cost", "Estimated month to date", "$50.00");
  shows(overviewDefault, "Projected month", "$120.00");
  shows(overviewDefault, "Priced with Bunny standard prices");
  shows(overviewDefault, "Spending pace and budget", "Daily spending (UTC)");

  const bunnyReported = renderOverview(
    {
      ...defaultPricedData,
      provider: { ...defaultPricedData.provider, monthlyCost: 0.586 },
      volumeEstimate,
    },
    budgets,
  );
  shows(bunnyReported, "Bunny reported", ">$0.59<", "Volume estimate");
  shows(bunnyReported, ">$0.10<", "720 GB-hours · gaps");

  // The Prices editor moved out of Costs and still shows the default source and rates.
  expect(overviewDefault).not.toContain("Add custom prices");
  const ratesDefaultPanel = renderPrices(defaultPricedData);
  expect(ratesDefaultPanel).toContain("Bunny standard prices");
  // Standard prices sit in the shared styled disclosure, collapsed by default.
  expect(ratesDefaultPanel).toMatch(
    /data-state="closed" data-slot="disclosure"[^]*?<span class="wrap-anywhere">Bunny standard prices · Active<\/span>/,
  );
  shows(ratesDefaultPanel, "Active", "Verified 2026-12-14");
  shows(ratesDefaultPanel, "https://bunny.net/docs/magic-containers/pricing");
  shows(ratesDefaultPanel, "$0.02", "$0.005", "$0.01", "$0.03", "$0.045");
  shows(ratesDefaultPanel, "$0.06", "Add custom prices");
  hides(ratesDefaultPanel, "Saved cards cannot be edited");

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

  const overviewMixed = renderOverview(customPricedData, budgets);
  shows(overviewMixed, "Priced with Bunny standard &amp; custom prices");

  const ratesCustomPanel = renderPrices(customPricedData);
  const stalePanel = renderPrices(customPricedData, { stale: true });
  for (const action of ["Add custom prices", "Change", "Remove"]) {
    const buttons = (html: string) =>
      html
        .match(/<button\b[^>]*>[\s\S]*?<\/button>/g)
        ?.find((button) => button.includes(">" + action + "<"));
    expect(buttons(stalePanel)).toContain(' disabled=""');
    expect(buttons(ratesCustomPanel)).not.toContain(' disabled=""');
  }
  shows(ratesCustomPanel, "Fallback", "Custom prices", "$0.025", "Change");
  shows(ratesCustomPanel, "Remove", "Previous custom prices (1)", "Changed");
  const viewerRatesPanel = renderPrices(customPricedData, {
    session: usageSession(),
  });
  shows(viewerRatesPanel, "Custom prices");
  hides(viewerRatesPanel, ">Add custom prices<", ">Change<", ">Remove<");

  // RateCardForm uses non-error info tone by default (never hardcoded data-tone="error"), omits "Saved cards cannot be edited", and prefills values when changing (converting memory to GB-hour).
  const renderForm = (
    props: Pick<
      Parameters<typeof RateCardForm>[0],
      "hasExistingCards" | "replacing"
    >,
  ) =>
    renderToStaticMarkup(
      <RateCardForm
        periodStart={start}
        defaultCard={bunnyDefaultRateCardFallback}
        pending={false}
        save={() => {}}
        cancel={() => {}}
        {...props}
      />,
    );
  const addFormHtml = renderForm({ hasExistingCards: false });
  shows(addFormHtml, "Fill in Bunny&#x27;s standard prices");
  shows(addFormHtml, 'data-slot="form-field"');
  hides(addFormHtml, 'data-tone="error"', "Saved cards cannot be edited");

  const replaceFormHtml = renderForm({
    hasExistingCards: true,
    replacing: customPricedData.rateCards[0],
  });
  shows(replaceFormHtml, "Change custom prices", "Keep existing start");
  shows(replaceFormHtml, 'value="0.025"', 'value="0.0064"', 'value="0.015"');
});

test("background refresh does not clobber dirty budget dialogs", async () => {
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

    const findDetails = () => {
      for (const element of reactElements(lastRendered))
        if (element.type === Budgets)
          return element.props as {
            editor: { open: () => void; discard: () => void };
          };
      return null;
    };

    const details = findDetails();
    expect(details).not.toBeNull();
    details!.editor.open();
    view.invalidatePrices();
    view.refresh();
    expect(fetchCount).toBe(initialFetches);
    details?.editor.discard();
    expect(findDetails()).toBeNull();
    await rendered();
    expect(fetchCount).toBe(initialFetches + 1);
    expect(findDetails()).not.toBeNull();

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
    cost: cost(10_000, 8_000, 1_000),
  };
  const standard: UsageTotals = {
    ...slim,
    jobs: 6,
    coreHours: 1.0,
    ramGbHours: 2,
    cost: cost(20_000, 16_000, 1_000),
  };
  const slimSize = { size: "Slim · 1 vCPU / 5 GiB", ...slim };
  const standardSize = { size: "Standard · 2 vCPU / 8 GiB", ...standard };
  const { period, estimate: est } = monthUsage({
    through: start + 4 * day,
    totals: { ...priced, jobs: 10 },
    pools: [
      {
        poolId: "pool-a",
        ...priced,
        jobs: 10,
        sizes: [slimSize, standardSize],
      },
    ],
    sizes: [
      { ...slimSize, pools: [{ poolId: "pool-a", ...slim }] },
      { ...standardSize, pools: [{ poolId: "pool-a", ...standard }] },
    ],
  });

  const byPoolHtml = renderTable(est, "pool");
  shows(byPoolHtml, "Group costs by", "Jobs", "pool-a", "Slim · 1 core / 5 GB");
  shows(byPoolHtml, "Standard · 2 cores / 8 GB");
  // Rows and the pool total round separately from precise microdollars.
  shows(byPoolHtml, ">$0.02<", ">$0.04<", ">$0.06<");
  hides(byPoolHtml, "$0.019");

  const bySizeHtml = renderTable(est, "size");
  shows(bySizeHtml, "Size and pool", 'aria-label="Costs by size"');
  shows(bySizeHtml, "Slim · 1 core / 5 GB", "Standard · 2 cores / 8 GB");
  shows(bySizeHtml, "pool-a");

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

  const report = { period, estimate: est, volumeEstimate };
  const csv = buildUsageCsv(report);
  expect(csv.split("\n")[1]).toEndWith(",0.056000,720.0000,0.100000,1");
  expect(csv).toContain(
    "Section,Scope,Size,Runner hours,Jobs,CPU hours,Memory GB-hours,Data sent out (GB),CPU (USD),Memory (USD),Data sent out (USD),Total (USD)",
  );
  expect(csv).toContain("pool-size,pool-a,Slim · 1 core / 5 GB,1.0000,4");
  expect(csv).toContain(
    "size,Standard · 2 cores / 8 GB,Standard · 2 cores / 8 GB,1.0000,6",
  );

  type SizeJobs = Array<{ size: string; jobs: number }>;
  const json = JSON.parse(buildUsageJson(report)) as {
    pools: Array<{ poolId: string; sizes: SizeJobs }>;
    sizes: SizeJobs;
  };
  expect(json).toMatchObject({ volumeEstimate });
  for (const rows of [json.pools[0]!.sizes, json.sizes])
    expect(rows.map((s) => [s.size, s.jobs])).toEqual([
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
  shows(
    html,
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
  );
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
  cost: cost(total, 0, 0),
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
  const table = tableEstimate([poolA, poolB], withCost(40_000));
  const html = renderTable(table);
  expect(html).toContain(">Share of spend</th>");
  // Pool rows, then pool-a's size rows, as shares of all spend; the totals row has none.
  expect(shares(html)).toEqual(["75%", "50%", "25%", "25%"]);
  expect(shares(renderTable(table, "size"))).toContain("33.3%");
});

test("current month overview shows idle cost so far as the per-pool sum Savings uses, and a projection with its measured share", async () => {
  const through = start + 10 * day + 3 * 3_600_000;
  const days = Array.from({ length: 10 }, (_, index) => ({
    dayStart: start + index * day,
    ...priced,
    cost: cost(2_000_000, 0, 0),
  }));
  const poolIds = ["pool-a", "pool-b", "pool-c"];
  const data = monthUsage({
    through,
    totals: {
      ...priced,
      expectedPodMinutes: 1_000,
      completePodMinutes: 860,
      cost: cost(21_000_000, 0, 0),
    },
    pools: poolIds.map((poolId) => ({ poolId, ...priced })),
    days,
    complete: false,
    pricingSource: "default",
    forecastUnavailable: "insufficient-coverage",
    source: "unverified",
  });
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
  const width = 7_200_000;
  const idleCost = (series: Record<string, Array<number | null>>) =>
    analyticsReport({
      ...range,
      width,
      current: Object.entries(series).map(([id, values]) =>
        analyticsSeries(id, values, { from: start, width }),
      ),
    });
  const idleReport = (series: Record<string, Array<number | null>>) => ({
    reports: { idleCost: idleCost(series) },
    seriesLimited: [],
    events: [],
    moreEvents: false,
  });
  const overview = (usage = data) => renderOverview(usage);
  try {
    expect(overview()).toContain("Loading idle cost…");
    // pool-a has a gap in its second interval and pool-c has no idle reading yet.
    const series = { "pool-a": [1.5, null, 0.25], "pool-b": [0.5] };
    queries.setQueryData(query.queryKey, idleReport(series));
    const html = overview();
    shows(html, "Idle cost month to date", ">$2.25<", "Sum of 2 of 3 pools");
    hides(html, "Partial month");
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
    shows(html, "Projected month", ">$60.75<", "86% measured");
    hides(html, "measurement gaps");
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

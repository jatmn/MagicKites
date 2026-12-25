import { afterEach, expect, test } from "bun:test";
import { init, use } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import {
  isValidElement,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  AnalyticsResponse,
  AnalyticsSummary,
} from "../../packages/metrics/analytics.ts";
import {
  AnalyticsChart,
  buildAnalyticsChartOptions,
  computeChartXRange,
  formatAdaptiveYAxisTick,
  type ChartPalette,
} from "./analytics-chart.tsx";
import {
  collectFleetAttentionItems,
  FleetStatusLinks,
} from "./dashboard-pages.tsx";
import type { FleetResponse, Pool } from "./fleet-model.ts";
import {
  AnalyticsPanel,
  AnalyticsTabs,
  ContainerTimes,
  DrilldownKpis,
  jobPanels,
  OverviewNeedsAttention,
  overviewSparkSpecs,
  OverviewStatusHeader,
  overviewPanels,
  runnerPanels,
  tabApplicableFilters,
  visibleAnalyticsTabs,
} from "./history.tsx";
import { poolActivityChart } from "./pool-overview.tsx";
import { queries } from "./queries.ts";
import { setRunnerSizeCatalog } from "./runner-size-catalog.ts";
import { analyticsReport, analyticsSeries } from "./tests/analytics-report.ts";
import { hides, shows } from "./tests/markup.ts";
import { TabBar } from "./ui/tabs.tsx";

use([SVGRenderer]);

afterEach(() => {
  queries.removeQueries({ queryKey: ["manager-panel", "/v1/alerts"] });
});

const emptySummary: AnalyticsSummary = {
  containers: null,
  todayCost: null,
  todayCostIncomplete: false,
  monthCost: null,
  monthCostIncomplete: false,
  totalJobs: 0,
  passedJobs: 0,
  failedJobs: 0,
  timedOutJobs: 0,
  canceledJobs: 0,
  successRate: null,
  averageJobSeconds: null,
  durationP50Seconds: null,
  durationP95Seconds: null,
  queueWaitP50Seconds: null,
  queueWaitP95Seconds: null,
  registrationP50Seconds: null,
  registrationP95Seconds: null,
  idleShare: null,
  oomKills: null,
  throttledSeconds: null,
};

const samplePalette: ChartPalette = {
  text: "#43536a",
  ink: "#101b2e",
  paper: "#ffffff",
  border: "#6a7a91",
  fieldBorder: "#52627a",
  brush: "#2563eb38",
  series: [
    "#0a6e4c",
    "#1d58c4",
    "#a84c08",
    "#a32d6b",
    "#6f5c08",
    "#5e3ec2",
    "#0d6b85",
    "#b8293d",
  ],
  events: {
    scale: "#0d6b85",
    upgrade: "#5e3ec2",
    pause: "#a84c08",
    drain: "#43536a",
    error: "#b8293d",
  },
};

const emptyReport = analyticsReport({
  from: Date.UTC(2026, 11, 14, 0, 0),
  to: Date.UTC(2026, 11, 15, 0, 0),
  source: "stored",
});

const activePool: Pool = {
  id: "pool-a",
  revision: 1,
  name: "Linux AMD64",
  queue: "ci-linux",
  region: "DE",
  podCeiling: { cpuMillis: 2_000, memoryBytes: 2 * 1024 ** 3 },
  desired: 5,
  inFlight: 4,
  observed: 4,
  status: "observed",
  lastObservedAt: Date.UTC(2026, 11, 15, 0, 0),
  agentsReadable: true,
  queueAgents: [],
  runners: [],
};

const activeFleet: FleetResponse = {
  access: { githubUserId: 1, pools: "*" },
  totals: {
    desiredRunners: 5,
    inFlightRunners: 4,
    observedRunners: 4,
    observedPools: 1,
    totalPools: 1,
    readyPods: 3,
    connectedAgents: 3,
    busyAgents: 2,
    idleAgents: 1,
    pausedAgents: 0,
    startingRunners: 1,
    drainingRunners: 1,
    unregisteredPods: 0,
    totalRestarts: 0,
    cpuCores: 2,
    cpuLimitCores: 4,
    cpuUtilizationRatio: 0.5,
    ramBytes: 2 * 1024 ** 3,
    ramLimitBytes: 8 * 1024 ** 3,
    ramUtilizationRatio: 0.25,
    egressBytesPerSecond: 0,
  },
  pools: [activePool],
};

const missingTotalsFleet: FleetResponse = {
  access: { githubUserId: 1, pools: "*" },
  totals: {
    desiredRunners: 2,
    inFlightRunners: 0,
    observedRunners: 0,
    observedPools: 0,
    totalPools: 1,
    readyPods: 0,
    connectedAgents: null,
    busyAgents: null,
    idleAgents: null,
    pausedAgents: null,
    startingRunners: 0,
    drainingRunners: null,
    unregisteredPods: 0,
    totalRestarts: 0,
    cpuCores: null,
    cpuLimitCores: null,
    cpuUtilizationRatio: null,
    ramBytes: null,
    ramLimitBytes: null,
    ramUtilizationRatio: null,
    egressBytesPerSecond: null,
  },
  pools: [
    {
      ...activePool,
      desired: 2,
      inFlight: 0,
      observed: 0,
      status: "unavailable",
      lastObservedAt: null,
      agentsReadable: false,
      queueAgents: null,
      runners: null,
    },
  ],
};

/** The KPI cards of one Analytics tab, over an empty range unless told otherwise. */
const renderKpis = (
  tab: Parameters<typeof DrilldownKpis>[0]["tab"],
  props: Partial<Parameters<typeof DrilldownKpis>[0]> = {},
) =>
  renderToStaticMarkup(
    <DrilldownKpis
      tab={tab}
      summary={emptySummary}
      reports={{}}
      containers={undefined}
      canSeeCost
      compare={false}
      {...props}
    />,
  );

const renderStatus = (
  props: Partial<Parameters<typeof OverviewStatusHeader>[0]> = {},
) =>
  renderToStaticMarkup(
    <OverviewStatusHeader
      summary={emptySummary}
      fleet={activeFleet}
      canSeeCost={false}
      compare={false}
      {...props}
    />,
  );

const setAlerts = (...alerts: object[]) =>
  queries.setQueryData(["manager-panel", "/v1/alerts"], { alerts });

/** Options of an unstacked, wide chart in the light palette. */
const chartOptions = (
  data: AnalyticsResponse,
  options: Partial<Parameters<typeof buildAnalyticsChartOptions>[0]> = {},
) =>
  buildAnalyticsChartOptions({
    data,
    unit: "cores",
    stacked: false,
    palette: samplePalette,
    isNarrow: false,
    ...options,
  });

/** The SVG text a chart draws after each set of options in turn. */
function drawChart(
  width: number,
  height: number,
  ...steps: Array<Parameters<ReturnType<typeof init>["setOption"]>[0]>
) {
  const chart = init(null, null, { renderer: "svg", ssr: true, width, height });
  try {
    for (const step of steps)
      chart.setOption(step, { replaceMerge: ["series", "dataZoom"] });
    return chart.renderToSVGString();
  } finally {
    chart.dispose();
  }
}

const sizeSeries = (label: string, value: number) => ({
  id: label,
  label,
  points: [{ at: 0, to: 300_000, value, samples: 1 }],
});

test("DrilldownKpis empty state renders zeros, em dashes with tooltip reasons, and zero Unknown", () => {
  const jobsHtml = renderKpis("jobs");
  const runnersHtml = renderKpis("runners", {
    containers: { observedRunnerHours: 0 },
  });
  const resourcesHtml = renderKpis("resources");
  const costHtml = renderKpis("cost");

  for (const html of [jobsHtml, runnersHtml, resourcesHtml, costHtml]) {
    hides(html, "Unknown", "<dl");
    shows(html, 'data-slot="stat-card"');
  }

  expect(jobsHtml).toContain(">0</span>");
  expect(jobsHtml.match(/data-empty="true"[^>]*>—<\/span>/g)).toHaveLength(3);
  shows(jobsHtml, 'title="No non-canceled completed jobs in this range."');
  shows(jobsHtml, 'title="No completed jobs in this range."');
  expect(jobsHtml).toContain(
    'title="No completed jobs with queue wait times in this range."',
  );

  shows(runnersHtml, ">Runners now</span>", ">0</span>", ">0 h</span>");
  shows(runnersHtml, 'title="No new runners connected in this range."');
  shows(runnersHtml, 'title="No runner activity samples in this range."');

  expect(resourcesHtml).toContain(">0 memory · 0 s CPU</span>");
  expect(costHtml.match(/>\$0\.00<\/span>/g)).toHaveLength(2);
});

test("DrilldownKpis incomplete cost shows em dash with tooltip when unpriced and Partial badge when partially priced", () => {
  const costHtml = renderKpis("cost", {
    summary: {
      ...emptySummary,
      todayCost: null,
      todayCostIncomplete: true,
      monthCost: 1.5,
      monthCostIncomplete: true,
    },
  });

  expect(costHtml).not.toContain("Unknown");
  expect(costHtml).toContain(
    'title="Cost isn&#x27;t available yet: missing usage measurements or Bunny prices."',
  );
  expect(costHtml).toContain(">$1.50</span>");
  expect(costHtml).toMatch(
    /<span data-slot="status-badge" data-tone="attention"[^>]*title="Some usage in this period didn&#x27;t have a price set or measurements yet\.">(?:<span[^>]*><\/span>)?some usage not priced<\/span>/,
  );
});

test("DrilldownKpis populated state renders numeric stats, compact job breakdown, average duration, and trend deltas", () => {
  const populated: AnalyticsSummary = {
    ...emptySummary,
    containers: 3,
    todayCost: 1.25,
    monthCost: 14.5,
    totalJobs: 10,
    passedJobs: 9,
    failedJobs: 1,
    successRate: 90,
    averageJobSeconds: 45,
    durationP50Seconds: 12.4,
    durationP95Seconds: 135,
    queueWaitP50Seconds: 2.5,
    queueWaitP95Seconds: 15,
    registrationP50Seconds: 6,
    registrationP95Seconds: 18,
    idleShare: 0.25,
    oomKills: 2,
    throttledSeconds: 7.5,
    previous: {
      totalJobs: 8,
      passedJobs: 8,
      failedJobs: 0,
      timedOutJobs: 0,
      canceledJobs: 0,
      successRate: 100,
      averageJobSeconds: 50,
      durationP50Seconds: 15,
      durationP95Seconds: 180,
      queueWaitP50Seconds: 3,
      queueWaitP95Seconds: 20,
      registrationP50Seconds: 8,
      registrationP95Seconds: 24,
      idleShare: 0.5,
      oomKills: 0,
      throttledSeconds: 0,
    },
  };

  const compared = { summary: populated, compare: true };
  const jobsHtml = renderKpis("jobs", compared);
  shows(jobsHtml, ">10</span>", "9 passed · 1 failed", ">90%</span>");
  shows(jobsHtml, ">12.4 s / 2 min 15 s</span>", "Average 45 s");
  shows(jobsHtml, ">2.5 s / 15 s</span>", "vs prior");

  const runnersHtml = renderKpis("runners", {
    ...compared,
    containers: { observedRunnerHours: 12.5 },
    fleet: {
      ...activeFleet,
      pools: [
        {
          ...activePool,
          // Deliberately different from the range-scoped analytics series to prove the KPI uses the selected range, not live fleet.
          runners: [
            {
              id: "r99",
              name: "ci-99",
              state: "ready",
              release: "1.0",
              digest: null,
              sizeLabel: "XL · 8 vCPU / 32 GiB",
              pods: [],
            },
          ],
        },
      ],
    },
    runnersBySize: analyticsReport({
      to: 3_600_000,
      source: "stored",
      current: [
        sizeSeries("Slim · 1 vCPU / 5 GiB", 1),
        sizeSeries("Standard · 2 vCPU / 8 GiB", 2),
      ],
    }),
  });
  shows(runnersHtml, ">3</span>", "Runners by size", ">1 × Slim</span>");
  shows(runnersHtml, ">2 × Standard</span>");
  hides(runnersHtml, "1 × XL");
  shows(runnersHtml, "Jobs run", "9 passed · 1 failed", ">6 s / 18 s</span>");
  shows(runnersHtml, ">25%</span>", ">12.5 h</span>", "vs prior");

  const costHtml = renderKpis("cost", compared);
  shows(costHtml, ">$1.25</span>", ">$14.50</span>");

  const resourcesHtml = renderKpis("resources", compared);
  expect(resourcesHtml).toContain(">2 memory · 7.5 s CPU</span>");
});

test("OverviewStatusHeader renders 6 cards with starting/shutting-down runner breakdown, combined Cost, valid Alerts link HTML, and em-dash Queue depth fallback", () => {
  const html = renderStatus({
    summary: {
      ...emptySummary,
      queueWaitP50Seconds: 3,
      queueWaitP95Seconds: 12,
      todayCost: 2.4,
      monthCost: 22.1,
    },
    canSeeCost: true,
  });
  hides(html, "Unknown", "<dl", "<dt");
  // Exactly 6 cards when cost is visible (no orphan 7th card on row 2).
  expect(html.match(/<div data-slot="stat-card"/g)).toHaveLength(6);
  shows(html, "Fleet health", "Healthy", "Runners");
  // Keep the secondary line short and put nonzero transitions in the help tip.
  shows(html, "2 busy · 1 idle", "1 starting and 1 shutting down");
  shows(html, "Jobs waiting", ">2</span>", "Wait 3 s / 12 s", "Jobs");
  expect(html).toMatch(/<a href="#\/activity"[^>]*>Alerts<\/a>/);
  for (const view of [html, renderKpis("cost"), renderKpis("regions")]) {
    shows(view, ">Cost this month</span>", "so far this UTC month");
  }
  shows(html, ">$22.10</span>", "Today $2.40");

  // When fleet is absent, Jobs waiting renders em dash with tooltip (never puts typical/slowest wait as primary value).
  const noFleetHtml = renderStatus({
    summary: {
      ...emptySummary,
      queueWaitP50Seconds: 3,
      queueWaitP95Seconds: 12,
    },
    fleet: null,
  });
  expect(noFleetHtml).toContain("min-[1280px]:grid-cols-5");
  expect(noFleetHtml.match(/<div data-slot="stat-card"/g)).toHaveLength(5);
  hides(noFleetHtml, ">Cost this month</span>", "Unknown");
  shows(noFleetHtml, 'title="Waiting for live fleet status."');
  expect(noFleetHtml).toContain(
    'title="Live count of jobs waiting is unavailable until fleet status loads."',
  );
  shows(noFleetHtml, "Wait 3 s / 12 s");
  hides(noFleetHtml, ">3 s / 12 s</span>");
});

const fleetHealthCard = (html: string) =>
  html.slice(
    html.indexOf('data-slot="stat-card"'),
    html.indexOf('data-slot="stat-card"', html.indexOf("Fleet health")),
  );

test("Fleet health shows its whole reason and why it matters, and opens Alerts or the Needs attention list", () => {
  setAlerts({
    key: "queue-wait-high:pool-a",
    kind: "queue-wait-high",
    severity: "warning",
    status: "open",
    message: "Linux AMD64 has 3 waiting jobs.",
    poolId: "pool-a",
  });
  const attention = fleetHealthCard(renderStatus());
  expect(attention).toContain(">Attention</span>");
  expect(attention).toMatch(/<a href="#\/activity"[^>]*>Fleet health<\/a>/);
  const [, detailClass, detail] =
    /<div data-slot="stat-detail" class="([^"]*)"[^>]*>([^<]*)<\/div>/.exec(
      attention,
    ) ?? [];
  expect(detailClass).toContain("wrap-anywhere");
  expect(detailClass).not.toContain("truncate");
  expect(detail).toBe(
    "1 open alert. Jobs can wait longer or scale less until this is reviewed.",
  );

  setAlerts();
  const healthy = fleetHealthCard(renderStatus());
  expect(healthy).toMatch(/<a href="#\/fleet"[^>]*>Fleet health<\/a>/);
  expect(healthy).toContain("healthy. Runners start and scale normally.");
});

test("overviewSparkSpecs defines the 6 overview sparkline tiles including Queue wait, and jobPanels includes Time until a runner is ready", () => {
  const withCost = overviewSparkSpecs(true);
  expect(withCost.map((s) => [s.id, s.tab])).toEqual([
    ["cpu", "resources"],
    ["memory", "resources"],
    ["runners", "runners"],
    ["jobs", "jobs"],
    ["queueWait", "jobs"],
    ["cost", "cost"],
  ]);
  expect(overviewSparkSpecs(false).map((s) => s.id)).toEqual([
    "cpu",
    "memory",
    "runners",
    "jobs",
    "queueWait",
  ]);
  expect(jobPanels.map((p) => p.metrics)).toContainEqual(["registration"]);
});

test("OverviewNeedsAttention uses the shared AttentionList, never claims healthy while status is missing, and surfaces failing jobs and limit hits", () => {
  // Without fleet status there is nothing to list, and the list never claims the fleet is healthy.
  const render = (fleet: FleetResponse | null) =>
    renderToStaticMarkup(
      <OverviewNeedsAttention fleet={fleet} summary={emptySummary} />,
    );
  expect(render(null)).toBe("");

  const healthyFleetNoAlerts: FleetResponse = {
    ...activeFleet,
    totals: { ...activeFleet.totals, drainingRunners: 0 },
  };
  setAlerts();
  expect(render(healthyFleetNoAlerts)).toBe("");

  // Open alerts render as shared AttentionList rows with severity styling and their fix link.
  setAlerts({
    key: "pod-failing:pool-a:pod-1",
    kind: "pod-failing",
    severity: "critical",
    status: "open",
    message: "ci-01 is crashloopbackoff.",
    poolId: "pool-a",
    poolName: "Linux AMD64",
    runnerId: "runner-1",
    runnerName: "ci-01",
    podId: "pod-1",
    link: "#/pools/pool-a",
  });
  const alertHtml = render(healthyFleetNoAlerts);
  shows(alertHtml, 'data-slot="attention-list"', 'data-severity="critical"');
  shows(alertHtml, 'href="#/runners/runner-1?pod=pod-1"');
  hides(alertHtml, "analytics-attention");
  setAlerts();

  // Failing jobs, memory stops, and CPU throttling surface in Needs attention with drill-down links.
  const items = collectFleetAttentionItems(
    healthyFleetNoAlerts,
    { alerts: [] },
    {
      ...emptySummary,
      failedJobs: 2,
      timedOutJobs: 1,
      oomKills: 3,
      throttledSeconds: 18,
    },
  );
  expect(items.map((item) => [item.id, item.href, item.label])).toEqual([
    [
      "analytics:failed-jobs",
      "#/analytics/jobs",
      "2 failed jobs in range (1 timed out)",
    ],
    [
      "analytics:memory-limit-hits",
      "#/analytics/resources",
      "3 jobs stopped for running out of memory",
    ],
    [
      "analytics:cpu-limit-hits",
      "#/analytics/resources",
      "18 s slowed by the CPU limit",
    ],
  ]);
});

test("missing fleet readings show an attention link instead of the fleet metrics", () => {
  const html = renderToStaticMarkup(
    <FleetStatusLinks
      data={missingTotalsFleet}
      mode="polling"
      updatedAt={Date.now()}
    />,
  );
  shows(html, "Attention", "Checking alerts");
  hides(html, "0 open alerts", "Shutting down", "Pools needing attention");
});

test("stale fleet updates do not show healthy even when there are no open alerts", () => {
  setAlerts();
  const html = renderToStaticMarkup(
    <FleetStatusLinks
      data={activeFleet}
      mode="sse"
      updatedAt={Date.now() - 31_000}
    />,
  );
  shows(html, "Attention", "Out of date", "0 open alerts");
  // Both top-bar pills share the compact badge size inside line-box-free links.
  const links = html.match(/<a\b[^>]*>/g) ?? [];
  expect(links).toHaveLength(2);
  for (const link of links) expect(link).toContain("inline-flex");
  expect(html.match(/data-size="compact"/g)).toHaveLength(2);
});

const renderLifetimes = (lifetimeCounts: number[]) =>
  renderToStaticMarkup(
    <ContainerTimes
      summary={{ lifetimeCounts, containersList: [], moreContainers: false }}
    />,
  );

test("runner lifetimes are their own section without a second runner hours card", () => {
  const empty = renderLifetimes([0, 0, 0, 0, 0]);
  hides(empty, "Unknown", "Runner hours");
  expect(empty).toMatch(
    /^<section[^>]*aria-label="How long runners lasted"[^>]*>[\s\S]*<h3>How long runners lasted<\/h3>/,
  );
  expect(empty).toContain("No finished runners in this period.");
  // All five lifetime buckets share one auto-fit row instead of a 4 + 1 grid.
  const ended = renderLifetimes([1, 2, 3, 4, 5]);
  const grids = ended.match(/data-slot="stat-card-grid"[^>]*class="[^"]*"/g);
  expect(grids).toHaveLength(1);
  expect(grids?.[0]).toContain("auto-fit");
  expect(ended).not.toContain("min-[720px]:grid-cols-4");
  expect(ended.match(/data-slot="stat-card"/g)).toHaveLength(5);
});

test("per-tab filter scoping includes Size and hides inapplicable filters while Cost tab hides when caller lacks cost access", () => {
  for (const [tab, filters] of [
    ["jobs", ["pool", "runner", "size", "release"]],
    ["cost", ["pool", "size", "region"]],
    ["regions", ["pool", "size", "region"]],
    ["overview", ["pool", "runner", "size", "region", "release"]],
    ["resources", ["pool", "runner", "size", "region", "release"]],
    ["runners", ["pool", "runner", "size", "region", "release"]],
  ] as const)
    expect(tabApplicableFilters(tab), tab).toEqual([...filters]);
  expect(
    runnerPanels.find((panel) => panel.title === "Jobs over time"),
  ).toMatchObject({
    metrics: ["passed", "failed", "canceled"],
    stack: true,
    defaultStacked: true,
  });

  expect(visibleAnalyticsTabs(true).map((t) => t.id)).toEqual([
    "overview",
    "jobs",
    "resources",
    "runners",
    "cost",
    "regions",
    "operations",
  ]);
  expect(visibleAnalyticsTabs(false).map((t) => t.id)).toEqual([
    "overview",
    "jobs",
    "resources",
    "runners",
    "regions",
    "operations",
  ]);
});

test("shared TabBar supports URL hashes, aria-selected, and Arrow/Home/End keyboard navigation", () => {
  const tabsHtml = renderToStaticMarkup(
    <AnalyticsTabs
      activeTab="resources"
      canSeeCost={false}
      onSelectTab={() => {}}
    />,
  );
  shows(tabsHtml, 'role="tablist"', 'href="#/analytics/overview"');
  shows(tabsHtml, 'href="#/analytics/resources"', 'aria-selected="true"');
  hides(tabsHtml, 'href="#/analytics/cost"');

  const selected: string[] = [];
  const tree = TabBar({
    tabs: [
      { id: "overview", label: "Overview" },
      { id: "jobs", label: "Jobs" },
      { id: "resources", label: "Resources" },
    ],
    activeTab: "overview",
    onSelectTab: (id) => selected.push(id),
    hrefFor: (id) => `#/analytics/${id}`,
    idPrefix: "analytics",
    ariaLabel: "Analytics sections",
  }) as ReactElement<{ children: ReactNode }>;
  const anchors = (
    tree.props.children as Array<
      ReactElement<{ onKeyDown: (e: KeyboardEvent<HTMLAnchorElement>) => void }>
    >
  ).filter((child) => isValidElement(child));

  const fireKey = (index: number, key: string) => {
    let prevented = false;
    anchors[index]!.props.onKeyDown({
      key,
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as KeyboardEvent<HTMLAnchorElement>);
    expect(prevented).toBe(true);
  };

  fireKey(0, "ArrowRight");
  fireKey(0, "ArrowLeft");
  fireKey(1, "Home");
  fireKey(0, "End");
  expect(selected).toEqual(["jobs", "resources", "overview", "resources"]);
});

const renderChart = (data: AnalyticsResponse, variant?: "spark") =>
  renderToStaticMarkup(
    <AnalyticsChart
      data={data}
      label="CPU"
      unit="cores"
      stacked={false}
      {...(variant && { variant })}
    />,
  );

test("empty AnalyticsChart collapses to a one-line row and AnalyticsPanel uses plain interval metadata", () => {
  const emptyHtml = renderChart(emptyReport);
  expect(emptyHtml).toMatch(
    /^<div data-slot="empty-state"[^>]*role="status"[^>]*><div[^>]*><span>No measurements for this range<\/span><\/div><\/div>$/,
  );
  hides(emptyHtml, "Brush", "Reset");

  const panelHtml = renderToStaticMarkup(
    <AnalyticsPanel
      title="Runner disk (temporary)"
      metrics={["ephemeralStorageBytes"]}
      merged={emptyReport}
      runnerReported
      seriesLimited={false}
      stacked={false}
      link="test-link"
    />,
  );
  shows(panelHtml, "<h3>Runner disk (temporary)</h3>", "Each point = 5 min");
  shows(panelHtml, "Reported by the runner");
  shows(panelHtml, "<span>No measurements for this range</span>");
});

test("chart options auto-fit with 5% leading pad, honor Full range, place legend above plot, remove slider, render 1-2 point series as scatter markers and 3+ as lines, and support spark variant", () => {
  const { from, to } = emptyReport;
  const latePoint = Date.UTC(2026, 11, 14, 18, 0);
  /** Visible-fleet cores in five-minute buckets; a null is an empty bucket. */
  const fleetReport = (
    ...samples: Array<[at: number, value: number | null]>
  ) => ({
    ...emptyReport,
    current: [
      {
        id: "*",
        label: "Visible fleet",
        points: samples.map(([at, value]) => ({
          at,
          to: at + 300_000,
          value,
          samples: value === null ? 0 : 1,
        })),
      },
    ],
  });
  const onePointReport = fleetReport([from, null], [latePoint, 2.5]);

  // Auto-fit applies 5% leading padding (6h * 5% = 18m > 5m bucket width); fullRange restores full [from, to].
  const fitted = computeChartXRange(onePointReport, false);
  const expectedPad = Math.round((to - latePoint) * 0.05);
  expect(fitted.min).toBe(latePoint - expectedPad);
  expect(fitted.max).toBe(to);
  expect(computeChartXRange(onePointReport, true)).toEqual({
    min: from,
    max: to,
  });

  const autoOptions = chartOptions(onePointReport, { fullRange: false });
  expect(autoOptions.xAxis).toMatchObject({ min: fitted.min, max: to });
  // Legend sits above the plot area outside grid top.
  const legendTop = Number((autoOptions.legend as { top: number }).top);
  const gridTop = Number((autoOptions.grid as { top: number }).top);
  expect(legendTop).toBeLessThan(gridTop);
  // Default view omits the zoom slider while keeping inside zoom.
  const zooms = autoOptions.dataZoom as Array<{ type: string }>;
  expect(zooms.some((z) => z.type === "slider")).toBe(false);
  expect(zooms.some((z) => z.type === "inside")).toBe(true);
  // Single-point series renders as scatter marker.
  const singleSeries = (
    autoOptions.series as Array<{ type: string; symbolSize?: number }>
  )[0]!;
  expect(singleSeries.type).toBe("scatter");
  expect(singleSeries.symbolSize).toBe(8);

  // Two-point series also renders as scatter markers (not a line).
  const twoPointOpts = chartOptions(
    fleetReport([latePoint, 1.5], [latePoint + 600_000, 3.0]),
    { fullRange: true },
  );
  expect(twoPointOpts.xAxis).toMatchObject({ min: from, max: to });
  const twoSeries = (
    twoPointOpts.series as Array<{ type: string; symbolSize?: number }>
  )[0]!;
  expect(twoSeries.type).toBe("scatter");
  expect(twoSeries.symbolSize).toBe(8);

  // Three-point series renders as a line and renders cleanly to SVG.
  const threePointReport = fleetReport(
    [latePoint, 1.5],
    [latePoint + 300_000, 2.2],
    [latePoint + 600_000, 3.0],
  );
  const threePointOpts = chartOptions(threePointReport, { fullRange: true });
  const threeSeries = (
    threePointOpts.series as Array<{ type: string; showSymbol?: boolean }>
  )[0]!;
  expect(threeSeries.type).toBe("line");
  expect(threeSeries.showSymbol).toBe(true);

  const svg = drawChart(640, 320, threePointOpts);
  shows(svg, "Visible fleet", "cores");

  // Populated full chart renders compact Brush/Reset icon toolbar.
  const populatedHtml = renderChart(threePointReport);
  shows(populatedHtml, "analytics-chart-toolbar", 'aria-label="Brush zoom"');
  shows(populatedHtml, 'title="Brush to zoom"');
  shows(populatedHtml, 'aria-label="Reset chart zoom"', 'title="Reset zoom"');

  // Sparkline variant hides axes, legend, dataZoom, and toolbar.
  const sparkOpts = chartOptions(threePointReport, {
    isNarrow: true,
    variant: "spark",
  });
  expect(sparkOpts.legend).toMatchObject({ show: false });
  expect(sparkOpts.xAxis).toMatchObject({ show: false });
  expect(sparkOpts.yAxis).toMatchObject({ show: false });
  expect(sparkOpts.dataZoom).toEqual([]);
  expect(sparkOpts.series).toMatchObject([
    { type: "line", connectNulls: false },
  ]);

  // With no line segments, isolated measurements need their own markers.
  const isolated = {
    ...onePointReport,
    current: [
      analyticsSeries("*", [0, null, 1, null, 2], {
        label: "Jobs",
        from: latePoint,
      }),
    ],
  };
  const narrowJobs = { unit: "jobs", isNarrow: true };
  expect(
    chartOptions(isolated, { ...narrowJobs, variant: "spark" }).series,
  ).toMatchObject([{ type: "scatter", symbolSize: 5 }]);
  expect(chartOptions(isolated, narrowJobs).series).toMatchObject([
    { type: "line", connectNulls: false },
  ]);
  const sparkHtml = renderChart(threePointReport, "spark");
  shows(sparkHtml, "analytics-chart-spark");
  hides(sparkHtml, "Brush", "Reset");

  // Adaptive y-axis unit formatting.
  for (const [value, unit, maximum, label] of [
    [0.5, "GB", 0.75, "500 MB"],
    [2, "GB", 4, "2 GB"],
    [0.25, "GB", 0.5, "250 MB"],
    [180, "s", 300, "3 min"],
    [7200, "s", 7200, "2 h"],
    [1.25, "USD", 5, "$1.25"],
    [95, "%", 100, "95%"],
    [150, "s", 300, "2.5 min"],
    [5400, "s", 7200, "1.5 h"],
    [1.5, "h", 4, "1.5 h"],
    [1234.5, "USD", 2000, "$1,234.50"],
    // Axis steps on a sub-dollar scale stay distinct.
    [0.002, "USD", 0.004, "$0.002"],
  ] as const)
    expect(formatAdaptiveYAxisTick(value, unit, maximum)).toBe(label);
});

test("pool activity draws runner states as lines, preserves gaps and draws scale markers in both themes", () => {
  const { from, width } = emptyReport;
  const data = {
    ...emptyReport,
    to: from + 4 * width,
    current: ["Busy", "Paused", "Waiting"].map((label) =>
      analyticsSeries(label.toLowerCase(), [1, null, 2, 3], { label, from }),
    ),
    events: [
      {
        at: from,
        id: "op:123:1",
        kind: "scale" as const,
        action: "scale",
        outcome: null,
        poolId: "a",
      },
    ],
  };
  for (const palette of [
    samplePalette,
    {
      ...samplePalette,
      text: "#b9c0ca",
      paper: "#2a2e34",
      series: ["#5ee3b3", "#8cb8ff", "#ffb366"],
    },
  ]) {
    const options = chartOptions(data, {
      palette,
      unit: poolActivityChart.unit,
      stacked: poolActivityChart.stacked,
      overlay: poolActivityChart.overlay,
      fullRange: poolActivityChart.fullRange,
      isNarrow: palette !== samplePalette,
    });
    expect(options.series).toMatchObject([
      { type: "line", connectNulls: false, color: palette.series[0] },
      { type: "line", connectNulls: false, color: palette.series[1] },
      {
        type: "line",
        connectNulls: false,
        showSymbol: true,
        z: 4,
        color: palette.series[2],
      },
      { id: "events", type: "scatter", symbol: "triangle" },
    ]);
    for (const series of [options.series].flat())
      expect(series).not.toHaveProperty("stack");
    const svg = drawChart(palette === samplePalette ? 900 : 360, 320, options);
    for (const color of palette.series.slice(0, 3))
      expect(svg).toContain(color);
  }
});

test("Analytics overview draws Runners by size and Jobs over time as line charts", () => {
  const { from, width } = emptyReport;
  const series = (labels: readonly string[]) =>
    labels.map((label, index) =>
      analyticsSeries(
        label.toLowerCase(),
        [3 + index, null, 1 + index, 2 + index],
        { label, from },
      ),
    );
  for (const [panel, labels] of [
    [overviewPanels.runnersBySize, ["Standard", "Large"]],
    [overviewPanels.jobsOverTime, ["Passed", "Failed", "Canceled"]],
  ] as const) {
    expect(panel.stacked).toBe(false);
    const options = chartOptions(
      { ...emptyReport, to: from + 4 * width, current: series(labels) },
      { unit: "count", stacked: panel.stacked },
    );
    expect([options.series].flat()).toMatchObject(
      labels.map((name, index) => ({
        type: "line",
        name,
        connectNulls: false,
        color: samplePalette.series[index],
      })),
    );
    for (const line of [options.series].flat())
      expect(line).not.toHaveProperty("stack");
    const html = renderToStaticMarkup(
      <AnalyticsPanel
        {...panel}
        merged={undefined}
        runnerReported={false}
        seriesLimited={false}
        link="overview"
      />,
    );
    expect(html).toContain(`aria-label="${panel.title}"`);
  }
  expect(overviewPanels.runnersBySize.title).toBe("Runners by size");
  expect(overviewPanels.jobsOverTime.title).toBe("Jobs over time");
});

test("reused analytics chart clears yAxis min when data transitions from non-negative to negative", () => {
  const { from, width } = emptyReport;
  const optionsFor = (values: number[]) =>
    chartOptions(
      {
        ...emptyReport,
        to: from + 2 * width,
        current: [analyticsSeries("a", values, { label: "Series A", from })],
      },
      { unit: "count", fullRange: true },
    );
  const positiveOptions = optionsFor([4, 8]);
  const negativeOptions = optionsFor([-10, 5]);

  const negativeYAxis = negativeOptions.yAxis as Record<string, unknown>;
  expect(Object.hasOwn(negativeYAxis, "min")).toBe(true);
  expect(negativeYAxis.min).toBeUndefined();

  expect(drawChart(600, 300, positiveOptions, negativeOptions)).toMatch(
    />-\d+<\/text>/,
  );
});

const renderSizes = (sizes: Array<[label: string, value: number]>) =>
  renderKpis("runners", {
    containers: { observedRunnerHours: 0 },
    canSeeCost: false,
    runnersBySize: {
      ...emptyReport,
      current: sizes.map(([label, value]) => sizeSeries(label, value)),
    },
  });

test("Runners by size counts one entry per spec however its label is spelled", () => {
  const html = renderSizes([
    ["Custom · 1 vCPU / 1 GiB", 1],
    ["Custom · 1 core / 1 GB", 1],
    ["Standard · 2 vCPU / 8 GiB", 1],
    ["Standard · 2 cores / 8 GB", 0.5],
  ]);
  shows(html, ">1.5 × Standard</span>", ">2 × Custom</span>");
  shows(html, "2 sizes in range");
  hides(html, ">1 × Custom</span>");
});

test("Runners by size shows pill chips named after presets and Settings sizes, with other custom specs grouped", () => {
  setRunnerSizeCatalog({
    namedSizes: [{ name: "Builder", cpuMillis: 3_000, memoryMiB: 6_144 }],
    hiddenPresets: [],
  });
  try {
    const html = renderSizes([
      ["Standard · 2 cores / 8 GB", 2],
      ["Custom · 3 cores / 6 GB", 1],
      ["Custom · 1 core / 1 GB", 1],
      ["Custom · 1.5 cores / 3 GB", 1],
    ]);
    const chips = [
      ...html.matchAll(/data-slot="status-badge"[^>]*>([^<]*)<\/span>/g),
    ].map((match) => match[1]);
    expect(chips).toEqual(["2 × Standard", "1 × Builder", "2 × Custom"]);
    shows(html, 'title="Builder · 3 cores / 6 GB"', "3 sizes in range");
  } finally {
    setRunnerSizeCatalog({ namedSizes: [], hiddenPresets: [] });
  }
});

test("axis tooltips show the bucket range once with a dot, name and value per series", () => {
  const at = Date.UTC(2026, 11, 14, 10, 0);
  const data: AnalyticsResponse = {
    ...emptyReport,
    current: [
      ["Standard", 3],
      ["Slim", 0],
      ["Large", 1],
    ].map(([label, value]) => ({
      id: String(label),
      label: String(label),
      points: [{ at, to: at + 300_000, value: Number(value), samples: 1 }],
    })),
  };
  const tooltipFor = (unit: string, values: number[]) => {
    const options = chartOptions(data, { stacked: true, unit });
    const formatter = (
      options.tooltip as { formatter: (params: unknown) => string }
    ).formatter;
    return formatter(
      values.map((value, index) => ({
        seriesId: `series-${index}`,
        seriesName: ["Standard", "Slim", "Large"][index],
        marker: `{marker${index}|}`,
        value: [at, value, at, at + 300_000, null, null],
      })),
    );
  };
  const countTooltip = tooltipFor("count", [3, 0, 1]);
  const [header = "", ...rows] = countTooltip.split("\n");
  expect(header).not.toContain("{");
  expect(rows).toEqual([
    "{marker0|}Standard  3",
    "{marker2|}Large  1",
    "1 more at 0",
  ]);
  expect(countTooltip).not.toContain("count");
  expect(countTooltip.split(header)).toHaveLength(2);

  expect(tooltipFor("USD", [0.576622, 0.0004, 0]).split("\n").slice(1)).toEqual(
    ["{marker0|}Standard  $0.58", "{marker1|}Slim  < $0.01", "1 more at 0"],
  );
  expect(tooltipFor("h", [12.345, 0, 0]).split("\n")[1]).toBe(
    "{marker0|}Standard  12.35 h",
  );
  expect(tooltipFor("cores", [1.23456, 0, 0]).split("\n")[1]).toBe(
    "{marker0|}Standard  1.23 cores",
  );
});

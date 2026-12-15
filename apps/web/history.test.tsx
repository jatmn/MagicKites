import { expect, test } from "bun:test";
import { init, use } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import { isValidElement, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AnalyticsResponse, AnalyticsSummary } from "../../packages/metrics/analytics.ts";
import {
  AnalyticsChart, buildAnalyticsChartOptions, computeChartXRange, formatAdaptiveYAxisTick, type ChartPalette,
} from "./analytics-chart.tsx";
import { CommandStrip } from "./dashboard-pages.tsx";
import type { FleetResponse } from "./fleet-model.ts";
import {
  AnalyticsPanel, AnalyticsTabs, ContainerTimes, DashboardSummary, OverviewStatusHeader,
  tabApplicableFilters, visibleAnalyticsTabs,
} from "./history.tsx";
import { TabBar } from "./ui/tabs.tsx";

use([SVGRenderer]);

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
  series: ["#0a6e4c", "#1d58c4", "#a84c08", "#a32d6b", "#6f5c08", "#5e3ec2", "#0d6b85", "#b8293d"],
  events: { scale: "#0d6b85", upgrade: "#5e3ec2", pause: "#a84c08", drain: "#43536a", error: "#b8293d" },
};

const emptyReport: AnalyticsResponse = {
  from: Date.UTC(2026, 11, 14, 0, 0),
  to: Date.UTC(2026, 11, 15, 0, 0),
  width: 300_000,
  source: "stored",
  current: [],
  previous: null,
  events: [],
  moreEvents: false,
  rateCardMissing: false,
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
  pools: [{
    id: "pool-a",
    revision: 1,
    name: "Linux AMD64",
    queue: "ci-linux",
    region: "DE",
    podCeiling: { cpuMillis: 2_000, memoryBytes: 2 * 1024 ** 3 },
    desired: 2,
    inFlight: 0,
    observed: 0,
    status: "unavailable",
    lastObservedAt: null,
    agentsReadable: false,
    queueAgents: null,
    runners: null,
  }],
};

test("empty fleet summary shows zeros and compact em dashes with tooltip explanations instead of placeholder text", () => {
  const html = renderToStaticMarkup(<DashboardSummary summary={emptySummary} canSeeCost compare={false} />);
  const visibleText = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  // Never show "Unknown" or verbose inline placeholder strings in visible card text.
  expect(html).not.toContain("Unknown");
  expect(visibleText).not.toContain("No completed jobs");
  expect(visibleText).not.toContain("Excludes canceled jobs");
  expect(visibleText).not.toContain("Self-reported");
  expect(visibleText).not.toContain("— / —");
  expect(html).not.toContain("analytics-stat-detail");

  // Metrics whose true value with no samples is zero render as 0 / $0.00 / 0 memory · 0 s CPU.
  expect(html).toContain(">Running containers</span>");
  expect(html).toContain(">0</span>");
  expect(html).toContain(">$0.00</span>");
  expect(html.match(/>\$0\.00<\/span>/g)).toHaveLength(2);
  expect(html).toContain(">0 memory · 0 s CPU</span>");

  // Uncomputable ratios/percentiles render a single em dash with a tooltip reason.
  expect(html.match(/class="analytics-stat-empty"[^>]*>—<\/span>/g)).toHaveLength(5);
  expect(html).toContain('title="No non-canceled completed jobs in this range."');
  expect(html).toContain('title="No completed jobs in this range."');
  expect(html).toContain('title="No completed jobs with queue wait times in this range."');
  expect(html).toContain('title="No new runners connected in this range."');
  expect(html).toContain('title="No runner activity samples in this range."');

  // Explanatory sublabels live in help icon tooltips, not inline card bodies.
  expect(html).toContain('class="analytics-help"');
  expect(html).toContain('title="Share of non-canceled completed jobs that passed. Excludes canceled jobs."');
});

test("incomplete cost shows an em dash with tooltip when unpriced and a Partial badge with tooltip when partially priced", () => {
  const unpricedHtml = renderToStaticMarkup(<DashboardSummary summary={{
    ...emptySummary,
    todayCost: null,
    todayCostIncomplete: true,
    monthCost: 1.5,
    monthCostIncomplete: true,
  }} canSeeCost compare={false} />);

  expect(unpricedHtml).not.toContain("Unknown");
  expect(unpricedHtml).toContain('title="Cost unavailable: missing usage measurements or a rate card."');
  expect(unpricedHtml).toContain(">$1.50</span>");
  expect(unpricedHtml).toContain('<span class="badge attention" title="Partial cost: some usage is missing measurements or a rate card.">Partial</span>');
});

test("populated summary renders numeric stats, compact job breakdown, average duration, and trend deltas", () => {
  const html = renderToStaticMarkup(<DashboardSummary summary={{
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
  }} canSeeCost compare />);

  expect(html).toContain(">3</span>");
  expect(html).toContain(">$1.25</span>");
  expect(html).toContain(">$14.50</span>");
  expect(html).toContain(">10</span>");
  expect(html).toContain("9 passed · 1 failed");
  expect(html).toContain(">90%</span>");
  expect(html).toContain(">12.4 s / 2m 15s</span>");
  expect(html).toContain("Average 45 s");
  expect(html).toContain(">2.5 s / 15 s</span>");
  expect(html).toContain(">6 s / 18 s</span>");
  expect(html).toContain(">25%</span>");
  expect(html).toContain(">2 memory · 7.5 s CPU</span>");
  expect(html).toContain("vs prior");
});

test("OverviewStatusHeader renders status KPIs, links Alerts to Activity, hides Cost without permission, and never renders Unknown", () => {
  const html = renderToStaticMarkup(
    <OverviewStatusHeader
      summary={{ ...emptySummary, queueWaitP50Seconds: 3, queueWaitP95Seconds: 12, todayCost: 2.4, monthCost: 22.1 }}
      fleet={missingTotalsFleet}
      canSeeCost
      compare={false}
    />,
  );
  expect(html).not.toContain("Unknown");
  expect(html).toContain("Fleet health");
  expect(html).toContain("Attention");
  expect(html).toContain("Runners");
  expect(html).toContain("Queue depth");
  expect(html).toContain("Wait 3 s / 12 s");
  expect(html).toContain("Jobs");
  expect(html).toContain('href="#/activity"');
  expect(html).toContain("Cost today");
  expect(html).toContain("Cost this month so far");

  const noCostHtml = renderToStaticMarkup(
    <OverviewStatusHeader summary={emptySummary} fleet={null} canSeeCost={false} compare={false} />,
  );
  expect(noCostHtml).not.toContain("Cost today");
  expect(noCostHtml).not.toContain("Cost this month so far");
  expect(noCostHtml).not.toContain("Unknown");
  expect(noCostHtml).toContain('title="Waiting for live fleet status."');
});

test("CommandStrip renders em dashes with tooltips instead of Unknown / Unknown / Unknown and includes Fleet health", () => {
  const html = renderToStaticMarkup(<CommandStrip data={missingTotalsFleet} />);
  expect(html).not.toContain("Unknown");
  expect(html).toContain("Fleet health");
  expect(html).toContain("Attention");
  expect(html).toContain("Runners");
  expect(html).toContain("Shutting down");
  expect(html).toContain("Pools needing attention");
  expect(html).toContain("1 pool");
  expect(html).toContain('title="Runner activity is unavailable right now because Buildkite agent status could not be read."');
  expect(html).toContain('title="Fleet CPU usage is unavailable right now."');
  expect(html).toContain('title="Fleet RAM usage is unavailable right now."');
  expect(html).toContain('title="Shutdown count is unavailable right now."');
});

test("empty ContainerTimes shows 0 runner hours instead of Unknown", () => {
  const html = renderToStaticMarkup(<ContainerTimes summary={{
    observedRunnerHours: null,
    lifetimeCounts: [0, 0, 0, 0, 0],
    containersList: [],
    moreContainers: false,
  }} />);
  expect(html).not.toContain("Unknown");
  expect(html).toContain(">Runner hours</span>");
  expect(html).toContain(">0</span>");
});

test("per-tab filter scoping hides inapplicable filters and Cost tab hides when caller lacks cost access", () => {
  expect(tabApplicableFilters("jobs")).toEqual(["pool", "runner", "release"]);
  expect(tabApplicableFilters("cost")).toEqual(["pool", "region"]);
  expect(tabApplicableFilters("regions")).toEqual(["pool", "region"]);
  expect(tabApplicableFilters("overview")).toEqual(["pool", "runner", "region", "release"]);
  expect(tabApplicableFilters("resources")).toEqual(["pool", "runner", "region", "release"]);

  expect(visibleAnalyticsTabs(true).map((t) => t.id)).toEqual([
    "overview", "jobs", "resources", "runners", "cost", "regions", "operations",
  ]);
  expect(visibleAnalyticsTabs(false).map((t) => t.id)).toEqual([
    "overview", "jobs", "resources", "runners", "regions", "operations",
  ]);
});

test("shared TabBar supports URL hashes, aria-selected, and Arrow/Home/End keyboard navigation", () => {
  const tabsHtml = renderToStaticMarkup(
    <AnalyticsTabs activeTab="resources" canSeeCost={false} onSelectTab={() => {}} />,
  );
  expect(tabsHtml).toContain('role="tablist"');
  expect(tabsHtml).toContain('href="#/analytics/overview"');
  expect(tabsHtml).toContain('href="#/analytics/resources"');
  expect(tabsHtml).toContain('aria-selected="true"');
  expect(tabsHtml).not.toContain('href="#/analytics/cost"');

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
  const anchors = (tree.props.children as Array<ReactElement<{ onKeyDown: (e: KeyboardEvent<HTMLAnchorElement>) => void }>>)
    .filter((child) => isValidElement(child));

  const fireKey = (index: number, key: string) => {
    let prevented = false;
    anchors[index]!.props.onKeyDown({
      key,
      preventDefault: () => { prevented = true; },
    } as unknown as KeyboardEvent<HTMLAnchorElement>);
    expect(prevented).toBe(true);
  };

  fireKey(0, "ArrowRight");
  fireKey(0, "ArrowLeft");
  fireKey(1, "Home");
  fireKey(0, "End");
  expect(selected).toEqual(["jobs", "resources", "overview", "resources"]);
});

test("empty AnalyticsChart collapses to a one-line row and AnalyticsPanel uses plain interval metadata", () => {
  const emptyHtml = renderToStaticMarkup(<AnalyticsChart data={emptyReport} label="CPU" unit="cores" stacked={false} />);
  expect(emptyHtml).toBe('<p class="analytics-chart-empty-row" role="status">No measurements for this range</p>');
  expect(emptyHtml).not.toContain("Brush");
  expect(emptyHtml).not.toContain("Reset");

  const panelHtml = renderToStaticMarkup(<AnalyticsPanel
    title="Runner disk (temporary)"
    metrics={["ephemeralStorageBytes"]}
    merged={emptyReport}
    runnerReported
    seriesLimited={false}
    stacked={false}
    link="test-link"
  />);
  expect(panelHtml).toContain("<h3>Runner disk (temporary)</h3>");
  expect(panelHtml).toContain("Each point = 5 min");
  expect(panelHtml).toContain("Reported by the runner");
  expect(panelHtml).toContain('<p class="analytics-chart-empty-row" role="status">No measurements for this range</p>');
});

test("chart options auto-fit from first data by default, honor Full range, place legend above plot, remove slider, mark 1-2 point series, and support spark variant", () => {
  const from = Date.UTC(2026, 11, 14, 0, 0);
  const to = Date.UTC(2026, 11, 15, 0, 0);
  const latePoint = Date.UTC(2026, 11, 14, 18, 0);
  const onePointReport: AnalyticsResponse = {
    from,
    to,
    width: 300_000,
    source: "stored",
    current: [{
      id: "*",
      label: "Visible fleet",
      points: [
        { at: from, to: from + 300_000, value: null, samples: 0 },
        { at: latePoint, to: latePoint + 300_000, value: 2.5, samples: 1 },
      ],
    }],
    previous: null,
    events: [],
    moreEvents: false,
    rateCardMissing: false,
  };

  // Auto-fit clamps min near first data point; fullRange restores full [from, to].
  const fitted = computeChartXRange(onePointReport, false);
  expect(fitted.min).toBeGreaterThan(from);
  expect(fitted.min).toBeLessThanOrEqual(latePoint);
  expect(fitted.max).toBe(to);
  expect(computeChartXRange(onePointReport, true)).toEqual({ min: from, max: to });

  const autoOptions = buildAnalyticsChartOptions({
    data: onePointReport, unit: "cores", stacked: false, palette: samplePalette, isNarrow: false, fullRange: false,
  });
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
  const singleSeries = (autoOptions.series as Array<{ type: string; symbolSize?: number }>)[0]!;
  expect(singleSeries.type).toBe("scatter");
  expect(singleSeries.symbolSize).toBe(8);

  // Two-point series renders visible markers on a line and renders cleanly to SVG.
  const twoPointReport: AnalyticsResponse = {
    ...onePointReport,
    current: [{
      id: "*",
      label: "Visible fleet",
      points: [
        { at: latePoint, to: latePoint + 300_000, value: 1.5, samples: 1 },
        { at: latePoint + 600_000, to: latePoint + 900_000, value: 3.0, samples: 1 },
      ],
    }],
  };
  const twoPointOpts = buildAnalyticsChartOptions({
    data: twoPointReport, unit: "cores", stacked: false, palette: samplePalette, isNarrow: false, fullRange: true,
  });
  expect(twoPointOpts.xAxis).toMatchObject({ min: from, max: to });
  const twoSeries = (twoPointOpts.series as Array<{ type: string; showSymbol?: boolean; symbolSize?: number }>)[0]!;
  expect(twoSeries.type).toBe("line");
  expect(twoSeries.showSymbol).toBe(true);
  expect(twoSeries.symbolSize).toBe(8);

  const chart = init(null, null, { renderer: "svg", ssr: true, width: 640, height: 320 });
  chart.setOption(twoPointOpts);
  const svg = chart.renderToSVGString();
  chart.dispose();
  expect(svg).toContain("Visible fleet");
  expect(svg).toContain("cores");

  // Populated full chart renders compact Brush/Reset toolbar.
  const populatedHtml = renderToStaticMarkup(<AnalyticsChart data={twoPointReport} label="CPU" unit="cores" stacked={false} />);
  expect(populatedHtml).toContain('class="analytics-chart-toolbar"');
  expect(populatedHtml).toContain(">Brush</button>");
  expect(populatedHtml).toContain(">Reset</button>");

  // Sparkline variant hides axes, legend, dataZoom, and toolbar.
  const sparkOpts = buildAnalyticsChartOptions({
    data: twoPointReport, unit: "cores", stacked: false, palette: samplePalette, isNarrow: true, variant: "spark",
  });
  expect(sparkOpts.legend).toMatchObject({ show: false });
  expect(sparkOpts.xAxis).toMatchObject({ show: false });
  expect(sparkOpts.yAxis).toMatchObject({ show: false });
  expect(sparkOpts.dataZoom).toEqual([]);
  const sparkHtml = renderToStaticMarkup(<AnalyticsChart data={twoPointReport} label="CPU" unit="cores" stacked={false} variant="spark" />);
  expect(sparkHtml).toContain("analytics-chart-spark");
  expect(sparkHtml).not.toContain("Brush");
  expect(sparkHtml).not.toContain("Reset");

  // Adaptive y-axis unit formatting.
  expect(formatAdaptiveYAxisTick(0.5, "GiB", 0.75)).toBe("512 MiB");
  expect(formatAdaptiveYAxisTick(2, "GiB", 4)).toBe("2 GiB");
  expect(formatAdaptiveYAxisTick(0.25, "GB", 0.5)).toBe("250 MB");
  expect(formatAdaptiveYAxisTick(180, "s", 300)).toBe("3 m");
  expect(formatAdaptiveYAxisTick(7200, "s", 7200)).toBe("2 h");
  expect(formatAdaptiveYAxisTick(1.25, "USD", 5)).toBe("$1.25");
  expect(formatAdaptiveYAxisTick(95, "%", 100)).toBe("95%");
});

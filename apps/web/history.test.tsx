import { expect, test } from "bun:test";
import { init, use } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import { renderToStaticMarkup } from "react-dom/server";
import type { AnalyticsResponse, AnalyticsSummary } from "../../packages/metrics/analytics.ts";
import { AnalyticsChart, buildAnalyticsChartOptions, type ChartPalette } from "./analytics-chart.tsx";
import { AnalyticsPanel, ContainerTimes, DashboardSummary } from "./history.tsx";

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

test("empty fleet summary shows zeros and compact em dashes with tooltip explanations instead of placeholder text", () => {
  const html = renderToStaticMarkup(<DashboardSummary summary={emptySummary} canSeeCost compare={false} />);
  const visibleText = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  // Never show "Unknown" or verbose inline placeholder strings in visible card text.
  expect(html).not.toContain("Unknown");
  expect(visibleText).not.toContain("No completed jobs");
  expect(visibleText).not.toContain("Excludes canceled jobs");
  expect(visibleText).not.toContain("Idle & paused");
  expect(visibleText).not.toContain("Self-reported");
  expect(visibleText).not.toContain("No reports");
  expect(visibleText).not.toContain("Mean ");
  expect(visibleText).not.toContain("— / —");
  expect(html).not.toContain("analytics-stat-detail");

  // Metrics whose true value with no samples is zero render as 0 / $0.00 / 0 s.
  expect(html).toContain(">Current containers</span>");
  expect(html).toContain(">0</span>");
  expect(html).toContain(">$0.00</span>");
  expect(html.match(/>\$0\.00<\/span>/g)).toHaveLength(2);
  expect(html).toContain(">0 OOM · 0 s</span>");

  // Uncomputable ratios/percentiles render a single em dash with a tooltip reason.
  expect(html.match(/class="analytics-stat-empty"[^>]*>—<\/span>/g)).toHaveLength(5);
  expect(html).toContain('title="No non-canceled completed jobs in this range."');
  expect(html).toContain('title="No completed jobs in this range."');
  expect(html).toContain('title="No completed jobs with queue wait times in this range."');
  expect(html).toContain('title="No runner registrations in this range."');
  expect(html).toContain('title="No runner activity samples in this range."');

  // Explanatory sublabels live in help icon tooltips, not inline card bodies.
  expect(html).toContain('class="analytics-help"');
  expect(html).toContain('title="Share of non-canceled completed jobs that passed. Excludes canceled jobs."');
  expect(html).toContain('title="Share of five-minute runner activity samples spent idle or paused."');
  expect(html).toContain('title="Self-reported by runners (diagnostic only). Never used for billing, scaling, or drains."');
});

test("incomplete cost shows an em dash with tooltip when unpriced and partial suffix when partially priced", () => {
  const unpricedHtml = renderToStaticMarkup(<DashboardSummary summary={{
    ...emptySummary,
    todayCost: null,
    todayCostIncomplete: true,
    monthCost: 1.5,
    monthCostIncomplete: true,
  }} canSeeCost compare={false} />);

  expect(unpricedHtml).not.toContain("Unknown");
  expect(unpricedHtml).toContain('title="Measured cost unavailable: missing usage measurements or a rate card."');
  expect(unpricedHtml).toContain(">$1.50 · partial</span>");
  expect(unpricedHtml).toContain('title="Partial cost: some usage is missing measurements or a rate card."');
});

test("populated summary renders numeric stats, compact job breakdown, mean duration, and trend deltas", () => {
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
  expect(html).toContain("Mean 45 s");
  expect(html).toContain(">2.5 s / 15 s</span>");
  expect(html).toContain(">6 s / 18 s</span>");
  expect(html).toContain(">25%</span>");
  expect(html).toContain(">2 OOM · 7.5 s</span>");
  expect(html).toContain("vs prior");
});

test("empty ContainerTimes shows 0 runner-hours instead of Unknown", () => {
  const html = renderToStaticMarkup(<ContainerTimes summary={{
    observedRunnerHours: null,
    lifetimeCounts: [0, 0, 0, 0, 0],
    containersList: [],
    moreContainers: false,
  }} />);
  expect(html).not.toContain("Unknown");
  expect(html).toContain(">Total observed runner-hours in range</span>");
  expect(html).toContain(">0</span>");
});

test("empty AnalyticsChart renders at normal height with zeroed axes and a single short empty-state line", () => {
  const emptyHtml = renderToStaticMarkup(<AnalyticsChart data={emptyReport} label="CPU" unit="cores" stacked={false} />);
  expect(emptyHtml).toContain('class="analytics-chart-frame" data-empty="true"');
  expect(emptyHtml).toContain('class="history-chart analytics-chart"');
  expect(emptyHtml).toContain('<p class="analytics-chart-empty">No measurements for this range</p>');
  expect(emptyHtml).toContain('aria-label="CPU by time: no measurements for this range"');
  expect(emptyHtml).not.toContain("Brush range");
  expect(emptyHtml).not.toContain("Reset zoom");

  // ECharts actually draws the unit label, zeroed Y-axis ticks (0 and 1), and time X-axis labels.
  const options = buildAnalyticsChartOptions({
    data: emptyReport, unit: "cores", stacked: false, palette: samplePalette, isNarrow: false,
  });
  expect(options.series).toEqual([]);
  const chart = init(null, null, { renderer: "svg", ssr: true, width: 640, height: 300 });
  chart.setOption(options);
  const svg = chart.renderToSVGString();
  chart.dispose();
  const texts = [...svg.matchAll(/<text[^>]*>([^<]+)<\/text>/g)].map((match) => match[1]);
  expect(texts).toContain("cores");
  expect(texts).toContain("0");
  expect(texts).toContain("1");
  expect(texts.length).toBeGreaterThanOrEqual(5);

  // Series containing only null buckets also renders as an empty zeroed-axis chart.
  const allNull: AnalyticsResponse = {
    ...emptyReport,
    current: [{
      id: "*",
      label: "Visible fleet",
      points: [{ at: emptyReport.from, to: emptyReport.from + 300_000, value: null, samples: 0 }],
    }],
  };
  const allNullOptions = buildAnalyticsChartOptions({
    data: allNull, unit: "GiB", stacked: false, palette: samplePalette, isNarrow: false,
  });
  expect(allNullOptions.series).toEqual([]);
  expect(allNullOptions.yAxis).toMatchObject({ min: 0, max: 1, interval: 1 });

  // Populated chart omits empty-state overlay and shows interactive controls.
  const populated: AnalyticsResponse = {
    ...emptyReport,
    current: [{
      id: "*",
      label: "Visible fleet",
      points: [{ at: emptyReport.from, to: emptyReport.from + 300_000, value: 2.5, samples: 1 }],
    }],
  };
  const populatedHtml = renderToStaticMarkup(<AnalyticsChart data={populated} label="CPU" unit="cores" stacked={false} />);
  expect(populatedHtml).not.toContain('data-empty="true"');
  expect(populatedHtml).not.toContain("analytics-chart-empty");
  expect(populatedHtml).toContain("Brush range");
  expect(populatedHtml).toContain("Reset zoom");
});

test("AnalyticsPanel renders the chart slot even when empty without duplicating empty-state lines", () => {
  const html = renderToStaticMarkup(<AnalyticsPanel
    title="CPU"
    metrics={["cpuCores", "cpuPeak"]}
    merged={emptyReport}
    runnerReported={false}
    seriesLimited={false}
    stacked={false}
    link="test-link"
  />);
  expect(html).toContain('<h3>CPU</h3>');
  expect(html).toContain("Stored · 5 min bins");
  expect(html).toContain('class="history-chart analytics-chart"');
  expect(html).not.toContain('<p class="muted">No measurements for this range.</p>');
});

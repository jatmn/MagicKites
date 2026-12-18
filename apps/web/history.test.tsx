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
import type { FleetResponse } from "./fleet-model.ts";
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
  pools: [
    {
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
    },
  ],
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
  pools: [
    {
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
    },
  ],
};

test("DrilldownKpis empty state renders zeros, em dashes with tooltip reasons, and zero Unknown", () => {
  const jobsHtml = renderToStaticMarkup(
    <DrilldownKpis
      tab="jobs"
      summary={emptySummary}
      reports={{}}
      containers={undefined}
      canSeeCost
      compare={false}
    />,
  );
  const runnersHtml = renderToStaticMarkup(
    <DrilldownKpis
      tab="runners"
      summary={emptySummary}
      reports={{}}
      containers={{ observedRunnerHours: 0 }}
      canSeeCost
      compare={false}
    />,
  );
  const resourcesHtml = renderToStaticMarkup(
    <DrilldownKpis
      tab="resources"
      summary={emptySummary}
      reports={{}}
      containers={undefined}
      canSeeCost
      compare={false}
    />,
  );
  const costHtml = renderToStaticMarkup(
    <DrilldownKpis
      tab="cost"
      summary={emptySummary}
      reports={{}}
      containers={undefined}
      canSeeCost
      compare={false}
    />,
  );

  for (const html of [jobsHtml, runnersHtml, resourcesHtml, costHtml]) {
    expect(html).not.toContain("Unknown");
    expect(html).not.toContain("<dl");
    expect(html).toContain('data-slot="stat-card"');
  }

  expect(jobsHtml).toContain(">0</span>");
  expect(jobsHtml.match(/data-empty="true"[^>]*>—<\/span>/g)).toHaveLength(3);
  expect(jobsHtml).toContain(
    'title="No non-canceled completed jobs in this range."',
  );
  expect(jobsHtml).toContain('title="No completed jobs in this range."');
  expect(jobsHtml).toContain(
    'title="No completed jobs with queue wait times in this range."',
  );

  expect(runnersHtml).toContain(">Runners now</span>");
  expect(runnersHtml).toContain(">0</span>");
  expect(runnersHtml).toContain(">0 h</span>");
  expect(runnersHtml).toContain(
    'title="No new runners connected in this range."',
  );
  expect(runnersHtml).toContain(
    'title="No runner activity samples in this range."',
  );

  expect(resourcesHtml).toContain(">0 memory · 0 s CPU</span>");
  expect(costHtml.match(/>\$0\.00<\/span>/g)).toHaveLength(2);
});

test("DrilldownKpis incomplete cost shows em dash with tooltip when unpriced and Partial badge when partially priced", () => {
  const costHtml = renderToStaticMarkup(
    <DrilldownKpis
      tab="cost"
      summary={{
        ...emptySummary,
        todayCost: null,
        todayCostIncomplete: true,
        monthCost: 1.5,
        monthCostIncomplete: true,
      }}
      reports={{}}
      containers={undefined}
      canSeeCost
      compare={false}
    />,
  );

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

  const jobsHtml = renderToStaticMarkup(
    <DrilldownKpis
      tab="jobs"
      summary={populated}
      reports={{}}
      containers={undefined}
      canSeeCost
      compare
    />,
  );
  expect(jobsHtml).toContain(">10</span>");
  expect(jobsHtml).toContain("9 passed · 1 failed");
  expect(jobsHtml).toContain(">90%</span>");
  expect(jobsHtml).toContain(">12.4 s / 2 min 15 s</span>");
  expect(jobsHtml).toContain("Average 45 s");
  expect(jobsHtml).toContain(">2.5 s / 15 s</span>");
  expect(jobsHtml).toContain("vs prior");

  const runnersHtml = renderToStaticMarkup(
    <DrilldownKpis
      tab="runners"
      summary={populated}
      reports={{}}
      containers={{ observedRunnerHours: 12.5 }}
      canSeeCost
      compare
      fleet={{
        ...activeFleet,
        pools: [
          {
            ...activeFleet.pools[0]!,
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
      }}
      runnersBySize={{
        from: 0,
        to: 3_600_000,
        width: 300_000,
        source: "stored",
        current: [
          {
            id: "Slim · 1 vCPU / 5 GiB",
            label: "Slim · 1 vCPU / 5 GiB",
            points: [{ at: 0, to: 300_000, value: 1, samples: 1 }],
          },
          {
            id: "Standard · 2 vCPU / 8 GiB",
            label: "Standard · 2 vCPU / 8 GiB",
            points: [{ at: 0, to: 300_000, value: 2, samples: 1 }],
          },
        ],
        previous: null,
        events: [],
        moreEvents: false,
        rateCardMissing: false,
      }}
    />,
  );
  expect(runnersHtml).toContain(">3</span>");
  expect(runnersHtml).toContain("Runners by size");
  expect(runnersHtml).toContain(">1 × Slim</span>");
  expect(runnersHtml).toContain(">2 × Standard</span>");
  expect(runnersHtml).not.toContain("1 × XL");
  expect(runnersHtml).toContain("Jobs run");
  expect(runnersHtml).toContain("9 passed · 1 failed");
  expect(runnersHtml).toContain(">6 s / 18 s</span>");
  expect(runnersHtml).toContain(">25%</span>");
  expect(runnersHtml).toContain(">12.5 h</span>");
  expect(runnersHtml).toContain("vs prior");

  const costHtml = renderToStaticMarkup(
    <DrilldownKpis
      tab="cost"
      summary={populated}
      reports={{}}
      containers={undefined}
      canSeeCost
      compare
    />,
  );
  expect(costHtml).toContain(">$1.25</span>");
  expect(costHtml).toContain(">$14.50</span>");

  const resourcesHtml = renderToStaticMarkup(
    <DrilldownKpis
      tab="resources"
      summary={populated}
      reports={{}}
      containers={undefined}
      canSeeCost
      compare
    />,
  );
  expect(resourcesHtml).toContain(">2 memory · 7.5 s CPU</span>");
});

test("OverviewStatusHeader renders 6 cards with starting/shutting-down runner breakdown, combined Cost, valid Alerts link HTML, and em-dash Queue depth fallback", () => {
  const html = renderToStaticMarkup(
    <OverviewStatusHeader
      summary={{
        ...emptySummary,
        queueWaitP50Seconds: 3,
        queueWaitP95Seconds: 12,
        todayCost: 2.4,
        monthCost: 22.1,
      }}
      fleet={activeFleet}
      canSeeCost
      compare={false}
    />,
  );
  expect(html).not.toContain("Unknown");
  expect(html).not.toContain("<dl");
  expect(html).not.toContain("<dt");
  // Exactly 6 cards when cost is visible (no orphan 7th card on row 2).
  expect(html.match(/<div data-slot="stat-card"/g)).toHaveLength(6);
  expect(html).toContain("Fleet health");
  expect(html).toContain("Healthy");
  expect(html).toContain("Runners");
  // Keep the secondary line short and put nonzero transitions in the help tip.
  expect(html).toContain("2 busy · 1 idle");
  expect(html).toContain("1 starting and 1 shutting down");
  expect(html).toContain("Jobs waiting");
  expect(html).toContain(">2</span>");
  expect(html).toContain("Wait 3 s / 12 s");
  expect(html).toContain("Jobs");
  expect(html).toMatch(/<a href="#\/activity"[^>]*>Alerts<\/a>/);
  for (const view of [
    html,
    ...(["cost", "regions"] as const).map((tab) =>
      renderToStaticMarkup(
        <DrilldownKpis
          tab={tab}
          summary={emptySummary}
          reports={{}}
          containers={undefined}
          canSeeCost
          compare={false}
        />,
      ),
    ),
  ]) {
    expect(view).toContain(">Cost this month</span>");
    expect(view).toContain("so far this UTC month");
  }
  expect(html).toContain(">$22.10</span>");
  expect(html).toContain("Today $2.40");

  // When fleet is absent, Jobs waiting renders em dash with tooltip (never puts typical/slowest wait as primary value).
  const noFleetHtml = renderToStaticMarkup(
    <OverviewStatusHeader
      summary={{
        ...emptySummary,
        queueWaitP50Seconds: 3,
        queueWaitP95Seconds: 12,
      }}
      fleet={null}
      canSeeCost={false}
      compare={false}
    />,
  );
  expect(noFleetHtml).toContain("min-[1280px]:grid-cols-5");
  expect(noFleetHtml.match(/<div data-slot="stat-card"/g)).toHaveLength(5);
  expect(noFleetHtml).not.toContain(">Cost this month</span>");
  expect(noFleetHtml).not.toContain("Unknown");
  expect(noFleetHtml).toContain('title="Waiting for live fleet status."');
  expect(noFleetHtml).toContain(
    'title="Live count of jobs waiting is unavailable until fleet status loads."',
  );
  expect(noFleetHtml).toContain("Wait 3 s / 12 s");
  expect(noFleetHtml).not.toContain(">3 s / 12 s</span>");
});

const fleetHealthCard = (html: string) =>
  html.slice(
    html.indexOf('data-slot="stat-card"'),
    html.indexOf('data-slot="stat-card"', html.indexOf("Fleet health")),
  );

test("Fleet health shows its whole reason and why it matters, and opens Alerts or the Needs attention list", () => {
  queries.setQueryData(["manager-panel", "/v1/alerts"], {
    alerts: [
      {
        key: "queue-wait-high:pool-a",
        kind: "queue-wait-high",
        severity: "warning",
        status: "open",
        message: "Linux AMD64 has 3 waiting jobs.",
        poolId: "pool-a",
      },
    ],
  });
  const attention = fleetHealthCard(
    renderToStaticMarkup(
      <OverviewStatusHeader
        summary={emptySummary}
        fleet={activeFleet}
        canSeeCost={false}
        compare={false}
      />,
    ),
  );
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

  queries.setQueryData(["manager-panel", "/v1/alerts"], { alerts: [] });
  const healthy = fleetHealthCard(
    renderToStaticMarkup(
      <OverviewStatusHeader
        summary={emptySummary}
        fleet={activeFleet}
        canSeeCost={false}
        compare={false}
      />,
    ),
  );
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
  const noFleetHtml = renderToStaticMarkup(
    <OverviewNeedsAttention fleet={null} summary={emptySummary} />,
  );
  expect(noFleetHtml).toBe("");

  const healthyFleetNoAlerts: FleetResponse = {
    ...activeFleet,
    totals: { ...activeFleet.totals, drainingRunners: 0 },
  };
  queries.setQueryData(["manager-panel", "/v1/alerts"], { alerts: [] });
  expect(
    renderToStaticMarkup(
      <OverviewNeedsAttention
        fleet={healthyFleetNoAlerts}
        summary={emptySummary}
      />,
    ),
  ).toBe("");

  // Open alerts render as shared AttentionList rows with severity styling and their fix link.
  queries.setQueryData(["manager-panel", "/v1/alerts"], {
    alerts: [
      {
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
      },
    ],
  });
  const alertHtml = renderToStaticMarkup(
    <OverviewNeedsAttention
      fleet={healthyFleetNoAlerts}
      summary={emptySummary}
    />,
  );
  expect(alertHtml).toContain('data-slot="attention-list"');
  expect(alertHtml).toContain('data-severity="critical"');
  expect(alertHtml).toContain('href="#/runners/runner-1?pod=pod-1"');
  expect(alertHtml).not.toContain("analytics-attention");
  queries.setQueryData(["manager-panel", "/v1/alerts"], { alerts: [] });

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
  expect(items.map((item) => [item.id, item.href])).toEqual([
    ["analytics:failed-jobs", "#/analytics/jobs"],
    ["analytics:memory-limit-hits", "#/analytics/resources"],
    ["analytics:cpu-limit-hits", "#/analytics/resources"],
  ]);
  expect(items[0]!.label).toBe("2 failed jobs in range (1 timed out)");
  expect(items[1]!.label).toBe("3 jobs stopped for running out of memory");
  expect(items[2]!.label).toBe("18 s slowed by the CPU limit");
});

test("missing fleet readings show an attention link instead of the fleet metrics", () => {
  const html = renderToStaticMarkup(
    <FleetStatusLinks
      data={missingTotalsFleet}
      mode="polling"
      updatedAt={Date.now()}
    />,
  );
  expect(html).toContain("Attention");
  expect(html).toContain("Checking alerts");
  expect(html).not.toContain("0 open alerts");
  expect(html).not.toContain("Shutting down");
  expect(html).not.toContain("Pools needing attention");
});

test("stale fleet updates do not show healthy even when there are no open alerts", () => {
  queries.setQueryData(["manager-panel", "/v1/alerts"], { alerts: [] });
  const html = renderToStaticMarkup(
    <FleetStatusLinks
      data={activeFleet}
      mode="sse"
      updatedAt={Date.now() - 31_000}
    />,
  );
  expect(html).toContain("Attention");
  expect(html).toContain("Out of date");
  expect(html).toContain("0 open alerts");
  // Both top-bar pills share the compact badge size inside line-box-free links.
  const links = html.match(/<a\b[^>]*>/g) ?? [];
  expect(links).toHaveLength(2);
  for (const link of links) expect(link).toContain("inline-flex");
  expect(html.match(/data-size="compact"/g)).toHaveLength(2);
});

test("runner lifetimes are their own section without a second runner hours card", () => {
  const empty = renderToStaticMarkup(
    <ContainerTimes
      summary={{
        lifetimeCounts: [0, 0, 0, 0, 0],
        containersList: [],
        moreContainers: false,
      }}
    />,
  );
  expect(empty).not.toContain("Unknown");
  expect(empty).not.toContain("Runner hours");
  expect(empty).toMatch(
    /^<section[^>]*aria-label="How long runners lasted"[^>]*>[\s\S]*<h3>How long runners lasted<\/h3>/,
  );
  expect(empty).toContain("No finished runners in this period.");
  // All five lifetime buckets share one auto-fit row instead of a 4 + 1 grid.
  const ended = renderToStaticMarkup(
    <ContainerTimes
      summary={{
        lifetimeCounts: [1, 2, 3, 4, 5],
        containersList: [],
        moreContainers: false,
      }}
    />,
  );
  const grids = ended.match(/data-slot="stat-card-grid"[^>]*class="[^"]*"/g);
  expect(grids).toHaveLength(1);
  expect(grids?.[0]).toContain("auto-fit");
  expect(ended).not.toContain("min-[720px]:grid-cols-4");
  expect(ended.match(/data-slot="stat-card"/g)).toHaveLength(5);
});

test("per-tab filter scoping includes Size and hides inapplicable filters while Cost tab hides when caller lacks cost access", () => {
  expect(tabApplicableFilters("jobs")).toEqual([
    "pool",
    "runner",
    "size",
    "release",
  ]);
  expect(tabApplicableFilters("cost")).toEqual(["pool", "size", "region"]);
  expect(tabApplicableFilters("regions")).toEqual(["pool", "size", "region"]);
  expect(tabApplicableFilters("overview")).toEqual([
    "pool",
    "runner",
    "size",
    "region",
    "release",
  ]);
  expect(tabApplicableFilters("resources")).toEqual([
    "pool",
    "runner",
    "size",
    "region",
    "release",
  ]);
  expect(tabApplicableFilters("runners")).toEqual([
    "pool",
    "runner",
    "size",
    "region",
    "release",
  ]);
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

test("empty AnalyticsChart collapses to a one-line row and AnalyticsPanel uses plain interval metadata", () => {
  const emptyHtml = renderToStaticMarkup(
    <AnalyticsChart
      data={emptyReport}
      label="CPU"
      unit="cores"
      stacked={false}
    />,
  );
  expect(emptyHtml).toMatch(
    /^<div data-slot="empty-state"[^>]*role="status"[^>]*><div[^>]*><span>No measurements for this range<\/span><\/div><\/div>$/,
  );
  expect(emptyHtml).not.toContain("Brush");
  expect(emptyHtml).not.toContain("Reset");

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
  expect(panelHtml).toContain("<h3>Runner disk (temporary)</h3>");
  expect(panelHtml).toContain("Each point = 5 min");
  expect(panelHtml).toContain("Reported by the runner");
  expect(panelHtml).toContain("<span>No measurements for this range</span>");
});

test("chart options auto-fit with 5% leading pad, honor Full range, place legend above plot, remove slider, render 1-2 point series as scatter markers and 3+ as lines, and support spark variant", () => {
  const from = Date.UTC(2026, 11, 14, 0, 0);
  const to = Date.UTC(2026, 11, 15, 0, 0);
  const latePoint = Date.UTC(2026, 11, 14, 18, 0);
  const onePointReport: AnalyticsResponse = {
    from,
    to,
    width: 300_000,
    source: "stored",
    current: [
      {
        id: "*",
        label: "Visible fleet",
        points: [
          { at: from, to: from + 300_000, value: null, samples: 0 },
          { at: latePoint, to: latePoint + 300_000, value: 2.5, samples: 1 },
        ],
      },
    ],
    previous: null,
    events: [],
    moreEvents: false,
    rateCardMissing: false,
  };

  // Auto-fit applies 5% leading padding (6h * 5% = 18m > 5m bucket width); fullRange restores full [from, to].
  const fitted = computeChartXRange(onePointReport, false);
  const expectedPad = Math.round((to - latePoint) * 0.05);
  expect(fitted.min).toBe(latePoint - expectedPad);
  expect(fitted.max).toBe(to);
  expect(computeChartXRange(onePointReport, true)).toEqual({
    min: from,
    max: to,
  });

  const autoOptions = buildAnalyticsChartOptions({
    data: onePointReport,
    unit: "cores",
    stacked: false,
    palette: samplePalette,
    isNarrow: false,
    fullRange: false,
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
  const singleSeries = (
    autoOptions.series as Array<{ type: string; symbolSize?: number }>
  )[0]!;
  expect(singleSeries.type).toBe("scatter");
  expect(singleSeries.symbolSize).toBe(8);

  // Two-point series also renders as scatter markers (not a line).
  const twoPointReport: AnalyticsResponse = {
    ...onePointReport,
    current: [
      {
        id: "*",
        label: "Visible fleet",
        points: [
          { at: latePoint, to: latePoint + 300_000, value: 1.5, samples: 1 },
          {
            at: latePoint + 600_000,
            to: latePoint + 900_000,
            value: 3.0,
            samples: 1,
          },
        ],
      },
    ],
  };
  const twoPointOpts = buildAnalyticsChartOptions({
    data: twoPointReport,
    unit: "cores",
    stacked: false,
    palette: samplePalette,
    isNarrow: false,
    fullRange: true,
  });
  expect(twoPointOpts.xAxis).toMatchObject({ min: from, max: to });
  const twoSeries = (
    twoPointOpts.series as Array<{ type: string; symbolSize?: number }>
  )[0]!;
  expect(twoSeries.type).toBe("scatter");
  expect(twoSeries.symbolSize).toBe(8);

  // Three-point series renders as a line and renders cleanly to SVG.
  const threePointReport: AnalyticsResponse = {
    ...onePointReport,
    current: [
      {
        id: "*",
        label: "Visible fleet",
        points: [
          { at: latePoint, to: latePoint + 300_000, value: 1.5, samples: 1 },
          {
            at: latePoint + 300_000,
            to: latePoint + 600_000,
            value: 2.2,
            samples: 1,
          },
          {
            at: latePoint + 600_000,
            to: latePoint + 900_000,
            value: 3.0,
            samples: 1,
          },
        ],
      },
    ],
  };
  const threePointOpts = buildAnalyticsChartOptions({
    data: threePointReport,
    unit: "cores",
    stacked: false,
    palette: samplePalette,
    isNarrow: false,
    fullRange: true,
  });
  const threeSeries = (
    threePointOpts.series as Array<{ type: string; showSymbol?: boolean }>
  )[0]!;
  expect(threeSeries.type).toBe("line");
  expect(threeSeries.showSymbol).toBe(true);

  const chart = init(null, null, {
    renderer: "svg",
    ssr: true,
    width: 640,
    height: 320,
  });
  chart.setOption(threePointOpts);
  const svg = chart.renderToSVGString();
  chart.dispose();
  expect(svg).toContain("Visible fleet");
  expect(svg).toContain("cores");

  // Populated full chart renders compact Brush/Reset icon toolbar.
  const populatedHtml = renderToStaticMarkup(
    <AnalyticsChart
      data={threePointReport}
      label="CPU"
      unit="cores"
      stacked={false}
    />,
  );
  expect(populatedHtml).toContain("analytics-chart-toolbar");
  expect(populatedHtml).toContain('aria-label="Brush zoom"');
  expect(populatedHtml).toContain('title="Brush to zoom"');
  expect(populatedHtml).toContain('aria-label="Reset chart zoom"');
  expect(populatedHtml).toContain('title="Reset zoom"');

  // Sparkline variant hides axes, legend, dataZoom, and toolbar.
  const sparkOpts = buildAnalyticsChartOptions({
    data: threePointReport,
    unit: "cores",
    stacked: false,
    palette: samplePalette,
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
    data: {
      ...onePointReport,
      current: [
        {
          id: "*",
          label: "Jobs",
          points: [0, null, 1, null, 2].map((value, i) => ({
            at: latePoint + i * onePointReport.width,
            value,
            samples: value === null ? 0 : 1,
          })),
        },
      ],
    },
    unit: "jobs",
    stacked: false,
    palette: samplePalette,
    isNarrow: true,
  };
  const sparseSpark = buildAnalyticsChartOptions({
    ...isolated,
    variant: "spark",
  });
  expect(sparseSpark.series).toMatchObject([
    { type: "scatter", symbolSize: 5 },
  ]);
  expect(buildAnalyticsChartOptions(isolated).series).toMatchObject([
    { type: "line", connectNulls: false },
  ]);
  const sparkHtml = renderToStaticMarkup(
    <AnalyticsChart
      data={threePointReport}
      label="CPU"
      unit="cores"
      stacked={false}
      variant="spark"
    />,
  );
  expect(sparkHtml).toContain("analytics-chart-spark");
  expect(sparkHtml).not.toContain("Brush");
  expect(sparkHtml).not.toContain("Reset");

  // Adaptive y-axis unit formatting.
  expect(formatAdaptiveYAxisTick(0.5, "GB", 0.75)).toBe("500 MB");
  expect(formatAdaptiveYAxisTick(2, "GB", 4)).toBe("2 GB");
  expect(formatAdaptiveYAxisTick(0.25, "GB", 0.5)).toBe("250 MB");
  expect(formatAdaptiveYAxisTick(180, "s", 300)).toBe("3 min");
  expect(formatAdaptiveYAxisTick(7200, "s", 7200)).toBe("2 h");
  expect(formatAdaptiveYAxisTick(1.25, "USD", 5)).toBe("$1.25");
  expect(formatAdaptiveYAxisTick(95, "%", 100)).toBe("95%");
  expect(formatAdaptiveYAxisTick(150, "s", 300)).toBe("2.5 min");
  expect(formatAdaptiveYAxisTick(5400, "s", 7200)).toBe("1.5 h");
  expect(formatAdaptiveYAxisTick(1.5, "h", 4)).toBe("1.5 h");
  expect(formatAdaptiveYAxisTick(1234.5, "USD", 2000)).toBe("$1,234.50");
  // Axis steps on a sub-dollar scale stay distinct.
  expect(formatAdaptiveYAxisTick(0.002, "USD", 0.004)).toBe("$0.002");
});

test("pool activity draws runner states as lines, preserves gaps and draws scale markers in both themes", () => {
  const { from, width } = emptyReport;
  const data = {
    ...emptyReport,
    to: from + 4 * width,
    current: ["Busy", "Paused", "Waiting"].map((label) => ({
      id: label.toLowerCase(),
      label,
      points: [1, null, 2, 3].map((value, i) => ({
        at: from + i * width,
        value,
        samples: value === null ? 0 : 1,
      })),
    })),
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
    const options = buildAnalyticsChartOptions({
      data,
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
    const chart = init(null, null, {
      renderer: "svg",
      ssr: true,
      width: palette === samplePalette ? 900 : 360,
      height: 320,
    });
    try {
      chart.setOption(options);
      const svg = chart.renderToSVGString();
      for (const color of palette.series.slice(0, 3))
        expect(svg).toContain(color);
    } finally {
      chart.dispose();
    }
  }
});

test("Analytics overview draws Runners by size and Jobs over time as line charts", () => {
  const { from, width } = emptyReport;
  const series = (labels: string[]) =>
    labels.map((label, index) => ({
      id: label.toLowerCase(),
      label,
      points: [3, null, 1, 2].map((value, i) => ({
        at: from + i * width,
        value: value === null ? null : value + index,
        samples: value === null ? 0 : 1,
      })),
    }));
  for (const [panel, labels] of [
    [overviewPanels.runnersBySize, ["Standard", "Large"]],
    [overviewPanels.jobsOverTime, ["Passed", "Failed", "Canceled"]],
  ] as const) {
    expect(panel.stacked).toBe(false);
    const options = buildAnalyticsChartOptions({
      data: {
        ...emptyReport,
        to: from + 4 * width,
        current: series([...labels]),
      },
      palette: samplePalette,
      unit: "count",
      stacked: panel.stacked,
      isNarrow: false,
    });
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
  const nonNegative = {
    ...emptyReport,
    to: from + 2 * width,
    current: [
      {
        id: "a",
        label: "Series A",
        points: [
          { at: from, value: 4, samples: 1 },
          { at: from + width, value: 8, samples: 1 },
        ],
      },
    ],
  };
  const withNegative = {
    ...nonNegative,
    current: [
      {
        id: "a",
        label: "Series A",
        points: [
          { at: from, value: -10, samples: 1 },
          { at: from + width, value: 5, samples: 1 },
        ],
      },
    ],
  };

  const positiveOptions = buildAnalyticsChartOptions({
    data: nonNegative,
    unit: "count",
    stacked: false,
    palette: samplePalette,
    isNarrow: false,
    fullRange: true,
  });
  const negativeOptions = buildAnalyticsChartOptions({
    data: withNegative,
    unit: "count",
    stacked: false,
    palette: samplePalette,
    isNarrow: false,
    fullRange: true,
  });

  const negativeYAxis = negativeOptions.yAxis as Record<string, unknown>;
  expect(Object.hasOwn(negativeYAxis, "min")).toBe(true);
  expect(negativeYAxis.min).toBeUndefined();

  const chart = init(null, null, {
    renderer: "svg",
    ssr: true,
    width: 600,
    height: 300,
  });
  try {
    chart.setOption(positiveOptions, { replaceMerge: ["series", "dataZoom"] });
    chart.setOption(negativeOptions, { replaceMerge: ["series", "dataZoom"] });
    expect(chart.renderToSVGString()).toMatch(/>-\d+<\/text>/);
  } finally {
    chart.dispose();
  }
});

const sizeSeries = (label: string, value: number) => ({
  id: label,
  label,
  points: [{ at: 0, to: 300_000, value, samples: 1 }],
});

test("Runners by size counts one entry per spec however its label is spelled", () => {
  const html = renderToStaticMarkup(
    <DrilldownKpis
      tab="runners"
      summary={emptySummary}
      reports={{}}
      containers={{ observedRunnerHours: 0 }}
      canSeeCost={false}
      compare={false}
      runnersBySize={{
        ...emptyReport,
        current: [
          sizeSeries("Custom · 1 vCPU / 1 GiB", 1),
          sizeSeries("Custom · 1 core / 1 GB", 1),
          sizeSeries("Standard · 2 vCPU / 8 GiB", 1),
          sizeSeries("Standard · 2 cores / 8 GB", 0.5),
        ],
      }}
    />,
  );
  expect(html).toContain(">1.5 × Standard</span>");
  expect(html).toContain(">2 × Custom</span>");
  expect(html).toContain("2 sizes in range");
  expect(html).not.toContain(">1 × Custom</span>");
});

test("Runners by size shows pill chips named after presets and Settings sizes, with other custom specs grouped", () => {
  setRunnerSizeCatalog({
    namedSizes: [{ name: "Builder", cpuMillis: 3_000, memoryMiB: 6_144 }],
    hiddenPresets: [],
  });
  try {
    const html = renderToStaticMarkup(
      <DrilldownKpis
        tab="runners"
        summary={emptySummary}
        reports={{}}
        containers={{ observedRunnerHours: 0 }}
        canSeeCost={false}
        compare={false}
        runnersBySize={{
          ...emptyReport,
          current: [
            sizeSeries("Standard · 2 cores / 8 GB", 2),
            sizeSeries("Custom · 3 cores / 6 GB", 1),
            sizeSeries("Custom · 1 core / 1 GB", 1),
            sizeSeries("Custom · 1.5 cores / 3 GB", 1),
          ],
        }}
      />,
    );
    const chips = [
      ...html.matchAll(/data-slot="status-badge"[^>]*>([^<]*)<\/span>/g),
    ].map((match) => match[1]);
    expect(chips).toEqual(["2 × Standard", "1 × Builder", "2 × Custom"]);
    expect(html).toContain('title="Builder · 3 cores / 6 GB"');
    expect(html).toContain("3 sizes in range");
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
    const options = buildAnalyticsChartOptions({
      data,
      palette: samplePalette,
      stacked: true,
      unit,
      isNarrow: false,
    });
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

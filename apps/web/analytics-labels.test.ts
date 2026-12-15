import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { analyticsMetrics, type AnalyticsResponse, type AnalyticsSummary } from "../../packages/metrics/analytics.ts";
import {
  allDisplayedAnalyticsLabels, analyticsKpiLabels, analyticsMetaLabels, metricDisplay, metricGroupLabels,
} from "./analytics-labels.ts";
import { analyticsTabs } from "./dashboard-navigation.ts";
import { CommandStrip } from "./dashboard-pages.tsx";
import { containerRows, runnersToCsv, type FleetResponse } from "./fleet-model.ts";
import { FleetTotals } from "./fleet-view.tsx";
import {
  AnalyticsPanel, ContainerTimes, DrilldownKpis, OverviewNeedsAttention, OverviewStatusHeader,
} from "./history.tsx";

const bannedJargon = /\b(?:ephemeral|egress|p50|p95|oom|throttled|registration|pods?|draining?|observed|in[\s-]+flight)\b/i;

function visibleText(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

const sampleSummary: AnalyticsSummary = {
  containers: 2,
  todayCost: 1.5,
  todayCostIncomplete: true,
  monthCost: 12.25,
  monthCostIncomplete: false,
  totalJobs: 10,
  passedJobs: 9,
  failedJobs: 1,
  timedOutJobs: 0,
  canceledJobs: 0,
  successRate: 90,
  averageJobSeconds: 45,
  durationP50Seconds: 12,
  durationP95Seconds: 120,
  queueWaitP50Seconds: 2,
  queueWaitP95Seconds: 10,
  registrationP50Seconds: 5,
  registrationP95Seconds: 15,
  idleShare: 0.25,
  oomKills: 1,
  throttledSeconds: 4,
};

const sampleFleet: FleetResponse = {
  access: { githubUserId: 1, pools: "*" },
  totals: {
    desiredRunners: 3,
    inFlightRunners: 2,
    observedRunners: 1,
    observedPools: 1,
    totalPools: 2,
    readyPods: 2,
    connectedAgents: null,
    busyAgents: null,
    idleAgents: null,
    pausedAgents: 1,
    startingRunners: 1,
    drainingRunners: 1,
    unregisteredPods: 1,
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
    desired: 3,
    inFlight: 2,
    observed: 1,
    status: "unavailable",
    lastObservedAt: null,
    agentsReadable: false,
    queueAgents: null,
    runners: [{
      id: "r1",
      name: "ci-01",
      state: "ready",
      release: "0.2.0",
      digest: null,
      pods: [{
        id: "p1",
        region: "DE",
        firstSeenAt: null,
        status: "Running",
        containers: [{ id: "c1", name: "runner", ready: true, restarts: 0, exitCode: null }],
        agent: null,
        cpuCores: 1,
        cpuLimitCores: 2,
        ramBytes: 512 * 1024 ** 2,
        ramLimitBytes: 1024 ** 3,
        ephemeralBytes: 128 * 1024 ** 2,
        ephemeralLimitBytes: 1024 ** 3,
        egressBytesPerSecond: null,
        reported: null,
      }],
    }],
  }],
};

const sampleReport: AnalyticsResponse = {
  from: Date.UTC(2026, 11, 14, 0, 0),
  to: Date.UTC(2026, 11, 15, 0, 0),
  width: 300_000,
  source: "stored",
  current: [{
    id: "*",
    label: "Visible fleet",
    points: [{ at: Date.UTC(2026, 11, 14, 12, 0), to: Date.UTC(2026, 11, 14, 12, 5), value: 2, samples: 1 }],
  }],
  previous: null,
  events: [],
  moreEvents: false,
  rateCardMissing: false,
};

test("no displayed Analytics, Fleet-summary, or CommandStrip label contains banned jargon", () => {
  const catalogLabels = [
    ...allDisplayedAnalyticsLabels(),
    ...Object.values(analyticsMetrics).map((m) => m.label),
    ...Object.values(metricGroupLabels),
    ...analyticsTabs.map((t) => t.label),
  ];

  const violations: string[] = [];
  for (const label of catalogLabels) {
    const match = bannedJargon.exec(label);
    if (match) violations.push(`"${label}" matched banned term "${match[0]}"`);
  }
  expect(violations).toEqual([]);
});

test("rendered Analytics, FleetTotals, and CommandStrip visible text contain zero banned jargon and zero Unknown", () => {
  const renderedSamples = [
    ["OverviewStatusHeader", renderToStaticMarkup(createElement(OverviewStatusHeader, { summary: sampleSummary, fleet: sampleFleet, canSeeCost: true, compare: false }))],
    ["OverviewNeedsAttention", renderToStaticMarkup(createElement(OverviewNeedsAttention, { fleet: sampleFleet, summary: sampleSummary }))],
    ["DrilldownKpis(jobs)", renderToStaticMarkup(createElement(DrilldownKpis, { tab: "jobs", summary: sampleSummary, reports: {}, containers: undefined, canSeeCost: true, compare: false }))],
    ["DrilldownKpis(resources)", renderToStaticMarkup(createElement(DrilldownKpis, { tab: "resources", summary: sampleSummary, reports: {}, containers: undefined, canSeeCost: true, compare: false }))],
    ["DrilldownKpis(runners)", renderToStaticMarkup(createElement(DrilldownKpis, { tab: "runners", summary: sampleSummary, reports: {}, containers: { observedRunnerHours: 4 }, canSeeCost: true, compare: false }))],
    ["DrilldownKpis(cost)", renderToStaticMarkup(createElement(DrilldownKpis, { tab: "cost", summary: sampleSummary, reports: {}, containers: undefined, canSeeCost: true, compare: false }))],
    ["DrilldownKpis(regions)", renderToStaticMarkup(createElement(DrilldownKpis, { tab: "regions", summary: sampleSummary, reports: {}, containers: undefined, canSeeCost: true, compare: false }))],
    ["DrilldownKpis(operations)", renderToStaticMarkup(createElement(DrilldownKpis, { tab: "operations", summary: sampleSummary, reports: {}, containers: undefined, canSeeCost: true, compare: false }))],
    ["ContainerTimes", renderToStaticMarkup(createElement(ContainerTimes, { summary: { observedRunnerHours: 4, lifetimeCounts: [1, 0, 0, 0, 0], containersList: [], moreContainers: false } }))],
    ["AnalyticsPanel", renderToStaticMarkup(createElement(AnalyticsPanel, { title: "Runner disk (temporary)", metrics: ["ephemeralStorageBytes"], merged: sampleReport, runnerReported: true, seriesLimited: false, stacked: false, link: "lbl-test" }))],
    ["FleetTotals", renderToStaticMarkup(createElement(FleetTotals, { values: sampleFleet.totals }))],
    ["CommandStrip", renderToStaticMarkup(createElement(CommandStrip, { data: sampleFleet }))],
  ] as const;

  for (const [name, html] of renderedSamples) {
    const text = visibleText(html);
    expect(text, `${name} must not show "Unknown"`).not.toContain("Unknown");
    expect(text, `${name} must not contain banned jargon`).not.toMatch(bannedJargon);
  }

  // Runner CSV uses plain disk headers while JSON retains backward-compatible keys.
  const csvHeader = runnersToCsv(containerRows(sampleFleet.pools)).split("\n")[0]!;
  expect(csvHeader).toContain("Temp disk used,Temp disk limit");
  expect(csvHeader).not.toContain("Ephemeral Bytes");
  expect(csvHeader).not.toContain("Ephemeral Limit");
});

test("plain-language tooltips preserve technical definitions where operators need them", () => {
  expect(metricDisplay.ephemeralStorageBytes.label).toBe("Runner disk (temporary)");
  expect(metricDisplay.ephemeralStorageBytes.tooltip).toBe("Scratch disk used by jobs (checkout, build files, caches); wiped when the runner stops.");
  expect(analyticsKpiLabels.jobDuration.label).toContain("typical / slowest 5%");
  expect(analyticsKpiLabels.jobDuration.tooltip).toContain("p50");
  expect(analyticsKpiLabels.jobDuration.tooltip).toContain("p95");
  expect(analyticsKpiLabels.limitHits.tooltip).toContain("OOM");
  expect(analyticsMetaLabels.runnerReportedBadge).toBe("Reported by the runner");
  expect(analyticsMetaLabels.gapsNote).toBe("Gaps mean no data was collected");
  expect(analyticsMetaLabels.pointInterval("5 min")).toBe("Each point = 5 min");
});

test("analytics and command-strip CSS rules use only type-scale and spacing tokens", () => {
  const stylesCss = readFileSync(resolve(import.meta.dir, "styles.css"), "utf8");
  for (const token of [
    "--text-xs: .75rem;",
    "--text-sm: .8125rem;",
    "--text-base: .9375rem;",
    "--text-lg: 1.125rem;",
    "--text-kpi: 1.5rem;",
    "--space-1: .25rem;",
    "--space-2: .5rem;",
    "--space-3: .75rem;",
    "--space-4: 1rem;",
    "--space-5: 1.5rem;",
    "--space-6: 2rem;",
    "--radius:",
    "--card-min-h:",
  ]) {
    expect(stylesCss, `styles.css must define ${token}`).toContain(token);
  }

  // Strip comments and inspect every rule whose selector targets .analytics-*, .analytics-summary, or .command-*.
  const stripped = stylesCss.replace(/\/\*[\s\S]*?\*\//g, "");
  const ruleRe = /([^{}@]+)\{([^{}]+)\}/g;
  const violations: string[] = [];
  for (const match of stripped.matchAll(ruleRe)) {
    const selector = match[1]!.trim();
    const body = match[2]!;
    if (!/\.(?:analytics-[a-z0-9-]+|analytics-summary|command-[a-z0-9-]+)/i.test(selector)) continue;
    for (const rawDecl of body.split(";")) {
      const decl = rawDecl.trim();
      if (!decl) continue;
      const colon = decl.indexOf(":");
      if (colon < 0) continue;
      const prop = decl.slice(0, colon).trim().toLowerCase();
      const val = decl.slice(colon + 1).trim();
      if (prop === "font-size" && !/^var\(--text-[a-z]+\)$/.test(val)) {
        violations.push(`${selector} { ${prop}: ${val} }`);
      }
      if (prop === "gap" && !/^(?:var\(--space-[1-6]\)(?:\s+var\(--space-[1-6]\))?)$/.test(val)) {
        violations.push(`${selector} { ${prop}: ${val} }`);
      }
      if (/^padding(?:-(?:top|right|bottom|left|block|inline|block-start|block-end|inline-start|inline-end))?$/.test(prop)) {
        const tokens = val.split(/\s+/);
        if (tokens.some((tok) => tok !== "0" && !/^var\(--space-[1-6]\)$/.test(tok))) {
          violations.push(`${selector} { ${prop}: ${val} }`);
        }
      }
    }
  }
  expect(violations).toEqual([]);
});

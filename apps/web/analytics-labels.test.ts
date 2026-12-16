import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  analyticsMetrics,
  type AnalyticsResponse,
  type AnalyticsSummary,
} from "../../packages/metrics/analytics.ts";
import {
  allDisplayedAnalyticsLabels,
  analyticsKpiLabels,
  analyticsMetaLabels,
  metricDisplay,
  metricGroupLabels,
} from "./analytics-labels.ts";
import { allDisplayedDashboardLabels } from "./dashboard-labels.ts";
import {
  analyticsTabs,
  dashboardSections,
  navigationShortcuts,
  usageTabs,
} from "./dashboard-navigation.ts";
import {
  CommandStrip,
  PoolDirectory,
  StreamStatusPill,
} from "./dashboard-pages.tsx";
import {
  activityToCsv,
  describeActivity,
  describeInventoryFailure,
  describeOperationCode,
} from "./activity-model.ts";
import {
  BunnyPermissionsHealth,
  FleetCeilingMeter,
} from "./fleet-capacity.tsx";
import {
  MaintenanceImpactPanel,
  MaintenanceSummaryStrip,
} from "./fleet-maintenance.tsx";
import {
  containerRows,
  describeFleetLoadError,
  describeProviderAuthIssue,
  runnersToCsv,
  type FleetResponse,
} from "./fleet-model.ts";
import {
  FleetTotals,
  PoolsPanel,
  RunnerTable,
  initialRunnerTableState,
} from "./fleet-view.tsx";
import {
  AnalyticsPanel,
  ContainerTimes,
  DrilldownKpis,
  OverviewNeedsAttention,
  OverviewStatusHeader,
} from "./history.tsx";
import { JobsPanel } from "./jobs.tsx";
import { CreatePool } from "./pool-create.tsx";
import { RunnerConfiguration } from "./pool-configuration.tsx";
import { PoolLayoutFields } from "./pool-layout-fields.tsx";
import { RemoteBuilderFields } from "./remote-builder-fields.tsx";
import {
  ImageVariantSection,
  PoolBurstinessCard,
  Scaling,
} from "./pool-settings.tsx";
import { RunnerImageVariantPicker } from "./runner-image-variant.tsx";
import { PoolTokenWarnings } from "./pool-token-warnings.tsx";
import {
  checkProblem,
  describeRolloutSafety,
  managerNotice,
  registryNotice,
} from "./releases-model.ts";
import { ReleaseDetails } from "./releases.tsx";
import { RunnerDetail } from "./runner-detail.tsx";
import { RunnerPackingPreview } from "./runner-packing-preview.tsx";
import { ResourceLimitFields } from "./runner-resource-fields.tsx";
import Savings, {
  PoolEfficiencyLeaderboard,
  RegionalTransferCard,
  RunnerSizing,
} from "./savings.tsx";
import { buildRegionalTransferComparison } from "./savings-model.ts";
import { formatFailure } from "./settings.ts";
import {
  buildUsageCsv,
  bunnyDefaultRateCardFallback,
  describeBudgetStanding,
  describePricingSource,
} from "./usage-model.ts";
import { RateCardForm, UsageDetails, type UsageResponse } from "./usage.tsx";
import { computeAlerts } from "../manager/server/activity.ts";

/** Plain-language dashboard copy policy (#165): banned technical/vendor jargon in visible UI text (tooltips and collapsed technical-details disclosures are allowed). */
const bannedJargon = new RegExp(
  [
    "\\bephemeral\\b",
    "\\begress\\b",
    "\\bp50\\b",
    "\\bp95\\b",
    "\\boom\\b",
    "\\bthrottled?\\b",
    "\\bregistrations?\\b",
    "\\bregisters\\b",
    "\\bpods?\\b",
    "\\bcontainers?\\b",
    "\\bdraining?\\b",
    "\\bretirement\\b",
    "\\bobserved\\b",
    "\\bobservations?\\b",
    "\\bunobserved\\b",
    "\\bin[\\s-]+flight\\b",
    "\\bcontrol\\s+loop\\b",
    "\\bprovider\\s+writes\\b",
    "\\brate\\s+cards?\\b",
    "\\bsse\\b",
    "\\bstale\\b",
    "\\bpartial\\b",
    "\\beconomy\\b",
    "\\bceilings?\\b",
    "\\bheadroom\\b",
    "\\benvelopes?\\b",
    "\\bclamped\\b",
    "\\bburstiness\\b",
    "\\btelemetry\\b",
    "\\brollouts?\\b",
    "\\bdrift\\b",
    "\\binventory\\b",
    "\\bpreflight\\b",
    "\\bmcpu\\b",
    "\\bmib\\b",
    "\\bgib\\b",
    "\\bthe\\s+manager\\b",
    "\\bunknown\\b",
    "\\bBK_BUNNY_[A-Z0-9_]+\\b",
    "\\bHTTP\\s+\\d{3}\\b",
    "\\b(?:read_clusters|write_clusters|run_jobs)\\b",
  ].join("|"),
  "i",
);

function visibleText(html: string): string {
  // Technical details inside collapsed <details class="technical-details"> and tooltips (title/aria-label) are allowed to keep technical terms.
  return html
    .replace(
      /<details\b[^>]*class="[^"]*\btechnical-details\b[^"]*"[^>]*>[\s\S]*?<\/details>/g,
      " ",
    )
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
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
  pools: [
    {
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
      runners: [
        {
          id: "r1",
          name: "ci-01",
          state: "ready",
          release: "0.2.0",
          digest: null,
          pods: [
            {
              id: "p1",
              region: "DE",
              firstSeenAt: null,
              status: "Running",
              containers: [
                {
                  id: "c1",
                  name: "runner",
                  ready: true,
                  restarts: 0,
                  exitCode: null,
                },
              ],
              agent: null,
              cpuCores: 1,
              cpuLimitCores: 2,
              ramBytes: 512 * 1024 ** 2,
              ramLimitBytes: 1024 ** 3,
              ephemeralBytes: 128 * 1024 ** 2,
              ephemeralLimitBytes: 1024 ** 3,
              egressBytesPerSecond: null,
              reported: null,
            },
          ],
        },
      ],
    },
  ],
};

const sampleReport: AnalyticsResponse = {
  from: Date.UTC(2026, 11, 14, 0, 0),
  to: Date.UTC(2026, 11, 15, 0, 0),
  width: 300_000,
  source: "stored",
  current: [
    {
      id: "*",
      label: "Visible fleet",
      points: [
        {
          at: Date.UTC(2026, 11, 14, 12, 0),
          to: Date.UTC(2026, 11, 14, 12, 5),
          value: 2,
          samples: 1,
        },
      ],
    },
  ],
  previous: null,
  events: [],
  moreEvents: false,
  rateCardMissing: false,
};

test("no displayed Analytics, Dashboard, Navigation, Error, Alert, or CSV label violates the plain-language copy policy (#165)", () => {
  const catalogLabels = [
    ...allDisplayedAnalyticsLabels(),
    ...allDisplayedDashboardLabels(),
    ...Object.values(analyticsMetrics).map((m) => m.label),
    ...Object.values(analyticsMetrics).map((m) => m.unit),
    ...Object.values(metricGroupLabels),
    ...analyticsTabs.map((t) => t.label),
    ...usageTabs.map((t) => t.label),
    ...dashboardSections.map((s) => s.label),
    ...navigationShortcuts.map((s) => s.label),
    describePricingSource("default", false),
    describePricingSource("custom", true),
    describePricingSource("mixed", true),
    describePricingSource("none", false),
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "store-timeout",
      hasExistingFleet: false,
    }).message,
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "store-unavailable",
      hasExistingFleet: true,
    }).message,
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "provider-auth",
      hasExistingFleet: false,
    }).message,
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "rate-limited",
      hasExistingFleet: false,
    }).message,
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "starting",
      hasExistingFleet: false,
    }).message,
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "budget",
      hasExistingFleet: false,
    }).message,
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "internal",
      hasExistingFleet: false,
    }).message,
    describeFleetLoadError({
      kind: "timeout",
      target: "fleet",
      hasExistingFleet: false,
    }).message,
    describeFleetLoadError({
      kind: "network",
      target: "fleet",
      hasExistingFleet: false,
    }).message,
    describeFleetLoadError({
      kind: "parse",
      target: "fleet",
      hasExistingFleet: false,
    }).message,
    describeFleetLoadError({
      kind: "render",
      target: "fleet",
      hasExistingFleet: true,
    }).message,
    describeProviderAuthIssue({ provider: "bunny", status: 403 }),
    describeProviderAuthIssue({ provider: "buildkite", status: 401 }),
    describeInventoryFailure({
      kind: "unavailable",
      retries: 2,
      status: 502,
      providerCode: "bad_gateway",
    }),
    formatFailure(403, { error: "forbidden" }),
    formatFailure(422, { error: "invalid-field", field: "ramBlockHour" }),
    formatFailure(404, { error: "job-not-found" }),
    formatFailure(502, { error: "reorder-requeue-failed" }),
    formatFailure(422, { field: "customMemoryLimit" }),
    formatFailure(500, { error: "some-unknown-code" }),
    formatFailure(500, { error: "pod-drain-headroom-error" }),
    describeOperationCode("application-quota")!,
    describeOperationCode("fleet-stopped")!,
    describeOperationCode("runners-not-ready")!,
    describeOperationCode("pool-ceiling")!,
    describeOperationCode("fleet-ceiling")!,
    describeOperationCode("pod-resource-limit-exceeded")!,
    describeOperationCode("ephemeral-storage-high")!,
    describeOperationCode("container-unhealthy")!,
    describeOperationCode("container-unhealthy-rate-limited")!,
    describeOperationCode("container-digest-mismatch")!,
    describeOperationCode("container-env-unreadable")!,
    describeOperationCode("invalid-remote-builder")!,
    describeOperationCode("remote-builder-credentials-unreadable")!,
    describeOperationCode("unmapped-engine-reason")!,
    describeOperationCode("custom-pod-drain-code")!,
    describeActivity({
      at: 1,
      kind: "operation",
      poolId: "pool-a",
      actor: "system:control-loop",
      action: "scale",
      operation: {
        id: "op1",
        phase: "needs_attention",
        reason: "loop",
        target: { runners: 2 },
        errorCode: "registration-timeout",
        finished: true,
        uncertain: false,
        lastOutcome: "registration-timeout",
      },
    }),
    describeActivity({
      at: 2,
      kind: "control-loop",
      poolId: "pool-a",
      actor: "system:control-loop",
      action: "pod-evicted",
      detail: {
        podId: "pod-1",
        runnerName: "ci-01",
        reason: "ephemeral-storage-evicted",
      },
    }),
    describeActivity({
      at: 3,
      kind: "budget",
      poolId: null,
      actor: "github:1",
      action: "hold-latched",
    }),
    describeActivity({
      at: 4,
      kind: "budget",
      poolId: null,
      actor: "github:1",
      action: "rate-card-added",
    }),
    describeBudgetStanding({
      scope: { kind: "fleet" },
      policy: {
        revision: 1,
        mode: "shutdown",
        limitMicrodollars: 100_000_000,
        reserveMicrodollars: 0,
        warningMicrodollars: 80_000_000,
        runnerAllowanceMicrodollars: 0,
      },
      hold: {
        mode: "shutdown",
        latchedAtMs: 1_700_000_000_000,
        reason: "exhausted",
        spendMicrodollars: 100_000_000,
      },
      effectiveAllowanceMicrodollars: 0,
      holdGeneration: 1,
      usage: null,
      usageStatus: "unverified",
      warning: true,
      headroomMicrodollars: 0,
      exhausted: true,
    }),
    managerNotice({
      latest: {
        version: "1.2.0",
        tag: "v1.2.0",
        prerelease: false,
        publishedAt: null,
        url: "",
        notes: "",
        digest: "sha256:aaa",
        agentVersion: "4.13",
      },
      checkedAt: 1,
      error: null,
      manager: { version: "1.1.0", updateAvailable: true },
      registryConfigured: false,
      pools: [],
    })!,
    registryNotice({
      latest: {
        version: "1.2.0",
        tag: "v1.2.0",
        prerelease: false,
        publishedAt: null,
        url: "",
        notes: "",
        digest: "sha256:aaa",
        agentVersion: "4.13",
      },
      checkedAt: 1,
      error: null,
      manager: { version: "1.1.0", updateAvailable: true },
      registryConfigured: false,
      pools: [],
    })!,
    checkProblem({
      latest: null,
      checkedAt: 1,
      error: "unavailable",
      manager: { version: "1.1.0", updateAvailable: false },
      registryConfigured: true,
      pools: [],
    })!,
    checkProblem({
      latest: null,
      checkedAt: 1,
      error: "rate-limited-upstream",
      manager: { version: "1.1.0", updateAvailable: false },
      registryConfigured: true,
      pools: [],
    })!,
    describeRolloutSafety({
      poolId: "pool-a",
      revision: 1,
      version: "1.2.0",
      digest: "sha256:aaa",
      previous: { version: "1.1.0", digest: "sha256:bbb" },
      reducedCapacity: false,
      changedBy: null,
      changedAt: null,
      runners: 2,
      outdated: 1,
      upgradeAvailable: false,
    }),
    ...computeAlerts({
      now: 1_700_000_000_000,
      pools: [
        ...sampleFleet.pools,
        {
          ...sampleFleet.pools[0]!,
          id: "pool-multi",
          current: {
            runners: [
              {
                id: "r-multi",
                name: "ci-multi-01",
                state: "ready",
                release: "0.2.0",
                digest: null,
                pods: [
                  {
                    id: "p-multi",
                    region: "DE",
                    firstSeenAt: null,
                    status: "Running",
                    containers: [
                      {
                        id: "c1",
                        name: "runner",
                        ready: true,
                        restarts: 0,
                        exitCode: null,
                      },
                      {
                        id: "c2",
                        name: "postgres",
                        ready: true,
                        restarts: 0,
                        exitCode: null,
                      },
                    ],
                    agent: null,
                    cpuCores: 1,
                    cpuLimitCores: 2,
                    ramBytes: 512 * 1024 ** 2,
                    ramLimitBytes: 1024 ** 3,
                    ephemeralBytes: 920 * 1024 ** 2,
                    ephemeralLimitBytes: 1024 ** 3,
                    egressBytesPerSecond: null,
                    reported: null,
                  },
                ],
              },
            ],
          },
        },
      ] as never,
      budgets: null,
      inventoryStartupFailure: {
        kind: "http",
        status: 403,
        providerCode: "forbidden",
      } as never,
      statisticsPermissionMissing: true,
      facts: {
        heartbeatAt: 1_699_000_000_000,
        databaseBytes: 2_000_000_000,
        quotaHold: true,
        overdue: [
          {
            id: "op1",
            poolId: "pool-a",
            kind: "scale",
            deadline: 1_699_900_000_000,
          },
        ],
        registration: [
          {
            poolId: "pool-a",
            runnerId: "r1",
            runnerName: "ci-01",
            outcome: "registration-timeout",
          },
          {
            poolId: "pool-a",
            runnerId: "r2",
            runnerName: "ci-02",
            outcome: "registration-unknown-http-500",
          },
        ],
        controlFailures: [],
      } as never,
    }).map((a) => a.message),
  ];

  const violations: string[] = [];
  for (const label of catalogLabels) {
    const match = bannedJargon.exec(label);
    if (match) violations.push(`"${label}" matched banned term "${match[0]}"`);
  }
  expect(violations).toEqual([]);
});

test("rendered dashboard components and CSV exports contain zero banned jargon (#165) and zero Unknown", () => {
  const rows = containerRows(sampleFleet.pools);
  const renderedSamples = [
    [
      "OverviewStatusHeader",
      renderToStaticMarkup(
        createElement(OverviewStatusHeader, {
          summary: sampleSummary,
          fleet: sampleFleet,
          canSeeCost: true,
          compare: false,
        }),
      ),
    ],
    [
      "OverviewNeedsAttention",
      renderToStaticMarkup(
        createElement(OverviewNeedsAttention, {
          fleet: sampleFleet,
          summary: sampleSummary,
        }),
      ),
    ],
    [
      "DrilldownKpis(jobs)",
      renderToStaticMarkup(
        createElement(DrilldownKpis, {
          tab: "jobs",
          summary: sampleSummary,
          reports: {},
          containers: undefined,
          canSeeCost: true,
          compare: false,
        }),
      ),
    ],
    [
      "DrilldownKpis(resources)",
      renderToStaticMarkup(
        createElement(DrilldownKpis, {
          tab: "resources",
          summary: sampleSummary,
          reports: {},
          containers: undefined,
          canSeeCost: true,
          compare: false,
        }),
      ),
    ],
    [
      "DrilldownKpis(runners)",
      renderToStaticMarkup(
        createElement(DrilldownKpis, {
          tab: "runners",
          summary: sampleSummary,
          reports: {},
          containers: { observedRunnerHours: 4 },
          canSeeCost: true,
          compare: false,
        }),
      ),
    ],
    [
      "DrilldownKpis(cost)",
      renderToStaticMarkup(
        createElement(DrilldownKpis, {
          tab: "cost",
          summary: sampleSummary,
          reports: {},
          containers: undefined,
          canSeeCost: true,
          compare: false,
        }),
      ),
    ],
    [
      "DrilldownKpis(regions)",
      renderToStaticMarkup(
        createElement(DrilldownKpis, {
          tab: "regions",
          summary: sampleSummary,
          reports: {},
          containers: undefined,
          canSeeCost: true,
          compare: false,
        }),
      ),
    ],
    [
      "DrilldownKpis(operations)",
      renderToStaticMarkup(
        createElement(DrilldownKpis, {
          tab: "operations",
          summary: sampleSummary,
          reports: {},
          containers: undefined,
          canSeeCost: true,
          compare: false,
        }),
      ),
    ],
    [
      "ContainerTimes",
      renderToStaticMarkup(
        createElement(ContainerTimes, {
          summary: {
            observedRunnerHours: 4,
            lifetimeCounts: [1, 0, 0, 0, 0],
            containersList: [
              {
                podId: "p1",
                runner: "ci-01",
                poolId: "pool-a",
                hours: 2,
                ended: false,
              },
            ],
            moreContainers: true,
          },
        }),
      ),
    ],
    [
      "AnalyticsPanel",
      renderToStaticMarkup(
        createElement(AnalyticsPanel, {
          title: "Runner disk (temporary)",
          metrics: ["ephemeralStorageBytes"],
          merged: sampleReport,
          runnerReported: true,
          seriesLimited: false,
          stacked: false,
          link: "lbl-test",
        }),
      ),
    ],
    [
      "FleetTotals",
      renderToStaticMarkup(
        createElement(FleetTotals, { values: sampleFleet.totals }),
      ),
    ],
    [
      "CommandStrip",
      renderToStaticMarkup(createElement(CommandStrip, { data: sampleFleet })),
    ],
    [
      "PoolDirectory",
      renderToStaticMarkup(
        createElement(PoolDirectory, { pools: sampleFleet.pools }),
      ),
    ],
    [
      "PoolsPanel",
      renderToStaticMarkup(
        createElement(PoolsPanel, {
          pool: sampleFleet.pools[0]!,
          status: "",
          writesEnabled: false,
          actions: {
            deleting: new Set<string>(),
            power: {
              changes: new Map(),
              gates: undefined,
              allowed: () => false,
              change: () => {},
            },
          },
        }),
      ),
    ],
    [
      "RunnerTable",
      renderToStaticMarkup(
        createElement(RunnerTable, {
          rows,
          pools: sampleFleet.pools,
          completeCoverage: false,
          open: () => {},
          state: initialRunnerTableState,
          onChange: () => {},
        }),
      ),
    ],
    [
      "RunnerDetail",
      renderToStaticMarkup(
        createElement(RunnerDetail, { row: rows[0]!, viewLogs: false }),
      ),
    ],
    [
      "RunnerDetail(multi-service)",
      renderToStaticMarkup(
        createElement(RunnerDetail, {
          row: {
            ...rows[0]!,
            pod: {
              ...rows[0]!.pod,
              containers: [
                {
                  id: "c1",
                  name: "runner",
                  ready: true,
                  restarts: 0,
                  exitCode: null,
                },
                {
                  id: "c2",
                  name: "postgres",
                  ready: true,
                  restarts: 0,
                  exitCode: null,
                },
              ],
            },
          },
          viewLogs: false,
        }),
      ),
    ],
    [
      "FleetCeilingMeter",
      renderToStaticMarkup(
        createElement(FleetCeilingMeter, {
          snapshot: { inFlightRunners: 2, observedRunners: 1 },
          fleetCeiling: 5,
          applicationQuota: 10,
        }),
      ),
    ],
    [
      "BunnyPermissionsHealth",
      renderToStaticMarkup(
        createElement(BunnyPermissionsHealth, {
          report: {
            checkedAt: 1_800_000_000_000,
            probedAppId: "app-1",
            missingPermissions: ["Statistics"],
            checks: [
              {
                id: "listApps",
                label: "List apps",
                permission: "Read",
                status: "ok",
              },
              {
                id: "getCharts",
                label: "Metrics charts",
                permission: "Statistics",
                status: "missing-permission",
                failure: {
                  kind: "forbidden",
                  status: 403,
                  providerCode: "scopedApiKey.forbidden",
                },
              },
            ],
          },
          onRecheck: () => {},
        }),
      ),
    ],
    [
      "MaintenanceSummaryStrip",
      renderToStaticMarkup(
        createElement(MaintenanceSummaryStrip, {
          pools: sampleFleet.pools,
          rows,
        }),
      ),
    ],
    [
      "MaintenanceImpactPanel",
      renderToStaticMarkup(
        createElement(MaintenanceImpactPanel, {
          action: "stop",
          impact: {
            poolsCount: 1,
            poolsWithRunners: 1,
            totalRunners: 2,
            busyRunners: 1,
            idleRunners: 1,
            drainingRunners: 0,
            pausedRunners: 0,
            otherRunners: 0,
            runningJobs: 1,
          },
        }),
      ),
    ],
    [
      "ResourceLimitFields",
      renderToStaticMarkup(
        createElement(ResourceLimitFields, {
          ceiling: { cpuMillis: 8_000, memoryBytes: 32 * 2 ** 30 },
          limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
          prefix: "p",
          maxRunners: 2,
        }),
      ),
    ],
    [
      "PoolLayoutFields",
      renderToStaticMarkup(
        createElement(PoolLayoutFields, {
          ceiling: { cpuMillis: 8_000, memoryBytes: 32 * 2 ** 30 },
          runnerLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
          extraContainers: [
            {
              name: "postgres",
              registryId: "1",
              image: {
                namespace: "library",
                name: "postgres",
                tag: "16",
                digest: `sha256:${"a".repeat(64)}`,
              },
              cpuMillis: 1_000,
              memoryMiB: 2_048,
            },
          ],
          volumes: [{ name: "cache", sizeGb: 10, runnerMountPath: "/cache" }],
          onExtraContainersChange: () => {},
          onVolumesChange: () => {},
        }),
      ),
    ],
    [
      "RemoteBuilderFields",
      renderToStaticMarkup(
        createElement(RemoteBuilderFields, {
          draft: {
            dockerHost: "tcp://builder.internal:2376",
            buildkitHost: "tls://buildkit.internal:1234",
            keepCredentialKeys: ["BUILDKIT_TLS_KEY"],
            credentialRows: [{ id: 1, key: "BUILDKIT_TLS_CERT", value: "" }],
          },
          onChange: () => {},
        }),
      ),
    ],
    [
      "PoolTokenWarnings",
      renderToStaticMarkup(
        createElement(PoolTokenWarnings, {
          warnings: [
            "legacy-token-missing-scopes",
            "agent-token-org-mismatch",
            "agent-token-queue-mismatch",
          ],
        }),
      ),
    ],
    [
      "JobsPanel",
      renderToStaticMarkup(
        createElement(JobsPanel, {
          session: {
            role: "admin",
            pools: "*",
            csrfToken: "tok",
            capabilities: {
              installation: [],
              pool: ["reorder-jobs", "cancel-jobs"],
            },
          },
          data: {
            access: { githubUserId: 1, pools: "*" },
            generatedAt: 1_800_000_000_000,
            writesEnabled: true,
            missingRetirementChecks: [],
            running: [],
            waiting: [
              {
                poolId: "pool-a",
                poolName: "Linux AMD64",
                queue: "ci-linux",
                id: "j1",
                uuid: "u1",
                label: "Test",
                state: "scheduled",
                buildNumber: 12,
                pipelineSlug: "app",
                pipelineName: "App",
                branch: "main",
                commit: "abc1234",
                createdAt: "2026-12-14T00:00:00Z",
                runnableAt: "2026-12-14T00:00:00Z",
                waitSeconds: 45,
                webUrl: null,
                priority: 0,
              },
            ],
            recentFailed: [],
            pools: [
              {
                poolId: "pool-a",
                poolName: "Linux AMD64",
                queue: "ci-linux",
                runningCount: 0,
                queueDepth: 1,
                oldestWaitSeconds: 45,
                intakePaused: false,
                oldestWaitAlertThresholdSeconds: 300,
                waitThresholdExceeded: false,
                canStartRunner: true,
                inFlight: 1,
                effectiveOperatingMaximum: 4,
              },
            ],
          } as never,
        }),
      ),
    ],
    [
      "PoolBurstinessCard",
      renderToStaticMarkup(
        createElement(PoolBurstinessCard, {
          summary: {
            measuredBuckets: 288,
            activeBuckets: 24,
            activePercent: 8,
            longestIdleGapMinutes: 600,
            burstCount: 4,
            peakBusy: 2,
            observedHours: 24,
            estimatedIdleHoursSavedPerDay: 22,
            baselineRunners: 1,
          },
          idleRate: "0.05",
        }),
      ),
    ],
    [
      "Scaling",
      renderToStaticMarkup(
        createElement(Scaling, {
          current: {
            poolId: "pool-a",
            revision: 1,
            policyRevision: 1,
            settingsVersion: 1,
            changedBy: null,
            changedAt: null,
            history: [],
            adminCeiling: 4,
            operatingMaximum: 3,
            effectiveOperatingMaximum: 3,
            scaling: {
              mode: "fixed",
              fixedCount: 2,
              shutdownQuietMinutes: 10,
              runnerRefreshMinutes: null,
            },
            effectiveScaling: {
              mode: "fixed",
              fixedCount: 2,
              shutdownQuietMinutes: 10,
              runnerRefreshMinutes: null,
            },
            scalingInvalid: false,
            schedule: null,
            override: null,
            powerOff: false,
            availability: { open: true, source: "always" },
            nextTransition: null,
            effectiveTarget: 2,
          } as never,
          draft: {},
          setDraft: () => {},
          conflicting: null,
          reapply: () => {},
          enabled: true,
          save: async () => {},
          message: () => {},
          status: null,
        }),
      ),
    ],
    [
      "CreatePool",
      renderToStaticMarkup(
        createElement(CreatePool, {
          dialog: {
            open: true,
            setAttribute() {},
            removeAttribute() {},
            addEventListener() {},
            removeEventListener() {},
          } as unknown as HTMLDialogElement,
          session: {
            csrfToken: "tok",
            capabilities: { installation: ["create-pool"], pool: [] },
          },
          refresh: () => {},
          active: () => true,
          dismiss: () => {},
          initialChoices: {
            clusters: [
              {
                id: "11111111-1111-4111-8111-111111111111",
                name: "Primary CI",
              },
            ],
            registries: [{ id: "42", name: "Registry" }],
            regions: [{ id: "DE", name: "DE", hasCapacity: true }],
            releaseRegistryId: "42",
            canGenerateAgentToken: true,
            podCeiling: { cpuMillis: 8_000, memoryBytes: 32 * 2 ** 30 },
          },
        }),
      ),
    ],
    [
      "RunnerImageVariantPicker",
      renderToStaticMarkup(
        createElement(RunnerImageVariantPicker, { value: "rust" }),
      ),
    ],
    [
      "ImageVariantSection",
      renderToStaticMarkup(
        createElement(ImageVariantSection, {
          current: { revision: 1, imageVariant: "bun" },
          enabled: true,
          save: async () => {},
          status: null,
        }),
      ),
    ],
    [
      "RunnerConfiguration",
      renderToStaticMarkup(
        createElement(RunnerConfiguration, {
          poolId: "pool-a",
          session: {
            csrfToken: "tok",
            capabilities: {
              installation: [],
              pool: ["set-runner-resources", "set-runner-name-pattern"],
            },
          },
          onSaved: () => {},
          active: () => true,
          dismiss: () => {},
          initialLoaded: {
            podCeiling: { cpuMillis: 8_000, memoryBytes: 32 * 2 ** 30 },
            configuration: {
              revision: 1,
              namePattern: "ci-%02d",
              region: "DE",
              clusterId: "11111111-1111-4111-8111-111111111111",
              queueId: "22222222-2222-4222-8222-222222222222",
              queueKey: "ci-linux",
              imageVariant: "rust",
            },
          },
        }),
      ),
    ],
    [
      "Savings",
      renderToStaticMarkup(
        createElement(Savings, {
          pools: sampleFleet.pools,
          openSettings: () => {},
        }),
      ),
    ],
    [
      "RunnerSizing",
      renderToStaticMarkup(
        createElement(RunnerSizing, { poolId: "pool-a", runners: [] }),
      ),
    ],
    [
      "PoolEfficiencyLeaderboard",
      renderToStaticMarkup(
        createElement(PoolEfficiencyLeaderboard, {
          pools: sampleFleet.pools,
          rows: [],
          openSettings: () => {},
        }),
      ),
    ],
    [
      "RegionalTransferCard",
      renderToStaticMarkup(
        createElement(RegionalTransferCard, {
          comparison: buildRegionalTransferComparison({
            totalEgressGb: 12.4,
            regions: [
              { region: "DE", egressGb: 10 },
              { region: "SG", egressGb: 2.4 },
            ],
            savedEgressMicrodollarsPerGb: 10_000,
          }),
        }),
      ),
    ],
    ...(["overview", "by-pool", "by-region", "budgets", "rates"] as const).map(
      (tab) => {
        const start = Date.UTC(2026, 10, 1);
        const end = Date.UTC(2026, 11, 1);
        const through = start + 5 * 86_400_000;
        const totals = {
          coreHours: 1,
          ramBlockHours: 16,
          ramGbHours: 1,
          egressGb: 0.5,
          runnerHours: 2,
          expectedPodMinutes: 120,
          completePodMinutes: 120,
          unpricedPodMinutes: 0,
          pricedMinutes: { any: 120, cpu: 120, ram: 120, egress: 120 },
          cost: { cpu: 20_000, ram: 5_000, egress: 5_000, total: 30_000 },
        };
        const usageData: UsageResponse = {
          period: { start, end, current: true },
          estimate: {
            through,
            totals,
            pools: [{ poolId: "pool-a", ...totals }],
            regions: [{ region: "DE", ...totals }],
            days: [{ dayStart: start, ...totals }],
            complete: true,
            pricingSource: "default",
            forecast: {
              monthEndMicrodollars: 180_000,
              lookbackDays: 5,
              dailyAverageMicrodollars: 6_000,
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
            monthlyCost: 1.5,
            apps: 1,
            observedAt: through,
            note: "",
          },
          assumptions: [
            "CPU, memory, and data sent out come from Bunny's per-minute readings.",
          ],
        };
        const editor = {
          session: {
            csrfToken: "tok",
            capabilities: {
              installation: ["view-usage", "edit-budget-policy"],
              pool: ["view-usage"],
            },
          },
          reload: () => {},
          active: () => true,
          discard: () => {},
        };
        return [
          `UsageDetails(${tab})`,
          renderToStaticMarkup(
            createElement(UsageDetails, {
              data: usageData,
              budgets: [],
              currentPeriodStart: start,
              pool: "",
              tab,
              onSelectTab: () => {},
              editor,
              dirty: () => {},
              notice: null,
            }),
          ),
        ] as const;
      },
    ),
    [
      "RateCardForm",
      renderToStaticMarkup(
        createElement(RateCardForm, {
          periodStart: Date.UTC(2026, 10, 1),
          hasExistingCards: false,
          defaultCard: bunnyDefaultRateCardFallback,
          editor: {
            session: {
              csrfToken: "tok",
              capabilities: { installation: ["edit-budget-policy"], pool: [] },
            },
            reload: () => {},
            active: () => true,
            discard: () => {},
          },
        }),
      ),
    ],
    [
      "StreamStatusPill(sse)",
      renderToStaticMarkup(
        createElement(StreamStatusPill, {
          mode: "sse",
          updatedAt: 1_800_000_000_000,
        }),
      ),
    ],
    [
      "StreamStatusPill(polling)",
      renderToStaticMarkup(
        createElement(StreamStatusPill, {
          mode: "polling",
          updatedAt: 1_800_000_000_000,
        }),
      ),
    ],
    [
      "StreamStatusPill(reconnecting)",
      renderToStaticMarkup(
        createElement(StreamStatusPill, {
          mode: "reconnecting",
          updatedAt: 1_800_000_000_000,
        }),
      ),
    ],
    [
      "StreamStatusPill(outOfDate)",
      renderToStaticMarkup(
        createElement(StreamStatusPill, { mode: "sse", updatedAt: 1_000 }),
      ),
    ],
    [
      "ReleaseDetails",
      renderToStaticMarkup(
        createElement(ReleaseDetails, {
          view: {
            latest: {
              version: "1.2.0",
              tag: "v1.2.0",
              prerelease: false,
              publishedAt: null,
              url: "https://github.com/jatmn/MagicKites/releases/tag/v1.2.0",
              notes: "",
              digest: `sha256:${"a".repeat(64)}`,
              agentVersion: "4.13",
            },
            checkedAt: 1,
            error: null,
            manager: { version: "1.1.0", updateAvailable: true },
            registryConfigured: false,
            pools: [
              {
                poolId: "pool-a",
                revision: 1,
                version: "1.1.0",
                digest: `sha256:${"b".repeat(64)}`,
                previous: null,
                reducedCapacity: false,
                changedBy: null,
                changedAt: null,
                runners: 2,
                outdated: 1,
                upgradeAvailable: true,
              },
            ],
          },
          capabilities: ["upgrade", "change-pool-release"],
          change: () => {},
        }),
      ),
    ],
    [
      "RunnerPackingPreview(remainder)",
      renderToStaticMarkup(
        createElement(RunnerPackingPreview, {
          runnerCount: 10,
          runnerLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
          ceiling: { cpuMillis: 8_000, memoryBytes: 32 * 2 ** 30 },
          maxRunnersPerPodText: "",
          maxRunnersPerPodInputName: "maxRunnersPerPod",
          onMaxRunnersPerPodChange: () => {},
        }),
      ),
    ],
    [
      "RunnerPackingPreview(overflow)",
      renderToStaticMarkup(
        createElement(RunnerPackingPreview, {
          runnerCount: 2,
          runnerLimits: { cpuMillis: 10_000, memoryMiB: 8_192 },
          ceiling: { cpuMillis: 8_000, memoryBytes: 32 * 2 ** 30 },
        }),
      ),
    ],
  ] as const;

  for (const [name, html] of renderedSamples) {
    const text = visibleText(html);
    expect(text, `${name} must not show "Unknown"`).not.toContain("Unknown");
    expect(text, `${name} must not contain banned jargon`).not.toMatch(
      bannedJargon,
    );
  }

  // CSV exports use plain headers while JSON retains backward-compatible keys.
  const runnerCsvHeader = runnersToCsv(rows).split("\n")[0]!;
  expect(runnerCsvHeader).toContain(
    "Temporary Disk Used (bytes),Temporary Disk Limit (bytes)",
  );
  expect(runnerCsvHeader).not.toMatch(bannedJargon);

  const activityCsvHeader = activityToCsv([]).split("\n")[0]!;
  expect(activityCsvHeader).toBe(
    "Timestamp,Category,Pool,Who,Action,Duration (seconds),Summary",
  );
  expect(activityCsvHeader).not.toMatch(bannedJargon);

  const usageCsvHeader = buildUsageCsv({
    period: { start: 0, end: 86_400_000, current: true },
    estimate: {
      through: 86_400_000,
      totals: {
        runnerHours: 1,
        jobs: 1,
        coreHours: 1,
        ramGbHours: 1,
        egressGb: 1,
        cost: { cpu: 1, ram: 1, egress: 1, total: 3 },
      },
      pools: [],
      forecast: null,
    },
  }).split("\n")[0]!;
  expect(usageCsvHeader).toContain("Data sent out (GB)");
  expect(usageCsvHeader).not.toMatch(bannedJargon);
});

test("unmapped error, operation, field, and release-check codes are humanized instead of dropped", () => {
  expect(describeOperationCode("application-quota")).toBe(
    "Bunny app limit reached",
  );
  expect(describeOperationCode("fleet-stopped")).toBe("fleet is stopped");
  expect(describeOperationCode("runners-not-ready")).toBe(
    "existing runners aren't ready yet",
  );
  expect(describeOperationCode("unmapped-engine-reason")).toBe(
    "unmapped engine reason",
  );
  expect(describeOperationCode("custom-pod-drain-code")).toBe(
    "custom runner shut down code",
  );
  expect(formatFailure(500, { error: "backend-timeout-exceeded" })).toBe(
    "The change couldn't be saved: backend timeout exceeded.",
  );
  expect(formatFailure(422, { field: "pool.customTimeoutMinutes" })).toBe(
    "Check custom timeout minutes.",
  );
  expect(
    checkProblem({
      latest: null,
      checkedAt: 1,
      error: "github-rate-limited",
      manager: { version: "1.1.0", updateAvailable: false },
      registryConfigured: true,
      pools: [],
    }),
  ).toBe("Couldn't check for new versions: github rate limited.");
});

test("plain-language tooltips preserve technical definitions where operators need them", () => {
  expect(metricDisplay.ephemeralStorageBytes.label).toBe(
    "Runner disk (temporary)",
  );
  expect(metricDisplay.ephemeralStorageBytes.tooltip).toContain(
    "ephemeral storage",
  );
  expect(metricDisplay.ephemeralStorageBytes.tooltip).toContain(
    "single per-pod figure",
  );
  expect(analyticsKpiLabels.runnerDisk.tooltip).toContain(
    "single per-pod figure",
  );
  expect(analyticsKpiLabels.jobDuration.label).toContain(
    "typical / slowest 5%",
  );
  expect(analyticsKpiLabels.jobDuration.tooltip).toContain("p50");
  expect(analyticsKpiLabels.jobDuration.tooltip).toContain("p95");
  expect(analyticsKpiLabels.limitHits.tooltip).toContain("OOM");
  expect(analyticsMetaLabels.runnerReportedBadge).toBe(
    "Reported by the runner",
  );
  expect(analyticsMetaLabels.gapsNote).toBe("Gaps mean no data was collected");
  expect(analyticsMetaLabels.pointInterval("5 min")).toBe("Each point = 5 min");
});

test("analytics and command-strip CSS rules use only type-scale and spacing tokens", () => {
  const stylesCss = readFileSync(
    resolve(import.meta.dir, "styles.css"),
    "utf8",
  );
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
    if (
      !/\.(?:analytics-[a-z0-9-]+|analytics-summary|command-[a-z0-9-]+)/i.test(
        selector,
      )
    )
      continue;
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
      if (
        prop === "gap" &&
        !/^(?:var\(--space-[1-6]\)(?:\s+var\(--space-[1-6]\))?)$/.test(val)
      ) {
        violations.push(`${selector} { ${prop}: ${val} }`);
      }
      if (
        /^padding(?:-(?:top|right|bottom|left|block|inline|block-start|block-end|inline-start|inline-end))?$/.test(
          prop,
        )
      ) {
        const tokens = val.split(/\s+/);
        if (
          tokens.some(
            (tok) => tok !== "0" && !/^var\(--space-[1-6]\)$/.test(tok),
          )
        ) {
          violations.push(`${selector} { ${prop}: ${val} }`);
        }
      }
    }
  }
  expect(violations).toEqual([]);
});

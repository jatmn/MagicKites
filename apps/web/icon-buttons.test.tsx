import { expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultPodResourceCeiling } from "../../packages/control/store/runner-resources.ts";
import type { AnalyticsResponse } from "../../packages/metrics/analytics.ts";
import { AlertsPanel } from "./activity.tsx";
import type { AlertSession, AlertsPayload } from "./activity-model.ts";
import { AnalyticsChart } from "./analytics-chart.tsx";
import { FleetAttention, PoolDirectory } from "./dashboard-pages.tsx";
import { DashboardShell } from "./dashboard-shell.tsx";
import { DialogHeading } from "./dialog-view.tsx";
import { BunnyPermissionsHealth } from "./fleet-capacity.tsx";
import { containerRows, type FleetResponse, type Pool } from "./fleet-model.ts";
import {
  PoolsPanel,
  RunnerTable,
  initialRunnerTableState,
} from "./fleet-view.tsx";
import { Icon, iconPaths, type IconName } from "./icons.tsx";
import type {
  JobsResponse,
  JobsSession,
  PoolQueueSummaryView,
} from "./jobs-model.ts";
import { JobsPanel } from "./jobs.tsx";
import { CreatePool } from "./pool-create.tsx";
import { PoolLayoutFields } from "./pool-layout-fields.tsx";
import { RemoteBuilderFields } from "./remote-builder-fields.tsx";
import { Override, Scaling, Schedule } from "./pool-settings.tsx";
import { ReleaseDetails } from "./releases.tsx";
import type { ReleasesView } from "./releases-model.ts";
import { RunnerDetail } from "./runner-detail.tsx";
import Savings, { PoolEfficiencyLeaderboard } from "./savings.tsx";
import type { SettingsView } from "./settings-model.ts";
import { ActionButton, IconButton } from "./ui/icon-button.tsx";
import {
  attachOverflowMenuDismiss,
  computeOverflowMenuPosition,
  nextOverflowMenuIndex,
  OverflowMenu,
  type OverflowMenuItem,
} from "./ui/overflow-menu.tsx";
import { bunnyDefaultRateCardFallback } from "./usage-model.ts";
import { RateCardForm, UsageDetails, type UsageResponse } from "./usage.tsx";

/** Plain-language copy policy (#165) applied to icon-button labels and tooltips. */
const bannedJargon = new RegExp(
  [
    "\\bephemeral\\b",
    "\\begress\\b",
    "\\bp50\\b",
    "\\bp95\\b",
    "\\boom\\b",
    "\\bthrottled?\\b",
    "\\bregistrations?\\b",
    "\\bpods?\\b",
    "\\bcontainers?\\b",
    "\\bdraining?\\b",
    "\\bretirement\\b",
    "\\bobserved\\b",
    "\\bunobserved\\b",
    "\\bin[\\s-]+flight\\b",
    "\\bcontrol\\s+loop\\b",
    "\\bprovider\\s+writes\\b",
    "\\brate\\s+cards?\\b",
    "\\bsse\\b",
    "\\bstale\\b",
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
  ].join("|"),
  "i",
);

/** Common action labels from Issue #179 that must NEVER appear as plain text-only buttons without an icon. */
const commonActionPlainTextPattern = new RegExp(
  "^(?:" +
    [
      "refresh(?:\\s+logs)?",
      "edit(?:\\s+limits)?",
      "delete(?:\\s+empty\\s+pool)?",
      "cancel(?:\\s+waiting\\s+job|\\s+job)?",
      "stop(?:\\s+now)?",
      "start(?:\\s+now)?",
      "pause(?:\\s+runner)?",
      "resume(?:\\s+runner)?",
      "replace(?:\\s+runner)?",
      "restart(?:\\s+runner)?",
      "open\\s+in\\s+buildkite",
      "copy(?:\\s+logs)?",
      "clear\\s+filters",
      "reset\\s+filters",
      "reset(?:\\s+to\\s+saved)?",
      "brush",
      "acknowledge(?:\\s+all)?",
      "dismiss(?:\\s+all)?",
      "export\\s+(?:csv|json)",
      "download\\s+(?:csv|json|\\.log)",
      "retry(?:\\s+(?:analytics|filters|metric|submission))?",
      "close",
      "remove(?:\\s+(?:service|volume))?",
      "change",
      "settings",
      "open\\s+settings",
      "reload\\s+settings",
      "re-check\\s+permissions",
      "turn\\s+schedule\\s+off",
      "follow\\s+the\\s+schedule",
      "clear\\s+stop\\s+override",
      "sign\\s+out",
      "\\?",
    ].join("|") +
    ")$",
  "i",
);

function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'");
}

function readAttr(openingTag: string, name: string): string | null {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(openingTag);
  return match ? decodeEntities(match[1]!) : null;
}

function stripTags(html: string): string {
  return decodeEntities(
    html
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (predicate(node)) return node;
  return findElement(node.props.children as ReactNode, predicate);
}

const samplePool: Pool = {
  id: "pool-a",
  revision: 3,
  name: "Linux AMD64",
  queue: "ci-linux",
  region: "DE",
  status: "observed",
  desired: 2,
  inFlight: 1,
  observed: 0,
  lastObservedAt: 1_700_000_000_000,
  podCeiling: defaultPodResourceCeiling,
  power: { off: false, remaining: 0 },
  capped: { requested: 4, maximum: 2 },
  control: {
    policyNotice: { at: 1_700_000_000_000, issues: ["missing-scaling-policy"] },
  },
  agentsReadable: true,
  queueAgents: [],
  runners: [
    {
      id: "runner-1",
      name: "ci-01",
      state: "ready",
      release: "0.3.0",
      digest: null,
      resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
      pods: [
        {
          id: "pod-1",
          region: "DE",
          firstSeenAt: 1_700_000_000_000,
          status: "running",
          agent: {
            id: "agent-1",
            name: "ci-01",
            connection: "connected",
            activity: "busy",
            paused: false,
            job: {
              id: "job-1",
              label: "Unit tests",
              startedAt: 1_700_000_010_000,
              webUrl: "https://buildkite.com/acme/app/builds/42#job-1",
            },
          },
          reported: null,
          cpuCores: 1,
          cpuLimitCores: 2,
          ramBytes: 2 * 1024 ** 3,
          ramLimitBytes: 4 * 1024 ** 3,
          ephemeralBytes: null,
          ephemeralLimitBytes: null,
          egressBytesPerSecond: null,
          containers: [
            {
              id: "c-1",
              name: "runner",
              ready: true,
              restarts: 0,
              exitCode: null,
            },
          ],
        },
      ],
    },
  ],
};

const sampleFleet: FleetResponse = {
  access: { githubUserId: 1, pools: "*" },
  totals: {
    desiredRunners: 2,
    inFlightRunners: 1,
    observedRunners: 1,
    observedPools: 1,
    totalPools: 1,
    readyPods: 1,
    connectedAgents: 1,
    busyAgents: 1,
    idleAgents: 0,
    pausedAgents: 0,
    startingRunners: 0,
    drainingRunners: 0,
    unregisteredPods: 0,
    totalRestarts: 0,
    cpuCores: 1,
    cpuLimitCores: 2,
    cpuUtilizationRatio: 0.5,
    ramBytes: 2 * 1024 ** 3,
    ramLimitBytes: 4 * 1024 ** 3,
    ramUtilizationRatio: 0.5,
    egressBytesPerSecond: null,
  },
  pools: [samplePool],
};

const sampleQueueSummary: PoolQueueSummaryView = {
  poolId: "pool-a",
  poolName: "Linux AMD64",
  queue: "ci-linux",
  runningCount: 1,
  queueDepth: 2,
  oldestWaitSeconds: 180,
  intakePaused: false,
  oldestWaitAlertThresholdSeconds: 300,
  waitThresholdExceeded: false,
  canStartRunner: true,
  inFlight: 1,
  effectiveOperatingMaximum: 4,
  currentJobs: [],
};

const sampleJobs: JobsResponse = {
  access: { githubUserId: 1, pools: "*" },
  running: [
    {
      id: "00000000-0000-4000-8000-000000000101",
      graphqlId: "Job---1",
      buildId: "00000000-0000-4000-8000-000000000901",
      buildNumber: 42,
      pipelineSlug: "app",
      pipelineName: "App CI",
      repository: "acme/app",
      label: "Unit tests",
      webUrl:
        "https://buildkite.com/acme/app/builds/42#00000000-0000-4000-8000-000000000101",
      poolId: "pool-a",
      poolName: "Linux AMD64",
      queue: "ci-linux",
      runnerId: "runner-1",
      runnerName: "ci-01",
      agentId: "agent-1",
      agentName: "ci-01",
      queuedAt: 1_700_000_000_000,
      startedAt: 1_700_000_010_000,
      runnerUsage: null,
    },
  ],
  waiting: [
    {
      id: "00000000-0000-4000-8000-000000000102",
      graphqlId: "Job---2",
      buildId: "00000000-0000-4000-8000-000000000901",
      buildNumber: 42,
      pipelineSlug: "app",
      pipelineName: "App CI",
      repository: "acme/app",
      label: "Lint",
      webUrl:
        "https://buildkite.com/acme/app/builds/42#00000000-0000-4000-8000-000000000102",
      poolId: "pool-a",
      poolName: "Linux AMD64",
      queue: "ci-linux",
      agentQueryRules: ["queue=ci-linux"],
      priority: 0,
      position: 1,
      queuedAt: 1_700_000_000_000,
      waitSeconds: 180,
      waitingReason: "Starting a runner",
    },
    {
      id: "00000000-0000-4000-8000-000000000103",
      graphqlId: "Job---3",
      buildId: "00000000-0000-4000-8000-000000000902",
      buildNumber: 43,
      pipelineSlug: "app",
      pipelineName: "App CI",
      repository: "acme/app",
      label: "Build",
      webUrl:
        "https://buildkite.com/acme/app/builds/43#00000000-0000-4000-8000-000000000103",
      poolId: "pool-a",
      poolName: "Linux AMD64",
      queue: "ci-linux",
      agentQueryRules: ["queue=ci-linux"],
      priority: 0,
      position: 2,
      queuedAt: 1_700_000_060_000,
      waitSeconds: 120,
      waitingReason: "Pool at its maximum runners",
    },
  ],
  recentFailed: [
    {
      id: "00000000-0000-4000-8000-000000000104",
      buildId: "00000000-0000-4000-8000-000000000900",
      buildNumber: 41,
      pipelineSlug: "app",
      pipelineName: "App CI",
      repository: "acme/app",
      label: "Integration",
      state: "failed",
      webUrl:
        "https://buildkite.com/acme/app/builds/41#00000000-0000-4000-8000-000000000104",
      poolId: "pool-a",
      poolName: "Linux AMD64",
      queue: "ci-linux",
      finishedAt: 1_699_999_900_000,
      exitStatus: 1,
      failureReason: "Exited with status 1",
      retriedInJobId: null,
      retriedInJobUrl: null,
    },
  ],
  pools: [sampleQueueSummary],
  writesEnabled: true,
  missingRetirementChecks: [],
  generatedAt: 1_700_000_200_000,
};

const jobsSession: JobsSession = {
  role: "admin",
  pools: "*",
  csrfToken: "csrf-token",
  capabilities: {
    pool: [
      "view-status",
      "pause-agent",
      "resume-agent",
      "scale",
      "replace-runner",
      "edit-scaling-policy",
    ],
    installation: ["pause-fleet"],
  },
};

const alertsSession: AlertSession = {
  role: "admin",
  pools: "*",
  csrfToken: "csrf-token",
  capabilities: { pool: ["manage-alerts"], installation: ["manage-alerts"] },
};

const sampleAlerts: AlertsPayload = {
  alerts: [
    {
      key: "restarts:pool-a:ci-01",
      kind: "container-restarts",
      severity: "critical",
      status: "open",
      poolId: "pool-a",
      poolName: "Linux AMD64",
      runnerName: "ci-01",
      message: "Runner ci-01 restarted 3 times.",
      firstSeenAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_120_000,
      count: 3,
    },
  ],
  openCount: 1,
  criticalOpenCount: 1,
  counts: { open: 1, acknowledged: 0, resolved: 0, info: 0 },
};

const sampleSettings: SettingsView = {
  poolId: "pool-a",
  revision: 1,
  settingsVersion: "v1",
  policyRevision: 1,
  adminCeiling: 5,
  operatingMaximum: 5,
  effectiveOperatingMaximum: 5,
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
  schedule: {
    timeZone: "UTC",
    weekdays: [1, 2, 3, 4, 5],
    startMinute: 480,
    endMinute: 1080,
    openingTarget: 2,
  },
  override: null,
  availability: { open: true, source: "schedule", target: 2 },
  effectiveTarget: 2,
  nextTransition: null,
  changedBy: null,
  changedAt: null,
  history: [],
};

const sampleUsage: UsageResponse = {
  period: {
    start: Date.UTC(2026, 10, 1),
    end: Date.UTC(2026, 11, 1),
    current: true,
  },
  estimate: {
    through: Date.UTC(2026, 10, 15),
    totals: {
      coreHours: 10,
      ramBlockHours: 40,
      ramGbHours: 10,
      egressGb: 5,
      runnerHours: 10,
      jobs: 25,
      expectedPodMinutes: 600,
      completePodMinutes: 600,
      unpricedPodMinutes: 0,
      pricedMinutes: { any: 600, cpu: 600, ram: 600, egress: 600 },
      cost: { cpu: 200_000, ram: 50_000, egress: 25_000, total: 275_000 },
    },
    pools: [
      {
        poolId: "pool-a",
        coreHours: 10,
        ramBlockHours: 40,
        ramGbHours: 10,
        egressGb: 5,
        runnerHours: 10,
        jobs: 25,
        expectedPodMinutes: 600,
        completePodMinutes: 600,
        unpricedPodMinutes: 0,
        pricedMinutes: { any: 600, cpu: 600, ram: 600, egress: 600 },
        cost: { cpu: 200_000, ram: 50_000, egress: 25_000, total: 275_000 },
        sizes: [
          {
            size: "2 cores / 4 GB",
            coreHours: 10,
            ramBlockHours: 40,
            ramGbHours: 10,
            egressGb: 5,
            runnerHours: 10,
            jobs: 25,
            expectedPodMinutes: 600,
            completePodMinutes: 600,
            unpricedPodMinutes: 0,
            pricedMinutes: { any: 600, cpu: 600, ram: 600, egress: 600 },
            cost: { cpu: 200_000, ram: 50_000, egress: 25_000, total: 275_000 },
          },
        ],
      },
    ],
    regions: [],
    days: [],
    complete: true,
    forecast: null,
    forecastUnavailable: null,
    source: "validated-estimate",
    measured: true,
    lastCollectedAt: Date.UTC(2026, 10, 15),
  },
  defaultRateCard: bunnyDefaultRateCardFallback,
  rateCards: [
    {
      effectiveFrom: Date.UTC(2026, 10, 1),
      cpuCoreHour: 20_000,
      ramBlockHour: 1_250,
      egressGb: 5_000,
      changedAt: Date.UTC(2026, 10, 1),
    },
  ],
  provider: { monthlyCost: null, apps: 0, observedAt: null, note: "" },
  assumptions: [],
};

const sampleReleases: ReleasesView = {
  latest: {
    version: "0.4.0",
    tag: "v0.4.0",
    prerelease: false,
    publishedAt: "2026-11-01T00:00:00Z",
    url: "https://github.com/jatmn/MagicKites/releases/tag/v0.4.0",
    notes: "Notes",
    digest: `sha256:${"a".repeat(64)}`,
    agentVersion: "3",
  },
  checkedAt: 1_700_000_000_000,
  error: null,
  manager: { version: "0.3.0", updateAvailable: true },
  registryConfigured: true,
  pools: [
    {
      poolId: "pool-a",
      revision: 2,
      version: "0.3.0",
      digest: `sha256:${"b".repeat(64)}`,
      previous: { version: "0.2.0", digest: `sha256:${"c".repeat(64)}` },
      reducedCapacity: false,
      changedBy: null,
      changedAt: null,
      runners: 2,
      outdated: 0,
      upgradeAvailable: true,
    },
  ],
};

const sampleChartReport: AnalyticsResponse = {
  from: Date.UTC(2026, 10, 1),
  to: Date.UTC(2026, 10, 2),
  width: 300_000,
  source: "stored",
  current: [
    {
      id: "*",
      label: "Visible fleet",
      points: [
        {
          at: Date.UTC(2026, 10, 1, 0, 0),
          to: Date.UTC(2026, 10, 1, 0, 5),
          value: 1,
          samples: 1,
        },
        {
          at: Date.UTC(2026, 10, 1, 1, 0),
          to: Date.UTC(2026, 10, 1, 1, 5),
          value: 2,
          samples: 1,
        },
        {
          at: Date.UTC(2026, 10, 1, 2, 0),
          to: Date.UTC(2026, 10, 1, 2, 5),
          value: 3,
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

function renderAllDashboardViews(): Array<[string, string]> {
  const rows = containerRows([samplePool]);
  const power = {
    changes: new Map(),
    gates: undefined,
    allowed: () => true,
    change: () => {},
  };
  const adminEditor = {
    session: {
      csrfToken: "csrf-token",
      capabilities: {
        installation: [
          "view-usage",
          "edit-rate-card",
          "edit-budget-policy",
          "release-hold",
        ],
        pool: ["view-usage", "edit-budget-policy", "release-hold"],
      },
    },
    active: () => true,
    reload: () => {},
    discard: () => {},
  };

  return [
    ["DashboardShell", renderToStaticMarkup(<DashboardShell theme="system" />)],
    [
      "FleetAttention",
      renderToStaticMarkup(
        <FleetAttention data={{ ...sampleFleet, pools: [] }} canCreate />,
      ),
    ],
    [
      "PoolDirectory",
      renderToStaticMarkup(
        <PoolDirectory
          pools={[samplePool]}
          canCreate
          queueSummaries={new Map([["pool-a", sampleQueueSummary]])}
        />,
      ),
    ],
    [
      "CreatePool",
      renderToStaticMarkup(
        <CreatePool
          session={{
            csrfToken: "test",
            capabilities: { installation: ["create-pool"], pool: [] },
          }}
          onCreated={() => {}}
        />,
      ),
    ],
    [
      "PoolsPanel",
      renderToStaticMarkup(
        <PoolsPanel
          pool={samplePool}
          status=""
          subpage="settings"
          actions={{
            deleting: new Set(),
            power,
            settings: true,
            configure: true,
            remove: () => {},
          }}
        />,
      ),
    ],
    [
      "RunnerTable",
      renderToStaticMarkup(
        <RunnerTable
          rows={rows}
          pools={[samplePool]}
          completeCoverage
          state={initialRunnerTableState}
          onChange={() => {}}
        />,
      ),
    ],
    [
      "RunnerTable (empty filter)",
      renderToStaticMarkup(
        <RunnerTable
          rows={rows}
          pools={[samplePool]}
          completeCoverage
          state={{
            ...initialRunnerTableState,
            filter: { ...initialRunnerTableState.filter, worker: "no-match" },
          }}
          onChange={() => {}}
        />,
      ),
    ],
    [
      "JobsPanel",
      renderToStaticMarkup(
        <JobsPanel data={sampleJobs} session={jobsSession} />,
      ),
    ],
    [
      "AlertsPanel",
      renderToStaticMarkup(
        <AlertsPanel
          data={sampleAlerts}
          session={alertsSession}
          onUpdated={() => {}}
        />,
      ),
    ],
    [
      "AnalyticsChart",
      renderToStaticMarkup(
        <AnalyticsChart
          data={sampleChartReport}
          label="CPU"
          unit="cores"
          stacked={false}
        />,
      ),
    ],
    [
      "UsageDetails (prices)",
      renderToStaticMarkup(
        <UsageDetails
          data={sampleUsage}
          budgets={[
            {
              scope: { kind: "fleet" },
              policy: {
                revision: 1,
                mode: "warn",
                limitMicrodollars: 100_000_000,
                warningMicrodollars: 80_000_000,
                reserveMicrodollars: 5_000_000,
                runnerAllowanceMicrodollars: 0,
              },
              effectiveAllowanceMicrodollars: 0,
              holdGeneration: 0,
              usageStatus: "fresh",
              usage: {
                spendMicrodollars: 25_000_000,
                coveredThroughMs: Date.UTC(2026, 10, 15),
                complete: true,
                source: "validated-estimate",
              },
              hold: null,
              warning: false,
              headroomMicrodollars: 75_000_000,
              exhausted: false,
            },
          ]}
          pool=""
          tab="rates"
          onSelectTab={() => {}}
          editor={adminEditor}
          dirty={() => {}}
          notice={null}
        />,
      ),
    ],
    [
      "UsageDetails (budgets)",
      renderToStaticMarkup(
        <UsageDetails
          data={sampleUsage}
          budgets={[
            {
              scope: { kind: "fleet" },
              policy: {
                revision: 1,
                mode: "warn",
                limitMicrodollars: 100_000_000,
                warningMicrodollars: 80_000_000,
                reserveMicrodollars: 5_000_000,
                runnerAllowanceMicrodollars: 0,
              },
              effectiveAllowanceMicrodollars: 0,
              holdGeneration: 0,
              usageStatus: "fresh",
              usage: {
                spendMicrodollars: 25_000_000,
                coveredThroughMs: Date.UTC(2026, 10, 15),
                complete: true,
                source: "validated-estimate",
              },
              hold: null,
              warning: false,
              headroomMicrodollars: 75_000_000,
              exhausted: false,
            },
          ]}
          pool=""
          tab="budgets"
          onSelectTab={() => {}}
          editor={adminEditor}
          dirty={() => {}}
          notice={null}
        />,
      ),
    ],
    [
      "RateCardForm",
      renderToStaticMarkup(
        <RateCardForm
          periodStart={Date.UTC(2026, 10, 1)}
          hasExistingCards={false}
          defaultCard={bunnyDefaultRateCardFallback}
          editor={adminEditor}
        />,
      ),
    ],
    [
      "Savings",
      renderToStaticMarkup(
        <Savings
          pools={[samplePool]}
          openSettings={() => {}}
          openConfiguration={() => {}}
          applyScaleToZero={async () => "ok"}
        />,
      ),
    ],
    [
      "PoolEfficiencyLeaderboard",
      renderToStaticMarkup(
        <PoolEfficiencyLeaderboard
          pools={[samplePool]}
          rows={[
            {
              poolId: "pool-a",
              poolName: "Linux AMD64",
              region: "DE",
              scalingSummary: "Always 2",
              spendUsd: 40,
              idleWasteUsd: 25,
              busyCostUsd: 15,
              idlePercent: 62.5,
              passedJobs: 20,
              failedJobs: 0,
              costPerJobUsd: 2,
              costPerBuildMinuteUsd: 0.1,
              scaleToZeroAction: {
                kind: "action",
                label: "Scale to zero when idle",
                detail: "after 2 min idle",
              },
            },
          ]}
          applyScaleToZero={async () => "ok"}
          openSettings={() => {}}
          busyPoolId={null}
          onApplyScaleToZero={() => {}}
        />,
      ),
    ],
    [
      "ReleaseDetails",
      renderToStaticMarkup(
        <ReleaseDetails
          view={sampleReleases}
          capabilities={["change-pool-release", "upgrade", "rollback"]}
          change={() => {}}
        />,
      ),
    ],
    [
      "BunnyPermissionsHealth",
      renderToStaticMarkup(
        <BunnyPermissionsHealth
          report={{
            checkedAt: 1_700_000_000_000,
            probedAppId: "app-1",
            checks: [],
            missingPermissions: [],
          }}
          onRecheck={() => {}}
        />,
      ),
    ],
    [
      "PoolSettings (Scaling)",
      renderToStaticMarkup(
        <Scaling
          current={sampleSettings}
          draft={{}}
          setDraft={() => {}}
          conflicting={null}
          reapply={() => {}}
          enabled
          save={async () => {}}
          message={() => {}}
          status={null}
          onOpenCapacity={() => {}}
        />,
      ),
    ],
    [
      "PoolSettings (Schedule)",
      renderToStaticMarkup(
        <Schedule
          current={sampleSettings}
          enabled
          save={async () => {}}
          message={() => {}}
          status={null}
          recheck={() => {}}
        />,
      ),
    ],
    [
      "PoolSettings (Override)",
      renderToStaticMarkup(
        <Override
          current={sampleSettings}
          onCountChange={() => {}}
          save={async () => {}}
          message={() => {}}
          status={null}
          reporting={false}
        />,
      ),
    ],
    [
      "PoolLayoutFields",
      renderToStaticMarkup(
        <PoolLayoutFields
          ceiling={defaultPodResourceCeiling}
          runnerLimits={{ cpuMillis: 2_000, memoryMiB: 4_096 }}
          extraContainers={[
            {
              name: "redis",
              registryId: "1",
              image: {
                namespace: "library",
                name: "redis",
                tag: "7",
                digest: `sha256:${"d".repeat(64)}`,
              },
              cpuMillis: 500,
              memoryMiB: 512,
              keepEnvironmentKeys: ["REDIS_PASS"],
            },
          ]}
          volumes={[{ name: "cache", sizeGb: 10 }]}
          onExtraContainersChange={() => {}}
          onVolumesChange={() => {}}
        />,
      ),
    ],
    [
      "RemoteBuilderFields",
      renderToStaticMarkup(
        <RemoteBuilderFields
          draft={{
            dockerHost: "tcp://builder.internal:2376",
            buildkitHost: "tls://buildkit.internal:1234",
            keepCredentialKeys: ["BUILDKIT_TLS_KEY"],
            credentialRows: [
              { id: 1, key: "BUILDKIT_AUTH_TOKEN", value: "tok" },
            ],
          }}
          onChange={() => {}}
        />,
      ),
    ],
    [
      "RunnerDetail",
      renderToStaticMarkup(<RunnerDetail row={rows[0]!} viewLogs />),
    ],
    [
      "DialogHeading",
      renderToStaticMarkup(
        <DialogHeading id="dlg-h" close={() => {}}>
          Pool settings
        </DialogHeading>,
      ),
    ],
  ];
}

test("every icon button across all dashboard views has aria-label, title tooltip, aria-hidden SVG, and plain-language wording (#179)", () => {
  const views = renderAllDashboardViews();
  const iconLabels: string[] = [];
  const failures: string[] = [];

  for (const [viewName, html] of views) {
    // Audit every explicit icon button (<button> or <a> with .icon-button or data-icon-button)
    // AND any <button> rendered without visible text.
    const controls = [
      ...html.matchAll(/<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/g),
    ];
    for (const [, tag, attrs, inner] of controls) {
      const opening = `<${tag}${attrs}>`;
      const isIconButton = /\bdata-icon-button\b|\bicon-button\b/.test(attrs!);
      const visible = stripTags(inner!);
      // Radix uses button elements for labelled switches and checkboxes.
      const isIconOnlyButton =
        tag === "button" &&
        visible === "" &&
        !/role="(?:checkbox|switch)"/.test(attrs ?? "");

      if (!isIconButton && !isIconOnlyButton) continue;

      const ariaLabel = readAttr(opening, "aria-label");
      iconLabels.push(`${viewName}: ${ariaLabel}`);
      const title = readAttr(opening, "title");
      const hasAriaHiddenSvg = /<svg\b[^>]*aria-hidden="true"[^>]*>/.test(
        inner!,
      );

      if (!ariaLabel || !ariaLabel.trim()) {
        failures.push(
          `${viewName}: icon control missing aria-label: ${opening}`,
        );
      }
      if (!title || !title.trim()) {
        failures.push(
          `${viewName}: icon control missing title tooltip: ${opening}`,
        );
      }
      if (!hasAriaHiddenSvg) {
        failures.push(
          `${viewName}: icon control missing aria-hidden SVG icon: ${opening}`,
        );
      }
      if (ariaLabel && bannedJargon.test(ariaLabel)) {
        failures.push(
          `${viewName}: aria-label violates #165 plain language: "${ariaLabel}"`,
        );
      }
      if (title && bannedJargon.test(title)) {
        failures.push(
          `${viewName}: title tooltip violates #165 plain language: "${title}"`,
        );
      }
    }
  }

  // Every remaining icon-only action must still be represented in the audit.
  expect(iconLabels).toEqual(
    expect.arrayContaining([
      "DashboardShell: Sign out",
      "DashboardShell: Keyboard shortcuts",
      "DashboardShell: Refresh",
      "DashboardShell: Close",
      "CreatePool: Show image repository options",
      "CreatePool: Show image version name (tag) options",
      "RunnerTable: Export runners as CSV",
      "RunnerTable: Export runners as JSON",
      "AlertsPanel: Acknowledge all open alerts",
      "AlertsPanel: Dismiss all visible alerts",
      "AlertsPanel: Acknowledge alert: Runner ci-01 restarted 3 times.",
      "AlertsPanel: Dismiss alert: Runner ci-01 restarted 3 times.",
      "AnalyticsChart: Brush zoom",
      "AnalyticsChart: Reset chart zoom",
      "UsageDetails (prices): Edit budget for Fleet (every pool)",
      "UsageDetails (prices): Change custom prices",
      "UsageDetails (prices): Remove custom prices",
      "UsageDetails (budgets): Edit budget for Fleet (every pool)",
      "UsageDetails (budgets): Change custom prices",
      "UsageDetails (budgets): Remove custom prices",
      "Savings: Refresh savings",
      "Savings: Settings for Linux AMD64",
      "PoolEfficiencyLeaderboard: Settings for Linux AMD64",
      "BunnyPermissionsHealth: Re-check Bunny permissions",
      "DialogHeading: Close",
    ]),
  );
  expect(failures).toEqual([]);
});

test("no common dashboard action remains a plain text-only button without an icon (#179)", () => {
  const views = renderAllDashboardViews();
  const offenders: string[] = [];

  for (const [viewName, html] of views) {
    const buttons = [
      ...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g),
    ];
    for (const [, attrs, inner] of buttons) {
      if (/<svg\b/.test(inner!)) continue;
      const text = stripTags(inner!);
      if (!text) continue;
      if (commonActionPlainTextPattern.test(text)) {
        offenders.push(
          `${viewName}: plain text-only common action button "${text}" (${attrs!.trim()})`,
        );
      }
    }
  }

  expect(offenders).toEqual([]);
});

test("primary page CTAs keep BOTH an aria-hidden SVG icon AND visible label text (#179)", () => {
  const views = new Map(renderAllDashboardViews());

  const expectedPrimaryCtas: Array<[string, string]> = [
    ["DashboardShell", "Sign in with GitHub"],
    ["FleetAttention", "New pool"],
    ["PoolDirectory", "New pool"],
    ["CreatePool", "Create pool"],
    ["UsageDetails (prices)", "Add custom prices"],
    ["RateCardForm", "Add custom prices"],
    ["PoolEfficiencyLeaderboard", "Scale to zero when idle"],
    ["ReleaseDetails", "Update to 0.4.0"],
    ["ReleaseDetails", "Set version"],
    ["PoolSettings (Scaling)", "Save scaling"],
    ["PoolSettings (Schedule)", "Save schedule"],
  ];

  for (const [viewName, label] of expectedPrimaryCtas) {
    const html = views.get(viewName)!;
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const ctaPattern = new RegExp(
      `<(?:button|a)\\b[^>]*class="[^"]*\\baction-button\\b[^"]*"[^>]*><svg\\b[^>]*aria-hidden="true"[^>]*>[\\s\\S]*?<\\/svg><span>${escaped}<\\/span><\\/(?:button|a)>`,
    );
    expect(
      html,
      `${viewName} should render primary CTA "${label}" with icon + visible text`,
    ).toMatch(ctaPattern);
  }
});

test("icon buttons enforce unified 24x24 icon set, context sizes (row/card/toolbar), and visible focus CSS", () => {
  // Single unified icon set in icons.tsx
  for (const name of Object.keys(iconPaths) as IconName[]) {
    const svg = renderToStaticMarkup(<Icon name={name} />);
    expect(svg).toContain('viewBox="0 0 24 24"');
    expect(svg).toContain('aria-hidden="true"');
    expect(svg).toContain('stroke="currentColor"');
  }

  // Context sizes map cleanly to CSS classes and SVG dimensions
  const rowHtml = renderToStaticMarkup(
    <IconButton icon="edit" size="row" label="Edit item" />,
  );
  const cardHtml = renderToStaticMarkup(
    <IconButton icon="settings" size="card" label="Pool settings" />,
  );
  const toolbarHtml = renderToStaticMarkup(
    <IconButton icon="refresh" size="toolbar" label="Refresh" />,
  );

  expect(rowHtml).toContain("icon-button-row");
  expect(rowHtml).toContain('width="15" height="15"');
  expect(cardHtml).toContain("icon-button-card");
  expect(cardHtml).toContain('width="16" height="16"');
  expect(toolbarHtml).toContain("icon-button-toolbar");
  expect(toolbarHtml).toContain('width="17" height="17"');

  // ActionButton renders icon + text consistently
  const actionHtml = renderToStaticMarkup(
    <ActionButton icon="save" variant="default">
      Save settings
    </ActionButton>,
  );
  expect(actionHtml).toContain("action-button");
  expect(actionHtml).toContain('aria-hidden="true"');
  expect(actionHtml).toContain("<span>Save settings</span>");

  // Stylesheet guarantees visible focus ring using theme token (no hardcoded colors) and fixed portal positioning
  const stylesCss = readFileSync(
    resolve(import.meta.dir, "styles.css"),
    "utf8",
  );
  expect(stylesCss).toMatch(
    /\.icon-button:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--focus\)/,
  );
  expect(stylesCss).toMatch(
    /\.overflow-menu-item:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--focus\)/,
  );
  expect(stylesCss).toMatch(
    /\.overflow-menu-popover\s*\{[^}]*position:\s*fixed/,
  );

  // RunnerTable renders ONE runner link and ONE external job link per row (no duplicate controls)
  const rows = containerRows([samplePool]);
  const runnerTableHtml = renderToStaticMarkup(
    <RunnerTable
      rows={rows}
      pools={[samplePool]}
      completeCoverage
      state={initialRunnerTableState}
      onChange={() => {}}
    />,
  );
  expect(
    runnerTableHtml.match(/href="#\/runners\/[^"]+">ci-01<\/a>/g),
  ).toHaveLength(1);
  expect(
    runnerTableHtml.match(
      /href="https:\/\/buildkite\.com\/acme\/app\/builds\/42#job-1"/g,
    )?.length,
  ).toBe(1);

  // Pool settings are a labelled route in the side menu.
  const poolsHtml = renderToStaticMarkup(
    <PoolsPanel
      pool={samplePool}
      status=""
      actions={{
        deleting: new Set(),
        power: {
          changes: new Map(),
          gates: undefined,
          allowed: () => false,
          change: () => {},
        },
        settings: true,
      }}
    />,
  );
  expect(poolsHtml).toContain('href="#/pools/pool-a/settings/scaling"');
});

test("destructive icon buttons keep red danger styling, tooltip, and confirmation step", () => {
  const views = new Map(renderAllDashboardViews());

  // PoolsPanel delete empty pool
  expect(views.get("PoolsPanel")).toMatch(
    /<button[^>]*button danger[^>]*>.*?<span>Delete empty pool<\/span><\/button>/,
  );
  // The Jobs menus have visible labels and contextual accessible names.
  for (const job of ["Unit tests", "Lint"])
    expect(views.get("JobsPanel")).toMatch(
      new RegExp('aria-label="Actions for ' + job + '"[^>]*>Actions</button>'),
    );
  // UsageDetails remove custom prices
  expect(views.get("UsageDetails (prices)")).toMatch(
    /<button[^>]*icon-button-danger[^>]*aria-label="Remove custom prices"[^>]*title="Remove"/,
  );
  // PoolSettings Override Stop now
  expect(views.get("PoolSettings (Override)")).toMatch(
    /<button[^>]*button danger[^>]*>.*?<span>Stop now<\/span>/,
  );
  // Advanced controls retain contextual labels and show visible verbs.
  expect(views.get("PoolLayoutFields")).toMatch(
    /<button[^>]*button danger[^>]*aria-label="Remove service redis"[^>]*>.*?<span>Remove service<\/span>/,
  );
  expect(views.get("PoolLayoutFields")).toMatch(
    /<button[^>]*button danger[^>]*aria-label="Remove volume cache"[^>]*>.*?<span>Remove volume<\/span>/,
  );

  expect(views.get("PoolLayoutFields")).toMatch(
    /aria-label="Remove REDIS_PASS"[^>]*>.*?<span>Remove<\/span>/,
  );
  expect(views.get("RemoteBuilderFields")).toMatch(
    /aria-label="Remove BUILDKIT_TLS_KEY"[^>]*>.*?<span>Remove<\/span>/,
  );
  expect(views.get("RemoteBuilderFields")).toMatch(
    /button danger[^>]*aria-label="Remove builder credential BUILDKIT_AUTH_TOKEN"[^>]*>.*?<span>Remove builder credential<\/span>/,
  );
  expect(views.get("RemoteBuilderFields")).toMatch(
    /button danger[^>]*aria-label="Clear remote image builder"[^>]*>.*?<span>Clear remote image builder<\/span>/,
  );

  // Verify Override Stop now confirms before invoking save
  const save = mock(async () => {});
  const originalWindow = globalThis.window;
  let confirmResult = false;
  const confirmMock = mock((_msg: string) => confirmResult);
  (
    globalThis as unknown as { window: { confirm: typeof confirmMock } }
  ).window = { confirm: confirmMock };
  try {
    let captured: ReactNode = null;
    function CaptureOverride() {
      captured = Override({
        current: sampleSettings,
        onCountChange: () => {},
        save,
        message: () => {},
        status: null,
        reporting: false,
      });
      return null;
    }
    renderToStaticMarkup(<CaptureOverride />);
    const stopButton = findElement(
      captured,
      (el) => el.type === ActionButton && el.props.children === "Stop now",
    );
    expect(stopButton).toBeDefined();
    expect(stopButton!.props.variant).toBe("destructive");
    expect(stopButton!.props.icon).toBe("stop");

    // Canceling confirmation blocks save
    (stopButton!.props.onClick as () => void)();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();

    // Confirming invokes save with stop override
    confirmResult = true;
    (stopButton!.props.onClick as () => void)();
    expect(confirmMock).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(
      "override",
      { override: { kind: "stop" } },
      { settingsVersion: "v1" },
    );
  } finally {
    (globalThis as unknown as { window: typeof originalWindow }).window =
      originalWindow;
  }
});

test("OverflowMenu portals open menu to document.body with fixed viewport-clamped positioning, supports busy state, keyboard nav, and dismisses on outside click, Escape, scroll, or resize", () => {
  const onMoveUp = mock(() => {});
  const onDelete = mock(() => {});
  const items: OverflowMenuItem[] = [
    {
      id: "up",
      icon: "move-up",
      label: "Move up in queue",
      onSelect: onMoveUp,
    },
    {
      id: "down",
      icon: "move-down",
      label: "Move down in queue",
      disabled: true,
    },
    {
      id: "delete",
      icon: "delete",
      label: "Remove item",
      tone: "danger",
      onSelect: onDelete,
    },
  ];

  // Closed state renders accessible trigger button only
  const closedHtml = renderToStaticMarkup(
    <OverflowMenu label="More actions" items={items} />,
  );
  expect(closedHtml).toContain('aria-haspopup="menu"');
  expect(closedHtml).toContain('aria-expanded="false"');
  expect(closedHtml).toContain('aria-label="More actions"');
  expect(closedHtml).toContain('title="More actions"');
  expect(closedHtml).not.toContain('role="menu"');

  // Busy state disables trigger, announces aria-busy, and keeps menu closed
  const busyHtml = renderToStaticMarkup(
    <OverflowMenu label="More actions" items={items} busy defaultOpen />,
  );
  expect(busyHtml).toContain('aria-busy="true"');
  expect(busyHtml).toContain('disabled=""');
  expect(busyHtml).toContain('aria-expanded="false"');
  expect(busyHtml).not.toContain('role="menu"');

  // SSR fallback (no document.body) still renders fixed-position menu with accessible icon+label menuitems
  const openHtml = renderToStaticMarkup(
    <OverflowMenu label="More actions" items={items} defaultOpen />,
  );
  expect(openHtml).toContain('aria-expanded="true"');
  expect(openHtml).toContain('role="menu"');
  expect(openHtml).toContain("position:fixed");
  expect(openHtml).toContain('role="menuitem"');
  expect(openHtml).toContain("Move up in queue");
  expect(openHtml).toContain("overflow-menu-item-danger");
  expect(openHtml).toMatch(
    /<button[^>]*role="menuitem"[^>]*disabled=""[^>]*><svg[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/svg><span>Move down in queue<\/span><\/button>/,
  );

  // When document.body exists (browser inside an overflow:auto table container), the open menu portals to document.body
  const originalDocument = globalThis.document;
  const fakeBody = { nodeType: 1, tagName: "BODY" } as unknown as HTMLElement;
  (globalThis as unknown as { document: { body: HTMLElement } }).document = {
    body: fakeBody,
  };
  try {
    let capturedPortalTree: ReactElement<{ children: ReactNode[] }> | null =
      null;
    function CaptureMenu() {
      capturedPortalTree = OverflowMenu({
        label: "More actions",
        items,
        defaultOpen: true,
      }) as ReactElement<{ children: ReactNode[] }> | null;
      return null;
    }
    renderToStaticMarkup(<CaptureMenu />);
    expect(capturedPortalTree).not.toBeNull();
    const containerChildren = capturedPortalTree!.props.children;
    const portalNode = containerChildren[1] as {
      $$typeof?: symbol;
      containerInfo?: unknown;
      children?: ReactElement<Record<string, unknown>>;
    };
    expect(portalNode).toBeDefined();
    expect(portalNode.containerInfo).toBe(fakeBody);
    expect(portalNode.children?.props.role).toBe("menu");
    expect(
      (portalNode.children?.props.style as { position?: string })?.position,
    ).toBe("fixed");

    // Clicking an enabled portaled menu item invokes its handler; disabled items do not
    const menuButtons = portalNode.children?.props.children as Array<
      ReactElement<Record<string, unknown>>
    >;
    (menuButtons[0]!.props.onClick as () => void)();
    expect(onMoveUp).toHaveBeenCalledTimes(1);
    (menuButtons[1]!.props.onClick as () => void)();
    expect(onDelete).not.toHaveBeenCalled();
    (menuButtons[2]!.props.onClick as () => void)();
    expect(onDelete).toHaveBeenCalledTimes(1);
  } finally {
    (globalThis as unknown as { document: typeof originalDocument }).document =
      originalDocument;
  }

  // Viewport positioning: right-aligned below trigger when room exists
  const belowPos = computeOverflowMenuPosition(
    { top: 100, bottom: 130, left: 700, right: 730, width: 30, height: 30 },
    { width: 1000, height: 800 },
    { width: 200, height: 84 },
    "end",
  );
  expect(belowPos).toEqual({ top: 134, left: 530, placement: "bottom" });

  // Auto-flips above trigger on last table rows near bottom edge of viewport
  const flippedPos = computeOverflowMenuPosition(
    { top: 730, bottom: 760, left: 700, right: 730, width: 30, height: 30 },
    { width: 1000, height: 800 },
    { width: 200, height: 84 },
    "end",
  );
  expect(flippedPos).toEqual({ top: 642, left: 530, placement: "top" });

  // Clamps horizontally within viewport when near left or right edges
  const leftClamped = computeOverflowMenuPosition(
    { top: 100, bottom: 130, left: 10, right: 40, width: 30, height: 30 },
    { width: 400, height: 800 },
    { width: 200, height: 84 },
    "end",
  );
  expect(leftClamped.left).toBe(8);

  // Empty item list renders nothing
  expect(renderToStaticMarkup(<OverflowMenu label="Empty" items={[]} />)).toBe(
    "",
  );

  // Keyboard index wrapping across menu items
  expect(nextOverflowMenuIndex(-1, 3, "next")).toBe(0);
  expect(nextOverflowMenuIndex(0, 3, "next")).toBe(1);
  expect(nextOverflowMenuIndex(2, 3, "next")).toBe(0);
  expect(nextOverflowMenuIndex(0, 3, "prev")).toBe(2);
  expect(nextOverflowMenuIndex(1, 3, "first")).toBe(0);
  expect(nextOverflowMenuIndex(1, 3, "last")).toBe(2);
  expect(nextOverflowMenuIndex(0, 0, "next")).toBe(-1);

  // Outside click, Escape, scroll, and resize dismissal listeners (including portaled menu node)
  const docListeners = new Map<string, Set<EventListener>>();
  const winListeners = new Map<string, Set<EventListener>>();
  const makeTarget = (map: Map<string, Set<EventListener>>) => ({
    addEventListener(type: string, fn: EventListener) {
      const set = map.get(type) ?? new Set();
      set.add(fn);
      map.set(type, set);
    },
    removeEventListener(type: string, fn: EventListener) {
      map.get(type)?.delete(fn);
    },
  });
  const fakeDoc = makeTarget(docListeners);
  const fakeWin = makeTarget(winListeners);
  const triggerTarget = {} as EventTarget;
  const portaledMenuTarget = {} as EventTarget;
  const outsideTarget = {} as EventTarget;
  const closes: boolean[] = [];
  const detach = attachOverflowMenuDismiss(
    fakeDoc as unknown as Document,
    (target) => target === triggerTarget || target === portaledMenuTarget,
    (restoreFocus) => closes.push(restoreFocus),
    fakeWin as unknown as Window,
    (target) => target === portaledMenuTarget,
  );

  // Pointerdown inside trigger or inside portaled menu does NOT dismiss before item onClick runs
  for (const fn of docListeners.get("pointerdown") ?? [])
    fn({ target: triggerTarget } as Event);
  for (const fn of docListeners.get("pointerdown") ?? [])
    fn({ target: portaledMenuTarget } as Event);
  expect(closes).toEqual([]);

  // Outside pointerdown closes without stealing focus
  for (const fn of docListeners.get("pointerdown") ?? [])
    fn({ target: outsideTarget } as Event);
  expect(closes).toEqual([false]);

  // Escape key closes and restores focus to trigger
  let prevented = false;
  let stopped = false;
  for (const fn of docListeners.get("keydown") ?? []) {
    fn({
      key: "Escape",
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      },
    } as unknown as Event);
  }
  expect(prevented).toBe(true);
  expect(stopped).toBe(true);
  expect(closes).toEqual([false, true]);

  // Scroll inside menu itself does NOT close; outer table/window scroll and resize close cleanly
  for (const fn of winListeners.get("scroll") ?? [])
    fn({ target: portaledMenuTarget } as Event);
  expect(closes).toEqual([false, true]);
  for (const fn of winListeners.get("scroll") ?? [])
    fn({ target: outsideTarget } as Event);
  expect(closes).toEqual([false, true, false]);
  for (const fn of winListeners.get("resize") ?? []) fn({} as Event);
  expect(closes).toEqual([false, true, false, false]);

  // Detach removes all listeners cleanly
  detach();
  expect(docListeners.get("pointerdown")?.size ?? 0).toBe(0);
  expect(docListeners.get("mousedown")?.size ?? 0).toBe(0);
  expect(docListeners.get("keydown")?.size ?? 0).toBe(0);
  expect(winListeners.get("scroll")?.size ?? 0).toBe(0);
  expect(winListeners.get("resize")?.size ?? 0).toBe(0);
});

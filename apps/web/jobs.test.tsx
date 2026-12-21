import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultPodResourceCeiling } from "../../packages/control/store/runner-resources.ts";
import { describeActivity, safeAlertLink } from "./activity-model.ts";
import { dashboardHref, parseDashboardRoute } from "./dashboard-navigation.ts";
import { PoolDirectory } from "./dashboard-pages.tsx";
import { createFleetRoutes } from "../manager/fleet/routes.ts";
import {
  containerRows,
  matchesQuickStatus,
  type ContainerRow,
  type FleetResponse,
  type Pool,
  type PoolState,
} from "./fleet-model.ts";
import {
  PoolOverview,
  poolOverviewPath,
  runnerSegments,
} from "./pool-overview.tsx";
import { queries } from "./queries.ts";
import { setDeletedPools } from "./deleted-pools.ts";
import {
  initialRunnerTableState,
  PoolsPanel,
  RunnerTable,
} from "./fleet-view.tsx";
import {
  DrilldownKpis,
  OverviewStatusHeader,
  summarizeLiveQueue,
} from "./history.tsx";
import type {
  JobsResponse,
  JobsSession,
  PoolQueueSummaryView,
  RunningJobView,
} from "./jobs-model.ts";
import {
  createJobs,
  JobsPanel,
  readReorderResponse,
  reorderAvailability,
  waitingQueueSizes,
  retryBuildLabel,
} from "./jobs.tsx";
import { RunnerDetail } from "./runner-detail.tsx";
import { IconButton } from "./ui/icon-button.tsx";

const managerSession: JobsSession = {
  role: "manager",
  pools: "*",
  csrfToken: "csrf-token",
  capabilities: {
    pool: [
      "view-status",
      "pause-agent",
      "resume-agent",
      "scale",
      "replace-runner",
    ],
    installation: ["pause-fleet"],
  },
};

const sampleRunning: RunningJobView = {
  id: "00000000-0000-4000-8000-000000000101",
  graphqlId: "Job---run1",
  buildId: "00000000-0000-4000-8000-000000000901",
  buildNumber: 42,
  pipelineSlug: "app",
  pipelineName: "App CI",
  repository: "acme/app",
  label: "Unit tests",
  webUrl:
    "https://buildkite.com/acme/app/builds/42#00000000-0000-4000-8000-000000000101",
  poolId: "pool-a",
  poolName: "Linux CI",
  queue: "ci-linux",
  runnerId: "runner-1",
  runnerName: "ci-01",
  agentId: "00000000-0000-4000-8000-000000000201",
  agentName: "ci-01",
  queuedAt: 1_700_000_000_000,
  startedAt: 1_700_000_060_000,
  runnerUsage: {
    memoryBytes: 2 * 1024 ** 3,
    memoryLimitBytes: 4 * 1024 ** 3,
    configuredMemoryBytes: 4 * 1024 ** 3,
    podMemoryLimitBytes: 8 * 1024 ** 3,
    diskBytes: 3 * 1024 ** 3,
    diskLimitBytes: 20 * 1024 ** 3,
    buildsBytes: 1024 ** 3,
  },
};

const samplePoolSummary: PoolQueueSummaryView = {
  poolId: "pool-a",
  poolName: "Linux CI",
  queue: "ci-linux",
  runningCount: 1,
  queueDepth: 2,
  oldestWaitSeconds: 420,
  intakePaused: false,
  oldestWaitAlertThresholdSeconds: 300,
  waitThresholdExceeded: true,
  canStartRunner: true,
  inFlight: 1,
  effectiveOperatingMaximum: 4,
  currentJobs: [
    {
      id: sampleRunning.id,
      label: sampleRunning.label,
      webUrl: sampleRunning.webUrl,
      startedAt: sampleRunning.startedAt,
      runnerId: sampleRunning.runnerId,
      runnerName: sampleRunning.runnerName,
      pipelineName: sampleRunning.pipelineName,
    },
  ],
};

const sampleJobsResponse: JobsResponse = {
  access: { githubUserId: 100, pools: "*" },
  running: [sampleRunning],
  waiting: [
    {
      id: "00000000-0000-4000-8000-000000000102",
      graphqlId: "Job---w1",
      buildId: "00000000-0000-4000-8000-000000000901",
      buildNumber: 42,
      pipelineSlug: "app",
      pipelineName: "App CI",
      repository: "acme/app",
      label: "Lint",
      webUrl:
        "https://buildkite.com/acme/app/builds/42#00000000-0000-4000-8000-000000000102",
      poolId: "pool-a",
      poolName: "Linux CI",
      queue: "ci-linux",
      agentQueryRules: ["queue=ci-linux"],
      priority: 10,
      position: 1,
      queuedAt: 1_700_000_000_000,
      waitSeconds: 420,
      waitingReason: "Starting a runner",
    },
    {
      id: "00000000-0000-4000-8000-000000000103",
      graphqlId: "Job---w2",
      buildId: "00000000-0000-4000-8000-000000000902",
      buildNumber: 43,
      pipelineSlug: "app",
      pipelineName: "App CI",
      repository: "acme/app",
      label: "Package",
      webUrl:
        "https://buildkite.com/acme/app/builds/43#00000000-0000-4000-8000-000000000103",
      poolId: "pool-a",
      poolName: "Linux CI",
      queue: "ci-linux",
      agentQueryRules: ["queue=ci-linux"],
      priority: 0,
      position: 2,
      queuedAt: 1_700_000_120_000,
      waitSeconds: 300,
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
      poolName: "Linux CI",
      queue: "ci-linux",
      finishedAt: 1_699_999_900_000,
      exitStatus: 137,
      failureReason: "Exited with status 137 (killed / out of memory)",
      retryEligible: true,
      retriedInJobId: null,
      retriedInJobUrl: null,
      conclusion: null,
      failedStep: null,
      signal: null,
      signalReason: null,
      canceledBy: null,
      memoryKills: null,
      canceledInMagicKites: null,
      endingRecorded: true,
    },
    {
      id: "00000000-0000-4000-8000-000000000105",
      buildId: "00000000-0000-4000-8000-000000000900",
      buildNumber: 41,
      pipelineSlug: "app",
      pipelineName: "App CI",
      repository: "acme/app",
      label: "E2E",
      state: "canceled",
      webUrl:
        "https://buildkite.com/acme/app/builds/41#00000000-0000-4000-8000-000000000105",
      poolId: "pool-a",
      poolName: "Linux CI",
      queue: "ci-linux",
      finishedAt: 1_699_999_920_000,
      exitStatus: null,
      failureReason: "Canceled",
      retryEligible: true,
      retriedInJobId: null,
      retriedInJobUrl: null,
      conclusion: null,
      failedStep: null,
      signal: null,
      signalReason: null,
      canceledBy: null,
      memoryKills: null,
      canceledInMagicKites: null,
      endingRecorded: true,
    },
  ],
  pools: [samplePoolSummary],
  writesEnabled: true,
  missingRetirementChecks: [],
  generatedAt: 1_700_000_420_000,
};

test("live jobs combine running, starting and waiting in a single table with selected pool controls", () => {
  const html = renderToStaticMarkup(
    <JobsPanel
      data={sampleJobsResponse}
      session={managerSession}
      selectedPoolId="pool-a"
    />,
  );
  expect(html.match(/<table\b/g)).toHaveLength(1);
  expect(html.match(/<th\b/g)).toHaveLength(7);
  expect(html.match(/data-slot="stat-card"/g)).toHaveLength(3);
  expect(html).toContain(
    'href="#/jobs/build?source=buildkite&amp;build=' +
      sampleRunning.buildId +
      '"',
  );
  for (const text of [
    "Running",
    "Starting",
    "Waiting",
    "Unit tests",
    "App CI",
    "acme/app",
    "ci-01",
    "Oldest wait",
    "7 min",
    "Starting a runner",
    "Pool at its maximum runners",
    "Actions for Unit tests",
    "Actions for Lint",
    "Start runner",
    "Pause intake",
    "Oldest wait alert threshold for Linux CI",
  ]) {
    expect(html).toContain(text);
  }
  expect(html).toContain("Queue or runner");
  expect(html).toContain('data-slot="details-sheet-trigger"');
  // Each sheet trigger's accessible name starts with its visible text (WCAG 2.5.3).
  const triggers = [
    ...html.matchAll(
      /<button(?=[^>]*data-slot="details-sheet-trigger")[^>]*aria-label="([^"]*)"[^>]*>([^<]*)</g,
    ),
  ];
  expect(triggers.length).toBeGreaterThan(1);
  for (const [, name = "", visible = ""] of triggers)
    expect(name.startsWith(visible)).toBe(true);
  expect(html).not.toContain('data-slot="technical-details"');
  expect(html).not.toContain("Pool queues");
  expect(html).not.toContain("Integration");
  expect(html).not.toContain("icon-button");
  const scoped = renderToStaticMarkup(
    <JobsPanel
      fixedPool
      data={sampleJobsResponse}
      session={managerSession}
      selectedPoolId="empty"
    />,
  );
  expect(scoped).not.toContain("All pools");
  expect(scoped).not.toContain("Unit tests");
});

test("failed jobs note only a missing finish time, since each reason says which details are missing", () => {
  const render = (failed: JobsResponse["recentFailed"]) =>
    renderToStaticMarkup(
      <JobsPanel
        data={{ ...sampleJobsResponse, recentFailed: failed }}
        view="failed"
        session={managerSession}
      />,
    );
  const [first, second] = sampleJobsResponse.recentFailed;
  if (!first || !second) throw new Error("Expected two failed jobs");
  const reported = render([{ ...first, failureReason: null }, second]);
  expect(reported).not.toContain("Buildkite didn’t report");
  const unfinished = render([{ ...first, finishedAt: null }, second]);
  expect(unfinished).toContain(
    "Buildkite didn’t report when some jobs finished.",
  );
});

test("failed jobs keep visible build scope and count in both priority choices", () => {
  const html = renderToStaticMarkup(
    <JobsPanel
      data={sampleJobsResponse}
      view="failed"
      session={managerSession}
    />,
  );
  for (const text of [
    "Integration",
    "E2E",
    "Failure reason",
    "Finished",
    "Exited with status 137",
    "Actions for Integration",
  ])
    expect(html).toContain(text);
  // Each reason opens the row's failure details in the shared sheet.
  expect(html).toContain(
    'aria-label="Exited with status 137 (killed, often out of memory), failure details for Integration"',
  );
  expect(html).toContain(
    'aria-label="Canceled in Buildkite, failure details for E2E"',
  );
  expect(html).not.toContain('data-slot="technical-details"');
  expect(html.match(/>App CI #41</g)).toHaveLength(2);
  expect(html).not.toContain("Unit tests");
  const group = {
    key: "app#41",
    pipelineName: "App CI",
    pipelineSlug: "app",
    poolId: "pool-a",
    repository: "acme/app",
    buildNumber: 41,
    jobs: sampleJobsResponse.recentFailed,
  };
  expect(retryBuildLabel(group, false)).toBe(
    "Retry all 2 failed jobs in App CI #41",
  );
  expect(retryBuildLabel(group, true)).toBe(
    "Retry all 2 failed jobs in App CI #41 with high priority",
  );
  expect(retryBuildLabel({ ...group, jobs: [] }, false)).toBe(
    "Retry failed jobs in App CI #41",
  );
});

test("failed jobs from a deleted pool name it as a label with a tip instead of a link", () => {
  const failed = (
    <JobsPanel
      data={sampleJobsResponse}
      view="failed"
      session={managerSession}
    />
  );
  expect(renderToStaticMarkup(failed)).toContain(
    'href="#/pools/pool-a">Linux CI</a>',
  );
  setDeletedPools(["pool-a"]);
  try {
    const html = renderToStaticMarkup(failed);
    expect(html).not.toContain('href="#/pools/pool-a"');
    expect(html).toMatch(
      /data-hint="Pool deleted"[^>]*><span[^>]*data-deleted="pool"[^>]*>Linux CI<\/span>/,
    );
  } finally {
    setDeletedPools([]);
  }
});

test("IconButton renders accessible anchor for external links and accessible button for actions", () => {
  const linkHtml = renderToStaticMarkup(
    <IconButton
      icon="external"
      label="Open build"
      href="https://buildkite.com/org/p/builds/1"
    />,
  );
  expect(linkHtml).toContain('aria-label="Open build"');
  expect(linkHtml).toContain('title="Open build"');
  expect(linkHtml).toContain('rel="noopener noreferrer"');
  expect(linkHtml).toContain('aria-hidden="true"');

  const dangerHtml = renderToStaticMarkup(
    <IconButton icon="cancel" label="Cancel job" tone="danger" />,
  );
  expect(dangerHtml).toContain('aria-label="Cancel job"');
  expect(dangerHtml).toContain('title="Cancel job"');
  expect(dangerHtml).toContain("icon-button-danger");
});

test("Pool directory summarizes queues while pool and runner details show current jobs", () => {
  const makePool = (busy: boolean): Pool => ({
    id: "pool-a",
    revision: 1,
    name: "Linux CI",
    queue: "ci-linux",
    region: "DE",
    status: "observed",
    desired: 1,
    inFlight: 1,
    observed: 1,
    lastObservedAt: 1_700_000_000_000,
    podCeiling: defaultPodResourceCeiling,
    agentsReadable: true,
    queueAgents: [],
    runners: [
      {
        id: "runner-1",
        name: "ci-01",
        state: "ready",
        release: "0.2.0",
        digest: null,
        pods: [
          {
            id: "pod-1",
            region: "DE",
            firstSeenAt: null,
            status: "running",
            agent: busy
              ? {
                  id: "agent-1",
                  name: "ci-01",
                  connection: "connected",
                  activity: "busy",
                  paused: false,
                  job: {
                    id: sampleRunning.id,
                    label: "Unit tests",
                    startedAt: sampleRunning.startedAt,
                    webUrl: sampleRunning.webUrl,
                  },
                }
              : {
                  id: "agent-1",
                  name: "ci-01",
                  connection: "connected",
                  activity: "idle",
                  paused: false,
                  job: null,
                },
            reported: null,
            cpuCores: 0.5,
            cpuLimitCores: 4,
            ramBytes: 1024 ** 3,
            ramLimitBytes: 8 * 1024 ** 3,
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
  });

  const busyPool = makePool(true);
  const idlePool = makePool(false);
  const actions = {
    deleting: new Set<string>(),
    power: {
      changes: new Map(),
      gates: undefined,
      allowed: () => false,
      change: () => {},
    },
  };

  const busyPoolHtml = renderToStaticMarkup(
    <PoolsPanel
      pool={busyPool}
      status=""
      actions={actions}
      queueSummary={samplePoolSummary}
    />,
  );
  expect(busyPoolHtml).not.toContain("Current job:");
  expect(busyPoolHtml).toContain('href="#/pools/pool-a/jobs"');
  expect(busyPoolHtml).toContain("Oldest 7 min");

  const idlePoolHtml = renderToStaticMarkup(
    <PoolsPanel pool={idlePool} status="" actions={actions} />,
  );
  expect(idlePoolHtml).not.toContain("Current job:");
  expect(idlePoolHtml).toContain(">Idle<");

  const directoryHtml = renderToStaticMarkup(
    <PoolDirectory
      pools={[busyPool]}
      queueSummaries={new Map([["pool-a", samplePoolSummary]])}
    />,
  );
  expect(directoryHtml).not.toContain("Unit tests");
  expect(directoryHtml).toContain("Long queue wait");
  expect(directoryHtml).toMatch(/>2<span[^>]*>oldest 7 min</);

  const makeRow = (pool: Pool): ContainerRow => ({
    key: "runner-1:pod-1:c-1",
    worker: "ci-01",
    state: "Idle",
    pool,
    runner: pool.runners![0]!,
    pod: pool.runners![0]!.pods[0]!,
    container: pool.runners![0]!.pods[0]!.containers[0]!,
    agent:
      pool.runners![0]!.pods[0]!.agent &&
      pool.runners![0]!.pods[0]!.agent !== "unknown"
        ? pool.runners![0]!.pods[0]!.agent
        : null,
  });

  const busyDetailHtml = renderToStaticMarkup(
    <RunnerDetail
      row={makeRow(busyPool)}
      viewLogs={false}
      liveJob={sampleRunning}
    />,
  );
  expect(busyDetailHtml).toContain("Unit tests");
  expect(busyDetailHtml).toContain("App CI #42");

  const idleDetailHtml = renderToStaticMarkup(
    <RunnerDetail row={makeRow(idlePool)} viewLogs={false} />,
  );
  expect(idleDetailHtml).toContain("No current job");
  expect(idleDetailHtml.match(/>Idle</g)).toHaveLength(1);
});

test("jobs redraw only when the parsed build source or ID changes", () => {
  const queryKey = ["manager-panel", "/v1/jobs"];
  queries.setQueryData(queryKey, sampleJobsResponse);
  let draws = 0;
  const jobs = createJobs({ hidden: true } as HTMLElement, {
    createContainerRoot: () => ({
      render() {
        draws++;
      },
    }),
  });
  function navigate(hash: string) {
    const route = parseDashboardRoute(hash);
    if (route.section !== "jobs") throw new Error("Expected Jobs route");
    jobs.setRoute(route);
  }
  try {
    jobs.setSession({ ...managerSession, ...sampleJobsResponse.access });
    jobs.setVisible(true);
    navigate("#/jobs/build?source=buildkite&build=42");
    const initial = draws;
    navigate("#/jobs/build?build=42&source=buildkite");
    expect(draws).toBe(initial);
    navigate("#/jobs/build?source=github&build=42");
    expect(draws).toBe(initial + 1);
    navigate("#/jobs/build?source=github&build=43");
    expect(draws).toBe(initial + 2);
    navigate("#/jobs");
    expect(draws).toBe(initial + 3);
  } finally {
    jobs.hide();
    queries.removeQueries({ queryKey });
  }
});

test("navigation routes and activity formatting support #/jobs, pool query params, and job audit entries", () => {
  expect(parseDashboardRoute("#/jobs")).toEqual({ section: "jobs" });
  expect(parseDashboardRoute("#/jobs?pool=pool-a")).toEqual({
    section: "jobs",
    poolId: "pool-a",
  });
  expect(dashboardHref({ section: "jobs", poolId: "pool-a" })).toBe(
    "#/jobs?pool=pool-a",
  );

  expect(
    safeAlertLink({
      kind: "queue-wait-high",
      severity: "warning",
      message: "High wait",
      link: "#/jobs?pool=pool-a",
    }),
  ).toEqual({ href: "#/jobs?pool=pool-a", label: "View jobs →" });

  expect(
    describeActivity({
      at: 1,
      kind: "operation",
      poolId: "pool-a",
      actor: "github:100",
      action: "reorder-job",
      operation: {
        id: "op-1",
        phase: "done",
        reason: "api",
        target: {
          label: "Deploy",
          oldPosition: 3,
          newPosition: 1,
          fallbackUsed: true,
        },
        errorCode: null,
        finished: true,
        uncertain: false,
        lastOutcome: "ok",
      },
    }),
  ).toBe(
    "Moved job Deploy from #3 to #1 (cancel and requeue) on pool pool-a, started by GitHub user 100.",
  );

  expect(
    describeActivity({
      at: 2,
      kind: "operation",
      poolId: "pool-a",
      actor: "github:100",
      action: "set-wait-threshold",
      operation: {
        id: "op-2",
        phase: "done",
        reason: "api",
        target: { poolId: "pool-a", thresholdSeconds: 600 },
        errorCode: null,
        finished: true,
        uncertain: false,
        lastOutcome: "ok",
      },
    }),
  ).toBe(
    "Set queue wait alert to 10 min on pool pool-a, started by GitHub user 100.",
  );
});

test("Analytics OverviewStatusHeader and Jobs DrilldownKpis render live queue depth and oldest wait scoped by pool", () => {
  const liveQueue = summarizeLiveQueue([samplePoolSummary], "pool-a");
  expect(liveQueue).toEqual({
    queueDepth: 2,
    oldestWaitSeconds: 420,
    waitThresholdExceeded: true,
  });
  const overviewHtml = renderToStaticMarkup(
    <OverviewStatusHeader
      summary={undefined}
      canSeeCost={false}
      compare={false}
      liveQueue={liveQueue}
    />,
  );
  expect(overviewHtml).toContain("Jobs waiting");
  expect(overviewHtml).toContain(">2<");
  expect(overviewHtml).toContain("Oldest wait 7 min");
  expect(overviewHtml).toContain("Over threshold");
  expect(overviewHtml).toContain('href="#/jobs"');
  expect(overviewHtml.toLowerCase()).not.toContain("ceiling");

  if (!liveQueue) throw new Error("Missing pool queue summary");
  const jobsTab = (
    oldestWaitSeconds: number | null,
    queueDepth = liveQueue.queueDepth,
  ) =>
    renderToStaticMarkup(
      <DrilldownKpis
        tab="jobs"
        summary={undefined}
        reports={{}}
        containers={undefined}
        canSeeCost={false}
        compare={false}
        liveQueue={{ ...liveQueue, queueDepth, oldestWaitSeconds }}
      />,
    );
  const jobsTabHtml = jobsTab(420);
  expect(jobsTabHtml).toContain("2 jobs · max 7 min");
  expect(jobsTab(463)).toContain("2 jobs · max 7 min 43 s");
  expect(jobsTab(4020, 1)).toContain("1 job · max 1 h 7 min");
  expect(jobsTab(null)).toContain("2 waiting now");
  expect(jobsTabHtml).toContain("Over threshold");
  expect(jobsTabHtml.toLowerCase()).not.toContain("ceiling");
});

test("readReorderResponse reads the response body once and maps known server error codes to plain language", async () => {
  // Error response with code but no message maps to plain language (without double-reading body).
  const notFound = await readReorderResponse(
    Response.json({ error: "job-not-found" }, { status: 404 }),
  );
  expect(notFound).toEqual({
    kind: "error",
    message:
      "The change couldn't be saved. That job could not be found. It may have already finished.",
    canceled: false,
  });

  // Partial cancel-and-requeue failure without message surfaces plain message and canceled flag.
  const partialFailure = await readReorderResponse(
    Response.json(
      { error: "reorder-requeue-failed", canceled: true },
      { status: 502 },
    ),
  );
  expect(partialFailure).toEqual({
    kind: "error",
    message:
      "The change couldn't be saved. The job was canceled, but Buildkite couldn't put it back in the queue.",
    canceled: true,
  });

  // 409 requiring cancel-and-requeue fallback returns confirmation details in a single read.
  const fallback = await readReorderResponse(
    Response.json(
      {
        requiresFallback: true,
        message: "Needs requeue",
        oldPosition: 3,
        newPosition: 1,
      },
      { status: 409 },
    ),
  );
  expect(fallback).toEqual({
    kind: "requires-fallback",
    message: "Needs requeue",
    oldPosition: 3,
    newPosition: 1,
  });

  // Non-fallback 409 still formats conflict cleanly in a single read.
  const conflict = await readReorderResponse(
    Response.json({ error: "conflict-revision" }, { status: 409 }),
  );
  expect(conflict).toEqual({
    kind: "error",
    message: "Someone else changed these settings. They have been reloaded.",
    canceled: false,
  });

  // 200 success preserves position and fallbackUsed in a single read.
  const ok = await readReorderResponse(
    Response.json({ oldPosition: 3, newPosition: 1, fallbackUsed: true }),
  );
  expect(ok).toEqual({
    kind: "ok",
    oldPosition: 3,
    newPosition: 1,
    fallbackUsed: true,
  });
});

test("pool detail matches live Jobs, Fleet counts and filters, including paused runners finishing work", async () => {
  const agents = ["busy", "idle", "paused", "offline"].map((name, i) => ({
    name,
    id: name,
    podId: name,
    region: "DE",
    managed: true,
    job: null,
    activity: i === 0 ? ("busy" as const) : ("idle" as const),
    paused: i === 0 || i === 2,
    connection: i === 3 ? ("offline" as const) : ("connected" as const),
  }));
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 100, pools: ["pool-a"] }),
    readTargetLimit: async () => null,
    readPools: async () => [
      {
        id: "pool-a",
        name: "Linux",
        revision: 1,
        queue: "ci-linux",
        region: "DE",
        lastObservedAt: null,
        inFlight: 5,
        queueAgents: agents,
        current: {
          agentsReadable: true,
          runners: [
            ...agents.slice(0, 3).map((agent) => ({
              id: agent.id,
              name: agent.name,
              state: "ready" as const,
              release: "",
              digest: null,
              pods: [
                {
                  id: agent.id,
                  region: "DE",
                  firstSeenAt: null,
                  status: "running",
                  agent,
                  containers: [],
                  cpuCores: null,
                  cpuLimitCores: null,
                  ramBytes: null,
                  ramLimitBytes: null,
                  ephemeralBytes: null,
                  ephemeralLimitBytes: null,
                  egressBytesPerSecond: null,
                },
              ],
            })),
            {
              id: "start",
              name: "start",
              state: "creating",
              release: "",
              digest: null,
              pods: [],
            },
            {
              id: "stop",
              name: "stop",
              state: "deleting",
              release: "",
              digest: null,
              pods: [],
            },
          ],
        },
      },
    ],
  });
  const pool = (
    (await (
      await route(new Request("https://example.invalid/v1/fleet"))
    ).json()) as FleetResponse
  ).pools[0]!;
  const jobs = {
    ...sampleJobsResponse,
    waiting: [
      ...sampleJobsResponse.waiting,
      { ...sampleJobsResponse.waiting[0]!, poolId: "other" },
    ],
  };
  const key = ["pool-overview", poolOverviewPath(pool.id, "7d")];
  queries.setQueryData(key, {
    current: [],
    events: [],
    queueWaitP50Seconds: 0,
    queueWaitP95Seconds: 65,
  });
  try {
    const html = renderToStaticMarkup(
      <PoolOverview pool={pool} jobs={jobs} period="7d" />,
    );
    const directory = renderToStaticMarkup(
      <PoolDirectory
        pools={[
          pool,
          { ...pool, id: "draining", power: { off: true, remaining: 2 } },
          { ...pool, id: "shared", routingBackend: "shared" },
          { ...pool, id: "github", routingBackend: "github" },
        ]}
        queueReadable={false}
        queueSummaries={
          new Map([
            [pool.id, { ...samplePoolSummary, queueDepth: 37 }],
            ["shared", { ...samplePoolSummary, sharedQueueIncomplete: true }],
            [
              "github",
              {
                ...samplePoolSummary,
                queueDepth: 11,
                waitThresholdExceeded: false,
              },
            ],
          ])
        }
      />,
    );
    expect(directory).toContain("1 busy of 3 connected");
    expect(directory).toContain(">Shutting down<");
    expect(directory).toContain(">Busy<");
    expect(directory.match(/Buildkite disconnected/g)).toHaveLength(1);
    expect(directory).toContain(">≥2</td>");
    expect(directory).toMatch(/>11<span[^>]*>oldest 7 min</);
    expect(directory).not.toContain(">37<");

    const counts = {
      connected: 3,
      busy: 1,
      idle: 1,
      paused: 2,
      starting: 1,
      draining: 1,
    };
    for (const state of Object.keys(counts) as PoolState[]) {
      expect(
        containerRows([pool]).filter((row) =>
          matchesQuickStatus(row, `pool-${state}`),
        ),
      ).toHaveLength(counts[state]);
    }
    const unavailable = {
      ...pool,
      runners: null,
      lastKnownRunners: pool.runners ?? [],
      lastObservedAt: Date.now(),
    };
    // Queue registrations can outlive the latest managed-runner snapshot.
    const actions = {
      deleting: new Set<string>(),
      power: {
        changes: new Map(),
        gates: undefined,
        allowed: () => false,
        change: () => {},
      },
    };
    const queueOnly = {
      ...unavailable,
      counts: null,
      queueAgents: [
        ...pool.queueAgents!,
        { ...pool.queueAgents![1]!, id: "external", managed: false },
      ],
    };
    const queueHtml = renderToStaticMarkup(
      <PoolsPanel pool={queueOnly} status="" actions={actions} />,
    );
    expect(queueHtml).toContain("Couldn’t check runners");
    expect(queueHtml).not.toContain("1 / 4");
    const partial = {
      ...queueOnly,
      queueAgents: queueOnly.queueAgents.map((agent) =>
        agent.id === "external"
          ? { ...agent, activity: "unknown" as const }
          : agent,
      ),
    };
    const partialHtml = renderToStaticMarkup(
      <PoolsPanel pool={partial} status="" actions={actions} />,
    );
    expect(partialHtml).toContain("Couldn’t check runners");
    expect(partialHtml).not.toContain("1 / 4");
    const staleRows = containerRows([unavailable]);
    expect(staleRows).toHaveLength(5);
    expect(staleRows.some((row) => matchesQuickStatus(row, "pool-busy"))).toBe(
      false,
    );
    const filtered = renderToStaticMarkup(
      <RunnerTable
        pools={[unavailable]}
        rows={staleRows}
        completeCoverage={false}

        onChange={() => {}}
        state={{
          ...initialRunnerTableState,
          filter: {
            ...initialRunnerTableState.filter,
            quickStatus: "pool-paused",
          },
        }}
      />,
    );
    expect(filtered).toContain("Matching agents without a runner row");
    expect(filtered).toContain("<strong>paused</strong>");
    expect(filtered).not.toContain("<strong>idle</strong>");
    expect(runnerSegments(pool)).toEqual({
      busy: 1,
      idle: 1,
      paused: 1,
      starting: 1,
      draining: 1,
      unknown: 0,
    });
    const starting = structuredClone(pool);
    for (const runner of starting.runners ?? []) {
      if (runner.id === "busy") runner.state = "starting";
      if (runner.id === "idle") runner.state = "creating";
    }
    expect(runnerSegments(starting)).toMatchObject({
      busy: 1,
      idle: 1,
      starting: 1,
    });
    for (const runner of starting.runners ?? []) {
      if (runner.id === "busy") runner.state = "draining";
      if (runner.id === "idle") runner.pods = [];
    }
    expect(runnerSegments(starting)).toMatchObject({
      busy: 0,
      idle: 0,
      draining: 2,
      starting: 2,
    });
    const uncertain = structuredClone(pool);
    const idle = uncertain.runners!.find((runner) => runner.id === "idle")!;
    Object.assign(idle.pods[0]!.agent!, { paused: null });
    expect(runnerSegments(uncertain)).toMatchObject({ idle: 0, unknown: 1 });
    expect(
      containerRows([uncertain]).some((row) =>
        matchesQuickStatus(row, "pool-idle"),
      ),
    ).toBe(false);
    expect(html).toContain('href="#/pools/pool-a/jobs"');
    expect(html).toContain('href="#/pools/pool-a/runners"');
    expect(html).toContain("1 busy · 1 idle");
    expect(html).toContain("Oldest 7 min");
    expect(html).toContain("Queue wait exceeds 5 min");
    expect(html).toContain('href="#/analytics/jobs?pool=pool-a&amp;period=7d"');
    expect(html).toContain("No activity recorded");
    expect(html).toContain("peak waiting jobs");
    expect(html).not.toContain("newest");
    // Finish chart initialization before the dashboard tests install a mock DOM.
    await import("./analytics-chart.tsx");
    queries.setQueryData(key, {
      current: [],
      events: Array.from({ length: 60 }, (_, index) => ({
        id: String(index),
        at: index,
      })),
      moreEvents: true,
    });
    const clipped = renderToStaticMarkup(
      <PoolOverview pool={pool} jobs={jobs} period="7d" />,
    );
    expect(clipped).toContain("newest 60 scaling events");
    expect(html).not.toMatch(/<p\b/);
    const missing = renderToStaticMarkup(
      <PoolOverview
        pool={{ ...pool, runners: null, queueAgents: null, counts: null }}
        jobs={{ ...jobs, queueReadable: false }}
        period="24h"
      />,
    );
    expect(missing).toContain("Couldn’t check runners");
    expect(missing.match(/Buildkite disconnected/g)).toHaveLength(1);
    expect(missing).toContain("Loading activity");
    expect(missing).toContain("—");
    const empty = renderToStaticMarkup(
      <PoolOverview
        pool={pool}
        jobs={{
          ...jobs,
          waiting: [],
          pools: [
            {
              ...samplePoolSummary,
              queueDepth: 0,
              oldestWaitSeconds: null,
              waitThresholdExceeded: false,
            },
          ],
        }}
        period="7d"
      />,
    );
    expect(empty).not.toContain("Oldest ");
    expect(empty).toMatch(/>Waiting<.*?data-slot="stat-value"[^>]*>0</);
    expect(empty).not.toContain("Queue wait exceeds");
    for (const period of ["1h", "24h", "7d", "30d"] as const) {
      const link = {
        section: "history",
        tab: "jobs",
        poolId: "a&b",
        period,
      } as const;
      expect(parseDashboardRoute(dashboardHref(link))).toEqual(link);
      expect(poolOverviewPath(link.poolId, period)).toBe(
        `/v1/analytics?poolOverview=1&pool=a%26b&range=${period}`,
      );
    }
  } finally {
    queries.removeQueries({ queryKey: key });
  }
});

test("Jobs shows GitHub priority, provider links and pool-specific reorder availability", () => {
  const panel = (priorityEnabled: boolean) =>
    renderToStaticMarkup(
      <JobsPanel
        session={managerSession}
        data={{
          ...sampleJobsResponse,
          waiting: [
            sampleJobsResponse.waiting[0]!,
            {
              ...sampleJobsResponse.waiting[1]!,
              source: "github",
              receiptId: 12,
              policyState: "allowed",
              priorityEnabled,
              prioritySource: "manual",
              webUrl: "https://github.com/acme/app/actions/runs/45/job/5",
              buildId: "45",
              priority: 2,
            },
          ],
        }}
      />,
    );
  const html = panel(true);
  expect(html).toContain("Allowed · Priority 2 (manual)");
  expect(html).toContain('href="#/jobs/build?source=github&amp;build=45"');
  expect(html).toContain("Actions for Package");
  expect(panel(false)).toContain("FIFO");
  const waiting = sampleJobsResponse.waiting[1];
  if (!waiting) throw new Error("Expected second waiting job");
  const job = {
    ...waiting,
    receiptId: 12,
    priorityEnabled: true,
  };
  expect(reorderAvailability(job, managerSession, true, 2)).toEqual({
    top: true,
    up: true,
    down: false,
  });
  expect(
    reorderAvailability(
      { ...job, priorityEnabled: false },
      managerSession,
      true,
      2,
    ).top,
  ).toBe(false);
  expect(
    reorderAvailability(job, { ...managerSession, role: "read-only" }, true, 2)
      .top,
  ).toBe(false);
  expect(reorderAvailability(job, managerSession, false, 2).top).toBe(false);
});

test("Buildkite positions count only neighbors on the same provider queue", () => {
  const [first, second] = sampleJobsResponse.waiting;
  if (!first || !second) throw new Error("Missing waiting jobs");
  const split = { ...second, queue: "ci-next", position: 1 };
  const html = renderToStaticMarkup(
    <JobsPanel
      session={managerSession}
      data={{ ...sampleJobsResponse, waiting: [first, split] }}
    />,
  );
  expect(html).toContain("ci-next · #1");
  const size = waitingQueueSizes([
    first,
    split,
    { ...first, providerOnly: true },
  ]);
  expect(size(first)).toBe(1);
  expect(size(split)).toBe(1);
  const shared = [
    { ...first, receiptId: 11 },
    { ...split, source: "github" as const, receiptId: 12 },
  ];
  expect(waitingQueueSizes(shared)({ ...first, receiptId: 11 })).toBe(2);
});

test("Jobs keeps provider-only shared work visible without offering local reorder", () => {
  const html = renderToStaticMarkup(
    <JobsPanel
      session={managerSession}
      data={{
        ...sampleJobsResponse,
        waiting: [
          sampleJobsResponse.waiting[0]!,
          {
            ...sampleJobsResponse.waiting[1]!,
            source: "buildkite",
            providerOnly: true,
            waitingReason: "Waiting in Buildkite",
          },
        ],
      }}
    />,
  );
  expect(html).toContain("Waiting in Buildkite");
  expect(html).toContain("Actions for Package");
  const waiting = sampleJobsResponse.waiting[1];
  if (!waiting) throw new Error("Expected second waiting job");
  expect(
    reorderAvailability(
      { ...waiting, providerOnly: true },
      managerSession,
      true,
      3,
    ),
  ).toEqual({ top: false, up: false, down: false });
});

test("shared pool overview uses the selected Jobs rows and keeps GitHub evidence during a Buildkite outage", () => {
  const pool: Pool = {
    id: "pool-a",
    revision: 1,
    name: "Mixed",
    queue: "ci-linux",
    routingBackend: "shared",
    region: "DE",
    status: "observed",
    desired: 0,
    inFlight: 0,
    observed: 0,
    lastObservedAt: null,
    podCeiling: defaultPodResourceCeiling,
    agentsReadable: true,
    queueAgents: [],
    runners: [],
  };
  const running = {
    ...sampleRunning,
    source: "github" as const,
    id: "12",
    buildId: "34",
    label: "Actions",
    webUrl: "https://github.com/acme/app/actions/runs/34/job/12",
  };
  const summary = {
    ...samplePoolSummary,
    currentJobs: [running],
    awaitingApproval: 5,
  };
  const jobs: JobsResponse = {
    ...sampleJobsResponse,
    pools: [summary],
    running: [running],
    waiting: [
      {
        ...sampleJobsResponse.waiting[0]!,
        source: "github",
        policyState: "approved",
        agentQueryRules: ["linux", "x64"],
      },
      { ...sampleJobsResponse.waiting[1]!, source: "buildkite", receiptId: 12 },
      { ...sampleJobsResponse.waiting[0]!, source: "github", poolId: "other" },
    ],
  };
  const panel = renderToStaticMarkup(
    <JobsPanel data={jobs} session={managerSession} selectedPoolId={pool.id} />,
  );
  for (const label of [
    "Buildkite ·",
    "GitHub ·",
    "Labels: linux, x64",
    "Tags: queue=ci-linux",
    "Approved",
    "5 awaiting approval",
    "Open GitHub",
    running.webUrl,
  ])
    expect(panel).toContain(label);
  const buildkite = panel
    .split("</tr>")
    .find((row) => row.includes("Tags: queue=ci-linux"));
  expect(buildkite).toContain("Buildkite ·");
  expect(buildkite).not.toMatch(/Allowed|Approved/);
  expect(panel).not.toContain("Cancel running job Actions");
  const view = renderToStaticMarkup(
    <PoolOverview pool={pool} jobs={jobs} period="1h" />,
  );
  expect(view).toContain("Buildkite 0 · GitHub 1");
  expect(view).toContain("Buildkite 1 · GitHub 1");
  expect(view).toContain("5 awaiting approval");
  expect(view).toContain('href="#/jobs/approvals?pool=pool-a"');
  const offline = {
    ...jobs,
    queueReadable: false,
    waiting: [jobs.waiting[0]!],
    pools: [{ ...summary, queueDepth: 1 }],
  };
  const missing = renderToStaticMarkup(
    <PoolOverview pool={pool} jobs={offline} period="1h" />,
  );
  expect(missing.match(/Buildkite disconnected/g)).toHaveLength(1);
  expect(missing).toContain("GitHub 1");
  expect(missing).toContain("5 awaiting approval");
  const github = renderToStaticMarkup(
    <PoolOverview
      pool={{ ...pool, routingBackend: "github" }}
      jobs={offline}
      period="1h"
    />,
  );
  expect(github).toMatch(/>Waiting<.*?data-slot="stat-value"[^>]*>1</);
  expect(github).not.toContain("Buildkite unavailable");
  const unavailable = renderToStaticMarkup(
    <PoolOverview pool={pool} period="1h" />,
  );
  expect(unavailable).not.toContain("awaiting approval");
});

test("Fleet and pools distinguish supervisor check-in, active work, drain and an unconfirmed registration", async () => {
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () => [
      {
        id: "actions",
        name: "Actions",
        queue: "actions",
        routingBackend: "github",
        region: "DE",
        inFlight: 5,
        lastObservedAt: null,
        queueAgents: [],
        current: {
          agentsReadable: true,
          runners: ["idle", "busy", "drain", "unknown", "reserved"].map(
            (id) => ({
              id,
              name: id,
              state:
                id === "drain" ? ("draining" as const) : ("ready" as const),
              release: "",
              digest: null,
              pods: [
                {
                  id,
                  region: "DE",
                  firstSeenAt: null,
                  status: "running",
                  containers: [
                    { id, name: id, ready: true, restarts: 0, exitCode: null },
                  ],
                  agent:
                    id === "unknown"
                      ? ("unknown" as const)
                      : {
                          id,
                          name: id,
                          connection: "connected" as const,
                          paused: false,
                          job: null,
                          supervisor:
                            id === "idle"
                              ? ("checked-in" as const)
                              : id === "reserved"
                                ? ("reserved" as const)
                                : ("running" as const),
                          activity:
                            id === "idle"
                              ? ("idle" as const)
                              : ("busy" as const),
                        },
                  cpuCores: null,
                  cpuLimitCores: null,
                  ramBytes: null,
                  ramLimitBytes: null,
                  ephemeralBytes: null,
                  ephemeralLimitBytes: null,
                  egressBytesPerSecond: null,
                },
              ],
            }),
          ),
        },
      },
    ],
  });
  const { pools } = (await (
    await route(new Request("https://example.invalid/v1/fleet"))
  ).json()) as FleetResponse;
  const html = renderToStaticMarkup(
    <RunnerTable
      rows={containerRows(pools)}
      pools={pools}
      completeCoverage
      state={initialRunnerTableState}
      onChange={() => {}}
    />,
  );
  expect(html).toContain('title="GitHub"');
  for (const state of [
    "Checked in",
    "Reserved",
    "Running job",
    "Draining",
    "Waiting for check-in",
  ])
    expect(html).toContain(">" + state + "<");
  expect(html).not.toContain("Connecting to Buildkite");
  const directory = renderToStaticMarkup(
    <PoolDirectory pools={[{ ...pools[0]!, routingBackend: "shared" }]} />,
  );
  expect(directory).toContain(">Shared<");
});

test("unrouted GitHub jobs are available only to installation admins in the all-pools view", () => {
  const queryKey = ["manager-panel", "/v1/jobs"];
  queries.setQueryData(queryKey, sampleJobsResponse);
  let html = "";
  const jobs = createJobs({ hidden: true } as HTMLElement, {
    createContainerRoot: () => ({
      render(node) {
        html = renderToStaticMarkup(node);
      },
    }),
  });
  try {
    const admin = {
      ...managerSession,
      ...sampleJobsResponse.access,
      role: "admin" as const,
    };
    jobs.setSession({ ...admin, pools: ["pool-a"] });
    jobs.setVisible(true);
    expect(html).not.toContain("Unrouted GitHub jobs");
    jobs.setSession(admin);
    expect(html).toContain("Unrouted GitHub jobs");
    expect(html).not.toContain("jobs-tab-approvals");
    expect(html).not.toContain("Include GitHub-hosted jobs");
    jobs.setRoute({ section: "jobs", poolId: "pool-a" });
    expect(html).not.toContain("Unrouted GitHub jobs");
  } finally {
    jobs.hide();
    queries.removeQueries({ queryKey });
  }
});

test("Jobs routes keep pool filters and isolate failures, approvals and history", async () => {
  const original = globalThis.fetch;
  const queryKey = ["manager-panel", "/v1/jobs"];
  const data = {
    ...sampleJobsResponse,
    githubPolicy: true,
    queueReadable: false,
    pools: [{ ...samplePoolSummary, awaitingApproval: 0 }],
  };
  queries.setQueryData(queryKey, data);
  let html = "";
  const jobs = createJobs({ hidden: true } as HTMLElement, {
    createContainerRoot: () => ({
      render(node) {
        html = renderToStaticMarkup(node);
      },
    }),
  });
  try {
    jobs.setSession({ ...managerSession, ...data.access });
    jobs.setVisible(true);
    expect(html).toContain("jobs-tab-approvals");
    expect(html).not.toContain("Check the manager token");
    queries.setQueryData(queryKey, { ...data, pools: [] });
    expect(html).not.toContain("Check the manager token");
    queries.setQueryData(queryKey, data);
    const failed = parseDashboardRoute("#/jobs/failed?pool=pool-a");
    if (failed.section !== "jobs") throw new Error("Expected Jobs route");
    const url = "https://github.com/example/app/actions/runs/41/job/71";
    const historyQuery =
      "source=github&state=unsuccessful&pool=pool-a&from=2023-11-08";
    const historyKey = ["job-history", historyQuery, 100, "*"];
    queries.setQueryData(historyKey, {
      access: data.access,
      jobs: [
        {
          ...data.recentFailed[0],
          source: "github",
          id: "github-71",
          buildId: "41",
          label: "Actions test",
          outcome: "failed",
          conclusion: "failure",
          failedStep: "Run tests",
          webUrl: url,
          exitStatus: null,
          startedAt: 1,
        },
      ],
    });
    jobs.setRoute(failed);
    expect(html).toContain("Step “Run tests” failed");
    expect(html).toContain('href="#/jobs/build?source=github&amp;build=41"');
    expect(html).toContain('href="' + url + '"');
    expect(html).toContain("Open GitHub");
    expect(html).not.toContain("Actions for Actions test");
    expect(html).toContain("Failure reason");
    expect(html).toContain("Integration");
    expect(html).not.toContain("Running job");
    for (const href of [
      "#/jobs?pool=pool-a",
      "#/jobs/history?pool=pool-a",
      "#/jobs/failed?pool=pool-a",
      "#/jobs/approvals?pool=pool-a",
    ]) {
      expect(html).toContain('href="' + href + '"');
      expect(dashboardHref(parseDashboardRoute(href))).toBe(href);
    }
    // Changing today's backend does not erase a pool's earlier Actions jobs.
    queries.setQueryData(queryKey, sampleJobsResponse);
    expect(html).toContain("Actions test");
    queries.setQueryData(queryKey, data);
    const refreshHistory = async (response: Response) => {
      globalThis.fetch = (async () => response) as unknown as typeof fetch;
      await queries.refetchQueries({ queryKey: historyKey });
      jobs.setSession({ ...managerSession, ...data.access });
    };
    const previous = queries.getQueryData(historyKey);
    await refreshHistory(new Response(null, { status: 503 }));
    jobs.setRoute({ section: "jobs", view: "failed", poolId: "pool-b" });
    expect(html).not.toContain("Actions test");
    jobs.setRoute(failed);
    expect(html).toContain(
      "Couldn’t refresh GitHub failures. Showing the last update.",
    );
    expect(html).toContain("Actions test");
    await refreshHistory(new Response(null, { status: 401 }));
    expect(html).not.toContain("Actions test");
    expect(html).toContain("Job history access changed");
    await refreshHistory(new Response(null, { status: 503 }));
    expect(html).not.toContain("Actions test");
    await refreshHistory(Response.json(previous));
    expect(html).toContain("Actions test");
    await refreshHistory(
      Response.json({
        access: { ...data.access, pools: ["pool-b"] },
        jobs: [],
      }),
    );
    expect(html).not.toContain("Actions test");
    jobs.setRoute({ section: "jobs", historyQuery });
    expect(html).toContain("Job history access changed");
    expect(html).toContain("Retry");
    jobs.setRoute({ section: "jobs", view: "approvals", poolId: "pool-a" });
    expect(html).toContain("Loading approvals");
    expect(html).not.toContain("Integration");
    jobs.setRoute({ section: "jobs", historyQuery: "pool=pool-a" });
    expect(html).toContain("History filters");
    expect(html).not.toContain("jobs-search");
    jobs.setRoute({
      section: "jobs",
      build: { source: "github", id: "run+1" },
    });
    expect(html).toContain("Build detail");
    expect(html).toContain("Timeline");
    expect(html).toContain("#/jobs/history?build=run%2B1&amp;source=github");
  } finally {
    globalThis.fetch = original;
    jobs.hide();
    queries.clear();
  }
});

test("a failed Jobs refresh shows one cause, preserves known jobs and withholds failed snapshots from other views", async () => {
  const queryKey = ["manager-panel", "/v1/jobs"];
  const original = globalThis.fetch;
  const session = {
    ...managerSession,
    ...sampleJobsResponse.access,
    role: "admin" as const,
  };
  let html = "";
  const updates: (JobsResponse | undefined)[] = [];
  const jobs = createJobs({ hidden: true } as HTMLElement, {
    createContainerRoot: () => ({
      render(node) {
        html = renderToStaticMarkup(node);
      },
    }),
    onData: (data) => updates.push(data),
  });
  try {
    globalThis.fetch = (async () =>
      Response.json(
        {
          message:
            "Couldn't read Buildkite jobs: the manager's API token doesn't have GraphQL access.",
        },
        { status: 503 },
      )) as unknown as typeof fetch;
    jobs.setSession(session);
    jobs.setRoute({ section: "jobs", view: "failed", poolId: "pool-a" });
    jobs.setVisible(true);
    await queries.refetchQueries({ queryKey });
    expect(html).toContain("Enable GraphQL");
    expect(html).toContain("Loading recent GitHub failures");
    expect(html).toContain(
      "#/jobs/history?source=github&amp;state=unsuccessful&amp;pool=pool-a",
    );
    jobs.setRoute({ section: "jobs" });
    queries.setQueryData(queryKey, sampleJobsResponse);
    expect(updates.at(-1)).toEqual(sampleJobsResponse);
    await queries.refetchQueries({ queryKey });
    expect(html.match(/Enable GraphQL/g)).toHaveLength(1);
    expect(html).toContain("#/settings/api-usage");
    expect(html).toContain("Unit tests");
    expect(updates.at(-1)).toBeUndefined();
    queries.setQueryData(queryKey, {
      ...sampleJobsResponse,
      access: { ...sampleJobsResponse.access, pools: ["pool-a"] },
    });
    expect(html).not.toContain("Unit tests");
    expect(updates.at(-1)).toBeUndefined();
    queries.setQueryData(queryKey, sampleJobsResponse);
    expect(updates.at(-1)).toEqual(sampleJobsResponse);
    expect(html).not.toContain("Enable GraphQL");
  } finally {
    jobs.hide();
    queries.clear();
    globalThis.fetch = original;
  }
});

test("queue controls explain intake and why Start runner is disabled, and Search fits its placeholder", () => {
  const html = (pool: PoolQueueSummaryView, session = managerSession) =>
    renderToStaticMarkup(
      <JobsPanel
        data={{ ...sampleJobsResponse, pools: [pool] }}
        session={session}
        selectedPoolId="pool-a"
      />,
    );
  const live = html(samplePoolSummary);
  expect(live).toMatch(
    /data-hint="Pausing lets running jobs finish\. Buildkite holds last up to seven days\. Agents may take jobs between holds."[^>]*><button[^>]*aria-label="Pause intake for Linux CI"/,
  );
  expect(live).toContain('data-hint="Start a runner now in Linux CI"');
  // Search is wide enough for "Job, pipeline or repository".
  expect(live).toMatch(
    /<div data-slot="form-field" class="[^"]*w-72[^"]*"><div[^>]*><label[^>]*for="jobs-search"/,
  );

  const resuming = html({ ...samplePoolSummary, intakeResumePending: true });
  expect(resuming).toContain("Intake resume pending");
  expect(resuming).toContain("Pause intake for Linux CI");
  expect(live).not.toContain("Intake resume pending");
  const unconfirmed = html({
    ...samplePoolSummary,
    intakePauseRequested: true,
    buildkiteHoldUntil: null,
  });
  expect(unconfirmed).toContain("Buildkite holds are unconfirmed");
  expect(unconfirmed).toContain("Resume intake for Linux CI");
  const paused = html({
    ...samplePoolSummary,
    intakePaused: true,
    buildkiteHoldUntil: 1_700_000_000_000,
  });
  expect(paused).toContain("earliest Buildkite hold expires");
  expect(paused).toContain(
    'data-hint="Resuming lets runners take queued jobs again."',
  );

  // A disabled Start runner keeps a hover tip and a description with the reason.
  const full = html({ ...samplePoolSummary, canStartRunner: false });
  expect(full).toMatch(
    /<span data-slot="tooltip-hint" data-hint="Pool is already at its maximum runners or turned off" class="[^"]*" data-state="closed"><button[^>]*disabled="" aria-describedby="[^"]+">Start runner<\/button>/,
  );
  const viewer = html(samplePoolSummary, {
    ...managerSession,
    role: "read-only",
    capabilities: { pool: ["view-status"], installation: [] },
  });
  expect(viewer).toMatch(
    /data-hint="Manager access required to start a runner"[^>]*><button[^>]*disabled=""/,
  );
  expect(viewer).toMatch(
    /data-hint="Manager access required to change intake\. Pausing[^"]*"[^>]*><button[^>]*disabled=""/,
  );
});

test("Approvals explains itself and picks only GitHub pools", () => {
  const queryKey = ["manager-panel", "/v1/jobs"];
  const data = {
    ...sampleJobsResponse,
    githubPolicy: true,
    pools: [
      { ...samplePoolSummary, awaitingApproval: 1 },
      {
        ...samplePoolSummary,
        poolId: "pool-bk",
        poolName: "Buildkite only",
      },
    ],
  };
  queries.setQueryData(queryKey, data);
  let html = "";
  const jobs = createJobs({ hidden: true } as HTMLElement, {
    createContainerRoot: () => ({
      render(node) {
        html = renderToStaticMarkup(node);
      },
    }),
  });
  try {
    jobs.setSession({ ...managerSession, ...data.access });
    jobs.setVisible(true);
    jobs.setRoute({ section: "jobs", view: "approvals" });
    expect(html).toContain(
      'aria-label="GitHub jobs from forks or unverified contributors wait here until a manager approves or rejects them."',
    );
    const picker = html.slice(
      html.indexOf('id="jobs-filter"'),
      html.indexOf("</select>", html.indexOf('id="jobs-filter"')),
    );
    expect(picker).toContain(">All pools<");
    expect(picker).toContain(">Linux CI<");
    expect(picker).not.toContain("Buildkite only");
  } finally {
    jobs.hide();
    queries.clear();
  }
});

test("one failed Jobs poll keeps known jobs without a warning; a second names the cause and the last good poll", async () => {
  const queryKey = ["manager-panel", "/v1/jobs"];
  const original = globalThis.fetch;
  let html = "";
  const updates: [JobsResponse | undefined, string | undefined][] = [];
  const jobs = createJobs({ hidden: true } as HTMLElement, {
    createContainerRoot: () => ({
      render(node) {
        html = renderToStaticMarkup(node);
      },
    }),
    onData: (data, error) => updates.push([data, error]),
  });
  try {
    queries.setQueryData(queryKey, sampleJobsResponse);
    globalThis.fetch = (async () =>
      Response.json(
        {
          message:
            "Couldn't read Buildkite jobs: Buildkite was temporarily unavailable (HTTP 502). MagicKites will try again.",
        },
        { status: 503 },
      )) as unknown as typeof fetch;
    jobs.setSession({ ...managerSession, ...sampleJobsResponse.access });
    jobs.setVisible(true);
    await queries.refetchQueries({ queryKey });
    expect(html).toContain("Unit tests");
    expect(html).not.toContain('data-slot="empty-state"');
    expect(updates.at(-1)).toEqual([sampleJobsResponse, undefined]);

    await queries.refetchQueries({ queryKey });
    expect(
      html.match(/Buildkite returned HTTP 502\. Retrying\./g),
    ).toHaveLength(1);
    expect(html).toContain("Last successful update ");
    expect(updates.at(-1)?.[0]).toBeUndefined();

    // A network error is named as such.
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    await queries.refetchQueries({ queryKey });
    expect(html).toContain("Network error while loading jobs.");

    // Recovery clears the warning and the failure count.
    queries.setQueryData(queryKey, sampleJobsResponse);
    expect(html).not.toContain("Last successful update");
    expect(updates.at(-1)).toEqual([sampleJobsResponse, undefined]);
  } finally {
    jobs.hide();
    queries.clear();
    globalThis.fetch = original;
  }
});

function failWith(message: string) {
  globalThis.fetch = (async () =>
    Response.json({ message }, { status: 503 })) as unknown as typeof fetch;
}

test("a Jobs failure names an HTTP status only for Buildkite error statuses", async () => {
  const queryKey = ["manager-panel", "/v1/jobs"];
  const original = globalThis.fetch;
  let html = "";
  const jobs = createJobs({ hidden: true } as HTMLElement, {
    createContainerRoot: () => ({
      render(node) {
        html = renderToStaticMarkup(node);
      },
    }),
  });
  try {
    // No known jobs yet, so each failure shows at once.
    failWith(
      "Couldn't read Buildkite jobs: Buildkite returned a response MagicKites couldn't read (HTTP 200). MagicKites will try again.",
    );
    jobs.setSession({ ...managerSession, ...sampleJobsResponse.access });
    jobs.setVisible(true);
    await queries.refetchQueries({ queryKey });
    expect(html).toContain(
      "Buildkite returned jobs MagicKites couldn&#x27;t read. Retrying.",
    );
    expect(html).not.toContain("HTTP 200");
    expect(html).toContain("No successful update yet.");

    failWith(
      "Couldn't read Buildkite jobs: Buildkite returned a response MagicKites couldn't read (HTTP 422). MagicKites will try again.",
    );
    await queries.refetchQueries({ queryKey });
    expect(html).toContain("Buildkite returned HTTP 422. Retrying.");

    failWith(
      "Couldn't read Buildkite jobs: Buildkite was temporarily unavailable (HTTP 503). MagicKites will try again.",
    );
    await queries.refetchQueries({ queryKey });
    expect(html).toContain("Buildkite returned HTTP 503. Retrying.");
  } finally {
    jobs.hide();
    queries.clear();
    globalThis.fetch = original;
  }
});

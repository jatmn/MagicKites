import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultPodResourceCeiling } from "../../packages/control/store/runner-resources.ts";
import { describeActivity, safeAlertLink } from "./activity-model.ts";
import { dashboardHref, parseDashboardRoute } from "./dashboard-navigation.ts";
import { PoolDirectory } from "./dashboard-pages.tsx";
import {
  containerRows,
  matchesQuickStatus,
  type ContainerRow,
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
  WaitingJobView,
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
import {
  readFleet,
  snapshotContainer,
  snapshotPod,
  snapshotPool,
  snapshotRunner,
} from "./tests/fleet-snapshots.ts";
import { hides, shows } from "./tests/markup.ts";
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

/** What every sample job shares: build 42 of App CI, queued in pool-a. */
const sampleJob = {
  buildId: "00000000-0000-4000-8000-000000000901",
  buildNumber: 42,
  pipelineSlug: "app",
  pipelineName: "App CI",
  repository: "acme/app",
  poolId: "pool-a",
  poolName: "Linux CI",
  queue: "ci-linux",
};
const jobId = (job: number) => `00000000-0000-4000-8000-000000000${job}`;
const jobUrl = (build: number, job: number) =>
  `https://buildkite.com/acme/app/builds/${build}#${jobId(job)}`;

const sampleRunning: RunningJobView = {
  ...sampleJob,
  id: jobId(101),
  graphqlId: "Job---run1",
  label: "Unit tests",
  webUrl: jobUrl(42, 101),
  runnerId: "runner-1",
  runnerName: "ci-01",
  agentId: jobId(201),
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

const firstWaiting: WaitingJobView = {
  ...sampleJob,
  id: jobId(102),
  graphqlId: "Job---w1",
  label: "Lint",
  webUrl: jobUrl(42, 102),
  agentQueryRules: ["queue=ci-linux"],
  priority: 10,
  position: 1,
  queuedAt: 1_700_000_000_000,
  waitSeconds: 420,
  waitingReason: "Starting a runner",
};
const secondWaiting: WaitingJobView = {
  ...firstWaiting,
  id: jobId(103),
  graphqlId: "Job---w2",
  buildId: jobId(902),
  buildNumber: 43,
  label: "Package",
  webUrl: jobUrl(43, 103),
  priority: 0,
  position: 2,
  queuedAt: 1_700_000_120_000,
  waitSeconds: 300,
  waitingReason: "Pool at its maximum runners",
};

const failedJob: JobsResponse["recentFailed"][number] = {
  ...sampleJob,
  id: jobId(104),
  buildId: jobId(900),
  buildNumber: 41,
  label: "Integration",
  state: "failed",
  webUrl: jobUrl(41, 104),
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
};
const canceledJob: typeof failedJob = {
  ...failedJob,
  id: jobId(105),
  label: "E2E",
  state: "canceled",
  webUrl: jobUrl(41, 105),
  finishedAt: 1_699_999_920_000,
  exitStatus: null,
  failureReason: "Canceled",
};

const sampleJobsResponse: JobsResponse = {
  access: { githubUserId: 100, pools: "*" },
  running: [sampleRunning],
  waiting: [firstWaiting, secondWaiting],
  recentFailed: [failedJob, canceledJob],
  pools: [samplePoolSummary],
  writesEnabled: true,
  missingRetirementChecks: [],
  generatedAt: 1_700_000_420_000,
};

const renderJobs = (
  data: Partial<JobsResponse> = {},
  props: Partial<Parameters<typeof JobsPanel>[0]> = {},
) =>
  renderToStaticMarkup(
    <JobsPanel
      data={{ ...sampleJobsResponse, ...data }}
      session={managerSession}
      {...props}
    />,
  );

const jobsKey = ["manager-panel", "/v1/jobs"];

/** The Jobs page with the last markup it drew, visible until the test disposes it. */
function mountJobs(options: Partial<Parameters<typeof createJobs>[1]> = {}) {
  const originalFetch = globalThis.fetch;
  const page = { html: "", draws: 0 };
  const jobs = createJobs({ hidden: true } as HTMLElement, {
    createContainerRoot: () => ({
      render(node) {
        page.draws++;
        page.html = renderToStaticMarkup(node);
      },
    }),
    ...options,
  });
  return Object.assign(page, {
    jobs,
    refetch: () => queries.refetchQueries({ queryKey: jobsKey }),
    [Symbol.dispose]() {
      jobs.hide();
      queries.clear();
      globalThis.fetch = originalFetch;
    },
  });
}

const jobsSession = { ...managerSession, ...sampleJobsResponse.access };

/** Answer every request with this response until the mounted page is disposed. */
function respondWith(respond: () => Response) {
  globalThis.fetch = (async () => respond()) as unknown as typeof fetch;
}
const failWith = (message: string) =>
  respondWith(() => Response.json({ message }, { status: 503 }));

test("live jobs combine running, starting and waiting in a single table with selected pool controls", () => {
  const html = renderJobs({}, { selectedPoolId: "pool-a" });
  expect(html.match(/<table\b/g)).toHaveLength(1);
  expect(html.match(/<th\b/g)).toHaveLength(7);
  expect(html.match(/data-slot="stat-card"/g)).toHaveLength(3);
  expect(html).toContain(
    'href="#/jobs/build?source=buildkite&amp;build=' +
      sampleRunning.buildId +
      '"',
  );
  shows(html, "Running", "Starting", "Waiting", "Unit tests", "App CI");
  shows(html, "acme/app", "ci-01", "Oldest wait", "7 min", "Starting a runner");
  shows(html, "Pool at its maximum runners", "Actions for Unit tests");
  shows(html, "Actions for Lint", "Start runner", "Pause intake");
  shows(html, "Oldest wait alert threshold for Linux CI", "Queue or runner");
  shows(html, 'data-slot="details-sheet-trigger"');
  // Each sheet trigger's accessible name starts with its visible text (WCAG 2.5.3).
  const triggers = [
    ...html.matchAll(
      /<button(?=[^>]*data-slot="details-sheet-trigger")[^>]*aria-label="([^"]*)"[^>]*>([^<]*)</g,
    ),
  ];
  expect(triggers.length).toBeGreaterThan(1);
  for (const [, name = "", visible = ""] of triggers)
    expect(name.startsWith(visible)).toBe(true);
  hides(html, 'data-slot="technical-details"', "Pool queues", "Integration");
  hides(html, "icon-button");
  const scoped = renderJobs({}, { fixedPool: true, selectedPoolId: "empty" });
  hides(scoped, "All pools", "Unit tests");
});

const renderFailed = (failed: Partial<typeof failedJob>) =>
  renderJobs(
    { recentFailed: [{ ...failedJob, ...failed }, canceledJob] },
    { view: "failed" },
  );

test("failed jobs note only a missing finish time, since each reason says which details are missing", () => {
  const reported = renderFailed({ failureReason: null });
  expect(reported).not.toContain("Buildkite didn’t report");
  const unfinished = renderFailed({ finishedAt: null });
  shows(unfinished, "Buildkite didn’t report when some jobs finished.");
});

test("failed jobs keep visible build scope and count in both priority choices", () => {
  const html = renderJobs({}, { view: "failed" });
  shows(html, "Integration", "E2E", "Failure reason", "Finished");
  shows(html, "Exited with status 137", "Actions for Integration");
  // Each reason opens the row's failure details in the shared sheet.
  expect(html).toContain(
    'aria-label="Exited with status 137 (killed, often out of memory), failure details for Integration"',
  );
  shows(html, 'aria-label="Canceled in Buildkite, failure details for E2E"');
  hides(html, 'data-slot="technical-details"');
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
  expect(renderJobs({}, { view: "failed" })).toContain(
    'href="#/pools/pool-a">Linux CI</a>',
  );
  setDeletedPools(["pool-a"]);
  try {
    const html = renderJobs({}, { view: "failed" });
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
  shows(linkHtml, 'aria-label="Open build"', 'title="Open build"');
  shows(linkHtml, 'rel="noopener noreferrer"', 'aria-hidden="true"');

  const dangerHtml = renderToStaticMarkup(
    <IconButton icon="cancel" label="Cancel job" tone="danger" />,
  );
  shows(dangerHtml, 'aria-label="Cancel job"', 'title="Cancel job"');
  shows(dangerHtml, "icon-button-danger");
});

const observedPool: Pool = {
  id: "pool-a",
  revision: 1,
  name: "Linux CI",
  queue: "ci-linux",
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

/** Pool actions for a viewer who may not change power. */
const actions = {
  deleting: new Set<string>(),
  power: {
    changes: new Map(),
    gates: undefined,
    allowed: () => false,
    change: () => {},
  },
};

const makeRow = (pool: Pool): ContainerRow => {
  const runner = pool.runners![0]!;
  const pod = runner.pods[0]!;
  return {
    key: "runner-1:pod-1:c-1",
    worker: "ci-01",
    state: "Idle",
    pool,
    runner,
    pod,
    container: pod.containers[0]!,
    agent: pod.agent && pod.agent !== "unknown" ? pod.agent : null,
  };
};

test("Pool directory summarizes queues while pool and runner details show current jobs", () => {
  const makePool = (busy: boolean): Pool => ({
    ...observedPool,
    desired: 1,
    inFlight: 1,
    observed: 1,
    lastObservedAt: 1_700_000_000_000,
    runners: [
      {
        ...snapshotRunner("runner-1", { name: "ci-01", release: "0.2.0" }),
        pods: [
          {
            ...snapshotPod("pod-1", {
              cpuCores: 0.5,
              cpuLimitCores: 4,
              ramBytes: 1024 ** 3,
              ramLimitBytes: 8 * 1024 ** 3,
            }),
            containers: [snapshotContainer("c-1")],
            reported: null,
            agent: {
              id: "agent-1",
              name: "ci-01",
              connection: "connected",
              activity: busy ? "busy" : "idle",
              paused: false,
              job: busy
                ? {
                    id: sampleRunning.id,
                    label: "Unit tests",
                    startedAt: sampleRunning.startedAt,
                    webUrl: sampleRunning.webUrl,
                  }
                : null,
            },
          },
        ],
      },
    ],
  });

  const busyPool = makePool(true);
  const idlePool = makePool(false);

  const busyPoolHtml = renderToStaticMarkup(
    <PoolsPanel
      pool={busyPool}
      status=""
      actions={actions}
      queueSummary={samplePoolSummary}
    />,
  );
  hides(busyPoolHtml, "Current job:");
  shows(busyPoolHtml, 'href="#/pools/pool-a/jobs"', "Oldest 7 min");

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

  const busyDetailHtml = renderToStaticMarkup(
    <RunnerDetail
      row={makeRow(busyPool)}
      viewLogs={false}
      liveJob={sampleRunning}
    />,
  );
  shows(busyDetailHtml, "Unit tests", "App CI #42");

  const idleDetailHtml = renderToStaticMarkup(
    <RunnerDetail row={makeRow(idlePool)} viewLogs={false} />,
  );
  expect(idleDetailHtml).toContain("No current job");
  expect(idleDetailHtml.match(/>Idle</g)).toHaveLength(1);
});

test("jobs redraw only when the parsed build source or ID changes", () => {
  queries.setQueryData(jobsKey, sampleJobsResponse);
  using page = mountJobs();
  const { jobs } = page;
  function navigate(hash: string) {
    const route = parseDashboardRoute(hash);
    if (route.section !== "jobs") throw new Error("Expected Jobs route");
    jobs.setRoute(route);
  }
  jobs.setSession(jobsSession);
  jobs.setVisible(true);
  navigate("#/jobs/build?source=buildkite&build=42");
  const initial = page.draws;
  for (const [hash, redraws] of [
    ["#/jobs/build?build=42&source=buildkite", 0],
    ["#/jobs/build?source=github&build=42", 1],
    ["#/jobs/build?source=github&build=43", 2],
    ["#/jobs", 3],
  ] as const) {
    navigate(hash);
    expect(page.draws, hash).toBe(initial + redraws);
  }
});

const describeJobOperation = (
  action: string,
  target: Record<string, unknown>,
) =>
  describeActivity({
    at: 1,
    kind: "operation",
    poolId: "pool-a",
    actor: "github:100",
    action,
    operation: {
      id: "op-1",
      phase: "done",
      reason: "api",
      target,
      errorCode: null,
      finished: true,
      uncertain: false,
      lastOutcome: "ok",
    },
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
    describeJobOperation("reorder-job", {
      label: "Deploy",
      oldPosition: 3,
      newPosition: 1,
      fallbackUsed: true,
    }),
  ).toBe(
    "Moved job Deploy from #3 to #1 (cancel and requeue) on pool pool-a, started by GitHub user 100.",
  );
  expect(
    describeJobOperation("set-wait-threshold", {
      poolId: "pool-a",
      thresholdSeconds: 600,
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
  shows(overviewHtml, "Jobs waiting", ">2<", "Oldest wait 7 min");
  shows(overviewHtml, "Over threshold", 'href="#/jobs"');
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

// Each body is read once; a second read of a Response throws.
test.each([
  [
    "an error code without a message as plain language",
    404,
    { error: "job-not-found" },
    {
      kind: "error",
      message:
        "The change couldn't be saved. That job could not be found. It may have already finished.",
      canceled: false,
    },
  ],
  [
    "a failed requeue with its canceled flag",
    502,
    { error: "reorder-requeue-failed", canceled: true },
    {
      kind: "error",
      message:
        "The change couldn't be saved. The job was canceled, but Buildkite couldn't put it back in the queue.",
      canceled: true,
    },
  ],
  [
    "a 409 that needs cancel-and-requeue as a confirmation",
    409,
    {
      requiresFallback: true,
      message: "Needs requeue",
      oldPosition: 3,
      newPosition: 1,
    },
    {
      kind: "requires-fallback",
      message: "Needs requeue",
      oldPosition: 3,
      newPosition: 1,
    },
  ],
  [
    "any other 409 as a conflict",
    409,
    { error: "conflict-revision" },
    {
      kind: "error",
      message: "Someone else changed these settings. They have been reloaded.",
      canceled: false,
    },
  ],
  [
    "a success with its position and fallbackUsed",
    200,
    { oldPosition: 3, newPosition: 1, fallbackUsed: true },
    { kind: "ok", oldPosition: 3, newPosition: 1, fallbackUsed: true },
  ],
] as const)(
  "readReorderResponse reads %s",
  async (_name, status, body, expected) => {
    expect(await readReorderResponse(Response.json(body, { status }))).toEqual(
      expected,
    );
  },
);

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
  const fleet = await readFleet(
    {
      readPools: async () => [
        snapshotPool("pool-a", {
          revision: 1,
          name: "Linux",
          queue: "ci-linux",
          inFlight: 5,
          queueAgents: agents,
          current: {
            agentsReadable: true,
            runners: [
              ...agents.slice(0, 3).map((agent) =>
                snapshotRunner(agent.id, {
                  pods: [snapshotPod(agent.id, { agent })],
                }),
              ),
              snapshotRunner("start", { state: "creating" }),
              snapshotRunner("stop", { state: "deleting" }),
            ],
          },
        }),
      ],
    },
    { githubUserId: 100, pools: ["pool-a"] },
  );
  const pool = fleet.pools[0]!;
  const jobs = {
    ...sampleJobsResponse,
    waiting: [
      firstWaiting,
      secondWaiting,
      { ...firstWaiting, poolId: "other" },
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
    shows(directory, "1 busy of 3 connected", ">Shutting down<", ">Busy<");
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
    shows(html, 'href="#/pools/pool-a/jobs"', 'href="#/pools/pool-a/runners"');
    shows(html, "1 busy · 1 idle", "Oldest 7 min", "Queue wait exceeds 5 min");
    shows(html, 'href="#/analytics/jobs?pool=pool-a&amp;period=7d"');
    shows(html, "No activity recorded", "peak waiting jobs");
    hides(html, "newest");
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
    shows(missing, "Loading activity", "—");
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
    renderJobs({
      waiting: [
        firstWaiting,
        {
          ...secondWaiting,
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
    });
  const html = panel(true);
  expect(html).toContain("Allowed · Priority 2 (manual)");
  expect(html).toContain('href="#/jobs/build?source=github&amp;build=45"');
  expect(html).toContain("Actions for Package");
  expect(panel(false)).toContain("FIFO");
  const job = { ...secondWaiting, receiptId: 12, priorityEnabled: true };
  expect(reorderAvailability(job, managerSession, true, 2)).toEqual({
    top: true,
    up: true,
    down: false,
  });
  const fifo = { ...job, priorityEnabled: false };
  const reader = { ...managerSession, role: "read-only" as const };
  expect(reorderAvailability(fifo, managerSession, true, 2).top).toBe(false);
  expect(reorderAvailability(job, reader, true, 2).top).toBe(false);
  expect(reorderAvailability(job, managerSession, false, 2).top).toBe(false);
});

test("Buildkite positions count only neighbors on the same provider queue", () => {
  const first = firstWaiting;
  const split = { ...secondWaiting, queue: "ci-next", position: 1 };
  const html = renderJobs({ waiting: [first, split] });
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
  const shared = { ...secondWaiting, providerOnly: true };
  const html = renderJobs({
    waiting: [
      firstWaiting,
      {
        ...shared,
        source: "buildkite",
        waitingReason: "Waiting in Buildkite",
      },
    ],
  });
  shows(html, "Waiting in Buildkite", "Actions for Package");
  expect(reorderAvailability(shared, managerSession, true, 3)).toEqual({
    top: false,
    up: false,
    down: false,
  });
});

test("shared pool overview uses the selected Jobs rows and keeps GitHub evidence during a Buildkite outage", () => {
  const pool: Pool = {
    ...observedPool,
    name: "Mixed",
    routingBackend: "shared",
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
        ...firstWaiting,
        source: "github",
        policyState: "approved",
        agentQueryRules: ["linux", "x64"],
      },
      { ...secondWaiting, source: "buildkite", receiptId: 12 },
      { ...firstWaiting, source: "github", poolId: "other" },
    ],
  };
  const panel = renderToStaticMarkup(
    <JobsPanel data={jobs} session={managerSession} selectedPoolId={pool.id} />,
  );
  shows(panel, "Buildkite ·", "GitHub ·", "Labels: linux, x64");
  shows(panel, "Tags: queue=ci-linux", "Approved", "5 awaiting approval");
  shows(panel, "Open GitHub", running.webUrl);
  const buildkite = panel
    .split("</tr>")
    .find((row) => row.includes("Tags: queue=ci-linux"));
  expect(buildkite).toContain("Buildkite ·");
  expect(buildkite).not.toMatch(/Allowed|Approved/);
  expect(panel).not.toContain("Cancel running job Actions");
  const view = renderToStaticMarkup(
    <PoolOverview pool={pool} jobs={jobs} period="1h" />,
  );
  shows(view, "Buildkite 0 · GitHub 1", "Buildkite 1 · GitHub 1");
  shows(view, "5 awaiting approval", 'href="#/jobs/approvals?pool=pool-a"');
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
  shows(missing, "GitHub 1", "5 awaiting approval");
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

const supervisedRunner = (
  id: string,
  supervisor: "checked-in" | "reserved" | "running" | "unknown",
  state = "ready",
) =>
  snapshotRunner(id, {
    state,
    pods: [
      snapshotPod(id, {
        containers: [snapshotContainer(id, { name: id })],
        agent:
          supervisor === "unknown"
            ? "unknown"
            : {
                id,
                name: id,
                connection: "connected",
                paused: false,
                job: null,
                supervisor,
                activity: supervisor === "checked-in" ? "idle" : "busy",
              },
      }),
    ],
  });

test("Fleet and pools distinguish supervisor check-in, active work, drain and an unconfirmed registration", async () => {
  const { pools } = await readFleet({
    readPools: async () => [
      snapshotPool("actions", {
        name: "Actions",
        queue: "actions",
        routingBackend: "github",
        inFlight: 5,
        current: {
          agentsReadable: true,
          runners: [
            supervisedRunner("idle", "checked-in"),
            supervisedRunner("busy", "running"),
            supervisedRunner("drain", "running", "draining"),
            supervisedRunner("unknown", "unknown"),
            supervisedRunner("reserved", "reserved"),
          ],
        },
      }),
    ],
  });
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
  queries.setQueryData(jobsKey, sampleJobsResponse);
  using page = mountJobs();
  const { jobs } = page;
  const admin = { ...jobsSession, role: "admin" as const };
  jobs.setSession({ ...admin, pools: ["pool-a"] });
  jobs.setVisible(true);
  expect(page.html).not.toContain("Unrouted GitHub jobs");
  jobs.setSession(admin);
  shows(page.html, "Unrouted GitHub jobs");
  hides(page.html, "jobs-tab-approvals", "Include GitHub-hosted jobs");
  jobs.setRoute({ section: "jobs", poolId: "pool-a" });
  expect(page.html).not.toContain("Unrouted GitHub jobs");
});

test("Jobs routes keep pool filters and isolate failures, approvals and history", async () => {
  const data = {
    ...sampleJobsResponse,
    githubPolicy: true,
    queueReadable: false,
    pools: [{ ...samplePoolSummary, awaitingApproval: 0 }],
  };
  queries.setQueryData(jobsKey, data);
  using page = mountJobs();
  const { jobs } = page;
  jobs.setSession(jobsSession);
  jobs.setVisible(true);
  expect(page.html).toContain("jobs-tab-approvals");
  expect(page.html).not.toContain("Check the manager token");
  queries.setQueryData(jobsKey, { ...data, pools: [] });
  expect(page.html).not.toContain("Check the manager token");
  queries.setQueryData(jobsKey, data);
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
  shows(page.html, "Step “Run tests” failed");
  shows(page.html, 'href="#/jobs/build?source=github&amp;build=41"');
  shows(page.html, 'href="' + url + '"', "Open GitHub");
  hides(page.html, "Actions for Actions test");
  shows(page.html, "Failure reason", "Integration");
  hides(page.html, "Running job");
  for (const href of [
    "#/jobs?pool=pool-a",
    "#/jobs/history?pool=pool-a",
    "#/jobs/failed?pool=pool-a",
    "#/jobs/approvals?pool=pool-a",
  ]) {
    expect(page.html).toContain('href="' + href + '"');
    expect(dashboardHref(parseDashboardRoute(href))).toBe(href);
  }
  // Changing today's backend does not erase a pool's earlier Actions jobs.
  queries.setQueryData(jobsKey, sampleJobsResponse);
  expect(page.html).toContain("Actions test");
  queries.setQueryData(jobsKey, data);
  const refreshHistory = async (response: Response) => {
    respondWith(() => response);
    await queries.refetchQueries({ queryKey: historyKey });
    jobs.setSession(jobsSession);
  };
  const previous = queries.getQueryData(historyKey);
  await refreshHistory(new Response(null, { status: 503 }));
  jobs.setRoute({ section: "jobs", view: "failed", poolId: "pool-b" });
  expect(page.html).not.toContain("Actions test");
  jobs.setRoute(failed);
  expect(page.html).toContain(
    "Couldn’t refresh GitHub failures. Showing the last update.",
  );
  expect(page.html).toContain("Actions test");
  await refreshHistory(new Response(null, { status: 401 }));
  expect(page.html).not.toContain("Actions test");
  expect(page.html).toContain("Job history access changed");
  await refreshHistory(new Response(null, { status: 503 }));
  expect(page.html).not.toContain("Actions test");
  await refreshHistory(Response.json(previous));
  expect(page.html).toContain("Actions test");
  await refreshHistory(
    Response.json({
      access: { ...data.access, pools: ["pool-b"] },
      jobs: [],
    }),
  );
  expect(page.html).not.toContain("Actions test");
  jobs.setRoute({ section: "jobs", historyQuery });
  shows(page.html, "Job history access changed", "Retry");
  jobs.setRoute({ section: "jobs", view: "approvals", poolId: "pool-a" });
  expect(page.html).toContain("Loading approvals");
  expect(page.html).not.toContain("Integration");
  jobs.setRoute({ section: "jobs", historyQuery: "pool=pool-a" });
  expect(page.html).toContain("History filters");
  expect(page.html).not.toContain("jobs-search");
  jobs.setRoute({
    section: "jobs",
    build: { source: "github", id: "run+1" },
  });
  shows(page.html, "Build detail", "Timeline");
  shows(page.html, "#/jobs/history?build=run%2B1&amp;source=github");
});

test("a failed Jobs refresh shows one cause, preserves known jobs and withholds failed snapshots from other views", async () => {
  const updates: (JobsResponse | undefined)[] = [];
  using page = mountJobs({
    onData: (data) => updates.push(data),
  });
  const { jobs } = page;
  failWith(
    "Couldn't read Buildkite jobs: the manager's API token doesn't have GraphQL access.",
  );
  jobs.setSession({ ...jobsSession, role: "admin" });
  jobs.setRoute({ section: "jobs", view: "failed", poolId: "pool-a" });
  jobs.setVisible(true);
  await page.refetch();
  shows(page.html, "Enable GraphQL", "Loading recent GitHub failures");
  expect(page.html).toContain(
    "#/jobs/history?source=github&amp;state=unsuccessful&amp;pool=pool-a",
  );
  jobs.setRoute({ section: "jobs" });
  queries.setQueryData(jobsKey, sampleJobsResponse);
  expect(updates.at(-1)).toEqual(sampleJobsResponse);
  await page.refetch();
  expect(page.html.match(/Enable GraphQL/g)).toHaveLength(1);
  shows(page.html, "#/settings/api-usage", "Unit tests");
  expect(updates.at(-1)).toBeUndefined();
  queries.setQueryData(jobsKey, {
    ...sampleJobsResponse,
    access: { ...sampleJobsResponse.access, pools: ["pool-a"] },
  });
  expect(page.html).not.toContain("Unit tests");
  expect(updates.at(-1)).toBeUndefined();
  queries.setQueryData(jobsKey, sampleJobsResponse);
  expect(updates.at(-1)).toEqual(sampleJobsResponse);
  expect(page.html).not.toContain("Enable GraphQL");
});

test("queue controls explain intake and why Start runner is disabled, and Search fits its placeholder", () => {
  const html = (
    pool: Partial<PoolQueueSummaryView> = {},
    session = managerSession,
  ) =>
    renderJobs(
      { pools: [{ ...samplePoolSummary, ...pool }] },
      { session, selectedPoolId: "pool-a" },
    );
  const live = html();
  expect(live).toMatch(
    /data-hint="Pausing lets running jobs finish\. Buildkite holds last up to seven days\. Agents may take jobs between holds."[^>]*><button[^>]*aria-label="Pause intake for Linux CI"/,
  );
  expect(live).toContain('data-hint="Start a runner now in Linux CI"');
  // Search is wide enough for "Job, pipeline or repository".
  expect(live).toMatch(
    /<div data-slot="form-field" class="[^"]*w-72[^"]*"><div[^>]*><label[^>]*for="jobs-search"/,
  );

  const resuming = html({ intakeResumePending: true });
  shows(resuming, "Intake resume pending", "Pause intake for Linux CI");
  expect(live).not.toContain("Intake resume pending");
  const unconfirmed = html({
    intakePauseRequested: true,
    buildkiteHoldUntil: null,
  });
  expect(unconfirmed).toContain("Buildkite holds are unconfirmed");
  expect(unconfirmed).toContain("Resume intake for Linux CI");
  const paused = html({
    intakePaused: true,
    buildkiteHoldUntil: 1_700_000_000_000,
  });
  shows(paused, "earliest Buildkite hold expires");
  shows(paused, 'data-hint="Resuming lets runners take queued jobs again."');

  // A disabled Start runner keeps a hover tip and a description with the reason.
  const full = html({ canStartRunner: false });
  expect(full).toMatch(
    /<span data-slot="tooltip-hint" data-hint="Pool is already at its maximum runners or turned off" class="[^"]*" data-state="closed"><button[^>]*disabled="" aria-describedby="[^"]+">Start runner<\/button>/,
  );
  const viewer = html(
    {},
    {
      ...managerSession,
      role: "read-only",
      capabilities: { pool: ["view-status"], installation: [] },
    },
  );
  expect(viewer).toMatch(
    /data-hint="Manager access required to start a runner"[^>]*><button[^>]*disabled=""/,
  );
  expect(viewer).toMatch(
    /data-hint="Manager access required to change intake\. Pausing[^"]*"[^>]*><button[^>]*disabled=""/,
  );
});

test("Approvals explains itself and picks only GitHub pools", () => {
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
  queries.setQueryData(jobsKey, data);
  using page = mountJobs();
  const { jobs } = page;
  jobs.setSession(jobsSession);
  jobs.setVisible(true);
  jobs.setRoute({ section: "jobs", view: "approvals" });
  expect(page.html).toContain(
    'aria-label="GitHub jobs from forks or unverified contributors wait here until a manager approves or rejects them."',
  );
  const picker = page.html.slice(
    page.html.indexOf('id="jobs-filter"'),
    page.html.indexOf("</select>", page.html.indexOf('id="jobs-filter"')),
  );
  shows(picker, ">All pools<", ">Linux CI<");
  hides(picker, "Buildkite only");
});

test("one failed Jobs poll keeps known jobs without a warning; a second names the cause and the last good poll", async () => {
  const updates: [JobsResponse | undefined, string | undefined][] = [];
  using page = mountJobs({
    onData: (data, error) => updates.push([data, error]),
  });
  const { jobs } = page;
  queries.setQueryData(jobsKey, sampleJobsResponse);
  failWith(
    "Couldn't read Buildkite jobs: Buildkite was temporarily unavailable (HTTP 502). MagicKites will try again.",
  );
  jobs.setSession(jobsSession);
  jobs.setVisible(true);
  await page.refetch();
  expect(page.html).toContain("Unit tests");
  expect(page.html).not.toContain('data-slot="empty-state"');
  expect(updates.at(-1)).toEqual([sampleJobsResponse, undefined]);

  await page.refetch();
  expect(
    page.html.match(/Buildkite returned HTTP 502\. Retrying\./g),
  ).toHaveLength(1);
  expect(page.html).toContain("Last successful update ");
  expect(updates.at(-1)?.[0]).toBeUndefined();

  // A network error is named as such.
  respondWith(() => {
    throw new TypeError("Failed to fetch");
  });
  await page.refetch();
  expect(page.html).toContain("Network error while loading jobs.");

  // Recovery clears the warning and the failure count.
  queries.setQueryData(jobsKey, sampleJobsResponse);
  expect(page.html).not.toContain("Last successful update");
  expect(updates.at(-1)).toEqual([sampleJobsResponse, undefined]);
});

test("a Jobs failure names an HTTP status only for Buildkite error statuses", async () => {
  using page = mountJobs();
  const { jobs } = page;
  // No known jobs yet, so each failure shows at once.
  failWith(
    "Couldn't read Buildkite jobs: Buildkite returned a response MagicKites couldn't read (HTTP 200). MagicKites will try again.",
  );
  jobs.setSession(jobsSession);
  jobs.setVisible(true);
  await page.refetch();
  expect(page.html).toContain(
    "Buildkite returned jobs MagicKites couldn&#x27;t read. Retrying.",
  );
  expect(page.html).not.toContain("HTTP 200");
  expect(page.html).toContain("No successful update yet.");

  failWith(
    "Couldn't read Buildkite jobs: Buildkite returned a response MagicKites couldn't read (HTTP 422). MagicKites will try again.",
  );
  await page.refetch();
  expect(page.html).toContain("Buildkite returned HTTP 422. Retrying.");

  failWith(
    "Couldn't read Buildkite jobs: Buildkite was temporarily unavailable (HTTP 503). MagicKites will try again.",
  );
  await page.refetch();
  expect(page.html).toContain("Buildkite returned HTTP 503. Retrying.");
});

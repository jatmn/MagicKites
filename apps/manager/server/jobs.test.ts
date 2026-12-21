import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubGrants } from "../auth/grants.ts";
import type { PoolSnapshot } from "../fleet/routes.ts";
import { pilotGates } from "../../../packages/control/engine/engine.ts";
import { recordAnalyticsJobsBatch } from "../../../packages/control/store/analytics-collection.ts";
import type { JobHistoryPage } from "../../../packages/control/store/job-history.ts";
import { readActivity } from "../../../packages/control/store/activity.ts";
import {
  archivePool,
  createPool,
  markRunnerAppMissing,
  setPoolConfiguration,
  setFleetCapacity,
} from "../../../packages/control/store/operations.ts";
import { syncBuildkiteJobs } from "../../../packages/control/store/work-orders.ts";
import { recordJobResources } from "../../../packages/control/store/telemetry.ts";
import { SqliteControlStore } from "../../../packages/control/store/sqlite.ts";
import {
  BuildkiteReadClient,
  BuildkiteWriteClient,
  MAX_PAUSE_TIMEOUT_MINUTES,
  type BuildkiteLiveJob,
  type BuildkiteLiveJobsSnapshot,
  type BuildkiteReprioritizeRequest,
  type BuildkiteReprioritizeResult,
  type BuildkiteRetryBuildResult,
  type BuildkiteRetryRequest,
  type BuildkiteRetryResult,
} from "../../../packages/providers/buildkite.ts";
import { ProviderError } from "../../../packages/providers/http.ts";
import { computeAlerts } from "./activity.ts";
import { createFleetReader } from "./observe.ts";
import {
  classifyWaitingReason,
  computeReorderTarget,
  createJobsRoutes,
  describeLiveJobsFailure,
  type JobsSnapshot,
  type JobsRoutesOptions,
} from "./jobs.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

const runningJobId = "00000000-0000-4000-8000-000000001001";
const waitingJob1Id = "00000000-0000-4000-8000-000000001002";
const waitingJob2Id = "00000000-0000-4000-8000-000000001003";
const waitingJob3Id = "00000000-0000-4000-8000-000000001004";
const unmatchedJobId = "00000000-0000-4000-8000-000000001005";
const poolBJobId = "00000000-0000-4000-8000-000000001006";
const failedJob1Id = "00000000-0000-4000-8000-000000001007";
const failedJob2Id = "00000000-0000-4000-8000-000000001008";
const retriedJobId = "00000000-0000-4000-8000-000000001901";
const requeuedJobId = "00000000-0000-4000-8000-000000001902";
const agentAId = "00000000-0000-4000-8000-000000002001";
const buildId = "00000000-0000-4000-8000-000000003001";

function makeJob(overrides: Partial<BuildkiteLiveJob>): BuildkiteLiveJob {
  return {
    id: waitingJob1Id,
    graphqlId: "Job---default",
    buildId,
    buildNumber: 12,
    pipelineSlug: "app",
    pipelineName: "App CI",
    repository: "acme/app",
    label: "Build",
    state: "scheduled",
    webUrl: `https://buildkite.com/org/app/builds/12#${overrides.id ?? waitingJob1Id}`,
    queue: "ci-linux",
    agentQueryRules: ["queue=ci-linux"],
    priority: 0,
    queuedAt: 1_700_000_000_000,
    startedAt: null,
    finishedAt: null,
    agentId: null,
    agentName: null,
    exitStatus: null,
    failureReason: null,
    signal: null,
    signalReason: null,
    canceledBy: null,
    retriedInJobId: null,
    retriedInJobUrl: null,
    stepKey: null,
    ...overrides,
  };
}

function makePoolSnapshot(
  overrides: Partial<PoolSnapshot> & {
    id: string;
    name: string;
    queue: string;
  },
): PoolSnapshot {
  return {
    revision: 1,
    region: "DE",
    inFlight: 1,
    effectiveOperatingMaximum: 3,
    lastObservedAt: 1_700_000_600_000,
    queueAgents: [
      {
        id: agentAId,
        name: "ci-01",
        connection: "connected",
        activity: "busy",
        paused: false,
        job: {
          id: runningJobId,
          label: "Unit tests",
          startedAt: 1_700_000_500_000,
          webUrl: null,
        },
        podId: "pod-1",
        region: "DE",
        managed: true,
      },
    ],
    current: {
      agentsReadable: true,
      runners: [
        {
          id: "runner-1",
          name: "ci-01",
          state: "ready",
          release: "0.2.0",
          digest: null,
          resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
          pods: [
            {
              id: "pod-1",
              region: "DE",
              firstSeenAt: 1_700_000_000_000,
              status: "running",
              containers: [
                {
                  id: "c-1",
                  name: "runner",
                  ready: true,
                  restarts: 0,
                  exitCode: null,
                },
              ],
              agent: {
                id: agentAId,
                name: "ci-01",
                connection: "connected",
                activity: "busy",
                paused: false,
                job: {
                  id: runningJobId,
                  label: "Unit tests",
                  startedAt: 1_700_000_500_000,
                  webUrl: null,
                },
              },
              cpuCores: 1.2,
              cpuLimitCores: 4,
              ramBytes: 2 * 1024 ** 3,
              ramLimitBytes: 8 * 1024 ** 3,
              ephemeralBytes: 5 * 1024 ** 3,
              ephemeralLimitBytes: 20 * 1024 ** 3,
              egressBytesPerSecond: null,
            },
          ],
        },
      ],
    },
    ...overrides,
  };
}

async function createTestHarness(
  options: {
    grants?: string;
    userId?: number;
    role?: "read-only" | "manager" | "admin";
    writesEnabled?: boolean;
    verified?: ReadonlySet<
      import("../../../packages/control/engine/engine.ts").PilotGate
    >;
    pools?: PoolSnapshot[];
    live?: BuildkiteLiveJobsSnapshot;
    reportedJob?: string;
    inPlaceReorder?: boolean;
    requeueFail?: boolean;
    listLiveJobs?:
      | false
      | ((opts?: {
          signal?: AbortSignal;
          force?: boolean;
        }) => Promise<BuildkiteLiveJobsSnapshot>);
    nowMs?: number;
    poolCreatedAt?: number;
    thresholdSeconds?: number;
    approvalGuard?: (
      user: number,
      pool: string,
    ) => Promise<{ sql: string } | null>;
    log?: (event: string, detail?: Record<string, string | number>) => void;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "jobs-route-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SqliteControlStore(join(dir, "store.sqlite"), undefined, {
    synchronous: "OFF",
  });
  cleanup.push(() => store.close());
  const nowMs = options.nowMs ?? 1_700_000_600_000;
  const lease = store.claimLease("jobs-test", 60_000)!;
  store.applyMigrations(lease);

  for (const [poolId, queueKey, prefix] of [
    ["pool-a", "ci-linux", "ci-"],
    ["pool-b", "ci-gpu", "gpu-"],
  ] as const) {
    await createPool(store, {
      poolId,
      orgSlug: "org",
      clusterId: "00000000-0000-4000-8000-000000000010",
      queueId:
        poolId === "pool-a"
          ? "00000000-0000-4000-8000-000000000011"
          : "00000000-0000-4000-8000-000000000012",
      queueKey,
      region: "DE",
      registryId: "1",
      namePattern: `${prefix}%02d`,
      encryptedAgentToken: new Uint8Array([1, 2, 3]),
      desiredVersion: "0.2.0",
      image: {
        namespace: "jatmn",
        name: "runner",
        digest: `sha256:${"a".repeat(64)}`,
      },
      adminCeiling: 3,
      scalingJson: JSON.stringify({
        mode: "queue",
        busyTarget: 2,
        poolIdleMinutes: 5,
        shutdownQuietMinutes: 10,
        runnerRefreshMinutes: null,
      }),
      actorId: "100",
      now: options.poolCreatedAt ?? nowMs - 600_000,
      namePrefix: prefix,
    });
  }
  // Seed one ready runner in pool-a so replace-runner & capacity checks work against real SQLite rows.
  await store.runBatch([
    {
      sql: `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
      VALUES ('runner-1', 'pool-a', 1, 'ci-01', 'app-1', $digest, 'ready', 'seed-1', $at)`,
      args: { $digest: `sha256:${"a".repeat(64)}`, $at: nowMs - 60_000 },
    },
  ]);

  let currentTime = nowMs;
  const liveSnapshot: BuildkiteLiveJobsSnapshot = options.live ?? {
    running: [
      makeJob({
        id: runningJobId,
        label: "Unit tests",
        state: "running",
        agentId: agentAId,
        agentName: "ci-01",
        queuedAt: nowMs - 120_000,
        startedAt: nowMs - 90_000,
      }),
    ],
    waiting: [
      makeJob({
        id: waitingJob1Id,
        label: "Lint",
        priority: 10,
        queuedAt: nowMs - 400_000,
      }),
      makeJob({
        id: waitingJob2Id,
        label: "Build",
        agentQueryRules: [], // Buildkite chose ci-linux as the cluster default.
        priority: 5,
        queuedAt: nowMs - 200_000,
      }),
      makeJob({
        id: waitingJob3Id,
        label: "Deploy",
        priority: 0,
        queuedAt: nowMs - 60_000,
      }),
      makeJob({
        id: poolBJobId,
        label: "GPU train",
        queue: "ci-gpu",
        agentQueryRules: ["queue=ci-gpu"],
        queuedAt: nowMs - 30_000,
      }),
      makeJob({
        id: unmatchedJobId,
        label: "macOS build",
        queue: "ci-macos",
        agentQueryRules: ["queue=ci-macos"],
        queuedAt: nowMs - 50_000,
      }),
    ],
    recentFailed: [
      makeJob({
        id: failedJob1Id,
        buildNumber: 11,
        label: "Integration",
        state: "failed",
        exitStatus: 1,
        failureReason: "Exited with status 1",
        finishedAt: nowMs - 30_000,
      }),
      makeJob({
        id: failedJob2Id,
        buildNumber: 11,
        label: "E2E",
        state: "canceled",
        failureReason: "Canceled",
        queuedAt: nowMs - 22_000,
        finishedAt: nowMs - 20_000,
      }),
    ],
  };

  const pools: PoolSnapshot[] = options.pools ?? [
    makePoolSnapshot({ id: "pool-a", name: "Linux CI", queue: "ci-linux" }),
    makePoolSnapshot({
      id: "pool-b",
      name: "GPU CI",
      queue: "ci-gpu",
      inFlight: 2,
      effectiveOperatingMaximum: 2,
      queueAgents: [],
      current: { agentsReadable: true, runners: [] },
    }),
  ];

  const calls = {
    canceled: [] as Array<{
      pipelineSlug: string;
      buildNumber: number;
      jobId: string;
    }>,
    pausedAgents: [] as string[],
    pauseRequests: [] as Array<{
      agentId: string;
      note: string;
      timeoutInMinutes?: number;
    }>,
    resumedAgents: [] as string[],
    reprioritized: [] as BuildkiteReprioritizeRequest[],
    retried: [] as BuildkiteRetryRequest[],
    retriedBuilds: [] as Array<{
      pipelineSlug: string;
      buildNumber: number;
      jobIds: readonly string[];
      highPriority?: boolean;
    }>,
    submittedCount: 0,
    changedCount: 0,
  };

  let inPlaceReorder = options.inPlaceReorder ?? true;
  let requeueFail = options.requeueFail ?? false;

  const grants = new GitHubGrants(
    options.grants ?? "100:admin:*,200:manager:pool-a,300:read-only:*",
  );
  const pauseNotes = new Map<string, string | null>();
  const routeOptions: JobsRoutesOptions = {
    readPrincipal: async (request) => {
      const userIdHeader = request.headers.get("X-Test-User");
      const uid = userIdHeader ? Number(userIdHeader) : (options.userId ?? 100);
      if (uid === 0) return null;
      const csrf = request.headers.get("X-CSRF-Token");
      if (request.method !== "GET" && csrf !== "valid-csrf") return null;
      const role = grants.roleFor(uid) ?? options.role ?? "admin";
      return { githubUserId: uid, login: `user-${uid}`, role };
    },
    grants,
    store,
    readPools: async (scope) =>
      "allPools" in scope
        ? pools
        : pools.filter((p) => scope.poolIds.includes(p.id)),
    reported: (podId) =>
      podId === "pod-1"
        ? {
            receivedAt: currentTime,
            memoryBytes: 2 * 1024 ** 3,
            memoryPressure: null,
            oomKills: 0,
            throttledSeconds: 0,
            buildsBytes: 1_500_000_000,
            leftovers: [],
            job: options.reportedJob
              ? {
                  id: options.reportedJob,
                  peakMemoryBytes: null,
                  cpuSeconds: null,
                }
              : null,
          }
        : null,
    buildkite: {
      ...(options.listLiveJobs === false
        ? {}
        : { listLiveJobs: options.listLiveJobs ?? (async () => liveSnapshot) }),
      getAgent: async (id) => ({
        id,
        graphqlId: id,
        name: "ci",
        queue: "ci-linux",
        connectionState: "connected",
        bunnyAppId: "app-1",
        bunnyPodId: null,
        bunnyRegion: "DE",
        runnerRelease: "0.2.0",
        jobId: null,
        lastJobFinishedAt: null,
      }),
      getAgentStatus: async ({ id }) => ({
        connectionState: "connected",
        activity: { kind: "idle" },
        paused: pauseNotes.has(id),
        pausedNote: pauseNotes.get(id) ?? null,
        pausedAt: null,
        pausedTimeoutInMinutes: null,
      }),
    },
    buildkiteWrite: {
      pauseAgent: async (agentId, req) => {
        pauseNotes.set(agentId, req.note);
        calls.pausedAgents.push(agentId);
        calls.pauseRequests.push({
          agentId,
          note: req.note,
          ...(req.timeoutInMinutes !== undefined
            ? { timeoutInMinutes: req.timeoutInMinutes }
            : {}),
        });
      },
      resumeAgent: async (agentId) => {
        pauseNotes.delete(agentId);
        calls.resumedAgents.push(agentId);
      },
      cancelJob: async (ref) => {
        calls.canceled.push({
          pipelineSlug: ref.pipelineSlug,
          buildNumber: ref.buildNumber,
          jobId: ref.jobId,
        });
      },
      reprioritizeJob: async (req): Promise<BuildkiteReprioritizeResult> => {
        calls.reprioritized.push(req);
        if (!inPlaceReorder && !req.allowFallback) {
          return {
            status: "unsupported-in-place",
            priority: req.priority,
            fallbackUsed: false,
            reason: "Provider cannot reprioritize queued job in place.",
          };
        }
        if (!inPlaceReorder && requeueFail) {
          return {
            status: "requeue-failed",
            priority: req.priority,
            fallbackUsed: true,
            canceled: true,
            reason: "conflict",
          };
        }
        return {
          status: "reprioritized",
          priority: req.priority,
          fallbackUsed: !inPlaceReorder,
          ...(!inPlaceReorder
            ? {
                newJobId: requeuedJobId,
                newJobUrl: `https://buildkite.com/org/app/builds/12#${requeuedJobId}`,
              }
            : {}),
        };
      },
      retryJob: async (req): Promise<BuildkiteRetryResult> => {
        calls.retried.push(req);
        return {
          jobId: retriedJobId,
          originalJobId: req.jobId,
          buildNumber: req.buildNumber,
          pipelineSlug: req.pipelineSlug,
          webUrl: `https://buildkite.com/org/app/builds/${req.buildNumber}#${retriedJobId}`,
          priority: req.priority ?? (req.highPriority ? 100 : 0),
          highPriority: Boolean(req.highPriority),
        };
      },
      retryFailedJobsInBuild: async (
        req,
      ): Promise<BuildkiteRetryBuildResult> => {
        calls.retriedBuilds.push(req);
        return {
          pipelineSlug: req.pipelineSlug,
          buildNumber: req.buildNumber,
          highPriority: Boolean(req.highPriority),
          retried: req.jobIds.map((id, i) => ({
            jobId: `00000000-0000-4000-8000-00000000900${i + 1}`,
            originalJobId: id,
            buildNumber: req.buildNumber,
            pipelineSlug: req.pipelineSlug,
            webUrl: `https://buildkite.com/org/app/builds/${req.buildNumber}#00000000-0000-4000-8000-00000000900${i + 1}`,
            priority: req.priority ?? (req.highPriority ? 100 : 0),
            highPriority: Boolean(req.highPriority),
          })),
          failed: [],
        };
      },
    },
    writesEnabled: options.writesEnabled ?? true,
    verified: options.verified ?? new Set(pilotGates),
    oldestWaitAlertThresholdSeconds: options.thresholdSeconds ?? 300,
    now: () => currentTime,
    onSubmitted: () => {
      calls.submittedCount++;
    },
    onChanged: () => {
      calls.changedCount++;
    },
    ...(options.approvalGuard ? { approvalGuard: options.approvalGuard } : {}),
    ...(options.log ? { log: options.log } : {}),
  };
  let route = createJobsRoutes(routeOptions);

  const post = (
    path: string,
    body: unknown,
    userId = 100,
    csrf = "valid-csrf",
    signal?: AbortSignal,
  ) =>
    route(
      new Request(`https://ci.example.test${path}`, {
        method: "POST",
        ...(signal ? { signal } : {}),
        headers: {
          "Content-Type": "application/json",
          "X-Test-User": String(userId),
          ...(csrf ? { "X-CSRF-Token": csrf } : {}),
        },
        body: JSON.stringify(body),
      }),
    );

  const get = (path: string, userId = 100) =>
    route(
      new Request(`https://ci.example.test${path}`, {
        headers: { "X-Test-User": String(userId) },
      }),
    );

  return {
    store,
    lease,
    get route() {
      return route;
    },
    restart() {
      route = createJobsRoutes(routeOptions);
    },
    pauseNotes,
    routeOptions,
    buildkite: routeOptions.buildkite,
    pools,
    liveSnapshot,
    calls,
    get,
    post,
    setInPlaceReorder: (v: boolean) => {
      inPlaceReorder = v;
    },
    setRequeueFail: (v: boolean) => {
      requeueFail = v;
    },
    advance: (ms: number) => {
      currentTime += ms;
    },
  };
}

test("classifyWaitingReason maps all 6 plain-language waiting reasons deterministically", () => {
  expect(
    classifyWaitingReason({
      hasMatchingPool: false,
      intakePaused: false,
      overBudget: false,
      startingRunner: false,
      atMaximum: false,
    }),
  ).toBe("No pool matches this job's tags");
  expect(
    classifyWaitingReason({
      hasMatchingPool: true,
      intakePaused: true,
      overBudget: true,
      startingRunner: true,
      atMaximum: true,
    }),
  ).toBe("Pool intake paused");
  expect(
    classifyWaitingReason({
      hasMatchingPool: true,
      intakePaused: false,
      overBudget: true,
      startingRunner: true,
      atMaximum: true,
    }),
  ).toBe("Over budget");
  expect(
    classifyWaitingReason({
      hasMatchingPool: true,
      intakePaused: false,
      overBudget: false,
      startingRunner: true,
      atMaximum: true,
    }),
  ).toBe("Starting a runner");
  expect(
    classifyWaitingReason({
      hasMatchingPool: true,
      intakePaused: false,
      overBudget: false,
      startingRunner: false,
      atMaximum: true,
    }),
  ).toBe("Pool at its maximum runners");
  expect(
    classifyWaitingReason({
      hasMatchingPool: true,
      intakePaused: false,
      overBudget: false,
      startingRunner: false,
      atMaximum: false,
    }),
  ).toBe("All runners busy");
});

test("computeReorderTarget computes priorities and positions for up, down, and top", () => {
  const queue = [
    { id: "a", priority: 10, queuedAt: 100 },
    { id: "b", priority: 5, queuedAt: 200 },
    { id: "c", priority: 0, queuedAt: 300 },
  ];
  expect(computeReorderTarget(queue, "c", "up")).toEqual({
    oldPosition: 3,
    newPosition: 2,
    targetPriority: 6,
    moved: true,
  });
  expect(computeReorderTarget(queue, "c", "top")).toEqual({
    oldPosition: 3,
    newPosition: 1,
    targetPriority: 11,
    moved: true,
  });
  expect(computeReorderTarget(queue, "a", "down")).toEqual({
    oldPosition: 1,
    newPosition: 2,
    targetPriority: 4,
    moved: true,
  });
  expect(computeReorderTarget(queue, "a", "up")).toEqual({
    oldPosition: 1,
    newPosition: 1,
    targetPriority: 10,
    moved: false,
  });
  expect(computeReorderTarget(queue, "c", "down")).toEqual({
    oldPosition: 3,
    newPosition: 3,
    targetPriority: 0,
    moved: false,
  });
});

test("jobs identifies when a fleet-only fallback cannot report queue depth", async () => {
  const h = await createTestHarness({ listLiveJobs: false });
  const result = (await (await h.get("/v1/jobs", 200)).json()) as JobsSnapshot;
  expect(result.queueReadable).toBe(false);
  expect(result.pools.map((pool) => pool.poolId)).toEqual(["pool-a"]);
});

test("unmatched Buildkite queue positions restart on each queue, including default", async () => {
  const h = await createTestHarness({
    live: {
      running: [],
      recentFailed: [],
      waiting: [
        makeJob({
          id: waitingJob1Id,
          queue: "mac",
          agentQueryRules: ["queue=mac"],
          priority: 10,
        }),
        makeJob({
          id: waitingJob2Id,
          queue: null,
          agentQueryRules: [],
          priority: 5,
        }),
        makeJob({
          id: waitingJob3Id,
          queue: "default",
          agentQueryRules: ["queue=default"],
          priority: 1,
        }),
      ],
    },
  });
  const result = (await (await h.get("/v1/jobs", 100)).json()) as JobsSnapshot;
  expect(
    result.waiting.map(({ queue, position }) => [queue, position]),
  ).toEqual([
    ["mac", 1],
    ["default", 1],
    ["default", 2],
  ]);
});

test("GET /v1/jobs returns live running, waiting with reasons, recent failed, runner usage, and enforces grant scoping", async () => {
  const h = await createTestHarness();

  // All-pool admin sees both pools and the unmatched job.
  const adminRes = await h.get("/v1/jobs", 100);
  expect(adminRes.status).toBe(200);
  const adminBody = (await adminRes.json()) as JobsSnapshot;
  expect(adminBody.queueReadable).toBe(true);
  expect(adminBody.running).toHaveLength(1);
  expect(adminBody.running[0]).toMatchObject({
    id: runningJobId,
    poolId: "pool-a",
    runnerId: "runner-1",
    runnerName: "ci-01",
    runnerUsage: {
      memoryBytes: 2 * 1024 ** 3,
      configuredMemoryBytes: 4096 * 1024 ** 2,
      diskBytes: 5 * 1024 ** 3,
      diskLimitBytes: 20 * 1024 ** 3,
      buildsBytes: 1_500_000_000,
    },
  });
  expect(adminBody.waiting.find((j) => j.id === waitingJob1Id)).toMatchObject({
    poolId: "pool-a",
    position: 1,
    waitSeconds: 400,
    waitingReason: "All runners busy",
  });
  expect(adminBody.waiting.find((j) => j.id === waitingJob2Id)).toMatchObject({
    poolId: "pool-a",
    queue: "ci-linux",
    position: 2,
  });
  expect(adminBody.waiting.find((j) => j.id === poolBJobId)).toMatchObject({
    poolId: "pool-b",
    waitingReason: "Pool at its maximum runners",
  });
  expect(adminBody.waiting.find((j) => j.id === unmatchedJobId)).toMatchObject({
    poolId: null,
    waitingReason: "No pool matches this job's tags",
  });
  expect(adminBody.pools.find((p) => p.poolId === "pool-a")).toMatchObject({
    queueDepth: 3,
    oldestWaitSeconds: 400,
    waitThresholdExceeded: true,
    canStartRunner: true,
  });

  // Pool-scoped manager (pool-a only) NEVER sees pool-b or unmatched jobs.
  const scopedRes = await h.get("/v1/jobs", 200);
  expect(scopedRes.status).toBe(200);
  const scopedBody = (await scopedRes.json()) as JobsSnapshot;
  expect(scopedBody.pools.map((p) => p.poolId)).toEqual(["pool-a"]);
  expect(scopedBody.waiting.every((j) => j.poolId === "pool-a")).toBe(true);
  expect(
    scopedBody.waiting.some(
      (j) => j.id === poolBJobId || j.id === unmatchedJobId,
    ),
  ).toBe(false);

  // Querying an unauthorized pool returns 404.
  expect((await h.get("/v1/jobs?pool=pool-b", 200)).status).toBe(404);

  // Over-budget pool reports "Over budget".
  await h.store.runBatch([
    {
      sql: `INSERT INTO budget_state (scope_kind, scope_id, hold_json, hold_generation, evaluated_at, version)
      VALUES ('pool', 'pool-a', $hold, 1, $at, 1)`,
      args: {
        $hold: JSON.stringify({
          mode: "pause-starts",
          latchedAtMs: 1_700_000_000_000,
        }),
        $at: 1_700_000_600_000,
      },
    },
  ]);
  h.route.invalidateCache();
  h.pools[0] = withExternalAgent(h.pools[0], true);
  const budgetBody = (await (
    await h.get("/v1/jobs?pool=pool-a", 100)
  ).json()) as JobsSnapshot;
  expect(budgetBody.waiting[0]?.waitingReason).toBe("Over budget");

  // Same key, different clusters. The second queue is also its cluster's default.
  const queueA = "00000000-0000-4000-8000-000000000011";
  const queueB = "AAAAAAAA-0000-4000-8000-000000000012";
  await h.store.runBatch([
    {
      sql: "UPDATE pools SET queue_key='ci-linux', cluster_id=$cluster, queue_id=$queue WHERE pool_id='pool-b'",
      args: { $cluster: buildId, $queue: queueB.toLowerCase() },
    },
  ]);
  const [source, other] = h.pools;
  if (!source || !other) throw new Error("missing test pools");
  Object.assign(other, { queue: "ci-linux" });
  const foreign = { queueId: queueB, agentQueryRules: [] };
  const first = makeJob({ queueId: queueA, acquisitionOrder: 1, priority: 7 });
  const second = makeJob({
    ...foreign,
    id: poolBJobId,
    acquisitionOrder: 2,
    priority: 600,
  });
  h.liveSnapshot.waiting = [
    first,
    second,
    makeJob({ id: waitingJob2Id, acquisitionOrder: 3 }),
    makeJob({ id: waitingJob3Id, queueId: buildId }),
  ];
  h.liveSnapshot.running = [
    makeJob({
      ...foreign,
      state: "running",
      id: runningJobId,
      agentId: agentAId,
    }),
  ];
  h.liveSnapshot.recentFailed = [
    makeJob({
      ...foreign,
      state: "failed",
      id: failedJob1Id,
      agentId: agentAId,
    }),
  ];
  h.route.invalidateCache();
  const visible = async () =>
    (await (await h.get("/v1/jobs", 200)).json()) as JobsSnapshot;
  const scoped = await visible();
  expect(scoped.waiting.map((j) => j.id)).toEqual([first.id]);
  expect(scoped.running).toEqual([]);
  expect(scoped.recentFailed).toEqual([]);
  expect(
    (await h.route.readQueueSummaries({ poolIds: ["pool-a"] })).get("pool-a")
      ?.queueDepth,
  ).toBe(1);
  const all = (await (await h.get("/v1/jobs")).json()) as JobsSnapshot;
  expect(all.waiting.find((job) => job.id === second.id)).toMatchObject({
    poolId: "pool-b",
    position: 1,
  });
  const job = { pipelineSlug: "app", buildNumber: 12 };
  expect(
    (await h.post("/v1/jobs/cancel", { ...job, jobId: second.id }, 200)).status,
  ).toBe(404);
  expect((await h.post("/v1/jobs/retry-build", job, 200)).status).toBe(404);
  expect(
    await (
      await h.post(
        "/v1/jobs/reorder",
        { ...job, jobId: first.id, direction: "up" },
        200,
      )
    ).json(),
  ).toMatchObject({ moved: false, oldPosition: 1 });
  expect(h.calls.reprioritized).toEqual([]);

  h.liveSnapshot.recentFailed.push(
    makeJob({
      id: failedJob2Id,
      state: "failed",
      queueId: queueA,
      startedAt: 1_700_000_550_000,
    }),
  );
  const retry = await h.post(
    "/v1/jobs/retry",
    { ...job, jobId: failedJob2Id, highPriority: true },
    200,
  );
  expect(await retry.json()).toMatchObject({ retried: { priority: 100 } });

  Object.assign(source, { routingBackend: "shared" });
  await h.store.runBatch([
    { sql: "UPDATE pools SET routing_backend='shared'" },
  ]);
  const sync = async () => {
    await syncBuildkiteJobs(h.store, h.lease, h.liveSnapshot);
    const [rows] = await h.store.runBatch([
      {
        sql: "SELECT pool_id, buildkite_id FROM queue_receipts WHERE state='waiting'",
      },
    ]);
    return rows;
  };
  // Shared dispatch requires a unique key, even when the exact owner is known.
  expect(await sync()).toEqual([]);
  expect((await visible()).waiting).toMatchObject([
    { id: first.id, providerOnly: true },
  ]);
  await h.store.runBatch([
    { sql: "UPDATE pools SET queue_key='other' WHERE pool_id='pool-b'" },
  ]);
  h.liveSnapshot.waiting = [first, second];
  expect(await sync()).toEqual([{ pool_id: "pool-a", buildkite_id: first.id }]);
  // A stale receipt must not let the scoped caller see a foreign provider job.
  await h.store.runBatch([
    {
      sql: "UPDATE queue_receipts SET buildkite_id=$foreign WHERE buildkite_id=$own",
      args: { $foreign: second.id, $own: first.id },
    },
  ]);
  expect((await visible()).waiting.map((j) => j.id)).toEqual([first.id]);
  await h.store.runBatch([
    {
      sql: "UPDATE pools SET queue_id=$queue WHERE pool_id='pool-b'",
      args: { $queue: queueA },
    },
  ]);
  expect((await visible()).waiting).toEqual([]);

  // Fixed pools share a queue roster. Only a unique managed pod can own the run.
  await h.store.runBatch([
    {
      sql: `UPDATE pools SET routing_backend='buildkite', queue_key='ci-linux',
      cluster_id=(SELECT cluster_id FROM pools WHERE pool_id='pool-a')`,
    },
    {
      sql: `UPDATE capacity_policy SET scaling_json='{"mode":"fixed","fixedCount":1,"shutdownQuietMinutes":0,"runnerRefreshMinutes":null}' WHERE scope_kind='pool'`,
    },
  ]);
  Object.assign(source, { routingBackend: "buildkite" });
  Object.assign(other, { queueAgents: source.queueAgents });
  const assigned = h.liveSnapshot.running[0];
  if (!assigned) throw new Error("missing test job");
  assigned.queueId = queueA;
  first.agentId = agentAId;
  const running = { ...job, jobId: runningJobId };
  const fixed = await visible();
  expect(fixed.running).toMatchObject([
    { id: runningJobId, poolId: source.id, runnerId: "runner-1" },
  ]);
  expect(fixed.waiting).toEqual([]);
  expect(fixed.recentFailed).toEqual([]);
  expect(fixed.pools.map((pool) => pool.poolId)).toEqual([source.id]);
  const hidden = (await (
    await h.get("/v1/jobs?pool=pool-b", 100)
  ).json()) as JobsSnapshot;
  expect(hidden.running).toEqual([]);
  // A second managed match hidden by grants still blocks ownership.
  const original = other.current;
  Object.assign(other, { current: null });
  expect((await visible()).running).toEqual([]);
  Object.assign(other, { current: source.current });
  expect((await visible()).running).toEqual([]);
  expect((await h.post("/v1/jobs/cancel", running, 200)).status).toBe(404);
  Object.assign(other, { current: original });
  expect((await h.post("/v1/jobs/cancel", running, 200)).status).toBe(200);
  const replaced = await h.post(
    "/v1/jobs/cancel-and-replace",
    {
      ...running,
      poolId: source.id,
      runnerId: "runner-1",
    },
    200,
  );
  expect(replaced.status).toBe(202);
});

test("enforces CSRF and read-only / pool-grant restrictions on all job action routes", async () => {
  const h = await createTestHarness();
  // Missing CSRF rejected with 401.
  expect(
    (
      await h.post(
        "/v1/jobs/cancel",
        {
          jobId: runningJobId,
          pipelineSlug: "app",
          buildNumber: 12,
          poolId: "pool-a",
        },
        100,
        "",
      )
    ).status,
  ).toBe(401);
  // Read-only user gets 403 on mutations.
  expect(
    (
      await h.post(
        "/v1/jobs/cancel",
        {
          jobId: runningJobId,
          pipelineSlug: "app",
          buildNumber: 12,
          poolId: "pool-a",
        },
        300,
      )
    ).status,
  ).toBe(403);
  expect(
    (await h.post("/v1/jobs/start-runner", { poolId: "pool-a" }, 300)).status,
  ).toBe(403);
  expect(
    (await h.post("/v1/jobs/intake", { poolId: "pool-a", paused: true }, 300))
      .status,
  ).toBe(403);
  // Pool-a manager cannot mutate pool-b (404).
  expect(
    (await h.post("/v1/jobs/start-runner", { poolId: "pool-b" }, 200)).status,
  ).toBe(404);
});

function withExternalAgent(
  mixed: PoolSnapshot | undefined,
  paused = false,
  queue?: string,
): PoolSnapshot {
  const managed = mixed?.queueAgents?.[0];
  if (!mixed || !managed) throw new Error("missing mixed queue");
  return {
    ...mixed,
    queueAgents: [
      managed,
      {
        ...managed,
        id: crypto.randomUUID(),
        paused,
        ...(queue ? { queue } : {}),
        managed: false,
        activity: "idle",
        job: null,
      },
    ],
  };
}

test("cancel, cancel-and-replace, start-runner, and intake pause/resume execute and write audit logs", async () => {
  const h = await createTestHarness();

  // 1. Cancel waiting job
  const cancelRes = await h.post(
    "/v1/jobs/cancel",
    {
      jobId: waitingJob2Id,
      pipelineSlug: "app",
      buildNumber: 12,
      poolId: "pool-a",
      label: "Build",
    },
    200,
  );
  expect(cancelRes.status).toBe(200);
  expect(h.calls.canceled).toContainEqual({
    pipelineSlug: "app",
    buildNumber: 12,
    jobId: waitingJob2Id,
  });

  // 2. Cancel running job and replace runner
  const replaceRes = await h.post(
    "/v1/jobs/cancel-and-replace",
    {
      jobId: runningJobId,
      pipelineSlug: "app",
      buildNumber: 12,
      poolId: "pool-a",
      runnerId: "runner-1",
      label: "Unit tests",
    },
    200,
  );
  expect(replaceRes.status).toBe(202);
  const replaceBody = (await replaceRes.json()) as {
    canceled: boolean;
    operationId: string;
  };
  expect(replaceBody.canceled).toBe(true);
  expect(replaceBody.operationId).toBeTruthy();

  // 3. Start a runner now on pool-b (below maximum 3 -> scales from 0 occupied to 1)
  const startRes = await h.post(
    "/v1/jobs/start-runner",
    { poolId: "pool-b" },
    100,
  );
  expect(startRes.status).toBe(202);
  expect(await startRes.json()).toMatchObject({
    poolId: "pool-b",
    targetRunners: 1,
  });

  // 4. Pause and resume pool intake
  const pauseRes = await h.post(
    "/v1/jobs/intake",
    { poolId: "pool-a", paused: true },
    200,
  );
  expect(pauseRes.status).toBe(200);
  expect(await pauseRes.json()).toMatchObject({
    poolId: "pool-a",
    intakePaused: true,
    affectedAgents: [agentAId],
  });
  expect(h.calls.pausedAgents).toEqual([agentAId]);

  const pausedSnapshot = (await (
    await h.get("/v1/jobs?pool=pool-a", 200)
  ).json()) as JobsSnapshot;
  expect(pausedSnapshot.pools[0]?.intakePaused).toBe(true);
  expect(pausedSnapshot.waiting[0]?.waitingReason).toBe("Pool intake paused");

  // The managed runner remains held, but this direct queue now has
  // another connected agent outside the manager's control.
  h.pools[0] = withExternalAgent(h.pools[0]);
  const external: JobsSnapshot = await (
    await h.get("/v1/jobs?pool=pool-a", 200)
  ).json();
  expect(external.pools[0]?.intakePaused).toBe(true);
  expect(external.waiting[0]?.waitingReason).toBe("Waiting in Buildkite");

  h.restart();
  const resumeRes = await h.post(
    "/v1/jobs/intake",
    { poolId: "pool-a", paused: false },
    200,
  );
  expect(resumeRes.status).toBe(200);
  expect(h.calls.resumedAgents).toEqual([agentAId]);

  const activity = await readActivity(h.store, ["pool-a"]);
  const actions = activity.map((e) => e.action);
  expect(actions).toContain("cancel-job");
  expect(actions).toContain("replace-runner");
  expect(actions).toContain("pause-intake");
  expect(actions).toContain("resume-intake");
});

test("reorder supports up/down/top in place and cancel-and-requeue fallback with old/new position audit logs", async () => {
  const h = await createTestHarness({ inPlaceReorder: true });

  // In-place move-up
  const upRes = await h.post(
    "/v1/jobs/reorder",
    {
      jobId: waitingJob3Id,
      pipelineSlug: "app",
      buildNumber: 12,
      poolId: "pool-a",
      direction: "up",
    },
    200,
  );
  expect(upRes.status).toBe(200);
  expect(await upRes.json()).toEqual({
    moved: true,
    oldPosition: 3,
    newPosition: 2,
    priority: 6,
    fallbackUsed: false,
    newJobId: null,
    newJobUrl: null,
  });

  // Switch provider to reject in-place reprioritization
  h.setInPlaceReorder(false);
  const needsConfirmRes = await h.post(
    "/v1/jobs/reorder",
    {
      jobId: waitingJob3Id,
      pipelineSlug: "app",
      buildNumber: 12,
      poolId: "pool-a",
      direction: "top",
    },
    200,
  );
  expect(needsConfirmRes.status).toBe(409);
  expect(await needsConfirmRes.json()).toMatchObject({
    error: "reprioritize-requires-requeue",
    requiresFallback: true,
    oldPosition: 3,
    newPosition: 1,
    targetPriority: 11,
  });

  // Confirmed fallback executes cancel + requeue and logs old/new positions
  const fallbackRes = await h.post(
    "/v1/jobs/reorder",
    {
      jobId: waitingJob3Id,
      pipelineSlug: "app",
      buildNumber: 12,
      poolId: "pool-a",
      direction: "top",
      allowFallback: true,
    },
    200,
  );
  expect(fallbackRes.status).toBe(200);
  expect(await fallbackRes.json()).toMatchObject({
    moved: true,
    oldPosition: 3,
    newPosition: 1,
    priority: 11,
    fallbackUsed: true,
    newJobId: requeuedJobId,
  });

  const activity = await readActivity(h.store, ["pool-a"]);
  const reorderEntry = activity.find((e) => e.action === "reorder-job");
  expect(reorderEntry?.operation?.target).toMatchObject({
    oldPosition: 3,
    newPosition: 1,
    fallbackUsed: true,
    newJobId: requeuedJobId,
  });
});

test("retry and retry-build support normal and high priority retries and record audit entries", async () => {
  const h = await createTestHarness();
  // A later change to an unrelated key leaves A's direct jobs retryable.
  expect(
    await setPoolConfiguration(h.store, {
      poolId: "pool-b",
      revision: 0,
      actor: "100",
      now: 1_700_000_600_000,
      queue: { clusterId: "cluster", queueId: "other", queueKey: "other" },
    }),
  ).toBe("saved");

  const retrySingle = await h.post(
    "/v1/jobs/retry",
    {
      jobId: failedJob1Id,
      pipelineSlug: "app",
      buildNumber: 11,
      poolId: "pool-a",
      highPriority: true,
    },
    200,
  );
  expect(retrySingle.status).toBe(200);
  expect(await retrySingle.json()).toMatchObject({
    retried: {
      jobId: retriedJobId,
      originalJobId: failedJob1Id,
      highPriority: true,
      priority: 100,
    },
  });

  const retryAll = await h.post(
    "/v1/jobs/retry-build",
    {
      pipelineSlug: "app",
      buildNumber: 11,
      poolId: "pool-a",
      highPriority: false,
    },
    200,
  );
  expect(retryAll.status).toBe(200);
  const retryAllBody = (await retryAll.json()) as BuildkiteRetryBuildResult;
  expect(retryAllBody.retried.map((r) => r.originalJobId)).toEqual([
    failedJob1Id,
    failedJob2Id,
  ]);

  const activity = await readActivity(h.store, ["pool-a"]);
  expect(activity.some((e) => e.action === "retry-job")).toBe(true);
  expect(activity.some((e) => e.action === "retry-build")).toBe(true);
});

test("reusing a Buildkite queue never transfers past jobs or retry grants", async () => {
  // A drained and handed its queue to B between the two failures.
  const now = 1_700_000_575_000;
  const h = await createTestHarness({
    grants: "200:manager:pool-a,300:manager:pool-b",
    nowMs: now + 25_000,
  });
  await h.store.runBatch([
    {
      sql: "UPDATE runners SET state = 'deleted', deleted_at = $at",
      args: { $at: now },
    },
  ]);
  async function move(index: number, queueKey: string) {
    const pool = h.pools[index];
    if (!pool) throw new Error("Missing test pool");
    expect(
      await setPoolConfiguration(h.store, {
        poolId: pool.id,
        revision: 0,
        actor: "100",
        now,
        queue: { clusterId: "cluster", queueId: queueKey, queueKey },
      }),
    ).toBe("saved");
    h.pools[index] = {
      ...pool,
      queue: queueKey,
      current: null,
      queueAgents: [],
    };
  }
  await move(0, "ci-next");
  await move(1, "ci-linux");
  // This command never started. Its later cancellation cannot transfer it to B.
  h.liveSnapshot.recentFailed.push(
    makeJob({
      id: requeuedJobId,
      buildNumber: 11,
      state: "canceled",
      queuedAt: now - 1,
      finishedAt: now + 1,
    }),
  );
  const failures = async (user: number) =>
    (
      (await (await h.get("/v1/jobs", user)).json()) as JobsSnapshot
    ).recentFailed.map((job) => job.id);
  // Until provider history arrives, only the job after the handoff is attributable.
  expect(await failures(300)).toEqual([failedJob2Id]);
  await h.store.runBatch([
    {
      sql: `INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, started_at, finished_at, outcome, source)
      VALUES ($job, 'runner-1', 'pool-a', 'DE', 0, 1, 'failed', 'buildkite')`,
      args: { $job: failedJob1Id },
    },
  ]);
  expect(await failures(300)).toEqual([failedJob2Id]);
  expect(await failures(200)).toEqual([failedJob1Id]);
  expect(
    (await (await h.get("/v1/jobs", 200)).json()).recentFailed,
  ).toMatchObject([{ id: failedJob1Id, retryEligible: false }]);

  const build = { pipelineSlug: "app", buildNumber: 11 };
  const retry = (user: number, jobId = failedJob1Id) =>
    h.post("/v1/jobs/retry", { ...build, jobId }, user);
  expect((await retry(200)).status).toBe(404);
  expect((await retry(300)).status).toBe(404);
  expect((await retry(300, requeuedJobId)).status).toBe(404);
  expect(h.calls.retried).toEqual([]);
  expect((await h.post("/v1/jobs/retry-build", build, 300)).status).toBe(200);
  expect(h.calls.retriedBuilds[0]?.jobIds).toEqual([failedJob2Id]);

  // An overlapping route outside B's view also blocks the queue fallback.
  await h.store.runBatch([
    { sql: "UPDATE pools SET queue_key = 'ci-linux' WHERE pool_id = 'pool-a'" },
  ]);
  expect(await failures(300)).toEqual([]);

  // An earlier shared dispatch to A rules out attributing the second job by queue alone.
  await h.store.runBatch([
    { sql: "UPDATE pools SET queue_key = 'ci-next' WHERE pool_id = 'pool-a'" },
    {
      sql: "INSERT INTO queue_receipts (id, buildkite_id, pool_id) VALUES (1, $job, 'pool-a')",
      args: { $job: failedJob2Id },
    },
    {
      sql: `INSERT INTO runner_claims (claim_id, runner_id, job_id, pool_id, claimed_at, expires_at, dispatched_at)
           VALUES ('claim', 'runner-1', 1, 'pool-a', 1, 3, 2)`,
    },
  ]);
  expect(await failures(300)).toEqual([]);
  expect((await h.post("/v1/jobs/retry-build", build, 300)).status).toBe(404);
});

test.each(["creation", "move", "archive", "drain", "legacy"])(
  "queue fallback excludes failures before sole ownership by %s",
  async (boundary) => {
    const now = 1_700_000_575_000;
    const h = await createTestHarness({
      nowMs: now + 25_000,
      ...(boundary === "creation" ? { poolCreatedAt: now } : {}),
    });
    const queueId = "AAAAAAAA-0000-4000-8000-000000000011";
    const otherQueue = "00000000-0000-4000-8000-000000000012";
    const write = (sql: string, args?: Record<string, unknown>) =>
      h.store.runBatch([{ sql, args }]);
    const move = (revision: number, queueKey: string) =>
      setPoolConfiguration(h.store, {
        poolId: "pool-b",
        revision,
        actor: "100",
        now: now + revision,
        queue: {
          clusterId: "cluster",
          queueId: revision === 0 ? "gpu" : otherQueue,
          queueKey,
        },
      });
    if (boundary === "drain") {
      await write(
        `UPDATE runners SET pool_id='pool-b', state='deleted', deleted_at=$at,
        previous_queue_json=json_object('queueKey','ci-linux','queueId',$id)`,
        { $at: now, $id: otherQueue },
      );
    } else if (boundary !== "creation") {
      // A scoped manager cannot see B. It shared the key before leaving.
      await write(
        "UPDATE pools SET cluster_id='cluster', queue_key='ci-linux' WHERE pool_id='pool-b'",
      );
      if (boundary === "archive") {
        expect(await archivePool(h.store, "pool-b", 0, "100", now)).toBe(
          "archived",
        );
      } else {
        expect(await move(0, "ci-gpu")).toBe("saved");
        if (boundary === "legacy")
          await write(
            "UPDATE operations SET progress_json='{}' WHERE kind='pool-configuration'",
          );
      }
    }
    const build = { pipelineSlug: "app", buildNumber: 11 };
    const failures = async () =>
      (await (await h.get("/v1/jobs", 200)).json()).recentFailed;
    const retry = async () =>
      (await h.post("/v1/jobs/retry", { ...build, jobId: failedJob1Id }, 200))
        .status;
    expect(await failures()).toMatchObject([
      { id: failedJob2Id, retryEligible: true },
    ]);
    expect(await retry()).toBe(404);
    expect(
      (
        await h.post(
          "/v1/jobs/retry-build",
          { ...build, jobIds: [failedJob1Id] },
          200,
        )
      ).status,
    ).toBe(404);
    expect(h.calls.retried).toEqual([]);
    expect(h.calls.retriedBuilds).toEqual([]);

    // An exact UUID distinguishes A from B's identically named queue.
    if (boundary === "creation") return;
    await write("UPDATE pools SET queue_id=lower($id) WHERE pool_id='pool-a'", {
      $id: queueId,
    });
    if (boundary === "move") expect(await move(1, "ci-linux")).toBe("saved");
    const earlier = h.liveSnapshot.recentFailed[0];
    if (!earlier) throw new Error("Missing failed job");
    earlier.queueId = queueId;
    h.route.invalidateCache();
    if (boundary !== "legacy") {
      expect(await failures()).toContainEqual(
        expect.objectContaining({ id: earlier.id, retryEligible: true }),
      );
      expect(await retry()).toBe(200);
    }
    // Older audits had only the key. The same UUID still conflicts after a rename.
    if (boundary === "move")
      await write(
        "UPDATE operations SET progress_json=json_remove(progress_json,'$.previousQueueId') WHERE kind='pool-configuration'",
      );
    if (boundary === "archive")
      await write(
        "UPDATE pools SET queue_id=$id, queue_key='renamed' WHERE pool_id='pool-b'",
        { $id: queueId },
      );
    if (boundary === "drain")
      await write(
        "UPDATE runners SET previous_queue_json=json_object('queueKey','renamed','queueId',$id)",
        { $id: queueId },
      );
    expect(await retry()).toBe(404);
  },
);

test("oldest-wait threshold surfaces a queue-wait-high alert in computeAlerts", async () => {
  const h = await createTestHarness({ thresholdSeconds: 300 });
  const summaries = await h.route.readQueueSummaries({ allPools: true });
  const alerts = computeAlerts({
    pools: h.pools,
    facts: {
      heartbeatAt: 1_700_000_590_000,
      overdue: [],
      registration: [],
      quotaHold: false,
      databaseBytes: 1000,
    },
    budgets: [],
    queueSummaries: summaries,
    now: 1_700_000_600_000,
  });
  const waitAlert = alerts.find((a) => a.kind === "queue-wait-high");
  expect(waitAlert).toMatchObject({
    kind: "queue-wait-high",
    severity: "warning",
    poolId: "pool-a",
    link: "#/jobs?pool=pool-a",
    eventFingerprint: "queue-wait:pool-a:300",
  });

  // Advancing wait time keeps the exact same fingerprint so sustained waits do not reopen dismissed alerts.
  h.advance(120_000);
  h.route.invalidateCache();
  const laterSummaries = await h.route.readQueueSummaries({ allPools: true });
  const laterAlerts = computeAlerts({
    pools: h.pools,
    facts: {
      heartbeatAt: 1_700_000_710_000,
      overdue: [],
      registration: [],
      quotaHold: false,
      databaseBytes: 1000,
    },
    budgets: [],
    queueSummaries: laterSummaries,
    now: 1_700_000_720_000,
  });
  expect(
    laterAlerts.find((a) => a.kind === "queue-wait-high")?.eventFingerprint,
  ).toBe("queue-wait:pool-a:300");
});

test("rejects cross-pool spoofed poolId with 404 across cancel, cancel-and-replace, reorder, retry, and retry-build", async () => {
  const poolBRunningId = "00000000-0000-4000-8000-000000005001";
  const poolBFailedId = "00000000-0000-4000-8000-000000005002";
  const agentBId = "00000000-0000-4000-8000-000000002099";
  const nowMs = 1_700_000_600_000;

  const h = await createTestHarness({
    nowMs,
    pools: [
      makePoolSnapshot({ id: "pool-a", name: "Linux CI", queue: "ci-linux" }),
      makePoolSnapshot({
        id: "pool-b",
        name: "GPU CI",
        queue: "ci-gpu",
        inFlight: 1,
        effectiveOperatingMaximum: 2,
        queueAgents: [
          {
            id: agentBId,
            name: "gpu-01",
            connection: "connected",
            activity: "busy",
            paused: false,
            job: {
              id: poolBRunningId,
              label: "GPU run",
              startedAt: nowMs - 60_000,
              webUrl: null,
            },
            podId: "pod-b1",
            region: "DE",
            managed: true,
          },
        ],
        current: {
          agentsReadable: true,
          runners: [
            {
              id: "runner-b1",
              name: "gpu-01",
              state: "ready",
              release: "0.2.0",
              digest: null,
              pods: [
                {
                  id: "pod-b1",
                  region: "DE",
                  firstSeenAt: nowMs - 100_000,
                  status: "running",
                  containers: [
                    {
                      id: "cb-1",
                      name: "runner",
                      ready: true,
                      restarts: 0,
                      exitCode: null,
                    },
                  ],
                  agent: {
                    id: agentBId,
                    name: "gpu-01",
                    connection: "connected",
                    activity: "busy",
                    paused: false,
                    job: {
                      id: poolBRunningId,
                      label: "GPU run",
                      startedAt: nowMs - 60_000,
                      webUrl: null,
                    },
                  },
                  cpuCores: 1,
                  cpuLimitCores: 4,
                  ramBytes: 1024 ** 3,
                  ramLimitBytes: 8 * 1024 ** 3,
                  ephemeralBytes: null,
                  ephemeralLimitBytes: null,
                  egressBytesPerSecond: null,
                },
              ],
            },
          ],
        },
      }),
    ],
    live: {
      running: [
        makeJob({
          id: runningJobId,
          label: "Unit tests",
          state: "running",
          agentId: agentAId,
          agentName: "ci-01",
          startedAt: nowMs - 90_000,
        }),
        makeJob({
          id: poolBRunningId,
          label: "GPU run",
          state: "running",
          queue: "ci-gpu",
          agentQueryRules: ["queue=ci-gpu"],
          agentId: agentBId,
          agentName: "gpu-01",
          startedAt: nowMs - 60_000,
        }),
      ],
      waiting: [
        makeJob({
          id: waitingJob1Id,
          label: "Lint",
          priority: 10,
          queuedAt: nowMs - 400_000,
        }),
        makeJob({
          id: poolBJobId,
          label: "GPU train",
          queue: "ci-gpu",
          agentQueryRules: ["queue=ci-gpu"],
          queuedAt: nowMs - 30_000,
        }),
        makeJob({
          id: unmatchedJobId,
          label: "macOS build",
          queue: "ci-macos",
          agentQueryRules: ["queue=ci-macos"],
          queuedAt: nowMs - 50_000,
        }),
      ],
      recentFailed: [
        makeJob({
          id: failedJob1Id,
          buildNumber: 11,
          label: "Integration",
          state: "failed",
          queue: "ci-linux",
          agentQueryRules: ["queue=ci-linux"],
          finishedAt: nowMs - 30_000,
        }),
        makeJob({
          id: poolBFailedId,
          buildNumber: 11,
          label: "GPU test",
          state: "failed",
          queue: "ci-gpu",
          agentQueryRules: ["queue=ci-gpu"],
          finishedAt: nowMs - 20_000,
        }),
      ],
    },
  });

  // Pool-a manager (200) spoofs poolId: "pool-a" against pool-b jobs -> ALL 5 actions MUST fail with 404!
  expect(
    (
      await h.post(
        "/v1/jobs/cancel",
        {
          jobId: poolBRunningId,
          pipelineSlug: "app",
          buildNumber: 12,
          poolId: "pool-a",
        },
        200,
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await h.post(
        "/v1/jobs/cancel-and-replace",
        {
          jobId: poolBRunningId,
          pipelineSlug: "app",
          buildNumber: 12,
          poolId: "pool-a",
          runnerId: "runner-1",
        },
        200,
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await h.post(
        "/v1/jobs/reorder",
        {
          jobId: poolBJobId,
          pipelineSlug: "app",
          buildNumber: 12,
          poolId: "pool-a",
          direction: "top",
        },
        200,
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await h.post(
        "/v1/jobs/retry",
        {
          jobId: poolBFailedId,
          pipelineSlug: "app",
          buildNumber: 11,
          poolId: "pool-a",
        },
        200,
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await h.post(
        "/v1/jobs/retry-build",
        {
          pipelineSlug: "app",
          buildNumber: 11,
          poolId: "pool-a",
          jobIds: [poolBFailedId],
        },
        200,
      )
    ).status,
  ).toBe(404);
  expect(h.calls.canceled).toEqual([]);
  expect(h.calls.reprioritized).toEqual([]);
  expect(h.calls.retried).toEqual([]);
  expect(h.calls.retriedBuilds).toEqual([]);

  // Multi-pool build #11 retry-build by pool-a manager ONLY retries pool-a's job, never pool-b's job!
  const multiBuildRes = await h.post(
    "/v1/jobs/retry-build",
    {
      pipelineSlug: "app",
      buildNumber: 11,
    },
    200,
  );
  expect(multiBuildRes.status).toBe(200);
  expect(h.calls.retriedBuilds).toHaveLength(1);
  expect(h.calls.retriedBuilds[0]?.jobIds).toEqual([failedJob1Id]);

  // Unmatched jobs reject cleanly (404 for pool-scoped manager, 422 for all-pool admin).
  expect(
    (
      await h.post(
        "/v1/jobs/cancel",
        {
          jobId: unmatchedJobId,
          pipelineSlug: "app",
          buildNumber: 12,
        },
        200,
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await h.post(
        "/v1/jobs/cancel",
        {
          jobId: unmatchedJobId,
          pipelineSlug: "app",
          buildNumber: 12,
        },
        100,
      )
    ).status,
  ).toBe(422);
});

test("intake holds and external agents apply only on the resolved Buildkite queue during a move", async () => {
  const h = await createTestHarness();
  const source = "00000000-0000-4000-8000-000000000019";
  await h.store.runBatch([
    {
      sql: `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at, previous_queue_json)
      SELECT 'old', pool_id, 2, 'ci-02', 'app-old', release_digest, 'ready', 'seed-old', created_at,
        json_object('queueId',$source,'queueKey','old') FROM runners WHERE runner_id='runner-1'`,
      args: { $source: source },
    },
  ]);
  // Both jobs request the same tag, but the UUID places the second on the draining queue.
  h.liveSnapshot.waiting = [
    makeJob({}),
    makeJob({ id: waitingJob2Id, queueId: source }),
  ];
  await h.post("/v1/jobs/intake", { poolId: "pool-a", paused: true }, 200);
  expect(h.calls.pausedAgents).toEqual([agentAId]);
  const waiting = async () =>
    (await (await h.get("/v1/jobs", 200)).json()).waiting;
  expect(await waiting()).toMatchObject([
    { queue: "ci-linux", position: 1, waitingReason: "Pool intake paused" },
    { queue: "old", position: 1, waitingReason: "All runners busy" },
  ]);
  h.pools[0] = {
    ...withExternalAgent(h.pools[0], false, "old"),
    power: { off: true, remaining: 2 },
  };
  expect(await waiting()).toMatchObject([
    { waitingReason: "Pool intake paused" },
    { waitingReason: "Waiting in Buildkite" },
  ]);
});

test("intake shows finite Buildkite holds, skips repeat pauses and rechecks after expiry", async () => {
  const newAgentId = "00000000-0000-4000-8000-000000002055";
  const h = await createTestHarness();

  // 1. Initial pause sends explicit MAX_PAUSE_TIMEOUT_MINUTES (10,080m = 7 days).
  const pauseRes = await h.post(
    "/v1/jobs/intake",
    { poolId: "pool-a", paused: true },
    200,
  );
  expect(pauseRes.status).toBe(200);
  expect(h.calls.pauseRequests).toEqual([
    {
      agentId: agentAId,
      note: "magickites:intake-paused",
      timeoutInMinutes: MAX_PAUSE_TIMEOUT_MINUTES,
    },
  ]);

  // Mark agentA as paused in observed fleet state.
  const poolA = h.pools[0]!;
  h.pools[0] = {
    ...poolA,
    queueAgents: (poolA.queueAgents ?? []).map((a) => ({ ...a, paused: true })),
  };

  // A regular pass is one minute apart, plus provider latency.
  const confirmed = async () =>
    (await h.route.readQueueSummaries({ allPools: true })).get("pool-a")
      ?.intakePaused;
  h.advance(65_000);
  expect(await confirmed()).toBe(true);
  expect(await h.route.syncPausedIntake()).toEqual([]);
  expect(h.calls.pauseRequests).toHaveLength(1);

  // 3. A newly connected unpaused agent is paused with MAX_PAUSE_TIMEOUT_MINUTES while already-paused agentA is skipped.
  h.pools[0] = {
    ...h.pools[0]!,
    queueAgents: [
      ...(h.pools[0]!.queueAgents ?? []),
      {
        id: newAgentId,
        name: "ci-02",
        connection: "connected",
        activity: "idle",
        paused: false,
        job: null,
        podId: "pod-2",
        region: "DE",
        managed: true,
      },
    ],
  };

  const syncedNew = await h.route.syncPausedIntake();
  expect(syncedNew).toEqual([newAgentId]);
  expect(h.calls.pauseRequests).toEqual([
    {
      agentId: agentAId,
      note: "magickites:intake-paused",
      timeoutInMinutes: MAX_PAUSE_TIMEOUT_MINUTES,
    },
    {
      agentId: newAgentId,
      note: "magickites:intake-paused",
      timeoutInMinutes: MAX_PAUSE_TIMEOUT_MINUTES,
    },
  ]);

  const summary = async () =>
    (await (await h.get("/v1/jobs?pool=pool-a", 200)).json()).pools[0];
  // A successful pause cannot be extended. Even a stale status and a 422
  // on the next write must not move its confirmed expiry forward.
  const until = (await summary()).buildkiteHoldUntil;
  expect(until).toBe(1_700_000_600_000 + MAX_PAUSE_TIMEOUT_MINUTES * 60_000);
  h.advance(24 * 3_600_000);
  expect(await h.route.syncPausedIntake()).toEqual([]);
  expect(h.calls.pauseRequests).toHaveLength(2);
  expect((await summary()).buildkiteHoldUntil).toBe(until);
  h.advance(6 * 24 * 3_600_000);
  const write = h.routeOptions.buildkiteWrite;
  const pause = write.pauseAgent;
  let conflicts = 0;
  const client = new BuildkiteWriteClient({
    organization: "org",
    token: "fixture",
    fetch: async () => {
      conflicts++;
      return Response.json(
        { message: "Agent is already paused" },
        { status: 422 },
      );
    },
  });
  write.pauseAgent = client.pauseAgent.bind(client);
  h.pauseNotes.clear();
  expect(await h.route.syncPausedIntake()).toEqual([]);
  expect(conflicts).toBe(2);
  expect(await summary()).toMatchObject({
    intakePauseRequested: true,
    intakePaused: false,
    buildkiteHoldUntil: null,
  });
  if (!pause) throw new Error("missing pause fixture");
  write.pauseAgent = pause;
  await new Promise<void>((resolve) => setImmediate(resolve));
  await h.route.syncPausedIntake();
  expect((await summary()).intakePaused).toBe(true);
  expect(h.calls.pauseRequests).toHaveLength(4);

  // 5. Resuming clears intake pause and emits no further pause writes.
  const resumeRes = await h.post(
    "/v1/jobs/intake",
    { poolId: "pool-a", paused: false },
    200,
  );
  expect(resumeRes.status).toBe(200);
  expect(await h.route.syncPausedIntake()).toEqual([]);
  expect(h.calls.pauseRequests).toHaveLength(4);
});

test("intake respects operator pauses, unmanaged queue members and supervisors across restart", async () => {
  const h = await createTestHarness();
  const pool = h.pools[0];
  const agent = pool?.queueAgents?.[0];
  if (!pool || !agent) throw new Error("Missing queue agent");
  const other = "00000000-0000-4000-8000-000000002056";
  h.pools[0] = {
    ...pool,
    routingBackend: "shared",
    queueAgents: [
      agent,
      { ...agent, id: other, managed: false },
      { ...agent, id: "supervisor-runner-2", supervisor: "checked-in" },
    ],
  };
  const toggle = (paused: boolean) =>
    h.post("/v1/jobs/intake", { poolId: pool.id, paused }, 200);
  h.pauseNotes.set(agent.id, "operator");
  expect((await toggle(true)).status).toBe(200);
  expect(h.calls.pausedAgents).toEqual([]);
  h.restart();
  expect(await h.route.syncPausedIntake()).toEqual([]);
  h.pauseNotes.delete(agent.id);
  expect(await h.route.syncPausedIntake()).toEqual([agent.id]);
  // An operator resumes and pauses again between roster reads. The flag never changes.
  h.pools[0] = { ...pool, queueAgents: [{ ...agent, paused: true }] };
  h.pauseNotes.set(agent.id, null);
  h.advance(60_000);
  expect(await h.route.syncPausedIntake()).toEqual([]);
  const status = await (await h.get("/v1/jobs?pool=pool-a", 200)).json();
  expect(status.pools[0]).toMatchObject({
    intakePauseRequested: true,
    intakePaused: false,
    buildkiteHoldUntil: null,
  });
  expect((await toggle(false)).status).toBe(200);
  expect(h.calls.resumedAgents).toEqual([]);
  expect(h.pauseNotes.has(agent.id)).toBe(true);

  h.pools[0] = { ...pool, queueAgents: [{ ...agent, paused: true }] };
  h.restart();
  const snapshot = (await (
    await h.get("/v1/jobs?pool=pool-a", 200)
  ).json()) as JobsSnapshot;
  expect(snapshot.pools[0]?.intakePaused).toBe(false);
  expect(snapshot.waiting[0]?.waitingReason).not.toBe("Pool intake paused");

  // The stored runner has changed since this queue snapshot was taken.
  await h.store.runBatch([
    { sql: "UPDATE runners SET app_id = 'app-2' WHERE runner_id = 'runner-1'" },
  ]);
  h.pauseNotes.set(agent.id, "magickites:intake-paused");
  expect((await toggle(false)).status).toBe(200);
  expect(h.calls.resumedAgents).toEqual([]);
});

test("GitHub-only intake persists without waiting for Buildkite", async () => {
  const h = await createTestHarness({ listLiveJobs: false });
  await h.store.runBatch([
    {
      sql: `UPDATE pools SET routing_backend = 'github', org_slug = NULL, cluster_id = NULL,
        queue_id = NULL, queue_key = NULL, encrypted_agent_token = NULL WHERE pool_id = 'pool-a'`,
    },
  ]);
  h.pools[0] = makePoolSnapshot({
    id: "pool-a",
    name: "CI",
    queue: "github",
    routingBackend: "github",
    queueAgents: null,
    current: null,
  });
  h.routeOptions.buildkiteWrite = {};
  const toggle = async (paused: boolean) => {
    const response = await h.post(
      "/v1/jobs/intake",
      { poolId: "pool-a", paused },
      200,
    );
    expect(response.status).toBe(200);
    const result = await response.json();
    h.restart();
    const snapshot = await (await h.get("/v1/jobs", 200)).json();
    for (const summary of [result, snapshot.pools[0]]) {
      expect(summary.intakeResumePending).toBeUndefined();
      expect(summary.buildkiteHoldUntil).toBeUndefined();
      expect(summary.intakePaused).toBe(paused);
    }
  };
  await toggle(true);
  await toggle(false);
  expect(
    (await readActivity(h.store, ["pool-a"]))[0]?.operation?.target,
  ).toMatchObject({ paused: false, pendingResume: false });
});

function gateResumeCompletion(store: SqliteControlStore) {
  const started = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const batch = store.runBatch.bind(store);
  const gate = {
    writes: 0,
    async waitForStart(pass: Promise<unknown>) {
      await Promise.race([started.promise, pass]);
      expect(gate.writes).toBe(1);
    },
    release() {
      store.runBatch = batch;
      unblock.resolve();
    },
  };
  store.runBatch = async (statements) => {
    if (
      statements.some(
        ({ sql }) =>
          sql.includes("UPDATE operations") && sql.includes("pendingResume"),
      )
    ) {
      gate.writes++;
      started.resolve();
      await unblock.promise;
    }
    return batch(statements);
  };
  return gate;
}

test("intake retries a failed resume after restart and rechecks the pause owner", async () => {
  const h = await createTestHarness();
  const pool = h.pools[0];
  const agent = pool?.queueAgents?.[0];
  if (!pool || !agent) throw new Error("Missing queue agent");
  const other = "00000000-0000-4000-8000-000000002056";
  h.pools[0] = { ...pool, queueAgents: [agent, { ...agent, id: other }] };
  const toggle = (paused: boolean) =>
    h.post("/v1/jobs/intake", { poolId: pool.id, paused }, 200);
  expect((await toggle(true)).status).toBe(200);
  const status = h.buildkite.getAgentStatus;
  const budgets = new Set<AbortSignal | undefined>();
  h.buildkite.getAgentStatus = async (_, signal) => {
    budgets.add(signal);
    throw new Error("unavailable");
  };
  expect((await toggle(false)).status).toBe(200);
  expect(budgets.has(undefined)).toBe(false);
  expect(budgets.size).toBe(1);
  await h.route.syncPausedIntake();
  expect(budgets.size).toBe(2);
  expect(h.calls.resumedAgents).toEqual([]);
  h.pauseNotes.set(other, "operator");
  h.buildkite.getAgentStatus = status;
  h.restart();
  // Both background passes time out before SQLite finishes its single write.
  const deadline = new AbortController();
  const gate = gateResumeCompletion(h.store);
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
    deadline.signal,
  );
  try {
    const first = h.route.syncPausedIntake();
    await gate.waitForStart(first);
    const retry = h.route.syncPausedIntake();
    await new Promise<void>((resolve) => setImmediate(resolve));
    deadline.abort();
    await Promise.all([first, retry]);
  } finally {
    timeout.mockRestore();
    gate.release();
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(gate.writes).toBe(1);
  const live = await (await h.get("/v1/jobs", 200)).json();
  expect(live.pools[0].intakeResumePending).toBeUndefined();
  expect(h.calls.resumedAgents).toEqual([agent.id]);
  expect(h.pauseNotes.get(other)).toBe("operator");
  h.restart();
  h.buildkite.getAgentStatus = async () => {
    throw new Error("unavailable");
  };
  const snapshot = await (await h.get("/v1/jobs", 200)).json();
  expect(snapshot.pools[0].intakeResumePending).toBeUndefined();
  expect(
    (await readActivity(h.store, ["pool-a"]))[0]?.operation?.target,
  ).toMatchObject({ pendingResume: false, affectedAgents: [] });
});

test("late intake completion cannot clear a newer resume for the same pool", async () => {
  const h = await createTestHarness();
  h.pauseNotes.set(agentAId, "magickites:intake-paused");
  const resume = () =>
    h.post("/v1/jobs/intake", { poolId: "pool-a", paused: false }, 200);
  const status = h.buildkite.getAgentStatus;
  let available = false;
  h.buildkite.getAgentStatus = async (agent) => {
    if (!available) throw new Error("unavailable");
    return status(agent);
  };
  expect((await resume()).status).toBe(200);
  available = true;
  const gate = gateResumeCompletion(h.store);
  const completion = h.route.syncPausedIntake();
  try {
    await gate.waitForStart(completion);
    available = false;
    expect((await resume()).status).toBe(200);
  } finally {
    gate.release();
  }
  await completion;
  expect(
    (await readActivity(h.store, ["pool-a"]))
      .slice(0, 2)
      .map((entry) => entry.operation?.target),
  ).toMatchObject([{ pendingResume: true }, { pendingResume: false }]);
  const snapshot = await (await h.get("/v1/jobs", 200)).json();
  expect(snapshot.pools[0].intakeResumePending).toBe(true);
});

test("a rolling queue keeps old jobs scoped and retries intake discovery across both queues", async () => {
  const h = await createTestHarness();
  await setFleetCapacity(h.store, {
    applicationQuota: 4,
    fleetCeiling: 4,
    expectedRevision: 0,
    actorId: "100",
    now: 1,
  });
  expect(
    await setPoolConfiguration(h.store, {
      poolId: "pool-a",
      revision: 1,
      actor: "100",
      now: 2,
      queue: {
        clusterId: "00000000-0000-4000-8000-000000000010",
        queueId: "next",
        queueKey: "next-key",
      },
      token: new Uint8Array([1]),
      rollQueue: true,
    }),
  ).toBe("saved");
  await h.store.runBatch([
    {
      sql: `INSERT INTO runners (runner_id,pool_id,slot,planned_name,app_id,release_digest,state,create_request_key,created_at)
      VALUES ('new','pool-a',2,'ci-02','app-new','digest','ready','next',2)`,
    },
  ]);
  const old = await h.buildkite.getAgent(agentAId);
  let next = {
    ...old,
    id: "agent-new",
    queue: "next-key",
    bunnyAppId: "app-new",
  };
  let source: "visible" | "failed" | "omitted" = "visible";
  h.buildkite.getAgent = async (id) => {
    if (id !== agentAId) return next;
    if (source === "omitted") throw new ProviderError("unavailable");
    return old;
  };
  h.routeOptions.readPools = createFleetReader({
    store: h.store,
    now: () => h.routeOptions.now?.() ?? 0,
    bunny: {
      getOverview: async () => {
        throw new Error("Bunny offline");
      },
    },
    buildkite: {
      ...h.buildkite,
      listAgents: async (id) => {
        if (id === "next") return [next];
        if (source === "failed") throw new ProviderError("unavailable");
        return source === "omitted" ? [] : [old];
      },
    },
  });
  const destinationJob = "00000000-0000-4000-8000-000000001013";
  const onNext = { queue: "next-key", agentQueryRules: ["queue=next-key"] };
  h.liveSnapshot.waiting.push(
    makeJob({
      ...onNext,
      id: "00000000-0000-4000-8000-000000001012",
      priority: 2,
    }),
    makeJob({ ...onNext, id: destinationJob, priority: 1 }),
  );
  const jobs = (await (await h.get("/v1/jobs", 200)).json()) as JobsSnapshot;
  expect(jobs.waiting.find((j) => j.id === waitingJob1Id)?.position).toBe(1);
  expect(jobs.waiting.find((j) => j.queue === "next-key")?.position).toBe(1);
  const moveUp = async (jobId: string) =>
    (
      await h.post(
        "/v1/jobs/reorder",
        {
          jobId,
          poolId: "pool-a",
          pipelineSlug: "app",
          buildNumber: 12,
          direction: "up",
        },
        200,
      )
    ).json();
  expect(await moveUp(waitingJob3Id)).toMatchObject({
    oldPosition: 3,
    newPosition: 2,
    priority: 6,
  });
  expect(await moveUp(destinationJob)).toMatchObject({
    oldPosition: 2,
    newPosition: 1,
    priority: 3,
  });
  expect(jobs.running[0]).toMatchObject({
    poolId: "pool-a",
    queue: "ci-linux",
    runnerId: "runner-1",
  });
  const toggle = (paused: boolean) =>
    h.post("/v1/jobs/intake", { poolId: "pool-a", paused }, 200);
  await toggle(true);
  expect(h.calls.pausedAgents.toSorted()).toEqual([agentAId, next.id]);
  source = "failed";
  h.advance(10_001);
  // An inconclusive registration, status or final confirmation must not be
  // cached as a completed check while only the destination is readable.
  const status = h.buildkite.getAgentStatus;
  const directAgent = h.buildkite.getAgent;
  h.buildkite.getAgent = async (...args) => ({
    ...(await directAgent(...args)),
    connectionState: "unknown",
  });
  expect(await (await toggle(false)).json()).toMatchObject({
    affectedAgents: [],
    intakeResumePending: true,
  });
  h.buildkite.getAgent = directAgent;
  let reads = 0;
  h.buildkite.getAgentStatus = async (...args) => {
    const current = await status(...args);
    return ++reads === 2 ? current : { ...current, connectionState: "unknown" };
  };
  expect(await h.route.syncPausedIntake()).toEqual([]);
  expect(await h.route.syncPausedIntake()).toEqual([]);
  expect(reads).toBe(3);
  h.buildkite.getAgentStatus = status;
  expect(await h.route.syncPausedIntake()).toEqual([next.id]);
  expect(h.calls.resumedAgents).toEqual([next.id]);
  let repeatChecks = 0;
  h.buildkite.getAgentStatus = async (...args) => {
    repeatChecks++;
    return status(...args);
  };
  await h.route.syncPausedIntake();
  await h.route.syncPausedIntake();
  h.advance(10_001); // A refreshed partial roster still names the same agent.
  await h.route.syncPausedIntake();
  expect(repeatChecks).toBe(0);
  h.buildkite.getAgentStatus = status;
  h.restart();
  source = "visible";
  h.advance(10_001);
  h.pauseNotes.set(agentAId, "operator");
  await h.route.syncPausedIntake();
  expect(h.calls.resumedAgents).toEqual([next.id]);
  expect(h.pauseNotes.get(agentAId)).toBe("operator");
  h.pauseNotes.delete(agentAId);
  await toggle(true);
  h.pauseNotes.set(next.id, "operator");
  await toggle(false);
  expect(h.calls.resumedAgents).toEqual([next.id, agentAId]);
  expect(h.pauseNotes.get(next.id)).toBe("operator");

  // Only the destination is visible during the request. The background
  // pass picks up the source later, even after the initial hold has expired.
  h.pauseNotes.delete(next.id);
  source = "failed";
  h.advance(10_001);
  expect((await (await toggle(true)).json()).affectedAgents).toEqual([next.id]);
  source = "visible";
  h.advance(MAX_PAUSE_TIMEOUT_MINUTES * 60_000 + 1);
  const expired = next.id;
  h.pauseNotes.delete(expired);
  next = { ...next, id: "replacement" };
  expect((await h.route.syncPausedIntake()).toSorted()).toEqual([
    agentAId,
    next.id,
  ]);
  const audit = (await readActivity(h.store, ["pool-a"]))[0]?.operation?.target;
  expect(audit).not.toHaveProperty(["pauseLookupUntil", expired]);
  expect(audit).toMatchObject({
    pauseLookupUntil: {
      [agentAId]: expect.any(Number),
      [next.id]: expect.any(Number),
    },
  });
  h.restart();
  source = "omitted";
  h.advance(10_001);
  // Repeating pause while the source is hidden must retain its lookup ID.
  expect((await (await toggle(true)).json()).affectedAgents).toEqual([]);
  h.restart();
  expect(await (await toggle(false)).json()).toMatchObject({
    affectedAgents: [next.id],
    intakeResumePending: true,
  });
  expect(h.pauseNotes.get(agentAId)).toBe("magickites:intake-paused");
  h.restart();
  const direct: string[] = [];
  h.buildkite.getAgent = async (id) => {
    direct.push(id);
    return id === agentAId ? old : next;
  };
  await h.route.syncPausedIntake();
  expect(direct).toContain(agentAId);
  expect(
    (await readActivity(h.store, ["pool-a"]))[0]?.operation?.target,
  ).toMatchObject({ pendingResume: true });
  source = "visible";
  h.advance(10_001);
  await h.route.syncPausedIntake();
  expect(h.calls.resumedAgents).toEqual([expired, agentAId, next.id, agentAId]);
  expect(
    (await readActivity(h.store, ["pool-a"]))[0]?.operation?.target,
  ).toMatchObject({ pendingResume: false });
});

test("resume discovers held agents after an empty stale queue and restart", async () => {
  const h = await createTestHarness();
  const pool = h.pools[0];
  if (!pool) throw new Error("Missing pool");
  const toggle = (paused: boolean) =>
    h.post("/v1/jobs/intake", { poolId: pool.id, paused }, 200);
  expect((await toggle(true)).status).toBe(200);
  const observationStale = { observedAt: 1, ageMs: 1000 };
  h.pools[0] = {
    ...pool,
    queueAgents: [],
    queueAgentsStale: true,
    observationStale,
  };
  expect((await toggle(false)).status).toBe(200);
  await h.route.syncPausedIntake();
  h.restart();
  // Only Bunny remains stale. The new queue can now release the held agent.
  h.pools[0] = { ...pool, observationStale };
  await h.route.syncPausedIntake();
  expect(h.calls.resumedAgents).toEqual([agentAId]);
});

const rosterRegistration = (id: string) => ({
  id,
  name: "ci-01",
  queue: "ci-linux",
  connection_state: "connected",
  meta_data: ["bunny-app-id=app-1"],
});

test("resume confirms a missing registration before clearing its pending notice", async () => {
  const h = await createTestHarness();
  const pool = h.pools[0];
  if (!pool) throw new Error("Missing pool");
  h.pauseNotes.set(agentAId, "magickites:intake-paused");
  const status = h.buildkite.getAgentStatus;
  h.buildkite.getAgentStatus = async () => {
    throw new ProviderError("unavailable");
  };
  const response = await h.post(
    "/v1/jobs/intake",
    { poolId: pool.id, paused: false },
    200,
  );
  expect((await response.json()).intakeResumePending).toBe(true);
  h.buildkite.getAgentStatus = status;

  const reads: string[] = [];
  const get = h.buildkite.getAgent;
  h.buildkite.getAgent = async (id, signal) => {
    reads.push(id);
    if (!signal) throw new Error("missing worker deadline");
    if (reads.length === 1) throw new ProviderError("unavailable", 503);
    if (reads.length === 2) return get(id, signal);
    throw new ProviderError("not-found", 404);
  };
  h.pools[0] = { ...pool, queueAgents: [], queueAgentsStale: true };
  await h.route.syncPausedIntake();
  expect(reads).toEqual([]);
  h.pools[0] = { ...pool, queueAgents: [] };
  await h.route.syncPausedIntake();
  await h.route.syncPausedIntake();
  const target = async () =>
    (await readActivity(h.store, [pool.id]))[0]?.operation?.target;
  expect(await target()).toMatchObject({ pendingResume: true });
  await h.route.syncPausedIntake();
  expect(await target()).toMatchObject({ pendingResume: false });
  expect(reads).toEqual([agentAId, agentAId, agentAId]);
  expect(h.calls.resumedAgents).toEqual([]);
  const live = await (await h.get("/v1/jobs", 200)).json();
  expect(live.pools[0].intakeResumePending).toBeUndefined();
});

test("resume survives an incomplete Buildkite listing and finds the held agent on page six", async () => {
  const h = await createTestHarness();
  h.pauseNotes.set(agentAId, "magickites:intake-paused");
  const early = "00000000-0000-4000-8000-000000002055";
  h.pauseNotes.set(early, "magickites:intake-paused");
  const last = Promise.withResolvers<Response>();
  let attempts = 0;
  const client = new BuildkiteReadClient({
    organization: "org",
    token: "fixture",
    fetch: async (url) => {
      const page = Number(url.searchParams.get("page"));
      if (page === 6)
        return ++attempts === 1 ? Response.json({}) : last.promise;
      const next = new URL(url);
      next.searchParams.set("page", String(page + 1));
      return Response.json(page === 1 ? [rosterRegistration(early)] : [], {
        headers: { Link: `<${next}>; rel="next"` },
      });
    },
  });
  h.routeOptions.readPools = createFleetReader({
    store: h.store,
    now: () => h.routeOptions.now?.() ?? 0,
    bunny: {
      getOverview: async () => {
        throw new Error("Bunny offline");
      },
    },
    buildkite: { ...h.buildkite, listAgents: client.listAgents.bind(client) },
  });
  await h.post("/v1/jobs/intake", { poolId: "pool-a", paused: false }, 200);
  expect(
    (await readActivity(h.store, ["pool-a"]))[0]?.operation?.target,
  ).toMatchObject({ pendingResume: true });
  expect(h.calls.resumedAgents).toEqual([early]);
  h.restart();
  h.advance(10_001);
  await h.route.syncPausedIntake();
  expect(attempts).toBe(2);
  h.advance(10_001);
  await h.route.syncPausedIntake();
  expect(attempts).toBe(2);
  last.resolve(Response.json([rosterRegistration(agentAId)]));
  await new Promise<void>((resolve) => setImmediate(resolve));
  await h.route.syncPausedIntake();
  expect(h.calls.resumedAgents).toEqual([early, agentAId]);
});

test("only the latest intake request can act on a delayed roster and claim the write", async () => {
  const h = await createTestHarness();
  h.pauseNotes.set(agentAId, "magickites:intake-paused");
  const roster = Promise.withResolvers<PoolSnapshot[]>();
  const requests: Promise<Response>[] = [];
  const start = async (paused: boolean) => {
    const started = Promise.withResolvers<void>();
    h.routeOptions.readPools = () => {
      started.resolve();
      return roster.promise;
    };
    requests.push(h.post("/v1/jobs/intake", { poolId: "pool-a", paused }, 200));
    await started.promise;
  };
  await start(true);
  await start(false);
  await start(false);
  roster.resolve(h.pools);
  const results = await Promise.all(
    requests.map(async (request) => (await request).json()),
  );
  expect(results.map((result) => result.affectedAgents)).toEqual([
    [],
    [],
    [agentAId],
  ]);
  expect(h.calls.resumedAgents).toEqual([agentAId]);
  const audit = await readActivity(h.store, ["pool-a"]);
  expect(
    audit
      .filter((entry) => entry.action.endsWith("-intake"))
      .map((entry) => entry.operation?.target),
  ).toMatchObject([
    { paused: false, affectedAgents: [agentAId], pendingResume: false },
    { paused: false, affectedAgents: [] },
    { paused: true, affectedAgents: [] },
  ]);
});

test("a slow pause cannot overwrite a later resume after restart", async () => {
  const h = await createTestHarness();
  const toggle = (paused: boolean) =>
    h.post("/v1/jobs/intake", { poolId: "pool-a", paused }, 200);
  const started = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const status = h.buildkite.getAgentStatus;
  h.buildkite.getAgentStatus = async (agent) => {
    started.resolve();
    await unblock.promise;
    return status(agent);
  };
  const pause = toggle(true);
  await started.promise;
  try {
    expect((await toggle(false)).status).toBe(200);
  } finally {
    unblock.resolve();
  }
  expect(await (await pause).json()).toMatchObject({ intakePaused: false });
  h.restart();
  await h.route.syncPausedIntake();
  expect(h.calls.pausedAgents).toEqual([]);
  const snapshot = await (await h.get("/v1/jobs?pool=pool-a", 200)).json();
  expect(snapshot.pools[0].intakePaused).toBe(false);
});

test("intake skips a runner removed during the provider status read", async () => {
  const h = await createTestHarness();
  const read = h.buildkite.getAgentStatus;
  h.buildkite.getAgentStatus = async (agent) => {
    const status = await read(agent);
    await markRunnerAppMissing(
      h.store,
      h.lease,
      "runner-1",
      "app-1",
      1_700_000_600_000,
    );
    return status;
  };
  expect(
    (await h.post("/v1/jobs/intake", { poolId: "pool-a", paused: true }, 200))
      .status,
  ).toBe(200);
  expect(h.calls.pausedAgents).toEqual([]);
});

test.each(["operator", "retired", "slow", "late operator"])(
  "resume checks both owners on delayed intake reads (%s)",
  async (change) => {
    const h = await createTestHarness();
    h.pauseNotes.set(agentAId, "magickites:intake-paused");
    const batch = h.store.runBatch.bind(h.store);
    let lookups = 0;
    h.store.runBatch = async (statements) => {
      const rows = await batch(statements);
      if (
        statements.some(
          ({ args }) => args?.$app === "app-1" && args.$pool === "pool-a",
        )
      ) {
        lookups++;
        if (change === "operator") h.pauseNotes.set(agentAId, "operator");
        if (
          lookups === 2 &&
          (change === "slow" || change === "late operator")
        ) {
          if (change === "late operator")
            h.pauseNotes.set(agentAId, "operator");
          h.advance(1_000);
        }
      }
      return rows;
    };
    const read = h.buildkite.getAgentStatus;
    let reads = 0;
    h.buildkite.getAgentStatus = async (agent, signal) => {
      const status = await read(agent, signal);
      if (++reads === 2 && change === "retired")
        await markRunnerAppMissing(
          h.store,
          h.lease,
          "runner-1",
          "app-1",
          1_700_000_600_000,
        );
      return status;
    };
    const result = await h.post(
      "/v1/jobs/intake",
      { poolId: "pool-a", paused: false },
      200,
    );
    const summary = await result.json();
    expect(summary).toMatchObject({ affectedAgents: [] });
    expect(h.calls.resumedAgents).toEqual([]);
    expect(h.pauseNotes.get(agentAId)).toBe(
      change.endsWith("operator") ? "operator" : "magickites:intake-paused",
    );
    expect(reads).toBe(2);
    if (change === "slow" || change === "late operator") {
      expect(
        (await readActivity(h.store, ["pool-a"]))[0]?.operation?.target,
      ).toMatchObject({ pendingResume: true });
      expect(summary).toMatchObject({
        intakePaused: false,
        intakeResumePending: true,
      });
      h.restart();
      lookups = 0;
      await h.route.syncPausedIntake();
      if (change === "slow") {
        lookups = 0;
        const snapshot = (await (
          await h.get("/v1/jobs", 200)
        ).json()) as JobsSnapshot;
        expect(snapshot.pools[0]?.intakeResumePending).toBe(true);
        await new Promise<void>((resolve) => setImmediate(resolve));
        await h.route.syncPausedIntake();
      }
      const snapshot = (await (
        await h.get("/v1/jobs", 200)
      ).json()) as JobsSnapshot;
      expect(snapshot.pools[0]?.intakeResumePending).toBeUndefined();
      expect(h.calls.resumedAgents).toEqual(
        change === "slow" ? [agentAId] : [],
      );
    }
  },
);

test("a blocked intake read cannot outlive the request and write a late pause", async () => {
  const h = await createTestHarness();
  const controller = new AbortController();
  const gate = Promise.withResolvers<void>();
  const status = h.buildkite.getAgentStatus;
  let budget: AbortSignal | undefined;
  h.buildkite.getAgentStatus = async (agent, signal) => {
    budget = signal;
    controller.abort();
    if (signal) await gate.promise;
    return status(agent);
  };
  try {
    const result = await h.post(
      "/v1/jobs/intake",
      { poolId: "pool-a", paused: true },
      200,
      "valid-csrf",
      controller.signal,
    );
    expect(result.status).toBe(200);
    expect(budget?.aborted).toBe(true);
  } finally {
    gate.resolve();
  }
  h.buildkite.getAgentStatus = status;
  await h.post("/v1/jobs/intake", { poolId: "pool-a", paused: false }, 200);
  expect(h.calls.pausedAgents).toEqual([]);
});

test("per-pool oldest-wait alert threshold persists via POST /v1/jobs/wait-threshold and drives computeAlerts", async () => {
  const h = await createTestHarness({ thresholdSeconds: 300 });

  // Read-only forbidden (403), cross-pool manager 404.
  expect(
    (
      await h.post(
        "/v1/jobs/wait-threshold",
        { poolId: "pool-a", thresholdSeconds: 600 },
        300,
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await h.post(
        "/v1/jobs/wait-threshold",
        { poolId: "pool-b", thresholdSeconds: 600 },
        200,
      )
    ).status,
  ).toBe(404);

  // Raise pool-a threshold to 600s (> 400s wait) -> alert clears.
  const updateRes = await h.post(
    "/v1/jobs/wait-threshold",
    { poolId: "pool-a", thresholdSeconds: 600 },
    200,
  );
  expect(updateRes.status).toBe(200);
  expect(await updateRes.json()).toEqual({
    poolId: "pool-a",
    oldestWaitAlertThresholdSeconds: 600,
  });

  const jobsAfter = (await (
    await h.get("/v1/jobs?pool=pool-a", 200)
  ).json()) as JobsSnapshot;
  expect(jobsAfter.pools[0]?.oldestWaitAlertThresholdSeconds).toBe(600);
  expect(jobsAfter.pools[0]?.waitThresholdExceeded).toBe(false);

  const summaries = await h.route.readQueueSummaries({ allPools: true });
  const alerts = computeAlerts({
    pools: h.pools,
    facts: {
      heartbeatAt: 1_700_000_590_000,
      overdue: [],
      registration: [],
      quotaHold: false,
      databaseBytes: 1000,
    },
    budgets: [],
    queueSummaries: summaries,
    now: 1_700_000_600_000,
  });
  expect(
    alerts.find((a) => a.kind === "queue-wait-high" && a.poolId === "pool-a"),
  ).toBeUndefined();

  const activity = await readActivity(h.store, ["pool-a"]);
  expect(activity.some((e) => e.action === "set-wait-threshold")).toBe(true);
});

test("reorder cancel-and-requeue partial failure returns structured 502 and records audit entry", async () => {
  const h = await createTestHarness({
    inPlaceReorder: false,
    requeueFail: true,
  });
  const res = await h.post(
    "/v1/jobs/reorder",
    {
      jobId: waitingJob3Id,
      pipelineSlug: "app",
      buildNumber: 12,
      poolId: "pool-a",
      direction: "top",
      allowFallback: true,
    },
    200,
  );
  expect(res.status).toBe(502);
  expect(await res.json()).toMatchObject({
    error: "reorder-requeue-failed",
    canceled: true,
    oldPosition: 3,
    newPosition: 1,
  });
  const activity = await readActivity(h.store, ["pool-a"]);
  const entry = activity.find((e) => e.action === "reorder-job");
  expect(entry?.operation?.target).toMatchObject({
    canceled: true,
    requeueFailed: true,
  });
});

test("failing live job reads back off, alert only once they repeat, and recover", async () => {
  let reads = 0;
  let failure: ProviderError | null = new ProviderError("unavailable");
  const h = await createTestHarness({
    listLiveJobs: async () => {
      reads++;
      if (failure) throw failure;
      return h.liveSnapshot;
    },
  });
  const poll = async () => (await h.get("/v1/jobs", 100)).status;
  expect(await poll()).toBe(503);
  expect(h.route.liveJobsAlert()).toBeNull();
  // Each poll inside the backoff reuses the failure without calling Buildkite.
  h.advance(14_999);
  expect(await poll()).toBe(503);
  expect(await h.route.readQueueSummaries({ allPools: true })).toEqual(
    new Map(),
  );
  expect(reads).toBe(1);
  h.advance(1);
  expect(await poll()).toBe(503);
  expect(reads).toBe(2);
  h.advance(30_000);
  expect(await poll()).toBe(503);
  expect(reads).toBe(3);
  expect(h.route.liveJobsAlert()).toEqual({ kind: "unavailable" });
  // Missing access waits the longest backoff, then a working token clears it.
  h.advance(60_000);
  failure = new ProviderError("not-found", 200);
  expect(await poll()).toBe(503);
  expect(h.route.liveJobsAlert()).toEqual({ kind: "not-found", status: 200 });
  h.advance(299_999);
  expect(await poll()).toBe(503);
  expect(reads).toBe(4);
  failure = null;
  h.advance(1);
  expect(await poll()).toBe(200);
  expect(reads).toBe(5);
  expect(h.route.liveJobsAlert()).toBeNull();
});

test("live job reads keep the Buildkite client as the method receiver", async () => {
  const h = await createTestHarness({
    // Like BuildkiteReadClient, the method needs its object.
    async listLiveJobs(this: unknown) {
      if (this === undefined) throw new TypeError("unbound listLiveJobs");
      return h.liveSnapshot;
    },
  });
  expect((await h.get("/v1/jobs", 100)).status).toBe(200);
});

test("a GraphQL quota pause shows the last snapshot but claims wait, and job actions read through any backoff", async () => {
  const forced: (boolean | undefined)[] = [];
  let failure: ProviderError | null = null;
  const h = await createTestHarness({
    listLiveJobs: async ({ force } = {}) => {
      forced.push(force);
      if (failure && !force) throw failure;
      return h.liveSnapshot;
    },
  });
  const waiting = async () =>
    (await (await h.get("/v1/jobs", 100)).json()).waiting.length;
  expect(await waiting()).toBeGreaterThan(0);
  failure = new ProviderError("rate-limited", undefined, 120_000);
  h.advance(15_000);
  // The Jobs page keeps the last snapshot during the pause.
  expect(await waiting()).toBeGreaterThan(0);
  expect(forced).toEqual([false, false]);
  // Claims, the control loop and oldest-wait alerts never act on it.
  await expect(h.route.readLiveJobs()).rejects.toMatchObject({ status: 503 });
  expect(await h.route.readQueueSummaries({ allPools: true })).toEqual(
    new Map(),
  );
  // A job action still reads Buildkite, which refreshes the snapshot.
  expect(await h.route.readLiveJobs(undefined, true)).toBe(h.liveSnapshot);
  expect(forced).toEqual([false, false, true]);
  // The last snapshot is shown for at most five minutes past its expiry.
  h.advance(315_000);
  expect((await h.get("/v1/jobs", 100)).status).toBe(503);
  // A transient failure's backoff doesn't hold back job actions either.
  failure = new ProviderError("unavailable");
  h.advance(300_000);
  expect((await h.get("/v1/jobs", 100)).status).toBe(503);
  expect(await h.route.readLiveJobs(undefined, true)).toBe(h.liveSnapshot);
  expect(forced).toEqual([false, false, true, false, false, true]);
});

test("aborting one caller on GET /v1/jobs does not abort a concurrent caller sharing the in-flight live jobs fetch", async () => {
  let resolveFetch!: (value: BuildkiteLiveJobsSnapshot) => void;
  let receivedSignal: AbortSignal | undefined;
  let callsCount = 0;
  const h = await createTestHarness({
    listLiveJobs: (opts) => {
      callsCount++;
      receivedSignal = opts?.signal;
      return new Promise<BuildkiteLiveJobsSnapshot>((resolve) => {
        resolveFetch = resolve;
      });
    },
  });

  const acA = new AbortController();
  const reqA = h.route(
    new Request("https://ci.example.test/v1/jobs", {
      headers: { "X-Test-User": "100" },
      signal: acA.signal,
    }),
  );
  const reqB = h.route(
    new Request("https://ci.example.test/v1/jobs", {
      headers: { "X-Test-User": "100" },
    }),
  );

  // Let both callers attach to the shared in-flight fetch, then abort caller A.
  await Bun.sleep(10);
  acA.abort();
  expect(receivedSignal?.aborted).toBe(false);

  resolveFetch(h.liveSnapshot);
  const [resA, resB] = await Promise.all([reqA, reqB]);
  expect(callsCount).toBe(1);
  expect(resA.status).toBe(503);
  expect(resB.status).toBe(200);
  const bodyB = (await resB.json()) as JobsSnapshot;
  expect(bodyB.running).toHaveLength(1);
});

test("pre-aborted caller skips starting shared live fetch and caller disconnect before fetch failure emits no unhandledRejection", async () => {
  let rejectFetch!: (error: Error) => void;
  let callsCount = 0;
  const h = await createTestHarness({
    listLiveJobs: () => {
      callsCount++;
      return new Promise<BuildkiteLiveJobsSnapshot>((_resolve, reject) => {
        rejectFetch = reject;
      });
    },
  });

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    // 1. Pre-aborted signal rejects immediately without starting a provider fetch.
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await h.route(
      new Request("https://ci.example.test/v1/jobs", {
        headers: { "X-Test-User": "100" },
        signal: preAborted.signal,
      }),
    );
    expect(preRes.status).toBe(503);
    expect(callsCount).toBe(0);

    // 2. Caller aborts while shared fetch is in flight, and shared fetch later rejects -> zero unhandledRejection.
    const midAbort = new AbortController();
    const pending = h.route(
      new Request("https://ci.example.test/v1/jobs", {
        headers: { "X-Test-User": "100" },
        signal: midAbort.signal,
      }),
    );
    await Bun.sleep(10);
    expect(callsCount).toBe(1);
    midAbort.abort();
    const midRes = await pending;
    expect(midRes.status).toBe(503);

    rejectFetch(new Error("provider-timeout"));
    await Bun.sleep(20);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("history retains collected identity and supports exact filters, literal search and UTC finish dates", async () => {
  const { store, lease, get } = await createTestHarness({
    listLiveJobs: false,
  });
  const at = Date.parse("2026-12-01T00:00:00Z");
  const job = {
    id: runningJobId,
    source: "buildkite" as const,
    pipelineName: "App CI",
    pipelineSlug: "app",
    repository: "org/app",
    branch: "feature/100%",
    buildNumber: 17,
    buildId,
    label: "Unit tests",
    webUrl: "https://buildkite.com/org/app/builds/17",
    exitStatus: 1,
    outcome: "soft-failed" as const,
    runnableAt: at - 5000,
    startedAt: at - 3000,
    finishedAt: at,
  };
  await recordAnalyticsJobsBatch(store, lease, [
    {
      agent: {
        runnerId: "runner-1",
        poolId: "pool-a",
        id: agentAId,
        graphqlId: "agent",
        region: "DE",
        createdAt: at - 60000,
        sizeLabel: "Small",
      },
      result: { connectedAt: null, complete: true, jobs: [job] },
      now: at,
      readStartedAt: at,
    },
  ]);
  await store.runBatch([
    {
      sql: `INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, started_at, finished_at, outcome, source, build_id)
      VALUES ('other', 'runner-1', 'pool-a', 'DE', 0, $later, 'passed', 'github', '7'),
             ('old', 'runner-1', 'pool-a', 'DE', 0, $earlier, 'failed', NULL, NULL)`,
      args: { $later: at + 86_400_000, $earlier: at - 1 },
    },
  ]);
  const history = async (params: Record<string, string>) => {
    const response = await get(
      "/v1/jobs/history?" + new URLSearchParams(params),
      300,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    return ((await response.json()) as JobHistoryPage).jobs;
  };
  const filters = {
    pool: "pool-a",
    pipeline: "App CI",
    repository: "org/app",
    branch: job.branch,
    state: "soft-failed",
    source: "buildkite",
    runner: "runner-1",
    size: "Small",
    build: buildId,
    q: "uNIT",
    from: "2026-12-01",
    to: "2026-12-01",
  };
  const { runnableAt, ...identity } = job;
  expect(await history(filters)).toEqual([
    {
      ...identity,
      pullUrl: null,
      queuedAt: runnableAt,
      poolId: "pool-a",
      runnerId: "runner-1",
      sizeLabel: "Small",
      waitMs: 2000,
      durationMs: 3000,
      conclusion: null,
      failedStep: null,
      signal: null,
      signalReason: null,
      canceledBy: null,
      memoryKills: null,
      canceledInMagicKites: null,
      endingRecorded: true,
    },
  ]);
  for (const [key, value] of Object.entries(filters)) {
    expect((await history({ [key]: value })).map((row) => row.id)).toContain(
      job.id,
    );
    const replacement =
      (
        {
          state: "passed",
          source: "github",
          pool: "pool-b",
          from: "2026-12-02",
          to: "2026-11-30",
        } as Record<string, string>
      )[key] ?? "missing";
    expect(
      (await history({ [key]: replacement })).map((row) => row.id),
    ).not.toContain(job.id);
  }
  const searches: Record<string, string>[] = [
    { pipeline: "app" },
    { q: "100%" },
    { q: "FEATURE" },
  ];
  for (const params of searches) {
    expect((await history(params)).map((row) => row.id)).toEqual([job.id]);
  }
  expect(await history({ q: "' OR 1=1 --" })).toEqual([]);
  expect(await history({ ...filters, branch: "main" })).toEqual([]);
  expect((await history({ source: "github" }))[0]?.buildId).toBe("7");
  expect((await history({})).at(-1)).toMatchObject({
    id: "old",
    source: null,
    label: null,
    waitMs: null,
    exitStatus: null,
  });
});

test("finished jobs report how they ended in Jobs and history, with MagicKites cancels and memory-limit kills", async () => {
  const h = await createTestHarness();
  const at = 1_700_000_600_000;
  // A Jobs page cancel and a cancel that replaced the runner, by pool-a's manager.
  expect(
    (
      await h.post(
        "/v1/jobs/cancel-and-replace",
        {
          jobId: runningJobId,
          pipelineSlug: "app",
          buildNumber: 12,
          poolId: "pool-a",
          runnerId: "runner-1",
        },
        200,
      )
    ).status,
  ).toBe(202);
  expect(
    (
      await h.post(
        "/v1/jobs/cancel",
        {
          jobId: waitingJob2Id,
          pipelineSlug: "app",
          buildNumber: 12,
          poolId: "pool-a",
        },
        200,
      )
    ).status,
  ).toBe(200);
  // The runner reported that the memory limit stopped two processes.
  await recordJobResources(
    h.store,
    [
      {
        jobId: failedJob1Id,
        runnerId: "runner-1",
        poolId: "pool-a",
        podId: "pod-1",
        startedAt: 1,
        finishedAt: 2,
        peakMemoryBytes: null,
        cpuSeconds: null,
        diskGrowthBytes: null,
        oomKills: 2,
        throttledSeconds: null,
        checkoutSeconds: null,
        artifactSeconds: null,
        reportedAt: at,
      },
    ],
    at,
  );
  const failed = h.liveSnapshot.recentFailed;
  for (const job of failed) {
    if (job.id === failedJob1Id)
      Object.assign(job, { exitStatus: 137, signal: "SIGKILL" });
    if (job.id === failedJob2Id)
      Object.assign(job, { canceledBy: "Example User" });
  }
  failed.push(
    makeJob({
      id: runningJobId,
      label: "Unit tests",
      state: "canceled",
      startedAt: at - 90_000,
      signal: "SIGTERM",
      signalReason: "cancel",
      finishedAt: at,
    }),
  );
  h.route.invalidateCache();
  const live = (await (await h.get("/v1/jobs", 200)).json()) as JobsSnapshot;
  const ending = (id: string) => {
    const job = live.recentFailed.find((entry) => entry.id === id);
    if (!job) throw new Error(`Missing recent job ${id}`);
    return {
      exitStatus: job.exitStatus,
      signal: job.signal,
      signalReason: job.signalReason,
      canceledBy: job.canceledBy,
      memoryKills: job.memoryKills,
      canceledInMagicKites: job.canceledInMagicKites,
      endingRecorded: job.endingRecorded,
    };
  };
  expect(ending(failedJob1Id)).toEqual({
    exitStatus: 137,
    signal: "SIGKILL",
    signalReason: null,
    canceledBy: null,
    memoryKills: 2,
    canceledInMagicKites: null,
    endingRecorded: true,
  });
  expect(ending(failedJob2Id)).toEqual({
    exitStatus: null,
    signal: null,
    signalReason: null,
    canceledBy: "Example User",
    memoryKills: null,
    canceledInMagicKites: null,
    endingRecorded: true,
  });
  expect(ending(runningJobId)).toEqual({
    exitStatus: null,
    signal: "SIGTERM",
    signalReason: "cancel",
    canceledBy: null,
    memoryKills: null,
    canceledInMagicKites: { githubUserId: "200", replacedRunner: true },
    endingRecorded: true,
  });

  // History keeps the same details for Buildkite and GitHub jobs.
  const job = {
    source: "buildkite" as const,
    pipelineName: "App CI",
    pipelineSlug: "app",
    buildNumber: 12,
    buildId,
    webUrl: "https://buildkite.com/org/app/builds/12",
    runnableAt: at - 5000,
    startedAt: at - 3000,
    finishedAt: at,
  };
  await recordAnalyticsJobsBatch(h.store, h.lease, [
    {
      agent: {
        runnerId: "runner-1",
        poolId: "pool-a",
        id: agentAId,
        graphqlId: "agent",
        region: "DE",
        createdAt: at - 60000,
      },
      result: {
        connectedAt: null,
        complete: true,
        jobs: [
          {
            ...job,
            id: failedJob1Id,
            label: "Integration",
            outcome: "failed",
            exitStatus: 137,
            signal: "SIGKILL",
          },
          {
            ...job,
            id: waitingJob2Id,
            label: "Build",
            outcome: "canceled",
            signal: "SIGTERM",
            signalReason: "cancel",
          },
          {
            ...job,
            id: failedJob2Id,
            label: "E2E",
            outcome: "canceled",
            signalReason: "agent_stop",
            canceledBy: "Example User",
          },
        ],
      },
      now: at,
      readStartedAt: at,
    },
  ]);
  await h.store.runBatch([
    {
      sql: `INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, started_at, finished_at, outcome, source,
          build_id, web_url, conclusion, failed_step, ending_recorded)
        VALUES ('github-71', 'runner-1', 'pool-a', 'DE', 0, $at, 'failed', 'github', '9',
          'https://github.com/example/app/actions/runs/9/job/71', 'failure', 'Run tests', 1),
          ('github-72', 'runner-1', 'pool-a', 'DE', 0, $at, 'canceled', 'github', '9',
          'https://github.com/example/app/actions/runs/9/job/72', 'cancelled', NULL, 1),
          ('github-73', 'runner-1', 'pool-a', 'DE', 0, $at, 'timed-out', 'github', '9', NULL, 'timed_out', NULL, 1),
          ('github-74', 'runner-1', 'pool-a', 'DE', 0, $at, 'passed', 'github', '9', NULL, 'success', NULL, 1),
          ('github-75', 'runner-1', 'pool-a', 'DE', 0, $at, 'failed', 'github', '9', NULL, 'skipped', NULL, 1),
          -- Collected before migration 048, so nothing says how it ended.
          ('before-048', 'runner-1', 'pool-a', 'DE', 0, $at, 'failed', 'buildkite', '9',
          'https://buildkite.com/org/app/builds/9', NULL, NULL, NULL)`,
      args: { $at: at },
    },
  ]);
  const history = (await (
    await h.get("/v1/jobs/history?pool=pool-a", 200)
  ).json()) as JobHistoryPage;
  const row = (id: string) => {
    const found = history.jobs.find((entry) => entry.id === id);
    if (!found) throw new Error(`Missing history job ${id}`);
    return {
      outcome: found.outcome,
      exitStatus: found.exitStatus,
      conclusion: found.conclusion,
      failedStep: found.failedStep,
      signal: found.signal,
      signalReason: found.signalReason,
      canceledBy: found.canceledBy,
      memoryKills: found.memoryKills,
      canceledInMagicKites: found.canceledInMagicKites,
      endingRecorded: found.endingRecorded,
    };
  };
  const none = {
    exitStatus: null,
    conclusion: null,
    failedStep: null,
    signal: null,
    signalReason: null,
    canceledBy: null,
    memoryKills: null,
    canceledInMagicKites: null,
    endingRecorded: true,
  };
  expect(row(failedJob1Id)).toEqual({
    ...none,
    outcome: "failed",
    exitStatus: 137,
    signal: "SIGKILL",
    memoryKills: 2,
  });
  expect(row(waitingJob2Id)).toEqual({
    ...none,
    outcome: "canceled",
    signal: "SIGTERM",
    signalReason: "cancel",
    canceledInMagicKites: { githubUserId: "200", replacedRunner: false },
  });
  expect(row(failedJob2Id)).toEqual({
    ...none,
    outcome: "canceled",
    signalReason: "agent_stop",
    canceledBy: "Example User",
  });
  expect(row("github-71")).toEqual({
    ...none,
    outcome: "failed",
    conclusion: "failure",
    failedStep: "Run tests",
  });
  expect(row("github-72")).toEqual({
    ...none,
    outcome: "canceled",
    conclusion: "cancelled",
  });
  const failures = await h.get(
    "/v1/jobs/history?source=github&state=unsuccessful&pool=pool-a",
    300,
  );
  expect((await failures.json()).jobs).toMatchObject([
    { id: "github-73", outcome: "timed-out" },
    { id: "github-72", outcome: "canceled" },
    { id: "github-71", failedStep: "Run tests" },
  ]);
  expect(row("before-048")).toEqual({
    ...none,
    outcome: "failed",
    endingRecorded: false,
  });
});

test("a failed evidence read logs the error and leaves recent failures without MagicKites details", async () => {
  const logs: [string, Record<string, string | number> | undefined][] = [];
  const h = await createTestHarness({
    log: (event, detail) => logs.push([event, detail]),
  });
  await h.store.runBatch([{ sql: "DROP TABLE job_resources" }]);
  const response = await h.get("/v1/jobs", 100);
  expect(response.status).toBe(200);
  const body = (await response.json()) as JobsSnapshot;
  expect(body.recentFailed.map((job) => [job.id, job.memoryKills])).toEqual([
    [failedJob1Id, null],
    [failedJob2Id, null],
  ]);
  expect(logs).toEqual([
    ["jobs-evidence-read-error", { error: "SQLiteError" }],
  ]);
});

test("history scopes every cursor before limiting and rejects invalid fields", async () => {
  const { store, get } = await createTestHarness({
    grants:
      "100:admin:*,200:read-only:pool-a,300:read-only:pool-b,400:read-only:pool-a,400:read-only:missing",
  });
  await store.runBatch([
    {
      sql: `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
      SELECT 'runner-b', 'pool-b', 1, 'gpu-01', 'app-b', release_digest, 'ready', 'seed-b', 0 FROM runners`,
    },
    {
      sql: `WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < 101)
      INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, started_at, finished_at, outcome, branch)
      SELECT printf('id-%03d', n), 'runner-1', 'pool-a', 'DE', 0, 10, 'timed-out', 'main' FROM ids
      UNION ALL SELECT 'hidden', 'runner-b', 'pool-b', 'DE', 0, 11, 'canceled', 'private'`,
    },
  ]);
  const path = "/v1/jobs/history";
  expect((await get(path, 0)).status).toBe(401);
  expect((await get(path + "?pool=pool-b", 200)).status).toBe(404);
  expect(await (await get(path + "?branch=private", 200)).json()).toMatchObject(
    { jobs: [], next: null },
  );
  expect(await (await get(path + "?q=private", 200)).json()).toMatchObject({
    jobs: [],
    next: null,
  });
  expect(
    (
      (await (
        await get(path + "?state=canceled", 300)
      ).json()) as JobHistoryPage
    ).jobs[0]?.id,
  ).toBe("hidden");
  for (const query of [
    "from=2026-02-30",
    "from=2026-12-01&to=2026-11-27",
    "state=no",
    "source=unknown",
    "before=abc",
    "pool=pool-a&pool=pool-b",
  ]) {
    expect((await get(path + "?" + query)).status).toBe(400);
  }
  const page = (await (await get(path, 200)).json()) as JobHistoryPage;
  const multi = (await (
    await get(path + "?state=timed-out", 400)
  ).json()) as JobHistoryPage;
  expect(multi.jobs).toEqual(page.jobs);
  expect(page.jobs).toHaveLength(100);
  expect(page.jobs[0]!.id).toBe("id-101");
  expect(JSON.stringify(page)).not.toContain("private");
  expect(page.next).toBe("10:id-002");
  const second = (await (
    await get(path + "?before=" + encodeURIComponent(page.next!), 200)
  ).json()) as JobHistoryPage;
  expect(second.jobs.map((row) => row.id)).toEqual(["id-001"]);
  expect(second.next).toBeNull();
});

test("build detail joins only the same job, runner and pool and scopes every attempt and cursor", async () => {
  const { store, get } = await createTestHarness({
    grants: "100:admin:*,200:read-only:pool-a",
  });
  await store.runBatch([
    {
      sql: `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
      SELECT 'runner-b', 'pool-b', 1, 'gpu-01', 'app-b', release_digest, 'ready', 'seed-b', 0 FROM runners`,
    },
    {
      sql: `INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome, source, build_id)
      VALUES ($job, 'runner-1', 'pool-a', 'DE', 1000, 4000, 9000, 'failed', 'buildkite', 'run'),
             ('retry', 'runner-b', 'pool-b', 'DE', 9000, 10000, 12000, 'passed', 'buildkite', 'run'),
             ('other', 'runner-1', 'pool-a', 'DE', 1000, 4000, 9000, 'passed', 'github', 'run')`,
      args: { $job: runningJobId },
    },
    {
      sql: `INSERT INTO job_resources (job_id,runner_id,pool_id,pod_id,started_at,finished_at,checkout_seconds,artifact_seconds,reported_at)
      VALUES ($job, 'runner-1', 'pool-a', 'one', 4, 9, 0.25, 1, 9000),
             ($job, 'runner-b', 'pool-b', 'two', 4, 9, 9, 9, 9000)`,
      args: { $job: runningJobId },
    },
    {
      sql: "INSERT INTO analytics_registrations VALUES ('runner-1','pool-a','DE',3000,1500)",
    },
  ]);
  const path = "/v1/jobs/build?source=buildkite&build=run";
  expect((await get(path, 0)).status).toBe(401);
  for (const query of [
    "source=github",
    "build=run",
    "source=other&build=run",
    "source=github&build=run&state=failed",
  ]) {
    expect((await get("/v1/jobs/build?" + query, 100)).status).toBe(400);
  }
  const first = {
    id: runningJobId,
    podId: "one",
    checkoutMs: 250,
    artifactMs: 1000,
    connectedAt: 3000,
    startupMs: 1500,
  };
  expect(await (await get(path, 100)).json()).toMatchObject({
    jobs: [
      {
        id: "retry",
        podId: null,
        checkoutMs: null,
        artifactMs: null,
        connectedAt: null,
        startupMs: null,
      },
      first,
    ],
    next: null,
  });
  for (const cursor of ["", "&before=12000:retry"]) {
    expect(await (await get(path + cursor, 200)).json()).toMatchObject({
      jobs: [first],
      access: { pools: ["pool-a"] },
    });
  }
  expect(
    await (await get(path + "&before=12000:retry", 100)).json(),
  ).toMatchObject({ jobs: [first] });
});

test("only pool managers can move waiting receipts, including one place within a FIFO tie", async () => {
  const h = await createTestHarness();
  await h.store.runBatch([
    {
      sql: "UPDATE pools SET routing_backend = 'shared', priority_enabled = 1 WHERE pool_id = 'pool-a'",
    },
    {
      sql: `INSERT INTO queue_receipts (buildkite_id, pool_id, queue_key, state, arrived_at)
      SELECT value, 'pool-a', 'ci-linux', 'waiting', 100 FROM json_each('["one","two","three","four"]')`,
    },
  ]);
  const move = { receiptId: 3, poolId: "pool-a", direction: "up" };
  const path = "/v1/jobs/reorder";
  expect((await h.post(path, move, 300)).status).toBe(403);
  expect((await h.post(path, { ...move, poolId: "pool-b" }, 200)).status).toBe(
    404,
  );
  expect((await h.post(path, move, 200)).status).toBe(200);
  const ordered = async () =>
    (
      await h.store.runBatch([
        {
          sql: "SELECT id FROM routed_jobs ORDER BY priority DESC, order_at, order_seq, order_offset",
        },
      ])
    )[0]!.map((row) => row.id);
  expect(await ordered()).toEqual([1, 3, 2, 4]);
  expect(
    (
      await h.store.runBatch([
        {
          sql: "SELECT priority, priority_source, priority_set_by FROM routed_jobs WHERE id <> 3",
        },
      ])
    )[0],
  ).toEqual(
    Array(3).fill({
      priority: 0,
      priority_source: "default",
      priority_set_by: null,
    }),
  );
  expect((await h.post(path, { ...move, direction: "down" }, 200)).status).toBe(
    200,
  );
  expect(await ordered()).toEqual([1, 2, 3, 4]);
  // Insert on both sides of an already moved receipt, including at the head.
  for (const [receiptId, direction, expected] of [
    [4, "up", [1, 2, 4, 3]],
    [1, "down", [2, 1, 4, 3]],
    [3, "top", [3, 2, 1, 4]],
    [4, "top", [4, 3, 2, 1]],
    [2, "up", [4, 2, 3, 1]],
  ] as const) {
    expect(
      (await h.post(path, { ...move, receiptId, direction }, 200)).status,
    ).toBe(200);
    expect(await ordered()).toEqual([...expected]);
  }
  expect(h.calls.reprioritized).toHaveLength(0);
});

test("shared Buildkite usage requires the active claim and a matching pod job report", async () => {
  const options = { reportedJob: runningJobId };
  const h = await createTestHarness(options);
  const pool = h.pools[0];
  const runner = pool?.current?.runners[0];
  const pod = runner?.pods[0];
  if (!pool || !runner || !pod?.agent || pod.agent === "unknown")
    throw new Error("missing test runner");
  const agent = {
    ...pod.agent,
    id: "supervisor-runner-1",
    supervisorClaimId: "claim",
    supervisor: "running",
    job: null,
  } as const;
  h.pools[0] = {
    ...pool,
    routingBackend: "shared",
    queueAgents: [],
    current: {
      agentsReadable: true,
      runners: [
        {
          ...runner,
          pods: [
            {
              ...pod,
              agent,
              overviewStartedAt: 1_700_000_600_000,
              ramBytes: null,
              ephemeralBytes: null,
            },
          ],
        },
      ],
    },
  };
  await h.store.runBatch([
    {
      sql: "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
    },
    { sql: "UPDATE runners SET supervised = 1" },
    {
      sql: `INSERT INTO queue_receipts (id, buildkite_id, pool_id, queue_key, state, arrived_at)
            VALUES (1, $job, 'pool-a', 'ci-linux', 'running', 100)`,
      args: { $job: runningJobId },
    },
    {
      sql: `INSERT INTO runner_claims (claim_id, runner_id, job_id, pool_id, claimed_at, expires_at, dispatched_at, wrapper_started_at, pod_id)
            VALUES ('claim', 'runner-1', 1, 'pool-a', 101, {{now}} + 60000, 102, 103, $pod)`,
      args: { $pod: pod.id },
    },
  ]);
  const usage = async () =>
    (await (await h.get("/v1/jobs", 200)).json()).running[0].runnerUsage;
  expect(await usage()).toMatchObject({
    memoryBytes: 2 * 1024 ** 3,
    diskBytes: 1_500_000_000,
    configuredMemoryBytes: 4 * 1024 ** 3,
  });
  options.reportedJob = waitingJob1Id;
  expect(await usage()).toBeNull();
  options.reportedJob = runningJobId;
  await h.store.runBatch([
    { sql: "UPDATE runner_claims SET claim_id = 'next'" },
  ]);
  expect(await usage()).toBeNull();
});

test("shared Jobs preserves dispatch order, actual GitHub matches and scoped approval totals beyond one page", async () => {
  const h = await createTestHarness({
    pools: [
      makePoolSnapshot({
        id: "pool-a",
        name: "Mixed",
        queue: "ci-linux",
        routingBackend: "shared",
      }),
      makePoolSnapshot({
        id: "pool-b",
        name: "Other",
        queue: "ci-gpu",
        routingBackend: "shared",
        current: null,
        queueAgents: [],
      }),
    ],
  });
  await h.store.runBatch([
    {
      sql: "UPDATE pools SET routing_backend = 'shared', priority_enabled = 1, fork_policy = 'require-approval'",
    },
    {
      sql: "INSERT INTO github_installations VALUES (1, 'org', 'Organization', NULL)",
    },
    {
      sql: `INSERT INTO github_repositories (repository_id, installation_id, full_name, private, enabled)
            VALUES (1, 1, 'org/app', 1, 1), (2, 1, 'org/forks', 1, 1)`,
    },
    {
      sql: `INSERT INTO queue_receipts (buildkite_id, pool_id, queue_key, state, arrived_at)
            VALUES ($one, 'pool-a', 'ci-linux', 'waiting', 100), ($two, 'pool-a', 'ci-linux', 'waiting', 300)`,
      args: { $one: waitingJob1Id, $two: waitingJob2Id },
    },
    {
      sql: `INSERT INTO github_jobs (job_id, repository_id, installation_id, run_id, labels, created_at, status,
            received_at, event, evidence_event, trigger_association, is_fork)
            SELECT n, CASE WHEN n > 2 THEN 2 ELSE 1 END, 1, 11, '["linux","self-hosted","x64","magickites"]',
              200, 'queued', 200, 'push', 'push', 'NONE', 1
            FROM (WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < 53) SELECT n FROM ids)`,
    },
    {
      sql: "INSERT INTO github_approvals SELECT id, 'pool-a', 100, 201 FROM queue_receipts WHERE github_id = 1",
    },
    {
      sql: `INSERT INTO runner_claims (claim_id, runner_id, job_id, pool_id, repository_id, claimed_at, expires_at,
            jit_runner_name, dispatched_at)
            SELECT 'claim', 'runner-1', id, 'pool-a', 1, 201, 999, 'jit', 202 FROM queue_receipts WHERE github_id = 2`,
    },
    {
      sql: "UPDATE github_jobs SET status = 'in_progress', started_at = 203, runner_name = 'jit' WHERE job_id = 2",
    },
  ]);
  h.pauseNotes.set(agentAId, "operator");
  await h.post("/v1/jobs/intake", { poolId: "pool-a", paused: true }, 200);
  const snapshot = await (await h.get("/v1/jobs", 200)).json();
  expect(snapshot.pools).toMatchObject([
    { poolId: "pool-a", awaitingApproval: 51, runningCount: 2, queueDepth: 4 },
  ]);
  const scoped = await h.route.readQueueSummaries({ poolIds: ["pool-a"] });
  expect([...scoped.keys()]).toEqual(["pool-a"]);
  expect(scoped.get("pool-a")).toMatchObject({
    queueDepth: 4,
    oldestWaitSeconds: snapshot.pools[0].oldestWaitSeconds,
  });
  expect(snapshot.waiting).toMatchObject([
    {
      id: waitingJob1Id,
      source: "buildkite",
      position: 1,
      waitingReason: "Pool intake paused",
    },
    {
      id: "1",
      source: "github",
      position: 2,
      queuedAt: 200,
      policyState: "approved",
      agentQueryRules: ["linux", "self-hosted", "x64", "magickites"],
    },
    { id: waitingJob2Id, source: "buildkite", position: 3 },
    {
      id: waitingJob3Id,
      providerOnly: true,
      waitingReason: "Waiting in Buildkite",
    },
  ]);
  // The operator releases the managed runner and intake takes its place.
  // An external agent can still pick up a job without a supervisor receipt.
  h.pools[0] = withExternalAgent(h.pools[0]);
  h.pauseNotes.clear();
  expect(await h.route.syncPausedIntake()).toEqual([agentAId]);
  const held: JobsSnapshot = await (await h.get("/v1/jobs", 200)).json();
  expect(held.pools[0]?.intakePaused).toBe(true);
  expect(held.waiting.find((j) => j.providerOnly)?.waitingReason).toBe(
    "Waiting in Buildkite",
  );
  expect(snapshot.running).toMatchObject([
    { source: "buildkite" },
    {
      id: "2",
      source: "github",
      runnerId: "runner-1",
      startedAt: 203,
      webUrl: "https://github.com/org/app/actions/runs/11/job/2",
    },
  ]);
  expect((await h.get("/v1/jobs?pool=pool-b", 200)).status).toBe(404);
  expect(await (await h.get("/v1/jobs?pool=pool-b")).json()).toMatchObject({
    pools: [{ awaitingApproval: 0 }],
    running: [],
    waiting: [{ id: poolBJobId }],
  });
});

test("Jobs shows a blocked fork, the overlap jobs it holds and their links until a dismissal and GitHub cancellation clear them", async () => {
  const h = await createTestHarness({
    pools: [
      makePoolSnapshot({
        id: "pool-a",
        name: "Actions",
        queue: "ci-linux",
        routingBackend: "github",
      }),
    ],
    listLiveJobs: false,
    // The production guard checks approve-github-job on the pool.
    approvalGuard: async (user, pool) =>
      user === 200 && pool === "pool-a" ? { sql: "SELECT 1" } : null,
  });
  const labels = '["self-hosted","linux","x64","magickites"]';
  await h.store.runBatch([
    {
      sql: `UPDATE pools SET routing_backend = 'github', org_slug = NULL, cluster_id = NULL, queue_id = NULL,
            queue_key = NULL, encrypted_agent_token = NULL WHERE pool_id = 'pool-a'`,
    },
    {
      sql: "INSERT INTO github_installations VALUES (1, 'example', 'Organization', NULL)",
    },
    {
      // A public repository defaults to Block forks.
      sql: `INSERT INTO github_repositories (repository_id, installation_id, full_name, private, enabled)
            VALUES (1, 1, 'example/app', 0, 1), (2, 1, 'example/tools', 0, 1)`,
    },
    {
      sql: `INSERT INTO github_jobs (job_id, repository_id, installation_id, run_id, labels, created_at, status,
              received_at, event, evidence_event, trigger_actor, trigger_association, is_fork, pull_number,
              head_repository, label)
            VALUES (201, 1, 1, 501, $labels, 100, 'queued', 100, 'pull_request', 'pull_request', 'contributor',
                'NONE', 1, 7, 'contributor/app', 'test'),
              (202, 1, 1, 502, $labels, 200, 'queued', 200, 'push', 'push', 'owner', 'OWNER', 0, NULL,
                'example/app', 'build'),
              (203, 1, 1, 503, $labels, 300, 'queued', 300, 'push', 'push', 'owner', 'OWNER', 0, 8,
                'example/app', 'lint'),
              (204, 2, 1, 504, $reserved, 400, 'queued', 400, 'push', 'push', 'owner', 'OWNER', 0, NULL,
                'example/tools', 'release')`,
      args: {
        $labels: labels,
        $reserved:
          '["self-hosted","linux","x64","magickites","magickites-job-1"]',
      },
    },
  ]);
  const read = async () =>
    (await (await h.get("/v1/jobs", 200)).json()) as JobsSnapshot;
  const summary = async () =>
    (await h.route.readQueueSummaries({ allPools: true })).get("pool-a");
  expect(await summary()).toMatchObject({
    queueDepth: 0,
    oldestWaitSeconds: null,
  });
  const fork = {
    id: 201,
    poolId: "pool-a",
    repository: "example/app",
    reason: "blocked-fork",
    headRepository: "contributor/app",
    fork: 1,
    url: "https://github.com/example/app/actions/runs/501/job/201",
    pullUrl: "https://github.com/example/app/pull/7",
    blockerCount: 0,
  };
  const blocker = {
    id: 201,
    labels: JSON.parse(labels),
    reason: "blocked-fork",
    poolId: "pool-a",
    url: fork.url,
    pullUrl: fork.pullUrl,
  };
  let snapshot = await read();
  expect(snapshot.waiting).toEqual([]);
  expect(snapshot.pools).toMatchObject([{ awaitingApproval: 0, held: 4 }]);
  expect(snapshot.holds).toMatchObject([
    {
      id: 204,
      reason: "strict-labels",
      labelHold: "reserved-label",
      blockerCount: 0,
      pullUrl: null,
    },
    {
      id: 203,
      reason: "overlap",
      blockerCount: 1,
      blockers: [blocker],
      url: "https://github.com/example/app/actions/runs/503/job/203",
      pullUrl: "https://github.com/example/app/pull/8",
    },
    {
      id: 202,
      reason: "overlap",
      blockerCount: 1,
      blockers: [blocker],
      url: "https://github.com/example/app/actions/runs/502/job/202",
      pullUrl: null,
    },
    fork,
  ]);
  // The dashboard reports the same checks that withhold the registration.
  expect(
    (
      await h.store.runBatch([
        {
          sql: "SELECT job_id, allowed, blockers, label_hold FROM github_dispatch ORDER BY job_id",
        },
      ])
    )[0],
  ).toEqual([
    { job_id: 201, allowed: 0, blockers: "[]", label_hold: null },
    { job_id: 202, allowed: 0, blockers: "[201]", label_hold: null },
    { job_id: 203, allowed: 0, blockers: "[201]", label_hold: null },
    { job_id: 204, allowed: 0, blockers: "[]", label_hold: "reserved-label" },
  ]);
  const policy = "/v1/jobs/github-policy";
  expect(
    await (await h.get(policy + "?reason=needs-approval", 200)).json(),
  ).toMatchObject({ jobs: [] });
  expect((await h.get(policy + "?reason=overlap", 200)).status).toBe(400);
  expect((await (await h.get(policy, 200)).json()).jobs).toMatchObject([
    { id: 204 },
    { id: 203, blockers: [blocker] },
    { id: 202, blockers: [blocker] },
    fork,
  ]);

  const [held, overlap] = [201, 202].map((id) =>
    snapshot.holds?.find((job) => job.id === id),
  );
  if (!held || !overlap) throw new Error("Expected the held jobs");
  const dismiss = {
    action: "dismiss",
    id: 201,
    poolId: "pool-a",
    receipt: held.receipt,
    revision: held.revision,
  };
  expect((await h.post(policy, dismiss, 300)).status).toBe(403);
  expect((await h.post(policy, dismiss, 200)).status).toBe(200);
  expect((await h.post(policy, dismiss, 200)).status).toBe(409);
  snapshot = await read();
  // GitHub still offers the dismissed job to matching runners.
  expect(snapshot.holds).toMatchObject([
    { id: 204 },
    {
      id: 203,
      reason: "overlap",
      blockers: [{ ...blocker, reason: "rejected" }],
    },
    { id: 202, reason: "overlap" },
    { id: 201, reason: "rejected", rejectedBy: 200 },
  ]);
  const audit = await readActivity(h.store, ["pool-a"]);
  expect(
    audit.filter((entry) => entry.action === "dismiss-github-job"),
  ).toMatchObject([
    {
      action: "dismiss-github-job",
      actor: "github:200",
      poolId: "pool-a",
      operation: { target: { jobId: "201", label: "GitHub job #201" } },
    },
  ]);

  // Cancelling the run in GitHub releases the jobs it held.
  await h.store.runBatch([
    {
      sql: "UPDATE github_jobs SET status = 'completed', conclusion = 'cancelled' WHERE job_id = 201",
    },
  ]);
  snapshot = await read();
  expect(snapshot.holds?.map((job) => job.id)).toEqual([204]);
  // A job no longer withheld has nothing to dismiss.
  expect(
    (
      await h.post(
        policy,
        { ...dismiss, id: 202, receipt: overlap.receipt },
        200,
      )
    ).status,
  ).toBe(409);
  expect(snapshot.pools).toMatchObject([{ held: 1 }]);
  expect(snapshot.waiting).toMatchObject([
    {
      id: "202",
      source: "github",
      webUrl: "https://github.com/example/app/actions/runs/502/job/202",
      pullUrl: null,
      trigger: { event: "push", actor: "owner", fork: false },
    },
    { id: "203", pullUrl: "https://github.com/example/app/pull/8" },
  ]);

  expect(await summary()).toMatchObject({
    queueDepth: 2,
    oldestWaitSeconds: snapshot.pools[0]?.oldestWaitSeconds,
  });

  // History keeps each job's pull request or Actions link after it finishes.
  await h.store.runBatch(
    (
      [
        [202, "jit-202"],
        [203, "jit-203"],
      ] as const
    ).flatMap(([job, runner]) => [
      {
        sql: `INSERT INTO runner_claims (claim_id, runner_id, job_id, pool_id, repository_id, claimed_at, expires_at,
                jit_runner_name, dispatched_at)
              SELECT $runner, 'runner-1', id, 'pool-a', 1, 500, 99999, $runner, 501 FROM queue_receipts WHERE github_id = $job`,
        args: { $job: job, $runner: runner },
      },
      {
        sql: "UPDATE github_jobs SET status = 'in_progress', started_at = 600, runner_name = $runner WHERE job_id = $job",
        args: { $job: job, $runner: runner },
      },
      {
        sql: "UPDATE github_jobs SET status = 'completed', conclusion = 'success', completed_at = 700 WHERE job_id = $job",
        args: { $job: job },
      },
      {
        sql: "UPDATE runner_claims SET finished_at = 700 WHERE claim_id = $runner",
        args: { $runner: runner },
      },
    ]),
  );
  const history = (await (
    await h.get("/v1/jobs/history?source=github", 200)
  ).json()) as JobHistoryPage;
  expect(history.jobs).toMatchObject([
    {
      id: "github-203",
      webUrl: "https://github.com/example/app/actions/runs/503/job/203",
      pullUrl: "https://github.com/example/app/pull/8",
    },
    {
      id: "github-202",
      webUrl: "https://github.com/example/app/actions/runs/502/job/202",
      pullUrl: null,
    },
  ]);
});

test("live job read failures name the HTTP status or a missing response", () => {
  expect(describeLiveJobsFailure({ kind: "unavailable", status: 502 })).toBe(
    "Couldn't read Buildkite jobs: Buildkite was temporarily unavailable (HTTP 502). MagicKites will try again.",
  );
  expect(describeLiveJobsFailure({ kind: "unavailable" })).toBe(
    "Couldn't read Buildkite jobs: Buildkite didn't respond (timeout or network error). MagicKites will try again.",
  );
  // An unreadable success response names no HTTP status as its cause.
  expect(
    describeLiveJobsFailure({ kind: "invalid-response", status: 200 }),
  ).toBe(
    "Couldn't read Buildkite jobs: Buildkite returned a response MagicKites couldn't read. MagicKites will try again.",
  );
  expect(
    describeLiveJobsFailure({ kind: "invalid-request", status: 422 }),
  ).toBe(
    "Couldn't read Buildkite jobs: Buildkite returned a response MagicKites couldn't read (HTTP 422). MagicKites will try again.",
  );
  expect(describeLiveJobsFailure({ kind: "unexpected" })).toBe(
    "Couldn't read Buildkite jobs: Buildkite returned a response MagicKites couldn't read. MagicKites will try again.",
  );
});

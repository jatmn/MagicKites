import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubGrants } from "../auth/grants.ts";
import type { PoolSnapshot } from "../fleet/routes.ts";
import { pilotGates } from "../../../packages/control/engine/engine.ts";
import { readActivity } from "../../../packages/control/store/activity.ts";
import { createPool } from "../../../packages/control/store/operations.ts";
import { SqliteControlStore } from "../../../packages/control/store/sqlite.ts";
import type {
  BuildkiteLiveJob,
  BuildkiteLiveJobsSnapshot,
  BuildkiteReprioritizeRequest,
  BuildkiteReprioritizeResult,
  BuildkiteRetryBuildResult,
  BuildkiteRetryRequest,
  BuildkiteRetryResult,
} from "../../../packages/providers/buildkite.ts";
import { computeAlerts } from "./activity.ts";
import { classifyWaitingReason, computeReorderTarget, createJobsRoutes, type JobsSnapshot } from "./jobs.ts";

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
    retriedInJobId: null,
    retriedInJobUrl: null,
    stepKey: null,
    ...overrides,
  };
}

function makePoolSnapshot(overrides: Partial<PoolSnapshot> & { id: string; name: string; queue: string }): PoolSnapshot {
  return {
    revision: 1,
    region: "DE",
    inFlight: 1,
    effectiveOperatingMaximum: 3,
    lastObservedAt: 1_700_000_600_000,
    queueAgents: [{
      id: agentAId,
      name: "ci-01",
      connection: "connected",
      activity: "busy",
      paused: false,
      job: { id: runningJobId, label: "Unit tests", startedAt: 1_700_000_500_000, webUrl: null },
      podId: "pod-1",
      region: "DE",
      managed: true,
    }],
    current: {
      agentsReadable: true,
      runners: [{
        id: "runner-1",
        name: "ci-01",
        state: "ready",
        release: "0.2.0",
        digest: null,
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
        pods: [{
          id: "pod-1",
          region: "DE",
          firstSeenAt: 1_700_000_000_000,
          status: "running",
          containers: [{ id: "c-1", name: "runner", ready: true, restarts: 0, exitCode: null }],
          agent: {
            id: agentAId,
            name: "ci-01",
            connection: "connected",
            activity: "busy",
            paused: false,
            job: { id: runningJobId, label: "Unit tests", startedAt: 1_700_000_500_000, webUrl: null },
          },
          cpuCores: 1.2,
          cpuLimitCores: 4,
          ramBytes: 2 * 1024 ** 3,
          ramLimitBytes: 8 * 1024 ** 3,
          ephemeralBytes: 5 * 1024 ** 3,
          ephemeralLimitBytes: 20 * 1024 ** 3,
          egressBytesPerSecond: null,
        }],
      }],
    },
    ...overrides,
  };
}

async function createTestHarness(options: {
  grants?: string;
  userId?: number;
  role?: "read-only" | "manager" | "admin";
  writesEnabled?: boolean;
  verified?: ReadonlySet<import("../../../packages/control/engine/engine.ts").PilotGate>;
  pools?: PoolSnapshot[];
  live?: BuildkiteLiveJobsSnapshot;
  inPlaceReorder?: boolean;
  nowMs?: number;
  thresholdSeconds?: number;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jobs-route-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SqliteControlStore(join(dir, "store.sqlite"), undefined, { synchronous: "OFF" });
  cleanup.push(() => store.close());
  const nowMs = options.nowMs ?? 1_700_000_600_000;
  const lease = store.claimLease("jobs-test", 60_000)!;
  store.applyMigrations(lease);

  for (const [poolId, queueKey, prefix] of [["pool-a", "ci-linux", "ci-"], ["pool-b", "ci-gpu", "gpu-"]] as const) {
    await createPool(store, {
      poolId,
      orgSlug: "org",
      clusterId: "00000000-0000-4000-8000-000000000010",
      queueId: poolId === "pool-a" ? "00000000-0000-4000-8000-000000000011" : "00000000-0000-4000-8000-000000000012",
      queueKey,
      region: "DE",
      registryId: "1",
      namePattern: `${prefix}%02d`,
      encryptedAgentToken: new Uint8Array([1, 2, 3]),
      desiredVersion: "0.2.0",
      image: { namespace: "jatmn", name: "runner", digest: `sha256:${"a".repeat(64)}` },
      adminCeiling: 3,
      scalingJson: JSON.stringify({ mode: "queue", busyTarget: 2, poolIdleMinutes: 5, shutdownQuietMinutes: 10, runnerRefreshMinutes: null }),
      actorId: "100",
      now: nowMs,
      namePrefix: prefix,
    });
  }
  // Seed one ready runner in pool-a so replace-runner & capacity checks work against real SQLite rows.
  await store.runBatch([{
    sql: `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
      VALUES ('runner-1', 'pool-a', 1, 'ci-01', 'app-1', $digest, 'ready', 'seed-1', $at)`,
    args: { $digest: `sha256:${"a".repeat(64)}`, $at: nowMs - 60_000 },
  }]);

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
      makeJob({ id: waitingJob1Id, label: "Lint", priority: 10, queuedAt: nowMs - 400_000 }),
      makeJob({ id: waitingJob2Id, label: "Build", priority: 5, queuedAt: nowMs - 200_000 }),
      makeJob({ id: waitingJob3Id, label: "Deploy", priority: 0, queuedAt: nowMs - 60_000 }),
      makeJob({ id: poolBJobId, label: "GPU train", queue: "ci-gpu", agentQueryRules: ["queue=ci-gpu"], queuedAt: nowMs - 30_000 }),
      makeJob({ id: unmatchedJobId, label: "macOS build", queue: "ci-macos", agentQueryRules: ["queue=ci-macos"], queuedAt: nowMs - 50_000 }),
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
    canceled: [] as Array<{ pipelineSlug: string; buildNumber: number; jobId: string }>,
    pausedAgents: [] as string[],
    resumedAgents: [] as string[],
    reprioritized: [] as BuildkiteReprioritizeRequest[],
    retried: [] as BuildkiteRetryRequest[],
    retriedBuilds: [] as Array<{ pipelineSlug: string; buildNumber: number; jobIds: readonly string[]; highPriority?: boolean }>,
    submittedCount: 0,
    changedCount: 0,
  };

  let inPlaceReorder = options.inPlaceReorder ?? true;

  const grants = new GitHubGrants(options.grants ?? "100:admin:*,200:manager:pool-a,300:read-only:*");
  const route = createJobsRoutes({
    readPrincipal: async (request) => {
      const userIdHeader = request.headers.get("X-Test-User");
      const uid = userIdHeader ? Number(userIdHeader) : (options.userId ?? 100);
      if (uid === 0) return null;
      const csrf = request.headers.get("X-CSRF-Token");
      if (request.method !== "GET" && csrf !== "valid-csrf") return null;
      const role = grants.roleFor(uid) ?? (options.role ?? "admin");
      return { githubUserId: uid, login: `user-${uid}`, role };
    },
    grants,
    store,
    readPools: async (scope) => "allPools" in scope ? pools : pools.filter((p) => scope.poolIds.includes(p.id)),
    reported: (podId) => podId === "pod-1" ? {
      receivedAt: currentTime,
      memoryBytes: 2 * 1024 ** 3,
      memoryPressure: null,
      oomKills: 0,
      throttledSeconds: 0,
      buildsBytes: 1_500_000_000,
      leftovers: [],
      job: null,
    } : null,
    buildkite: {
      listLiveJobs: async () => liveSnapshot,
    },
    buildkiteWrite: {
      pauseAgent: async (agentId) => { calls.pausedAgents.push(agentId); },
      resumeAgent: async (agentId) => { calls.resumedAgents.push(agentId); },
      cancelJob: async (ref) => { calls.canceled.push({ pipelineSlug: ref.pipelineSlug, buildNumber: ref.buildNumber, jobId: ref.jobId }); },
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
        return {
          status: "reprioritized",
          priority: req.priority,
          fallbackUsed: !inPlaceReorder,
          ...(!inPlaceReorder ? { newJobId: requeuedJobId, newJobUrl: `https://buildkite.com/org/app/builds/12#${requeuedJobId}` } : {}),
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
      retryFailedJobsInBuild: async (req): Promise<BuildkiteRetryBuildResult> => {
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
    onSubmitted: () => { calls.submittedCount++; },
    onChanged: () => { calls.changedCount++; },
  });

  const post = (path: string, body: unknown, userId = 100, csrf = "valid-csrf") =>
    route(new Request(`https://ci.example.test${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Test-User": String(userId),
        ...(csrf ? { "X-CSRF-Token": csrf } : {}),
      },
      body: JSON.stringify(body),
    }));

  const get = (path: string, userId = 100) =>
    route(new Request(`https://ci.example.test${path}`, {
      headers: { "X-Test-User": String(userId) },
    }));

  return {
    store,
    route,
    pools,
    liveSnapshot,
    calls,
    get,
    post,
    setInPlaceReorder: (v: boolean) => { inPlaceReorder = v; },
    advance: (ms: number) => { currentTime += ms; },
  };
}

test("classifyWaitingReason maps all 6 plain-language waiting reasons deterministically", () => {
  expect(classifyWaitingReason({ hasMatchingPool: false, intakePaused: false, overBudget: false, startingRunner: false, atMaximum: false }))
    .toBe("No pool matches this job's tags");
  expect(classifyWaitingReason({ hasMatchingPool: true, intakePaused: true, overBudget: true, startingRunner: true, atMaximum: true }))
    .toBe("Pool intake paused");
  expect(classifyWaitingReason({ hasMatchingPool: true, intakePaused: false, overBudget: true, startingRunner: true, atMaximum: true }))
    .toBe("Over budget");
  expect(classifyWaitingReason({ hasMatchingPool: true, intakePaused: false, overBudget: false, startingRunner: true, atMaximum: true }))
    .toBe("Starting a runner");
  expect(classifyWaitingReason({ hasMatchingPool: true, intakePaused: false, overBudget: false, startingRunner: false, atMaximum: true }))
    .toBe("Pool at its maximum runners");
  expect(classifyWaitingReason({ hasMatchingPool: true, intakePaused: false, overBudget: false, startingRunner: false, atMaximum: false }))
    .toBe("All runners busy");
});

test("computeReorderTarget computes priorities and positions for up, down, and top", () => {
  const queue = [
    { id: "a", priority: 10, queuedAt: 100 },
    { id: "b", priority: 5, queuedAt: 200 },
    { id: "c", priority: 0, queuedAt: 300 },
  ];
  expect(computeReorderTarget(queue, "c", "up")).toEqual({ oldPosition: 3, newPosition: 2, targetPriority: 6, moved: true });
  expect(computeReorderTarget(queue, "c", "top")).toEqual({ oldPosition: 3, newPosition: 1, targetPriority: 11, moved: true });
  expect(computeReorderTarget(queue, "a", "down")).toEqual({ oldPosition: 1, newPosition: 2, targetPriority: 4, moved: true });
  expect(computeReorderTarget(queue, "a", "up")).toEqual({ oldPosition: 1, newPosition: 1, targetPriority: 10, moved: false });
  expect(computeReorderTarget(queue, "c", "down")).toEqual({ oldPosition: 3, newPosition: 3, targetPriority: 0, moved: false });
});

test("GET /v1/jobs returns live running, waiting with reasons, recent failed, runner usage, and enforces grant scoping", async () => {
  const h = await createTestHarness();

  // All-pool admin sees both pools and the unmatched job.
  const adminRes = await h.get("/v1/jobs", 100);
  expect(adminRes.status).toBe(200);
  const adminBody = await adminRes.json() as JobsSnapshot;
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
  const scopedBody = await scopedRes.json() as JobsSnapshot;
  expect(scopedBody.pools.map((p) => p.poolId)).toEqual(["pool-a"]);
  expect(scopedBody.waiting.every((j) => j.poolId === "pool-a")).toBe(true);
  expect(scopedBody.waiting.some((j) => j.id === poolBJobId || j.id === unmatchedJobId)).toBe(false);

  // Querying an unauthorized pool returns 404.
  expect((await h.get("/v1/jobs?pool=pool-b", 200)).status).toBe(404);

  // Over-budget pool reports "Over budget".
  await h.store.runBatch([{
    sql: `INSERT INTO budget_state (scope_kind, scope_id, hold_json, hold_generation, evaluated_at, version)
      VALUES ('pool', 'pool-a', $hold, 1, $at, 1)`,
    args: { $hold: JSON.stringify({ mode: "pause-starts", latchedAtMs: 1_700_000_000_000 }), $at: 1_700_000_600_000 },
  }]);
  h.route.invalidateCache();
  const budgetBody = await (await h.get("/v1/jobs?pool=pool-a", 100)).json() as JobsSnapshot;
  expect(budgetBody.waiting[0]?.waitingReason).toBe("Over budget");
});

test("enforces CSRF and read-only / pool-grant restrictions on all job action routes", async () => {
  const h = await createTestHarness();
  // Missing CSRF rejected with 401.
  expect((await h.post("/v1/jobs/cancel", { jobId: runningJobId, pipelineSlug: "app", buildNumber: 12, poolId: "pool-a" }, 100, "")).status).toBe(401);
  // Read-only user gets 403 on mutations.
  expect((await h.post("/v1/jobs/cancel", { jobId: runningJobId, pipelineSlug: "app", buildNumber: 12, poolId: "pool-a" }, 300)).status).toBe(403);
  expect((await h.post("/v1/jobs/start-runner", { poolId: "pool-a" }, 300)).status).toBe(403);
  expect((await h.post("/v1/jobs/intake", { poolId: "pool-a", paused: true }, 300)).status).toBe(403);
  // Pool-a manager cannot mutate pool-b (404).
  expect((await h.post("/v1/jobs/start-runner", { poolId: "pool-b" }, 200)).status).toBe(404);
});

test("cancel, cancel-and-replace, start-runner, and intake pause/resume execute and write audit logs", async () => {
  const h = await createTestHarness();

  // 1. Cancel waiting job
  const cancelRes = await h.post("/v1/jobs/cancel", {
    jobId: waitingJob2Id, pipelineSlug: "app", buildNumber: 12, poolId: "pool-a", label: "Build",
  }, 200);
  expect(cancelRes.status).toBe(200);
  expect(h.calls.canceled).toContainEqual({ pipelineSlug: "app", buildNumber: 12, jobId: waitingJob2Id });

  // 2. Cancel running job and replace runner
  const replaceRes = await h.post("/v1/jobs/cancel-and-replace", {
    jobId: runningJobId, pipelineSlug: "app", buildNumber: 12, poolId: "pool-a", runnerId: "runner-1", label: "Unit tests",
  }, 200);
  expect(replaceRes.status).toBe(202);
  const replaceBody = await replaceRes.json() as { canceled: boolean; operationId: string };
  expect(replaceBody.canceled).toBe(true);
  expect(replaceBody.operationId).toBeTruthy();

  // 3. Start a runner now on pool-b (below maximum 3 -> scales from 0 occupied to 1)
  const startRes = await h.post("/v1/jobs/start-runner", { poolId: "pool-b" }, 100);
  expect(startRes.status).toBe(202);
  expect(await startRes.json()).toMatchObject({ poolId: "pool-b", targetRunners: 1 });

  // 4. Pause and resume pool intake
  const pauseRes = await h.post("/v1/jobs/intake", { poolId: "pool-a", paused: true }, 200);
  expect(pauseRes.status).toBe(200);
  expect(await pauseRes.json()).toMatchObject({ poolId: "pool-a", intakePaused: true, affectedAgents: [agentAId] });
  expect(h.calls.pausedAgents).toEqual([agentAId]);

  const pausedSnapshot = await (await h.get("/v1/jobs?pool=pool-a", 200)).json() as JobsSnapshot;
  expect(pausedSnapshot.pools[0]?.intakePaused).toBe(true);
  expect(pausedSnapshot.waiting[0]?.waitingReason).toBe("Pool intake paused");

  const resumeRes = await h.post("/v1/jobs/intake", { poolId: "pool-a", paused: false }, 200);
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
  const upRes = await h.post("/v1/jobs/reorder", {
    jobId: waitingJob3Id, pipelineSlug: "app", buildNumber: 12, poolId: "pool-a", direction: "up",
  }, 200);
  expect(upRes.status).toBe(200);
  expect(await upRes.json()).toEqual({
    moved: true, oldPosition: 3, newPosition: 2, priority: 6, fallbackUsed: false, newJobId: null, newJobUrl: null,
  });

  // Switch provider to reject in-place reprioritization
  h.setInPlaceReorder(false);
  const needsConfirmRes = await h.post("/v1/jobs/reorder", {
    jobId: waitingJob3Id, pipelineSlug: "app", buildNumber: 12, poolId: "pool-a", direction: "top",
  }, 200);
  expect(needsConfirmRes.status).toBe(409);
  expect(await needsConfirmRes.json()).toMatchObject({
    error: "reprioritize-requires-requeue",
    requiresFallback: true,
    oldPosition: 3,
    newPosition: 1,
    targetPriority: 11,
  });

  // Confirmed fallback executes cancel + requeue and logs old/new positions
  const fallbackRes = await h.post("/v1/jobs/reorder", {
    jobId: waitingJob3Id, pipelineSlug: "app", buildNumber: 12, poolId: "pool-a", direction: "top", allowFallback: true,
  }, 200);
  expect(fallbackRes.status).toBe(200);
  expect(await fallbackRes.json()).toMatchObject({
    moved: true, oldPosition: 3, newPosition: 1, priority: 11, fallbackUsed: true, newJobId: requeuedJobId,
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

  const retrySingle = await h.post("/v1/jobs/retry", {
    jobId: failedJob1Id, pipelineSlug: "app", buildNumber: 11, poolId: "pool-a", highPriority: true,
  }, 200);
  expect(retrySingle.status).toBe(200);
  expect(await retrySingle.json()).toMatchObject({
    retried: {
      jobId: retriedJobId,
      originalJobId: failedJob1Id,
      highPriority: true,
      priority: 100,
    },
  });

  const retryAll = await h.post("/v1/jobs/retry-build", {
    pipelineSlug: "app", buildNumber: 11, poolId: "pool-a", highPriority: false,
  }, 200);
  expect(retryAll.status).toBe(200);
  const retryAllBody = await retryAll.json() as BuildkiteRetryBuildResult;
  expect(retryAllBody.retried.map((r) => r.originalJobId)).toEqual([failedJob1Id, failedJob2Id]);

  const activity = await readActivity(h.store, ["pool-a"]);
  expect(activity.some((e) => e.action === "retry-job")).toBe(true);
  expect(activity.some((e) => e.action === "retry-build")).toBe(true);
});

test("oldest-wait threshold surfaces a queue-wait-high alert in computeAlerts", async () => {
  const h = await createTestHarness({ thresholdSeconds: 300 });
  const summaries = await h.route.readQueueSummaries({ allPools: true });
  const alerts = computeAlerts({
    pools: h.pools,
    facts: { heartbeatAt: 1_700_000_590_000, overdue: [], registration: [], quotaHold: false, databaseBytes: 1000 },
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
  });
});

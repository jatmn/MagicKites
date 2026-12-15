import type { AuthenticatedPrincipal } from "../auth/github.ts";
import type { Capability, GitHubGrants, GrantSummary } from "../auth/grants.ts";
import type { PoolSnapshot, ReportedSnapshot } from "../fleet/routes.ts";
import { missingPilotGates, type PilotGate } from "../../../packages/control/engine/engine.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import { readBudgets, type StoredBudget } from "../../../packages/control/store/budget.ts";
import type { OperationSubmission, OperationSubmissionResult } from "../../../packages/control/store/contracts.ts";
import { readPoolCapacity } from "../../../packages/control/store/operations.ts";
import { readPoolPolicy } from "../../../packages/control/store/policy.ts";
import { bytesPerMiB } from "../../../packages/control/store/runner-resources.ts";
import type {
  BuildkiteLiveJob,
  BuildkiteLiveJobsSnapshot,
  BuildkiteReadClient,
  BuildkiteWriteClient,
} from "../../../packages/providers/buildkite.ts";
import { ProviderWriteError } from "../../../packages/providers/http.ts";

export type WaitingReason =
  | "All runners busy"
  | "Starting a runner"
  | "Pool at its maximum runners"
  | "Over budget"
  | "Pool intake paused"
  | "No pool matches this job's tags";

export interface RunningJobUsage {
  memoryBytes: number | null;
  memoryLimitBytes: number | null;
  configuredMemoryBytes: number | null;
  podMemoryLimitBytes: number | null;
  diskBytes: number | null;
  diskLimitBytes: number | null;
  buildsBytes: number | null;
}

export interface RunningJobItem {
  id: string;
  graphqlId: string | null;
  buildId: string;
  buildNumber: number;
  pipelineSlug: string;
  pipelineName: string;
  repository: string | null;
  label: string;
  webUrl: string | null;
  poolId: string | null;
  poolName: string | null;
  queue: string | null;
  runnerId: string | null;
  runnerName: string | null;
  agentId: string | null;
  agentName: string | null;
  queuedAt: number | null;
  startedAt: number | null;
  runnerUsage: RunningJobUsage | null;
}

export interface WaitingJobItem {
  id: string;
  graphqlId: string | null;
  buildId: string;
  buildNumber: number;
  pipelineSlug: string;
  pipelineName: string;
  repository: string | null;
  label: string;
  webUrl: string | null;
  poolId: string | null;
  poolName: string | null;
  queue: string | null;
  agentQueryRules: readonly string[];
  priority: number;
  position: number;
  queuedAt: number | null;
  waitSeconds: number | null;
  waitingReason: WaitingReason;
}

export interface RecentFailedJobItem {
  id: string;
  buildId: string;
  buildNumber: number;
  pipelineSlug: string;
  pipelineName: string;
  repository: string | null;
  label: string;
  state: "failed" | "canceled" | "timed_out";
  webUrl: string | null;
  poolId: string | null;
  poolName: string | null;
  queue: string | null;
  finishedAt: number | null;
  exitStatus: number | null;
  failureReason: string | null;
  retriedInJobId: string | null;
  retriedInJobUrl: string | null;
}

export interface PoolCurrentJobSummary {
  id: string;
  label: string;
  webUrl: string | null;
  startedAt: number | null;
  runnerId: string | null;
  runnerName: string | null;
  pipelineName: string;
}

export interface PoolQueueSummary {
  poolId: string;
  poolName: string;
  queue: string;
  runningCount: number;
  queueDepth: number;
  oldestWaitSeconds: number | null;
  intakePaused: boolean;
  oldestWaitAlertThresholdSeconds: number;
  waitThresholdExceeded: boolean;
  canStartRunner: boolean;
  inFlight: number;
  effectiveOperatingMaximum: number | null;
  currentJobs: PoolCurrentJobSummary[];
}

export interface PoolQueueAlertSummary {
  poolId: string;
  poolName: string;
  queue: string;
  queueDepth: number;
  oldestWaitSeconds: number | null;
  intakePaused: boolean;
  oldestWaitAlertThresholdSeconds: number;
}

export interface JobsSnapshot {
  access: { githubUserId: number; pools: "*" | readonly string[] };
  running: RunningJobItem[];
  waiting: WaitingJobItem[];
  recentFailed: RecentFailedJobItem[];
  pools: PoolQueueSummary[];
  writesEnabled: boolean;
  missingRetirementChecks: readonly string[];
  generatedAt: number;
}

export interface JobsRoutesOptions {
  readPrincipal(request: Request): Promise<AuthenticatedPrincipal | null>;
  grants: GitHubGrants;
  store: BatchRunner & {
    submitOperation(command: OperationSubmission): OperationSubmissionResult | Promise<OperationSubmissionResult>;
  };
  readPools(scope: { allPools: true } | { poolIds: readonly string[] }): Promise<readonly PoolSnapshot[]>;
  reported?(podId: string): ReportedSnapshot | null;
  buildkite: Partial<Pick<BuildkiteReadClient, "listLiveJobs">>;
  buildkiteWrite: Partial<Pick<
    BuildkiteWriteClient,
    "pauseAgent" | "resumeAgent" | "cancelJob" | "reprioritizeJob" | "retryJob" | "retryFailedJobsInBuild"
  >>;
  writesEnabled: boolean;
  verified: ReadonlySet<PilotGate>;
  oldestWaitAlertThresholdSeconds?: number;
  now?: () => number;
  onSubmitted?: () => void;
  onChanged?: () => void;
  log?: (event: string, detail?: Record<string, string | number>) => void;
}

export const defaultOldestWaitAlertThresholdSeconds = 300;
const liveCacheTtlMs = 5_000;
const hour = 3_600_000;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const poolIdPattern = /^[^/\\,*:\s\x00-\x1f\x7f]{1,128}$/;
const pipelineSlugPattern = /^[a-z0-9][a-z0-9_-]{0,100}$/i;
const runnerIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string, readonly field?: string, readonly detail?: string) {
    super(code);
  }
}

function reply(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

function sha256(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RequestError(400, "invalid-body");
  }
  return value as Record<string, unknown>;
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
    throw new RequestError(415, "json-required");
  }
  try {
    return object(await request.json());
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, "invalid-body");
  }
}

function textField(body: Record<string, unknown>, field: string, pattern: RegExp, max = 128): string {
  const value = body[field];
  if (typeof value !== "string" || value.length > max || !pattern.test(value)) {
    throw new RequestError(400, "invalid-field", field);
  }
  return value;
}

function optionalPoolId(body: Record<string, unknown>): string | null {
  const value = body.poolId;
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !poolIdPattern.test(value) || value === "." || value === "..") {
    throw new RequestError(400, "invalid-field", "poolId");
  }
  return value;
}

function positiveInt(body: Record<string, unknown>, field: string): number {
  const value = body[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new RequestError(400, "invalid-field", field);
  }
  return value;
}

/** Deterministic mapping from pool/budget/intake/runner state to plain-language waiting reason. */
export function classifyWaitingReason(input: {
  hasMatchingPool: boolean;
  intakePaused: boolean;
  overBudget: boolean;
  startingRunner: boolean;
  atMaximum: boolean;
}): WaitingReason {
  if (!input.hasMatchingPool) return "No pool matches this job's tags";
  if (input.intakePaused) return "Pool intake paused";
  if (input.overBudget) return "Over budget";
  if (input.startingRunner) return "Starting a runner";
  if (input.atMaximum) return "Pool at its maximum runners";
  return "All runners busy";
}

export interface ReorderCalculation {
  oldPosition: number;
  newPosition: number;
  targetPriority: number;
  moved: boolean;
}

/** Compute the target priority and 1-based positions for a move-up, move-down, or move-to-top reorder. */
export function computeReorderTarget(
  waitingJobs: readonly Pick<BuildkiteLiveJob, "id" | "priority" | "queuedAt">[],
  jobId: string,
  direction: "up" | "down" | "top",
): ReorderCalculation | null {
  const ordered = [...waitingJobs].sort((a, b) =>
    b.priority - a.priority ||
    (a.queuedAt ?? Number.MAX_SAFE_INTEGER) - (b.queuedAt ?? Number.MAX_SAFE_INTEGER) ||
    a.id.localeCompare(b.id),
  );
  const index = ordered.findIndex((job) => job.id === jobId);
  if (index === -1) return null;
  const current = ordered[index]!;
  const oldPosition = index + 1;

  if (direction === "top") {
    if (index === 0) {
      return { oldPosition: 1, newPosition: 1, targetPriority: current.priority, moved: false };
    }
    const first = ordered[0]!;
    return {
      oldPosition,
      newPosition: 1,
      targetPriority: Math.min(10_000, first.priority + 1),
      moved: true,
    };
  }

  if (direction === "up") {
    if (index === 0) {
      return { oldPosition: 1, newPosition: 1, targetPriority: current.priority, moved: false };
    }
    const above = ordered[index - 1]!;
    return {
      oldPosition,
      newPosition: index,
      targetPriority: Math.min(10_000, above.priority + 1),
      moved: true,
    };
  }

  // direction === "down"
  if (index === ordered.length - 1) {
    return { oldPosition, newPosition: oldPosition, targetPriority: current.priority, moved: false };
  }
  const below = ordered[index + 1]!;
  return {
    oldPosition,
    newPosition: oldPosition + 1,
    targetPriority: Math.max(-10_000, below.priority - 1),
    moved: true,
  };
}

function matchPoolForJob(
  job: Pick<BuildkiteLiveJob, "queue" | "agentQueryRules">,
  pools: readonly PoolSnapshot[],
): PoolSnapshot | null {
  const targetQueue = job.queue ?? (job.agentQueryRules.length === 0 ? "default" : null);
  if (!targetQueue) return null;
  return pools.find((pool) => pool.queue === targetQueue) ?? null;
}

function poolHasStartingRunner(pool: PoolSnapshot): boolean {
  const runners = pool.current?.runners ?? [];
  if (runners.some((runner) => runner.state === "creating" || runner.state === "starting")) return true;
  if (pool.desired !== undefined && pool.desired !== null && pool.desired > runners.length) return true;
  return false;
}

function poolIsAtMaximum(pool: PoolSnapshot): boolean {
  if (pool.capped) return true;
  if (pool.effectiveOperatingMaximum !== undefined) {
    return pool.effectiveOperatingMaximum <= 0 || pool.inFlight >= pool.effectiveOperatingMaximum;
  }
  return false;
}

function poolIsOverBudget(
  poolId: string,
  budgets: { fleet: StoredBudget; pools: ReadonlyMap<string, StoredBudget> } | null,
): boolean {
  if (!budgets) return false;
  if (budgets.fleet.hold !== null) return true;
  const poolBudget = budgets.pools.get(poolId);
  return poolBudget?.hold !== null && poolBudget !== undefined;
}

function poolAllAgentsPaused(pool: PoolSnapshot): boolean {
  const agents = pool.queueAgents;
  if (!agents || agents.length === 0) return false;
  const connected = agents.filter((agent) => agent.connection === "connected");
  return connected.length > 0 && connected.every((agent) => agent.paused === true);
}

function findRunnerForJob(
  job: BuildkiteLiveJob,
  pools: readonly PoolSnapshot[],
  reported?: (podId: string) => ReportedSnapshot | null,
): {
  pool: PoolSnapshot | null;
  runnerId: string | null;
  runnerName: string | null;
  usage: RunningJobUsage | null;
} {
  for (const pool of pools) {
    for (const runner of pool.current?.runners ?? []) {
      for (const pod of runner.pods) {
        const agent = pod.agent && pod.agent !== "unknown" ? pod.agent : null;
        if (!agent) continue;
        const matchesAgent = (job.agentId && agent.id === job.agentId) || (agent.job && agent.job.id === job.id);
        if (!matchesAgent) continue;
        const telemetry = reported?.(pod.id) ?? null;
        const configuredMemoryBytes = runner.resourceLimits?.memoryMiB !== undefined
          ? runner.resourceLimits.memoryMiB * bytesPerMiB
          : pool.resourceLimits?.memoryMiB !== undefined
            ? pool.resourceLimits.memoryMiB * bytesPerMiB
            : null;
        const podMemoryLimitBytes = pod.ramLimitBytes;
        const memoryLimitBytes = configuredMemoryBytes ?? podMemoryLimitBytes;
        const memoryBytes = pod.ramBytes ?? telemetry?.memoryBytes ?? null;
        const buildsBytes = telemetry?.buildsBytes ?? null;
        const diskBytes = pod.ephemeralBytes ?? buildsBytes;
        const diskLimitBytes = pod.ephemeralLimitBytes;
        return {
          pool,
          runnerId: runner.id,
          runnerName: runner.name,
          usage: {
            memoryBytes,
            memoryLimitBytes,
            configuredMemoryBytes,
            podMemoryLimitBytes,
            diskBytes,
            diskLimitBytes,
            buildsBytes,
          },
        };
      }
    }
    const queueAgent = job.agentId
      ? pool.queueAgents?.find((agent) => agent.id === job.agentId)
      : pool.queueAgents?.find((agent) => agent.job?.id === job.id);
    if (queueAgent) {
      return { pool, runnerId: null, runnerName: queueAgent.name, usage: null };
    }
  }
  const pool = matchPoolForJob(job, pools);
  return { pool, runnerId: null, runnerName: job.agentName, usage: null };
}

function synthesizeRunningFromFleet(
  pools: readonly PoolSnapshot[],
  reported?: (podId: string) => ReportedSnapshot | null,
): RunningJobItem[] {
  const items: RunningJobItem[] = [];
  const seen = new Set<string>();
  for (const pool of pools) {
    for (const runner of pool.current?.runners ?? []) {
      for (const pod of runner.pods) {
        const agent = pod.agent && pod.agent !== "unknown" ? pod.agent : null;
        if (!agent?.job || seen.has(agent.job.id)) continue;
        seen.add(agent.job.id);
        const telemetry = reported?.(pod.id) ?? null;
        const configuredMemoryBytes = runner.resourceLimits?.memoryMiB !== undefined
          ? runner.resourceLimits.memoryMiB * bytesPerMiB
          : pool.resourceLimits?.memoryMiB !== undefined
            ? pool.resourceLimits.memoryMiB * bytesPerMiB
            : null;
        items.push({
          id: agent.job.id,
          graphqlId: null,
          buildId: "",
          buildNumber: 0,
          pipelineSlug: "",
          pipelineName: pool.queue,
          repository: null,
          label: agent.job.label,
          webUrl: agent.job.webUrl,
          poolId: pool.id,
          poolName: pool.name,
          queue: pool.queue,
          runnerId: runner.id,
          runnerName: runner.name,
          agentId: agent.id,
          agentName: agent.name,
          queuedAt: null,
          startedAt: agent.job.startedAt,
          runnerUsage: {
            memoryBytes: pod.ramBytes ?? telemetry?.memoryBytes ?? null,
            memoryLimitBytes: configuredMemoryBytes ?? pod.ramLimitBytes,
            configuredMemoryBytes,
            podMemoryLimitBytes: pod.ramLimitBytes,
            diskBytes: pod.ephemeralBytes ?? telemetry?.buildsBytes ?? null,
            diskLimitBytes: pod.ephemeralLimitBytes,
            buildsBytes: telemetry?.buildsBytes ?? null,
          },
        });
      }
    }
  }
  return items;
}

/**
 * Live jobs, waiting queue, recent failed/canceled jobs, and audited job/queue controls.
 * Reuses existing `operations` + `operation_events` for durable audit trails & intake pause persistence
 * with zero schema changes.
 */
export function createJobsRoutes(options: JobsRoutesOptions) {
  const now = options.now ?? Date.now;
  const thresholdSeconds = options.oldestWaitAlertThresholdSeconds ?? defaultOldestWaitAlertThresholdSeconds;
  const intakePaused = new Map<string, boolean>();
  let intakeLoaded = false;
  let cachedLiveJobs: { value: BuildkiteLiveJobsSnapshot; expiresAt: number } | null = null;
  let liveJobsInFlight: Promise<BuildkiteLiveJobsSnapshot> | null = null;

  function invalidateCache() {
    cachedLiveJobs = null;
  }

  async function ensureIntakeLoaded(): Promise<void> {
    if (intakeLoaded) return;
    try {
      const [rows] = await options.store.runBatch([{
        sql: `SELECT o.pool_id AS poolId, o.kind
          FROM operations AS o
          WHERE o.kind IN ('pause-intake', 'resume-intake')
            AND o.rowid = (
              SELECT o2.rowid FROM operations AS o2
              WHERE o2.pool_id = o.pool_id AND o2.kind IN ('pause-intake', 'resume-intake')
              ORDER BY coalesce(o2.activity_at, o2.finished_at, o2.next_at) DESC, o2.rowid DESC
              LIMIT 1
            )`,
      }]);
      for (const row of rows ?? []) {
        intakePaused.set(String(row.poolId), String(row.kind) === "pause-intake");
      }
      intakeLoaded = true;
    } catch {
      // If schema isn't ready yet or query fails, retry on next read.
    }
  }

  async function recordAudit(
    user: AuthenticatedPrincipal,
    poolId: string | null,
    kind: string,
    target: Record<string, unknown>,
    outcomeCode = "ok",
  ): Promise<void> {
    const at = now();
    if (!poolId) {
      options.log?.(`job-${kind}`, { actor: user.githubUserId });
      return;
    }
    const id = crypto.randomUUID();
    const requestKey = `audit:${kind}:${id}`;
    const targetJson = JSON.stringify(target);
    const requestHash = sha256(`${kind}:${poolId}:${user.githubUserId}:${targetJson}`);
    await options.store.runBatch([
      {
        sql: `INSERT INTO operations (
            id, pool_id, runner_id, request_key, request_hash, expected_revision, kind, affects_capacity,
            target_json, initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline,
            finished_at, activity_at, provider_effect_uncertain
          ) VALUES (
            $id, $poolId, NULL, $requestKey, $requestHash, 0, $kind, 0,
            $targetJson, 'github', $actorId, 'api', 0, 'done', $at, $at,
            $at, $at, 0
          )`,
        args: {
          $id: id,
          $poolId: poolId,
          $requestKey: requestKey,
          $requestHash: requestHash,
          $kind: kind,
          $targetJson: targetJson,
          $actorId: String(user.githubUserId),
          $at: at,
        },
      },
      {
        sql: `INSERT INTO operation_events (
            operation_id, sequence, occurred_at, initiator_type, initiator_id, from_phase, to_phase, outcome_code
          ) VALUES ($id, 0, $at, 'github', $actorId, NULL, 'done', $outcome)`,
        args: { $id: id, $at: at, $actorId: String(user.githubUserId), $outcome: outcomeCode },
      },
    ]);
  }

  async function readLiveJobs(signal?: AbortSignal, force = false): Promise<BuildkiteLiveJobsSnapshot | null> {
    if (!options.buildkite.listLiveJobs) return null;
    const time = now();
    if (!force && cachedLiveJobs && time < cachedLiveJobs.expiresAt) {
      return cachedLiveJobs.value;
    }
    if (!force && liveJobsInFlight) return liveJobsInFlight;
    const promise = options.buildkite.listLiveJobs({ signal }).then((snapshot) => {
      cachedLiveJobs = { value: snapshot, expiresAt: now() + liveCacheTtlMs };
      return snapshot;
    }).finally(() => {
      if (liveJobsInFlight === promise) liveJobsInFlight = null;
    });
    liveJobsInFlight = promise;
    return promise;
  }

  async function buildSnapshot(
    scope: { allPools: true } | { poolIds: readonly string[] },
    access: { githubUserId: number; pools: "*" | readonly string[] },
    optionsFilter?: { poolId?: string; signal?: AbortSignal; force?: boolean },
  ): Promise<JobsSnapshot> {
    await ensureIntakeLoaded();
    const poolScope = "allPools" in scope ? "*" as const : scope.poolIds;
    const [pools, budgets, live] = await Promise.all([
      options.readPools(scope),
      readBudgets(options.store, poolScope).catch(() => null),
      readLiveJobs(optionsFilter?.signal, optionsFilter?.force),
    ]);

    const time = now();
    const allowedPools = new Set(pools.map((pool) => pool.id));
    const canSeeUnmatched = access.pools === "*" && !optionsFilter?.poolId;

    const running: RunningJobItem[] = [];
    if (live) {
      for (const job of live.running) {
        const matched = findRunnerForJob(job, pools, options.reported);
        const poolId = matched.pool?.id ?? null;
        if (optionsFilter?.poolId && poolId !== optionsFilter.poolId) continue;
        if (poolId !== null ? !allowedPools.has(poolId) : !canSeeUnmatched) continue;
        running.push({
          id: job.id,
          graphqlId: job.graphqlId,
          buildId: job.buildId,
          buildNumber: job.buildNumber,
          pipelineSlug: job.pipelineSlug,
          pipelineName: job.pipelineName,
          repository: job.repository,
          label: job.label,
          webUrl: job.webUrl,
          poolId,
          poolName: matched.pool?.name ?? null,
          queue: job.queue ?? matched.pool?.queue ?? null,
          runnerId: matched.runnerId,
          runnerName: matched.runnerName,
          agentId: job.agentId,
          agentName: job.agentName,
          queuedAt: job.queuedAt,
          startedAt: job.startedAt,
          runnerUsage: matched.usage,
        });
      }
    } else {
      for (const item of synthesizeRunningFromFleet(pools, options.reported)) {
        if (optionsFilter?.poolId && item.poolId !== optionsFilter.poolId) continue;
        running.push(item);
      }
    }

    const waitingByBucket = new Map<string, BuildkiteLiveJob[]>();
    for (const job of live?.waiting ?? []) {
      const pool = matchPoolForJob(job, pools);
      const poolId = pool?.id ?? null;
      if (optionsFilter?.poolId && poolId !== optionsFilter.poolId) continue;
      if (poolId !== null ? !allowedPools.has(poolId) : !canSeeUnmatched) continue;
      const bucket = poolId ?? "__unmatched__";
      const list = waitingByBucket.get(bucket) ?? [];
      list.push(job);
      waitingByBucket.set(bucket, list);
    }

    const poolById = new Map(pools.map((pool) => [pool.id, pool]));
    const waiting: WaitingJobItem[] = [];
    for (const [bucket, jobs] of waitingByBucket) {
      jobs.sort((a, b) =>
        b.priority - a.priority ||
        (a.queuedAt ?? Number.MAX_SAFE_INTEGER) - (b.queuedAt ?? Number.MAX_SAFE_INTEGER) ||
        a.id.localeCompare(b.id),
      );
      const pool = bucket === "__unmatched__" ? null : (poolById.get(bucket) ?? null);
      const paused = pool ? (intakePaused.get(pool.id) === true || pool.power?.off === true || poolAllAgentsPaused(pool)) : false;
      const overBudget = pool ? poolIsOverBudget(pool.id, budgets) : false;
      const startingRunner = pool ? poolHasStartingRunner(pool) : false;
      const atMaximum = pool ? poolIsAtMaximum(pool) : false;
      const waitingReason = classifyWaitingReason({
        hasMatchingPool: pool !== null,
        intakePaused: paused,
        overBudget,
        startingRunner,
        atMaximum,
      });

      jobs.forEach((job, index) => {
        const waitSeconds = job.queuedAt !== null ? Math.max(0, Math.floor((time - job.queuedAt) / 1_000)) : null;
        waiting.push({
          id: job.id,
          graphqlId: job.graphqlId,
          buildId: job.buildId,
          buildNumber: job.buildNumber,
          pipelineSlug: job.pipelineSlug,
          pipelineName: job.pipelineName,
          repository: job.repository,
          label: job.label,
          webUrl: job.webUrl,
          poolId: pool?.id ?? null,
          poolName: pool?.name ?? null,
          queue: job.queue ?? pool?.queue ?? null,
          agentQueryRules: job.agentQueryRules,
          priority: job.priority,
          position: index + 1,
          queuedAt: job.queuedAt,
          waitSeconds,
          waitingReason,
        });
      });
    }

    const recentFailed: RecentFailedJobItem[] = [];
    for (const job of live?.recentFailed ?? []) {
      const matched = findRunnerForJob(job, pools, options.reported);
      const poolId = matched.pool?.id ?? null;
      if (optionsFilter?.poolId && poolId !== optionsFilter.poolId) continue;
      if (poolId !== null ? !allowedPools.has(poolId) : !canSeeUnmatched) continue;
      recentFailed.push({
        id: job.id,
        buildId: job.buildId,
        buildNumber: job.buildNumber,
        pipelineSlug: job.pipelineSlug,
        pipelineName: job.pipelineName,
        repository: job.repository,
        label: job.label,
        state: job.state === "canceled" ? "canceled" : job.state === "timed_out" ? "timed_out" : "failed",
        webUrl: job.webUrl,
        poolId,
        poolName: matched.pool?.name ?? null,
        queue: job.queue ?? matched.pool?.queue ?? null,
        finishedAt: job.finishedAt,
        exitStatus: job.exitStatus,
        failureReason: job.failureReason,
        retriedInJobId: job.retriedInJobId,
        retriedInJobUrl: job.retriedInJobUrl,
      });
    }

    const visiblePools = optionsFilter?.poolId
      ? pools.filter((pool) => pool.id === optionsFilter.poolId)
      : pools;

    const poolSummaries: PoolQueueSummary[] = visiblePools.map((pool) => {
      const poolRunning = running.filter((job) => job.poolId === pool.id);
      const poolWaiting = waiting.filter((job) => job.poolId === pool.id);
      let oldestWaitSeconds: number | null = null;
      for (const job of poolWaiting) {
        if (job.waitSeconds !== null) {
          oldestWaitSeconds = oldestWaitSeconds === null ? job.waitSeconds : Math.max(oldestWaitSeconds, job.waitSeconds);
        }
      }
      const paused = intakePaused.get(pool.id) === true;
      const effectiveMax = pool.effectiveOperatingMaximum ?? null;
      const canStartRunner = options.writesEnabled &&
        pool.power?.off !== true &&
        effectiveMax !== null &&
        effectiveMax > 0 &&
        pool.inFlight < effectiveMax;
      return {
        poolId: pool.id,
        poolName: pool.name,
        queue: pool.queue,
        runningCount: poolRunning.length,
        queueDepth: poolWaiting.length,
        oldestWaitSeconds,
        intakePaused: paused,
        oldestWaitAlertThresholdSeconds: thresholdSeconds,
        waitThresholdExceeded: oldestWaitSeconds !== null && oldestWaitSeconds >= thresholdSeconds,
        canStartRunner,
        inFlight: pool.inFlight,
        effectiveOperatingMaximum: effectiveMax,
        currentJobs: poolRunning.map((job) => ({
          id: job.id,
          label: job.label,
          webUrl: job.webUrl,
          startedAt: job.startedAt,
          runnerId: job.runnerId,
          runnerName: job.runnerName,
          pipelineName: job.pipelineName,
        })),
      };
    });

    return {
      access,
      running,
      waiting,
      recentFailed,
      pools: poolSummaries,
      writesEnabled: options.writesEnabled,
      missingRetirementChecks: missingPilotGates(options.verified),
      generatedAt: time,
    };
  }

  /** Lightweight queue summaries for /v1/alerts oldest-wait threshold checks. */
  async function readQueueSummaries(
    scope: { allPools: true } | { poolIds: readonly string[] },
  ): Promise<ReadonlyMap<string, PoolQueueAlertSummary>> {
    if (!options.buildkite.listLiveJobs) return new Map();
    await ensureIntakeLoaded();
    const [pools, live] = await Promise.all([
      options.readPools(scope),
      readLiveJobs().catch(() => null),
    ]);
    if (!live) return new Map();
    const time = now();
    const map = new Map<string, PoolQueueAlertSummary>();
    for (const pool of pools) {
      map.set(pool.id, {
        poolId: pool.id,
        poolName: pool.name,
        queue: pool.queue,
        queueDepth: 0,
        oldestWaitSeconds: null,
        intakePaused: intakePaused.get(pool.id) === true,
        oldestWaitAlertThresholdSeconds: thresholdSeconds,
      });
    }
    for (const job of live.waiting) {
      const pool = matchPoolForJob(job, pools);
      if (!pool) continue;
      const summary = map.get(pool.id);
      if (!summary) continue;
      summary.queueDepth += 1;
      if (job.queuedAt !== null) {
        const wait = Math.max(0, Math.floor((time - job.queuedAt) / 1_000));
        summary.oldestWaitSeconds = summary.oldestWaitSeconds === null ? wait : Math.max(summary.oldestWaitSeconds, wait);
      }
    }
    return map;
  }

  function authorizePoolAction(
    user: AuthenticatedPrincipal,
    grant: GrantSummary,
    poolId: string | null,
    capability: Capability,
  ): void {
    if (poolId !== null) {
      if (!options.grants.allows(user.githubUserId, "view-status", { kind: "pool", poolId })) {
        throw new RequestError(404, "not-found");
      }
      if (!options.grants.allows(user.githubUserId, capability, { kind: "pool", poolId })) {
        throw new RequestError(403, "forbidden");
      }
      return;
    }
    // Unmatched jobs (no pool) require all-pool manager/admin access.
    if (grant.pools !== "*") throw new RequestError(404, "not-found");
    if (!options.grants.allows(user.githubUserId, "pause-fleet", { kind: "installation" })) {
      throw new RequestError(403, "forbidden");
    }
  }

  async function resolvePoolForJobRef(
    explicitPoolId: string | null,
    jobId: string,
    scope: { allPools: true } | { poolIds: readonly string[] },
  ): Promise<{ poolId: string | null; job: BuildkiteLiveJob | null; allWaiting: BuildkiteLiveJob[] }> {
    const [pools, live] = await Promise.all([
      options.readPools(scope),
      readLiveJobs(undefined, true).catch(() => null),
    ]);
    const allJobs = [...(live?.running ?? []), ...(live?.waiting ?? []), ...(live?.recentFailed ?? [])];
    const found = allJobs.find((item) => item.id === jobId) ?? null;
    if (explicitPoolId) {
      return { poolId: explicitPoolId, job: found, allWaiting: live?.waiting ?? [] };
    }
    if (!found) {
      return { poolId: null, job: null, allWaiting: live?.waiting ?? [] };
    }
    const matched = found.state === "running"
      ? findRunnerForJob(found, pools, options.reported).pool
      : matchPoolForJob(found, pools);
    return { poolId: matched?.id ?? null, job: found, allWaiting: live?.waiting ?? [] };
  }

  async function handleCancel(request: Request, user: AuthenticatedPrincipal, grant: GrantSummary): Promise<Response> {
    const body = await readJson(request);
    const jobId = textField(body, "jobId", uuidPattern);
    const pipelineSlug = textField(body, "pipelineSlug", pipelineSlugPattern, 100);
    const buildNumber = positiveInt(body, "buildNumber");
    const explicitPoolId = optionalPoolId(body);
    const scope = grant.pools === "*" ? { allPools: true as const } : { poolIds: grant.pools };
    const resolved = await resolvePoolForJobRef(explicitPoolId, jobId, scope);
    authorizePoolAction(user, grant, resolved.poolId, "pause-agent");
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");
    if (!options.buildkiteWrite.cancelJob) throw new RequestError(503, "jobs-write-unavailable");

    const graphqlId = typeof body.graphqlId === "string" && body.graphqlId.trim()
      ? body.graphqlId.trim()
      : resolved.job?.graphqlId ?? null;
    try {
      await options.buildkiteWrite.cancelJob({ pipelineSlug, buildNumber, jobId, graphqlId }, request.signal);
    } catch (error) {
      if (error instanceof ProviderWriteError && error.kind === "conflict") {
        return reply({ error: "job-already-finished", message: "The job is no longer running or waiting." }, 409);
      }
      return reply({ error: "job-cancel-failed", message: "Buildkite refused to cancel the job." }, 502);
    }

    const label = typeof body.label === "string" && body.label.trim()
      ? body.label.trim().slice(0, 200)
      : resolved.job?.label ?? jobId;
    await recordAudit(user, resolved.poolId, "cancel-job", {
      jobId, pipelineSlug, buildNumber, label, replaceRunner: false,
    });
    invalidateCache();
    options.onChanged?.();
    return reply({ canceled: true, jobId, poolId: resolved.poolId });
  }

  async function handleCancelAndReplace(request: Request, user: AuthenticatedPrincipal, grant: GrantSummary): Promise<Response> {
    const body = await readJson(request);
    const jobId = textField(body, "jobId", uuidPattern);
    const pipelineSlug = textField(body, "pipelineSlug", pipelineSlugPattern, 100);
    const buildNumber = positiveInt(body, "buildNumber");
    const poolId = textField(body, "poolId", poolIdPattern);
    const runnerId = textField(body, "runnerId", runnerIdPattern);
    authorizePoolAction(user, grant, poolId, "replace-runner");
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");
    const missing = missingPilotGates(options.verified);
    if (missing.length) return reply({ error: "retirement-not-verified", missing }, 409);
    if (!options.buildkiteWrite.cancelJob) throw new RequestError(503, "jobs-write-unavailable");

    const policy = await readPoolPolicy(options.store, poolId);
    if (!policy) return reply({ error: "not-found" }, 404);

    const graphqlId = typeof body.graphqlId === "string" && body.graphqlId.trim() ? body.graphqlId.trim() : null;
    try {
      await options.buildkiteWrite.cancelJob({ pipelineSlug, buildNumber, jobId, graphqlId }, request.signal);
    } catch (error) {
      if (!(error instanceof ProviderWriteError && error.kind === "conflict")) {
        return reply({ error: "job-cancel-failed", message: "Buildkite refused to cancel the job." }, 502);
      }
    }

    const time = now();
    const requestKey = `jobs-replace:${runnerId}:${jobId}:${time}`;
    const target = { runnerId };
    const submission = await options.store.submitOperation({
      poolId,
      runnerId,
      requestKey,
      requestHash: sha256(JSON.stringify(["replace-runner", target, user.githubUserId])),
      expectedRevision: policy.revision,
      kind: "replace-runner",
      affectsCapacity: true,
      targetJson: JSON.stringify(target),
      initiatorType: "github",
      initiatorId: String(user.githubUserId),
      reason: "jobs-cancel-and-replace",
      policyRevision: policy.revision,
      deadline: time + 6 * hour,
    });
    if (submission.status !== "accepted") {
      return reply({
        error: submission.status === "conflict" ? `conflict-${submission.reason}` : "not-found",
        canceled: true,
        jobId,
      }, submission.status === "not_found" ? 404 : 409);
    }

    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 200) : jobId;
    await recordAudit(user, poolId, "cancel-job", {
      jobId, pipelineSlug, buildNumber, label, replaceRunner: true, runnerId, operationId: submission.operationId,
    });
    invalidateCache();
    options.onSubmitted?.();
    options.onChanged?.();
    return reply({ canceled: true, jobId, poolId, runnerId, operationId: submission.operationId }, 202);
  }

  async function handleStartRunner(request: Request, user: AuthenticatedPrincipal, grant: GrantSummary): Promise<Response> {
    const body = await readJson(request);
    const poolId = textField(body, "poolId", poolIdPattern);
    authorizePoolAction(user, grant, poolId, "scale");
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");

    const policy = await readPoolPolicy(options.store, poolId);
    if (!policy) return reply({ error: "not-found" }, 404);
    if (policy.powerOff) {
      return reply({ error: "pool-power-off", message: "Turn the pool on before starting a runner." }, 409);
    }
    const capacity = await readPoolCapacity(options.store, poolId);
    const maximum = Math.min(capacity.ceiling ?? 0, capacity.operatingMaximum ?? capacity.ceiling ?? 0);
    const targetRunners = capacity.occupied + 1;
    if (maximum <= 0 || targetRunners > maximum) {
      return reply({
        error: "exceeds-operating-maximum",
        message: "Pool is already at its maximum runners.",
      }, 422);
    }

    const time = now();
    const target = { runners: targetRunners };
    const submission = await options.store.submitOperation({
      poolId,
      requestKey: `jobs-start:${poolId}:${targetRunners}:${time}`,
      requestHash: sha256(JSON.stringify(["scale", target, user.githubUserId])),
      expectedRevision: policy.revision,
      kind: "scale",
      affectsCapacity: true,
      targetJson: JSON.stringify(target),
      initiatorType: "github",
      initiatorId: String(user.githubUserId),
      reason: "jobs-start-runner",
      policyRevision: policy.revision,
      deadline: time + 6 * hour,
    });
    if (submission.status !== "accepted") {
      return reply({
        error: submission.status === "conflict" ? `conflict-${submission.reason}` : "operations-unavailable",
      }, submission.status === "conflict" ? 409 : 503);
    }

    invalidateCache();
    options.onSubmitted?.();
    options.onChanged?.();
    return reply({ operationId: submission.operationId, poolId, targetRunners }, 202);
  }

  async function handleIntake(request: Request, user: AuthenticatedPrincipal, grant: GrantSummary): Promise<Response> {
    const body = await readJson(request);
    const poolId = textField(body, "poolId", poolIdPattern);
    if (typeof body.paused !== "boolean") throw new RequestError(400, "invalid-field", "paused");
    const paused = body.paused;
    authorizePoolAction(user, grant, poolId, paused ? "pause-agent" : "resume-agent");
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");

    const policy = await readPoolPolicy(options.store, poolId);
    if (!policy) return reply({ error: "not-found" }, 404);

    // Best-effort pause or resume connected agents in this pool so live intake reflects the operator's choice.
    const pools = await options.readPools({ poolIds: [poolId] }).catch(() => [] as readonly PoolSnapshot[]);
    const pool = pools.find((entry) => entry.id === poolId);
    const connectedAgents = (pool?.queueAgents ?? []).filter((agent) => agent.connection === "connected");
    const affectedAgents: string[] = [];
    for (const agent of connectedAgents) {
      try {
        if (paused && options.buildkiteWrite.pauseAgent) {
          await options.buildkiteWrite.pauseAgent(agent.id, { note: "magickites:intake-paused", timeoutInMinutes: 60 });
          affectedAgents.push(agent.id);
        } else if (!paused && options.buildkiteWrite.resumeAgent) {
          await options.buildkiteWrite.resumeAgent(agent.id);
          affectedAgents.push(agent.id);
        }
      } catch (error) {
        if (!(error instanceof ProviderWriteError && error.kind === "conflict")) {
          options.log?.("jobs-intake-agent-error", { poolId, error: error instanceof Error ? error.name : "unknown" });
        }
      }
    }

    await ensureIntakeLoaded();
    intakePaused.set(poolId, paused);
    await recordAudit(user, poolId, paused ? "pause-intake" : "resume-intake", {
      poolId,
      paused,
      affectedAgents,
    });
    invalidateCache();
    options.onChanged?.();
    return reply({ poolId, intakePaused: paused, affectedAgents });
  }

  async function handleReorder(request: Request, user: AuthenticatedPrincipal, grant: GrantSummary): Promise<Response> {
    const body = await readJson(request);
    const jobId = textField(body, "jobId", uuidPattern);
    const pipelineSlug = textField(body, "pipelineSlug", pipelineSlugPattern, 100);
    const buildNumber = positiveInt(body, "buildNumber");
    const direction = body.direction;
    if (direction !== "up" && direction !== "down" && direction !== "top") {
      throw new RequestError(400, "invalid-field", "direction");
    }
    const allowFallback = body.allowFallback === true;
    const explicitPoolId = optionalPoolId(body);
    const scope = grant.pools === "*" ? { allPools: true as const } : { poolIds: grant.pools };
    const [pools, live] = await Promise.all([
      options.readPools(scope),
      readLiveJobs(request.signal, true),
    ]);
    if (!live) throw new RequestError(503, "jobs-unavailable");

    const foundJob = live.waiting.find((item) => item.id === jobId);
    if (!foundJob) return reply({ error: "job-not-found", message: "This job is no longer waiting in the queue." }, 404);
    const matchedPool = matchPoolForJob(foundJob, pools);
    const poolId = explicitPoolId ?? matchedPool?.id ?? null;
    authorizePoolAction(user, grant, poolId, "pause-agent");
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");
    if (!options.buildkiteWrite.reprioritizeJob) throw new RequestError(503, "jobs-write-unavailable");

    const sameQueueJobs = live.waiting.filter((item) => {
      const itemPool = matchPoolForJob(item, pools);
      return (itemPool?.id ?? null) === poolId;
    });
    const calc = computeReorderTarget(sameQueueJobs, jobId, direction);
    if (!calc) return reply({ error: "job-not-found" }, 404);
    if (!calc.moved) {
      return reply({
        moved: false,
        oldPosition: calc.oldPosition,
        newPosition: calc.newPosition,
        priority: calc.targetPriority,
        fallbackUsed: false,
      });
    }

    const graphqlId = typeof body.graphqlId === "string" && body.graphqlId.trim()
      ? body.graphqlId.trim()
      : foundJob.graphqlId;
    const result = await options.buildkiteWrite.reprioritizeJob({
      pipelineSlug,
      buildNumber,
      jobId,
      graphqlId,
      priority: calc.targetPriority,
      allowFallback,
    }, request.signal);

    if (result.status === "unsupported-in-place") {
      return reply({
        error: "reprioritize-requires-requeue",
        message: result.reason ?? "Buildkite cannot change the priority of an already-queued job in place. Confirm to cancel and requeue this job with the new priority.",
        requiresFallback: true,
        oldPosition: calc.oldPosition,
        newPosition: calc.newPosition,
        targetPriority: calc.targetPriority,
      }, 409);
    }

    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 200) : foundJob.label;
    await recordAudit(user, poolId, "reorder-job", {
      jobId,
      newJobId: result.newJobId ?? null,
      pipelineSlug,
      buildNumber,
      label,
      direction,
      oldPosition: calc.oldPosition,
      newPosition: calc.newPosition,
      priority: result.priority,
      fallbackUsed: result.fallbackUsed,
    });
    invalidateCache();
    options.onChanged?.();
    return reply({
      moved: true,
      oldPosition: calc.oldPosition,
      newPosition: calc.newPosition,
      priority: result.priority,
      fallbackUsed: result.fallbackUsed,
      newJobId: result.newJobId ?? null,
      newJobUrl: result.newJobUrl ?? null,
    });
  }

  async function handleRetry(request: Request, user: AuthenticatedPrincipal, grant: GrantSummary): Promise<Response> {
    const body = await readJson(request);
    const jobId = textField(body, "jobId", uuidPattern);
    const pipelineSlug = textField(body, "pipelineSlug", pipelineSlugPattern, 100);
    const buildNumber = positiveInt(body, "buildNumber");
    const highPriority = body.highPriority === true;
    const explicitPoolId = optionalPoolId(body);
    const scope = grant.pools === "*" ? { allPools: true as const } : { poolIds: grant.pools };
    const resolved = await resolvePoolForJobRef(explicitPoolId, jobId, scope);
    authorizePoolAction(user, grant, resolved.poolId, "pause-agent");
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");
    if (!options.buildkiteWrite.retryJob) throw new RequestError(503, "jobs-write-unavailable");

    let priority = 0;
    if (highPriority) {
      const highestWaiting = resolved.allWaiting.reduce((max, item) => Math.max(max, item.priority), 0);
      priority = Math.min(10_000, Math.max(100, highestWaiting + 10));
    }

    const retried = await options.buildkiteWrite.retryJob({
      pipelineSlug,
      buildNumber,
      jobId,
      priority: highPriority ? priority : undefined,
      highPriority,
    }, request.signal);

    const label = typeof body.label === "string" && body.label.trim()
      ? body.label.trim().slice(0, 200)
      : resolved.job?.label ?? jobId;
    const failureReason = typeof body.failureReason === "string" && body.failureReason.trim()
      ? body.failureReason.trim().slice(0, 200)
      : resolved.job?.failureReason ?? null;
    await recordAudit(user, resolved.poolId, "retry-job", {
      originalJobId: jobId,
      newJobId: retried.jobId,
      newJobUrl: retried.webUrl,
      pipelineSlug,
      buildNumber,
      label,
      failureReason,
      highPriority,
      priority: retried.priority,
    });
    invalidateCache();
    options.onChanged?.();
    return reply({ retried });
  }

  async function handleRetryBuild(request: Request, user: AuthenticatedPrincipal, grant: GrantSummary): Promise<Response> {
    const body = await readJson(request);
    const pipelineSlug = textField(body, "pipelineSlug", pipelineSlugPattern, 100);
    const buildNumber = positiveInt(body, "buildNumber");
    const highPriority = body.highPriority === true;
    const explicitPoolId = optionalPoolId(body);
    if (explicitPoolId !== null) {
      authorizePoolAction(user, grant, explicitPoolId, "pause-agent");
    }
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");
    if (!options.buildkiteWrite.retryFailedJobsInBuild) throw new RequestError(503, "jobs-write-unavailable");

    const scope = grant.pools === "*" ? { allPools: true as const } : { poolIds: grant.pools };
    const [pools, live] = await Promise.all([
      options.readPools(scope),
      readLiveJobs(request.signal, true),
    ]);
    if (!live) throw new RequestError(503, "jobs-unavailable");

    const requestedIds = Array.isArray(body.jobIds)
      ? new Set(body.jobIds.filter((id): id is string => typeof id === "string" && uuidPattern.test(id)))
      : null;

    const matching = live.recentFailed.filter((job) =>
      job.pipelineSlug === pipelineSlug &&
      job.buildNumber === buildNumber &&
      (requestedIds === null || requestedIds.has(job.id)),
    );

    const authorizedJobs: Array<{ job: BuildkiteLiveJob; poolId: string | null }> = [];
    for (const job of matching) {
      const pool = matchPoolForJob(job, pools);
      const poolId = explicitPoolId ?? pool?.id ?? null;
      if (poolId !== null) {
        if (!options.grants.allows(user.githubUserId, "pause-agent", { kind: "pool", poolId })) continue;
      } else {
        if (grant.pools !== "*" || !options.grants.allows(user.githubUserId, "pause-fleet", { kind: "installation" })) continue;
      }
      authorizedJobs.push({ job, poolId });
    }
    if (authorizedJobs.length === 0) {
      return reply({ error: "no-retryable-jobs", message: "No authorized failed or canceled jobs found for this build." }, 404);
    }

    let priority: number | undefined;
    if (highPriority) {
      const highestWaiting = live.waiting.reduce((max, item) => Math.max(max, item.priority), 0);
      priority = Math.min(10_000, Math.max(100, highestWaiting + 10));
    }

    const result = await options.buildkiteWrite.retryFailedJobsInBuild({
      pipelineSlug,
      buildNumber,
      jobIds: authorizedJobs.map(({ job }) => job.id),
      priority,
      highPriority,
    }, request.signal);

    const auditedPools = new Set(authorizedJobs.map(({ poolId }) => poolId));
    for (const poolId of auditedPools) {
      const poolJobIds = new Set(authorizedJobs.filter((entry) => entry.poolId === poolId).map((entry) => entry.job.id));
      const poolRetried = result.retried.filter((entry) => poolJobIds.has(entry.originalJobId));
      await recordAudit(user, poolId, "retry-build", {
        pipelineSlug,
        buildNumber,
        highPriority,
        originalJobIds: [...poolJobIds],
        retriedJobIds: poolRetried.map((entry) => entry.jobId),
        failedCount: result.failed.filter((entry) => poolJobIds.has(entry.jobId)).length,
      });
    }
    invalidateCache();
    options.onChanged?.();
    return reply(result);
  }

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      const user = await options.readPrincipal(request);
      if (!user) return reply({ error: "authentication-required" }, 401);
      const grant = options.grants.summarize(user.githubUserId);
      if (!grant) return reply({ error: "authentication-required" }, 401);

      if (path === "/v1/jobs") {
        if (request.method !== "GET") return reply({ error: "method-not-allowed" }, 405);
        const requestedPool = url.searchParams.get("pool");
        if (requestedPool !== null && requestedPool !== "") {
          if (!poolIdPattern.test(requestedPool) || requestedPool === "." || requestedPool === "..") {
            return reply({ error: "invalid-field", field: "pool" }, 400);
          }
          if (!options.grants.allows(user.githubUserId, "view-status", { kind: "pool", poolId: requestedPool })) {
            return reply({ error: "not-found" }, 404);
          }
        }
        const poolIds = grant.pools === "*" ? "*" as const : [...grant.pools];
        const scope = requestedPool
          ? { poolIds: [requestedPool] }
          : grant.pools === "*" ? { allPools: true as const } : { poolIds: grant.pools };
        const snapshot = await buildSnapshot(scope, { githubUserId: user.githubUserId, pools: poolIds }, {
          poolId: requestedPool || undefined,
          signal: request.signal,
        });
        return reply(snapshot);
      }

      if (request.method !== "POST") return reply({ error: "method-not-allowed" }, 405);
      switch (path) {
        case "/v1/jobs/cancel":
          return await handleCancel(request, user, grant);
        case "/v1/jobs/cancel-and-replace":
          return await handleCancelAndReplace(request, user, grant);
        case "/v1/jobs/start-runner":
          return await handleStartRunner(request, user, grant);
        case "/v1/jobs/intake":
          return await handleIntake(request, user, grant);
        case "/v1/jobs/reorder":
          return await handleReorder(request, user, grant);
        case "/v1/jobs/retry":
          return await handleRetry(request, user, grant);
        case "/v1/jobs/retry-build":
          return await handleRetryBuild(request, user, grant);
        default:
          return reply({ error: "not-found" }, 404);
      }
    } catch (error) {
      if (error instanceof RequestError) {
        return reply({ error: error.code, field: error.field, message: error.detail }, error.status);
      }
      return reply({ error: "jobs-unavailable" }, 503);
    }
  }

  return Object.assign(route, { readQueueSummaries, invalidateCache });
}

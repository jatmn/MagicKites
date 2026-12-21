import type { AuthenticatedPrincipal } from "../auth/github.ts";
import type { Capability, GitHubGrants, GrantSummary } from "../auth/grants.ts";
import type {
  PoolSnapshot,
  QueueAgentSnapshot,
  ReportedSnapshot,
} from "../fleet/routes.ts";
import { isBunnyReadyStatus } from "./observe.ts";
import { supervisorId } from "../../../packages/control/routing/backend.ts";
import {
  missingPilotGates,
  type PilotGate,
} from "../../../packages/control/engine/engine.ts";
import {
  isSupervisor,
  routingBackendFor,
} from "../../../packages/control/routing/backend.ts";
import {
  decideJob,
  heldJobs,
  type HeldJob,
} from "../../../packages/control/store/github-approvals.ts";
import {
  githubJobUrl,
  githubPullUrl,
} from "../../../packages/control/store/github-jobs.ts";
import {
  GuardFailedError,
  type BatchRow,
  type BatchRunner,
  type BatchStatement,
} from "../../../packages/control/store/batch.ts";
import {
  dashboardOrders,
  moveWaitingOrder,
  readJobQueueOwners,
} from "../../../packages/control/store/work-orders.ts";
import {
  readBudgets,
  type StoredBudget,
} from "../../../packages/control/store/budget.ts";
import type {
  OperationSubmission,
  OperationSubmissionResult,
} from "../../../packages/control/store/contracts.ts";
import {
  readFailedJobPools,
  readJobEvidence,
  readJobHistory,
  type JobEnding,
  type JobHistoryFilters,
} from "../../../packages/control/store/job-history.ts";
import { readPoolCapacity } from "../../../packages/control/store/operations.ts";
import { readPoolPolicy } from "../../../packages/control/store/policy.ts";
import { bytesPerMiB } from "../../../packages/control/store/runner-resources.ts";
import {
  MAX_PAUSE_TIMEOUT_MINUTES,
  type BuildkiteLiveJob,
  type BuildkiteLiveJobsSnapshot,
  type BuildkiteReadClient,
  type BuildkiteWriteClient,
  type ConnectionState,
  type LiveJobQueue,
} from "../../../packages/providers/buildkite.ts";
import {
  ProviderError,
  ProviderWriteError,
  providerFailure,
  type ProviderFailure,
} from "../../../packages/providers/http.ts";

export type WaitingReason =
  | "Waiting in Buildkite"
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

/** The run evidence the GitHub fork policy evaluated. */
export interface GitHubTrigger {
  event: string | null;
  actor: string | null;
  association: string | null;
  fork: boolean | null;
  headRepository: string | null;
}

export interface RunningJobItem {
  id: string;
  source?: "buildkite" | "github";
  graphqlId: string | null;
  buildId: string;
  buildNumber: number;
  pipelineSlug: string;
  pipelineName: string;
  repository: string | null;
  label: string;
  webUrl: string | null;
  /** The GitHub pull request the run lookup linked to this job. */
  pullUrl?: string | null;
  trigger?: GitHubTrigger;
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
  pullUrl?: string | null;
  trigger?: GitHubTrigger;
  poolId: string | null;
  poolName: string | null;
  queue: string | null;
  agentQueryRules: readonly string[];
  source?: "buildkite" | "github";
  policyState?: "allowed" | "approved";
  receiptId?: number;
  providerOnly?: boolean;
  priorityEnabled?: boolean;
  prioritySource?: string;
  priority: number;
  position: number;
  queuedAt: number | null;
  waitSeconds: number | null;
  waitingReason: WaitingReason;
}

export interface RecentFailedJobItem extends JobEnding {
  id: string;
  retryEligible: boolean;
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
  source?: "buildkite" | "github";
  pipelineName: string;
}

export interface PoolQueueSummary {
  poolId: string;
  poolName: string;
  queue: string;
  sharedQueueIncomplete?: boolean;
  awaitingApproval?: number;
  /** GitHub jobs withheld for any reason other than a pending decision. */
  held?: number;
  runningCount: number;
  queueDepth: number;
  oldestWaitSeconds: number | null;
  intakePaused: boolean;
  intakePauseRequested?: boolean;
  intakeResumePending?: boolean;
  buildkiteHoldUntil?: number | null;
  oldestWaitAlertThresholdSeconds: number;
  waitThresholdExceeded: boolean;
  canStartRunner: boolean;
  inFlight: number;
  effectiveOperatingMaximum: number | null;
  currentJobs: PoolCurrentJobSummary[];
}

export interface PoolQueueAlertSummary {
  /** One source in a shared pool could not be read. Known waits can still raise alerts. */
  incomplete?: boolean;
  poolId: string;
  poolName: string;
  queue: string;
  queueDepth: number;
  oldestWaitSeconds: number | null;
  intakePaused: boolean;
  oldestWaitAlertThresholdSeconds: number;
}

export interface JobsSnapshot {
  githubPolicy?: boolean;
  queueReadable: boolean;
  access: { githubUserId: number; pools: "*" | readonly string[] };
  running: RunningJobItem[];
  waiting: WaitingJobItem[];
  /** GitHub jobs the policy or the dispatch checks withhold. */
  holds?: HeldJob[];
  recentFailed: RecentFailedJobItem[];
  pools: PoolQueueSummary[];
  writesEnabled: boolean;
  missingRetirementChecks: readonly string[];
  generatedAt: number;
}

export interface JobsRoutesOptions {
  approvalGuard?(user: number, pool: string): Promise<BatchStatement | null>;
  onJobDecision?: () => void;
  readPrincipal(request: Request): Promise<AuthenticatedPrincipal | null>;
  grants: GitHubGrants;
  store: BatchRunner & {
    submitOperation(
      command: OperationSubmission,
    ): OperationSubmissionResult | Promise<OperationSubmissionResult>;
  };
  readPools(
    scope: { allPools: true } | { poolIds: readonly string[] },
  ): Promise<readonly PoolSnapshot[]>;
  refreshSharedJobs?(live: BuildkiteLiveJobsSnapshot): Promise<void>;
  reported?(podId: string): ReportedSnapshot | null;
  buildkite: Pick<BuildkiteReadClient, "getAgent" | "getAgentStatus"> &
    Partial<Pick<BuildkiteReadClient, "listLiveJobs">>;
  /** The pools' cluster queues, which scope live Buildkite job reads. */
  liveJobQueues?(): Promise<readonly LiveJobQueue[]>;
  buildkiteWrite: Partial<
    Pick<
      BuildkiteWriteClient,
      | "pauseAgent"
      | "resumeAgent"
      | "cancelJob"
      | "reprioritizeJob"
      | "retryJob"
      | "retryFailedJobsInBuild"
    >
  >;
  writesEnabled: boolean;
  verified: ReadonlySet<PilotGate>;
  oldestWaitAlertThresholdSeconds?: number;
  now?: () => number;
  onSubmitted?: () => void;
  onChanged?: () => void;
  log?: (event: string, detail?: Record<string, string | number>) => void;
}

export const defaultOldestWaitAlertThresholdSeconds = 300;
const minOldestWaitAlertThresholdSeconds = 30;
const maxOldestWaitAlertThresholdSeconds = 86_400;
// Each GraphQL read costs complexity points from a quota shared with scaling reads.
const liveCacheTtlMs = 15_000;
/** How long past its expiry the last snapshot may be shown during a quota pause. */
const liveStaleMaxMs = 300_000;
const liveReadTimeoutMs = 5_000;
/** Retry a failing live jobs read after 15s, doubling up to five minutes. */
const liveRetryBaseMs = 15_000;
const liveRetryMaxMs = 300_000;
/** A transient failure becomes an alert once it repeats this many times in a row. */
const liveFailureAlertAfter = 3;
const hour = 3_600_000;
const holdDurationMs = MAX_PAUSE_TIMEOUT_MINUTES * 60_000;
const intakePauseNote = "magickites:intake-paused";
// Leave room for the write within a 2.5s reconciliation pass.
const resumeProofMs = 1_000;

// A steady paused flag can hide an intervening operator resume and pause.
const holdRecheckMs = 30_000;
// Allow two regular 60-second passes and provider latency. The actual hold
// expiry and a direct change of owner always take precedence.
const holdConfirmationMs = 150_000;
type Hold = { until: number; checkedAt: number };

// Only a connected registration or a confirmed departure can settle a check.
function inconclusiveConnection(state: ConnectionState) {
  return (
    state === "unknown" || state === "stopping" || state === "never_connected"
  );
}

type Intake =
  | {
      paused: true;
      operationId: string;
      holds: Map<string, Hold>;
      lookupUntil: Map<string, number>;
    }
  | {
      paused: false;
      operationId: string;
      until: number;
      pending: Set<string>;
      checked: Set<string>;
      discovered: boolean;
      completion?: Promise<void>;
    };

function intakeSetting(
  paused: boolean,
  at: number,
  operationId: string,
): Intake {
  return paused
    ? { paused, operationId, holds: new Map(), lookupUntil: new Map() }
    : {
        paused,
        operationId,
        until: at + holdDurationMs,
        pending: new Set(),
        checked: new Set(),
        discovered: false,
      };
}

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const poolIdPattern = /^[^/\\,*:\s\x00-\x1f\x7f]{1,128}$/;
const pipelineSlugPattern = /^[a-z0-9][a-z0-9_-]{0,100}$/i;
const runnerIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly field?: string,
    readonly detail?: string,
  ) {
    super(code);
  }
}

/** Access failures need an operator change, so they never clear by retrying. */
function isAccessFailure(failure: ProviderFailure): boolean {
  return (
    failure.kind === "unauthorized" ||
    failure.kind === "forbidden" ||
    failure.kind === "not-found"
  );
}

/** One sentence naming why Buildkite jobs can't be read and what to change. */
export function describeLiveJobsFailure(failure: ProviderFailure): string {
  switch (failure.kind) {
    case "unauthorized":
      return "Couldn't read Buildkite jobs: Buildkite rejected the manager's API token. Replace BUILDKITE_API_TOKEN with a valid token.";
    case "forbidden":
      return "Couldn't read Buildkite jobs: the manager's API token doesn't have GraphQL access. Enable GraphQL API access on the token.";
    case "not-found":
      return "Couldn't read Buildkite jobs: the manager's API token can't read the organization in BUILDKITE_ORG. Give the token access to that organization.";
    case "rate-limited":
      return "Couldn't read Buildkite jobs: Buildkite's GraphQL quota is nearly used up. MagicKites will try again after it resets.";
    case "unavailable":
      return failure.status === undefined
        ? "Couldn't read Buildkite jobs: Buildkite didn't respond (timeout or network error). MagicKites will try again."
        : `Couldn't read Buildkite jobs: Buildkite was temporarily unavailable (HTTP ${failure.status}). MagicKites will try again.`;
    default:
      // An unreadable body can arrive with a success status, which names no cause.
      return `Couldn't read Buildkite jobs: Buildkite returned a response MagicKites couldn't read${failure.status !== undefined && failure.status >= 400 ? ` (HTTP ${failure.status})` : ""}. MagicKites will try again.`;
  }
}

function liveJobsUnavailable(failure: ProviderFailure): RequestError {
  return new RequestError(
    503,
    "jobs-unavailable",
    undefined,
    describeLiveJobsFailure(failure),
  );
}

function reply(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

function parseHistoryFilters(params: URLSearchParams): JobHistoryFilters {
  const filters: JobHistoryFilters = {};
  const invalid = (field: string) =>
    new RequestError(400, "invalid-field", field);
  for (const [key, value] of params) {
    if (
      params.getAll(key).length > 1 ||
      value.length > 1024 ||
      value.includes("\0")
    )
      throw invalid(key);
    if (!value || key === "pool") continue;
    switch (key) {
      case "pipeline":
      case "repository":
      case "branch":
      case "runner":
      case "size":
      case "q":
      case "build":
        filters[key] = value;
        break;
      case "source":
        if (value !== "buildkite" && value !== "github") throw invalid(key);
        filters.source = value;
        break;
      case "state":
        if (
          ![
            "passed",
            "failed",
            "soft-failed",
            "timed-out",
            "canceled",
            "unsuccessful",
          ].includes(value)
        )
          throw invalid(key);
        filters.state = value;
        break;
      case "from":
      case "to": {
        const day = Date.parse(value);
        if (
          !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
          !Number.isFinite(day) ||
          new Date(day).toISOString().slice(0, 10) !== value
        )
          throw invalid(key);
        if (key === "from") filters.from = day;
        else filters.until = day + 86_400_000;
        break;
      }
      case "before": {
        const match = /^(\d+):(.+)$/.exec(value);
        if (!match || !Number.isSafeInteger(Number(match[1])))
          throw invalid(key);
        filters.before = { finishedAt: Number(match[1]), id: match[2]! };
        break;
      }
      default:
        throw invalid(key);
    }
  }
  if (
    filters.from !== undefined &&
    filters.until !== undefined &&
    filters.from >= filters.until
  )
    throw invalid("to");
  return filters;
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
  if (
    !request.headers
      .get("Content-Type")
      ?.toLowerCase()
      .startsWith("application/json")
  ) {
    throw new RequestError(415, "json-required");
  }
  try {
    return object(await request.json());
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, "invalid-body");
  }
}

function textField(
  body: Record<string, unknown>,
  field: string,
  pattern: RegExp,
  max = 128,
): string {
  const value = body[field];
  if (typeof value !== "string" || value.length > max || !pattern.test(value)) {
    throw new RequestError(400, "invalid-field", field);
  }
  return value;
}

function optionalPoolId(body: Record<string, unknown>): string | null {
  const value = body.poolId;
  if (value === undefined || value === null || value === "") return null;
  if (
    typeof value !== "string" ||
    !poolIdPattern.test(value) ||
    value === "." ||
    value === ".."
  ) {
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
  waitingJobs: readonly Pick<
    BuildkiteLiveJob,
    "id" | "priority" | "queuedAt"
  >[],
  jobId: string,
  direction: "up" | "down" | "top",
): ReorderCalculation | null {
  const ordered = [...waitingJobs].sort(
    (a, b) =>
      b.priority - a.priority ||
      (a.queuedAt ?? Number.MAX_SAFE_INTEGER) -
        (b.queuedAt ?? Number.MAX_SAFE_INTEGER) ||
      a.id.localeCompare(b.id),
  );
  const index = ordered.findIndex((job) => job.id === jobId);
  if (index === -1) return null;
  const current = ordered[index]!;
  const oldPosition = index + 1;

  if (direction === "top") {
    if (index === 0) {
      return {
        oldPosition: 1,
        newPosition: 1,
        targetPriority: current.priority,
        moved: false,
      };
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
      return {
        oldPosition: 1,
        newPosition: 1,
        targetPriority: current.priority,
        moved: false,
      };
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
    return {
      oldPosition,
      newPosition: oldPosition,
      targetPriority: current.priority,
      moved: false,
    };
  }
  const below = ordered[index + 1]!;
  return {
    oldPosition,
    newPosition: oldPosition + 1,
    targetPriority: Math.max(-10_000, below.priority - 1),
    moved: true,
  };
}

function acceptsGitHub(pool: PoolSnapshot) {
  return pool.routingBackend === "shared" || pool.routingBackend === "github";
}

function jobQueue(job: Pick<BuildkiteLiveJob, "queue" | "agentQueryRules">) {
  return job.queue ?? (job.agentQueryRules.length === 0 ? "default" : null);
}

type JobRoute = { pool: PoolSnapshot; queueId: string; queueKey: string };
type JobTarget = Pick<
  BuildkiteLiveJob,
  "queue" | "queueId" | "agentQueryRules"
>;
type QueueLookup = (job: JobTarget) => JobRoute | undefined;

function retryPriority(
  waiting: BuildkiteLiveJob[],
  targets: BuildkiteLiveJob[],
  resolveQueue: QueueLookup,
) {
  const queues = new Set(targets.map((job) => resolveQueue(job)?.queueId));
  let highest = 0;
  for (const job of waiting) {
    const id = resolveQueue(job)?.queueId;
    if (id && queues.has(id)) highest = Math.max(highest, job.priority);
  }
  return Math.min(10_000, Math.max(100, highest + 10));
}

function text(value: unknown) {
  return value == null ? null : String(value);
}

/** Pending decisions stay separate from the jobs held for other reasons. */
function countHolds(
  holds: readonly HeldJob[] | undefined,
  poolId: string,
  approvals: boolean,
) {
  return (holds ?? []).filter(
    (job) =>
      job.poolId === poolId && (job.reason === "needs-approval") === approvals,
  ).length;
}

function poolHasStartingRunner(pool: PoolSnapshot): boolean {
  const runners = pool.current?.runners ?? [];
  if (
    runners.some(
      (runner) => runner.state === "creating" || runner.state === "starting",
    )
  )
    return true;
  if (
    pool.desired !== undefined &&
    pool.desired !== null &&
    pool.desired > runners.length
  )
    return true;
  return false;
}

function poolIsAtMaximum(pool: PoolSnapshot): boolean {
  if (pool.capped) return true;
  if (pool.effectiveOperatingMaximum !== undefined) {
    return (
      pool.effectiveOperatingMaximum <= 0 ||
      pool.inFlight >= pool.effectiveOperatingMaximum
    );
  }
  return false;
}

function poolIsOverBudget(
  poolId: string,
  budgets: {
    fleet: StoredBudget;
    pools: ReadonlyMap<string, StoredBudget>;
  } | null,
): boolean {
  if (!budgets) return false;
  if (budgets.fleet.hold !== null) return true;
  const poolBudget = budgets.pools.get(poolId);
  return poolBudget?.hold !== null && poolBudget !== undefined;
}

function collectConnectedAgents(pool: PoolSnapshot, agents = pool.queueAgents) {
  if (pool.routingBackend === "github") return [];
  return (agents ?? []).filter(
    (agent) =>
      agent.managed &&
      agent.connection === "connected" &&
      !agent.supervisor &&
      !isSupervisor(agent.id),
  );
}

type ObservedRunner = NonNullable<PoolSnapshot["current"]>["runners"][number];

function runnerUsage(
  pool: PoolSnapshot,
  runner: ObservedRunner,
  pod: ObservedRunner["pods"][number],
  telemetry?: ReportedSnapshot | null,
): RunningJobUsage {
  const memoryMiB =
    runner.resourceLimits?.memoryMiB ?? pool.resourceLimits?.memoryMiB;
  const configuredMemoryBytes =
    memoryMiB === undefined ? null : memoryMiB * bytesPerMiB;
  return {
    memoryBytes: pod.ramBytes ?? telemetry?.memoryBytes ?? null,
    memoryLimitBytes: configuredMemoryBytes ?? pod.ramLimitBytes,
    configuredMemoryBytes,
    podMemoryLimitBytes: pod.ramLimitBytes,
    diskBytes: pod.ephemeralBytes ?? telemetry?.buildsBytes ?? null,
    diskLimitBytes: pod.ephemeralLimitBytes,
    buildsBytes: telemetry?.buildsBytes ?? null,
  };
}

function supervisorUsage(
  pool: PoolSnapshot,
  assignment: BatchRow | undefined,
  reported: JobsRoutesOptions["reported"],
  startedAt: number | null,
): RunningJobUsage | null {
  if (
    !assignment ||
    assignment.pool_id !== pool.id ||
    pool.observationStale ||
    !pool.current ||
    pool.current.agentsReadable === false
  )
    return null;
  const runner = pool.current.runners.find(
    (r) => r.id === assignment.runner_id,
  );
  const pod = runner?.pods[0];
  const agent = pod?.agent;
  const since = Math.max(Number(assignment.dispatched_at), startedAt ?? 0);
  if (
    !runner ||
    runner.pods.length !== 1 ||
    !pod ||
    !isBunnyReadyStatus(pod.status) ||
    pod.agentAmbiguous ||
    pod.agentStatusUnavailable ||
    !agent ||
    agent === "unknown" ||
    agent.connection !== "connected" ||
    agent.supervisor !== "running" ||
    agent.id !== supervisorId(runner.id) ||
    agent.supervisorClaimId !== assignment.claim_id ||
    pod.id !== assignment.pod_id ||
    pod.overviewStartedAt === undefined ||
    pod.overviewStartedAt < since
  )
    return null;
  const report = reported?.(pod.id);
  const current = report && report.receivedAt >= since ? report : null;
  // A shared Buildkite wrapper can launch but lose the acquisition race.
  // Its authenticated pod report must confirm the actual Buildkite job.
  if ((current?.job?.id ?? null) !== assignment.buildkite_id) return null;
  return runnerUsage(pool, runner, pod, current);
}

function findRunnerForJob(
  job: BuildkiteLiveJob,
  assignment: JobRoute | undefined,
  reported?: (podId: string) => ReportedSnapshot | null,
  siblings?: readonly (PoolSnapshot | undefined)[],
) {
  const owner = assignment?.pool;
  const expectedQueue = assignment?.queueKey ?? job.queue;
  const unmatched = {
    pool: null,
    queue: expectedQueue,
    runnerId: null,
    runnerName: job.agentName,
    usage: null,
  };
  let match:
    | {
        pool: PoolSnapshot;
        runner: ObservedRunner;
        pod: ObservedRunner["pods"][number];
      }
    | undefined;
  for (const pool of siblings ?? [owner]) {
    // On a shared UUID every sibling must be observable to prove uniqueness.
    if (
      !pool ||
      pool.routingBackend === "github" ||
      (siblings &&
        (!pool.current ||
          pool.observationStale ||
          pool.current.agentsReadable === false))
    )
      return unmatched;
    for (const runner of pool.current?.runners ?? []) {
      const queue = runner.previousQueue ?? pool.queue;
      if (expectedQueue && queue !== expectedQueue) continue;
      for (const pod of runner.pods) {
        const agent = pod.agent;
        if (!agent || agent === "unknown" || pod.agentAmbiguous) continue;
        if (job.agentId ? agent.id !== job.agentId : agent.job?.id !== job.id)
          continue;
        if (match) return unmatched;
        match = { pool, runner, pod };
      }
    }
  }
  if (match) {
    const { pool, runner, pod } = match;
    return {
      pool,
      queue: runner.previousQueue ?? pool.queue,
      runnerId: runner.id,
      runnerName: runner.name,
      usage: runnerUsage(pool, runner, pod, reported?.(pod.id)),
    };
  }
  // Every sibling sees the same queue agents. Only a managed pod can
  // distinguish between pools that share a queue.
  if (!owner) return unmatched;
  const queueAgent = job.agentId
    ? owner.queueAgents?.find((agent) => agent.id === job.agentId)
    : owner.queueAgents?.find((agent) => agent.job?.id === job.id);
  const agent =
    queueAgent && (queueAgent.queue ?? owner.queue) === expectedQueue
      ? queueAgent
      : undefined;
  return {
    ...unmatched,
    pool: owner,
    runnerId: agent?.managed ? (agent.runnerId ?? null) : null,
    runnerName: agent?.name ?? job.agentName,
  };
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
        items.push({
          id: agent.job.id,
          graphqlId: null,
          buildId: "",
          buildNumber: 0,
          pipelineSlug: "",
          pipelineName: runner.previousQueue ?? pool.queue,
          repository: null,
          label: agent.job.label,
          webUrl: agent.job.webUrl,
          poolId: pool.id,
          poolName: pool.name,
          queue: runner.previousQueue ?? pool.queue,
          runnerId: runner.id,
          runnerName: runner.name,
          agentId: agent.id,
          agentName: agent.name,
          queuedAt: null,
          startedAt: agent.job.startedAt,
          runnerUsage: runnerUsage(pool, runner, pod, reported?.(pod.id)),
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
  const defaultThresholdSeconds =
    options.oldestWaitAlertThresholdSeconds ??
    defaultOldestWaitAlertThresholdSeconds;
  const intake = new Map<string, Intake>();
  let intakeCommit = Promise.resolve();
  const waitThresholds = new Map<string, number>();
  const changingAgents = new Set<string>();
  let nextIntakeAgent: string | undefined;
  let settingsLoaded = false;
  let cachedLiveJobs: {
    value: BuildkiteLiveJobsSnapshot;
    expiresAt: number;
  } | null = null;
  let liveJobsInFlight: Promise<BuildkiteLiveJobsSnapshot> | null = null;
  // The latest failed live jobs read. Reads wait until `retryAt` so a
  // missing permission isn't requested again on every poll.
  let liveJobsFailure: {
    failure: ProviderFailure;
    consecutive: number;
    retryAt: number;
  } | null = null;

  function recordLiveJobsFailure(error: unknown): ProviderFailure {
    const failure = providerFailure(error);
    const consecutive = (liveJobsFailure?.consecutive ?? 0) + 1;
    const backoff = isAccessFailure(failure)
      ? liveRetryMaxMs
      : Math.min(liveRetryMaxMs, liveRetryBaseMs * 2 ** (consecutive - 1));
    const providerDelay =
      error instanceof ProviderError ? (error.retryAfterMs ?? 0) : 0;
    liveJobsFailure = {
      failure,
      consecutive,
      retryAt:
        now() + Math.max(backoff, Math.min(providerDelay, liveRetryMaxMs)),
    };
    return failure;
  }

  /** A failed read that needs attention: missing access, or one that keeps failing. */
  function liveJobsAlert(): ProviderFailure | null {
    if (!liveJobsFailure) return null;
    const { failure, consecutive } = liveJobsFailure;
    return isAccessFailure(failure) || consecutive >= liveFailureAlertAfter
      ? failure
      : null;
  }

  function invalidateCache() {
    cachedLiveJobs = null;
  }

  function thresholdForPool(poolId: string): number {
    return waitThresholds.get(poolId) ?? defaultThresholdSeconds;
  }

  async function ensureSettingsLoaded(): Promise<void> {
    if (settingsLoaded) return;
    try {
      const [intakeRows, thresholdRows] = await options.store.runBatch([
        {
          sql: `SELECT o.id, o.pool_id AS poolId, o.kind, coalesce(o.activity_at, o.finished_at, o.next_at) AS at,
              json_extract(o.target_json, '$.pendingResume') AS pendingResume,
              json_extract(o.target_json, CASE o.kind WHEN 'pause-intake'
                THEN '$.affectedAgents' ELSE '$.heldAgents' END) AS lookupIds,
              json_extract(o.target_json, '$.pauseLookupUntil') AS pauseLookupUntil
            FROM operations AS o
            WHERE o.kind IN ('pause-intake', 'resume-intake')
              AND o.rowid = (
                SELECT o2.rowid FROM operations AS o2
                WHERE o2.pool_id = o.pool_id AND o2.kind IN ('pause-intake', 'resume-intake')
                ORDER BY coalesce(o2.activity_at, o2.finished_at, o2.next_at) DESC, o2.rowid DESC
                LIMIT 1
              )`,
        },
        {
          sql: `SELECT o.pool_id AS poolId, json_extract(o.target_json, '$.thresholdSeconds') AS thresholdSeconds
            FROM operations AS o
            WHERE o.kind = 'set-wait-threshold'
              AND o.rowid = (
                SELECT o2.rowid FROM operations AS o2
                WHERE o2.pool_id = o.pool_id AND o2.kind = 'set-wait-threshold'
                ORDER BY coalesce(o2.activity_at, o2.finished_at, o2.next_at) DESC, o2.rowid DESC
                LIMIT 1
              )`,
        },
      ]);
      if (settingsLoaded) return;
      for (const row of intakeRows ?? []) {
        if (row.kind === "resume-intake" && row.pendingResume === 0) continue;
        const setting = intakeSetting(
          row.kind === "pause-intake",
          Number(row.at),
          String(row.id),
        );
        const expiry = Number(row.at) + holdDurationMs;
        if (row.lookupIds && expiry > now()) {
          // Old operations can supply lookup IDs, never a confirmed hold.
          const ids: unknown = JSON.parse(String(row.lookupIds));
          if (Array.isArray(ids))
            for (const id of ids) {
              if (typeof id !== "string") continue;
              if (setting.paused) setting.lookupUntil.set(id, expiry);
              else setting.pending.add(id);
            }
        }
        if (setting.paused && row.pauseLookupUntil) {
          const deadlines = JSON.parse(String(row.pauseLookupUntil));
          for (const [agent, until] of Object.entries(deadlines))
            if (typeof until === "number" && until > now())
              setting.lookupUntil.set(agent, until);
        }
        intake.set(String(row.poolId), setting);
      }
      for (const row of thresholdRows ?? []) {
        const value = Number(row.thresholdSeconds);
        if (
          Number.isSafeInteger(value) &&
          value >= minOldestWaitAlertThresholdSeconds &&
          value <= maxOldestWaitAlertThresholdSeconds
        ) {
          waitThresholds.set(String(row.poolId), value);
        }
      }
      settingsLoaded = true;
    } catch {
      // If schema isn't ready yet or query fails, retry on next read.
    }
  }

  // Supervisor claims are gated transactionally. Buildkite pauses are finite:
  // the provider rejects extensions and may dispatch between expiry and reconciliation.
  function pauseState(
    pool: PoolSnapshot | undefined,
    poolId = pool?.id,
    githubOnly = pool?.routingBackend === "github",
  ): Pick<
    PoolQueueSummary,
    | "intakePaused"
    | "intakePauseRequested"
    | "intakeResumePending"
    | "buildkiteHoldUntil"
  > {
    const setting = poolId && intake.get(poolId);
    if (!setting || !setting.paused)
      return !githubOnly && setting && setting.until > now()
        ? { intakePaused: false, intakeResumePending: true }
        : { intakePaused: false };
    const requested = { intakePauseRequested: true };
    const agents = pool ? collectConnectedAgents(pool) : [];
    if (
      githubOnly ||
      (pool?.routingBackend === "shared" &&
        pool.queueAgents &&
        !pool.queueAgentsStale &&
        !agents.length)
    )
      return { ...requested, intakePaused: true };
    const observedAt = now();
    const until =
      pool?.queueAgentsStale || !agents.length
        ? 0
        : Math.min(
            ...agents.map(({ id }) => {
              const hold = setting.holds.get(id);
              return hold && observedAt - hold.checkedAt < holdConfirmationMs
                ? hold.until
                : 0;
            }),
          );
    const confirmed = until > now();
    return {
      ...requested,
      intakePaused: confirmed,
      buildkiteHoldUntil: confirmed ? until : null,
    };
  }

  // Fleet snapshots can be stale and deliberately omit private pause notes.
  // Verify the registration and current pause owner before every mutation.
  async function setAgentIntake(
    pool: PoolSnapshot,
    agent: QueueAgentSnapshot,
    setting: Intake,
    signal: AbortSignal,
  ) {
    const id = agent.id;
    const registration = await options.buildkite.getAgent(id, signal);
    signal.throwIfAborted();
    if (inconclusiveConnection(registration.connectionState)) return "retry";
    if (
      registration.id !== id ||
      registration.queue !== (agent.queue ?? pool.queue) ||
      !registration.bunnyAppId ||
      registration.connectionState !== "connected"
    )
      return false;
    const ownsRunner = async (pauseUntil?: number) => {
      const owner = `SELECT 1 FROM runners r JOIN pools p USING (pool_id)
            WHERE r.pool_id = $pool AND r.app_id = $app AND r.deleted_at IS NULL
            AND r.app_missing = 0 AND r.supervised = 0 AND p.archived_at IS NULL
            AND p.routing_backend <> 'github'
            AND ($runner IS NULL OR r.runner_id = $runner)
            AND coalesce(json_extract(r.previous_queue_json,'$.queueKey'), p.queue_key) = $queue`;
      // Save a lookup hint before even a background pause can reach Buildkite.
      // Concurrent workers merge their own deadlines into this exact operation.
      const [rows] = await options.store.runBatch([
        {
          sql:
            pauseUntil === undefined
              ? owner
              : `UPDATE operations
            SET target_json=json_set(target_json, '$.pauseLookupUntil', json_patch(
              (SELECT json_group_object(key, value)
                 FROM json_each(operations.target_json, '$.pauseLookupUntil')
                WHERE value > $now), $hint))
            WHERE id=$operation AND pool_id=$pool AND kind='pause-intake'
              AND id=(SELECT id FROM operations WHERE pool_id=$pool
                AND kind IN ('pause-intake','resume-intake')
                ORDER BY coalesce(activity_at,finished_at,next_at) DESC, rowid DESC LIMIT 1)
              AND EXISTS (${owner}) RETURNING id`,
          args: {
            ...(pauseUntil === undefined
              ? {}
              : {
                  $operation: setting.operationId,
                  $now: now(),
                  $hint: JSON.stringify({ [id]: pauseUntil }),
                }),
            $pool: pool.id,
            $app: registration.bunnyAppId,
            $runner: agent.runnerId ?? null,
            $queue: registration.queue,
          },
        },
      ]);
      return Boolean(rows?.length);
    };
    const status = await options.buildkite.getAgentStatus(registration, signal);
    signal.throwIfAborted();
    if (inconclusiveConnection(status.connectionState)) return "retry";
    const applying =
      setting.paused &&
      !status.paused &&
      status.connectionState === "connected";
    const owned = await ownsRunner(
      applying ? now() + holdDurationMs : undefined,
    );
    if (applying) await intakeCommit;
    signal.throwIfAborted();
    if (
      setting.paused &&
      (!owned || !status.paused || status.pausedNote !== intakePauseNote)
    )
      setting.lookupUntil.delete(id);
    if (!owned) {
      if (setting.paused) setting.holds.delete(id);
      return false;
    }
    if (
      intake.get(pool.id) !== setting ||
      status.connectionState !== "connected"
    )
      return false;
    if (setting.paused) {
      if (status.paused) {
        if (status.pausedNote !== intakePauseNote) setting.holds.delete(id);
        else {
          const until =
            status.pausedAt && status.pausedTimeoutInMinutes
              ? Date.parse(status.pausedAt) +
                status.pausedTimeoutInMinutes * 60_000
              : setting.holds.get(id)?.until;
          if (until && Number.isFinite(until)) {
            setting.holds.set(id, { until, checkedAt: now() });
            setting.lookupUntil.set(id, until);
          } else setting.holds.delete(id);
        }
        return false;
      }
      setting.holds.delete(id);
      if (!options.buildkiteWrite.pauseAgent) return false;
      const until = now() + holdDurationMs;
      setting.lookupUntil.set(id, until);
      await options.buildkiteWrite.pauseAgent(
        id,
        {
          note: intakePauseNote,
          timeoutInMinutes: MAX_PAUSE_TIMEOUT_MINUTES,
        },
        signal,
      );
      setting.holds.set(id, { until, checkedAt: now() });
    } else if (
      status.paused &&
      status.pausedNote === intakePauseNote &&
      options.buildkiteWrite.resumeAgent
    ) {
      // Buildkite resumes unconditionally. An operator can replace the hold
      // during the ownership lookup, or the runner can retire during the
      // confirmation. Recheck both once, then defer a stale proof to sync.
      const started = now();
      const latest = await options.buildkite.getAgentStatus(
        registration,
        signal,
      );
      signal.throwIfAborted();
      if (inconclusiveConnection(latest.connectionState)) return "retry";
      if (
        latest.connectionState !== "connected" ||
        !latest.paused ||
        latest.pausedNote !== intakePauseNote
      )
        return false;
      const stillOwned = await ownsRunner();
      signal.throwIfAborted();
      if (!stillOwned || intake.get(pool.id) !== setting) return false;
      if (now() - started >= resumeProofMs) return "retry";
      await options.buildkiteWrite.resumeAgent(id, signal);
    } else return false;
    return true;
  }

  // An omitted ID is only a lookup key, never authority to resume.
  async function checkMissingAgent(
    poolId: string,
    id: string,
    signal: AbortSignal,
  ) {
    const routing = routingBackendFor({ poolId });
    const state = await routing.readAbsentRegistrationState(
      {
        buildkite: {
          getAgent: (agentId) => options.buildkite.getAgent(agentId, signal),
        },
      },
      id,
    );
    signal.throwIfAborted();
    return state === "unknown" ? "retry" : false;
  }

  type IntakeRequest = {
    poolId: string;
    setting: Intake;
    signal: AbortSignal;
    observed?: PoolSnapshot;
  };

  // A resume is retried until each observed registration has been checked.
  // After restart, replay the latest resume only while its seven-day hold could remain.
  async function syncPausedIntake(
    poolsOverride?: readonly PoolSnapshot[],
    request?: IntakeRequest,
  ): Promise<string[]> {
    const signal = request?.signal ?? AbortSignal.timeout(2500);
    if (!request)
      await raceCallerSignal(ensureSettingsLoaded(), signal).catch(() => {});
    if (!options.writesEnabled || signal.aborted) return [];
    // A roster read can outlast another toggle, even one with the same value.
    // Keep each pass tied to the exact setting that requested the read.
    const selected = new Map<string, Intake>();
    for (const [id, setting] of intake) {
      if (request && (id !== request.poolId || setting !== request.setting))
        continue;
      if (!setting.paused && setting.until <= now()) intake.delete(id);
      else if (
        setting.paused
          ? options.buildkiteWrite.pauseAgent
          : options.buildkiteWrite.resumeAgent
      )
        selected.set(id, setting);
    }
    if (!selected.size) return [];
    const pools =
      poolsOverride ??
      (await raceCallerSignal(
        options.readPools({ poolIds: [...selected.keys()] }),
        signal,
      ).catch(() => []));
    const work: {
      pool: PoolSnapshot;
      agent: QueueAgentSnapshot | { id: string; missing: true };
      setting: Intake;
    }[] = [];
    for (const pool of pools) {
      const setting = selected.get(pool.id);
      const candidates = pool.queueAgents ?? pool.intakeCandidates;
      if (!setting || intake.get(pool.id) !== setting) continue;
      if (request) request.observed = pool;
      const complete =
        !!pool.queueAgents &&
        !pool.queueAgentsStale &&
        pool.current?.agentsReadable !== false;
      const connected = collectConnectedAgents(pool, candidates);
      const connectedIds = new Set(connected.map((agent) => agent.id));
      if (setting.paused) {
        const at = now();
        for (const [id, until] of setting.lookupUntil)
          if (until <= at) setting.lookupUntil.delete(id);
        if (complete)
          for (const id of setting.holds.keys())
            if (!connectedIds.has(id)) setting.holds.delete(id);
      } else {
        // Check visible agents immediately. Only a complete roster closes discovery.
        for (const id of connectedIds)
          if (!setting.checked.has(id)) setting.pending.add(id);
        setting.discovered = complete;
        if (complete)
          for (const id of setting.pending)
            if (!connectedIds.has(id) && !changingAgents.has(id))
              work.push({ pool, agent: { id, missing: true }, setting });
      }
      for (const agent of connected) {
        if (changingAgents.has(agent.id)) continue;
        if (setting.paused) {
          const hold = setting.holds.get(agent.id);
          if (
            agent.paused === true &&
            hold &&
            hold.until > now() &&
            now() - hold.checkedAt < holdRecheckMs
          )
            continue;
        } else if (!setting.pending.has(agent.id)) continue;
        work.push({ pool, agent, setting });
      }
    }
    // A slow first queue must not starve later pools on each pass.
    const first = request
      ? 0
      : Math.max(
          0,
          work.findIndex((item) => item.agent.id === nextIntakeAgent),
        );
    let index = 0;
    const affected: string[] = [];
    async function worker() {
      while (!signal.aborted && index < work.length) {
        const item = work[(first + index++) % work.length];
        if (!item) return;
        const { pool, agent, setting } = item;
        const { id } = agent;
        if (
          intake.get(pool.id) !== setting ||
          changingAgents.has(id) ||
          (!setting.paused && setting.checked.has(id))
        )
          continue;
        changingAgents.add(id);
        try {
          const changed = await ("missing" in agent
            ? checkMissingAgent(pool.id, id, signal)
            : setAgentIntake(pool, agent, setting, signal));
          if (changed === "retry") continue;
          if (!setting.paused) {
            setting.pending.delete(id);
            setting.checked.add(id);
          }
          if (changed) affected.push(id);
        } catch (error) {
          if (!(
            error instanceof ProviderWriteError && error.kind === "conflict"
          )) {
            options.log?.("jobs-intake-sync-error", {
              poolId: pool.id,
              error: error instanceof Error ? error.name : "unknown",
            });
          }
        } finally {
          changingAgents.delete(id);
        }
      }
    }
    await raceCallerSignal(
      Promise.all(Array.from({ length: Math.min(work.length, 4) }, worker)),
      signal,
    ).catch(() => {});
    if (!request)
      nextIntakeAgent =
        index < work.length
          ? work[(first + index) % work.length]?.agent.id
          : undefined;
    // Persist completion before forgetting it. A concurrent toggle may replace
    // a setting while the write is in flight, including with another resume.
    const completed = [...selected].flatMap(([poolId, setting]) =>
      intake.get(poolId) === setting &&
      !setting.paused &&
      setting.discovered &&
      setting.pending.size === 0
        ? [{ poolId, setting }]
        : [],
    );
    if (completed.length && !signal.aborted) {
      // Share the commit across passes and let it settle after a caller times out.
      const fresh = completed.filter(({ setting }) => !setting.completion);
      if (fresh.length) {
        const ids = fresh.map(({ setting }) => setting.operationId);
        const commit = options.store
          .runBatch([
            {
              sql: `UPDATE operations SET target_json = json_set(target_json, '$.pendingResume', json('false'))
                WHERE kind = 'resume-intake' AND id IN (SELECT value FROM json_each($ids))`,
              args: { $ids: JSON.stringify(ids) },
            },
          ])
          .then(
            () => {
              for (const { poolId, setting } of fresh)
                if (intake.get(poolId) === setting) intake.delete(poolId);
              if (!request || signal.aborted) options.onChanged?.();
            },
            () => {
              for (const { setting } of fresh) delete setting.completion;
              options.log?.("jobs-intake-completion-unavailable");
            },
          );
        for (const { setting } of fresh) setting.completion = commit;
      }
      await raceCallerSignal(
        Promise.all(completed.map(({ setting }) => setting.completion)),
        signal,
      ).catch(() => {});
    }
    return affected;
  }

  async function recordAudit(
    user: AuthenticatedPrincipal,
    poolId: string | null,
    kind: string,
    target: Record<string, unknown>,
    outcomeCode = "ok",
  ): Promise<void> {
    if (!poolId) {
      options.log?.(`job-${kind}`, { actor: user.githubUserId });
      return;
    }
    await options.store.runBatch(
      auditStatements(user, poolId, kind, target, outcomeCode),
    );
  }

  /** A completed operation and its event, for a write that commits with the action. */
  function auditStatements(
    user: AuthenticatedPrincipal,
    poolId: string,
    kind: string,
    target: Record<string, unknown>,
    outcomeCode = "ok",
    id = crypto.randomUUID(),
  ): BatchStatement[] {
    const at = now();
    const requestKey = `audit:${kind}:${id}`;
    const targetJson = JSON.stringify(target);
    const requestHash = sha256(
      `${kind}:${poolId}:${user.githubUserId}:${targetJson}`,
    );
    return [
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
        args: {
          $id: id,
          $at: at,
          $actorId: String(user.githubUserId),
          $outcome: outcomeCode,
        },
      },
    ];
  }

  function raceCallerSignal<T>(
    promise: Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) {
      promise.catch(() => undefined);
      return Promise.reject(new RequestError(503, "jobs-unavailable"));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new RequestError(503, "jobs-unavailable"));
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  /** The last snapshot, shown while Buildkite's GraphQL quota recovers. */
  function staleLiveJobs(time: number): BuildkiteLiveJobsSnapshot | null {
    return liveJobsFailure?.failure.kind === "rate-limited" &&
      cachedLiveJobs &&
      time < cachedLiveJobs.expiresAt + liveStaleMaxMs
      ? cachedLiveJobs.value
      : null;
  }

  function isStaleLiveJobs(snapshot: BuildkiteLiveJobsSnapshot): boolean {
    return (
      cachedLiveJobs?.value === snapshot && now() >= cachedLiveJobs.expiresAt
    );
  }

  /**
   * Job actions force a fresh read. The Jobs page may get the last snapshot
   * during a quota pause; claims, alerts and the control loop never use it.
   */
  async function readLiveJobs(
    callerSignal?: AbortSignal,
    force = false,
    display = false,
  ): Promise<BuildkiteLiveJobsSnapshot | null> {
    if (!options.buildkite.listLiveJobs) return null;
    const listLiveJobs = options.buildkite.listLiveJobs.bind(options.buildkite);
    if (callerSignal?.aborted) throw new RequestError(503, "jobs-unavailable");
    const time = now();
    if (!force && cachedLiveJobs && time < cachedLiveJobs.expiresAt) {
      return cachedLiveJobs.value;
    }
    if (!force && liveJobsFailure && time < liveJobsFailure.retryAt) {
      const stale = display ? staleLiveJobs(time) : null;
      if (stale) return stale;
      throw liveJobsUnavailable(liveJobsFailure.failure);
    }
    let shared = !force ? liveJobsInFlight : null;
    if (!shared) {
      // Detach the shared provider fetch from any individual caller's AbortSignal so one disconnect
      // never aborts concurrent viewers sharing the same in-flight read.
      const internalSignal = AbortSignal.timeout(liveReadTimeoutMs);
      const promise = Promise.resolve(options.liveJobQueues?.() ?? [])
        .then((queues) =>
          listLiveJobs({ queues, signal: internalSignal, force }),
        )
        .then(
          (snapshot) => {
            cachedLiveJobs = {
              value: snapshot,
              expiresAt: now() + liveCacheTtlMs,
            };
            liveJobsFailure = null;
            return snapshot;
          },
          (error: unknown) => {
            throw liveJobsUnavailable(recordLiveJobsFailure(error));
          },
        )
        .finally(() => {
          if (liveJobsInFlight === promise) liveJobsInFlight = null;
        });
      // Always attach a rejection handler so caller disconnects can never trigger unhandledRejection.
      promise.catch(() => undefined);
      if (!force) liveJobsInFlight = promise;
      shared = promise;
    }
    const read = raceCallerSignal(shared, callerSignal);
    if (force || !display) return read;
    return read.catch((error: unknown) => {
      const stale = callerSignal?.aborted ? null : staleLiveJobs(now());
      if (stale) return stale;
      throw error;
    });
  }

  function failedJobPools(
    jobs: readonly BuildkiteLiveJob[],
    resolveQueue: QueueLookup,
  ) {
    return readFailedJobPools(
      options.store,
      jobs.map((job) => {
        const assignment = resolveQueue(job);
        return {
          id: job.id,
          queue: jobQueue(job) ?? assignment?.pool.queue ?? null,
          ...(job.queueId ? { queueId: job.queueId.toLowerCase() } : {}),
          poolId: assignment?.pool.id ?? null,
          // Cancellation can happen after the queue has changed hands.
          at:
            job.startedAt ??
            (job.state === "canceled"
              ? job.queuedAt
              : (job.finishedAt ?? job.queuedAt)),
        };
      }),
    );
  }

  // The provider snapshot can outlive a pool edit. Match it to current queue
  // assignments on every read and action, including grant-filtered reads.
  async function readJobPools(
    scope: Parameters<JobsRoutesOptions["readPools"]>[0],
    loadSiblings = false,
  ) {
    const [pools, owners] = await Promise.all([
      options.readPools(scope),
      readJobQueueOwners(options.store),
    ]);
    const byPool = new Map(pools.map((pool) => [pool.id, pool]));
    const byId = new Map<string, JobRoute>();
    const byKey = new Map<string, JobRoute>();
    const shared = new Map<string, string[]>();
    const missing = new Set<string>();
    for (const [queueId, rows] of Map.groupBy(owners, (row) => row.queueId)) {
      if (rows.length > 1) {
        if (!rows.some((row) => byPool.has(row.poolId))) continue;
        shared.set(
          queueId,
          rows.map((row) => row.poolId),
        );
        for (const { poolId } of rows)
          if (!byPool.has(poolId)) missing.add(poolId);
        continue;
      }
      const [row] = rows;
      if (!row) continue;
      const { poolId, queueKey, keyOwners } = row;
      const pool = byPool.get(poolId);
      if (!pool || pool.routingBackend === "github") continue;
      const assignment = { pool, queueId, queueKey };
      byId.set(queueId, assignment);
      if (keyOwners === 1) byKey.set(queueKey, assignment);
    }
    // Siblings outside the caller's grants participate only in the uniqueness
    // check. Never add them to the response, summaries or intake processing.
    if (loadSiblings && missing.size && "poolIds" in scope) {
      for (const peer of await options.readPools({ poolIds: [...missing] }))
        byPool.set(peer.id, peer);
    }
    const resolveQueue = (job: JobTarget) =>
      job.queueId !== undefined
        ? byId.get(job.queueId.toLowerCase())
        : byKey.get(jobQueue(job) ?? "");
    const resolveRunning = (job: BuildkiteLiveJob) => {
      const siblings = job.queueId
        ? shared.get(job.queueId.toLowerCase())
        : undefined;
      return findRunnerForJob(
        job,
        resolveQueue(job),
        options.reported,
        siblings?.map((id) => byPool.get(id)),
      );
    };
    return { pools, resolveQueue, resolveRunning };
  }

  async function buildSnapshot(
    scope: { allPools: true } | { poolIds: readonly string[] },
    access: { githubUserId: number; pools: "*" | readonly string[] },
    optionsFilter?: { poolId?: string; signal?: AbortSignal; force?: boolean },
  ): Promise<JobsSnapshot> {
    await ensureSettingsLoaded();
    const poolScope = "allPools" in scope ? ("*" as const) : scope.poolIds;
    const [{ pools, resolveQueue, resolveRunning }, budgets, live] =
      await Promise.all([
        readJobPools(scope, true),
        readBudgets(options.store, poolScope).catch(() => null),
        readLiveJobs(optionsFilter?.signal, optionsFilter?.force, true),
      ]);
    // Use this observation to reconcile intake without blocking the viewer.
    void syncPausedIntake(pools).catch(() => {});

    const time = now();
    const allowedPools = new Set(pools.map((pool) => pool.id));
    const canSeeUnmatched = access.pools === "*" && !optionsFilter?.poolId;

    const running: RunningJobItem[] = [];
    if (live) {
      for (const job of live.running) {
        const matched = resolveRunning(job);
        const poolId = matched.pool?.id ?? null;
        if (optionsFilter?.poolId && poolId !== optionsFilter.poolId) continue;
        if (poolId !== null ? !allowedPools.has(poolId) : !canSeeUnmatched)
          continue;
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
          queue: job.queue ?? matched.queue ?? matched.pool?.queue ?? null,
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
        if (optionsFilter?.poolId && item.poolId !== optionsFilter.poolId)
          continue;
        running.push(item);
      }
    }

    type Waiting = Omit<
      WaitingJobItem,
      "position" | "poolId" | "poolName" | "waitingReason" | "waitSeconds"
    > & { queueId?: string };
    const waitingByBucket = new Map<string, Waiting[]>();
    const supervised = pools.filter(acceptsGitHub);
    const provider =
      live && supervised.some((pool) => pool.routingBackend === "shared")
        ? new Map(live.waiting.map((job) => [job.id, job]))
        : null;
    let holds: HeldJob[] | undefined;
    if (supervised.length) {
      if (live && provider && !isStaleLiveJobs(live))
        await options.refreshSharedJobs?.(live);
      const byId = new Map(supervised.map((pool) => [pool.id, pool]));
      const orders = await dashboardOrders(options.store, [...byId.keys()]);
      holds = orders.held;
      for (const job of running) {
        const pool = job.poolId && byId.get(job.poolId);
        if (!pool) continue;
        job.source = "buildkite";
        if (
          !job.runnerId &&
          pool.routingBackend === "shared" &&
          live &&
          !isStaleLiveJobs(live)
        ) {
          job.runnerUsage = supervisorUsage(
            pool,
            orders.assignments.get(job.id),
            options.reported,
            job.startedAt,
          );
        }
      }
      const githubJob = (row: BatchRow, id: string) => ({
        id,
        graphqlId: null,
        buildId: String(row.run_id),
        buildNumber: Number(row.run_id),
        pipelineSlug: "",
        pipelineName: String(row.workflow ?? "GitHub Actions"),
        repository: String(row.full_name),
        label: String(row.label ?? `GitHub job #${id}`),
        queue: null,
        webUrl: githubJobUrl(String(row.full_name), row.run_id, id),
        pullUrl: githubPullUrl(String(row.full_name), row.pull_number),
        trigger: {
          event: text(row.trigger_event),
          actor: text(row.trigger_actor),
          association: text(row.trigger_association),
          fork: row.is_fork == null ? null : Number(row.is_fork) === 1,
          headRepository: text(row.head_repository),
        },
      });
      for (const row of orders.running) {
        const pool = byId.get(String(row.pool_id))!;
        const assignment = orders.assignments.get(String(row.job_id));
        const startedAt =
          row.started_at == null ? null : Number(row.started_at);
        running.push({
          ...githubJob(row, String(row.job_id)),
          source: "github",
          poolId: pool.id,
          poolName: pool.name,
          runnerId: String(row.runner_id),
          runnerName: String(row.planned_name),
          agentId: null,
          agentName: null,
          queuedAt: row.created_at == null ? null : Number(row.created_at),
          startedAt,
          runnerUsage:
            assignment?.runner_id === row.runner_id
              ? supervisorUsage(pool, assignment, options.reported, startedAt)
              : null,
        });
      }
      for (const row of orders.waiting) {
        const poolId = String(row.pool_id);
        const id = String(row.external_id);
        const github = row.source === "github";
        const job = github ? null : provider?.get(id);
        if (!github && (!job || resolveQueue(job)?.pool.id !== poolId))
          continue;
        if (job) provider?.delete(id);
        const list = waitingByBucket.get(poolId) ?? [];
        list.push({
          ...(job ?? {
            ...githubJob(row, id),
            agentQueryRules: JSON.parse(String(row.labels)),
            policyState: row.approved_at == null ? "allowed" : "approved",
          }),
          receiptId: Number(row.id),
          source: github ? "github" : "buildkite",
          queuedAt: Number(row.arrived_at),
          priority: Number(row.priority),
          priorityEnabled: !!row.priority_enabled,
          prioritySource: String(row.priority_source),
        });
        waitingByBucket.set(poolId, list);
      }
    }

    for (const job of provider?.values() ?? live?.waiting ?? []) {
      const pool = resolveQueue(job)?.pool ?? null;
      const poolId = pool?.id ?? null;
      if (optionsFilter?.poolId && poolId !== optionsFilter.poolId) continue;
      if (poolId !== null ? !allowedPools.has(poolId) : !canSeeUnmatched)
        continue;
      const bucket = poolId ?? "__unmatched__";
      const list = waitingByBucket.get(bucket) ?? [];
      // Keep live Buildkite rows without a waiting receipt (e.g. extra tag
      // constraints) visible after the local queue, outside its move controls.
      list.push(
        pool?.routingBackend === "shared"
          ? { ...job, source: "buildkite", providerOnly: true }
          : job,
      );
      waitingByBucket.set(bucket, list);
    }

    const poolById = new Map(pools.map((pool) => [pool.id, pool]));
    const waiting: WaitingJobItem[] = [];
    for (const [bucket, jobs] of waitingByBucket) {
      if (!jobs[0]?.receiptId)
        jobs.sort(
          (a, b) =>
            b.priority - a.priority ||
            (a.queuedAt ?? Number.MAX_SAFE_INTEGER) -
              (b.queuedAt ?? Number.MAX_SAFE_INTEGER) ||
            a.id.localeCompare(b.id),
        );
      const pool =
        bucket === "__unmatched__" ? null : (poolById.get(bucket) ?? null);
      const claimsPaused =
        pool?.power?.off === true || (pool && intake.get(pool.id)?.paused);
      const fallback = classifyWaitingReason({
        hasMatchingPool: pool !== null,
        intakePaused: false,
        overBudget: pool ? poolIsOverBudget(pool.id, budgets) : false,
        startingRunner: pool ? poolHasStartingRunner(pool) : false,
        atMaximum: pool ? poolIsAtMaximum(pool) : false,
      });

      // Supervisor claims follow the pool setting. A direct Buildkite job
      // can still dispatch on the other queue while a pool is moving.
      function directReason(queue: string | null): WaitingReason {
        if (!pool || !claimsPaused) return fallback;
        const queueAgents =
          pool.queueAgents?.filter(
            (agent) => (agent.queue ?? pool.queue) === queue,
          ) ?? null;
        if (
          !pool.power?.off &&
          pauseState({ ...pool, queueAgents }).buildkiteHoldUntil == null
        )
          return fallback;
        // Powering off the pool cannot stop external agents. An empty
        // destination roster says nothing about an unread draining queue.
        if (
          !queueAgents ||
          pool.queueAgentsStale ||
          pool.current?.agentsReadable === false ||
          (queue !== pool.queue &&
            queue !== pool.previousQueue &&
            !queueAgents.length)
        )
          return "Waiting in Buildkite";
        return queueAgents.some(
          (agent) =>
            !agent.managed &&
            agent.connection === "connected" &&
            agent.paused !== true,
        )
          ? "Waiting in Buildkite"
          : "Pool intake paused";
      }

      const direct = new Map<
        string | null,
        { position: number; reason: WaitingReason }
      >();
      jobs.forEach((job, index) => {
        const assignment =
          job.receiptId == null ? resolveQueue(job) : undefined;
        const queue =
          job.receiptId == null
            ? (assignment?.queueKey ?? jobQueue(job))
            : (job.queue ?? pool?.queue ?? null);
        let position = index + 1;
        let waitingReason: WaitingReason = job.providerOnly
          ? "Waiting in Buildkite"
          : claimsPaused
            ? "Pool intake paused"
            : fallback;
        if (job.receiptId == null && !job.providerOnly) {
          const identity =
            assignment?.queueId ?? job.queueId?.toLowerCase() ?? queue;
          const group = direct.get(identity) ?? {
            position: 0,
            reason: directReason(queue),
          };
          position = ++group.position;
          waitingReason = group.reason;
          direct.set(identity, group);
        }
        const waitSeconds =
          job.queuedAt !== null
            ? Math.max(0, Math.floor((time - job.queuedAt) / 1_000))
            : null;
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
          ...(job.pullUrl !== undefined ? { pullUrl: job.pullUrl } : {}),
          ...(job.trigger !== undefined ? { trigger: job.trigger } : {}),
          poolId: pool?.id ?? null,
          poolName: pool?.name ?? null,
          queue,
          agentQueryRules: job.agentQueryRules,
          priority: job.priority,
          ...(job.source !== undefined ? { source: job.source } : {}),
          ...(job.policyState !== undefined
            ? { policyState: job.policyState }
            : {}),
          ...(job.receiptId !== undefined ? { receiptId: job.receiptId } : {}),
          ...(job.providerOnly !== undefined
            ? { providerOnly: job.providerOnly }
            : {}),
          ...(job.priorityEnabled !== undefined
            ? { priorityEnabled: job.priorityEnabled }
            : {}),
          ...(job.prioritySource !== undefined
            ? { prioritySource: job.prioritySource }
            : {}),
          position,
          queuedAt: job.queuedAt,
          waitSeconds,
          waitingReason,
        });
      });
    }

    const recentFailed: RecentFailedJobItem[] = [];
    const failures = live?.recentFailed ?? [];
    const owners = await failedJobPools(failures, resolveQueue);
    for (const job of failures) {
      const owner = owners.get(job.id);
      const poolId = owner?.poolId ?? null;
      if (optionsFilter?.poolId && poolId !== optionsFilter.poolId) continue;
      if (poolId !== null ? !allowedPools.has(poolId) : !canSeeUnmatched)
        continue;
      const pool = pools.find((p) => p.id === poolId);
      recentFailed.push({
        id: job.id,
        retryEligible: !!owner?.retryPoolId,
        buildId: job.buildId,
        buildNumber: job.buildNumber,
        pipelineSlug: job.pipelineSlug,
        pipelineName: job.pipelineName,
        repository: job.repository,
        label: job.label,
        state:
          job.state === "canceled"
            ? "canceled"
            : job.state === "timed_out"
              ? "timed_out"
              : "failed",
        webUrl: job.webUrl,
        poolId,
        poolName: pool?.name ?? null,
        queue: jobQueue(job) ?? pool?.queue ?? null,
        finishedAt: job.finishedAt,
        exitStatus: job.exitStatus,
        failureReason: job.failureReason,
        conclusion: null,
        failedStep: null,
        signal: job.signal,
        signalReason: job.signalReason,
        canceledBy: job.canceledBy,
        memoryKills: null,
        canceledInMagicKites: null,
        endingRecorded: true,
        retriedInJobId: job.retriedInJobId,
        retriedInJobUrl: job.retriedInJobUrl,
      });
    }
    // Diagnostics are secondary. A failed read leaves them unreported.
    const evidence = await readJobEvidence(
      options.store,
      recentFailed.flatMap((job) =>
        job.poolId === null
          ? []
          : [
              {
                id: job.id,
                poolId: job.poolId,
                canceled: job.state === "canceled",
              },
            ],
      ),
    ).catch((error: unknown) => {
      options.log?.("jobs-evidence-read-error", {
        error: error instanceof Error ? error.name : "unknown",
      });
      return new Map<string, never>();
    });
    for (const job of recentFailed) Object.assign(job, evidence.get(job.id));

    const visiblePools = optionsFilter?.poolId
      ? pools.filter((pool) => pool.id === optionsFilter.poolId)
      : pools;

    const poolSummaries: PoolQueueSummary[] = visiblePools.map((pool) => {
      const poolRunning = running.filter((job) => job.poolId === pool.id);
      const poolWaiting = waiting.filter((job) => job.poolId === pool.id);
      let oldestWaitSeconds: number | null = null;
      for (const job of poolWaiting) {
        if (job.waitSeconds !== null) {
          oldestWaitSeconds =
            oldestWaitSeconds === null
              ? job.waitSeconds
              : Math.max(oldestWaitSeconds, job.waitSeconds);
        }
      }
      const poolThreshold = thresholdForPool(pool.id);
      const effectiveMax = pool.effectiveOperatingMaximum ?? null;
      const canStartRunner =
        options.writesEnabled &&
        pool.power?.off !== true &&
        effectiveMax !== null &&
        effectiveMax > 0 &&
        pool.inFlight < effectiveMax;
      return {
        poolId: pool.id,
        poolName: pool.name,
        queue: pool.queue,
        ...(pool.routingBackend === "shared" || pool.routingBackend === "github"
          ? {
              awaitingApproval: countHolds(holds, pool.id, true),
              held: countHolds(holds, pool.id, false),
            }
          : {}),
        ...(pool.routingBackend === "shared" && !live
          ? { sharedQueueIncomplete: true }
          : {}),
        runningCount: poolRunning.length,
        queueDepth: poolWaiting.length,
        oldestWaitSeconds,
        ...pauseState(pool),
        oldestWaitAlertThresholdSeconds: poolThreshold,
        waitThresholdExceeded:
          oldestWaitSeconds !== null && oldestWaitSeconds >= poolThreshold,
        canStartRunner,
        inFlight: pool.inFlight,
        effectiveOperatingMaximum: effectiveMax,
        currentJobs: poolRunning.map((job) => {
          const entry: {
            source?: typeof job.source;
            id: typeof job.id;
            label: typeof job.label;
            webUrl: typeof job.webUrl;
            startedAt: typeof job.startedAt;
            runnerId: typeof job.runnerId;
            runnerName: typeof job.runnerName;
            pipelineName: typeof job.pipelineName;
          } = {
            id: job.id,
            label: job.label,
            webUrl: job.webUrl,
            startedAt: job.startedAt,
            runnerId: job.runnerId,
            runnerName: job.runnerName,
            pipelineName: job.pipelineName,
          };
          if (job.source !== undefined) entry.source = job.source;
          return entry;
        }),
      };
    });

    return {
      access,
      ...(pools.some(
        (pool) =>
          pool.routingBackend === "github" || pool.routingBackend === "shared",
      )
        ? { githubPolicy: true }
        : {}),
      queueReadable: live !== null,
      running,
      waiting,
      ...(holds ? { holds } : {}),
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
    await ensureSettingsLoaded();
    const { pools, resolveQueue } = await readJobPools(scope);
    const supervised = pools.filter(acceptsGitHub).map((pool) => pool.id);
    // Only Buildkite needs a fresh provider read. The dispatch view excludes
    // held, claimed and completed Actions jobs using the same rules as Jobs.
    const [live, waits] = await Promise.all([
      pools.some((pool) => pool.routingBackend !== "github")
        ? readLiveJobs().catch(() => null)
        : null,
      supervised.length
        ? options.store
            .runBatch([
              {
                sql: `SELECT pool_id, count(*) AS depth, min(arrived_at) AS oldest
                      FROM dispatch_queue WHERE source = 'github' AND state = 'waiting'
                      AND pool_id IN (SELECT value FROM json_each($pools)) GROUP BY pool_id`,
                args: { $pools: JSON.stringify(supervised) },
              },
            ])
            .catch(() => null)
        : null,
    ]);
    const time = now();
    const map = new Map<string, PoolQueueAlertSummary>();
    for (const pool of pools) {
      if (!live && (!waits || !acceptsGitHub(pool))) continue;
      map.set(pool.id, {
        ...(pool.routingBackend === "shared" && (!live || !waits)
          ? { incomplete: true }
          : {}),
        poolId: pool.id,
        poolName: pool.name,
        queue: pool.queue,
        queueDepth: 0,
        oldestWaitSeconds: null,
        intakePaused: pauseState(pool).intakePaused,
        oldestWaitAlertThresholdSeconds: thresholdForPool(pool.id),
      });
    }
    for (const row of waits?.[0] ?? []) {
      const summary = map.get(String(row.pool_id));
      if (!summary) continue;
      summary.queueDepth = Number(row.depth);
      summary.oldestWaitSeconds = Math.max(
        0,
        Math.floor((time - Number(row.oldest)) / 1_000),
      );
    }
    for (const job of live?.waiting ?? []) {
      const pool = resolveQueue(job)?.pool ?? null;
      if (!pool) continue;
      const summary = map.get(pool.id);
      if (!summary) continue;
      summary.queueDepth += 1;
      if (job.queuedAt !== null) {
        const wait = Math.max(0, Math.floor((time - job.queuedAt) / 1_000));
        summary.oldestWaitSeconds =
          summary.oldestWaitSeconds === null
            ? wait
            : Math.max(summary.oldestWaitSeconds, wait);
      }
    }
    return map;
  }

  function authorizePoolAction(
    user: AuthenticatedPrincipal,
    grant: GrantSummary,
    poolId: string | null,
    capability: Capability,
  ): string {
    if (poolId !== null) {
      if (
        !options.grants.allows(user, "view-status", { kind: "pool", poolId })
      ) {
        throw new RequestError(404, "not-found");
      }
      if (!options.grants.allows(user, capability, { kind: "pool", poolId })) {
        throw new RequestError(403, "forbidden");
      }
      return poolId;
    }
    // Unmatched jobs belong to no MagicKites-managed pool: pool-scoped callers get 404,
    // and all-pool callers are refused cleanly so every mutation has a durable pool audit trail.
    if (grant.pools !== "*") throw new RequestError(404, "not-found");
    if (!options.grants.allows(user, "pause-fleet", { kind: "installation" })) {
      throw new RequestError(403, "forbidden");
    }
    throw new RequestError(
      422,
      "unmatched-job",
      undefined,
      "This job does not match any MagicKites-managed pool. Manage it directly in Buildkite.",
    );
  }

  /**
   * Always derive the real owning pool from live Buildkite state. Never trust a caller-supplied
   * poolId for authorization; if supplied, it must match the derived pool or the request fails 404.
   */
  async function resolveAuthoritativeJob(request: {
    jobId: string;
    pipelineSlug: string;
    buildNumber: number;
    explicitPoolId: string | null;
    buckets: readonly ("running" | "waiting" | "recentFailed")[];
    signal?: AbortSignal;
  }): Promise<{
    job: BuildkiteLiveJob;
    poolId: string | null;
    runnerId: string | null;
    resolveQueue: QueueLookup;
    live: BuildkiteLiveJobsSnapshot;
  }> {
    const [{ resolveQueue, resolveRunning }, live] = await Promise.all([
      readJobPools({ allPools: true }),
      readLiveJobs(request.signal, true),
    ]);
    if (!live) throw new RequestError(503, "jobs-unavailable");
    const candidates: BuildkiteLiveJob[] = [];
    for (const bucket of request.buckets) candidates.push(...live[bucket]);
    const found = candidates.find(
      (item) =>
        item.id === request.jobId &&
        item.pipelineSlug === request.pipelineSlug &&
        item.buildNumber === request.buildNumber,
    );
    if (!found) {
      throw new RequestError(
        404,
        "job-not-found",
        undefined,
        "The requested job was not found in live Buildkite state.",
      );
    }
    const running = found.state === "running" ? resolveRunning(found) : null;
    const derivedPoolId = request.buckets.includes("recentFailed")
      ? ((await failedJobPools([found], resolveQueue)).get(found.id)
          ?.retryPoolId ?? null)
      : running
        ? (running.pool?.id ?? null)
        : (resolveQueue(found)?.pool.id ?? null);
    if (
      request.explicitPoolId !== null &&
      request.explicitPoolId !== derivedPoolId
    ) {
      throw new RequestError(404, "not-found");
    }
    return {
      job: found,
      poolId: derivedPoolId,
      runnerId: running?.runnerId ?? null,
      resolveQueue,
      live,
    };
  }

  async function handleCancel(
    request: Request,
    user: AuthenticatedPrincipal,
    grant: GrantSummary,
  ): Promise<Response> {
    const body = await readJson(request);
    const jobId = textField(body, "jobId", uuidPattern);
    const pipelineSlug = textField(
      body,
      "pipelineSlug",
      pipelineSlugPattern,
      100,
    );
    const buildNumber = positiveInt(body, "buildNumber");
    const explicitPoolId = optionalPoolId(body);
    const resolved = await resolveAuthoritativeJob({
      jobId,
      pipelineSlug,
      buildNumber,
      explicitPoolId,
      buckets: ["running", "waiting"],
      signal: request.signal,
    });
    const poolId = authorizePoolAction(
      user,
      grant,
      resolved.poolId,
      "pause-agent",
    );
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");
    if (!options.buildkiteWrite.cancelJob)
      throw new RequestError(503, "jobs-write-unavailable");

    const graphqlId =
      typeof body.graphqlId === "string" && body.graphqlId.trim()
        ? body.graphqlId.trim()
        : resolved.job.graphqlId;
    try {
      await options.buildkiteWrite.cancelJob(
        { pipelineSlug, buildNumber, jobId, graphqlId },
        request.signal,
      );
    } catch (error) {
      if (error instanceof ProviderWriteError && error.kind === "conflict") {
        return reply(
          {
            error: "job-already-finished",
            message: "The job is no longer running or waiting.",
          },
          409,
        );
      }
      return reply(
        {
          error: "job-cancel-failed",
          message: "Buildkite refused to cancel the job.",
        },
        502,
      );
    }

    const label =
      typeof body.label === "string" && body.label.trim()
        ? body.label.trim().slice(0, 200)
        : resolved.job.label;
    await recordAudit(user, poolId, "cancel-job", {
      jobId,
      pipelineSlug,
      buildNumber,
      label,
      replaceRunner: false,
    });
    invalidateCache();
    options.onChanged?.();
    return reply({ canceled: true, jobId, poolId });
  }

  async function handleCancelAndReplace(
    request: Request,
    user: AuthenticatedPrincipal,
    grant: GrantSummary,
  ): Promise<Response> {
    const body = await readJson(request);
    const jobId = textField(body, "jobId", uuidPattern);
    const pipelineSlug = textField(
      body,
      "pipelineSlug",
      pipelineSlugPattern,
      100,
    );
    const buildNumber = positiveInt(body, "buildNumber");
    const requestedPoolId = textField(body, "poolId", poolIdPattern);
    const runnerId = textField(body, "runnerId", runnerIdPattern);
    const resolved = await resolveAuthoritativeJob({
      jobId,
      pipelineSlug,
      buildNumber,
      explicitPoolId: requestedPoolId,
      buckets: ["running"],
      signal: request.signal,
    });
    if (resolved.runnerId !== null && resolved.runnerId !== runnerId) {
      throw new RequestError(404, "not-found");
    }
    const poolId = authorizePoolAction(
      user,
      grant,
      resolved.poolId,
      "replace-runner",
    );
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");
    const missing = missingPilotGates(options.verified);
    if (missing.length)
      return reply({ error: "retirement-not-verified", missing }, 409);
    if (!options.buildkiteWrite.cancelJob)
      throw new RequestError(503, "jobs-write-unavailable");

    const policy = await readPoolPolicy(options.store, poolId);
    if (!policy) return reply({ error: "not-found" }, 404);

    const graphqlId =
      typeof body.graphqlId === "string" && body.graphqlId.trim()
        ? body.graphqlId.trim()
        : resolved.job.graphqlId;
    try {
      await options.buildkiteWrite.cancelJob(
        { pipelineSlug, buildNumber, jobId, graphqlId },
        request.signal,
      );
    } catch (error) {
      if (!(error instanceof ProviderWriteError && error.kind === "conflict")) {
        return reply(
          {
            error: "job-cancel-failed",
            message: "Buildkite refused to cancel the job.",
          },
          502,
        );
      }
    }

    const time = now();
    const requestKey = `jobs-replace:${runnerId}:${jobId}:${time}`;
    const target = { runnerId };
    const submission = await options.store.submitOperation({
      poolId,
      runnerId,
      requestKey,
      requestHash: sha256(
        JSON.stringify(["replace-runner", target, user.githubUserId]),
      ),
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
      return reply(
        {
          error:
            submission.status === "conflict"
              ? `conflict-${submission.reason}`
              : "not-found",
          canceled: true,
          jobId,
        },
        submission.status === "not_found" ? 404 : 409,
      );
    }

    const label =
      typeof body.label === "string" && body.label.trim()
        ? body.label.trim().slice(0, 200)
        : resolved.job.label;
    await recordAudit(user, poolId, "cancel-job", {
      jobId,
      pipelineSlug,
      buildNumber,
      label,
      replaceRunner: true,
      runnerId,
      operationId: submission.operationId,
    });
    invalidateCache();
    options.onSubmitted?.();
    options.onChanged?.();
    return reply(
      {
        canceled: true,
        jobId,
        poolId,
        runnerId,
        operationId: submission.operationId,
      },
      202,
    );
  }

  async function handleStartRunner(
    request: Request,
    user: AuthenticatedPrincipal,
    grant: GrantSummary,
  ): Promise<Response> {
    const body = await readJson(request);
    const poolId = textField(body, "poolId", poolIdPattern);
    authorizePoolAction(user, grant, poolId, "scale");
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");

    const policy = await readPoolPolicy(options.store, poolId);
    if (!policy) return reply({ error: "not-found" }, 404);
    if (policy.powerOff) {
      return reply(
        {
          error: "pool-power-off",
          message: "Turn the pool on before starting a runner.",
        },
        409,
      );
    }
    const capacity = await readPoolCapacity(options.store, poolId);
    const maximum = Math.min(
      capacity.ceiling ?? 0,
      capacity.operatingMaximum ?? capacity.ceiling ?? 0,
    );
    const targetRunners = capacity.occupied + 1;
    if (maximum <= 0 || targetRunners > maximum) {
      return reply(
        {
          error: "exceeds-operating-maximum",
          message: "Pool is already at its maximum runners.",
        },
        422,
      );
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
      return reply(
        {
          error:
            submission.status === "conflict"
              ? `conflict-${submission.reason}`
              : "operations-unavailable",
        },
        submission.status === "conflict" ? 409 : 503,
      );
    }

    invalidateCache();
    options.onSubmitted?.();
    options.onChanged?.();
    return reply(
      { operationId: submission.operationId, poolId, targetRunners },
      202,
    );
  }

  async function handleIntake(
    request: Request,
    user: AuthenticatedPrincipal,
    grant: GrantSummary,
  ): Promise<Response> {
    const body = await readJson(request);
    const poolId = textField(body, "poolId", poolIdPattern);
    if (typeof body.paused !== "boolean")
      throw new RequestError(400, "invalid-field", "paused");
    const paused = body.paused;
    authorizePoolAction(
      user,
      grant,
      poolId,
      paused ? "pause-agent" : "resume-agent",
    );
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");

    // Reserve time for the audit write within the dashboard's nine-second request.
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(6000)]);
    const policy = await raceCallerSignal(
      readPoolPolicy(options.store, poolId),
      signal,
    );
    if (!policy) return reply({ error: "not-found" }, 404);

    await raceCallerSignal(ensureSettingsLoaded(), signal);
    if (!settingsLoaded) throw new RequestError(503, "jobs-unavailable");
    // Commit the setting before provider I/O. A later toggle can supersede
    // this one while a provider is slow, without reversing the audit order.
    const id = crypto.randomUUID();
    const kind = paused ? "pause-intake" : "resume-intake";
    const githubOnly = policy.routingBackend === "github";
    const setting = intakeSetting(paused, now(), id);
    // Supervisor claims follow the committed operation immediately. Only
    // Buildkite resumes need a durable marker for provider reconciliation.
    const save = intakeCommit.then(async () => {
      signal.throwIfAborted();
      // A missing registration can still hold our pause. Retain lookup IDs
      // across a restart, never a previous observation's authority to write.
      const previous = intake.get(poolId);
      if (!githubOnly && previous) {
        const inherit = (agent: string, until: number) => {
          if (until <= now()) return;
          if (setting.paused) setting.lookupUntil.set(agent, until);
          else setting.pending.add(agent);
        };
        if (previous.paused) {
          for (const [agent, until] of previous.lookupUntil)
            inherit(agent, until);
        } else {
          for (const agent of previous.pending) inherit(agent, previous.until);
        }
      }
      const target = {
        poolId,
        paused,
        ...(!paused ? { pendingResume: !githubOnly } : {}),
        ...(!setting.paused && setting.pending.size
          ? { heldAgents: [...setting.pending] }
          : {}),
        ...(setting.paused && setting.lookupUntil.size
          ? { pauseLookupUntil: Object.fromEntries(setting.lookupUntil) }
          : {}),
      };
      await options.store.runBatch(
        auditStatements(user, poolId, kind, target, "ok", id),
      );
      if (githubOnly && !paused) intake.delete(poolId);
      else intake.set(poolId, setting);
    });
    intakeCommit = save.catch(() => {});
    await raceCallerSignal(save, signal);
    const action: IntakeRequest = { poolId, setting, signal };
    const affectedAgents = githubOnly
      ? []
      : await syncPausedIntake(undefined, action);
    // A delayed annotation must never reopen a completed resume.
    await options.store
      .runBatch([
        {
          sql: "UPDATE operations SET target_json = json_patch(target_json, $result) WHERE id = $id",
          args: {
            $id: id,
            $result: JSON.stringify({ affectedAgents }),
          },
        },
      ])
      .catch(() =>
        options.log?.("jobs-intake-annotation-unavailable", { poolId, id }),
      );
    invalidateCache();
    options.onChanged?.();
    return reply({
      poolId,
      ...pauseState(action.observed, poolId, githubOnly),
      affectedAgents,
    });
  }

  async function handleWaitThreshold(
    request: Request,
    user: AuthenticatedPrincipal,
    grant: GrantSummary,
  ): Promise<Response> {
    const body = await readJson(request);
    const poolId = textField(body, "poolId", poolIdPattern);
    const rawThreshold = body.thresholdSeconds;
    if (
      typeof rawThreshold !== "number" ||
      !Number.isSafeInteger(rawThreshold) ||
      rawThreshold < minOldestWaitAlertThresholdSeconds ||
      rawThreshold > maxOldestWaitAlertThresholdSeconds
    ) {
      throw new RequestError(400, "invalid-field", "thresholdSeconds");
    }
    authorizePoolAction(user, grant, poolId, "edit-scaling-policy");
    const policy = await readPoolPolicy(options.store, poolId);
    if (!policy) return reply({ error: "not-found" }, 404);

    await ensureSettingsLoaded();
    const previousThresholdSeconds = thresholdForPool(poolId);
    waitThresholds.set(poolId, rawThreshold);
    await recordAudit(user, poolId, "set-wait-threshold", {
      poolId,
      thresholdSeconds: rawThreshold,
      previousThresholdSeconds,
    });
    options.onChanged?.();
    return reply({ poolId, oldestWaitAlertThresholdSeconds: rawThreshold });
  }

  async function handleReorder(
    request: Request,
    user: AuthenticatedPrincipal,
    grant: GrantSummary,
  ): Promise<Response> {
    const body = await readJson(request);
    const direction = body.direction;
    if (direction !== "up" && direction !== "down" && direction !== "top") {
      throw new RequestError(400, "invalid-field", "direction");
    }
    if (body.receiptId !== undefined) {
      const receiptId = positiveInt(body, "receiptId");
      if (grant.role === "read-only") throw new RequestError(403, "forbidden");
      const poolId = authorizePoolAction(
        user,
        grant,
        optionalPoolId(body),
        "pause-agent",
      );
      if (!options.writesEnabled)
        throw new RequestError(403, "writes-disabled");
      const move = await moveWaitingOrder(
        options.store,
        poolId,
        receiptId,
        direction,
        user.githubUserId,
      );
      if (!move)
        throw new RequestError(
          409,
          "queue-changed",
          undefined,
          "Check that priority is enabled and refresh the queue.",
        );
      if (move.moved) {
        await recordAudit(user, poolId, "reorder-job", {
          receiptId,
          direction,
          ...move,
        });
        options.onChanged?.();
      }
      return reply({ ...move, fallbackUsed: false });
    }
    const jobId = textField(body, "jobId", uuidPattern);
    const pipelineSlug = textField(
      body,
      "pipelineSlug",
      pipelineSlugPattern,
      100,
    );
    const buildNumber = positiveInt(body, "buildNumber");
    const allowFallback = body.allowFallback === true;
    const explicitPoolId = optionalPoolId(body);
    const resolved = await resolveAuthoritativeJob({
      jobId,
      pipelineSlug,
      buildNumber,
      explicitPoolId,
      buckets: ["waiting"],
      signal: request.signal,
    });
    const poolId = authorizePoolAction(
      user,
      grant,
      resolved.poolId,
      "pause-agent",
    );
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");
    const target = resolved.resolveQueue(resolved.job);
    if (target?.pool.routingBackend === "shared") {
      throw new RequestError(
        409,
        "queue-changed",
        undefined,
        "Refresh Jobs to reorder the shared pool queue.",
      );
    }
    if (!options.buildkiteWrite.reprioritizeJob)
      throw new RequestError(503, "jobs-write-unavailable");

    const sameQueueJobs = resolved.live.waiting.filter(
      (item) =>
        target && resolved.resolveQueue(item)?.queueId === target.queueId,
    );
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

    const graphqlId =
      typeof body.graphqlId === "string" && body.graphqlId.trim()
        ? body.graphqlId.trim()
        : resolved.job.graphqlId;
    const result = await options.buildkiteWrite.reprioritizeJob(
      {
        pipelineSlug,
        buildNumber,
        jobId,
        graphqlId,
        priority: calc.targetPriority,
        allowFallback,
      },
      request.signal,
    );

    if (result.status === "unsupported-in-place") {
      return reply(
        {
          error: "reprioritize-requires-requeue",
          message:
            result.reason ??
            "Buildkite cannot change the priority of an already-queued job in place. Confirm to cancel and requeue this job with the new priority.",
          requiresFallback: true,
          oldPosition: calc.oldPosition,
          newPosition: calc.newPosition,
          targetPriority: calc.targetPriority,
        },
        409,
      );
    }

    const label =
      typeof body.label === "string" && body.label.trim()
        ? body.label.trim().slice(0, 200)
        : resolved.job.label;
    if (result.status === "requeue-failed") {
      await recordAudit(
        user,
        poolId,
        "reorder-job",
        {
          jobId,
          newJobId: null,
          pipelineSlug,
          buildNumber,
          label,
          direction,
          oldPosition: calc.oldPosition,
          newPosition: calc.newPosition,
          priority: result.priority,
          fallbackUsed: true,
          canceled: true,
          requeueFailed: true,
          reason: result.reason ?? "requeue-failed",
        },
        "requeue-failed",
      );
      invalidateCache();
      options.onChanged?.();
      return reply(
        {
          error: "reorder-requeue-failed",
          canceled: true,
          message:
            "The waiting job was canceled, but Buildkite refused to requeue it at the new priority. Retry the canceled job from Recent failed & canceled jobs.",
          oldPosition: calc.oldPosition,
          newPosition: calc.newPosition,
          targetPriority: calc.targetPriority,
        },
        502,
      );
    }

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

  async function handleRetry(
    request: Request,
    user: AuthenticatedPrincipal,
    grant: GrantSummary,
  ): Promise<Response> {
    const body = await readJson(request);
    const jobId = textField(body, "jobId", uuidPattern);
    const pipelineSlug = textField(
      body,
      "pipelineSlug",
      pipelineSlugPattern,
      100,
    );
    const buildNumber = positiveInt(body, "buildNumber");
    const highPriority = body.highPriority === true;
    const explicitPoolId = optionalPoolId(body);
    const resolved = await resolveAuthoritativeJob({
      jobId,
      pipelineSlug,
      buildNumber,
      explicitPoolId,
      buckets: ["recentFailed"],
      signal: request.signal,
    });
    const poolId = authorizePoolAction(
      user,
      grant,
      resolved.poolId,
      "pause-agent",
    );
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");
    if (!options.buildkiteWrite.retryJob)
      throw new RequestError(503, "jobs-write-unavailable");

    const priority = highPriority
      ? retryPriority(
          resolved.live.waiting,
          [resolved.job],
          resolved.resolveQueue,
        )
      : undefined;

    const retried = await options.buildkiteWrite.retryJob(
      {
        pipelineSlug,
        buildNumber,
        jobId,
        ...(priority !== undefined ? { priority } : {}),
        highPriority,
      },
      request.signal,
    );

    const label =
      typeof body.label === "string" && body.label.trim()
        ? body.label.trim().slice(0, 200)
        : resolved.job.label;
    const failureReason =
      typeof body.failureReason === "string" && body.failureReason.trim()
        ? body.failureReason.trim().slice(0, 200)
        : resolved.job.failureReason;
    await recordAudit(user, poolId, "retry-job", {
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

  async function handleRetryBuild(
    request: Request,
    user: AuthenticatedPrincipal,
    grant: GrantSummary,
  ): Promise<Response> {
    const body = await readJson(request);
    const pipelineSlug = textField(
      body,
      "pipelineSlug",
      pipelineSlugPattern,
      100,
    );
    const buildNumber = positiveInt(body, "buildNumber");
    const highPriority = body.highPriority === true;
    const explicitPoolId = optionalPoolId(body);
    if (explicitPoolId !== null) {
      authorizePoolAction(user, grant, explicitPoolId, "pause-agent");
    }
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");
    if (!options.buildkiteWrite.retryFailedJobsInBuild)
      throw new RequestError(503, "jobs-write-unavailable");

    const [{ resolveQueue }, live] = await Promise.all([
      readJobPools({ allPools: true }),
      readLiveJobs(request.signal, true),
    ]);
    if (!live) throw new RequestError(503, "jobs-unavailable");

    const requestedIds = Array.isArray(body.jobIds)
      ? new Set(
          body.jobIds.filter(
            (id): id is string =>
              typeof id === "string" && uuidPattern.test(id),
          ),
        )
      : null;

    const matching = live.recentFailed.filter(
      (job) =>
        job.pipelineSlug === pipelineSlug &&
        job.buildNumber === buildNumber &&
        (requestedIds === null || requestedIds.has(job.id)),
    );

    const authorizedJobs: Array<{ job: BuildkiteLiveJob; poolId: string }> = [];
    const owners = await failedJobPools(matching, resolveQueue);
    for (const job of matching) {
      const derivedPoolId = owners.get(job.id)?.retryPoolId ?? null;
      if (derivedPoolId === null) continue;
      if (explicitPoolId !== null && derivedPoolId !== explicitPoolId) continue;
      if (
        !options.grants.allows(user, "view-status", {
          kind: "pool",
          poolId: derivedPoolId,
        })
      )
        continue;
      if (
        !options.grants.allows(user, "pause-agent", {
          kind: "pool",
          poolId: derivedPoolId,
        })
      )
        continue;
      authorizedJobs.push({ job, poolId: derivedPoolId });
    }
    if (authorizedJobs.length === 0) {
      return reply(
        {
          error: "no-retryable-jobs",
          message:
            "No authorized failed or canceled jobs found for this build.",
        },
        404,
      );
    }

    const priority = highPriority
      ? retryPriority(
          live.waiting,
          authorizedJobs.map(({ job }) => job),
          resolveQueue,
        )
      : undefined;

    const result = await options.buildkiteWrite.retryFailedJobsInBuild(
      {
        pipelineSlug,
        buildNumber,
        jobIds: authorizedJobs.map(({ job }) => job.id),
        ...(priority !== undefined ? { priority } : {}),
        highPriority,
      },
      request.signal,
    );

    const auditedPools = new Set(authorizedJobs.map(({ poolId }) => poolId));
    for (const poolId of auditedPools) {
      const poolJobIds = new Set(
        authorizedJobs
          .filter((entry) => entry.poolId === poolId)
          .map((entry) => entry.job.id),
      );
      const poolRetried = result.retried.filter((entry) =>
        poolJobIds.has(entry.originalJobId),
      );
      await recordAudit(user, poolId, "retry-build", {
        pipelineSlug,
        buildNumber,
        highPriority,
        originalJobIds: [...poolJobIds],
        retriedJobIds: poolRetried.map((entry) => entry.jobId),
        failedCount: result.failed.filter((entry) =>
          poolJobIds.has(entry.jobId),
        ).length,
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
      const grant = options.grants.summarize(user);
      if (!grant) return reply({ error: "authentication-required" }, 401);

      if (path === "/v1/jobs/github-policy") {
        if (request.method === "GET") {
          const pool = url.searchParams.get("pool");
          if (
            pool &&
            !options.grants.allows(user, "view-status", {
              kind: "pool",
              poolId: pool,
            })
          ) {
            return reply({ error: "forbidden" }, 403);
          }
          const before = url.searchParams.has("before")
            ? Number(url.searchParams.get("before"))
            : null;
          if (before !== null && (!Number.isSafeInteger(before) || before <= 0))
            return reply({ error: "invalid-cursor" }, 400);
          // Approvals lists only pending decisions. Jobs shows every hold.
          const reason = url.searchParams.get("reason");
          if (reason !== null && reason !== "needs-approval")
            return reply({ error: "invalid-field", field: "reason" }, 400);
          return reply({
            ...(await heldJobs(
              options.store,
              pool ? [pool] : grant.pools,
              before,
              reason !== null,
            )),
            writesEnabled: options.writesEnabled,
          });
        }
        if (request.method !== "POST")
          return reply({ error: "method-not-allowed" }, 405);
        if (!options.writesEnabled)
          return reply({ error: "writes-disabled" }, 403);
        const { poolId, id, receipt, action, revision } =
          await readJson(request);
        if (
          typeof poolId !== "string" ||
          !poolIdPattern.test(poolId) ||
          (action !== "approve" &&
            action !== "reject" &&
            action !== "dismiss") ||
          typeof id !== "number" ||
          !Number.isSafeInteger(id) ||
          id <= 0 ||
          typeof receipt !== "number" ||
          !Number.isSafeInteger(receipt) ||
          receipt <= 0 ||
          typeof revision !== "number" ||
          !Number.isSafeInteger(revision)
        )
          return reply({ error: "invalid-field" }, 400);
        const access = await options.approvalGuard?.(user.githubUserId, poolId);
        if (!access) return reply({ error: "forbidden" }, 403);
        try {
          // GitHub keeps a dismissed job queued until its run is cancelled there,
          // which needs Actions write access the App does not request.
          await decideJob(
            options.store,
            access,
            user.githubUserId,
            { poolId, id, receipt, action, revision },
            action === "dismiss"
              ? auditStatements(user, poolId, "dismiss-github-job", {
                  jobId: String(id),
                  receiptId: receipt,
                  label: `GitHub job #${id}`,
                })
              : [],
          );
          options.onJobDecision?.();
          return reply({ ok: true });
        } catch (error) {
          if (error instanceof GuardFailedError)
            return reply({ error: "job-changed" }, 409);
          throw error;
        }
      }

      const buildDetail = path === "/v1/jobs/build";
      if (path === "/v1/jobs" || path === "/v1/jobs/history" || buildDetail) {
        if (request.method !== "GET")
          return reply({ error: "method-not-allowed" }, 405);
        const requestedPool = url.searchParams.get("pool");
        if (requestedPool !== null && requestedPool !== "") {
          if (
            !poolIdPattern.test(requestedPool) ||
            requestedPool === "." ||
            requestedPool === ".."
          ) {
            return reply({ error: "invalid-field", field: "pool" }, 400);
          }
          if (
            !options.grants.allows(user, "view-status", {
              kind: "pool",
              poolId: requestedPool,
            })
          ) {
            return reply({ error: "not-found" }, 404);
          }
        }
        if (path === "/v1/jobs/history" || buildDetail) {
          const filters = parseHistoryFilters(url.searchParams);
          if (buildDetail) {
            if (!filters.source || !filters.build)
              throw new RequestError(
                400,
                "invalid-field",
                !filters.source ? "source" : "build",
              );
            for (const field of url.searchParams.keys()) {
              if (!["source", "build", "before"].includes(field))
                throw new RequestError(400, "invalid-field", field);
            }
          }
          const pools = requestedPool ? [requestedPool] : grant.pools;
          const page = await readJobHistory(
            options.store,
            pools,
            filters,
            buildDetail,
          );
          return reply({
            ...page,
            access: { githubUserId: user.githubUserId, pools: grant.pools },
          });
        }
        const poolIds = grant.pools === "*" ? ("*" as const) : [...grant.pools];
        const scope = requestedPool
          ? { poolIds: [requestedPool] }
          : grant.pools === "*"
            ? { allPools: true as const }
            : { poolIds: grant.pools };
        const snapshot = await buildSnapshot(
          scope,
          { githubUserId: user.githubUserId, pools: poolIds },
          {
            ...(requestedPool ? { poolId: requestedPool } : {}),
            signal: request.signal,
          },
        );
        return reply(snapshot);
      }

      if (request.method !== "POST")
        return reply({ error: "method-not-allowed" }, 405);
      switch (path) {
        case "/v1/jobs/cancel":
          return await handleCancel(request, user, grant);
        case "/v1/jobs/cancel-and-replace":
          return await handleCancelAndReplace(request, user, grant);
        case "/v1/jobs/start-runner":
          return await handleStartRunner(request, user, grant);
        case "/v1/jobs/intake":
          return await handleIntake(request, user, grant);
        case "/v1/jobs/wait-threshold":
          return await handleWaitThreshold(request, user, grant);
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
        return reply(
          { error: error.code, field: error.field, message: error.detail },
          error.status,
        );
      }
      return reply({ error: "jobs-unavailable" }, 503);
    }
  }

  return Object.assign(route, {
    readLiveJobs,
    readQueueSummaries,
    invalidateCache,
    syncPausedIntake,
    liveJobsAlert,
  });
}

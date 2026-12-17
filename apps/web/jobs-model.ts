import type { HeldJob } from "../../packages/control/store/github-approvals.ts";
import { poolCapabilities, type PoolScopes } from "./settings.ts";
/** Pure view-model types and helpers for live running jobs, the waiting queue, and recent failed/canceled jobs. */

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
export interface GitHubTriggerView {
  event: string | null;
  actor: string | null;
  association: string | null;
  fork: boolean | null;
  headRepository: string | null;
}

export type HeldJobView = HeldJob;

export interface RunningJobView {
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
  pullUrl?: string | null;
  trigger?: GitHubTriggerView;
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

export interface WaitingJobView {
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
  trigger?: GitHubTriggerView;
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

export interface RecentFailedJobView {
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

export interface PoolCurrentJobView {
  id: string;
  label: string;
  webUrl: string | null;
  startedAt: number | null;
  runnerId: string | null;
  runnerName: string | null;
  source?: "buildkite" | "github";
  pipelineName: string;
}

export interface PoolQueueSummaryView {
  poolId: string;
  poolName: string;
  queue: string;
  sharedQueueIncomplete?: boolean;
  awaitingApproval?: number;
  held?: number;
  runningCount: number;
  queueDepth: number;
  oldestWaitSeconds: number | null;
  intakePaused: boolean;
  oldestWaitAlertThresholdSeconds: number;
  waitThresholdExceeded: boolean;
  canStartRunner: boolean;
  inFlight: number;
  effectiveOperatingMaximum: number | null;
  currentJobs: PoolCurrentJobView[];
}

export interface JobsResponse {
  githubPolicy?: boolean;
  queueReadable?: boolean;
  access: { githubUserId: number; pools: "*" | readonly string[] };
  running: RunningJobView[];
  waiting: WaitingJobView[];
  holds?: HeldJobView[];
  recentFailed: RecentFailedJobView[];
  pools: PoolQueueSummaryView[];
  writesEnabled: boolean;
  missingRetirementChecks: readonly string[];
  generatedAt: number;
}

export interface JobsSession {
  scopes?: PoolScopes;
  role: "read-only" | "manager" | "admin";
  pools: "*" | readonly string[];
  csrfToken: string;
  capabilities: { pool: readonly string[]; installation: readonly string[] };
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

export function waitingReasonTone(
  reason: WaitingReason,
): "critical" | "attention" | "active" | "inactive" {
  switch (reason) {
    case "Over budget":
    case "No pool matches this job's tags":
      return "critical";
    case "Waiting in Buildkite":
    case "Pool intake paused":
    case "Pool at its maximum runners":
      return "attention";
    case "Starting a runner":
      return "active";
    case "All runners busy":
      return "inactive";
  }
}

export function sortWaitingJobs<
  T extends { id: string; priority: number; queuedAt: number | null },
>(jobs: readonly T[]): T[] {
  return [...jobs].sort(
    (a, b) =>
      b.priority - a.priority ||
      (a.queuedAt ?? Number.MAX_SAFE_INTEGER) -
        (b.queuedAt ?? Number.MAX_SAFE_INTEGER) ||
      a.id.localeCompare(b.id),
  );
}

export interface ReorderPlan {
  oldPosition: number;
  newPosition: number;
  targetPriority: number;
  moved: boolean;
}

/** Plan a move-up, move-down, or move-to-top reorder inside a pool's waiting queue. */
export function computeReorderPlan(
  jobs: readonly { id: string; priority: number; queuedAt: number | null }[],
  jobId: string,
  direction: "up" | "down" | "top",
): ReorderPlan | null {
  const ordered = sortWaitingJobs(jobs);
  const index = ordered.findIndex((job) => job.id === jobId);
  if (index === -1) return null;
  const current = ordered[index]!;
  const oldPosition = index + 1;
  if (direction === "top") {
    if (index === 0)
      return {
        oldPosition: 1,
        newPosition: 1,
        targetPriority: current.priority,
        moved: false,
      };
    return {
      oldPosition,
      newPosition: 1,
      targetPriority: Math.min(10_000, ordered[0]!.priority + 1),
      moved: true,
    };
  }
  if (direction === "up") {
    if (index === 0)
      return {
        oldPosition: 1,
        newPosition: 1,
        targetPriority: current.priority,
        moved: false,
      };
    return {
      oldPosition,
      newPosition: index,
      targetPriority: Math.min(10_000, ordered[index - 1]!.priority + 1),
      moved: true,
    };
  }
  if (index === ordered.length - 1) {
    return {
      oldPosition,
      newPosition: oldPosition,
      targetPriority: current.priority,
      moved: false,
    };
  }
  return {
    oldPosition,
    newPosition: oldPosition + 1,
    targetPriority: Math.max(-10_000, ordered[index + 1]!.priority - 1),
    moved: true,
  };
}

export function formatWaitSeconds(
  seconds: number | null,
  style: "default" | "compact" = "default",
): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "—";
  const gap = style === "compact" ? "" : " ";
  const minute = style === "compact" ? "m" : "min";
  const total = Math.floor(seconds);
  if (total < 60) return total + gap + "s";
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  if (minutes < 60) {
    const value = minutes + gap + minute;
    return secs === 0 ? value : value + gap + secs + gap + "s";
  }
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  const value = hours + gap + "h";
  return mins === 0 ? value : value + gap + mins + gap + minute;
}

export function safeExternalJobUrl(
  value: string | null | undefined,
  source: "buildkite" | "github" = "buildkite",
): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      url.origin ===
        (source === "github"
          ? "https://github.com"
          : "https://buildkite.com") &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/** The pull request when GitHub linked one, otherwise the Actions job. */
export function githubJobLink(
  pullUrl: string | null | undefined,
  actionsUrl: string | null | undefined,
): { href: string; label: string } | null {
  const pull = safeExternalJobUrl(pullUrl, "github");
  const number = pull ? /\/pull\/(\d+)$/.exec(pull)?.[1] : undefined;
  if (pull && number) return { href: pull, label: `PR #${number}` };
  const actions = safeExternalJobUrl(actionsUrl, "github");
  return actions ? { href: actions, label: "Actions job" } : null;
}

export interface FailedBuildGroup {
  key: string;
  pipelineSlug: string;
  pipelineName: string;
  repository: string | null;
  buildNumber: number;
  poolId: string | null;
  jobs: RecentFailedJobView[];
}

export function groupFailedJobsByBuild(
  jobs: readonly RecentFailedJobView[],
): FailedBuildGroup[] {
  const groups = new Map<string, FailedBuildGroup>();
  for (const job of jobs) {
    const key = `${job.pipelineSlug}#${job.buildNumber}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        pipelineSlug: job.pipelineSlug,
        pipelineName: job.pipelineName,
        repository: job.repository,
        buildNumber: job.buildNumber,
        poolId: job.poolId,
        jobs: [],
      };
      groups.set(key, group);
    }
    group.jobs.push(job);
  }
  return [...groups.values()];
}

export function canManagePoolJobs(
  session: JobsSession | null,
  poolId: string | null,
  capability = "pause-agent",
): boolean {
  if (!session) return false;
  if (poolId !== null) {
    const allowedPool = session.pools === "*" || session.pools.includes(poolId);
    return (
      allowedPool && poolCapabilities(session, poolId).includes(capability)
    );
  }
  return (
    session.pools === "*" &&
    session.capabilities.installation.includes("pause-fleet")
  );
}

export function filterJobsByPool(
  data: JobsResponse,
  poolId: string,
): {
  running: RunningJobView[];
  waiting: WaitingJobView[];
  holds: HeldJobView[];
  recentFailed: RecentFailedJobView[];
  pools: PoolQueueSummaryView[];
} {
  if (!poolId) {
    return {
      running: data.running,
      waiting: data.waiting,
      holds: data.holds ?? [],
      recentFailed: data.recentFailed,
      pools: data.pools,
    };
  }
  return {
    running: data.running.filter((job) => job.poolId === poolId),
    waiting: data.waiting.filter((job) => job.poolId === poolId),
    holds: (data.holds ?? []).filter((job) => job.poolId === poolId),
    recentFailed: data.recentFailed.filter((job) => job.poolId === poolId),
    pools: data.pools.filter((pool) => pool.poolId === poolId),
  };
}

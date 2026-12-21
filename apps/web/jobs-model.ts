import type { HeldJob } from "../../packages/control/store/github-approvals.ts";
import type {
  FinishedJob,
  JobEnding,
} from "../../packages/control/store/job-history.ts";
import { count } from "./format.ts";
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

export interface RecentFailedJobView extends JobEnding {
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
  intakePauseRequested?: boolean;
  intakeResumePending?: boolean;
  buildkiteHoldUntil?: number | null;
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

export type EndedJob = JobEnding &
  Pick<FinishedJob, "source" | "outcome" | "exitStatus" | "webUrl" | "label">;

/** A recent failed job from the Jobs page, in the shape history uses. */
export function endedJob(job: RecentFailedJobView): EndedJob {
  return {
    ...job,
    source: "buildkite",
    outcome:
      job.state === "timed_out"
        ? "timed-out"
        : job.state === "canceled"
          ? "canceled"
          : "failed",
  };
}

export interface JobDiagnosis {
  /** How the job ended, in one plain sentence. */
  reason: string;
  /** Whether the runner, the job's own step, a time limit or someone ended it. */
  cause: string;
  /** Exit status, or for GitHub its conclusion. */
  status: { label: string; value: string };
  signal: string | null;
  step: { label: string; value: string };
  /** Who or what canceled the job. Null unless it was canceled. */
  canceledBy: string | null;
  logs: { href: string; label: string } | null;
}

// Buildkite's JobEventSignalReason values. Each one means the agent, not the
// job's command, decided how the job ended.
const agentEndings: Record<string, string> = {
  agent_stop: "The runner's Buildkite agent stopped during the job",
  process_run_error:
    "The runner couldn't start the job's command, often for lack of memory",
  agent_refused: "The runner's Buildkite agent refused the job",
  agent_incompatible: "The runner's Buildkite agent can't run this job",
  signature_rejected:
    "The runner's Buildkite agent couldn't verify the job's signature",
  stack_error: "The agent stack couldn't launch the job",
};

function exitReason(status: number) {
  const detail =
    status === 137
      ? " (killed, often out of memory)"
      : status === 143
        ? " (terminated)"
        : "";
  return `Exited with status ${status}${detail}`;
}

/**
 * Explain how a finished job failed or was canceled from what its provider
 * and MagicKites recorded. A detail nobody reported says so instead.
 */
export function diagnoseJob(job: EndedJob): JobDiagnosis {
  const github = job.source === "github";
  const provider = github
    ? "GitHub"
    : job.source === "buildkite"
      ? "Buildkite"
      : "the provider";
  const notReported = `Not reported by ${provider}`;
  // History collected before these details were recorded has none of them.
  const recorded = job.endingRecorded;
  const missing = recorded ? notReported : "Not recorded for this job";
  const canceled = job.outcome === "canceled";
  const link = job.source ? safeExternalJobUrl(job.webUrl, job.source) : null;
  const status = github
    ? { label: "Conclusion", value: job.conclusion ?? missing }
    : {
        label: "Exit status",
        value: job.exitStatus === null ? missing : String(job.exitStatus),
      };
  const step = {
    label: canceled ? "Running step" : "Failed step",
    // Buildkite runs each command step as its own job.
    value: github ? (job.failedStep ?? missing) : (job.label ?? missing),
  };
  const result = (
    reason: string,
    cause: string,
    canceledBy: string | null,
  ) => ({
    reason,
    cause,
    status,
    signal: job.signal,
    step,
    canceledBy: canceled ? (canceledBy ?? missing) : null,
    logs: link ? { href: link, label: `Open job logs in ${provider}` } : null,
  });

  if (job.outcome === "passed") return result("Passed", "Passed", null);
  if (canceled) {
    const magicKites = job.canceledInMagicKites;
    if (magicKites) {
      const who = `GitHub user ${magicKites.githubUserId} in MagicKites`;
      return result(
        `Canceled from the MagicKites Jobs page${magicKites.replacedRunner ? ", which also replaced the runner" : ""}`,
        "MagicKites action",
        who,
      );
    }
    if (job.canceledBy)
      return result(
        `Canceled by ${job.canceledBy} in ${provider}`,
        "Canceled by a user",
        job.canceledBy,
      );
    if (job.signalReason === "agent_stop")
      return result(
        "Canceled when the runner's Buildkite agent stopped",
        "Runner",
        null,
      );
    return result(
      `Canceled in ${provider}`,
      github
        ? "Not reported by GitHub, which doesn't say why a job was canceled"
        : missing,
      null,
    );
  }
  if (job.outcome === "timed-out")
    return result("Ran past its time limit", "Time limit", null);
  if (job.memoryKills)
    return result(
      `Out of memory: MagicKites stopped ${count(job.memoryKills)} ${job.memoryKills === 1 ? "process" : "processes"} over the job's memory limit`,
      "Runner (memory limit)",
      null,
    );
  const agent = job.signalReason ? agentEndings[job.signalReason] : undefined;
  if (agent) return result(agent, "Runner", null);
  if (job.signalReason === "cancel")
    return result("Canceled while it was running", "Canceled", null);
  if (job.signal && !job.signalReason)
    return result(
      `Killed by ${job.signal} from outside the agent, such as by the operating system`,
      "Runner",
      null,
    );
  if (job.conclusion === "startup_failure")
    return result("The workflow failed to start", "Workflow setup", null);
  if (job.failedStep)
    return result(`Step “${job.failedStep}” failed`, "Job step", null);
  if (job.exitStatus !== null && job.exitStatus !== 0)
    return result(exitReason(job.exitStatus), "Job step", null);
  if (job.outcome === "soft-failed")
    return result("Failed, but the step allows failure", "Job step", null);
  return result(
    !recorded
      ? "Failed, with no details recorded for this job"
      : github
        ? "Failed outside any step GitHub reported"
        : `${provider === "the provider" ? "The provider" : provider} reported the job failed without details`,
    missing,
    null,
  );
}

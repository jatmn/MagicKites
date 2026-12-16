const minuteMs = 60_000;

interface MaintenancePolicy {
  readonly shutdownQuietMinutes: number;
  readonly runnerRefreshMinutes: number | null;
}

export type ScalingPolicy = MaintenancePolicy &
  (
    | {
        readonly mode: "queue";
        readonly busyTarget: number;
        readonly poolIdleMinutes: number;
      }
    | { readonly mode: "fixed"; readonly fixedCount: number }
    | {
        readonly mode: "activity";
        readonly idleMin: number;
        readonly busyTarget: number;
        readonly poolIdleMinutes: number;
      }
  );

export class PolicyFieldError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = "PolicyFieldError";
  }
}

function integer(
  input: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
): number {
  const value = input[field];
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new PolicyFieldError(
      field,
      `Enter a whole number between ${min} and ${max}.`,
    );
  }
  return value;
}

export function parseScalingPolicy(
  value: unknown,
  maximum: number,
): ScalingPolicy {
  const input =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  const largestDuration = Math.floor(Number.MAX_SAFE_INTEGER / minuteMs);
  const common: MaintenancePolicy = {
    shutdownQuietMinutes: integer(
      input,
      "shutdownQuietMinutes",
      0,
      largestDuration,
    ),
    runnerRefreshMinutes:
      input.runnerRefreshMinutes === null
        ? null
        : integer(input, "runnerRefreshMinutes", 1, largestDuration),
  };
  if (input.mode === "fixed") {
    for (const field of ["idleMin", "busyTarget", "poolIdleMinutes"] as const) {
      if (Object.hasOwn(input, field))
        throw new PolicyFieldError(field, "Available only in Activity mode.");
    }
    return {
      ...common,
      mode: "fixed",
      fixedCount: integer(input, "fixedCount", 1, maximum),
    };
  }
  if (input.mode === "queue") {
    if (Object.hasOwn(input, "idleMin"))
      throw new PolicyFieldError("idleMin", "Queue mode scales to zero.");
    return {
      ...common,
      mode: "queue",
      busyTarget: integer(input, "busyTarget", 1, maximum),
      poolIdleMinutes: integer(input, "poolIdleMinutes", 1, largestDuration),
    };
  }
  if (input.mode !== "activity")
    throw new PolicyFieldError("mode", "Choose Fixed, Activity or Queue mode.");
  const idleMin = integer(input, "idleMin", 1, maximum);
  return {
    ...common,
    mode: "activity",
    idleMin,
    busyTarget: integer(input, "busyTarget", idleMin, maximum),
    poolIdleMinutes: integer(input, "poolIdleMinutes", 1, largestDuration),
  };
}

/** Saved targets can exceed today's limits. The loop applies those limits after reading the policy. */
export function parseStoredScalingPolicy(json: string): ScalingPolicy {
  return parseScalingPolicy(JSON.parse(json), Number.MAX_SAFE_INTEGER);
}

export type PoolPolicyIssue =
  | "missing-scaling-policy"
  | "invalid-scaling-policy"
  | "missing-pool-ceiling"
  | "missing-fleet-ceiling";

export interface PoolPolicyNotice {
  at: number;
  issues: readonly PoolPolicyIssue[];
}

export function describePolicyIssues(
  issues: readonly PoolPolicyIssue[],
  where?: string,
): string {
  const words: Record<PoolPolicyIssue, string> = {
    "missing-scaling-policy": "no scaling policy is saved",
    "invalid-scaling-policy": "the saved scaling policy is invalid",
    "missing-pool-ceiling": "no maximum runners limit is set",
    "missing-fleet-ceiling": "no fleet maximum runners limit is set",
  };
  return `Automatic scaling${where ? ` for ${where}` : ""} is paused because ${issues.map((issue) => words[issue]).join(" and ")}.`;
}

/** IDs identify the running job on a matched pool registration. */
export interface PoolObservation {
  readonly observedAt: number;
  readonly complete: boolean;
  readonly activeJobIds: readonly string[];
  readonly hiddenActiveJob: boolean;
  readonly latestFinish: number | null;
  /** Completed job IDs with the reported latestFinish timestamp. */
  readonly latestFinishJobIds?: readonly string[];
}

export interface PoolActivity extends PoolObservation {
  readonly generation: number;
  readonly state: "active" | "idle" | "unknown";
  readonly idleSince: number | null;
}

export function observePool(
  previous: PoolActivity | null,
  sample: PoolObservation,
  freshnessMs: number,
): PoolActivity {
  if (previous && sample.observedAt < previous.observedAt) return previous;
  if (sample.latestFinish !== null && sample.latestFinish > sample.observedAt) {
    throw new RangeError("A job cannot finish after its observation.");
  }

  const activeJobIds = [...new Set(sample.activeJobIds)].sort();
  const active = activeJobIds.length > 0 || sample.hiddenActiveJob;
  const state = active ? "active" : sample.complete ? "idle" : "unknown";
  const gap =
    previous !== null && sample.observedAt - previous.observedAt > freshnessMs;
  const finish = sample.latestFinish;
  const newerFinish =
    finish !== null &&
    (previous?.latestFinish == null || finish > previous.latestFinish);
  const finishJobIds = sample.latestFinishJobIds ?? [];
  const previousFinishJobIds = previous?.latestFinishJobIds ?? [];
  const tiedCompletion =
    finish !== null &&
    finish === previous?.latestFinish &&
    finishJobIds.some((jobId) => !previousFinishJobIds.includes(jobId));
  const newJob =
    activeJobIds.some((jobId) => !previous?.activeJobIds.includes(jobId)) ||
    (sample.hiddenActiveJob && !previous?.hiddenActiveJob);
  const lostEvidence = previous?.complete === true && (gap || !sample.complete);

  if (
    previous?.observedAt === sample.observedAt &&
    !newerFinish &&
    !tiedCompletion &&
    previous.complete === sample.complete &&
    previous.hiddenActiveJob === sample.hiddenActiveJob &&
    previous.activeJobIds.length === activeJobIds.length &&
    activeJobIds.every((jobId, index) => jobId === previous.activeJobIds[index])
  ) {
    return previous;
  }

  let latestFinishJobIds = previous?.latestFinishJobIds;
  if (newerFinish) {
    latestFinishJobIds = [...new Set(finishJobIds)].sort();
  } else if (tiedCompletion) {
    latestFinishJobIds = [
      ...new Set([...previousFinishJobIds, ...finishJobIds]),
    ].sort();
  }

  let idleSince: number | null = null;
  if (state === "idle") {
    // A tied timestamp cannot establish when the newly discovered job finished.
    // After active work, the aggregate finish may belong to an earlier finisher.
    idleSince = sample.observedAt;
    if (
      !tiedCompletion &&
      !gap &&
      previous?.complete &&
      previous.state === "idle" &&
      previous.idleSince !== null
    ) {
      idleSince = newerFinish
        ? Math.max(previous.idleSince, finish)
        : previous.idleSince;
    }
  }
  const { latestFinishJobIds: _sampleLatestFinishJobIds, ...sampleBase } =
    sample;
  return {
    ...sampleBase,
    activeJobIds,
    latestFinish: newerFinish ? finish : (previous?.latestFinish ?? null),
    ...(latestFinishJobIds !== undefined ? { latestFinishJobIds } : {}),
    state,
    idleSince,
    generation:
      (previous?.generation ?? 0) +
      Number(newJob || newerFinish || tiedCompletion || lostEvidence),
  };
}

type Availability =
  | { readonly open: false }
  | {
      readonly open: true;
      readonly source: "schedule" | "override" | "always";
      readonly target: number | null;
    };

interface DemandInput {
  readonly policy: ScalingPolicy;
  readonly availability: Availability;
  readonly activity: PoolActivity | null;
  readonly now: number;
  readonly freshnessMs: number;
  readonly managedCount: number;
  readonly queue?: { at: number; jobs: number; idleSince: number };
  readonly opening: boolean;
  readonly shutdownHold: boolean;
}

export interface PoolDemand {
  readonly count: number;
  readonly reason:
    | "shutdown-hold"
    | "closed"
    | "manual"
    | "fixed"
    | "warm"
    | "busy"
    | "cooldown"
    | "unknown";
  readonly nextAt: number | null;
}

export function poolDemand(input: DemandInput): PoolDemand {
  const { availability, policy } = input;
  if (input.shutdownHold)
    return { count: 0, reason: "shutdown-hold", nextAt: null };
  if (!availability.open) return { count: 0, reason: "closed", nextAt: null };
  if (availability.source === "override" && availability.target !== null) {
    return { count: availability.target, reason: "manual", nextAt: null };
  }
  if (policy.mode === "fixed") {
    return {
      count: availability.target ?? policy.fixedCount,
      reason: "fixed",
      nextAt: null,
    };
  }

  const { activity, now } = input;
  const fresh =
    activity &&
    activity.observedAt <= now &&
    now - activity.observedAt <= input.freshnessMs;
  if (policy.mode === "queue") {
    const { queue, managedCount } = input;
    const hold = {
      count: managedCount,
      reason: "unknown",
      nextAt: null,
    } as const;
    if (!queue) return hold;
    if (queue.jobs > 0) {
      // Existing and starting runners already count toward the full queue demand.
      return {
        count: Math.max(managedCount, Math.min(policy.busyTarget, queue.jobs)),
        reason: "busy",
        nextAt: null,
      };
    }
    if (
      !fresh ||
      !activity.complete ||
      activity.state !== "idle" ||
      activity.idleSince === null
    )
      return hold;
    const nextAt =
      Math.max(queue.idleSince, activity.idleSince) +
      policy.poolIdleMinutes * minuteMs;
    // Repeated reads of one empty bucket cannot advance the idle timer.
    return activity.observedAt >= nextAt && queue.at >= nextAt
      ? { count: 0, reason: "warm", nextAt: null }
      : { count: managedCount, reason: "cooldown", nextAt };
  }
  const warm = policy.idleMin;
  if (fresh && activity.state === "active") {
    return {
      count: Math.max(policy.busyTarget, input.managedCount),
      reason: "busy",
      nextAt: null,
    };
  }
  if (input.opening) return { count: warm, reason: "warm", nextAt: null };
  const hold = Math.max(warm, input.managedCount);
  if (
    !fresh ||
    activity.state !== "idle" ||
    !activity.complete ||
    activity.idleSince == null
  ) {
    return { count: hold, reason: "unknown", nextAt: null };
  }

  const nextAt = activity.idleSince + policy.poolIdleMinutes * minuteMs;
  // A fresh sample can still end before the idle deadline.
  return activity.observedAt >= nextAt
    ? { count: warm, reason: "warm", nextAt: null }
    : { count: hold, reason: "cooldown", nextAt };
}

interface CapacityLimits {
  readonly perPoolAdmin: number;
  readonly perPoolOperating: number;
  /** Maximum for this pool after accounting for other pools and reservations. */
  readonly fleetRemainingForPool: number;
  /** Maximum for this pool after accounting for other apps and reservations. */
  readonly appQuotaRemainingForPool: number;
  readonly managedCount: number;
  /** Zero for a block hold or missing, stale or incomplete enforcing usage. */
  readonly allowedIncreaseByBudget: number | null;
}

export function clampCapacity(
  requested: number,
  limits: CapacityLimits,
): number {
  const budgetMaximum =
    limits.allowedIncreaseByBudget === null
      ? Infinity
      : limits.managedCount + limits.allowedIncreaseByBudget;
  return Math.max(
    0,
    Math.min(
      requested,
      limits.perPoolAdmin,
      limits.perPoolOperating,
      limits.fleetRemainingForPool,
      limits.appQuotaRemainingForPool,
      budgetMaximum,
    ),
  );
}

export function shutdownQuietDeadline(
  activity: PoolActivity | null,
  policy: ScalingPolicy,
  stopIntentAt: number,
  now: number,
  freshnessMs: number,
): number | null {
  if (
    activity?.state !== "idle" ||
    !activity.complete ||
    activity.idleSince == null ||
    activity.observedAt > now ||
    now - activity.observedAt > freshnessMs
  )
    return null;
  return (
    Math.max(activity.idleSince, stopIntentAt) +
    policy.shutdownQuietMinutes * minuteMs
  );
}

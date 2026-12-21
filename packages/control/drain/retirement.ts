const minute = 60_000;
const observationMaxAge = 30_000;
const dispatchWindow = 5_000;
const mutationTimeout = 10_000;
const verifyWindow = minute;
const pollInterval = 5_000;
const maxPauseMinutes = 10_080;

export type RetirementPlan = {
  operationId: string;
  runnerId: string;
  poolId: string;
  appId: string;
  appName: string;
  appNamePrefix: string;
  imageRepository: string;
  imageDigest: string;
  release: string;
  podId: string;
  agentId: string;
  queueId: string;
  activityScope: "pool" | "runner";
  activityGeneration: number;
  earliestAt: number;
  deadline: number;
  /**
   * A shutdown drain. It pauses the runner even while a job runs, so the
   * agent takes no new work, and waits for that job to finish under the pause
   * before deleting. An elective drain only takes an idle runner and gives up
   * when work arrives.
   */
  shutdown?: boolean;
};

type AppObservation =
  | {
      state: "present";
      appId: string;
      name: string;
      repository: string;
      digest: string;
      podIds: readonly string[];
      /** Bunny's own count of running instances, read with the pods; it can show one the pod list doesn't yet. */
      activeInstances?: number;
    }
  | { state: "absent" | "unknown"; appId: string };

type AgentPause =
  | { state: "unpaused" | "unknown" }
  | { state: "paused"; note: string | null; expiresAt: number | null };

type ConnectedAgent = {
  state: "connected";
  agentId: string;
  queueId: string;
  appTag: string;
  podTag: string;
  releaseTag: string;
  activity: "idle" | "assigned" | "running" | "cleaning-up" | "unknown";
  pause: AgentPause;
};

export type DrainObservation = {
  // Use the oldest timestamp of the independent reads forming this observation.
  observedAt: number;
  app: AppObservation;
  agent:
    | ConnectedAgent
    | {
        state: "disconnected" | "lost" | "stopped" | "unknown";
        agentId: string;
      };
  siblings?: DrainObservation["agent"][];
  membership: { complete: boolean; matchingAgentIds: readonly string[] };
  activity: {
    scope: RetirementPlan["activityScope"];
    scopeId: string;
    generation: number;
    state: "idle" | "active" | "unknown";
  };
};

export type FinalUsageReceipt = {
  appId: string;
  podId: string;
  agentId: string;
  activityGeneration: number;
  collectedAt: number;
  finalized: boolean;
};

export type DrainGates = {
  writesEnabled: boolean;
  registrationMappingVerified: boolean;
  perAgentPauseBarrierVerified: boolean;
  pauseNoteAndExpiryVerified: boolean;
  resumeVerified: boolean;
  scopedDeleteVerified: boolean;
  retireAuthorized: boolean;
  cleanupAuthorized: boolean;
  retainPauseForShutdown: boolean;
};

export type DrainInput = {
  now: number;
  gates: DrainGates;
  observation?: DrainObservation;
  usage?: FinalUsageReceipt;
};

type Issued = { proposedAt: number; readAfter: number; verifyBy: number };
type OwnedPause = {
  disposition: "acknowledged";
  confirmedAt: number;
  expiresAt: number;
};
type DeferralReason =
  | "capability-or-authority"
  | "deadline"
  | "activity-changed"
  | "pre-existing-pause"
  | "pause-changed"
  | "dispatch-skipped";

type Phase =
  | { kind: "inspect"; waitForIdle?: true }
  | {
      kind: "pause-readback";
      disposition: "requested";
      issued: Issued;
      timeoutMinutes: number;
    }
  | { kind: "drain"; pause: OwnedPause }
  | {
      kind: "release";
      pause: OwnedPause;
      reason: DeferralReason;
      verifyBy: number;
      observeAfter?: number;
    }
  | {
      kind: "resume-readback";
      issued: Issued;
      reason: DeferralReason;
      pause: OwnedPause;
      releaseVerifyBy?: number;
    }
  | { kind: "delete-readback"; issued: Issued; pause: OwnedPause }
  | { kind: "done" }
  | {
      kind: "deferred";
      reason: DeferralReason;
      pause: "none" | "pre-existing" | "released";
    }
  | {
      kind: "needs-attention";
      unresolved: "pause";
      disposition: "uncertain";
      issued: Issued;
      timeoutMinutes: number;
    }
  | {
      kind: "needs-attention";
      unresolved: "resume";
      issued: Issued;
      pause: OwnedPause;
      reason: DeferralReason;
    }
  | {
      kind: "needs-attention";
      unresolved: "delete";
      issued: Issued;
      pause: OwnedPause;
    }
  | {
      kind: "needs-attention";
      unresolved: "owned-pause";
      pause: OwnedPause;
      reason: DeferralReason;
      observeAfter?: number;
    };

type Sibling = Pick<RetirementPlan, "podId" | "agentId"> & {
  pause?: OwnedPause;
  /** Keep a blocked release's exact pause and readback barrier during sibling cleanup. */
  pendingRelease?: Extract<Phase, { kind: "release" }>;
};

export type RetirementState = {
  plan: RetirementPlan;
  phase: Phase;
  /** The other registrations bound to this app. Only one mutation may be in flight. */
  siblings?: Sibling[];
};

type Mutation =
  | {
      kind: "pause-agent";
      agentId: string;
      note: string;
      timeoutMinutes: number;
    }
  | {
      kind: "resume-agent";
      agentId: string;
      expectedNote: string;
      expectedExpiresAt: number;
    }
  | {
      kind: "delete-app";
      appId: string;
      agentId: string;
      expectedNote: string;
      expectedExpiresAt: number;
    };

export type RetirementDecision =
  | { kind: "transition"; state: RetirementState }
  | {
      kind: "wait";
      reason:
        | "quiet-period"
        | "observation"
        | "usage-readback"
        | "mutation-readback"
        | "job-running";
      nextAt: number;
    }
  | {
      kind: "collect-final-usage";
      appId: string;
      podId: string;
      agentId: string;
      activityGeneration: number;
      after: number;
    }
  | {
      kind: "mutate";
      state: RetirementState;
      command: Mutation;
      observedAt: number;
      sendBefore: number;
      timeoutMs: number;
    }
  | { kind: "settled"; state: RetirementState };

function validatePlan(plan: RetirementPlan) {
  const ids = [
    plan.operationId,
    plan.runnerId,
    plan.poolId,
    plan.appId,
    plan.appName,
    plan.appNamePrefix,
    plan.podId,
    plan.agentId,
    plan.queueId,
  ];
  if (
    ids.some(
      (id) =>
        typeof id !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id) ||
        /\s/.test(id),
    )
  ) {
    throw new RangeError("retirement identity contains an invalid identifier");
  }
  if (
    !plan.appName.startsWith(plan.appNamePrefix) ||
    !/^sha256:[0-9a-f]{64}$/.test(plan.imageDigest) ||
    plan.imageDigest.length !== 71 ||
    typeof plan.imageRepository !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9.-]*(?::[0-9]{1,5})?(?:\/[a-zA-Z0-9]+(?:[._-]+[a-zA-Z0-9]+)*)+$/.test(
      plan.imageRepository,
    ) ||
    /\s/.test(plan.imageRepository) ||
    typeof plan.release !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/.test(plan.release) ||
    /\s/.test(plan.release)
  ) {
    throw new RangeError("retirement app or release identity is invalid");
  }
  if (plan.shutdown !== undefined && typeof plan.shutdown !== "boolean")
    throw new RangeError("retirement shutdown flag is invalid");
  if (
    (plan.activityScope !== "pool" && plan.activityScope !== "runner") ||
    !Number.isSafeInteger(plan.activityGeneration) ||
    plan.activityGeneration < 0 ||
    !Number.isSafeInteger(plan.earliestAt) ||
    plan.earliestAt < 0 ||
    !Number.isSafeInteger(plan.deadline) ||
    plan.deadline <= plan.earliestAt ||
    plan.deadline - plan.earliestAt > (maxPauseMinutes - 2) * minute
  ) {
    throw new RangeError("retirement timing or activity generation is invalid");
  }
}

export function beginRetirement(
  plan: RetirementPlan,
  siblings: Pick<Sibling, "podId" | "agentId">[] = [],
): RetirementState {
  validatePlan(plan);
  const ids = new Set([plan.agentId]);
  for (const { agentId, podId } of siblings) {
    validatePlan({ ...plan, agentId, podId });
    if (ids.has(agentId)) throw new RangeError("duplicate retirement agent");
    ids.add(agentId);
  }
  return {
    plan: { ...plan },
    phase: { kind: "inspect" },
    ...(siblings.length
      ? { siblings: siblings.map(({ agentId, podId }) => ({ agentId, podId })) }
      : {}),
  };
}

// Move the per-agent state machine to the next sibling. Keep the entire bound
// roster, including exact expiries from earlier pause readbacks, across restarts.
function selectSibling(
  state: RetirementState,
  next: Sibling,
  phase: Phase,
  held: Pick<Sibling, "pause" | "pendingRelease"> = {},
): RetirementDecision {
  const { agentId, podId } = state.plan;
  return transition(
    {
      ...state,
      plan: { ...state.plan, agentId: next.agentId, podId: next.podId },
      siblings: [
        ...(state.siblings ?? []).filter((member) => member !== next),
        { agentId, podId, ...held },
      ],
    },
    phase,
  );
}

function transition(state: RetirementState, phase: Phase): RetirementDecision {
  return { kind: "transition", state: { ...state, phase } };
}

function wait(
  now: number,
  until: number,
  reason: Extract<RetirementDecision, { kind: "wait" }>["reason"],
): RetirementDecision {
  return { kind: "wait", nextAt: Math.min(now + pollInterval, until), reason };
}

function freshObservation(input: DrainInput): DrainObservation | undefined {
  const observation = input.observation;
  if (
    observation &&
    Number.isSafeInteger(observation.observedAt) &&
    observation.observedAt >= 0 &&
    observation.observedAt <= input.now &&
    input.now - observation.observedAt < observationMaxAge
  ) {
    return observation;
  }
}

function matchingRegistration(
  plan: RetirementPlan,
  observation?: DrainObservation,
): ConnectedAgent | undefined {
  if (!observation) return;
  const { app, agent, membership } = observation;
  if (
    app.state !== "present" ||
    app.appId !== plan.appId ||
    app.name !== plan.appName ||
    app.repository !== plan.imageRepository ||
    app.digest !== plan.imageDigest ||
    !Array.isArray(app.podIds) ||
    !app.podIds.includes(plan.podId) ||
    agent.state !== "connected" ||
    agent.agentId !== plan.agentId ||
    agent.queueId !== plan.queueId ||
    agent.appTag !== plan.appId ||
    agent.podTag !== plan.podId ||
    agent.releaseTag !== plan.release ||
    membership.complete !== true ||
    !Array.isArray(membership.matchingAgentIds) ||
    !membership.matchingAgentIds.includes(plan.agentId)
  ) {
    return;
  }
  return agent;
}

// Between the first and last pause, check all registration identities but
// only the current target's activity. The deletion barrier checks every pause.
export function intermediatePause(state: RetirementState): boolean {
  return (
    state.phase.kind === "inspect" &&
    Boolean(state.siblings?.some((member) => member.pause))
  );
}

/** The whole app must still be exclusively accounted for, including each replica. */
function exclusiveRegistration(
  state: RetirementState,
  observation: DrainObservation,
): ConnectedAgent[] | undefined {
  const { plan, siblings = [] } = state;
  const { app, membership } = observation;
  if (app.state !== "present") return;
  const pods = new Set([plan.podId, ...siblings.map(({ podId }) => podId)]);
  if (
    !Array.isArray(app.podIds) ||
    app.podIds.length !== pods.size ||
    (siblings.length && app.activeInstances !== pods.size) ||
    !Array.isArray(membership.matchingAgentIds) ||
    membership.matchingAgentIds.length !== siblings.length + 1
  )
    return;
  const agent = matchingRegistration(plan, observation);
  if (!agent) return;
  const agents = [agent];
  for (const { agentId, podId } of siblings) {
    const other = observation.siblings?.find(
      (sibling) => sibling.agentId === agentId,
    );
    if (!other) return;
    const match = matchingRegistration(
      { ...plan, agentId, podId },
      { ...observation, agent: other },
    );
    if (!match) return;
    agents.push(match);
  }
  return intermediatePause(state) ? [agent] : agents;
}

export function retirementRemoved(
  state: RetirementState,
  observation?: DrainObservation,
): boolean {
  if (
    !observation ||
    observation.app.state !== "absent" ||
    observation.app.appId !== state.plan.appId ||
    observation.membership.complete !== true ||
    !Array.isArray(observation.membership.matchingAgentIds) ||
    observation.membership.matchingAgentIds.length !== 0
  )
    return false;
  const agents = [observation.agent, ...(observation.siblings ?? [])];
  return [state.plan, ...(state.siblings ?? [])].every(({ agentId }) =>
    agents.some(
      (agent) =>
        agent.agentId === agentId &&
        (agent.state === "disconnected" ||
          agent.state === "lost" ||
          agent.state === "stopped"),
    ),
  );
}

function pauseNote(plan: RetirementPlan): string {
  return "buildkite-magic-containers/drain/" + plan.operationId;
}

function samePause(
  plan: RetirementPlan,
  pause: OwnedPause,
  observed: AgentPause,
  now: number,
): boolean {
  return (
    observed.state === "paused" &&
    observed.note === pauseNote(plan) &&
    Number.isSafeInteger(pause.confirmedAt) &&
    Number.isSafeInteger(pause.expiresAt) &&
    observed.expiresAt === pause.expiresAt &&
    pause.expiresAt > now
  );
}

function canAttributePause(gates: DrainGates): boolean {
  return (
    gates.registrationMappingVerified === true &&
    gates.pauseNoteAndExpiryVerified === true
  );
}

function canResume(gates: DrainGates): boolean {
  return (
    gates.writesEnabled === true &&
    canAttributePause(gates) &&
    gates.resumeVerified === true &&
    gates.cleanupAuthorized === true &&
    gates.retainPauseForShutdown === false
  );
}

function canRetire(gates: DrainGates): boolean {
  return (
    canResume(gates) &&
    gates.perAgentPauseBarrierVerified === true &&
    gates.scopedDeleteVerified === true &&
    gates.retireAuthorized === true
  );
}

function defer(
  state: RetirementState,
  input: DrainInput,
  reason: DeferralReason,
): RetirementDecision {
  if (state.phase.kind === "drain") {
    return transition(state, {
      kind: "release",
      pause: state.phase.pause,
      verifyBy: input.now + verifyWindow,
      reason,
    });
  }
  return transition(state, {
    kind: "deferred",
    reason,
    pause: reason === "pre-existing-pause" ? "pre-existing" : "none",
  });
}

function issuedFor(now: number, sendBefore: number): Issued {
  const readAfter = sendBefore + mutationTimeout;
  return { proposedAt: now, readAfter, verifyBy: readAfter + verifyWindow };
}

function proposal(
  state: RetirementState,
  phase: Phase,
  command: Mutation,
  observation: DrainObservation,
  sendBefore: number,
): RetirementDecision {
  return {
    kind: "mutate",
    state: { ...state, phase },
    command,
    observedAt: observation.observedAt,
    sendBefore,
    timeoutMs: mutationTimeout,
  };
}

function exactUsage(
  plan: RetirementPlan,
  pause: OwnedPause,
  now: number,
  usage?: FinalUsageReceipt,
): usage is FinalUsageReceipt {
  return (
    usage?.finalized === true &&
    usage.appId === plan.appId &&
    usage.podId === plan.podId &&
    usage.agentId === plan.agentId &&
    usage.activityGeneration === plan.activityGeneration &&
    Number.isSafeInteger(usage.collectedAt) &&
    usage.collectedAt > pause.confirmedAt &&
    usage.collectedAt <= now &&
    now - usage.collectedAt < observationMaxAge
  );
}

// Call only while committing a fenced update of this exact persisted proposal,
// after proving it was never sent and preventing any later send of it.
export function recordUnsentDispatch(
  state: RetirementState,
  now: number,
): RetirementState {
  const { phase } = state;
  const pendingResume =
    phase.kind === "resume-readback" ||
    (phase.kind === "needs-attention" && phase.unresolved === "resume");
  if (
    phase.kind !== "pause-readback" &&
    phase.kind !== "delete-readback" &&
    !pendingResume
  ) {
    throw new RangeError("expected the current dispatch readback phase");
  }
  if (!Number.isSafeInteger(now) || now < phase.issued.proposedAt) {
    throw new RangeError("invalid dispatch skip time");
  }
  if (phase.kind === "pause-readback") {
    return {
      ...state,
      phase: { kind: "deferred", reason: "dispatch-skipped", pause: "none" },
    };
  }
  if (phase.kind === "delete-readback") {
    return {
      ...state,
      phase: {
        kind: "release",
        pause: phase.pause,
        reason: "dispatch-skipped",
        verifyBy: now + verifyWindow,
      },
    };
  }
  // Older resume records omitted the release deadline. Escalate on a proven
  // skip if the original cleanup window cannot be recovered.
  const verifyBy =
    (phase.kind === "resume-readback" ? phase.releaseVerifyBy : undefined) ??
    phase.issued.proposedAt;
  const cleanup = {
    pause: phase.pause,
    reason: phase.reason,
    observeAfter: now,
  };
  if (now >= verifyBy) {
    return {
      ...state,
      phase: { kind: "needs-attention", unresolved: "owned-pause", ...cleanup },
    };
  }
  return { ...state, phase: { kind: "release", verifyBy, ...cleanup } };
}

function afterCommand(
  state: RetirementState,
  phase: Extract<
    Phase,
    { kind: "pause-readback" | "resume-readback" | "delete-readback" }
  >,
  input: DrainInput,
  observation?: DrainObservation,
): RetirementDecision {
  const evidence =
    observation && observation.observedAt > phase.issued.readAfter
      ? observation
      : undefined;
  const { plan } = state;
  if (phase.kind === "delete-readback" && retirementRemoved(state, evidence)) {
    return transition(state, { kind: "done" });
  }

  const agent = matchingRegistration(plan, evidence);
  if (
    phase.kind === "pause-readback" &&
    evidence &&
    agent?.pause.state === "paused" &&
    canAttributePause(input.gates) &&
    agent.pause.note === pauseNote(plan)
  ) {
    const expiry = agent.pause.expiresAt;
    const duration = phase.timeoutMinutes * minute;
    if (
      expiry !== null &&
      Number.isSafeInteger(expiry) &&
      expiry > input.now &&
      expiry >= phase.issued.proposedAt + duration - observationMaxAge &&
      expiry <= phase.issued.verifyBy + duration
    ) {
      const pause: OwnedPause = {
        disposition: "acknowledged",
        confirmedAt: evidence.observedAt,
        expiresAt: expiry,
      };
      const next = state.siblings?.find((member) => !member.pause);
      if (next)
        return selectSibling(state, next, { kind: "inspect" }, { pause });
      return transition(state, { kind: "drain", pause });
    }
  }

  // A sibling acquired an operator pause while our pause was in flight.
  // Keep it intact and release the others that we have already confirmed.
  if (
    state.siblings &&
    phase.kind === "pause-readback" &&
    canAttributePause(input.gates) &&
    agent?.pause.state === "paused" &&
    agent.pause.note !== null &&
    agent.pause.note !== pauseNote(plan)
  )
    return defer(state, input, "pre-existing-pause");
  if (phase.kind === "resume-readback" && canAttributePause(input.gates)) {
    if (
      retirementRemoved(state, evidence) ||
      agent?.pause.state === "unpaused"
    ) {
      return transition(state, {
        kind: "deferred",
        reason: phase.reason,
        pause: "released",
      });
    }
  }

  const commandDeadline = phase.issued.verifyBy;
  const alertDeadline =
    state.phase.kind !== "needs-attention" && phase.kind === "resume-readback"
      ? Math.min(commandDeadline, phase.releaseVerifyBy ?? commandDeadline)
      : commandDeadline;
  if (input.now < alertDeadline) {
    if (input.now <= phase.issued.readAfter) {
      // Evidence at or before readAfter is ignored; wake at the first eligible timestamp.
      return {
        kind: "wait",
        reason: "mutation-readback",
        nextAt: Math.min(alertDeadline, phase.issued.readAfter + 1),
      };
    }
    return wait(input.now, alertDeadline, "mutation-readback");
  }
  if (state.phase.kind === "needs-attention") {
    return {
      kind: "wait",
      reason: "mutation-readback",
      nextAt: input.now + verifyWindow,
    };
  }
  if (phase.kind === "pause-readback") {
    return transition(state, {
      kind: "needs-attention",
      unresolved: "pause",
      disposition: "uncertain",
      issued: phase.issued,
      timeoutMinutes: phase.timeoutMinutes,
    });
  }
  if (phase.kind === "resume-readback") {
    return transition(state, {
      kind: "needs-attention",
      unresolved: "resume",
      issued: phase.issued,
      pause: phase.pause,
      reason: phase.reason,
    });
  }
  return transition(state, {
    kind: "needs-attention",
    unresolved: "delete",
    issued: phase.issued,
    pause: phase.pause,
  });
}

function nextRelease(
  state: RetirementState,
  reason: DeferralReason,
  now: number,
  pendingRelease?: Extract<Phase, { kind: "release" }>,
): RetirementDecision | undefined {
  const next = state.siblings?.find((member) => member.pause);
  if (!next?.pause) return;
  return selectSibling(
    state,
    next,
    {
      kind: "release",
      reason,
      pause: next.pause,
      verifyBy: now + verifyWindow,
    },
    pendingRelease ? { pendingRelease } : {},
  );
}

function releasePause(
  state: RetirementState,
  phase: Extract<Phase, { kind: "release" }>,
  input: DrainInput,
  observation?: DrainObservation,
): RetirementDecision {
  const { plan } = state;
  const evidence =
    observation &&
    observation.observedAt >= phase.pause.confirmedAt &&
    (phase.observeAfter === undefined ||
      observation.observedAt > phase.observeAfter)
      ? observation
      : undefined;
  const agent = matchingRegistration(plan, evidence);
  if (retirementRemoved(state, evidence))
    return transition(state, {
      kind: "deferred",
      reason: phase.reason,
      pause: "released",
    });

  const canAttribute = canAttributePause(input.gates);
  if (canAttribute && agent?.pause.state === "unpaused") {
    return transition(state, {
      kind: "deferred",
      reason: phase.reason,
      pause: "released",
    });
  }
  if (
    canAttribute &&
    agent?.pause.state === "paused" &&
    agent.pause.note !== null &&
    (agent.pause.note !== pauseNote(plan) ||
      (state.siblings &&
        agent.pause.expiresAt !== null &&
        Number.isSafeInteger(agent.pause.expiresAt) &&
        agent.pause.expiresAt !== phase.pause.expiresAt))
  ) {
    return transition(state, {
      kind: "deferred",
      reason: phase.reason,
      pause: "pre-existing",
    });
  }
  if (state.phase.kind === "release" && input.now >= phase.verifyBy) {
    const next = nextRelease(state, phase.reason, input.now, phase);
    if (next) return next;
    return transition(state, {
      kind: "needs-attention",
      unresolved: "owned-pause",
      pause: phase.pause,
      reason: phase.reason,
      ...(phase.observeAfter !== undefined
        ? { observeAfter: phase.observeAfter }
        : {}),
    });
  }
  const knownActivity =
    agent &&
    (agent.activity === "idle" ||
      agent.activity === "assigned" ||
      agent.activity === "running" ||
      agent.activity === "cleaning-up");
  if (
    evidence &&
    agent &&
    knownActivity &&
    canResume(input.gates) &&
    samePause(plan, phase.pause, agent.pause, input.now)
  ) {
    const sendBefore = Math.min(
      input.now + dispatchWindow,
      evidence.observedAt + observationMaxAge,
      phase.pause.expiresAt - mutationTimeout,
    );
    if (sendBefore > input.now) {
      return proposal(
        state,
        {
          kind: "resume-readback",
          reason: phase.reason,
          issued: issuedFor(input.now, sendBefore),
          pause: phase.pause,
          releaseVerifyBy: phase.verifyBy,
        },
        {
          kind: "resume-agent",
          agentId: plan.agentId,
          expectedNote: pauseNote(plan),
          expectedExpiresAt: phase.pause.expiresAt,
        },
        evidence,
        sendBefore,
      );
    }
  }
  if (state.phase.kind === "needs-attention") {
    return {
      kind: "wait",
      reason: "observation",
      nextAt: input.now + verifyWindow,
    };
  }
  // Visit untried siblings once before returning to a blocked target. A
  // pending command is never rotated away until its readback has settled.
  return (
    nextRelease(state, phase.reason, input.now, phase) ??
    wait(input.now, phase.verifyBy, "observation")
  );
}

export function advanceRetirement(
  state: RetirementState,
  input: DrainInput,
): RetirementDecision {
  const { plan, phase } = state;
  const { now } = input;
  validatePlan(plan);
  if (!Number.isSafeInteger(now) || now < 0)
    throw new RangeError("invalid current time");

  const observation = freshObservation(input);
  switch (phase.kind) {
    case "deferred": {
      const next = nextRelease(state, phase.reason, now);
      if (next) return next;
      const blocked = state.siblings?.find((member) => member.pendingRelease);
      // Only untried pauses can block a release. Once they are exhausted,
      // give each saved target one full verification window of its own.
      return blocked?.pendingRelease
        ? selectSibling(state, blocked, {
            ...blocked.pendingRelease,
            verifyBy: now + verifyWindow,
          })
        : { kind: "settled", state };
    }
    case "done":
      return { kind: "settled", state };
    case "needs-attention":
      switch (phase.unresolved) {
        case "owned-pause":
          return releasePause(
            state,
            { ...phase, kind: "release", verifyBy: now },
            input,
            observation,
          );
        case "pause":
          return afterCommand(
            state,
            { ...phase, kind: "pause-readback", disposition: "requested" },
            input,
            observation,
          );
        case "resume":
          return afterCommand(
            state,
            { ...phase, kind: "resume-readback" },
            input,
            observation,
          );
        case "delete":
          return afterCommand(
            state,
            { ...phase, kind: "delete-readback" },
            input,
            observation,
          );
      }
    case "pause-readback":
    case "resume-readback":
    case "delete-readback":
      return afterCommand(state, phase, input, observation);
    case "release":
      return releasePause(state, phase, input, observation);
  }

  const retirementEvidence =
    phase.kind === "drain" &&
    observation &&
    observation.observedAt < phase.pause.confirmedAt
      ? undefined
      : observation;
  if (retirementRemoved(state, retirementEvidence))
    return transition(state, { kind: "done" });
  if (!canRetire(input.gates))
    return defer(state, input, "capability-or-authority");
  if (now >= plan.deadline) return defer(state, input, "deadline");

  const agents =
    retirementEvidence && exclusiveRegistration(state, retirementEvidence);
  const agent = agents?.[0];
  if (!agent || !agents || !retirementEvidence)
    return wait(now, plan.deadline, "observation");
  for (const [index, other] of agents.slice(1).entries()) {
    const sibling = state.siblings?.[index];
    if (!sibling || other.pause.state === "unknown")
      return wait(now, plan.deadline, "observation");
    if (sibling.pause) {
      if (
        !samePause(plan, sibling.pause, other.pause, now) ||
        sibling.pause.expiresAt < now + dispatchWindow + mutationTimeout
      )
        return defer(state, input, "pause-changed");
    } else if (other.pause.state === "paused") {
      return defer(state, input, "pre-existing-pause");
    }
  }
  const activity = retirementEvidence.activity;
  const activityId =
    plan.activityScope === "pool" ? plan.poolId : plan.runnerId;
  if (
    activity.scope !== plan.activityScope ||
    activity.scopeId !== activityId ||
    activity.state === "unknown" ||
    agents.some((member) => member.activity === "unknown")
  ) {
    return wait(now, plan.deadline, "observation");
  }
  const busy =
    activity.state !== "idle" ||
    agents.some((member) => member.activity !== "idle");
  if (phase.kind === "inspect" && phase.waitForIdle) {
    // A named packed retirement may already have a running successor.
    // Allow the original job to finish before binding the idle generation.
    if (busy) return wait(now, plan.deadline, "job-running");
    if (activity.generation > plan.activityGeneration)
      return transition(
        {
          ...state,
          plan: { ...plan, activityGeneration: activity.generation },
        },
        phase,
      );
  }
  if (plan.shutdown === true) {
    // A shutdown drain keeps its pause while a job runs: no new job starts, and the running one finishes.
    // The wait holds only while that pause is still the one it set; a lost or changed pause goes through
    // the usual cleanup, since the agent could take another job when this one ends.
    if (busy && phase.kind === "drain") {
      if (!samePause(plan, phase.pause, agent.pause, now))
        return defer(state, input, "pause-changed");
      return wait(now, plan.deadline, "job-running");
    }
  } else if (activity.generation !== plan.activityGeneration || busy) {
    return defer(state, input, "activity-changed");
  }
  if (now < plan.earliestAt) return wait(now, plan.earliestAt, "quiet-period");

  const sendBefore = Math.min(
    now + dispatchWindow,
    retirementEvidence.observedAt + observationMaxAge,
    plan.deadline - mutationTimeout,
  );
  if (sendBefore <= now) return defer(state, input, "deadline");
  const issued = issuedFor(now, sendBefore);
  if (phase.kind === "inspect") {
    if (agent.pause.state === "paused")
      return defer(state, input, "pre-existing-pause");
    if (agent.pause.state !== "unpaused")
      return wait(now, plan.deadline, "observation");
    const timeoutMinutes = Math.ceil(
      (plan.deadline - now + minute + mutationTimeout) / minute,
    );
    return proposal(
      state,
      {
        kind: "pause-readback",
        issued,
        disposition: "requested",
        timeoutMinutes,
      },
      {
        kind: "pause-agent",
        agentId: plan.agentId,
        note: pauseNote(plan),
        timeoutMinutes,
      },
      retirementEvidence,
      sendBefore,
    );
  }

  if (!samePause(plan, phase.pause, agent.pause, now))
    return defer(state, input, "pause-changed");
  if (phase.pause.expiresAt < sendBefore + mutationTimeout)
    return defer(state, input, "pause-changed");
  if (!exactUsage(plan, phase.pause, now, input.usage)) {
    return {
      kind: "collect-final-usage",
      appId: plan.appId,
      podId: plan.podId,
      agentId: plan.agentId,
      activityGeneration: plan.activityGeneration,
      after: phase.pause.confirmedAt,
    };
  }
  if (retirementEvidence.observedAt <= input.usage.collectedAt)
    return wait(now, plan.deadline, "usage-readback");

  const sendWithUsageBefore = Math.min(
    sendBefore,
    input.usage.collectedAt + observationMaxAge,
  );
  return proposal(
    state,
    {
      kind: "delete-readback",
      issued: issuedFor(now, sendWithUsageBefore),
      pause: phase.pause,
    },
    {
      kind: "delete-app",
      appId: plan.appId,
      agentId: plan.agentId,
      expectedNote: pauseNote(plan),
      expectedExpiresAt: phase.pause.expiresAt,
    },
    retirementEvidence,
    sendWithUsageBefore,
  );
}

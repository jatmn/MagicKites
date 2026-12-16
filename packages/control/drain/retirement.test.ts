import { expect, test } from "bun:test";
import {
  advanceRetirement,
  beginRetirement,
  recordUnsentDispatch,
  type DrainGates,
  type DrainInput,
  type DrainObservation,
  type FinalUsageReceipt,
  type RetirementDecision,
  type RetirementPlan,
  type RetirementState,
} from "./retirement";

const start = Date.parse("2026-11-28T18:30:00Z");
const plan: RetirementPlan = {
  operationId: "op-1",
  runnerId: "runner-1",
  poolId: "pool-1",
  appId: "101",
  appName: "ci-runner-1",
  appNamePrefix: "ci-runner-",
  imageRepository: "registry.example.test/team/runner",
  imageDigest: "sha256:" + "1".repeat(64),
  release: "0.1.0",
  podId: "pod-1",
  agentId: "agent-1",
  queueId: "queue-1",
  activityScope: "pool",
  activityGeneration: 1,
  earliestAt: start,
  deadline: start + 180_000,
};

const verified: DrainGates = {
  writesEnabled: true,
  registrationMappingVerified: true,
  perAgentPauseBarrierVerified: true,
  pauseNoteAndExpiryVerified: true,
  resumeVerified: true,
  scopedDeleteVerified: true,
  retireAuthorized: true,
  cleanupAuthorized: true,
  retainPauseForShutdown: false,
};

type ConnectedAgent = Extract<
  DrainObservation["agent"],
  { state: "connected" }
>;
type PresentApp = Extract<DrainObservation["app"], { state: "present" }>;

function evidence(
  now: number,
  overrides: {
    agent?: Partial<ConnectedAgent>;
    app?: Partial<PresentApp>;
    scope?: Partial<DrainObservation["activity"]>;
    membership?: DrainObservation["membership"];
  } = {},
): DrainObservation {
  return {
    observedAt: now,
    app: {
      state: "present",
      appId: plan.appId,
      name: plan.appName,
      repository: plan.imageRepository,
      digest: plan.imageDigest,
      podIds: [plan.podId],
      ...overrides.app,
    },
    agent: {
      state: "connected",
      agentId: plan.agentId,
      queueId: plan.queueId,
      appTag: plan.appId,
      podTag: plan.podId,
      releaseTag: plan.release,
      activity: "idle",
      pause: { state: "unpaused" },
      ...overrides.agent,
    },
    membership: overrides.membership ?? {
      complete: true,
      matchingAgentIds: [plan.agentId],
    },
    activity: {
      scope: "pool",
      scopeId: plan.poolId,
      generation: plan.activityGeneration,
      state: "idle",
      ...overrides.scope,
    },
  };
}

function step(
  state: RetirementState,
  observation: DrainObservation,
  input: Partial<DrainInput> = {},
) {
  return advanceRetirement(state, {
    now: observation.observedAt,
    gates: verified,
    observation,
    ...input,
  });
}

function transition(decision: RetirementDecision): RetirementState {
  expect(decision.kind).toBe("transition");
  if (decision.kind !== "transition") throw new Error("expected a transition");
  return decision.state;
}

function mutation(
  decision: RetirementDecision,
  expected: "pause-agent" | "delete-app" | "resume-agent",
) {
  expect(decision.kind).toBe("mutate");
  if (decision.kind !== "mutate")
    throw new Error("expected a mutation proposal");
  expect(decision.command.kind).toBe(expected);
  return decision;
}

function proposePause() {
  const decision = mutation(
    step(beginRetirement(plan), evidence(start)),
    "pause-agent",
  );
  if (decision.command.kind !== "pause-agent")
    throw new Error("expected a pause proposal");
  const pause = {
    state: "paused",
    note: decision.command.note,
    expiresAt: start + decision.command.timeoutMinutes * 60_000,
  } satisfies ConnectedAgent["pause"];
  return { decision, pause };
}

function paused() {
  const { decision, pause } = proposePause();
  const confirmedAt = start + 20_000;
  const observation = evidence(confirmedAt, { agent: { pause } });
  const state = transition(step(decision.state, observation));
  expect(state.phase.kind).toBe("drain");
  return { state, pause, observation };
}

function finalUsage(
  overrides: Partial<FinalUsageReceipt> = {},
): FinalUsageReceipt {
  return {
    appId: plan.appId,
    podId: plan.podId,
    agentId: plan.agentId,
    activityGeneration: 1,
    collectedAt: start + 25_000,
    finalized: true,
    ...overrides,
  };
}

function removedAt(now: number): DrainObservation {
  return {
    ...evidence(now),
    app: { state: "absent", appId: plan.appId },
    agent: { state: "disconnected", agentId: plan.agentId },
    membership: { complete: true, matchingAgentIds: [] },
  };
}

test("requires all retirement capabilities and current authority before proposing a pause", () => {
  const state = beginRetirement(plan);
  for (const gate of Object.keys(verified) as Array<keyof DrainGates>) {
    const decision = step(state, evidence(start), {
      gates: { ...verified, [gate]: !verified[gate] },
    });
    expect(transition(decision).phase).toMatchObject({
      kind: "deferred",
      reason: "capability-or-authority",
    });
  }

  // A raw environment value is not a verification result.
  const rawFlag = {
    ...verified,
    writesEnabled: "off",
  } as unknown as DrainGates;
  expect(
    transition(step(state, evidence(start), { gates: rawFlag })).phase,
  ).toMatchObject({ kind: "deferred", reason: "capability-or-authority" });

  const quiet = beginRetirement({ ...plan, earliestAt: start + 30_000 });
  expect(step(quiet, evidence(start))).toMatchObject({
    kind: "wait",
    reason: "quiet-period",
  });
  expect(
    mutation(step(quiet, evidence(start + 30_000)), "pause-agent").command,
  ).toMatchObject({ agentId: plan.agentId });
});

test("targets only the recorded app, pod and immutable registration", () => {
  for (const field of [
    "operationId",
    "runnerId",
    "poolId",
    "appId",
    "podId",
    "agentId",
    "queueId",
  ] as const) {
    expect(() => beginRetirement({ ...plan, [field]: "../other?x" })).toThrow(
      "invalid identifier",
    );
  }
  expect(() => beginRetirement({ ...plan, appId: "101\n" })).toThrow(
    "invalid identifier",
  );
  expect(() => beginRetirement({ ...plan, appName: "other-app" })).toThrow(
    "app or release identity",
  );

  const state = beginRetirement(plan);
  for (const observations of [
    { app: { appId: "other-app" } },
    { app: { name: "ci-runner-2" } },
    { app: { repository: "unrelated.example.test/team/runner" } },
    { app: { digest: "sha256:" + "2".repeat(64) } },
    { app: { podIds: [plan.podId, "pod-2"] } },
    { agent: { agentId: "other-agent" } },
    { agent: { queueId: "other-queue" } },
    { agent: { podTag: "new-pod" } },
    { agent: { appTag: "other-app" } },
    { agent: { releaseTag: "0.0.9" } },
    {
      membership: {
        complete: true,
        matchingAgentIds: [plan.agentId, "new-agent"],
      },
    },
    { membership: { complete: false, matchingAgentIds: [plan.agentId] } },
    { scope: { scopeId: "other-pool" } },
  ]) {
    expect(step(state, evidence(start, observations))).toMatchObject({
      kind: "wait",
      reason: "observation",
    });
  }
  expect(step(state, evidence(start - 30_000), { now: start })).toMatchObject({
    kind: "wait",
    reason: "observation",
  });
});

test("preserves a pause established before inspect and a different pause found during release", () => {
  const externalPause = {
    state: "paused",
    note: "operator maintenance",
    expiresAt: start + 360_000,
  } as const;
  const inspect = step(
    beginRetirement(plan),
    evidence(start, { agent: { pause: externalPause } }),
  );
  expect(transition(inspect).phase).toEqual({
    kind: "deferred",
    reason: "pre-existing-pause",
    pause: "pre-existing",
  });

  const { state } = paused();
  const release = transition(
    step(state, evidence(start + 30_000, { agent: { pause: externalPause } })),
  );
  expect(release.phase.kind).toBe("release");
  expect(
    transition(
      step(
        release,
        evidence(start + 40_000, { agent: { pause: externalPause } }),
      ),
    ).phase,
  ).toMatchObject({ kind: "deferred", pause: "pre-existing" });
});

test("cancels the old retirement when work arrives during pause acquisition", () => {
  const { decision, pause } = proposePause();
  const assigned = evidence(start + 20_000, {
    agent: { pause, activity: "assigned" },
    scope: { generation: 2, state: "active" },
  });
  const acknowledged = transition(step(decision.state, assigned));
  const release = transition(step(acknowledged, assigned));
  expect(release.phase).toMatchObject({
    kind: "release",
    reason: "activity-changed",
  });
  const unknown = evidence(start + 21_000, {
    agent: { pause, activity: "unknown" },
  });
  expect(step(release, unknown)).toMatchObject({
    kind: "wait",
    reason: "observation",
  });

  const resume = mutation(step(release, assigned), "resume-agent");
  expect(resume.command).toMatchObject({
    agentId: plan.agentId,
    expectedNote: pause.note,
    expectedExpiresAt: pause.expiresAt,
  });
  expect(step(resume.state, evidence(start + 34_000))).toMatchObject({
    kind: "wait",
    reason: "mutation-readback",
  });
  expect(
    transition(step(resume.state, evidence(start + 50_000))).phase,
  ).toEqual({
    kind: "deferred",
    reason: "activity-changed",
    pause: "released",
  });
});

test("keeps busy cleanup and a completion discovered between polls ahead of a due delete", () => {
  const { state, pause } = paused();
  for (const observations of [
    { agent: { pause, activity: "cleaning-up" as const } },
    { agent: { pause }, scope: { generation: 2 } },
  ]) {
    expect(
      transition(
        step(state, evidence(start + 30_000, observations), {
          usage: finalUsage(),
        }),
      ).phase,
    ).toMatchObject({ kind: "release", reason: "activity-changed" });
  }
});

test("releases the original registration after the app gains another pod and agent", () => {
  const { state, pause } = paused();
  const expanded = {
    app: { podIds: [plan.podId, "pod-2"] },
    membership: { complete: true, matchingAgentIds: [plan.agentId, "agent-2"] },
  };
  const observed = evidence(start + 30_000, { ...expanded, agent: { pause } });
  expect(step(state, observed, { usage: finalUsage() })).toMatchObject({
    kind: "wait",
    reason: "observation",
  });

  const running = evidence(plan.deadline, {
    ...expanded,
    agent: { pause, activity: "running" },
  });
  const release = transition(step(state, running));
  expect(
    step(release, running, {
      gates: { ...verified, retainPauseForShutdown: true },
    }),
  ).toMatchObject({ kind: "wait", reason: "observation" });
  expect(
    step(release, {
      ...running,
      agent: { ...running.agent, agentId: "agent-2" },
    }),
  ).toMatchObject({ kind: "wait", reason: "observation" });
  expect(
    step(release, {
      ...running,
      membership: { complete: true, matchingAgentIds: ["agent-2"] },
    }),
  ).toMatchObject({ kind: "wait", reason: "observation" });
  const resume = mutation(step(release, running), "resume-agent");
  expect(resume.command).toMatchObject({
    agentId: plan.agentId,
    expectedNote: pause.note,
    expectedExpiresAt: pause.expiresAt,
  });

  const unpaused = evidence(plan.deadline + 20_000, expanded);
  for (const pending of [release, resume.state]) {
    expect(transition(step(pending, unpaused)).phase).toEqual({
      kind: "deferred",
      reason: "deadline",
      pause: "released",
    });
  }

  expect(
    transition(step(proposePause().decision.state, observed)).phase,
  ).toMatchObject({ kind: "drain" });
});

test("collects final usage for the exact runner and requires newer evidence before deleting", () => {
  const { state, pause, observation } = paused();
  const settled = evidence(start + 30_000, { agent: { pause } });
  for (const usage of [
    undefined,
    finalUsage({ podId: "other" }),
    finalUsage({ finalized: false }),
    finalUsage({ collectedAt: start + 10_000 }),
    finalUsage({ activityGeneration: 2 }),
  ]) {
    expect(step(state, settled, usage === undefined ? {} : { usage })).toEqual({
      kind: "collect-final-usage",
      appId: plan.appId,
      podId: plan.podId,
      agentId: plan.agentId,
      activityGeneration: 1,
      after: observation.observedAt,
    });
  }
  expect(
    step(state, settled, {
      usage: finalUsage({ collectedAt: settled.observedAt }),
    }),
  ).toMatchObject({ kind: "wait", reason: "usage-readback" });

  const olderReceipt = step(
    state,
    evidence(start + 70_000, { agent: { pause } }),
    { usage: finalUsage() },
  );
  expect(olderReceipt).toMatchObject({ kind: "collect-final-usage" });

  const deletion = mutation(
    step(state, settled, { usage: finalUsage() }),
    "delete-app",
  );
  expect(deletion.command).toMatchObject({
    appId: plan.appId,
    agentId: plan.agentId,
    expectedNote: pause.note,
  });
  expect(deletion.sendBefore).toBeGreaterThan(settled.observedAt);
  expect(deletion.state.phase.kind).toBe("delete-readback");
});

test("reads back a lost delete response after restart and blocks replay until both providers agree", () => {
  const { state, pause } = paused();
  const deletion = mutation(
    step(state, evidence(start + 30_000, { agent: { pause } }), {
      usage: finalUsage(),
    }),
    "delete-app",
  );
  const restored = JSON.parse(
    JSON.stringify(deletion.state),
  ) as RetirementState;
  expect(step(restored, removedAt(start + 34_000))).toMatchObject({
    kind: "wait",
    reason: "mutation-readback",
  });
  expect(
    step(restored, evidence(start + 50_000, { agent: { pause } })),
  ).toMatchObject({ kind: "wait", reason: "mutation-readback" });

  const disconnected = removedAt(start + 55_000);
  const wrongApp = {
    ...disconnected,
    app: { state: "absent", appId: "unrelated" },
  } as const;
  const agentStillConnected = {
    ...disconnected,
    agent: evidence(start + 55_000).agent,
  };
  expect(step(restored, wrongApp)).toMatchObject({
    kind: "wait",
    reason: "mutation-readback",
  });
  expect(step(restored, agentStillConnected)).toMatchObject({
    kind: "wait",
    reason: "mutation-readback",
  });
  const done = transition(step(restored, disconnected));
  expect(done.phase.kind).toBe("done");
  expect(step(done, disconnected)).toMatchObject({ kind: "settled" });
});

test("recovers persisted unsent commands without inferring a skip from provider readback", () => {
  const { decision: pauseRequest } = proposePause();
  const skippedPause = recordUnsentDispatch(
    pauseRequest.state,
    pauseRequest.sendBefore,
  );
  expect(skippedPause.phase).toEqual({
    kind: "deferred",
    reason: "dispatch-skipped",
    pause: "none",
  });
  expect(step(skippedPause, evidence(pauseRequest.sendBefore))).toMatchObject({
    kind: "settled",
  });

  const { state, pause } = paused();
  const deletion = mutation(
    step(state, evidence(start + 30_000, { agent: { pause } }), {
      usage: finalUsage(),
    }),
    "delete-app",
  );
  const skippedDelete = recordUnsentDispatch(
    deletion.state,
    deletion.sendBefore,
  );
  const restored = JSON.parse(JSON.stringify(skippedDelete)) as RetirementState;
  const running = evidence(start + 40_000, {
    agent: { pause, activity: "running" },
    scope: { generation: 2, state: "active" },
  });
  expect(step(deletion.state, running)).toMatchObject({
    kind: "wait",
    reason: "mutation-readback",
  });
  const resume = mutation(step(restored, running), "resume-agent");
  expect(resume.command).toMatchObject({
    agentId: plan.agentId,
    expectedNote: pause.note,
    expectedExpiresAt: pause.expiresAt,
  });

  const skippedResume = recordUnsentDispatch(resume.state, resume.sendBefore);
  const unpaused = evidence(pause.expiresAt + 1);
  const deferred = transition(step(skippedResume, unpaused));
  expect(deferred.phase).toEqual({
    kind: "deferred",
    reason: "dispatch-skipped",
    pause: "released",
  });
  expect(step(deferred, unpaused)).toMatchObject({ kind: "settled" });

  const uncertain = transition(step(deletion.state, unpaused));
  expect(uncertain.phase).toMatchObject({
    kind: "needs-attention",
    unresolved: "delete",
  });
  expect(() => recordUnsentDispatch(uncertain, unpaused.observedAt)).toThrow(
    "current dispatch readback phase",
  );
});

test("keeps uncertain pause and delete effects fenced instead of retrying or resuming", () => {
  const { decision, pause } = proposePause();
  const noOwnership = evidence(start + 20_000, {
    agent: { pause: { state: "paused", note: null, expiresAt: null } },
  });
  expect(step(decision.state, noOwnership)).toMatchObject({
    kind: "wait",
    reason: "mutation-readback",
  });
  const uncertainPause = transition(
    step(decision.state, evidence(start + 80_000)),
  );
  expect(uncertainPause.phase).toMatchObject({
    kind: "needs-attention",
    unresolved: "pause",
    disposition: "uncertain",
  });

  const { state } = paused();
  const deletion = mutation(
    step(state, evidence(start + 30_000, { agent: { pause } }), {
      usage: finalUsage(),
    }),
    "delete-app",
  );
  const uncertainDelete = transition(
    step(deletion.state, evidence(start + 110_000, { agent: { pause } })),
  );
  expect(uncertainDelete.phase).toMatchObject({
    kind: "needs-attention",
    unresolved: "delete",
  });
  expect(step(uncertainDelete, evidence(start + 120_000))).toMatchObject({
    kind: "wait",
    reason: "mutation-readback",
  });
  const late = removedAt(start + 240_000);
  const offline = {
    ...late,
    agent: { state: "lost", agentId: plan.agentId },
  } as const;
  expect(transition(step(uncertainDelete, offline)).phase).toEqual({
    kind: "done",
  });
});

test("keeps skipped resumes within the original cleanup window and requires fresh evidence", () => {
  const { state, pause } = paused();
  const first = evidence(plan.deadline, { agent: { pause } });
  let release = transition(step(state, first));
  const verifyBy = plan.deadline + 60_000;

  for (const offset of [0, 15_000, 35_000]) {
    const observed = evidence(plan.deadline + offset, { agent: { pause } });
    const resume = mutation(step(release, observed), "resume-agent");
    release = JSON.parse(
      JSON.stringify(recordUnsentDispatch(resume.state, resume.sendBefore)),
    ) as RetirementState;
    expect(step(release, observed, { now: resume.sendBefore })).toMatchObject({
      kind: "wait",
      reason: "observation",
    });
    expect(release.phase).toMatchObject({ kind: "release", verifyBy });
  }

  const last = evidence(verifyBy - 2_000, { agent: { pause } });
  const attentionAtDeadline = transition(
    step(release, evidence(verifyBy, { agent: { pause } })),
  );
  expect(attentionAtDeadline.phase).toMatchObject({
    kind: "needs-attention",
    unresolved: "owned-pause",
  });

  const pending = mutation(step(release, last), "resume-agent");
  expect(step(pending.state, last)).toMatchObject({
    kind: "wait",
    reason: "mutation-readback",
    nextAt: verifyBy,
  });
  const readAfter = pending.sendBefore + pending.timeoutMs;
  const uncertain = transition(step(pending.state, evidence(verifyBy)));
  expect(uncertain.phase).toMatchObject({
    kind: "needs-attention",
    unresolved: "resume",
    pause: { expiresAt: pause.expiresAt },
    issued: { readAfter },
  });
  expect(
    step(uncertain, evidence(readAfter, { agent: { pause } })),
  ).toMatchObject({ kind: "wait", reason: "mutation-readback" });
  expect(transition(step(uncertain, evidence(readAfter + 1))).phase).toEqual({
    kind: "deferred",
    reason: "deadline",
    pause: "released",
  });

  const skipped = recordUnsentDispatch(
    pending.state,
    Math.max(verifyBy, pending.sendBefore),
  );
  expect(skipped.phase).toMatchObject({
    kind: "needs-attention",
    unresolved: "owned-pause",
    pause: { expiresAt: pause.expiresAt },
  });
  expect(recordUnsentDispatch(uncertain, pending.sendBefore)).toEqual(skipped);
  expect(step(skipped, last, { now: pending.sendBefore })).toMatchObject({
    kind: "wait",
    reason: "observation",
  });

  const fresh = evidence(verifyBy + 10_000, { agent: { pause } });
  const recovery = mutation(step(skipped, fresh), "resume-agent");
  const skippedRecovery = recordUnsentDispatch(
    recovery.state,
    recovery.sendBefore,
  );
  expect(skippedRecovery.phase).toMatchObject({
    kind: "needs-attention",
    unresolved: "owned-pause",
  });
  expect(
    transition(step(skippedRecovery, evidence(verifyBy + 20_000))).phase,
  ).toEqual({ kind: "deferred", reason: "deadline", pause: "released" });
});

test("defers a deadline, releases only verified ownership, and protects a shutdown's pause", () => {
  const { state, pause, observation } = paused();
  const expired = evidence(plan.deadline, { agent: { pause } });
  const release = transition(step(state, expired));
  expect(release.phase).toMatchObject({ kind: "release", reason: "deadline" });

  const hold = { ...verified, retainPauseForShutdown: true };
  expect(step(release, expired, { gates: hold })).toMatchObject({
    kind: "wait",
    reason: "observation",
  });
  expect(
    step(release, expired, { gates: { ...verified, resumeVerified: false } }),
  ).toMatchObject({ kind: "wait", reason: "observation" });
  const retained = transition(
    step(release, evidence(plan.deadline + 60_000, { agent: { pause } }), {
      gates: hold,
    }),
  );
  expect(retained.phase).toMatchObject({
    kind: "needs-attention",
    unresolved: "owned-pause",
  });
  const later = evidence(plan.deadline + 70_000, {
    agent: { pause, activity: "running" },
  });
  expect(step(retained, later, { gates: hold })).toMatchObject({
    kind: "wait",
    reason: "observation",
  });
  expect(mutation(step(retained, later), "resume-agent").command).toMatchObject(
    { expectedNote: pause.note },
  );

  const old = evidence(observation.observedAt - 1);
  expect(step(release, old, { now: plan.deadline })).toMatchObject({
    kind: "wait",
    reason: "observation",
  });
  const resume = mutation(step(release, expired), "resume-agent");
  expect(resume.command).toMatchObject({
    expectedNote: pause.note,
    expectedExpiresAt: pause.expiresAt,
  });
  expect(
    transition(step(resume.state, evidence(plan.deadline + 20_000))).phase,
  ).toEqual({ kind: "deferred", reason: "deadline", pause: "released" });
});

test("a shutdown drain pauses a busy runner, keeps the pause while its job runs, then deletes it", () => {
  const shutdown = { ...plan, shutdown: true };
  const busy = {
    agent: { activity: "running" as const },
    scope: { state: "active" as const, generation: 2 },
  };
  // Busy at the start: an elective drain gives up, a shutdown drain pauses anyway.
  expect(step(beginRetirement(plan), evidence(start, busy))).toMatchObject({
    kind: "transition",
    state: { phase: { kind: "deferred" } },
  });
  const proposal = mutation(
    step(beginRetirement(shutdown), evidence(start, busy)),
    "pause-agent",
  );
  if (proposal.command.kind !== "pause-agent")
    throw new Error("expected a pause proposal");
  const pause = {
    state: "paused",
    note: proposal.command.note,
    expiresAt: start + proposal.command.timeoutMinutes * 60_000,
  } satisfies ConnectedAgent["pause"];
  const drained = transition(
    step(
      proposal.state,
      evidence(start + 20_000, { ...busy, agent: { ...busy.agent, pause } }),
    ),
  );
  expect(drained.phase.kind).toBe("drain");
  // The job is still running: wait under the pause rather than releasing it.
  expect(
    step(
      drained,
      evidence(start + 30_000, { ...busy, agent: { ...busy.agent, pause } }),
    ),
  ).toMatchObject({ kind: "wait", reason: "job-running" });
  // Someone resumed the agent while its job runs: the barrier is gone, so the drain doesn't keep waiting on it.
  expect(
    step(
      drained,
      evidence(start + 30_000, {
        ...busy,
        agent: { ...busy.agent, pause: { state: "unpaused" } },
      }),
    ),
  ).toMatchObject({
    kind: "transition",
    state: { phase: { kind: "release", reason: "pause-changed" } },
  });
  // The job finished: collect final usage, then delete.
  const idle = evidence(start + 40_000, {
    agent: { pause },
    scope: { generation: 3 },
  });
  expect(step(drained, idle)).toMatchObject({ kind: "collect-final-usage" });
  const usage = finalUsage({
    collectedAt: start + 41_000,
    activityGeneration: 1,
  });
  mutation(
    step(
      drained,
      evidence(start + 42_000, { agent: { pause }, scope: { generation: 3 } }),
      { usage },
    ),
    "delete-app",
  );
});

test("mutation readback wakes directly at readAfter + 1 instead of polling before evidence is eligible", () => {
  const { decision, pause } = proposePause();
  const readAfter = decision.sendBefore + decision.timeoutMs;
  // Early readback before readAfter jumps straight to readAfter + 1.
  expect(
    step(decision.state, evidence(start + 2_000, { agent: { pause } })),
  ).toEqual({
    kind: "wait",
    reason: "mutation-readback",
    nextAt: readAfter + 1,
  });
  // Exactly at readAfter also wakes 1ms later instead of sleeping a full poll interval.
  expect(
    step(decision.state, evidence(readAfter, { agent: { pause } })),
  ).toEqual({
    kind: "wait",
    reason: "mutation-readback",
    nextAt: readAfter + 1,
  });
  // At readAfter + 1, the pause observation is accepted immediately.
  expect(
    transition(
      step(decision.state, evidence(readAfter + 1, { agent: { pause } })),
    ).phase,
  ).toMatchObject({ kind: "drain", pause: { confirmedAt: readAfter + 1 } });
  // Past readAfter without confirmation, normal 5-second polling resumes.
  expect(step(decision.state, evidence(readAfter + 1))).toEqual({
    kind: "wait",
    reason: "mutation-readback",
    nextAt: readAfter + 5_001,
  });
});

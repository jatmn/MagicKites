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

const phaseOf = (decision: RetirementDecision) => transition(decision).phase;

const expectWait = (decision: RetirementDecision, reason: string) =>
  expect(decision).toMatchObject({ kind: "wait", reason });

type Deferred = Extract<RetirementState["phase"], { kind: "deferred" }>;
const deferred = (
  reason: Deferred["reason"],
  pause: Deferred["pause"],
): Deferred => ({ kind: "deferred", reason, pause });
const attention = (unresolved: string) => ({
  kind: "needs-attention",
  unresolved,
});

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

/** Propose the pause that starts a drain, and the readback that confirms it. */
function proposePause(proposed = plan, observation = evidence(start)) {
  const decision = mutation(
    step(beginRetirement(proposed), observation),
    "pause-agent",
  );
  if (decision.command.kind !== "pause-agent")
    throw new Error("expected a pause proposal");
  const pause = {
    state: "paused",
    note: decision.command.note,
    expiresAt: start + decision.command.timeoutMinutes * 60_000,
  } satisfies ConnectedAgent["pause"];
  return { decision, pause, ownPause: { agent: { pause } } };
}

function paused() {
  const { decision, pause, ownPause } = proposePause();
  const observation = evidence(start + 20_000, ownPause);
  const state = transition(step(decision.state, observation));
  expect(state.phase.kind).toBe("drain");
  return { state, pause, ownPause, observation };
}

/** A resume may target only the pause this drain placed. */
function expectResume(
  decision: RetirementDecision,
  pause: { note: string; expiresAt: number },
) {
  const resume = mutation(decision, "resume-agent");
  expect(resume.command).toMatchObject({
    agentId: plan.agentId,
    expectedNote: pause.note,
    expectedExpiresAt: pause.expiresAt,
  });
  return resume;
}

/** Drain to the delete proposal at 30 seconds, with usage collected. */
function proposeDelete() {
  const drain = paused();
  const deletion = mutation(
    step(drain.state, evidence(start + 30_000, drain.ownPause), {
      usage: finalUsage(),
    }),
    "delete-app",
  );
  return { ...drain, deletion };
}

/** The proposed command never left, so its dispatch is recorded as skipped. */
const skipDispatch = (proposal: ReturnType<typeof mutation>) =>
  recordUnsentDispatch(proposal.state, proposal.sendBefore);

/** The state after a restart. */
const restart = (state: RetirementState): RetirementState =>
  JSON.parse(JSON.stringify(state));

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
    expect(phaseOf(decision)).toMatchObject({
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
    phaseOf(step(state, evidence(start), { gates: rawFlag })),
  ).toMatchObject({ kind: "deferred", reason: "capability-or-authority" });

  const quiet = beginRetirement({ ...plan, earliestAt: start + 30_000 });
  expectWait(step(quiet, evidence(start)), "quiet-period");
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
    expectWait(step(state, evidence(start, observations)), "observation");
  }
  expectWait(
    step(state, evidence(start - 30_000), { now: start }),
    "observation",
  );
});

test("preserves a pause established before inspect and a different pause found during release", () => {
  const external = {
    agent: {
      pause: {
        state: "paused",
        note: "operator maintenance",
        expiresAt: start + 360_000,
      },
    },
  } as const;
  const inspect = step(beginRetirement(plan), evidence(start, external));
  expect(phaseOf(inspect)).toEqual(
    deferred("pre-existing-pause", "pre-existing"),
  );

  const { state } = paused();
  const release = transition(step(state, evidence(start + 30_000, external)));
  expect(release.phase.kind).toBe("release");
  expect(
    phaseOf(step(release, evidence(start + 40_000, external))),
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
  expectWait(step(release, unknown), "observation");

  const resume = expectResume(step(release, assigned), pause);
  expectWait(step(resume.state, evidence(start + 34_000)), "mutation-readback");
  expect(phaseOf(step(resume.state, evidence(start + 50_000)))).toEqual(
    deferred("activity-changed", "released"),
  );
});

test("keeps busy cleanup and a completion discovered between polls ahead of a due delete", () => {
  const { state, pause } = paused();
  for (const observations of [
    { agent: { pause, activity: "cleaning-up" as const } },
    { agent: { pause }, scope: { generation: 2 } },
  ]) {
    expect(
      phaseOf(
        step(state, evidence(start + 30_000, observations), {
          usage: finalUsage(),
        }),
      ),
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
  expectWait(step(state, observed, { usage: finalUsage() }), "observation");

  const running = evidence(plan.deadline, {
    ...expanded,
    agent: { pause, activity: "running" },
  });
  const release = transition(step(state, running));
  expectWait(
    step(release, running, {
      gates: { ...verified, retainPauseForShutdown: true },
    }),
    "observation",
  );
  for (const replaced of [
    { agent: { ...running.agent, agentId: "agent-2" } },
    { membership: { complete: true, matchingAgentIds: ["agent-2"] } },
  ])
    expectWait(step(release, { ...running, ...replaced }), "observation");
  const resume = expectResume(step(release, running), pause);

  const unpaused = evidence(plan.deadline + 20_000, expanded);
  for (const pending of [release, resume.state]) {
    expect(phaseOf(step(pending, unpaused))).toEqual(
      deferred("deadline", "released"),
    );
  }

  expect(phaseOf(step(proposePause().decision.state, observed))).toMatchObject({
    kind: "drain",
  });
});

test("collects final usage for the exact runner and requires newer evidence before deleting", () => {
  const { state, pause, ownPause, observation } = paused();
  const settled = evidence(start + 30_000, ownPause);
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
  expectWait(
    step(state, settled, {
      usage: finalUsage({ collectedAt: settled.observedAt }),
    }),
    "usage-readback",
  );

  const olderReceipt = step(state, evidence(start + 70_000, ownPause), {
    usage: finalUsage(),
  });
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
  const { deletion, ownPause } = proposeDelete();
  const restored = restart(deletion.state);
  expectWait(step(restored, removedAt(start + 34_000)), "mutation-readback");
  expectWait(
    step(restored, evidence(start + 50_000, ownPause)),
    "mutation-readback",
  );

  const disconnected = removedAt(start + 55_000);
  const wrongApp = {
    ...disconnected,
    app: { state: "absent", appId: "unrelated" },
  } as const;
  const agentStillConnected = {
    ...disconnected,
    agent: evidence(start + 55_000).agent,
  };
  expectWait(step(restored, wrongApp), "mutation-readback");
  expectWait(step(restored, agentStillConnected), "mutation-readback");
  const done = transition(step(restored, disconnected));
  expect(done.phase.kind).toBe("done");
  expect(step(done, disconnected)).toMatchObject({ kind: "settled" });
});

test("recovers persisted unsent commands without inferring a skip from provider readback", () => {
  const { decision: pauseRequest } = proposePause();
  const skippedPause = skipDispatch(pauseRequest);
  expect(skippedPause.phase).toEqual(deferred("dispatch-skipped", "none"));
  expect(step(skippedPause, evidence(pauseRequest.sendBefore))).toMatchObject({
    kind: "settled",
  });

  const { deletion, pause } = proposeDelete();
  const restored = restart(skipDispatch(deletion));
  const running = evidence(start + 40_000, {
    agent: { pause, activity: "running" },
    scope: { generation: 2, state: "active" },
  });
  expectWait(step(deletion.state, running), "mutation-readback");
  const resume = expectResume(step(restored, running), pause);

  const skippedResume = skipDispatch(resume);
  const unpaused = evidence(pause.expiresAt + 1);
  const settled = transition(step(skippedResume, unpaused));
  expect(settled.phase).toEqual(deferred("dispatch-skipped", "released"));
  expect(step(settled, unpaused)).toMatchObject({ kind: "settled" });

  const uncertain = transition(step(deletion.state, unpaused));
  expect(uncertain.phase).toMatchObject(attention("delete"));
  expect(() => recordUnsentDispatch(uncertain, unpaused.observedAt)).toThrow(
    "current dispatch readback phase",
  );
});

test("keeps uncertain pause and delete effects fenced instead of retrying or resuming", () => {
  const { decision } = proposePause();
  const noOwnership = evidence(start + 20_000, {
    agent: { pause: { state: "paused", note: null, expiresAt: null } },
  });
  expectWait(step(decision.state, noOwnership), "mutation-readback");
  const uncertainPause = transition(
    step(decision.state, evidence(start + 80_000)),
  );
  expect(uncertainPause.phase).toMatchObject({
    ...attention("pause"),
    disposition: "uncertain",
  });

  const { deletion, ownPause } = proposeDelete();
  const uncertainDelete = transition(
    step(deletion.state, evidence(start + 110_000, ownPause)),
  );
  expect(uncertainDelete.phase).toMatchObject(attention("delete"));
  expectWait(
    step(uncertainDelete, evidence(start + 120_000)),
    "mutation-readback",
  );
  const late = removedAt(start + 240_000);
  const offline = {
    ...late,
    agent: { state: "lost", agentId: plan.agentId },
  } as const;
  expect(phaseOf(step(uncertainDelete, offline))).toEqual({
    kind: "done",
  });
});

test("keeps skipped resumes within the original cleanup window and requires fresh evidence", () => {
  const { state, pause, ownPause } = paused();
  const first = evidence(plan.deadline, ownPause);
  let release = transition(step(state, first));
  const verifyBy = plan.deadline + 60_000;

  for (const offset of [0, 15_000, 35_000]) {
    const observed = evidence(plan.deadline + offset, ownPause);
    const resume = mutation(step(release, observed), "resume-agent");
    release = restart(skipDispatch(resume));
    expectWait(
      step(release, observed, { now: resume.sendBefore }),
      "observation",
    );
    expect(release.phase).toMatchObject({ kind: "release", verifyBy });
  }

  const last = evidence(verifyBy - 2_000, ownPause);
  const attentionAtDeadline = transition(
    step(release, evidence(verifyBy, ownPause)),
  );
  expect(attentionAtDeadline.phase).toMatchObject(attention("owned-pause"));

  const pending = mutation(step(release, last), "resume-agent");
  expect(step(pending.state, last)).toMatchObject({
    kind: "wait",
    reason: "mutation-readback",
    nextAt: verifyBy,
  });
  const readAfter = pending.sendBefore + pending.timeoutMs;
  const uncertain = transition(step(pending.state, evidence(verifyBy)));
  expect(uncertain.phase).toMatchObject({
    ...attention("resume"),
    pause: { expiresAt: pause.expiresAt },
    issued: { readAfter },
  });
  expectWait(
    step(uncertain, evidence(readAfter, ownPause)),
    "mutation-readback",
  );
  expect(phaseOf(step(uncertain, evidence(readAfter + 1)))).toEqual(
    deferred("deadline", "released"),
  );

  const skipped = recordUnsentDispatch(
    pending.state,
    Math.max(verifyBy, pending.sendBefore),
  );
  expect(skipped.phase).toMatchObject({
    ...attention("owned-pause"),
    pause: { expiresAt: pause.expiresAt },
  });
  expect(recordUnsentDispatch(uncertain, pending.sendBefore)).toEqual(skipped);
  expectWait(step(skipped, last, { now: pending.sendBefore }), "observation");

  const fresh = evidence(verifyBy + 10_000, ownPause);
  const recovery = mutation(step(skipped, fresh), "resume-agent");
  const skippedRecovery = skipDispatch(recovery);
  expect(skippedRecovery.phase).toMatchObject(attention("owned-pause"));
  expect(phaseOf(step(skippedRecovery, evidence(verifyBy + 20_000)))).toEqual(
    deferred("deadline", "released"),
  );
});

test("defers a deadline, releases only verified ownership, and protects a shutdown's pause", () => {
  const { state, pause, ownPause, observation } = paused();
  const expired = evidence(plan.deadline, ownPause);
  const release = transition(step(state, expired));
  expect(release.phase).toMatchObject({ kind: "release", reason: "deadline" });

  const hold = { ...verified, retainPauseForShutdown: true };
  expectWait(step(release, expired, { gates: hold }), "observation");
  expectWait(
    step(release, expired, { gates: { ...verified, resumeVerified: false } }),
    "observation",
  );
  const retained = transition(
    step(release, evidence(plan.deadline + 60_000, ownPause), {
      gates: hold,
    }),
  );
  expect(retained.phase).toMatchObject(attention("owned-pause"));
  const later = evidence(plan.deadline + 70_000, {
    agent: { pause, activity: "running" },
  });
  expectWait(step(retained, later, { gates: hold }), "observation");
  expect(mutation(step(retained, later), "resume-agent").command).toMatchObject(
    { expectedNote: pause.note },
  );

  const old = evidence(observation.observedAt - 1);
  expectWait(step(release, old, { now: plan.deadline }), "observation");
  const resume = expectResume(step(release, expired), pause);
  expect(phaseOf(step(resume.state, evidence(plan.deadline + 20_000)))).toEqual(
    deferred("deadline", "released"),
  );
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
  const { decision, pause } = proposePause(shutdown, evidence(start, busy));
  const busyAt = (seconds: number, pauseNow: ConnectedAgent["pause"] = pause) =>
    evidence(start + seconds * 1_000, {
      ...busy,
      agent: { ...busy.agent, pause: pauseNow },
    });
  const drained = transition(step(decision.state, busyAt(20)));
  expect(drained.phase.kind).toBe("drain");
  // The job is still running: wait under the pause rather than releasing it.
  expectWait(step(drained, busyAt(30)), "job-running");
  // Someone resumed the agent while its job runs: the barrier is gone, so the drain doesn't keep waiting on it.
  expect(step(drained, busyAt(30, { state: "unpaused" }))).toMatchObject({
    kind: "transition",
    state: { phase: { kind: "release", reason: "pause-changed" } },
  });
  // The job finished: collect final usage, then delete.
  const idle = { agent: { pause }, scope: { generation: 3 } };
  expect(step(drained, evidence(start + 40_000, idle))).toMatchObject({
    kind: "collect-final-usage",
  });
  const usage = finalUsage({
    collectedAt: start + 41_000,
    activityGeneration: 1,
  });
  mutation(
    step(drained, evidence(start + 42_000, idle), { usage }),
    "delete-app",
  );
});

test("mutation readback wakes directly at readAfter + 1 instead of polling before evidence is eligible", () => {
  const { decision, ownPause } = proposePause();
  const readAfter = decision.sendBefore + decision.timeoutMs;
  // Early readback before readAfter jumps straight to readAfter + 1. Exactly at readAfter also
  // wakes 1ms later instead of sleeping a full poll interval.
  for (const at of [start + 2_000, readAfter])
    expect(step(decision.state, evidence(at, ownPause))).toEqual({
      kind: "wait",
      reason: "mutation-readback",
      nextAt: readAfter + 1,
    });
  // At readAfter + 1, the pause observation is accepted immediately.
  expect(
    phaseOf(step(decision.state, evidence(readAfter + 1, ownPause))),
  ).toMatchObject({ kind: "drain", pause: { confirmedAt: readAfter + 1 } });
  // Past readAfter without confirmation, normal 5-second polling resumes.
  expect(step(decision.state, evidence(readAfter + 1))).toEqual({
    kind: "wait",
    reason: "mutation-readback",
    nextAt: readAfter + 5_001,
  });
});

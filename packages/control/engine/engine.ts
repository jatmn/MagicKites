import { GuardFailedError, type BatchRunner } from "../store/batch.ts";
import type { LeaseIdentity } from "../store/contracts.ts";
import {
  commitOperationStep,
  latchApplicationQuota,
  leaseStillHeld,
  loadEngineState,
  occupyingStates,
  rescheduleOperation,
  type EngineOperation,
  type EngineRunner,
  type EngineState,
  type OperationPhase,
  type OperationStep,
} from "../store/operations.ts";
import type { BuildkiteReadClient, BuildkiteRegistration, BuildkiteWriteClient } from "../../providers/buildkite.ts";
import type { BunnyClient, BunnyWriteClient } from "../../providers/bunny.ts";
import { ProviderError, ProviderWriteError } from "../../providers/http.ts";
import { freeSlot, runnerName } from "./names.ts";

const second = 1_000;
const minute = 60 * second;
/** How long an uncertain create may stay unconfirmed before the app is presumed never made. */
const createReadbackMs = 2 * minute;
/** Time after a send before reading back its effect. */
const readbackDelayMs = 15 * second;
const registrationTimeoutMs = 15 * minute;
const pollMs = 10 * second;
const pauseReadbackMs = minute;
/**
 * A recorded intent is sent only this soon after it was committed. A new
 * lease holder can't free an intent's slot or give up on its effect for much
 * longer than this, so a manager that stalled past it must not send.
 */
const dispatchWindowMs = 5 * second;
/** Interval between readbacks of a finished operation's unresolved effect. */
const reconcileMs = minute;
/** After this long, a pause or resume that never showed up is taken as not applied. */
const agentEffectWindowMs = 15 * minute;

export interface EngineDependencies {
  store: BatchRunner;
  /** The current lease. Steps commit only under it. */
  lease(): LeaseIdentity | null;
  bunny: Pick<BunnyClient, "listApps">;
  bunnyWrite: Pick<BunnyWriteClient, "createRunnerApp">;
  buildkite: Pick<BuildkiteReadClient, "listAgents" | "getAgentStatus">;
  buildkiteWrite: Pick<BuildkiteWriteClient, "pauseAgent" | "resumeAgent">;
  /** Decrypt a pool's agent token for a runner's environment. */
  openAgentToken(poolId: string, sealed: Uint8Array): Promise<string>;
  /** BK_BUNNY_WRITES. While off, operations finish before any new mutation; readbacks continue. */
  writesEnabled: boolean;
  /** Whether the operation's initiator still holds the grant to start it, checked before each new mutation. */
  authorized(operation: EngineOperation): boolean;
  terminationGracePeriodSeconds: number;
  now(): number;
  newId(): string;
}

type ScaleProgress =
  | { step?: undefined }
  | { step: "create"; runnerId: string; sentAt: number }
  | { step: "verify"; runnerId: string; since: number };

type AgentProgress =
  | { step?: undefined }
  | { step: "sent"; agentId: string; sentAt: number };

/** The next time `advance` should run for the operation, or null once it is finished. */
export type AdvanceResult = { nextAt: number | null; outcome: string };

function errorKind(error: unknown): string {
  return error instanceof ProviderError ? error.kind : "unexpected";
}

function uncertainWrite(error: unknown): boolean {
  return error instanceof ProviderWriteError && error.details.uncertain;
}

/**
 * Advance one operation by at most one provider mutation. Every step is
 * committed under the lease fence and the operation's generation, and the
 * intent to send is committed before the request goes out, so a restart or a
 * new lease holder reads back an uncertain effect instead of repeating it.
 */
export async function advance(deps: EngineDependencies, operationId: string): Promise<AdvanceResult> {
  const lease = deps.lease();
  const now = deps.now();
  if (!lease) return { nextAt: now + pollMs, outcome: "no-lease" };
  const state = await loadEngineState(deps.store, operationId);
  if (!state) return { nextAt: null, outcome: "finished" };
  if (state.operation.finishedAt !== null && !state.operation.uncertain) return { nextAt: null, outcome: "finished" };

  const step = new Stepper(deps, lease, state, now);
  try {
    // A finished operation with an unresolved effect keeps its fence and is read back until it resolves.
    if (state.operation.finishedAt !== null) return await reconcile(step);
    switch (state.operation.kind) {
      case "scale":
        return await scale(step);
      case "pause-agent":
      case "resume-agent":
        return await agentPause(step);
      default:
        return await step.finish("needs_attention", "unsupported-operation");
    }
  } catch (error) {
    // Another holder took the lease or advanced this operation first.
    if (error instanceof GuardFailedError) return { nextAt: now + second, outcome: `guard-${error.guard}` };
    // Push an unexpected failure back so the operation doesn't stay due on every pass.
    await step.later(now + minute, "error").catch(() => {});
    throw error;
  }
}

class Stepper {
  generation: number;
  phase: OperationPhase;

  constructor(
    readonly deps: EngineDependencies,
    readonly lease: LeaseIdentity,
    readonly state: EngineState,
    readonly now: number,
  ) {
    this.generation = state.operation.generation;
    this.phase = state.operation.phase;
  }

  get operation() {
    return this.state.operation;
  }

  async commit(change: Omit<OperationStep, "operationId" | "expectedGeneration" | "fromPhase" | "now">): Promise<void> {
    await commitOperationStep(this.deps.store, this.lease, {
      ...change,
      operationId: this.operation.id,
      expectedGeneration: this.generation,
      fromPhase: this.phase,
      now: this.now,
    });
    this.generation++;
    this.phase = change.phase;
  }

  /**
   * Whether an intent committed at `intentAt` may still be sent: this
   * manager still holds the lease, and the dispatch window hasn't passed.
   */
  async dispatchable(intentAt: number): Promise<"send" | "late" | "lease-lost"> {
    if (!await leaseStillHeld(this.deps.store, this.lease)) return "lease-lost";
    return this.deps.now() - intentAt < dispatchWindowMs ? "send" : "late";
  }

  /** Wait without changing anything, and persist when the next step is due. */
  async later(nextAt: number, outcome: string): Promise<AdvanceResult> {
    await rescheduleOperation(this.deps.store, this.lease, this.operation.id, this.generation, nextAt);
    return { nextAt, outcome };
  }

  /** Record a runner's app, unless another runner already holds that app ID. */
  async adopt(runner: EngineRunner, appId: string, change: Omit<OperationStep, "operationId" | "expectedGeneration" | "fromPhase" | "now" | "updateRunner">): Promise<boolean> {
    try {
      await this.commit({ ...change, updateRunner: { runnerId: runner.runnerId, state: "starting", appId } });
      return true;
    } catch (error) {
      if (error instanceof GuardFailedError && error.guard === "app-unclaimed") return false;
      throw error;
    }
  }

  async wait(phase: OperationPhase, progress: unknown, nextAt: number, outcome: string, uncertain = false): Promise<AdvanceResult> {
    await this.commit({ phase, progress, nextAt, uncertain, outcome });
    return { nextAt, outcome };
  }

  async finish(
    phase: "done" | "deferred" | "needs_attention",
    errorCode: string | null,
    extra: Partial<Pick<OperationStep, "updateRunner" | "uncertain">> = {},
  ): Promise<AdvanceResult> {
    // An unresolved effect keeps its progress, which the readback needs.
    const progress = extra.uncertain ? this.state.operation.progress : {};
    const nextAt = extra.uncertain ? this.now + reconcileMs : this.now;
    await this.commit({ phase, progress, nextAt, finished: true, errorCode, ...extra });
    return { nextAt: extra.uncertain ? nextAt : null, outcome: errorCode ?? phase };
  }

  /** Record a readback on a finished operation, keeping its phase, error and finish time. */
  async reconciled(uncertain: boolean, outcome: string, extra: Partial<Pick<OperationStep, "updateRunner">> = {}): Promise<AdvanceResult> {
    const { operation } = this.state;
    const nextAt = this.now + reconcileMs;
    await this.commit({
      phase: operation.phase, progress: uncertain ? operation.progress : {}, nextAt, finished: true,
      finishedAt: operation.finishedAt!, errorCode: operation.errorCode, uncertain, outcome, ...extra,
    });
    return { nextAt: uncertain ? nextAt : null, outcome };
  }
}

function occupying(runner: EngineRunner): boolean {
  return (occupyingStates as readonly string[]).includes(runner.state);
}

async function scale(step: Stepper): Promise<AdvanceResult> {
  const { deps, state, now } = step;
  const { pool } = state;
  const target = (state.operation.target as { runners?: unknown }).runners;
  if (typeof target !== "number" || !Number.isSafeInteger(target) || target < 0) {
    return step.finish("needs_attention", "invalid-target");
  }
  const progress = state.operation.progress as ScaleProgress;

  if (progress.step === "create") {
    const runner = state.runners.find(({ runnerId }) => runnerId === progress.runnerId);
    if (!runner) return step.finish("needs_attention", "runner-missing");
    if (runner.appId) {
      return step.wait("verify", { step: "verify", runnerId: runner.runnerId, since: now }, now, "app-recorded");
    }
    // The create may or may not have reached Bunny. Look for the planned name.
    if (now < progress.sentAt + readbackDelayMs) return step.later(progress.sentAt + readbackDelayMs, "readback-pending");
    let apps: Awaited<ReturnType<typeof deps.bunny.listApps>>;
    try {
      apps = (await deps.bunny.listApps()).filter(({ name }) => name === runner.plannedName);
    } catch (error) {
      return step.later(now + pollMs, `inventory-${errorKind(error)}`);
    }
    if (apps.length > 1) return step.finish("needs_attention", "duplicate-runner-apps", { uncertain: true });
    if (apps.length === 1) {
      const adopted = await step.adopt(runner, apps[0]!.id, {
        phase: "verify", progress: { step: "verify", runnerId: runner.runnerId, since: now }, nextAt: now, outcome: "app-found",
      });
      // An app with the planned name that another runner holds can't be this create's result.
      if (!adopted) return step.finish("needs_attention", "app-claimed-elsewhere", { uncertain: true });
      return { nextAt: now, outcome: "app-found" };
    }
    if (now < progress.sentAt + createReadbackMs) {
      return step.wait("apply", progress, now + pollMs, "readback-pending", true);
    }
    // Nothing appeared, so the create never took effect. Free the slot and start again.
    await step.commit({
      phase: "inspect", progress: {}, nextAt: now, outcome: "create-absent",
      updateRunner: { runnerId: runner.runnerId, state: "deleted", deletedAt: now },
    });
    return { nextAt: now, outcome: "create-absent" };
  }

  if (progress.step === "verify") {
    const runner = state.runners.find(({ runnerId }) => runnerId === progress.runnerId);
    if (!runner?.appId) return step.finish("needs_attention", "runner-missing");
    // The deadline holds even while Buildkite can't be read.
    if (now >= progress.since + registrationTimeoutMs) return step.finish("needs_attention", "registration-timeout");
    let registrations: BuildkiteRegistration[];
    try {
      registrations = await deps.buildkite.listAgents(pool.queueId);
    } catch {
      return step.later(now + pollMs, "registration-unknown");
    }
    const registered = registrations.some((registration) =>
      registration.bunnyAppId === runner.appId && registration.queue === pool.queueKey &&
      registration.runnerRelease === pool.desiredVersion && registration.connectionState === "connected");
    if (registered) {
      await step.commit({
        phase: "inspect", progress: {}, nextAt: now, outcome: "registered",
        updateRunner: { runnerId: runner.runnerId, state: "ready" },
      });
      return { nextAt: now, outcome: "registered" };
    }
    return step.later(now + pollMs, "registration-pending");
  }

  const live = state.runners.filter(occupying);
  const unverified = live.find(({ state: runnerState }) => runnerState === "starting");
  if (unverified) {
    return step.wait("verify", { step: "verify", runnerId: unverified.runnerId, since: now }, now, "verify-existing");
  }
  if (live.some(({ state: runnerState }) => runnerState === "creating")) {
    return step.finish("needs_attention", "unattributed-create", { uncertain: true });
  }
  if (live.length > target) return step.finish("deferred", "retirement-unavailable");
  if (live.length === target) {
    return live.every(({ state: runnerState }) => runnerState === "ready")
      ? step.finish("done", null)
      : step.finish("deferred", "runners-not-ready");
  }
  if (now >= state.operation.deadline) return step.finish("deferred", "deadline");
  // Readbacks above still run with writes off. Only new mutations stop here.
  if (!deps.writesEnabled) return step.finish("deferred", "writes-disabled");
  if (!deps.authorized(state.operation)) return step.finish("deferred", "authorization-revoked");

  // Admission: the request, the pool's Admin ceiling and Manager maximum, the
  // fleet ceiling and the account's application quota all have to allow one more.
  const { limits } = state;
  if (limits.applicationQuota === null || limits.fleetCeiling === null || limits.poolCeiling === null) {
    return step.finish("deferred", "capacity-policy-missing");
  }
  const poolLimit = Math.min(target, limits.poolCeiling, limits.operatingMaximum ?? limits.poolCeiling);
  if (live.length >= poolLimit) return step.finish("deferred", "pool-ceiling");
  if (limits.fleetOccupied >= limits.fleetCeiling) return step.finish("deferred", "fleet-ceiling");
  if (!pool.image) return step.finish("needs_attention", "pool-image-missing");

  let apps: Awaited<ReturnType<typeof deps.bunny.listApps>>;
  try {
    apps = await deps.bunny.listApps();
  } catch (error) {
    // An incomplete inventory can't authorize an increase.
    return step.later(now + pollMs, `inventory-${errorKind(error)}`);
  }
  if (apps.length + limits.pendingCreates >= limits.applicationQuota) {
    return step.finish("deferred", "application-quota");
  }
  // Every runner not yet deleted, orphaned ones included, still holds its slot.
  const slot = freeSlot(state.runners.map(({ slot: used }) => used));
  const plannedName = runnerName(pool.namePattern, slot);
  if (apps.some(({ name }) => name === plannedName)) {
    // An app the database doesn't know already has this name.
    return step.finish("needs_attention", "runner-name-taken");
  }

  // Decrypt before recording any intent: a token that can't be opened is a
  // configuration problem, not an uncertain create.
  let agentToken: string;
  try {
    agentToken = await deps.openAgentToken(pool.poolId, pool.encryptedAgentToken);
  } catch {
    return step.finish("needs_attention", "agent-token-unreadable");
  }

  const runnerId = deps.newId();
  // The dispatch window starts when the intent is recorded, not when the step began reading.
  const intentAt = deps.now();
  // The reads above may have taken the operation past its deadline.
  if (intentAt >= state.operation.deadline) return step.finish("deferred", "deadline");
  try {
    await step.commit({
      phase: "apply",
      progress: { step: "create", runnerId, sentAt: intentAt },
      nextAt: intentAt + readbackDelayMs,
      uncertain: true,
      outcome: "create-intent",
      insertRunner: {
        runnerId, poolId: pool.poolId, slot, plannedName, releaseDigest: pool.image.digest,
        createRequestKey: `${state.operation.id}:${slot}`, createdAt: now,
        target, accountApps: apps.length,
      },
    });
  } catch (error) {
    // The transaction re-read the ceilings and quota, and one no longer allows this runner.
    if (error instanceof GuardFailedError && error.guard === "capacity") return step.finish("deferred", "capacity-limit");
    throw error;
  }

  // Nothing was sent if this manager lost the lease or stalled past the dispatch window.
  const dispatch = await step.dispatchable(intentAt);
  if (dispatch === "lease-lost") return { nextAt: null, outcome: "lease-lost-before-dispatch" };
  if (dispatch === "late") {
    await step.commit({
      phase: "inspect", progress: {}, nextAt: deps.now(), outcome: "dispatch-late",
      updateRunner: { runnerId, state: "deleted", deletedAt: deps.now() },
    });
    return { nextAt: deps.now(), outcome: "dispatch-late" };
  }
  if (deps.now() >= state.operation.deadline) {
    // Withheld at the deadline: nothing was sent, so free the slot and stop.
    return step.finish("deferred", "deadline", { updateRunner: { runnerId, state: "deleted", deletedAt: deps.now() } });
  }

  let appId: string;
  try {
    const created = await deps.bunnyWrite.createRunnerApp({
      name: plannedName,
      region: pool.region,
      registryId: pool.registryId,
      image: { namespace: pool.image.namespace, name: pool.image.name, tag: pool.desiredVersion, digest: pool.image.digest },
      environment: {
        BUILDKITE_AGENT_TOKEN: agentToken,
        BUILDKITE_AGENT_QUEUE: pool.queueKey,
        BUILDKITE_AGENT_NAME: plannedName,
      },
      terminationGracePeriodSeconds: deps.terminationGracePeriodSeconds,
    });
    appId = created.id;
  } catch (error) {
    if (uncertainWrite(error) || !(error instanceof ProviderWriteError)) {
      // Keep the intent. The next step reads the account back before anything is sent again.
      return { nextAt: now + readbackDelayMs, outcome: `create-uncertain-${errorKind(error)}` };
    }
    const released = { updateRunner: { runnerId, state: "deleted", deletedAt: now } };
    switch (error.kind) {
      case "quota":
        // Admit nothing more until an Admin enters the quota again.
        await latchApplicationQuota(deps.store, step.lease, now);
        return step.finish("deferred", "application-quota", released);
      case "rate-limited":
        await step.commit({ phase: "inspect", progress: {}, nextAt: now + (error.retryAfterMs ?? minute), outcome: "rate-limited", ...released });
        return { nextAt: now + (error.retryAfterMs ?? minute), outcome: "rate-limited" };
      default:
        return step.finish("needs_attention", `create-${error.kind}`, released);
    }
  }
  await step.commit({
    phase: "verify",
    progress: { step: "verify", runnerId, since: now },
    nextAt: now + pollMs,
    outcome: "created",
    updateRunner: { runnerId, state: "starting", appId },
  });
  return { nextAt: now + pollMs, outcome: "created" };
}

function pauseNote(operationId: string): string {
  return `buildkite-magic-containers/operator/${operationId}`;
}

async function agentPause(step: Stepper): Promise<AdvanceResult> {
  const { deps, state, now } = step;
  const pausing = state.operation.kind === "pause-agent";
  const target = state.operation.target as { runnerId?: unknown; timeoutMinutes?: unknown };
  const runner = state.runners.find(({ runnerId }) => runnerId === target.runnerId);
  const progress = state.operation.progress as AgentProgress;
  // An unsent pause or resume past its deadline never goes out, even during an outage.
  if (progress.step !== "sent" && now >= state.operation.deadline) return step.finish("deferred", "deadline");
  if (!runner?.appId || !occupying(runner)) return step.finish("deferred", "runner-missing");

  let registrations: BuildkiteRegistration[];
  try {
    registrations = (await deps.buildkite.listAgents(state.pool.queueId)).filter((registration) =>
      registration.bunnyAppId === runner.appId && registration.queue === state.pool.queueKey);
  } catch {
    return step.later(now + pollMs, "registration-unknown");
  }
  if (progress.step === "sent") {
    // Read back an uncertain send before deciding anything else.
    const registration = registrations.find(({ id }) => id === progress.agentId);
    const status = registration && await deps.buildkite.getAgentStatus(registration).catch(() => null);
    if (status && (pausing ? status.paused && status.pausedNote === pauseNote(state.operation.id) : !status.paused)) {
      return step.finish("done", null);
    }
    if (now < progress.sentAt + pauseReadbackMs) return step.wait("apply", progress, now + pollMs, "readback-pending", true);
    return step.finish("needs_attention", pausing ? "pause-unconfirmed" : "resume-unconfirmed", { uncertain: true });
  }

  if (!deps.writesEnabled) return step.finish("deferred", "writes-disabled");
  if (!deps.authorized(state.operation)) return step.finish("deferred", "authorization-revoked");
  if (registrations.length !== 1) return step.finish("deferred", "registration-unknown");
  const registration = registrations[0]!;
  const timeoutMinutes = typeof target.timeoutMinutes === "number" ? target.timeoutMinutes : 60;
  const intentAt = deps.now();
  // The registration lookup may have taken the operation past its deadline.
  if (intentAt >= state.operation.deadline) return step.finish("deferred", "deadline");
  await step.commit({
    phase: "apply", progress: { step: "sent", agentId: registration.id, sentAt: intentAt },
    nextAt: intentAt + readbackDelayMs, uncertain: true, outcome: pausing ? "pause-intent" : "resume-intent",
  });
  const dispatch = await step.dispatchable(intentAt);
  if (dispatch === "lease-lost") return { nextAt: null, outcome: "lease-lost-before-dispatch" };
  // Withheld: nothing was sent, so the intent is cleared rather than read back.
  if (dispatch === "late") return step.finish("deferred", "dispatch-late");
  if (deps.now() >= state.operation.deadline) return step.finish("deferred", "deadline");
  try {
    if (pausing) {
      await deps.buildkiteWrite.pauseAgent(registration.id, { note: pauseNote(state.operation.id), timeoutInMinutes: timeoutMinutes });
    } else {
      await deps.buildkiteWrite.resumeAgent(registration.id);
    }
  } catch (error) {
    if (uncertainWrite(error) || !(error instanceof ProviderWriteError)) {
      return { nextAt: now + readbackDelayMs, outcome: `${pausing ? "pause" : "resume"}-uncertain` };
    }
    if (error.kind === "conflict") {
      // Already paused, not paused, or not connected. Read it to say which.
      const status = await deps.buildkite.getAgentStatus(registration).catch(() => null);
      if (status && status.paused === pausing) return step.finish("done", pausing ? "already-paused" : "not-paused");
      return step.finish("deferred", "agent-not-connected");
    }
    return step.finish("needs_attention", `${pausing ? "pause" : "resume"}-${error.kind}`);
  }
  return step.finish("done", null);
}

/**
 * Read back the unresolved effect of a finished operation. Its pool stays
 * fenced from capacity changes until this clears the uncertain flag.
 */
async function reconcile(step: Stepper): Promise<AdvanceResult> {
  const { deps, state, now } = step;
  const { operation } = state;
  if (operation.kind === "scale") {
    const pending = state.runners.find((runner) => runner.state === "creating" && runner.appId === null);
    if (!pending) return step.reconciled(false, "resolved");
    let apps: Awaited<ReturnType<typeof deps.bunny.listApps>>;
    try {
      apps = (await deps.bunny.listApps()).filter(({ name }) => name === pending.plannedName);
    } catch {
      return step.later(now + reconcileMs, "readback-unavailable");
    }
    // Several apps with one name need an operator to delete the extras.
    if (apps.length > 1) return step.reconciled(true, "duplicate-runner-apps");
    if (apps.length === 1) {
      const { operation: finished } = state;
      const adopted = await step.adopt(pending, apps[0]!.id, {
        phase: finished.phase, progress: finished.progress, nextAt: now + reconcileMs, finished: true,
        finishedAt: finished.finishedAt!, errorCode: finished.errorCode, uncertain: true, outcome: "app-found",
      });
      return adopted ? { nextAt: now + reconcileMs, outcome: "app-found" } : step.reconciled(true, "app-claimed-elsewhere");
    }
    const progress = operation.progress as ScaleProgress;
    const sentAt = progress.step === "create" && progress.runnerId === pending.runnerId ? progress.sentAt : operation.finishedAt!;
    if (now < sentAt + createReadbackMs) return step.reconciled(true, "readback-pending");
    return step.reconciled(true, "create-absent", {
      updateRunner: { runnerId: pending.runnerId, state: "deleted", deletedAt: now },
    });
  }

  if (operation.kind === "pause-agent" || operation.kind === "resume-agent") {
    const progress = operation.progress as AgentProgress;
    if (progress.step !== "sent") return step.reconciled(false, "resolved");
    const pausing = operation.kind === "pause-agent";
    try {
      const registration = (await deps.buildkite.listAgents(state.pool.queueId)).find(({ id }) => id === progress.agentId);
      const status = registration && await deps.buildkite.getAgentStatus(registration);
      if (status && (pausing ? status.paused && status.pausedNote === pauseNote(operation.id) : !status.paused)) {
        return step.reconciled(false, "effect-confirmed");
      }
    } catch {
      return step.later(now + reconcileMs, "readback-unavailable");
    }
    if (now >= progress.sentAt + agentEffectWindowMs) return step.reconciled(false, "effect-absent");
    return step.reconciled(true, "readback-pending");
  }
  return step.reconciled(false, "resolved");
}

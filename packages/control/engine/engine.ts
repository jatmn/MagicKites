import { GuardFailedError, type BatchRunner } from "../store/batch.ts";
import type { LeaseIdentity } from "../store/contracts.ts";
import { mintRunnerToken } from "../store/runner-credentials.ts";
import { readBudgets } from "../store/budget.ts";
import {
  admitRunner,
  budgetStateOf,
  budgetUsageMaxAgeMs,
} from "../budget/admission.ts";
import { evaluatePoolBudgets } from "../budget/budget.ts";
import {
  commitOperationStep,
  latchApplicationQuota,
  leaseAndFleetStop,
  leaseAndShutdownHold,
  leaseStillHeld,
  loadEngineState,
  occupyingStates,
  ownsRunnerApp,
  readReplacementLimit,
  readyQueueReplacements,
  rescheduleOperation,
  type EngineOperation,
  type EngineRunner,
  type EngineState,
  type InventoryFailure,
  type OperationPhase,
  type OperationStep,
} from "../store/operations.ts";
import {
  isSupervisor,
  supervisorId,
  routingBackendFor,
  type Registration,
  type RegistrationStatus,
  type RoutingBackend,
  type RoutingLookup,
  type RoutingReads,
  type RoutingWrites,
} from "../routing/backend.ts";
import {
  allContainersMatchDigests,
  isBunnyContainerReady,
  packedAgentName,
  runnerContainerNames,
  type BunnyClient,
  type BunnyWriteClient,
} from "../../providers/bunny.ts";
import {
  providerFailure,
  ProviderError,
  providerErrorKind as errorKind,
  ProviderWriteError,
} from "../../providers/http.ts";
import type {
  UpgradeSmoke,
  UpgradeSmokeTarget,
} from "../../providers/upgrade-smoke.ts";
import {
  advanceRetirement,
  beginRetirement,
  intermediatePause,
  recordUnsentDispatch,
  retirementRemoved,
  type DrainGates,
  type DrainObservation,
  type FinalUsageReceipt,
  type RetirementState,
} from "../drain/retirement.ts";
import {
  bytesPerMiB,
  computePodHeadroom,
  defaultMaxReplicasPerAppPerRegion,
  defaultPodResourceCeiling,
  deriveSizeLabel,
  isAllowedRemoteBuilderCredentialKey,
  isImageDigestPin,
  planRunnerPacking,
  podPackingLimitsFromCeiling,
  resolvePoolRunnerImage,
  resolveRunnerLimits,
  runnerCapacityFromLimits,
  selectPodsToScaleUp,
  validatePodLayout,
  validateRemoteBuilder,
  type PodPackingLimits,
  type PodResourceCeiling,
  type RunnerResourceLimits,
  type RunningPodState,
  type StoredRunnerLimits,
} from "../store/runner-resources.ts";
import { freeSlot, namePrefix, runnerName } from "./names.ts";

const second = 1_000;
const minute = 60 * second;
/** Time before an uncertain create needs operator attention. Inventory can still be stale. */
const createReadbackMs = 2 * minute;
/** Time after a send before reading back its effect. */
const readbackDelayMs = 15 * second;
export const registrationTimeoutMs = 15 * minute;
const pollMs = 10 * second;
/** Budget versions a concurrent evaluation may bump before the create intent's atomic commit gives up for a poll. */
const budgetCommitAttempts = 3;
const pauseReadbackMs = minute;
// Reserve 90 seconds for the drain's pause readback, final usage and delete dispatch.
export const minSpareWindowMs = 90 * second;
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
  /** Maximum overlapping app startups within a scale. Provider writes stay serialized. */
  parallelStarts?: number;
  store: BatchRunner;
  /** The current lease. Steps commit only under it. */
  lease(): LeaseIdentity | null;
  bunny: Pick<BunnyClient, "listApps" | "getApp" | "getOverview">;
  bunnyWrite: Pick<BunnyWriteClient, "createRunnerApp" | "deleteApp">;
  buildkite: RoutingReads & RoutingLookup;
  buildkiteWrite: RoutingWrites;
  upgradeSmoke?: UpgradeSmoke;
  /** Decrypt a pool's agent token for a runner's environment. */
  openAgentToken(poolId: string, sealed: Uint8Array): Promise<string>;
  /** Decrypt an extra container's sealed environment map for a runner's sidecar template. */
  openContainerEnv?(
    poolId: string,
    containerName: string,
    sealed: string,
  ): Promise<Record<string, string>>;
  /** Decrypt a pool's sealed remote builder credentials for a runner's environment. */
  openRemoteBuilderCredentials?(
    poolId: string,
    sealed: string,
  ): Promise<Record<string, string>>;
  /** BK_BUNNY_WRITES. While off, operations finish before any new mutation; readbacks continue. */
  writesEnabled: boolean;
  /** Whether the operation's initiator still holds the grant to start it, checked before each new mutation. */
  authorized(operation: EngineOperation): boolean | Promise<boolean>;
  /** Pilot checks the operator recorded in BK_BUNNY_VERIFIED. Retirement needs the retirement checks. */
  verified: ReadonlySet<PilotGate>;
  terminationGracePeriodSeconds: number;
  /**
   * Where runners post telemetry (`POST /v1/telemetry` on the manager's public URL). Each runner the
   * engine creates gets this URL and its own token; only the token's hash is stored. Unset, runners
   * report nothing.
   */
  telemetryUrl?: string;
  /** Verified reads require a complete account response. Refresh bypasses the cache before deletion. */
  readPodCeiling?: (
    mode?: "verified" | "refresh",
  ) => Promise<PodResourceCeiling>;
  /** Optional live pod + replica packing limits from provider capabilities and config. */
  readPodPackingLimits?: () => Promise<PodPackingLimits>;
  /** Optional per-region replica limit override when deriving packing limits from readPodCeiling. */
  maxReplicasPerAppPerRegion?: number;
  now(): number;
  newId(): string;
}

/** Operator-recorded pilot checks that retirement depends on. */
export const retirementGates = [
  "registration-mapping",
  "per-agent-pause-barrier",
  "pause-note-and-expiry",
  "resume",
  "scoped-delete",
] as const;
/**
 * Every pilot check the manager knows. `usage-estimate` records that the
 * cost estimate was compared against Bunny's accrued charges; until then the
 * estimate is unverified.
 */
export const pilotGates = [...retirementGates, "usage-estimate"] as const;
export type PilotGate = (typeof pilotGates)[number];

/** The retirement checks the operator hasn't recorded. */
export function missingPilotGates(
  verified: ReadonlySet<PilotGate>,
): PilotGate[] {
  return retirementGates.filter((gate) => !verified.has(gate));
}

type RetireProgress = {
  step: "retire";
  runnerId: string;
  retirement: RetirementState;
  usage?: FinalUsageReceipt;
  /** For a replacement, the pool size to restore once the old runner is gone. */
  restoreTo?: number;
  /** For a packed replacement, the packing geometry to preserve on the successor. */
  replacePacking?: ScalePackingStep;
  /** A create-first replacement's successor, which must still be connected before the original is deleted. */
  successor?: string;
  /** Retire a superseded successor only while this pin still stands. */
  rollbackDigest?: string;
  /** If the abandoned successor is kept, it still needs this verification. */
  unverifiedSmoke?: SmokeProgress;
  /** A cancelled drain restores the runner's registration state. */
  wasStarting?: true;
  /** The operator is emptying the pool after interrupted smoke verification. */
  manualCleanup?: true;
  /** When a delete still unsettled past its window was sent again. */
  deleteResentAt?: number;
  /** Keep a definite provider refusal visible after the drain releases its pause. */
  refusal?: string;
  refusedRunner?: string;
};

/**
 * Kept through a scale's steps. `restoreTo` is the size a replacement grows
 * the pool to; `thenRetire` is the runner a create-first replacement retires
 * once its successor is ready.
 */
type Carried = {
  restoreTo?: number;
  rollbackDigest?: string;
  thenRetire?: string;
  successor?: string;
  manualCleanup?: true;
  replacePacking?: ScalePackingStep;
};

type ScaleProgress =
  | ({ step?: undefined } & Carried)
  | ({
      step: "create";
      runnerId: string;
      sentAt: number;
      dispatchPending?: true;
    } & Carried)
  | ({
      step: "verify";
      runnerId: string;
      since: number;
      lastRegistrationOutcome?: string;
    } & Carried)
  | SmokeProgress
  | RetireProgress;

type SmokeProgress = Carried & {
  step: "smoke";
  runnerId: string;
  target: UpgradeSmokeTarget;
  /** No trigger reached Buildkite. Records without this marker may already have dispatched. */
  triggerPending?: true;
  pausedForShutdown?: true;
  parkedForPinChange?: true;
};

/**
 * A person's forced replacement of this runner: it takes the runner even while it is paused or runs a job,
 * which the job loses. Only the operations route sets `force`, for a confirmed Force update.
 */
function forcedReplacement(
  operation: EngineOperation,
  runner: EngineRunner,
): boolean {
  return (
    operation.kind === "replace-runner" &&
    operation.initiatorType === "github" &&
    operation.runnerId === runner.runnerId &&
    (operation.target as { force?: unknown }).force === true
  );
}

function removingFailedQueueSuccessor(operation: EngineOperation): boolean {
  return (
    operation.kind === "retire-runner" &&
    operation.initiatorType === "github" &&
    (operation.target as { removeFailedQueueSuccessor?: unknown })
      .removeFailedQueueSuccessor === true
  );
}

function isReleaseUpgrade(operation: EngineOperation): boolean {
  return (
    operation.kind === "replace-runner" &&
    (operation.target as { upgrade?: boolean }).upgrade === true
  );
}

function effectivePoolDigest(pool: EngineState["pool"]): string | null {
  return resolvePoolRunnerImage(pool)?.digest ?? null;
}

type AgentProgress =
  { step?: undefined } | { step: "sent"; agentId: string; sentAt: number };

/** The next time `advance` should run for the operation, or null once it is finished. */
export type AdvanceResult = {
  nextAt: number | null;
  outcome: string;
  inventoryFailure?: InventoryFailure;
};

function uncertainWrite(error: unknown): boolean {
  return error instanceof ProviderWriteError && error.details.uncertain;
}

/**
 * Advance one operation by at most one provider mutation. Every step is
 * committed under the lease fence and the operation's generation, and the
 * intent to send is committed before the request goes out, so a restart or a
 * new lease holder reads back an uncertain effect instead of repeating it.
 */
export async function advance(
  deps: EngineDependencies,
  operationId: string,
): Promise<AdvanceResult> {
  const lease = deps.lease();
  const now = deps.now();
  if (!lease) return { nextAt: now + pollMs, outcome: "no-lease" };
  const state = await loadEngineState(deps.store, operationId);
  if (!state) return { nextAt: null, outcome: "finished" };
  const smoke = state.operation.progress as Partial<SmokeProgress>;
  const parkedSmoke =
    smoke.pausedForShutdown === true || smoke.parkedForPinChange === true;
  if (
    state.operation.finishedAt !== null &&
    !state.operation.uncertain &&
    !parkedSmoke
  ) {
    return { nextAt: null, outcome: "finished" };
  }

  const step = new Stepper(deps, lease, state, now);
  try {
    if (step.pendingForcedDelete) {
      const result = await readForcedDelete(step, step.pendingForcedDelete);
      if (result) return result;
    }
    // Finished operations may still have provider readback or parked smoke work.
    if (state.operation.finishedAt !== null) return await reconcile(step);
    switch (state.operation.kind) {
      case "scale":
        return await scale(step);
      case "retire-runner":
      case "replace-runner":
        return await retireOne(step);
      case "pause-agent":
      case "resume-agent":
        return await agentPause(step);
      default:
        return await step.finish("needs_attention", "unsupported-operation");
    }
  } catch (error) {
    if (
      error instanceof GuardFailedError &&
      error.guard === "resume-upgrade" &&
      parkedSmoke
    ) {
      // Give due drains a turn while the parked upgrade cannot reclaim the capacity slot.
      try {
        return await step.later(
          deps.now() + reconcileMs,
          "guard-resume-upgrade",
        );
      } catch (retryError) {
        if (!(retryError instanceof GuardFailedError)) throw retryError;
        return {
          nextAt: deps.now() + second,
          outcome: `guard-${retryError.guard}`,
        };
      }
    }
    // Another holder took the lease or advanced this operation first.
    if (error instanceof GuardFailedError)
      return { nextAt: now + second, outcome: `guard-${error.guard}` };
    // Push an unexpected failure back so the operation doesn't stay due on every pass.
    await step.later(now + minute, "error").catch(() => {});
    throw error;
  }
}

type AcceptedSource = { forcedDeleteApp: string; acceptedSourceRunner: string };

type ForcedDelete = {
  forcedDeleteApp: string;
  acceptedSourceRunner?: string;
  otherSources?: AcceptedSource[];
  readSourceNext?: true;
  forcedRestore?: { restoreTo: number; replacePacking?: ScalePackingStep };
};

function acceptedSources(intent: ForcedDelete): AcceptedSource[] {
  const { forcedDeleteApp, acceptedSourceRunner, otherSources = [] } = intent;
  return acceptedSourceRunner
    ? [{ forcedDeleteApp, acceptedSourceRunner }, ...otherSources]
    : [];
}

class Stepper {
  readonly routing: RoutingBackend;
  generation: number;
  phase: OperationPhase;

  constructor(
    readonly deps: EngineDependencies,
    readonly lease: LeaseIdentity,
    readonly state: EngineState,
    readonly now: number,
  ) {
    this.routing = routingBackendFor(state.pool, {
      runners: state.runners,
      store: deps.store,
      lease,
    });
    this.generation = state.operation.generation;
    this.phase = state.operation.phase;
  }

  get operation() {
    return this.state.operation;
  }

  get pendingForcedDelete() {
    const intent = this.operation.progress as Partial<ForcedDelete>;
    return (this.operation.kind === "replace-runner" ||
      removingFailedQueueSuccessor(this.operation) ||
      intent.acceptedSourceRunner) &&
      intent.forcedDeleteApp
      ? (intent as ForcedDelete)
      : null;
  }

  async commit(
    change: Omit<
      OperationStep,
      "operationId" | "expectedGeneration" | "fromPhase" | "now"
    >,
  ): Promise<void> {
    // A successful step ends the consecutive failure streak even when carrying older progress forward.
    const progress = change.progress as
      { inventoryFailure?: InventoryFailure } | undefined;
    if (
      progress?.inventoryFailure &&
      !change.outcome?.startsWith("inventory-")
    ) {
      change = {
        ...change,
        progress: { ...progress, inventoryFailure: undefined },
      };
    }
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
  async dispatchable(
    intentAt: number,
  ): Promise<"send" | "late" | "lease-lost"> {
    if (!(await leaseStillHeld(this.deps.store, this.lease)))
      return "lease-lost";
    return this.deps.now() - intentAt < dispatchWindowMs ? "send" : "late";
  }

  /** Wait without changing anything, and persist when the next step is due. */
  async later(nextAt: number, outcome: string): Promise<AdvanceResult> {
    await rescheduleOperation(
      this.deps.store,
      this.lease,
      this.operation.id,
      this.generation,
      nextAt,
      this.now,
      outcome,
    );
    return { nextAt, outcome };
  }

  async inventoryRetry(
    nextAt: number,
    error: unknown,
    createUnconfirmed = false,
  ): Promise<AdvanceResult> {
    const { operation } = this;
    const progress = operation.progress as {
      inventoryFailure?: InventoryFailure;
    };
    const inventoryFailure: InventoryFailure = {
      ...providerFailure(error),
      retries: (progress.inventoryFailure?.retries ?? 0) + 1,
    };
    const outcome = `inventory-${inventoryFailure.kind}`;
    const finished = createUnconfirmed || operation.finishedAt !== null;
    await this.commit({
      phase: createUnconfirmed ? "needs_attention" : this.phase,
      progress: { ...progress, inventoryFailure },
      outcome,
      nextAt,
      finished,
      ...(operation.finishedAt !== null
        ? { finishedAt: operation.finishedAt }
        : {}),
      uncertain: createUnconfirmed || operation.uncertain,
      errorCode: createUnconfirmed ? "create-unconfirmed" : operation.errorCode,
    });
    return { nextAt, outcome, inventoryFailure };
  }

  async afterInventoryRead(
    nextAt: number,
    outcome: string,
  ): Promise<AdvanceResult> {
    const { operation } = this;
    const progress = operation.progress as {
      inventoryFailure?: InventoryFailure;
    };
    if (!progress.inventoryFailure) return this.later(nextAt, outcome);
    await this.commit({
      phase: this.phase,
      progress,
      nextAt,
      outcome,
      finished: operation.finishedAt !== null,
      ...(operation.finishedAt !== null
        ? { finishedAt: operation.finishedAt }
        : {}),
      uncertain: operation.uncertain,
      errorCode: operation.errorCode,
    });
    return { nextAt, outcome };
  }

  /** Record a runner's app, unless another runner already holds that app ID. */
  async adopt(
    runnerId: string,
    appId: string,
    appAcknowledgedAt: number,
    change: Omit<
      OperationStep,
      | "operationId"
      | "expectedGeneration"
      | "fromPhase"
      | "now"
      | "updateRunner"
    >,
  ): Promise<boolean> {
    try {
      await this.commit({
        ...change,
        updateRunner: { runnerId, state: "starting", appId, appAcknowledgedAt },
      });
      return true;
    } catch (error) {
      if (error instanceof GuardFailedError && error.guard === "app-unclaimed")
        return false;
      throw error;
    }
  }

  async wait(
    phase: OperationPhase,
    progress: unknown,
    nextAt: number,
    outcome: string,
    uncertain = false,
  ): Promise<AdvanceResult> {
    await this.commit({ phase, progress, nextAt, uncertain, outcome });
    return { nextAt, outcome };
  }

  async finish(
    phase: "done" | "deferred" | "needs_attention",
    errorCode: string | null,
    extra: Partial<
      Pick<OperationStep, "updateRunner" | "uncertain" | "progress">
    > = {},
  ): Promise<AdvanceResult> {
    // A preflight failure can block a second send, but it cannot prove
    // that the first DELETE failed. Keep the readback across restarts.
    if (phase !== "done" && this.pendingForcedDelete) {
      if (phase === "deferred" && this.now < this.operation.deadline)
        return this.later(this.now + pollMs, errorCode ?? phase);
      extra = { ...extra, uncertain: true };
    }
    // An unresolved effect keeps its progress, which the readback needs.
    const progress =
      extra.progress ?? (extra.uncertain ? this.state.operation.progress : {});
    const nextAt = extra.uncertain ? this.now + reconcileMs : this.now;
    await this.commit({
      phase,
      progress,
      nextAt,
      finished: true,
      errorCode,
      ...extra,
    });
    return {
      nextAt: extra.uncertain ? nextAt : null,
      outcome: errorCode ?? phase,
    };
  }

  /** Record a readback on a finished operation, keeping its phase, error and finish time. */
  async reconciled(
    uncertain: boolean,
    outcome: string,
    extra: Partial<Pick<OperationStep, "updateRunner" | "progress">> = {},
  ): Promise<AdvanceResult> {
    const { operation } = this.state;
    const nextAt = this.now + reconcileMs;
    await this.commit({
      phase: operation.phase,
      progress: uncertain ? operation.progress : {},
      nextAt,
      finished: true,
      finishedAt: operation.finishedAt!,
      errorCode: operation.errorCode,
      uncertain,
      outcome,
      ...extra,
    });
    return { nextAt: uncertain ? nextAt : null, outcome };
  }
}

type DeploymentRunner = Pick<
  EngineRunner,
  "runnerId" | "appId" | "plannedName" | "releaseDigest"
> &
  Pick<StoredRunnerLimits, "containersPerPod" | "replicas">;
type Sidecars = readonly { name: string; image: { digest: string } }[];

/** Every replica must have its own complete, unambiguous set of runner slots and healthy sidecars. */
function allPodContainersReady(
  overview: Awaited<ReturnType<BunnyClient["getOverview"]>>,
  {
    runnerId,
    plannedName,
    containersPerPod = 1,
    replicas = 1,
  }: DeploymentRunner,
  registrations: readonly Registration[],
  extraContainers: Sidecars,
): boolean {
  const pods = overview.regions.flatMap((region) => region.pods);
  if (
    !isBunnyContainerReady(overview) ||
    overview.regions.some(
      (region) =>
        region.status !== undefined && region.status.toLowerCase() !== "active",
    ) ||
    pods.length !== replicas ||
    overview.activeInstances !== replicas ||
    overview.desiredInstances !== replicas ||
    new Set(pods.map((pod) => pod.name)).size !== replicas ||
    registrations.length !== containersPerPod * replicas ||
    new Set(registrations.map((agent) => agent.id)).size !==
      registrations.length
  )
    return false;

  const runners = runnerContainerNames(containersPerPod);
  const expectedNames = [...runners, ...extraContainers.map((c) => c.name)];
  const agentNames = runners.map((_, index) =>
    containersPerPod === 1
      ? plannedName
      : packedAgentName(plannedName, index + 1),
  );
  // A supervisor authenticates by renewal, has no pod tag and owns a single slot.
  const supervised =
    registrations.length === 1 &&
    registrations[0]?.id === supervisorId(runnerId);
  const byPod = Map.groupBy(registrations, (agent) => agent.bunnyPodId);
  return pods.every((pod) => {
    if (
      !isBunnyContainerReady(pod) ||
      pod.containers.length !== expectedNames.length
    )
      return false;
    const agents = byPod.get(supervised ? null : pod.name);
    if (agents?.length !== containersPerPod) return false;
    const names = new Set(agents.map((agent) => agent.name));
    if (!agentNames.every((name) => names.has(name))) return false;
    const ready = new Set(
      pod.containers.filter(isBunnyContainerReady).map((c) => c.name),
    );
    return expectedNames.every((name) => ready.has(name));
  });
}

/** Use the same proof during creation and late recovery. Only read the template for a ready deployment. */
export async function verifyRunnerDeployment(
  overview: Awaited<ReturnType<BunnyClient["getOverview"]>>,
  runner: DeploymentRunner,
  registrations: readonly Registration[],
  extraContainers: Sidecars,
  readApp: (
    id: string,
  ) => Promise<Awaited<ReturnType<BunnyClient["getApp"]>> | null>,
) {
  if (
    !runner.appId ||
    !allPodContainersReady(overview, runner, registrations, extraContainers)
  )
    return "containers-not-ready";
  const app = await readApp(runner.appId);
  if (
    !app ||
    !isBunnyContainerReady(app) ||
    app.id !== runner.appId ||
    app.name !== runner.plannedName
  )
    return "containers-not-ready";
  return allContainersMatchDigests(
    app.containers,
    isImageDigestPin(runner.releaseDigest) ? runner.releaseDigest : undefined,
    extraContainers,
    runner.containersPerPod ?? 1,
  )
    ? null
    : "container-digest-mismatch";
}

// Keep the pre-refactor named export from this module.
export { matchesRunnerRegistration } from "../routing/backend.ts";

export interface Spare {
  runnerId: string;
  agentId: string;
  generation: number;
  since: number;
  finished: number | null;
}

/** Compare only the current listing. A missing finish is distinct from a previous timestamp.
 * Invalid or future values and a listed job cannot establish idle evidence. */
export function spareFinish(
  registration: Registration,
  at: number,
): number | null | undefined {
  if (registration.jobId !== null) return undefined;
  if (registration.lastJobFinishedAt === null) return null;
  const finished = Date.parse(registration.lastJobFinishedAt);
  return finished >= 0 && finished <= at ? finished : undefined;
}

function occupying(runner: EngineRunner): boolean {
  return (occupyingStates as readonly string[]).includes(runner.state);
}

interface ScalePackingStep {
  appIndex: number;
  role: "primary" | "remainder";
  containersPerPod: number;
  replicas: number;
}

function runnerCapacity(runner: Pick<EngineRunner, "resourceLimits">): number {
  return runnerCapacityFromLimits(runner.resourceLimits);
}

function totalCapacity(
  runners: readonly Pick<EngineRunner, "resourceLimits">[],
): number {
  return runners.reduce((sum, runner) => sum + runnerCapacity(runner), 0);
}

/** Each Bunny app pins all its replicas to one region. Balance the capacity
 * that will remain after a create-first replacement retires its original. */
function placementRegion(
  pool: EngineState["pool"],
  live: readonly EngineRunner[],
  replacing?: string,
): string {
  if (!pool.additionalRegions?.length) return pool.region;
  const occupied = new Map<string, number>();
  for (const runner of live) {
    if (runner.runnerId === replacing || !runner.region) continue;
    const key = runner.region.toUpperCase();
    occupied.set(key, (occupied.get(key) ?? 0) + runnerCapacity(runner));
  }
  const count = (region: string) => occupied.get(region.toUpperCase()) ?? 0;
  return pool.additionalRegions.reduce(
    (best, region) => (count(region) < count(best) ? region : best),
    pool.region,
  );
}

function runnerPackingStep(runner: EngineRunner): ScalePackingStep | undefined {
  const limits = runner.resourceLimits;
  const containersPerPod = limits?.containersPerPod ?? 1;
  const replicas = limits?.replicas ?? 1;
  if (
    containersPerPod <= 1 &&
    replicas <= 1 &&
    limits?.packingAppIndex === undefined &&
    limits?.packingRole === undefined
  ) {
    return undefined;
  }
  return {
    appIndex: limits?.packingAppIndex ?? 0,
    role: limits?.packingRole ?? "primary",
    containersPerPod,
    replicas,
  };
}

// Orphaned runners still hold their slots. Only a retire-first replacement frees one before creation.
function nextRunnerSlot(runners: readonly EngineRunner[], retiringId?: string) {
  return freeSlot(
    runners
      .filter((runner) => runner.runnerId !== retiringId)
      .map((runner) => runner.slot),
  );
}

async function poolPackingPlan(
  step: Stepper,
  runnerCount: number,
  podCeiling: PodResourceCeiling,
  runnerLimits = step.state.pool.runnerResources?.limits,
) {
  const {
    deps,
    state: { pool },
  } = step;
  const packingLimits = deps.readPodPackingLimits
    ? await deps.readPodPackingLimits()
    : podPackingLimitsFromCeiling(
        podCeiling,
        deps.maxReplicasPerAppPerRegion ?? defaultMaxReplicasPerAppPerRegion,
      );
  return planRunnerPacking({
    runnerCount,
    ...runnerLimits,
    extraContainers: pool.extraContainers ?? [],
    region: pool.region,
    ...(pool.runnerResources?.maxRunnersPerPod !== undefined
      ? { maxRunnersPerPod: pool.runnerResources.maxRunnersPerPod }
      : {}),
    limits: {
      ...packingLimits,
      maxPodCpuCores: Math.min(
        packingLimits.maxPodCpuCores,
        podCeiling.cpuMillis / 1000,
      ),
      maxPodMemoryMiB: Math.min(
        packingLimits.maxPodMemoryMiB,
        Math.floor(podCeiling.memoryBytes / bytesPerMiB),
      ),
    },
  });
}

const numberedRunnerName = /^runner-\d+$/;

type PackingBlocker =
  "replacement-packing-infeasible" | "replacement-packing-unknown";

/** A replacement has one successor app. Keep its old shape when it still
 * fits. Otherwise use whole, identical pods with exactly the same capacity. */
async function replacementPacking(
  step: Stepper,
  previous: ScalePackingStep,
  check: { ceiling?: PodResourceCeiling; retiringId?: string; refresh?: true },
): Promise<ScalePackingStep | PackingBlocker> {
  const { pool, runners } = step.state;
  const count = previous.containersPerPod * previous.replicas;
  // Bunny generates runner-N names for packed pods. Even a narrower shape
  // would leave runnerContainer unable to distinguish a sidecar from a runner.
  if (
    pool.extraContainers?.some(({ name }) => numberedRunnerName.test(name)) ||
    (count > 1 &&
      (pool.routingBackend !== "buildkite" ||
        pool.runnerResources?.overrides.length))
  )
    return "replacement-packing-infeasible";
  const ceiling =
    check.ceiling ??
    (step.deps.readPodCeiling
      ? await step.deps
          .readPodCeiling(check.refresh ? "refresh" : "verified")
          .catch(() => null)
      : defaultPodResourceCeiling);
  if (!ceiling) return "replacement-packing-unknown";
  let limits: RunnerResourceLimits | undefined;
  if (count === 1) {
    // Singletons use the actual free slot and fill any unspecified share from the remaining pod.
    const slot = nextRunnerSlot(runners, check.retiringId);
    const layout = computePodHeadroom(
      {
        runnerLimits: resolveRunnerLimits(pool.runnerResources, slot),
        extraContainers: pool.extraContainers ?? [],
        volumes: pool.volumes ?? [],
      },
      ceiling,
    );
    if (layout.overLimit) return "replacement-packing-infeasible";
    limits = {
      cpuMillis: layout.runnerCpuMillis,
      memoryMiB: layout.runnerMemoryMiB,
    };
  }
  const plan = await poolPackingPlan(step, count, ceiling, limits).catch(
    () => null,
  );
  if (!plan) return "replacement-packing-unknown";
  if (!plan.ok) return "replacement-packing-infeasible";
  // The Bunny write client caps requests at 32 runner containers and 100 replicas.
  const width = Math.min(plan.runnersPerPod, 32);
  const replicas = Math.min(plan.limitsUsed.maxReplicasPerAppPerRegion, 100);
  if (previous.containersPerPod <= width && previous.replicas <= replicas)
    return previous;
  // A full pod plus a remainder would require a second app. A smaller exact
  // divisor can still fit, e.g. three replicas of one when at most two fit.
  for (
    let containersPerPod = width;
    containersPerPod >= 1;
    containersPerPod--
  ) {
    if (count % containersPerPod === 0 && count / containersPerPod <= replicas)
      return {
        ...previous,
        containersPerPod,
        replicas: count / containersPerPod,
      };
  }
  return "replacement-packing-infeasible";
}

async function resolveNextPackingStep(
  step: Stepper,
  live: readonly EngineRunner[],
  target: number,
  poolLimit: number,
  podCeiling: PodResourceCeiling,
): Promise<
  | {
      containersPerPod: number;
      replicas: number;
      packingAppIndex?: number;
      packingRole?: "primary" | "remainder";
    }
  | PackingBlocker
> {
  const { deps, state } = step;
  const { pool, limits } = state;
  const progress = state.operation.progress as ScaleProgress;
  if (progress.replacePacking) {
    const next = await replacementPacking(step, progress.replacePacking, {
      ceiling: podCeiling,
    });
    if (typeof next === "string") return next;
    return {
      containersPerPod: next.containersPerPod,
      replicas: next.replicas,
      packingAppIndex: next.appIndex,
      packingRole: next.role,
    };
  }
  // Replicas and packed containers share an environment. Only one supervisor can own a rotating token.
  if (pool.routingBackend !== "buildkite")
    return { containersPerPod: 1, replicas: 1 };
  const requested = state.operation.target as {
    packing?: ScalePackingStep | readonly ScalePackingStep[];
  };
  const liveCapacity = totalCapacity(live);
  const fleetRemaining =
    limits.fleetCeiling !== null
      ? Math.max(0, limits.fleetCeiling - limits.fleetOccupied)
      : Number.MAX_SAFE_INTEGER;
  const headroomRunners = Math.min(
    target - liveCapacity,
    poolLimit - liveCapacity,
    fleetRemaining,
  );
  if (
    headroomRunners <= 0 ||
    ("thenRetire" in progress && progress.thenRetire) ||
    state.operation.kind !== "scale"
  ) {
    return { containersPerPod: 1, replicas: 1 };
  }

  // 1. Honor explicit packing actions dispatched by the control loop's planPodScaling.
  if (requested.packing) {
    const steps = Array.isArray(requested.packing)
      ? requested.packing
      : [requested.packing];
    const usedReplicasByApp = new Map<number, number>();
    for (const runner of live) {
      const idx = runner.resourceLimits?.packingAppIndex;
      if (idx !== undefined) {
        usedReplicasByApp.set(
          idx,
          (usedReplicasByApp.get(idx) ?? 0) +
            (runner.resourceLimits?.replicas ?? 1),
        );
      }
    }
    for (const entry of steps) {
      if (
        !entry ||
        !Number.isSafeInteger(entry.containersPerPod) ||
        entry.containersPerPod < 1 ||
        !Number.isSafeInteger(entry.replicas) ||
        entry.replicas < 1
      )
        continue;
      if (entry.containersPerPod > headroomRunners) continue;
      const fitReplicas = Math.min(
        entry.replicas,
        Math.floor(headroomRunners / entry.containersPerPod),
      );
      if (fitReplicas >= 1) {
        return {
          containersPerPod: entry.containersPerPod,
          replicas: fitReplicas,
          packingAppIndex: entry.appIndex,
          packingRole: entry.role,
        };
      }
    }
  }

  // 2. When readPodPackingLimits is configured and the pool has uniform runnerResources (no slot overrides),
  // compute the packing plan automatically so direct scale operations also pack multi-container pods & replicas.
  const resources = pool.runnerResources;
  const hasUniformResources = Boolean(
    deps.readPodPackingLimits &&
    resources &&
    resources.overrides.length === 0 &&
    (resources.limits.cpuMillis !== undefined ||
      resources.limits.memoryMiB !== undefined ||
      resources.maxRunnersPerPod !== undefined),
  );
  if (!hasUniformResources || !resources) {
    return { containersPerPod: 1, replicas: 1 };
  }

  const planMaxRunners = Math.max(
    target,
    Math.min(
      limits.poolCeiling ?? target,
      limits.operatingMaximum ?? limits.poolCeiling ?? target,
    ),
  );
  const plan = await poolPackingPlan(step, planMaxRunners, podCeiling);
  if (
    !plan.ok ||
    (plan.runnersPerPod <= 1 &&
      plan.totalPods <= 1 &&
      plan.remainderRunners === 0)
  ) {
    return { containersPerPod: 1, replicas: 1 };
  }

  const existingPods: RunningPodState[] = [];
  for (const runner of live) {
    const c = runner.resourceLimits?.containersPerPod ?? 1;
    const r = runner.resourceLimits?.replicas ?? 1;
    const appIndex =
      runner.resourceLimits?.packingAppIndex ??
      plan.apps.find((a) => a.containersPerPod === c)?.index ??
      0;
    const role =
      runner.resourceLimits?.packingRole ??
      plan.apps.find((a) => a.index === appIndex)?.role ??
      "primary";
    for (let rep = 0; rep < r; rep++) {
      existingPods.push({
        podId: `${runner.runnerId}:${rep}`,
        appIndex,
        role,
        containers: Array.from({ length: c }, (_, idx) => ({
          runnerId: `${runner.runnerId}:${rep}:${idx}`,
          busy: false,
        })),
      });
    }
  }
  const scaleUp = selectPodsToScaleUp(
    plan,
    existingPods,
    Math.min(target, liveCapacity + headroomRunners),
  );
  const nextAction = scaleUp[0];
  if (!nextAction) return { containersPerPod: 1, replicas: 1 };
  const plannedApp = plan.apps.find((a) => a.index === nextAction.appIndex);
  if (!plannedApp) return { containersPerPod: 1, replicas: 1 };
  const fitReplicas = Math.min(
    nextAction.addReplicas,
    Math.floor(headroomRunners / plannedApp.containersPerPod),
  );
  if (fitReplicas < 1) return { containersPerPod: 1, replicas: 1 };
  return {
    containersPerPod: plannedApp.containersPerPod,
    replicas: fitReplicas,
    packingAppIndex: plannedApp.index,
    packingRole: plannedApp.role,
  };
}

async function scale(
  step: Stepper,
  restoreTo?: number,
): Promise<AdvanceResult> {
  const { deps, state, now } = step;
  const { pool } = state;
  const progress = state.operation.progress as ScaleProgress;
  const requested = state.operation.target as {
    runners?: unknown;
    shutdown?: boolean;
    fleetStop?: boolean;
    retireRunnerIds?: readonly string[];
  };
  const requestedTarget = restoreTo ?? progress.restoreTo ?? requested.runners;
  if (
    typeof requestedTarget !== "number" ||
    !Number.isSafeInteger(requestedTarget) ||
    requestedTarget < 0
  ) {
    return step.finish("needs_attention", "invalid-target");
  }
  if (progress.step === "retire") return continueRetirement(step, progress);
  if (progress.step === "smoke") return verifyUpgradeSmoke(step, progress);
  // An app already sent to Bunny still needs create and registration readback.
  if (
    pool.powerOff &&
    requested.shutdown !== true &&
    progress.step !== "create" &&
    progress.step !== "verify"
  ) {
    return step.finish("deferred", "pool-off");
  }
  const carry: Carried = {
    ...(progress.rollbackDigest
      ? { rollbackDigest: progress.rollbackDigest }
      : {}),
    ...(progress.restoreTo !== undefined
      ? { restoreTo: progress.restoreTo }
      : {}),
    ...(progress.thenRetire !== undefined
      ? { thenRetire: progress.thenRetire }
      : {}),
    ...(progress.successor !== undefined
      ? { successor: progress.successor }
      : {}),
    ...(progress.manualCleanup !== undefined
      ? { manualCleanup: progress.manualCleanup }
      : {}),
    ...(progress.replacePacking
      ? { replacePacking: progress.replacePacking }
      : {}),
  };
  const live = state.runners.filter(occupying);
  const liveCapacity = totalCapacity(live);
  const replacedCapacity = progress.replacePacking
    ? progress.replacePacking.containersPerPod *
      progress.replacePacking.replicas
    : 1;
  // If reconciliation removed the original, a create-first replacement only needs its steady size.
  const target =
    progress.thenRetire &&
    !state.runners.some(({ runnerId }) => runnerId === progress.thenRetire)
      ? Math.max(0, requestedTarget - replacedCapacity)
      : requestedTarget;
  const budgetShutdown = liveCapacity > target && requested.shutdown === true;
  if (budgetShutdown && progress.step !== "create") {
    const check = await leaseAndShutdownHold(
      deps.store,
      step.lease,
      pool.poolId,
    );
    if (!check.lease)
      return { nextAt: null, outcome: "lease-lost-before-dispatch" };
    if (!check.hold) return step.finish("deferred", "budget-shutdown-released");
    // Bind registered apps directly during shutdown, including any awaiting smoke proof.
    if (live.some(({ state }) => state === "ready" || state === "starting")) {
      const forced = forcedStopRunner(live);
      if (forced && (await forceStopping(step)))
        return forceRetirement(step, forced, { restoreTo: target });
      return chooseRetirement(step, live, "shutdown");
    }
  }
  // A person can choose to empty the pool after shutdown removed the original.
  // Drain an unverified app directly instead of promoting it from registration.
  if (
    target === 0 &&
    liveCapacity > 0 &&
    state.operation.kind === "scale" &&
    state.operation.initiatorType !== "system" &&
    (progress.step === undefined || progress.step === "verify") &&
    (progress.manualCleanup || live.some(({ state }) => state === "starting"))
  ) {
    const check = await leaseAndShutdownHold(
      deps.store,
      step.lease,
      pool.poolId,
    );
    if (!check.lease)
      return { nextAt: null, outcome: "lease-lost-before-dispatch" };
    if (check.hold) return step.finish("deferred", "budget-shutdown-active");
    return chooseRetirement(step, live, "manual-cleanup");
  }

  if (progress.step === "create") {
    const runner = state.runners.find(
      ({ runnerId }) => runnerId === progress.runnerId,
    );
    if (!runner) return step.finish("needs_attention", "runner-missing");
    if (runner.appId) {
      return step.wait(
        "verify",
        {
          step: "verify",
          runnerId: runner.runnerId,
          since: runner.registrationSince,
          ...carry,
        },
        now,
        "app-recorded",
      );
    }
    if (progress.dispatchPending) {
      // The previous step never committed permission to dispatch. Its old generation can no longer do so.
      await step.commit({
        phase: "inspect",
        progress: { ...carry },
        nextAt: now,
        outcome: "create-unsent",
        updateRunner: {
          runnerId: runner.runnerId,
          state: "deleted",
          deletedAt: now,
        },
      });
      return { nextAt: now, outcome: "create-unsent" };
    }
    // The create may or may not have reached Bunny. Look for the planned name.
    if (now < progress.sentAt + readbackDelayMs)
      return step.later(progress.sentAt + readbackDelayMs, "readback-pending");
    const readbackExpired = now >= progress.sentAt + createReadbackMs;
    let apps: Awaited<ReturnType<typeof deps.bunny.listApps>>;
    try {
      apps = (await deps.bunny.listApps()).filter(
        ({ name }) => name === runner.plannedName,
      );
    } catch (error) {
      return step.inventoryRetry(
        now + (readbackExpired ? reconcileMs : pollMs),
        error,
        readbackExpired,
      );
    }
    if (apps.length > 1)
      return step.finish("needs_attention", "duplicate-runner-apps", {
        uncertain: true,
      });
    if (apps.length === 1) {
      const acknowledgedAt = deps.now();
      const adopted = await step.adopt(
        runner.runnerId,
        apps[0]!.id,
        acknowledgedAt,
        {
          phase: "verify",
          progress: {
            step: "verify",
            runnerId: runner.runnerId,
            since: acknowledgedAt,
            ...carry,
          },
          nextAt: acknowledgedAt,
          outcome: "app-found",
        },
      );
      // An app with the planned name that another runner holds can't be this create's result.
      if (!adopted)
        return step.finish("needs_attention", "app-claimed-elsewhere", {
          uncertain: true,
        });
      return { nextAt: acknowledgedAt, outcome: "app-found" };
    }
    // An empty list cannot prove the create failed. Keep its reservation and keep reading back.
    if (readbackExpired)
      return step.finish("needs_attention", "create-unconfirmed", {
        uncertain: true,
      });
    return step.afterInventoryRead(now + pollMs, "readback-pending");
  }

  if (liveCapacity > target && requested.fleetStop === true) {
    const stop = await leaseAndFleetStop(deps.store, step.lease, pool.poolId);
    if (!stop.lease)
      return { nextAt: null, outcome: "lease-lost-before-dispatch" };
    if (!stop.hold) return step.finish("deferred", "fleet-stop-cleared");
    // Retire registered idle successors directly; registration does not substitute for smoke verification.
    if (!live.some(({ state }) => state === "creating")) {
      const forced = stop.force && forcedStopRunner(live);
      if (forced) return forceRetirement(step, forced, { restoreTo: target });
      return chooseRetirement(step, live, "fleet-stop");
    }
  }

  if (progress.step === "verify") {
    const runner = state.runners.find(
      ({ runnerId }) => runnerId === progress.runnerId,
    );
    if (!runner?.appId) return step.finish("needs_attention", "runner-missing");
    // A retry that was active before migration may already have selected a timed-out app.
    // Give up that old verification window even if the control loop recovered it meanwhile.
    if (runner.registrationTimeout || runner.state === "ready") {
      if (isReleaseUpgrade(state.operation))
        return step.finish("needs_attention", "registration-timeout");
      return step.wait(
        "inspect",
        carry,
        now,
        runner.registrationTimeout
          ? "registration-already-timed-out"
          : "registered",
      );
    }
    // The deadline holds even while Buildkite can't be read.
    if (now >= progress.since + registrationTimeoutMs) {
      return step.finish("needs_attention", "registration-timeout", {
        updateRunner: {
          runnerId: runner.runnerId,
          state: "starting",
          expectedState: "starting",
          registrationTimeout: isReleaseUpgrade(state.operation)
            ? "upgrade"
            : "scale",
        },
      });
    }
    // Persist changes to the diagnosis. A repeat only needs a fresh due
    // time, so a long outage does not add the same Activity event every poll.
    const retry = (outcome: string) =>
      progress.lastRegistrationOutcome === outcome
        ? step.later(now + pollMs, outcome)
        : step.wait(
            "verify",
            { ...progress, lastRegistrationOutcome: outcome },
            now + pollMs,
            outcome,
          );
    let registrations: Registration[];
    try {
      registrations = await step.routing.listRegistrations(deps, pool.queueId);
    } catch (error) {
      return retry(`registration-unknown-${errorKind(error)}`);
    }
    // Verify against the release the runner was created with, even if the pool changed pins.
    const release = runner.releaseVersion ?? pool.desiredVersion;
    const expectedAgents = runnerCapacity(runner);
    const matches = registrations.filter((registration) =>
      step.routing.isReady(registration, runner.appId, pool.queueKey, release),
    );
    const registered =
      matches.length >= expectedAgents ? matches[0] : undefined;
    if (registered) {
      const pins =
        runner.resourceLimits?.sidecarPins ?? pool.extraContainers ?? [];
      if (expectedAgents > 1 || pins.length > 0) {
        let failure: Awaited<ReturnType<typeof verifyRunnerDeployment>>;
        try {
          failure = await verifyRunnerDeployment(
            await deps.bunny.getOverview(runner.appId),
            { ...runner.resourceLimits, ...runner },
            matches,
            pins,
            (id) => deps.bunny.getApp(id),
          );
        } catch (error) {
          return retry(`containers-unknown-${errorKind(error)}`);
        }
        if (failure === "container-digest-mismatch")
          return step.finish("needs_attention", failure);
        if (failure) return retry(failure);
      }
      // Buildkite smoke targets a long-lived agent. A supervised successor
      // proves its identity through renewal and never exposes a Buildkite ID.
      if (isReleaseUpgrade(state.operation) && !isSupervisor(registered.id)) {
        if (matches.length !== expectedAgents || !registered.bunnyPodId)
          return retry("upgrade-smoke-pod-unknown");
        const target = {
          // Retiring the only runner first can require a second, distinct smoke job on rollback.
          requestId: progress.rollbackDigest
            ? runner.runnerId
            : state.operation.id,
          appId: runner.appId,
          podId: registered.bunnyPodId,
          queue: pool.queueKey,
          agentId: registered.id,
        };
        const smoke: SmokeProgress = {
          ...carry,
          step: "smoke",
          runnerId: runner.runnerId,
          target,
        };
        if (pool.powerOff)
          return deferSmokeReadback(
            step,
            { ...smoke, triggerPending: true, pausedForShutdown: true },
            "upgrade-smoke-pool-off",
          );
        if (runner.releaseDigest !== effectivePoolDigest(pool)) {
          return step.wait(
            "verify",
            { ...smoke, triggerPending: true },
            now,
            "upgrade-smoke-pin-changed",
          );
        }
        return startUpgradeSmoke(step, smoke, runner);
      }
      if (pool.powerOff) {
        return step.finish("deferred", "pool-off", {
          updateRunner: {
            runnerId: runner.runnerId,
            state: "ready",
            expectedState: "starting",
          },
        });
      }
      await step.commit({
        // A create-first replacement remembers its successor, whose health gates deleting the original.
        phase: "inspect",
        progress: {
          ...carry,
          ...(carry.thenRetire ? { successor: runner.runnerId } : {}),
        },
        nextAt: now,
        outcome: "registered",
        updateRunner: { runnerId: runner.runnerId, state: "ready" },
      });
      return { nextAt: now, outcome: "registered" };
    }
    return retry("registration-pending");
  }

  // Only pipeline our own acknowledged creates. An uncertain write, a replacement
  // or a runner inherited from an older operation must finish readback first.
  const pending = live
    .filter((r) => r.state === "starting" && !r.registrationTimeout)
    .sort((a, b) => a.registrationSince - b.registrationSince);
  const window = deps.parallelStarts ?? 1;
  const belongs = (r: EngineRunner) =>
    r.createRequestKey === state.operation.id + ":" + r.slot;
  const canOverlap =
    state.operation.kind === "scale" &&
    window > 1 &&
    liveCapacity < target &&
    pending.length < window &&
    pending.every(
      (r) =>
        r.appId &&
        belongs(r) &&
        now < r.registrationSince + registrationTimeoutMs,
    ) &&
    live.every(
      (r) =>
        r.state === "ready" ||
        (r.state === "starting" && !r.registrationTimeout),
    );

  // A timed-out app still counts toward the target and all ceilings. It
  // cannot block creating a different app in an otherwise free slot.
  const unverified = pending[0];
  if (unverified && !canOverlap) {
    const since = belongs(unverified) ? unverified.registrationSince : now;
    return step.wait(
      "verify",
      { step: "verify", runnerId: unverified.runnerId, since, ...carry },
      now,
      "verify-existing",
    );
  }
  if (live.some(({ state: runnerState }) => runnerState === "creating")) {
    return step.finish("needs_attention", "unattributed-create", {
      uncertain: true,
    });
  }
  // Occupancy can allow growth before every app is ready, but should not take
  // ready capacity away on a normal reduction while a registration is unresolved.
  if (
    liveCapacity >= target &&
    live.some(
      (runner) => runner.state === "starting" && runner.registrationTimeout,
    )
  ) {
    return step.finish("needs_attention", "registration-timeout");
  }
  if (liveCapacity > target) {
    return chooseRetirement(
      step,
      live,
      budgetShutdown ? "shutdown" : "ordinary",
    );
  }
  if ("spare" in requested) return step.finish("done", null);
  if (
    liveCapacity === target &&
    progress.thenRetire &&
    live.every(({ state: runnerState }) => runnerState === "ready")
  ) {
    // The successor is ready: retire the runner being replaced.
    const old = state.runners.find(
      ({ runnerId }) => runnerId === progress.thenRetire,
    );
    if (!old || old.state !== "ready" || !old.appId)
      return step.finish("done", null);
    const successor = live.find(
      ({ runnerId }) => runnerId === progress.successor,
    );
    if (
      isReleaseUpgrade(state.operation) &&
      successor &&
      successor.releaseDigest !== effectivePoolDigest(pool)
    ) {
      return (
        (await reverseUpgrade(step, successor, old)) ??
        step.finish("deferred", "upgrade-smoke-superseded")
      );
    }
    // A superseded replacement keeps both runners rather than starting a drain it couldn't finish.
    if (now >= state.operation.deadline)
      return step.finish("deferred", "deadline");
    return startRetirement(
      step,
      old,
      progress.successor !== undefined ? { successor: progress.successor } : {},
    );
  }
  if (liveCapacity === target) {
    return live.every(({ state: runnerState }) => runnerState === "ready")
      ? step.finish("done", null)
      : step.finish("deferred", "runners-not-ready");
  }
  if (now >= state.operation.deadline)
    return step.finish("deferred", "deadline");
  // Readbacks above still run with writes off. Only new mutations stop here.
  if (!deps.writesEnabled) return step.finish("deferred", "writes-disabled");
  if (!(await deps.authorized(state.operation)))
    return step.finish("deferred", "authorization-revoked");
  const stopped = await leaseAndFleetStop(deps.store, step.lease, pool.poolId);
  if (stopped.powerOff || stopped.hold)
    return step.finish(
      "deferred",
      stopped.powerOff ? "pool-off" : "fleet-stopped",
    );

  // A removed original cannot trigger another replacement on the next
  // pass. Keep its exact restoration target through transient admission failures.
  const restoringForced =
    state.operation.kind === "replace-runner" &&
    (state.operation.target as { force?: unknown }).force === true &&
    progress.restoreTo !== undefined &&
    !progress.thenRetire;
  const blocked = async (
    reason: string,
    extra: Partial<Pick<OperationStep, "updateRunner">> = {},
  ): Promise<AdvanceResult> => {
    if (
      !restoringForced &&
      (liveCapacity ||
        progress.restoreTo !== 1 ||
        !isReleaseUpgrade(state.operation))
    )
      return step.finish("deferred", reason, extra);
    const nextAt = Math.min(deps.now() + pollMs, state.operation.deadline);
    if (!extra.updateRunner && state.operation.errorCode === reason)
      return step.later(nextAt, reason);
    await step.commit({
      phase: "inspect",
      progress: carry,
      nextAt,
      outcome: reason,
      errorCode: reason,
      ...extra,
    });
    return { nextAt, outcome: reason };
  };

  // Admission: the request, the pool's Admin ceiling and Manager maximum, the
  // fleet ceiling and the account's application quota all have to allow one more.
  const { limits } = state;
  if (
    limits.applicationQuota === null ||
    limits.fleetCeiling === null ||
    limits.poolCeiling === null
  ) {
    return blocked("capacity-policy-missing");
  }
  const poolLimit = Math.min(
    target,
    limits.poolCeiling,
    limits.operatingMaximum ?? limits.poolCeiling,
  );
  if (liveCapacity >= poolLimit) return blocked("pool-ceiling");
  if (limits.fleetOccupied >= limits.fleetCeiling)
    return blocked("fleet-ceiling");
  const resolvedImage = resolvePoolRunnerImage(pool);
  if (!resolvedImage)
    return step.finish("needs_attention", "pool-image-missing");

  let apps: Awaited<ReturnType<typeof deps.bunny.listApps>>;
  try {
    apps = await deps.bunny.listApps();
  } catch (error) {
    // An incomplete inventory can't authorize an increase.
    return step.inventoryRetry(now + pollMs, error);
  }
  // A newly acknowledged app can be absent from the next inventory.
  if (apps.length + limits.pendingCreates >= limits.applicationQuota) {
    return blocked("application-quota");
  }
  const slot = nextRunnerSlot(state.runners);
  const plannedName = runnerName(pool.namePattern, slot);
  const plannedRegion = placementRegion(pool, live, progress.thenRetire);
  const resourceLimits = resolveRunnerLimits(pool.runnerResources, slot);
  const podCeiling = !deps.readPodCeiling
    ? defaultPodResourceCeiling
    : restoringForced && progress.replacePacking
      ? await deps.readPodCeiling("verified").catch(() => null)
      : await deps.readPodCeiling();
  if (!podCeiling) return blocked("replacement-packing-unknown");
  const packingStep = await resolveNextPackingStep(
    step,
    live,
    target,
    poolLimit,
    podCeiling,
  );
  if (typeof packingStep === "string") return blocked(packingStep);
  const { containersPerPod, replicas } = packingStep;
  const addingCapacity = containersPerPod * replicas;
  if (liveCapacity + addingCapacity > poolLimit) return blocked("pool-ceiling");
  if (limits.fleetOccupied + addingCapacity > limits.fleetCeiling)
    return blocked("fleet-ceiling");
  const podCombinedLimits: RunnerResourceLimits =
    containersPerPod > 1
      ? {
          ...(resourceLimits.cpuMillis !== undefined
            ? { cpuMillis: resourceLimits.cpuMillis * containersPerPod }
            : {}),
          ...(resourceLimits.memoryMiB !== undefined
            ? { memoryMiB: resourceLimits.memoryMiB * containersPerPod }
            : {}),
        }
      : resourceLimits;
  const layout = computePodHeadroom(
    {
      runnerLimits: podCombinedLimits,
      ...(pool.extraContainers !== undefined
        ? { extraContainers: pool.extraContainers }
        : {}),
      ...(pool.volumes !== undefined ? { volumes: pool.volumes } : {}),
    },
    podCeiling,
  );
  if (layout.issues.length > 0) {
    return step.finish("needs_attention", "pod-resource-limit-exceeded");
  }
  if (
    pool.remoteBuilder &&
    validateRemoteBuilder(pool.remoteBuilder).length > 0
  ) {
    return step.finish("needs_attention", "invalid-remote-builder");
  }
  const hasPackingMeta =
    containersPerPod > 1 ||
    replicas > 1 ||
    packingStep.packingAppIndex !== undefined;
  const storedLimits: StoredRunnerLimits = {
    ...resourceLimits,
    sidecarPins: (pool.extraContainers ?? []).map(({ name, image }) => ({
      name,
      image: { digest: image.digest },
    })),
    ...(hasPackingMeta
      ? {
          containersPerPod,
          replicas,
          ...(packingStep.packingAppIndex !== undefined
            ? { packingAppIndex: packingStep.packingAppIndex }
            : {}),
          ...(packingStep.packingRole !== undefined
            ? { packingRole: packingStep.packingRole }
            : {}),
        }
      : {}),
  };
  if (apps.some(({ name }) => name === plannedName)) {
    // An app the database doesn't know already has this name.
    return step.finish("needs_attention", "runner-name-taken");
  }

  // Decrypt before recording any intent: a token or sidecar secret that can't be opened is a
  // configuration problem, not an uncertain create.
  let agentToken: string;
  try {
    agentToken =
      pool.routingBackend === "buildkite"
        ? await deps.openAgentToken(pool.poolId, pool.encryptedAgentToken)
        : "";
  } catch {
    return step.finish("needs_attention", "agent-token-unreadable");
  }
  let resolvedExtraContainers: Parameters<
    EngineDependencies["bunnyWrite"]["createRunnerApp"]
  >[0]["extraContainers"];
  if (pool.extraContainers?.length) {
    try {
      resolvedExtraContainers = await Promise.all(
        pool.extraContainers.map(async (extra) => {
          let environment: Record<string, string> | undefined;
          if (extra.sealedEnvironment) {
            if (!deps.openContainerEnv)
              throw new Error("openContainerEnv-unavailable");
            environment = await deps.openContainerEnv(
              pool.poolId,
              extra.name,
              extra.sealedEnvironment,
            );
          } else if (
            extra.environment &&
            Object.keys(extra.environment).length > 0
          ) {
            environment = extra.environment;
          }
          return {
            name: extra.name,
            registryId: extra.registryId,
            image: extra.image,
            ...(environment && Object.keys(environment).length > 0
              ? { environment }
              : {}),
            cpuMillis: extra.cpuMillis,
            memoryMiB: extra.memoryMiB,
            ...(extra.readinessProbe
              ? { readinessProbe: extra.readinessProbe }
              : {}),
            ...(extra.volumeMounts?.length
              ? { volumeMounts: extra.volumeMounts }
              : {}),
          };
        }),
      );
    } catch {
      return step.finish("needs_attention", "container-env-unreadable");
    }
  }
  const remoteBuilderEnv: Record<string, string> = {};
  if (pool.remoteBuilder) {
    if (pool.remoteBuilder.sealedCredentials) {
      let unsealed: Record<string, string>;
      try {
        if (!deps.openRemoteBuilderCredentials)
          throw new Error("openRemoteBuilderCredentials-unavailable");
        unsealed = await deps.openRemoteBuilderCredentials(
          pool.poolId,
          pool.remoteBuilder.sealedCredentials,
        );
      } catch {
        return step.finish(
          "needs_attention",
          "remote-builder-credentials-unreadable",
        );
      }
      for (const [key, value] of Object.entries(unsealed)) {
        if (
          !isAllowedRemoteBuilderCredentialKey(key) ||
          typeof value !== "string" ||
          value.includes("\0")
        ) {
          return step.finish("needs_attention", "invalid-remote-builder");
        }
        remoteBuilderEnv[key] = value;
      }
    }
    if (pool.remoteBuilder.dockerHost)
      remoteBuilderEnv.DOCKER_HOST = pool.remoteBuilder.dockerHost;
    if (pool.remoteBuilder.buildkitHost)
      remoteBuilderEnv.BUILDKIT_HOST = pool.remoteBuilder.buildkitHost;
  }

  // Budgets: a hold, stale or missing usage under an enforcing budget, or too
  // little headroom for the runner's allowance stops the create. The commit
  // checks the same budget states and reserves the allowance.
  const runnerId = deps.newId();
  // A fresh token per runner, so replacing a runner rotates it and a deleted runner's stops working.
  const supervisor = pool.routingBackend !== "buildkite";
  const manager =
    supervisor && deps.telemetryUrl ? new URL(deps.telemetryUrl) : null;
  if (supervisor && manager?.protocol !== "https:")
    return step.finish("needs_attention", "runner-manager-url-required");
  const telemetry = deps.telemetryUrl ? mintRunnerToken() : null;
  // A concurrent control-loop evaluation can bump a budget's version between our read and the commit.
  // The commit is atomic, so re-read and re-admit at once instead of delaying the scale-up a full poll.
  let intentAt = 0;
  for (let attempt = 1; ; attempt++) {
    const budgets = await readBudgets(deps.store, [pool.poolId]);
    const { decision, admission } = admitRunner(
      budgets.fleet,
      budgets.pools.get(pool.poolId)!,
      deps.now(),
    );
    if (!admission)
      return blocked(`budget-${decision.fleet.denial ?? decision.pool.denial}`);
    // The dispatch window starts when the intent is recorded, not when the step began reading.
    intentAt = deps.now();
    // The reads above may have taken the operation past its deadline.
    if (intentAt >= state.operation.deadline)
      return step.finish("deferred", "deadline");
    try {
      const sizeLabel = deriveSizeLabel(resourceLimits);
      await step.commit({
        budget: admission,
        phase: "apply",
        progress: {
          step: "create",
          runnerId,
          sentAt: intentAt,
          dispatchPending: true,
          ...carry,
        },
        nextAt: intentAt + readbackDelayMs,
        uncertain: true,
        outcome: "create-intent",
        insertRunner: {
          runnerId,
          poolId: pool.poolId,
          slot,
          plannedName,
          plannedRegion,
          releaseDigest: resolvedImage.digest,
          releaseVersion: pool.desiredVersion,
          createRequestKey: `${state.operation.id}:${slot}`,
          createdAt: now,
          target,
          accountApps: apps.length,
          listedIds: apps.map((app) => app.id),
          ...(supervisor
            ? { credentialHash: telemetry!.hash }
            : telemetry?.hash !== undefined
              ? { telemetryTokenHash: telemetry.hash }
              : {}),
          ...(deps.telemetryUrl !== undefined
            ? { telemetryUrl: deps.telemetryUrl }
            : {}),
          resourceLimits: storedLimits,
          ...(sizeLabel ? { sizeLabel } : {}),
          configRevision: pool.configRevision,
          volumeGb: layout.totalVolumeGb * replicas,
        },
      });
      break;
    } catch (error) {
      // The transaction re-read the ceilings and quota, and one no longer allows this runner.
      if (error instanceof GuardFailedError && error.guard === "capacity")
        return blocked("capacity-limit");
      // A budget changed since it was read, or reservations used its headroom: evaluate again.
      if (error instanceof GuardFailedError && error.guard === "budget") {
        if (attempt < budgetCommitAttempts) continue;
        return step.later(deps.now() + pollMs, "budget-changed");
      }
      throw error;
    }
  }

  // Nothing was sent if this manager lost the lease or stalled past the dispatch window.
  // Check the budgets again just before the call: a hold latched since the intent withholds the create.
  // The intent's own reservation is already counted, so it is judged as no further increase. The lease,
  // dispatch window and deadline are checked after this read, which takes time too.
  const recheck = await readBudgets(deps.store, [pool.poolId]);
  const again = evaluatePoolBudgets(
    budgetStateOf(recheck.fleet),
    budgetStateOf(recheck.pools.get(pool.poolId)!),
    { nowMs: deps.now(), maxUsageAgeMs: budgetUsageMaxAgeMs },
    0,
  );
  const stop = await leaseAndFleetStop(deps.store, step.lease, pool.poolId);
  if (!stop.lease)
    return { nextAt: null, outcome: "lease-lost-before-dispatch" };
  if (stop.powerOff || stop.hold)
    return step.finish(
      "deferred",
      stop.powerOff ? "pool-off" : "fleet-stopped",
      { updateRunner: { runnerId, state: "deleted", deletedAt: deps.now() } },
    );
  const replan = async (outcome: string) => {
    await step.commit({
      phase: "inspect",
      progress: { ...carry },
      nextAt: deps.now(),
      outcome,
      updateRunner: { runnerId, state: "deleted", deletedAt: deps.now() },
    });
    return { nextAt: deps.now(), outcome };
  };
  if (deps.now() - intentAt >= dispatchWindowMs) return replan("dispatch-late");
  if (deps.now() >= state.operation.deadline) {
    // Withheld at the deadline: nothing was sent, so free the slot and stop.
    return step.finish("deferred", "deadline", {
      updateRunner: { runnerId, state: "deleted", deletedAt: deps.now() },
    });
  }
  if (!again.mayProceed) {
    return blocked(`budget-${again.fleet.denial ?? again.pool.denial}`, {
      updateRunner: { runnerId, state: "deleted", deletedAt: deps.now() },
    });
  }

  // Finish the provider reads before the final lease and placement check.
  const dispatchCeiling = deps.readPodCeiling
    ? await deps.readPodCeiling()
    : podCeiling;
  // Persist the transition before a write can leave the process. Older create intents without
  // dispatchPending already mean a request could have been sent and still require readback.
  await step.commit({
    phase: "apply",
    progress: { step: "create", runnerId, sentAt: intentAt, ...carry },
    nextAt: intentAt + readbackDelayMs,
    uncertain: true,
    outcome: "create-dispatch",
  });
  const finalStop = await leaseAndFleetStop(
    deps.store,
    step.lease,
    pool.poolId,
    state.operation.id,
  );
  if (!finalStop.lease)
    return { nextAt: null, outcome: "lease-lost-before-dispatch" };
  const dispatchAt = deps.now();
  const withheld = finalStop.powerOff
    ? "pool-off"
    : finalStop.hold
      ? "fleet-stopped"
      : dispatchAt - intentAt >= dispatchWindowMs
        ? "dispatch-late"
        : dispatchAt >= (finalStop.deadline ?? state.operation.deadline)
          ? "deadline"
          : null;
  if (withheld) {
    return step.finish("deferred", withheld, {
      updateRunner: { runnerId, state: "deleted", deletedAt: dispatchAt },
    });
  }

  // A concurrent setup save may have removed the chosen region since intent.
  if (finalStop.configRevision !== pool.configRevision)
    return replan("runner-configuration-changed");

  let appId: string;
  try {
    if (
      validatePodLayout(
        {
          runnerLimits: podCombinedLimits,
          ...(pool.extraContainers !== undefined
            ? { extraContainers: pool.extraContainers }
            : {}),
          ...(pool.volumes !== undefined ? { volumes: pool.volumes } : {}),
        },
        dispatchCeiling,
      ).length > 0
    ) {
      return step.finish("needs_attention", "pod-resource-limit-exceeded", {
        updateRunner: { runnerId, state: "deleted", deletedAt: deps.now() },
      });
    }
    const extraCpuMillis = (pool.extraContainers ?? []).reduce(
      (sum, entry) => sum + entry.cpuMillis,
      0,
    );
    const extraMemoryMiB = (pool.extraContainers ?? []).reduce(
      (sum, entry) => sum + entry.memoryMiB,
      0,
    );
    const jobCpuMillis =
      resourceLimits.cpuMillis ??
      (pool.extraContainers?.length
        ? dispatchCeiling.cpuMillis - extraCpuMillis
        : undefined);
    const jobMemoryMiB =
      resourceLimits.memoryMiB ??
      (pool.extraContainers?.length
        ? Math.floor(dispatchCeiling.memoryBytes / bytesPerMiB) - extraMemoryMiB
        : undefined);
    const created = await deps.bunnyWrite.createRunnerApp({
      name: plannedName,
      region: plannedRegion,
      registryId: resolvedImage.registryId,
      image: {
        namespace: resolvedImage.namespace,
        name: resolvedImage.name,
        tag: resolvedImage.tag,
        ...(resolvedImage.digest !== undefined
          ? { digest: resolvedImage.digest }
          : {}),
      },
      environment: {
        ...remoteBuilderEnv,
        ...step.routing.bootstrapEnvironment(
          agentToken,
          pool.queueKey,
          plannedName,
        ),
        ...(jobCpuMillis === undefined
          ? {}
          : { BK_BUNNY_JOB_CPU_MILLIS: String(jobCpuMillis) }),
        ...(jobMemoryMiB === undefined
          ? {}
          : { BK_BUNNY_JOB_MEMORY_MIB: String(jobMemoryMiB) }),
        ...(manager
          ? {
              MAGICKITES_MANAGER_URL: manager.origin,
              MAGICKITES_RUNNER_ID: runnerId,
              MAGICKITES_RUNNER_TOKEN: telemetry!.token,
            }
          : telemetry
            ? {
                BK_BUNNY_TELEMETRY_URL: deps.telemetryUrl!,
                BK_BUNNY_TELEMETRY_TOKEN: telemetry.token,
              }
            : {}),
      },
      terminationGracePeriodSeconds: deps.terminationGracePeriodSeconds,
      ...(containersPerPod > 1 ? { runnerContainers: containersPerPod } : {}),
      ...(replicas > 1 ? { replicas } : {}),
      ...(resolvedExtraContainers?.length
        ? { extraContainers: resolvedExtraContainers }
        : {}),
      ...(pool.volumes?.length ? { volumes: pool.volumes } : {}),
    });
    appId = created.id;
  } catch (error) {
    if (uncertainWrite(error) || !(error instanceof ProviderWriteError)) {
      // Keep the intent. The next step reads the account back before anything is sent again.
      return {
        nextAt: now + readbackDelayMs,
        outcome: `create-uncertain-${errorKind(error)}`,
      };
    }
    const released = {
      updateRunner: { runnerId, state: "deleted", deletedAt: now },
    };
    switch (error.kind) {
      case "quota":
        // Admit nothing more until an Admin enters the quota again.
        await latchApplicationQuota(deps.store, step.lease, now);
        return blocked("application-quota", released);
      case "rate-limited":
        await step.commit({
          phase: "inspect",
          progress: { ...carry },
          nextAt: now + (error.retryAfterMs ?? minute),
          outcome: "rate-limited",
          ...released,
        });
        return {
          nextAt: now + (error.retryAfterMs ?? minute),
          outcome: "rate-limited",
        };
      default:
        return step.finish("needs_attention", `create-${error.kind}`, released);
    }
  }
  // Persist each app ID before filling another slot. Once full, verify the
  // oldest first so later admissions never restart its registration clock.
  const fill =
    canOverlap &&
    liveCapacity + addingCapacity < target &&
    pending.length + 1 < window;
  const first = pending[0];
  const acknowledgedAt = deps.now();
  const nextAt = fill ? acknowledgedAt : acknowledgedAt + pollMs;
  const recorded = await step.adopt(runnerId, appId, acknowledgedAt, {
    phase: fill ? "inspect" : "verify",
    progress: fill
      ? carry
      : {
          step: "verify",
          runnerId: first?.runnerId ?? runnerId,
          since: first?.registrationSince ?? acknowledgedAt,
          ...carry,
        },
    nextAt,
    outcome: "created",
  });
  // Bunny returned an ID another runner already holds. Keep the intent fenced for an operator.
  if (!recorded)
    return step.finish("needs_attention", "app-claimed-elsewhere", {
      uncertain: true,
    });
  return { nextAt, outcome: "created" };
}

async function startUpgradeSmoke(
  step: Stepper,
  progress: SmokeProgress,
  runner: EngineRunner,
): Promise<AdvanceResult> {
  const { deps, state, operation, now } = step;
  if (
    !deps.upgradeSmoke ||
    !deps.writesEnabled ||
    !(await deps.authorized(operation))
  ) {
    if (operation.finishedAt !== null || progress.triggerPending) {
      return step.later(now + reconcileMs, "upgrade-smoke-trigger-withheld");
    }
    return step.wait(
      "verify",
      { ...progress, triggerPending: true },
      now + pollMs,
      "upgrade-smoke-trigger-withheld",
    );
  }
  let target = progress.target;
  if (progress.triggerPending) {
    // Only an unsent trigger can use a fresh registration. A sent build is read back against its committed target.
    let registrations: Registration[];
    try {
      registrations = await step.routing.listRegistrations(
        deps,
        state.pool.queueId,
      );
    } catch (error) {
      return step.later(
        now + reconcileMs,
        `upgrade-smoke-agent-read-${errorKind(error)}`,
      );
    }
    const release = runner.releaseVersion ?? state.pool.desiredVersion;
    const matches = registrations.filter((agent) =>
      step.routing.isReady(agent, target.appId, state.pool.queueKey, release),
    );
    const registered = matches[0];
    // A packed successor registers one agent per container, as its first verification required.
    if (matches.length !== runnerCapacity(runner) || !registered?.bunnyPodId)
      return step.later(now + reconcileMs, "upgrade-smoke-pod-unknown");
    target = {
      ...target,
      agentId: registered.id,
      podId: registered.bunnyPodId,
    };
  }
  const digest = runner.releaseDigest;
  const intentAt = deps.now();
  const resumed =
    operation.finishedAt !== null ||
    (progress.triggerPending && intentAt >= operation.deadline);
  const deadline = resumed
    ? intentAt + registrationTimeoutMs
    : operation.deadline;
  if (intentAt >= deadline)
    return step.finish("needs_attention", "upgrade-smoke-trigger-deadline");
  const {
    triggerPending: _tp,
    pausedForShutdown: _pfs,
    parkedForPinChange: _pfp,
    ...cleanProgress
  } = progress;
  const intended: SmokeProgress = { ...cleanProgress, target };
  const nextAt = intentAt + pollMs;
  await step.commit({
    phase: "verify",
    progress: intended,
    nextAt,
    uncertain: true,
    outcome: "upgrade-smoke-intent",
    ...(resumed
      ? {
          resumeUpgrade: {
            digest,
            deadline,
          },
        }
      : {}),
  });
  // A dropped response never resends the build. The stored request ID is its durable lookup key.
  const check = await leaseAndShutdownHold(
    deps.store,
    step.lease,
    state.pool.poolId,
    digest,
  ).catch(() => null);
  if (check && !check.lease)
    return { nextAt: null, outcome: "lease-lost-before-dispatch" };
  if (
    !check ||
    check.hold ||
    !check.pinMatches ||
    deps.now() >= Math.min(deadline, intentAt + dispatchWindowMs)
  ) {
    return step.wait(
      "verify",
      { ...intended, triggerPending: true },
      nextAt,
      "upgrade-smoke-trigger-withheld",
    );
  }
  try {
    await deps.upgradeSmoke.start(intended.target);
  } catch (error) {
    if (error instanceof ProviderWriteError && !error.details.uncertain) {
      return step.finish("needs_attention", `upgrade-smoke-${error.kind}`, {
        progress: intended,
        uncertain: true,
      });
    }
  }
  return { nextAt, outcome: "upgrade-smoke-intent" };
}

async function deferSmokeReadback(
  step: Stepper,
  progress: SmokeProgress,
  outcome: string,
  updateRunner?: OperationStep["updateRunner"],
): Promise<AdvanceResult> {
  const { operation, now } = step;
  const nextAt = now + reconcileMs;
  await step.commit({
    phase: operation.finishedAt === null ? "deferred" : operation.phase,
    finished: true,
    finishedAt: operation.finishedAt ?? now,
    errorCode: operation.finishedAt === null ? outcome : operation.errorCode,
    uncertain: false,
    progress,
    nextAt,
    outcome,
    ...(updateRunner !== undefined ? { updateRunner } : {}),
  });
  return { nextAt, outcome };
}

async function restoreSmokeReadback(
  step: Stepper,
  progress: SmokeProgress,
  outcome: string,
  updateRunner: OperationStep["updateRunner"],
): Promise<AdvanceResult> {
  const { operation, now } = step;
  const finished = operation.finishedAt !== null;
  const { pausedForShutdown: _pausedForShutdown, ...restoredProgress } =
    progress;
  await step.commit({
    phase: finished ? operation.phase : "verify",
    finished,
    ...(operation.finishedAt !== null
      ? { finishedAt: operation.finishedAt }
      : {}),
    errorCode: operation.errorCode,
    uncertain: finished || !progress.triggerPending,
    progress: restoredProgress,
    nextAt: now,
    outcome,
    ...(updateRunner !== undefined ? { updateRunner } : {}),
  });
  return { nextAt: now, outcome };
}

async function verifyUpgradeSmoke(
  step: Stepper,
  progress: SmokeProgress,
): Promise<AdvanceResult> {
  const { deps, state, now } = step;
  const { operation } = state;
  const runner = state.runners.find(
    ({ runnerId }) => runnerId === progress.runnerId,
  );
  const finished = operation.finishedAt !== null;
  if (!runner || !occupying(runner) || runner.appId !== progress.target.appId) {
    return finished
      ? step.reconciled(false, "upgrade-smoke-superseded")
      : step.finish("deferred", "upgrade-smoke-superseded");
  }
  const hold = await leaseAndShutdownHold(
    deps.store,
    step.lease,
    state.pool.poolId,
  ).catch(() => null);
  if (!hold) return step.later(now + reconcileMs, "budget-unknown");
  if (!hold.lease)
    return { nextAt: null, outcome: "lease-lost-before-dispatch" };
  if (hold.hold) {
    const outcome = state.pool.powerOff
      ? "upgrade-smoke-pool-off"
      : "upgrade-smoke-budget-shutdown";
    if (progress.pausedForShutdown)
      return step.later(now + reconcileMs, outcome);
    // Release the pool's capacity fence so it can drain. Keep the readback in case the hold is lifted first.
    return deferSmokeReadback(
      step,
      { ...progress, pausedForShutdown: true },
      outcome,
    );
  }
  if (runner.state === "draining" || runner.state === "deleting") {
    return step.later(now + reconcileMs, "upgrade-smoke-runner-retiring");
  }
  const updateRunner = {
    runnerId: runner.runnerId,
    state: "ready" as const,
    expectedState: runner.state,
  };
  const original = state.runners.find(
    ({ runnerId }) => runnerId === progress.thenRetire,
  );
  const pinned = runner.releaseDigest === effectivePoolDigest(state.pool);
  if (!pinned) {
    const rollback = await reverseUpgrade(step, runner, original, progress);
    if (rollback) return rollback;
    if (progress.triggerPending) {
      if (
        progress.thenRetire &&
        state.operationRunnerAppMissing &&
        (!finished || !progress.parkedForPinChange)
      ) {
        // Release the capacity slot but keep the successor's smoke work scheduled.
        // Scaling must not promote it from its registration alone.
        const unverified =
          runner.state === "starting"
            ? {
                runnerId: runner.runnerId,
                state: "starting",
                expectedState: "starting",
                registrationTimeout: "upgrade" as const,
              }
            : undefined;
        return deferSmokeReadback(
          step,
          { ...progress, parkedForPinChange: true },
          "upgrade-smoke-superseded",
          unverified,
        );
      }
      return step.later(now + reconcileMs, "upgrade-smoke-pin-changed");
    }
  }
  if (progress.triggerPending) return startUpgradeSmoke(step, progress, runner);
  let unavailable = deps.upgradeSmoke ? null : "upgrade-smoke-not-configured";
  const result = await deps.upgradeSmoke
    ?.read(progress.target)
    .catch((error: unknown) => {
      unavailable = `upgrade-smoke-read-${errorKind(error)}`;
      return null;
    });
  if (typeof result === "object" && result !== null) {
    // Prove the agent that ran the job, which may be a packed sibling of the one seen at dispatch.
    const agent = await step.routing
      .readRegistration(deps, result.agentId)
      .catch((error: unknown) => {
        unavailable = `upgrade-smoke-agent-read-${errorKind(error)}`;
        return null;
      });
    if (
      agent?.connectionState === "connected" &&
      agent.bunnyAppId === progress.target.appId &&
      agent.bunnyPodId === progress.target.podId &&
      agent.queue === progress.target.queue &&
      agent.runnerRelease ===
        (runner.releaseVersion ?? state.pool.desiredVersion)
    ) {
      if (!pinned) {
        return finished
          ? step.reconciled(false, "upgrade-smoke-superseded", { updateRunner })
          : step.finish("deferred", "upgrade-smoke-superseded", {
              updateRunner,
            });
      }
      if (finished && (!original?.appId || !occupying(original))) {
        return step.reconciled(false, "upgrade-smoke-passed", { updateRunner });
      }
      if (finished && original?.state !== "ready") {
        return step.later(now + reconcileMs, "upgrade-smoke-original-retiring");
      }
      await step.commit({
        phase: "inspect",
        progress: {
          restoreTo: progress.restoreTo,
          thenRetire: progress.thenRetire,
          successor: progress.thenRetire ? runner.runnerId : progress.successor,
          ...(progress.replacePacking
            ? { replacePacking: progress.replacePacking }
            : {}),
        },
        nextAt: now,
        outcome: "upgrade-smoke-passed",
        updateRunner,
        ...(finished
          ? {
              resumeUpgrade: {
                digest: runner.releaseDigest,
                deadline: now + retirementWindowMs,
              },
            }
          : {}),
      });
      return { nextAt: now, outcome: "upgrade-smoke-passed" };
    }
  }
  const waiting = unavailable ?? "upgrade-smoke-pending";
  if (finished) return step.later(now + reconcileMs, waiting);
  if (result === "failed" || now >= operation.deadline) {
    // Keep both apps protected from normal scale-down until proof arrives or an Admin changes the release.
    return step.finish(
      "needs_attention",
      result === "failed"
        ? "upgrade-smoke-failed"
        : (unavailable ?? "upgrade-smoke-unconfirmed"),
      { uncertain: true },
    );
  }
  return step.later(now + pollMs, waiting);
}

async function reverseUpgrade(
  step: Stepper,
  runner: EngineRunner,
  original?: EngineRunner,
  smoke?: SmokeProgress,
): Promise<AdvanceResult | null> {
  const { deps, state } = step;
  const digest = effectivePoolDigest(state.pool);
  if (
    !digest ||
    !runner.appId ||
    !deps.writesEnabled ||
    !(await deps.authorized(state.operation)) ||
    missingPilotGates(deps.verified).length
  )
    return null;
  const originalMissing =
    smoke?.parkedForPinChange &&
    smoke.triggerPending &&
    state.operationRunnerAppMissing;
  const restoreSingle = smoke?.restoreTo === 1 && !smoke.thenRetire;
  if (
    !restoreSingle &&
    !originalMissing &&
    (!original?.appId ||
      original.state !== "ready" ||
      (original.releaseDigest !== digest && !smoke?.triggerPending))
  )
    return null;
  // A retire-first rollback must recreate the previous release, as the original is already gone.
  return retireAbandonedSuccessor(
    step,
    runner,
    digest,
    original?.runnerId,
    runner.state === "starting" ? smoke : undefined,
  );
}

async function retireAbandonedSuccessor(
  step: Stepper,
  runner: EngineRunner,
  digest: string,
  successor?: string,
  unverifiedSmoke?: SmokeProgress,
): Promise<AdvanceResult> {
  const deadline = step.now + retirementWindowMs;
  const retirement = await bindRetirement(step, runner, false, deadline);
  if (retirement === "invalid") {
    if (!successor)
      return step.later(step.now + reconcileMs, "retirement-identity-invalid");
    return step.operation.finishedAt !== null
      ? step.reconciled(false, "retirement-identity-invalid")
      : step.finish("needs_attention", "retirement-identity-invalid");
  }
  if (retirement === "unknown" || isImageDrift(retirement))
    return step.later(
      step.now + reconcileMs,
      isImageDrift(retirement)
        ? "retirement-image-drift"
        : "upgrade-rollback-identity-unknown",
    );
  if (retirement === "absent") {
    const updateRunner = missingAppRunnerChange(runner, step.deps.now());
    return step.operation.finishedAt !== null
      ? step.reconciled(false, "runner-app-missing", { updateRunner })
      : step.finish("done", null, { updateRunner });
  }
  return commitRetirement(step, runner, retirement, {
    ...(successor !== undefined ? { successor } : {}),
    ...(unverifiedSmoke?.restoreTo === 1 ? { restoreTo: 1 } : {}),
    rollback: {
      digest,
      deadline,
      ...(unverifiedSmoke !== undefined ? { unverifiedSmoke } : {}),
    },
  });
}

function pauseNote(operationId: string): string {
  return `buildkite-magic-containers/operator/${operationId}`;
}

async function agentPause(step: Stepper): Promise<AdvanceResult> {
  const { deps, state, now } = step;
  const pausing = state.operation.kind === "pause-agent";
  const target = state.operation.target as {
    runnerId?: unknown;
    timeoutMinutes?: unknown;
  };
  const runner = state.runners.find(
    ({ runnerId }) => runnerId === target.runnerId,
  );
  const progress = state.operation.progress as AgentProgress;
  // An unsent pause or resume past its deadline never goes out, even during an outage.
  if (progress.step !== "sent" && now >= state.operation.deadline)
    return step.finish("deferred", "deadline");
  if (!runner?.appId || !occupying(runner))
    return step.finish("deferred", "runner-missing");
  // A runner being retired carries the drain's own pause, which the drain may later release.
  if (
    progress.step !== "sent" &&
    (runner.state === "draining" || runner.state === "deleting")
  ) {
    return step.finish("deferred", "runner-retiring");
  }

  let registrations: Registration[];
  try {
    registrations = (
      await step.routing.listRegistrations(deps, state.pool.queueId)
    ).filter(
      (registration) =>
        registration.bunnyAppId === runner.appId &&
        registration.queue ===
          (runner.previousQueue?.queueKey ?? state.pool.queueKey),
    );
  } catch {
    return step.later(now + pollMs, "registration-unknown");
  }
  if (progress.step === "sent") {
    // Read back an uncertain send before deciding anything else.
    const registration = registrations.find(
      ({ id }) => id === progress.agentId,
    );
    const status =
      registration &&
      (await step.routing.status(deps, registration).catch(() => null));
    if (
      status &&
      (pausing
        ? status.paused && status.pausedNote === pauseNote(state.operation.id)
        : !status.paused)
    ) {
      return step.finish("done", null);
    }
    if (now < progress.sentAt + pauseReadbackMs)
      return step.wait(
        "apply",
        progress,
        now + pollMs,
        "readback-pending",
        true,
      );
    return step.finish(
      "needs_attention",
      pausing ? "pause-unconfirmed" : "resume-unconfirmed",
      { uncertain: true },
    );
  }

  if (!deps.writesEnabled) return step.finish("deferred", "writes-disabled");
  if (!(await deps.authorized(state.operation)))
    return step.finish("deferred", "authorization-revoked");
  if (registrations.length !== 1)
    return step.finish("deferred", "registration-unknown");
  const registration = registrations[0]!;
  const timeoutMinutes =
    typeof target.timeoutMinutes === "number" ? target.timeoutMinutes : 60;
  const intentAt = deps.now();
  // The registration lookup may have taken the operation past its deadline.
  if (intentAt >= state.operation.deadline)
    return step.finish("deferred", "deadline");
  await step.commit({
    phase: "apply",
    progress: { step: "sent", agentId: registration.id, sentAt: intentAt },
    nextAt: intentAt + readbackDelayMs,
    uncertain: true,
    outcome: pausing ? "pause-intent" : "resume-intent",
  });
  const dispatch = await step.dispatchable(intentAt);
  if (dispatch === "lease-lost")
    return { nextAt: null, outcome: "lease-lost-before-dispatch" };
  // Withheld: nothing was sent, so the intent is cleared rather than read back.
  if (dispatch === "late") return step.finish("deferred", "dispatch-late");
  if (deps.now() >= state.operation.deadline)
    return step.finish("deferred", "deadline");
  try {
    if (pausing) {
      await step.routing.holdIntake(deps, registration.id, {
        note: pauseNote(state.operation.id),
        timeoutInMinutes: timeoutMinutes,
      });
    } else {
      await step.routing.releaseIntake(deps, registration.id);
    }
  } catch (error) {
    if (uncertainWrite(error) || !(error instanceof ProviderWriteError)) {
      return {
        nextAt: now + readbackDelayMs,
        outcome: `${pausing ? "pause" : "resume"}-uncertain`,
      };
    }
    if (error.kind === "conflict") {
      // Already paused, not paused, or not connected. Read it to say which.
      const status = await step.routing
        .status(deps, registration)
        .catch(() => null);
      if (status && status.paused === pausing)
        return step.finish("done", pausing ? "already-paused" : "not-paused");
      return step.finish("deferred", "agent-not-connected");
    }
    return step.finish(
      "needs_attention",
      `${pausing ? "pause" : "resume"}-${error.kind}`,
    );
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
  // A retirement that needed attention keeps reading back until it settles.
  if ((operation.progress as { step?: string }).step === "retire") {
    return continueRetirement(step, operation.progress as RetireProgress);
  }
  if ((operation.progress as { step?: string }).step === "smoke") {
    return verifyUpgradeSmoke(step, operation.progress as SmokeProgress);
  }
  if (operation.kind === "scale" || operation.kind === "replace-runner") {
    const pending = state.runners.find(
      (runner) => runner.state === "creating" && runner.appId === null,
    );
    if (!pending) {
      // Adoption resolves an ambiguous or missing create. Verify the exact
      // successor even if the original has disappeared since dispatch.
      const progress = operation.progress as ScaleProgress;
      if (
        operation.kind === "replace-runner" &&
        state.operationRunnerOnPreviousQueue &&
        progress.step === "create" &&
        progress.thenRetire === operation.runnerId &&
        state.runners.some(
          (r) =>
            r.runnerId === progress.runnerId &&
            r.createRequestKey === operation.id + ":" + r.slot &&
            r.state === "starting" &&
            r.appId &&
            !r.previousQueue,
        )
      )
        return scale(step);
      return step.reconciled(false, "resolved");
    }
    let apps: Awaited<ReturnType<typeof deps.bunny.listApps>>;
    try {
      apps = (await deps.bunny.listApps()).filter(
        ({ name }) => name === pending.plannedName,
      );
    } catch (error) {
      return step.inventoryRetry(now + reconcileMs, error);
    }
    // Several apps with one name need an operator to delete the extras.
    if (apps.length > 1) return step.reconciled(true, "duplicate-runner-apps");
    if (apps.length === 1) {
      const { operation: finished } = state;
      const adopted = await step.adopt(
        pending.runnerId,
        apps[0]!.id,
        deps.now(),
        {
          phase: finished.phase,
          progress: finished.progress,
          nextAt: now + reconcileMs,
          finished: true,
          finishedAt: finished.finishedAt!,
          errorCode: finished.errorCode,
          uncertain: true,
          outcome: "app-found",
        },
      );
      return adopted
        ? { nextAt: now + reconcileMs, outcome: "app-found" }
        : step.reconciled(true, "app-claimed-elsewhere");
    }
    return step.afterInventoryRead(now + reconcileMs, "readback-pending");
  }

  if (operation.kind === "pause-agent" || operation.kind === "resume-agent") {
    const progress = operation.progress as AgentProgress;
    if (progress.step !== "sent") return step.reconciled(false, "resolved");
    const pausing = operation.kind === "pause-agent";
    try {
      const registration = (
        await step.routing.listRegistrations(deps, state.pool.queueId)
      ).find(({ id }) => id === progress.agentId);
      const status =
        registration && (await step.routing.status(deps, registration));
      if (
        status &&
        (pausing
          ? status.paused && status.pausedNote === pauseNote(operation.id)
          : !status.paused)
      ) {
        return step.reconciled(false, "effect-confirmed");
      }
    } catch {
      return step.later(now + reconcileMs, "readback-unavailable");
    }
    if (now >= progress.sentAt + agentEffectWindowMs)
      return step.reconciled(false, "effect-absent");
    return step.reconciled(true, "readback-pending");
  }
  return step.reconciled(false, "resolved");
}

const retirementWindowMs = 6 * 60 * minute;
const powerDrainRetryMs = 5 * minute;
/**
 * The drain's pause expires on its own shortly after the retirement's
 * deadline. Once it surely has, an effect the readback could never confirm no
 * longer matters, and the fence is lifted.
 */
const pauseExpiryMarginMs = 15 * minute;
/** How long an accepted but unconfirmed delete may take before a still-running app counts as kept. */
const deleteSettleMs = 2 * 60 * minute;

async function drainGates(
  deps: EngineDependencies,
  operation: EngineOperation,
): Promise<DrainGates> {
  const authorized = await deps.authorized(operation);
  return {
    writesEnabled: deps.writesEnabled,
    registrationMappingVerified: deps.verified.has("registration-mapping"),
    perAgentPauseBarrierVerified: deps.verified.has("per-agent-pause-barrier"),
    pauseNoteAndExpiryVerified: deps.verified.has("pause-note-and-expiry"),
    resumeVerified: deps.verified.has("resume"),
    scopedDeleteVerified: deps.verified.has("scoped-delete"),
    retireAuthorized: authorized,
    cleanupAuthorized: authorized,
    // Shutdown intents arrive with the budget step.
    retainPauseForShutdown: false,
  };
}

/** Every runner in a packed pod must have the same image identity. Ignore sidecars. */
function runnerContainer<
  T extends { name: string; image: string; imageDigest: string | null },
>(containers: readonly T[], expected = 1): T | null {
  if (expected > 1) {
    const packed = containers.filter(({ name }) =>
      /^runner(-\d+)?$/.test(name),
    );
    const first = packed[0];
    if (!first || packed.length !== expected) return null;
    const names = new Set(packed.map(({ name }) => name));
    return packed.every(
      ({ image, imageDigest }, index) =>
        names.has(`runner-${index + 1}`) &&
        imageDigest === first.imageDigest &&
        repositoryOf(image) === repositoryOf(first.image),
    )
      ? first
      : null;
  }
  if (containers.length === 1) return containers[0] ?? null;
  const runners = containers.filter(({ name }) => name === "runner");
  return runners.length === 1 &&
    !containers.some(({ name }) => numberedRunnerName.test(name))
    ? (runners[0] ?? null)
    : null;
}

/** The image repository without a tag or digest, as an app's container reports it. */
export function repositoryOf(image: string): string {
  const withoutDigest = image.split("@", 1)[0]!;
  const colon = withoutDigest.indexOf(":", withoutDigest.lastIndexOf("/") + 1);
  return colon === -1 ? withoutDigest : withoutDigest.slice(0, colon);
}

/** The runner state that matches a retirement phase. */
function runnerStateFor(retirement: RetirementState): string {
  const { phase } = retirement;
  if (phase.kind === "done") return "deleted";
  if (phase.kind === "deferred" && !holdsEffect(retirement)) return "ready";
  if (
    phase.kind === "delete-readback" ||
    (phase.kind === "needs-attention" && phase.unresolved === "delete")
  ) {
    return "deleting";
  }
  return "draining";
}

/** Phases in which the drain may hold a pause or have a mutation in flight. */
function holdsEffect(retirement: RetirementState): boolean {
  if (retirement.phase.kind === "done") return false;
  return (
    !["inspect", "deferred"].includes(retirement.phase.kind) ||
    Boolean(
      retirement.siblings?.some(
        ({ pause, pendingRelease }) => pause || pendingRelease,
      ),
    )
  );
}

/**
 * One fresh observation of a retiring runner, from Bunny and Buildkite. It is
 * stamped with the time before the first read, the oldest of them. A read
 * that fails leaves its part unknown, which the drain decisions treat as a
 * reason to wait, never to act. Only Bunny's own 404 for the app, or
 * Buildkite's for the registration, counts as absence.
 */
async function observeDrain(
  deps: EngineDependencies,
  state: EngineState,
  retirement: RetirementState,
): Promise<DrainObservation> {
  const routing = routingBackendFor(state.pool, {
    runners: state.runners,
    store: deps.store,
  });
  const { plan } = retirement;
  const spare = (state.operation.target as { spare?: Spare }).spare;
  const observedAt = deps.now();

  const perPod =
    1 +
    (retirement.siblings?.filter(({ podId }) => podId === plan.podId).length ??
      0);
  const expectAbsent =
    retirement.phase.kind === "delete-readback" ||
    (retirement.phase.kind === "needs-attention" &&
      retirement.phase.unresolved === "delete");
  const readApp = async (): Promise<DrainObservation["app"]> => {
    let found: Awaited<ReturnType<EngineDependencies["bunny"]["getApp"]>>;
    let overviewResult: PromiseSettledResult<
      Awaited<ReturnType<EngineDependencies["bunny"]["getOverview"]>>
    >;
    if (expectAbsent) {
      try {
        found = await deps.bunny.getApp(plan.appId);
      } catch (error) {
        if (error instanceof ProviderError && error.kind === "not-found") {
          return { state: "absent", appId: plan.appId };
        }
        return { state: "unknown", appId: plan.appId };
      }
      if (!runnerContainer(found.containers, perPod))
        return { state: "unknown", appId: plan.appId };
      [overviewResult] = await Promise.allSettled([
        deps.bunny.getOverview(plan.appId),
      ]);
    } else {
      const [appResult, settledOverview] = await Promise.allSettled([
        deps.bunny.getApp(plan.appId),
        deps.bunny.getOverview(plan.appId),
      ]);
      if (appResult.status === "rejected") {
        if (
          appResult.reason instanceof ProviderError &&
          appResult.reason.kind === "not-found"
        ) {
          return { state: "absent", appId: plan.appId };
        }
        return { state: "unknown", appId: plan.appId };
      }
      found = appResult.value;
      overviewResult = settledOverview;
    }
    const container = runnerContainer(found.containers, perPod);
    if (container && overviewResult.status === "fulfilled") {
      const overview = overviewResult.value;
      return {
        state: "present",
        appId: found.id,
        name: found.name,
        repository: repositoryOf(container.image),
        digest: container.imageDigest ?? "",
        podIds: overview.regions.flatMap(({ pods }) =>
          pods.map(({ name }) => name),
        ),
        activeInstances: overview.activeInstances,
      };
    }
    return { state: "unknown", appId: plan.appId };
  };

  const readAgent = async (): Promise<{
    agent: DrainObservation["agent"];
    siblings: DrainObservation["agent"][];
    membership: DrainObservation["membership"];
    interveningFinish: boolean;
  }> => {
    let agent: DrainObservation["agent"] = {
      state: "unknown",
      agentId: plan.agentId,
    };
    let membership: DrainObservation["membership"] = {
      complete: false,
      matchingAgentIds: [],
    };
    let interveningFinish = false;
    let siblings: DrainObservation["agent"][] = [];
    try {
      const registrations = await routing.listRegistrations(
        deps,
        state.pool.queueId,
      );
      membership = {
        complete: true,
        matchingAgentIds: registrations
          .filter(({ bunnyAppId }) => bunnyAppId === plan.appId)
          .map(({ id }) => id),
      };
      const targetOnly = intermediatePause(retirement);
      const readMember = async ({
        agentId,
      }: {
        agentId: string;
      }): Promise<DrainObservation["agent"]> => {
        const listed = registrations.find(({ id }) => id === agentId);
        if (spare && listed && agentId === plan.agentId)
          interveningFinish =
            spareFinish(listed, observedAt) !== spare.finished;
        if (!listed || listed.connectionState !== "connected")
          return {
            state: await routing.readAbsentRegistrationState(deps, agentId),
            agentId,
          };
        const identity = {
          state: "connected" as const,
          agentId: listed.id,
          queueId: listed.queue ?? "",
          appTag: listed.bunnyAppId ?? "",
          podTag: listed.bunnyPodId ?? "",
          releaseTag: listed.runnerRelease ?? "",
        };
        if (targetOnly && agentId !== plan.agentId)
          return {
            ...identity,
            activity: "unknown",
            pause: { state: "unknown" },
          };
        const status = await routing.status(deps, listed).catch(() => null);
        if (!status || status.connectionState !== "connected")
          return { state: "unknown", agentId };
        return {
          ...identity,
          activity:
            status.activity.kind === "busy"
              ? "running"
              : status.activity.kind === "idle"
                ? "idle"
                : "unknown",
          pause: status.paused
            ? {
                state: "paused",
                note: status.pausedNote,
                expiresAt:
                  status.pausedAt && status.pausedTimeoutInMinutes !== null
                    ? Date.parse(status.pausedAt) +
                      status.pausedTimeoutInMinutes * minute
                    : null,
              }
            : { state: "unpaused" },
        };
      };
      [agent, siblings] = await Promise.all([
        readMember(plan),
        // A pause or resume readback needs just its target. Check every
        // registration for a new pause, a delete or confirmation of removal.
        retirement.siblings &&
        (retirement.phase.kind === "inspect" ||
          retirement.phase.kind === "drain" ||
          membership.matchingAgentIds.length === 0)
          ? Promise.all(retirement.siblings.map(readMember))
          : [],
      ]);
    } catch {
      membership = { complete: false, matchingAgentIds: [] };
    }
    return { agent, siblings, membership, interveningFinish };
  };

  const [app, read] = await Promise.all([readApp(), readAgent()]);
  let { agent, membership } = read;
  const { interveningFinish } = read;
  if (isSupervisor(plan.agentId)) {
    // The supervisor is bound to one app and one pod. Verify the original
    // pod against Bunny each time, including after a delete response is lost.
    if (app.state === "absent") {
      membership = { complete: true, matchingAgentIds: [] };
      agent = { state: "stopped", agentId: plan.agentId };
    } else if (
      agent.state === "connected" &&
      app.state === "present" &&
      app.podIds.length === 1
    ) {
      agent.podTag = app.podIds[0]!;
    }
  }

  const activityState = interveningFinish
    ? "active"
    : agent.state === "connected"
      ? agent.activity === "idle"
        ? "idle"
        : agent.activity === "unknown"
          ? "unknown"
          : "active"
      : "idle";
  // The runner's activity generation as the control loop last recorded it.
  const runner = state.runners.find(
    ({ runnerId }) => runnerId === plan.runnerId,
  );
  return {
    observedAt,
    app,
    agent,
    siblings: read.siblings,
    membership,
    activity: {
      scope: "runner",
      scopeId: plan.runnerId,
      generation: runner?.activityGeneration ?? plan.activityGeneration,
      state: activityState,
    },
  };
}

const defaultMemoryMiB = Math.floor(
  defaultPodResourceCeiling.memoryBytes / bytesPerMiB,
);
const cpuWeightUnit = 4_096;
const memoryWeightUnit = 1_000;

/**
 * Relative resource cost weight for an effective runner envelope. Omitted dimensions
 * are uncapped up to Bunny's default pod ceiling. Weighting aligns 1 core (1,000 cpuMillis)
 * with 4 GiB (4,096 MiB), matching Bunny's default CPU-to-RAM pricing and pod ceiling ratio.
 */
export function runnerResourceWeight(
  limits: RunnerResourceLimits | undefined,
): number {
  const cpuMillis = limits?.cpuMillis ?? defaultPodResourceCeiling.cpuMillis;
  const memoryMiB = limits?.memoryMiB ?? defaultMemoryMiB;
  return cpuMillis * cpuWeightUnit + memoryMiB * memoryWeightUnit;
}

/** Pick an idle runner (or whole idle packed pod) to retire: planned order, outdated release, highest resource envelope, then idle longest. */
async function chooseRetirement(
  step: Stepper,
  live: readonly EngineRunner[],
  mode: "ordinary" | "shutdown" | "manual-cleanup" | "fleet-stop" = "ordinary",
): Promise<AdvanceResult> {
  const { deps, state, now } = step;
  const shutdown = mode === "shutdown";
  const powerDrain = shutdown && state.pool.powerOff;
  const { spare, expires, retireRunnerIds } = state.operation.target as {
    spare?: Spare;
    expires?: number;
    retireRunnerIds?: readonly string[];
  };
  const plannedOrder =
    Array.isArray(retireRunnerIds) &&
    retireRunnerIds.length > 0 &&
    !shutdown &&
    mode === "ordinary"
      ? new Map(retireRunnerIds.map((id, index) => [id, index]))
      : null;
  const deadline = spare
    ? Math.min(expires ?? 0, state.operation.deadline)
    : state.operation.deadline;
  if (spare && deadline - now < minSpareWindowMs)
    return step.finish("deferred", "stale-surplus");
  const progress = {
    restoreTo: (state.operation.progress as ScaleProgress).restoreTo,
    manualCleanup: mode === "manual-cleanup" || undefined,
  } as const;
  const missing = missingPilotGates(deps.verified);
  if (missing.length) return step.finish("deferred", "retirement-not-verified");
  if (!deps.writesEnabled) return step.finish("deferred", "writes-disabled");
  if (!(await deps.authorized(state.operation)))
    return step.finish("deferred", "authorization-revoked");
  // Drift persists, so a scale-down it held up finishes with its digests.
  const { imageDrift: storedDrift } = state.operation.progress as Partial<
    ReturnType<typeof imageDriftProgress>
  >;
  if (now >= state.operation.deadline)
    return storedDrift
      ? step.finish("deferred", "retirement-image-drift", {
          progress: { imageDrift: storedDrift },
        })
      : step.finish("deferred", "deadline");
  // Another blocker replaces a drift diagnosis, so the deadline won't report stale digests.
  const wait = async (outcome: string): Promise<AdvanceResult> => {
    const nextAt = now + pollMs;
    if (!storedDrift) return step.later(nextAt, outcome);
    await step.commit({ phase: step.phase, progress, nextAt, outcome });
    return { nextAt, outcome };
  };
  let registrations: Registration[];
  try {
    registrations = await step.routing.listRegistrations(
      deps,
      state.pool.queueId,
    );
  } catch {
    return step.later(now + pollMs, "registration-unknown");
  }
  type Candidate = {
    runner: EngineRunner;
    registration: Registration;
    allRegistrations: Registration[];
  };
  const candidates: Candidate[] = [];
  const busy: Candidate[] = [];
  const eligible: Candidate[] = [];
  let coolingDown = false;
  for (const runner of live) {
    if (spare && runner.runnerId !== spare.runnerId) continue;
    if (plannedOrder && !plannedOrder.has(runner.runnerId)) continue;
    if (
      (runner.state !== "ready" &&
        !(mode !== "ordinary" && runner.state === "starting")) ||
      !runner.appId
    )
      continue;
    if (
      powerDrain &&
      runner.powerDrainRetryAt !== null &&
      runner.powerDrainRetryAt > now
    ) {
      coolingDown = true;
      continue;
    }
    const matches = registrations.filter(
      ({ bunnyAppId }) => bunnyAppId === runner.appId,
    );
    if (
      runner.state === "starting" &&
      matches.every(
        ({ connectionState }) =>
          connectionState === "disconnected" ||
          connectionState === "lost" ||
          connectionState === "stopped",
      )
    ) {
      // An authoritative 404 and no live registration let us settle the stored row without sending a delete.
      const absent = await deps.bunny.getApp(runner.appId).then(
        () => false,
        (error) => error instanceof ProviderError && error.kind === "not-found",
      );
      if (absent) {
        const nextAt = deps.now();
        await step.commit({
          phase: "inspect",
          progress,
          nextAt,
          outcome: "starting-app-absent",
          updateRunner: missingAppRunnerChange(runner, nextAt),
        });
        return { nextAt, outcome: "starting-app-absent" };
      }
    }
    const expectedAgents = runnerCapacity(runner);
    if (expectedAgents === 1) {
      // A drain binds to the registration's release tag, so one without it can't be retired safely.
      if (
        matches.length !== 1 ||
        matches[0]!.connectionState !== "connected" ||
        !matches[0]!.runnerRelease
      )
        continue;
      if (
        spare &&
        (runner.activityGeneration !== spare.generation ||
          matches[0]!.id !== spare.agentId ||
          spareFinish(matches[0]!, now) !== spare.finished)
      )
        return step.finish("deferred", "stale-surplus");
      eligible.push({
        runner,
        registration: matches[0]!,
        allRegistrations: [matches[0]!],
      });
    } else {
      // Packed multi-container app: every sibling agent must be connected with a release tag.
      const connected = matches.filter(
        (m) => m.connectionState === "connected" && Boolean(m.runnerRelease),
      );
      if (
        matches.length !== expectedAgents ||
        connected.length !== expectedAgents
      )
        continue;
      eligible.push({
        runner,
        registration: connected[0]!,
        allRegistrations: connected,
      });
    }
  }
  const flatRegistrations = eligible.flatMap((entry) => entry.allRegistrations);
  const flatStatuses: (RegistrationStatus | null)[] = new Array(
    flatRegistrations.length,
  ).fill(null);
  const missingIndices: number[] = [];
  const batchStatus = step.routing.batchStatus(deps);
  if (batchStatus && flatRegistrations.length > 1) {
    for (let offset = 0; offset < flatRegistrations.length; offset += 8) {
      const slice = flatRegistrations.slice(offset, offset + 8);
      try {
        const batch = await batchStatus(slice);
        for (let j = 0; j < slice.length; j++)
          flatStatuses[offset + j] = batch[j] ?? null;
      } catch {
        for (let j = 0; j < slice.length; j++) missingIndices.push(offset + j);
      }
    }
  } else {
    for (let i = 0; i < flatRegistrations.length; i++) missingIndices.push(i);
  }
  if (missingIndices.length > 0) {
    let cursor = 0;
    const workers = Math.min(6, missingIndices.length);
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (cursor < missingIndices.length) {
          const idx = missingIndices[cursor++]!;
          flatStatuses[idx] = await step.routing
            .status(deps, flatRegistrations[idx]!)
            .catch(() => null);
        }
      }),
    );
  }
  let statusOffset = 0;
  for (const entry of eligible) {
    const entryStatuses = flatStatuses.slice(
      statusOffset,
      statusOffset + entry.allRegistrations.length,
    );
    statusOffset += entry.allRegistrations.length;
    // A paused runner is never chosen, and a busy one only by a shutdown, once no runner is idle.
    // For packed multi-container pods, ALL sibling containers must be idle for ordinary spin-down!
    if (entryStatuses.some((status) => !status || status.paused)) continue;
    if (entryStatuses.every((status) => status!.activity.kind === "idle")) {
      candidates.push(entry);
    } else if (
      entryStatuses.some((status) => status!.activity.kind === "busy")
    ) {
      busy.push(entry);
    }
  }
  // A pause, a busy agent or missing identity invalidates this particular idle proof.
  // Never reuse it if the same registration becomes available again between passes.
  if (spare && !candidates.length)
    return step.finish("deferred", "stale-surplus");
  if (!candidates.length && !(shutdown && busy.length)) {
    return wait(coolingDown ? "pool-power-drain-backoff" : "no-idle-runner");
  }
  // Runners on an older release go first: by image digest, as the control loop's upgrades judge it.
  const expectedDigest = effectivePoolDigest(state.pool);
  const current = (candidate: Candidate) =>
    (
      expectedDigest
        ? candidate.runner.releaseDigest === expectedDigest
        : candidate.registration.runnerRelease === state.pool.desiredVersion
    )
      ? 1
      : 0;
  const idleSince = (candidate: Candidate) =>
    Math.max(
      ...candidate.allRegistrations.map((reg) =>
        reg.lastJobFinishedAt ? Date.parse(reg.lastJobFinishedAt) : 0,
      ),
    );
  const costWeight = (candidate: Candidate) =>
    runnerResourceWeight(
      candidate.runner.resourceLimits ??
        resolveRunnerLimits(state.pool.runnerResources, candidate.runner.slot),
    );
  const compare = (a: Candidate, b: Candidate) => {
    if (plannedOrder) {
      const aOrder =
        plannedOrder.get(a.runner.runnerId) ?? Number.MAX_SAFE_INTEGER;
      const bOrder =
        plannedOrder.get(b.runner.runnerId) ?? Number.MAX_SAFE_INTEGER;
      if (aOrder !== bOrder) return aOrder - bOrder;
    }
    return (
      Number(a.runner.state === "starting") -
        Number(b.runner.state === "starting") ||
      current(a) - current(b) ||
      costWeight(b) - costWeight(a) ||
      idleSince(a) - idleSince(b) ||
      b.runner.slot - a.runner.slot
    );
  };
  candidates.sort(compare);
  // If no idle runner can be bound, shutdown can pause a busy runner while its job finishes.
  if (shutdown) candidates.push(...busy.sort(compare));
  // Take the best runner that can be bound; one whose identity can't be read is left untouched.
  let drifted: ReturnType<typeof imageDriftProgress> | undefined;
  for (const candidate of candidates) {
    const { runner } = candidate;
    const carryProgress = {
      ...(progress.restoreTo !== undefined
        ? { restoreTo: progress.restoreTo }
        : {}),
      ...(progress.manualCleanup !== undefined
        ? { manualCleanup: progress.manualCleanup }
        : {}),
    };
    const bound = await bindRetirement(step, runner, shutdown, deadline);
    if (
      spare &&
      (deadline - deps.now() < minSpareWindowMs ||
        (typeof bound !== "string" && bound.plan.agentId !== spare.agentId))
    ) {
      return step.finish("deferred", "stale-surplus");
    }
    if (bound === "absent") {
      const nextAt = deps.now();
      await step.commit({
        phase: "inspect",
        progress,
        nextAt,
        outcome: "runner-app-missing",
        updateRunner: missingAppRunnerChange(runner, nextAt),
      });
      return { nextAt, outcome: "runner-app-missing" };
    }
    if (typeof bound !== "string")
      return commitRetirement(step, runner, bound, carryProgress);
    if (isImageDrift(bound)) drifted ??= imageDriftProgress(runner, bound);
  }
  if (drifted) {
    // Keep waiting for a runner that can be bound, and show why this one can't.
    const nextAt = now + pollMs;
    if (
      storedDrift?.recorded === drifted.imageDrift.recorded &&
      storedDrift.live === drifted.imageDrift.live
    )
      return step.later(nextAt, "retirement-image-drift");
    await step.commit({
      phase: step.phase,
      progress: { ...progress, ...drifted },
      nextAt,
      outcome: "retirement-image-drift",
    });
    return { nextAt, outcome: "retirement-image-drift" };
  }
  return wait("retirement-identity-unknown");
}

/** Check the original app even if its agents have gone or the limits service is down.
 * Only a still-present, owned app can go back through the normal dispatch checks. */
async function readForcedDelete(
  step: Stepper,
  intent: ForcedDelete,
): Promise<AdvanceResult | null> {
  const { state, operation, deps, now } = step;
  const finished = operation.finishedAt !== null;
  const stopping = operation.kind === "scale";
  const { readSourceNext, ...pending } = intent;
  const accepted = acceptedSources(intent);
  // Each accepted source still reserves its queue. Dispatch the rest of
  // a forced stop before waiting on asynchronous Bunny deletion.
  if (
    stopping &&
    !finished &&
    !readSourceNext &&
    intent.forcedRestore?.restoreTo === 0 &&
    now < operation.deadline
  ) {
    const other = forcedStopRunner(
      state.runners.filter(
        (runner) =>
          !accepted.some(
            (source) =>
              source.acceptedSourceRunner === runner.runnerId ||
              source.forcedDeleteApp === runner.appId,
          ),
      ),
    );
    if (other && (await forceStopping(step)) && deps.now() < operation.deadline)
      return forceRetirement(step, other, { restoreTo: 0 });
  }
  // Poll one source per pass. A delayed first app must not hold later
  // reservations after those apps disappear, even during reconciliation.
  const [current, next, ...rest] = accepted;
  const remaining = next && { ...pending, ...next, otherSources: rest };
  const rotated = remaining &&
    current && { ...remaining, otherSources: [...rest, current] };
  const runner = state.runners.find(
    ({ runnerId }) =>
      runnerId === (intent.acceptedSourceRunner ?? operation.runnerId),
  );
  const app = await deps.bunny
    .getApp(intent.forcedDeleteApp)
    .catch((error: unknown) =>
      errorKind(error) === "not-found" ? null : undefined,
    );
  if (app !== null) {
    if (finished) {
      // A late registration cannot revoke an accepted removal. Clearing
      // its fence would let this failed app replace the source before the
      // provider finishes deleting it.
      if (
        !(
          intent.acceptedSourceRunner && removingFailedQueueSuccessor(operation)
        ) &&
        now >= operation.deadline + deleteSettleMs &&
        app &&
        runner &&
        runner.appId === intent.forcedDeleteApp &&
        runner.plannedName === app.name &&
        app.id === runner.appId
      ) {
        const registrations = await step.routing
          .listRegistrations(deps, state.pool.queueId)
          .catch(() => null);
        if (
          registrations?.some((registration) =>
            step.routing.isReady(
              registration,
              runner.appId,
              runner.previousQueue?.queueKey ?? state.pool.queueKey,
              runner.releaseVersion ?? state.pool.desiredVersion,
            ),
          )
        )
          return step.reconciled(!!remaining, "retirement-expired", {
            progress: remaining ?? {},
          });
      }
      return step.reconciled(true, "forced-delete-unconfirmed", {
        progress: rotated ?? intent,
      });
    }
    if (now >= operation.deadline)
      return step.finish("needs_attention", "forced-delete-unconfirmed");
    if (rotated || readSourceNext)
      return step.wait(
        step.phase,
        rotated ?? pending,
        readSourceNext ? now : now + pollMs,
        "forced-delete-unconfirmed",
        true,
      );
    if (intent.acceptedSourceRunner)
      return step.later(now + pollMs, "forced-delete-unconfirmed");
    if (!app) return step.later(now + pollMs, "retirement-identity-unknown");
    if (
      !runner ||
      runner.appId !== app.id ||
      runner.plannedName !== app.name ||
      (!forcedReplacement(operation, runner) &&
        !removingFailedQueueSuccessor(operation))
    )
      return step.finish("needs_attention", "retirement-identity-invalid");
    return null;
  }
  const change =
    runner && runner.appId === intent.forcedDeleteApp
      ? { updateRunner: missingAppRunnerChange(runner, deps.now()) }
      : {};
  if (stopping && finished)
    return step.reconciled(!!remaining, "forced-retirement", {
      progress: remaining ?? {},
      ...change,
    });
  if (!intent.forcedRestore)
    return finished
      ? step.reconciled(false, "forced-retirement", change)
      : step.finish("done", null, change);
  // The uncertain operation still owns the capacity slot. Resume only
  // the missing successor, through normal scale authorization and admission.
  const nextAt = deps.now();
  await step.commit({
    phase: "inspect",
    forcedRestoreDeadline: stopping
      ? operation.deadline
      : Math.max(operation.deadline, nextAt + registrationTimeoutMs),
    progress: remaining ?? intent.forcedRestore,
    uncertain: !!remaining,
    outcome: "forced-retirement",
    nextAt,
    ...change,
  });
  return { nextAt, outcome: "forced-retirement" };
}

/** `retire-runner` and `replace-runner` act on the runner named in the operation. */
async function retireOne(step: Stepper): Promise<AdvanceResult> {
  const { state, now } = step;
  const progress = state.operation.progress as ScaleProgress;
  if (progress.step === "retire") return continueRetirement(step, progress);
  if (
    progress.restoreTo !== undefined ||
    progress.step === "create" ||
    progress.step === "verify" ||
    progress.step === "smoke"
  ) {
    // A create-first replacement grows the pool by one; a retire-first one grows it back.
    return scale(step, progress.restoreTo);
  }
  if (
    state.operation.kind === "retire-runner" &&
    state.operationRunnerAppMissing
  )
    return step.finish("done", null);
  if (state.pool.powerOff && state.operation.kind === "replace-runner")
    return step.finish("deferred", "pool-off");
  if (now >= state.operation.deadline)
    return step.finish("deferred", "deadline");
  const runnerId = (state.operation.target as { runnerId?: unknown }).runnerId;
  const runner = state.runners.find(
    (candidate) => candidate.runnerId === runnerId,
  );
  // A confirmed cleanup must never degrade into a normal retirement if late
  // registration (or a different rollout) has made the target ineligible.
  if (
    (state.operation.target as { removeFailedQueueSuccessor?: unknown })
      .removeFailedQueueSuccessor === true
  ) {
    if (
      !removingFailedQueueSuccessor(state.operation) ||
      state.pool.routingBackend !== "buildkite" ||
      !runner?.failedQueueSuccessor ||
      state.operation.runnerId !== runner.runnerId
    )
      return step.finish("deferred", "runner-not-ready");
    return forceRetirement(step, runner, { failedQueueSuccessor: true });
  }
  // An operator can drain a failed upgrade successor without promoting it past the smoke gate.
  const retireTimedOutUpgrade =
    state.operation.kind === "retire-runner" &&
    state.operation.initiatorType === "github" &&
    runner?.state === "starting" &&
    runner.registrationTimeout === "upgrade";
  if (!runner?.appId || (runner.state !== "ready" && !retireTimedOutUpgrade))
    return step.finish("deferred", "runner-not-ready");
  const missing = missingPilotGates(step.deps.verified);
  if (missing.length) return step.finish("deferred", "retirement-not-verified");
  if (!step.deps.writesEnabled)
    return step.finish("deferred", "writes-disabled");
  if (!(await step.deps.authorized(state.operation)))
    return step.finish("deferred", "authorization-revoked");
  const target = state.operation.target as {
    shutdown?: boolean;
    fleetStop?: boolean;
    recoveryLane?: string;
  };
  if (
    isReleaseUpgrade(state.operation) &&
    state.pool.routingBackend === "buildkite"
  ) {
    if (!step.deps.upgradeSmoke)
      return step.finish("deferred", "upgrade-smoke-not-configured");
    const compatible = await step.deps.upgradeSmoke
      .matchesCluster(state.pool.clusterId)
      .catch(() => null);
    if (compatible === null)
      return step.later(now + pollMs, "upgrade-smoke-pipeline-unavailable");
    if (!compatible)
      return step.finish("deferred", "upgrade-smoke-cluster-mismatch");
  }
  if (
    state.operation.initiatorType === "system" &&
    state.operation.kind === "retire-runner" &&
    (target.shutdown === true || target.fleetStop === true)
  ) {
    if (target.shutdown) {
      const check = await leaseAndShutdownHold(
        step.deps.store,
        step.lease,
        state.pool.poolId,
      );
      if (!check.lease)
        return { nextAt: null, outcome: "lease-lost-before-dispatch" };
      if (!check.hold)
        return step.finish("deferred", "budget-shutdown-released");
    } else {
      const stop = await leaseAndFleetStop(
        step.deps.store,
        step.lease,
        state.pool.poolId,
      );
      if (!stop.lease)
        return { nextAt: null, outcome: "lease-lost-before-dispatch" };
      if (!stop.hold) return step.finish("deferred", "fleet-stop-cleared");
    }
    const bound = await bindRetirement(
      step,
      runner,
      target.shutdown === true && target.recoveryLane !== "idle",
    );
    if (bound === "absent")
      return step.finish("done", null, {
        updateRunner: missingAppRunnerChange(runner, step.deps.now()),
      });
    if (isImageDrift(bound)) return deferImageDrift(step, runner, bound);
    if (typeof bound === "string")
      return step.finish("deferred", "retirement-identity-unknown");
    return commitRetirement(step, runner, bound);
  }
  if (state.operation.kind === "replace-runner") {
    const { deps } = step;
    // Preflight the original before creating anything: a pause someone else
    // holds makes it ineligible, and the pool keeps its size.
    let registrations: Registration[];
    let apps: Awaited<ReturnType<typeof deps.bunny.listApps>>;
    try {
      registrations = (
        await step.routing.listRegistrations(deps, state.pool.queueId)
      ).filter(({ bunnyAppId }) => bunnyAppId === runner.appId);
    } catch {
      return step.later(now + pollMs, "replacement-preflight-unknown");
    }
    try {
      apps = await deps.bunny.listApps();
    } catch (error) {
      return step.inventoryRetry(now + pollMs, error);
    }
    // The original must be identifiable and its pause state known before a successor is created;
    // otherwise both apps could be left running when the drain later declines.
    const expectedAgents = runnerCapacity(runner);
    const preflightRegs =
      expectedAgents === 1
        ? registrations
        : registrations.filter((reg) => reg.connectionState === "connected");
    if (
      registrations.length !== expectedAgents ||
      preflightRegs.length !== expectedAgents
    ) {
      return step.afterInventoryRead(
        now + pollMs,
        "replacement-preflight-unknown",
      );
    }
    const statuses = await Promise.all(
      preflightRegs.map((reg) =>
        step.routing.status(deps, reg).catch(() => null),
      ),
    );
    if (statuses.some((status) => !status)) {
      return step.afterInventoryRead(
        now + pollMs,
        "replacement-preflight-unknown",
      );
    }
    if (
      !forcedReplacement(state.operation, runner) &&
      statuses.some((status) => status!.paused)
    ) {
      return step.finish("deferred", "retirement-pre-existing-pause");
    }
    // A successor created before the drain declines a drifted original would leave both running.
    if (!forcedReplacement(state.operation, runner)) {
      const app = await deps.bunny.getApp(runner.appId).catch(() => null);
      const container =
        app &&
        runnerContainer(
          app.containers,
          runner.resourceLimits?.containersPerPod ?? 1,
        );
      const drift = imageDrift(
        runner,
        state.pool,
        container?.imageDigest ?? null,
        registrations,
      );
      if (drift) return deferImageDrift(step, runner, drift);
    }
    const occupied = totalCapacity(state.runners.filter(occupying));
    const { steady, queueSuccessor } = state.operation.target as {
      steady?: number;
      queueSuccessor?: string;
    };
    // A counted target can have absorbed an earlier replacement. In that
    // case the source still needs a new spare before it can retire.
    if (
      runner.previousQueue &&
      (steady === undefined || occupied - expectedAgents >= steady)
    ) {
      const pairs = await readyQueueReplacements(
        deps.store,
        state.pool.poolId,
        runner.runnerId,
      );
      if (pairs.length) {
        // Bind a loop retry to its observed pair. For a manual retry, try
        // matching spares in order within one health-check window.
        const before = deps.now() + dispatchWindowMs;
        const tryPair = async (index: number): Promise<AdvanceResult> => {
          const successor = pairs[index]?.successor;
          if (!successor) return step.finish("deferred", "successor-unhealthy");
          const next = state.runners.find((r) => r.runnerId === successor);
          const blocker =
            next && runnerCapacity(next) === expectedAgents
              ? await successorBlocker(deps, state, successor, before)
              : "successor-unhealthy";
          if (!blocker) return startRetirement(step, runner, { successor });
          return !queueSuccessor &&
            index + 1 < pairs.length &&
            deps.now() < before
            ? tryPair(index + 1)
            : step.finish("deferred", blocker);
        };
        const index = queueSuccessor
          ? pairs.findIndex((pair) => pair.successor === queueSuccessor)
          : 0;
        return tryPair(index);
      }
    }
    if (queueSuccessor) return step.finish("deferred", "successor-unhealthy");
    const { limits } = state;
    const poolLimit = Math.min(
      limits.poolCeiling ?? 0,
      limits.operatingMaximum ?? limits.poolCeiling ?? 0,
    );
    // The account quota counts too: a full account needs the original's app slot back first.
    const quotaRoom =
      limits.applicationQuota !== null &&
      apps.length + limits.pendingCreates < limits.applicationQuota;
    const createFirst =
      !step.pendingForcedDelete &&
      occupied + expectedAgents <= poolLimit &&
      limits.fleetCeiling !== null &&
      limits.fleetOccupied + expectedAgents <= limits.fleetCeiling &&
      quotaRoom;
    const previous = runnerPackingStep(runner);
    const replacePacking =
      previous &&
      (await replacementPacking(
        step,
        previous,
        createFirst ? {} : { retiringId: runner.runnerId },
      ));
    if (typeof replacePacking === "string")
      return step.finish("deferred", replacePacking);
    if (createFirst) {
      // Headroom allows the successor first, so healthy capacity never dips.
      await step.commit({
        phase: "inspect",
        progress: {
          restoreTo: occupied + expectedAgents,
          thenRetire: runner.runnerId,
          ...(replacePacking ? { replacePacking } : {}),
        },
        nextAt: now,
        outcome: "replacement-first",
      });
      return { nextAt: now, outcome: "replacement-first" };
    }
    // An automatic refresh never dips below the pool's size; it waits for headroom. An upgrade whose release
    // change accepted reduced capacity retires first instead.
    const retireFirst =
      (state.operation.target as { retireFirst?: unknown }).retireFirst ===
      true;
    if (
      runner.previousQueue ||
      (state.operation.initiatorType === "system" && !retireFirst)
    )
      return step.finish(
        "deferred",
        !quotaRoom && isReleaseUpgrade(state.operation)
          ? "application-quota"
          : "replacement-headroom",
      );
    if (
      state.operation.initiatorType === "system" ||
      isReleaseUpgrade(state.operation)
    ) {
      // A budget that would refuse the successor keeps the original instead of deleting it.
      const budgets = await readBudgets(deps.store, [state.pool.poolId]);
      const { decision, admission } = admitRunner(
        budgets.fleet,
        budgets.pools.get(state.pool.poolId)!,
        deps.now(),
      );
      if (!admission)
        return step.finish(
          "deferred",
          `budget-${decision.fleet.denial ?? decision.pool.denial}`,
        );
    }
    // Retiring first helps only if the original's slot then admits the successor under every limit a
    // create checks. A latched quota or a ceiling lowered below the pool's size wouldn't, and the pool
    // would just lose the runner.
    if (
      limits.applicationQuota === null ||
      apps.length - 1 + limits.pendingCreates >= limits.applicationQuota
    ) {
      return step.finish("deferred", "application-quota");
    }
    if (
      limits.fleetCeiling === null ||
      limits.fleetOccupied > limits.fleetCeiling
    )
      return step.finish("deferred", "fleet-ceiling");
    if (occupied > poolLimit) return step.finish("deferred", "pool-ceiling");
    // Without headroom, a person's replacement retires first and creates after: capacity dips meanwhile.
    return startRetirement(step, runner, {
      restoreTo: occupied,
      ...(replacePacking !== undefined ? { replacePacking } : {}),
      inventoryRead: true,
    });
  }
  return startRetirement(step, runner);
}

type ImageDrift = `image-drift:${string}`;

function isImageDrift(bound: unknown): bound is ImageDrift {
  return typeof bound === "string" && bound.startsWith("image-drift:");
}

/**
 * An image changed outside MagicKites can't match the runner's recorded pin
 * again. It is still the runner's when the app and every agent run the pool's
 * release; otherwise its live digest is reported.
 */
function imageDrift(
  runner: EngineRunner,
  pool: EngineState["pool"],
  live: string | null,
  registrations: readonly Registration[],
): ImageDrift | null {
  if (!isImageDigestPin(runner.releaseDigest) || !live) return null;
  if (live === runner.releaseDigest) return null;
  const poolRelease =
    live === effectivePoolDigest(pool) &&
    registrations.every(
      ({ runnerRelease }) => runnerRelease === pool.desiredVersion,
    );
  return poolRelease ? null : `image-drift:${live}`;
}

function imageDriftProgress(runner: EngineRunner, drift: ImageDrift) {
  return {
    imageDrift: {
      recorded: runner.releaseDigest,
      live: drift.slice("image-drift:".length),
    },
  };
}

/** Drift persists, so the loop backs off as for any deferral. */
function deferImageDrift(
  step: Stepper,
  runner: EngineRunner,
  drift: ImageDrift,
): Promise<AdvanceResult> {
  return step.finish("deferred", "retirement-image-drift", {
    progress: imageDriftProgress(runner, drift),
  });
}

/**
 * Bind a drain to the runner's app ID, name, repository and digest, its
 * pod layout and all its registrations with their release tag. Unknown when
 * that identity can't be read right now; invalid when it never could be;
 * `image-drift:<live digest>` when only the recorded image digest differs.
 * Only the app endpoint can confirm absence.
 */
async function bindRetirement(
  step: Stepper,
  runner: EngineRunner,
  shutdown = false,
  deadline = step.operation.deadline,
): Promise<RetirementState | "absent" | "unknown" | "invalid" | ImageDrift> {
  const { deps, state, now } = step;
  const appId = runner.appId!;
  const app = await deps.bunny
    .getApp(appId)
    .catch((error: unknown) =>
      errorKind(error) === "not-found" ? null : undefined,
    );
  if (app === null) return "absent";
  if (!app) return "unknown";
  const perPod = runner.resourceLimits?.containersPerPod ?? 1;
  const replicas = runner.resourceLimits?.replicas ?? 1;
  const container = runnerContainer(app.containers, perPod);
  if (!container) return "invalid";
  let identity: { repository: string; digest: string | null; pods: string[] };
  let registrations: Registration[];
  try {
    const [overview, queueRegistrations] = await Promise.all([
      deps.bunny.getOverview(appId),
      step.routing.listRegistrations(deps, state.pool.queueId),
    ]);
    if (runnerCapacity(runner) > 1 && overview.activeInstances !== replicas)
      return "unknown";
    identity = {
      repository: repositoryOf(container.image),
      digest: container.imageDigest,
      pods: overview.regions.flatMap(({ pods }) =>
        pods.map(({ name }) => name),
      ),
    };
    registrations = queueRegistrations.filter(
      ({ bunnyAppId }) => bunnyAppId === appId,
    );
  } catch {
    return "unknown";
  }
  const pinnedDigest = isImageDigestPin(runner.releaseDigest)
    ? runner.releaseDigest
    : null;
  const [registration, ...other] = registrations;
  const drifted = pinnedDigest !== null && identity.digest !== pinnedDigest;
  const drift = imageDrift(runner, state.pool, identity.digest, registrations);
  const boundDigest = identity.digest;
  const pod = identity.pods[0];
  if (
    !pod ||
    identity.pods.length !== replicas ||
    registrations.length !== runnerCapacity(runner) ||
    !boundDigest ||
    !registration?.runnerRelease
  ) {
    return "unknown";
  }
  if (other.length) {
    const release = drifted
      ? registration.runnerRelease
      : (runner.releaseVersion ?? registration.runnerRelease);
    if (
      app.id !== appId ||
      app.name !== runner.plannedName ||
      new Set(identity.pods).size !== replicas ||
      identity.pods.some(
        (id) =>
          registrations.filter(({ bunnyPodId }) => bunnyPodId === id).length !==
          perPod,
      ) ||
      registrations.some(
        (reg) =>
          !step.routing.isReady(
            reg,
            appId,
            runner.previousQueue?.queueKey ?? state.pool.queueKey,
            release,
          ),
      )
    )
      return "unknown";
  }
  if (drift) return drift;
  try {
    return beginRetirement(
      {
        operationId: state.operation.id,
        runnerId: runner.runnerId,
        poolId: state.pool.poolId,
        appId,
        appName: runner.plannedName,
        // A runner named under an earlier template keeps its name until it is
        // retired. Its recorded app ID and the identity read above still bind it.
        appNamePrefix: runner.plannedName.startsWith(
          namePrefix(state.pool.namePattern),
        )
          ? namePrefix(state.pool.namePattern)
          : runner.plannedName,
        imageRepository: identity.repository,
        imageDigest: boundDigest,
        release: registration.runnerRelease,
        podId: other.length ? (registration.bunnyPodId ?? "") : pod,
        agentId: registration.id,
        queueId: runner.previousQueue?.queueKey ?? state.pool.queueKey,
        activityScope: "runner",
        activityGeneration: runner.activityGeneration,
        ...(shutdown ? { shutdown: true } : {}),
        earliestAt: now,
        deadline: Math.min(deadline, now + retirementWindowMs),
      },
      other.map(({ id, bunnyPodId }) => ({
        agentId: id,
        podId: bunnyPodId ?? "",
      })),
    );
  } catch {
    return "invalid";
  }
}

/**
 * A registration can turn over while an elective packed drain waits for idle.
 * Rebind only before the first proposal. The next step reads the entire app
 * again under the original identity, activity generation and deadline.
 */
async function refreshIdleRoster(
  step: Stepper,
  retirement: RetirementState,
  membership: DrainObservation["membership"],
): Promise<RetirementState | undefined> {
  const { plan, phase, siblings } = retirement;
  if (
    phase.kind !== "inspect" ||
    !phase.waitForIdle ||
    !siblings ||
    step.operation.uncertain ||
    holdsEffect(retirement) ||
    !membership.complete ||
    membership.matchingAgentIds.length !== siblings.length + 1 ||
    [plan, ...siblings].every(({ agentId }) =>
      membership.matchingAgentIds.includes(agentId),
    )
  )
    return;
  const runner = step.state.runners.find((r) => r.runnerId === plan.runnerId);
  if (runner?.appId !== plan.appId || runner.plannedName !== plan.appName)
    return;
  const bound = await bindRetirement(step, runner, false, plan.deadline);
  if (
    typeof bound === "string" ||
    !bound.siblings ||
    bound.plan.imageDigest !== plan.imageDigest ||
    bound.plan.imageRepository !== plan.imageRepository ||
    bound.plan.release !== plan.release ||
    bound.plan.queueId !== plan.queueId
  )
    return;
  // Both reads must agree on the new registrations. Each one replaces a
  // slot on an original pod, even when the provider reordered the list.
  const slots = [plan, ...siblings].map(({ podId }) => podId);
  for (const { agentId, podId } of [bound.plan, ...bound.siblings]) {
    const index = slots.indexOf(podId);
    if (index < 0 || !membership.matchingAgentIds.includes(agentId)) return;
    slots.splice(index, 1);
  }
  if (slots.length) return;
  return {
    plan: { ...plan, agentId: bound.plan.agentId, podId: bound.plan.podId },
    siblings: bound.siblings,
    phase,
  };
}

async function commitRetirement(
  step: Stepper,
  runner: EngineRunner,
  retirement: RetirementState,
  {
    restoreTo,
    replacePacking,
    successor,
    rollback,
    manualCleanup,
  }: {
    restoreTo?: number;
    replacePacking?: ScalePackingStep;
    successor?: string;
    rollback?: NonNullable<OperationStep["resumeUpgrade"]> & {
      unverifiedSmoke?: SmokeProgress;
    };
    manualCleanup?: true;
  } = {},
): Promise<AdvanceResult> {
  const { now } = step;
  await step.commit({
    phase: "drain",
    progress: {
      step: "retire",
      runnerId: runner.runnerId,
      retirement,
      ...(restoreTo !== undefined ? { restoreTo } : {}),
      ...(replacePacking ? { replacePacking } : {}),
      ...(successor !== undefined ? { successor } : {}),
      ...(rollback?.digest !== undefined
        ? { rollbackDigest: rollback.digest }
        : {}),
      ...(rollback?.unverifiedSmoke !== undefined
        ? { unverifiedSmoke: rollback.unverifiedSmoke }
        : {}),
      ...(runner.state === "starting" ? { wasStarting: true } : {}),
      ...(manualCleanup !== undefined ? { manualCleanup } : {}),
    },
    nextAt: now,
    ...(rollback
      ? {
          resumeUpgrade: {
            digest: rollback.digest,
            deadline: rollback.deadline,
          },
        }
      : {}),
    outcome: "retirement-started",
    updateRunner: {
      runnerId: runner.runnerId,
      state: "draining",
      expectedState: runner.state,
    },
  });
  return { nextAt: now, outcome: "retirement-started" };
}

function missingAppRunnerChange(
  runner: EngineRunner,
  deletedAt: number,
): NonNullable<OperationStep["updateRunner"]> {
  return {
    runnerId: runner.runnerId,
    state: "deleted",
    expectedState: runner.state,
    deletedAt,
    appMissing: true,
  };
}

async function startRetirement(
  step: Stepper,
  runner: EngineRunner,
  {
    restoreTo,
    replacePacking,
    successor,
    inventoryRead,
  }: {
    restoreTo?: number;
    replacePacking?: ScalePackingStep;
    successor?: string;
    inventoryRead?: true;
  } = {},
): Promise<AdvanceResult> {
  if (forcedReplacement(step.operation, runner))
    return forceRetirement(step, runner, {
      ...(restoreTo !== undefined ? { restoreTo } : {}),
      ...(replacePacking !== undefined ? { replacePacking } : {}),
      ...(successor !== undefined ? { successor } : {}),
    });
  const { state, now } = step;
  const bound = await bindRetirement(step, runner);
  if (bound === "invalid")
    return step.finish("needs_attention", "retirement-identity-invalid");
  if (bound === "absent") {
    const nextAt = step.deps.now();
    const updateRunner = missingAppRunnerChange(runner, nextAt);
    if (restoreTo === undefined)
      return step.finish("done", null, { updateRunner });
    await step.commit({
      phase: "inspect",
      progress: { restoreTo, ...(replacePacking ? { replacePacking } : {}) },
      nextAt,
      outcome: "runner-app-missing",
      updateRunner,
    });
    return { nextAt, outcome: "runner-app-missing" };
  }
  if (bound === "unknown") {
    // Cleanup of an already timed-out upgrade must give the capacity operation
    // slot back immediately when the app cannot be bound to a safe drain.
    const timedOutUpgrade =
      runner.state === "starting" && runner.registrationTimeout === "upgrade";
    if (timedOutUpgrade || now >= state.operation.deadline) {
      return step.finish("deferred", "retirement-identity-unknown");
    }
    return inventoryRead
      ? step.afterInventoryRead(now + pollMs, "retirement-identity-unknown")
      : step.later(now + pollMs, "retirement-identity-unknown");
  }
  if (isImageDrift(bound)) return deferImageDrift(step, runner, bound);
  if (bound.siblings || (runner.previousQueue && successor))
    bound.phase = { kind: "inspect", waitForIdle: true };
  return commitRetirement(step, runner, bound, {
    ...(restoreTo !== undefined ? { restoreTo } : {}),
    ...(replacePacking !== undefined ? { replacePacking } : {}),
    ...(successor !== undefined ? { successor } : {}),
  });
}

/**
 * A drain under Force stop all runners removes runners with `forceRetirement` instead of draining them,
 * busy or paused ones included, while that fleet stop stands.
 */
async function forceStopping(step: Stepper): Promise<boolean> {
  const stop = await leaseAndFleetStop(
    step.deps.store,
    step.lease,
    step.state.pool.poolId,
  ).catch(() => null);
  return stop?.lease === true && stop.force;
}

/**
 * The next runner a Force stop removes: the first ready or starting runner with an app. It doesn't skip runners
 * a retirement already holds, so an interrupted forced removal picks the same runner again and finishes it.
 */
function forcedStopRunner(live: readonly EngineRunner[]): EngineRunner | null {
  return (
    live.find(
      ({ state, appId }) =>
        appId !== null && (state === "ready" || state === "starting"),
    ) ?? null
  );
}

/**
 * Remove a forced replacement's original, a confirmed failed destination or a fleet stop target without draining
 * it. The runner stops taking work where its pause can still be set, and a Buildkite job it runs is canceled
 * through Buildkite before its app is deleted. Any other job ends with the app. A paused runner is taken as
 * it is.
 */
async function forceRetirement(
  step: Stepper,
  runner: EngineRunner,
  {
    restoreTo,
    replacePacking,
    successor,
    failedQueueSuccessor,
  }: {
    failedQueueSuccessor?: true;
    restoreTo?: number;
    replacePacking?: ScalePackingStep;
    successor?: string;
  },
): Promise<AdvanceResult> {
  const { deps, state, now } = step;
  const stopping = state.operation.kind === "scale";
  const pendingStop = stopping ? step.pendingForcedDelete : null;
  if (stopping && now >= state.operation.deadline)
    return step.finish("deferred", "deadline");
  // Interleave a single accepted source readback with each retry. Persist
  // the turn so a failing destination cannot starve old queues after restart.
  const retry = (outcome: string, defer = false) =>
    pendingStop
      ? step.wait(
          step.phase,
          { ...pendingStop, readSourceNext: true },
          deps.now() + pollMs,
          outcome,
          true,
        )
      : defer
        ? step.finish("deferred", outcome)
        : step.later(now + pollMs, outcome);
  const appId = runner.appId;
  if (!appId) return step.finish("deferred", "runner-not-ready");
  if (missingPilotGates(deps.verified).length)
    return retry("retirement-not-verified", true);
  if (!deps.writesEnabled) return retry("writes-disabled", true);
  if (!(await deps.authorized(state.operation)))
    return retry("authorization-revoked", true);
  const app = await deps.bunny
    .getApp(appId)
    .catch((error: unknown) =>
      errorKind(error) === "not-found" ? null : undefined,
    );
  if (app === undefined) {
    if (now >= state.operation.deadline)
      return step.finish("deferred", "retirement-identity-unknown");
    return retry("retirement-identity-unknown");
  }
  let volumeEndUnconfirmed = false;
  if (app !== null) {
    if (app.id !== appId || app.name !== runner.plannedName)
      return step.finish("needs_attention", "retirement-identity-invalid");
    const registrations = await (
      failedQueueSuccessor
        ? step.routing.listFailedQueueApp?.(deps, state.pool.queueId, appId)
        : step.routing
            .listRegistrations(deps, state.pool.queueId)
            .then((all) => all.filter((reg) => reg.bunnyAppId === appId))
    )?.catch(() => null);
    if (
      !registrations ||
      (failedQueueSuccessor && registrations.length > runnerCapacity(runner))
    )
      return retry("retirement-identity-unknown");
    const sendBefore = Math.min(
      deps.now() + dispatchWindowMs,
      state.operation.deadline,
    );
    if (successor) {
      const blocker = await successorBlocker(
        deps,
        state,
        successor,
        sendBefore,
      );
      if (blocker) return step.finish("deferred", blocker);
      if (!(await leaseStillHeld(deps.store, step.lease)))
        return { nextAt: null, outcome: "lease-lost-before-dispatch" };
      if (deps.now() >= sendBefore)
        return step.finish("deferred", "successor-health-read-unavailable");
    }
    if (replacePacking) {
      const next = await replacementPacking(step, replacePacking, {
        retiringId: runner.runnerId,
        refresh: true,
      });
      if (typeof next === "string") return step.finish("deferred", next);
    }
    const replacement = forcedReplacement(state.operation, runner);
    const progress = state.operation.progress as ScaleProgress;
    const priorDelete = step.pendingForcedDelete?.forcedDeleteApp === appId;
    const action = replacement
      ? "forced replacement"
      : failedQueueSuccessor
        ? "failed queue replacement removal"
        : "force stop";
    const note = `MagicKites ${action} (${state.operation.id})`;
    const held: Registration[] = [];
    const withhold = async (outcome: string) => {
      // A prior send can still take effect. Keep its readback and holds.
      if (priorDelete) return step.later(deps.now() + pollMs, outcome);
      await Promise.all(
        held.map(async (registration) => {
          // A supervisor carries status in the registration itself.
          const current = await step.routing
            .readRegistration(deps, registration.id)
            .catch(() => null);
          if (
            !current ||
            current.id !== registration.id ||
            current.bunnyAppId !== appId ||
            current.queue !== registration.queue
          )
            return;
          const status = await step.routing
            .status(deps, current)
            .catch(() => null);
          if (!status?.paused || status.pausedNote !== note) return;
          const stop = await leaseAndFleetStop(
            deps.store,
            step.lease,
            state.pool.poolId,
          ).catch(() => null);
          if (stop?.lease && !stop.hold && !stop.powerOff)
            await step.routing
              .releaseIntake(deps, registration.id, note)
              .catch(() => {});
        }),
      );
      return step.wait(step.phase, progress, deps.now() + pollMs, outcome);
    };
    // Recheck both sides of the move under the lease before pausing, canceling
    // or deleting. This intent has no restore target and survives restarts.
    if (failedQueueSuccessor)
      await step.commit({
        phase: step.phase,
        progress: { forcedDeleteApp: appId },
        uncertain: true,
        failedQueueApp: appId,
        nextAt: deps.now() + pollMs,
        outcome: "forced-delete-intent",
      });
    // A status read or a pause can outlive our lease. Recheck at each write.
    const mayWrite = async () =>
      (await leaseStillHeld(deps.store, step.lease)) &&
      deps.now() < (successor ? sendBefore : state.operation.deadline);
    await Promise.all(
      registrations.map(async (registration) => {
        const status = await step.routing
          .status(deps, registration)
          .catch(() => null);
        if (status && !status.paused && (await mayWrite())) {
          const mayBeHeld = await step.routing
            .holdIntake(deps, registration.id, {
              note,
              timeoutInMinutes: 10,
            })
            .then(() => true, uncertainWrite);
          if (mayBeHeld) held.push(registration);
        }
        if (
          registration.job &&
          !isSupervisor(registration.id) &&
          status?.activity.kind !== "idle" &&
          (await mayWrite())
        )
          await deps.buildkiteWrite
            .cancelJob?.(registration.job)
            .catch(() => {});
      }),
    );
    if (successor && deps.now() >= sendBefore)
      return withhold("successor-health-read-unavailable");
    if (
      stopping &&
      (!(await forceStopping(step)) || deps.now() >= state.operation.deadline)
    )
      return retry("force-stop-withheld");
    // An interrupted DELETE may still remove this app asynchronously. Keep
    // that evidence through restarts and subsequent rejected attempts.
    const intent: ForcedDelete = {
      forcedDeleteApp: appId,
      ...(pendingStop ? { otherSources: acceptedSources(pendingStop) } : {}),
      ...(restoreTo === undefined
        ? {}
        : {
            forcedRestore: {
              restoreTo,
              ...(replacePacking ? { replacePacking } : {}),
            },
          }),
    };
    if (replacement && !priorDelete) {
      await step.commit({
        phase: step.phase,
        progress: { ...progress, ...intent },
        uncertain: true,
        nextAt: deps.now() + pollMs,
        outcome: "forced-delete-intent",
      });
    }
    if (successor || failedQueueSuccessor) {
      if (!(await leaseStillHeld(deps.store, step.lease)))
        return { nextAt: null, outcome: "lease-lost-before-dispatch" };
      if (successor && deps.now() >= sendBefore)
        return withhold("successor-health-read-unavailable");
    }
    try {
      await deps.bunnyWrite.deleteApp(appId);
      // A successful DELETE is asynchronous. Only a 404 confirms absence.
      volumeEndUnconfirmed = true;
    } catch (error) {
      // The next attempt can fail its packing checks before reaching this
      // app. Undo our holds on a definite refusal while ownership is known.
      if (
        (replacement || failedQueueSuccessor) &&
        !priorDelete &&
        error instanceof ProviderWriteError &&
        !error.details.uncertain &&
        error.kind !== "not-found"
      ) {
        return withhold(`forced-delete-${errorKind(error)}`);
      }
      if (!(error instanceof ProviderWriteError && error.kind === "not-found"))
        return retry(`forced-delete-${errorKind(error)}`);
    }
    // Queue reservations are attached to live runner rows. Keep the source
    // reserved until the app is gone, including during a forced fleet stop.
    if ((runner.previousQueue || failedQueueSuccessor) && volumeEndUnconfirmed)
      return step.wait(
        step.phase,
        { ...intent, acceptedSourceRunner: runner.runnerId },
        deps.now() + (stopping ? 0 : pollMs),
        "forced-delete-accepted",
        true,
      );
  }
  const deletedAt = deps.now();
  const updateRunner =
    app === null
      ? missingAppRunnerChange(runner, deletedAt)
      : {
          runnerId: runner.runnerId,
          state: "deleted" as const,
          expectedState: runner.state,
          deletedAt,
          volumeEndUnconfirmed,
        };
  if (restoreTo === undefined)
    return step.finish("done", null, { updateRunner });
  await step.commit({
    phase: "inspect",
    progress: pendingStop ?? {
      restoreTo,
      ...(replacePacking ? { replacePacking } : {}),
    },
    uncertain: !!pendingStop,
    nextAt: deletedAt,
    outcome: "forced-retirement",
    updateRunner,
  });
  return { nextAt: deletedAt, outcome: "forced-retirement" };
}

/** Advance a runner's retirement by one drain decision. */
type RunnerHealth = "working" | "not-working" | { error: string };

/** Check a ready runner's capacity without mistaking a failed read for negative evidence. */
async function readRunnerHealth(
  deps: EngineDependencies,
  state: EngineState,
  apps: ReadonlySet<string>,
): Promise<RunnerHealth> {
  const routing = routingBackendFor(state.pool, {
    runners: state.runners,
    store: deps.store,
  });
  if (!apps.size) return "not-working";
  try {
    const registrations = await routing.listRegistrations(
      deps,
      state.pool.queueId,
    );
    let unavailable: { error: string } | null = null;
    for (const registration of registrations) {
      if (
        !registration.bunnyAppId ||
        !apps.has(registration.bunnyAppId) ||
        registration.queue !==
          (state.runners.find((r) => r.appId === registration.bunnyAppId)
            ?.previousQueue?.queueKey ?? state.pool.queueKey) ||
        registration.connectionState !== "connected"
      )
        continue;
      if (
        isSupervisor(registration.id) &&
        !routing.isReady(
          registration,
          registration.bunnyAppId,
          state.pool.queueKey,
          registration.runnerRelease ?? "",
        )
      )
        continue;
      try {
        const status = await routing.status(deps, registration);
        if (status.connectionState === "connected" && !status.paused)
          return "working";
      } catch (error) {
        unavailable ??= { error: errorKind(error) };
      }
    }
    return unavailable ?? "not-working";
  } catch (error) {
    return { error: errorKind(error) };
  }
}

function anotherRunnerWorking(
  deps: EngineDependencies,
  state: EngineState,
  runnerId: string,
): Promise<RunnerHealth> {
  const others = new Set(
    state.runners.flatMap((runner) =>
      runner.runnerId !== runnerId && runner.state === "ready" && runner.appId
        ? [runner.appId]
        : [],
    ),
  );
  return readRunnerHealth(deps, state, others);
}

/** A replacement must still supply every slot it promised when it became ready. */
async function successorBlocker(
  deps: EngineDependencies,
  state: EngineState,
  runnerId: string,
  before = deps.now() + dispatchWindowMs,
): Promise<string | null> {
  const successor = state.runners.find(
    (runner) => runner.runnerId === runnerId,
  );
  if (!successor?.appId || successor.state !== "ready")
    return "successor-unhealthy";
  const { pool } = state;
  const routing = routingBackendFor(pool, { store: deps.store });
  const release = successor.releaseVersion ?? pool.desiredVersion;
  try {
    const [roster, overview] = await Promise.all([
      routing.listRegistrations(deps, pool.queueId),
      deps.bunny.getOverview(successor.appId),
    ]);
    const members = roster.filter((r) => r.bunnyAppId === successor.appId);
    if (
      members.length !== runnerCapacity(successor) ||
      members.some(
        (r) => !routing.isReady(r, successor.appId, pool.queueKey, release),
      ) ||
      (await verifyRunnerDeployment(
        overview,
        { ...successor.resourceLimits, ...successor },
        members,
        successor.resourceLimits?.sidecarPins ?? pool.extraContainers ?? [],
        (id) => deps.bunny.getApp(id),
      ))
    )
      return "successor-unhealthy";

    // Buildkite accepts at most eight agents per query. Limit independent reads
    // to the same concurrency as scale-down and never start another late batch.
    const batch = members.length > 1 ? routing.batchStatus(deps) : undefined;
    const check = async (start: number): Promise<string | null> => {
      if (deps.now() >= before) return "successor-health-read-unavailable";
      const group = members.slice(start, start + (batch ? 8 : 6));
      const statuses = batch
        ? await batch(group)
        : await Promise.all(group.map((r) => routing.status(deps, r)));
      if (statuses.length !== group.length || statuses.includes(null))
        return "successor-health-read-invalid-response";
      if (
        statuses.some(
          (s) => s?.connectionState !== "connected" || s.paused !== false,
        )
      )
        return "successor-unhealthy";
      if (deps.now() >= before) return "successor-health-read-unavailable";
      const next = start + group.length;
      return next === members.length ? null : check(next);
    };
    return await check(0);
  } catch (error) {
    return `successor-health-read-${errorKind(error)}`;
  }
}

async function continueRetirement(
  step: Stepper,
  progress: RetireProgress,
): Promise<AdvanceResult> {
  const { deps, state } = step;
  const finished = state.operation.finishedAt !== null;
  const target = state.operation.target as {
    shutdown?: boolean;
    recoveryLane?: string;
    fleetStop?: boolean;
    spare?: Spare;
  };
  const stillOwned = async () =>
    progress.retirement.plan.poolId === state.pool.poolId &&
    (await ownsRunnerApp(deps.store, progress.retirement.plan).catch(
      () => false,
    ));
  const shutdown =
    progress.retirement.plan.shutdown === true ||
    (target.shutdown === true && target.recoveryLane === "idle");
  const manualCleanup =
    progress.manualCleanup === true ||
    (progress.wasStarting === true &&
      !shutdown &&
      state.operation.initiatorType !== "system");
  const runnerChange = (retirement: RetirementState, at: number) => {
    const lifecycle = runnerStateFor(retirement);
    const runnerState =
      lifecycle === "ready" &&
      (progress.wasStarting || progress.unverifiedSmoke)
        ? "starting"
        : lifecycle;
    return {
      runnerId: progress.runnerId,
      state: runnerState,
      ...(runnerState === "deleted" ? { deletedAt: at } : {}),
    };
  };
  // Keep the operation's own phase while it runs, or its finished record while it reads back.
  // A finished retirement stays fenced until it settles.
  const record = (
    retirement: RetirementState,
    extra: {
      nextAt: number;
      outcome: string;
      usage?: FinalUsageReceipt;
      at: number;
      powerDrainRetryAt?: number;
    },
  ) =>
    step.commit({
      phase: finished
        ? state.operation.phase
        : retirement.phase.kind === "delete-readback"
          ? "verify"
          : "drain",
      progress: {
        ...progress,
        retirement,
        usage: extra.usage ?? progress.usage,
      },
      nextAt: extra.nextAt,
      uncertain: finished || holdsEffect(retirement),
      outcome: extra.outcome,
      updateRunner: {
        ...runnerChange(retirement, extra.at),
        ...(extra.powerDrainRetryAt !== undefined
          ? { powerDrainRetryAt: extra.powerDrainRetryAt }
          : {}),
      },
      ...(finished
        ? {
            finished: true,
            finishedAt: state.operation.finishedAt!,
            errorCode: state.operation.errorCode,
          }
        : {}),
    });

  // A shutdown drain acts only while a shutdown hold stands, whether the operation still runs or reads back.
  // A failed read leaves existing readback in place and withholds new mutations.
  const shutdownHeld = () =>
    leaseAndShutdownHold(deps.store, step.lease, state.pool.poolId)
      .then(({ hold }) => hold)
      .catch(() => null);
  const fleetStop = target.fleetStop === true;
  const checkFleetStop = () =>
    leaseAndFleetStop(deps.store, step.lease, state.pool.poolId).catch(
      () => null,
    );
  const observation = await observeDrain(deps, state, progress.retirement);
  // Decide after observing, so the observation is never newer than the decision.
  const now = deps.now();
  const input = async (current: DrainObservation, usage = progress.usage) => ({
    gates: await drainGates(deps, state.operation),
    now: deps.now(),
    observation: current,
    ...(usage !== undefined ? { usage } : {}),
  });

  // A late confirmation releases the fence but a retire-first replacement
  // still owes its slots. Keep only the target, never a pending delete.
  const retiredProgress = { restoreTo: progress.restoreTo };

  // A retirement left unresolved past its pause's lifetime. The pause has
  // expired by now, so only the delete can still be outstanding.
  if (
    finished &&
    now >= progress.retirement.plan.deadline + pauseExpiryMarginMs
  ) {
    const { phase } = progress.retirement;
    const deleting =
      phase.kind === "delete-readback" ||
      (phase.kind === "needs-attention" && phase.unresolved === "delete");
    const { app, agent, membership } = observation;
    if (retirementRemoved(progress.retirement, observation)) {
      return step.reconciled(false, "retired", {
        progress: retiredProgress,
        updateRunner: {
          runnerId: progress.runnerId,
          state: "deleted",
          deletedAt: now,
        },
      });
    }
    // Bunny deletes asynchronously, so an accepted delete gets longer to show,
    // and only an app still running a registration afterwards proves it was
    // kept. Without a delete in question, a present app is simply kept.
    const kept =
      app.state === "present" &&
      (!deleting ||
        (membership.complete && membership.matchingAgentIds.length > 0));
    // The settle window runs from the latest delete that may have been sent.
    const settleFrom = Math.max(
      progress.retirement.plan.deadline,
      progress.deleteResentAt ?? 0,
    );
    if (kept && (!deleting || now >= settleFrom + deleteSettleMs)) {
      if (progress.unverifiedSmoke)
        return restoreSmokeReadback(
          step,
          progress.unverifiedSmoke,
          "retirement-expired",
          { runnerId: progress.runnerId, state: "starting" },
        );
      return step.reconciled(false, "retirement-expired", {
        updateRunner: {
          runnerId: progress.runnerId,
          state: progress.wasStarting ? "starting" : "ready",
        },
      });
    }
    // Past the settle window, an app still present with no registration shows the delete didn't
    // take. That readback is definite, so send the delete again, at most once per window, and keep
    // reading back until the app is gone.
    // The app must still be the one the retirement bound: same ID, name and image, with no pod but the
    // bound one (a half-done delete may have none left, but only when Bunny also counts no running
    // instance: one it counts but doesn't list yet could be a replacement). A renamed, changed or
    // re-podded app stays fenced for readback or an operator.
    const { plan } = progress.retirement;
    const bound =
      app.state === "present" &&
      app.appId === plan.appId &&
      app.name === plan.appName &&
      app.repository === plan.imageRepository &&
      app.digest === plan.imageDigest &&
      app.podIds.every((podId) => podId === plan.podId) &&
      (app.podIds.length > 0 || app.activeInstances === 0);
    const stranded =
      // A packed app needs proof of every sibling's pause. Never replay its delete.
      !progress.retirement.siblings &&
      deleting &&
      bound &&
      membership.complete &&
      membership.matchingAgentIds.length === 0 &&
      // A shutdown's delete is resent only while its hold still stands.
      // For a manual delete already sent, a renewed hold still permits this bound resend.
      (!shutdown || (await shutdownHeld()) === true) &&
      (!fleetStop || (await checkFleetStop())?.hold === true) &&
      (agent.state === "disconnected" ||
        agent.state === "lost" ||
        agent.state === "stopped") &&
      deps.writesEnabled &&
      missingPilotGates(deps.verified).length === 0 &&
      // A new delete needs the initiator's current grant; without it the operation only reads back.
      (await deps.authorized(state.operation)) &&
      now >= settleFrom + deleteSettleMs;
    if (stranded) {
      const sendBefore = deps.now() + dispatchWindowMs;
      if (progress.successor) {
        const blocker = await successorBlocker(
          deps,
          state,
          progress.successor,
          sendBefore,
        );
        if (blocker) return step.later(now + reconcileMs, blocker);
      }
      if (progress.replacePacking) {
        const next = await replacementPacking(step, progress.replacePacking, {
          retiringId: progress.runnerId,
          refresh: true,
        });
        if (typeof next === "string")
          return step.later(now + reconcileMs, next);
      }
      // Recheck the app after any successor reads, and confirm the stored owner before dispatch.
      const latest = await deps.bunny.getApp(plan.appId).catch(() => null);
      const container = latest ? runnerContainer(latest.containers) : null;
      const sameApp =
        latest?.id === plan.appId &&
        latest.name === plan.appName &&
        container !== null &&
        repositoryOf(container.image) === plan.imageRepository &&
        container.imageDigest === plan.imageDigest;
      if (!sameApp)
        return step.reconciled(true, "delete-ownership-unconfirmed");
      await step.commit({
        phase: state.operation.phase,
        progress: { ...progress, deleteResentAt: now },
        nextAt: now + reconcileMs,
        uncertain: true,
        outcome: "delete-resend-proposed",
        finished: true,
        finishedAt: state.operation.finishedAt!,
        errorCode: state.operation.errorCode,
      });
      const owned = await stillOwned();
      // The lease check comes last, so no read after it can outlast the lease. A shutdown's resend also needs
      // its hold, read in the same statement; withheld, the resend time goes back to what it was, so the
      // settle window isn't restarted for a delete that never went out.
      const check =
        progress.rollbackDigest !== undefined
          ? await leaseAndShutdownHold(
              deps.store,
              step.lease,
              state.pool.poolId,
              progress.rollbackDigest,
            )
              .then(({ lease, hold, pinMatches }) => ({
                lease,
                hold: !hold && pinMatches,
              }))
              .catch(() => null)
          : shutdown
            ? await leaseAndShutdownHold(
                deps.store,
                step.lease,
                state.pool.poolId,
              ).catch(() => null)
            : fleetStop
              ? await checkFleetStop()
              : {
                  lease: await leaseStillHeld(deps.store, step.lease),
                  hold: true,
                };
      if (check !== null && !check.lease)
        return { nextAt: null, outcome: "lease-lost-before-dispatch" };
      if (
        !owned ||
        check === null ||
        !check.hold ||
        (progress.successor && deps.now() >= sendBefore)
      ) {
        const outcome = owned
          ? "delete-resend-withheld"
          : "delete-ownership-unconfirmed";
        await step.commit({
          phase: state.operation.phase,
          progress,
          nextAt: now + reconcileMs,
          uncertain: true,
          outcome,
          finished: true,
          finishedAt: state.operation.finishedAt!,
          errorCode: state.operation.errorCode,
        });
        return { nextAt: now + reconcileMs, outcome };
      }
      try {
        await deps.bunnyWrite.deleteApp(progress.retirement.plan.appId);
      } catch (error) {
        // Either way the next readback decides; a refusal is worth seeing in the log.
        if (
          error instanceof ProviderWriteError &&
          !error.details.uncertain &&
          error.kind !== "not-found"
        ) {
          return {
            nextAt: now + reconcileMs,
            outcome: "delete-resend-refused",
          };
        }
      }
      return { nextAt: now + reconcileMs, outcome: "delete-resent" };
    }
    return step.later(
      now + reconcileMs,
      deleting ? "delete-readback-pending" : "readback-pending",
    );
  }

  // A superseded operation's earlier deadline applies to its drain too, so a drain waiting on a running
  // job (a shutdown) releases its pause as soon as the operation is superseded. A shutdown drain whose
  // hold has since been released ends the same way: it releases its pause and sends nothing new.
  const { plan } = progress.retirement;
  // Unreadable budgets don't count as released here: readback of what was already sent goes on, and the
  // dispatch check below withholds any new pause or delete.
  const holdReleased =
    (shutdown && (await shutdownHeld()) === false) ||
    (fleetStop && (await checkFleetStop())?.hold === false) ||
    (manualCleanup && (await shutdownHeld()) === true) ||
    (progress.rollbackDigest !== undefined &&
      (effectivePoolDigest(state.pool) !== progress.rollbackDigest ||
        (await shutdownHeld()) === true));
  // A released hold ends a shutdown drain whether the operation still runs or reads back, so its pause is released.
  const effectiveDeadline = finished
    ? holdReleased
      ? Math.max(plan.earliestAt + 1, Math.min(plan.deadline, now))
      : plan.deadline
    : Math.max(
        plan.earliestAt + 1,
        Math.min(
          plan.deadline,
          state.operation.deadline,
          holdReleased ? now : Infinity,
        ),
      );
  const retirement =
    effectiveDeadline === plan.deadline
      ? progress.retirement
      : {
          ...progress.retirement,
          plan: { ...plan, deadline: effectiveDeadline },
        };
  // The shortened deadline only stops new mutations. What is persisted keeps the plan's own deadline,
  // which bounds the pause it may hold, so a later readback doesn't treat that pause as expired early.
  const keepPlan = (next: RetirementState): RetirementState =>
    next.plan.deadline === plan.deadline
      ? next
      : { ...next, plan: { ...next.plan, deadline: plan.deadline } };
  let raw = advanceRetirement(retirement, await input(observation));
  if (raw.kind === "wait" && raw.reason === "observation") {
    const refreshed = await refreshIdleRoster(
      step,
      retirement,
      observation.membership,
    );
    if (refreshed) raw = { kind: "transition", state: refreshed };
  }
  const decision =
    "state" in raw ? { ...raw, state: keepPlan(raw.state) } : raw;
  switch (decision.kind) {
    case "wait":
      return step.later(decision.nextAt, `drain-${decision.reason}`);
    case "collect-final-usage": {
      // Final usage is a reading taken after the pause. Reuse the overview already fetched
      // during this step's observeDrain when it is strictly after pause confirmation and proves
      // the bound pod is present; otherwise fetch a fresh overview now.
      const alreadyRead =
        observation.observedAt > decision.after &&
        observation.app.state === "present" &&
        observation.app.appId === decision.appId &&
        observation.app.podIds.includes(decision.podId);
      let collectedAt = observation.observedAt;
      if (!alreadyRead) {
        try {
          await deps.bunny.getOverview(decision.appId);
        } catch {
          return step.later(now + pollMs, "final-usage-unavailable");
        }
        collectedAt = deps.now();
      }
      const usage: FinalUsageReceipt = {
        appId: decision.appId,
        podId: decision.podId,
        agentId: decision.agentId,
        activityGeneration: decision.activityGeneration,
        collectedAt,
        finalized: true,
      };
      // A newer observation than the receipt is needed before deletion.
      await record(progress.retirement, {
        nextAt: now + second,
        outcome: "final-usage-collected",
        usage,
        at: now,
      });
      return { nextAt: now + second, outcome: "final-usage-collected" };
    }
    case "mutate": {
      const { phase } = decision.state;
      const readbackAt =
        "issued" in phase
          ? phase.kind === "resume-readback" &&
            phase.releaseVerifyBy !== undefined
            ? Math.min(phase.releaseVerifyBy, phase.issued.readAfter + 1)
            : phase.issued.readAfter + 1
          : now + readbackDelayMs;
      // Persist the proposal under the fence before sending, so a restart reads it back.
      await record(decision.state, {
        nextAt: readbackAt,
        outcome: `${decision.command.kind}-proposed`,
        at: now,
      });
      const skip = async (outcome: string, refusal?: string) => {
        // Proven unsent, or refused outright: record it so the proposal can never be sent later.
        const at = deps.now();
        const skipped = recordUnsentDispatch(decision.state, at);
        progress = {
          ...progress,
          retirement: decision.state,
          ...(refusal
            ? { refusal, refusedRunner: decision.state.plan.appName }
            : {}),
        };
        await record(skipped, {
          nextAt: at,
          outcome,
          at,
          ...(refusal && shutdown
            ? { powerDrainRetryAt: at + powerDrainRetryMs }
            : {}),
        });
        return { nextAt: at, outcome };
      };
      const { command } = decision;
      // A superseded operation sends no new pause or delete; it still releases its own pause.
      if (
        (deps.now() >= state.operation.deadline || holdReleased) &&
        command.kind !== "resume-agent"
      )
        return skip("superseded");
      const sparePause = command.kind === "pause-agent" && target.spare;
      if (sparePause && effectiveDeadline - deps.now() < minSpareWindowMs)
        return skip("stale-surplus");
      // Re-read the providers just before sending: the same decision must still follow.
      const fresh = await observeDrain(deps, state, progress.retirement);
      const recheck = advanceRetirement(
        progress.retirement,
        await input(fresh),
      );
      if (recheck.kind !== "mutate" || recheck.command.kind !== command.kind)
        return skip("dispatch-rechecked");
      // A create-first replacement deletes the original only while its successor is connected.
      // A retire-first upgrade must still admit its successor. Only a single-runner release
      // replacement or a runner setup rollout can proceed without another working runner.
      const automaticTarget = state.operation.target as {
        retireFirst?: unknown;
        configRevision?: unknown;
      };
      const retireFirst =
        automaticTarget.retireFirst === true &&
        (state.operation.initiatorType === "system" ||
          isReleaseUpgrade(state.operation)) &&
        progress.restoreTo !== undefined;
      if (command.kind === "delete-app" && retireFirst && !progress.successor) {
        const singleUpgrade =
          isReleaseUpgrade(state.operation) && progress.restoreTo === 1;
        if (singleUpgrade) {
          // The account inventory and ceilings may have changed while the runner drained.
          const apps = await deps.bunny.listApps().catch(() => null);
          const blocker = apps
            ? await readReplacementLimit(
                deps.store,
                state.pool.poolId,
                apps,
                command.appId,
              )
            : "inventory-unavailable";
          if (blocker) return skip(blocker, blocker);
        }
        const health =
          typeof automaticTarget.configRevision === "number" || singleUpgrade
            ? "working"
            : await anotherRunnerWorking(deps, state, progress.runnerId);
        if (health !== "working")
          return skip(
            typeof health === "object"
              ? `other-runner-health-read-${health.error}`
              : "no-other-runner",
          );
        // The budget is read after the provider reads, which take longest, and an unreadable one keeps the original.
        const budgets = await readBudgets(deps.store, [
          state.pool.poolId,
        ]).catch(() => null);
        if (!budgets) return skip("budget-unknown");
        const { decision: verdict, admission } = admitRunner(
          budgets.fleet,
          budgets.pools.get(state.pool.poolId)!,
          deps.now(),
        );
        if (!admission)
          return skip(`budget-${verdict.fleet.denial ?? verdict.pool.denial}`);
      }
      if (
        progress.successor &&
        (command.kind === "delete-app" ||
          (command.kind === "pause-agent" &&
            (progress.rollbackDigest !== undefined ||
              progress.retirement.siblings)))
      ) {
        const blocker = await successorBlocker(
          deps,
          state,
          progress.successor,
          decision.sendBefore,
        );
        if (blocker) return skip(blocker);
      }
      // The saved setup or provider limits can change while the original drains.
      if (command.kind === "delete-app" && progress.replacePacking) {
        const next = await replacementPacking(step, progress.replacePacking, {
          retiringId: progress.runnerId,
          refresh: true,
        });
        if (typeof next === "string") return skip(next, next);
      }
      if (command.kind === "delete-app" && !(await stillOwned()))
        return skip("delete-ownership-unconfirmed");
      // Check the lease after every read, which can outlast it; a new holder reads the proposal back. A
      // shutdown's pause or delete also needs its hold, read in the same statement as the lease so a release
      // can't land between the two; one that can't be read withholds them. Its own resume still goes out.
      let dispatchDeadline = effectiveDeadline;
      if (
        progress.rollbackDigest !== undefined &&
        command.kind !== "resume-agent"
      ) {
        const check = await leaseAndShutdownHold(
          deps.store,
          step.lease,
          state.pool.poolId,
          progress.rollbackDigest,
        ).catch(() => null);
        if (!check) return skip("budget-unknown");
        if (!check.lease)
          return { nextAt: null, outcome: "lease-lost-before-dispatch" };
        if (check.hold || !check.pinMatches) return skip("superseded");
      } else if (
        (shutdown || fleetStop || manualCleanup) &&
        command.kind !== "resume-agent"
      ) {
        const check = fleetStop
          ? await checkFleetStop()
          : await leaseAndShutdownHold(
              deps.store,
              step.lease,
              state.pool.poolId,
            ).catch(() => null);
        if (check === null) return skip("budget-unknown");
        if (!check.lease)
          return { nextAt: null, outcome: "lease-lost-before-dispatch" };
        if (check.hold !== (shutdown || fleetStop)) return skip("superseded");
      } else {
        const check = await leaseAndFleetStop(
          deps.store,
          step.lease,
          state.pool.poolId,
          state.operation.id,
        );
        if (!check.lease)
          return { nextAt: null, outcome: "lease-lost-before-dispatch" };
        dispatchDeadline = Math.min(
          dispatchDeadline,
          check.deadline ?? state.operation.deadline,
        );
        if (
          command.kind !== "resume-agent" &&
          (deps.now() >= (check.deadline ?? state.operation.deadline) ||
            (check.powerOff &&
              (state.operation.kind === "scale" ||
                state.operation.kind === "replace-runner")))
        ) {
          return skip("superseded");
        }
      }
      // The final provider and lease reads can consume the reserve or reveal a shorter deadline.
      const dispatchAt = deps.now();
      if (sparePause && dispatchDeadline - dispatchAt < minSpareWindowMs)
        return skip("stale-surplus");
      if (dispatchAt >= decision.sendBefore) return skip("dispatch-skipped");
      try {
        if (command.kind === "pause-agent") {
          await step.routing.holdIntake(deps, command.agentId, {
            note: command.note,
            timeoutInMinutes: command.timeoutMinutes,
          });
        } else if (command.kind === "resume-agent") {
          await step.routing.releaseIntake(deps, command.agentId);
        } else {
          await deps.bunnyWrite.deleteApp(command.appId);
        }
      } catch (error) {
        // A definite refusal had no effect, so the proposal counts as unsent.
        // Anything else is read back from the providers on the next step.
        if (
          error instanceof ProviderWriteError &&
          !error.details.uncertain &&
          error.kind !== "not-found"
        ) {
          if (state.pool.powerOff) {
            const refusal = `${command.kind}-refused-${error.kind}${error.status === undefined ? "" : `-http-${error.status}`}`;
            return skip(refusal, refusal);
          }
          return skip(`${command.kind}-refused`);
        }
      }
      return { nextAt: readbackAt, outcome: `${command.kind}-sent` };
    }
    case "transition": {
      const next = decision.state;
      if (next.phase.kind === "needs-attention" && !finished) {
        // Show the operation as needing attention and keep reading back, fenced, until it settles.
        await step.commit({
          phase: "needs_attention",
          progress: { ...progress, retirement: next },
          nextAt: now + reconcileMs,
          finished: true,
          errorCode: `retirement-${next.phase.unresolved}-unresolved`,
          uncertain: true,
          outcome: "retirement-needs-attention",
          updateRunner: runnerChange(next, now),
        });
        return {
          nextAt: now + reconcileMs,
          outcome: "retirement-needs-attention",
        };
      }
      // Final usage requires a timestamp strictly after pause confirmation.
      const nextAt =
        next.phase.kind === "drain"
          ? Math.max(now, next.phase.pause.confirmedAt + 1)
          : now;
      await record(next, {
        nextAt,
        outcome: `drain-${next.phase.kind}`,
        at: now,
      });
      return { nextAt, outcome: `drain-${next.phase.kind}` };
    }
    case "settled": {
      const { phase } = decision.state;
      if (phase.kind !== "done" && progress.unverifiedSmoke) {
        return restoreSmokeReadback(
          step,
          progress.unverifiedSmoke,
          "retirement-released",
          runnerChange(decision.state, now),
        );
      }
      if (finished) {
        // The unresolved effect is resolved: record the runner and lift the fence.
        return step.reconciled(
          false,
          phase.kind === "done" ? "retired" : "retirement-released",
          {
            updateRunner: runnerChange(decision.state, now),
            ...(phase.kind === "done" ? { progress: retiredProgress } : {}),
          },
        );
      }
      if (phase.kind === "done") {
        // A retirement, or a create-first replacement whose successor already runs, is complete.
        if (
          state.operation.kind === "retire-runner" ||
          (state.operation.kind === "replace-runner" &&
            progress.restoreTo === undefined)
        ) {
          return step.finish("done", null, {
            updateRunner: runnerChange(decision.state, now),
          });
        }
        // Scale and replacement continue from the new pool size.
        await step.commit({
          phase: "inspect",
          progress: {
            restoreTo: progress.restoreTo,
            rollbackDigest: progress.rollbackDigest,
            manualCleanup: progress.manualCleanup,
            ...(progress.replacePacking
              ? { replacePacking: progress.replacePacking }
              : {}),
          },
          nextAt: now,
          outcome: "retired",
          updateRunner: runnerChange(decision.state, now),
        });
        return { nextAt: now, outcome: "retired" };
      }
      const reason = phase.kind === "deferred" ? phase.reason : "unknown";
      return step.finish(
        "deferred",
        progress.refusal ?? `retirement-${reason}`,
        {
          updateRunner: runnerChange(decision.state, now),
          ...(progress.refusedRunner
            ? { progress: { refusedRunner: progress.refusedRunner } }
            : {}),
        },
      );
    }
  }
}

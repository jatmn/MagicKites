import {
  clampCapacity,
  observePool,
  parseStoredScalingPolicy,
  poolDemand,
  shutdownQuietDeadline,
  type PoolActivity,
  type PoolDemand,
  type PoolPolicyIssue,
  type PoolPolicyNotice,
  type ScalingPolicy,
} from "../activity/policy.ts";
import {
  minSpareWindowMs,
  missingPilotGates,
  registrationTimeoutMs,
  spareFinish,
  verifyRunnerDeployment,
  type PilotGate,
  type Spare,
} from "../engine/engine.ts";
import { evaluateBudgets, type PoolBudget } from "./budget.ts";
import {
  evaluateSchedule,
  parseSchedule,
  resolveAvailability,
  type ScheduleState,
} from "../schedule/schedule.ts";
import { expireOrders } from "../store/work-orders.ts";
import {
  GuardFailedError,
  leaseGuard,
  type BatchRunner,
} from "../store/batch.ts";
import {
  isShutdownRecovery,
  type LeaseIdentity,
  type OperationSubmission,
  type OperationSubmissionResult,
} from "../store/contracts.ts";
import { recordPodEviction } from "../store/activity.ts";
import {
  archiveDeletedPools,
  readyQueueReplacements,
} from "../store/operations.ts";
import {
  ephemeralStorageCriticalRatio,
  ephemeralStorageLimitBytes,
  isImageDigestPin,
  planPodScaling,
  planRunnerPacking,
  type PodPackingLimits,
  type PodScalingDecision,
  type RunnerPackingPlan,
  type RunningPodContainerState,
  type RunningPodState,
} from "../store/runner-resources.ts";
import {
  allContainersMatchDigests,
  isBunnyContainerReady,
  type BunnyClient,
} from "../../providers/bunny.ts";
import {
  configRolloutNeedsAttention,
  idleRecoveryRetriesExhausted,
  lastIntentAttempt,
  loadLoopState,
  recentSystemAttempts,
  supersedeOperation,
  recordHeartbeat,
  recordObservation,
  type LoopPool,
  type RunnerActivityUpdate,
} from "../store/loop.ts";
import {
  routingBackendFor,
  type Registration,
  type RegistrationStatus,
  type RoutingDemand,
  type RoutingReads,
} from "../routing/backend.ts";
import type { AnalyticsRunnerSample } from "../store/analytics-collection.ts";
import { providerErrorKind } from "../../providers/http.ts";

const minute = 60_000;
const hour = 60 * minute;
/** A pool observation older than this no longer counts as fresh evidence. */
export const poolObservationFreshnessMs = 3 * minute;
/** After a deferral the next attempt waits this long, doubling per deferral in a row up to an hour. */
const retryBackoffMs = 5 * minute;
const maxBackoffMs = 60 * minute;
const maxConsecutiveIdleRecoveryRetries = 6;
/** A window opened within this long counts as opening, so Activity mode starts at its warm minimum. */
const openingWindowMs = 2 * minute;
const statusBatchSize = 8;
const repeatedContainerRestarts = 3;
const unhealthySidecarGraceMs = 2 * minute;
const unhealthySidecarWindowMs = 30 * minute;
const maxUnhealthySidecarReplacements = 3;
const containerFailureStatusPattern =
  /\b(?:fail(?:ed)?|error|evicted|dead|unhealthy|backoff)\b|crashloop|oom|errimagepull|imagepullbackoff/i;

type MaybePromise<T> = T | Promise<T>;

export interface LoopDependencies {
  trimIdleRunners?: boolean;
  /** Optional provider/config pod & replica limits for pod-level packing and scaling. */
  podPackingLimits?: PodPackingLimits;
  /** Optional async reader for live provider/config pod & replica limits (used in production). */
  readPodPackingLimits?: () => Promise<PodPackingLimits>;
  store: BatchRunner & {
    submitOperation(
      command: OperationSubmission,
    ): MaybePromise<OperationSubmissionResult>;
  };
  lease(): LeaseIdentity | null;
  refreshSharedJobs?(lease: LeaseIdentity): Promise<void>;
  buildkite: RoutingReads & RoutingDemand;
  /** Optional Bunny read client used to record pod evictions, check sidecar health/digests, and replace failing runners. */
  bunny?: Pick<BunnyClient, "getOverview"> &
    Partial<Pick<BunnyClient, "getApp">>;
  /** Canonical endpoint used by the engine for newly created runners. */
  telemetryUrl?: string;
  /** With aliases enabled, refresh reporting runners created before URLs were recorded once. */
  refreshLegacyTelemetry?: boolean;
  /** BK_BUNNY_WRITES. With writes off, the loop observes but submits nothing. */
  writesEnabled: boolean;
  /** BK_BUNNY_VERIFIED. Reductions and refreshes retire runners, which needs every retirement pilot check. */
  verified: ReadonlySet<PilotGate>;
  now(): number;
  log?: (event: string, detail?: Record<string, string | number>) => void;
}

export interface PoolPassResult {
  poolId: string;
  outcome: string;
  demand?: PoolDemand;
  target?: number;
  operationId?: string;
  /** The runner an idle refresh replaces. */
  refreshRunnerId?: string;
  /** Why the pool's budgets stop it growing, when they do. */
  budget?: string;
  policyIssues?: readonly PoolPolicyIssue[];
  /** Whole-pod scaling decision when multi-container pod packing is active for this pool. */
  podScaling?: PodScalingDecision;
}

type PassDecision = PoolPassResult & { submittedRevision?: number };
type StoredPoolActivity = PoolActivity & {
  policyNotice?: PoolPolicyNotice;
  queueIdleSince?: number;
  spares?: Spare[];
  unhealthyContainers?: Record<string, number>;
};

interface Observed {
  activity: PoolActivity;
  runners: (RunnerActivityUpdate & { listedFinish?: number | null })[];
  recoveredRegistrations: Array<{ runnerId: string; appId: string }>;
  analytics: AnalyticsRunnerSample[];
  readFailure?:
    "agent-list" | "agent-status" | "queue-metrics" | "shared-queue";
  /** Runners whose single registration is connected and idle. */
  idleRunners: Set<string>;
  /** Runners whose single registration is connected and busy. */
  busyRunners: Set<string>;
  /** Map of runnerId -> Bunny pod ID when observed on Buildkite. */
  runnerPodIds: Map<string, string>;
  /** Bunny pod IDs that contain at least one busy runner container. */
  busyPodIds: Set<string>;
  /** Observed pods for packed multi-container or multi-replica runner apps, keyed by podId. */
  observedPods: Map<
    string,
    {
      runnerId: string;
      appId: string | null;
      podId: string;
      appIndex: number | null;
      role: "primary" | "remainder" | null;
      containers: RunningPodContainerState[];
    }
  >;
  /** Runners whose single registration is connected, readable and not paused: they take or run jobs. */
  workingRunners: Set<string>;
  /** Ready runners whose pod ephemeral usage reached the critical replacement threshold (>= 90%). */
  highDiskRunners: Array<{ runnerId: string; podId: string; ratio: number }>;
  /** Ready runners with a failing, crash-looping, or persistently unready extra container. */
  unhealthySidecarRunners: Array<{
    runnerId: string;
    podId: string;
    containerName: string;
    reason: string;
  }>;
  /** First-seen timestamps of currently unready extra containers (for grace-window tracking). */
  unhealthyContainers: Record<string, number>;
  /** Ready runners needing a release, telemetry URL, supervisor credential or runner setup replacement. */
  driftedRunners: Map<
    string,
    | "release"
    | "telemetry"
    | "credential"
    | "restart"
    | "supervision"
    | "config"
  >;
}

const evictedStatusPattern = /evict/i;

type BunnyOverview = Awaited<ReturnType<BunnyClient["getOverview"]>>;
type BunnyApp = Awaited<ReturnType<BunnyClient["getApp"]>>;
interface BunnyPassCache {
  overviews: Map<string, Promise<BunnyOverview | null>>;
  apps: Map<string, Promise<BunnyApp | null>>;
}

/**
 * Observe a pool's runners on Buildkite. The observation is complete only if
 * every runner app has exactly one connected registration whose job state
 * could be read.
 */
async function observe(
  deps: LoopDependencies,
  pool: LoopPool,
  previous: StoredPoolActivity | null,
  queueAgentsCache?: Map<string, Promise<Registration[]>>,
  bunnyCache?: BunnyPassCache,
): Promise<Observed> {
  const routing = routingBackendFor(pool, {
    store: deps.store,
    runners: pool.runners,
  });
  const source = pool.runners.find((r) => r.previousQueue)?.previousQueue;
  const cacheKey = source
    ? JSON.stringify([pool.poolId, pool.queueId, source.queueId])
    : pool.routingBackend === "buildkite"
      ? pool.queueId
      : "supervisor:" + pool.poolId;
  let registrations: Registration[] | null = null;
  let readFailure: Observed["readFailure"];
  try {
    let pending = queueAgentsCache?.get(cacheKey);
    if (!pending) {
      pending = routing.listRegistrations(deps, pool.queueId);
      queueAgentsCache?.set(cacheKey, pending);
    }
    registrations = (await pending).filter(
      ({ queue }) =>
        queue === pool.queueKey ||
        (source !== undefined && queue === source.queueKey),
    );
  } catch (error) {
    readFailure = "agent-list";
    deps.log?.("loop-buildkite-agent-list-error", {
      pool: pool.poolId,
      error: providerErrorKind(error),
    });
  }
  // The list can include a job that finished while the request was in flight.
  const observedAt = deps.now();
  let complete = registrations !== null;
  let hiddenActiveJob = false;
  const activeJobIds: string[] = [];
  const idleRunners = new Set<string>();
  const busyRunners = new Set<string>();
  const runnerPodIds = new Map<string, string>();
  const busyPodIds = new Set<string>();
  const observedPods: Observed["observedPods"] = new Map();
  const workingRunners = new Set<string>();
  const runners: Observed["runners"] = [];
  const analytics: AnalyticsRunnerSample[] = [];
  const recoveredRegistrations: Observed["recoveredRegistrations"] = [];
  const pendingDeployments = new Map<string, Registration[]>();
  let latestFinish: number | null = null;
  const byApp = Map.groupBy(
    registrations ?? [],
    ({ bunnyAppId }) => bunnyAppId,
  );
  // Overlap independent reads, then apply observations in runner order.
  type StatusResult = RegistrationStatus | null;
  const observations: Array<{
    runner: LoopPool["runners"][number];
    matches: Registration[];
    registration: Registration | null;
    status: StatusResult;
    packedRegs?: Array<{ registration: Registration; status: StatusResult }>;
  }> = [];
  for (let i = 0; i < pool.runners.length; i += statusBatchSize) {
    const batch = pool.runners.slice(i, i + statusBatchSize);
    const entries = batch.map((runner) => {
      const matches = runner.appId ? (byApp.get(runner.appId) ?? []) : [];
      const expectedAgents = runner.containersPerPod * runner.replicas;
      if (expectedAgents > 1) {
        const connected = matches.filter(
          (m) => m.connectionState === "connected",
        );
        return {
          runner,
          matches,
          registration: connected[0] ?? null,
          connected,
        };
      }
      const registration =
        matches.length === 1 && matches[0]!.connectionState === "connected"
          ? matches[0]!
          : matches.length > 1
            ? (matches.find(
                (m) =>
                  m.name === runner.plannedName &&
                  m.connectionState === "connected",
              ) ?? null)
            : null;
      return {
        runner,
        matches,
        registration,
        connected: null as Registration[] | null,
      };
    });
    const toQuery = entries.flatMap((e) =>
      e.connected ? e.connected : e.registration ? [e.registration] : [],
    );
    const batchStatus = routing.batchStatus(deps);
    if (batchStatus && toQuery.length > 1) {
      const statuses = await batchStatus(toQuery).catch((error: unknown) => {
        deps.log?.("loop-buildkite-agent-status-error", {
          pool: pool.poolId,
          error: providerErrorKind(error),
        });
        return [];
      });
      let index = 0;
      for (const entry of entries) {
        if (entry.connected) {
          const packedRegs = entry.connected.map((reg) => {
            const st = statuses[index++] ?? null;
            if (!st) readFailure = "agent-status";
            return { registration: reg, status: st };
          });
          observations.push({
            ...entry,
            status: packedRegs[0]?.status ?? null,
            packedRegs,
          });
        } else {
          const status = entry.registration
            ? (statuses[index++] ?? null)
            : null;
          if (entry.registration && !status) readFailure = "agent-status";
          observations.push({ ...entry, status });
        }
      }
      continue;
    }
    observations.push(
      ...(await Promise.all(
        entries.map(async ({ runner, matches, registration, connected }) => {
          if (connected) {
            const packedRegs = await Promise.all(
              connected.map(async (reg) => {
                const st = await routing
                  .status(deps, reg)
                  .catch((error: unknown) => {
                    readFailure = "agent-status";
                    deps.log?.("loop-buildkite-agent-status-error", {
                      pool: pool.poolId,
                      error: providerErrorKind(error),
                    });
                    return null;
                  });
                return { registration: reg, status: st };
              }),
            );
            return {
              runner,
              matches,
              registration,
              status: packedRegs[0]?.status ?? null,
              packedRegs,
            };
          }
          const status = registration
            ? await routing
                .status(deps, registration)
                .catch((error: unknown) => {
                  readFailure = "agent-status";
                  deps.log?.("loop-buildkite-agent-status-error", {
                    pool: pool.poolId,
                    error: providerErrorKind(error),
                  });
                  return null;
                })
            : null;
          return { runner, matches, registration, status };
        }),
      )),
    );
  }
  for (const {
    runner,
    matches,
    registration,
    status,
    packedRegs,
  } of observations) {
    const sample: AnalyticsRunnerSample = {
      runnerId: runner.runnerId,
      ...(runner.region ? { region: runner.region } : {}),
      activity: null,
      state: runner.state,
      ...(runner.sizeLabel ? { sizeLabel: runner.sizeLabel } : {}),
    };
    analytics.push(sample);
    // A runner still being created has no app to match a registration to.
    if (!runner.appId) {
      complete = false;
      continue;
    }
    // Verification and ordinary recovery use the same readiness evidence.
    // A timed-out release upgrade still requires its separate smoke proof.
    const expectedAgents = runner.containersPerPod * runner.replicas;
    if (
      runner.state === "starting" &&
      (runner.registrationTimeout === "scale" ||
        (runner.abandonedScale &&
          !runner.registrationTimeout &&
          matches.length === expectedAgents))
    ) {
      const ready = matches.filter((agent) =>
        routing.isReady(
          agent,
          runner.appId,
          runner.previousQueue?.queueKey ?? pool.queueKey,
          runner.releaseVersion ?? pool.desiredVersion,
        ),
      );
      if (ready.length >= expectedAgents) {
        if (
          expectedAgents > 1 ||
          (runner.sidecarPins ?? pool.extraContainers)?.length
        )
          pendingDeployments.set(runner.runnerId, ready);
        else
          recoveredRegistrations.push({
            runnerId: runner.runnerId,
            appId: runner.appId,
          });
      }
    }
    if (packedRegs) {
      const allReadable =
        packedRegs.length >= expectedAgents &&
        packedRegs.every(
          ({ status: st }) =>
            st !== null &&
            st.activity.kind !== "unknown" &&
            st.activity.kind !== "offline",
        );
      if (!allReadable) complete = false;
      let anyBusy = false;
      let anyPaused = false;
      let appLatestFinish: number | null = null;
      let firstBusyJob: string | null = null;
      const byPod = new Map<string, RunningPodContainerState[]>();
      for (const { registration: reg, status: st } of packedRegs) {
        const podId = reg.bunnyPodId ?? `app:${runner.appId}`;
        runnerPodIds.set(runner.runnerId, podId);
        const reportedFinish = reg.lastJobFinishedAt
          ? Date.parse(reg.lastJobFinishedAt)
          : NaN;
        const fin =
          Number.isFinite(reportedFinish) &&
          reportedFinish >= 0 &&
          reportedFinish <= observedAt
            ? reportedFinish
            : null;
        if (fin !== null) {
          latestFinish = Math.max(latestFinish ?? 0, fin);
          appLatestFinish = Math.max(appLatestFinish ?? 0, fin);
        }
        const isBusy =
          !st ||
          st.activity.kind === "busy" ||
          st.activity.kind === "unknown" ||
          st.activity.kind === "offline";
        if (st?.paused) anyPaused = true;
        if (st?.activity.kind === "busy") {
          anyBusy = true;
          busyPodIds.add(podId);
          if (st.activity.jobId) {
            activeJobIds.push(st.activity.jobId);
            firstBusyJob ??= st.activity.jobId;
          } else {
            hiddenActiveJob = true;
          }
        }
        const containers = byPod.get(podId) ?? [];
        containers.push({ runnerId: reg.id, busy: isBusy, idleSince: fin });
        byPod.set(podId, containers);
      }
      for (const [podId, containers] of byPod) {
        observedPods.set(podId, {
          runnerId: runner.runnerId,
          appId: runner.appId,
          podId,
          appIndex: runner.packingAppIndex,
          role: runner.packingRole,
          containers,
        });
      }
      if (!allReadable) continue;
      sample.activity = anyBusy ? "busy" : anyPaused ? "paused" : "idle";
      if (
        registration &&
        routing.isReady(
          registration,
          runner.appId,
          runner.previousQueue?.queueKey ?? pool.queueKey,
          // A runner row's release can go stale when its image changes outside
          // MagicKites. Its app ID and queue still identify the agent.
          registration.runnerRelease ??
            runner.releaseVersion ??
            pool.desiredVersion,
        )
      ) {
        sample.agent = {
          id: registration.id,
          graphqlId: registration.graphqlId,
        };
        if (registration.bunnyRegion) sample.region = registration.bunnyRegion;
      }
      if (!anyPaused) workingRunners.add(runner.runnerId);
      if (anyBusy) {
        busyRunners.add(runner.runnerId);
      } else if (!anyPaused) {
        idleRunners.add(runner.runnerId);
      }
      const previousActivity = runner.activity;
      const lastFinishedAt =
        appLatestFinish ?? previousActivity?.lastFinishedAt ?? null;
      const newSpell =
        lastFinishedAt !== null &&
        lastFinishedAt !== previousActivity?.lastFinishedAt;
      const newJob =
        firstBusyJob !== null && firstBusyJob !== previousActivity?.activeJobId;
      const generation =
        (previousActivity?.generation ?? 0) + Number(newSpell || newJob);
      const listedFinish =
        deps.trimIdleRunners && registration
          ? spareFinish(registration, observedAt)
          : undefined;
      runners.push({
        runnerId: runner.runnerId,
        generation,
        ...(listedFinish !== undefined ? { listedFinish } : {}),
        activeJobId: firstBusyJob,
        lastJobId: previousActivity?.lastJobId ?? null,
        lastFinishedAt,
        refreshedGeneration: previousActivity?.refreshedGeneration ?? null,
        refreshOperationId: previousActivity?.refreshOperationId ?? null,
      });
      continue;
    }
    if (
      !registration ||
      !status ||
      status.activity.kind === "unknown" ||
      status.activity.kind === "offline"
    ) {
      complete = false;
      continue;
    }
    sample.activity =
      status.activity.kind === "busy"
        ? "busy"
        : status.paused
          ? "paused"
          : "idle";
    if (
      routing.isReady(
        registration,
        runner.appId,
        runner.previousQueue?.queueKey ?? pool.queueKey,
        registration.runnerRelease ??
          runner.releaseVersion ??
          pool.desiredVersion,
      )
    ) {
      sample.agent = { id: registration.id, graphqlId: registration.graphqlId };
      if (registration.bunnyRegion) sample.region = registration.bunnyRegion;
    }
    const reportedFinish = registration.lastJobFinishedAt
      ? Date.parse(registration.lastJobFinishedAt)
      : NaN;
    const finishedAt =
      Number.isFinite(reportedFinish) &&
      reportedFinish >= 0 &&
      reportedFinish <= observedAt
        ? reportedFinish
        : null;
    if (finishedAt !== null) {
      latestFinish = Math.max(latestFinish ?? 0, finishedAt);
    }
    if (!status.paused && (!runner.supervised || sample.agent))
      workingRunners.add(runner.runnerId);
    if (registration.bunnyPodId)
      runnerPodIds.set(runner.runnerId, registration.bunnyPodId);
    const busyJob =
      status.activity.kind === "busy" ? status.activity.jobId : null;
    if (status.activity.kind === "busy") {
      busyRunners.add(runner.runnerId);
      if (registration.bunnyPodId) busyPodIds.add(registration.bunnyPodId);
      if (busyJob) activeJobIds.push(busyJob);
      else hiddenActiveJob = true;
    } else if (!status.paused) {
      idleRunners.add(runner.runnerId);
    }

    // A new finish time starts a new idle spell for that runner, which may then be refreshed once.
    const previousActivity = runner.activity;
    const lastFinishedAt =
      finishedAt ?? previousActivity?.lastFinishedAt ?? null;
    const newSpell =
      lastFinishedAt !== null &&
      lastFinishedAt !== previousActivity?.lastFinishedAt;
    const newJob =
      busyJob !== null && busyJob !== previousActivity?.activeJobId;
    const generation =
      (previousActivity?.generation ?? 0) + Number(newSpell || newJob);
    const listedFinish = deps.trimIdleRunners
      ? spareFinish(registration, observedAt)
      : undefined;
    runners.push({
      runnerId: runner.runnerId,
      generation,
      // Automatic refresh keeps its historical finish. Trimming needs the current listing.
      ...(listedFinish !== undefined ? { listedFinish } : {}),
      activeJobId: busyJob,
      // Buildkite's list gives the last finish time but not which job finished.
      lastJobId: previousActivity?.lastJobId ?? null,
      lastFinishedAt,
      refreshedGeneration: previousActivity?.refreshedGeneration ?? null,
      refreshOperationId: previousActivity?.refreshOperationId ?? null,
    });
  }
  const activity = observePool(
    previous,
    {
      observedAt,
      complete,
      activeJobIds,
      hiddenActiveJob,
      latestFinish,
    },
    poolObservationFreshnessMs,
  );
  const highDiskRunners: Observed["highDiskRunners"] = [];
  const unhealthySidecarRunners: Observed["unhealthySidecarRunners"] = [];
  const unhealthyContainers: Record<string, number> = {};
  const driftedRunners: Observed["driftedRunners"] = new Map();
  // Allow a minute for a live supervisor to disprove a bootstrap replay.
  // Credential expiry still covers lost renewals without a restart.
  const expectedDigest = pool.imageDigest;
  if (deps.telemetryUrl && expectedDigest !== null) {
    for (const runner of pool.runners) {
      if (
        runner.state !== "ready" ||
        !runner.appId ||
        runner.releaseDigest !== expectedDigest
      )
        continue;
      const stale = runner.telemetryUrl
        ? runner.telemetryUrl !== deps.telemetryUrl
        : runner.legacyTelemetry && deps.refreshLegacyTelemetry;
      if (stale) driftedRunners.set(runner.runnerId, "telemetry");
      else if (pool.routingBackend !== "buildkite" && !runner.supervised)
        driftedRunners.set(runner.runnerId, "supervision");
      else if (
        pool.routingBackend !== "buildkite" &&
        runner.supervisorRestartAt != null
      )
        driftedRunners.set(runner.runnerId, "restart");
      else if (pool.routingBackend !== "buildkite" && runner.supervisorExpired)
        driftedRunners.set(runner.runnerId, "credential");
    }
  }
  // Every replacement uses the latest runner setup, so any other reason takes precedence.
  for (const runner of pool.runners) {
    if (
      runner.state === "ready" &&
      runner.appId &&
      runner.configRevision < pool.configRevision &&
      !driftedRunners.has(runner.runnerId)
    )
      driftedRunners.set(runner.runnerId, "config");
  }
  const previousUnhealthy = previous?.unhealthyContainers ?? {};
  if (deps.bunny) {
    const bunny = deps.bunny;
    const readOverview = (appId: string): Promise<BunnyOverview | null> => {
      let pending = bunnyCache?.overviews.get(appId);
      if (!pending) {
        pending = bunny.getOverview(appId).catch(() => null);
        bunnyCache?.overviews.set(appId, pending);
      }
      return pending;
    };
    const readApp = (appId: string): Promise<BunnyApp | null> => {
      if (!bunny.getApp) return Promise.resolve(null);
      let pending = bunnyCache?.apps.get(appId);
      if (!pending) {
        pending = bunny.getApp(appId).catch(() => null);
        bunnyCache?.apps.set(appId, pending);
      }
      return pending;
    };
    const observableRunners = pool.runners.filter(
      (runner): runner is typeof runner & { appId: string } =>
        runner.appId !== null &&
        (runner.state === "ready" || runner.state === "starting"),
    );
    const overviews = await Promise.all(
      observableRunners.map(async (runner) => {
        const overview = await readOverview(runner.appId);
        const ready = pendingDeployments.get(runner.runnerId);
        const recovered =
          overview &&
          ready &&
          (await verifyRunnerDeployment(
            overview,
            runner,
            ready,
            runner.sidecarPins ?? pool.extraContainers ?? [],
            readApp,
          )) === null;
        return { runner, overview, recovered };
      }),
    );
    for (const { runner, overview, recovered } of overviews) {
      if (!overview) continue;
      if (recovered)
        recoveredRegistrations.push({
          runnerId: runner.runnerId,
          appId: runner.appId,
        });
      let runnerFlaggedSidecar = false;
      for (const { pods } of overview.regions) {
        for (const pod of pods) {
          const evictedContainer = pod.containers.find((container) =>
            evictedStatusPattern.test(container.status),
          );
          if (evictedStatusPattern.test(pod.status) || evictedContainer) {
            const limitBytes =
              pod.ephemeralStorageLimitBytes || ephemeralStorageLimitBytes;
            const diskEviction =
              pod.ephemeralStorageBytes !== null &&
              limitBytes > 0 &&
              pod.ephemeralStorageBytes >=
                limitBytes * ephemeralStorageCriticalRatio;
            const reason = diskEviction
              ? "ephemeral-storage-evicted"
              : evictedContainer?.status || pod.status || "pod-evicted";
            await recordPodEviction(deps.store, {
              podId: pod.name,
              poolId: pool.poolId,
              runnerId: runner.runnerId,
              runnerName: runner.plannedName,
              reason,
              ephemeralBytes: pod.ephemeralStorageBytes,
              ephemeralLimitBytes: pod.ephemeralStorageLimitBytes,
              occurredAt: observedAt,
            }).catch((error: unknown) => {
              deps.log?.("loop-pod-eviction-record-error", {
                level: "warn",
                pool: pool.poolId,
                runner: runner.runnerId,
                pod: pod.name,
                error: error instanceof Error ? error.message : "unknown",
              });
            });
          }
          if (runner.state === "ready" && pod.ephemeralStorageBytes !== null) {
            const limitBytes =
              pod.ephemeralStorageLimitBytes || ephemeralStorageLimitBytes;
            const ratio =
              limitBytes > 0 ? pod.ephemeralStorageBytes / limitBytes : 0;
            if (ratio >= ephemeralStorageCriticalRatio) {
              highDiskRunners.push({
                runnerId: runner.runnerId,
                podId: pod.name,
                ratio,
              });
            }
          }
          if (
            runner.state === "ready" &&
            (pool.extraContainers?.length || pod.containers.length > 1)
          ) {
            const observedByName = new Map(
              pod.containers.map((container) => [container.name, container]),
            );
            const extraNames = new Set<string>([
              ...(pool.extraContainers?.map((entry) => entry.name) ?? []),
              ...pod.containers
                .filter((container) => container.name !== "runner")
                .map((container) => container.name),
            ]);
            for (const name of extraNames) {
              const container = observedByName.get(name);
              const key = `${runner.runnerId}:${pod.name}:${name}`;
              if (!container) {
                const firstSeen = previousUnhealthy[key] ?? observedAt;
                unhealthyContainers[key] = firstSeen;
                if (
                  !runnerFlaggedSidecar &&
                  observedAt - firstSeen >= unhealthySidecarGraceMs
                ) {
                  unhealthySidecarRunners.push({
                    runnerId: runner.runnerId,
                    podId: pod.name,
                    containerName: name,
                    reason: "missing",
                  });
                  runnerFlaggedSidecar = true;
                }
                continue;
              }
              const ready = isBunnyContainerReady(container);
              const hardFailure =
                containerFailureStatusPattern.test(container.status) ||
                (container.restarts !== null &&
                  container.restarts >= repeatedContainerRestarts) ||
                (!ready &&
                  container.exitCode !== null &&
                  container.exitCode !== 0);
              if (hardFailure) {
                unhealthyContainers[key] = previousUnhealthy[key] ?? observedAt;
                if (!runnerFlaggedSidecar) {
                  const reason =
                    container.restarts !== null &&
                    container.restarts >= repeatedContainerRestarts
                      ? `restarts:${container.restarts}`
                      : container.status;
                  unhealthySidecarRunners.push({
                    runnerId: runner.runnerId,
                    podId: pod.name,
                    containerName: name,
                    reason,
                  });
                  runnerFlaggedSidecar = true;
                }
              } else if (!ready) {
                const firstSeen = previousUnhealthy[key] ?? observedAt;
                unhealthyContainers[key] = firstSeen;
                if (
                  !runnerFlaggedSidecar &&
                  observedAt - firstSeen >= unhealthySidecarGraceMs
                ) {
                  unhealthySidecarRunners.push({
                    runnerId: runner.runnerId,
                    podId: pod.name,
                    containerName: name,
                    reason: container.status,
                  });
                  runnerFlaggedSidecar = true;
                }
              }
            }
          }
        }
      }
    }
    const expectedRunnerContainerDigest = isImageDigestPin(expectedDigest)
      ? expectedDigest
      : undefined;
    // A simultaneous sidecar change still needs the full release checks.
    if (bunny.getApp && pool.extraContainers?.length && pool.imageDigest) {
      const digestCandidates = observableRunners.filter(
        (runner) =>
          runner.state === "ready" &&
          (expectedDigest === null || runner.releaseDigest === expectedDigest),
      );
      const apps = await Promise.all(
        digestCandidates.map(async (runner) => ({
          runner,
          app: await readApp(runner.appId),
        })),
      );
      for (const { runner, app } of apps) {
        if (
          app &&
          !allContainersMatchDigests(
            app.containers,
            expectedRunnerContainerDigest,
            pool.extraContainers,
            runner.containersPerPod,
          )
        ) {
          driftedRunners.set(runner.runnerId, "release");
        }
      }
    }
  }
  return {
    activity,
    runners,
    idleRunners,
    busyRunners,
    runnerPodIds,
    busyPodIds,
    observedPods,
    workingRunners,
    recoveredRegistrations,
    ...(readFailure !== undefined ? { readFailure } : {}),
    analytics,
    highDiskRunners,
    unhealthySidecarRunners,
    unhealthyContainers,
    driftedRunners,
  };
}

/**
 * Group a pool's observed runners into pods by actual Bunny app/pod identity and
 * stored packing metadata, build its packing plan for the pool's effective maximum,
 * and compute a whole-pod scaling decision without misassigning mismatched pods.
 */
export function evaluatePoolPodScaling(
  pool: Pick<
    LoopPool,
    | "poolCeiling"
    | "operatingMaximum"
    | "region"
    | "runnerResources"
    | "extraContainers"
    | "runners"
  >,
  observed: Pick<Observed, "idleRunners" | "runnerPodIds" | "runners"> &
    Partial<Pick<Observed, "observedPods">>,
  desiredRunners: number,
  limits?: PodPackingLimits,
): {
  plan: RunnerPackingPlan;
  decision: PodScalingDecision;
  podOwners: Map<string, string>;
} | null {
  if (pool.poolCeiling === null) return null;
  const maxRunners = Math.min(
    pool.poolCeiling,
    pool.operatingMaximum ?? pool.poolCeiling,
  );
  const sidecars = (pool.extraContainers ?? [])
    .filter(
      (
        entry,
      ): entry is {
        name: string;
        cpuMillis: number;
        memoryMiB: number;
        image: { digest: string };
      } =>
        typeof entry.cpuMillis === "number" &&
        entry.cpuMillis > 0 &&
        typeof entry.memoryMiB === "number" &&
        entry.memoryMiB > 0,
    )
    .map(({ name, cpuMillis, memoryMiB }) => ({ name, cpuMillis, memoryMiB }));
  const plan = planRunnerPacking({
    runnerCount: maxRunners,
    ...(pool.runnerResources?.limits.cpuMillis !== undefined
      ? { cpuMillis: pool.runnerResources.limits.cpuMillis }
      : {}),
    ...(pool.runnerResources?.limits.memoryMiB !== undefined
      ? { memoryMiB: pool.runnerResources.limits.memoryMiB }
      : {}),
    extraContainers: sidecars,
    region: pool.region,
    ...(pool.runnerResources?.maxRunnersPerPod !== undefined
      ? { maxRunnersPerPod: pool.runnerResources.maxRunnersPerPod }
      : {}),
    ...(limits !== undefined ? { limits } : {}),
  });
  if (!plan.ok) return null;

  const evidenceById = new Map(observed.runners.map((r) => [r.runnerId, r]));
  const podOwners = new Map<string, string>();
  const rawPods: Array<{
    podId: string;
    appId: string | null;
    storedAppIndex: number | null;
    storedRole: "primary" | "remainder" | null;
    containers: RunningPodContainerState[];
  }> = [];

  // 1. Packed multi-container or multi-replica apps already grouped by observed Bunny pod ID.
  const coveredRunners = new Set<string>();
  if (observed.observedPods) {
    for (const pod of observed.observedPods.values()) {
      coveredRunners.add(pod.runnerId);
      podOwners.set(pod.podId, pod.runnerId);
      rawPods.push({
        podId: pod.podId,
        appId: pod.appId,
        storedAppIndex: pod.appIndex,
        storedRole: pod.role,
        containers: pod.containers,
      });
    }
  }

  // 2. Remaining runners (single-runner apps, or multiple runner rows sharing one Bunny pod ID).
  const sharedPodGroups = new Map<
    string,
    {
      runnerId: string;
      appId: string | null;
      storedAppIndex: number | null;
      storedRole: "primary" | "remainder" | null;
      containers: RunningPodContainerState[];
    }
  >();
  for (const runner of pool.runners) {
    if (coveredRunners.has(runner.runnerId)) continue;
    const expectedAgents = runner.containersPerPod * runner.replicas;
    if (expectedAgents > 1) {
      // Starting or unobserved packed app: represent its planned pods conservatively as busy until ready.
      for (let rep = 0; rep < runner.replicas; rep++) {
        const podId = `app:${runner.appId ?? runner.runnerId}:${rep}`;
        podOwners.set(podId, runner.runnerId);
        rawPods.push({
          podId,
          appId: runner.appId,
          storedAppIndex: runner.packingAppIndex,
          storedRole: runner.packingRole,
          containers: Array.from(
            { length: runner.containersPerPod },
            (_, idx) => ({
              runnerId: `${runner.runnerId}:${rep}:${idx}`,
              busy: !observed.idleRunners.has(runner.runnerId),
              idleSince:
                evidenceById.get(runner.runnerId)?.lastFinishedAt ?? null,
            }),
          ),
        });
      }
      continue;
    }
    const podId =
      observed.runnerPodIds.get(runner.runnerId) ?? `runner:${runner.runnerId}`;
    const existing = sharedPodGroups.get(podId);
    const busy = !observed.idleRunners.has(runner.runnerId);
    const idleSince = evidenceById.get(runner.runnerId)?.lastFinishedAt ?? null;
    if (existing) {
      existing.containers.push({ runnerId: runner.runnerId, busy, idleSince });
    } else {
      podOwners.set(podId, runner.runnerId);
      sharedPodGroups.set(podId, {
        runnerId: runner.runnerId,
        appId: runner.appId,
        storedAppIndex: runner.packingAppIndex,
        storedRole: runner.packingRole,
        containers: [{ runnerId: runner.runnerId, busy, idleSince }],
      });
    }
  }
  for (const [podId, group] of sharedPodGroups) {
    rawPods.push({
      podId,
      appId: group.appId,
      storedAppIndex: group.storedAppIndex,
      storedRole: group.storedRole,
      containers: group.containers,
    });
  }

  // Assign each observed pod to its exact planned app index:
  // - Prefer explicit persisted packingAppIndex when its container count matches the planned app.
  // - Keep replicas belonging to the same Bunny appId mapped to the same planned appIndex.
  // - Match by exact role + containersPerPod; never stuff mismatched pods into unrelated apps with spare slots.
  const remainderApp = plan.apps.find((app) => app.role === "remainder");
  const primaryApps = plan.apps.filter((app) => app.role === "primary");
  const assignedByApp = new Map<number, number>();
  const appIndexByBunnyApp = new Map<
    string,
    { appIndex: number; role: "primary" | "remainder" }
  >();
  const runningPods: RunningPodState[] = [];
  let unmappedAppIndex = 0;

  for (const pod of rawPods) {
    let resolved:
      { appIndex: number; role: "primary" | "remainder" } | undefined;
    if (pod.appId && appIndexByBunnyApp.has(pod.appId)) {
      resolved = appIndexByBunnyApp.get(pod.appId);
    } else if (pod.storedAppIndex !== null) {
      const exact = plan.apps.find(
        (app) =>
          app.index === pod.storedAppIndex &&
          app.containersPerPod === pod.containers.length,
      );
      if (exact) resolved = { appIndex: exact.index, role: exact.role };
    }
    if (!resolved) {
      const exactRemainder =
        remainderApp &&
        pod.containers.length === remainderApp.containersPerPod &&
        (pod.storedRole === null || pod.storedRole === "remainder") &&
        (assignedByApp.get(remainderApp.index) ?? 0) < remainderApp.replicas
          ? remainderApp
          : undefined;
      const exactPrimary = !exactRemainder
        ? primaryApps.find(
            (app) =>
              app.containersPerPod === pod.containers.length &&
              (pod.storedRole === null || pod.storedRole === "primary") &&
              (assignedByApp.get(app.index) ?? 0) < app.replicas,
          )
        : undefined;
      const matched = exactRemainder ?? exactPrimary;
      if (matched) {
        resolved = { appIndex: matched.index, role: matched.role };
      } else {
        // Legacy or mismatched pod: assign a synthetic negative appIndex so it counts toward
        // currentRunners and spin-down without skewing planned per-app replica counts in selectPodsToScaleUp.
        resolved = {
          appIndex: --unmappedAppIndex,
          role: pod.storedRole ?? "primary",
        };
      }
    }
    if (pod.appId && !appIndexByBunnyApp.has(pod.appId)) {
      appIndexByBunnyApp.set(pod.appId, resolved);
    }
    if (resolved.appIndex > 0) {
      assignedByApp.set(
        resolved.appIndex,
        (assignedByApp.get(resolved.appIndex) ?? 0) + 1,
      );
    }
    runningPods.push({
      podId: pod.podId,
      appIndex: resolved.appIndex,
      role: resolved.role,
      containers: pod.containers,
    });
  }

  const decision = planPodScaling(plan, runningPods, desiredRunners);
  return { plan, decision, podOwners };
}

/** The runners the scaling policy asks for, before the pool's limits and any runners it keeps. */
function intendedRunners(policy: ScalingPolicy, demand: PoolDemand): number {
  if (policy.mode === "activity" && demand.reason === "busy")
    return policy.busyTarget;
  if (
    policy.mode === "activity" &&
    (demand.reason === "cooldown" || demand.reason === "unknown")
  )
    return policy.idleMin;
  return demand.count;
}

function scheduleState(pool: LoopPool, now: number): ScheduleState | null {
  if (!pool.scheduleJson) return null;
  return evaluateSchedule(parseSchedule(JSON.parse(pool.scheduleJson)), now);
}

/**
 * One control-loop pass. For each pool it observes Buildkite activity,
 * persists it, resolves the schedule, overrides and scaling policy into a
 * target, and submits a system operation when the target differs from the
 * pool's runners and no capacity operation already holds the pool. When the
 * pool is at its target it may submit one idle refresh. Finally it records
 * the heartbeat. The operation engine does the provider work.
 */
export async function runPass(
  deps: LoopDependencies,
): Promise<PoolPassResult[]> {
  const lease = deps.lease();
  if (!lease) return [];
  const now = deps.now();
  const state = await loadLoopState(deps.store);
  const demand = new Map<string, { at: number; jobs: number }>();
  if (state.pools.some((pool) => pool.routingBackend !== "buildkite")) {
    // No runner has to poll for the first job. A failed provider read must
    // never turn a shared queue into an authoritative idle observation.
    const shared = state.pools.some((pool) => pool.routingBackend === "shared");
    const fresh =
      !shared ||
      !deps.refreshSharedJobs ||
      (await deps.refreshSharedJobs(lease).then(
        () => true,
        () => false,
      ));
    const at = deps.now();
    const [, , , , rows] = await deps.store.runBatch([
      leaseGuard(lease),
      // GitHub pickup can outlast the restart grace period. Fence the silent
      // supervisor in the same transaction as release so a late renewal
      // cannot cancel replacement or let the runner take another job.
      {
        sql: `UPDATE runner_credentials SET expires_at = {{now}}
              WHERE revoked_at IS NULL AND expires_at > {{now}}
                AND restart_at <= {{now}} - 60000
                AND runner_id IN (SELECT runner_id FROM runner_claims
                  WHERE finished_at IS NULL AND actual_github_id IS NOT NULL)`,
      },
      expireOrders,
      // Keep counting the job until GitHub finishes it or the app is gone.
      {
        sql: `UPDATE runner_claims SET finished_at = {{now}}, released = 1
              WHERE finished_at IS NULL AND actual_github_id IS NOT NULL
                AND EXISTS (SELECT 1 FROM runner_credentials c
                  WHERE c.runner_id = runner_claims.runner_id AND c.revoked_at IS NULL
                    AND c.restart_at <= {{now}} - 60000 AND c.expires_at <= {{now}})`,
      },
      {
        sql: `SELECT pool_id, count(*) AS jobs FROM (
              SELECT pool_id FROM dispatch_queue WHERE state IN ('waiting','claimed','running')
              UNION ALL
              SELECT c.pool_id FROM github_jobs j JOIN runner_claims c ON c.actual_github_id = j.job_id
                WHERE j.status = 'in_progress'
            ) GROUP BY pool_id`,
      },
    ]);
    const counts = new Map(
      rows!.map((r) => [String(r.pool_id), Number(r.jobs)]),
    );
    for (const pool of state.pools) {
      if (
        pool.routingBackend === "github" ||
        (pool.routingBackend === "shared" && fresh)
      ) {
        demand.set(pool.poolId, { at, jobs: counts.get(pool.poolId) ?? 0 });
      }
    }
  }
  // Budgets first: a hold or missing usage under an enforcing budget applies to this pass's targets.
  const budgets = await evaluateBudgets(deps, lease).catch((error: unknown) => {
    deps.log?.("loop-budget-read-error", { error: providerErrorKind(error) });
    return null;
  });
  const podPackingLimits =
    deps.podPackingLimits ??
    (deps.readPodPackingLimits
      ? await deps.readPodPackingLimits().catch(() => undefined)
      : undefined);
  const results: PoolPassResult[] = [];
  const queueAgentsCache = new Map<string, Promise<Registration[]>>();
  const bunnyCache: BunnyPassCache = { overviews: new Map(), apps: new Map() };
  // Read independent pools in pairs. Decisions, submissions and writes remain
  // in pool order. Never leave an observation running beyond this pass.
  for (let offset = 0; offset < state.pools.length; offset += 2) {
    const pair = state.pools.slice(offset, offset + 2);
    const reads = await Promise.allSettled(
      pair.map(async (pool) => {
        const previous = pool.activityJson
          ? (JSON.parse(pool.activityJson) as StoredPoolActivity)
          : null;
        return {
          previous,
          observed: await observe(
            deps,
            pool,
            previous,
            queueAgentsCache,
            bunnyCache,
          ),
        };
      }),
    );
    for (const [index, pool] of pair.entries()) {
      const read = reads[index]!;
      // If budgets couldn't be read at all, the pass changes nothing: a shutdown drain must not be superseded.
      const budget: PoolBudget =
        budgets?.get(pool.poolId) ??
        (budgets
          ? { mayGrow: true, shutdown: false, reason: null }
          : {
              mayGrow: false,
              shutdown: false,
              reason: "budget-unavailable",
              unavailable: true,
            });
      try {
        // A pool's explicit Off hold can drain it even when budget evaluation fails.
        const limits = pool.powerOff
          ? { ...budget, mayGrow: false, shutdown: true, unavailable: false }
          : budget;
        if (read.status === "rejected") throw read.reason;
        results.push(
          await passPool(
            deps,
            lease,
            state.fleetCeiling,
            state.fleetOccupied,
            pool,
            limits,
            read.value.previous,
            read.value.observed,
            podPackingLimits,
            demand.get(pool.poolId),
          ),
        );
      } catch (error) {
        if (error instanceof GuardFailedError) return results;
        results.push({
          poolId: pool.poolId,
          outcome: `error-${error instanceof Error ? error.name : "unknown"}`,
        });
      }
    }
  }
  // A deleted pool leaves the active lists once the Off drain has removed its runners.
  await archiveDeletedPools(deps.store, lease, deps.now()).catch(
    (error: unknown) => {
      deps.log?.("loop-archive-error", { error: providerErrorKind(error) });
    },
  );
  await recordHeartbeat(deps.store, lease, now).catch((error: unknown) => {
    deps.log?.("loop-heartbeat-error", { error: providerErrorKind(error) });
  });
  return results;
}

async function passPool(
  deps: LoopDependencies,
  lease: LeaseIdentity,
  fleetCeiling: number | null,
  fleetOccupied: number,
  pool: LoopPool,
  budget: PoolBudget,
  previous: StoredPoolActivity | null,
  observation: Observed,
  podPackingLimits?: PodPackingLimits,
  ledgerDemand?: { at: number; jobs: number },
): Promise<PoolPassResult> {
  let policy: ScalingPolicy | null = null;
  const policyIssues: PoolPolicyIssue[] = [];
  if (pool.scalingJson === null) {
    policyIssues.push("missing-scaling-policy");
  } else {
    try {
      policy = parseStoredScalingPolicy(pool.scalingJson);
    } catch {
      policyIssues.push("invalid-scaling-policy");
    }
  }
  if (pool.poolCeiling === null) policyIssues.push("missing-pool-ceiling");
  if (fleetCeiling === null) policyIssues.push("missing-fleet-ceiling");

  const observed =
    deps.now() - observation.activity.observedAt > poolObservationFreshnessMs
      ? await observe(deps, pool, previous)
      : observation;
  let now = deps.now();
  let queue: { at: number; jobs: number; idleSince: number } | undefined;
  const occupied = pool.runners.reduce(
    (sum, runner) => sum + runner.containersPerPod * runner.replicas,
    0,
  );
  const spares: Spare[] = [];
  const activeRecovery =
    pool.shutdownRecovery.idle ?? pool.shutdownRecovery.busy;
  const idleRecoveryAvailable =
    pool.powerOff &&
    !pool.activeCapacityOperation &&
    pool.shutdownRecovery.busy !== null &&
    pool.shutdownRecovery.idle === null;
  let result: PassDecision;
  if (budget.unavailable) {
    result = { poolId: pool.poolId, outcome: "budget-unavailable" };
  } else if (
    (budget.shutdown || pool.fleetStop) &&
    (pool.activeCapacityOperation?.startupReadback || idleRecoveryAvailable)
  ) {
    // Keep startup readback fenced while draining other runners. When it finishes under Off,
    // a newly ready idle runner can still drain beside a busy recovery.
    const ready = pool.runners.filter(
      ({ state, appId }) => state === "ready" && appId !== null,
    );
    const reason = budget.shutdown
      ? "budget-shutdown-recovery"
      : "fleet-stop-recovery";
    const candidate = await shutdownRecoveryCandidate(
      deps,
      pool,
      ready,
      observed,
      now,
      reason,
    );
    const stopTarget = budget.shutdown
      ? { shutdown: true }
      : { fleetStop: true };
    const fallbackOperationId =
      activeRecovery ?? pool.activeCapacityOperation?.id;
    result =
      candidate &&
      deps.writesEnabled &&
      !missingPilotGates(deps.verified).length
        ? await submit(
            deps,
            lease,
            pool,
            candidate.intentId,
            "retire-runner",
            {
              runnerId: candidate.runner.runnerId,
              ...stopTarget,
              recoveryLane: candidate.lane,
              idleRetry: candidate.idleRetry,
            },
            candidate.runner.runnerId,
            now,
            reason,
          )
        : {
            poolId: pool.poolId,
            outcome: "operation-active",
            ...(fallbackOperationId !== undefined
              ? { operationId: fallbackOperationId }
              : {}),
          };
  } else if (activeRecovery) {
    result = {
      poolId: pool.poolId,
      outcome: "operation-active",
      operationId: activeRecovery,
    };
  } else if (
    budget.shutdown &&
    (!policy || pool.poolCeiling === null || fleetCeiling === null)
  ) {
    // A shutdown hold drains a pool to zero whether or not it has a scaling policy.
    result = await stopWithoutPolicy(deps, lease, pool, now, true);
  } else if (
    (!policy || pool.poolCeiling === null || fleetCeiling === null) &&
    pool.fleetStop
  ) {
    result = await stopWithoutPolicy(deps, lease, pool, now, false);
  } else if (!policy || pool.poolCeiling === null || fleetCeiling === null) {
    // Without a policy nothing else moves the pool, but a shutdown drain whose hold is gone winds down.
    const active = pool.activeCapacityOperation;
    const shutdownDrain =
      active &&
      !active.finished &&
      active.initiatorType === "system" &&
      (JSON.parse(active.target) as { shutdown?: boolean }).shutdown === true;
    // An upgrade to a release the pool has since left is left to finish here: nothing would restore the
    // pool's size after a superseded replacement, and the next pass replaces its runner on the release left.
    if (shutdownDrain)
      await supersedeOperation(deps.store, lease, active.id, now);
    // A pool sized by hand still moves to its new release, one replacement at a time.
    const upgradable =
      !active &&
      outdatedRunners(pool, observed).length > 0 &&
      deps.writesEnabled &&
      !missingPilotGates(deps.verified).length &&
      observed.activity.complete &&
      pool.runners.every(({ state }) => state === "ready") &&
      pool.poolCeiling !== null &&
      fleetCeiling !== null;
    result = shutdownDrain
      ? { poolId: pool.poolId, outcome: "superseded" }
      : upgradable
        ? await upgrade(
            deps,
            lease,
            pool,
            observed,
            occupied,
            budget,
            fleetCeiling!,
            fleetOccupied,
            now,
          )
        : {
            poolId: pool.poolId,
            outcome: policyIssues.includes("invalid-scaling-policy")
              ? "invalid-scaling-policy"
              : "no-policy",
          };
  } else {
    let schedule = scheduleState(pool, now);
    let availability = resolveAvailability(schedule, pool.override, now);
    // Destination demand alone cannot size a split pool. Keep the current
    // capacity through replacement. Stops, closed schedules and caps still apply.
    const moving =
      pool.runners.some((r) => r.previousQueue) &&
      availability.open &&
      !budget.shutdown &&
      !pool.fleetStop &&
      !pool.powerOff;
    if (
      !moving &&
      policy.mode === "queue" &&
      availability.open &&
      !budget.shutdown &&
      !pool.fleetStop &&
      !(availability.source === "override" && availability.target !== null)
    ) {
      try {
        const sample =
          pool.routingBackend !== "buildkite"
            ? ledgerDemand
            : pool.sharedQueue
              ? undefined
              : await routingBackendFor(pool).demand(deps, pool, 4_000);
        const checkedAt = deps.now();
        if (
          sample &&
          sample.at <= checkedAt &&
          checkedAt - sample.at <= poolObservationFreshnessMs
        ) {
          const continuous =
            previous?.queueIdleSince !== undefined &&
            (pool.routingBackend === "buildkite" ||
              (observed.activity.latestFinish ?? 0) <= previous.observedAt) &&
            now - previous.observedAt <= poolObservationFreshnessMs;
          const idleAnchor =
            !continuous &&
            sample.jobs === 0 &&
            previous !== null &&
            previous.observedAt <= now &&
            now - previous.observedAt <= poolObservationFreshnessMs &&
            observed.activity.complete &&
            observed.activity.state === "idle" &&
            observed.idleRunners.size === pool.runners.length &&
            observed.activity.latestFinish !== null &&
            observed.activity.latestFinish > previous.observedAt
              ? Math.min(now, observed.activity.latestFinish)
              : now;
          queue = {
            ...sample,
            idleSince: continuous ? previous.queueIdleSince! : idleAnchor,
          };
        }
      } catch (error) {
        deps.log?.("loop-buildkite-queue-error", {
          pool: pool.poolId,
          error: providerErrorKind(error),
        });
      }
      // A schedule or a manual override may expire while reading Buildkite.
      now = deps.now();
      schedule = scheduleState(pool, now);
      availability = resolveAvailability(schedule, pool.override, now);
      if (!queue && availability.open)
        observed.readFailure ??= pool.sharedQueue
          ? "shared-queue"
          : "queue-metrics";
    }
    const opening =
      availability.open &&
      availability.source === "schedule" &&
      schedule !== null &&
      schedule.currentTransition.kind === "open" &&
      now - schedule.currentTransition.at < openingWindowMs;
    // The target for a given number of managed runners, so a refresh can be judged at its steady size.
    const targetFor = (managedCount: number) => {
      const demand = poolDemand({
        policy: policy!,
        availability,
        ...(queue !== undefined ? { queue } : {}),
        activity: observed.activity,
        now,
        freshnessMs: poolObservationFreshnessMs,
        managedCount,
        opening,
        // A shutdown hold drains the pool to zero through the usual retirement path.
        shutdownHold: budget.shutdown,
      });
      const requested =
        moving && demand.reason !== "manual" ? managedCount : demand.count;
      const target = clampCapacity(requested, {
        perPoolAdmin: pool.poolCeiling!,
        perPoolOperating: pool.operatingMaximum ?? pool.poolCeiling!,
        fleetRemainingForPool: Math.max(
          0,
          fleetCeiling - (fleetOccupied - occupied),
        ),
        // The engine checks the account quota against the live inventory before each create.
        appQuotaRemainingForPool: Number.MAX_SAFE_INTEGER,
        managedCount,
        allowedIncreaseByBudget: budget.mayGrow ? null : 0,
      });
      return { demand, target };
    };
    let { demand, target } = targetFor(occupied);
    const fleetStop = !budget.shutdown && pool.fleetStop;
    // Require continuously spare capacity and an advancing demand sample.
    // Never reduce for a paused, starting or unidentified fleet member.
    const active = pool.activeCapacityOperation;
    const bound =
      active?.kind === "scale"
        ? (JSON.parse(active.target) as { spare?: Spare }).spare
        : undefined;
    let trim: Spare | undefined;
    const at = observed.activity.observedAt;
    if (
      deps.trimIdleRunners &&
      policy.mode === "queue" &&
      demand.reason === "busy" &&
      target === occupied &&
      queue &&
      queue.jobs > 0 &&
      queue.jobs < occupied &&
      !pool.fleetStop &&
      observed.activity.complete &&
      at <= now &&
      now - at <= poolObservationFreshnessMs &&
      observed.analytics.every(
        (r) =>
          r.agent &&
          ((r.state === "ready" &&
            (r.activity === "idle" || r.activity === "busy")) ||
            (r.state === "draining" &&
              r.runnerId === bound?.runnerId &&
              r.agent.id === bound.agentId &&
              (r.activity === "idle" || r.activity === "paused"))),
      )
    ) {
      const prior =
        previous &&
        previous.observedAt <= at &&
        at - previous.observedAt <= poolObservationFreshnessMs
          ? previous.spares
          : undefined;
      const byId = new Map(prior?.map((spare) => [spare.runnerId, spare]));
      const evidence = new Map(observed.runners.map((r) => [r.runnerId, r]));
      const observedThrough = Math.min(at, queue.at);
      const canStart =
        observedThrough + poolObservationFreshnessMs - now >= minSpareWindowMs;
      for (const { runnerId, agent, activity } of observed.analytics) {
        if (
          !agent ||
          (activity !== "idle" &&
            !(activity === "paused" && bound?.runnerId === runnerId))
        )
          continue;
        // Spin-down safety: never trim an idle runner when a sibling runner in the same pod is busy.
        const podId = observed.runnerPodIds.get(runnerId);
        if (podId && observed.busyPodIds.has(podId)) continue;
        const last = byId.get(runnerId);
        const runner = evidence.get(runnerId);
        if (runner?.listedFinish === undefined) continue;
        const { generation, listedFinish: finished } = runner;
        const since =
          last?.agentId === agent.id &&
          last.finished === finished &&
          last.generation === generation
            ? last.since
            : at;
        const spare = {
          runnerId,
          agentId: agent.id,
          generation,
          since,
          finished,
        };
        spares.push(spare);
        const deadline = since + policy.poolIdleMinutes * minute;
        if (
          bound &&
          (bound.runnerId !== runnerId ||
            bound.agentId !== agent.id ||
            bound.finished !== finished ||
            bound.generation !== generation ||
            bound.since !== since)
        )
          continue;
        if (
          !trim &&
          (bound || canStart) &&
          observedThrough > since &&
          observedThrough >= deadline
        )
          trim = spare;
      }
      if (trim) {
        // Queue has no warm floor. Re-evaluate the policy at the proposed occupancy
        // so a reduction can never cross the target for current demand.
        const reduced = targetFor(occupied - 1);
        if (reduced.target === occupied - 1) {
          target = reduced.target;
          demand = reduced.demand;
        } else trim = undefined;
      }
    }
    let podScaling: PodScalingDecision | undefined;
    let podScaleUpPacking:
      | Array<{
          appIndex: number;
          role: "primary" | "remainder";
          containersPerPod: number;
          replicas: number;
        }>
      | undefined;
    let podScaleDownRunnerIds: string[] | undefined;
    // Never round the occupancy hold up, but keep whole-app retirement for cap changes.
    if ((!moving || target !== occupied) && !budget.shutdown && !fleetStop) {
      const podCounts = new Map<string, number>();
      for (const podId of observed.runnerPodIds.values()) {
        podCounts.set(podId, (podCounts.get(podId) ?? 0) + 1);
      }
      const hasMultiRunnerPod =
        [...podCounts.values()].some((count) => count > 1) ||
        pool.runners.some((r) => r.containersPerPod > 1 || r.replicas > 1);
      // New supervisor apps have one rotating credential and cannot share a container template.
      const hasPackingConfig = Boolean(
        pool.routingBackend === "buildkite" &&
        podPackingLimits &&
        pool.runnerResources &&
        pool.runnerResources.overrides.length === 0 &&
        (pool.runnerResources.limits.cpuMillis !== undefined ||
          pool.runnerResources.limits.memoryMiB !== undefined ||
          pool.runnerResources.maxRunnersPerPod !== undefined),
      );
      if (hasMultiRunnerPod || hasPackingConfig) {
        const evaluated = evaluatePoolPodScaling(
          pool,
          observed,
          target,
          podPackingLimits,
        );
        if (
          evaluated &&
          (hasMultiRunnerPod ||
            evaluated.plan.runnersPerPod > 1 ||
            evaluated.plan.remainderRunners > 0)
        ) {
          const fleetRemainingForPool = Math.max(
            0,
            fleetCeiling - (fleetOccupied - occupied),
          );
          const maxAllowed = budget.mayGrow
            ? Math.min(
                pool.poolCeiling,
                pool.operatingMaximum ?? pool.poolCeiling,
                fleetRemainingForPool,
              )
            : occupied;
          let decision = evaluated.decision;
          if (
            decision.direction === "up" &&
            decision.targetRunners > maxAllowed
          ) {
            const capped = evaluatePoolPodScaling(
              pool,
              observed,
              Math.max(occupied, maxAllowed),
              podPackingLimits,
            );
            decision =
              capped && capped.decision.targetRunners <= maxAllowed
                ? capped.decision
                : {
                    direction: "steady",
                    desiredRunners: decision.desiredRunners,
                    currentRunners: decision.currentRunners,
                    targetRunners: occupied,
                    scaleUp: [],
                    scaleDown: [],
                    blockedByBusySibling: 0,
                  };
          }
          podScaling = decision;
          // Respect busy-sibling spin-down safety and whole-pod step sizing.
          target = decision.targetRunners;
          if (decision.direction === "up" && decision.scaleUp.length > 0) {
            podScaleUpPacking = decision.scaleUp.flatMap((action) => {
              const app = evaluated.plan.apps.find(
                (entry) => entry.index === action.appIndex,
              );
              return app
                ? [
                    {
                      appIndex: action.appIndex,
                      role: action.role,
                      containersPerPod: app.containersPerPod,
                      replicas: action.addReplicas,
                    },
                  ]
                : [];
            });
          } else if (
            decision.direction === "down" &&
            decision.scaleDown.length > 0
          ) {
            const runnerById = new Map(
              pool.runners.map((r) => [r.runnerId, r]),
            );
            const observedPodsByOwner = new Map<string, number>();
            for (const ownerId of evaluated.podOwners.values()) {
              observedPodsByOwner.set(
                ownerId,
                (observedPodsByOwner.get(ownerId) ?? 0) + 1,
              );
            }
            const selectedPodsByOwner = new Map<string, number>();
            for (const action of decision.scaleDown) {
              const ownerId = evaluated.podOwners.get(action.podId);
              if (!ownerId) continue;
              selectedPodsByOwner.set(
                ownerId,
                (selectedPodsByOwner.get(ownerId) ?? 0) + 1,
              );
            }
            // A Bunny app is deleted as a whole unit, so a multi-replica packed app can only be
            // retired when every one of its replicas is idle and selected for scale-down.
            // Never delete a multi-replica app for a partial replica reduction.
            const fullySelectedOwners = new Set<string>();
            for (const [ownerId, selectedCount] of selectedPodsByOwner) {
              const owner = runnerById.get(ownerId);
              const totalPods = Math.max(
                observedPodsByOwner.get(ownerId) ?? 0,
                owner?.replicas ?? 1,
              );
              if (selectedCount >= totalPods) {
                fullySelectedOwners.add(ownerId);
              }
            }
            const executableScaleDown = decision.scaleDown.filter((action) => {
              const ownerId = evaluated.podOwners.get(action.podId);
              return ownerId !== undefined && fullySelectedOwners.has(ownerId);
            });
            if (executableScaleDown.length !== decision.scaleDown.length) {
              const removedRunners = executableScaleDown.reduce(
                (sum, action) => sum + action.runnersRemoved,
                0,
              );
              decision = {
                ...decision,
                direction: executableScaleDown.length > 0 ? "down" : "steady",
                targetRunners: Math.max(0, occupied - removedRunners),
                scaleDown: executableScaleDown,
              };
              podScaling = decision;
              target = decision.targetRunners;
              trim = undefined;
            }
            const seen = new Set<string>();
            const orderedIds: string[] = [];
            for (const action of decision.scaleDown) {
              const ownerId = evaluated.podOwners.get(action.podId);
              if (ownerId && !seen.has(ownerId)) {
                seen.add(ownerId);
                orderedIds.push(ownerId);
              }
            }
            if (orderedIds.length > 0) {
              podScaleDownRunnerIds = orderedIds;
              if (
                pool.runners.some(
                  (r) =>
                    orderedIds.includes(r.runnerId) &&
                    r.containersPerPod * r.replicas > 1,
                )
              ) {
                trim = undefined;
              }
            }
          }
        }
      }
    }
    // A scheduled close keeps dispatch open for the quiet time, so a late job
    // still runs and restarts the countdown. A manual stop applies at once.
    let stopPending = false;
    if (
      target < occupied &&
      demand.reason === "closed" &&
      availability.source === "schedule" &&
      schedule &&
      policy.shutdownQuietMinutes > 0
    ) {
      const deadline = shutdownQuietDeadline(
        observed.activity,
        policy,
        schedule.currentTransition.at,
        now,
        poolObservationFreshnessMs,
      );
      if (deadline === null || observed.activity.observedAt < deadline) {
        stopPending = true;
        target = occupied;
      }
    }
    const missing = missingPilotGates(deps.verified);
    // An explicit target can already exclude the temporary replacement.
    // Scaling first could discard the healthy destination and restart the move.
    const recovery =
      moving &&
      !active &&
      !stopPending &&
      deps.writesEnabled &&
      !missing.length &&
      target > 0 &&
      target < occupied
        ? await resumeQueueDrain(
            deps,
            lease,
            pool,
            observed,
            occupied,
            now,
            (count) => count === target && targetFor(count).target === count,
          )
        : null;
    if (recovery) {
      result = { ...recovery, demand, target };
    } else if (active) {
      // A control-loop operation that no longer matches the target winds down so the pass can recompute.
      // A refresh keeps the pool at the steady size it recorded, so it is
      // judged by the target with that many runners managed: its own temporary
      // successor doesn't count, but a policy that now wants another runner at
      // that size (a busy job, a higher count) or fewer (a stop) supersedes it.
      // A scheduled close still in its quiet time keeps it, as it keeps the pool.
      const recorded = JSON.parse(active.target) as {
        runnerId?: string;
        runners?: number;
        steady?: number;
        shutdown?: boolean;
        fleetStop?: boolean;
      };
      const activeRunner = recorded.runnerId
        ? pool.runners.find((r) => r.runnerId === recorded.runnerId)
        : undefined;
      const activeCapacity = activeRunner
        ? activeRunner.containersPerPod * activeRunner.replicas
        : 1;
      const steadyTarget = (() => {
        if (recorded.steady === undefined) return null;
        const atSteady = targetFor(recorded.steady);
        return stopPending && atSteady.demand.reason === "closed"
          ? recorded.steady
          : atSteady.target;
      })();
      const stale =
        staleUpgrade(active, pool) ||
        (!active.finished &&
          active.initiatorType === "system" &&
          (active.kind === "replace-runner"
            ? steadyTarget === null
              ? target < occupied - activeCapacity || target > occupied
              : steadyTarget !== recorded.steady
            : // A scale is judged by its kind of drain too: a budget shutdown pauses busy runners, an ordinary one doesn't.
              recorded.runners !== target ||
              (recorded.shutdown === true) !==
                (demand.reason === "shutdown-hold") ||
              (recorded.fleetStop === true) !== fleetStop));
      if (stale) await supersedeOperation(deps.store, lease, active.id, now);
      result = {
        poolId: pool.poolId,
        outcome: stale ? "superseded" : "operation-active",
        demand,
        target,
        operationId: active.id,
      };
    } else if (stopPending) {
      result = { poolId: pool.poolId, outcome: "stop-pending", demand, target };
    } else if (target !== occupied && !deps.writesEnabled) {
      result = {
        poolId: pool.poolId,
        outcome: "writes-disabled",
        demand,
        target,
      };
    } else if (target < occupied && missing.length) {
      // The engine would only defer it, so don't submit a reduction it can't carry out.
      result = {
        poolId: pool.poolId,
        outcome: "retirement-not-verified",
        demand,
        target,
      };
    } else if (
      target < occupied &&
      !budget.shutdown &&
      !fleetStop &&
      pool.runners.some(
        (runner) => runner.state === "starting" && runner.registrationTimeout,
      )
    ) {
      // Alert facts already report the unresolved timeout. Avoid repeatedly taking
      // the operation slot for a reduction that could remove the healthy runner.
      result = {
        poolId: pool.poolId,
        outcome: "registration-timeout",
        demand,
        target,
      };
    } else if (target !== occupied) {
      // One intent per target, reason and schedule window, so retries share its backoff.
      const intent = `scale:${target}:${demand.reason}:${schedule?.currentTransition.key ?? "always"}`;
      // A budget shutdown says so, and the engine retires only while that hold is persisted.
      const scaleTarget: Record<string, unknown> = trim
        ? {
            runners: target,
            spare: trim,
            expires: Math.min(at, queue!.at) + poolObservationFreshnessMs,
          }
        : demand.reason === "shutdown-hold"
          ? { runners: target, shutdown: true }
          : fleetStop
            ? { runners: target, fleetStop: true }
            : { runners: target };
      if (podScaleUpPacking?.length) scaleTarget.packing = podScaleUpPacking;
      if (podScaleDownRunnerIds?.length)
        scaleTarget.retireRunnerIds = podScaleDownRunnerIds;
      result = {
        ...(await submit(
          deps,
          lease,
          pool,
          intent,
          "scale",
          scaleTarget,
          undefined,
          now,
        )),
        demand,
        target,
        ...(podScaling ? { podScaling } : {}),
      };
    } else if (
      observed.highDiskRunners.some(({ runnerId }) =>
        observed.workingRunners.has(runnerId),
      ) &&
      deps.writesEnabled
    ) {
      result = {
        ...(await guardHighDiskRunner(
          deps,
          lease,
          pool,
          observed,
          occupied,
          budget,
          fleetCeiling,
          fleetOccupied,
          missing,
          now,
        )),
        demand,
        target,
      };
    } else if (
      observed.unhealthySidecarRunners.length > 0 &&
      deps.writesEnabled
    ) {
      result = {
        ...(await replaceUnhealthySidecarRunner(
          deps,
          lease,
          pool,
          observed,
          occupied,
          budget,
          fleetCeiling,
          fleetOccupied,
          missing,
          now,
        )),
        demand,
        target,
      };
    } else if (
      outdatedRunners(pool, observed).length &&
      deps.writesEnabled &&
      !missing.length &&
      observed.activity.complete &&
      pool.runners.every(({ state }) => state === "ready")
    ) {
      // A pool on a new release replaces its runners one at a time: create on the new release, verify it registers,
      // then drain one idle runner on the old release. Only one replacement holds the pool at a time.
      result = {
        ...(await upgrade(
          deps,
          lease,
          pool,
          observed,
          occupied,
          budget,
          fleetCeiling,
          fleetOccupied,
          now,
          targetFor,
        )),
        demand,
        target,
      };
    } else if (
      deps.writesEnabled &&
      !missing.length &&
      observed.activity.complete &&
      budget.mayGrow &&
      (demand.reason === "fixed" ||
        demand.reason === "warm" ||
        demand.reason === "manual") &&
      pool.runners.every(({ state }) => state === "ready") &&
      // A refresh creates the successor first, so it needs room for at least one runner.
      occupied <
        Math.min(pool.poolCeiling, pool.operatingMaximum ?? pool.poolCeiling) &&
      fleetOccupied < fleetCeiling
    ) {
      // Refresh only from complete evidence, at a settled target, with every runner ready.
      result = {
        ...(await refresh(
          deps,
          lease,
          pool,
          policy,
          observed,
          occupied,
          fleetCeiling,
          fleetOccupied,
          now,
        )),
        demand,
        target,
      };
    } else {
      result = {
        poolId: pool.poolId,
        outcome: "steady",
        demand,
        target,
        ...(podScaling ? { podScaling } : {}),
      };
    }
  }

  // The chosen refresh target records that this idle spell has been refreshed.
  const refreshed =
    result.outcome === "submitted" &&
    result.operationId &&
    result.refreshRunnerId;
  // Repeated passes keep the original Activity timestamp until the reason changes.
  const policyNotice: PoolPolicyNotice | undefined = policyIssues.length
    ? {
        at:
          previous?.policyNotice?.issues.join() === policyIssues.join()
            ? previous.policyNotice.at
            : now,
        issues: policyIssues,
      }
    : undefined;
  const { submittedRevision, ...pass } = result;
  // A shutdown can work toward zero even when there is no policy or a recovery operation is active.
  const target =
    pass.target ??
    (!budget.unavailable && (budget.shutdown || pool.fleetStop) ? 0 : null);
  // Say when the pool's own ceiling or operating maximum holds it below what scaling asks for.
  const poolMaximum =
    pool.poolCeiling === null
      ? null
      : Math.min(pool.poolCeiling, pool.operatingMaximum ?? pool.poolCeiling);
  const requested =
    policy && pass.demand ? intendedRunners(policy, pass.demand) : null;
  const capped =
    requested !== null && poolMaximum !== null && requested > poolMaximum
      ? { requested, maximum: poolMaximum }
      : undefined;
  const capacityTarget =
    target === null || !budget.targetBudgets
      ? undefined
      : {
          count: target,
          revision: submittedRevision ?? pool.revision,
          budgets: budget.targetBudgets,
          ...(capped ? { capped } : {}),
        };
  const queueIdleSince =
    queue?.jobs === 0 &&
    (pool.routingBackend === "buildkite" ||
      (observed.activity.complete && observed.activity.state === "idle"))
      ? queue.idleSince
      : undefined;
  const budgetFailure =
    budget.unavailable || budget.reason === "budget-unavailable"
      ? "budget-unavailable"
      : budget.usageCheckFailed
        ? "budget-usage-unavailable"
        : undefined;
  // A blocked upgrade may not have an operation from which the dashboard can read a reason.
  const waitReason =
    pass.outcome === "upgrade-waiting-for-room"
      ? "replacement-headroom"
      : pass.outcome === "upgrade-waiting-for-budget" || budget.unavailable
        ? budget.reason
        : null;
  const abandonedBefore = pool.runners.some(
    (r) => r.abandonedScale && !r.registrationTimeout,
  )
    ? now - registrationTimeoutMs
    : undefined;
  await recordObservation(deps.store, lease, {
    poolId: pool.poolId,
    activity: observed.activity,
    snapshot: {
      ...observed.activity,
      ...(waitReason
        ? { rolloutWait: { revision: pool.revision, reason: waitReason } }
        : {}),
      ...(policyNotice !== undefined ? { policyNotice } : {}),
      ...(capacityTarget !== undefined ? { capacityTarget } : {}),
      ...(spares.length ? { spares } : {}),
      ...(Object.keys(observed.unhealthyContainers).length
        ? { unhealthyContainers: observed.unhealthyContainers }
        : {}),
      ...(queueIdleSince !== undefined ? { queueIdleSince } : {}),
      ...(observed.readFailure !== undefined
        ? { observationFailure: observed.readFailure }
        : {}),
      ...(budgetFailure !== undefined ? { budgetFailure } : {}),
    },
    analytics: { region: pool.region, runners: observed.analytics },
    recoveredRegistrations: observed.recoveredRegistrations,
    ...(abandonedBefore !== undefined ? { abandonedBefore } : {}),
    runners: observed.runners.map((runner) =>
      refreshed && runner.runnerId === result.refreshRunnerId
        ? {
            ...runner,
            refreshedGeneration: runner.generation,
            refreshOperationId: result.operationId!,
          }
        : runner,
    ),
  });
  return {
    ...pass,
    ...(budget.reason ? { budget: budget.reason } : {}),
    ...(policyNotice ? { policyIssues } : {}),
  };
}

async function shutdownRecoveryCandidate(
  deps: LoopDependencies,
  pool: LoopPool,
  ready: LoopPool["runners"],
  observed: Observed,
  now: number,
  reason: "budget-shutdown-recovery" | "fleet-stop-recovery",
) {
  const shutdown = reason === "budget-shutdown-recovery";
  const intentPrefix = shutdown ? "shutdown-recovery" : reason;
  const working = ready.filter(
    ({ runnerId, powerDrainRetryAt }) =>
      observed.workingRunners.has(runnerId) &&
      (!pool.powerOff ||
        powerDrainRetryAt === null ||
        powerDrainRetryAt <= now),
  );
  const select = async (lane: "idle" | "busy") => {
    if (pool.shutdownRecovery[lane]) return;
    const idle = lane === "idle";
    let oldest:
      | {
          runner: (typeof working)[number];
          intentId: string;
          finishedAt: number;
        }
      | undefined;
    for (const runner of working) {
      if (observed.idleRunners.has(runner.runnerId) !== idle) continue;
      const intentId = `${intentPrefix}:${runner.runnerId}`;
      // Older fleet-stop attempts may still use the budget recovery prefix.
      const attempt = await lastIntentAttempt(
        deps.store,
        pool.poolId,
        intentId,
        reason,
      );
      // Within each group, first attempts get a turn even after an older cooldown expires.
      if (!attempt) return { runner, intentId, lane, idleRetry: undefined };
      const wait = Math.min(
        maxBackoffMs,
        retryBackoffMs * 2 ** (attempt.attempts - 1),
      );
      if (
        attempt.finishedAt !== null &&
        now - attempt.finishedAt >= wait &&
        (!oldest || attempt.finishedAt < oldest.finishedAt)
      ) {
        oldest = { runner, intentId, finishedAt: attempt.finishedAt };
      }
    }
    if (oldest)
      return {
        runner: oldest.runner,
        intentId: oldest.intentId,
        lane,
        idleRetry: idle || undefined,
      };
  };
  const idle = await select("idle");
  if (!shutdown) return idle;
  // An untried idle runner gets its first turn. After repeated failed idle retries,
  // an eligible busy runner gets the slot even if more idle retries are due.
  if (
    idle &&
    (!idle.idleRetry ||
      pool.shutdownRecovery.busy ||
      !working.some(({ runnerId }) => !observed.idleRunners.has(runnerId)) ||
      !(await idleRecoveryRetriesExhausted(
        deps.store,
        pool.poolId,
        maxConsecutiveIdleRecoveryRetries,
      )))
  )
    return idle;
  return (await select("busy")) ?? idle;
}

/** Drain a pool with no scaling policy after a fleet stop or under a budget shutdown hold. */
async function stopWithoutPolicy(
  deps: LoopDependencies,
  lease: LeaseIdentity,
  pool: LoopPool,
  now: number,
  shutdown: boolean,
): Promise<PassDecision> {
  const occupied = pool.runners.reduce(
    (sum, r) => sum + r.containersPerPod * r.replicas,
    0,
  );
  const active = pool.activeCapacityOperation;
  if (active) {
    const recorded = JSON.parse(active.target) as {
      runners?: number;
      shutdown?: boolean;
    };
    const stale =
      !active.finished &&
      active.initiatorType === "system" &&
      (recorded.runners !== 0 || (recorded.shutdown === true) !== shutdown);
    if (stale) await supersedeOperation(deps.store, lease, active.id, now);
    return {
      poolId: pool.poolId,
      outcome: stale ? "superseded" : "operation-active",
      target: 0,
      operationId: active.id,
    };
  }
  if (occupied === 0)
    return { poolId: pool.poolId, outcome: "steady", target: 0 };
  if (!deps.writesEnabled)
    return { poolId: pool.poolId, outcome: "writes-disabled", target: 0 };
  if (missingPilotGates(deps.verified).length)
    return {
      poolId: pool.poolId,
      outcome: "retirement-not-verified",
      target: 0,
    };
  const reason = shutdown ? "shutdown-hold" : "fleet-stop";
  const target = shutdown
    ? { runners: 0, shutdown: true }
    : { runners: 0, fleetStop: true };
  return {
    ...(await submit(
      deps,
      lease,
      pool,
      `scale:0:${reason}:no-policy`,
      "scale",
      target,
      undefined,
      now,
    )),
    target: 0,
  };
}

/**
 * A control-loop upgrade still running toward a release the pool has since moved off, as a rollback does,
 * or a runner setup rollout for a setup saved over since.
 * Only a pool with a scaling policy supersedes it, since its policy then restores the pool's size.
 */
function staleUpgrade(
  active: NonNullable<LoopPool["activeCapacityOperation"]>,
  pool: LoopPool,
): boolean {
  if (
    active.finished ||
    active.initiatorType !== "system" ||
    active.kind !== "replace-runner"
  )
    return false;
  const recorded = JSON.parse(active.target) as {
    upgrade?: boolean;
    digest?: string;
    configRevision?: number;
  };
  // A runner setup rollout is re-evaluated against the setup saved since.
  if (recorded.configRevision !== undefined)
    return recorded.configRevision !== pool.configRevision;
  const digest = active.rollbackDigest ?? recorded.digest;
  // Smoke verification handles the changed pin and can drain the temporary successor itself.
  return (
    active.step !== "smoke" &&
    recorded.upgrade === true &&
    digest !== undefined &&
    digest !== pool.imageDigest
  );
}

/**
 * Pause or replace a runner whose Bunny-reported ephemeral disk reading reached
 * >= 90% of its 10 GiB limit, preventing the next job from triggering pod
 * eviction. (Bunny's overview API reports a single per-pod disk figure even
 * though the 10 GiB cap is enforced per container.)
 */
async function guardHighDiskRunner(
  deps: LoopDependencies,
  lease: LeaseIdentity,
  pool: LoopPool,
  observed: Observed,
  steady: number,
  budget: PoolBudget,
  fleetCeiling: number,
  fleetOccupied: number,
  missingGates: readonly PilotGate[],
  now: number,
): Promise<PassDecision> {
  const highDisk = [...observed.highDiskRunners]
    .filter(({ runnerId }) => observed.workingRunners.has(runnerId))
    .sort((a, b) => b.ratio - a.ratio)[0]!;
  const highDiskRunner = pool.runners.find(
    (r) => r.runnerId === highDisk.runnerId,
  );
  const candidateCapacity = highDiskRunner
    ? highDiskRunner.containersPerPod * highDiskRunner.replicas
    : 1;
  const canReplace =
    missingGates.length === 0 &&
    budget.mayGrow &&
    observed.idleRunners.has(highDisk.runnerId);
  const room =
    steady + candidateCapacity <=
      Math.min(pool.poolCeiling!, pool.operatingMaximum ?? pool.poolCeiling!) &&
    fleetOccupied + candidateCapacity <= fleetCeiling;
  if (canReplace && room) {
    return submit(
      deps,
      lease,
      pool,
      `disk-replace:${highDisk.runnerId}:${highDisk.podId}`,
      "replace-runner",
      { runnerId: highDisk.runnerId, steady },
      highDisk.runnerId,
      now,
      "ephemeral-storage-high",
    );
  }
  if (observed.workingRunners.has(highDisk.runnerId)) {
    return submit(
      deps,
      lease,
      pool,
      `disk-pause:${highDisk.runnerId}:${highDisk.podId}`,
      "pause-agent",
      { runnerId: highDisk.runnerId, timeoutMinutes: 60 },
      highDisk.runnerId,
      now,
      "ephemeral-storage-high",
    );
  }
  return { poolId: pool.poolId, outcome: "steady" };
}

/**
 * Replace a runner whose extra container is failing, restarting repeatedly, or
 * persistently unready. Rate-limited per pool so a broken sidecar image cannot
 * churn Bunny apps infinitely.
 */
async function replaceUnhealthySidecarRunner(
  deps: LoopDependencies,
  lease: LeaseIdentity,
  pool: LoopPool,
  observed: Observed,
  steady: number,
  budget: PoolBudget,
  fleetCeiling: number,
  fleetOccupied: number,
  missingGates: readonly PilotGate[],
  now: number,
): Promise<PassDecision> {
  const candidate =
    observed.unhealthySidecarRunners.find(({ runnerId }) =>
      observed.workingRunners.has(runnerId),
    ) ?? observed.unhealthySidecarRunners[0]!;
  const recent = await recentSystemAttempts(deps.store, pool.poolId, 16);
  const recentSidecarReplacements = recent.filter(
    (attempt) =>
      attempt.reason === "container-unhealthy" &&
      (attempt.finishedAt === null ||
        now - attempt.finishedAt < unhealthySidecarWindowMs),
  ).length;
  if (recentSidecarReplacements >= maxUnhealthySidecarReplacements) {
    deps.log?.("loop-sidecar-replacement-rate-limited", {
      level: "warn",
      pool: pool.poolId,
      runner: candidate.runnerId,
      container: candidate.containerName,
      recentAttempts: recentSidecarReplacements,
    });
    if (observed.workingRunners.has(candidate.runnerId)) {
      return submit(
        deps,
        lease,
        pool,
        `sidecar-pause:${candidate.runnerId}:${candidate.podId}`,
        "pause-agent",
        { runnerId: candidate.runnerId, timeoutMinutes: 60 },
        candidate.runnerId,
        now,
        "container-unhealthy-rate-limited",
      );
    }
    return { poolId: pool.poolId, outcome: "container-unhealthy-rate-limited" };
  }
  const candidateRunner = pool.runners.find(
    (r) => r.runnerId === candidate.runnerId,
  );
  const candidateCapacity = candidateRunner
    ? candidateRunner.containersPerPod * candidateRunner.replicas
    : 1;
  const room =
    steady + candidateCapacity <=
      Math.min(pool.poolCeiling!, pool.operatingMaximum ?? pool.poolCeiling!) &&
    fleetOccupied + candidateCapacity <= fleetCeiling;
  const retireFirst = [...observed.workingRunners].some(
    (runnerId) => runnerId !== candidate.runnerId,
  );
  if (missingGates.length === 0 && budget.mayGrow && (room || retireFirst)) {
    return submit(
      deps,
      lease,
      pool,
      `sidecar-replace:${candidate.runnerId}:${candidate.podId}`,
      "replace-runner",
      {
        runnerId: candidate.runnerId,
        steady,
        ...(room ? {} : { retireFirst: true }),
      },
      candidate.runnerId,
      now,
      "container-unhealthy",
    );
  }
  if (observed.workingRunners.has(candidate.runnerId)) {
    return submit(
      deps,
      lease,
      pool,
      `sidecar-pause:${candidate.runnerId}:${candidate.podId}`,
      "pause-agent",
      { runnerId: candidate.runnerId, timeoutMinutes: 60 },
      candidate.runnerId,
      now,
      "container-unhealthy",
    );
  }
  return { poolId: pool.poolId, outcome: "container-unhealthy-waiting" };
}

/** Runners needing a guarded rollout for a release, sidecar, manager domain or runner setup change. */
function outdatedRunners(pool: LoopPool, observed?: Observed) {
  const expectedDigest = pool.imageDigest;
  return pool.imageDigest === null
    ? []
    : pool.runners.filter(
        ({ runnerId, releaseDigest }) =>
          (expectedDigest !== null && releaseDigest !== expectedDigest) ||
          (observed?.driftedRunners.has(runnerId) ?? false),
      );
}

/** Finish a verified pair without taking another budget or app slot. */
async function resumeQueueDrain(
  deps: LoopDependencies,
  lease: LeaseIdentity,
  pool: LoopPool,
  observed: Observed,
  occupied: number,
  now: number,
  acceptsSteady: (steady: number) => boolean,
): Promise<PassDecision | null> {
  const pairs = await readyQueueReplacements(deps.store, pool.poolId);
  if (!pairs.length) return null;
  const ready =
    observed.activity.complete &&
    pool.runners.every((r) => r.state === "ready");
  let wait: PassDecision | null = null;
  for (const { original, successor } of pairs) {
    const next = pool.runners.find((r) => r.runnerId === successor);
    if (!next) return { poolId: pool.poolId, outcome: "successor-unhealthy" };
    const steady = occupied - next.containersPerPod * next.replicas;
    if (!acceptsSteady(steady)) continue;
    if (!ready || !observed.idleRunners.has(original)) {
      wait ??= { poolId: pool.poolId, outcome: "upgrade-waiting-for-idle" };
      continue;
    }
    if (!observed.workingRunners.has(successor)) {
      wait = { poolId: pool.poolId, outcome: "successor-unhealthy" };
      continue;
    }
    return submit(
      deps,
      lease,
      pool,
      `queue-drain:${original}:${successor}`,
      "replace-runner",
      {
        runnerId: original,
        steady,
        configRevision: pool.configRevision,
        queueSuccessor: successor,
      },
      original,
      now,
      "config-rollout",
    );
  }
  return wait;
}

/**
 * Replace one idle runner that still runs an old release or runner setup. With room for one
 * more runner the engine creates its successor first; without, it retires
 * first only when the release change allowed reduced capacity, and otherwise
 * the upgrade waits for room.
 */
async function upgrade(
  deps: LoopDependencies,
  lease: LeaseIdentity,
  pool: LoopPool,
  observed: Observed,
  steady: number,
  budget: PoolBudget,
  fleetCeiling: number,
  fleetOccupied: number,
  now: number,
  targetFor?: (count: number) => { target: number },
): Promise<PassDecision> {
  if (pool.runners.some((r) => r.previousQueue)) {
    const recovery = await resumeQueueDrain(
      deps,
      lease,
      pool,
      observed,
      steady,
      now,
      (count) => !targetFor || targetFor(count).target === count,
    );
    if (recovery) return recovery;
  }
  const candidate = outdatedRunners(pool, observed).find(({ runnerId }) =>
    observed.idleRunners.has(runnerId),
  );
  if (!candidate)
    return { poolId: pool.poolId, outcome: "upgrade-waiting-for-idle" };
  // Every replacement creates a runner, retiring first or not, so a budget that stops growth stops the upgrade.
  if (!budget.mayGrow)
    return { poolId: pool.poolId, outcome: "upgrade-waiting-for-budget" };
  const candidateCapacity = candidate.containersPerPod * candidate.replicas;
  const room =
    steady + candidateCapacity <=
      Math.min(pool.poolCeiling!, pool.operatingMaximum ?? pool.poolCeiling!) &&
    fleetOccupied + candidateCapacity <= fleetCeiling;
  if (candidate.previousQueue && !room)
    return { poolId: pool.poolId, outcome: "upgrade-waiting-for-room" };
  // Keep the image pin and register the successor before retiring a reporting runner.
  const drift = observed.driftedRunners.get(candidate.runnerId);
  if (
    drift === "telemetry" ||
    drift === "credential" ||
    drift === "restart" ||
    drift === "supervision"
  ) {
    if (!room)
      return { poolId: pool.poolId, outcome: "upgrade-waiting-for-room" };
    return submit(
      deps,
      lease,
      pool,
      `${drift}:${candidate.runnerId}`,
      "replace-runner",
      { runnerId: candidate.runnerId, steady },
      candidate.runnerId,
      now,
      drift === "restart"
        ? "supervisor-restarted"
        : drift === "credential"
          ? "supervisor-credential-expired"
          : drift === "supervision"
            ? "supervisor-migration"
            : "telemetry-migration",
      drift === "restart" ? candidate.supervisorRestartAt : null,
    );
  }
  // Moving queues always require a verified successor before retirement.
  // Other saved runner setups can proceed with reduced capacity. The engine creates the successor
  // first when the pool, fleet and account have room, and otherwise retires the idle runner first, even a
  // pool's only one, so a pool at its ceiling still rolls over. One that needed attention waits for the
  // next save instead of failing again every pass.
  if (drift === "config" && candidate.releaseDigest === pool.imageDigest) {
    if (
      await configRolloutNeedsAttention(
        deps.store,
        pool.poolId,
        pool.configRevision,
      )
    )
      return { poolId: pool.poolId, outcome: "config-rollout-needs-attention" };
    return submit(
      deps,
      lease,
      pool,
      `config-rollout:${candidate.runnerId}:${pool.configRevision}`,
      "replace-runner",
      {
        runnerId: candidate.runnerId,
        steady,
        configRevision: pool.configRevision,
        ...(candidate.previousQueue ? {} : { retireFirst: true }),
      },
      candidate.runnerId,
      now,
      "config-rollout",
    );
  }
  // Approval to lose one runner can temporarily empty a one-runner pool. Larger pools must
  // keep another working runner. The engine still creates first whenever quota and ceilings allow.
  const retireFirst =
    !candidate.previousQueue &&
    pool.reducedCapacityUpgrade &&
    (steady === 1 ||
      [...observed.workingRunners].some(
        (runnerId) => runnerId !== candidate.runnerId,
      ));
  if (!room && !retireFirst)
    return { poolId: pool.poolId, outcome: "upgrade-waiting-for-room" };
  // The operation names the release it moves to, so a later release change supersedes it.
  const targetDigest = pool.imageDigest;
  const submitted = await submit(
    deps,
    lease,
    pool,
    `upgrade:${candidate.runnerId}:${targetDigest}`,
    "replace-runner",
    {
      runnerId: candidate.runnerId,
      steady,
      upgrade: true,
      digest: targetDigest,
      ...(retireFirst ? { retireFirst: true } : {}),
    },
    candidate.runnerId,
    now,
    "upgrade",
  );
  return submitted;
}

/** Refresh one used runner whose own idle timer expired, once per idle spell. */
async function refresh(
  deps: LoopDependencies,
  lease: LeaseIdentity,
  pool: LoopPool,
  policy: ScalingPolicy,
  observed: Observed,
  steady: number,
  fleetCeiling: number,
  fleetOccupied: number,
  now: number,
): Promise<PassDecision> {
  const { observedAt } = observed.activity;
  if (
    policy.runnerRefreshMinutes === null ||
    observedAt > now ||
    now - observedAt > poolObservationFreshnessMs
  ) {
    return { poolId: pool.poolId, outcome: "steady" };
  }
  const poolMax = Math.min(
    pool.poolCeiling!,
    pool.operatingMaximum ?? pool.poolCeiling!,
  );
  const runnerById = new Map(pool.runners.map((r) => [r.runnerId, r]));
  const due = observed.runners
    .filter((runner) => {
      const info = runnerById.get(runner.runnerId);
      const capacity = info ? info.containersPerPod * info.replicas : 1;
      return (
        observed.idleRunners.has(runner.runnerId) &&
        runner.lastFinishedAt !== null &&
        observedAt >=
          runner.lastFinishedAt + policy.runnerRefreshMinutes! * minute &&
        runner.refreshedGeneration !== runner.generation &&
        steady + capacity <= poolMax &&
        fleetOccupied + capacity <= fleetCeiling
      );
    })
    .sort((a, b) => a.lastFinishedAt! - b.lastFinishedAt!);
  const runner = due[0];
  if (!runner) return { poolId: pool.poolId, outcome: "steady" };
  const submitted = await submit(
    deps,
    lease,
    pool,
    `refresh:${runner.runnerId}:${runner.generation}`,
    "replace-runner",
    { runnerId: runner.runnerId, steady },
    runner.runnerId,
    now,
  );
  return { ...submitted, refreshRunnerId: runner.runnerId };
}

async function submit(
  deps: LoopDependencies,
  lease: LeaseIdentity,
  pool: LoopPool,
  intentId: string,
  kind: string,
  target: Record<string, unknown>,
  runnerId: string | undefined,
  now: number,
  reason = kind === "replace-runner" ? "idle-refresh" : "policy",
  expectedRestartAt?: number | null,
): Promise<PassDecision> {
  const last = await lastIntentAttempt(deps.store, pool.poolId, intentId);
  if (last && last.finishedAt === null)
    return {
      poolId: pool.poolId,
      outcome: "attempt-pending",
      operationId: last.id,
    };
  // Back off after deferrals in a row, whatever their intent, so a deferral
  // that never clears doesn't resubmit every pass.
  // A budget shutdown must happen, so a drain that ran out of time on a long job is retried at once.
  const recent =
    (target as { shutdown?: boolean }).shutdown === true ||
    isShutdownRecovery(reason)
      ? []
      : await recentSystemAttempts(deps.store, pool.poolId);
  const deferrals = recent.findIndex(({ phase }) => phase !== "deferred");
  const streak = deferrals === -1 ? recent.length : deferrals;
  if (streak > 0 && recent[0]!.finishedAt !== null) {
    const wait = Math.min(maxBackoffMs, retryBackoffMs * 2 ** (streak - 1));
    if (now - recent[0]!.finishedAt < wait)
      return {
        poolId: pool.poolId,
        outcome: "attempt-backoff",
        operationId: recent[0]!.id,
      };
  }
  const attempt = (last?.attempts ?? 0) + 1;
  const requestKey = `loop:${intentId}:${attempt}`;
  const result = await deps.store.submitOperation({
    fence: lease,
    poolId: pool.poolId,
    ...(runnerId !== undefined ? { runnerId } : {}),
    ...(expectedRestartAt != null ? { expectedRestartAt } : {}),
    requestKey,
    requestHash: requestKey,
    expectedRevision: pool.revision,
    kind,
    affectsCapacity: !isShutdownRecovery(reason),
    targetJson: JSON.stringify(target),
    initiatorType: "system",
    initiatorId: "control-loop",
    reason,
    intentId,
    policyRevision: pool.policyRevision,
    // A shutdown drain may wait on long jobs, so it gets six hours under one pause.
    deadline:
      typeof target.expires === "number"
        ? target.expires
        : now +
          ((target as { shutdown?: boolean }).shutdown === true
            ? 6 * hour
            : kind === "replace-runner"
              ? 2 * hour
              : hour),
  });
  if (result.status === "accepted") {
    deps.log?.("loop-submitted", { pool: pool.poolId, kind, intent: intentId });
    // Admission advances the pool revision once, except when replaying an existing operation.
    return {
      poolId: pool.poolId,
      outcome: "submitted",
      operationId: result.operationId,
      submittedRevision: pool.revision + Number(!result.replayed),
    };
  }
  return { poolId: pool.poolId, outcome: `submit-${result.status}` };
}

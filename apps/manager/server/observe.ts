import { AsyncLocalStorage } from "node:async_hooks";
import type {
  ObservationStaleInfo,
  PoolSnapshot,
  ProviderAuthIssue,
  QueueAgentSnapshot,
} from "../fleet/routes.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import type {
  PoolRecord,
  PoolSelection,
  RunnerRecord,
} from "../../../packages/control/store/contracts.ts";
import { occupyingStates } from "../../../packages/control/store/operations.ts";
import {
  deriveSizeLabel,
  isImageDigestPin,
  runnerCapacityFromLimits,
} from "../../../packages/control/store/runner-resources.ts";
import {
  isBunnyContainerReady,
  type BunnyClient,
} from "../../../packages/providers/bunny.ts";
import { ProviderError } from "../../../packages/providers/http.ts";
import {
  routingBackendFor,
  supervisorId,
  type Registration,
  type RegistrationListOptions,
  type RegistrationStatus,
  type RoutingBackend,
  type RoutingLookup,
  type RoutingReads,
} from "../../../packages/control/routing/backend.ts";

type PoolScope =
  { readonly allPools: true } | { readonly poolIds: readonly string[] };
type Overview = Awaited<ReturnType<BunnyClient["getOverview"]>>;
type Pod = Overview["regions"][number]["pods"][number];
type AgentSnapshot = Exclude<
  PoolSnapshot["current"],
  null
>["runners"][number]["pods"][number]["agent"];

interface ObservedAgent {
  registration: Registration;
  snapshot: ReturnType<typeof agentSnapshot>;
  detailed?: boolean;
  direct?: true;
}

interface DirectEvidence {
  issued: number;
  confirmed: number;
  failed: number;
  pending: Set<number>;
  agentId?: string;
}

function awaitingConfirmation(read: DirectEvidence) {
  return (
    read.failed > read.confirmed ||
    [...read.pending].some((version) => version > read.confirmed)
  );
}

interface QueueRead {
  routing: RoutingBackend;
  startedAt: number;
  completedAt: number | null;
  failed: boolean;
  pagination: "complete" | "pending" | "failed";
  authError: ProviderAuthIssue | null;
  listed: Promise<Registration[] | null>;
  pending: Promise<void>;
  agents: Map<string, ObservedAgent> | null;
  intakeCandidates?: ObservedAgent[];
  directReads: Map<string, DirectEvidence>;
  readStatus(registration: Registration): Promise<RegistrationStatus | null>;
}

interface LastGoodQueue {
  readonly agents: Map<string, ObservedAgent>;
  readonly observedAt: number;
}

interface PoolRefresh {
  startedAt: number;
  pending: Promise<void>;
}

interface LastKnownAgent {
  readonly agent: Exclude<AgentSnapshot, "unknown" | null>;
  readonly observedAt: number;
}

interface PoolObservation {
  pool: PoolRecord;
  storeRead: number;
  attempt: number;
  refresh: PoolRefresh | null;
  result: {
    attempt: number;
    completedAt: number;
    current: PoolSnapshot["current"];
  } | null;
  lastObservedAt: number | null;
  lastKnownCurrent: PoolSnapshot["current"];
  lastKnownAgents: Map<string, LastKnownAgent>;
  bunnyAuthError: ProviderAuthIssue | null;
  registrations: ReadonlyMap<string, string>;
  registrationRead?: {
    queue: QueueRead;
    result: NonNullable<PoolObservation["result"]>;
    pending: Promise<void>;
  };
}

type StartDirect = (
  pod: string,
  id: string,
) => ((registration: Registration | null | undefined) => boolean) | undefined;

export interface FleetSources {
  store: BatchRunner & {
    listPools(selection: PoolSelection): PoolRecord[] | Promise<PoolRecord[]>;
  };
  bunny: Pick<BunnyClient, "getOverview">;
  buildkite: RoutingReads & RoutingLookup;
  now?: () => number;
  log?: (event: string, detail: { error: string }) => void;
  /** Viewers share one finished provider observation per pool for this long. */
  maxAgeMs?: number;
  /** How long a request waits for an observation before reporting the pool unobserved. */
  responseBudgetMs?: number;
  /** Time kept before a request's deadline for building the response. */
  responseReserveMs?: number;
  /** Short grace window when a last-good stale snapshot is already available. */
  staleRevalidateWaitMs?: number;
}

function authIssueFromError(
  provider: "bunny" | "buildkite",
  error: unknown,
): ProviderAuthIssue | null {
  if (!(error instanceof ProviderError)) return null;
  if (error.kind === "unauthorized") return { provider, status: 401 };
  if (error.kind === "forbidden") return { provider, status: 403 };
  return null;
}

// Admitted runners occupy capacity until retirement finishes.
const occupying = new Set<string>(occupyingStates);
const liveStates = new Set(["creating", "starting", "ready", "draining"]);
const readyStatuses = new Set(["running", "ready", "active"]);
const offlineStates = new Set([
  "never_connected",
  "disconnected",
  "stopped",
  "lost",
]);
// A refresh can outlive an HTTP response and span several provider requests.
const observationLifetimeMs = 60_000;
const queueStatusBatchSize = 8;
const overviewConcurrency = 6;
const maxLastKnownAgents = 256;

function createLimiter(limit: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
    } else {
      active++;
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/** Bunny pod and container observations both report live workloads as ready. */
export function isBunnyReadyStatus(status: string): boolean {
  return readyStatuses.has(status.toLowerCase());
}

function connection(state: Registration["connectionState"]) {
  if (state === "connected" || state === "stopping")
    return "connected" as const;
  return offlineStates.has(state) ? ("offline" as const) : ("unknown" as const);
}

const previousQueue = (pool: PoolRecord) =>
  pool.runners.find((runner) => runner.previousQueue)?.previousQueue;

function sameRunnerInputs(
  before: readonly RunnerRecord[],
  after: readonly RunnerRecord[],
): boolean {
  return (
    before.length === after.length &&
    before.every((runner, index) => {
      const next = after[index]!;
      return (
        runner.runnerId === next.runnerId &&
        runner.appId === next.appId &&
        runner.previousQueue?.queueId === next.previousQueue?.queueId &&
        runner.plannedName === next.plannedName &&
        runner.releaseDigest === next.releaseDigest &&
        runner.state === next.state &&
        runner.failedQueueSuccessor === next.failedQueueSuccessor &&
        runner.upgradeRegistrationTimedOut ===
          next.upgradeRegistrationTimedOut &&
        runner.sizeLabel === next.sizeLabel
      );
    })
  );
}

function agentSnapshot(
  registration: Registration,
  status: RegistrationStatus | null,
): Exclude<AgentSnapshot, "unknown" | null> {
  const detailedConnection = status
    ? connection(status.connectionState)
    : "unknown";
  const connected =
    detailedConnection === "unknown"
      ? connection(registration.connectionState)
      : detailedConnection;
  const { supervisor } = registration;
  const restJob = connected === "connected" ? registration.jobId : null;
  const activity = status?.activity.kind ?? (restJob ? "busy" : "unknown");
  const jobId =
    status?.activity.kind === "busy"
      ? (status.activity.jobId ?? restJob)
      : status
        ? null
        : restJob;
  return {
    id: registration.id,
    name: registration.name,
    connection: connected,
    activity:
      activity === "busy" ? "busy" : activity === "idle" ? "idle" : "unknown",
    paused: status?.paused ?? null,
    // A supervisor reports a claim ID. Only the Jobs feed can identify the actual provider job.
    ...(supervisor ? { supervisor } : {}),
    ...(supervisor && jobId ? { supervisorClaimId: jobId } : {}),
    job:
      jobId && !supervisor
        ? { id: jobId, label: jobId, startedAt: null, webUrl: null }
        : null,
  };
}

type ObservedPod = NonNullable<
  PoolSnapshot["current"]
>["runners"][number]["pods"][number];

// Bunny reports an app-wide active count. Only split it when the regional
// inventories account for every instance, including regions with zero pods.
function regionalReplicas(overview: Overview, region: string) {
  const { regions, activeInstances } = overview;
  if (regions.length <= 1)
    return [{ region: regions[0]?.region ?? region, count: activeInstances }];
  const complete =
    regions.reduce((n, entry) => n + entry.pods.length, 0) === activeInstances;
  return regions.map(({ region, pods }) => ({
    region,
    count: complete ? pods.length : null,
  }));
}

function podSnapshot(
  pod: Pod,
  region: string,
  overview: Overview,
  previous: ObservedPod | undefined,
  observedAt: number,
) {
  return {
    id: pod.name,
    region,
    // Bunny reports no pod start time. Keep the first observation of this pod.
    firstSeenAt: previous?.firstSeenAt ?? observedAt,
    status: pod.status,
    containers: pod.containers.map((container) => {
      // Bunny supplies a counter, not the event time. Keep the first observation
      // of an increase until another restart, replacement or counter reset.
      const prior = previous?.containers.find(
        (c) => c.id === container.id && c.name === container.name,
      );
      const restartObservedAt =
        container.restarts && prior?.restarts != null
          ? container.restarts > prior.restarts
            ? observedAt
            : container.restarts === prior.restarts
              ? prior.restartObservedAt
              : undefined
          : undefined;
      return {
        id: container.id,
        name: container.name,
        status: container.status,
        ready: isBunnyContainerReady(container),
        restarts: container.restarts,
        exitCode: container.exitCode,
        ...(container.reason ? { reason: container.reason } : {}),
        ...(restartObservedAt !== undefined ? { restartObservedAt } : {}),
      };
    }),
    agent: "unknown" as const,
    cpuCores: pod.cpuCores,
    cpuLimitCores: overview.limits.cpuCores,
    ramBytes: pod.ramBytes,
    ramLimitBytes: overview.limits.ramBytes,
    ephemeralBytes: pod.ephemeralStorageBytes,
    ephemeralLimitBytes: pod.ephemeralStorageLimitBytes,
    egressBytesPerSecond: pod.outboundBytesPerSecond,
  };
}

const requestDeadline = new AsyncLocalStorage<number>();

/**
 * Run a fleet request with an absolute deadline. Provider waits inside it
 * shrink to what is left after authentication and the store reads.
 */
export function withFleetDeadline<T>(deadline: number, run: () => T): T {
  return requestDeadline.run(deadline, run);
}

/**
 * Reads pools from the store and observes their runners through the read-only
 * provider adapters. A Bunny read failure marks the whole pool unobserved. A
 * Buildkite failure keeps the pods and marks their registrations unknown. An
 * observation that misses the response budget is reported as unobserved and
 * keeps running, so the next request can use it.
 */
export function createFleetReader(sources: FleetSources) {
  const now = sources.now ?? Date.now;
  const maxAgeMs = sources.maxAgeMs ?? 10_000;
  const responseBudgetMs = sources.responseBudgetMs ?? 6_000;
  const responseReserveMs = sources.responseReserveMs ?? 1_000;
  const staleRevalidateWaitMs =
    sources.staleRevalidateWaitMs ?? Math.min(responseBudgetMs, 1_500);
  const observations = new Map<string, PoolObservation>();
  const queueReads = new Map<string, QueueRead>();
  const lastGoodQueues = new Map<string, LastGoodQueue>();
  const limitOverview = createLimiter(overviewConcurrency);
  // Buildkite-only pools can share a queue read. Supervisor snapshots belong to one pool.
  const queueIdentity = (pool: PoolRecord) => {
    const previous = previousQueue(pool);
    return JSON.stringify(
      previous
        ? [
            pool.poolId,
            pool.queueId,
            pool.queueKey,
            previous.queueId,
            previous.queueKey,
          ]
        : pool.routingBackend === "github" || pool.routingBackend === "shared"
          ? [pool.routingBackend, pool.poolId, pool.queueId, pool.queueKey]
          : [pool.queueId, pool.queueKey],
    );
  };
  const pendingStoreReads = new Set<number>();
  const scopedAbsences = new Map<string, number>();
  let nextStoreRead = 0;
  let latestFullRead = 0;
  const podKey = (appId: string, podId: string) => `${appId}/${podId}`;

  function logReadFailure(event: string, error: unknown): void {
    sources.log?.(event, {
      error: error instanceof ProviderError ? error.kind : "unknown",
    });
  }

  async function observeAgents(
    pool: PoolRecord,
    queue: QueueRead,
    onBackgroundComplete: (registrations: Registration[]) => void,
  ): Promise<{
    registrations: Registration[] | null;
    authError: ProviderAuthIssue | null;
  }> {
    const queueKey = pool.queueKey ?? pool.poolId;
    try {
      const previous = previousQueue(pool);
      const expected = (registration: Registration) =>
        registration.queue === queueKey ||
        registration.queue === previous?.queueKey;
      const listOptions: RegistrationListOptions = {
        ...(previous
          ? { signal: AbortSignal.timeout(observationLifetimeMs) }
          : {}),
        firstPageTimeoutMs: 2_000,
        totalBudgetMs: 4_000,
        maxPages: 5,
        onIncompleteRoster: (registrations) => {
          // Keep the public roster unknown. Jobs must recheck each candidate directly.
          queue.intakeCandidates = registrations.map((registration) => ({
            registration,
            snapshot: agentSnapshot(registration, null),
          }));
        },
        onPartial: () => {
          queue.pagination = "pending";
        },
        onBackgroundError: () => {
          queue.pagination = "failed";
        },
        onBackgroundComplete: (all) => {
          onBackgroundComplete(all.filter(expected));
        },
      };
      const registrations = await queue.routing.listRegistrations(
        sources,
        pool.queueId ?? pool.poolId,
        listOptions,
      );
      return {
        registrations: registrations.filter(expected),
        authError: null,
      };
    } catch (error) {
      logReadFailure("fleet-buildkite-queue-error", error);
      return {
        registrations: null,
        authError: authIssueFromError("buildkite", error),
      };
    }
  }

  async function readPodRegistration(
    pool: PoolRecord,
    runner: RunnerRecord | undefined,
    podId: string,
    registrations: readonly Registration[] | null,
    known: ReadonlyMap<string, string>,
    remember: (pod: string, id?: string, listed?: true) => void,
    queue: QueueRead,
    startDirect: StartDirect,
    waitForStatus = true,
  ): Promise<void> {
    const appId = runner?.appId;
    if (!appId) return;
    const key = podKey(appId, podId);
    const knownId = known.get(key);
    const { routing } = queue;
    const matches = registrations?.filter((registration) =>
      routing.matchesPod(registration, appId, podId),
    );
    // A failed or ambiguous list cannot replace a previously matched registration.
    if (!matches || matches.length > 1) {
      if (knownId) remember(key, knownId);
      return;
    }
    const [match] = matches;
    if (match) {
      remember(key, match.id, true);
      const status = queue.readStatus(match);
      if (waitForStatus) await status;
      return;
    }

    // The queue list holds only connected and stopping agents, so its silence
    // shows nothing about the pod. A known registration is read directly and
    // shown offline if Buildkite still returns it for this pod. A 404 shows
    // only that one registration is gone, so the pod stays unknown.
    if (!knownId) return;
    const finish = startDirect(key, knownId);
    if (!finish) return;
    // A transient or superseded lookup leaves the known ID available for retry.
    remember(key, knownId);
    try {
      const registration = await routing.readRegistration(sources, knownId);
      if (
        registration.id !== knownId ||
        !routing.matchesPod(registration, appId, podId) ||
        registration.queue !==
          (runner.previousQueue?.queueKey ?? pool.queueKey ?? pool.poolId)
      ) {
        if (finish(null)) remember(key);
        return;
      }
      finish(
        connection(registration.connectionState) === "unknown"
          ? undefined
          : registration,
      );
    } catch (error) {
      if (error instanceof ProviderError && error.kind === "not-found") {
        if (finish(null)) remember(key);
      } else {
        finish(undefined);
        logReadFailure("fleet-buildkite-registration-error", error);
      }
    }
  }

  async function observe(
    pool: PoolRecord,
    observation: PoolObservation,
    queue: QueueRead,
    startDirect: StartDirect,
  ) {
    // Show every runner that is not yet deleted, including one being deleted.
    const live = pool.runners;
    let poolFailed = false;
    const overviewStartedAt = now();
    const [registrations, overviews] = await Promise.all([
      queue.listed,
      Promise.all(
        live.map((runner) => {
          const appId = runner.appId;
          if (appId === null) return null;
          return limitOverview(async () => {
            if (poolFailed) return null;
            try {
              return await sources.bunny.getOverview(appId);
            } catch (error) {
              // A missing app has no pods. Other failures leave the pool unobserved.
              if (error instanceof ProviderError && error.kind === "not-found")
                return null;
              const authError = authIssueFromError("bunny", error);
              if (authError) observation.bunnyAuthError = authError;
              poolFailed = true;
              logReadFailure("fleet-bunny-overview-error", error);
              throw error;
            }
          });
        }),
      ),
    ]);
    const known = observation.registrations;
    const keep = new Map<string, string>();
    const listedMatches = new Map<string, string>();
    const remember = (key: string, id?: string, listed?: true) => {
      if (id === undefined) keep.delete(key);
      else {
        keep.set(key, id);
        if (listed) listedMatches.set(key, id);
      }
    };
    const previous = new Map(
      observation.lastKnownCurrent?.runners.map((runner) => [
        runner.id,
        runner.pods,
      ]),
    );
    const observedAt = now();
    const runners = await Promise.all(
      live.map(async (runner, index) => {
        const overview = overviews[index];
        const pods = overview
          ? await Promise.all(
              overview.regions.flatMap(({ region, pods }) =>
                pods.map(async (pod) => {
                  await readPodRegistration(
                    pool,
                    runner,
                    pod.name,
                    registrations,
                    known,
                    remember,
                    queue,
                    startDirect,
                  );
                  const prior = previous
                    .get(runner.runnerId)
                    ?.find((p) => p.id === pod.name && p.region === region);
                  return {
                    ...podSnapshot(pod, region, overview, prior, observedAt),
                    overviewStartedAt,
                  };
                }),
              ),
            )
          : [];
        const sizeLabel =
          runner.sizeLabel ??
          deriveSizeLabel(
            runner.resourceLimits ?? pool.runnerResources?.limits,
          ) ??
          undefined;
        const replicasByRegion = overview
          ? regionalReplicas(overview, runner.plannedRegion ?? pool.region)
          : undefined;
        return {
          id: runner.runnerId,
          ...(runner.plannedRegion
            ? { plannedRegion: runner.plannedRegion }
            : {}),
          ...(replicasByRegion !== undefined ? { replicasByRegion } : {}),
          name: runner.plannedName,
          state: runner.state,
          ...(runner.failedQueueSuccessor
            ? { failedQueueSuccessor: true as const }
            : {}),
          ...(runner.upgradeRegistrationTimedOut
            ? { upgradeRegistrationTimedOut: true as const }
            : {}),
          release: "",
          digest: isImageDigestPin(runner.releaseDigest)
            ? runner.releaseDigest
            : null,
          ...(runner.resourceLimits
            ? { resourceLimits: runner.resourceLimits }
            : {}),
          ...(sizeLabel ? { sizeLabel } : {}),
          pods,
        };
      }),
    );
    return { runners, registrations: keep, listedMatches };
  }

  function readQueue(pool: PoolRecord, startedAt: number): QueueRead {
    const key = queueIdentity(pool);
    const cached = queueReads.get(key);
    if (cached) return cached;

    const routing = routingBackendFor(pool, {
      store: sources.store,
      fleet: true,
      runners: pool.runners,
    });
    const statuses = new Map<string, Promise<RegistrationStatus | null>>();
    function readStatus(registration: Registration) {
      let status = statuses.get(registration.id);
      if (!status) {
        status = routing
          .status(sources, registration)
          .catch((error: unknown) => {
            logReadFailure("fleet-buildkite-status-error", error);
            return null;
          })
          .then((value) => {
            const entry = queue.agents?.get(registration.id);
            if (entry) {
              entry.snapshot = agentSnapshot(entry.registration, value);
              entry.detailed = value !== null;
            }
            return value;
          });
        statuses.set(registration.id, status);
      }
      return status;
    }

    const mergeAgents = (registrations: Registration[]) => {
      const map = queue.agents ?? new Map<string, ObservedAgent>();
      for (const registration of registrations) {
        if (connection(registration.connectionState) !== "connected") continue;
        if (!map.has(registration.id)) {
          map.set(registration.id, {
            registration,
            snapshot: agentSnapshot(registration, null),
          });
        }
      }
      queue.agents = map;
      if (queueReads.get(key) === queue)
        lastGoodQueues.set(key, { agents: new Map(map), observedAt: now() });
    };

    const listed = Promise.resolve()
      .then(() =>
        observeAgents(pool, queue, (all) => {
          if (queueReads.get(key) !== queue) return;
          mergeAgents(all);
          queue.pagination = "complete";
          if (queue.completedAt !== null) queue.completedAt = now();
        }),
      )
      .then(({ registrations, authError }) => {
        queue.authError = authError;
        queue.failed = !registrations;
        // Either callback can arrive first. Keep the supervisor overlay and
        // any later Buildkite pages when the foreground result settles.
        if (registrations) mergeAgents(registrations);
        return registrations;
      });
    const pending = listed
      .then(async () => {
        const candidates = [...(queue.agents?.values() ?? [])];
        for (
          let index = 0;
          index < candidates.length;
          index += queueStatusBatchSize
        ) {
          if (queueReads.get(key) !== queue) return;
          const batch = candidates.slice(index, index + queueStatusBatchSize);
          const batchable = batch.filter(
            ({ registration }) => !statuses.has(registration.id),
          );
          const batchStatus = routing.batchStatus(sources);
          if (batchStatus && batchable.length > 1) {
            const registrations = batchable.map(
              ({ registration }) => registration,
            );
            const list = await batchStatus(registrations).catch(
              (error: unknown) => {
                logReadFailure("fleet-buildkite-status-error", error);
                return null;
              },
            );
            // Only cache batch results when the batch read itself succeeded; on failure,
            // leave statuses unset so readStatus falls back to per-agent queries.
            if (list !== null) {
              registrations.forEach((registration, idx) => {
                const value = list[idx] ?? null;
                const entry = queue.agents?.get(registration.id);
                if (entry) {
                  entry.snapshot = agentSnapshot(entry.registration, value);
                  entry.detailed = value !== null;
                }
                statuses.set(registration.id, Promise.resolve(value));
              });
            }
          }
          await Promise.all(
            batch.map(({ registration }) => readStatus(registration)),
          );
        }
        if (queue.agents && queueReads.get(key) === queue) {
          lastGoodQueues.set(key, {
            agents: new Map(queue.agents),
            observedAt: now(),
          });
        }
      })
      .catch(() => {})
      .finally(() => {
        queue.completedAt = now();
      });
    const queue: QueueRead = {
      routing,
      startedAt,
      completedAt: null,
      failed: false,
      pagination: "complete",
      authError: null,
      listed,
      pending,
      agents: null,
      directReads: new Map(),
      readStatus,
    };
    queueReads.set(key, queue);
    return queue;
  }

  function beginDirect(
    queue: QueueRead,
    pod: string,
    id: string,
    ownsPool: () => boolean,
  ) {
    if (!ownsPool()) return;
    let evidence = queue.directReads.get(pod);
    if (!evidence) {
      evidence = { issued: 0, confirmed: 0, failed: 0, pending: new Set() };
      queue.directReads.set(pod, evidence);
    }
    const read = evidence;
    const version = ++read.issued;
    read.pending.add(version);
    return (registration: Registration | null | undefined): boolean => {
      read.pending.delete(version);
      // A transient error supplies no connection state. Definitive results
      // from this snapshot are ordered by dispatch, even when it is detached.
      if (!ownsPool() || version <= read.confirmed) return false;
      if (registration === undefined) {
        read.failed = Math.max(read.failed, version);
        return false;
      }
      read.confirmed = version;
      if (read.agentId) queue.agents?.delete(read.agentId);
      delete read.agentId;
      // Listed observations take precedence over a conflicting direct result.
      if (registration && !queue.agents?.has(id)) {
        queue.agents?.set(id, {
          registration,
          snapshot: agentSnapshot(registration, null),
          direct: true,
        });
        read.agentId = id;
      }
      return true;
    };
  }

  function startRefresh(
    pool: PoolRecord,
    observation: PoolObservation,
    startedAt: number,
    queue: QueueRead,
  ): PoolRefresh {
    const attempt = ++observation.attempt;
    const knownAtStart = observation.registrations;
    const ownsPool = () => observations.get(pool.poolId) === observation;
    const pending = observe(pool, observation, queue, (pod, id) => {
      if (observation.attempt === attempt)
        return beginDirect(queue, pod, id, ownsPool);
    })
      .then(
        ({ runners, registrations, listedMatches }) => {
          // A replacement can still be pending when an older read finishes.
          // Publish the finished result unless a newer one already took its place.
          if (
            observations.get(pool.poolId) !== observation ||
            (observation.result?.attempt ?? 0) > attempt
          )
            return;
          const completedAt = now();
          const result = { attempt, completedAt, current: { runners } };
          observation.result = result;
          observation.lastObservedAt = completedAt;
          observation.lastKnownCurrent = result.current;
          observation.bunnyAuthError = null;
          if (observation.attempt !== attempt) return;
          if (queueReads.get(queueIdentity(pool)) === queue) {
            observation.registrations = registrations;
            observation.registrationRead = {
              queue,
              result,
              pending: Promise.resolve(),
            };
          } else if (
            observation.registrations === knownAtStart &&
            listedMatches.size
          ) {
            // This result can update remembered IDs that came before it. They are
            // only lookup candidates; the newer queue still supplies connectivity.
            observation.registrations = new Map([
              ...knownAtStart,
              ...listedMatches,
            ]);
          }
        },
        () => {
          if (observation.attempt === attempt) {
            observation.result = { attempt, completedAt: now(), current: null };
          }
        },
      )
      .finally(() => {
        if (observation.attempt === attempt) observation.refresh = null;
      });
    return { startedAt, pending };
  }

  function recordPool(
    pool: PoolRecord,
    storeRead: number,
  ): PoolObservation | undefined {
    let observation = observations.get(pool.poolId);
    if ((scopedAbsences.get(pool.poolId) ?? 0) > storeRead) return undefined;
    // A later read may have updated this pool or removed it in a full listing.
    if (
      storeRead < latestFullRead ||
      (observation && observation.storeRead > storeRead)
    )
      return observation;
    scopedAbsences.delete(pool.poolId);
    const sameQueue =
      observation && queueIdentity(observation.pool) === queueIdentity(pool);
    if (
      !observation ||
      !sameQueue ||
      !sameRunnerInputs(observation.pool.runners, pool.runners)
    ) {
      if (observation && previousQueue(observation.pool)) {
        // The merged roster belongs to the exact set of apps at the start of the read.
        const key = queueIdentity(observation.pool);
        queueReads.delete(key);
        lastGoodQueues.delete(key);
      }
      const registrations = new Map<string, string>();
      const lastKnownAgents = new Map<string, LastKnownAgent>();
      let lastKnownCurrent: PoolSnapshot["current"] = null;
      if (sameQueue && observation) {
        const apps = new Set(pool.runners.map(({ appId }) => appId));
        for (const [key, id] of observation.registrations) {
          if (apps.has(key.slice(0, key.indexOf("/"))))
            registrations.set(key, id);
        }
        for (const [key, known] of observation.lastKnownAgents) {
          if (apps.has(key.slice(0, key.indexOf("/"))))
            lastKnownAgents.set(key, known);
        }
        if (observation.lastKnownCurrent) {
          const prevByRunner = new Map(
            observation.lastKnownCurrent.runners.map((runner) => [
              runner.id,
              runner,
            ]),
          );
          const prevAppByRunner = new Map(
            observation.pool.runners.map((runner) => [
              runner.runnerId,
              runner.appId,
            ]),
          );
          lastKnownCurrent = {
            runners: pool.runners.map((runner) => {
              const prev = prevByRunner.get(runner.runnerId);
              const sameApp =
                prev !== undefined &&
                prevAppByRunner.get(runner.runnerId) === runner.appId;
              const sizeLabel =
                runner.sizeLabel ??
                deriveSizeLabel(
                  runner.resourceLimits ?? pool.runnerResources?.limits,
                ) ??
                undefined;
              return {
                id: runner.runnerId,
                name: runner.plannedName,
                state: runner.state,
                ...(runner.failedQueueSuccessor
                  ? { failedQueueSuccessor: true as const }
                  : {}),
                ...(runner.upgradeRegistrationTimedOut
                  ? { upgradeRegistrationTimedOut: true as const }
                  : {}),
                release: sameApp ? prev.release : "",
                digest: isImageDigestPin(runner.releaseDigest)
                  ? runner.releaseDigest
                  : null,
                ...(runner.resourceLimits
                  ? { resourceLimits: runner.resourceLimits }
                  : {}),
                ...(sizeLabel ? { sizeLabel } : {}),
                pods: sameApp ? prev.pods : [],
              };
            }),
          };
        }
      }
      // Detach both cached and pending results from the old store inputs.
      observation = {
        pool,
        storeRead,
        attempt: 0,
        refresh: null,
        result: null,
        lastObservedAt: observation?.lastObservedAt ?? null,
        lastKnownCurrent,
        lastKnownAgents,
        bunnyAuthError: observation?.bunnyAuthError ?? null,
        registrations,
      };
      observations.set(pool.poolId, observation);
    } else {
      observation.pool = pool;
      observation.storeRead = storeRead;
    }
    return observation;
  }

  function recordMissingPools(
    selection: PoolSelection,
    pools: readonly PoolRecord[],
    storeRead: number,
  ): void {
    if (storeRead < latestFullRead) return;
    if (selection === "*") latestFullRead = storeRead;
    const found = new Set(pools.map(({ poolId }) => poolId));
    const requested = selection === "*" ? observations.keys() : selection;
    for (const id of requested) {
      if (found.has(id) || (observations.get(id)?.storeRead ?? 0) > storeRead)
        continue;
      observations.delete(id);
      if (selection !== "*" && (scopedAbsences.get(id) ?? 0) < storeRead) {
        scopedAbsences.set(id, storeRead);
      }
    }
  }

  function finishStoreRead(storeRead: number): void {
    const wasOldest = pendingStoreReads.values().next().value === storeRead;
    pendingStoreReads.delete(storeRead);
    if (!wasOldest) return;
    // Future reads cannot be older than a recorded absence.
    const oldestPending = pendingStoreReads.values().next().value ?? Infinity;
    for (const [id, absence] of scopedAbsences) {
      if (absence <= oldestPending) scopedAbsences.delete(id);
    }
  }

  function readCachedRegistrations(
    pool: PoolRecord,
    observation: PoolObservation,
    result: NonNullable<PoolObservation["result"]>,
    queue: QueueRead,
  ) {
    const existing = observation.registrationRead;
    if (existing?.result === result && existing.queue === queue)
      return existing.pending;

    const ownsPool = () => observations.get(pool.poolId) === observation;
    const stillCurrent = (): boolean =>
      ownsPool() &&
      observation.result === result &&
      observation.registrationRead === read &&
      queueReads.get(queueIdentity(pool)) === queue;
    const known = observation.registrations;
    const pending = queue.listed
      .then(async (registrations) => {
        if (!ownsPool()) return;
        // Record each match as it settles. A different pod's slow lookup must
        // not strand a newly matched registration when the queue is refreshed.
        const keep = new Map(known);
        if (stillCurrent()) observation.registrations = keep;
        const remember = (key: string, id?: string) => {
          if (!stillCurrent()) return;
          if (id === undefined) keep.delete(key);
          else keep.set(key, id);
        };
        const records = new Map(pool.runners.map((r) => [r.runnerId, r]));
        await Promise.all(
          (result.current?.runners ?? []).flatMap((runner) =>
            runner.pods.map((pod) =>
              readPodRegistration(
                pool,
                records.get(runner.id),
                pod.id,
                registrations,
                known,
                remember,
                queue,
                (key, id) => beginDirect(queue, key, id, ownsPool),
                false,
              ),
            ),
          ),
        );
      })
      .catch(() => {});
    const read = { queue, result, pending };
    observation.registrationRead = read;
    return pending;
  }

  // Supervisors identify their app at check-in. Bind that registration only
  // when Bunny reports exactly one pod, without mutating shared queue evidence.
  function bindSupervisors(
    pool: PoolRecord,
    current: PoolSnapshot["current"],
    agents: Map<string, ObservedAgent> | null,
  ) {
    if (
      !agents ||
      !current ||
      (pool.routingBackend !== "github" && pool.routingBackend !== "shared")
    )
      return agents;
    const pods = new Map(current.runners.map((r) => [r.id, r.pods]));
    const bound = new Map(agents);
    for (const runner of pool.runners) {
      const id = supervisorId(runner.runnerId);
      const entry = agents.get(id);
      const appPods = pods.get(runner.runnerId);
      if (
        entry &&
        runner.appId &&
        entry.registration.bunnyAppId === runner.appId &&
        appPods?.length === 1
      ) {
        bound.set(id, {
          ...entry,
          registration: { ...entry.registration, bunnyPodId: appPods[0]!.id },
        });
      }
    }
    return bound;
  }

  function projectContainers(
    pool: PoolRecord,
    observed: PoolSnapshot["current"],
    queue: QueueRead,
    observation: PoolObservation,
    isLiveCurrent: boolean,
    agents: Map<string, ObservedAgent> | null,
  ): PoolSnapshot["current"] {
    const { directReads } = queue;
    if (!observed) return null;
    const observedAt = queue.completedAt ?? now();
    const matches = new Map<string, ObservedAgent | null>();
    for (const entry of agents?.values() ?? []) {
      const { bunnyAppId, bunnyPodId } = entry.registration;
      if (bunnyAppId === null || bunnyPodId === null) continue;
      const key = podKey(bunnyAppId, bunnyPodId);
      matches.set(key, matches.has(key) ? null : entry);
    }
    const records = new Map(
      pool.runners.map((runner) => [runner.runnerId, runner]),
    );
    const liveKeys = new Set<string>();
    const runners = observed.runners.map((runner) => {
      const record = records.get(runner.id);
      const appId = record?.appId;
      const releases = new Set<string | null>();
      const pods = runner.pods.map((pod) => {
        const key = appId ? podKey(appId, pod.id) : null;
        if (key) liveKeys.add(key);
        const entry = key ? matches.get(key) : undefined;
        const direct = key ? directReads.get(key) : undefined;
        const unconfirmed = direct && awaitingConfirmation(direct);
        const unavailable = entry
          ? !entry.direct && !entry.detailed
          : unconfirmed;
        const agent: AgentSnapshot = entry?.snapshot ?? "unknown";
        let lastKnownAgent: LastKnownAgent | undefined;
        if (key) {
          if (entry && !unavailable) {
            if (observation.lastKnownAgents.has(key))
              observation.lastKnownAgents.delete(key);
            else if (observation.lastKnownAgents.size >= maxLastKnownAgents) {
              const oldest = observation.lastKnownAgents.keys().next().value;
              if (oldest !== undefined)
                observation.lastKnownAgents.delete(oldest);
            }
            observation.lastKnownAgents.set(key, {
              agent: entry.snapshot,
              observedAt,
            });
          } else if (entry && unavailable) {
            const cached = observation.lastKnownAgents.get(key);
            if (cached) lastKnownAgent = cached;
          } else if (entry === undefined) {
            if (agents === null || unconfirmed) {
              const cached = observation.lastKnownAgents.get(key);
              if (cached) lastKnownAgent = cached;
            } else if (isLiveCurrent) {
              observation.lastKnownAgents.delete(key);
            }
          }
        }
        releases.add(entry?.registration.runnerRelease ?? null);
        return {
          ...pod,
          agent,
          ...(lastKnownAgent ? { lastKnownAgent } : {}),
          ...(entry === null ? { agentAmbiguous: true } : {}),
          ...(unavailable ? { agentStatusUnavailable: true } : {}),
        };
      });
      const [release] = releases;
      return {
        ...runner,
        ...(record?.previousQueue
          ? { previousQueue: record.previousQueue.queueKey }
          : {}),
        release: releases.size === 1 && release ? release : "",
        ...(record?.releaseVersion
          ? { recordedRelease: record.releaseVersion }
          : {}),
        pods,
      };
    });
    if (isLiveCurrent) {
      for (const key of observation.lastKnownAgents.keys()) {
        if (!liveKeys.has(key)) observation.lastKnownAgents.delete(key);
      }
    }
    return { runners, agentsReadable: agents !== null };
  }

  async function waitForObservation(
    pending: Promise<unknown>,
    maxWaitMs?: number,
  ): Promise<void> {
    const deadline = requestDeadline.getStore();
    // Keep time to send partial results when a provider stalls.
    const wait = Math.max(
      0,
      Math.min(
        responseBudgetMs,
        maxWaitMs ?? Infinity,
        deadline === undefined
          ? Infinity
          : deadline - now() - responseReserveMs,
      ),
    );
    // Always settle on rejection so a failed provider read never hangs or crashes the request.
    const settled = pending.then(
      () => {},
      () => {},
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        settled,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, wait);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function current(
    observation: PoolObservation,
    pool: PoolRecord,
    queue: QueueRead,
  ) {
    const time = now();
    const cached = observation.result;
    if (cached && time - cached.completedAt < maxAgeMs) {
      if (cached.current)
        await waitForObservation(
          readCachedRegistrations(pool, observation, cached, queue),
        );
      return {
        current: cached.current,
        lastObservedAt: observation.lastObservedAt,
        poolStale: false,
        poolRefreshing: false,
      };
    }
    if (
      !observation.refresh ||
      time - observation.refresh.startedAt >= observationLifetimeMs
    ) {
      observation.refresh = startRefresh(pool, observation, time, queue);
    }

    const hasLastGood =
      observation.lastKnownCurrent !== null &&
      observation.lastObservedAt !== null;
    await waitForObservation(
      observation.refresh.pending,
      hasLastGood ? staleRevalidateWaitMs : undefined,
    );
    const result = observation.result !== cached ? observation.result : null;
    if (result) {
      return {
        current: result.current,
        lastObservedAt: observation.lastObservedAt,
        poolStale: false,
        poolRefreshing: false,
      };
    }
    if (hasLastGood) {
      return {
        current: observation.lastKnownCurrent,
        lastObservedAt: observation.lastObservedAt,
        poolStale: true,
        poolRefreshing: true,
      };
    }
    return {
      current: null,
      lastObservedAt: observation.lastObservedAt,
      poolStale: false,
      poolRefreshing: false,
    };
  }

  async function readPools(
    scope: PoolScope,
    loadPools?: (
      selection: PoolSelection,
    ) => PoolRecord[] | Promise<PoolRecord[]>,
  ): Promise<PoolSnapshot[]> {
    // Order by dispatch so a delayed store response cannot roll back a later one.
    const storeRead = ++nextStoreRead;
    pendingStoreReads.add(storeRead);
    let entries: PoolObservation[];
    try {
      const selection = "allPools" in scope ? "*" : scope.poolIds;
      const pools = await (loadPools
        ? loadPools(selection)
        : sources.store.listPools(selection));
      recordMissingPools(selection, pools, storeRead);
      entries = pools
        .map((pool) => recordPool(pool, storeRead))
        .filter((entry) => entry !== undefined);
    } finally {
      finishStoreRead(storeRead);
    }
    const time = now();
    for (const [key, queue] of queueReads) {
      // A bounded background read can take longer than the ordinary cache lifetime.
      const expired =
        queue.completedAt === null || queue.pagination === "pending"
          ? time - queue.startedAt >= observationLifetimeMs
          : time - queue.completedAt >= maxAgeMs;
      if (expired) queueReads.delete(key);
    }
    const reads = entries.map((observation) => {
      const { pool } = observation;
      return { observation, pool, queue: readQueue(pool, time) };
    });
    // Refresh queue evidence independently of cached Bunny observations.
    // When every queue already has a last-good snapshot, cap the wait so stalled queues serve stale promptly.
    const pendingQueues = new Set(reads.map(({ queue }) => queue.pending));
    const allQueuesHaveLastGood =
      reads.length > 0 &&
      reads.every(({ pool }) => lastGoodQueues.has(queueIdentity(pool)));
    const [snapshots] = await Promise.all([
      Promise.all(
        reads.map(async ({ observation, pool, queue }) => ({
          observation,
          pool,
          queue,
          ...(await current(observation, pool, queue)),
        })),
      ),
      waitForObservation(
        Promise.all(pendingQueues),
        allQueuesHaveLastGood ? staleRevalidateWaitMs : undefined,
      ),
    ]);
    const replyNow = now();
    return snapshots.map(
      ({
        observation,
        pool,
        queue,
        current: observed,
        lastObservedAt,
        poolStale,
        poolRefreshing,
      }) => {
        const key = queueIdentity(pool);
        const lastGoodQueue = lastGoodQueues.get(key) ?? null;
        // When a live Buildkite queue read is still in flight (late) and a last-good snapshot exists,
        // serve the last-good queue snapshot marked stale instead of returning null.
        const usingStaleQueue =
          queue.agents === null &&
          !queue.failed &&
          queue.completedAt === null &&
          lastGoodQueue !== null;
        const effectiveAgents = bindSupervisors(
          pool,
          observed ?? observation.lastKnownCurrent,
          queue.agents ?? (usingStaleQueue ? lastGoodQueue.agents : null),
        );
        const previous = previousQueue(pool);
        const owners = new Map(
          pool.runners.map(({ appId, runnerId }) => [appId, runnerId]),
        );
        const listed = effectiveAgents?.values() ?? queue.intakeCandidates;
        const queueAgents: QueueAgentSnapshot[] | null = listed
          ? [...listed]
              .filter(({ snapshot }) => snapshot.connection === "connected")
              .map(({ registration, snapshot }) => {
                const runnerId =
                  registration.bunnyAppId &&
                  owners.get(registration.bunnyAppId);
                return {
                  ...snapshot,
                  podId: registration.bunnyPodId,
                  region: registration.bunnyRegion,
                  managed: !!runnerId,
                  ...(previous && runnerId ? { runnerId } : {}),
                  ...(previous && registration.queue
                    ? { queue: registration.queue }
                    : {}),
                };
              })
          : null;
        const projectedCurrent = projectContainers(
          pool,
          observed,
          queue,
          observation,
          !poolStale,
          effectiveAgents,
        );
        const lastKnown =
          projectedCurrent === null &&
          observation.lastKnownCurrent !== null &&
          lastObservedAt !== null
            ? projectContainers(
                pool,
                observation.lastKnownCurrent,
                queue,
                observation,
                false,
                effectiveAgents,
              )
            : null;

        let observationStale: ObservationStaleInfo | undefined;
        const staleTimestamps: number[] = [];
        if (poolStale && lastObservedAt !== null)
          staleTimestamps.push(lastObservedAt);
        if (usingStaleQueue) staleTimestamps.push(lastGoodQueue.observedAt);
        if (projectedCurrent === null && lastObservedAt !== null)
          staleTimestamps.push(lastObservedAt);
        if (staleTimestamps.length > 0) {
          const oldest = Math.min(...staleTimestamps);
          observationStale = {
            observedAt: oldest,
            ageMs: Math.max(0, replyNow - oldest),
            ...(poolRefreshing || usingStaleQueue ? { refreshing: true } : {}),
          };
        }

        const providerAuthErrors: ProviderAuthIssue[] = [];
        if (observation.bunnyAuthError)
          providerAuthErrors.push(observation.bunnyAuthError);
        if (queue.authError) providerAuthErrors.push(queue.authError);

        return {
          id: pool.poolId,
          revision: pool.revision,
          name: pool.poolId,
          queue: pool.queueKey ?? "GitHub Actions",
          ...(previous ? { previousQueue: previous.queueKey } : {}),
          ...(pool.routingBackend !== undefined
            ? { routingBackend: pool.routingBackend }
            : {}),
          region: pool.region,
          ...(pool.additionalRegions?.length
            ? { additionalRegions: pool.additionalRegions }
            : {}),
          ...(pool.runnerResources
            ? {
                resourceLimits: pool.runnerResources.limits,
                runnerResources: pool.runnerResources,
              }
            : {}),
          ...(pool.extraContainers?.length
            ? { extraContainers: pool.extraContainers }
            : {}),
          ...(pool.volumes?.length ? { volumes: pool.volumes } : {}),
          ...(pool.remoteBuilder ? { remoteBuilder: pool.remoteBuilder } : {}),
          occupiedRunners: pool.runners.reduce(
            (sum, runner) =>
              sum +
              (occupying.has(runner.state)
                ? runnerCapacityFromLimits(runner.resourceLimits)
                : 0),
            0,
          ),
          pendingCreates: pool.runners.filter(
            (runner) => runner.state === "creating" && runner.appId === null,
          ).length,
          inFlight: pool.runners.filter((runner) =>
            liveStates.has(runner.state),
          ).length,
          power: {
            off: pool.powerOff === true,
            remaining: pool.runners.length,
          },
          ...(pool.deleting ? { deleting: true as const } : {}),
          lastObservedAt,
          ...(observationStale ? { observationStale } : {}),
          ...(providerAuthErrors.length > 0 ? { providerAuthErrors } : {}),
          queueAgents: effectiveAgents ? queueAgents : null,
          ...(!effectiveAgents && queueAgents
            ? { intakeCandidates: queueAgents }
            : {}),
          queueAgentsStale:
            usingStaleQueue ||
            !!queue.intakeCandidates ||
            queue.pagination !== "complete" ||
            [...queue.directReads].some(
              ([pod, read]) =>
                owners.has(pod.slice(0, pod.indexOf("/"))) &&
                awaitingConfirmation(read),
            ),
          ...(lastKnown ? { lastKnownRunners: lastKnown.runners } : {}),
          current: projectedCurrent,
        };
      },
    );
  }

  return Object.assign(readPools, {
    /** Warm the observation cache in the background without blocking or throwing. */
    warm(scope: PoolScope = { allPools: true }): Promise<void> {
      return readPools(scope).then(
        () => {},
        () => {},
      );
    },
  });
}

import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolSnapshot } from "../fleet/routes.ts";
import type { PoolRecord, PoolSelection, RunnerRecord } from "../../../packages/control/store/contracts.ts";
import type { BunnyClient } from "../../../packages/providers/bunny.ts";
import { ProviderError } from "../../../packages/providers/http.ts";
import type {
  BuildkiteAgentStatus,
  BuildkiteReadClient,
  BuildkiteRegistration,
} from "../../../packages/providers/buildkite.ts";

type PoolScope = { readonly allPools: true } | { readonly poolIds: readonly string[] };
type Overview = Awaited<ReturnType<BunnyClient["getOverview"]>>;
type Pod = Overview["regions"][number]["pods"][number];
type AgentSnapshot = Exclude<PoolSnapshot["current"], null>["runners"][number]["pods"][number]["agent"];

export interface FleetSources {
  store: { listPools(selection: PoolSelection): PoolRecord[] | Promise<PoolRecord[]> };
  bunny: Pick<BunnyClient, "getOverview">;
  buildkite: Pick<BuildkiteReadClient, "listAgents" | "getAgent" | "getAgentStatus">;
  now?: () => number;
  /** Viewers share one finished provider observation per pool for this long. */
  maxAgeMs?: number;
  /** How long a request waits for an observation before reporting the pool unobserved. */
  responseBudgetMs?: number;
  /** Time kept before a request's deadline for building the response. */
  responseReserveMs?: number;
}

// Runners that exist or are being created count toward the pool's desired size
// until the capacity policy records its own target.
const liveStates = new Set(["creating", "starting", "ready", "draining"]);
const offlineStates = new Set(["never_connected", "disconnected", "stopped", "lost"]);
// A refresh can outlive an HTTP response and span several provider requests.
const observationLifetimeMs = 60_000;

function connection(state: BuildkiteRegistration["connectionState"]) {
  if (state === "connected" || state === "stopping") return "connected" as const;
  return offlineStates.has(state) ? "offline" as const : "unknown" as const;
}

function agentSnapshot(
  registration: BuildkiteRegistration,
  status: BuildkiteAgentStatus | null,
): Exclude<AgentSnapshot, "unknown" | null> {
  const activity = status?.activity.kind;
  const jobId = status?.activity.kind === "busy" ? status.activity.jobId : null;
  return {
    id: registration.id,
    name: registration.name,
    connection: connection(status?.connectionState ?? registration.connectionState),
    activity: activity === "busy" ? "busy" : activity === "idle" ? "idle" : "unknown",
    paused: status?.paused ?? null,
    // The read adapters supply only the job ID. Its label and link come later.
    job: jobId ? { id: jobId, label: jobId, startedAt: null, webUrl: null } : null,
  };
}

function podSnapshot(pod: Pod, region: string, overview: Overview, agent: AgentSnapshot) {
  return {
    id: pod.name,
    region,
    firstSeenAt: null,
    status: pod.status,
    containers: pod.containers.map(({ id, name, status, restarts, exitCode }) => ({
      id, name, ready: status.toLowerCase() === "running", restarts, exitCode,
    })),
    agent,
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
  const observations = new Map<string, {
    startedAt: number;
    settledAt: number | null;
    pending: Promise<void>;
    lastObservedAt: number | null;
    current: PoolSnapshot["current"];
  }>();
  // Per pool, the registration matched to each current pod, by app and pod.
  // The queue list omits disconnected agents, so a known one is read directly
  // when it vanishes. Each successful observation replaces its pool's map, so
  // pods that are gone drop out.
  const knownRegistrations = new Map<string, Map<string, string>>();
  const podKey = (appId: string, podId: string) => `${appId}/${podId}`;

  async function observeAgents(pool: PoolRecord) {
    try {
      const registrations = await sources.buildkite.listAgents(pool.queueId);
      return registrations.filter((registration) => registration.queue === pool.queueKey);
    } catch {
      return null;
    }
  }

  async function agentFor(
    pool: PoolRecord,
    runner: RunnerRecord,
    pod: Pod,
    registrations: readonly BuildkiteRegistration[] | null,
    known: ReadonlyMap<string, string>,
    keep: Map<string, string>,
  ): Promise<{ agent: AgentSnapshot; release: string | null }> {
    if (runner.appId === null) return { agent: "unknown", release: null };
    const key = podKey(runner.appId, pod.name);
    const knownId = known.get(key);
    const matches = registrations?.filter((registration) =>
      registration.bunnyAppId === runner.appId && registration.bunnyPodId === pod.name);
    // A failed or ambiguous list cannot replace a previously matched registration.
    if (!matches || matches.length > 1) {
      if (knownId) keep.set(key, knownId);
      return { agent: "unknown", release: null };
    }
    const [match] = matches;
    if (match) {
      keep.set(key, match.id);
      const status = await sources.buildkite.getAgentStatus(match).catch(() => null);
      return { agent: status ? agentSnapshot(match, status) : "unknown", release: match.runnerRelease };
    }

    // The queue list holds only connected and stopping agents, so its silence
    // shows nothing about the pod. A known registration is read directly and
    // shown offline if Buildkite still returns it for this pod. A 404 shows
    // only that one registration is gone, so the pod stays unknown.
    if (!knownId) return { agent: "unknown", release: null };
    try {
      const registration = await sources.buildkite.getAgent(knownId);
      keep.set(key, knownId);
      if (registration.bunnyAppId !== runner.appId || registration.bunnyPodId !== pod.name ||
          registration.queue !== pool.queueKey) {
        return { agent: "unknown", release: null };
      }
      return { agent: agentSnapshot(registration, null), release: registration.runnerRelease };
    } catch (error) {
      if (!(error instanceof ProviderError && error.kind === "not-found")) keep.set(key, knownId);
      return { agent: "unknown", release: null };
    }
  }

  async function observe(pool: PoolRecord, known: ReadonlyMap<string, string>) {
    // Show every runner that is not yet deleted, including one being deleted.
    const live = pool.runners;
    const [registrations, overviews] = await Promise.all([
      observeAgents(pool),
      Promise.all(live.map((runner) => runner.appId === null ? null : sources.bunny.getOverview(runner.appId)
        // A missing app has no pods. Other failures leave the pool unobserved.
        .catch((error: unknown) => {
          if (error instanceof ProviderError && error.kind === "not-found") return null;
          throw error;
        }))),
    ]);
    const keep = new Map<string, string>();
    const runners = await Promise.all(live.map(async (runner, index) => {
      const overview = overviews[index];
      const pods = overview ? await Promise.all(overview.regions.flatMap(({ region, pods }) =>
        pods.map(async (pod) => ({ pod, region, ...await agentFor(pool, runner, pod, registrations, known, keep) })))) : [];
      // Report a release only when every pod's registration states the same one.
      const releases = new Set(pods.map(({ release }) => release));
      const [release] = releases;
      return {
        id: runner.runnerId,
        name: runner.plannedName,
        state: runner.state,
        release: releases.size === 1 && release ? release : "",
        digest: runner.releaseDigest,
        pods: pods.map(({ pod, region, agent }) => podSnapshot(pod, region, overview!, agent)),
      };
    }));
    return { runners, registrations: keep };
  }

  function entryFor(pool: PoolRecord) {
    const time = now();
    const entry = observations.get(pool.poolId);
    // Age an observation from when it finished, so a slow read isn't stale on arrival.
    if (entry && (entry.settledAt === null
      ? time - entry.startedAt < observationLifetimeMs
      : time - entry.settledAt < maxAgeMs)) return entry;
    const next = {
      startedAt: time,
      settledAt: null as number | null,
      pending: Promise.resolve(),
      lastObservedAt: entry?.lastObservedAt ?? null,
      current: null as PoolSnapshot["current"],
    };
    next.pending = observe(pool, knownRegistrations.get(pool.poolId) ?? new Map()).then(({ runners, registrations }) => {
      if (observations.get(pool.poolId) !== next) return;
      const completedAt = now();
      next.current = { runners };
      next.lastObservedAt = completedAt;
      next.settledAt = completedAt;
      knownRegistrations.set(pool.poolId, registrations);
    }, () => {
      next.settledAt = now();
    });
    observations.set(pool.poolId, next);
    return next;
  }

  async function current(pool: PoolRecord) {
    const entry = entryFor(pool);
    const deadline = requestDeadline.getStore();
    // Stop waiting a little before the request deadline, so the route can
    // still build and send a partial response with the healthy pools.
    const wait = Math.max(0, Math.min(responseBudgetMs, deadline === undefined ? Infinity : deadline - now() - responseReserveMs));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      entry.pending.then(() => true),
      new Promise<false>((resolve) => { timer = setTimeout(resolve, wait, false); }),
    ]);
    clearTimeout(timer);
    return settled
      ? { current: entry.current, lastObservedAt: entry.lastObservedAt }
      : { current: null, lastObservedAt: entry.lastObservedAt };
  }

  return async function readPools(scope: PoolScope): Promise<PoolSnapshot[]> {
    const pools = await sources.store.listPools("allPools" in scope ? "*" : scope.poolIds);
    const known = new Set(pools.map(({ poolId }) => poolId));
    if ("allPools" in scope) {
      for (const id of observations.keys()) if (!known.has(id)) observations.delete(id);
      for (const id of knownRegistrations.keys()) if (!known.has(id)) knownRegistrations.delete(id);
    }
    return Promise.all(pools.map(async (pool) => {
      const { current: observed, lastObservedAt } = await current(pool);
      return {
        id: pool.poolId,
        name: pool.poolId,
        queue: pool.queueKey,
        region: pool.region,
        desired: pool.runners.filter((runner) => liveStates.has(runner.state)).length,
        lastObservedAt,
        current: observed,
      };
    }));
  };
}

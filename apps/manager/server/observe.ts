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
  buildkite: Pick<BuildkiteReadClient, "listAgents" | "getAgentStatus">;
  now?: () => number;
  /** Viewers share one provider observation per pool for this long. */
  maxAgeMs?: number;
}

// Runners that exist or are being created count toward the pool's desired size
// until the capacity policy records its own target.
const liveStates = new Set(["creating", "starting", "ready", "draining"]);
const offlineStates = new Set(["never_connected", "disconnected", "stopped", "lost"]);

function connection(registration: BuildkiteRegistration) {
  const state = registration.connectionState;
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
    connection: connection(registration),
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

/**
 * Reads pools from the store and observes their runners through the read-only
 * provider adapters. A Bunny read failure marks the whole pool unobserved. A
 * Buildkite failure keeps the pods and marks their registrations unknown.
 */
export function createFleetReader(sources: FleetSources) {
  const now = sources.now ?? Date.now;
  const maxAgeMs = sources.maxAgeMs ?? 10_000;
  const observations = new Map<string, {
    startedAt: number;
    pending: Promise<PoolSnapshot["current"]>;
    lastObservedAt: number | null;
    current: PoolSnapshot["current"];
    settled: boolean;
  }>();

  async function observeAgents(pool: PoolRecord) {
    try {
      const registrations = await sources.buildkite.listAgents(pool.queueId);
      return registrations.filter((registration) => registration.queue === pool.queueKey);
    } catch {
      return null;
    }
  }

  async function agentFor(
    runner: RunnerRecord,
    pod: Pod,
    registrations: readonly BuildkiteRegistration[] | null,
  ): Promise<AgentSnapshot> {
    if (registrations === null) return "unknown";
    const matches = registrations.filter((registration) =>
      registration.bunnyAppId === runner.appId && registration.bunnyPodId === pod.name);
    if (matches.length === 0) return null;
    // Two registrations claiming one pod can't be attributed.
    if (matches.length > 1) return "unknown";
    const status = await sources.buildkite.getAgentStatus(matches[0]!).catch(() => null);
    return agentSnapshot(matches[0]!, status);
  }

  async function observe(pool: PoolRecord): Promise<PoolSnapshot["current"]> {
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
    const runners = await Promise.all(live.map(async (runner, index) => {
      const overview = overviews[index];
      const pods = overview ? await Promise.all(overview.regions.flatMap(({ region, pods }) =>
        pods.map(async (pod) => podSnapshot(pod, region, overview, await agentFor(runner, pod, registrations))))) : [];
      return {
        id: runner.runnerId,
        name: runner.plannedName,
        state: runner.state,
        release: pool.desiredVersion,
        digest: runner.releaseDigest,
        pods,
      };
    }));
    return { runners };
  }

  function current(pool: PoolRecord) {
    const time = now();
    let entry = observations.get(pool.poolId);
    if (!entry || (entry.settled && time - entry.startedAt >= maxAgeMs)) {
      const previous = entry;
      const next = {
        startedAt: time,
        pending: observe(pool),
        lastObservedAt: previous?.lastObservedAt ?? null,
        current: null as PoolSnapshot["current"],
        settled: false,
      };
      next.pending.then((observed) => {
        Object.assign(next, { current: observed, lastObservedAt: time, settled: true });
      }, () => {
        next.settled = true;
      });
      observations.set(pool.poolId, next);
      entry = next;
    }
    const settledEntry = entry;
    return settledEntry.pending.then(
      () => ({ current: settledEntry.current, lastObservedAt: settledEntry.lastObservedAt }),
      () => ({ current: null, lastObservedAt: settledEntry.lastObservedAt }),
    );
  }

  return async function readPools(scope: PoolScope): Promise<PoolSnapshot[]> {
    const pools = await sources.store.listPools("allPools" in scope ? "*" : scope.poolIds);
    const known = new Set(pools.map(({ poolId }) => poolId));
    for (const id of observations.keys()) if (!known.has(id) && "allPools" in scope) observations.delete(id);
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

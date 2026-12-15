import { defaultPodResourceCeiling, type PodResourceCeiling, type RunnerResourceLimits } from "../../../packages/control/store/runner-resources.ts";
import type { PoolControlFacts } from "../../../packages/control/store/activity.ts";

type PoolScope = { readonly allPools: true } | { readonly poolIds: readonly string[] };

interface FleetAccess {
  readonly githubUserId: number;
  readonly pools: "*" | readonly string[];
}

interface JobSnapshot {
  readonly id: string;
  readonly label: string;
  readonly startedAt: number | null;
  readonly webUrl: string | null;
}

interface AgentSnapshot {
  readonly id: string;
  readonly name: string;
  readonly connection: "connected" | "offline" | "unknown";
  readonly activity: "busy" | "idle" | "unknown";
  readonly paused: boolean | null;
  readonly job: JobSnapshot | null;
}

export interface QueueAgentSnapshot extends AgentSnapshot {
  readonly podId: string | null;
  readonly region: string | null;
  readonly managed: boolean;
}

interface ContainerSnapshot {
  readonly id: string;
  readonly name: string;
  readonly status?: string;
  readonly ready: boolean;
  readonly restarts: number | null;
  readonly exitCode: number | null;
}

interface PodSnapshot {
  readonly id: string;
  readonly region: string;
  readonly firstSeenAt: number | null;
  readonly status: string;
  readonly containers: readonly ContainerSnapshot[];
  /** Null means the lookup confirmed that the pod has no registration. */
  readonly agent: AgentSnapshot | "unknown" | null;
  /** True when more than one registration claims the pod, so none can be attributed to it. */
  readonly agentAmbiguous?: boolean;
  /** A registration matched this pod in the queue, but its live status could not be read. */
  readonly agentStatusUnavailable?: boolean;
  readonly cpuCores: number | null;
  readonly cpuLimitCores: number | null;
  readonly ramBytes: number | null;
  readonly ramLimitBytes: number | null;
  readonly ephemeralBytes: number | null;
  readonly ephemeralLimitBytes: number | null;
  readonly egressBytesPerSecond: number | null;
}

/** What the runner itself reported about a pod: its own claims, shown as such. */
export interface ReportedSnapshot {
  readonly receivedAt: number;
  readonly memoryBytes: number | null;
  readonly memoryPressure: number | null;
  readonly oomKills: number | null;
  readonly throttledSeconds: number | null;
  readonly buildsBytes: number | null;
  readonly leftovers: readonly string[];
  readonly job: { readonly id: string; readonly peakMemoryBytes: number | null; readonly cpuSeconds: number | null } | null;
}

interface RunnerSnapshot {
  readonly id: string;
  readonly name: string;
  readonly state: string;
  readonly upgradeRegistrationTimedOut?: true;
  readonly release: string;
  readonly digest: string | null;
  readonly resourceLimits?: RunnerResourceLimits;
  readonly pods: readonly PodSnapshot[];
}

export interface PoolSnapshot {
  readonly id: string;
  /** The pool settings revision an operation submission must name. */
  readonly revision?: number;
  readonly name: string;
  readonly queue: string;
  readonly region: string;
  readonly resourceLimits?: RunnerResourceLimits;
  /** The current control-loop target, when there is a decision for this pool. */
  readonly desired?: number;
  /** With a current target, when the pool's ceiling or operating maximum holds it below what scaling asks for. */
  readonly capped?: { readonly requested: number; readonly maximum: number };
  readonly inFlight: number;
  /** Stored runner rows still awaiting confirmed removal. */
  readonly power?: { readonly off: boolean; readonly remaining: number };
  readonly control?: PoolControlFacts;
  readonly lastObservedAt: number | null;
  /** Null means the queue list was unavailable, including when no managed runners exist. */
  readonly queueAgents: readonly QueueAgentSnapshot[] | null;
  readonly current: {
    readonly runners: readonly RunnerSnapshot[];
    /** Whether Buildkite's queue list was read for this observation; false during a Buildkite outage. */
    readonly agentsReadable?: boolean;
  } | null;
}

interface FleetRoutesOptions {
  /** Resolve grants after validating the canonical origin and the current session. */
  authorize(request: Request): Promise<FleetAccess | null>;
  /** Restrict the lookup to this server-resolved scope before reading providers. */
  readPools(scope: PoolScope): Promise<readonly PoolSnapshot[]>;
  /** The fleet-wide ceiling, read only for installation-wide grants. */
  readTargetLimit(): Promise<number | null>;
  readPodCeiling?(): Promise<PodResourceCeiling>;
  /** A pod's latest runner telemetry while fresh. */
  reported?(podId: string): ReportedSnapshot | null;
  archived?(pools: FleetAccess["pools"]): Promise<readonly string[]>;
  poolArchiveEnabled?: boolean;
  runnerActions?: RunnerActionGates;
}

export interface RunnerActionGates {
  readonly writesEnabled: boolean;
  readonly missingRetirementChecks: readonly string[];
}

function reply(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

function allowed(scope: PoolScope, id: string): boolean {
  return "allPools" in scope ? scope.allPools : scope.poolIds.includes(id);
}

function parsePoolId(value: string): string | null {
  try {
    const id = decodeURIComponent(value);
    return /^[^/\\,*:\s\x00-\x1f\x7f]{1,128}$/.test(id) && id !== "." && id !== ".." ? id : null;
  } catch {
    return null;
  }
}

function buildkiteLink(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === "https://buildkite.com" && !url.username && !url.password
      ? url.href : null;
  } catch {
    return null;
  }
}

function projectAgent({ id, name, connection, activity, paused, job }: AgentSnapshot): AgentSnapshot {
  return { id, name, connection, activity, paused, job: job && {
    id: job.id, label: job.label, startedAt: job.startedAt, webUrl: buildkiteLink(job.webUrl),
  } };
}

function projectPod(pod: PodSnapshot, reported: FleetRoutesOptions["reported"]) {
  const agent = pod.agent;
  return {
    id: pod.id,
    region: pod.region,
    firstSeenAt: pod.firstSeenAt,
    status: pod.status,
    containers: pod.containers.map(({ id, name, status, ready, restarts, exitCode }) => ({
      id, name, ...(status === undefined ? {} : { status }), ready, restarts, exitCode,
    })),
    agent: agent === null || agent === "unknown" ? agent : projectAgent(agent),
    ...(pod.agentAmbiguous ? { agentAmbiguous: true } : {}),
    ...(pod.agentStatusUnavailable ? { agentStatusUnavailable: true } : {}),
    cpuCores: pod.cpuCores,
    cpuLimitCores: pod.cpuLimitCores,
    ramBytes: pod.ramBytes,
    ramLimitBytes: pod.ramLimitBytes,
    ephemeralBytes: pod.ephemeralBytes,
    ephemeralLimitBytes: pod.ephemeralLimitBytes,
    egressBytesPerSecond: pod.egressBytesPerSecond,
    // Labelled as the runner's own report; nothing else reads it.
    reported: reported?.(pod.id) ?? null,
  };
}

function projectPool(pool: PoolSnapshot, podCeiling: PodResourceCeiling, reported?: FleetRoutesOptions["reported"]) {
  return {
    id: pool.id,
    revision: pool.revision ?? null,
    name: pool.name,
    queue: pool.queue,
    region: pool.region,
    podCeiling,
    ...(pool.resourceLimits ? { resourceLimits: pool.resourceLimits } : {}),
    desired: pool.desired ?? null,
    ...(pool.capped ? { capped: pool.capped } : {}),
    inFlight: pool.inFlight,
    ...(pool.power ? { power: pool.power } : {}),
    ...(pool.control ? { control: pool.control } : {}),
    status: pool.current === null ? "unknown" : "observed",
    lastObservedAt: pool.lastObservedAt,
    queueAgents: pool.queueAgents?.map((agent) => ({
      ...projectAgent(agent), podId: agent.podId, region: agent.region, managed: agent.managed,
    })) ?? null,
    observed: pool.current?.runners.length ?? null,
    agentsReadable: pool.current?.agentsReadable ?? null,
    runners: pool.current?.runners.map(({ id, name, state, upgradeRegistrationTimedOut, release, digest, pods, resourceLimits }) => ({
      id, name, state, ...(upgradeRegistrationTimedOut ? { upgradeRegistrationTimedOut } : {}),
      release, digest, ...(resourceLimits ? { resourceLimits } : {}),
      pods: pods.map((pod) => projectPod(pod, reported)),
    })) ?? null,
  };
}

function sumKnown(values: readonly (number | null)[]): number | null {
  let sum = 0;
  for (const value of values) {
    if (value === null) return null;
    sum += value;
  }
  return sum;
}

function makeFleet(access: FleetAccess, pools: readonly PoolSnapshot[], targetLimit: number | null, podCeiling: PodResourceCeiling, reported?: FleetRoutesOptions["reported"]) {
  const runners = pools.flatMap((pool) => (pool.current?.runners ?? []).map((runner) => ({ pool, runner })));
  const pods = runners.flatMap(({ runner }) => runner.pods);
  const complete = pools.every((pool) => pool.current !== null);
  const registrationKnown = complete && pods.every(({ agent }) => agent !== "unknown");
  // A queue can back more than one pool. Its registrations count once for fleet totals.
  const connected = [...new Map(pools.flatMap((pool) =>
    (pool.queueAgents ?? []).map((agent) => [agent.id, agent] as const))).values()];
  const reliablyConnected = pools.every((pool) => pool.queueAgents !== null);
  const reliablyActive = reliablyConnected && connected.every((agent) => agent.activity !== "unknown");
  const reliablyPaused = reliablyConnected && connected.every((agent) => agent.paused !== null);
  const targets = pools.map((pool) => pool.desired ?? null);
  let target = sumKnown(targets);
  if (target !== null && targetLimit !== null) target = Math.min(target, targetLimit);
  // Several visible targets can share the same slots. Resolving that overlap
  // for a pool-scoped viewer would depend on runner counts outside their grant.
  if (access.pools !== "*" && targets.filter((count) => count !== null && count > 0).length > 1) target = null;

  return {
    access,
    totals: {
      desiredRunners: target,
      inFlightRunners: pools.reduce((total, pool) => total + pool.inFlight, 0),
      observedRunners: complete ? runners.length : null,
      observedPools: pools.filter((pool) => pool.current !== null).length,
      totalPools: pools.length,
      readyPods: complete ? pods.filter((pod) => pod.containers.length > 0 && pod.containers.every((container) => container.ready)).length : null,
      connectedAgents: reliablyConnected ? connected.length : null,
      busyAgents: reliablyActive ? connected.filter((agent) => agent.activity === "busy").length : null,
      idleAgents: reliablyActive ? connected.filter((agent) => agent.activity === "idle").length : null,
      pausedAgents: reliablyPaused ? connected.filter((agent) => agent.paused).length : null,
      drainingRunners: complete ? runners.filter(({ runner }) => runner.state === "draining").length : null,
      unregisteredPods: registrationKnown ? pods.filter(({ agent }) => agent === null).length : null,
      cpuCores: complete ? sumKnown(pods.map(({ cpuCores }) => cpuCores)) : null,
      cpuLimitCores: complete ? sumKnown(pods.map(({ cpuLimitCores }) => cpuLimitCores)) : null,
      ramBytes: complete ? sumKnown(pods.map(({ ramBytes }) => ramBytes)) : null,
      ramLimitBytes: complete ? sumKnown(pods.map(({ ramLimitBytes }) => ramLimitBytes)) : null,
    },
    pools: pools.map((pool) => projectPool(pool, podCeiling, reported)),
  };
}

export type FleetResponse = ReturnType<typeof makeFleet> & {
  archivedPools?: readonly string[];
  poolArchiveEnabled?: boolean;
  runnerActions?: RunnerActionGates;
};

export function createFleetRoutes({ authorize, readPools, readTargetLimit, readPodCeiling, reported, archived, poolArchiveEnabled, runnerActions }: FleetRoutesOptions) {
  return async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const detail = /^\/v1\/pools\/([^/]+)$/.exec(pathname);
    if (pathname !== "/v1/fleet" && pathname !== "/v1/pools" && !detail) {
      return reply({ error: "not-found" }, 404);
    }
    if (request.method !== "GET") return reply({ error: "method-not-allowed" }, 405);

    try {
      const authorized = await authorize(request);
      if (!authorized) return reply({ error: "authentication-required" }, 401);
      const access = { githubUserId: authorized.githubUserId, pools: authorized.pools };
      const scope: PoolScope = access.pools === "*" ? { allPools: true } : { poolIds: access.pools };
      const id = detail ? parsePoolId(detail[1]!) : null;
      if (detail && (!id || !allowed(scope, id))) return reply({ error: "not-found" }, 404);
      const query = id ? { poolIds: [id] } : scope;
      const [snapshots, targetLimit, podCeiling, archivedPools] = await Promise.all([
        "poolIds" in query && query.poolIds.length === 0 ? [] : readPools(query),
        pathname === "/v1/fleet" && access.pools === "*" ? readTargetLimit() : null,
        readPodCeiling?.() ?? defaultPodResourceCeiling,
        pathname === "/v1/fleet" ? archived?.(access.pools) : undefined,
      ]);
      const pools = snapshots.filter((pool) => allowed(query, pool.id));

      if (id) {
        const pool = pools.find((pool) => pool.id === id);
        return pool ? reply({ pool: projectPool(pool, podCeiling, reported) }) : reply({ error: "not-found" }, 404);
      }
      if (pathname === "/v1/fleet") {
        return reply({
          ...makeFleet(access, pools, targetLimit, podCeiling, reported), archivedPools, poolArchiveEnabled, runnerActions,
        });
      }
      return reply({ pools: pools.map((pool) => projectPool(pool, podCeiling, reported)) });
    } catch {
      return reply({ error: "fleet-unavailable" }, 503);
    }
  };
}

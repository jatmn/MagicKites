import {
  bytesPerMiB,
  defaultPodResourceCeiling,
  deriveSizeLabel,
  redactExtraContainers,
  redactRemoteBuilder,
  validatePoolResources,
  type PodResourceCeiling,
  type PoolExtraContainer,
  type PoolRemoteBuilder,
  type PoolRunnerResources,
  type PoolVolume,
  type RunnerResourceLimits,
  type StoredRunnerLimits,
} from "../../../packages/control/store/runner-resources.ts";
import type { PoolControlFacts } from "../../../packages/control/store/activity.ts";
import type {
  PoolPolicySummary,
  PoolScalingMode,
} from "../../../packages/control/store/policy.ts";

export type FleetUnavailableReason =
  | "store-unavailable"
  | "store-timeout"
  | "provider-auth"
  | "rate-limited"
  | "starting"
  | "budget"
  | "internal";

export class FleetUnavailableError extends Error {
  constructor(
    readonly reason: FleetUnavailableReason,
    readonly retryAfterSeconds?: number,
  ) {
    super(`Fleet unavailable (${reason})`);
    this.name = "FleetUnavailableError";
  }
}

export interface ProviderAuthIssue {
  readonly provider: "bunny" | "buildkite";
  readonly status: 401 | 403;
}

export interface ObservationStaleInfo {
  readonly observedAt: number;
  readonly ageMs: number;
  readonly refreshing?: boolean;
}

const knownStoreErrorNames = new Set([
  "ControlStoreBusyError",
  "DatabaseError",
  "SQLiteError",
]);

export function classifyFleetError(error: unknown): {
  reason: FleetUnavailableReason;
  retryAfterSeconds: number;
} {
  if (error instanceof FleetUnavailableError) {
    return {
      reason: error.reason,
      retryAfterSeconds: error.retryAfterSeconds ?? 5,
    };
  }
  if (error instanceof Error) {
    if (error.name === "ProviderError") {
      const provider = error as Error & {
        kind?: unknown;
        retryAfterMs?: unknown;
      };
      if (provider.kind === "unauthorized" || provider.kind === "forbidden") {
        return { reason: "provider-auth", retryAfterSeconds: 5 };
      }
      if (provider.kind === "rate-limited") {
        const retryAfterMs =
          typeof provider.retryAfterMs === "number" &&
          Number.isFinite(provider.retryAfterMs)
            ? provider.retryAfterMs
            : undefined;
        const retryAfterSeconds =
          retryAfterMs !== undefined
            ? Math.max(1, Math.min(60, Math.ceil(retryAfterMs / 1_000)))
            : 5;
        return { reason: "rate-limited", retryAfterSeconds };
      }
    }
    if (error.name === "BunnyControlStoreError") {
      const storeErr = error as Error & { code?: unknown };
      if (storeErr.code === "TIMEOUT" || storeErr.code === "ABORTED") {
        return { reason: "store-timeout", retryAfterSeconds: 5 };
      }
      return { reason: "store-unavailable", retryAfterSeconds: 5 };
    }
    if (knownStoreErrorNames.has(error.name)) {
      return { reason: "store-unavailable", retryAfterSeconds: 5 };
    }
    if (
      error.name === "TimeoutError" ||
      error.name === "AbortError" ||
      error.message === "Session store operation timed out"
    ) {
      return { reason: "store-timeout", retryAfterSeconds: 5 };
    }
  }
  return { reason: "internal", retryAfterSeconds: 5 };
}

export type FleetPeriod = "1h" | "24h" | "7d" | "30d";

export const fleetPeriodMs: Record<FleetPeriod, number> = {
  "1h": 3_600_000,
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
};

export interface PoolPeriodJobs {
  readonly jobsRun: number;
  readonly passed: number;
  readonly failed: number;
  readonly canceled?: number;
}

type PoolScope =
  { readonly allPools: true } | { readonly poolIds: readonly string[] };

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
  /** Internal join key for a live order. Omitted by projectAgent. */
  readonly supervisorClaimId?: string;
  readonly supervisor?: "checked-in" | "reserved" | "running";
  readonly id: string;
  readonly name: string;
  readonly connection: "connected" | "offline" | "unknown";
  readonly activity: "busy" | "idle" | "unknown";
  readonly paused: boolean | null;
  readonly job: JobSnapshot | null;
}

export interface QueueAgentSnapshot extends AgentSnapshot {
  /** During a queue move only managed registrations have a runner owner. */
  readonly runnerId?: string;
  /** An untagged observation belongs to the pool's configured queue. */
  readonly queue?: string;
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
  readonly restartObservedAt?: number;
  readonly reason?: string;
  readonly exitCode: number | null;
}

interface LastKnownAgentSnapshot {
  readonly agent: AgentSnapshot;
  readonly observedAt: number;
}

interface PodSnapshot {
  /** Internal lower bound on the Bunny reading, before any queued overview requests. */
  readonly overviewStartedAt?: number;
  readonly id: string;
  readonly region: string;
  readonly firstSeenAt: number | null;
  readonly status: string;
  readonly containers: readonly ContainerSnapshot[];
  /** Null means the lookup confirmed that the pod has no registration. */
  readonly agent: AgentSnapshot | "unknown" | null;
  /** Last confirmed Buildkite agent observation when live Buildkite reads briefly fail. */
  readonly lastKnownAgent?: LastKnownAgentSnapshot;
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
  readonly limitEnforcement?: "cgroup-v2" | "supervisor" | "none";
  readonly cleanupOutcome?: "ok" | "failed" | null;
  readonly postCleanupBytes?: number | null;
  readonly ephemeralUsedBytes?: number | null;
  readonly job: {
    readonly id: string;
    readonly peakMemoryBytes: number | null;
    readonly cpuSeconds: number | null;
  } | null;
}

interface RunnerSnapshot {
  readonly previousQueue?: string;
  readonly id: string;
  readonly plannedRegion?: string;
  readonly name: string;
  readonly state: string;
  readonly upgradeRegistrationTimedOut?: true;
  readonly failedQueueSuccessor?: true;
  /** The registration tag is also used by the retirement check. */
  readonly release: string;
  readonly recordedRelease?: string;
  readonly digest: string | null;
  readonly resourceLimits?: StoredRunnerLimits;
  readonly replicasByRegion?: { region: string; count: number | null }[];
  readonly sizeLabel?: string;
  readonly pods: readonly PodSnapshot[];
}

export interface PoolSnapshot {
  readonly previousQueue?: string;
  readonly id: string;
  /** The pool settings revision an operation submission must name. */
  readonly revision?: number;
  readonly name: string;
  readonly queue: string;
  readonly routingBackend?: "buildkite" | "github" | "shared";
  readonly region: string;
  readonly additionalRegions?: readonly string[];
  readonly resourceLimits?: RunnerResourceLimits;
  readonly runnerResources?: PoolRunnerResources;
  readonly extraContainers?: readonly PoolExtraContainer[];
  readonly volumes?: readonly PoolVolume[];
  readonly remoteBuilder?: PoolRemoteBuilder;
  /** The pool's saved scaling policy mode, or null when none is saved. */
  readonly scalingMode?: PoolScalingMode;
  /** The pool's current effective runner maximum after pool limits apply. */
  readonly effectiveOperatingMaximum?: number;
  /** The current control-loop target, when there is a decision for this pool. */
  readonly desired?: number;
  /** With a current target, when the pool's ceiling or operating maximum holds it below what scaling asks for. */
  readonly capped?: { readonly requested: number; readonly maximum: number };
  readonly limitingPolicy?: PoolPolicySummary["limitingPolicy"];
  readonly occupiedRunners?: number;
  readonly pendingCreates?: number;
  readonly inFlight: number;
  /** Stored runner rows still awaiting confirmed removal. */
  readonly power?: { readonly off: boolean; readonly remaining: number };
  /** Deletion was requested: the pool is off and is archived once its runners are gone. */
  readonly deleting?: true;
  readonly control?: PoolControlFacts;
  readonly lastObservedAt: number | null;
  /** Set when the pool is serving a last-good snapshot while live reads are late or failing. */
  readonly observationStale?: ObservationStaleInfo;
  /** Visible provider authentication/permission failures (401/403) without leaking secrets or bodies. */
  readonly providerAuthErrors?: readonly ProviderAuthIssue[];
  /** Null means the queue list was unavailable, including when no managed runners exist. */
  readonly queueAgents: readonly QueueAgentSnapshot[] | null;
  /** Internal lookup candidates from the healthy half of a moving queue. */
  readonly intakeCandidates?: readonly QueueAgentSnapshot[];
  /** The roster is cached during refresh, or pagination has not completed successfully. */
  readonly queueAgentsStale?: boolean;
  /** Last observed runners kept for stale display when Bunny is briefly unavailable. */
  readonly lastKnownRunners?: readonly RunnerSnapshot[];
  readonly current: {
    readonly runners: readonly RunnerSnapshot[];
    /** Whether Buildkite's queue list was read for this observation; false during a Buildkite outage. */
    readonly agentsReadable?: boolean;
  } | null;
}

interface FleetLimits {
  maxReplicasPerAppPerRegion: number;
  podCeiling: Partial<PodResourceCeiling>;
  account?: {
    applicationQuota: number | null;
    fleetCeiling: number | null;
    occupiedRunners: number;
    pendingCreates: number;
    inventory: { count: number; at: number } | null;
  };
}

interface FleetRoutesOptions {
  /** Resolve grants after validating the canonical origin and the current session. */
  authorize(
    request: Request,
  ): Promise<(FleetAccess & { canViewFleetPolicy?: boolean }) | null>;
  /** Restrict the lookup to this server-resolved scope before reading providers. */
  readPools(scope: PoolScope): Promise<readonly PoolSnapshot[]>;
  /** The fleet-wide ceiling, read only for installation-wide grants. */
  readTargetLimit(): Promise<number | null>;
  /**
   * Optional single-batch snapshot reader combining pools, control facts,
   * fleet capacity, and archived pools into one store round trip.
   */
  readFleetSnapshot?(
    scope: PoolScope,
    options: { includeTargetLimit: boolean; includeArchived: boolean },
    period?: FleetPeriod,
  ): Promise<{
    pools: readonly PoolSnapshot[];
    targetLimit: number | null;
    limits?: FleetLimits;
    archivedPools?: readonly string[];
    periodJobs?: ReadonlyMap<string, PoolPeriodJobs> | null;
    timings?: { storeMs?: number; observeMs?: number };
  }>;
  readPodCeiling?(): Promise<PodResourceCeiling>;
  /** Read completed job counts per pool for the selected period, when available. */
  readJobCounts?(
    scope: PoolScope,
    period: FleetPeriod,
  ): Promise<ReadonlyMap<string, PoolPeriodJobs> | null>;
  /** A pod's latest runner telemetry while fresh. */
  reported?(podId: string): ReportedSnapshot | null;
  archived?(pools: FleetAccess["pools"]): Promise<readonly string[]>;
  poolArchiveEnabled?: boolean;
  runnerActions?: RunnerActionGates;
  log?: (event: string, detail?: Record<string, string | number>) => void;
}

export interface RunnerActionGates {
  readonly writesEnabled: boolean;
  readonly missingRetirementChecks: readonly string[];
}

function formatTiming(ms: number): string {
  return Math.max(0, Math.round(ms * 10) / 10).toFixed(1);
}

function reply(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store", ...extraHeaders },
  });
}

function allowed(scope: PoolScope, id: string): boolean {
  return "allPools" in scope ? scope.allPools : scope.poolIds.includes(id);
}

function parsePoolId(value: string): string | null {
  try {
    const id = decodeURIComponent(value);
    return /^[^/\\,*:\s\x00-\x1f\x7f]{1,128}$/.test(id) &&
      id !== "." &&
      id !== ".."
      ? id
      : null;
  } catch {
    return null;
  }
}

function buildkiteLink(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      url.origin === "https://buildkite.com" &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function projectAgent({
  id,
  name,
  connection,
  activity,
  paused,
  job,
  supervisor,
}: AgentSnapshot): AgentSnapshot {
  return {
    id,
    name,
    connection,
    activity,
    paused,
    ...(supervisor ? { supervisor } : {}),
    job: job && {
      id: job.id,
      label: job.label,
      startedAt: job.startedAt,
      webUrl: buildkiteLink(job.webUrl),
    },
  };
}

function projectPod(
  pod: PodSnapshot,
  reported: FleetRoutesOptions["reported"],
) {
  const agent = pod.agent;
  return {
    id: pod.id,
    region: pod.region,
    firstSeenAt: pod.firstSeenAt,
    status: pod.status,
    containers: pod.containers.map(
      ({
        id,
        name,
        status,
        ready,
        restarts,
        exitCode,
        restartObservedAt,
        reason,
      }) => ({
        id,
        name,
        ...(status === undefined ? {} : { status }),
        ready,
        restarts,
        exitCode,
        ...(restartObservedAt !== undefined ? { restartObservedAt } : {}),
        ...(reason ? { reason } : {}),
      }),
    ),
    agent: agent === null || agent === "unknown" ? agent : projectAgent(agent),
    ...(pod.lastKnownAgent
      ? {
          lastKnownAgent: {
            agent: projectAgent(pod.lastKnownAgent.agent),
            observedAt: pod.lastKnownAgent.observedAt,
          },
        }
      : {}),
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

function poolRunnerCounts(pool: PoolSnapshot) {
  let busyAgents: number | null = null;
  let idleAgents: number | null = null;
  let pausedAgents: number | null = null;
  let jobsRunningNow: number | null = null;
  if (pool.queueAgents !== null) {
    const connected = pool.queueAgents.filter(
      (agent) => agent.connection === "connected",
    );
    const activityKnown = connected.every(
      (agent) => agent.activity !== "unknown",
    );
    const pausedKnown = connected.every((agent) => agent.paused !== null);
    if (activityKnown) {
      busyAgents = connected.filter(
        (agent) => agent.activity === "busy" || agent.job !== null,
      ).length;
      if (pausedKnown)
        idleAgents = connected.filter(
          (agent) => agent.activity === "idle" && !agent.paused,
        ).length;
      jobsRunningNow =
        busyAgents -
        connected.filter((agent) => agent.supervisor === "reserved").length;
    }
    if (pausedKnown) {
      pausedAgents = connected.filter((agent) => agent.paused === true).length;
    }
  }
  if (pool.current === null) {
    return {
      counts: null,
      jobsRunningNow,
    };
  }
  let active = 0;
  let starting = 0;
  let draining = 0;
  let podBusy = 0;
  let podIdle = 0;
  let podPaused = 0;
  let podActivityKnown = true;
  let podPauseKnown = true;
  for (const runner of pool.current.runners) {
    if (runner.state === "creating" || runner.state === "starting") starting++;
    else if (runner.state === "draining" || runner.state === "deleting")
      draining++;
    else if (runner.state === "ready") active++;

    if (pool.queueAgents === null) {
      let runnerBusy = false;
      let runnerIdle = false;
      let runnerPaused = false;
      for (const pod of runner.pods) {
        if (pod.agent === "unknown") {
          podActivityKnown = false;
        } else if (pod.agent && pod.agent.connection === "connected") {
          if (pod.agent.paused === null) podPauseKnown = false;
          if (pod.agent.activity === "unknown") podActivityKnown = false;
          else if (pod.agent.activity === "busy" || pod.agent.job !== null)
            runnerBusy = true;
          else if (pod.agent.paused) runnerPaused = true;
          else if (pod.agent.activity === "idle") runnerIdle = true;
        }
      }
      if (runnerBusy) podBusy++;
      else if (runnerPaused) podPaused++;
      else if (runnerIdle) podIdle++;
    }
  }
  // Pod counters are only populated when the queue registration list is absent.
  // Preserve unknown queue fields instead of replacing them with untouched zeroes.
  const usePods =
    pool.queueAgents === null &&
    podActivityKnown &&
    pool.current.agentsReadable !== false;
  const busy = usePods ? podBusy : busyAgents;
  const idle = usePods && podPauseKnown ? podIdle : idleAgents;
  const paused = usePods && podPauseKnown ? podPaused : pausedAgents;
  const runningNow = jobsRunningNow ?? busy;
  return {
    counts: {
      active,
      busy,
      idle,
      starting,
      draining,
      paused,
      jobsRunningNow: runningNow,
    },
    jobsRunningNow: runningNow,
  };
}

function projectPool(
  pool: PoolSnapshot,
  podCeiling: PodResourceCeiling,
  reported?: FleetRoutesOptions["reported"],
  period: FleetPeriod = "24h",
  periodJobs?: ReadonlyMap<string, PoolPeriodJobs> | null,
) {
  const runnerResources =
    pool.runnerResources ??
    (pool.resourceLimits
      ? { limits: pool.resourceLimits, overrides: [] }
      : undefined);
  const layoutIssues = validatePoolResources(
    {
      ...(runnerResources !== undefined ? { runnerResources } : {}),
      ...(pool.extraContainers !== undefined
        ? { extraContainers: pool.extraContainers }
        : {}),
      ...(pool.volumes !== undefined ? { volumes: pool.volumes } : {}),
    },
    podCeiling,
  );
  const { counts, jobsRunningNow } = poolRunnerCounts(pool);
  const jobRecord = periodJobs
    ? (periodJobs.get(pool.id) ?? {
        jobsRun: 0,
        passed: 0,
        failed: 0,
        canceled: 0,
      })
    : null;
  const projectRunner = ({
    id,
    plannedRegion,
    previousQueue,
    name,
    state,
    upgradeRegistrationTimedOut,
    failedQueueSuccessor,
    release,
    recordedRelease,
    digest,
    pods,
    resourceLimits,
    replicasByRegion,
    sizeLabel,
  }: RunnerSnapshot) => {
    const resolvedSize =
      sizeLabel ??
      deriveSizeLabel(resourceLimits ?? pool.resourceLimits) ??
      undefined;
    return {
      id,
      ...(previousQueue ? { previousQueue } : {}),
      name,
      state,
      ...(plannedRegion ? { plannedRegion } : {}),
      ...(failedQueueSuccessor ? { failedQueueSuccessor } : {}),
      ...(upgradeRegistrationTimedOut ? { upgradeRegistrationTimedOut } : {}),
      release,
      ...(recordedRelease ? { recordedRelease } : {}),
      digest,
      ...(resourceLimits ? { resourceLimits } : {}),
      ...(resolvedSize ? { sizeLabel: resolvedSize } : {}),
      ...(replicasByRegion ? { replicasByRegion } : {}),
      pods: pods.map((pod) => projectPod(pod, reported)),
    };
  };
  return {
    id: pool.id,
    revision: pool.revision ?? null,
    name: pool.name,
    queue: pool.queue,
    ...(pool.previousQueue ? { previousQueue: pool.previousQueue } : {}),
    ...(pool.routingBackend ? { routingBackend: pool.routingBackend } : {}),
    region: pool.region,
    ...(pool.additionalRegions?.length
      ? { additionalRegions: pool.additionalRegions }
      : {}),
    podCeiling,
    ...(pool.resourceLimits ? { resourceLimits: pool.resourceLimits } : {}),
    ...(pool.extraContainers?.length
      ? { extraContainers: redactExtraContainers(pool.extraContainers) }
      : {}),
    ...(pool.volumes?.length ? { volumes: pool.volumes } : {}),
    ...(pool.remoteBuilder
      ? { remoteBuilder: redactRemoteBuilder(pool.remoteBuilder) }
      : {}),
    ...(layoutIssues.length
      ? { podLimitsExceeded: layoutIssues.map((issue) => issue.message) }
      : {}),
    ...(pool.scalingMode !== undefined
      ? { scalingMode: pool.scalingMode }
      : {}),
    ...(pool.effectiveOperatingMaximum !== undefined
      ? { effectiveOperatingMaximum: pool.effectiveOperatingMaximum }
      : {}),
    desired: pool.desired ?? null,
    ...(pool.capped ? { capped: pool.capped } : {}),
    limitingPolicy: pool.limitingPolicy,
    occupiedRunners: pool.occupiedRunners,
    maxRunnersPerPod: pool.runnerResources?.overrides.length
      ? 1
      : pool.runnerResources?.maxRunnersPerPod,
    inFlight: pool.inFlight,
    ...(pool.power ? { power: pool.power } : {}),
    ...(pool.deleting ? { deleting: true } : {}),
    ...(pool.control ? { control: pool.control } : {}),
    status: pool.current === null ? "unknown" : "observed",
    lastObservedAt: pool.lastObservedAt,
    ...(pool.observationStale
      ? {
          observationStale: {
            observedAt: pool.observationStale.observedAt,
            ageMs: pool.observationStale.ageMs,
            ...(pool.observationStale.refreshing
              ? { refreshing: true as const }
              : {}),
          },
        }
      : {}),
    ...(pool.providerAuthErrors?.length
      ? {
          providerAuthErrors: pool.providerAuthErrors.map(
            ({ provider, status }) => ({ provider, status }),
          ),
        }
      : {}),
    queueAgents:
      pool.queueAgents?.map((agent) => ({
        ...projectAgent(agent),
        podId: agent.podId,
        region: agent.region,
        managed: agent.managed,
        ...(agent.runnerId ? { runnerId: agent.runnerId } : {}),
        ...(agent.queue ? { queue: agent.queue } : {}),
      })) ?? null,
    observed: pool.current?.runners.length ?? null,
    agentsReadable: pool.current?.agentsReadable ?? null,
    counts,
    jobs: {
      period,
      jobsRun: jobRecord ? jobRecord.jobsRun : null,
      passed: jobRecord ? jobRecord.passed : null,
      failed: jobRecord ? jobRecord.failed : null,
      canceled: jobRecord ? (jobRecord.canceled ?? 0) : null,
      runningNow: jobsRunningNow,
    },
    runners: pool.current?.runners.map(projectRunner) ?? null,
    ...(pool.current === null && pool.lastKnownRunners
      ? {
          lastKnownRunners: pool.lastKnownRunners.map(projectRunner),
        }
      : {}),
  };
}

function addKnown(total: number | null, value: number | null): number | null {
  return total === null || value === null ? null : total + value;
}

function makeFleet(
  access: FleetAccess,
  pools: readonly PoolSnapshot[],
  targetLimit: number | null,
  podCeiling: PodResourceCeiling,
  reported?: FleetRoutesOptions["reported"],
  period: FleetPeriod = "24h",
  periodJobs?: ReadonlyMap<string, PoolPeriodJobs> | null,
) {
  let inFlightRunners = 0;
  let observedPools = 0;
  let reportingQueuePools = 0;
  let observedRunners = 0;
  let activeRunners = 0;
  let startingRunners = 0;
  let drainingRunners = 0;
  let readyPods = 0;
  let unregisteredPods = 0;
  let registrationKnown = true;
  let totalRestarts: number | null = 0;
  let cpuCores: number | null = 0;
  let cpuLimitCores: number | null = 0;
  let ramBytes: number | null = 0;
  let ramLimitBytes: number | null = 0;
  let configuredCpuCores = 0;
  let configuredUsedCpuCores: number | null = 0;
  let configuredCpuRunners = 0;
  let unconfiguredCpuRunners = 0;
  let configuredRamBytes = 0;
  let configuredUsedRamBytes: number | null = 0;
  let configuredRamRunners = 0;
  let unconfiguredRamRunners = 0;
  let egressBytesPerSecond: number | null = 0;
  let target: number | null = 0;
  let positiveTargets = 0;
  const queueAgents = new Map<string, QueueAgentSnapshot>();

  for (const pool of pools) {
    inFlightRunners += pool.inFlight;
    const desired = pool.desired ?? null;
    target = addKnown(target, desired);
    if (desired !== null && desired > 0) positiveTargets++;

    if (pool.queueAgents !== null) {
      reportingQueuePools++;
      // A queue can back more than one pool. Its registrations count once for fleet totals.
      for (const agent of pool.queueAgents) queueAgents.set(agent.id, agent);
    }

    if (pool.current === null) continue;
    observedPools++;
    for (const runner of pool.current.runners) {
      observedRunners++;
      if (runner.state === "creating" || runner.state === "starting")
        startingRunners++;
      else if (runner.state === "draining" || runner.state === "deleting")
        drainingRunners++;
      else if (runner.state === "ready") activeRunners++;
      const expectedContainers = 1 + (pool.extraContainers?.length ?? 0);
      const runnerCpuMillis =
        runner.resourceLimits?.cpuMillis ?? pool.resourceLimits?.cpuMillis;
      const runnerMemMiB =
        runner.resourceLimits?.memoryMiB ?? pool.resourceLimits?.memoryMiB;
      const runnerCpuLimit =
        runnerCpuMillis !== undefined ? runnerCpuMillis / 1_000 : null;
      const runnerRamLimit =
        runnerMemMiB !== undefined ? runnerMemMiB * bytesPerMiB : null;
      for (const pod of runner.pods) {
        let podReady = pod.containers.length >= expectedContainers;
        for (const container of pod.containers) {
          if (!container.ready) podReady = false;
          totalRestarts = addKnown(totalRestarts, container.restarts);
        }
        if (podReady) readyPods++;
        if (pod.agent === "unknown") registrationKnown = false;
        else if (pod.agent === null) unregisteredPods++;
        cpuCores = addKnown(cpuCores, pod.cpuCores);
        cpuLimitCores = addKnown(cpuLimitCores, pod.cpuLimitCores);
        ramBytes = addKnown(ramBytes, pod.ramBytes);
        ramLimitBytes = addKnown(ramLimitBytes, pod.ramLimitBytes);
        if (runnerCpuLimit !== null) {
          configuredCpuRunners++;
          configuredCpuCores += runnerCpuLimit;
          configuredUsedCpuCores = addKnown(
            configuredUsedCpuCores,
            pod.cpuCores,
          );
        } else {
          unconfiguredCpuRunners++;
        }
        if (runnerRamLimit !== null) {
          configuredRamRunners++;
          configuredRamBytes += runnerRamLimit;
          configuredUsedRamBytes = addKnown(
            configuredUsedRamBytes,
            pod.ramBytes,
          );
        } else {
          unconfiguredRamRunners++;
        }
        egressBytesPerSecond = addKnown(
          egressBytesPerSecond,
          pod.egressBytesPerSecond,
        );
      }
    }
  }

  const unreportingPools = pools.length - observedPools;
  // Resilient partial-fleet totals: sum across reporting pools instead of blanking
  // the whole fleet when one pool is unreadable. Return null only when zero pools report.
  const hasObserved = pools.length === 0 || observedPools > 0;
  const hasReadableQueue = pools.length === 0 || reportingQueuePools > 0;
  registrationKnown = hasObserved && registrationKnown;

  let connectedAgents = 0;
  let busyAgents = 0;
  let reservedAgents = 0;
  let idleAgents = 0;
  let pausedAgents = 0;
  let reliablyActive = hasReadableQueue;
  let reliablyPaused = hasReadableQueue;
  for (const agent of queueAgents.values()) {
    if (agent.connection !== "connected") continue;
    connectedAgents++;
    if (agent.supervisor === "reserved") reservedAgents++;
    if (agent.activity === "unknown") reliablyActive = false;
    else if (agent.activity === "busy") busyAgents++;
    else if (agent.activity === "idle") idleAgents++;
    if (agent.paused === null) reliablyPaused = false;
    else if (agent.paused) pausedAgents++;
  }

  if (target !== null && targetLimit !== null)
    target = Math.min(target, targetLimit);
  // Several visible targets can share the same slots. Resolving that overlap
  // for a pool-scoped viewer would depend on runner counts outside their grant.
  if (access.pools !== "*" && positiveTargets > 1) target = null;

  const finalCpuCores = hasObserved ? cpuCores : null;
  const finalCpuLimitCores = hasObserved ? cpuLimitCores : null;
  const finalRamBytes = hasObserved ? ramBytes : null;
  const finalRamLimitBytes = hasObserved ? ramLimitBytes : null;
  const finalConfiguredCpuCores =
    hasObserved && configuredCpuRunners > 0 ? configuredCpuCores : null;
  const finalConfiguredUsedCpuCores =
    hasObserved && configuredCpuRunners > 0 ? configuredUsedCpuCores : null;
  const finalConfiguredRamBytes =
    hasObserved && configuredRamRunners > 0 ? configuredRamBytes : null;
  const finalConfiguredUsedRamBytes =
    hasObserved && configuredRamRunners > 0 ? configuredUsedRamBytes : null;

  let totalJobsRun = 0;
  let totalJobsPassed = 0;
  let totalJobsFailed = 0;
  let totalJobsCanceled = 0;
  const periodJobsKnown = periodJobs !== undefined && periodJobs !== null;
  if (periodJobsKnown) {
    for (const pool of pools) {
      const counts = periodJobs.get(pool.id);
      if (counts) {
        totalJobsRun += counts.jobsRun;
        totalJobsPassed += counts.passed;
        totalJobsFailed += counts.failed;
        totalJobsCanceled += counts.canceled ?? 0;
      }
    }
  }

  return {
    access,
    period,
    totals: {
      desiredRunners: target,
      inFlightRunners,
      observedRunners: hasObserved ? observedRunners : null,
      activeRunners: hasObserved ? activeRunners : null,
      observedPools,
      unreportingPools,
      totalPools: pools.length,
      readyPods: hasObserved ? readyPods : null,
      connectedAgents: hasReadableQueue ? connectedAgents : null,
      busyAgents: reliablyActive ? busyAgents : null,
      idleAgents: reliablyActive ? idleAgents : null,
      pausedAgents: reliablyPaused ? pausedAgents : null,
      startingRunners: hasObserved ? startingRunners : null,
      drainingRunners: hasObserved ? drainingRunners : null,
      unregisteredPods: registrationKnown ? unregisteredPods : null,
      totalRestarts: hasObserved ? totalRestarts : null,
      jobsRunningNow: reliablyActive ? busyAgents - reservedAgents : null,
      jobsRun: periodJobsKnown ? totalJobsRun : null,
      jobsPassed: periodJobsKnown ? totalJobsPassed : null,
      jobsFailed: periodJobsKnown ? totalJobsFailed : null,
      jobsCanceled: periodJobsKnown ? totalJobsCanceled : null,
      cpuCores: finalCpuCores,
      cpuLimitCores: finalCpuLimitCores,
      cpuUtilizationRatio:
        finalCpuCores !== null &&
        finalCpuLimitCores !== null &&
        finalCpuLimitCores > 0
          ? finalCpuCores / finalCpuLimitCores
          : null,
      configuredUsedCpuCores: finalConfiguredUsedCpuCores,
      configuredCpuCores: finalConfiguredCpuCores,
      configuredCpuUtilizationRatio:
        finalConfiguredUsedCpuCores !== null &&
        finalConfiguredCpuCores !== null &&
        finalConfiguredCpuCores > 0
          ? finalConfiguredUsedCpuCores / finalConfiguredCpuCores
          : null,
      configuredCpuRunners,
      unconfiguredCpuRunners,
      ramBytes: finalRamBytes,
      ramLimitBytes: finalRamLimitBytes,
      ramUtilizationRatio:
        finalRamBytes !== null &&
        finalRamLimitBytes !== null &&
        finalRamLimitBytes > 0
          ? finalRamBytes / finalRamLimitBytes
          : null,
      configuredUsedRamBytes: finalConfiguredUsedRamBytes,
      configuredRamBytes: finalConfiguredRamBytes,
      configuredRamUtilizationRatio:
        finalConfiguredUsedRamBytes !== null &&
        finalConfiguredRamBytes !== null &&
        finalConfiguredRamBytes > 0
          ? finalConfiguredUsedRamBytes / finalConfiguredRamBytes
          : null,
      configuredRamRunners,
      unconfiguredRamRunners,
      egressBytesPerSecond: hasObserved ? egressBytesPerSecond : null,
    },
    pools: pools.map((pool) =>
      projectPool(pool, podCeiling, reported, period, periodJobs),
    ),
  };
}

type RawFleetResponse = ReturnType<typeof makeFleet>;
type RawFleetTotals = RawFleetResponse["totals"];
type RawProjectedPool = RawFleetResponse["pools"][number];

type OptionalKeys<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

export type FleetTotalsPayload = OptionalKeys<
  RawFleetTotals,
  | "activeRunners"
  | "unreportingPools"
  | "jobsRunningNow"
  | "jobsRun"
  | "jobsPassed"
  | "jobsFailed"
  | "jobsCanceled"
  | "configuredUsedCpuCores"
  | "configuredCpuCores"
  | "configuredCpuUtilizationRatio"
  | "configuredCpuRunners"
  | "unconfiguredCpuRunners"
  | "configuredUsedRamBytes"
  | "configuredRamBytes"
  | "configuredRamUtilizationRatio"
  | "configuredRamRunners"
  | "unconfiguredRamRunners"
>;

export type ProjectedPoolPayload = OptionalKeys<
  RawProjectedPool,
  "counts" | "jobs" | "limitingPolicy" | "occupiedRunners" | "maxRunnersPerPod"
>;

export type FleetResponse = {
  access: RawFleetResponse["access"];
  limits?: FleetLimits;
  period?: FleetPeriod;
  totals: FleetTotalsPayload;
  pools: ProjectedPoolPayload[];
  archivedPools?: readonly string[];
  poolArchiveEnabled?: boolean;
  runnerActions?: RunnerActionGates;
};

export function parseFleetPeriod(value: string | null): FleetPeriod | null {
  if (value === null || value === "") return "24h";
  return Object.hasOwn(fleetPeriodMs, value) ? (value as FleetPeriod) : null;
}

export function createFleetRoutes({
  authorize,
  readPools,
  readTargetLimit,
  readFleetSnapshot,
  readPodCeiling,
  readJobCounts,
  reported,
  archived,
  poolArchiveEnabled,
  runnerActions,
  log,
}: FleetRoutesOptions) {
  return async (request: Request): Promise<Response> => {
    const startedAt = performance.now();
    const url = new URL(request.url);
    const { pathname } = url;
    const detail = /^\/v1\/pools\/([^/]+)$/.exec(pathname);
    if (pathname !== "/v1/fleet" && pathname !== "/v1/pools" && !detail) {
      return reply({ error: "not-found" }, 404);
    }
    if (request.method !== "GET")
      return reply({ error: "method-not-allowed" }, 405);
    const period = parseFleetPeriod(url.searchParams.get("period"));
    if (!period) return reply({ error: "invalid-period" }, 400);

    let stage = "authorize";
    let authMs = 0;
    let storeMs: number | undefined;
    let observeMs: number | undefined;
    const timingHeader = (readMs?: number) => {
      const parts = [`auth;dur=${formatTiming(authMs)}`];
      if (storeMs !== undefined)
        parts.push(`store;dur=${formatTiming(storeMs)}`);
      if (observeMs !== undefined)
        parts.push(`observe;dur=${formatTiming(observeMs)}`);
      else if (readMs !== undefined)
        parts.push(`read;dur=${formatTiming(readMs)}`);
      parts.push(`total;dur=${formatTiming(performance.now() - startedAt)}`);
      return parts.join(", ");
    };
    try {
      const authStart = performance.now();
      const authorized = await authorize(request);
      authMs = performance.now() - authStart;
      if (!authorized)
        return reply({ error: "authentication-required" }, 401, {
          "Server-Timing": timingHeader(),
        });
      const access = {
        githubUserId: authorized.githubUserId,
        pools: authorized.pools,
      };
      const scope: PoolScope =
        access.pools === "*" ? { allPools: true } : { poolIds: access.pools };
      const id = detail ? parsePoolId(detail[1]!) : null;
      if (detail && (!id || !allowed(scope, id)))
        return reply({ error: "not-found" }, 404, {
          "Server-Timing": timingHeader(),
        });
      const query = id ? { poolIds: [id] } : scope;
      const track = <T>(name: string, task: Promise<T>): Promise<T> =>
        task.catch((error) => {
          stage = name;
          throw error;
        });
      stage = "read";
      const readStart = performance.now();
      const includeTargetLimit =
        pathname === "/v1/fleet" && access.pools === "*";
      const includeArchived =
        pathname === "/v1/fleet" &&
        (archived !== undefined || readFleetSnapshot !== undefined);
      const emptyQuery = "poolIds" in query && query.poolIds.length === 0;

      let snapshots: readonly PoolSnapshot[];
      let limits: FleetLimits | undefined;
      let targetLimit: number | null;
      let archivedPools: readonly string[] | undefined;
      let podCeiling: PodResourceCeiling;
      let periodJobs: ReadonlyMap<string, PoolPeriodJobs> | null | undefined;

      if (readFleetSnapshot && !emptyQuery) {
        const [snapshot, ceiling] = await Promise.all([
          track(
            "read-pools",
            readFleetSnapshot(
              query,
              { includeTargetLimit, includeArchived },
              period,
            ),
          ),
          readPodCeiling
            ? track("read-pod-ceiling", readPodCeiling())
            : defaultPodResourceCeiling,
        ]);
        snapshots = snapshot.pools;
        if (snapshot.limits) {
          const { account, ...packing } = snapshot.limits;
          limits =
            includeTargetLimit &&
            authorized.canViewFleetPolicy &&
            account !== undefined
              ? { ...packing, account }
              : packing;
        }
        targetLimit = includeTargetLimit ? snapshot.targetLimit : null;
        archivedPools = includeArchived ? snapshot.archivedPools : undefined;
        podCeiling = ceiling;
        periodJobs =
          snapshot.periodJobs !== undefined
            ? snapshot.periodJobs
            : readJobCounts
              ? await readJobCounts(query, period).catch(() => null)
              : undefined;
        storeMs = snapshot.timings?.storeMs;
        observeMs = snapshot.timings?.observeMs;
      } else {
        [snapshots, targetLimit, podCeiling, archivedPools, periodJobs] =
          await Promise.all([
            emptyQuery ? [] : track("read-pools", readPools(query)),
            includeTargetLimit
              ? track("read-target-limit", readTargetLimit())
              : null,
            readPodCeiling
              ? track("read-pod-ceiling", readPodCeiling())
              : defaultPodResourceCeiling,
            pathname === "/v1/fleet" && archived
              ? track("read-archived", archived(access.pools))
              : undefined,
            readJobCounts
              ? emptyQuery
                ? new Map<string, PoolPeriodJobs>()
                : readJobCounts(query, period).catch(() => null)
              : undefined,
          ]);
      }
      const readMs = performance.now() - readStart;
      stage = "project";
      const pools = snapshots.filter((pool) => allowed(query, pool.id));
      const headers = { "Server-Timing": timingHeader(readMs) };

      if (id) {
        const pool = pools.find((pool) => pool.id === id);
        return pool
          ? reply(
              {
                pool: projectPool(
                  pool,
                  podCeiling,
                  reported,
                  period,
                  periodJobs,
                ),
              },
              200,
              headers,
            )
          : reply({ error: "not-found" }, 404, headers);
      }
      if (pathname === "/v1/fleet") {
        return reply(
          {
            ...makeFleet(
              access,
              pools,
              targetLimit,
              podCeiling,
              reported,
              period,
              periodJobs,
            ),
            limits,
            archivedPools,
            poolArchiveEnabled,
            runnerActions,
          },
          200,
          headers,
        );
      }
      return reply(
        {
          pools: pools.map((pool) =>
            projectPool(pool, podCeiling, reported, period, periodJobs),
          ),
        },
        200,
        headers,
      );
    } catch (error) {
      const { reason, retryAfterSeconds } = classifyFleetError(error);
      log?.("fleet-unavailable", {
        level: "warn",
        path: detail ? "/v1/pools/:id" : pathname,
        stage,
        reason,
        error: error instanceof Error ? error.name : "unknown",
      });
      return reply({ error: "fleet-unavailable", reason }, 503, {
        "Retry-After": String(retryAfterSeconds),
        "Server-Timing": timingHeader(),
      });
    }
  };
}

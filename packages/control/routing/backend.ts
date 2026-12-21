import { guard, leaseGuard, type BatchRunner } from "../store/batch.ts";
import { runnerRegionSql, type LeaseIdentity } from "../store/contracts.ts";
import type {
  BuildkiteAgentJobs,
  BuildkiteAgentStatus,
  BuildkitePoolQueue,
  BuildkiteReadClient,
  BuildkiteRegistration,
  BuildkiteWriteClient,
  ListAgentsOptions,
  PauseRequest,
} from "../../providers/buildkite.ts";
import { ProviderError } from "../../providers/http.ts";

// Keep the existing dependency shapes. Observation and analytics never need write access.
export type RoutingReads = Pick<
  BuildkiteReadClient,
  "listAgents" | "getAgentStatus"
> &
  Partial<Pick<BuildkiteReadClient, "getAgentStatuses">>;
export type RoutingLookup = Pick<BuildkiteReadClient, "getAgent">;
export type RoutingDemand = Partial<
  Pick<BuildkiteReadClient, "getQueueDemand">
>;
export type RoutingJobReads = Pick<BuildkiteReadClient, "getAgentJobs">;
export type RoutingWrites = Pick<
  BuildkiteWriteClient,
  "pauseAgent" | "resumeAgent"
> &
  Partial<Pick<BuildkiteWriteClient, "cancelJob">>;
type Source<T> = { buildkite: T };
type Writer = { buildkiteWrite: RoutingWrites };

export type Registration = BuildkiteRegistration & {
  supervisor?: "checked-in" | "reserved" | "running";
};
export type RegistrationStatus = BuildkiteAgentStatus;
export type RegistrationJobs = BuildkiteAgentJobs;
export type RegistrationListOptions = ListAgentsOptions & {
  /** Fleet only. A failed queue read still rejects the combined roster. */
  onIncompleteRoster?: (agents: Registration[]) => void;
};
type RegistrationRef = Pick<Registration, "id" | "graphqlId">;
type StaleState = "disconnected" | "lost" | "stopped" | "unknown";

export interface RoutingBackend {
  listRegistrations(
    source: Source<RoutingReads>,
    queueId: string,
    options?: RegistrationListOptions,
  ): Promise<Registration[]>;
  /** Only for confirmed removal of a failed queue successor, never readiness. */
  listFailedQueueApp?(
    source: Source<RoutingReads>,
    queueId: string,
    appId: string,
  ): Promise<Registration[]>;
  readRegistration(
    source: Source<RoutingLookup>,
    id: string,
  ): Promise<Registration>;
  status(
    source: Source<RoutingReads>,
    registration: Registration,
  ): Promise<RegistrationStatus>;
  batchStatus(
    source: Source<RoutingReads>,
  ):
    | ((
        registrations: Registration[],
      ) => Promise<(RegistrationStatus | null)[]>)
    | undefined;
  registrationJobs(
    source: Source<RoutingJobReads>,
    registration: RegistrationRef,
    signal: AbortSignal,
  ): Promise<RegistrationJobs>;
  isReady(
    registration: Registration,
    appId: string | null,
    queueKey: string,
    release: string,
  ): boolean;
  matchesPod(registration: Registration, appId: string, podId: string): boolean;
  demand(
    source: Source<RoutingDemand>,
    pool: BuildkitePoolQueue,
    timeoutMs: number,
  ): Promise<{ at: number; jobs: number }> | undefined;
  holdIntake(writer: Writer, id: string, request: PauseRequest): Promise<void>;
  releaseIntake(
    writer: Writer,
    id: string,
    expectedNote?: string,
  ): Promise<void>;
  bootstrapEnvironment(
    agentToken: string,
    queueKey: string,
    name: string,
  ): Record<string, string>;
  readAbsentRegistrationState(
    source: Source<RoutingLookup>,
    id: string,
  ): Promise<StaleState>;
}

/** A connected registration proves readiness for an ordinary runner on its expected release. */
export function matchesRunnerRegistration(
  registration: Registration,
  appId: string | null,
  queueKey: string,
  release: string,
): boolean {
  return (
    appId !== null &&
    registration.bunnyAppId === appId &&
    registration.queue === queueKey &&
    registration.runnerRelease === release &&
    registration.connectionState === "connected"
  );
}

export class BuildkiteBackend implements RoutingBackend {
  listRegistrations(
    { buildkite }: Source<RoutingReads>,
    queueId: string,
    ...options: [RegistrationListOptions?]
  ) {
    return buildkite.listAgents(queueId, ...options);
  }

  readRegistration({ buildkite }: Source<RoutingLookup>, id: string) {
    return buildkite.getAgent(id);
  }

  status({ buildkite }: Source<RoutingReads>, registration: Registration) {
    return buildkite.getAgentStatus(registration);
  }

  batchStatus({ buildkite }: Source<RoutingReads>) {
    return buildkite.getAgentStatuses?.bind(buildkite);
  }

  registrationJobs(
    { buildkite }: Source<RoutingJobReads>,
    registration: RegistrationRef,
    signal: AbortSignal,
  ) {
    return buildkite.getAgentJobs(registration, signal);
  }

  readonly isReady = matchesRunnerRegistration;

  matchesPod(registration: Registration, appId: string, podId: string) {
    return (
      registration.bunnyAppId === appId && registration.bunnyPodId === podId
    );
  }

  demand(
    { buildkite }: Source<RoutingDemand>,
    pool: BuildkitePoolQueue,
    timeoutMs: number,
  ) {
    // The client validates the queue and returns waiting + running jobs.
    return buildkite.getQueueDemand?.(pool, AbortSignal.timeout(timeoutMs));
  }

  holdIntake({ buildkiteWrite }: Writer, id: string, request: PauseRequest) {
    return buildkiteWrite.pauseAgent(id, request);
  }

  releaseIntake({ buildkiteWrite }: Writer, id: string) {
    return buildkiteWrite.resumeAgent(id);
  }

  bootstrapEnvironment(
    agentToken: string,
    queueKey: string,
    name: string,
  ): Record<string, string> {
    return {
      RUNNER_MODE: "buildkite",
      BUILDKITE_AGENT_TOKEN: agentToken,
      BUILDKITE_AGENT_QUEUE: queueKey,
      BUILDKITE_AGENT_NAME: name,
    };
  }

  async readAbsentRegistrationState(
    source: Source<RoutingLookup>,
    id: string,
  ): Promise<StaleState> {
    // Buildkite removes stale registrations itself. Absence from a queue listing
    // isn't proof of removal, so verify the agent directly before retiring it.
    try {
      const { connectionState } = await this.readRegistration(source, id);
      return connectionState === "disconnected" ||
        connectionState === "lost" ||
        connectionState === "stopped"
        ? connectionState
        : "unknown";
    } catch (error) {
      return error instanceof ProviderError && error.kind === "not-found"
        ? "stopped"
        : "unknown";
    }
  }
}

type RoutePool = {
  poolId: string;
  routingBackend?: string;
  queueKey?: string | null;
};
type RoutedApp = { appId: string | null; previousQueue?: BuildkitePoolQueue };
type Control = {
  store: BatchRunner;
  lease?: LeaseIdentity;
  fleet?: boolean;
  runners?: readonly RoutedApp[];
};
const supervisorPrefix = "supervisor-";
export const supervisorId = (runnerId: string) => supervisorPrefix + runnerId;
export const isSupervisor = (id: string) => id.startsWith(supervisorPrefix);
type Supervisor = Registration & {
  supervisorStatus: RegistrationStatus;
  checkedIn: boolean;
};

/**
 * The app, credential and claim are the registration, readiness and activity
 * evidence for a supervisor. During rollout only old apps still use Buildkite
 * registration reads and writes. A short-lived acquire agent is never a second
 * runner, nor an independent source of capacity.
 */
class SupervisedBackend extends BuildkiteBackend {
  constructor(
    private pool: RoutePool,
    private control: Control,
  ) {
    super();
  }

  private async snapshot() {
    // Route through the primary. A lagging observation cannot prove that
    // a claim did not win the race to commit immediately before a drain.
    const [, rows] = await this.control.store.runBatch([
      guard(
        "supervisor-pool",
        "EXISTS (SELECT 1 FROM pools WHERE pool_id = $pool AND archived_at IS NULL)",
        { $pool: this.pool.poolId },
      ),
      {
        sql: `SELECT r.runner_id, r.planned_name, r.app_id, r.release_version, coalesce(${runnerRegionSql("r")}, p.region) AS region, r.supervised,
              r.supervisor_seen_at, r.supervisor_pause_note, r.supervisor_paused_at, r.supervisor_pause_minutes,
              r.supervisor_paused_at + r.supervisor_pause_minutes * 60000 > {{now}} AS paused,
              rc.expires_at <= {{now}} AS expired, rc.revoked_at, c.claim_id,
              (c.jit_runner_name IS NULL AND c.wrapper_started_at IS NOT NULL) OR EXISTS (
                SELECT 1 FROM github_jobs WHERE job_id = c.actual_github_id AND status = 'in_progress') AS running,
              (SELECT max(finished_at) FROM runner_claims WHERE runner_id = r.runner_id) AS last_finish
            FROM runners r JOIN pools p USING (pool_id)
            LEFT JOIN runner_credentials rc USING (runner_id)
            LEFT JOIN runner_claims c ON c.runner_id = r.runner_id AND c.finished_at IS NULL
            WHERE r.pool_id = $pool AND r.deleted_at IS NULL AND r.app_id IS NOT NULL AND r.app_missing = 0`,
        args: { $pool: this.pool.poolId },
      },
    ]);
    const legacy = new Set<string>();
    const registrations: Supervisor[] = [];
    for (const row of rows!) {
      if (!row.supervised) {
        legacy.add(String(row.app_id));
        continue;
      }
      const id = supervisorId(String(row.runner_id));
      const jobId = row.claim_id ? String(row.claim_id) : null;
      // An expired bootstrap can still be retired safely. It cannot verify a create.
      const checkedIn =
        row.supervisor_seen_at !== null &&
        row.expired === 0 &&
        row.revoked_at === null;
      // The engine needs retirement evidence for stale apps. Fleet only lists active supervisors.
      if (this.control.fleet && !checkedIn) continue;
      const connectionState =
        checkedIn || row.expired ? "connected" : "never_connected";
      registrations.push({
        id,
        graphqlId: id,
        name: String(row.planned_name),
        queue: this.pool.queueKey ?? this.pool.poolId,
        bunnyAppId: String(row.app_id),
        bunnyPodId: null,
        bunnyRegion: String(row.region),
        runnerRelease: String(row.release_version),
        connectionState,
        jobId,
        checkedIn,
        // An active reservation occupies the runner before a job actually starts.
        ...(this.control.fleet
          ? {
              supervisor: !jobId
                ? "checked-in"
                : row.running
                  ? "running"
                  : "reserved",
            }
          : {}),
        lastJobFinishedAt:
          row.last_finish === null
            ? null
            : new Date(Number(row.last_finish)).toISOString(),
        supervisorStatus: {
          connectionState,
          activity: jobId ? { kind: "busy", jobId } : { kind: "idle" },
          paused: Boolean(row.paused),
          pausedNote: row.paused ? String(row.supervisor_pause_note) : null,
          pausedAt: row.paused
            ? new Date(Number(row.supervisor_paused_at)).toISOString()
            : null,
          pausedTimeoutInMinutes: row.paused
            ? Number(row.supervisor_pause_minutes)
            : null,
        },
      });
    }
    return { registrations, legacy };
  }

  override async listRegistrations(
    source: Source<RoutingReads>,
    queueId: string,
    options?: RegistrationListOptions,
  ) {
    const { registrations, legacy } = await this.snapshot();
    if (this.pool.routingBackend === "github" || !legacy.size)
      return registrations;
    const legacyAgents = (agents: Registration[]) =>
      agents.filter(
        (agent) => agent.bunnyAppId && legacy.has(agent.bunnyAppId),
      );
    const notify = options?.onBackgroundComplete;
    const agents = await super.listRegistrations(
      source,
      queueId,
      notify
        ? {
            ...options,
            onBackgroundComplete: (all) => notify(legacyAgents(all)),
          }
        : options,
    );
    return [...registrations, ...legacyAgents(agents)];
  }

  override async readRegistration(source: Source<RoutingLookup>, id: string) {
    if (!isSupervisor(id)) return super.readRegistration(source, id);
    const registration = (await this.snapshot()).registrations.find(
      (r) => r.id === id,
    );
    if (!registration) throw new ProviderError("not-found");
    return registration;
  }

  override readonly isReady = (
    r: Registration,
    app: string | null,
    queue: string,
    release: string,
  ) =>
    (!isSupervisor(r.id) || (r as Supervisor).checkedIn) &&
    matchesRunnerRegistration(r, app, queue, release);

  override batchStatus() {
    return undefined;
  }

  override async status(
    source: Source<RoutingReads>,
    registration: Registration,
  ) {
    if (!isSupervisor(registration.id))
      return super.status(source, registration);
    return (registration as Supervisor).supervisorStatus;
  }

  override bootstrapEnvironment(
    _token: string,
    queue: string,
    name: string,
  ): Record<string, string> {
    return {
      RUNNER_MODE: "supervised",
      BUILDKITE_AGENT_NAME: name,
      ...(this.pool.routingBackend === "shared"
        ? { BUILDKITE_AGENT_QUEUE: queue }
        : {}),
    };
  }

  private async pause(
    id: string,
    request?: PauseRequest,
    expectedNote?: string,
  ) {
    if (!this.control.lease) throw new Error("Missing lease");
    await this.control.store.runBatch([
      leaseGuard(this.control.lease),
      {
        sql: `UPDATE runners SET supervisor_paused_at = CASE WHEN $note IS NOT NULL THEN {{now}} END,
            supervisor_pause_note = $note, supervisor_pause_minutes = $minutes
            WHERE runner_id = $runner AND pool_id = $pool AND supervised = 1 AND deleted_at IS NULL
            AND ($expected IS NULL OR supervisor_pause_note = $expected)`,
        args: {
          $runner: id.slice(supervisorPrefix.length),
          $pool: this.pool.poolId,
          $note: request?.note ?? null,
          $expected: expectedNote ?? null,
          $minutes: request ? (request.timeoutInMinutes ?? 5) : null,
        },
      },
    ]);
  }

  override holdIntake(writer: Writer, id: string, request: PauseRequest) {
    return isSupervisor(id)
      ? this.pause(id, request)
      : super.holdIntake(writer, id, request);
  }

  override releaseIntake(writer: Writer, id: string, expectedNote?: string) {
    return isSupervisor(id)
      ? this.pause(id, undefined, expectedNote)
      : super.releaseIntake(writer, id);
  }
}

/** A queue move keeps each app on its original route until the app is retired.
 * Never infer absence from a partial list or pick a winner for conflicting identities. */
class MovingBuildkiteBackend extends BuildkiteBackend {
  constructor(
    private destination: string,
    private previous: BuildkitePoolQueue,
    private runners: readonly RoutedApp[],
    private includeExternal: boolean,
  ) {
    super();
  }

  override listRegistrations(
    source: Source<RoutingReads>,
    queueId: string,
    options?: RegistrationListOptions,
  ) {
    return this.roster(source, queueId, options);
  }

  listFailedQueueApp(
    source: Source<RoutingReads>,
    queueId: string,
    appId: string,
  ) {
    return this.roster(source, queueId, undefined, appId);
  }

  private async roster(
    source: Source<RoutingReads>,
    queueId: string,
    options?: RegistrationListOptions,
    cleanupApp?: string,
  ) {
    const expected = new Map<string, string>();
    for (const { appId, previousQueue } of this.runners) {
      if (!appId) continue;
      if (
        expected.has(appId) ||
        (previousQueue &&
          (previousQueue.clusterId !== this.previous.clusterId ||
            previousQueue.queueId !== this.previous.queueId ||
            previousQueue.queueKey !== this.previous.queueKey))
      )
        throw new ProviderError("invalid-response");
      expected.set(appId, previousQueue?.queueKey ?? this.destination);
    }
    if (cleanupApp && expected.get(cleanupApp) !== this.destination)
      throw new ProviderError("invalid-response");
    // Only pass the abort signal. Interactive pagination can return a partial roster.
    const partial =
      !cleanupApp && this.includeExternal && options?.onIncompleteRoster;
    const failures: unknown[] = [];
    const read = async (id: string) => {
      try {
        return await super.listRegistrations(
          source,
          id,
          options?.signal ? { signal: options.signal } : undefined,
        );
      } catch (error) {
        if (!partial) throw error;
        failures.push(error);
        return [];
      }
    };
    const [current, previous] = await Promise.all([
      read(queueId),
      read(this.previous.queueId),
    ]);
    const seen = new Set<string>();
    const listed: Registration[] = [];
    for (const [agents, key] of [
      [current, this.destination],
      [previous, this.previous.queueKey],
    ] as const) {
      const matchedOtherQueue = listed.length > 0;
      for (const agent of agents) {
        if (seen.has(agent.id)) throw new ProviderError("invalid-response");
        seen.add(agent.id);
        if (!agent.bunnyAppId || !expected.has(agent.bunnyAppId)) {
          // External agents can accept direct jobs, but never count towards
          // managed capacity or participate in retirement.
          if (!cleanupApp && this.includeExternal && agent.queue === key)
            listed.push(agent);
          continue;
        }
        if (cleanupApp && agent.bunnyAppId !== cleanupApp) continue;
        // A failed app can be on either verified queue, but evidence from
        // both is ambiguous. Ordinary observations still require its planned route.
        if (
          agent.queue !== key ||
          (cleanupApp
            ? matchedOtherQueue
            : expected.get(agent.bunnyAppId) !== key)
        )
          throw new ProviderError("invalid-response");
        listed.push(agent);
      }
    }
    if (failures.length) {
      if (partial && failures.length === 1) partial(listed);
      // A faster outage on one queue must not mask a permission issue on the other.
      throw (
        failures.find(
          (error) =>
            error instanceof ProviderError &&
            (error.kind === "unauthorized" || error.kind === "forbidden"),
        ) ?? failures[0]
      );
    }
    return listed;
  }
}

const buildkite = new BuildkiteBackend();
export function routingBackendFor(
  pool: RoutePool,
  control?: Control,
): RoutingBackend {
  if (
    control &&
    (pool.routingBackend === "github" || pool.routingBackend === "shared")
  )
    return new SupervisedBackend(pool, control);
  const runners = control?.runners;
  const previous = runners?.find((r) => r.previousQueue)?.previousQueue;
  return runners && previous && pool.queueKey
    ? new MovingBuildkiteBackend(
        pool.queueKey,
        previous,
        runners,
        control?.fleet === true,
      )
    : buildkite;
}

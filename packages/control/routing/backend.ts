import type {
  BuildkiteAgentJobs, BuildkiteAgentStatus, BuildkitePoolQueue, BuildkiteReadClient,
  BuildkiteRegistration, BuildkiteWriteClient, ListAgentsOptions, PauseRequest,
} from "../../providers/buildkite.ts";
import { ProviderError } from "../../providers/http.ts";

// Keep the existing dependency shapes. Observation and analytics never need write access.
export type RoutingReads = Pick<BuildkiteReadClient, "listAgents" | "getAgentStatus"> &
  Partial<Pick<BuildkiteReadClient, "getAgentStatuses">>;
export type RoutingLookup = Pick<BuildkiteReadClient, "getAgent">;
export type RoutingDemand = Partial<Pick<BuildkiteReadClient, "getQueueDemand">>;
export type RoutingJobReads = Pick<BuildkiteReadClient, "getAgentJobs">;
export type RoutingWrites = Pick<BuildkiteWriteClient, "pauseAgent" | "resumeAgent">;
type Source<T> = { buildkite: T };
type Writer = { buildkiteWrite: RoutingWrites };

export type Registration = BuildkiteRegistration;
export type RegistrationStatus = BuildkiteAgentStatus;
export type RegistrationJobs = BuildkiteAgentJobs;
export type RegistrationListOptions = ListAgentsOptions;
type RegistrationRef = Pick<Registration, "id" | "graphqlId">;
type StaleState = "disconnected" | "lost" | "stopped" | "unknown";

export interface RoutingBackend {
  listRegistrations(source: Source<RoutingReads>, queueId: string, options?: RegistrationListOptions): Promise<Registration[]>;
  readRegistration(source: Source<RoutingLookup>, id: string): Promise<Registration>;
  status(source: Source<RoutingReads>, registration: Registration): Promise<RegistrationStatus>;
  batchStatus(source: Source<RoutingReads>): ((registrations: Registration[]) => Promise<(RegistrationStatus | null)[]>) | undefined;
  registrationJobs(source: Source<RoutingJobReads>, registration: RegistrationRef, signal: AbortSignal): Promise<RegistrationJobs>;
  isReady(registration: Registration, appId: string | null, queueKey: string, release: string): boolean;
  matchesPod(registration: Registration, appId: string, podId: string): boolean;
  demand(source: Source<RoutingDemand>, pool: BuildkitePoolQueue, timeoutMs: number): Promise<{ at: number; jobs: number }> | undefined;
  holdIntake(writer: Writer, id: string, request: PauseRequest): Promise<void>;
  releaseIntake(writer: Writer, id: string): Promise<void>;
  bootstrapEnvironment(agentToken: string, queueKey: string, name: string): Record<string, string>;
  readAbsentRegistrationState(source: Source<RoutingLookup>, id: string): Promise<StaleState>;
}

/** A connected registration proves readiness for an ordinary runner on its expected release. */
export function matchesRunnerRegistration(
  registration: Registration, appId: string | null, queueKey: string, release: string,
): boolean {
  return appId !== null && registration.bunnyAppId === appId && registration.queue === queueKey &&
    registration.runnerRelease === release && registration.connectionState === "connected";
}

export class BuildkiteBackend implements RoutingBackend {
  listRegistrations({ buildkite }: Source<RoutingReads>, queueId: string, ...options: [RegistrationListOptions?]) {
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

  registrationJobs({ buildkite }: Source<RoutingJobReads>, registration: RegistrationRef, signal: AbortSignal) {
    return buildkite.getAgentJobs(registration, signal);
  }

  readonly isReady = matchesRunnerRegistration;

  matchesPod(registration: Registration, appId: string, podId: string) {
    return registration.bunnyAppId === appId && registration.bunnyPodId === podId;
  }

  demand({ buildkite }: Source<RoutingDemand>, pool: BuildkitePoolQueue, timeoutMs: number) {
    // The client validates the queue and returns waiting + running jobs.
    return buildkite.getQueueDemand?.(pool, AbortSignal.timeout(timeoutMs));
  }

  holdIntake({ buildkiteWrite }: Writer, id: string, request: PauseRequest) {
    return buildkiteWrite.pauseAgent(id, request);
  }

  releaseIntake({ buildkiteWrite }: Writer, id: string) {
    return buildkiteWrite.resumeAgent(id);
  }

  bootstrapEnvironment(agentToken: string, queueKey: string, name: string) {
    return {
      BUILDKITE_AGENT_TOKEN: agentToken,
      BUILDKITE_AGENT_QUEUE: queueKey,
      BUILDKITE_AGENT_NAME: name,
    };
  }

  async readAbsentRegistrationState(source: Source<RoutingLookup>, id: string): Promise<StaleState> {
    // Buildkite removes stale registrations itself. Absence from a queue listing
    // isn't proof of removal, so verify the agent directly before retiring it.
    try {
      const { connectionState } = await this.readRegistration(source, id);
      return connectionState === "disconnected" || connectionState === "lost" || connectionState === "stopped"
        ? connectionState : "unknown";
    } catch (error) {
      return error instanceof ProviderError && error.kind === "not-found" ? "stopped" : "unknown";
    }
  }
}

const buildkite = new BuildkiteBackend();

/**
 * The pool identifies which backend to select once per-pool routing lands (#216).
 * Until then, all pools share one stateless Buildkite backend.
 */
export function routingBackendFor(_pool: { poolId: string }): RoutingBackend {
  return buildkite;
}

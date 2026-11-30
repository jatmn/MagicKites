import type { BuildkiteReadClient } from "../../providers/buildkite.ts";
import { providerErrorKind } from "../../providers/http.ts";
import { analyticsSampleMs, readAnalyticsAgents, recordAnalyticsJobs, startAnalyticsCollection } from "../store/analytics-collection.ts";
import type { BatchRunner } from "../store/batch.ts";
import type { LeaseIdentity } from "../store/contracts.ts";

export interface AnalyticsCollection {
  store: BatchRunner;
  lease(): LeaseIdentity | null;
  buildkite: Pick<BuildkiteReadClient, "getAgentJobs">;
  now(): number;
  log?: (event: string, detail: Record<string, string>) => void;
}

// The 25-job document costs roughly 54 points at Buildkite's default weighting.
const readsPerSlot = 8;

/** Independent of scaling. Scope each provider read to a recently matched managed registration. */
export async function collectAnalyticsJobs({ store, lease, now, buildkite, log }: AnalyticsCollection): Promise<void> {
  const held = lease();
  const at = now();
  if (!held || !await startAnalyticsCollection(store, held, at)) return;
  const agents = await readAnalyticsAgents(store, at);
  const signal = AbortSignal.timeout(4 * 60_000);
  const offset = Math.floor(at / analyticsSampleMs) * readsPerSlot;
  for (let index = 0; index < Math.min(readsPerSlot, agents.length); index++) {
    if (signal.aborted || lease()?.fence !== held.fence) break;
    const agent = agents[(offset + index) % agents.length]!;
    try {
      const readStartedAt = now();
      const result = await buildkite.getAgentJobs(agent, signal);
      await recordAnalyticsJobs(store, held, agent, result, readStartedAt, now());
    } catch (error) {
      const kind = providerErrorKind(error);
      if (kind === "rate-limited") break;
      log?.("analytics-job-read-error", { pool: agent.poolId, runner: agent.runnerId, error: kind });
    }
  }
}

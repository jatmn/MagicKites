import type { BuildkiteReadClient } from "../../providers/buildkite.ts";
import { providerErrorKind } from "../../providers/http.ts";
import { readAnalyticsAgents, recordAnalyticsJobs, startAnalyticsCollection } from "../store/analytics-collection.ts";
import type { BatchRunner } from "../store/batch.ts";
import type { LeaseIdentity } from "../store/contracts.ts";

export interface AnalyticsCollection {
  store: BatchRunner;
  lease(): LeaseIdentity | null;
  buildkite: Pick<BuildkiteReadClient, "getAgentJobs">;
  now(): number;
  log?: (event: string, detail: Record<string, string>) => void;
}

/** Independent of scaling. Scope each provider read to a recently matched managed registration. */
export async function collectAnalyticsJobs({ store, lease, now, buildkite, log }: AnalyticsCollection): Promise<void> {
  const held = lease();
  const at = now();
  if (!held || !await startAnalyticsCollection(store, held, at)) return;
  const agents = await readAnalyticsAgents(store, at);
  const signal = AbortSignal.timeout(4 * 60_000);
  for (let offset = 0; offset < agents.length && !signal.aborted && lease()?.fence === held.fence; offset += 4) {
    await Promise.all(agents.slice(offset, offset + 4).map(async (agent) => {
      try {
        const result = await buildkite.getAgentJobs(agent, signal);
        await recordAnalyticsJobs(store, held, agent, result, now());
      } catch (error) {
        log?.("analytics-job-read-error", { pool: agent.poolId, runner: agent.runnerId, error: providerErrorKind(error) });
      }
    }));
  }
}

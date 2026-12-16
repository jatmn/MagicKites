import { routingBackendFor, type RoutingJobReads } from "../routing/backend.ts";
import { providerErrorKind } from "../../providers/http.ts";
import {
  analyticsSampleMs,
  beginAnalyticsCollection,
  recordAnalyticsJobsBatch,
  type AnalyticsJobRecord,
} from "../store/analytics-collection.ts";
import type { BatchRunner } from "../store/batch.ts";
import type { LeaseIdentity } from "../store/contracts.ts";

export interface AnalyticsCollection {
  store: BatchRunner;
  lease(): LeaseIdentity | null;
  buildkite: RoutingJobReads;
  now(): number;
  log?: (event: string, detail: Record<string, string>) => void;
}

// Eight 25-job pages budgeted at 200 points each stay below the 5,000-point user limit per five minutes.
const readsPerSlot = 8;

/** Independent of scaling. Scope each provider read to a recently matched managed registration. */
export async function collectAnalyticsJobs(
  deps: AnalyticsCollection,
): Promise<void> {
  const { store, lease, now, log } = deps;
  const held = lease();
  const at = now();
  if (!held) return;
  const agents = await beginAnalyticsCollection(store, held, at);
  if (!agents || agents.length === 0) return;
  const signal = AbortSignal.timeout(4 * 60_000);
  const offset = Math.floor(at / analyticsSampleMs) * readsPerSlot;
  const collected: AnalyticsJobRecord[] = [];
  let loopFailed = false;
  try {
    for (
      let index = 0;
      index < Math.min(readsPerSlot, agents.length);
      index++
    ) {
      if (signal.aborted || lease()?.fence !== held.fence) break;
      const agent = agents[(offset + index) % agents.length]!;
      try {
        const readStartedAt = now();
        const result = await routingBackendFor(agent).registrationJobs(
          deps,
          agent,
          signal,
        );
        collected.push({ agent, result, readStartedAt, now: now() });
      } catch (error) {
        const kind = providerErrorKind(error);
        if (kind === "rate-limited") break;
        log?.("analytics-job-read-error", {
          pool: agent.poolId,
          runner: agent.runnerId,
          error: kind,
        });
      }
    }
  } catch (error) {
    loopFailed = true;
    throw error;
  } finally {
    if (collected.length > 0) {
      let leaseHeld = false;
      try {
        leaseHeld = lease()?.fence === held.fence;
      } catch {
        leaseHeld = false;
      }
      if (leaseHeld) {
        if (loopFailed) {
          await recordAnalyticsJobsBatch(store, held, collected).catch(
            (flushError) => {
              log?.("analytics-job-flush-error", {
                error: providerErrorKind(flushError),
              });
            },
          );
        } else {
          await recordAnalyticsJobsBatch(store, held, collected);
        }
      }
    }
  }
}

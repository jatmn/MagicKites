import { routingBackendFor, type RoutingJobReads } from "../routing/backend.ts";
import {
  sharedJobsPerRead,
  type BuildkiteReadClient,
} from "../../providers/buildkite.ts";
import { providerErrorKind } from "../../providers/http.ts";
import {
  analyticsSampleMs,
  beginAnalyticsCollection,
  recordAnalyticsJobsBatch,
  type AnalyticsAgent,
  type AnalyticsJobRecord,
  type SharedClaim,
} from "../store/analytics-collection.ts";
import type { BatchRunner } from "../store/batch.ts";
import type { LeaseIdentity } from "../store/contracts.ts";

export interface AnalyticsCollection {
  store: BatchRunner;
  lease(): LeaseIdentity | null;
  buildkite: RoutingJobReads &
    Partial<Pick<BuildkiteReadClient, "getSharedJobs">>;
  now(): number;
  log?: (event: string, detail: Record<string, string>) => void;
}

// Both direct agent pages and batches of shared jobs fit the 200-point reserve per read.
const readsPerSlot = 8;

type AnalyticsRead = AnalyticsAgent | SharedClaim[];

async function readAnalyticsJobs(
  deps: AnalyticsCollection,
  target: AnalyticsRead,
  signal: AbortSignal,
): Promise<AnalyticsJobRecord[]> {
  const readStartedAt = deps.now();
  if (!Array.isArray(target)) {
    const result = await routingBackendFor(target).registrationJobs(
      deps,
      target,
      signal,
    );
    return [{ agent: target, result, readStartedAt, now: deps.now() }];
  }
  const jobs = await deps.buildkite.getSharedJobs?.(target, signal);
  const now = deps.now();
  return target.flatMap((claim, i) => {
    const job = jobs?.[i];
    if (job?.id !== claim.jobId) return [];
    // A single command never establishes registration or gap coverage.
    return [
      {
        agent: { ...claim, region: job.region },
        readStartedAt,
        now,
        result: { jobs: [job], connectedAt: null, complete: false },
      },
    ];
  });
}

/** Independent of scaling. Only read jobs for matched registrations and dispatched claims. */
export async function collectAnalyticsJobs(
  deps: AnalyticsCollection,
): Promise<void> {
  const { store, lease, now, log } = deps;
  const held = lease();
  const at = now();
  if (!held) return;
  const targets = await beginAnalyticsCollection(
    store,
    held,
    at,
    readsPerSlot * sharedJobsPerRead,
  );
  if (!targets) return;
  const { agents, shared } = targets;
  const reads: AnalyticsRead[] = [...agents];
  if (deps.buildkite.getSharedJobs)
    for (let i = 0; i < shared.length; i += sharedJobsPerRead)
      reads.push(shared.slice(i, i + sharedJobsPerRead));
  if (!reads.length) return;
  const signal = AbortSignal.timeout(4 * 60_000);
  const offset = Math.floor(at / analyticsSampleMs) * readsPerSlot;
  const collected: AnalyticsJobRecord[] = [];
  let loopFailed = false;
  try {
    for (let index = 0; index < Math.min(readsPerSlot, reads.length); index++) {
      if (signal.aborted || lease()?.fence !== held.fence) break;
      const target = reads[(offset + index) % reads.length]!;
      try {
        collected.push(...(await readAnalyticsJobs(deps, target, signal)));
      } catch (error) {
        const kind = providerErrorKind(error);
        if (kind === "rate-limited") break;
        log?.("analytics-job-read-error", {
          ...(Array.isArray(target)
            ? { source: "shared" }
            : { pool: target.poolId, runner: target.runnerId }),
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

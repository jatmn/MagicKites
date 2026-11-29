import type { BatchRunner } from "../store/batch.ts";
import type { LeaseIdentity } from "../store/contracts.ts";
import { loadLoopState } from "../store/loop.ts";
import { lastCostSnapshotAttempt, recordCostSnapshots, type CostSnapshot } from "../store/usage.ts";
import type { BunnyClient } from "../../providers/bunny.ts";

const snapshotIntervalMs = 5 * 60_000;

export interface UsageDependencies {
  store: BatchRunner;
  lease(): LeaseIdentity | null;
  bunny: Pick<BunnyClient, "getSummary">;
  now(): number;
}

/**
 * Every five minutes, record Bunny's monthlyCost for each runner app. A
 * runner keeps being sampled until its app is deleted, so its last sample is
 * at most five minutes older than the deletion. An app whose read fails is
 * skipped until the next round.
 */
export async function collectCostSnapshots(deps: UsageDependencies): Promise<{ apps: number; failed: number } | null> {
  const lease = deps.lease();
  if (!lease) return null;
  const now = deps.now();
  // The interval counts from the last attempt, so a round where every read failed isn't retried every pass.
  const last = await lastCostSnapshotAttempt(deps.store);
  if (last !== null && now - last < snapshotIntervalMs && now >= last) return null;
  const state = await loadLoopState(deps.store);
  const snapshots: CostSnapshot[] = [];
  let failed = 0;
  for (const pool of state.pools) {
    for (const runner of pool.runners) {
      if (!runner.appId) continue;
      try {
        const { monthlyCost } = await deps.bunny.getSummary(runner.appId);
        snapshots.push({ appId: runner.appId, poolId: pool.poolId, observedAt: now, monthlyCost });
      } catch {
        failed++;
      }
    }
  }
  await recordCostSnapshots(deps.store, lease, snapshots, now);
  return { apps: snapshots.length, failed };
}

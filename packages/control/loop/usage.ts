import type { BatchRunner } from "../store/batch.ts";
import type { LeaseIdentity } from "../store/contracts.ts";
import { loadLoopState } from "../store/loop.ts";
import {
  lastCostSnapshotAttempt, readUsagePeriodInputs, recordCostSnapshots, type CostSnapshot, type RateCard,
} from "../store/usage.ts";
import { estimateUsage, type UsageEstimate } from "../budget/usage.ts";
import type { BudgetPeriod } from "../budget/budget.ts";
import { reconcileMissingApp } from "./missing-app.ts";
import { providerErrorKind } from "../../providers/http.ts";
import type { BunnyClient } from "../../providers/bunny.ts";

const snapshotIntervalMs = 5 * 60_000;
const snapshotConcurrency = 6;

/**
 * Estimate one period's runner cost for the given pools from stored metric
 * buckets: hourly buckets for hours the hourly roll-up closed, five-minute
 * buckets after that, measured through the five-minute roll-up.
 */
export async function measurePeriod(
  store: BatchRunner,
  query: { poolIds: "*" | readonly string[]; period: BudgetPeriod; now: number },
): Promise<{
  estimate: UsageEstimate; measured: boolean; lastCollectedAt: number | null; rateCards: RateCard[];
  /** Per pool, runners whose app has never been collected. */
  unmeasured: Map<string, number>;
}> {
  const { period, poolIds } = query;
  const inputs = await readUsagePeriodInputs(store, {
    poolIds, from: period.startMs, end: period.endMs, now: query.now,
  });
  const estimate = estimateUsage({
    buckets: inputs.buckets, pods: inputs.pods, rateCards: inputs.rateCards,
    from: period.startMs, through: inputs.through, periodEnd: period.endMs,
  });
  return {
    estimate, measured: inputs.fiveMinuteMark !== null, lastCollectedAt: inputs.lastCollectedAt,
    rateCards: inputs.rateCards, unmeasured: inputs.unmeasured,
  };
}

export interface UsageDependencies {
  store: BatchRunner;
  lease(): LeaseIdentity | null;
  bunny: Pick<BunnyClient, "getApp" | "getSummary">;
  now(): number;
  log?: (event: string, detail: Record<string, string>) => void;
}

/**
 * Every five minutes, record Bunny's monthlyCost for each runner app. A
 * runner keeps being sampled until its app is deleted, so its last sample is
 * at most five minutes older than the deletion. A failed read is retried
 * next round if the app has not been confirmed missing.
 */
export async function collectCostSnapshots(deps: UsageDependencies): Promise<{ apps: number; failed: number; failedPools: string[] } | null> {
  const lease = deps.lease();
  if (!lease) return null;
  const now = deps.now();
  // The interval counts from the last attempt, so a round where every read failed isn't retried every pass.
  const last = await lastCostSnapshotAttempt(deps.store);
  if (last !== null && now - last < snapshotIntervalMs && now >= last) return null;
  const state = await loadLoopState(deps.store);
  const targets = state.pools.flatMap((pool) =>
    pool.runners.filter((runner) => runner.appId).map((runner) => ({ poolId: pool.poolId, runner })),
  );
  const snapshots: CostSnapshot[] = [];
  let failed = 0;
  const failedPools = new Set<string>();
  for (let offset = 0; offset < targets.length; offset += snapshotConcurrency) {
    await Promise.all(targets.slice(offset, offset + snapshotConcurrency).map(async ({ poolId, runner }) => {
      const appId = runner.appId!;
      try {
        const { monthlyCost } = await deps.bunny.getSummary(appId);
        snapshots.push({ appId, poolId, observedAt: now, monthlyCost });
      } catch (error) {
        const kind = providerErrorKind(error);
        if (kind === "not-found" && await reconcileMissingApp(deps, lease, runner)) return;
        failed++;
        failedPools.add(poolId);
        deps.log?.("cost-snapshot-app-error", { pool: poolId, app: appId, error: kind });
      }
    }));
  }
  await recordCostSnapshots(deps.store, lease, snapshots, now);
  return { apps: snapshots.length, failed, failedPools: [...failedPools] };
}

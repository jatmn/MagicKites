import type { BatchRunner } from "../store/batch.ts";
import type { LeaseIdentity } from "../store/contracts.ts";
import { loadLoopState } from "../store/loop.ts";
import { readWatermark } from "../store/metrics.ts";
import {
  lastCostSnapshotAttempt, readPodUsage, unmeasuredApps, readRateCards, readUsagePods, recordCostSnapshots, type CostSnapshot, type RateCard,
} from "../store/usage.ts";
import { estimateUsage, type UsageEstimate } from "../budget/usage.ts";
import type { BudgetPeriod } from "../budget/budget.ts";
import { reconcileMissingApp } from "./missing-app.ts";
import { providerErrorKind } from "../../providers/http.ts";
import type { BunnyClient } from "../../providers/bunny.ts";

const snapshotIntervalMs = 5 * 60_000;
const hour = 60 * 60_000;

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
  const fiveMinuteMark = await readWatermark(store, "rollup:five-minute");
  const hourlyMark = await readWatermark(store, "rollup:hourly") ?? period.startMs;
  const through = Math.max(period.startMs, Math.min(fiveMinuteMark ?? period.startMs, period.endMs, query.now));
  // Hourly buckets cover whole hours only, so the hour holding `through` always comes from five-minute buckets.
  const split = Math.max(period.startMs, Math.min(hourlyMark, Math.floor(through / hour) * hour));
  const buckets = [
    ...await readPodUsage(store, { tier: "hourly", poolIds, from: period.startMs, to: split }),
    ...await readPodUsage(store, { tier: "five-minute", poolIds, from: split, to: through }),
  ];
  const rateCards = await readRateCards(store);
  const { pods, lastCollectedAt } = await readUsagePods(store, { poolIds, from: period.startMs, to: through });
  const estimate = estimateUsage({ buckets, pods, rateCards, from: period.startMs, through, periodEnd: period.endMs });
  return { estimate, measured: fiveMinuteMark !== null, lastCollectedAt, rateCards, unmeasured: await unmeasuredApps(store, poolIds, query.now) };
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
  const snapshots: CostSnapshot[] = [];
  let failed = 0;
  const failedPools = new Set<string>();
  for (const pool of state.pools) {
    for (const runner of pool.runners) {
      if (!runner.appId) continue;
      try {
        const { monthlyCost } = await deps.bunny.getSummary(runner.appId);
        snapshots.push({ appId: runner.appId, poolId: pool.poolId, observedAt: now, monthlyCost });
      } catch (error) {
        const kind = providerErrorKind(error);
        if (kind === "not-found" && await reconcileMissingApp(deps, lease, runner)) continue;
        failed++;
        failedPools.add(pool.poolId);
        deps.log?.("cost-snapshot-app-error", { pool: pool.poolId, app: runner.appId, error: kind });
      }
    }
  }
  await recordCostSnapshots(deps.store, lease, snapshots, now);
  return { apps: snapshots.length, failed, failedPools: [...failedPools] };
}

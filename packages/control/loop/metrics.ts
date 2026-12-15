import { cpuPercentToCores, rollupMinuteSeries, type MetricScope, type PodMinute } from "../../metrics/rollup.ts";
import { GuardFailedError, type BatchRunner } from "../store/batch.ts";
import type { LeaseIdentity } from "../store/contracts.ts";
import { loadLoopState } from "../store/loop.ts";
import {
  missingAppRevision,
  pruneMetrics,
  readAllPodMinutes,
  readWatermarks,
  recordBuckets,
  startWatermark,
  recordPodMinutes,
  minuteRetentionMs,
  ramBlockBytes,
  tierWidths,
  type BucketRow,
  type BucketTier,
  type PodMinuteRow,
  type PodRecord,
  type StoredMetric,
} from "../store/metrics.ts";
import { reconcileMissingApp } from "./missing-app.ts";
import { providerErrorKind } from "../../providers/http.ts";
import type { BunnyClient } from "../../providers/bunny.ts";

const minute = 60_000;
/** Each pass re-reads this much before the app's last collection, so a revised or late minute replaces the stored one. */
const overlapMs = 10 * minute;
/** After an outage, an app's minutes are read back this far at most. */
const backfillMs = 2 * 60 * minute;
const metrics: StoredMetric[] = ["cpuCores", "ramBytes", "ephemeralStorageBytes", "outboundBytes"];
const maxBucketsPerPass = 48;
const collectConcurrency = 6;
const pruneIntervalMs = 30 * minute;

export interface MetricsDependencies {
  store: BatchRunner;
  lease(): LeaseIdentity | null;
  bunny: Pick<BunnyClient, "getApp" | "getOverview" | "getCharts">;
  now(): number;
  log?: (event: string, detail: Record<string, string>) => void;
}

/**
 * Read each runner app's minute charts since its last successful collection,
 * less an overlap and at most two hours back, and store them per pod. CPU
 * arrives as a percent of the pod's allocation and is stored in cores. The
 * newest minute is partial until it closes, and a pod counts as seen only
 * through its last closed minute.
 */
export async function collectMetrics(deps: MetricsDependencies): Promise<{ apps: number; minutes: number; failed: number; failedPools: string[] }> {
  const lease = deps.lease();
  if (!lease) return { apps: 0, minutes: 0, failed: 0, failedPools: [] };
  const now = deps.now();
  const state = await loadLoopState(deps.store);
  const targets = state.pools.flatMap((pool) =>
    pool.runners.filter((runner) => runner.appId).map((runner) => ({ poolId: pool.poolId, runner })),
  );
  if (!targets.length) return { apps: 0, minutes: 0, failed: 0, failedPools: [] };
  const watermarks = await readWatermarks(deps.store, targets.map(({ runner }) => `collected:${runner.appId!}`));
  let apps = 0;
  let stored = 0;
  let failed = 0;
  const failedPools = new Set<string>();
  for (let offset = 0; offset < targets.length; offset += collectConcurrency) {
    await Promise.all(targets.slice(offset, offset + collectConcurrency).map(async ({ poolId, runner }) => {
      const appId = runner.appId!;
      try {
        const collected = watermarks.get(`collected:${appId}`) ?? null;
        const from = Math.max(now - backfillMs, Math.min(now, collected ?? now) - overlapMs);
        const [overview, charts] = await Promise.all([
          deps.bunny.getOverview(appId),
          deps.bunny.getCharts(appId, { from: new Date(from), to: new Date(now), granularity: "Minute" }),
        ]);
        const allocation = overview.limits.cpuCores;
        const rows: PodMinuteRow[] = [];
        const seen = new Map<string, PodRecord>();
        const add = (metric: StoredMetric, series: typeof charts.ramBytes, convert: (value: number) => number | null) => {
          for (const { pod, region, buckets } of series) {
            for (const { at, value } of buckets) {
              const minuteStart = Math.floor(Date.parse(at) / minute) * minute;
              if (!Number.isFinite(minuteStart) || minuteStart > now) continue;
              rows.push({
                podId: pod, poolId, metric, minuteStart,
                value: value === null ? null : convert(value),
                // A minute that hasn't closed yet is overwritten until it does.
                partial: minuteStart + minute > now,
                fetchedAt: now,
              });
              // Only closed minutes mark a pod as seen: if the app is deleted before an open minute closes, it stays partial
              // and outside the pod's life. A pod with only an open minute is recorded once that minute closes.
              if (minuteStart + minute > now) continue;
              const known = seen.get(pod);
              seen.set(pod, {
                podId: pod, runnerId: runner.runnerId, appId, region,
                firstSeenAt: Math.min(known?.firstSeenAt ?? minuteStart, minuteStart),
                lastSeenAt: Math.max(known?.lastSeenAt ?? minuteStart, minuteStart),
              });
            }
          }
        };
        // Without a usable allocation the CPU percent can't be converted, so it stays missing rather than zero.
        let invalidCpu = false;
        add("cpuCores", charts.cpuPercent, (value) => {
          try {
            return allocation === null ? null : cpuPercentToCores(value, allocation);
          } catch {
            invalidCpu = true;
            return null;
          }
        });
        if (invalidCpu) {
          failedPools.add(poolId);
          deps.log?.("metrics-cpu-conversion-error", { pool: poolId, app: appId });
        }
        add("ramBytes", charts.ramBytes, (value) => value);
        add("ephemeralStorageBytes", charts.ephemeralStorageBytes, (value) => value);
        add("outboundBytes", charts.trafficBytes, (value) => value);
        await recordPodMinutes(deps.store, lease, [...seen.values()], rows, { appId, through: now });
        apps++;
        stored += rows.length;
      } catch (error) {
        const kind = providerErrorKind(error);
        if (kind === "not-found" && await reconcileMissingApp(deps, lease, runner)) return;
        failed++;
        failedPools.add(poolId);
        deps.log?.("metrics-app-error", { pool: poolId, app: appId, error: kind });
      }
    }));
  }
  return { apps, minutes: stored, failed, failedPools: [...failedPools] };
}

/**
 * Roll closed buckets of each coarser tier up from complete minutes, for the
 * fleet, each pool and each pod, then prune expired history. Each tier keeps
 * a watermark, so a restart resumes where it stopped.
 */
export async function rollupTiers(deps: MetricsDependencies): Promise<number> {
  const lease = deps.lease();
  if (!lease) return 0;
  const now = deps.now();
  const tiers = Object.keys(tierWidths) as BucketTier[];
  const [watermarkRows, oldestRows] = await deps.store.runBatch([
    {
      sql: "SELECT name, position FROM metric_watermarks WHERE name IN (SELECT value FROM json_each($names))",
      args: { $names: JSON.stringify([missingAppRevision, "metrics:pruned", ...tiers.map((tier) => `rollup:${tier}`)]) },
    },
    { sql: "SELECT min(minute_start) AS oldest FROM pod_minutes" },
  ]);
  const marks = new Map(watermarkRows!.map((row) => [String(row.name), Number(row.position)]));
  const removalRevision = marks.get(missingAppRevision) ?? 0;
  const oldestVal = oldestRows![0]?.oldest;
  const oldest = oldestVal === null || oldestVal === undefined ? null : Number(oldestVal);
  let written = 0;
  for (const tier of tiers) {
    const width = tierWidths[tier];
    // Leave two minutes for the last minute of a bucket to close.
    const closedUntil = Math.floor((now - 2 * minute) / width) * width;
    const name = `rollup:${tier}`;
    // A tier with no watermark starts at the oldest stored minute.
    let start = marks.get(name) ?? (oldest === null ? closedUntil : Math.floor(oldest / width) * width);
    // A bucket is rolled up only while every minute of it is still kept; an older one is never rewritten.
    start = Math.max(start, Math.ceil((now - minuteRetentionMs) / width) * width);
    // With nothing stored yet, the history is measured up to now: an empty fleet reads as no usage, not unknown.
    if (oldest === null && start >= closedUntil) await startWatermark(deps.store, lease, name, closedUntil);
    // Bound each pass's work; the watermark carries the rest to the next pass.
    for (let done = 0; start < closedUntil && done < maxBucketsPerPass; start += width, done++) {
      const { pods, rows: allStored } = await readAllPodMinutes(deps.store, { poolIds: "*", from: start, to: start + width });
      const byMetric = new Map<StoredMetric, PodMinute[]>();
      const ramBlocksByPod = new Map<string, { count: number; blocks: number }>();
      for (const row of allStored) {
        let list = byMetric.get(row.metric);
        if (!list) {
          list = [];
          byMetric.set(row.metric, list);
        }
        list.push({ ...row, source: "bunny-minute" as const });
        if (row.metric === "ramBytes" && !row.partial && row.value !== null &&
            row.minuteStart >= start && row.minuteStart < start + width) {
          const acc = ramBlocksByPod.get(row.podId) ?? { count: 0, blocks: 0 };
          acc.count++;
          acc.blocks += Math.ceil(row.value / ramBlockBytes);
          ramBlocksByPod.set(row.podId, acc);
        }
      }
      const allowedPoolIds = new Set(pods.map(({ poolId }) => poolId));
      const scopes: Array<{ kind: "fleet" | "pool" | "pod"; id: string; scope: MetricScope }> = [
        { kind: "fleet", id: "*", scope: { kind: "fleet" } },
        ...[...allowedPoolIds].map((id) => ({ kind: "pool" as const, id, scope: { kind: "pool" as const, poolId: id } })),
        ...pods.map(({ podId }) => ({ kind: "pod" as const, id: podId, scope: { kind: "pod" as const, podId } })),
      ];
      const rows: BucketRow[] = [];
      for (const metric of metrics) {
        const samples = byMetric.get(metric) ?? [];
        for (const { kind, id, scope } of scopes) {
          const { points } = rollupMinuteSeries({
            metric, scope, allowedPoolIds,
            pods, samples, from: start, to: start + width, now, bucketMilliseconds: width,
          });
          const point = points.find(({ bucketStart }) => bucketStart === start);
          if (!point || point.expectedMinutes === 0) continue;
          // A pod's memory total is its block-minutes, which add up the same in every tier.
          // Without a measured minute the block-minutes are unknown, not zero.
          const ramInfo = kind === "pod" && metric === "ramBytes" ? ramBlocksByPod.get(id) : undefined;
          const total = kind === "pod" && metric === "ramBytes"
            ? (ramInfo && ramInfo.count > 0 ? ramInfo.blocks : null)
            : point.total;
          rows.push({
            tier, scopeKind: kind, scopeId: id, metric, bucketStart: start, average: point.average, peak: point.peak,
            total, expectedMinutes: point.expectedMinutes, completeMinutes: point.completeMinutes, fetchedAt: now,
          });
        }
      }
      try {
        await recordBuckets(deps.store, lease, rows, { name, position: start + width }, { tier, start }, removalRevision);
      } catch (error) {
        // The next pass starts from the rewind rather than advancing it past stale coverage.
        if (error instanceof GuardFailedError && error.guard === "metric-app-removal") return written;
        throw error;
      }
      written += rows.length;
    }
  }
  const lastPruned = marks.get("metrics:pruned") ?? null;
  if (lastPruned === null || now - lastPruned >= pruneIntervalMs) {
    await pruneMetrics(deps.store, lease, now);
  }
  return written;
}

import { cpuPercentToCores, rollupMinuteSeries, type MetricScope, type PodMinute } from "../../metrics/rollup.ts";
import type { BatchRunner } from "../store/batch.ts";
import type { LeaseIdentity } from "../store/contracts.ts";
import { loadLoopState } from "../store/loop.ts";
import {
  oldestMinute,
  pruneMetrics,
  readPodMinutes,
  readWatermark,
  recordBuckets,
  recordPodMinutes,
  type BucketRow,
  type BucketTier,
  type PodMinuteRow,
  type PodRecord,
  type StoredMetric,
} from "../store/metrics.ts";
import type { BunnyClient } from "../../providers/bunny.ts";

const minute = 60_000;
/** Each pass re-reads this much history, so a revised or late minute replaces the stored one. */
const overlapMs = 10 * minute;
const metrics: StoredMetric[] = ["cpuCores", "ramBytes", "ephemeralStorageBytes", "outboundBytes"];
const maxBucketsPerPass = 48;
const tierWidths: Record<BucketTier, number> = { "five-minute": 5 * minute, hourly: 60 * minute, daily: 24 * 60 * minute };

export interface MetricsDependencies {
  store: BatchRunner;
  lease(): LeaseIdentity | null;
  bunny: Pick<BunnyClient, "getOverview" | "getCharts">;
  now(): number;
}

/**
 * Read each runner app's minute charts for the last few minutes and store
 * them per pod. CPU arrives as a percent of the pod's allocation and is
 * stored in cores. The newest minute is partial until it closes.
 */
export async function collectMetrics(deps: MetricsDependencies): Promise<{ apps: number; minutes: number; failed: number }> {
  const lease = deps.lease();
  if (!lease) return { apps: 0, minutes: 0, failed: 0 };
  const now = deps.now();
  const state = await loadLoopState(deps.store);
  let apps = 0;
  let stored = 0;
  let failed = 0;
  for (const pool of state.pools) {
    for (const runner of pool.runners) {
      if (!runner.appId) continue;
      try {
        const overview = await deps.bunny.getOverview(runner.appId);
        const charts = await deps.bunny.getCharts(runner.appId, {
          from: new Date(now - overlapMs), to: new Date(now), granularity: "Minute",
        });
        const allocation = overview.limits.cpuCores;
        const rows: PodMinuteRow[] = [];
        const seen = new Map<string, PodRecord>();
        const add = (metric: StoredMetric, series: typeof charts.ramBytes, convert: (value: number) => number | null) => {
          for (const { pod, region, buckets } of series) {
            for (const { at, value } of buckets) {
              const minuteStart = Math.floor(Date.parse(at) / minute) * minute;
              if (!Number.isFinite(minuteStart) || minuteStart > now) continue;
              rows.push({
                podId: pod, poolId: pool.poolId, metric, minuteStart,
                value: value === null ? null : convert(value),
                // A minute that hasn't closed yet is overwritten until it does.
                partial: minuteStart + minute > now,
                fetchedAt: now,
              });
              const known = seen.get(pod);
              seen.set(pod, {
                podId: pod, runnerId: runner.runnerId, appId: runner.appId!, region,
                firstSeenAt: Math.min(known?.firstSeenAt ?? minuteStart, minuteStart),
                lastSeenAt: Math.max(known?.lastSeenAt ?? minuteStart, minuteStart),
              });
            }
          }
        };
        // Without an allocation the CPU percent can't be converted, so it stays missing rather than zero.
        add("cpuCores", charts.cpuPercent, (value) => allocation === null ? null : cpuPercentToCores(value, allocation));
        add("ramBytes", charts.ramBytes, (value) => value);
        add("ephemeralStorageBytes", charts.ephemeralStorageBytes, (value) => value);
        add("outboundBytes", charts.trafficBytes, (value) => value);
        if (rows.length) await recordPodMinutes(deps.store, lease, [...seen.values()], rows);
        apps++;
        stored += rows.length;
      } catch {
        failed++;
      }
    }
  }
  return { apps, minutes: stored, failed };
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
  let written = 0;
  for (const tier of Object.keys(tierWidths) as BucketTier[]) {
    const width = tierWidths[tier];
    // Leave two minutes for the last minute of a bucket to close.
    const closedUntil = Math.floor((now - 2 * minute) / width) * width;
    const name = `rollup:${tier}`;
    // A tier with no watermark starts at the oldest stored minute.
    const oldest = await oldestMinute(deps.store);
    let start = await readWatermark(deps.store, name) ?? (oldest === null ? closedUntil : Math.floor(oldest / width) * width);
    // Minutes are kept 48 hours; older buckets can't be rebuilt.
    start = Math.max(start, Math.floor((now - 47 * 60 * minute) / width) * width);
    // Bound each pass's work; the watermark carries the rest to the next pass.
    for (let done = 0; start < closedUntil && done < maxBucketsPerPass; start += width, done++) {
      const rows: BucketRow[] = [];
      for (const metric of metrics) {
        const { pods, rows: stored } = await readPodMinutes(deps.store, { poolIds: "*", metric, from: start, to: start + width });
        const samples: PodMinute[] = stored.map((row) => ({ ...row, source: "bunny-minute" as const }));
        const scopes: Array<{ kind: "fleet" | "pool" | "pod"; id: string; scope: MetricScope }> = [
          { kind: "fleet", id: "*", scope: { kind: "fleet" } },
          ...[...new Set(pods.map(({ poolId }) => poolId))].map((id) => ({ kind: "pool" as const, id, scope: { kind: "pool" as const, poolId: id } })),
          ...pods.map(({ podId }) => ({ kind: "pod" as const, id: podId, scope: { kind: "pod" as const, podId } })),
        ];
        for (const { kind, id, scope } of scopes) {
          const { points } = rollupMinuteSeries({
            metric, scope, allowedPoolIds: new Set(pods.map(({ poolId }) => poolId)),
            pods, samples, from: start, to: start + width, now, bucketMilliseconds: width,
          });
          const point = points.find(({ bucketStart }) => bucketStart === start);
          if (!point || point.expectedMinutes === 0) continue;
          rows.push({
            tier, scopeKind: kind, scopeId: id, metric, bucketStart: start, average: point.average, peak: point.peak,
            total: point.total, expectedMinutes: point.expectedMinutes, completeMinutes: point.completeMinutes, fetchedAt: now,
          });
        }
      }
      await recordBuckets(deps.store, lease, rows, { name, position: start + width });
      written += rows.length;
    }
  }
  await pruneMetrics(deps.store, lease, now);
  return written;
}

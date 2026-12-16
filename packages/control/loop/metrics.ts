import {
  cpuPercentToCores,
  rollupMinuteSeries,
  type MetricScope,
  type PodMinute,
} from "../../metrics/rollup.ts";
import { GuardFailedError, type BatchRunner } from "../store/batch.ts";
import type { LeaseIdentity } from "../store/contracts.ts";
import { listActiveRunnerApps } from "../store/loop.ts";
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
  type PodLifetime,
  type PodMinuteRow,
  type PodRecord,
  type StoredMetric,
} from "../store/metrics.ts";
import { reconcileMissingApp } from "./missing-app.ts";
import {
  providerErrorKind,
  providerFailure,
  type ProviderFailure,
} from "../../providers/http.ts";
import type { BunnyClient } from "../../providers/bunny.ts";

const minute = 60_000;
/** Each pass re-reads this much before the app's last collection, so a revised or late minute replaces the stored one. */
const overlapMs = 10 * minute;
/** After an outage, an app's minutes are read back this far at most. */
const backfillMs = 2 * 60 * minute;
const metrics: StoredMetric[] = [
  "cpuCores",
  "ramBytes",
  "ephemeralStorageBytes",
  "outboundBytes",
];
const maxBucketsPerPass = 48;
const collectConcurrency = 6;
const pruneIntervalMs = 30 * minute;
const overviewCacheTtlMs = 10 * minute;
const cpuLimitCache = new WeakMap<
  object,
  Map<string, { cpuCores: number; fetchedAt: number }>
>();

export interface MetricsCollectionOutcome {
  /** Pools that failed for reasons other than a 403 forbidden response on statistics/charts. */
  nonForbiddenFailedPools: string[];
  /** Pools where statistics/charts returned 403 forbidden. */
  forbiddenPools: string[];
  /** True if at least one statistics/charts call succeeded in this round. */
  chartsSucceeded: boolean;
  /** Safe failure details when statistics/charts returned 403 forbidden. */
  forbiddenFailure?: ProviderFailure;
  /** One app ID touched by statistics/charts during this round, if any. */
  appId?: string;
}

export interface MetricsDependencies {
  store: BatchRunner;
  lease(): LeaseIdentity | null;
  bunny: Pick<BunnyClient, "getApp" | "getOverview" | "getCharts">;
  now(): number;
  log?: (event: string, detail: Record<string, string>) => void;
  onOutcome?: (outcome: MetricsCollectionOutcome) => void;
}

/**
 * Read each runner app's minute charts since its last successful collection,
 * less an overlap and at most two hours back, and store them per pod. CPU
 * arrives as a percent of the pod's allocation and is stored in cores. The
 * newest minute is partial until it closes, and a pod counts as seen only
 * through its last closed minute.
 */
export async function collectMetrics(deps: MetricsDependencies): Promise<{
  apps: number;
  minutes: number;
  failed: number;
  failedPools: string[];
}> {
  const lease = deps.lease();
  if (!lease) return { apps: 0, minutes: 0, failed: 0, failedPools: [] };
  const now = deps.now();
  const targets = await listActiveRunnerApps(deps.store);
  let allocationCache = cpuLimitCache.get(deps.bunny);
  if (allocationCache) {
    const activeAppIds = new Set(targets.map(({ appId }) => appId));
    for (const cachedAppId of allocationCache.keys()) {
      if (!activeAppIds.has(cachedAppId)) allocationCache.delete(cachedAppId);
    }
  }
  if (!targets.length) {
    deps.onOutcome?.({
      nonForbiddenFailedPools: [],
      forbiddenPools: [],
      chartsSucceeded: false,
    });
    return { apps: 0, minutes: 0, failed: 0, failedPools: [] };
  }
  if (!allocationCache) {
    allocationCache = new Map();
    cpuLimitCache.set(deps.bunny, allocationCache);
  }
  const watermarks = await readWatermarks(
    deps.store,
    targets.map(({ appId }) => `collected:${appId}`),
  );
  let apps = 0;
  let stored = 0;
  let failed = 0;
  const failedPools = new Set<string>();
  const nonForbiddenFailedPools = new Set<string>();
  const forbiddenPools = new Set<string>();
  let chartsSucceeded = false;
  let forbiddenFailure: ProviderFailure | undefined;
  let observedAppId: string | undefined;
  for (let offset = 0; offset < targets.length; offset += collectConcurrency) {
    await Promise.all(
      targets.slice(offset, offset + collectConcurrency).map(async (runner) => {
        const { poolId, appId } = runner;
        let chartsError: unknown;
        try {
          const collected = watermarks.get(`collected:${appId}`) ?? null;
          const from = Math.max(
            now - backfillMs,
            Math.min(now, collected ?? now) - overlapMs,
          );
          const cached = allocationCache.get(appId);
          const chartsPromise = deps.bunny
            .getCharts(appId, {
              from: new Date(from),
              to: new Date(now),
              granularity: "Minute",
            })
            .then(
              (value) => {
                chartsSucceeded = true;
                observedAppId ??= appId;
                return value;
              },
              (error: unknown) => {
                chartsError = error;
                throw error;
              },
            );
          let allocation: number | null;
          let charts;
          if (
            cached &&
            now >= cached.fetchedAt &&
            now - cached.fetchedAt < overviewCacheTtlMs
          ) {
            allocation = cached.cpuCores;
            charts = await chartsPromise;
          } else {
            const [overview, fetchedCharts] = await Promise.all([
              deps.bunny.getOverview(appId, undefined, "analytics"),
              chartsPromise,
            ]);
            allocation = overview.limits.cpuCores;
            charts = fetchedCharts;
            if (
              typeof allocation === "number" &&
              Number.isFinite(allocation) &&
              allocation > 0
            ) {
              allocationCache.set(appId, {
                cpuCores: allocation,
                fetchedAt: now,
              });
            } else {
              allocationCache.delete(appId);
            }
          }
          const rows: PodMinuteRow[] = [];
          const seen = new Map<string, PodRecord>();
          const add = (
            metric: StoredMetric,
            series: typeof charts.ramBytes,
            convert: (value: number) => number | null,
          ) => {
            for (const { pod, region, buckets } of series) {
              for (const { at, value } of buckets) {
                const minuteStart =
                  Math.floor(Date.parse(at) / minute) * minute;
                if (!Number.isFinite(minuteStart) || minuteStart > now)
                  continue;
                rows.push({
                  podId: pod,
                  poolId,
                  metric,
                  minuteStart,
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
                  podId: pod,
                  runnerId: runner.runnerId,
                  appId,
                  region,
                  firstSeenAt: Math.min(
                    known?.firstSeenAt ?? minuteStart,
                    minuteStart,
                  ),
                  lastSeenAt: Math.max(
                    known?.lastSeenAt ?? minuteStart,
                    minuteStart,
                  ),
                });
              }
            }
          };
          // Without a usable allocation the CPU percent can't be converted, so it stays missing rather than zero.
          let invalidCpu = false;
          add("cpuCores", charts.cpuPercent, (value) => {
            try {
              return allocation === null
                ? null
                : cpuPercentToCores(value, allocation);
            } catch {
              invalidCpu = true;
              return null;
            }
          });
          if (invalidCpu) {
            failedPools.add(poolId);
            nonForbiddenFailedPools.add(poolId);
            deps.log?.("metrics-cpu-conversion-error", {
              pool: poolId,
              app: appId,
            });
          }
          add("ramBytes", charts.ramBytes, (value) => value);
          add(
            "ephemeralStorageBytes",
            charts.ephemeralStorageBytes,
            (value) => value,
          );
          add("outboundBytes", charts.trafficBytes, (value) => value);
          await recordPodMinutes(deps.store, lease, [...seen.values()], rows, {
            appId,
            through: now,
          });
          apps++;
          stored += rows.length;
        } catch (error) {
          const kind = providerErrorKind(error);
          if (kind === "not-found") {
            allocationCache.delete(appId);
            if (await reconcileMissingApp(deps, lease, runner)) return;
          }
          failed++;
          failedPools.add(poolId);
          if (
            chartsError !== undefined &&
            providerErrorKind(chartsError) === "forbidden"
          ) {
            forbiddenPools.add(poolId);
            forbiddenFailure ??= providerFailure(chartsError);
            observedAppId ??= appId;
          } else {
            nonForbiddenFailedPools.add(poolId);
          }
          deps.log?.("metrics-app-error", {
            pool: poolId,
            app: appId,
            error: kind,
          });
        }
      }),
    );
  }
  deps.onOutcome?.({
    nonForbiddenFailedPools: [...nonForbiddenFailedPools],
    forbiddenPools: [...forbiddenPools],
    chartsSucceeded,
    ...(forbiddenFailure ? { forbiddenFailure } : {}),
    ...(observedAppId ? { appId: observedAppId } : {}),
  });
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
      args: {
        $names: JSON.stringify([
          missingAppRevision,
          "metrics:pruned",
          ...tiers.map((tier) => `rollup:${tier}`),
        ]),
      },
    },
    { sql: "SELECT min(minute_start) AS oldest FROM pod_minutes" },
  ]);
  const marks = new Map(
    watermarkRows!.map((row) => [String(row.name), Number(row.position)]),
  );
  const removalRevision = marks.get(missingAppRevision) ?? 0;
  const oldestVal = oldestRows![0]?.oldest;
  const oldest =
    oldestVal === null || oldestVal === undefined ? null : Number(oldestVal);
  let written = 0;
  for (const tier of tiers) {
    const width = tierWidths[tier];
    // Leave two minutes for the last minute of a bucket to close.
    const closedUntil = Math.floor((now - 2 * minute) / width) * width;
    const name = `rollup:${tier}`;
    // A tier with no watermark starts at the oldest stored minute.
    let start =
      marks.get(name) ??
      (oldest === null ? closedUntil : Math.floor(oldest / width) * width);
    // A bucket is rolled up only while every minute of it is still kept; an older one is never rewritten.
    start = Math.max(
      start,
      Math.ceil((now - minuteRetentionMs) / width) * width,
    );
    // With nothing stored yet, the history is measured up to now: an empty fleet reads as no usage, not unknown.
    if (oldest === null && start >= closedUntil)
      await startWatermark(deps.store, lease, name, closedUntil);
    // Bound each pass's work; the watermark carries the rest to the next pass.
    for (
      let done = 0;
      start < closedUntil && done < maxBucketsPerPass;
      start += width, done++
    ) {
      const { pods, rows: allStored } = await readAllPodMinutes(deps.store, {
        poolIds: "*",
        from: start,
        to: start + width,
      });
      const podsByPool = new Map<string, PodLifetime[]>();
      const podsByPod = new Map<string, PodLifetime[]>();
      const podPoolById = new Map<string, string>();
      for (const pod of pods) {
        podPoolById.set(pod.podId, pod.poolId);
        let poolPods = podsByPool.get(pod.poolId);
        if (!poolPods) {
          poolPods = [];
          podsByPool.set(pod.poolId, poolPods);
        }
        poolPods.push(pod);
        let podList = podsByPod.get(pod.podId);
        if (!podList) {
          podList = [];
          podsByPod.set(pod.podId, podList);
        }
        podList.push(pod);
      }
      const byMetric = new Map<StoredMetric, PodMinute[]>();
      const byMetricPool = new Map<StoredMetric, Map<string, PodMinute[]>>();
      const byMetricPod = new Map<StoredMetric, Map<string, PodMinute[]>>();
      const ramBlocksByPod = new Map<
        string,
        { count: number; blocks: number }
      >();
      for (const row of allStored) {
        const sample: PodMinute = { ...row, source: "bunny-minute" as const };
        let list = byMetric.get(row.metric);
        if (!list) {
          list = [];
          byMetric.set(row.metric, list);
        }
        list.push(sample);
        const resolvedPool = podPoolById.get(row.podId);
        if (resolvedPool !== undefined) {
          let poolMap = byMetricPool.get(row.metric);
          if (!poolMap) {
            poolMap = new Map();
            byMetricPool.set(row.metric, poolMap);
          }
          let poolSamples = poolMap.get(resolvedPool);
          if (!poolSamples) {
            poolSamples = [];
            poolMap.set(resolvedPool, poolSamples);
          }
          poolSamples.push(sample);
          let podMap = byMetricPod.get(row.metric);
          if (!podMap) {
            podMap = new Map();
            byMetricPod.set(row.metric, podMap);
          }
          let podSamples = podMap.get(row.podId);
          if (!podSamples) {
            podSamples = [];
            podMap.set(row.podId, podSamples);
          }
          podSamples.push(sample);
        }
        if (
          row.metric === "ramBytes" &&
          !row.partial &&
          row.value !== null &&
          row.minuteStart >= start &&
          row.minuteStart < start + width
        ) {
          const acc = ramBlocksByPod.get(row.podId) ?? { count: 0, blocks: 0 };
          acc.count++;
          acc.blocks += Math.ceil(row.value / ramBlockBytes);
          ramBlocksByPod.set(row.podId, acc);
        }
      }
      const allowedPoolIds = new Set(podsByPool.keys());
      const scopes: Array<{
        kind: "fleet" | "pool" | "pod";
        id: string;
        scope: MetricScope;
        scopePods: readonly PodLifetime[];
      }> = [
        { kind: "fleet", id: "*", scope: { kind: "fleet" }, scopePods: pods },
        ...[...podsByPool].map(([id, scopePods]) => ({
          kind: "pool" as const,
          id,
          scope: { kind: "pool" as const, poolId: id },
          scopePods,
        })),
        ...[...podsByPod].map(([id, scopePods]) => ({
          kind: "pod" as const,
          id,
          scope: { kind: "pod" as const, podId: id },
          scopePods,
        })),
      ];
      const rows: BucketRow[] = [];
      for (const metric of metrics) {
        const fleetSamples = byMetric.get(metric) ?? [];
        const poolMap = byMetricPool.get(metric);
        const podMap = byMetricPod.get(metric);
        for (const { kind, id, scope, scopePods } of scopes) {
          const samples =
            kind === "fleet"
              ? fleetSamples
              : kind === "pool"
                ? (poolMap?.get(id) ?? [])
                : (podMap?.get(id) ?? []);
          const { points } = rollupMinuteSeries({
            metric,
            scope,
            allowedPoolIds,
            pods: scopePods,
            samples,
            from: start,
            to: start + width,
            now,
            bucketMilliseconds: width,
          });
          const point = points.find(({ bucketStart }) => bucketStart === start);
          if (!point || point.expectedMinutes === 0) continue;
          // A pod's memory total is its block-minutes, which add up the same in every tier.
          // Without a measured minute the block-minutes are unknown, not zero.
          const ramInfo =
            kind === "pod" && metric === "ramBytes"
              ? ramBlocksByPod.get(id)
              : undefined;
          const total =
            kind === "pod" && metric === "ramBytes"
              ? ramInfo && ramInfo.count > 0
                ? ramInfo.blocks
                : null
              : point.total;
          rows.push({
            tier,
            scopeKind: kind,
            scopeId: id,
            metric,
            bucketStart: start,
            average: point.average,
            peak: point.peak,
            total,
            expectedMinutes: point.expectedMinutes,
            completeMinutes: point.completeMinutes,
            fetchedAt: now,
          });
        }
      }
      try {
        await recordBuckets(
          deps.store,
          lease,
          rows,
          { name, position: start + width },
          { tier, start },
          removalRevision,
        );
      } catch (error) {
        // The next pass starts from the rewind rather than advancing it past stale coverage.
        if (
          error instanceof GuardFailedError &&
          error.guard === "metric-app-removal"
        )
          return written;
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

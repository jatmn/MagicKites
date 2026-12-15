import type { BatchRunner } from "./batch";

/**
 * Aggregated runner-reported job telemetry for one pool over a time window.
 * Values originate from `job_resources` (runner self-reports) and are strictly
 * advisory for right-sizing and diagnostics — never for billing, budgets, or scaling.
 */
export interface PoolJobInsights {
  poolId: string;
  jobCount: number;
  maxPeakMemoryBytes: number | null;
  p95PeakMemoryBytes: number | null;
  avgCpuCores: number | null;
  maxCpuCores: number | null;
  oomKills: number;
  throttledSeconds: number;
  throttledJobs: number;
  avgCheckoutSeconds: number | null;
  avgArtifactSeconds: number | null;
  maxDiskGrowthBytes: number | null;
}

interface PoolAccumulator {
  jobCount: number;
  peakMemories: number[];
  cpuCoreSum: number;
  cpuCoreCount: number;
  maxCpuCores: number | null;
  oomKills: number;
  throttledSeconds: number;
  throttledJobs: number;
  checkoutSum: number;
  checkoutCount: number;
  artifactSum: number;
  artifactCount: number;
  maxDiskGrowthBytes: number | null;
}

function emptyAccumulator(): PoolAccumulator {
  return {
    jobCount: 0,
    peakMemories: [],
    cpuCoreSum: 0,
    cpuCoreCount: 0,
    maxCpuCores: null,
    oomKills: 0,
    throttledSeconds: 0,
    throttledJobs: 0,
    checkoutSum: 0,
    checkoutCount: 0,
    artifactSum: 0,
    artifactCount: 0,
    maxDiskGrowthBytes: null,
  };
}

function optionalNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Summarize runner-reported `job_resources` per pool over `[from, to)` (by receipt
 * timestamp `reported_at`, UTC Unix ms), scoped strictly to `poolIds`.
 */
export async function readPoolJobInsights(
  store: BatchRunner,
  query: { poolIds: "*" | readonly string[]; from: number; to: number },
): Promise<PoolJobInsights[]> {
  if (query.from >= query.to) return [];
  if (query.poolIds !== "*" && query.poolIds.length === 0) return [];

  const [rows] = await store.runBatch([{
    sql: `SELECT pool_id AS poolId,
        started_at AS startedAt,
        finished_at AS finishedAt,
        peak_memory_bytes AS peakMemoryBytes,
        cpu_seconds AS cpuSeconds,
        disk_growth_bytes AS diskGrowthBytes,
        oom_kills AS oomKills,
        throttled_seconds AS throttledSeconds,
        checkout_seconds AS checkoutSeconds,
        artifact_seconds AS artifactSeconds
      FROM job_resources
      WHERE reported_at >= $from AND reported_at < $to
        AND ($all OR pool_id IN (SELECT value FROM json_each($pools)))
      ORDER BY pool_id`,
    args: {
      $from: query.from,
      $to: query.to,
      $all: query.poolIds === "*" ? 1 : 0,
      $pools: JSON.stringify(query.poolIds === "*" ? [] : query.poolIds),
    },
  }]);

  const byPool = new Map<string, PoolAccumulator>();
  for (const row of rows ?? []) {
    const poolId = String(row.poolId);
    let acc = byPool.get(poolId);
    if (!acc) {
      acc = emptyAccumulator();
      byPool.set(poolId, acc);
    }
    acc.jobCount++;

    const peakMemory = optionalNumber(row.peakMemoryBytes);
    if (peakMemory !== null) acc.peakMemories.push(peakMemory);

    // `started_at` and `finished_at` are recorded in seconds by the runner's clock (migration 007).
    const cpuSeconds = optionalNumber(row.cpuSeconds);
    if (cpuSeconds !== null) {
      const startedAt = Number(row.startedAt);
      const finishedAt = Number(row.finishedAt);
      const durationSeconds = Math.max(1, finishedAt - startedAt);
      const cores = cpuSeconds / durationSeconds;
      acc.cpuCoreSum += cores;
      acc.cpuCoreCount++;
      acc.maxCpuCores = acc.maxCpuCores === null ? cores : Math.max(acc.maxCpuCores, cores);
    }

    const oomKills = optionalNumber(row.oomKills);
    if (oomKills !== null) acc.oomKills += oomKills;

    const throttledSeconds = optionalNumber(row.throttledSeconds);
    if (throttledSeconds !== null) {
      acc.throttledSeconds += throttledSeconds;
      if (throttledSeconds > 1) acc.throttledJobs++;
    }

    const checkoutSeconds = optionalNumber(row.checkoutSeconds);
    if (checkoutSeconds !== null) {
      acc.checkoutSum += checkoutSeconds;
      acc.checkoutCount++;
    }

    const artifactSeconds = optionalNumber(row.artifactSeconds);
    if (artifactSeconds !== null) {
      acc.artifactSum += artifactSeconds;
      acc.artifactCount++;
    }

    const diskGrowth = optionalNumber(row.diskGrowthBytes);
    if (diskGrowth !== null) {
      acc.maxDiskGrowthBytes = acc.maxDiskGrowthBytes === null ? diskGrowth : Math.max(acc.maxDiskGrowthBytes, diskGrowth);
    }
  }

  return [...byPool.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([poolId, acc]): PoolJobInsights => {
      acc.peakMemories.sort((a, b) => a - b);
      const count = acc.peakMemories.length;
      const maxPeakMemoryBytes = count > 0 ? acc.peakMemories[count - 1]! : null;
      const p95PeakMemoryBytes = count > 0
        ? acc.peakMemories[Math.min(count - 1, Math.ceil(count * 0.95) - 1)]!
        : null;
      return {
        poolId,
        jobCount: acc.jobCount,
        maxPeakMemoryBytes,
        p95PeakMemoryBytes,
        avgCpuCores: acc.cpuCoreCount > 0 ? acc.cpuCoreSum / acc.cpuCoreCount : null,
        maxCpuCores: acc.maxCpuCores,
        oomKills: acc.oomKills,
        throttledSeconds: acc.throttledSeconds,
        throttledJobs: acc.throttledJobs,
        avgCheckoutSeconds: acc.checkoutCount > 0 ? acc.checkoutSum / acc.checkoutCount : null,
        avgArtifactSeconds: acc.artifactCount > 0 ? acc.artifactSum / acc.artifactCount : null,
        maxDiskGrowthBytes: acc.maxDiskGrowthBytes,
      };
    });
}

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

function optionalNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Summarize runner-reported `job_resources` per pool over `[from, to)` (by receipt
 * timestamp `reported_at`, UTC Unix ms) using SQL aggregation and window-function p95,
 * scoped strictly to `poolIds`.
 */
export async function readPoolJobInsights(
  store: BatchRunner,
  query: { poolIds: "*" | readonly string[]; from: number; to: number },
): Promise<PoolJobInsights[]> {
  if (query.from >= query.to) return [];
  if (query.poolIds !== "*" && query.poolIds.length === 0) return [];

  const args = {
    $from: query.from,
    $to: query.to,
    $all: query.poolIds === "*" ? 1 : 0,
    $pools: JSON.stringify(query.poolIds === "*" ? [] : query.poolIds),
  };

  // `started_at` and `finished_at` are recorded in seconds by the runner's clock (migration 007).
  const [summaryRows, p95Rows] = await store.runBatch([
    {
      sql: `SELECT pool_id AS poolId,
          count(*) AS jobCount,
          max(peak_memory_bytes) AS maxPeakMemoryBytes,
          avg(CASE WHEN cpu_seconds IS NOT NULL THEN cpu_seconds / max(1.0, CAST(finished_at - started_at AS REAL)) END) AS avgCpuCores,
          max(CASE WHEN cpu_seconds IS NOT NULL THEN cpu_seconds / max(1.0, CAST(finished_at - started_at AS REAL)) END) AS maxCpuCores,
          sum(coalesce(oom_kills, 0)) AS oomKills,
          sum(coalesce(throttled_seconds, 0.0)) AS throttledSeconds,
          sum(CASE WHEN throttled_seconds > 1 THEN 1 ELSE 0 END) AS throttledJobs,
          avg(checkout_seconds) AS avgCheckoutSeconds,
          avg(artifact_seconds) AS avgArtifactSeconds,
          max(disk_growth_bytes) AS maxDiskGrowthBytes
        FROM job_resources
        WHERE reported_at >= $from AND reported_at < $to
          AND ($all OR pool_id IN (SELECT value FROM json_each($pools)))
        GROUP BY pool_id
        ORDER BY pool_id`,
      args,
    },
    {
      sql: `WITH ranked AS (
          SELECT pool_id AS poolId,
            peak_memory_bytes AS peakMemoryBytes,
            row_number() OVER (PARTITION BY pool_id ORDER BY peak_memory_bytes ASC) AS rn,
            count(*) OVER (PARTITION BY pool_id) AS cnt
          FROM job_resources
          WHERE reported_at >= $from AND reported_at < $to
            AND peak_memory_bytes IS NOT NULL
            AND ($all OR pool_id IN (SELECT value FROM json_each($pools)))
        )
        SELECT poolId, peakMemoryBytes AS p95PeakMemoryBytes
        FROM ranked
        WHERE rn = CAST((cnt * 95 + 99) / 100 AS INTEGER)`,
      args,
    },
  ]);

  const p95ByPool = new Map<string, number>();
  for (const row of p95Rows ?? []) {
    const value = optionalNumber(row.p95PeakMemoryBytes);
    if (value !== null) p95ByPool.set(String(row.poolId), value);
  }

  return (summaryRows ?? [])
    .map((row): PoolJobInsights => {
      const poolId = String(row.poolId);
      return {
        poolId,
        jobCount: Number(row.jobCount),
        maxPeakMemoryBytes: optionalNumber(row.maxPeakMemoryBytes),
        p95PeakMemoryBytes: p95ByPool.get(poolId) ?? null,
        avgCpuCores: optionalNumber(row.avgCpuCores),
        maxCpuCores: optionalNumber(row.maxCpuCores),
        oomKills: Number(row.oomKills ?? 0),
        throttledSeconds: Number(row.throttledSeconds ?? 0),
        throttledJobs: Number(row.throttledJobs ?? 0),
        avgCheckoutSeconds: optionalNumber(row.avgCheckoutSeconds),
        avgArtifactSeconds: optionalNumber(row.avgArtifactSeconds),
        maxDiskGrowthBytes: optionalNumber(row.maxDiskGrowthBytes),
      };
    })
    .sort((a, b) => a.poolId.localeCompare(b.poolId));
}

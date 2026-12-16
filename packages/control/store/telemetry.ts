import type { BatchRunner } from "./batch";
import { occupyingStates } from "./operations";

const occupying = occupyingStates.map((state) => `'${state}'`).join(", ");

export interface TelemetryRunner {
  runnerId: string;
  poolId: string;
  appId: string | null;
}

/**
 * The live runner a telemetry token belongs to, by the token's SHA-256
 * digest. A deleted runner's token matches nothing.
 */
export async function findTelemetryRunner(
  store: BatchRunner,
  tokenHash: Uint8Array,
): Promise<TelemetryRunner | null> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT runner_id AS runnerId, pool_id AS poolId, app_id AS appId FROM runners
      WHERE telemetry_token_hash = $hash AND state IN (${occupying})`,
      args: { $hash: tokenHash },
    },
  ]);
  const row = rows![0];
  return row
    ? {
        runnerId: String(row.runnerId),
        poolId: String(row.poolId),
        appId: row.appId === null ? null : String(row.appId),
      }
    : null;
}

/** Whether the manager has seen this pod in this runner's app. */
export async function podInApp(
  store: BatchRunner,
  podId: string,
  appId: string,
): Promise<boolean> {
  const [rows] = await store.runBatch([
    {
      sql: "SELECT 1 AS found FROM pods WHERE pod_id = $podId AND app_id = $appId",
      args: { $podId: podId, $appId: appId },
    },
  ]);
  return rows!.length > 0;
}

export interface JobResources {
  jobId: string;
  runnerId: string;
  poolId: string;
  podId: string;
  startedAt: number;
  finishedAt: number;
  peakMemoryBytes: number | null;
  cpuSeconds: number | null;
  diskGrowthBytes: number | null;
  oomKills: number | null;
  throttledSeconds: number | null;
  checkoutSeconds: number | null;
  artifactSeconds: number | null;
  reportedAt: number;
}

const jobPruneIntervalMs = 60 * 60_000;
const lastJobPruneAt = new WeakMap<object, number>();

/**
 * Record finished jobs a runner reported. A job the same runner already
 * reported keeps its first report, so resending one changes nothing, and
 * another runner's claim to the same job ID is a separate row. Rows past 400
 * days are pruned periodically (at most once per hour per store here, and
 * also by `pruneMetrics`).
 */
export async function recordJobResources(
  store: BatchRunner,
  jobs: readonly JobResources[],
  now: number,
): Promise<void> {
  if (!jobs.length) return;
  const lastPruned = lastJobPruneAt.get(store);
  const shouldPrune =
    lastPruned === undefined ||
    now < lastPruned ||
    now - lastPruned >= jobPruneIntervalMs;
  await store.runBatch([
    ...jobs.map((job) => ({
      sql: `INSERT INTO job_resources (job_id, runner_id, pool_id, pod_id, started_at, finished_at, peak_memory_bytes,
          cpu_seconds, disk_growth_bytes, oom_kills, throttled_seconds, checkout_seconds, artifact_seconds, reported_at)
        VALUES ($job, $runner, $pool, $pod, $started, $finished, $memory, $cpu, $disk, $oom, $throttled, $checkout, $artifact, $at)
        ON CONFLICT (job_id, runner_id) DO NOTHING`,
      args: {
        $job: job.jobId,
        $runner: job.runnerId,
        $pool: job.poolId,
        $pod: job.podId,
        $started: job.startedAt,
        $finished: job.finishedAt,
        $memory: job.peakMemoryBytes,
        $cpu: job.cpuSeconds,
        $disk: job.diskGrowthBytes,
        $oom: job.oomKills,
        $throttled: job.throttledSeconds,
        $checkout: job.checkoutSeconds,
        $artifact: job.artifactSeconds,
        $at: job.reportedAt,
      },
    })),
    ...(shouldPrune
      ? [
          {
            sql: "DELETE FROM job_resources WHERE reported_at < $cutoff",
            args: { $cutoff: now - 400 * 86_400_000 },
          },
        ]
      : []),
  ]);
  if (shouldPrune) lastJobPruneAt.set(store, now);
}

/** A pool's most recently reported jobs, newest first. */
export async function readJobResources(
  store: BatchRunner,
  poolIds: "*" | readonly string[],
  limit = 50,
): Promise<JobResources[]> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT job_id AS jobId, runner_id AS runnerId, pool_id AS poolId, pod_id AS podId, started_at AS startedAt,
        finished_at AS finishedAt, peak_memory_bytes AS peakMemoryBytes, cpu_seconds AS cpuSeconds,
        disk_growth_bytes AS diskGrowthBytes, oom_kills AS oomKills, throttled_seconds AS throttledSeconds,
        checkout_seconds AS checkoutSeconds, artifact_seconds AS artifactSeconds, reported_at AS reportedAt
      FROM job_resources WHERE $all OR pool_id IN (SELECT value FROM json_each($pools))
      ORDER BY reported_at DESC, job_id LIMIT $limit`,
      args: {
        $all: poolIds === "*" ? 1 : 0,
        $pools: JSON.stringify(poolIds === "*" ? [] : poolIds),
        $limit: limit,
      },
    },
  ]);
  const optional = (value: unknown) => (value === null ? null : Number(value));
  return rows!.map((row) => ({
    jobId: String(row.jobId),
    runnerId: String(row.runnerId),
    poolId: String(row.poolId),
    podId: String(row.podId),
    startedAt: Number(row.startedAt),
    finishedAt: Number(row.finishedAt),
    peakMemoryBytes: optional(row.peakMemoryBytes),
    cpuSeconds: optional(row.cpuSeconds),
    diskGrowthBytes: optional(row.diskGrowthBytes),
    oomKills: optional(row.oomKills),
    throttledSeconds: optional(row.throttledSeconds),
    checkoutSeconds: optional(row.checkoutSeconds),
    artifactSeconds: optional(row.artifactSeconds),
    reportedAt: Number(row.reportedAt),
  }));
}

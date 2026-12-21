import {
  leaseGuard,
  type BatchRow,
  type BatchRunner,
  type BatchStatement,
} from "./batch.ts";
import type { BuildkiteSharedJob } from "../../providers/buildkite.ts";
import type { LeaseIdentity } from "./contracts.ts";
import type { RegistrationJobs } from "../routing/backend.ts";
import { sharedHistoryWindowMs } from "./work-orders.ts";

export const analyticsSampleMs = 5 * 60_000;
const day = 86_400_000;
const jobRetention = 400 * day;
const sampleRetention = 35 * day;
// Stay well inside Buildkite's shortest build retention period while giving
// rotating reads time to close gaps between passes.
const jobCoverageLookback = day;

export interface AnalyticsRunnerSample {
  runnerId: string;
  activity: "idle" | "busy" | "paused" | null;
  state?: string;
  region?: string;
  sizeLabel?: string | null;
  agent?: { id: string; graphqlId: string };
}

export interface AnalyticsAgent {
  runnerId: string;
  poolId: string;
  region: string;
  sizeLabel?: string | null;
  createdAt: number;
  id: string;
  graphqlId: string;
}

export type SharedClaim = BuildkiteSharedJob &
  Omit<AnalyticsAgent, "id" | "graphqlId" | "region">;

export interface AnalyticsJobRecord {
  agent: AnalyticsAgent | (SharedClaim & { region: string });
  result: RegistrationJobs;
  readStartedAt: number;
  now: number;
}

function analyticsAgentsStatement(now: number): BatchStatement {
  return {
    sql: `SELECT r.runner_id AS runnerId, latest.pool_id AS poolId, r.created_at AS createdAt,
        sample.value ->> '$.region' AS region,
        coalesce(sample.value ->> '$.sizeLabel', r.size_label) AS sizeLabel,
        sample.value ->> '$.agent.id' AS id, sample.value ->> '$.agent.graphqlId' AS graphqlId
      FROM pool_activity AS latest
      JOIN pools AS p ON p.pool_id = latest.pool_id AND p.archived_at IS NULL
      CROSS JOIN json_each(latest.snapshot_json, '$.analyticsAgents') AS sample
      JOIN runners AS r ON r.runner_id = sample.value ->> '$.runnerId' AND r.pool_id = latest.pool_id AND r.deleted_at IS NULL
      WHERE latest.observed_at >= $cutoff AND r.supervised = 0
        AND coalesce(sample.value ->> '$.agent.id', '') <> ''
        AND coalesce(sample.value ->> '$.agent.graphqlId', '') <> ''
      ORDER BY r.runner_id`,
    args: { $cutoff: now - 2 * analyticsSampleMs },
  };
}

function parseAnalyticsAgents(rows: readonly BatchRow[]): AnalyticsAgent[] {
  return rows.map((row) => ({
    runnerId: String(row.runnerId),
    poolId: String(row.poolId),
    region: String(row.region),
    sizeLabel: typeof row.sizeLabel === "string" ? row.sizeLabel : null,
    createdAt: Number(row.createdAt),
    id: String(row.id),
    graphqlId: String(row.graphqlId),
  }));
}

function pruneAnalyticsStatements(now: number): BatchStatement[] {
  return [
    {
      sql: "DELETE FROM analytics_samples WHERE slot < $cutoff",
      args: { $cutoff: now - sampleRetention },
    },
    {
      sql: "DELETE FROM analytics_jobs WHERE finished_at < $cutoff",
      args: { $cutoff: now - jobRetention },
    },
    {
      sql: "DELETE FROM analytics_job_reads WHERE slot < $cutoff",
      args: { $cutoff: now - sampleRetention },
    },
    {
      sql: "DELETE FROM analytics_registrations WHERE connected_at < $cutoff",
      args: { $cutoff: now - jobRetention },
    },
  ];
}

async function claimAnalyticsSlot(
  store: BatchRunner,
  lease: LeaseIdentity,
  now: number,
): Promise<boolean> {
  const [, , changed] = await store.runBatch([
    leaseGuard(lease),
    {
      sql: `INSERT INTO metric_watermarks (name, position) VALUES ('analytics-jobs:attempted', $now)
        ON CONFLICT (name) DO UPDATE SET position = excluded.position
        WHERE excluded.position / $interval > metric_watermarks.position / $interval`,
      args: { $now: now, $interval: analyticsSampleMs },
    },
    { sql: "SELECT changes() AS n" },
  ]);
  return Number(changed![0]?.n) === 1;
}

function analyticsJobStatements({
  agent,
  result,
  readStartedAt,
  now,
}: AnalyticsJobRecord): BatchStatement[] {
  const { connectedAt, jobs, complete } = result;
  const lastClosedSlot =
    Math.floor(readStartedAt / analyticsSampleMs) * analyticsSampleMs -
    analyticsSampleMs;
  const scope = {
    $runner: agent.runnerId,
    $pool: agent.poolId,
    $region: agent.region,
  };
  const cutoff = now - jobRetention;
  const eligibleJobs = jobs.filter(
    (job) =>
      job.startedAt >= agent.createdAt &&
      job.finishedAt >= cutoff &&
      job.finishedAt <= now,
  );
  return [
    ...(connectedAt !== null &&
    agent.createdAt >= cutoff &&
    connectedAt >= agent.createdAt &&
    connectedAt <= now
      ? [
          {
            sql: `INSERT INTO analytics_registrations (runner_id, pool_id, region, connected_at, duration_ms)
        VALUES ($runner, $pool, $region, $connected, $duration)
        ON CONFLICT (runner_id) DO UPDATE SET region = excluded.region, connected_at = excluded.connected_at,
          duration_ms = excluded.duration_ms WHERE excluded.connected_at < analytics_registrations.connected_at`,
            args: {
              ...scope,
              $connected: connectedAt,
              $duration: connectedAt - agent.createdAt,
            },
          },
        ]
      : []),
    ...(eligibleJobs.length > 0
      ? [
          {
            sql: `INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome, size_label,
          source, pipeline_name, pipeline_slug, repository, branch, build_number, build_id, label, web_url, exit_status,
          signal, signal_reason, canceled_by, ending_recorded)
        SELECT value ->> '$.id', $runner, $pool, $region, value ->> '$.runnableAt', value ->> '$.startedAt',
          value ->> '$.finishedAt', value ->> '$.outcome', $sizeLabel,
          value ->> '$.source', value ->> '$.pipelineName', value ->> '$.pipelineSlug', value ->> '$.repository',
          value ->> '$.branch', value ->> '$.buildNumber', value ->> '$.buildId', value ->> '$.label',
          value ->> '$.webUrl', value ->> '$.exitStatus',
          value ->> '$.signal', value ->> '$.signalReason', value ->> '$.canceledBy', 1
        FROM json_each($jobs) WHERE value ->> '$.startedAt' >= $created AND value ->> '$.finishedAt' BETWEEN $cutoff AND $at
        ON CONFLICT (job_id) DO NOTHING`,
            args: {
              ...scope,
              $jobs: JSON.stringify(eligibleJobs),
              $created: agent.createdAt,
              $at: now,
              $cutoff: cutoff,
              $sizeLabel: agent.sizeLabel ?? null,
            },
          },
        ]
      : []),
    // A complete connection page can fill recent, closed slots for this registration.
    ...("id" in agent &&
    complete &&
    connectedAt !== null &&
    connectedAt >= agent.createdAt &&
    connectedAt <= lastClosedSlot
      ? [
          {
            sql: `INSERT INTO analytics_job_reads (runner_id, pool_id, region, slot)
        SELECT $runner, a.pool_id, coalesce(sample.value ->> '$.region', a.region), a.slot
        FROM analytics_samples AS a CROSS JOIN json_each(a.runners_json) AS sample
        WHERE a.pool_id = $pool AND a.slot BETWEEN $earliest AND $lastClosed
          AND sample.value ->> '$.runnerId' = $runner AND sample.value ->> '$.agentId' = $agent
          AND NOT EXISTS (SELECT 1 FROM analytics_job_reads AS j WHERE j.runner_id = $runner AND j.slot = a.slot)
        ON CONFLICT (runner_id, slot) DO NOTHING`,
            args: {
              $runner: agent.runnerId,
              $pool: agent.poolId,
              $agent: agent.id,
              $earliest: Math.max(
                connectedAt,
                readStartedAt - jobCoverageLookback,
              ),
              $lastClosed: lastClosedSlot,
            },
          },
        ]
      : []),
  ];
}

/** Replace neither the first registration nor a finished job when a poll overlaps the last one. */
export async function recordAnalyticsJobsBatch(
  store: BatchRunner,
  lease: LeaseIdentity,
  entries: readonly AnalyticsJobRecord[],
): Promise<void> {
  const statements = entries.flatMap(analyticsJobStatements);
  if (statements.length === 0) return;
  await store.runBatch([leaseGuard(lease), ...statements]);
}

/** Claim the current analytics slot, prune expired rows and load eligible agents in two batches. */
export async function beginAnalyticsCollection(
  store: BatchRunner,
  lease: LeaseIdentity,
  now: number,
  maxShared: number,
) {
  if (!(await claimAnalyticsSlot(store, lease, now))) return null;
  const results = await store.runBatch([
    leaseGuard(lease),
    ...pruneAnalyticsStatements(now),
    analyticsAgentsStatement(now),
    {
      // Receipts outlive the ephemeral agent. Sample unresolved claims so
      // lost acquisitions cannot keep newer completions out of every batch.
      sql: `SELECT q.buildkite_id AS jobId, p.org_slug AS organization, lower(p.queue_id) AS queueId,
          r.app_id AS appId, r.runner_id AS runnerId, c.pool_id AS poolId,
          r.size_label AS sizeLabel, r.created_at AS createdAt
        FROM runner_claims c JOIN queue_receipts q ON q.id = c.job_id AND q.pool_id = c.pool_id
        JOIN runners r USING (pool_id, runner_id) JOIN pools p ON p.pool_id = c.pool_id
        WHERE c.finished_at >= $cutoff AND c.dispatched_at IS NOT NULL AND q.buildkite_id IS NOT NULL
          AND r.supervised = 1 AND r.app_id IS NOT NULL AND p.org_slug IS NOT NULL AND p.queue_id IS NOT NULL
          AND p.queue_key = q.queue_key AND NOT EXISTS (SELECT 1 FROM analytics_jobs WHERE job_id = q.buildkite_id)
        ORDER BY random() LIMIT $limit`,
      args: { $cutoff: now - sharedHistoryWindowMs, $limit: maxShared },
    },
  ]);
  return {
    agents: parseAnalyticsAgents(results.at(-2)!),
    shared: (results.at(-1) ?? []).map((row): SharedClaim => ({
      jobId: String(row.jobId),
      organization: String(row.organization),
      queueId: String(row.queueId),
      appId: String(row.appId),
      runnerId: String(row.runnerId),
      poolId: String(row.poolId),
      sizeLabel: typeof row.sizeLabel === "string" ? row.sizeLabel : null,
      createdAt: Number(row.createdAt),
    })),
  };
}

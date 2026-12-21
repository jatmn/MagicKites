import type { BatchRunner } from "./batch.ts";
import type { PoolSelection } from "./contracts.ts";
import { ownedJobQueues } from "./policy.ts";

/** How a job ended. Each field is null when nobody reported it. */
export interface JobEnding {
  /** The provider's conclusion, such as GitHub's failure, timed_out or cancelled. */
  conclusion: string | null;
  /** The GitHub step that ended the job. */
  failedStep: string | null;
  /** The signal that killed a Buildkite command, and why the agent sent it. */
  signal: string | null;
  signalReason: string | null;
  /** The user Buildkite reports canceling the build. */
  canceledBy: string | null;
  /** Processes MagicKites' memory limit stopped during the job, as its runner reported. */
  memoryKills: number | null;
  /** A cancel from the MagicKites Jobs page. */
  canceledInMagicKites: {
    githubUserId: string;
    replacedRunner: boolean;
  } | null;
  /** False for history collected before these details were recorded. */
  endingRecorded: boolean;
}

export interface FinishedJob extends JobEnding {
  id: string;
  source: "buildkite" | "github" | null;
  pipelineName: string | null;
  pipelineSlug: string | null;
  repository: string | null;
  branch: string | null;
  buildNumber: number | null;
  buildId: string | null;
  label: string | null;
  webUrl: string | null;
  /** The GitHub pull request linked when the job ran, if any. */
  pullUrl: string | null;
  runnerId: string;
  poolId: string;
  sizeLabel: string | null;
  queuedAt: number | null;
  startedAt: number;
  finishedAt: number;
  waitMs: number | null;
  durationMs: number;
  outcome: "passed" | "failed" | "soft-failed" | "timed-out" | "canceled";
  exitStatus: number | null;
}

export interface BuildJob extends FinishedJob {
  podId: string | null;
  checkoutMs: number | null;
  artifactMs: number | null;
  connectedAt: number | null;
  startupMs: number | null;
}

export interface JobHistoryPage {
  jobs: FinishedJob[];
  next: string | null;
}

export interface JobHistoryFilters {
  pipeline?: string;
  repository?: string;
  branch?: string;
  state?: string;
  source?: string;
  runner?: string;
  size?: string;
  build?: string;
  q?: string;
  from?: number;
  until?: number;
  before?: { finishedAt: number; id: string };
}

const pageSize = 100;

/**
 * Memory-limit kills the runner reported for this job. Callers here and below
 * pass qualified outer columns: a bare name binds to the subquery's own table.
 */
const memoryKillsSql = (job: string, pool: string, runner?: string) =>
  `(SELECT max(r.oom_kills) FROM job_resources r WHERE r.job_id = ${job} AND r.pool_id = ${pool}${runner ? ` AND r.runner_id = ${runner}` : ""})`;

/** The Jobs page's audit record of canceling this Buildkite job, if any. */
const magicKitesCancelSql = (job: string, pool: string) =>
  `(SELECT json_object('githubUserId', o.initiator_id, 'replacedRunner', o.target_json ->> '$.replaceRunner')
    FROM operations o WHERE o.pool_id = ${pool} AND o.kind = 'cancel-job' AND o.initiator_type = 'github'
      AND o.request_key >= 'audit:cancel-job:' AND o.request_key < 'audit:cancel-job;'
      AND o.target_json ->> '$.jobId' = ${job}
    ORDER BY o.finished_at DESC LIMIT 1)`;

function magicKitesCancel(value: unknown): JobEnding["canceledInMagicKites"] {
  if (typeof value !== "string") return null;
  const parsed = JSON.parse(value) as Record<string, unknown>;
  return typeof parsed.githubUserId === "string"
    ? {
        githubUserId: parsed.githubUserId,
        replacedRunner: parsed.replacedRunner === 1,
      }
    : null;
}

// A key can name queues in multiple clusters. SQL equality yields NULL if
// either ID is missing, so only those older records fall back to the key.
const historicalQueueMatches = (id: string, key: string) =>
  `coalesce((${id}) = (j.value ->> '$.queueId') COLLATE NOCASE, (${key}) = r.queue_key)`;

/** Buildkite's command history survives queue reassignment. A retry also
 * needs a unique current destination owned by that same pool. A dispatch
 * can veto a conflicting match, but cannot prove the job actually ran.
 * Without history the job must postdate both the assignment and any
 * overlap. Older configuration audits did not record the departing key. */
export async function readFailedJobPools(
  store: BatchRunner,
  jobs: readonly {
    id: string;
    queue: string | null;
    queueId?: string;
    poolId: string | null;
    at: number | null;
  }[],
) {
  const result = new Map<
    string,
    { poolId: string | null; retryPoolId: string | null }
  >();
  if (!jobs.length) return result;
  const [rows = []] = await store.runBatch([
    {
      sql: `WITH routes AS (
          SELECT poolId AS pool_id, queueKey AS queue_key, queueId AS queue_id, keyOwners FROM ${ownedJobQueues} WHERE idOwners = 1
        ), released AS (
          SELECT pool_id, queue_id, queue_key, archived_at AS at FROM pools WHERE archived_at IS NOT NULL
          UNION ALL
          SELECT pool_id, previous_queue_json ->> '$.queueId', previous_queue_json ->> '$.queueKey', max(deleted_at)
          FROM runners WHERE previous_queue_json IS NOT NULL AND deleted_at IS NOT NULL
          GROUP BY pool_id, previous_queue_json
        )
        SELECT j.value ->> '$.id' AS id, a.pool_id AS recorded, r.pool_id AS destination
        FROM json_each($jobs) j
        LEFT JOIN analytics_jobs a ON a.job_id = j.value ->> '$.id' AND a.source IS NOT 'github'
        LEFT JOIN routes r ON r.pool_id = j.value ->> '$.poolId'
          AND CASE WHEN j.value ->> '$.queueId' IS NULL THEN r.keyOwners = 1 AND r.queue_key = j.value ->> '$.queue'
                   ELSE r.queue_id = lower(j.value ->> '$.queueId') END
          AND NOT EXISTS (
            SELECT 1 FROM queue_receipts q JOIN runner_claims c ON c.job_id = q.id
            WHERE q.buildkite_id = j.value ->> '$.id' AND c.dispatched_at IS NOT NULL AND c.pool_id <> r.pool_id)
          AND (a.job_id IS NOT NULL OR (
            j.value ->> '$.at' > (SELECT changed_at FROM capacity_policy
              WHERE scope_kind = 'pool' AND scope_id = r.pool_id AND revision = 1)
            AND NOT EXISTS (SELECT 1 FROM released
              WHERE released.pool_id <> r.pool_id AND released.at >= j.value ->> '$.at'
                AND ${historicalQueueMatches("released.queue_id", "released.queue_key")})
            AND NOT EXISTS (
              SELECT 1 FROM operations o WHERE o.kind = 'pool-configuration' AND o.finished_at >= j.value ->> '$.at'
                AND (o.target_json ->> '$.queue' IS NOT NULL OR o.target_json ->> '$.routingBackend' = 'github')
                AND o.progress_json ->> '$.queueUnchanged' IS NOT 1
                AND (${historicalQueueMatches("o.target_json ->> '$.queue.queueId'", "o.target_json ->> '$.queue.queueKey'")}
                  OR json_type(o.progress_json, '$.previousQueueKey') IS NULL
                  OR (o.pool_id <> r.pool_id AND ${historicalQueueMatches("o.progress_json ->> '$.previousQueueId'", "o.progress_json ->> '$.previousQueueKey'")})))
          ))`,
      args: { $jobs: JSON.stringify(jobs) },
    },
  ]);
  for (const row of rows) {
    const owner = row.recorded ?? row.destination;
    const poolId = typeof owner === "string" ? owner : null;
    result.set(String(row.id), {
      poolId,
      retryPoolId: row.destination === poolId ? poolId : null,
    });
  }
  return result;
}

/** MagicKites' own evidence for how finished Buildkite jobs ended. */
export async function readJobEvidence(
  store: BatchRunner,
  jobs: readonly { id: string; poolId: string; canceled: boolean }[],
): Promise<
  Map<string, Pick<JobEnding, "memoryKills" | "canceledInMagicKites">>
> {
  if (!jobs.length) return new Map();
  const [rows = []] = await store.runBatch([
    {
      sql: `SELECT job.value ->> '$.id' AS id,
          ${memoryKillsSql("job.value ->> '$.id'", "job.value ->> '$.poolId'")} AS memoryKills,
          CASE WHEN job.value ->> '$.canceled' THEN ${magicKitesCancelSql("job.value ->> '$.id'", "job.value ->> '$.poolId'")} END AS canceled
        FROM json_each($jobs) AS job`,
      args: { $jobs: JSON.stringify(jobs) },
    },
  ]);
  return new Map(
    rows.map((row) => [
      String(row.id),
      {
        memoryKills: row.memoryKills == null ? null : Number(row.memoryKills),
        canceledInMagicKites: magicKitesCancel(row.canceled),
      },
    ]),
  );
}

/** Filter before seeking. The unique job ID breaks ties across pages even if newer jobs arrive. */
export async function readJobHistory(
  store: BatchRunner,
  pools: PoolSelection,
  filters: JobHistoryFilters,
  includePhases = false,
): Promise<JobHistoryPage> {
  const predicates: string[] = [];
  const args: Record<string, unknown> = { $limit: pageSize + 1 };
  if (pools !== "*") {
    if (!pools.length) return { jobs: [], next: null };
    if (pools.length === 1) {
      predicates.push("pool_id = $pool");
      args.$pool = pools[0];
    } else {
      predicates.push("pool_id IN (SELECT value FROM json_each($pools))");
      args.$pools = JSON.stringify(pools);
    }
  }
  const conditions = {
    pipeline: "(pipeline_name = $pipeline OR pipeline_slug = $pipeline)",
    repository: "repository = $repository",
    branch: "branch = $branch",
    state: "outcome = $state",
    source: "source = $source",
    runner: "runner_id = $runner",
    size: "size_label = $size",
    build: "build_id = $build",
    q: "(instr(lower(label), lower($q)) > 0 OR instr(lower(branch), lower($q)) > 0)",
    from: "finished_at >= $from",
    until: "finished_at < $until",
  };
  for (const key of Object.keys(conditions) as (keyof typeof conditions)[]) {
    if (filters[key] === undefined) continue;
    if (key === "state" && filters.state === "unsuccessful") {
      predicates.push(
        "outcome IN ('failed', 'timed-out', 'canceled') AND coalesce(conclusion, '') NOT IN ('neutral', 'skipped')",
      );
      continue;
    }
    predicates.push(conditions[key]);
    args["$" + key] = filters[key];
  }
  if (filters.before) {
    predicates.push("(finished_at, job_id) < ($finished, $id)");
    args.$finished = filters.before.finishedAt;
    args.$id = filters.before.id;
  }
  const page = `SELECT job_id AS id, source, pipeline_name AS pipelineName, pipeline_slug AS pipelineSlug,
      repository, branch, build_number AS buildNumber, build_id AS buildId, label, web_url AS webUrl,
      CASE WHEN source = 'github' AND pull_number IS NOT NULL
        THEN 'https://github.com/' || repository || '/pull/' || pull_number END AS pullUrl,
      pool_id AS poolId, runner_id AS runnerId, size_label AS sizeLabel,
      runnable_at AS queuedAt, started_at AS startedAt, finished_at AS finishedAt,
      started_at - runnable_at AS waitMs, finished_at - started_at AS durationMs, outcome, exit_status AS exitStatus,
      conclusion, failed_step AS failedStep, signal, signal_reason AS signalReason, canceled_by AS canceledBy,
      ending_recorded AS endingRecorded,
      CASE WHEN outcome <> 'passed' THEN ${memoryKillsSql("analytics_jobs.job_id", "analytics_jobs.pool_id", "analytics_jobs.runner_id")} END AS memoryKills,
      CASE WHEN outcome = 'canceled' THEN ${magicKitesCancelSql("analytics_jobs.job_id", "analytics_jobs.pool_id")} END AS canceledInMagicKites
      FROM analytics_jobs ${predicates.length ? "WHERE " + predicates.join(" AND ") : ""}
      ORDER BY finished_at DESC, job_id DESC LIMIT $limit`;
  // Bound the page before looking up optional runner telemetry. A job ID alone
  // cannot identify the reporting runner or authorize its resource data.
  const sql = includePhases
    ? `SELECT page.*,
      j.pod_id AS podId, j.checkout_seconds * 1000 AS checkoutMs, j.artifact_seconds * 1000 AS artifactMs,
      r.connected_at AS connectedAt, r.duration_ms AS startupMs
    FROM (${page}) AS page
    LEFT JOIN job_resources j ON j.job_id = page.id AND j.runner_id = page.runnerId AND j.pool_id = page.poolId
    LEFT JOIN analytics_registrations r ON r.runner_id = page.runnerId AND r.pool_id = page.poolId
    ORDER BY page.finishedAt DESC, page.id DESC`
    : page;
  const [rows] = await store.runBatch([{ sql, args }]);
  const found = rows!.slice(0, pageSize);
  for (const row of found) {
    row.canceledInMagicKites = magicKitesCancel(row.canceledInMagicKites);
    row.endingRecorded = row.endingRecorded === 1;
  }
  const jobs = found as unknown as FinishedJob[];
  const last = jobs.at(-1);
  return {
    jobs,
    next:
      last && rows!.length > pageSize ? `${last.finishedAt}:${last.id}` : null,
  };
}

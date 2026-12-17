import type { BatchRunner } from "./batch.ts";
import type { PoolSelection } from "./contracts.ts";

export interface FinishedJob {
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
      started_at - runnable_at AS waitMs, finished_at - started_at AS durationMs, outcome, exit_status AS exitStatus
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
  const jobs = rows!.slice(0, pageSize) as unknown as FinishedJob[];
  const last = jobs.at(-1);
  return {
    jobs,
    next:
      last && rows!.length > pageSize ? `${last.finishedAt}:${last.id}` : null,
  };
}

import { labelKeys } from "./github-routes.ts";
import { guard, type BatchStatement } from "./batch.ts";

const day = 86_400_000;
export const maxAttempts = 8;

export function githubJobUrl(repository: string, run: unknown, job: unknown) {
  return `https://github.com/${repository}/actions/runs/${String(run)}/job/${String(job)}`;
}

/** A job's pull request, when the run lookup linked exactly one. */
export function githubPullUrl(repository: string, pull: unknown) {
  return pull == null
    ? null
    : `https://github.com/${repository}/pull/${String(pull)}`;
}

export function receipt(
  delivery: string,
  event: string,
  refresh?: number,
): BatchStatement[] {
  return [
    {
      sql: `DELETE FROM github_webhook_deliveries WHERE delivery_id IN (
              SELECT delivery_id FROM github_webhook_deliveries
              WHERE refresh_at IS NULL AND received_at < {{now}} - ${7 * day} ORDER BY received_at LIMIT 64)`,
    },
    {
      sql: `DELETE FROM github_jobs WHERE job_id IN (
              SELECT job_id FROM github_jobs WHERE received_at < {{now}} - ${400 * day} ORDER BY received_at LIMIT 64)`,
    },
    {
      sql: `INSERT INTO github_webhook_deliveries (delivery_id, event, received_at, installation_id, refresh_at)
            VALUES ($id, $event, {{now}}, $installation, CASE WHEN $installation IS NOT NULL THEN {{now}} END)
            ON CONFLICT DO NOTHING`,
      args: { $id: delivery, $event: event, $installation: refresh ?? null },
    },
    guard("github-duplicate", "changes() = 1"),
  ];
}

export interface RunMetadata {
  event: string;
  actor: string | null;
  triggeringActor: string | null;
}

export interface WorkflowJob {
  startedAt?: number | null;
  workflow?: string | null;
  branch?: string | null;
  label?: string | null;
  /** The step GitHub reported ending the job, for a job that didn't succeed. */
  failedStep?: string | null;
  statusAt: number | null;
  metadata?: RunMetadata;
  id: number;
  repository: number;
  installation: number;
  run: number;
  attempt: number | null;
  createdAt: number | null;
  labels: string[];
  status: string;
  conclusion: string | null;
  runnerName: string | null;
}

// The reserved magickites-issue-* label a job requests: NULL for none and
// '*' for several. Only issue_comment evidence depends on it.
const issueKey = (labels: string) =>
  `(SELECT CASE WHEN count(DISTINCT lower(value)) > 1 THEN '*' ELSE max(lower(value)) END
    FROM json_each(${labels}) WHERE lower(value) GLOB 'magickites-issue-*')`;

/** The issue number of a single valid reserved label: a positive decimal without leading zeros. */
export function issueTarget(key: unknown) {
  const match =
    typeof key === "string" &&
    /^magickites-issue-([1-9][0-9]{0,14})$/.exec(key);
  return match ? Number(match[1]) : null;
}

/** Both sources use the same attempt, timestamp and lifecycle guards. Ignore unchanged poll snapshots. */
export function recordJob(job: WorkflowJob): BatchStatement {
  const keys = labelKeys(job.labels);
  return {
    sql: `INSERT INTO github_jobs (job_id, repository_id, installation_id, run_id, run_attempt, created_at,
             started_at, completed_at, workflow, branch, label, failed_step, labels, label_keys, status, conclusion, runner_name, status_at, event, actor, triggering_actor,
             trigger_actor, trigger_association, is_fork, evidence_event, pull_number, head_repository, received_at, lookup_at)
          SELECT $job, r.repository_id, r.installation_id, $run, $attempt, $created,
                 $started, $completed, $workflow, $branch, $label, $failedStep, $labels, $keys, $status, $conclusion, $runner,
                 $at, coalesce($event, prior.event), coalesce($actor, prior.actor), coalesce($trigger, prior.triggering_actor),
                 prior.trigger_actor, prior.trigger_association, prior.is_fork, prior.evidence_event,
                 prior.pull_number, prior.head_repository, {{now}}, CASE WHEN coalesce($event, prior.event) IS NULL OR $created IS NULL THEN {{now}} END
          FROM github_repositories r JOIN github_installations USING (installation_id)
          LEFT JOIN github_jobs prior ON prior.job_id = (
            SELECT job_id FROM github_jobs WHERE repository_id = $repository AND installation_id = $installation
              AND run_id = $run AND run_attempt = $attempt AND event IS NOT NULL
              AND (evidence_event IS NOT 'issue_comment' OR ${issueKey("labels")} IS ${issueKey("$labels")})
            ORDER BY evidence_event IS NULL LIMIT 1)
          WHERE r.repository_id = $repository AND r.installation_id = $installation AND enabled = 1 AND suspended_at IS NULL
          ON CONFLICT(job_id) DO UPDATE SET
            received_at = excluded.received_at, status = excluded.status, direct_after = NULL,
            conclusion = CASE WHEN conclusion = 'expired' THEN excluded.conclusion ELSE coalesce(excluded.conclusion, conclusion) END,
            started_at = coalesce(excluded.started_at, started_at), completed_at = coalesce(excluded.completed_at, completed_at),
            workflow = coalesce(excluded.workflow, workflow), branch = coalesce(excluded.branch, branch), label = coalesce(excluded.label, label),
            failed_step = coalesce(excluded.failed_step, failed_step),
            status_at = coalesce(excluded.status_at, status_at),
            event = coalesce(excluded.event, event), actor = coalesce(excluded.actor, actor),
            triggering_actor = coalesce(excluded.triggering_actor, triggering_actor),
            lookup_at = CASE WHEN excluded.lookup_at IS NULL AND excluded.evidence_event IS NOT NULL THEN NULL ELSE lookup_at END,
            runner_name = coalesce(excluded.runner_name, runner_name), labels = excluded.labels, label_keys = excluded.label_keys,
            run_attempt = coalesce(run_attempt, excluded.run_attempt), created_at = coalesce(created_at, excluded.created_at)
          WHERE repository_id = excluded.repository_id AND installation_id = excluded.installation_id
            AND run_id = excluded.run_id AND (run_attempt IS NULL OR excluded.run_attempt IS NULL OR run_attempt = excluded.run_attempt)
            AND (status_at IS NULL OR excluded.status_at >= status_at
                 OR (excluded.status_at IS NULL AND (status <> excluded.status OR conclusion = 'expired')))
            AND (status = excluded.status OR status = 'waiting' OR excluded.status = 'completed'
                 OR ((status = 'queued' OR conclusion = 'expired') AND excluded.status = 'in_progress'))
            AND (status <> excluded.status OR status_at IS NOT excluded.status_at OR labels <> excluded.labels
                 OR (started_at IS NULL AND excluded.started_at IS NOT NULL)
                 OR (completed_at IS NULL AND excluded.completed_at IS NOT NULL)
                 OR (workflow IS NULL AND excluded.workflow IS NOT NULL)
                 OR (branch IS NULL AND excluded.branch IS NOT NULL) OR (label IS NULL AND excluded.label IS NOT NULL)
                 OR (failed_step IS NULL AND excluded.failed_step IS NOT NULL)
                 OR label_keys IS NOT excluded.label_keys
                 OR (direct_after IS NOT NULL AND excluded.status IN ('queued', 'in_progress'))
                 OR conclusion IS NOT coalesce(excluded.conclusion, conclusion)
                 OR runner_name IS NOT coalesce(excluded.runner_name, runner_name)
                 OR (run_attempt IS NULL AND excluded.run_attempt IS NOT NULL)
                 OR (created_at IS NULL AND excluded.created_at IS NOT NULL)
                 OR (event IS NULL AND excluded.event IS NOT NULL)
                 OR (actor IS NULL AND excluded.actor IS NOT NULL)
                 OR (triggering_actor IS NULL AND excluded.triggering_actor IS NOT NULL)) RETURNING lookup_at, evidence_event`,
    args: {
      $job: job.id,
      $repository: job.repository,
      $installation: job.installation,
      $run: job.run,
      $attempt: job.attempt,
      $started: job.startedAt ?? null,
      $completed: job.status === "completed" ? job.statusAt : null,
      $workflow: job.workflow ?? null,
      $branch: job.branch ?? null,
      $label: job.label ?? null,
      $failedStep: job.failedStep ?? null,
      $created: job.createdAt,
      $labels: JSON.stringify(job.labels),
      $keys: keys ? JSON.stringify(keys) : null,
      $status: job.status,
      $conclusion: job.conclusion,
      $runner: job.runnerName,
      $at: job.statusAt,
      $event: job.metadata?.event ?? null,
      $actor: job.metadata?.actor ?? null,
      $trigger: job.metadata?.triggeringActor ?? null,
    },
  };
}

// Keep the final reservation live until it expires, even if its manager crashes.
// The next pass records exhaustion without starting another provider request.
function reserve(kind: "lookup" | "refresh") {
  const attempts = kind + "_attempts";
  return `${kind}_at = CASE
            WHEN ${attempts} < ${maxAttempts - 1} THEN {{now}} + (60000 << ${attempts})
            WHEN ${attempts} = ${maxAttempts - 1} THEN {{now}} + 60000 END,
          ${kind}_failed_at = CASE WHEN ${attempts} >= ${maxAttempts} THEN {{now}} END,
          ${attempts} = min(${attempts} + 1, ${maxAttempts})`;
}

export const nextRefresh: BatchStatement = {
  sql: `UPDATE github_webhook_deliveries SET ${reserve("refresh")}
        WHERE delivery_id = (SELECT delivery_id FROM github_webhook_deliveries
          WHERE refresh_at <= {{now}} ORDER BY refresh_at LIMIT 1)
        RETURNING delivery_id, installation_id, refresh_at, refresh_attempts`,
};

const eligibleJobs = `FROM github_jobs j JOIN github_repositories r USING (repository_id, installation_id)
          JOIN github_installations USING (installation_id) WHERE enabled = 1 AND suspended_at IS NULL`;

// An older manager or a poll may have recorded the run without author evidence.
// Only request this extra lookup for jobs with a matching active pool.
export const schedulePolicy: BatchStatement = {
  sql: `UPDATE github_jobs SET lookup_at = {{now}}
        WHERE status IN ('queued', 'waiting') AND evidence_event IS NULL
          AND lookup_at IS NULL AND lookup_failed_at IS NULL
          AND EXISTS (SELECT 1 FROM github_open_routes g WHERE g.job_id = github_jobs.job_id AND g.pool_id IS NOT NULL)`,
};

export const nextJob: BatchStatement = {
  sql: `UPDATE github_jobs SET ${reserve("lookup")}
        WHERE job_id = (SELECT job_id ${eligibleJobs} AND lookup_at <= {{now}} ORDER BY lookup_at LIMIT 1)
        RETURNING job_id, repository_id, installation_id, run_id, run_attempt, created_at, lookup_at, lookup_attempts,
          ${issueKey("github_jobs.labels")} AS issue_key,
          EXISTS (SELECT 1 FROM github_open_routes g WHERE g.job_id = github_jobs.job_id
            AND g.pool_id IS NOT NULL) AS check_policy,
          (SELECT full_name FROM github_repositories WHERE repository_id = github_jobs.repository_id) AS repository`,
};

export const pendingWork: BatchStatement = {
  sql: `SELECT min(due) - {{now}} AS delay FROM (
          SELECT min(refresh_at) AS due FROM github_webhook_deliveries WHERE refresh_at IS NOT NULL
          UNION ALL SELECT min(lookup_at) AS due ${eligibleJobs} AND lookup_at IS NOT NULL)`,
};

export function refreshPending(
  delivery: string,
  attempt: number,
): BatchStatement {
  return {
    sql: `SELECT 1 FROM github_webhook_deliveries
          WHERE delivery_id = $id AND refresh_attempts = $attempt AND refresh_at IS NOT NULL`,
    args: { $id: delivery, $attempt: attempt },
  };
}

export function completeRun(
  repository: number,
  installation: number,
  job: number,
  run: number,
  details: RunMetadata & {
    attempt: number;
    createdAt: number;
    pullNumber?: number | null;
    headRepository?: string | null;
    /** The looked-up job's issue_key. Comment evidence only covers jobs requesting the same label. */
    issueKey?: string | null;
    evidence?: {
      actor: string | null;
      association: string | null;
      fork: boolean | null;
    };
  },
): BatchStatement {
  return {
    sql: `UPDATE github_jobs SET run_attempt = $attempt, event = $event, actor = $actor, triggering_actor = $trigger,
            trigger_actor = $author, trigger_association = $association, is_fork = $fork, evidence_event = $evidence,
            pull_number = $pull, head_repository = $head,
            created_at = CASE WHEN job_id = $job THEN $created ELSE created_at END, lookup_at = NULL
          WHERE repository_id = $repository AND installation_id = $installation AND run_id = $run AND lookup_at IS NOT NULL
            AND ((job_id = $job AND run_attempt IS NULL) OR (run_attempt = $attempt AND (job_id = $job OR created_at IS NOT NULL)))
            AND ($evidence IS NOT 'issue_comment' OR ${issueKey("labels")} IS $issueKey)
            AND EXISTS (SELECT 1 FROM github_repositories JOIN github_installations USING (installation_id)
              WHERE repository_id = $repository AND installation_id = $installation AND enabled = 1 AND suspended_at IS NULL)`,
    args: {
      $job: job,
      $run: run,
      $attempt: details.attempt,
      $repository: repository,
      $installation: installation,
      $author: details.evidence?.actor ?? null,
      $association: details.evidence?.association ?? null,
      $fork:
        details.evidence?.fork == null ? null : Number(details.evidence.fork),
      $evidence: details.evidence ? details.event : null,
      $issueKey: details.issueKey ?? null,
      $event: details.event,
      $actor: details.actor,
      $trigger: details.triggeringActor,
      $created: details.createdAt,
      $pull: details.pullNumber ?? null,
      $head: details.headRepository ?? null,
    },
  };
}

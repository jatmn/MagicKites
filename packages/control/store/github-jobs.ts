import { guard, type BatchStatement } from "./batch.ts";

export function receipt(delivery: string, event: string, refresh?: number): BatchStatement[] {
  return [
    { sql: `DELETE FROM github_webhook_deliveries WHERE delivery_id IN (
              SELECT delivery_id FROM github_webhook_deliveries WHERE received_at < {{now}} - 604800000 LIMIT 64)` },
    { sql: `INSERT INTO github_webhook_deliveries (delivery_id, event, received_at, installation_id, refresh_at)
            VALUES ($id, $event, {{now}}, $installation, CASE WHEN $installation IS NOT NULL THEN {{now}} END)
            ON CONFLICT DO NOTHING`, args: { $id: delivery, $event: event, $installation: refresh ?? null } },
    guard("github-duplicate", "changes() = 1"),
  ];
}

export interface WorkflowJob {
  id: number; repository: number; installation: number; run: number; attempt: number | null;
  createdAt: number | null; labels: string[]; status: string; conclusion: string | null; runnerName: string | null;
}

/** Eligibility and delivery uniqueness are checked in the same transaction as the job. */
export function recordJob(job: WorkflowJob): BatchStatement {
  return {
    sql: `INSERT INTO github_jobs (job_id, repository_id, installation_id, run_id, run_attempt, created_at,
             labels, status, conclusion, runner_name, event, actor, triggering_actor, lookup_at)
          SELECT $job, r.repository_id, r.installation_id, $run, $attempt, $created, $labels, $status, $conclusion, $runner,
                 prior.event, prior.actor, prior.triggering_actor,
                 CASE WHEN prior.event IS NULL OR $created IS NULL THEN {{now}} END
          FROM github_repositories r JOIN github_installations USING (installation_id)
          LEFT JOIN github_jobs prior ON prior.job_id = (
            SELECT job_id FROM github_jobs WHERE repository_id = $repository AND installation_id = $installation
              AND run_id = $run AND run_attempt = $attempt AND event IS NOT NULL LIMIT 1)
          WHERE r.repository_id = $repository AND r.installation_id = $installation AND enabled = 1 AND suspended_at IS NULL
          ON CONFLICT(job_id) DO UPDATE SET
            status = excluded.status, conclusion = coalesce(excluded.conclusion, conclusion),
            runner_name = coalesce(excluded.runner_name, runner_name), labels = excluded.labels,
            run_attempt = coalesce(run_attempt, excluded.run_attempt), created_at = coalesce(created_at, excluded.created_at)
          WHERE repository_id = excluded.repository_id AND installation_id = excluded.installation_id
            AND run_id = excluded.run_id AND (run_attempt IS NULL OR excluded.run_attempt IS NULL OR run_attempt = excluded.run_attempt)
            AND (status = excluded.status OR status = 'waiting' OR excluded.status = 'completed'
                 OR (status = 'queued' AND excluded.status = 'in_progress')) RETURNING lookup_at`,
    args: {
      $job: job.id, $repository: job.repository, $installation: job.installation, $run: job.run, $attempt: job.attempt,
      $created: job.createdAt, $labels: JSON.stringify(job.labels), $status: job.status,
      $conclusion: job.conclusion, $runner: job.runnerName,
    },
  };
}

// Reserve work before provider I/O. A crash or timeout leaves it eligible on a later manager pass.
export const nextRefresh: BatchStatement = {
  sql: `UPDATE github_webhook_deliveries SET refresh_at = {{now}} + 60000
        WHERE delivery_id = (SELECT delivery_id FROM github_webhook_deliveries
          WHERE refresh_at <= {{now}} ORDER BY refresh_at LIMIT 1)
        RETURNING delivery_id, installation_id`,
};

export const nextJob: BatchStatement = {
  sql: `UPDATE github_jobs SET lookup_at = {{now}} + (60000 << min(lookup_attempts, 6)), lookup_attempts = lookup_attempts + 1
        WHERE job_id = (SELECT job_id FROM github_jobs j JOIN github_repositories r USING (repository_id, installation_id)
          JOIN github_installations USING (installation_id)
          WHERE lookup_at <= {{now}} AND enabled = 1 AND suspended_at IS NULL ORDER BY lookup_at LIMIT 1)
        RETURNING job_id, repository_id, installation_id, run_id, run_attempt, created_at,
          (SELECT full_name FROM github_repositories WHERE repository_id = github_jobs.repository_id) AS repository`,
};

export const pendingWork: BatchStatement = {
  sql: `SELECT EXISTS (SELECT 1 FROM github_webhook_deliveries WHERE refresh_at IS NOT NULL)
           OR EXISTS (SELECT 1 FROM github_jobs WHERE lookup_at IS NOT NULL) AS pending`,
};

export function completeRun(repository: number, installation: number, job: number, run: number,
  details: { attempt: number; createdAt: number; event: string; actor: string | null; triggeringActor: string | null }): BatchStatement {
  return {
    sql: `UPDATE github_jobs SET run_attempt = $attempt, event = $event, actor = $actor, triggering_actor = $trigger,
            created_at = CASE WHEN job_id = $job THEN $created ELSE created_at END, lookup_at = NULL
          WHERE repository_id = $repository AND installation_id = $installation AND run_id = $run AND lookup_at IS NOT NULL
            AND ((job_id = $job AND run_attempt IS NULL) OR (run_attempt = $attempt AND (job_id = $job OR created_at IS NOT NULL)))
            AND EXISTS (SELECT 1 FROM github_repositories JOIN github_installations USING (installation_id)
              WHERE repository_id = $repository AND installation_id = $installation AND enabled = 1 AND suspended_at IS NULL)`,
    args: { $job: job, $run: run, $attempt: details.attempt, $repository: repository, $installation: installation,
      $event: details.event, $actor: details.actor, $trigger: details.triggeringActor, $created: details.createdAt },
  };
}

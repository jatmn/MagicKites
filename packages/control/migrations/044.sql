-- The run lookup links a job to at most one pull request in its own repository.
-- History keeps the number after the GitHub job row is pruned.
ALTER TABLE github_jobs ADD COLUMN pull_number INTEGER CHECK (pull_number > 0);
ALTER TABLE github_jobs ADD COLUMN head_repository TEXT;
ALTER TABLE analytics_jobs ADD COLUMN pull_number INTEGER;

DROP TRIGGER github_history;
CREATE TRIGGER github_history AFTER UPDATE OF actual_github_id ON runner_claims
WHEN NEW.actual_github_id IS NOT NULL
BEGIN INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, size_label, runnable_at, started_at, finished_at,
        outcome, source, pipeline_name, repository, branch, build_id, label, web_url, pull_number)
    SELECT 'github-' || j.job_id, r.runner_id, p.pool_id, p.region, r.size_label,
        CASE WHEN j.created_at BETWEEN 0 AND j.started_at THEN j.created_at END, j.started_at, j.completed_at,
        CASE j.conclusion WHEN 'success' THEN 'passed' WHEN 'timed_out' THEN 'timed-out'
          WHEN 'cancelled' THEN 'canceled' ELSE 'failed' END,
        'github', j.workflow, repo.full_name, j.branch, CAST(j.run_id AS TEXT), j.label,
        'https://github.com/' || repo.full_name || '/actions/runs/' || j.run_id || '/job/' || j.job_id, j.pull_number
    FROM github_jobs j JOIN github_repositories repo USING (repository_id)
      JOIN runners r ON r.runner_id = NEW.runner_id JOIN pools p ON p.pool_id = NEW.pool_id
    WHERE j.job_id = NEW.actual_github_id AND j.status = 'completed' AND j.conclusion IS NOT NULL
      AND j.started_at >= 0 AND j.completed_at >= j.started_at
    ON CONFLICT(job_id) DO NOTHING; END;

-- Name each part of the dispatch decision so the dashboard reports the same
-- blockers and label checks that withhold a registration. Both reservation
-- and final issuance use this live policy. GitHub can assign any queued job
-- requesting a subset of the registration's labels.
DROP VIEW github_dispatch;
CREATE VIEW github_dispatch AS
SELECT job_id, repository_id, pool_id, matched_labels, full_name, created_at, labels, unique_label,
    blockers, label_hold, (policy_result = 'allowed' AND label_hold IS NULL AND blockers = '[]') AS allowed
FROM (
    SELECT g.job_id, g.repository_id, g.pool_id, g.matched_labels, g.full_name, g.created_at, g.labels, g.policy_result,
        (SELECT value FROM json_each(g.labels) WHERE lower(value) GLOB 'magickites-job-?*') AS unique_label,
        (SELECT json_group_array(other.job_id) FROM github_jobs other WHERE other.repository_id = g.repository_id
          AND other.status = 'queued' AND other.job_id <> g.job_id
          AND (other.labels = j.labels OR NOT EXISTS (
            SELECT 1 FROM json_each(coalesce(other.label_keys, other.labels)) required
            WHERE NOT EXISTS (SELECT 1 FROM json_each(coalesce(j.label_keys, j.labels)) offered
                              WHERE required.value = offered.value COLLATE NOCASE)))
          AND (g.strict_fifo = 1 OR
            (other.labels <> j.labels AND (SELECT count(DISTINCT value COLLATE NOCASE)
                FROM json_each(coalesce(other.label_keys, other.labels))
                WHERE lower(value) NOT IN ('magickites-priority-high', 'magickites-priority-low')) < g.ordinary_count)
            OR NOT EXISTS (SELECT 1 FROM github_policy candidate WHERE candidate.job_id = other.job_id
                AND candidate.pool_id = g.pool_id AND candidate.policy_result = 'allowed'))) AS blockers,
        CASE WHEN (SELECT count(*) FROM json_each(g.labels) WHERE lower(value) GLOB 'magickites-job-*') <> g.strict_fifo
               THEN CASE WHEN g.strict_fifo = 1 THEN 'unique-label' ELSE 'reserved-label' END
             WHEN json_array_length(g.matched_labels) + g.strict_fifo > 100 THEN 'label-limit'
             WHEN g.strict_fifo = 1 AND NOT EXISTS (
               SELECT 1 FROM json_each(g.labels) WHERE lower(value) GLOB 'magickites-job-?*') THEN 'unique-label'
        END AS label_hold
    FROM github_policy g JOIN github_jobs j USING(job_id) WHERE g.status = 'queued'
);

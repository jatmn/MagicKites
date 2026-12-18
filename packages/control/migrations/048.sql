-- How a finished job ended, as its provider reported it. GitHub reports a
-- conclusion and its steps. Buildkite reports the signal that killed the
-- command, why the agent sent it, and who canceled the build. Collection now
-- sets ending_recorded on every row it writes. Older rows keep NULL there, so
-- the dashboard can say a detail wasn't recorded rather than not reported.
ALTER TABLE github_jobs ADD COLUMN failed_step TEXT;
ALTER TABLE analytics_jobs ADD COLUMN conclusion TEXT;
ALTER TABLE analytics_jobs ADD COLUMN failed_step TEXT;
ALTER TABLE analytics_jobs ADD COLUMN signal TEXT;
ALTER TABLE analytics_jobs ADD COLUMN signal_reason TEXT;
ALTER TABLE analytics_jobs ADD COLUMN canceled_by TEXT;
ALTER TABLE analytics_jobs ADD COLUMN ending_recorded INTEGER CHECK (ending_recorded = 1);

DROP TRIGGER github_history;
CREATE TRIGGER github_history AFTER UPDATE OF actual_github_id ON runner_claims
WHEN NEW.actual_github_id IS NOT NULL
BEGIN INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, size_label, runnable_at, started_at, finished_at,
        outcome, source, pipeline_name, repository, branch, build_id, label, web_url, pull_number, conclusion, failed_step,
        ending_recorded)
    SELECT 'github-' || j.job_id, r.runner_id, p.pool_id, p.region, r.size_label,
        CASE WHEN j.created_at BETWEEN 0 AND j.started_at THEN j.created_at END, j.started_at, j.completed_at,
        CASE j.conclusion WHEN 'success' THEN 'passed' WHEN 'timed_out' THEN 'timed-out'
          WHEN 'cancelled' THEN 'canceled' ELSE 'failed' END,
        'github', j.workflow, repo.full_name, j.branch, CAST(j.run_id AS TEXT), j.label,
        'https://github.com/' || repo.full_name || '/actions/runs/' || j.run_id || '/job/' || j.job_id, j.pull_number,
        j.conclusion, j.failed_step, 1
    FROM github_jobs j JOIN github_repositories repo USING (repository_id)
      JOIN runners r ON r.runner_id = NEW.runner_id JOIN pools p ON p.pool_id = NEW.pool_id
    WHERE j.job_id = NEW.actual_github_id AND j.status = 'completed' AND j.conclusion IS NOT NULL
      AND j.started_at >= 0 AND j.completed_at >= j.started_at
    ON CONFLICT(job_id) DO NOTHING; END;

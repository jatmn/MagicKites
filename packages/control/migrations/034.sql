ALTER TABLE github_repositories ADD COLUMN last_reconciled_at INTEGER;
ALTER TABLE github_repositories ADD COLUMN reconcile_etag TEXT;
ALTER TABLE github_repositories ADD COLUMN rate_limited_until INTEGER;
ALTER TABLE github_repositories ADD COLUMN reconcile_started_at INTEGER;
ALTER TABLE github_repositories ADD COLUMN reconcile_after INTEGER;

CREATE INDEX github_repositories_throttled ON github_repositories (installation_id, rate_limited_until)
    WHERE rate_limited_until IS NOT NULL;

-- Preserve the installation's request budget across manager handoffs.
CREATE TABLE github_poll_budget (
    installation_id INTEGER PRIMARY KEY REFERENCES github_installations(installation_id) ON DELETE CASCADE,
    next_at INTEGER NOT NULL,
    strikes INTEGER NOT NULL DEFAULT 0
) STRICT;

ALTER TABLE github_jobs ADD COLUMN status_at INTEGER;
ALTER TABLE github_jobs ADD COLUMN direct_after INTEGER;
UPDATE github_jobs SET status_at = created_at WHERE status IN ('queued', 'waiting');
CREATE INDEX github_jobs_open ON github_jobs (repository_id, installation_id, job_id) WHERE status <> 'completed';
CREATE INDEX github_jobs_expiry ON github_jobs (coalesce(created_at, received_at)) WHERE status = 'queued';

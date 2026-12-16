-- Only delivery metadata and normalized job fields are retained.
CREATE TABLE github_webhook_deliveries (
    delivery_id TEXT PRIMARY KEY,
    event TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    installation_id INTEGER,
    refresh_at INTEGER,
    refresh_attempts INTEGER NOT NULL DEFAULT 0,
    refresh_failed_at INTEGER
) STRICT;
CREATE INDEX github_deliveries_received ON github_webhook_deliveries (received_at) WHERE refresh_at IS NULL;
CREATE INDEX github_deliveries_due ON github_webhook_deliveries (refresh_at) WHERE refresh_at IS NOT NULL;

CREATE TABLE github_jobs (
    job_id INTEGER PRIMARY KEY,
    repository_id INTEGER NOT NULL REFERENCES github_repositories(repository_id) ON DELETE CASCADE,
    installation_id INTEGER NOT NULL,
    run_id INTEGER NOT NULL,
    run_attempt INTEGER,
    labels TEXT NOT NULL,
    created_at INTEGER,
    status TEXT NOT NULL CHECK (status IN ('waiting', 'queued', 'in_progress', 'completed')),
    conclusion TEXT,
    runner_name TEXT,
    event TEXT,
    actor TEXT,
    triggering_actor TEXT,
    received_at INTEGER NOT NULL,
    lookup_at INTEGER,
    lookup_failed_at INTEGER,
    lookup_attempts INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX github_jobs_run ON github_jobs (repository_id, run_id, run_attempt);
CREATE INDEX github_jobs_due ON github_jobs (lookup_at) WHERE lookup_at IS NOT NULL;
CREATE INDEX github_jobs_received ON github_jobs (received_at);

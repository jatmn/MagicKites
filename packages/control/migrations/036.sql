ALTER TABLE pools ADD COLUMN strict_fifo INTEGER NOT NULL DEFAULT 0 CHECK (strict_fifo IN (0, 1));
ALTER TABLE github_jobs ADD COLUMN started_at INTEGER;
ALTER TABLE github_jobs ADD COLUMN completed_at INTEGER;
ALTER TABLE github_jobs ADD COLUMN workflow TEXT;
ALTER TABLE github_jobs ADD COLUMN branch TEXT;
ALTER TABLE github_jobs ADD COLUMN label TEXT;

-- Assign receipt order once, even when run metadata or routing arrives later.
CREATE TABLE queue_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    github_id INTEGER UNIQUE REFERENCES github_jobs(job_id) ON DELETE CASCADE,
    buildkite_id TEXT UNIQUE,
    queue_key TEXT,
    pool_id TEXT REFERENCES pools(pool_id),
    arrived_at INTEGER,
    priority INTEGER,
    observed_at INTEGER,
    retry_after INTEGER,
    state TEXT CHECK (state IN ('waiting', 'running', 'expired', 'completed')),
    CHECK ((github_id IS NULL) <> (buildkite_id IS NULL))
) STRICT;
CREATE INDEX buildkite_receipts ON queue_receipts(pool_id, state, observed_at) WHERE buildkite_id IS NOT NULL;
INSERT INTO queue_receipts (github_id) SELECT job_id FROM github_jobs ORDER BY received_at, job_id;
CREATE TRIGGER github_receipt AFTER INSERT ON github_jobs
BEGIN INSERT INTO queue_receipts (github_id) VALUES (NEW.job_id); END;

CREATE TABLE runner_claims (
    claim_id TEXT PRIMARY KEY,
    runner_id TEXT NOT NULL REFERENCES runners(runner_id),
    job_id INTEGER NOT NULL REFERENCES queue_receipts(id) ON DELETE CASCADE,
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    repository_id INTEGER,
    claimed_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    dispatched_at INTEGER,
    wrapper_started_at INTEGER,
    finished_at INTEGER,
    released INTEGER NOT NULL DEFAULT 0 CHECK (released IN (0, 1)),
    jit_runner_id INTEGER,
    jit_runner_name TEXT UNIQUE,
    actual_github_id INTEGER
) STRICT;
CREATE UNIQUE INDEX one_order_per_runner ON runner_claims(runner_id) WHERE finished_at IS NULL;
CREATE UNIQUE INDEX one_reservation_per_job ON runner_claims(job_id)
    WHERE released = 0 AND actual_github_id IS NULL;
CREATE INDEX claims_by_job ON runner_claims(job_id);
CREATE INDEX queued_by_repository ON github_jobs(repository_id) WHERE status = 'queued';
CREATE INDEX claim_expiry ON runner_claims(expires_at) WHERE released = 0;

-- The wrapper can exit before the delivery arrives. Keep its registration
-- name to attribute late starts, even after the reservation has expired.
CREATE TRIGGER github_match_insert AFTER INSERT ON github_jobs
WHEN NEW.status IN ('in_progress', 'completed') AND NEW.runner_name IS NOT NULL
BEGIN UPDATE runner_claims SET actual_github_id = NEW.job_id, expires_at = max(expires_at, NEW.received_at + 60000)
    WHERE jit_runner_name = NEW.runner_name AND repository_id = NEW.repository_id
      AND dispatched_at IS NOT NULL AND coalesce(actual_github_id, NEW.job_id) = NEW.job_id; END;
CREATE TRIGGER github_match_update AFTER UPDATE OF status, runner_name ON github_jobs
WHEN NEW.status IN ('in_progress', 'completed') AND NEW.runner_name IS NOT NULL
BEGIN UPDATE runner_claims SET actual_github_id = NEW.job_id, expires_at = max(expires_at, NEW.received_at + 60000)
    WHERE jit_runner_name = NEW.runner_name AND repository_id = NEW.repository_id
      AND dispatched_at IS NOT NULL AND coalesce(actual_github_id, NEW.job_id) = NEW.job_id; END;

CREATE TRIGGER github_history AFTER UPDATE OF actual_github_id ON runner_claims
WHEN NEW.actual_github_id IS NOT NULL
BEGIN INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, size_label, runnable_at, started_at, finished_at,
        outcome, source, pipeline_name, repository, branch, build_id, label, web_url)
    SELECT 'github-' || j.job_id, r.runner_id, p.pool_id, p.region, r.size_label,
        CASE WHEN j.created_at BETWEEN 0 AND j.started_at THEN j.created_at END, j.started_at, j.completed_at,
        CASE j.conclusion WHEN 'success' THEN 'passed' WHEN 'timed_out' THEN 'timed-out'
          WHEN 'cancelled' THEN 'canceled' ELSE 'failed' END,
        'github', j.workflow, repo.full_name, j.branch, CAST(j.run_id AS TEXT), j.label,
        'https://github.com/' || repo.full_name || '/actions/runs/' || j.run_id || '/job/' || j.job_id
    FROM github_jobs j JOIN github_repositories repo USING (repository_id)
      JOIN runners r ON r.runner_id = NEW.runner_id JOIN pools p ON p.pool_id = NEW.pool_id
    WHERE j.job_id = NEW.actual_github_id AND j.status = 'completed' AND j.conclusion IS NOT NULL
      AND j.started_at >= 0 AND j.completed_at >= j.started_at
    ON CONFLICT(job_id) DO NOTHING; END;

-- Eligibility follows the same live route, installation and repository used
-- by the settings page. Keep unknown triggers and external work held until
-- the contributor policy can establish trust.
CREATE VIEW github_dispatch AS
SELECT g.job_id, g.repository_id, g.pool_id, g.matched_labels, g.full_name, g.created_at, g.labels,
    (SELECT value FROM json_each(g.labels) WHERE lower(value) GLOB 'magickites-job-?*') AS unique_label,
    (repo.private = 1 AND j.event IN ('push', 'schedule', 'workflow_dispatch')
      AND j.created_at IS NOT NULL AND j.direct_after IS NULL
      -- GitHub may give this runner any queued job requesting a subset of
      -- its labels. A held job or non-adopting strict workflow must block it.
      AND NOT EXISTS (
        SELECT 1 FROM github_jobs other WHERE other.repository_id = g.repository_id
          AND other.status = 'queued' AND other.job_id <> g.job_id
          AND (p.strict_fifo = 1 OR other.event IS NULL OR other.event NOT IN ('push', 'schedule', 'workflow_dispatch')
               OR other.direct_after IS NOT NULL OR other.created_at IS NULL
               -- A smaller subset routes elsewhere or has no route at all.
               OR (other.labels <> j.labels AND (SELECT count(DISTINCT value COLLATE NOCASE)
                 FROM json_each(coalesce(other.label_keys, other.labels))) < json_array_length(g.matched_labels)))
          AND NOT EXISTS (SELECT 1 FROM json_each(coalesce(other.label_keys, other.labels)) required
            WHERE NOT EXISTS (SELECT 1 FROM json_each(coalesce(j.label_keys, j.labels)) offered
                              WHERE required.value = offered.value COLLATE NOCASE)))
      AND (SELECT count(*) FROM json_each(g.labels) WHERE lower(value) GLOB 'magickites-job-*') = p.strict_fifo
      AND (p.strict_fifo = 0 OR (json_array_length(g.matched_labels) < 100 AND EXISTS (
        SELECT 1 FROM json_each(g.labels) WHERE lower(value) GLOB 'magickites-job-?*')))) AS allowed
FROM github_job_routes g JOIN github_jobs j USING(job_id)
JOIN github_repositories repo ON repo.repository_id = g.repository_id
JOIN pools p ON p.pool_id = g.pool_id;

-- A view keeps edits to routes and repository access immediately visible.
-- The same immutable receipt survives claim expiry and a different JIT match.
CREATE VIEW dispatch_queue AS
SELECT q.id, q.id AS received_seq, q.pool_id, 'buildkite' AS source, q.buildkite_id AS external_id,
    NULL AS repository_id, NULL AS labels_json, q.arrived_at, q.priority,
    CASE WHEN q.state = 'waiting' AND c.claim_id IS NOT NULL THEN 'claimed' ELSE q.state END AS state,
    c.runner_id
FROM queue_receipts q JOIN pools p USING (pool_id)
LEFT JOIN runner_claims c ON c.job_id = q.id AND c.released = 0 AND c.actual_github_id IS NULL
WHERE q.buildkite_id IS NOT NULL AND q.state IN ('waiting', 'running') AND q.queue_key = p.queue_key
    AND p.routing_backend = 'shared' AND p.archived_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM pools other WHERE other.queue_key = p.queue_key AND other.pool_id <> p.pool_id AND other.archived_at IS NULL)
UNION ALL
SELECT q.id, q.id, g.pool_id, 'github', CAST(g.job_id AS TEXT), g.repository_id,
    CASE WHEN g.unique_label IS NULL THEN g.matched_labels ELSE json_insert(g.matched_labels, '$[#]', g.unique_label) END,
    g.created_at, 0, CASE WHEN c.claim_id IS NOT NULL THEN 'claimed' WHEN g.allowed THEN 'waiting' ELSE 'approval' END,
    c.runner_id
FROM github_dispatch g JOIN queue_receipts q ON q.github_id = g.job_id
LEFT JOIN runner_claims c ON c.job_id = q.id AND c.released = 0 AND c.actual_github_id IS NULL;

CREATE VIEW routed_jobs AS
SELECT * FROM dispatch_queue
UNION ALL
SELECT q.id, q.id, c.pool_id, 'github', CAST(j.job_id AS TEXT), j.repository_id, j.labels, j.created_at, 0,
    CASE WHEN j.status = 'in_progress' THEN 'running' WHEN j.conclusion = 'cancelled' THEN 'cancelled' ELSE 'completed' END,
    c.runner_id
FROM runner_claims c JOIN github_jobs j ON j.job_id = c.actual_github_id
JOIN queue_receipts q ON q.github_id = j.job_id;

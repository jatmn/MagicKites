-- NULL inherits the repository visibility default. Repository overrides win.
ALTER TABLE pools ADD COLUMN fork_policy TEXT
    CHECK (fork_policy IN ('block-forks', 'contributors-only', 'require-approval', 'allow-all'));
ALTER TABLE github_jobs ADD COLUMN trigger_actor TEXT;
ALTER TABLE github_jobs ADD COLUMN trigger_association TEXT;
ALTER TABLE github_jobs ADD COLUMN is_fork INTEGER CHECK (is_fork IN (0, 1));
ALTER TABLE github_jobs ADD COLUMN evidence_event TEXT;

-- An approval cannot follow a job to another pool or a new receipt after removal.
-- Rejections must survive repository removal and rediscovery.
CREATE TABLE github_approvals (
    receipt_id INTEGER NOT NULL REFERENCES queue_receipts(id) ON DELETE CASCADE,
    pool_id TEXT NOT NULL,
    approved_by INTEGER NOT NULL,
    approved_at INTEGER NOT NULL,
    PRIMARY KEY (receipt_id, pool_id)
) STRICT;
CREATE TABLE github_rejections (
    job_id INTEGER PRIMARY KEY,
    rejected_by INTEGER NOT NULL,
    rejected_at INTEGER NOT NULL
) STRICT;

-- Reuse the same label matching for waiting and queued jobs. Keep waiting
-- jobs out of the existing registration, unrouted and dispatch interfaces.
DROP VIEW routed_jobs;
DROP VIEW github_dispatch;
DROP VIEW github_job_routes;
CREATE INDEX github_jobs_missing_evidence ON github_jobs(job_id)
    WHERE status IN ('queued', 'waiting') AND evidence_event IS NULL AND lookup_at IS NULL AND lookup_failed_at IS NULL;
CREATE INDEX github_jobs_open_routes ON github_jobs(job_id) WHERE status IN ('queued', 'waiting');
CREATE VIEW github_open_routes AS
WITH queued AS (
    SELECT jobs.*, EXISTS (
        SELECT 1 FROM json_each(jobs.labels)
        WHERE lower(value) GLOB 'ubuntu-*' OR lower(value) GLOB 'windows-*'
           OR lower(value) GLOB 'macos-*' OR lower(value) GLOB 'xcode-*'
    ) AS hosted
    FROM github_jobs jobs WHERE jobs.status IN ('queued', 'waiting')
)
SELECT j.status, j.job_id, j.run_id, j.run_attempt, j.repository_id, j.installation_id, j.labels, j.created_at, j.received_at,
       r.full_name, matched.pool_id, matched.labels_json AS matched_labels, j.hosted,
       CASE WHEN matched.pool_id IS NULL THEN 'unrouted' ELSE 'routed' END AS routing
FROM queued j
JOIN github_repositories r USING (repository_id, installation_id)
JOIN github_installations i USING (installation_id)
LEFT JOIN pool_label_route_settings matched ON matched.rowid = CASE WHEN NOT j.hosted THEN (
    SELECT route.route_id FROM pool_label_routes route
    -- Each configured set contains distinct labels. A subset with the same
    -- size as the job's ordinary label set also covers every requested label.
    WHERE json_array_length(route.labels_json) = (
        SELECT count(DISTINCT value COLLATE NOCASE) FROM json_each(coalesce(j.label_keys, j.labels))
        WHERE lower(value) NOT GLOB 'magickites-job-*')
      AND (NOT EXISTS (SELECT 1 FROM pool_repositories allow WHERE allow.pool_id = route.pool_id)
           OR EXISTS (SELECT 1 FROM pool_repositories allow
                      WHERE allow.pool_id = route.pool_id AND allow.repository_id = j.repository_id))
      AND NOT EXISTS (
          SELECT 1 FROM json_each(coalesce(route.label_keys, route.labels_json)) required
          WHERE NOT EXISTS (SELECT 1 FROM json_each(coalesce(j.label_keys, j.labels)) requested
                            WHERE requested.value = required.value COLLATE NOCASE))
    ORDER BY route.position, route.pool_id, route.ordinal LIMIT 1
) END
WHERE r.enabled = 1 AND i.suspended_at IS NULL;

CREATE VIEW github_job_routes AS
SELECT job_id, run_id, run_attempt, repository_id, installation_id, labels, created_at, received_at,
       full_name, pool_id, matched_labels, hosted, routing
FROM github_open_routes WHERE status = 'queued';

CREATE VIEW github_policy AS
WITH inputs AS (
    SELECT g.*, p.strict_fifo, j.event AS trigger_event, j.trigger_actor, j.trigger_association, j.is_fork,
        j.direct_after, j.evidence_event, j.lookup_failed_at,
        coalesce(r.fork_policy_override, p.fork_policy,
            CASE WHEN r.private THEN 'contributors-only' ELSE 'block-forks' END) AS policy,
        a.approved_by, a.approved_at, x.rejected_by, x.rejected_at
    FROM github_open_routes g JOIN github_jobs j USING (job_id)
    JOIN pools p ON p.pool_id = g.pool_id
    JOIN github_repositories r ON r.repository_id = g.repository_id
    JOIN queue_receipts q ON q.github_id = g.job_id
    LEFT JOIN github_approvals a ON a.receipt_id = q.id AND a.pool_id = g.pool_id
    LEFT JOIN github_rejections x ON x.job_id = g.job_id
)
SELECT *, CASE
    WHEN status = 'waiting' THEN 'github-waiting'
    WHEN rejected_at IS NOT NULL THEN 'rejected'
    WHEN direct_after IS NOT NULL THEN 'stale'
    WHEN created_at IS NULL OR trigger_event IS NULL OR trigger_event IS NOT evidence_event
        THEN CASE WHEN lookup_failed_at IS NULL THEN 'checking' ELSE 'unverified' END
    WHEN policy = 'allow-all' THEN 'allowed'
    WHEN policy = 'block-forks' THEN CASE WHEN is_fork = 0 THEN 'allowed' ELSE 'blocked-fork' END
    WHEN policy = 'contributors-only' THEN CASE
        WHEN trigger_association IN ('OWNER','MEMBER','COLLABORATOR') THEN 'allowed' ELSE 'blocked-actor' END
    WHEN policy = 'require-approval' THEN CASE
        WHEN approved_at IS NOT NULL OR (is_fork = 0 AND trigger_association IN ('OWNER','MEMBER','COLLABORATOR'))
        THEN 'allowed' ELSE 'needs-approval' END
    ELSE 'unverified' END AS policy_result
FROM inputs;

-- Both reservation and final issuance use this live policy. GitHub can
-- assign any queued job requesting a subset of the registration's labels.
CREATE VIEW github_dispatch AS
SELECT g.job_id, g.repository_id, g.pool_id, g.matched_labels, g.full_name, g.created_at, g.labels,
    (SELECT value FROM json_each(g.labels) WHERE lower(value) GLOB 'magickites-job-?*') AS unique_label,
    (g.policy_result = 'allowed' AND NOT EXISTS (
        SELECT 1 FROM github_jobs other WHERE other.repository_id = g.repository_id
          AND other.status = 'queued' AND other.job_id <> g.job_id
          AND (other.labels = j.labels OR NOT EXISTS (
            SELECT 1 FROM json_each(coalesce(other.label_keys, other.labels)) required
            WHERE NOT EXISTS (SELECT 1 FROM json_each(coalesce(j.label_keys, j.labels)) offered
                              WHERE required.value = offered.value COLLATE NOCASE)))
          AND (g.strict_fifo = 1 OR
            (other.labels <> j.labels AND (SELECT count(DISTINCT value COLLATE NOCASE)
                FROM json_each(coalesce(other.label_keys, other.labels))) < json_array_length(g.matched_labels))
            OR NOT EXISTS (SELECT 1 FROM github_policy candidate WHERE candidate.job_id = other.job_id
                AND candidate.pool_id = g.pool_id AND candidate.policy_result = 'allowed')))
      AND (SELECT count(*) FROM json_each(g.labels) WHERE lower(value) GLOB 'magickites-job-*') = g.strict_fifo
      AND (g.strict_fifo = 0 OR (json_array_length(g.matched_labels) < 100 AND EXISTS (
        SELECT 1 FROM json_each(g.labels) WHERE lower(value) GLOB 'magickites-job-?*')))) AS allowed
FROM github_policy g JOIN github_jobs j USING(job_id) WHERE g.status = 'queued';

CREATE VIEW routed_jobs AS
WITH jobs AS (
    SELECT * FROM dispatch_queue
    UNION ALL
    SELECT q.id, q.id, g.pool_id, 'github', CAST(g.job_id AS TEXT), g.repository_id, g.labels, g.created_at, 0,
        'github-waiting', NULL
    FROM github_policy g JOIN queue_receipts q ON q.github_id = g.job_id WHERE g.status = 'waiting'
    UNION ALL
    SELECT q.id, q.id, c.pool_id, 'github', CAST(j.job_id AS TEXT), j.repository_id, j.labels, j.created_at, 0,
        CASE WHEN j.status = 'in_progress' THEN 'running' WHEN j.conclusion = 'cancelled' THEN 'cancelled' ELSE 'completed' END,
        c.runner_id
    FROM runner_claims c JOIN github_jobs j ON j.job_id = c.actual_github_id
    JOIN queue_receipts q ON q.github_id = j.job_id
)
SELECT jobs.*, j.event AS trigger_event, j.trigger_actor, j.trigger_association, j.is_fork,
    g.policy_result, a.approved_by, a.approved_at, x.rejected_by, x.rejected_at
FROM jobs JOIN queue_receipts q ON q.id = jobs.id
LEFT JOIN github_jobs j ON j.job_id = q.github_id
LEFT JOIN github_policy g ON g.job_id = q.github_id AND g.pool_id = jobs.pool_id
LEFT JOIN github_approvals a ON a.receipt_id = q.id AND a.pool_id = jobs.pool_id
LEFT JOIN github_rejections x ON x.job_id = q.github_id;

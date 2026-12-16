CREATE TABLE pool_label_routes (
    pool_id TEXT NOT NULL REFERENCES pools(pool_id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position >= 0),
    ordinal INTEGER NOT NULL DEFAULT 0 CHECK (ordinal >= 0),
    labels_json TEXT NOT NULL DEFAULT '["self-hosted","linux","x64","magickites"]'
        CHECK (json_type(labels_json) = 'array' AND json_array_length(labels_json) BETWEEN 1 AND 100),
    label_keys TEXT,
    PRIMARY KEY (pool_id, ordinal)
) STRICT;

CREATE INDEX pool_label_routes_priority ON pool_label_routes
    (json_array_length(labels_json) DESC, position, pool_id, ordinal);

-- Keep the selected IDs when GitHub removes repositories. Cascading the last
-- selection would silently turn a restricted pool into an unrestricted one.
CREATE TABLE pool_repositories (
    pool_id TEXT NOT NULL REFERENCES pools(pool_id) ON DELETE CASCADE,
    repository_id INTEGER NOT NULL CHECK (repository_id > 0),
    PRIMARY KEY (pool_id, repository_id)
) STRICT;

INSERT INTO pool_label_routes (pool_id, position)
SELECT pool_id, 100 FROM pools WHERE routing_backend IN ('github', 'shared');

CREATE TRIGGER github_pool_created AFTER INSERT ON pools
WHEN NEW.routing_backend IN ('github', 'shared')
BEGIN INSERT INTO pool_label_routes (pool_id, position) VALUES (NEW.pool_id, 100); END;

CREATE TRIGGER github_pool_enabled AFTER UPDATE OF routing_backend ON pools
WHEN OLD.routing_backend = 'buildkite' AND NEW.routing_backend <> 'buildkite'
BEGIN INSERT INTO pool_label_routes (pool_id, position) VALUES (NEW.pool_id, 100); END;

CREATE TRIGGER github_pool_disabled AFTER UPDATE OF routing_backend ON pools
WHEN NEW.routing_backend = 'buildkite' AND OLD.routing_backend <> 'buildkite'
BEGIN DELETE FROM pool_label_routes WHERE pool_id = NEW.pool_id; END;

-- SQLite NOCASE handles ASCII. Retain folded matching keys for non-ASCII
-- labels alongside the original strings used for presentation and registration.
ALTER TABLE github_jobs ADD COLUMN label_keys TEXT;
CREATE INDEX github_jobs_queued ON github_jobs (job_id) WHERE status = 'queued';

-- Derive the decision from one current snapshot. An installation revocation,
-- archive or route edit affects queued jobs without rewriting the job ledger.
CREATE VIEW github_job_routes AS
SELECT j.job_id, j.run_id, j.run_attempt, j.repository_id, j.installation_id, j.labels, j.created_at, j.received_at,
       r.full_name, matched.pool_id, matched.labels_json AS matched_labels,
       CASE WHEN matched.pool_id IS NULL THEN 'unrouted' ELSE 'routed' END AS routing
FROM github_jobs j
JOIN github_repositories r USING (repository_id, installation_id)
JOIN github_installations i USING (installation_id)
LEFT JOIN pool_label_routes matched ON matched.rowid = CASE WHEN NOT EXISTS (
    SELECT 1 FROM json_each(j.labels)
    WHERE lower(value) GLOB 'ubuntu-*' OR lower(value) GLOB 'windows-*'
       OR lower(value) GLOB 'macos-*' OR lower(value) GLOB 'xcode-*'
) THEN (
    SELECT route.rowid FROM pool_label_routes route JOIN pools p USING (pool_id)
    WHERE p.archived_at IS NULL AND p.routing_backend IN ('github', 'shared')
      AND (NOT EXISTS (SELECT 1 FROM pool_repositories allow WHERE allow.pool_id = route.pool_id)
           OR EXISTS (SELECT 1 FROM pool_repositories allow
                      WHERE allow.pool_id = route.pool_id AND allow.repository_id = j.repository_id))
      AND NOT EXISTS (
          SELECT 1 FROM json_each(coalesce(route.label_keys, route.labels_json)) required
          WHERE NOT EXISTS (SELECT 1 FROM json_each(coalesce(j.label_keys, j.labels)) requested
                            WHERE requested.value = required.value COLLATE NOCASE))
    ORDER BY json_array_length(route.labels_json) DESC, route.position, route.pool_id, route.ordinal LIMIT 1
) END
WHERE j.status = 'queued' AND r.enabled = 1 AND i.suspended_at IS NULL;

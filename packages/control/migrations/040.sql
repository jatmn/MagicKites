ALTER TABLE pools ADD COLUMN priority_enabled INTEGER NOT NULL DEFAULT 0 CHECK (priority_enabled IN (0, 1));
ALTER TABLE pools ADD COLUMN honor_buildkite_priority INTEGER NOT NULL DEFAULT 0 CHECK (honor_buildkite_priority IN (0, 1));
ALTER TABLE pools ADD COLUMN priority_aging_minutes INTEGER CHECK (priority_aging_minutes > 0);

-- Keep the observed Buildkite priority intact across manual moves and refreshes.
-- A change of route must not apply a manager's override in a different pool.
ALTER TABLE queue_receipts ADD COLUMN manual_pool_id TEXT REFERENCES pools(pool_id);
ALTER TABLE queue_receipts ADD COLUMN manual_priority INTEGER;
ALTER TABLE queue_receipts ADD COLUMN priority_set_by INTEGER;
-- A move borrows the target's FIFO position. Signed offsets place manual
-- entries on either side of it without changing receipt or provider facts.
ALTER TABLE queue_receipts ADD COLUMN manual_order_at INTEGER;
ALTER TABLE queue_receipts ADD COLUMN manual_order_seq INTEGER;
ALTER TABLE queue_receipts ADD COLUMN manual_offset INTEGER;
CREATE INDEX manual_receipt_order ON queue_receipts(manual_pool_id, manual_order_seq)
    WHERE manual_pool_id IS NOT NULL;

DROP VIEW github_dispatch;
DROP VIEW github_open_routes;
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
       r.full_name, matched.pool_id, json_array_length(matched.labels_json) AS ordinary_count,
       -- Pool matching ignores priority labels. GitHub still requires them on the runner.
       (SELECT json_group_array(value) FROM (
           SELECT value FROM json_each(matched.labels_json)
           UNION ALL
           SELECT DISTINCT lower(value) FROM json_each(j.labels)
           WHERE lower(value) IN ('magickites-priority-high', 'magickites-priority-low')
       )) AS matched_labels, j.hosted,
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
        WHERE lower(value) NOT GLOB 'magickites-job-*'
          AND lower(value) NOT IN ('magickites-priority-high', 'magickites-priority-low'))
      -- An old route with a newly reserved label cannot mask a missing ordinary label.
      AND NOT EXISTS (SELECT 1 FROM json_each(route.labels_json)
                      WHERE lower(value) IN ('magickites-priority-high', 'magickites-priority-low'))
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
                FROM json_each(coalesce(other.label_keys, other.labels))
                WHERE lower(value) NOT IN ('magickites-priority-high', 'magickites-priority-low')) < g.ordinary_count)
            OR NOT EXISTS (SELECT 1 FROM github_policy candidate WHERE candidate.job_id = other.job_id
                AND candidate.pool_id = g.pool_id AND candidate.policy_result = 'allowed')))
      AND (SELECT count(*) FROM json_each(g.labels) WHERE lower(value) GLOB 'magickites-job-*') = g.strict_fifo
      AND json_array_length(g.matched_labels) + g.strict_fifo <= 100
      AND (g.strict_fifo = 0 OR EXISTS (
        SELECT 1 FROM json_each(g.labels) WHERE lower(value) GLOB 'magickites-job-?*'))) AS allowed
FROM github_policy g JOIN github_jobs j USING(job_id) WHERE g.status = 'queued';

-- Resolve automatic inputs once per receipt. Keep the much larger history
-- of actual GitHub matches out of the query that assigns a waiting job.
CREATE VIEW receipt_priorities AS
SELECT q.*, (SELECT max(CASE lower(value) WHEN 'magickites-priority-high' THEN 1
                     WHEN 'magickites-priority-low' THEN -1 END)
             FROM json_each(g.labels)) AS label_priority
FROM queue_receipts q LEFT JOIN github_jobs g ON g.job_id = q.github_id;

CREATE VIEW queue_priorities AS
SELECT j.id, j.received_seq, j.pool_id, j.source, j.external_id, j.repository_id, j.labels_json,
       j.arrived_at, j.state, j.runner_id, p.priority_enabled,
       CASE WHEN p.priority_enabled AND q.manual_pool_id = j.pool_id THEN q.manual_order_at ELSE j.arrived_at END AS order_at,
       CASE WHEN p.priority_enabled AND q.manual_pool_id = j.pool_id THEN q.manual_order_seq ELSE j.received_seq END AS order_seq,
       CASE WHEN p.priority_enabled AND q.manual_pool_id = j.pool_id THEN q.manual_offset ELSE 0 END AS order_offset,
       -- Age the chosen position once. Keep arrived_at for actual wait measurements.
       CASE WHEN p.priority_enabled AND j.state = 'waiting'
         THEN (CASE WHEN q.manual_pool_id = j.pool_id THEN q.manual_order_at ELSE j.arrived_at END)
              + p.priority_aging_minutes * 60000 END AS age_at,
       CASE WHEN p.priority_enabled AND q.manual_pool_id = j.pool_id THEN q.priority_set_by END AS priority_set_by,
       CASE WHEN NOT p.priority_enabled THEN 0
         WHEN q.manual_pool_id = j.pool_id THEN q.manual_priority
         WHEN j.source = 'buildkite' AND p.honor_buildkite_priority THEN coalesce(q.priority, 0)
         ELSE coalesce(q.label_priority, 0) END AS base_priority,
       CASE WHEN NOT p.priority_enabled THEN 'default'
         WHEN q.manual_pool_id = j.pool_id THEN 'manual'
         WHEN j.source = 'buildkite' AND p.honor_buildkite_priority THEN 'buildkite'
         WHEN q.label_priority IS NOT NULL THEN 'label' ELSE 'default' END AS priority_source
FROM dispatch_queue j JOIN pools p USING (pool_id) JOIN receipt_priorities q ON q.id = j.id;

DROP VIEW routed_jobs;
-- Match the production databaseTime expression. Direct view queries use
-- database time even when a local adapter injects a test clock.
CREATE VIEW routed_jobs AS
WITH jobs AS (
    SELECT id, received_seq, pool_id, source, external_id, repository_id, labels_json, arrived_at,
           base_priority + coalesce(CAST(unixepoch('subsec') * 1000 AS INTEGER) > age_at, 0) AS priority,
           state, runner_id, priority_source, priority_set_by
    FROM queue_priorities
    UNION ALL
    SELECT q.id, q.id, g.pool_id, 'github', CAST(g.job_id AS TEXT), g.repository_id, g.labels, g.created_at,
        CASE WHEN p.priority_enabled THEN coalesce(q.label_priority, 0) ELSE 0 END, 'github-waiting', NULL,
        CASE WHEN p.priority_enabled AND q.label_priority IS NOT NULL THEN 'label' ELSE 'default' END, NULL
    FROM github_policy g JOIN receipt_priorities q ON q.github_id = g.job_id JOIN pools p ON p.pool_id = g.pool_id
    WHERE g.status = 'waiting'
    UNION ALL
    SELECT q.id, q.id, c.pool_id, 'github', CAST(j.job_id AS TEXT), j.repository_id, j.labels, j.created_at,
        CASE WHEN NOT p.priority_enabled THEN 0 WHEN q.manual_pool_id = c.pool_id THEN q.manual_priority
             ELSE coalesce(q.label_priority, 0) END,
        CASE WHEN j.status = 'in_progress' THEN 'running' WHEN j.conclusion = 'cancelled' THEN 'cancelled' ELSE 'completed' END,
        c.runner_id,
        CASE WHEN NOT p.priority_enabled THEN 'default' WHEN q.manual_pool_id = c.pool_id THEN 'manual'
             WHEN q.label_priority IS NOT NULL THEN 'label' ELSE 'default' END,
        CASE WHEN p.priority_enabled AND q.manual_pool_id = c.pool_id THEN q.priority_set_by END
    FROM runner_claims c JOIN github_jobs j ON j.job_id = c.actual_github_id
    JOIN receipt_priorities q ON q.github_id = j.job_id JOIN pools p ON p.pool_id = c.pool_id
)
SELECT jobs.id, jobs.received_seq, jobs.pool_id, jobs.source, jobs.external_id, jobs.repository_id,
    jobs.labels_json, jobs.arrived_at, jobs.priority, jobs.state, jobs.runner_id,
    j.event AS trigger_event, j.trigger_actor, j.trigger_association, j.is_fork,
    g.policy_result, a.approved_by, a.approved_at, x.rejected_by, x.rejected_at,
    jobs.priority_source, jobs.priority_set_by,
    CASE WHEN jobs.priority_source = 'manual' THEN q.manual_order_at ELSE jobs.arrived_at END AS order_at,
    CASE WHEN jobs.priority_source = 'manual' THEN q.manual_order_seq ELSE jobs.received_seq END AS order_seq,
    CASE WHEN jobs.priority_source = 'manual' THEN q.manual_offset ELSE 0 END AS order_offset
FROM jobs JOIN queue_receipts q ON q.id = jobs.id
LEFT JOIN github_jobs j ON j.job_id = q.github_id
LEFT JOIN github_policy g ON g.job_id = q.github_id AND g.pool_id = jobs.pool_id
LEFT JOIN github_approvals a ON a.receipt_id = q.id AND a.pool_id = jobs.pool_id
LEFT JOIN github_rejections x ON x.job_id = q.github_id;

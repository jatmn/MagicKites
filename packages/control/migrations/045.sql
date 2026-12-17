-- A comment workflow names its target with a reserved magickites-issue-* label.
-- Like priority labels, pool matching ignores it and the registration offers it.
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
       -- Pool matching ignores priority and issue labels. GitHub still requires them on the runner.
       (SELECT json_group_array(value) FROM (
           SELECT value FROM json_each(matched.labels_json)
           UNION ALL
           SELECT DISTINCT lower(value) FROM json_each(j.labels)
           WHERE lower(value) IN ('magickites-priority-high', 'magickites-priority-low')
              OR lower(value) GLOB 'magickites-issue-*'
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
        WHERE lower(value) NOT GLOB 'magickites-job-*' AND lower(value) NOT GLOB 'magickites-issue-*'
          AND lower(value) NOT IN ('magickites-priority-high', 'magickites-priority-low'))
      -- An old route with a newly reserved label cannot mask a missing ordinary label.
      AND NOT EXISTS (SELECT 1 FROM json_each(route.labels_json)
                      WHERE lower(value) IN ('magickites-priority-high', 'magickites-priority-low')
                         OR lower(value) GLOB 'magickites-issue-*')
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

-- 044's dispatch decision. An issue label never makes another job's ordinary
-- label set larger, so it cannot exempt that job from holding a registration.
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
                WHERE lower(value) NOT IN ('magickites-priority-high', 'magickites-priority-low')
                  AND lower(value) NOT GLOB 'magickites-issue-*') < g.ordinary_count)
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

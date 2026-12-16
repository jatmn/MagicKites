-- Record each runner's effective size label at start so analytics and usage history survive pool resizes.
ALTER TABLE runners ADD COLUMN size_label TEXT;
ALTER TABLE analytics_samples ADD COLUMN size_label TEXT;
ALTER TABLE analytics_jobs ADD COLUMN size_label TEXT;

-- Backfill runners.size_label from recorded resource_limits_json (supporting both canonical
-- cpuMillis and legacy cpuCores keys, paired with memoryMiB). Rows with no recorded limits
-- remain NULL and are reported as 'Unknown' rather than mislabeled as a preset or default.
UPDATE runners
SET size_label = (
  WITH parsed AS (
    SELECT
      coalesce(
        CASE WHEN json_type(resource_limits_json, '$.cpuMillis') IN ('integer', 'real')
          THEN CAST(round(json_extract(resource_limits_json, '$.cpuMillis')) AS INTEGER) END,
        CASE WHEN json_type(resource_limits_json, '$.cpuCores') IN ('integer', 'real')
          THEN CAST(round(json_extract(resource_limits_json, '$.cpuCores') * 1000.0) AS INTEGER) END
      ) AS cpu_millis,
      CASE WHEN json_type(resource_limits_json, '$.memoryMiB') IN ('integer', 'real')
        THEN CAST(round(json_extract(resource_limits_json, '$.memoryMiB')) AS INTEGER) END AS mem_mib
  ),
  formatted AS (
    SELECT
      cpu_millis,
      mem_mib,
      CASE
        WHEN cpu_millis IS NULL THEN NULL
        WHEN cpu_millis % 1000 = 0 THEN CAST(cpu_millis / 1000 AS TEXT) || ' vCPU'
        ELSE rtrim(rtrim(printf('%.3f', cpu_millis / 1000.0), '0'), '.') || ' vCPU'
      END AS cpu_label,
      CASE
        WHEN mem_mib IS NULL THEN NULL
        WHEN mem_mib >= 1024 AND mem_mib % 1024 = 0 THEN CAST(mem_mib / 1024 AS TEXT) || ' GiB'
        WHEN mem_mib >= 1024 AND mem_mib % 256 = 0
          THEN rtrim(rtrim(printf('%.2f', mem_mib / 1024.0), '0'), '.') || ' GiB'
        WHEN mem_mib >= 1024
          THEN CAST(mem_mib AS TEXT) || ' MiB (' || printf('%.1f', mem_mib / 1024.0) || ' GiB)'
        ELSE CAST(mem_mib AS TEXT) || ' MiB'
      END AS mem_label
    FROM parsed
  )
  SELECT CASE
    WHEN cpu_millis = 1000 AND mem_mib = 5120 THEN 'Slim · 1 vCPU / 5 GiB'
    WHEN cpu_millis = 2000 AND mem_mib = 8192 THEN 'Standard · 2 vCPU / 8 GiB'
    WHEN cpu_millis = 4000 AND mem_mib = 16384 THEN 'Large · 4 vCPU / 16 GiB'
    WHEN cpu_millis = 8000 AND mem_mib = 32768 THEN 'XL · 8 vCPU / 32 GiB'
    WHEN cpu_label IS NOT NULL AND mem_label IS NOT NULL THEN 'Custom · ' || cpu_label || ' / ' || mem_label
    WHEN cpu_label IS NOT NULL THEN 'Custom · ' || cpu_label
    WHEN mem_label IS NOT NULL THEN 'Custom · ' || mem_label
    ELSE NULL
  END
  FROM formatted
)
WHERE size_label IS NULL AND resource_limits_json IS NOT NULL;

-- Backfill analytics_jobs.size_label from the matching runner row. Rows whose runner has no
-- recorded limits remain NULL and report as 'Unknown'.
UPDATE analytics_jobs
SET size_label = (
  SELECT r.size_label
  FROM runners AS r
  WHERE r.pool_id = analytics_jobs.pool_id AND r.runner_id = analytics_jobs.runner_id
)
WHERE size_label IS NULL;

-- Backfill analytics_samples.size_label only when every runner entry in runners_json
-- resolves to the same non-null backfilled size_label. Samples with mixed sizes,
-- any unlabelled/missing runner, or no runners remain NULL so per-runner queries
-- resolve each runner's own runners.size_label (or 'Unknown' when NULL) instead of
-- inheriting another runner's size from analytics_samples.size_label.
UPDATE analytics_samples
SET size_label = (
  SELECT CASE
    WHEN count(*) > 0
     AND count(r.size_label) = count(*)
     AND count(DISTINCT r.size_label) = 1
    THEN min(r.size_label)
  END
  FROM json_each(analytics_samples.runners_json) AS s
  LEFT JOIN runners AS r
    ON r.pool_id = analytics_samples.pool_id
   AND r.runner_id = json_extract(s.value, '$.runnerId')
)
WHERE size_label IS NULL;

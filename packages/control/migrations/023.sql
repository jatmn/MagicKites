-- Optional multi-container sidecars and persistent volumes per pool.
-- NULL defaults keep existing single-container pools unchanged.
ALTER TABLE pools ADD COLUMN extra_containers_json TEXT
    CHECK (extra_containers_json IS NULL OR json_type(extra_containers_json) = 'array');

ALTER TABLE pools ADD COLUMN volumes_json TEXT
    CHECK (volumes_json IS NULL OR json_type(volumes_json) = 'array');

-- Distinct pod eviction records for Activity and Analytics.
CREATE TABLE pod_evictions (
    pod_id TEXT NOT NULL PRIMARY KEY CHECK (length(pod_id) > 0),
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    runner_id TEXT NOT NULL REFERENCES runners(runner_id),
    runner_name TEXT NOT NULL CHECK (length(runner_name) > 0),
    reason TEXT NOT NULL CHECK (length(reason) > 0),
    ephemeral_bytes INTEGER CHECK (ephemeral_bytes >= 0),
    ephemeral_limit_bytes INTEGER CHECK (ephemeral_limit_bytes >= 0),
    occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0)
) STRICT;

CREATE INDEX pod_evictions_pool_at ON pod_evictions (pool_id, occurred_at);

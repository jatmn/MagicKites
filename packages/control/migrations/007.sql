-- Runner telemetry. Values are reported by the runner, which job code can
-- tamper with, so nothing that decides scaling, drains, billing, or budgets
-- reads them, and they never create or inflate a cost or savings estimate.
-- In advisory right-sizing they act only as a conservative safety veto that
-- can suppress shrink recommendations and savings estimates when OOM kills,
-- CPU throttling, or runner-reported peaks exceed the metric-derived target.
-- Times are UTC Unix milliseconds of the manager's receipt unless named
-- otherwise.

-- One row per finished job a runner reported, kept 400 days. A row belongs
-- to the runner that reported it, so one runner's claim can't take another's
-- place.
CREATE TABLE job_resources (
    job_id TEXT NOT NULL CHECK (length(job_id) = 36),
    runner_id TEXT NOT NULL REFERENCES runners(runner_id),
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    pod_id TEXT NOT NULL CHECK (length(pod_id) > 0),
    -- The runner's own clock, in seconds.
    started_at INTEGER NOT NULL CHECK (started_at >= 0),
    finished_at INTEGER NOT NULL CHECK (finished_at >= started_at),
    peak_memory_bytes INTEGER CHECK (peak_memory_bytes >= 0),
    cpu_seconds REAL CHECK (cpu_seconds >= 0),
    disk_growth_bytes INTEGER,
    oom_kills INTEGER CHECK (oom_kills >= 0),
    throttled_seconds REAL CHECK (throttled_seconds >= 0),
    checkout_seconds REAL CHECK (checkout_seconds >= 0),
    artifact_seconds REAL CHECK (artifact_seconds >= 0),
    reported_at INTEGER NOT NULL CHECK (reported_at >= 0),
    PRIMARY KEY (job_id, runner_id)
) STRICT;

CREATE INDEX job_resources_pool ON job_resources (pool_id, reported_at);
CREATE INDEX job_resources_reported ON job_resources (reported_at);

-- One control-loop observation per pool per five-minute slot. Runner entries
-- use the identity and region at observation time, not the pool's current settings.
CREATE TABLE analytics_samples (
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    slot INTEGER NOT NULL CHECK (slot >= 0 AND slot % 300000 = 0),
    observed_at INTEGER NOT NULL CHECK (observed_at >= slot AND observed_at < slot + 300000),
    region TEXT NOT NULL,
    runners_json TEXT NOT NULL CHECK (json_valid(runners_json)),
    PRIMARY KEY (pool_id, slot)
) STRICT;
CREATE INDEX analytics_samples_time ON analytics_samples (slot);

-- First Buildkite connection observed and verified for each runner.
CREATE TABLE analytics_registrations (
    runner_id TEXT NOT NULL PRIMARY KEY REFERENCES runners(runner_id),
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    region TEXT NOT NULL,
    connected_at INTEGER NOT NULL CHECK (connected_at >= 0),
    duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0)
) STRICT;
CREATE INDEX analytics_registrations_time ON analytics_registrations (connected_at);

-- Buildkite-confirmed command jobs. The agent query finds these independently
-- of the optional, runner-reported resource telemetry.
CREATE TABLE analytics_jobs (
    job_id TEXT NOT NULL PRIMARY KEY,
    runner_id TEXT NOT NULL REFERENCES runners(runner_id),
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    region TEXT NOT NULL,
    runnable_at INTEGER CHECK (runnable_at >= 0 AND runnable_at <= started_at),
    started_at INTEGER NOT NULL CHECK (started_at >= 0),
    finished_at INTEGER NOT NULL CHECK (finished_at >= started_at),
    outcome TEXT NOT NULL CHECK (outcome IN ('passed', 'failed', 'soft-failed', 'timed-out', 'canceled'))
) STRICT;
CREATE INDEX analytics_jobs_time ON analytics_jobs (finished_at);

-- Record successful reads (including a successful read with no jobs) so a
-- missing or unauthorized provider read isn't counted as zero jobs.
CREATE TABLE analytics_job_reads (
    runner_id TEXT NOT NULL REFERENCES runners(runner_id),
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    region TEXT NOT NULL,
    slot INTEGER NOT NULL CHECK (slot >= 0 AND slot % 300000 = 0),
    PRIMARY KEY (runner_id, slot)
) STRICT;
CREATE INDEX analytics_job_reads_time ON analytics_job_reads (slot);

CREATE INDEX operation_events_time ON operation_events (occurred_at);
CREATE INDEX operations_finished_time ON operations (finished_at);
CREATE INDEX pool_releases_time ON pool_releases (changed_at);
CREATE INDEX pool_power_events_time ON pool_power_events (occurred_at);

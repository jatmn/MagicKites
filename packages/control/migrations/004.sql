-- Metric history. Times are UTC Unix milliseconds. The manager keeps its own
-- history because Bunny doesn't document how long it keeps each granularity.

-- One provider minute per pod and metric. The newest minute is stored as
-- partial and overwritten until it closes. Kept for 48 hours.
CREATE TABLE pod_minutes (
    pod_id TEXT NOT NULL CHECK (length(pod_id) > 0),
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    metric TEXT NOT NULL CHECK (metric IN ('cpuCores', 'ramBytes', 'ephemeralStorageBytes', 'outboundBytes')),
    minute_start INTEGER NOT NULL CHECK (minute_start >= 0 AND minute_start % 60000 = 0),
    value REAL CHECK (value IS NULL OR value >= 0),
    partial INTEGER NOT NULL CHECK (partial IN (0, 1)),
    source TEXT NOT NULL CHECK (source IN ('bunny-minute', 'buildkite-minute')),
    fetched_at INTEGER NOT NULL CHECK (fetched_at >= 0),
    PRIMARY KEY (pod_id, metric, minute_start)
) STRICT;

CREATE INDEX pod_minutes_time ON pod_minutes (minute_start);

-- Closed buckets of the coarser tiers per scope and metric, rolled up from
-- complete minutes. Five-minute rows are kept 35 days, hourly 400 days and
-- daily five years.
CREATE TABLE metric_buckets (
    tier TEXT NOT NULL CHECK (tier IN ('five-minute', 'hourly', 'daily')),
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('fleet', 'pool', 'pod')),
    scope_id TEXT NOT NULL CHECK (length(scope_id) > 0),
    metric TEXT NOT NULL CHECK (metric IN ('cpuCores', 'ramBytes', 'ephemeralStorageBytes', 'outboundBytes')),
    bucket_start INTEGER NOT NULL CHECK (bucket_start >= 0),
    average REAL,
    peak REAL,
    total REAL,
    expected_minutes INTEGER NOT NULL CHECK (expected_minutes >= 0),
    complete_minutes INTEGER NOT NULL CHECK (complete_minutes >= 0 AND complete_minutes <= expected_minutes),
    fetched_at INTEGER NOT NULL CHECK (fetched_at >= 0),
    PRIMARY KEY (tier, scope_kind, scope_id, metric, bucket_start)
) STRICT;

CREATE INDEX metric_buckets_time ON metric_buckets (tier, bucket_start);

-- How far each tier has been rolled up, so a restart resumes without gaps.
CREATE TABLE metric_watermarks (
    name TEXT NOT NULL PRIMARY KEY CHECK (length(name) > 0),
    position INTEGER NOT NULL CHECK (position >= 0)
) STRICT;

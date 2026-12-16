-- Each manager publishes cumulative minute totals. Replaying a flush after
-- a lost response cannot double-count it or overwrite another manager.
CREATE TABLE api_usage_minutes (
    minute INTEGER NOT NULL,
    provider TEXT NOT NULL,
    api TEXT NOT NULL,
    purpose TEXT NOT NULL,
    writer TEXT NOT NULL,
    requests INTEGER NOT NULL,
    limited INTEGER NOT NULL,
    errors INTEGER NOT NULL,
    last_limited_at INTEGER,
    PRIMARY KEY (minute, provider, api, purpose, writer)
) STRICT, WITHOUT ROWID;

-- Once the short views no longer need the minutes, combine all writers.
CREATE TABLE api_usage_hours (
    hour INTEGER NOT NULL,
    provider TEXT NOT NULL,
    api TEXT NOT NULL,
    purpose TEXT NOT NULL,
    requests INTEGER NOT NULL,
    limited INTEGER NOT NULL,
    errors INTEGER NOT NULL,
    PRIMARY KEY (hour, provider, api, purpose)
) STRICT, WITHOUT ROWID;

CREATE TABLE api_quotas (
    provider TEXT NOT NULL,
    api TEXT NOT NULL,
    scope TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    quota_limit INTEGER,
    remaining INTEGER,
    reset_at INTEGER,
    complexity INTEGER,
    PRIMARY KEY (provider, api, scope)
) STRICT, WITHOUT ROWID;

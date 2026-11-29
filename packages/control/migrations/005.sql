-- Usage reporting. Amounts are integer USD microdollars; times are UTC Unix
-- milliseconds.

-- The prices the estimate uses, each effective from its time until the next.
-- Bunny bills consumed CPU per core-hour, memory per 64 MB block-hour and
-- egress per GB. Cards start on the hour and are only ever added, each with
-- its actor; a card dated in the past reprices the span until the next one.
CREATE TABLE rate_cards (
    effective_from INTEGER NOT NULL PRIMARY KEY CHECK (effective_from >= 0),
    cpu_core_hour INTEGER NOT NULL CHECK (cpu_core_hour >= 0),
    ram_block_hour INTEGER NOT NULL CHECK (ram_block_hour >= 0),
    egress_gb INTEGER NOT NULL CHECK (egress_gb >= 0),
    actor_id TEXT NOT NULL CHECK (length(actor_id) > 0),
    changed_at INTEGER NOT NULL CHECK (changed_at >= 0)
) STRICT;

-- Bunny's monthlyCost per runner app, sampled every five minutes and kept
-- 400 days. What it means is a pilot check, so it is shown beside the
-- estimate and never summed across samples.
CREATE TABLE cost_snapshots (
    app_id TEXT NOT NULL CHECK (length(app_id) > 0),
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    observed_at INTEGER NOT NULL CHECK (observed_at >= 0),
    monthly_cost REAL NOT NULL CHECK (monthly_cost >= 0),
    PRIMARY KEY (app_id, observed_at)
) STRICT;

CREATE INDEX cost_snapshots_time ON cost_snapshots (observed_at);

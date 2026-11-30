-- An operator can hold a pool at zero without changing its saved policy.
ALTER TABLE pools ADD COLUMN power_off INTEGER NOT NULL DEFAULT 0 CHECK (power_off IN (0, 1));
ALTER TABLE runners ADD COLUMN power_drain_retry_at INTEGER CHECK (power_drain_retry_at >= 0);

CREATE TABLE pool_power_events (
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
    actor_id TEXT NOT NULL CHECK (length(actor_id) > 0),
    power_off INTEGER NOT NULL CHECK (power_off IN (0, 1))
) STRICT;
CREATE INDEX pool_power_events_pool ON pool_power_events (pool_id, occurred_at);

-- Preserve the hold on new runner rows even if a manager is rolled back.
CREATE TRIGGER runners_reject_power_off
BEFORE INSERT ON runners
WHEN EXISTS (SELECT 1 FROM pools WHERE pool_id = NEW.pool_id AND power_off = 1)
BEGIN SELECT RAISE(ABORT, 'pool is off'); END;

-- Each operation's latest step, kept with the operation so the activity feed
-- can read each pool's most recently active operations, and the fleet's,
-- from an index: bounded by what the feed shows however long history grows
-- or however quiet a pool is. Operations that already took steps get theirs.
ALTER TABLE operations ADD COLUMN activity_at INTEGER CHECK (activity_at IS NULL OR activity_at >= 0);
UPDATE operations SET activity_at = (SELECT max(occurred_at) FROM operation_events WHERE operation_id = operations.id);
CREATE INDEX operations_pool_activity ON operations (pool_id, activity_at);
CREATE INDEX operations_activity ON operations (activity_at);
CREATE INDEX operations_finished ON operations (finished_at);
-- Kept by the database on every step, so a step written by an older manager running on this schema, as after
-- a rollback, still moves its operation. Written on one line: migrations are split at a semicolon ending a line.
CREATE TRIGGER operation_events_activity AFTER INSERT ON operation_events BEGIN UPDATE operations SET activity_at = max(coalesce(activity_at, 0), NEW.occurred_at) WHERE id = NEW.operation_id; END;

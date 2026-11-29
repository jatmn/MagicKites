-- Who changed a pool's schedule or manual override, and from what to what.
-- Capacity policy changes keep their actor in capacity_policy revisions.
CREATE TABLE pool_events (
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
    actor_type TEXT NOT NULL CHECK (actor_type IN ('github', 'system')),
    actor_id TEXT NOT NULL CHECK (length(actor_id) > 0),
    kind TEXT NOT NULL CHECK (kind IN ('schedule', 'override')),
    before_json TEXT NOT NULL CHECK (json_valid(before_json)),
    after_json TEXT NOT NULL CHECK (json_valid(after_json))
) STRICT;

CREATE INDEX pool_events_pool ON pool_events (pool_id, occurred_at);

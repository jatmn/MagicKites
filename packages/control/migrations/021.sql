-- Audit history for replaced or retired custom rate cards, rate-card change
-- events, and tracking of built-in Bunny default rate updates.

CREATE TABLE rate_card_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    effective_from INTEGER NOT NULL CHECK (effective_from >= 0),
    cpu_core_hour INTEGER NOT NULL CHECK (cpu_core_hour >= 0),
    ram_block_hour INTEGER NOT NULL CHECK (ram_block_hour >= 0),
    egress_gb INTEGER NOT NULL CHECK (egress_gb >= 0),
    actor_id TEXT NOT NULL CHECK (length(actor_id) > 0),
    changed_at INTEGER NOT NULL CHECK (changed_at >= 0),
    status TEXT NOT NULL CHECK (status IN ('replaced', 'retired')),
    retired_at INTEGER NOT NULL CHECK (retired_at >= 0),
    retired_by TEXT NOT NULL CHECK (length(retired_by) > 0)
) STRICT;

CREATE INDEX rate_card_history_retired ON rate_card_history (retired_at DESC, id DESC);

-- Audit log for custom rate-card additions/replacements/retirements and
-- built-in Bunny default rate updates, surfaced in recent settings/budget activity.
CREATE TABLE rate_card_events (
    occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
    actor_type TEXT NOT NULL CHECK (actor_type IN ('github', 'system')),
    actor_id TEXT NOT NULL CHECK (length(actor_id) > 0),
    kind TEXT NOT NULL CHECK (kind IN ('rate-card-added', 'rate-card-replaced', 'rate-card-retired', 'default-rate-card-updated')),
    detail_json TEXT NOT NULL CHECK (json_valid(detail_json))
) STRICT;

CREATE INDEX rate_card_events_time ON rate_card_events (occurred_at DESC);

-- Tracks the last built-in Bunny default rate card observed by the manager so
-- future built-in rate updates record one audit entry in rate_card_events
-- without duplicating entries across restarts.
CREATE TABLE builtin_rate_card_state (
    id TEXT NOT NULL PRIMARY KEY CHECK (id = 'bunny-default'),
    cpu_core_hour INTEGER NOT NULL CHECK (cpu_core_hour >= 0),
    ram_block_hour INTEGER NOT NULL CHECK (ram_block_hour >= 0),
    egress_gb INTEGER NOT NULL CHECK (egress_gb >= 0),
    updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
    source TEXT NOT NULL CHECK (length(source) > 0),
    synced_at INTEGER NOT NULL CHECK (synced_at >= 0)
) STRICT;

-- Budgets. Amounts are integer USD microdollars; times are UTC Unix
-- milliseconds.

-- Every revision of the fleet and pool budgets, with its actor. A fleet
-- policy also carries the allowance each new runner reserves until usage
-- covers it.
CREATE TABLE budget_policy (
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('fleet', 'pool')),
    scope_id TEXT NOT NULL CHECK (length(scope_id) > 0),
    revision INTEGER NOT NULL CHECK (revision > 0),
    mode TEXT NOT NULL CHECK (mode IN ('warn', 'block', 'shutdown')),
    limit_microdollars INTEGER CHECK (limit_microdollars >= 0),
    reserve_microdollars INTEGER NOT NULL CHECK (reserve_microdollars >= 0),
    warning_microdollars INTEGER CHECK (warning_microdollars >= 0),
    runner_allowance_microdollars INTEGER NOT NULL DEFAULT 0 CHECK (runner_allowance_microdollars >= 0),
    actor_id TEXT NOT NULL CHECK (length(actor_id) > 0),
    changed_at INTEGER NOT NULL CHECK (changed_at >= 0),
    PRIMARY KEY (scope_kind, scope_id, revision),
    CHECK (scope_kind = 'pool' OR scope_id = '*')
) STRICT;

-- Each scope's latched hold and the usage it was last evaluated with. The
-- hold survives restarts, month boundaries and policy edits until an Admin
-- releases it with fresh usage. `version` advances on every write, so a
-- write based on an older read is refused.
CREATE TABLE budget_state (
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('fleet', 'pool')),
    scope_id TEXT NOT NULL CHECK (length(scope_id) > 0),
    hold_json TEXT CHECK (hold_json IS NULL OR json_valid(hold_json)),
    hold_generation INTEGER NOT NULL CHECK (hold_generation >= 0),
    usage_json TEXT CHECK (usage_json IS NULL OR json_valid(usage_json)),
    evaluated_at INTEGER NOT NULL CHECK (evaluated_at >= 0),
    version INTEGER NOT NULL CHECK (version >= 0),
    PRIMARY KEY (scope_kind, scope_id),
    CHECK (scope_kind = 'pool' OR scope_id = '*')
) STRICT;

-- Policy changes, latched holds and releases, with who did them.
CREATE TABLE budget_events (
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('fleet', 'pool')),
    scope_id TEXT NOT NULL CHECK (length(scope_id) > 0),
    occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
    actor_type TEXT NOT NULL CHECK (actor_type IN ('github', 'system')),
    actor_id TEXT NOT NULL CHECK (length(actor_id) > 0),
    kind TEXT NOT NULL CHECK (kind IN ('policy-changed', 'hold-latched', 'hold-released')),
    detail_json TEXT NOT NULL CHECK (json_valid(detail_json))
) STRICT;

CREATE INDEX budget_events_scope ON budget_events (scope_kind, scope_id, occurred_at);

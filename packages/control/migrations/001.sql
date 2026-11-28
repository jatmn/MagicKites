-- Times are UTC Unix milliseconds. Only encrypted credentials belong in pools.

CREATE TABLE pools (
    pool_id TEXT NOT NULL PRIMARY KEY,
    org_slug TEXT NOT NULL,
    cluster_id TEXT NOT NULL,
    queue_id TEXT NOT NULL,
    queue_key TEXT NOT NULL,
    region TEXT NOT NULL,
    registry_id TEXT NOT NULL,
    name_pattern TEXT NOT NULL,
    encrypted_agent_token BLOB NOT NULL CHECK (length(encrypted_agent_token) > 0),
    desired_version TEXT NOT NULL,
    previous_digest TEXT,
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    schedule_json TEXT CHECK (schedule_json IS NULL OR json_valid(schedule_json)),
    override_kind TEXT CHECK (override_kind IN ('open', 'stop')),
    override_count INTEGER CHECK (override_count > 0),
    override_until INTEGER CHECK (override_until >= 0),
    stop_reason TEXT CHECK (length(stop_reason) > 0),
    stop_intent_at INTEGER CHECK (stop_intent_at >= 0),
    CHECK (override_count IS NULL OR override_kind IS 'open'),
    CHECK (override_until IS NULL OR override_kind IS NOT NULL),
    CHECK ((stop_reason IS NULL) = (stop_intent_at IS NULL))
) STRICT;

CREATE TABLE runners (
    runner_id TEXT NOT NULL PRIMARY KEY,
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    slot INTEGER NOT NULL CHECK (slot > 0),
    planned_name TEXT NOT NULL,
    app_id TEXT UNIQUE CHECK (length(app_id) > 0),
    release_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK (
        state IN ('creating', 'starting', 'ready', 'draining', 'deleting', 'deleted', 'orphaned')
    ),
    create_request_key TEXT NOT NULL,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    deleted_at INTEGER CHECK (deleted_at >= created_at),
    UNIQUE (pool_id, runner_id),
    CHECK ((state = 'deleted') = (deleted_at IS NOT NULL)),
    CHECK (state IN ('creating', 'deleted', 'orphaned') OR app_id IS NOT NULL)
) STRICT;

CREATE UNIQUE INDEX runners_live_slot ON runners (pool_id, slot)
WHERE deleted_at IS NULL;

CREATE TABLE operations (
    id TEXT NOT NULL PRIMARY KEY,
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    runner_id TEXT,
    request_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    expected_revision INTEGER NOT NULL CHECK (expected_revision >= 0),
    kind TEXT NOT NULL,
    affects_capacity INTEGER NOT NULL CHECK (affects_capacity IN (0, 1)),
    target_json TEXT NOT NULL CHECK (json_valid(target_json)),
    previous_image TEXT,
    initiator_type TEXT NOT NULL,
    initiator_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    intent_id TEXT,
    retry_of TEXT,
    policy_revision INTEGER NOT NULL CHECK (policy_revision >= 0),
    phase TEXT NOT NULL CHECK (
        phase IN ('inspect', 'drain', 'apply', 'verify', 'release', 'done', 'deferred', 'needs_attention')
    ),
    next_at INTEGER NOT NULL CHECK (next_at >= 0),
    deadline INTEGER NOT NULL CHECK (deadline >= 0),
    lease_owner TEXT,
    lease_until INTEGER CHECK (lease_until >= 0),
    generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
    finished_at INTEGER CHECK (finished_at >= 0),
    error_code TEXT,
    provider_effect_uncertain INTEGER NOT NULL DEFAULT 0 CHECK (provider_effect_uncertain IN (0, 1)),
    UNIQUE (pool_id, request_key),
    UNIQUE (pool_id, id),
    FOREIGN KEY (pool_id, runner_id) REFERENCES runners(pool_id, runner_id),
    FOREIGN KEY (pool_id, retry_of) REFERENCES operations(pool_id, id),
    CHECK ((lease_owner IS NULL) = (lease_until IS NULL)),
    CHECK ((finished_at IS NOT NULL) = (phase IN ('done', 'deferred', 'needs_attention')))
) STRICT;

-- A terminal report can still have an unresolved provider mutation.
CREATE UNIQUE INDEX operations_pool_capacity ON operations (pool_id)
WHERE affects_capacity = 1 AND (finished_at IS NULL OR provider_effect_uncertain = 1);

CREATE UNIQUE INDEX operations_runner ON operations (runner_id)
WHERE runner_id IS NOT NULL AND (finished_at IS NULL OR provider_effect_uncertain = 1);

CREATE TABLE agent_pauses (
    operation_id TEXT NOT NULL REFERENCES operations(id),
    agent_id TEXT NOT NULL,
    pod_id TEXT NOT NULL,
    disposition TEXT NOT NULL CHECK (
        disposition IN ('pre-existing', 'requested', 'acknowledged', 'uncertain', 'released')
    ),
    requested_at INTEGER CHECK (requested_at >= 0),
    expires_at INTEGER CHECK (expires_at >= 0),
    PRIMARY KEY (operation_id, agent_id)
) STRICT;

CREATE TABLE operation_events (
    operation_id TEXT NOT NULL REFERENCES operations(id),
    sequence INTEGER NOT NULL CHECK (sequence >= 0),
    occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
    initiator_type TEXT NOT NULL,
    initiator_id TEXT NOT NULL,
    from_phase TEXT,
    to_phase TEXT NOT NULL,
    outcome_code TEXT,
    PRIMARY KEY (operation_id, sequence)
) STRICT;

CREATE TABLE web_sessions (
    token_hash BLOB NOT NULL PRIMARY KEY CHECK (length(token_hash) > 0),
    github_user_id INTEGER NOT NULL CHECK (github_user_id > 0),
    github_login TEXT NOT NULL CHECK (length(github_login) > 0),
    expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
    revoked_at INTEGER CHECK (revoked_at >= 0),
    csrf_verifier BLOB NOT NULL CHECK (length(csrf_verifier) > 0)
) STRICT;

CREATE INDEX web_sessions_expiry ON web_sessions (expires_at);

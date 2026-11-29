-- Control-loop state for the operation engine. Times are UTC Unix
-- milliseconds. Metric, cost, budget and job tables arrive with the steps
-- that write them.

-- The runner image a pool creates. Bunny takes the namespace and name with
-- the registry ID, and the tag is desired_version. Runners are created only
-- with a complete pin. Upgraded pools can leave all three columns unset.
-- SQLite's length() stops at an embedded NUL, so check for it explicitly.
ALTER TABLE pools ADD COLUMN image_namespace TEXT CONSTRAINT pools_image_namespace CHECK (
    length(image_namespace) > 0 AND instr(image_namespace, char(0)) = 0
);
ALTER TABLE pools ADD COLUMN image_name TEXT CONSTRAINT pools_image_name CHECK (
    length(image_name) > 0 AND instr(image_name, char(0)) = 0
);
ALTER TABLE pools ADD COLUMN image_digest TEXT CONSTRAINT pools_image_digest CHECK (
    length(image_digest) = 71 AND instr(image_digest, char(0)) = 0
    AND substr(image_digest, 1, 7) = 'sha256:' AND NOT substr(image_digest, 8) GLOB '*[^0-9a-f]*'
)
CONSTRAINT pools_image_pin_complete CHECK (
    (image_namespace IS NULL) = (image_digest IS NULL) AND (image_name IS NULL) = (image_digest IS NULL)
);

-- The operation engine's progress within a phase, such as the runner being
-- created and when its readback is due. Only safe identifiers belong here.
ALTER TABLE operations ADD COLUMN progress_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(progress_json));

-- Runner telemetry tokens are stored only as SHA-256 digests.
ALTER TABLE runners ADD COLUMN telemetry_token_hash BLOB
    CHECK (telemetry_token_hash IS NULL OR length(telemetry_token_hash) = 32);

CREATE UNIQUE INDEX runners_telemetry_token ON runners (telemetry_token_hash)
WHERE telemetry_token_hash IS NOT NULL;

-- One row per pool: the last observePool result and the generation that
-- timed actions must still match before dispatch.
CREATE TABLE pool_activity (
    pool_id TEXT NOT NULL PRIMARY KEY REFERENCES pools(pool_id),
    generation INTEGER NOT NULL CHECK (generation >= 0),
    state TEXT NOT NULL CHECK (state IN ('active', 'idle', 'unknown')),
    observed_at INTEGER NOT NULL CHECK (observed_at >= 0),
    idle_since INTEGER CHECK (idle_since >= 0),
    snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
    CHECK (idle_since IS NULL OR state = 'idle'),
    CHECK (idle_since <= observed_at)
) STRICT;

CREATE UNIQUE INDEX operations_runner_identity ON operations (runner_id, id);

-- Per-runner job completion and whether its current idle spell has already
-- been refreshed, so a retry or restart refreshes it at most once.
CREATE TABLE runner_activity (
    runner_id TEXT NOT NULL PRIMARY KEY REFERENCES runners(runner_id),
    generation INTEGER NOT NULL CHECK (generation >= 0),
    active_job_id TEXT CHECK (length(active_job_id) > 0),
    last_job_id TEXT CHECK (length(last_job_id) > 0),
    last_finished_at INTEGER CHECK (last_finished_at >= 0),
    refreshed_generation INTEGER CHECK (refreshed_generation >= 0 AND refreshed_generation <= generation),
    refresh_operation_id TEXT,
    observed_at INTEGER NOT NULL CHECK (observed_at >= 0),
    FOREIGN KEY (runner_id, refresh_operation_id) REFERENCES operations (runner_id, id),
    -- Buildkite's agent list reports a last finish time without its job ID,
    -- but a completed job's ID is only evidence alongside its finish time.
    CHECK (last_job_id IS NULL OR last_finished_at IS NOT NULL),
    CHECK (last_finished_at <= observed_at)
) STRICT;

-- Every revision is kept, so history shows who changed which limit. The
-- current policy for a scope is its highest revision. Preserve the requested
-- operating maximum when the Admin lowers the ceiling. Only the effective
-- maximum is clamped. Scaling can be unset until the pool is configured.
CREATE TABLE capacity_policy (
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('fleet', 'pool')),
    scope_id TEXT NOT NULL CHECK (length(scope_id) > 0),
    pool_scope_id TEXT GENERATED ALWAYS AS (CASE WHEN scope_kind = 'pool' THEN scope_id END)
        VIRTUAL REFERENCES pools (pool_id),
    revision INTEGER NOT NULL CHECK (revision > 0),
    application_quota INTEGER CHECK (application_quota >= 0),
    admin_ceiling INTEGER CHECK (admin_ceiling >= 0),
    operating_maximum INTEGER CHECK (operating_maximum >= 0),
    scaling_json TEXT CHECK (scaling_json IS NULL OR json_valid(scaling_json)),
    actor_type TEXT NOT NULL CHECK (actor_type IN ('github', 'system')),
    actor_id TEXT NOT NULL CHECK (length(actor_id) > 0),
    changed_at INTEGER NOT NULL CHECK (changed_at >= 0),
    PRIMARY KEY (scope_kind, scope_id, revision),
    -- The fleet row holds the account quota and fleet ceiling. Pool rows
    -- hold the pool ceiling, the Manager's operating maximum and scaling.
    CHECK (scope_kind = 'pool' OR (scope_id = '*' AND operating_maximum IS NULL AND scaling_json IS NULL)),
    CHECK (scope_kind = 'fleet' OR application_quota IS NULL)
) STRICT;

-- Capacity held for an admitted operation from its creation intent until
-- the next observation covers it. Unreleased rows count against every scope
-- they name, so concurrent pools can't overrun a shared ceiling.
CREATE TABLE capacity_reservations (
    operation_id TEXT NOT NULL REFERENCES operations(id),
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('account', 'fleet', 'pool')),
    scope_id TEXT NOT NULL CHECK (length(scope_id) > 0),
    pool_scope_id TEXT GENERATED ALWAYS AS (CASE WHEN scope_kind = 'pool' THEN scope_id END) VIRTUAL,
    instances INTEGER NOT NULL CHECK (instances > 0),
    allowance_microdollars INTEGER NOT NULL DEFAULT 0 CHECK (allowance_microdollars >= 0),
    reserved_at INTEGER NOT NULL CHECK (reserved_at >= 0),
    covered_until INTEGER NOT NULL CHECK (covered_until >= reserved_at),
    released_at INTEGER CHECK (released_at >= reserved_at),
    PRIMARY KEY (operation_id, scope_kind, scope_id),
    FOREIGN KEY (pool_scope_id, operation_id) REFERENCES operations (pool_id, id),
    CHECK (scope_kind <> 'fleet' OR scope_id = '*')
) STRICT;

CREATE INDEX capacity_reservations_open ON capacity_reservations (scope_kind, scope_id)
WHERE released_at IS NULL;

-- A runner app's pods change over time. Registration history keeps the
-- worker names each pod used.
CREATE UNIQUE INDEX runners_app_identity ON runners (runner_id, app_id);

CREATE TABLE pods (
    pod_id TEXT NOT NULL PRIMARY KEY CHECK (length(pod_id) > 0),
    runner_id TEXT NOT NULL,
    app_id TEXT NOT NULL CHECK (length(app_id) > 0),
    region TEXT NOT NULL CHECK (length(region) > 0),
    image_digest TEXT CHECK (length(image_digest) > 0),
    first_seen_at INTEGER NOT NULL CHECK (first_seen_at >= 0),
    last_seen_at INTEGER NOT NULL CHECK (last_seen_at >= first_seen_at),
    FOREIGN KEY (runner_id, app_id) REFERENCES runners (runner_id, app_id)
) STRICT;

CREATE INDEX pods_runner ON pods (runner_id);

CREATE TABLE pod_registrations (
    pod_id TEXT NOT NULL REFERENCES pods(pod_id),
    agent_id TEXT NOT NULL CHECK (length(agent_id) > 0),
    agent_name TEXT NOT NULL CHECK (length(agent_name) > 0),
    first_seen_at INTEGER NOT NULL CHECK (first_seen_at >= 0),
    last_seen_at INTEGER NOT NULL CHECK (last_seen_at >= first_seen_at),
    PRIMARY KEY (pod_id, agent_id)
) STRICT;

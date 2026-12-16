-- The store already holds a fenced write transaction. Keep foreign keys on,
-- deferring checks across the brief gap between DROP and RENAME.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE pools_new (
    pool_id TEXT NOT NULL PRIMARY KEY,
    org_slug TEXT,
    cluster_id TEXT,
    queue_id TEXT,
    queue_key TEXT,
    region TEXT NOT NULL,
    registry_id TEXT NOT NULL,
    name_pattern TEXT NOT NULL,
    encrypted_agent_token BLOB,
    desired_version TEXT NOT NULL,
    previous_digest TEXT,
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    schedule_json TEXT CHECK (schedule_json IS NULL OR json_valid(schedule_json)),
    override_kind TEXT CHECK (override_kind IN ('open', 'stop')),
    override_count INTEGER CHECK (override_count > 0),
    override_until INTEGER CHECK (override_until >= 0),
    stop_reason TEXT CHECK (length(stop_reason) > 0),
    stop_intent_at INTEGER CHECK (stop_intent_at >= 0),
    image_namespace TEXT CONSTRAINT pools_image_namespace CHECK (
        length(image_namespace) > 0 AND instr(image_namespace, char(0)) = 0
    ),
    image_name TEXT CONSTRAINT pools_image_name CHECK (
        length(image_name) > 0 AND instr(image_name, char(0)) = 0
    ),
    image_digest TEXT CONSTRAINT pools_image_digest CHECK (
        length(image_digest) = 71 AND instr(image_digest, char(0)) = 0
        AND substr(image_digest, 1, 7) = 'sha256:' AND NOT substr(image_digest, 8) GLOB '*[^0-9a-f]*'
    ),
    archived_at INTEGER CHECK (archived_at >= 0),
    archived_by TEXT CHECK (length(archived_by) > 0),
    power_off INTEGER NOT NULL DEFAULT 0 CHECK (power_off IN (0, 1)),
    runner_resources_json TEXT CHECK (runner_resources_json IS NULL OR json_type(runner_resources_json) = 'object'),
    extra_containers_json TEXT CHECK (extra_containers_json IS NULL OR json_type(extra_containers_json) = 'array'),
    volumes_json TEXT CHECK (volumes_json IS NULL OR json_type(volumes_json) = 'array'),
    remote_builder_json TEXT CHECK (remote_builder_json IS NULL OR json_type(remote_builder_json) = 'object'),
    image_variant TEXT CHECK (image_variant IS NULL OR image_variant IN ('base', 'bun', 'rust', 'node', 'lua', 'cpp')),
    routing_backend TEXT NOT NULL DEFAULT 'buildkite' CHECK (routing_backend IN ('buildkite', 'github', 'shared')),
    -- Older version 2 databases accepted partial image pins. Only the exact
    -- migrated tuple can remain partial. New pools have no exception.
    legacy_image_pin TEXT,
    CHECK (override_count IS NULL OR override_kind IS 'open'),
    CHECK (override_until IS NULL OR override_kind IS NOT NULL),
    CHECK ((stop_reason IS NULL) = (stop_intent_at IS NULL)),
    CONSTRAINT pools_image_pin_complete CHECK (
        ((image_namespace IS NULL) = (image_digest IS NULL) AND (image_name IS NULL) = (image_digest IS NULL))
        OR legacy_image_pin IS json_array(image_namespace, image_name, image_digest)
    ),
    CONSTRAINT pools_routing CHECK (
        CASE WHEN routing_backend = 'github' THEN
            org_slug IS NULL AND cluster_id IS NULL AND queue_id IS NULL AND queue_key IS NULL
            AND encrypted_agent_token IS NULL
        ELSE
            org_slug IS NOT NULL AND cluster_id IS NOT NULL AND queue_id IS NOT NULL AND queue_key IS NOT NULL
            AND encrypted_agent_token IS NOT NULL AND length(encrypted_agent_token) > 0
        END
    )
) STRICT;

-- Columns through image_variant retain their original order and types.
INSERT INTO pools_new
SELECT pools.*, 'buildkite',
    CASE WHEN (image_namespace IS NULL) <> (image_digest IS NULL) OR (image_name IS NULL) <> (image_digest IS NULL)
         THEN json_array(image_namespace, image_name, image_digest) END
FROM pools;

-- Both triggers reference pools and would prevent ALTER TABLE while it is absent.
DROP TRIGGER operations_reject_archived_pool;
DROP TRIGGER runners_reject_power_off;
DROP TABLE pools;
ALTER TABLE pools_new RENAME TO pools;

CREATE TRIGGER operations_reject_archived_pool
BEFORE INSERT ON operations
WHEN EXISTS (SELECT 1 FROM pools WHERE pool_id = NEW.pool_id AND archived_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'pool is archived'); END;

CREATE TRIGGER runners_reject_power_off
BEFORE INSERT ON runners
WHEN EXISTS (SELECT 1 FROM pools WHERE pool_id = NEW.pool_id AND power_off = 1)
BEGIN SELECT RAISE(ABORT, 'pool is off'); END;

-- RENAME does not clear SQLite's deferred DROP counter. Fail the batch on
-- any actual violation before clearing that counter and restoring checks.
SELECT json(CASE WHEN EXISTS (SELECT 1 FROM pragma_foreign_key_check) THEN '' ELSE 'true' END);
PRAGMA defer_foreign_keys = OFF;

-- One current credential per runner. Keep only the preceding digest on rotation.
CREATE TABLE runner_credentials (
    runner_id TEXT NOT NULL PRIMARY KEY REFERENCES runners(runner_id) ON DELETE CASCADE,
    token_hash BLOB NOT NULL CHECK (length(token_hash) = 32),
    scopes TEXT NOT NULL CHECK (json_type(scopes) = 'array'),
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
    revoked_at INTEGER,
    rotated_from BLOB CHECK (length(rotated_from) = 32)
) STRICT;

-- Bind on first app acknowledgement, including readback after a lost create response.
-- A later reassignment must never carry the old app's authority across.
CREATE TRIGGER revoke_runner_credential AFTER UPDATE OF state, app_id, app_missing ON runners
WHEN NEW.state IN ('deleted', 'orphaned') OR NEW.app_missing = 1
    OR (OLD.app_id IS NOT NULL AND OLD.app_id IS NOT NEW.app_id)
BEGIN UPDATE runner_credentials SET revoked_at = coalesce(NEW.deleted_at, unixepoch() * 1000)
    WHERE runner_id = NEW.runner_id AND revoked_at IS NULL; END;

CREATE TRIGGER revoke_pool_credentials AFTER UPDATE OF archived_at ON pools
WHEN NEW.archived_at IS NOT NULL
BEGIN UPDATE runner_credentials SET revoked_at = NEW.archived_at
    WHERE runner_id IN (SELECT runner_id FROM runners WHERE pool_id = NEW.pool_id) AND revoked_at IS NULL; END;

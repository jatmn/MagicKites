-- The environment retains the original bootstrap across every rotation.
-- Older rows only have the immediately preceding digest available.
ALTER TABLE runner_credentials ADD COLUMN bootstrap_hash BLOB CHECK (length(bootstrap_hash) = 32);
ALTER TABLE runner_credentials ADD COLUMN restart_at INTEGER;
UPDATE runner_credentials SET bootstrap_hash = coalesce(rotated_from, token_hash);

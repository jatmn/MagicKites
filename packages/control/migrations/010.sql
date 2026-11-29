-- Remove empty pools from management while preserving their billing and operation history.
ALTER TABLE pools ADD COLUMN archived_at INTEGER CHECK (archived_at >= 0);
ALTER TABLE pools ADD COLUMN archived_by TEXT CHECK (length(archived_by) > 0);

-- An older manager can read this additive schema. It must not admit work for a
-- row it cannot distinguish from a live pool.
CREATE TRIGGER operations_reject_archived_pool
BEFORE INSERT ON operations
WHEN EXISTS (SELECT 1 FROM pools WHERE pool_id = NEW.pool_id AND archived_at IS NOT NULL)
BEGIN
    SELECT RAISE(ABORT, 'pool is archived');
END;

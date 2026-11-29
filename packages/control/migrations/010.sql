-- Remove empty pools from management while preserving their billing and operation history.
ALTER TABLE pools ADD COLUMN archived_at INTEGER CHECK (archived_at >= 0);
ALTER TABLE pools ADD COLUMN archived_by TEXT CHECK (length(archived_by) > 0);

-- Provisioned across all replicas of the runner app at creation. A pool
-- edit cannot reconstruct the allocation of an older app, so keep it NULL.
ALTER TABLE runners ADD COLUMN volume_gb INTEGER CHECK (volume_gb >= 0);

-- Forced removal can finish locally before Bunny finishes deleting the app.
ALTER TABLE runners ADD COLUMN volume_end_unconfirmed INTEGER NOT NULL DEFAULT 0 CHECK (volume_end_unconfirmed IN (0, 1));

-- Sort open intervals last so one range includes both live and recently
-- removed apps. Keep legacy unknown allocations and omit known zeroes.
CREATE INDEX runners_volume_end ON runners (coalesce(deleted_at, 9223372036854775807))
WHERE volume_gb IS NOT 0;
CREATE INDEX runners_pool_volume_end ON runners (pool_id, coalesce(deleted_at, 9223372036854775807))
WHERE volume_gb IS NOT 0;

-- Provisioned across all replicas of the runner app at creation. A pool
-- edit cannot reconstruct the allocation of an older app, so keep it NULL.
ALTER TABLE runners ADD COLUMN volume_gb INTEGER CHECK (volume_gb >= 0);

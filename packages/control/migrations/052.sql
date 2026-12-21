ALTER TABLE pools ADD COLUMN additional_regions_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_type(additional_regions_json) = 'array' AND json_array_length(additional_regions_json) <= 15);
ALTER TABLE runners ADD COLUMN planned_region TEXT;

-- Only the current configuration can establish an older app's intended region.
-- Usage continues to use the actual region reported for each pod.
UPDATE runners SET planned_region = (
    SELECT region FROM pools
    WHERE pools.pool_id = runners.pool_id AND pools.config_revision = runners.config_revision
) WHERE deleted_at IS NULL;

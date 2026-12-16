-- Optional runner image variant per pool.
-- NULL keeps existing pools on their configured default runner image unchanged.
ALTER TABLE pools ADD COLUMN image_variant TEXT
    CHECK (image_variant IS NULL OR image_variant IN ('base', 'bun', 'rust', 'node', 'lua', 'cpp'));

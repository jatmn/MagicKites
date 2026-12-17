-- One shared runner image replaces the per-pool toolchain variants. Pools that
-- chose a variant now run their own pinned release of the shared image.
ALTER TABLE pools DROP COLUMN image_variant;

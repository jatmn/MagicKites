ALTER TABLE runners ADD COLUMN app_missing INTEGER NOT NULL DEFAULT 0 CHECK (app_missing IN (0, 1));

CREATE INDEX runners_app_missing_activity ON runners (deleted_at)
WHERE app_missing = 1;

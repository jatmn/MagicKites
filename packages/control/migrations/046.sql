-- Runner setup can change while a pool runs. A save that changes it advances
-- the pool's config_revision, and each runner records the revision it was
-- created from, so the control loop replaces older runners as they go idle.
-- Existing pools and runners start at the same revision, so nothing rolls.
ALTER TABLE pools ADD COLUMN config_revision INTEGER NOT NULL DEFAULT 0 CHECK (config_revision >= 0);
ALTER TABLE runners ADD COLUMN config_revision INTEGER NOT NULL DEFAULT 0 CHECK (config_revision >= 0);

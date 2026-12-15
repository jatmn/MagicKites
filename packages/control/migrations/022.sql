-- Sliding dashboard sessions need an absolute expiry cap alongside idle expiry.
ALTER TABLE web_sessions ADD COLUMN absolute_expires_at INTEGER NOT NULL DEFAULT 0 CHECK (absolute_expires_at >= 0);

UPDATE web_sessions SET absolute_expires_at = expires_at WHERE absolute_expires_at = 0;

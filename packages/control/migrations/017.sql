-- Keep the original creation time for analytics. Registration starts at app acknowledgement.
ALTER TABLE runners ADD COLUMN app_acknowledged_at INTEGER;

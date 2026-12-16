-- Endpoint assigned at creation. Older reporting runners have a token hash but no URL.
ALTER TABLE runners ADD COLUMN telemetry_url TEXT;

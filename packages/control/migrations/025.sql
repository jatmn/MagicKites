-- Optional remote BuildKit / Docker builder endpoint and sealed credentials per pool.
-- NULL defaults keep existing pools unchanged.
ALTER TABLE pools ADD COLUMN remote_builder_json TEXT
    CHECK (remote_builder_json IS NULL OR json_type(remote_builder_json) = 'object');

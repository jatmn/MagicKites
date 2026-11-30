ALTER TABLE pools ADD COLUMN runner_resources_json TEXT
    CHECK (runner_resources_json IS NULL OR json_type(runner_resources_json) = 'object');
ALTER TABLE runners ADD COLUMN resource_limits_json TEXT
    CHECK (resource_limits_json IS NULL OR json_type(resource_limits_json) = 'object');

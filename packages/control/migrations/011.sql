-- A timed-out runner still owns its app and capacity slot. Keep the lifecycle
-- state readable by older managers, including those eligible for rollback.
ALTER TABLE runners ADD COLUMN registration_timeout TEXT CHECK (registration_timeout IN ('scale', 'upgrade'));

-- Earlier versions cleared verification progress on completion. Recover the
-- timeout when the still-starting runner was created by the timed-out operation.
UPDATE runners
SET registration_timeout = (
    SELECT CASE WHEN kind = 'replace-runner' AND json_extract(target_json, '$.upgrade') = 1
        THEN 'upgrade' ELSE 'scale' END
    FROM operations
    WHERE pool_id = runners.pool_id
        AND id = substr(runners.create_request_key, 1, length(runners.create_request_key) - length(runners.slot) - 1)
        AND runners.create_request_key = id || ':' || runners.slot
        AND error_code = 'registration-timeout'
)
WHERE state = 'starting';

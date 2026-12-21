-- Only the agents that predate a live queue move keep the original route.
-- No token is copied. The final deletion releases the old queue.
ALTER TABLE runners ADD COLUMN previous_queue_json TEXT
  CHECK (previous_queue_json IS NULL OR json_type(previous_queue_json) = 'object');

CREATE INDEX runners_previous_queue ON runners (pool_id)
WHERE deleted_at IS NULL AND previous_queue_json IS NOT NULL;

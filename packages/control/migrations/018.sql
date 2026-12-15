-- Drop duplicate index on operations(finished_at) (operations_finished already exists from migration 008).
DROP INDEX IF EXISTS operations_finished_time;
CREATE INDEX operations_pending_next ON operations (next_at, id) WHERE finished_at IS NULL OR provider_effect_uncertain = 1 OR json_extract(progress_json, '$.pausedForShutdown') = 1 OR json_extract(progress_json, '$.parkedForPinChange') = 1;
CREATE INDEX operations_pool_intent ON operations (pool_id, intent_id) WHERE intent_id IS NOT NULL;
CREATE INDEX operations_pool_initiator ON operations (pool_id, initiator_type, reason, finished_at);
CREATE INDEX runners_live_state ON runners (state, pool_id, slot) WHERE deleted_at IS NULL;
CREATE INDEX pods_app_last_seen ON pods (app_id, last_seen_at);
CREATE INDEX pods_last_seen ON pods (last_seen_at, first_seen_at);
CREATE INDEX pod_minutes_metric_time ON pod_minutes (metric, minute_start, pool_id);
CREATE INDEX analytics_jobs_pool_finished ON analytics_jobs (pool_id, finished_at);
CREATE INDEX cost_snapshots_pool_observed ON cost_snapshots (pool_id, observed_at);

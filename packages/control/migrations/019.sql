-- Composite indexes for hot usage, activity, budget, and pod queries.
CREATE INDEX IF NOT EXISTS metric_buckets_usage ON metric_buckets (tier, scope_kind, bucket_start, metric);
CREATE INDEX IF NOT EXISTS capacity_policy_changed ON capacity_policy (changed_at);
CREATE INDEX IF NOT EXISTS budget_events_occurred ON budget_events (occurred_at);
CREATE INDEX IF NOT EXISTS pool_events_occurred ON pool_events (occurred_at);
CREATE INDEX IF NOT EXISTS pods_runner_seen ON pods (runner_id, first_seen_at DESC);

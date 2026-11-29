-- The activity feed reads each pool's most recently finished operations, and
-- the fleet's, from these indexes, so its read stays bounded by what it shows
-- however long the history grows and however quiet a pool is.
CREATE INDEX operations_pool_finished ON operations (pool_id, finished_at);
CREATE INDEX operations_finished ON operations (finished_at);

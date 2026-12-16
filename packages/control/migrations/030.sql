-- Keep legacy facts intact. Identity is known only for newly collected jobs.
ALTER TABLE analytics_jobs ADD COLUMN source TEXT CHECK (source IN ('buildkite', 'github'));
ALTER TABLE analytics_jobs ADD COLUMN pipeline_name TEXT;
ALTER TABLE analytics_jobs ADD COLUMN pipeline_slug TEXT;
ALTER TABLE analytics_jobs ADD COLUMN repository TEXT;
ALTER TABLE analytics_jobs ADD COLUMN branch TEXT;
ALTER TABLE analytics_jobs ADD COLUMN build_number INTEGER;
ALTER TABLE analytics_jobs ADD COLUMN build_id TEXT;
ALTER TABLE analytics_jobs ADD COLUMN label TEXT;
ALTER TABLE analytics_jobs ADD COLUMN web_url TEXT;
ALTER TABLE analytics_jobs ADD COLUMN exit_status INTEGER;

-- Page by completion and unique job ID, including ties and pool-specific reads.
DROP INDEX analytics_jobs_time;
CREATE INDEX analytics_jobs_time ON analytics_jobs (finished_at, job_id);
DROP INDEX analytics_jobs_pool_finished;
CREATE INDEX analytics_jobs_pool_finished ON analytics_jobs (pool_id, finished_at, job_id);
CREATE INDEX analytics_jobs_build ON analytics_jobs (source, build_id, finished_at, job_id) WHERE build_id IS NOT NULL;

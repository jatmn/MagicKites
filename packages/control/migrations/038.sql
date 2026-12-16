-- Existing shared apps still run long-lived Buildkite agents. A credential alone
-- does not identify a supervised app and issuing one is not a check-in.
ALTER TABLE runners ADD COLUMN supervised INTEGER NOT NULL DEFAULT 0 CHECK (supervised IN (0,1));
ALTER TABLE runners ADD COLUMN supervisor_seen_at INTEGER;
ALTER TABLE runners ADD COLUMN supervisor_pause_note TEXT;
ALTER TABLE runners ADD COLUMN supervisor_paused_at INTEGER;
ALTER TABLE runners ADD COLUMN supervisor_pause_minutes INTEGER;

CREATE TRIGGER supervisor_checkin AFTER UPDATE OF token_hash ON runner_credentials
BEGIN UPDATE runners SET supervisor_seen_at = NEW.issued_at WHERE runner_id = NEW.runner_id; END;

CREATE INDEX supervisor_running ON github_jobs(job_id) WHERE status = 'in_progress';
CREATE INDEX supervisor_actual ON runner_claims(actual_github_id) WHERE actual_github_id IS NOT NULL;
CREATE INDEX supervisor_finishes ON runner_claims(runner_id, finished_at);
ALTER TABLE runner_claims ADD COLUMN jit_cleanup_after INTEGER;
CREATE INDEX supervisor_cleanup ON runner_claims(jit_cleanup_after, claimed_at) WHERE jit_runner_id IS NOT NULL;

-- A dispatched JIT listener may receive a different job. Only complete an
-- actual match. Never consume waiting work on the strength of a reservation.
CREATE TRIGGER supervisor_missing AFTER UPDATE OF deleted_at, app_missing ON runners
WHEN NEW.deleted_at IS NOT NULL OR NEW.app_missing = 1
BEGIN
    UPDATE github_jobs SET status = 'completed'
      WHERE status = 'in_progress' AND job_id IN (SELECT actual_github_id FROM runner_claims
        WHERE runner_id = NEW.runner_id AND actual_github_id IS NOT NULL)
  ; UPDATE queue_receipts SET state = 'completed' WHERE buildkite_id IS NOT NULL
      AND id IN (SELECT job_id FROM runner_claims WHERE runner_id = NEW.runner_id
        AND dispatched_at IS NOT NULL AND finished_at IS NULL)
  ; UPDATE runner_claims SET released = 1, finished_at = coalesce(finished_at, NEW.deleted_at, unixepoch() * 1000)
      WHERE runner_id = NEW.runner_id AND released = 0
  ; END;

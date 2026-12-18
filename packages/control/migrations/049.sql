-- Deleting a pool that still has runners turns it off and records the request.
-- The pool stays listed while the Off drain removes its runners and apps, then
-- the control loop archives it. An older manager sees only a pool that is off.
ALTER TABLE pools ADD COLUMN delete_requested_at INTEGER CHECK (delete_requested_at >= 0);
ALTER TABLE pools ADD COLUMN delete_requested_by TEXT CHECK (length(delete_requested_by) > 0);

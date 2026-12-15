-- Persistent alert lifecycle state for deduplication, acknowledgement, dismissal and auto-resolution.
CREATE TABLE IF NOT EXISTS alert_states (
  alert_key TEXT NOT NULL PRIMARY KEY CHECK (length(alert_key) > 0 AND length(alert_key) <= 512),
  kind TEXT NOT NULL CHECK (length(kind) > 0),
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'warning', 'info')),
  status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged', 'resolved', 'dismissed')),
  message TEXT NOT NULL,
  pool_id TEXT,
  pool_name TEXT,
  runner_id TEXT,
  runner_name TEXT,
  pod_id TEXT,
  link TEXT,
  occurrence_count INTEGER NOT NULL CHECK (occurrence_count >= 1),
  first_seen_at INTEGER NOT NULL CHECK (first_seen_at >= 0),
  last_seen_at INTEGER NOT NULL CHECK (last_seen_at >= 0),
  last_event_fingerprint TEXT NOT NULL,
  acknowledged_by TEXT,
  acknowledged_at INTEGER CHECK (acknowledged_at IS NULL OR acknowledged_at >= 0),
  dismissed_by TEXT,
  dismissed_at INTEGER CHECK (dismissed_at IS NULL OR dismissed_at >= 0),
  resolved_at INTEGER CHECK (resolved_at IS NULL OR resolved_at >= 0)
) STRICT;

CREATE INDEX IF NOT EXISTS alert_states_pool_status ON alert_states (pool_id, status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS alert_states_status_seen ON alert_states (status, last_seen_at DESC);

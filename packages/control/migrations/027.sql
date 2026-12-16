-- One revision for direct grants, teams, permission sets and outstanding invites.
-- Sign-ins and denied accounts do not grow the policy or invalidate its cache.
CREATE TABLE access_policy (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL CHECK (revision >= 0),
    document TEXT NOT NULL CHECK (json_valid(document))
) STRICT;

INSERT INTO access_policy VALUES (1, 0, '{"users":[],"teams":[],"permissions":[],"invites":[]}');

CREATE TABLE access_identities (
    account_id INTEGER PRIMARY KEY,
    login TEXT NOT NULL,
    last_sign_in INTEGER,
    requested_at INTEGER
) STRICT;

CREATE TABLE access_events (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    actor INTEGER NOT NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL
) STRICT;

CREATE INDEX web_sessions_account ON web_sessions (github_user_id);

-- A primary-key range delete keeps append cost independent of the audit history.
CREATE TRIGGER access_events_retention AFTER INSERT ON access_events
BEGIN DELETE FROM access_events WHERE id <= NEW.id - 10000; END;

CREATE INDEX access_pending ON access_identities (requested_at DESC, account_id DESC)
WHERE last_sign_in IS NULL AND requested_at IS NOT NULL;

-- The single encrypted document contains the App ID, signing key and webhook secret.
CREATE TABLE github_app_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL DEFAULT 0,
    -- Repository opt-ins invalidate credentials but keep provider snapshots valid.
    inventory_revision INTEGER NOT NULL DEFAULT 0,
    encrypted_config BLOB
) STRICT;
INSERT INTO github_app_config (id) VALUES (1);

CREATE TABLE github_installations (
    installation_id INTEGER PRIMARY KEY,
    account_login TEXT NOT NULL,
    account_type TEXT NOT NULL CHECK (account_type IN ('User', 'Organization')),
    suspended_at INTEGER
) STRICT;
CREATE TABLE github_repositories (
    repository_id INTEGER PRIMARY KEY,
    installation_id INTEGER NOT NULL REFERENCES github_installations(installation_id) ON DELETE CASCADE,
    full_name TEXT NOT NULL,
    private INTEGER NOT NULL CHECK (private IN (0, 1)),
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    fork_policy_override TEXT
) STRICT;
CREATE INDEX github_repositories_installation ON github_repositories (installation_id, full_name);

-- Reserve the pool ID and runner name prefix before provisioning an agent token.
CREATE TABLE pool_creation_claims (
  pool_id TEXT PRIMARY KEY NOT NULL,
  name_prefix TEXT NOT NULL,
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

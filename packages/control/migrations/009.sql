-- Pool releases. A pool's current release stays in pools (desired_version
-- and image_digest); every change is kept here with the release it replaced,
-- so a rollback can name it, and with who made it.
CREATE TABLE pool_releases (
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    revision INTEGER NOT NULL CHECK (revision > 0),
    version TEXT NOT NULL CHECK (length(version) > 0),
    digest TEXT NOT NULL CHECK (length(digest) = 71 AND substr(digest, 1, 7) = 'sha256:'
        AND NOT substr(digest, 8) GLOB '*[^0-9a-f]*'),
    previous_version TEXT,
    previous_digest TEXT,
    -- When there is no room for an extra runner, replace by retiring first.
    reduced_capacity INTEGER NOT NULL CHECK (reduced_capacity IN (0, 1)),
    actor_id TEXT NOT NULL CHECK (length(actor_id) > 0),
    changed_at INTEGER NOT NULL CHECK (changed_at >= 0),
    PRIMARY KEY (pool_id, revision)
) STRICT;

-- The release tag a runner was created with. Its registration is verified
-- against this, not the pool's current release, so a release change while a
-- runner is starting doesn't strand it. Runners created before this have none
-- and are verified against the pool's release.
ALTER TABLE runners ADD COLUMN release_version TEXT CHECK (release_version IS NULL OR length(release_version) > 0);

# Control store

This package implements the manager lease, the database migrations, the
operation submission transaction, persistent GitHub sessions, and the pool and
runner listing behind the manager's fleet routes. Callers
authorize every submission and compute the request hash from the validated
action before passing it to the store. The Bunny adapter uses the database clock
and requires foreign-key enforcement on every transaction stream.
`BunnyControlStore.open` takes optional Bunny SDK connection options. It reads
`BUNNY_DATABASE_URL` and `BUNNY_DATABASE_AUTH_TOKEN` at startup for settings
omitted by the caller and defaults to a five-second timeout per request.
Session operations pass the caller's abort signal to the SDK when one is
provided.

Migration 1 holds pools, runners, operations, pauses, operation events and
sessions. Migration 2 adds the control loop's state: a digest column for each
runner's telemetry token, the latest pool and runner activity, every revision
of the fleet and pool capacity policy, capacity reservations per operation and
scope, and pod and registration history. Migration 3 records who changed a
pool's schedule or manual override, from what to what. Job tables
arrive with the code that writes them. Migration 4 adds
metric history: provider minutes per pod, closed five-minute, hourly and daily
buckets per scope, and the roll-up watermarks. Migration 5 adds the
effective-dated rate cards the usage estimate prices with, and Bunny's
`monthlyCost` samples per runner app. Migration 6 adds budgets: every
revision of the fleet and pool budgets, each scope's latched hold with the
usage it was judged on, and an audit of policy changes, holds and releases.
Migration 7 adds `job_resources`, one row per finished job a runner
reported through telemetry, kept 400 days and never read by any decision.

Migration 17 records when the manager first received or recovered a runner’s
Bunny app ID. Each new runner’s registration window starts then. Older rows
retain their existing creation time as a fallback.

Migration 033 adds `github_webhook_deliveries` and `github_jobs`. A unique delivery ID guards
the entire batch, including revocation and job status changes. The manager retains normalized
job data and schedules missing run details using the database clock. Removing a repository
also removes these interim job rows. Repeated job events cannot move a completed job back
into the queue. Each new delivery prunes up to 64 settled receipts older than seven days and
64 jobs with no accepted update for 400 days. Pending inventory receipts are exempt. The
eighth reservation preserves a one-minute window to finish. After expiry the next pass clears
the due time and records `refresh_failed_at` or `lookup_failed_at` without another provider call.

Migration 036 assigns one durable receipt sequence across both providers.
`dispatch_queue` reads current routes and outstanding reservations.
`routed_jobs` also exposes GitHub jobs matched by JIT runner name.
`runner_claims` guards one outstanding order per runner and one pending
reservation per job. The manager retains GitHub claim names with their
receipts to attribute late completions. Buildkite observations older than
a day are pruned in bounded batches once their claims have ended.
Provider credentials and JIT payloads stay outside the ledger.

The manager batches outgoing API counts every 15 seconds. Each process writes
its own cumulative minute totals. Replaying a batch after an ambiguous commit
keeps one copy, and concurrent managers contribute separate counts. Each flush
moves complete hours older than the 24-hour view into hourly totals across
writers in the same transaction. The 30-day view combines those totals with
recent minutes across 720 hours including the current hour. The flush also
prunes expired hours. A crash may lose
unflushed observations. During a database outage the manager retries up to one
hour of counters in memory. Only the latest numeric quota sample per scope is
stored, separately from request counts.

Migration 038 records the supervised launch mode separately from the
authenticated `supervisor_seen_at` check-in. Old shared apps keep their
Buildkite registrations until replaced. A supervised intake pause and a
claim are checked on the same store clock. Confirmed app loss releases
reservations and settles only attributed work. The manager retains a
returned GitHub runner ID for cleanup and spaces failed retries at least
one minute apart.

Migrations must be additive: new tables, nullable or defaulted columns, and
indexes. A manager accepts a history that extends its own list, so an image
from the previous release can be rolled back onto a schema the newer release
migrated. A history that differs from its own list stops startup.

Pool routing adds a defaulted `routing_backend` and relaxes the Buildkite
columns only for GitHub-only pools. The migration rebuilds `pools` in the
existing fenced transaction, defers foreign keys across the swap and
checks all references before commit. Existing pools retain their Buildkite
settings and encrypted token bytes. Keep every pool on Buildkite while
any manager eligible for takeover or rollback requires a queue and token
for every pool. Switch to GitHub-only routing only after upgrading those
managers.

`runner_credentials` stores one SHA-256 digest per supervisor runner plus
its scopes, issue, expiry and revocation times and the preceding digest.
Migration 043 retains the bootstrap digest across rotations and timestamps
suspected restarts. For existing runners only the last superseded digest
is available. Only the current digest authorizes requests.
The database clock determines expiry. Rotation atomically replaces the current
digest. Runner teardown, app reassignment and pool archival revoke it in the
same transaction. Buildkite telemetry continues using `telemetry_token_hash`.

Migration 10 adds pool archival. New archives are off by default while a
pre-archive manager is still eligible for rollback or takeover. Enable
`BK_BUNNY_POOL_ARCHIVE=on` once every eligible image supports archival. After
the first archive, a pre-archive image is outside the supported rollback
range because it would still display the archived row. The database also
guards operation admission. Archive-aware managers keep archived rows out
of management with either setting and list them only for History and Usage.
Migration 49 records a deletion request on a pool that still has runners.
The request turns the pool off, and the control loop archives it once it is
drained.

`listPools` takes `"*"` or a list of pool IDs and returns each pool's settings,
without its agent token, with the runners that are not yet deleted.

Session methods accept SHA-256 digests and use integer Unix milliseconds for
expiry and revocation. The OAuth layer still checks expiry and current grants.
Each successful session creation prunes prior rows whose expiry has passed
according to the database clock. This includes revoked sessions after their
original expiry. The deletion and insertion commit together.

Run the local gates from this directory with the Bun version in `package.json`.

```sh
bun install --frozen-lockfile
bun run check
bun test
```

For the HTTP integration test, run `bash scripts/verify.sh control-store` from
the repository root (which starts disposable loopback
[`libsql-server-v0.24.32`](https://github.com/tursodatabase/libsql/releases/tag/libsql-server-v0.24.32)
containers matching Bunny Database's SQLite 3.45.1 engine and runs every
migration plus the pre-024 upgrade path). You can also run `libsql-server-v0.24.32`
manually with an empty disposable database and a loopback listener, then run
`CONTROL_STORE_REFERENCE_URL=http://127.0.0.1:8080 bun test`, substituting the
listener port you chose. The test writes fixture data and requires a fresh
database each time.

The reference test covers the pinned SDK and the libSQL wire protocol. A
disposable Bunny Database pilot still needs to confirm the hosted database
settings and behavior during failover before managed writes are enabled.

Migration 13 stores five-minute runner observations, the first confirmed registration timing, and completed command-job facts from the matched Buildkite agent. These tables feed analytics. The control loop still uses its current provider observations to make scaling and retirement decisions.

# Manager server

`main.ts` runs the management container: one `Bun.serve` process on `PORT` (default 3000) that serves the dashboard, GitHub sign-in, the pool and fleet routes and the operation routes from one origin. `BK_BUNNY_WRITES` is `off` or `on`; while it is `off`, every operation submission is refused and the engine sends no new provider mutation. `BK_BUNNY_VERIFIED` is an optional comma-separated list of the pilot checks the operator has passed (`registration-mapping`, `per-agent-pause-barrier`, `pause-note-and-expiry`, `resume`, `scoped-delete`, `usage-estimate`); runner retirement needs the first five, and `usage-estimate` marks the cost estimate as checked against Bunny's accrued charges. Record a check only after its pilot passes on a disposable account.

On start and every six hours the server reads the newest published release of `BK_BUNNY_RELEASE_REPOSITORY` (default `jatmn/MagicKites`) from GitHub's public API, with no credentials and a generic client name, together with its `release.json`, which must match the release's tag and the project schema. `BK_BUNNY_RELEASE_CHANNEL` is `stable` (the default, which skips prereleases) or `prerelease`. A failed check keeps the release found last and says why. `BK_BUNNY_RELEASE_REGISTRY_ID` names the Bunny registry that pulls the project's published images; only pools pulling through it, with the release's repository path, are offered a published release. Unset, none is. The manager's own release comes from the image (`BK_BUNNY_MANAGER_RELEASE`, set at build time from `MANAGER_RELEASE`).

For managed replacements due to an upgrade or rollback, set `BK_BUNNY_UPGRADE_SMOKE_PIPELINE` to a trusted Buildkite pipeline slug in the configured organization and in the cluster of the pool being upgraded. The manager token needs `read_pipelines`, `read_builds` and `write_builds` on that pipeline. Disable repository build triggers for this pipeline. The manager starts upgrade smoke through the API and supplies the successor variables. Commit the [example smoke step](../../../examples/upgrade-smoke/.buildkite/pipeline.yml) as `.buildkite/upgrade-smoke.yml` on its repository's `main` branch. Configure the upgrade pipeline's initial dashboard step to run `buildkite-agent pipeline upload .buildkite/upgrade-smoke.yml` on a queue that stays available during upgrades. Leave interpolation enabled so the manager-provided queue, app and pod select the successor.

The manager records the build intent before sending it. It accepts a passing command step only when Buildkite attributes it to the expected registration. In a create-first replacement the original stays in service until that proof arrives. With explicitly accepted reduced capacity, the successor is tested after replacing the original. A failed or unconfirmed check holds the replacement in needs-attention. An Admin can change the desired release to abandon that replacement.

## Configuration

Follow the [manager deployment guide](../../../docs/managed-deployment.md) to build the image, configure Bunny and Buildkite, and run preflight checks.

The server reads the environment listed in [`templates/manager.json`](../../../templates/manager.json). A missing or invalid variable stops startup with exit status 64 and names the variable, never its value. Use `BK_BUNNY_GRANTS` to bootstrap an installation Admin. An empty string leaves saved [users and teams](../auth/README.md#manage-access) in effect. The dashboard reads `GET /v1/access` and sends changes to `POST /v1/access` with the current revision, origin and CSRF token. A stale revision returns 409. `SESSION_KEY` and `SECRETS_KEY` are different 32-byte keys encoded as unpadded base64url, for example from `openssl rand 32 | basenc --base64url | tr -d =`. `SESSION_IDLE_TIMEOUT_SECONDS` (default `604800`, 7 days; allowed `900`–`2592000`) sets the sliding idle timeout for dashboard sessions, and `SESSION_MAX_LIFETIME_SECONDS` (default `2592000`, 30 days; at least `SESSION_IDLE_TIMEOUT_SECONDS` and at most `7776000`) sets their absolute maximum lifetime. `BUNNY_DATABASE_URL` must include a host and use HTTPS or `libsql://`. Plain HTTP is accepted only on a loopback address for a local reference server.

Follow the [Bunny API key guide](../../../docs/bunny-api-key.md) for `BUNNY_API_KEY`. Grant Magic Containers **Create**, **Read**, **Delete** and **Statistics** for **All** apps with `GlobalAllow` off. The manager logs missing scopes (`bunny-permissions-missing`) and excessive access (`bunny-permissions-over-broad`). **Settings → Bunny API key permissions** shows every startup check and can repeat the reads. Optional custom-domain checks require a separate key and a single zone ID per product (`BUNNY_DNS_API_KEY` with `BUNNY_DNS_ZONE_ID`, or `BUNNY_PULLZONE_API_KEY` with `BUNNY_PULLZONE_ID`). Leave both pairs unset for manual setup.

## Requests

- The Bunny CDN endpoint terminates TLS and connects to the container over HTTP. The manager checks `Host` against `PUBLIC_URL` and the optional comma-separated `PUBLIC_EXTRA_HOSTS`. Extra hosts redirect dashboard and auth traffic to the canonical origin and accept API requests directly except under `/v1/runner/`, which requires the canonical host. Other hosts get `421`. See [custom domains](../../../docs/managed-deployment.md#configure-a-custom-domain) for DNS, `BUNNY_CNAME_TARGET`, TLS, and domain moves. The handler rebuilds the request URL on `PUBLIC_URL` before sign-in and the fleet routes read it. Confirm during the deployment pilot that the endpoint forwards the public `Host` header.
- Only `/`, the content-hashed UI files, `/auth/github/start`, `/auth/github/callback`, `/auth/logout`, `/v1/session`, `/v1/fleet`, `/v1/pools`, `/v1/pools/{id}`, `/v1/pools/{id}/operations`, `/v1/operations/{id}`, `/v1/policies/fleet` and the additional API routes documented below are routed. Everything else returns `404`.
- At the manager origin, every response except a content-hashed UI file carries `Cache-Control: private, no-store`. The UI files are immutable. Verify that clients receive the private response policy through the CDN. Responses also set `nosniff`, `no-referrer` and `X-Frame-Options: DENY`, and the page sets a same-origin Content Security Policy. [CDN response check](../../../docs/managed-deployment.md#check-responses-through-the-cdn)
- Per connecting address, sign-in starts and callbacks are limited to 30 a minute. After 120 denied (`401` or `403`) API requests carrying cookies, subsequent cookie-bearing requests to the browser API routes get `429` for the rest of the minute. Behind the CDN the connecting address is the edge server, so one client flooding an edge can lock out API access for signed-in users that edge serves for up to a minute. These limits only protect the session store and GitHub. Add per-client limits with [Bunny Shield rate limiting](https://bunny.net/docs/shield/rate-limiting) on the endpoint. Bodies are capped at 64 KiB.
- Logout has a separate per-address budget of 120 session lookups a minute. Requests that fail the initial origin, CSRF header or cookie checks use no lookup.

## GitHub App settings

The optional GitHub App is independent of the OAuth App used to sign in. It needs no new manager environment variables.
Register a GitHub App for personal accounts or organizations and configure its webhook as JSON at
`https://<PUBLIC_URL host>/github/events`. Set a webhook secret and use the same value in **Settings → GitHub App**.
Subscribe to [Workflow job](https://docs.github.com/en/webhooks/webhook-events-and-payloads#workflow_job)
with Actions read permission. The endpoint also accepts `ping`, `installation` and
`installation_repositories`. Forward the original body, `X-GitHub-Delivery`, `X-GitHub-Event`
and `X-Hub-Signature-256` unchanged. Only the canonical host accepts the webhook.
The endpoint returns 404 until configured. As with other manager routes, requests are limited to 64 KiB.
Refresh installation settings manually after an oversized or missed inventory delivery.

**Upgrade forwarders first.** Before upgrading the manager, configure every proxy on
`/github/events` to preserve those three headers and the raw body. A missing delivery ID
rejects even a signed revocation. Check the delivery in GitHub after rollout. For a missed
revocation, restore forwarding and redeliver the original event through the proxy. Confirm
HTTP 204 and verify in Settings that the affected repositories are disabled or removed.
Repeated delivery of the same ID has no additional effect. Unsubscribe from unsupported
events to avoid intentional HTTP 400 responses.

A 204 acknowledges a durable receipt or a duplicate. The manager prunes delivery IDs older than
seven days in batches as new deliveries arrive, preserving receipts with pending inventory work.
Job rows expire 400 days after their last accepted update. Removing a repository deletes its
interim rows immediately. The manager commits revocations and eligible job changes with the receipt. A 503 means the manager could not confirm the commit within its eight-second budget.
Redeliver with the same delivery ID. Invalid signatures return 401 and repeated failures return 429.
Unknown events and missing delivery IDs return 400.

The manager records jobs only for enabled repositories on the matching, active installation.
Waiting jobs remain separate from queued work. Installation discovery and
[run attempt](https://docs.github.com/en/rest/actions/workflow-runs#get-a-workflow-run-attempt)
lookups happen in the background. Both survive a restart and allow eight attempts.
Retry delays double from one minute to 64 minutes. After the final reservation expires,
`github-inventory-exhausted` or `github-job-exhausted` records that automatic retries stopped.
Check App access and provider availability. Refresh installation settings manually if inventory
retries ran out. Missing run details can remain unknown for that job. A later revocation or
replacement can cancel an inventory refresh, logged as `github-inventory-superseded` when
it interrupts a request.
Queued workflow jobs are matched against current pool routes. Only authenticated
[supervisor claims](../../../docs/supervised-runner.md#choosing-a-job) can request work.
Webhook ingestion alone does not change pool capacity.

Install the App on the intended accounts and select the repositories it may access.
An installation Admin supplies the numeric App ID, downloaded PEM private key and webhook secret.
The manager validates the inventory before replacing settings. It encrypts the three values together
with `SECRETS_KEY` and never returns them. `GET /v1/settings/github-app` returns the installation directory
and a revision. Admin changes use `POST` with that revision and the session CSRF token.

**Upgrading to migration 035.** Each existing GitHub or shared pool receives
the `self-hosted,linux,x64,magickites` set at order 100, initially allowing
all enabled repositories. Review these defaults in **Settings → GitHub App →
Pool routing** and restrict repositories before enabling dispatch.
Switching through Buildkite preserves saved sets, order and restrictions.

The directory also includes `routes` for GitHub and shared pools. Save one pool with
`POST /v1/settings/github-app` and the current App and pool revisions. This request selects the light pool.

```json
{"action":"routing","revision":7,"poolId":"light","poolRevision":1,"position":10,"strictFifo":false,"labelSets":[["self-hosted","linux","x64","magickites-light"]],"repositories":[123]}
```

`strictFifo`, `priorityEnabled` and `honorBuildkitePriority` default to false.
Set `priorityAgingMinutes` to a positive whole number or `null` (off).
Omitting any of these fields preserves its current setting.
See [queue priority](../../web/README.md#queue-priority) for ordering and label rules.
For a pool’s waiting rows in `routed_jobs`, use
`ORDER BY priority DESC, order_at, order_seq, order_offset`. These sort keys
preserve explicit moves without changing the actual arrival or receipt.
The view computes aging with database time, as does the production adapter.
A local test clock affects Jobs and claims only.
An empty `repositories` array allows every enabled repository. Removed IDs stay on
the list until an Admin changes it. An unknown new ID returns 400.
A stale revision returns 409. Installation Admins
can read `GET /v1/settings/github-app?unrouted=1` for up to 50 currently queued jobs
without a matching pool. Add `includeHosted=1` for GitHub-hosted jobs that
do not request `self-hosted`. Pass `next` as `before` for the next page. See the
[pool routing rules](../../web/README.md#github-pool-routing).

Discovery uses a temporary metadata-read token to enumerate each installation’s selected repositories.
For [job reads and registration](https://docs.github.com/en/rest/actions/self-hosted-runners),
the manager requests [installation tokens](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app)
for one enabled repository and one purpose at a time. Grant Actions read for job reads, Administration write for
repository registration, and Self-hosted runners write on the organization only for organization registration.
Personal installations always use repository registration. Tokens stay in manager memory and are refreshed
on demand within one minute of expiry. This setup alone does not dispatch jobs.

## Lease and schema

On startup the server claims the manager lease in Bunny Database, applies pending migrations while holding it, and renews it every 10 seconds with a 30-second expiry. Sign-in, fleet and operation routes return `503` until this process has applied or confirmed the schema. During startup the dashboard reports database connection failures, lease waits or failures, and pending or failed migrations from the readiness response. The UI files are served at once. If the migration history is incompatible, the server attempts to release the lease, logs `incompatible-migration-history` and exits with status 1. A second manager started during a redeploy waits for the lease. On `SIGTERM`, the server gives the control-loop pass up to 5 seconds and the operation step in flight up to 12 seconds before releasing the lease. A step cut short leaves its recorded intent for the next holder to read back. The server then stops accepting requests and gives in-flight requests up to 8 seconds.

## Fleet observations

`GET /v1/fleet` and the pool routes read pools and their undeleted runners from the database, then read each runner app's overview from Bunny and the pool queue's registrations from Buildkite. Viewers share a finished observation per pool for 10 seconds while its queue and observed runner inputs stay the same. The dashboard gives each request 9 seconds, and the fleet routes answer within 7 seconds of arrival. A request waits for observations up to 6 seconds or until one second before its deadline, whichever comes first, so the route can still return the healthy pools. It answers `503` with `Retry-After` if those two reads use up the seven seconds. A pool whose observation takes longer is reported as unknown with the completion time of its last successful observation. A read that has been pending for 60 seconds can be retried. Its result is still available to viewers if the store inputs still match and it finishes before a newer result is published.

A pod's agent is the single registration on the pool's queue whose `bunny-app-id` and `bunny-pod-id` tags match it. The queue list holds only connected and stopping agents, so a pod with no listed match is unknown. When a registration matched earlier leaves the list, the server reads it directly and shows it offline if Buildkite still returns it for the same app, pod and queue. A `404` proves only that one registration is gone, so the pod stays unknown. Remembered registrations are kept per pool for the pods in the latest observation, so pods that disappear drop out. The dashboard displays the runner’s recorded release (`recordedRelease`), falling back to the `runner-release` tag its registrations agree on (`release`). The registration field stays blank without an agreed tag. A runner whose Bunny app is not found shows no pods. Any other Bunny read failure reports the pool as unknown. A Buildkite failure, or two registrations claiming one pod, reports that pod's registration as unknown. A session store failure answers `503`, so the dashboard keeps polling instead of signing the viewer out. The fleet snapshot's desired count is the number of runners in creating, starting, ready or draining state. Read saved and effective policy settings from the pool's settings route.

## Pools and operations

Browser writes need the session's `X-CSRF-Token` and the exact `Origin`, as for logout.

Use **Job routing** in **Create pool** or **Runner setup**. The API accepts
`routingBackend` on `POST /v1/pools` and on configuration `PUT`. New pools
default to `buildkite`. Both `buildkite` and `shared` use the configured
Buildkite organization and require a queue and a token. The shared pool
stores its configuration token for compatibility and uses short-lived,
per-order tokens on new runners.

For a new GitHub or shared pool, an installation Admin may include `githubRouting`
on `POST /v1/pools`. Use the routing fields above with the current App `revision`.
The server sets the new pool ID and pool revision, saves the route with the pool in
one transaction and advances the App revision. Omitting `githubRouting` keeps the default route.

For `github`, omit `clusterId`, `queueId`, `queueKey`, `agentToken` and
`generateAgentToken` on creation. All routes offer Queue, Fixed and Activity
scaling. For GitHub and shared pools, configure the [supervised runner
image and HTTPS endpoint](../../../docs/supervised-runner.md#managed-pools)
before turning on writes.

Upgrade every manager eligible for takeover or rollback before saving
GitHub-only pools. Earlier versions expect a queue and agent token on
every pool. To roll back to one of those versions, first switch all
GitHub-only pools back to Buildkite with valid queue settings and tokens.

To change routes, send `revision` and `routingBackend` for an empty,
settled pool. This requires both queue and token change permissions.
Switching to `github` clears the stored Buildkite settings. To switch
back, include `queue` with `clusterId`, `queueId` and `queueKey`, plus
`agentToken` and `confirmedQueueToken: true`. The manager checks and
encrypts the replacement token before saving.

`GET /v1/pools/{id}/configuration` returns the routing backend, current queue, region, name pattern and revision without the token. A Manager can change the name pattern, and a pool Admin can also change the region, queue or agent token through `PUT`. Queue changes require a new agent token. Both queue changes and token rotations require `confirmedQueueToken: true` and run the [agent token preflight](#agent-token-preflight). The pool must be empty with no active or unresolved operations. A changed name pattern is checked against existing Bunny apps before it is saved. A matching app returns `409 name-pattern-app-conflict` and an unavailable inventory returns `503 app-inventory-unavailable`. The next runner uses the saved settings. Each save records its actor and changed fields in Activity.

A pool Admin can send `DELETE /v1/pools/{id}` with its current `revision` when `BK_BUNNY_POOL_ARCHIVE=on`. This archives an empty pool with no active or unresolved operations, removes its stored agent credential, and records the actor. Historical data and the old ID are retained. Conflicting revisions, remaining runners or unresolved operations return `409`. This action uses no provider writes.

Pool archival defaults to off. Deploy an archive-aware manager with the setting off while the previous release is still a rollback target. Enable it only after every manager eligible for takeover or rollback understands archived pools. For a template deployment, open the deployed manager in Magic Containers, go to **Container Settings → Edit → Environment Variables**, and add `BK_BUNNY_POOL_ARCHIVE` with the value `on`. Click **Update Container** to apply the change. [Bunny environment variable documentation](https://bunny.net/docs/magic-containers/environment-variables#manual-configuration)

After the first archive, keep using archive-aware rollback targets even if you turn the setting off again. Turning it off disables new archives and retains all existing ones.

`POST /v1/fleet/operations` accepts `{action, pools}`, where each managed pool supplies its `id`, current `revision`, and a `runnerDigest` for the managed runner IDs shown in the preview. Sort those IDs lexicographically, serialize them as a compact JSON array, and hash the UTF-8 bytes with SHA-256. Send the digest as 64 lowercase hexadecimal characters. Hash `[]` for an empty pool. An installation Manager or Admin can request `pause`, which queues individual one-hour pauses for the managed runners in one transaction. An installation Admin can request `stop`, which sets a stop override across all active pools, including those sized by hand. Scale-down uses the normal idle-runner drain checks. The fleet stop blocks new launches and survives schedule edits. Clearing or replacing the override withdraws pending stop drains. The route refuses stale previews, disabled writes, and stop without the retirement checks.

| Route | Who | Request and result |
| --- | --- | --- |
| `GET /v1/setup/pool-options` | Admin, installation-wide | Discover Buildkite clusters, Bunny registries and Bunny regions independently. An unavailable provider list is `null`. The response also includes the configured release registry ID and whether server-side token generation is enabled. |
| `GET /v1/setup/queues?clusterId={id}` | Admin, installation-wide | List supported self-hosted queue IDs and their keys for the selected cluster in the configured Buildkite organization. |
| `GET /v1/setup/image-repositories` | Admin, installation-wide | Discover up to 25 repositories in the chosen `registryId`. Specify a `prefix` for public registry searches. |
| `GET /v1/setup/image-tags` | Admin, installation-wide | List up to 100 choices from the first page of tags for `registryId`, `namespace` and `name`. Operators can type an older tag directly. |
| `GET /v1/setup/image-digest` | Admin, installation-wide | Read the Linux AMD64 manifest digest for `registryId`, `namespace`, `name` and `tag` using Bunny's configuration suggestions. The editor previews that exact digest before saving it. |
| `POST /v1/pools` | Admin, installation-wide | For the default Buildkite route, `id`, `clusterId` and `queueId` (UUIDs), `queueKey`, `region`, `registryId`, `namePattern` (for example `managed-linux-%02d`), either `agentToken` or `generateAgentToken: true`, `image` (`namespace`, `name`, `tag`, `digest`) and `adminCeiling` (**Maximum runners**), and optionally a Fixed or Activity `scalingPolicy`, validated against that maximum and saved with the first policy revision; a refused field is `400 invalid-field` naming `scalingPolicy.<field>`, and the `201` reports `scalingPolicy` as `saved` or `missing`. Without one the pool only observes until a policy is saved. The token is sealed with `SECRETS_KEY` and bound to the pool ID. The pool starts at revision 0 with **Maximum runners right now** (`operatingMaximum`) equal to **Maximum runners** (`adminCeiling`). The manager [checks pasted tokens](#agent-token-preflight) even with provider writes off. Generation requires writes on and a confirmed Buildkite queue binding, and keeps the generated token server-side. `201`, `409` if the ID exists or the prefix overlaps another pool's. A matching Bunny app returns `409 name-pattern-app-conflict` and an unavailable inventory returns `503 app-inventory-unavailable`. |
| `GET /v1/policies/fleet`, `PUT /v1/policies/fleet` | Read: any installation-wide grant. Write: Admin | `applicationQuota` (the Bunny application quota from the dashboard), `fleetCeiling` (**Fleet maximum runners**), the `revision` the editor read, and the latest `bunnyPermissions` health report (pass `?checkPermissions=1` on `GET` to re-probe live). Every revision is kept with its actor, and every pool's revision advances so an operation computed from the old fleet maximum is refused. `409` returns the current one. |
| `POST /v1/pools/{id}/operations` | Manager or Admin for the pool | An `Idempotency-Key` header and `{ "action": "scale", "runners": n, "revision": r }`, `retire-runner` or `replace-runner` with `runnerId`, `pause-agent` with `runnerId` and optional `timeoutMinutes` (default 60), or `resume-agent` with `runnerId`. `202` with `operationId`. Replaying the same key and payload returns the original ID, even after the pool or its limits changed; a different payload under that key or an out-of-date revision is `409`. `403` while writes are off. A scale target above the pool's **Maximum runners right now** is `422`. A scale-down, retirement or replacement is `409` `retirement-not-verified`, with the missing checks, until `BK_BUNNY_VERIFIED` lists every retirement pilot check. |
| `GET /v1/pools/{id}/settings` | Anyone with the pool's grant | The schedule, manual override, availability now, next transition, **Maximum runners** (`adminCeiling`), **Maximum runners right now** (`operatingMaximum`) and scaling policy, with saved values shown as stored and as they apply after clamping. |
| `PUT /v1/pools/{id}/schedule`, `/override` | Manager or Admin for the pool | `schedule` (time zone, ISO weekdays, local start and end minutes, opening target) or `null`, and the `settingsVersion` from the settings view; a change since then is `409`. Operations don't affect it. Turning the schedule off keeps the pool open or stopped as it is. `override` is `{ "kind": "open", "count"? }`, `{ "kind": "stop" }` or `null`; with a schedule it lasts until the next boundary, and an expired one is dropped rather than carried into a new schedule. A schedule or a start or stop needs a saved scaling policy, since the control loop applies them through it; without one it is `422 scaling-policy-required`. Each change is recorded with its actor and shown in the settings history. |
| `PUT /v1/pools/{id}/power` | Manager or Admin for the pool | `{ "off": true, "revision": … }` holds the pool at zero independently of its settings, even without a scaling policy. Use `"off": false` to resume saved settings. A stale revision returns `409`. The `202` confirms the saved setting, with `scalingPolicy` (`saved`, `missing` or `invalid`) read in the same transaction. The fleet snapshot reports remaining managed runners as the drain progresses. |
| `PUT /v1/pools/{id}/operating-limit`, `/scaling-policy`, `/ceiling` | Manager or Admin; `/ceiling` is Admin-only | `operatingMaximum` (**Maximum runners right now**, at most **Maximum runners**), a Fixed or Activity `policy` validated against **Maximum runners right now**, or `adminCeiling` (**Maximum runners**), with the capacity policy `revision`. A lower **Maximum runners** value is accepted below saved targets: it lowers **Maximum runners right now** and leaves the scaling policy to apply clamped. Each change is a new policy revision with its actor, and advances the pool revision so an operation computed from the old policy is refused. |
| `GET /v1/settings/api-usage` | Installation Admin | Buildkite and Bunny request counts by API and purpose, HTTP 429 and error counts, and the latest numeric quota and GraphQL complexity headers. Choose `range=1h`, `24h` (default) or `30d` for minute, hour or day buckets. The endpoint reads the control store only. |
| `GET /v1/metrics` | Anyone with a pool grant | `metric` (`cpuCores`, `ramBytes`, `ephemeralStorageBytes` or `outboundBytes`), `scope` (`fleet`, `pool` or `pod`) with `id`, and a rolling `preset` (`1m` to `1y`), a calendar `preset` (`today`, `this-week`, `this-month`, `this-year`) with `timeZone`, or `from` and `to`. Returns the bucket width and, per bucket, the average, the highest 1-minute average, the total and the minutes covered. Missing data is `null`, never zero. For `ramBytes` the total is always `null`: the stored memory total is block-minutes for the usage estimate, not a chart value. Recent ranges roll up stored minutes; older ones read the coarser tiers. Pools outside the grant are dropped before aggregation. For buckets read from stored roll-ups (the five-minute, hourly or daily tiers), a caller limited to one pool sees that pool's stored history as the fleet's, peaks included, and a caller limited to several sees the sum of their pools, without peaks. Buckets rolled up from raw minutes, such as the newest part of `today` that hasn't been rolled up yet, keep their peaks for every caller. |
| `GET /v1/stream` | Anyone with a pool grant | Server-sent `fleet` and `activity` events carrying the caller's scoped fleet snapshot and recent activity, including operation progress, every 10 seconds for up to five minutes per connection. The dashboard polls when stream events are unavailable or stop arriving. Verify that the deployed CDN endpoint passes events promptly. |
| `GET /v1/jobs` | Anyone with a pool grant | Filter by `pool` to view one queue. Waiting GitHub and shared pool rows include `source`, `receiptId`, `priorityEnabled`, effective `priority` and `prioritySource`. GitHub rows include requested labels in `agentQueryRules` and `policyState`. The running list uses the actual GitHub job matched to a runner. Pool summaries include `awaitingApproval` separately from queue depth and mark `sharedQueueIncomplete` when Buildkite is unavailable. Shared Buildkite jobs without a waiting receipt appear last with `providerOnly: true`. They have no local reorder controls. |
| `POST /v1/jobs/reorder` | Pool Manager or Admin with writes enabled | For a priority-enabled GitHub or shared pool, send `poolId`, `receiptId` and `direction` (`up`, `down` or `top`). A changed or unavailable queue returns 409. Buildkite-only moves keep using Buildkite job IDs and priority. |
| `GET /v1/jobs/build` | Anyone with a pool grant | Require `source` (`github` or `buildkite`) and `build` (ID). Returns up to 100 finished attempts across visible pools using the history `before` cursor. Adds nullable `podId`, `checkoutMs`, `artifactMs`, `connectedAt` and `startupMs` for the job’s runner. Registration is a runner measurement, shared across jobs. |
| `GET /v1/jobs/history` | Anyone with a pool grant | Up to 100 completed jobs in visible pools, newest first. Use the returned `next` as `before` for the next page. Optional exact filters are `pool`, `pipeline` (name or slug), `repository`, `branch`, `state`, `source`, `runner`, `size` and `build` (ID). Search labels and branches with `q` and limit finish dates with inclusive `from` and `to` (YYYY-MM-DD UTC). |
| `GET /v1/analytics` | Anyone with a pool grant | Analytics series for `metric` or up to ten comma-separated `metrics`, with `group` (fleet, pool, runner, region, or release). Optional `pool`, `runner`, `region`, and `release` narrow the scope. Use a rolling `range` or UTC milliseconds `from` and `to` for a period of up to one year. `compare=1` adds an equal preceding period. `options=1` returns available filter values. `summary=1` returns the current overview and `containers=1` returns observed lifetimes. Use `poolOverview=1` with a single `pool` and a `range` of `1h`, `24h`, `7d` or `30d` for runner states, recorded peak waits, scaling actions and queue wait percentiles. An `event` and its `at` timestamp read a single historical Activity marker. Restricted pools remain outside discovery, series, cost estimates, and links. |
| `GET /v1/usage` | Anyone with a usage grant | One UTC `month` (`YYYY-MM`, the current month by default, at most 12 months back) and optional `pool`. Returns the estimated runner cost from stored metric buckets using active custom rate cards with the built-in Bunny default card (including Bunny's regional egress tiers) as fallback, its breakdown by pool, region and day, coverage, usage-through time, the month-end forecast or why there is none, the last successful collection, the default and custom rate cards, archived custom card history, and Bunny's newest `monthlyCost` per app summed across apps as a separate figure. Pools outside the grant are left out before anything is summed. `source` is `unverified` until the `usage-estimate` pilot check is recorded. |
| `GET /v1/usage?history=1` | Anyone with a usage grant | Returns UTC monthly summaries, pool breakdowns, estimate source and daily concurrency peaks over the last 400 days. Optional `pool` narrows the grant. Add `month` to open a single retained month in Overview, including the oldest partial month. Times are Unix milliseconds and costs are USD microdollars. Missing measurements mark a month partial, and missing activity leaves idle and busy costs null. |
| `PUT /v1/rate-card` | Admin | `cpuCoreHour`, `ramBlockHour` and `egressGb` in integer microdollars, an optional `effectiveFrom` on the hour (default the current hour), and an optional `replaceEffectiveFrom` to replace an existing active custom card (archiving the previous version in history). Plain adds return `409` if a card already starts at `effectiveFrom`. A custom card overrides the built-in Bunny default from its start until the next custom card. |
| `POST /v1/rate-card/retire` | Admin | `{ "effectiveFrom" }` on the hour. Retires an active custom rate card, archives it in `rate_card_history`, records an audit event, and reverts its span to the prior custom card or built-in Bunny default. Returns `404` if no active custom card starts at that hour. |
| `GET /v1/budgets` | Anyone with a policy grant | The fleet budget (to callers with every pool, since its spend covers all of them) and each granted pool's: policy, latched hold and generation, the usage it was last judged on, outstanding reservations, usage status, warning, headroom, whether it is exhausted, and its recent history. |
| `PUT /v1/budgets/fleet`, `/v1/budgets/pools/{id}` | Admin | `mode` (`warn`, `block` or `shutdown`), `limitMicrodollars` or `null`, `reserveMicrodollars`, `warningMicrodollars` or `null`, the fleet's `runnerAllowanceMicrodollars` (pools take none), and the `revision` read; a stale one is `409`. Raising or removing a limit also needs the raise-budget capability. A saved change runs a control-loop pass at once, so a lower budget applies immediately. |
| `POST /v1/budgets/fleet/release-hold`, `/v1/budgets/pools/{id}/release-hold` | Admin | `{ "confirmed": true, "policyRevision", "holdGeneration" }`. Releases a latched hold only when usage is fresh and for this month, and the current policy is no longer exhausted; otherwise `409` with `still-exhausted`, `usage-unavailable` or `conflict`. Recorded with its actor. |
| `POST /v1/telemetry` | A runner, with its own bearer token | No cookies, at most 4 KB of JSON: the `pod`, a `sample` (memory, memory pressure, OOM kills, CPU throttling, builds-directory size, executables left running), the current `job` and up to three `finished` job records. The token must belong to a live runner and the pod to that runner's app, as stored from Bunny's charts or, for a pod not collected yet, as Bunny lists it now (read at most once a minute per app); each runner may report every 5 seconds on average, and lookups of unknown tokens are limited so a flood of made-up ones gets `429` without loading the database. An invalid finished record is skipped rather than refusing the report. Answers `204`. The latest sample shows in the container view as reported by the runner, finished jobs go to `job_resources` (one row per job and reporting runner), and nothing that decides scaling, drains, budgets or cost reads either. |
| `GET /v1/activity` | Anyone with a pool grant | The 50 newest operations (kind, target, phase, outcome, whether an effect is still being confirmed, and who started them), schedule and override changes, capacity limit and scaling changes, release changes, and budget events, for the caller's pools. Fleet capacity and budget events only for callers with every pool. |
| `GET /v1/alerts` | Anyone with a pool grant | Worked out on request for the caller's pools. The whole request answers within seven seconds, or `503` with `Retry-After`; provider observations get what is left, and Buildkite's answer decides between a pod without an agent and a pool whose agents can't be read: failing pods of ready runners, containers restarting (down now, or three or more restarts), ephemeral storage above 80%, ready pods with no connected agent (or one alert per pool when Buildkite can't be read), pods more than one agent claims, disconnected agents, stale or missing provider observations, a missing Bunny `Statistics` permission (replacing generic per-pool metrics/cost collection warnings for forbidden reads), a control-loop heartbeat older than three minutes, operations more than 15 minutes past their deadline, the database above 70% of Bunny Database's 1 GB, budget warnings, holds and enforcing budgets without current usage (the fleet's only for callers with every pool), and a Bunny quota hold. Shown in the dashboard only. |
| `GET /v1/runners/{id}/logs` | Manager or Admin for the runner's pool | Bunny's container logs for the runner's app: `from` and `to` (Unix ms, the last 15 minutes by default, at most a day), `pod`, `container`, `search` (at most 256 characters), `limit` (at most 1,000, default 200) and `offset`, as whole numbers; a filter Bunny would refuse is `400`. Passed through with `Cache-Control: private, no-store`; never stored or written to the server's log. |
| `GET /v1/releases` | Anyone with a pool grant | The latest published release on the channel (version, tag, publication time, page, notes as text, runner digest and agent version), when it was checked and why the last check failed, the manager's own release and whether a newer one is out, and each granted pool's release: version, digest, the release its last change replaced, who changed it and when, whether it accepted reduced capacity, its live runners, how many still run an older release, and whether the latest release is newer and pulled the same way as the pool (through `BK_BUNNY_RELEASE_REGISTRY_ID`, with the same repository path). |
| `PUT /v1/pools/{id}/release` | Admin for the pool | `{ "version", "digest", "revision", "reducedCapacity"? }`: a SemVer version, a lowercase SHA-256 digest and the pool revision read. Moving back to the release the last change replaced needs the rollback capability, and names that release's version and digest exactly, even a tag such as `v0.1.0` the pool was created with; anything else needs upgrade and a SemVer version. The version is also the image tag, so build metadata (`+…`) is refused. A pool without a pinned image, or a published digest its registry and repository cannot pull, returns `409` `release-not-pullable`. The same release again is `409` `unchanged` and a stale revision is `409` `revision-conflict`. A change can land mid-upgrade: in a pool with a scaling policy the control loop supersedes an upgrade still moving to the release the pool left, and a runner already being created keeps the release it was created with and is verified against that, so the loop later replaces it too. The change is recorded with its actor, new runners use the new release, and a control-loop pass runs at once to start replacing runners on the old one, one at a time and only idle ones. Without room for one more runner the replacement waits, unless `reducedCapacity` was set and another runner is connected and not paused, which retires the old runner first; a budget that stops growth stops it either way. Before retiring and again just before the delete, the engine checks the budget would admit the successor and another runner still takes jobs, and otherwise keeps the old runner. A successor that never registers leaves its operation needing attention, as any create does, and an operator removes it. |
| `GET /v1/operations/{id}` | Anyone who can see the operation's pool | Phase, error code, whether a provider effect is unresolved, and the next step time. Operations in other pools are `404`. |

While it holds the lease, the server runs a [control-loop pass](../../../packages/control/loop/README.md) every 60 seconds, which turns each pool's schedule, overrides, scaling policy and Buildkite activity into system operations and records the heartbeat. An accepted settings change runs a pass at once. It advances due operations every 5 seconds, and at once after a submission, one provider mutation per step through the [operation engine](../../../packages/control/engine/README.md).

### Agent token preflight

When `POST /v1/pools` or `PUT /v1/pools/{id}/configuration` supplies a pasted
`agentToken`, the manager checks its identity against the configured Buildkite
organization, cluster and queue. It uses `read_clusters` to confirm the self-hosted
queue ID and key and to read any available token restrictions. A token-only
rotation checks the saved queue. Generation and edits that keep the existing
token omit this preflight.

Successful saves (`201` for creation, `200` for configuration) include
`agentTokenPreflight` for pasted tokens. Its `status` is `verified` when the
manager can confirm identity and restrictions. If the queue is confirmed but
token details are incomplete or unavailable, `status` is `unverified`.

Only `unverified` results start the `warnings` array with a reminder to confirm
that the first runner registers before scaling out. Either status can include
warnings about paused dispatch, missing `run_jobs` permission or an IP allow
list that must include the runner’s outbound IP address.

Preflight failures prevent the save and return `error`, `field` and `message`.

- `422` for rejected credentials (including Buildkite identity responses of
  `401` or `403`), legacy or unclustered tokens, known expiry or revocation,
  identity mismatches, denied queue access, or a missing, mismatched or
  Buildkite-hosted queue.
- `503 agent-token-queue-unavailable` when the manager cannot verify the queue.
  This can happen when the save deadline interrupts a pending queue lookup.
- `503 agent-token-preflight-timeout` when the request is canceled during
  preflight or the manager detects an expired save deadline before starting
  the check or after a `verified` or `unverified` result. If preflight returns
  a rejection, its error takes precedence over the deadline.

## Build and run

From the repository root:

```sh
bun run manager:build
docker run --rm bk-bunny-manager:dev
bash scripts/verify.sh manager
```

The image bundles the server and the UI with Bun and runs them on the Bun distroless image as UID 65532. The verify script builds it, checks that a container without configuration exits 64 with the missing names, and reads the UI and license files as the image's user.

Run the package checks from this directory. The server imports the control store, so install its dependencies too:

```sh
(cd ../../../packages/control/store && bun install --frozen-lockfile)
bun install --frozen-lockfile
bun run check
bun test
```

The tests compose the real sign-in, fleet routes and lease with the SQLite control store, and stub GitHub and the providers at their client boundaries.


## Analytics

Analytics opens with CPU and memory average and peak, managed runner states and activity in linked charts. The Containers, Jobs and Cost views use the same range, scope and cursor. Use the slider or **Brush range** to zoom in, or open Metric detail to inspect one series. The five-minute preset can plot genuine ten-second samples retained from existing fleet observations in the manager. It falls back to stored history when live observations do not cover the scope. The 30-minute view uses minute CPU and memory observations. Metrics recorded at slower intervals retain their source resolution.

The Pools list reads `GET /v1/analytics?poolHealth=1&range=24h` in the background. Supported ranges are `1h`, `24h`, `7d` and `30d`. Add `pool=<id>` for one pool. Each response contains only authorized, unarchived pools with recorded completions. The query reads stored jobs for the selected and preceding periods, with no provider calls. The sparse charts use up to 30 intervals per pool. A null queue wait means the job records lacked runnable times.

Previous-period comparisons use equal elapsed intervals where retained measurements can be paired. When a rollup can only be read at its original UTC boundaries, the periods are displayed separately. Hover and CSV expose the bucket and source bounds when they differ. The CSV includes both periods and blank cells for unknown values. Select a chart marker or its Activity link to inspect the event.

Container time shows observed Bunny pod lives, including average completed lifetime, a lifetime distribution and observed runner-hours. The current container total counts ready containers in a recent complete fleet observation. Historic runner-state charts follow the manager’s lifecycle records. Coarse peaks are available for pools and the whole fleet when those rollups exist. Other peaks need concurrent pod observations and are absent when these would have to be inferred from separate pod peaks.

Runner counts cover managed runners and activity counts require readable Buildkite status. The manager samples each pool every five minutes and keeps 35 days of these observations. A separate GraphQL collector rotates through at most eight matched registrations per five-minute slot, reading up to 25 recent command jobs per registration. User and organization quota headers pause this optional polling before the control reads run low. Analytics does not retry a throttled read. The collector keeps confirmed completions and registration timing for 400 days. A complete registration read can backfill closed slots for that registration within the preceding 24 hours. This leaves older gaps unknown when [Buildkite build retention](https://buildkite.com/docs/pipelines/configure/build-retention) may have removed jobs. Short chart bins can show zero only when those slots cover the full bin. A token without access, a newer registration, or a job outside the recent page can leave gaps. Queue wait is measured from runnable to started. Job duration and observed build minutes use the provider's started and finished times. Counts of failed jobs include soft failures and timeouts, which can also be viewed separately.

Usage keeps the monthly forecast and budget controls beside interactive cost charts. Rate-card estimates cover measured runner usage. The Analytics cost tiles total priced readings and mark partial coverage when some expected usage awaits rollup or could not be measured or priced. Idle and busy cost apportion each runner's measured usage using sampled job activity. Cumulative cost adds priced source intervals and may be incomplete across gaps. Cost per observed job and build minute use the recorded command jobs that finish in each bucket. Bunny monthly cost uses each app's latest provider value in the bucket and is presented separately from estimates and forecasts.

## Wake on scheduled jobs

Use a dedicated, randomly generated token for `BK_BUNNY_WEBHOOK_SECRET` in
the manager template. Use at least 32 printable ASCII characters without spaces.
The manager rejects tokens with fewer than eight distinct characters or a
repeated pattern covering the whole token. In Buildkite's
[webhook notification service](https://buildkite.com/docs/apis/webhooks/pipelines)
select signature mode with the same value, subscribe to both `job.scheduled`
and `job.finished`, and select only the managed queues. Send POSTs to
`PUBLIC_URL/v1/buildkite/events`. Forward the unchanged body and
`X-Buildkite-Signature` through the CDN. The manager's 64 KiB request limit
applies. Leave the secret unset to disable the endpoint. After 30 failed
signature checks from one connection peer in a minute, the endpoint returns
429 with `Retry-After` until the window resets. If the CDN routes other traffic
through the same peer address as Buildkite, failed checks on that traffic can
also block valid Buildkite deliveries for up to a minute. The manager still
polls every minute, so queued or newly idle jobs may wait until the next poll
for detection. Other manager routes have independent limits.

`job.scheduled` and `job.finished` use independent 15-second throttle windows at
the webhook endpoint so a finish event arriving shortly after a schedule event
is not dropped. In the control loop, `wake()` schedules at most once per
`hintIntervalMs` (30 seconds), cutting worst-case wake delay for scale-out and
idle scale-down from the 60-second regular poll to 30 seconds: a signed hint
wakes the leader immediately if its last pass started at least 30 seconds ago,
and otherwise waits for the rest of that interval. The loop schedules one
recheck for lagging metrics, also at least 30 seconds from the latest pass
start. A regular poll or manual change can satisfy a pending wake sooner. A
recheck requires at least ten seconds for metrics to catch up. Hints during a
pass coalesce without overlapping it. The normal one-minute poll and collection
cadence remain in place.

Each extra pass reads Buildkite status and demand across the fleet. Allow for
up to two extra passes per minute and check the fleet’s provider request rate
and available quota before enabling the webhook. Scheduling decisions still
require provider observations and the normal gates. Missed deliveries, events
received on standby, and oversized payloads fall back to regular polling.
Agent statuses share one GraphQL request per batch of up to eight. A GraphQL
error makes the batch unknown. Demand caches only the queue ID mapping for five
minutes and checks the live UUID, key, dispatch state and metrics every time.

The operation pump follows stored deadlines. Submissions on the lease holder
wake its pump immediately. During a rollout or with multiple managers, a
standby can accept a submission but cannot wake the leader. The leader can
sleep for up to 30 seconds before checking the shared store again, up from
five seconds. An in-flight step can delay pickup further.

## Runner telemetry

Buildkite-only runners receive `PUBLIC_URL/v1/telemetry` and a per-runner bearer token
at creation and report in-pod metrics and job summaries to `POST /v1/telemetry`.
The route caches live Bunny pod lookups per app for 60 seconds and verified
`(app, pod)` pairs for 10 minutes so periodic reports avoid unnecessary database
and provider reads.

New GitHub and shared runners receive `MAGICKITES_MANAGER_URL`, `MAGICKITES_RUNNER_ID`
and a 15-minute `MAGICKITES_RUNNER_TOKEN`. One container runs per app because
replicas would share the same rotating secret. In standalone mode the
reporter owns this credential. In [supervised mode](../../../docs/supervised-runner.md)
the supervisor owns it and the reporter passes metrics over private pipes.
The credential owner receives the bootstrap value on standard input and
calls `POST /v1/runner/renew` on startup and every ten minutes. The plain-text
response contains only the replacement token. The old token immediately
stops working. No rotated value is written to the job directory.

The credential owner sends the bearer token, `X-MagicKites-Runner-Id` and
`X-MagicKites-App-Id` (from `BUNNYNET_MC_APPID`) to `POST /v1/runner/telemetry`
with the same JSON as Buildkite telemetry. In supervised mode a refused
credential stops dispatch, including any running job. If a restart or a
lost renewal response leaves the runner without the
current value, the manager detects expiry on the database clock. It replaces
the idle runner through the same guarded rollout used for domain changes.
The operation reason is `supervisor-credential-expired`.

Both routes require HTTPS on the canonical host and share the per-runner
rate limit across rotations. The manager limits lookups to 30 per minute
per credential digest. Each connecting address can have up to 60 failed
or pending checks for unfamiliar credentials in a minute. Successful checks
release their slots. Established runners behind that proxy can still renew.
The manager rechecks their current scopes, expiry and revocation every time.
For an HTTP origin behind the CDN, configure
[`RUNNER_HTTPS_PROXY_IPS`](../../../docs/managed-deployment.md#troubleshoot-runner-telemetry)
before using GitHub or shared runners.

`POST /v1/runner/claim` and `POST /v1/runner/report` use the same transport
and bearer headers with separate work-order scopes and a combined limit
of 60 requests per minute per credential. Idle claims return 204 immediately.
A report for a different runner or an expired start returns 409. See the
[order and report payloads](../../../docs/supervised-runner.md#manager-protocol).

Telemetry is strictly runner-reported and informational: nothing that decides
scaling, drains, budgets, or Bunny cost accounting reads it, and missing
telemetry never blocks jobs. When runner-reported details do not appear in the
container dialog, check:

- **CDN forwarding and reachability.** Confirm the Pull Zone routes
  `POST /v1/telemetry` to the manager with the `Authorization` header intact,
  no `Cookie` header added (`400 cookies-not-accepted`), and `Content-Type: application/json`
  (`415 json-required`), and that runner containers can reach `PUBLIC_URL`.
- **Pod verification.** A brand-new pod not yet in stored charts is checked
  against Bunny's live app overview. If Bunny cannot be reached, the manager
  logs `telemetry-live-pods-error` and answers `503 live-pods-unavailable`; an
  unmatched pod receives `403 unknown-pod`.
- **Token and rate limits.** Retired or unrecognized tokens receive
  `401 invalid-token`. Exceeding the per-runner cadence or flooding unknown
  tokens returns `429 rate-limited` with `Retry-After: 5`.

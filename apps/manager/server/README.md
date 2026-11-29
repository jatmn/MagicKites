# Manager server

`main.ts` runs the management container: one `Bun.serve` process on `PORT` (default 3000) that serves the dashboard, GitHub sign-in, the pool and fleet routes and the operation routes from one origin. `BK_BUNNY_WRITES` is `off` or `on`; while it is `off`, every operation submission is refused and the engine sends no new provider mutation. `BK_BUNNY_VERIFIED` is an optional comma-separated list of the pilot checks the operator has passed (`registration-mapping`, `per-agent-pause-barrier`, `pause-note-and-expiry`, `resume`, `scoped-delete`, `usage-estimate`); runner retirement needs the first five, and `usage-estimate` marks the cost estimate as checked against Bunny's accrued charges. Record a check only after its pilot passes on a disposable account.

## Configuration

The server reads the environment listed in [`templates/manager.json`](../../../templates/manager.json). A missing or invalid variable stops startup with exit status 64 and names the variable, never its value. Set `BK_BUNNY_GRANTS` to an empty string to deny access to every account. `SESSION_KEY` and `SECRETS_KEY` are different 32-byte keys encoded as unpadded base64url, for example from `openssl rand 32 | basenc --base64url | tr -d =`. `BUNNY_DATABASE_URL` must include a host and use HTTPS or `libsql://`. Plain HTTP is accepted only on a loopback address for a local reference server.

## Requests

- The Bunny CDN endpoint terminates TLS and connects to the container over HTTP. Each request's `Host` header must equal the host in `PUBLIC_URL`; any other host, including the endpoint's default Bunny hostname, gets `421`. The handler rebuilds the request URL on `PUBLIC_URL` before sign-in and the fleet routes read it. Confirm during the deployment pilot that the endpoint forwards the public `Host` header.
- Only `/`, the content-hashed UI files, `/auth/github/start`, `/auth/github/callback`, `/auth/logout`, `/v1/session`, `/v1/fleet`, `/v1/pools`, `/v1/pools/{id}`, `/v1/pools/{id}/operations`, `/v1/operations/{id}`, `/v1/policies/fleet` and the additional API routes documented below are routed. Everything else returns `404`.
- Every response except a content-hashed UI file carries `Cache-Control: private, no-store`. The UI files are immutable. Responses also set `nosniff`, `no-referrer` and `X-Frame-Options: DENY`, and the page sets a same-origin Content Security Policy.
- Per connecting address, sign-in starts and callbacks are limited to 30 a minute. After 120 denied (`401` or `403`) API requests carrying cookies, subsequent cookie-bearing requests to the browser API routes get `429` for the rest of the minute. Behind the CDN the connecting address is the edge server, so one client flooding an edge can lock out API access for signed-in users that edge serves for up to a minute. These limits only protect the session store and GitHub. Add per-client limits with [Bunny Shield rate limiting](https://bunny.net/docs/shield/rate-limiting) on the endpoint. Bodies are capped at 64 KiB.
- Logout has a separate per-address budget of 120 session lookups a minute. Requests that fail the initial origin, CSRF header or cookie checks use no lookup.

## Lease and schema

On startup the server claims the manager lease in Bunny Database, applies pending migrations while holding it, and renews it every 10 seconds with a 30-second expiry. Sign-in, fleet and operation routes return `503` until this process has applied or confirmed the schema. The UI files are served at once. If the migration history is incompatible, the server attempts to release the lease, logs `incompatible-migration-history` and exits with status 1. A second manager started during a redeploy waits for the lease. On `SIGTERM`, the server gives the control-loop pass up to 5 seconds and the operation step in flight up to 12 seconds before releasing the lease. A step cut short leaves its recorded intent for the next holder to read back. The server then stops accepting requests and gives in-flight requests up to 8 seconds.

## Fleet observations

`GET /v1/fleet` and the pool routes read pools and their undeleted runners from the database, then read each runner app's overview from Bunny and the pool queue's registrations from Buildkite. Viewers share a finished observation per pool for 10 seconds while its queue and observed runner inputs stay the same. The dashboard gives each request 9 seconds, and the fleet routes answer within 7 seconds of arrival. A request waits for observations up to 6 seconds or until one second before its deadline, whichever comes first, so the route can still return the healthy pools. It answers `503` with `Retry-After` if those two reads use up the seven seconds. A pool whose observation takes longer is reported as unknown with the completion time of its last successful observation. A read that has been pending for 60 seconds can be retried. Its result is still available to viewers if the store inputs still match and it finishes before a newer result is published.

A pod's agent is the single registration on the pool's queue whose `bunny-app-id` and `bunny-pod-id` tags match it. The queue list holds only connected and stopping agents, so a pod with no listed match is unknown. When a registration matched earlier leaves the list, the server reads it directly and shows it offline if Buildkite still returns it for the same app, pod and queue. A `404` proves only that one registration is gone, so the pod stays unknown. Remembered registrations are kept per pool for the pods in the latest observation, so pods that disappear drop out. A runner's release is the `runner-release` tag its registrations agree on, and blank (shown as Unknown) otherwise. A runner whose Bunny app is not found shows no pods. Any other Bunny read failure reports the pool as unknown. A Buildkite failure, or two registrations claiming one pod, reports that pod's registration as unknown. A session store failure answers `503`, so the dashboard keeps polling instead of signing the viewer out. Until the capacity policy lands, a pool's desired count is its number of creating, starting, ready and draining runners.

## Pools and operations

Browser writes need the session's `X-CSRF-Token` and the exact `Origin`, as for logout.

| Route | Who | Request and result |
| --- | --- | --- |
| `POST /v1/pools` | Admin, installation-wide | `id`, `clusterId` and `queueId` (UUIDs), `queueKey`, `region`, `registryId`, `namePattern` (for example `ci-linux-%02d`), `agentToken`, `image` (`namespace`, `name`, `tag`, `digest`) and `adminCeiling`. The agent token is sealed with `SECRETS_KEY` and bound to the pool ID. The pool starts at revision 0 with its operating maximum at the ceiling. Allowed while writes are off, because it changes no provider state. `201`, `409` if the ID exists, or `409` `name-pattern-overlaps` if the text before the slot overlaps another pool's. |
| `GET /v1/policies/fleet`, `PUT /v1/policies/fleet` | Read: any installation-wide grant. Write: Admin | `applicationQuota` (the Bunny application quota from the dashboard), `fleetCeiling` and the `revision` the editor read. Every revision is kept with its actor, and every pool's revision advances so an operation computed from the old ceiling is refused. `409` returns the current one. |
| `POST /v1/pools/{id}/operations` | Manager or Admin for the pool | An `Idempotency-Key` header and `{ "action": "scale", "runners": n, "revision": r }`, `retire-runner` or `replace-runner` with `runnerId`, `pause-agent` with `runnerId` and optional `timeoutMinutes` (default 60), or `resume-agent` with `runnerId`. `202` with `operationId`. Replaying the same key and payload returns the original ID, even after the pool or its limits changed; a different payload under that key or an out-of-date revision is `409`. `403` while writes are off. A scale target above the pool's operating maximum is `422`. A scale-down, retirement or replacement is `409` `retirement-not-verified`, with the missing checks, until `BK_BUNNY_VERIFIED` lists every retirement pilot check. |
| `GET /v1/pools/{id}/settings` | Anyone with the pool's grant | The schedule, manual override, availability now, next transition, Admin ceiling, operating maximum and scaling policy, with saved values shown as stored and as they apply after clamping. |
| `PUT /v1/pools/{id}/schedule`, `/override` | Manager or Admin for the pool | `schedule` (time zone, ISO weekdays, local start and end minutes, opening target) or `null`, and the `settingsVersion` from the settings view; a change since then is `409`. Operations don't affect it. Turning the schedule off keeps the pool open or stopped as it is. `override` is `{ "kind": "open", "count"? }`, `{ "kind": "stop" }` or `null`; with a schedule it lasts until the next boundary, and an expired one is dropped rather than carried into a new schedule. A schedule or a start or stop needs a saved scaling policy, since the control loop applies them through it; without one it is `422 scaling-policy-required`. Each change is recorded with its actor and shown in the settings history. |
| `PUT /v1/pools/{id}/operating-limit`, `/scaling-policy`, `/ceiling` | Manager or Admin; the ceiling is Admin-only | `operatingMaximum` (at most the ceiling), a Fixed or Activity `policy` validated against the operating maximum, or `adminCeiling`, with the capacity policy `revision`. A lower ceiling is accepted below saved targets: it lowers the operating maximum and leaves the scaling policy to apply clamped. Each change is a new policy revision with its actor, and advances the pool revision so an operation computed from the old policy is refused. |
| `GET /v1/metrics` | Anyone with a pool grant | `metric` (`cpuCores`, `ramBytes`, `ephemeralStorageBytes` or `outboundBytes`), `scope` (`fleet`, `pool` or `pod`) with `id`, and a rolling `preset` (`1m` to `1y`), a calendar `preset` (`today`, `this-week`, `this-month`, `this-year`) with `timeZone`, or `from` and `to`. Returns the bucket width and, per bucket, the average, the highest 1-minute average, the total and the minutes covered. Missing data is `null`, never zero. For `ramBytes` the total is always `null`: the stored memory total is block-minutes for the usage estimate, not a chart value. Recent ranges roll up stored minutes; older ones read the coarser tiers. Pools outside the grant are dropped before aggregation. For buckets read from stored roll-ups (the five-minute, hourly or daily tiers), a caller limited to one pool sees that pool's stored history as the fleet's, peaks included, and a caller limited to several sees the sum of their pools, without peaks. Buckets rolled up from raw minutes, such as the newest part of `today` that hasn't been rolled up yet, keep their peaks for every caller. |
| `GET /v1/stream` | Anyone with a pool grant | Server-sent `fleet` events carrying the caller's `GET /v1/fleet` body every 10 seconds, for up to five minutes per connection. The dashboard keeps polling until the deployment pilot confirms that the CDN endpoint passes events through without buffering. |
| `GET /v1/usage` | Anyone with a usage grant | One UTC `month` (`YYYY-MM`, the current month by default, at most 12 months back) and optional `pool`. Returns the estimated runner cost from stored metric buckets and the rate card, its breakdown by pool, region and day, coverage, usage-through time, the month-end forecast or why there is none, the last successful collection, the rate cards, and Bunny's newest `monthlyCost` per app summed across apps as a separate figure. Pools outside the grant are left out before anything is summed. `source` is `unverified` until the `usage-estimate` pilot check is recorded. |
| `PUT /v1/rate-card` | Admin | `cpuCoreHour`, `ramBlockHour` and `egressGb` in integer microdollars, and an optional `effectiveFrom` on the hour (default the current hour), so an hour's five-minute and hourly buckets get the same price. Cards are only added; one for a time that already has a card is `409`. A card dated in the past reprices the span until the next card. |
| `GET /v1/operations/{id}` | Anyone who can see the operation's pool | Phase, error code, whether a provider effect is unresolved, and the next step time. Operations in other pools are `404`. |

While it holds the lease, the server runs a [control-loop pass](../../../packages/control/loop/README.md) every 60 seconds, which turns each pool's schedule, overrides, scaling policy and Buildkite activity into system operations and records the heartbeat. An accepted settings change runs a pass at once. It advances due operations every 5 seconds, and at once after a submission, one provider mutation per step through the [operation engine](../../../packages/control/engine/README.md).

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

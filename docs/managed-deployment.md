# Deploy the MagicKites manager

The manager runs the dashboard and control loop in a separate Bunny Magic
Containers app. It stores pool settings, sessions, and operations in Bunny
Database and stays up when runner pools scale to zero. Start with a disposable
Bunny deployment and an isolated Buildkite queue. The
[manual runner guide](quickstart.md) covers queue setup, scoped agent tokens,
and a test build.

## Build and publish pilot images

Use Bun 1.4.4 and Docker Buildx with Linux AMD64 support. From the repository
root, replace the example registry, sign in to it, and choose a new version
tag. Keep the tag bound to the same digest.

```sh
(
  set -eu
  pilot_version=0.1.0-pilot.1
  pilot_runner="registry.example.com/ci/bk-bunny:$pilot_version"
  pilot_manager="registry.example.com/ci/bk-bunny-manager:$pilot_version"

  RUNNER_RELEASE="$pilot_version" RUNNER_IMAGE="$pilot_runner" bun run image:build
  MANAGER_RELEASE="$pilot_version" MANAGER_IMAGE="$pilot_manager" bun run manager:build
  docker image push "$pilot_runner"
  docker image push "$pilot_manager"
)
```

Record the Linux AMD64 digest of each image. Connect Bunny to the registry
with pull credentials and save its registry ID for the pool setup. For a published release, use the image
references in the verified release assets. [Bunny image registries](https://bunny.net/docs/magic-containers/image-registries) · [Release assets](../tools/README.md)

## Prepare credentials

1. Create a dedicated Bunny Database with only a primary region, in or near the
   manager's region. Give the manager its URL and a full-access token.
   [Connect Bunny Database to Magic Containers](https://bunny.net/docs/database/connect/magic-containers)
2. Choose the manager's public HTTPS hostname, such as
   `ci-admin.example.org`. Create a dedicated GitHub OAuth App with that
   homepage and the callback `https://ci-admin.example.org/auth/github/callback`.
   Record its client ID, client secret, and the numeric GitHub user ID of the
   initial Admin. [Create an OAuth App](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)
3. Create a Bunny scoped key with `MagicContainers.Create`,
   `MagicContainers.Read`, and `MagicContainers.Delete` and the resource
   selection `{"MagicContainers":["*"]}`. An omitted or empty app list grants
   no inventory access. Leave Global Allow, Update, and other products off.
   Bunny grants the selected permissions for every Magic Containers app in the
   account. Read can expose their environment values and Delete can remove
   them. Use a CI-only Bunny account where possible. If the key cannot list
   apps at startup, the manager logs `inventory-startup-failed` and shows a
   startup check warning in the installation's Alerts.
   [Scoped-key observations](provider-capabilities.md#bunny-magic-containers)
4. Create a Buildkite API access token for the chosen organization. Use
   `read_agents` for registration reads and GraphQL access for busy and paused
   state. Agent pause and resume use `write_agents`. Enable `read_clusters`
   for setup discovery and queue changes. Optional token generation needs
   `write_clusters`, a Buildkite user allowed to manage agent tokens on the
   cluster, and Buildkite queue restrictions enabled. Set `BUILDKITE_ORG` and
   `BUILDKITE_API_TOKEN` on the manager at deployment. The dashboard uses that
   organization and does not ask operators to enter its API access token. [Buildkite API access tokens](https://buildkite.com/docs/apis/managing-api-tokens)
5. Generate two separate 32-byte keys encoded as unpadded base64url. Run
   `openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'` once for each key.
   Keep the same `SECRETS_KEY` when redeploying against the same database so the
   manager can still decrypt saved pool credentials.

## Create the manager app

Create one container in one base region with minimum and maximum replicas both
set to **1**, a 30-second termination grace period, and no volumes. Select the
manager image by its immutable version tag and confirm the digest shown by
Bunny matches your recorded digest. For an existing endpoint, restrict access
on the whole Pull Zone to the preflight operators' IP addresses before changing
or redeploying the manager.
[Manager template](../templates/manager.json)

Set these variables in the manager container settings and replace all
placeholders. Use the HTTPS origin alone for `PUBLIC_URL`.

```dotenv
PUBLIC_URL=https://ci-admin.example.org
GITHUB_CLIENT_ID=<oauth-client-id>
GITHUB_CLIENT_SECRET=<oauth-client-secret>
SESSION_KEY=<base64url-session-key>
SECRETS_KEY=<base64url-encryption-key>
BK_BUNNY_GRANTS=<numeric-github-id>:admin:*
BUNNY_API_KEY=<scoped-bunny-key>
BUILDKITE_API_TOKEN=<buildkite-api-token>
BUILDKITE_ORG=<buildkite-org-slug>
BUNNY_DATABASE_URL=<database-url>
BUNNY_DATABASE_AUTH_TOKEN=<full-access-database-token>
BK_BUNNY_WRITES=off
```

Grants are a comma-separated list of `numeric-id:role:pool-id` entries. Use
`read-only`, `manager`, or `admin` for the role and `*` for installation-wide
access. [Authentication reference](../apps/manager/auth/README.md)

### Provision and restrict the CDN endpoint

For a fresh installation, deploy the app without a public endpoint. If you
use the manager template, omit its CDN endpoint for the initial deployment.
In the Bunny dashboard, the manager image's port **3000** can prefill an
endpoint. Remove that entry and confirm the endpoint list is empty before
clicking **Deploy**.
[Bunny dashboard endpoint settings](https://bunny.net/docs/magic-containers/deploy#configure-endpoints)

Once the container is deployed, add a CDN endpoint on container port **3000**.
Leave origin SSL off so the CDN terminates HTTPS and forwards HTTP to the container.
When its Pull Zone is available, restrict the whole zone to the preflight
operators' IP addresses. Configure the zone to preserve the public `Host`
header. Keep the custom hostname detached until the cache policy is active
and old application entries have been purged.
[Deploy a Bunny app](https://bunny.net/docs/magic-containers/deploy#deploy) ·
[Add a CDN endpoint](https://bunny.net/docs/magic-containers/endpoints#cdn)

### Configure the manager's CDN cache policy

Before deploying the manager for user traffic, configure the Pull Zone. The
manager origin sends `Cache-Control: private, no-store` for application
responses. Set **Cache Expiration Time** to
**Respect Origin Cache-Control** and disable **Cache Error Responses**. Use
**Override Cache Time** set to `0`. Use **Match Any** with the exact root
URLs of the public and default hostnames and the request URL patterns
`*/auth/*` and `*/v1/*`.
Keep content-hashed UI assets outside those rules. Remove competing cache
rules for the application paths and purge existing cached application
responses, which can remain on the edge after a rule change.
[Bunny cache settings](https://bunny.net/docs/api-reference/core/pull-zone/update-pull-zone) ·
[Bunny trigger paths](https://bunny.net/docs/cdn/edge-rules/trigger-path) ·
[Bunny edge rule ordering](https://bunny.net/docs/cdn/edge-rules/ordering#cache-layer-execution-always-runs) ·
[Bunny cache purge](https://bunny.net/docs/cdn/purge-cache)

Check **Browser Cache Expiration Time** separately. Remove fixed browser TTL
overrides for the application. If clients still see `no-cache` or another
value, set **Override Browser Cache Response Header** to
`private, no-store` on the same application paths. Remove any rule that
replaces this header. The browser header and edge cache bypass need separate
checks.
[Bunny edge and browser cache times](https://bunny.net/docs/cdn/edge-rules/custom-cache-time#cache-time-vs-browser-cache-time) ·
[Bunny browser header rule](https://bunny.net/docs/api-reference/core/pull-zone/addupdate-edge-rule)

Once the edge rules are active and the purge has finished, attach the public
HTTPS hostname under the operator-only restriction. From an IP outside the
allowlist, check that the restriction covers the public and default Bunny
hostnames. Wait for the manager to acquire the database lease and apply its
migrations. Run the
[CDN response check](#check-responses-through-the-cdn) from an allowed IP.
Open the endpoint to users and sign in as the enrolled Admin only after the
check passes and raw request logging is off.

## Configure the first pool

1. As an installation Admin, open **Fleet capacity** in **Settings**. Enter the
   Bunny application quota from the dashboard and a fleet ceiling. The quota
   includes other apps in the same account, including the manager.
2. Under **Setup**, choose **Create pool**. Choose a Buildkite cluster and
   self-hosted queue. The manager fills the queue UUID and key together and
   suggests a pool ID and runner name pattern from the queue. You can edit both.
   Choose a Bunny region and registry. If `BK_BUNNY_RELEASE_REGISTRY_ID` was set
   at deployment, it is suggested for the published runner image. Find a
   repository and load its tags, or type the repository as `namespace/name` and
   enter the tag. For public registries, enter a repository prefix before
   searching. Choose **Resolve Linux AMD64 digest**, then review the full digest
   before creating the pool. Creating the pool uses that pin even if the
   registry's tag has since moved.

   If a provider cannot supply choices or a digest, enter the queue details,
   region code, registry ID or a Linux AMD64 manifest digest manually. Verify
   the architecture yourself when you provide the digest. The deployer's Bunny
   API key, database settings, GitHub credentials and manager keys stay in the
   manager environment.
   [Bunny image requirements](https://bunny.net/docs/magic-containers/image-registries)

   Paste a Buildkite agent token restricted to the selected queue, or opt in
   to generating one as part of **Create pool** when provider writes are on.
   The manager confirms the queue binding in Buildkite's creation response and
   encrypts the new token with the pool. For a pasted secret, Buildkite checks
   queue access when an agent registers. The management API does not tie a
   pasted secret to a token record before registration.
   [Buildkite token scope](https://buildkite.com/docs/agent/self-hosted/scoped-agent-tokens)

   An unconfirmed result can leave a token labeled
   `MagicKites pool <pool ID>` in Buildkite. Check Pools and the cluster's
   **Agent Tokens** before retrying, and revoke any unused token. A refused
   generation can be retried with a manually created queue-scoped token.

   Set the pool ceiling. The manager checks the runner name pattern against
   existing Bunny apps.
3. In **Pools**, open the pool and choose **Settings** to save a scaling policy.
   Start with a Fixed target of one runner for the pilot. Automatic scaling
   requires a saved policy, a pool ceiling, and a fleet ceiling. Provider
   writes must be enabled for the manager to launch runners.
   [Pool and operation reference](../apps/manager/server/README.md#pools-and-operations)

## Validate before enabling writes

- Restrict the endpoint to preflight operators before changing its caching or
  header rules. Repeat the [CDN response check](#check-responses-through-the-cdn)
  under that restriction before reopening access.
- With writes off, test an enrolled user and an unapproved account. Warm a
  private fleet response as the enrolled user. Request the same URL from
  another client without that session and confirm it cannot read the private
  response. Check the default Bunny hostname too. The server returns `421`
  for a host that differs from `PUBLIC_URL`. Check that fleet and activity
  events arrive promptly through the CDN.
- Run the applicable [provider pilot checks](provider-capabilities.md) and
  [retirement checks](../packages/control/drain/README.md#pilot-gates) on
  disposable resources. Use a disposable manager with writes enabled for
  scenarios that require mutations. Keep writes off on the target manager
  during preflight. The
  [roadmap](../buildkite-magic-containers-plan.md#validate-private-pilots)
  lists the hosted lifecycle and recovery scenarios.
- Give the managed test pool a name pattern distinct from your manually
  deployed runners. Use a dedicated Buildkite queue and agent token for the
  managed write tests when possible.
- Set `BK_BUNNY_VERIFIED` to a comma-separated list of the supported checks
  that passed. Retirement requires `registration-mapping`,
  `per-agent-pause-barrier`, `pause-note-and-expiry`, `resume`, and
  `scoped-delete`. The sixth supported value is `usage-estimate`. Record
  other results, such as CDN stream latency, in the
  [pilot record](../buildkite-magic-containers-plan.md#pilot-results).
  An unknown gate name prevents the manager from starting.
- Once the checks relevant to the installation have passed, set
  `BK_BUNNY_WRITES=on` and redeploy the manager. Confirm the first runner
  registers on the intended queue and runs the smoke pipeline. Keep the
  `usage-estimate` gate unset until you've compared modeled usage with Bunny's
  charges. Enforcing budgets require validated, sufficiently fresh usage.

### Check responses through the CDN

Replace the example URL with the manager's public HTTPS URL. Run this check
after the database schema is ready and while access is restricted to the
preflight operators. On an existing installation, run the check during a
maintenance window after sign-in traffic has stopped. Enable raw Pull Zone
request logging for the anonymous probes below. Bunny logs query strings,
which can contain GitHub OAuth codes and state, so keep sign-in paused while
logging is on. The probes leave redirects unfollowed and send unique
user-agents so you can find the six requests in the logs. Keep cache rules
independent of these probe user-agents so the requests exercise the policy
users will receive.
[Bunny log fields](https://bunny.net/docs/cdn/logging#log-entry-fields)

```sh
(
  set -e
  manager_url=https://ci-admin.example.org
  run_id=$(openssl rand -hex 8)
  request=0
  for path in / /v1/fleet /auth/github/start; do
    for attempt in 1 2; do
      request=$((request + 1))
      probe="magickites-cdn-preflight-$run_id-$request"
      printf '\nGET %s (request %s, user-agent %s)\n' "$path" "$attempt" "$probe"
      headers=$(curl --disable --silent --show-error --max-time 10 \
        --user-agent "$probe" \
        --dump-header - --output /dev/null "$manager_url$path")
      printf '%s\n' "$headers" | tr -d '\r' |
        awk 'tolower($0) ~ /^(http\/|cache-control:|cdn-cache:)/'
    done
  done
)
```

Verify both the response headers and the edge behavior before opening access.

- Both requests to each path must return `Cache-Control: private, no-store`.
  Expect `200` at `/`, `401` at `/v1/fleet`, and a `302` sign-in redirect
  at `/auth/github/start`. If the cache directive differs, recheck the browser
  cache and response-header rules.
- Confirm the enabled **Override Cache Time** rule is set to `0` and matches
  all three paths. In the Pull Zone logs, match each printed user-agent to
  its request using the public hostname and path. The Logging API v2 supports
  the `userAgentContains` filter. Require `cacheStatus: BYPASS` for all six
  requests. Treat `MISS` or missing log evidence as inconclusive. If the
  headers or logs show `HIT`, `STALE`, `UPDATING`, or `REVALIDATED`, recheck
  the rule and purge old entries before repeating the check.
  [Bunny request logs and cache status](https://bunny.net/docs/cdn/logging#cache-status-values)

Turn off raw Pull Zone request logging when the check ends, including after a
failed check. Confirm logging is off before lifting the restriction or
resuming sign-in. Keep the restriction in place if the check failed.

## Pilot an upgrade and rollback

1. Build and push two runner versions to the same image repository in the
   registry configured for the pool. Use SemVer tags without a leading `v`
   or build metadata, such as `0.1.0-pilot.1` and `0.1.0-pilot.2`. Record
   their Linux AMD64 digests and start the pilot pool on the first version.
2. For a Fixed target of one, set the pool ceiling and operating maximum to at
   least two. Leave a spare runner slot under the fleet ceiling and a spare app
   slot under Bunny's account quota. Any enforcing budget must allow the
   extra runner while both versions are up.
3. Enable provider writes on the disposable manager and record the five passed
   retirement checks. Set `BK_BUNNY_UPGRADE_SMOKE_PIPELINE` to a trusted
   pipeline in the pool's Buildkite cluster. Configure the smoke job and its
   upload queue using the [manager server reference](../apps/manager/server/README.md).
4. Sign in as a pool Admin. The dashboard offers discovered releases for
   upgrades. For an unpublished image, read the pool's current `revision`
   from `GET /v1/releases`, then send `PUT /v1/pools/{id}/release` with the
   second image's `version`, `digest`, and that `revision` as JSON. Set
   `Content-Type: application/json` and send the signed-in session cookie,
   the exact manager origin in `Origin`, and the `csrfToken` from
   `GET /v1/session` in `X-CSRF-Token`. Omit
   `reducedCapacity` to keep the create-first path.
5. Follow the operation in Activity. Confirm that the new runner registers
   and passes the smoke job before the old one retires. To test rollback from
   the new runner, read `GET /v1/releases` again and send the same request
   with the exact version and digest from `previous` and the current pool
   revision. Verify the restored version with a smoke job and a representative
   workload.

For published release discovery, configure the release registry as described
in the [manager server reference](../apps/manager/server/README.md). That
reference also covers [empty-pool archival](../apps/manager/server/README.md#pools-and-operations).

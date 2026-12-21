# Deploy the MagicKites manager

The manager runs the dashboard and control loop in a separate Bunny Magic
Containers app. It stores pool settings, sessions, and operations in Bunny
Database and stays up when runner pools scale to zero. Start with a disposable
Bunny deployment, a self-hosted Buildkite queue, and a trusted pilot repository.
Run the local preflight before deploying and use the dashboard's guided setup
to create the first pool. For upgrades, check the [manager environment and
grants](#manager-environment-and-grants) before redeploying.

For GitHub Actions or shared pools, see
[Direct GitHub Actions routing](github-actions-routing.md) for deployment
differences, runner images and GitHub App setup.

## Build and publish pilot images

Use Bun 1.5.0, Bash 4 or newer, and Docker Buildx with Linux AMD64 support.
From the repository root, replace the example registry, sign in to it, and
choose a new SemVer tag. For GitHub Container Registry (GHCR), use a classic
personal access token with `write:packages` to push. Use separate credentials
with `read:packages` for package inspection and Bunny's private pulls. Give
Bunny's credentials access to both private packages. Pass the publisher token
on standard input to
`docker login ghcr.io --username YOUR_LOGIN --password-stdin`.
If a push reports a scope error after a successful login, check
`write:packages` on the publisher token.
[GitHub Container Registry authentication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry)

Before pushing to an existing GHCR package for a private pilot, confirm it is
**Private** in its package settings, even if the source repository is public.
[GitHub package visibility](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)

```sh
(
  set -eu
  pilot_version=0.1.0-pilot.1
  pilot_runner="registry.example.com/ci/bk-bunny:$pilot_version"
  pilot_manager="registry.example.com/ci/bk-bunny-manager:$pilot_version"

  bun install --frozen-lockfile
  bun run check
  bun test
  RUNNER_RELEASE="$pilot_version" RUNNER_IMAGE="$pilot_runner" bun run image:build
  docker run --rm "$pilot_runner" --version
  status=0
  docker run --rm "$pilot_runner" start || status=$?
  test "$status" -eq 64

  MANAGER_RELEASE="$pilot_version" MANAGER_IMAGE="$pilot_manager" bun run manager:build
  docker image push "$pilot_runner"
  docker image push "$pilot_manager"
)
```

The local version command succeeds without credentials. The `start` check
deliberately supplies no agent configuration. It should name
`BUILDKITE_AGENT_TOKEN` and `BUILDKITE_AGENT_QUEUE` as missing and exit with
status 64.

For GHCR, run `docker logout ghcr.io` after pushing to remove the publisher
login. Confirm a newly published private pilot package is **Private**. Sign
back in with the same `read:packages` credentials that Bunny will use. Pass
the reader token on standard input to
`docker login ghcr.io --username BUNNY_PULL_USER --password-stdin`.

Resolve the published Linux AMD64 manifest digest for each image and keep its
tag bound to that digest. Replace the repository and digest placeholders
below. Explicit pulls verify access with the reader credentials even if the
images are already cached. [Docker image pull](https://docs.docker.com/reference/cli/docker/image/pull/#pull-an-image-by-digest-immutable-identifier)

```sh
docker pull --platform linux/amd64 MANAGER_REPOSITORY@MANAGER_DIGEST
docker pull --platform linux/amd64 RUNNER_REPOSITORY@RUNNER_DIGEST
docker run --rm --platform linux/amd64 RUNNER_REPOSITORY@RUNNER_DIGEST --version
```

Save the version output as the single-line `agentVersion` for the pilot record
and any release manifest. For a published release, use the image references in
the verified release assets. [Release image checks](../tools/README.md#gather-the-image-information)

Run `docker logout ghcr.io` after verification if you signed in to GHCR.
In **Magic Containers → Image Registries**, connect the registry with the same
pull credentials and record its registry ID. [Bunny image registries](https://bunny.net/docs/magic-containers/image-registries)

## Prepare the Buildkite queue and pilot pipeline

1. In **Agents**, select a cluster and create a self-hosted queue. If you
   have reached your plan's cluster limit, add the queue to an existing
   cluster. Record the cluster UUID and queue key. Keep dispatch enabled. The
   example used below is `ci-linux`. [Buildkite limits](https://buildkite.com/docs/platform/limits) · [Buildkite queues](https://buildkite.com/docs/agent/queues)
2. Choose a checkout method for a private repository.
   - **GitHub App token.** In Buildkite organization **Settings → Repository
     Providers**, enable the full-access **GitHub** provider and install the
     app for the pilot repository. **GitHub (Limited Access)** has no code
     access. Enable **Use GitHub App token for checkout** on the pilot queue.
     For GitHub Enterprise Server, enable code access for the App and use an
     HTTPS repository URL.
   - **Read-only GitHub.com SSH deploy key.** Leave **Use GitHub App token
     for checkout** off on the pilot queue. In the repository's **Settings →
     Deploy keys**, add the public key of a dedicated SSH key pair with
     **Allow write access** clear. Generate the pair privately and leave its
     passphrase empty for unattended checkout. Store its private key as
     `PILOT_CHECKOUT_KEY` in the Buildkite cluster's **Secrets**, restrict
     access to the pilot pipeline and trusted branches. Choose **Use remote
     URL** when creating the pipeline and enter `git@github.com:OWNER/REPO.git`.
     [Buildkite checkout credentials](https://buildkite.com/docs/agent/self-hosted/code-access) ·
     [GitHub deploy keys](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys#deploy-keys)
3. To create the token manually, open **Agent Tokens** and select
   **Selected queues** with only the pilot queue. To generate a token in
   **Create pool**, run preflight with `--generate-agent-token`. A manually
   created token lets you limit its permissions to the pilot's needs. Enable
   **Run jobs**, **Upload steps**, **Upload artifacts**,
   and **Write build metadata** for the smoke pipeline. Enable **Code repository
   access** for GitHub App checkout or **Read secrets** for the SSH secret.
   Keep the token for **Create pool**. [Scoped agent tokens](https://buildkite.com/docs/agent/self-hosted/scoped-agent-tokens)
4. In your pilot repository, commit the [smoke pipeline](../examples/smoke/.buildkite/pipeline.yml)
   at `.buildkite/pipeline.yml`. Set the queue to your selected key throughout
   the file. In Buildkite create the pipeline in the pilot cluster and select
   the pilot repository using the integration or SSH URL from step 2. Set the
   following as its initial YAML step, using the same queue key. Wait to start
   the first build until the runner registers.

```yaml
steps:
  - label: "Upload the pilot steps"
    agents:
      queue: ci-linux
    command: buildkite-agent pipeline upload --no-interpolation .buildkite/pipeline.yml
```

If you chose a different queue key, update the dashboard upload step above,
the top-level queue and both parallel steps in `.buildkite/pipeline.yml`, and
select the same queue in the manager's **Create pool** form. Keep
`--no-interpolation` so each smoke job expands its own shell variables,
including the runner's app and pod IDs. [Dynamic pipelines](https://buildkite.com/docs/pipelines/configure/dynamic-pipelines)

For SSH deploy-key checkout, add this block alongside `command` in the
initial dashboard upload step and in each smoke command step in
`.buildkite/pipeline.yml`. Buildkite fetches the key for each step by secret
name. Keep the key value in Buildkite Secrets and run only trusted jobs on
the pilot queue. The runner checks `github.com` against GitHub's published SSH
host keys. [Buildkite SSH checkout](https://buildkite.com/docs/pipelines/configure/git-checkout#ssh-key-from-buildkite-secrets) ·
[Secret access policies](https://buildkite.com/docs/pipelines/security/secrets/buildkite-secrets/access-policies)

```yaml
checkout:
  ssh_secret: PILOT_CHECKOUT_KEY
```

Keep the SSH pilot queue in a cluster that runs only trusted pipelines. Use a
separate cluster and queue for untrusted pull requests. Leave repository
triggers off, including pull requests and third-party forks, and limit
**Build & Read** and **Full Access** to trusted operators and API identities.
Require the intended pipeline, trusted branch and queue in the secret policy.
[SSH pilot build controls](quickstart.md#protect-the-ssh-pilot)

## Prepare manager credentials

1. Create a dedicated Bunny Database with only a primary region, in or near the
   manager's region. Give the manager its URL and a full-access token.
   [Connect Bunny Database to Magic Containers](https://bunny.net/docs/database/connect/magic-containers)
2. Choose the manager's public HTTPS hostname, such as
   `ci-admin.example.org`. Create a dedicated GitHub OAuth App with that
   homepage. Set **Redirect URI** (also labeled **Authorization callback URL**)
   to `https://ci-admin.example.org/auth/github/callback`. Record its client ID,
   client secret, and the numeric GitHub user ID of the initial Admin. [Create an OAuth App](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)
3. [Create a scoped Bunny API key](bunny-api-key.md) with Magic Containers
   **Create**, **Read**, **Delete** and **Statistics**, **All** resources
   (`{"MagicContainers":["*"]}`) and `GlobalAllow` off. Use a CI-only account
   where possible because the key can read and delete every app. Check
   **Settings → Bunny** for missing or excessive access.
   [Rotate the key](#rotating-a-bunny-scoped-api-key) to change permissions.
4. Create a Buildkite API access token for the chosen organization with:
   - **GraphQL API access**, for busy and paused agent state and for live
     jobs on the Jobs page, queue summaries and shared pool job discovery.
     Live jobs come only from the pools' cluster queues.
   - `read_agents` for registration reads and `write_agents` for agent pause
     and resume.
   - `read_clusters` for setup discovery and queue changes.
   - `write_clusters` for agent tokens that **Create pool** generates and that
     shared pools issue for each job. It also needs a Buildkite user allowed
     to manage agent tokens on the cluster, and Buildkite queue restrictions
     enabled. Optional when pools use manually created agent tokens and no
     shared pools.
   - `write_builds` for cancel, retry and priority actions on the Jobs page.
     Optional.

   Live jobs don't need `read_builds`. When the token can't use GraphQL or
   read the organization, the dashboard raises one alert naming the missing
   access. **Settings → API usage** shows the HTTP status of requests
   Buildkite refuses. Set `BUILDKITE_ORG` and
   `BUILDKITE_API_TOKEN` on the manager at deployment. The dashboard uses that
   organization and does not ask operators to enter its API access token. [Buildkite API access tokens](https://buildkite.com/docs/apis/managing-api-tokens)

5. Put the planned manager variables in a private local file. This command
   creates the file and generates separate 32-byte base64url keys. Keep the
   existing keys when using an existing deployment. In particular, keep the
   same `SECRETS_KEY` when redeploying against the same database so the
   manager can still decrypt saved pool credentials.

```sh
umask 077
config_file=$(mktemp "$HOME/.magickites-manager.XXXXXXXX")
bun --no-env-file -e '
  const { randomBytes } = require("node:crypto");
  for (const name of ["SESSION_KEY", "SECRETS_KEY"]) {
    console.log(name + "=" + randomBytes(32).toString("base64url"));
  }
' > "$config_file"
```

Add these variables to that file and replace the placeholders. Use the HTTPS
origin alone for `PUBLIC_URL`. For [custom domains](#configure-a-custom-domain),
you can also set `PUBLIC_EXTRA_HOSTS` and `BUNNY_CNAME_TARGET`. Keep this file out of source control, and run
the following commands in a shell without older manager variables exported.

```dotenv
PUBLIC_URL=https://ci-admin.example.org
GITHUB_CLIENT_ID=<oauth-client-id>
GITHUB_CLIENT_SECRET=<oauth-client-secret>
BK_BUNNY_GRANTS=<numeric-github-id>:admin:*
BUNNY_API_KEY=<scoped-bunny-key>
# Optional custom-domain key checks only. Leave unset for manual setup.
# BUNNY_DNS_API_KEY=<scoped-dns-key>
# BUNNY_DNS_ZONE_ID=<dns-zone-id>
# BUNNY_PULLZONE_API_KEY=<scoped-pull-zone-key>
# BUNNY_PULLZONE_ID=<pull-zone-id>
BUILDKITE_API_TOKEN=<buildkite-api-token>
BUILDKITE_ORG=<buildkite-org-slug>
BUNNY_DATABASE_URL=<database-url>
BUNNY_DATABASE_AUTH_TOKEN=<full-access-database-token>
BK_BUNNY_WRITES=off
BK_BUNNY_TRIM_IDLE=on
BK_BUNNY_PARALLEL_STARTS=3
```

Keep a trusted installation Admin in the environment for recovery. See the
[manager environment and grants](#manager-environment-and-grants) for all
settings and [how to enable pool deletion](#delete-a-pool).

## Run the managed preflight

From the checkout, install the locked Bunny Database client and run the
preflight against the planned environment. Use the registry ID, cluster UUID,
queue key, region code, and tagged image repositories you recorded. Enter image
paths as `namespace/name:tag` without the registry hostname.

```sh
(cd packages/control/store && bun install --frozen-lockfile)
bun --no-env-file --env-file="$config_file" tools/managed-preflight.ts \
  --cluster 00000000-0000-4000-8000-000000000000 --queue ci-linux \
  --region DE --registry 1234 \
  --manager-image ci/bk-bunny-manager:0.1.0-pilot.1 \
  --runner-image ci/bk-bunny:0.1.0-pilot.1 \
  --private-github owner/pilot-repo
```

Add `--generate-agent-token` if you plan to have **Create pool** generate
the agent token. Preflight then checks that the manager API token has
`write_clusters`. If the scope is missing, add it or use a manually created,
queue-scoped agent token and rerun without the flag. Also confirm that the API
token owner can manage agent tokens in the cluster and that Buildkite queue
restrictions are enabled. [Buildkite agent-token creation](https://buildkite.com/docs/apis/rest-api/clusters/agent-tokens#create-a-token)

Use `--private-github owner/repo` for GitHub.com App token checkout. Omit it
for SSH, public repositories, or GitHub Enterprise Server, and verify the
checkout method as described in the Buildkite queue setup above. A short-lived Buildkite organization-admin
token with `read_organization_repository_connections` lets the check verify
access to that repository. Add it to the private file as
`BUILDKITE_PREFLIGHT_REPOSITORY_TOKEN` and keep it out of the manager
deployment. If you omit it, the CLI tries the manager token. On insufficient
permission it tells you how to check the full-access installation directly.
[Buildkite connection and repository scopes](https://buildkite.com/docs/apis/rest-api/organizations/repository-connections) ·
[Repository lookup](https://buildkite.com/docs/apis/rest-api/repository-connections)

The command reads Bunny inventory, region and image metadata, queries the
database with a read-only statement, and checks Buildkite's token scopes,
queue dispatch and GitHub App checkout settings. Fix each **FAIL** and rerun.
Complete the **MANUAL** checks before deployment. For example, compare the
digests and choose the region in Bunny's dashboard if the scoped key cannot
read those details. Confirm the database token is **Full Access**, the
OAuth Redirect URI is exact, and the Buildkite pipeline uses the intended
repository and queue. For GitHub App checkout, confirm the pipeline selects
the repository through the full-access connection. Actual checkout is
verified by the first smoke build.

## Create the manager app

Create one container in one base region with minimum and maximum replicas both
set to **1**, a 30-second termination grace period, and no volumes. Select the
manager image by its immutable version tag and confirm Bunny shows its
recorded digest. Copy only the manager variables listed above and the generated
`SESSION_KEY` and `SECRETS_KEY` into the container settings. The preflight-only
Buildkite token stays local. For an existing endpoint, restrict the whole Pull
Zone to the preflight operators' IP addresses before changing or redeploying
the manager. [Manager template](../templates/manager.json)

### Provision and restrict the CDN endpoint

For a fresh installation, deploy the app without a public endpoint. If you
use the manager template, omit its CDN endpoint for the initial deployment.
In the Bunny dashboard, the manager image's port **3000** can prefill an
endpoint. Remove that entry and confirm the endpoint list is empty before
clicking **Deploy**.
[Bunny dashboard endpoint settings](https://bunny.net/docs/magic-containers/deploy#configure-endpoints)

Once the container is deployed, add a CDN endpoint on container port **3000**.
Leave origin SSL off so the CDN terminates HTTPS and forwards HTTP to the container.
Before starting GitHub or shared runners, [configure the Pull Zone and manager
to authenticate that hop](#troubleshoot-runner-telemetry).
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
URLs of the public, default and extra hostnames and the request URL patterns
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

### Configure a custom domain

Use a hostname you control. The example uses `ci.example.org`. Keep the
[CDN endpoint](https://bunny.net/docs/magic-containers/endpoints) restricted
and finish the cache policy and purge above before attaching a hostname.

1. Open the endpoint's Pull Zone in Bunny. Under **General → Hostnames**, add
   `ci.example.org`. Copy the exact CNAME target Bunny displays. The example
   below calls that target `zone.example.org`.
2. For a subdomain, create a DNS-only CNAME named `ci` pointing to that target.
   At the apex (`example.org`), use Bunny DNS CNAME flattening at `@` or an
   equivalent ALIAS record. If your DNS service lacks flattening, use a
   subdomain. [Bunny custom hostname guide](https://bunny.net/docs/cdn/custom-hostname)
3. Wait for DNS to resolve. Under **Hostnames**, enable SSL, select **Add
   Free Let's Encrypt Certificate** and complete validation. Once active,
   turn on **Force SSL** for the hostname. Keep the container connection
   HTTP on port 3000. [Certificate setup](https://bunny.net/docs/cdn/ssl-setup)
4. Set `PUBLIC_URL=https://ci.example.org` (or `https://example.org` for
   the apex). Use only an HTTPS origin, without credentials, path, query or
   fragment. Optionally set `BUNNY_CNAME_TARGET=zone.example.org` to show
   the DNS target in Settings. This value alone never authorizes a host.
5. Register `https://ci.example.org/auth/github/callback` in the GitHub
   OAuth App, substituting your actual origin. Update its homepage as well.
   For a move, select **Add callback URL** and keep the previous callback
   during the transition. [GitHub OAuth App settings](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)
6. Redeploy the manager for environment changes. After the checks below,
   an installation Admin can open **Settings → Domain** to verify
   the DNS target, canonical URL, extra hosts, HTTPS connection in this
   browser and exact GitHub callback. Check certificate issuance and renewal
   in the Pull Zone.

#### Move an existing installation

Before switching, route both names to the same manager with TLS and the same
cache and forwarding rules. Keep the old name in the manager environment
during the move. For example, use these settings for the new manager.

```dotenv
PUBLIC_URL=https://ci.example.org
PUBLIC_EXTRA_HOSTS=old.example.org,endpoint.example.org
BUNNY_CNAME_TARGET=zone.example.org
```

Extra hosts are distinct, comma-separated DNS names without schemes, paths,
ports, wildcards or the canonical host. Include the provider's default host
only if you want it accepted. Dashboard and sign-in requests on an extra
host receive a temporary redirect to the canonical URL. Sign in again on
that origin. Dashboard API calls and Buildkite telemetry keep their ordinary
authentication checks and run directly on either name. Supervisor calls under
`/v1/runner/` require the canonical host. Shared runners cannot renew on
the old host. The manager schedules their replacement as soon as it sees
the changed URL, even before the current credential expires.

Keep the old DNS record, TLS and alias active while runners still report
there. The manager stores the telemetry URL it assigns to each new runner.
During reconciliation it compares that URL with the current canonical URL.
It replaces idle runners one at a time, subject to writes, retirement
verification, budgets and spare capacity. The successor registers with
Buildkite as usual and reports to the new canonical URL.

Older reporting runners have no stored URL. Enabling any extra host
refreshes those runners once, even if they already use the canonical URL.
Plan for the temporary cost of a successor. A pool without a base image
cannot create a successor. Select a pinned base image before the move.
If a pool is full, allow headroom or wait for its next release rollout.

Before removing the alias, check the control database with the read-only
query below. Replace `https://ci.example.org` with your new `PUBLIC_URL`
and keep the `/v1/telemetry` path so the comparison uses the full telemetry
endpoint. Wait for zero rows and confirm fresh reports on the new host.

```sql
SELECT pool_id, runner_id FROM runners
WHERE deleted_at IS NULL AND (telemetry_token_hash IS NOT NULL
  OR EXISTS (SELECT 1 FROM runner_credentials c WHERE c.runner_id = runners.runner_id))
  AND telemetry_url IS NOT 'https://ci.example.org/v1/telemetry';
```

Then remove the alias and old OAuth callback, redeploy the manager and
retire the old hostname.

### Verify hostname access

Keep the operator-only restriction in place. From an IP outside the
allowlist, check that the restriction covers the public, default and extra
hostnames. Wait for the manager to acquire the database lease and apply its
migrations. Run the
[CDN response check](#check-responses-through-the-cdn) from an allowed IP.
Open the endpoint to users and sign in as the enrolled Admin only after the
check passes and raw request logging is off.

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

## Validate before enabling writes

- Restrict the endpoint to preflight operators before changing its caching or
  header rules. Repeat the [CDN response check](#check-responses-through-the-cdn)
  under that restriction before reopening access.
- With writes off, test an enrolled user and an unapproved account. Warm a
  private fleet response as the enrolled user. Request the same URL from
  another client without that session and confirm it cannot read the private
  response. Check the default Bunny hostname too. The server returns `421`
  for any host outside `PUBLIC_URL` and `PUBLIC_EXTRA_HOSTS`. Check that fleet and activity
  events arrive promptly through the CDN.
- When the CDN and read-only access checks pass, set `BK_BUNNY_WRITES=on`
  and redeploy the same disposable manager app. Leave `BK_BUNNY_VERIFIED` unset
  for the first Fixed runner. With writes enabled, the manager can grow the
  pool. Automatic retirement stays disabled while its checks are unset.

## Configure the first pool

1. As an installation Admin, open **Settings → Limits**. Enter the
   Bunny application quota from the dashboard and **Fleet maximum runners**. The quota
   includes other apps in the same account, including the manager.
2. Open **Pools → New pool**. Choose a region and a runner size. Under
   **Job routing**, select **Buildkite**, then choose the cluster and
   self-hosted queue. The manager fills the queue UUID and key together.
   Check the suggested pool name or enter your own. The runner name template
   follows the pool name unless you edit it in **Advanced**.

   The dashboard suggests the published runner image registry when
   `BK_BUNNY_RELEASE_REGISTRY_ID` is set. If prompted, choose a registry,
   repository and tag. For public registries, type a repository prefix before
   searching. The dashboard looks up the Linux AMD64 digest automatically.
   Expand **Advanced** to review the full digest. The pool uses that pin even
   if the tag later moves.

   If no regions appear, enter the region code in **Name and region**. If
   no Buildkite clusters appear, enter the cluster ID, queue ID and queue
   key in **Job routing**. When choices are available, switch to manual entry
   in **Advanced** using **Enter region code manually** or **Enter queue
   details manually**. You can also enter a registry ID or Linux AMD64
   digest in **Advanced**. Verify the architecture yourself when you
   provide the digest. The deployer's Bunny
   API key, database settings, GitHub credentials and manager keys stay in the
   manager environment.
   [Bunny image requirements](https://bunny.net/docs/magic-containers/image-registries)

   **Pasting a token.** Use a [Buildkite agent token](https://buildkite.com/docs/agent/self-hosted/scoped-agent-tokens)
   restricted to the pilot queue. When you create a pool or replace its token,
   the manager checks the token against the configured organization, cluster
   and self-hosted queue before saving. This check does not start a runner.

   - **Save blocked.** Check for a rejected, unclustered, expired or revoked
     token, a different organization or cluster, or a queue the token cannot
     access. The manager also blocks the save if the queue is missing or
     hosted by Buildkite, the queue key is wrong, the queue check fails or
     the save times out.
   - **Saved as unverified.** The queue checks passed, but Buildkite did not
     provide enough information to confirm the token’s identity or restrictions.
     Start with one runner and confirm it registers on the intended queue before
     scaling out.
   - **Warnings.** Even a verified token can have an IP allow list. Check that
     it includes the runner container’s outbound IP address. Also check for
     paused dispatch or a missing **Run jobs** permission. When a save completes
     with warnings, the dashboard groups them with status badges and next steps
     to review before scaling out.

   **Generating a token.** When available, **Generate a queue token** is
   selected in **Advanced**. Clear it to paste an existing token instead.
   The manager confirms the queue binding in Buildkite’s
   creation response and encrypts the new token with the pool.
   An unconfirmed result can leave a token labeled
   `MagicKites pool <pool ID>` in Buildkite. Check Pools and the cluster's
   **Agent Tokens** before retrying, and revoke any unused token. A refused
   generation can be retried with a manually created queue-scoped token.

   In **Advanced**, check **Maximum runners** and choose a runner name
   template distinct from your manually deployed runners. The manager checks
   the template against existing Bunny apps.

3. Choose **Create pool** and review any token warnings. In the pool’s
   **Settings → Scaling** page, save a Fixed target of one runner for the
   pilot. If **Scaling** is read-only or you see **Overview** or **View pools**
   instead, ask a pool administrator to save the scaling settings.
   Automatic scaling requires a saved policy, **Maximum runners**,
   and **Fleet maximum runners**. Provider writes must be enabled for the
   manager to launch runners.
   [Pool and operation reference](../apps/manager/server/README.md#pools-and-operations)
4. In Fleet, confirm the first runner registers on the intended Buildkite
   queue. Match its Bunny app, pod, and release tags to the deployed container.
   If registration fails, check the runner logs, queue key, and the token's
   queue binding and **Run jobs** permission.
5. In Buildkite, create a build at the commit with the smoke pipeline. Confirm
   it checks out the repository, reports `x86_64`, and uploads
   `smoke-output/runner.txt`. Match its agent and pod to the runner you just
   verified. If App-token checkout reports that the **GitHub** repository
   provider is required, check the full-access installation in **Repository
   Providers**, the queue checkout setting, and **Code repository access**.
   If SSH checkout fails, verify the SSH repository URL, the queue's GitHub
   App checkout setting, **Read secrets**, the secret access policy, and the
   secret name in both the upload and smoke steps. When switching off App
   checkout, drain and replace any pods that used it before retrying. For a
   managed pool with verified retirement checks, use **Turn pool off** and
   wait for the old runners to be removed. Then use **Turn pool on** to
   restore its saved policy. For an initial pilot without verified checks,
   use a fresh SSH pilot runner and queue. Verify the new job's SSH remote
   on the newly registered runner.
   [Verify the SSH remote](quickstart.md#switch-a-pilot-from-github-app-checkout-to-ssh)
   Record the build URL or job ID, runner image digest, `agentVersion`
   captured above, and observed result in the pilot record.

### Runner CPU and memory limits

Set optional CPU and memory limits when creating a pool. CPU uses cores in
increments of 0.001 and memory uses whole MiB. Both must be positive when set.
The manager applies these limits only when it creates a runner. See the
[Bunny runner limits guide](runner-limits.md) for measured memory, ephemeral
disk, `/tmp` tmpfs, gVisor, and lane-sizing guidance when choosing a pool size.

Save new limits in **Runner setup** while the pool runs. New runners use them
at once. The control loop replaces existing runners one at a time as they
become idle, which needs provider writes (`BK_BUNNY_WRITES=on`) and verified
[retirement checks](#validate-retirement-after-the-first-smoke-build).
**Runner setup** shows **Updating** with how many runners already use the
saved setup. Only a change of job routing or queue still needs the pool off
and empty, with its actions finished.

Per-runner limits apply to the **Runner number** in the runner name and carry forward
when that number is reused. Leave a field blank to use the pool limit.
Leave the pool limit blank to use Bunny's maximum for that resource.

Bunny provides a fixed maximum per runner. It is normally **8 cores and 32 GB**
and is **1 core and 4 GB** on trial accounts, plus a fixed **10 GB**
temporary disk per service (wiped when the runner stops; smaller than GitHub's 14 GB
default). For each resource, MagicKites keeps the last verified account
maximum through read failures and uses a live app allocation only until it
verifies the account maximum. Without either value, the trial allowance is the
validation maximum. All saved, new, and edited limits—summed across the primary
runner and any optional extra services—must fit that active
maximum; there is no grandfather bypass for previously saved over-limit pools.
If an existing saved pool exceeds Bunny's maximum, Fleet and **Runner
setup** flag it and MagicKites refuses to create new runners until the
limits are lowered and saved. Fleet shows observed pod usage, per-container
status and restarts, the settings resolved at runner launch, and the Bunny pod
maximum. Pod readings use the app overview's allocation when available, and
Fleet uses the standard account allowance as its display fallback. A configured
value describes what the runner was asked to apply. Check the runner logs for
enforcement warnings.

Pools default to a single `runner` container with zero extra configuration. You
can optionally attach sidecar containers (such as Postgres on `localhost:5432`,
all required to be ready before a runner counts as healthy) and up to **2
persistent volumes** per app (**1–100 GB** each, **10 MB/s** read/write
throughput, **$0.10/GB-month** per pod replica). **Costs → Overview** estimates
[provisioned storage](https://bunny.net/docs/magic-containers/pricing#persistent-volumes)
from app confirmation to deletion, prorated by UTC month. Containers in one pod
share each volume. Check Bunny for [detached instances](https://bunny.net/docs/magic-containers/persistent-volumes#scaling-behavior)
and external changes. Apps created before migration 050 lack allocation records.
Volume estimates stay separate from runner totals, forecasts and budgets.

Every runner image also runs a
forced `pre-exit` disk cleanup hook after each job (pass, fail, or cancel) and
a pre-job 90% disk guard so ephemeral usage stays below Bunny's 10 GiB eviction
threshold; the control loop pauses or replaces runners at ≥90% ephemeral usage
and records pod evictions distinctly in Activity and Analytics. See the
[Postgres sidecar recipe and storage guidance](quickstart.md#multi-container-sidecars-postgres-on-localhost-and-storage-guidance).

Use a runner image that supports these settings. The manager passes them as
container environment variables. The image enforces one agent per container
(rejecting `BUILDKITE_AGENT_SPAWN` values other than `1`, `--spawn*` CLI flags,
and spawn-per-CPU/priority variables) for reliable registration, drain, and
10 GiB per-container disk isolation. With writable cgroup v2 controllers, the bundled native
bootstrap joins a Linux cgroup v2 with the configured CPU bandwidth and memory
limits before starting checkout, hooks, or job commands, while the agent and
reporter run in a separate cgroup under the pod's own maximum. When cgroup v2
is unavailable or read-only (such as Bunny Magic Containers under gVisor), the
entrypoint wraps the bundled bootstrap with the 50 ms in-container supervisor
(`bunny-limit-job`), which pins CPU affinity to `ceil(CPU cores)`, throttles
CPU with a token bucket (`SIGSTOP`/`SIGCONT` with a 0.2 CPU-second burst,
resuming before forwarding termination signals), enforces memory with an
emulated single-victim kernel OOM killer (writing a kernel-style
`Out of memory: Killed process ...` log line and warning annotation while
leaving siblings and the parent alive), and exports unset toolchain sizing
hints (`MAGICKITES_MEMORY_LIMIT_MIB`, `CARGO_BUILD_JOBS`, `MAKEFLAGS`,
`CMAKE_BUILD_PARALLEL_LEVEL`, `DOTNET_PROCESSOR_COUNT`,
`DOTNET_GCHeapHardLimit`, `JAVA_TOOL_OPTIONS`, `GOMEMLIMIT`, `NODE_OPTIONS`)
without overriding pipeline variables and without setting `RLIMIT_AS`. Memory
accounting reads `Pss` from `/proc/<pid>/smaps_rollup` with an `RssAnon`
fallback so shared library pages are not double-counted across workers. Under
the in-container supervisor, `/proc/meminfo` still shows Bunny's pod maximum,
each container's writable filesystem remains bounded by Bunny's 10 GiB
per-container ephemeral disk limit (while Bunny's overview API reports a single
per-pod disk figure), and processes daemonized after a job's bootstrap exits are no longer
tracked once the supervisor returns. Telemetry reads
throttling from the job cgroup once the latest job reports attachment to its
CPU quota, reads per-job peak memory, OOM kills, CPU throttling, and enforcement
mode from the supervisor when cgroup v2 files are absent, and reports the
active enforcement status in fleet, pool, and runner detail views. If the bundled bootstrap,
writable cgroup v2 controllers, and supervisor are all unavailable, the runner
warns and continues under Bunny's pod maximum. External services need their own
limits. Job code shares the agent's user, so the limits are for trusted
workloads.

## Limits glossary

MagicKites uses one operator-facing name for each capacity and resource limit:

| Limit                         | Scope                         | What it caps                                                                                                                                                                |
| ----------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Maximum runners**           | Pool (Admin)                  | Hard cap on how many runners the pool can run at once. Lowering it also clamps active targets and **Maximum runners right now** without rewriting the saved scaling policy. |
| **Maximum runners right now** | Pool (Manager or Admin)       | Temporary day-to-day cap on live runners in the pool. Cannot exceed the pool's **Maximum runners**.                                                                         |
| **Fleet maximum runners**     | Installation (Admin)          | Hard cap on total runners across all managed pools combined.                                                                                                                |
| **Bunny application quota**   | Installation (Admin)          | Total Bunny Magic Containers apps allowed in the account, including the manager and any non-runner apps.                                                                    |
| **Maximum CPU**               | Pool default or runner number | Per-runner CPU limit in cores (0.001-core increments), up to Bunny's maximum CPU (normally 8 cores, or 1 core on trial accounts).                                           |
| **Maximum memory**            | Pool default or runner number | Per-runner memory limit in whole MB, up to Bunny's maximum memory (normally 32 GB, or 4 GB on trial accounts).                                                              |

## Validate retirement after the first smoke build

With the pilot runner and successful smoke build in place, run the applicable
[provider pilot checks](provider-capabilities.md) and
[retirement checks](../packages/control/drain/README.md#pilot-gates) on
disposable resources. The
[hosted pilot checklist](../buildkite-magic-containers-plan.md#validate-private-pilots)
covers lifecycle and recovery scenarios.

Once the retirement checks pass, set `BK_BUNNY_VERIFIED` to the verified values
and redeploy. Retirement requires `registration-mapping`,
`per-agent-pause-barrier`, `pause-note-and-expiry`, `resume`, and `scoped-delete`.
Leave retirement disabled if any of those checks is missing. The sixth
supported value is `usage-estimate`. Add it after comparing modeled usage with
Bunny's charges. Enforcing budgets require validated, sufficiently fresh usage.
An unknown gate name prevents startup. Record other results, including CDN
stream latency, in the [pilot record](../buildkite-magic-containers-plan.md#pilot-results).

## Scale an idle queue to zero

For a dedicated self-hosted queue that can tolerate cold starts, choose **Follow waiting jobs, down to zero**
in Setup or the pool’s scaling settings. While a pool uses Queue mode, no other unarchived
pool can use the same Buildkite queue. If existing pools share it, automatic queue scaling
holds the current count and raises an Activity warning. Move the other pools to separate
queues or switch out of Queue mode. All jobs on that queue count,
including those with extra agent tags, so make sure every job can run on this pool.
Prefer Activity for immediate dispatch or if advanced queue metrics are unavailable.

1. Verify the [queue metrics contract](provider-capabilities.md#queue-scaling) with writes off.
   Start with a target of one and five idle minutes. Confirm the target changes from zero
   to one on a scheduled job. Check Activity for missing metrics.
2. Once the usual write and retirement checks pass, measure queue wait, startup and idle
   cost in Analytics. Allow for the metrics bucket, the manager’s one-minute polling
   interval, image pull and Buildkite registration. A schedule can still close the pool.
3. Set the target to the most jobs to serve in parallel. The manager requests the sum of
   running and scheduled jobs up to that target. It keeps existing runners through a burst.
   Once both the queue and agents stay idle for the configured time, normal retirement
   drains the entire pool. If metrics are stale, missing or dispatch is paused, demand holds
   at the current count, which may be zero. Use a manual start or switch to Fixed to recover.
   Power controls, explicit overrides, capacity limits, schedules and budget holds still apply.

[Bunny prices](https://bunny.net/docs/magic-containers/pricing) CPU by consumption and
RAM in hourly 64 MB blocks including overhead. Removing a runner saves its future idle
usage, not its full CPU allocation. A continuously idle 512 MB workload for 720 hours
at $0.005 per GB-hour would cost about $1.80 in RAM alone (eight blocks at $0.005/16).
Weigh that against extra downloads, cache misses and queue delays. The manager stays on.
The dashboard estimates runner costs under **Costs** and uses Bunny's standard regional prices (or your custom price across regions). Check the
actual account bill, especially when data sent out crosses pricing zones. Compare transfer prices in **Costs → By region**, edit monthly limits in **Budgets**, and manage custom prices in **Settings → Bunny**.
**Savings** compares estimated spend for the last seven complete UTC days with the preceding seven days.
Workload changes also affect that difference. The idle slider estimates a separate opportunity
based on measured idle cost. Eligible pools offer **Scale to zero when idle** after two minutes.
**Runner sizing** compares current limits with recent peaks and flags memory or CPU pressure.

## Pilot an upgrade and rollback

Enable writes and record the five retirement checks. For GitHub Actions and
shared pools, skip step 3. The manager verifies the new supervisor through
authenticated credential renewal.

1. Build and push two runner versions to the same image repository in the
   registry configured for the pool. Use SemVer tags without a leading `v`
   or build metadata, such as `0.1.0-pilot.1` and `0.1.0-pilot.2`. Record
   their Linux AMD64 digests and start the pilot pool on the first version.
2. For a Fixed target of one, set **Maximum runners** and **Maximum runners right now** to at
   least two. Leave a spare runner slot under **Fleet maximum runners** and a spare app
   slot under Bunny's account quota. Any enforcing budget must allow the
   extra runner while both versions are up.
3. For Buildkite-only pools, create a separate Buildkite pipeline in the
   pool's cluster for upgrade smoke. In **Build Triggers**, turn off code
   pushes and pull requests. For an existing
   GitHub-backed pipeline, choose **Disable Incoming GitHub Webhook Processing**
   under **Settings → GitHub** to stop repository events, including tag pushes.
   The manager starts upgrade smoke through the Buildkite API and supplies the
   target variables below.
   [Buildkite trigger defaults](https://buildkite.com/docs/pipelines/configure/auto-create-build-triggers) · [GitHub webhook settings](https://buildkite.com/docs/pipelines/source-control/github#disabling-incoming-github-webhook-processing)
   Set `BK_BUNNY_UPGRADE_SMOKE_PIPELINE` to that pipeline's slug. Commit the
   [upgrade-smoke example](../examples/upgrade-smoke/.buildkite/pipeline.yml)
   as `.buildkite/upgrade-smoke.yml` on the repository's `main` branch. Keep
   the ordinary smoke file at `.buildkite/pipeline.yml` if both pipelines use
   this repository. On a queue available during upgrades, configure the
   upgrade pipeline's initial dashboard step to run
   `buildkite-agent pipeline upload .buildkite/upgrade-smoke.yml`. Leave
   interpolation enabled by omitting `--no-interpolation` and leaving
   `BUILDKITE_PIPELINE_NO_INTERPOLATION` unset. The upload resolves the
   manager-provided `MAGICKITES_SMOKE_QUEUE`, `MAGICKITES_SMOKE_APP`, and
   `MAGICKITES_SMOKE_POD` so the smoke job targets the successor. If this
   pipeline uses SSH deploy-key checkout, authorize it in the secret's access
   policy and add `checkout.ssh_secret` to the upload and smoke steps.
   [Manager setup reference](../apps/manager/server/README.md)
4. Sign in as a pool Admin and open **Releases**. In the pool's row, choose
   the target version and select **Update**. Pilot tags in the saved registry
   work without a published GitHub release. If the image is outside the list,
   open the pool's **Technical details**, enter its **Version** and **Image ID
   (digest), Linux AMD64**, then choose **Set version**. Leave reduced capacity
   unchecked for a create-first replacement. If a Buildkite-only pool has no
   compatible smoke pipeline, scale it to zero and wait for every runner
   to stop before changing the image.
5. Follow the operation in **Activity**. For a create-first replacement,
   verify readiness before the original runner retires.
   - **GitHub Actions and shared pools** — Confirm that the new supervisor
     checked in and the original runner retired.
   - **Buildkite-only pools** — Verify the passing smoke job. Use the
     [Buildkite job lookup](quickstart.md#verify-the-smoke-jobs-agent) to compare
     its `agent.id` with the new agent ID. Match the `bunny-pod-id` tag to
     the new pod in Bunny. The old agent may appear as `stopped` after
     retirement. Confirm it is disconnected and receives no new jobs. If the
     smoke job failed, fix the smoke pipeline, then choose **Retry smoke
     check** on the pool in **Releases**. The retry starts a new build with
     its own tag; rebuilding the failed build in Buildkite doesn't count.
6. To test rollback, choose **Roll back** on the pool in **Releases** and
   confirm the previous version. Repeat the checks in step 5 and run a
   representative workload on the restored version.

For published release discovery, see [fleet controls and releases](#fleet-controls-and-releases).

## Pool runner image

Every pool runs its pinned release of the one [shared runner image](runner-image.md).
Pools have no toolchain variant. The manager creates each runner app from the
pool's registry, repository, version tag, and Linux AMD64 digest, and
**Releases** upgrades every pool the same way.

Pools that used a toolchain variant before this change move to the shared image
on upgrade: the migration drops the stored variant, and each runner still on a
`-<variant>` tag counts as outdated until it is replaced with the pool's pinned
shared image. `POST /v1/pools` and `PUT /v1/pools/{id}/configuration` ignore an
`imageVariant` field.

To give a pool more tools, pin a derived image as described in
[Use your own container image](runner-image.md#use-your-own-container-image).

## Wake the manager on scheduled jobs

Leave the optional secret `BK_BUNNY_WEBHOOK_SECRET` empty to use polling alone.
For faster queue detection, use a dedicated random webhook token and follow
the [Buildkite signature and queue setup](../apps/manager/server/README.md#wake-on-scheduled-jobs).
The manager continues polling when deliveries are delayed or throttled.

## Tune burst capacity

Both optional manager settings apply installation-wide. Start with writes off when
reviewing Queue targets. Retirements still require the usual pilot checks.

- `BK_BUNNY_TRIM_IDLE=on` (the default; set `off` to disable) lets a dedicated Queue pool shed one continuously idle
  runner per decision while other jobs run. Each candidate
  needs the pool idle interval, advancing queue evidence and the same unpaused
  agent with no intervening job or change to its reported finish time. Losing
  the timestamp restarts the idle interval. Future timestamps cannot qualify.
  A paused, starting or unidentified runner suspends new trims. The manager
  must still have 90 seconds left in the three-minute observation window when
  it sends the pause. If a fresh check after final usage leaves 10 seconds or
  less, the manager releases its own pause and keeps the runner.
  Explicit runner counts take precedence. Queue mode has no warm minimum.
  The normal empty-queue timer still handles zero.
- `BK_BUNNY_PARALLEL_STARTS=3` lets a scale operation overlap parallel runner startups.
  Choose 1 through 8 (default 3). Each app still needs its own reservation,
  budget admission and confirmed Bunny ID before another request. A lost response
  stops the pipeline for reconciliation. Each runner gets 15 minutes to
  register from the time its app ID is confirmed. An app missing from a list
  still counts against quota until its removal is confirmed. This can delay
  the next create. Replacements and upgrades stay serial.
  Larger windows can spend more if a burst ends before the new agents register.

## Rotating a Bunny scoped API key

Bunny scoped API key permissions cannot be edited after creation (Bunny's API
has no update call for scoped keys). To add a missing permission such as
`MagicContainers.Statistics` or rotate the key:

1. Create a new Bunny scoped API key with all four Magic Containers permissions:
   **Create**, **Read**, **Delete**, and **Statistics**, with resource
   selection **All** (`{"MagicContainers":["*"]}`)
   and `GlobalAllow` off (`false`).
2. Update `BUNNY_API_KEY` on the manager container to the new key—keeping
   `SESSION_KEY`, `SECRETS_KEY`, and database settings unchanged—and redeploy
   the manager.
3. Open **Settings → Bunny** (click **Re-check permissions**
   if needed) and confirm that app listing, app reads, metrics charts, and cost
   summaries return HTTP 200 when an app is available. Both zone lists should
   return HTTP 403. Confirm that any missing-permission alert in **Alerts**
   has resolved.
4. Delete the old Bunny scoped API key in the Bunny dashboard once the rotated
   manager is healthy.

## Troubleshoot runner telemetry

Buildkite runners automatically send optional in-pod metrics (memory, memory
pressure, OOM kills, CPU throttling, builds-directory size, leftover
executables, and recent job summaries) to `PUBLIC_URL/v1/telemetry` using a
per-runner bearer token. Telemetry is runner-reported only: scaling, drains,
budgets, and cost estimates rely on Bunny and Buildkite observations rather than
runner reports.

For GitHub and shared runners, allow POST requests to `/v1/runner/renew`,
`/v1/runner/telemetry`, `/v1/runner/claim` and `/v1/runner/report` on the
HTTPS host in `PUBLIC_URL`. Forward `Authorization`, `X-MagicKites-Runner-Id`
and `X-MagicKites-App-Id` unchanged.

On Bunny Magic Containers, authenticate the Pull Zone without tracking
rotating edge IPs. Leave `RUNNER_HTTPS_PROXY_IPS` unset.

1. Generate a dedicated 32-byte secret with
   `openssl rand 32 | basenc --base64url | tr -d =`. Set it as the manager
   secret `RUNNER_HTTPS_PROXY_SECRET`. Keep it out of runners and logs.
2. In the manager's Pull Zone, create two [edge rules](https://bunny.net/docs/api-reference/core/pull-zone/addupdate-edge-rule).
   Replace `ci.example.org` with the host from `PUBLIC_URL` and keep the
   [scheme in each URL match](https://bunny.net/docs/cdn/edge-rules/trigger-path).

   - For `http://ci.example.org/v1/runner/*`, choose **Block Request**.
   - For `https://ci.example.org/v1/runner/*`, use two **Set Request Header**
     actions on requests to the origin. Overwrite `X-MagicKites-Proxy-Secret`
     with the secret from step 1 and `X-Forwarded-Proto` with `https`.

The secret authenticates the proxy. The HTTP hop to the manager carries
both the secret and runner credentials in plaintext. Use this setup only
over a trusted origin network.

For a fixed TLS terminator, you can instead set `RUNNER_HTTPS_PROXY_IPS` to
its comma-separated connecting IP addresses. Restrict origin access to the
proxy and overwrite `X-Forwarded-Proto` with the actual client scheme.
The manager accepts an HTTP hop only with `X-Forwarded-Proto: https`
and either a matching secret or a listed peer. With neither configured,
only direct HTTPS works. Check
`runner-request-failed` logs for status 400 if renewal fails at startup.

After a supervised runner restarts, its original bootstrap may already have
rotated. The manager rejects it and waits one minute for a request with
the current credential. If none arrives, the control loop schedules a
replacement. For an open claim matched to a GitHub job, it expires the
credential and releases the claim in one transaction. The old supervisor
can no longer renew, report or claim work. A job still running on an
unresponsive host can be interrupted when the app is retired. It counts
toward demand until GitHub reports completion or the manager confirms
the old app is gone. Look for `supervisor-restarted` in Activity.

When the manager cannot recognize the old token, the fallback is `supervisor-credential-expired`
at most 15 minutes after rotation.
The loop waits for complete observations, enabled writes, retirement checks,
a valid image pin, budget and room to start the successor. If a pool has no
spare capacity, allow headroom for one runner. Repeated expiry on new runners
warrants checking the proxy configuration before adding more capacity.

If runner-reported details are missing in a container's detail dialog:

- Confirm the runner container can reach `PUBLIC_URL` and that any IP
  allowlist or Pull Zone rule permits the relevant POST routes from runner pods.
- Confirm the CDN forwards `Authorization` and `Content-Type: application/json`
  unchanged and does not inject a `Cookie` header.
- Check manager logs for `telemetry-live-pods-error` (returned as `503` while
  verifying a newly started pod against Bunny's live app overview) and see the
  [runner telemetry reference](../apps/manager/server/README.md#runner-telemetry)
  for status codes and limits.

## Manager environment and grants

Set these on the manager container and redeploy after a change. The
[configuration reader](../apps/manager/server/config.ts) trims surrounding
whitespace. **Required** means no default. A blank optional value uses its
default. A missing required value or invalid setting stops startup with exit
status 64. The [manager template](../templates/manager.json) exposes a subset
of these settings.

Use printable ASCII without spaces for tokens. A key of 32 bytes
uses 43 unpadded base64url characters. Generate a separate random key for each
purpose and keep credentials in secret fields.

### Network and sign-in

| Variable                       | Default    | Allowed values and effect                                                                                                                                 |
| ------------------------------ | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_URL`                   | Required   | HTTPS origin only, such as `https://ci.example.org`. Sets the dashboard, OAuth and runner callback origin.                                                |
| `PUBLIC_EXTRA_HOSTS`           | None       | Comma-separated, distinct DNS names excluding the canonical host. Accepts [aliases during a move](#move-an-existing-installation).                        |
| `BUNNY_CNAME_TARGET`           | None       | Pull Zone DNS name to display in **Settings → Domain**. Host access stays unchanged.                                                                      |
| `PORT`                         | `3000`     | HTTP listener port, 1–65535. Match the CDN endpoint to it.                                                                                                |
| `MANAGER_ASSETS_DIR`           | `/app/web` | Directory containing the built dashboard files.                                                                                                           |
| `RUNNER_HTTPS_PROXY_IPS`       | None       | Comma-separated IPv4 or IPv6 addresses of trusted TLS proxies for runner requests.                                                                        |
| `RUNNER_HTTPS_PROXY_SECRET`    | None       | 32-byte key for the [proxy header](#troubleshoot-runner-telemetry). An HTTP hop requires forwarded HTTPS and either the matching secret or a listed peer. |
| `GITHUB_CLIENT_ID`             | Required   | GitHub OAuth App client ID in token format for dashboard sign-in.                                                                                         |
| `GITHUB_CLIENT_SECRET`         | Required   | Matching OAuth App secret in token format for the sign-in exchange.                                                                                       |
| `SESSION_KEY`                  | Required   | 32-byte key protecting the OAuth sign-in transaction.                                                                                                     |
| `SESSION_IDLE_TIMEOUT_SECONDS` | `604800`   | 900–2592000 seconds. Activity extends the session up to the absolute limit.                                                                               |
| `SESSION_MAX_LIFETIME_SECONDS` | `2592000`  | At least the idle timeout and at most 7776000 seconds. Requires sign-in again when reached.                                                               |
| `BK_BUNNY_GRANTS`              | Required   | Comma-separated [GitHub account grants](#grant-access). An empty string leaves only saved access in effect.                                               |

### Bunny and storage

| Variable                    | Default  | Allowed values and effect                                                                                                                |
| --------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `BUNNY_API_KEY`             | Required | Scoped Magic Containers token for app inventory, metrics and runner management.                                                          |
| `BUNNY_DNS_API_KEY`         | None     | Scoped DNS token for permission checks. Supply with `BUNNY_DNS_ZONE_ID`.                                                                 |
| `BUNNY_DNS_ZONE_ID`         | None     | Positive decimal ID without leading zeros of the DNS zone to check.                                                                      |
| `BUNNY_PULLZONE_API_KEY`    | None     | Scoped Pull Zone token for permission checks. Supply with `BUNNY_PULLZONE_ID`.                                                           |
| `BUNNY_PULLZONE_ID`         | None     | Positive decimal ID without leading zeros of the Pull Zone to check.                                                                     |
| `BUNNY_DATABASE_URL`        | Required | Database URL with a host and no embedded credentials. Use `https://` or `libsql://`. HTTP is allowed only for the local loopback server. |
| `BUNNY_DATABASE_AUTH_TOKEN` | Required | Full-access token for the manager database.                                                                                              |
| `SECRETS_KEY`               | Required | 32-byte key distinct from `SESSION_KEY`. Keep it across redeployments to decrypt saved credentials.                                      |

Use distinct tokens for Magic Containers, DNS and the Pull Zone. Each optional
zone check needs both its key and ID.

The [server entry point](../apps/manager/server/main.ts) also reads
`BUNNY_BOOTSTRAP_MAX_WAIT_MS` for the database startup retry limit. Use a
safe integer of at least 1000 milliseconds. Missing or invalid values use
`600000`. Leave `BUNNYNET_MC_PODID` to Bunny. The manager uses the pod ID
or, if absent, the hostname as the prefix of its lease holder ID.

### Buildkite

Leave all four unset for a GitHub-only installation. Setting any one requires
both `BUILDKITE_API_TOKEN` and `BUILDKITE_ORG`.

| Variable                          | Default | Allowed values and effect                                                                                                                                                                                                  |
| --------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BUILDKITE_API_TOKEN`             | None    | Organization API token with the [scopes for the operations you use](#prepare-manager-credentials).                                                                                                                         |
| `BUILDKITE_ORG`                   | None    | Organization slug for API requests. Start with a letter or digit and use letters, digits, `_` or `-`.                                                                                                                      |
| `BK_BUNNY_WEBHOOK_SECRET`         | None    | Random token for [signed queue notifications](#wake-the-manager-on-scheduled-jobs). Use at least 32 characters with eight or more distinct characters. Avoid tokens made by repeating a shorter string. Polling continues. |
| `BK_BUNNY_UPGRADE_SMOKE_PIPELINE` | None    | Pipeline slug for [upgrade smoke jobs](#pilot-an-upgrade-and-rollback) on Buildkite-only pools. Same characters and first character rule as the organization slug, up to 128 characters.                                   |

### Fleet controls and releases

| Variable                        | Default                        | Allowed values and effect                                                                                                                                                              |
| ------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BK_BUNNY_WRITES`               | Required (template sets `off`) | `off` blocks provider mutations. Set `on` after [preflight and validation](#validate-before-enabling-writes).                                                                          |
| `BK_BUNNY_VERIFIED`             | None                           | Comma-separated [pilot check names](#validate-retirement-after-the-first-smoke-build). Record all five retirement checks to retire runners and `usage-estimate` after comparing costs. |
| `BK_BUNNY_POOL_ARCHIVE`         | `off`                          | `on` enables [pool deletion](#delete-a-pool) for authorized users. `off` blocks new requests.                                                                                          |
| `BK_BUNNY_TRIM_IDLE`            | `on`                           | `on` allows [idle trimming](#tune-burst-capacity) while other jobs run in a Queue pool. `off` disables it.                                                                             |
| `BK_BUNNY_PARALLEL_STARTS`      | `3`                            | 1–8 concurrent runner starts per scale operation.                                                                                                                                      |
| `BK_BUNNY_MAX_REPLICAS_PER_APP` | `10`                           | 1–100 pod replicas per Bunny app in one region.                                                                                                                                        |
| `BK_BUNNY_RELEASE_REPOSITORY`   | `jatmn/MagicKites`             | Public GitHub `owner/repo` for release checks. Owner uses 1–39 letters, digits or hyphens. Repository uses 1–100 of those characters plus `.` and `_`.                                 |
| `BK_BUNNY_RELEASE_CHANNEL`      | `stable`                       | `stable` skips prereleases. `prerelease` includes them alongside stable releases.                                                                                                      |
| `BK_BUNNY_RELEASE_REGISTRY_ID`  | None                           | Bunny registry ID, 1–128 printable ASCII characters without spaces. Required to use published digests for the matching image repository.                                               |
| `BK_BUNNY_MANAGER_RELEASE`      | `dev`                          | Version string reported for the running manager. Use the image's build-time value from `MANAGER_RELEASE`.                                                                              |
| `BK_BUNNY_VARIANT_IMAGES_JSON`  | Unset                          | Deprecated. The manager ignores any nonblank value and logs `deprecated-variable` once at startup. Remove it and use the [shared image](#pool-runner-image).                           |

### Grant access

Set `BK_BUNNY_GRANTS` to `<numeric-github-id>:<role>:<pool-id>` entries.
Use a positive numeric GitHub ID without leading zeros and an exact pool ID,
or `*` for the installation and all pools. Repeat the same ID and role for
additional pools.
Keep a trusted `<numeric-github-id>:admin:*` entry for recovery.
[Users](../apps/manager/auth/README.md#manage-access) adds saved user and
team grants alongside environment grants. Without a grant the account has no
access. Custom permission sets grant only the selected actions.

Each built-in role includes the preceding roles at the same scope.
[Grant checks](../apps/manager/auth/grants.ts) apply to the target pool or
installation. An installation action requires `*`.

| Minimum role | Scope                | Grants                                                                                                                                                 |
| ------------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `read-only`  | Pool                 | `view-status`                                                                                                                                          |
| `read-only`  | Pool or installation | `view-usage`, `view-policy`                                                                                                                            |
| `manager`    | Pool                 | `edit-schedule`, `edit-scaling-policy`, `set-manual-override`, `start-pool`, `stop-pool`, `set-operating-limit`, `scale`                               |
| `manager`    | Pool                 | `pause-agent`, `resume-agent`, `replace-runner`, `retire-runner`, `view-logs`, `set-runner-name-pattern`, `set-runner-resources`, `approve-github-job` |
| `manager`    | Installation         | `pause-fleet`                                                                                                                                          |
| `admin`      | Pool                 | `delete-pool`, `change-pool-queue`, `change-agent-token`, `set-pool-region`, `change-pool-release`, `upgrade`, `rollback`                              |
| `admin`      | Pool or installation | `set-capacity-ceiling`, `edit-budget-policy`, `raise-budget`, `release-hold`, `manage-alerts`                                                          |
| `admin`      | Installation         | `create-pool`, `stop-fleet`, `set-application-quota`, `manage-users`                                                                                   |

### Delete a pool

**Pool → Settings → Delete pool** requires both `BK_BUNNY_POOL_ARCHIVE=on`
and the `delete-pool` grant for that pool. Pool and installation Admins have
this grant. For a custom permission set, include `view-status` to see the pool
and `view-policy` to open Settings.

1. Keep archival off until **every manager that can take over or roll back
   understands archived pools**. Replace older standby and rollback images first.
2. The template omits this flag. In Magic Containers, open the deployed
   manager's **Container Settings → Edit → Environment Variables**, add
   `BK_BUNNY_POOL_ARCHIVE=on` and select **Update Container**. Verify that
   `GET /v1/fleet` returns `poolArchiveEnabled` set to `true`.
3. Check the pool and runners in the confirmation dialog. An empty pool with
   no unresolved work is archived immediately. Otherwise the pool turns off,
   lets jobs finish and waits for runner removal and outstanding operations.
   Removing runners needs provider writes and the five retirement checks.
   Archival keeps the pool ID and history and removes the saved agent credential.

Setting the flag back to `off` blocks new deletions. Any deletion already
underway continues until the runners are gone and all operations are resolved.
The manager then archives the pool. Archives remain in the database, so
rollback still requires a manager that understands them.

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
   `MagicContainers.Read`, and `MagicContainers.Delete` for all apps. Leave
   Update and other products out. Read can expose the environment values for
   every app in the account, and Delete can remove any app. Use a CI-only Bunny
   account where possible. [Scoped-key observations](provider-capabilities.md#bunny-magic-containers)
4. Create a Buildkite API access token for the chosen organization. Use
   `read_agents` for registration reads and GraphQL access for busy and paused
   state. Agent pause and resume use `write_agents`. Queue changes also use
   `read_clusters`. The manager API token is separate from the queue-scoped
   agent token saved for each pool. [Buildkite API access tokens](https://buildkite.com/docs/apis/managing-api-tokens)
5. Generate two separate 32-byte keys encoded as unpadded base64url. Run
   `openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'` once for each key.
   Keep the same `SECRETS_KEY` when redeploying against the same database so the
   manager can still decrypt saved pool credentials.

## Create the manager app

Create one container in one base region with minimum and maximum replicas both
set to **1**, a 30-second termination grace period, and no volumes. Select the
manager image by its immutable version tag and confirm the digest shown by
Bunny matches your recorded digest. Add a CDN endpoint on container port
**3000** and attach the public HTTPS hostname. Leave origin SSL off so the CDN
terminates HTTPS and forwards HTTP to the container. Configure it to preserve
the public `Host` header and bypass caching for application responses. Only
content-hashed UI assets may be cached.
[Manager template](../templates/manager.json) · [Bunny CDN endpoints](https://bunny.net/docs/magic-containers/endpoints)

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

Deploy and open the configured HTTPS URL after the manager has acquired the
database lease and applied its migrations. Sign in as the enrolled Admin.
Grants are a comma-separated list of `numeric-id:role:pool-id` entries. Use
`read-only`, `manager`, or `admin` for the role and `*` for installation-wide
access. [Authentication reference](../apps/manager/auth/README.md)

## Configure the first pool

1. As an installation Admin, open **Fleet capacity** and enter the Bunny
   application quota from the dashboard and a fleet ceiling. The quota includes
   other apps in the same account, including the manager.
2. Under **Pools**, choose **Create pool**. Supply a pool ID, Buildkite cluster
   and queue UUIDs and queue key, and the queue's scoped agent token. Enter the
   Bunny region code and registry ID, the runner image namespace, name, version
   tag and digest, a name pattern such as `ci-linux-%02d`, and the pool ceiling.
3. Open the pool settings and save a scaling policy. Start with a Fixed target of
   one runner for the pilot. Pool creation saves configuration only. Provider
   writes must be enabled for the manager to launch runners.
   [Pool and operation reference](../apps/manager/server/README.md#pools-and-operations)

## Validate before enabling writes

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
  lists the hosted lifecycle and recovery scenarios. Add a check to
  `BK_BUNNY_VERIFIED` only after it passes.
- Once the checks relevant to the installation have passed, set
  `BK_BUNNY_WRITES=on` and redeploy the manager. Confirm the first runner
  registers on the intended queue and runs the smoke pipeline. Keep the
  `usage-estimate` gate unset until you've compared modeled usage with Bunny's
  charges. Enforcing budgets require validated, sufficiently fresh usage.

For release discovery and managed upgrades, configure the release registry
and a trusted Buildkite upgrade smoke pipeline as described in the
[manager server reference](../apps/manager/server/README.md). See the same
reference for safely enabling [empty-pool archival](../apps/manager/server/README.md#pools-and-operations).

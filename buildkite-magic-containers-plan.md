# Self-hosted Buildkite agents on Bunny Magic Containers

Implementation plan · November 27, 2026 · Private development phase

Give a team a versioned public image it can deploy in its own Bunny account. The operator supplies a Buildkite token and queue, optionally names the agent, and can run a shell job in that container. Buildkite owns job dispatch and job state. The operator owns the infrastructure, credentials, update timing, and bill. Use Bun for project dependencies, tests, packaging, and release tooling. Each build's language and toolchain are the operator's choice.

**Start with [work package 1](#1-build-and-prove-the-worker).** The first shippable result is one registered agent that can run an ordinary repository checkout on Bunny. The optional CLI, database, scheduler, and web UI come later. The roadmap targets eventual open-source distribution. During private development, use a local image or a private registry connected to the pilot account. Public repository, package, and template publication are separate future release decisions.

## First installation

1. Create a Buildkite self-hosted queue. Issue a cluster agent token restricted to that queue and grant the permissions the pipeline needs. For private repositories, configure checkout credentials separately. Buildkite-managed GitHub App checkout is an option on eligible queues. [Agent tokens](https://buildkite.com/docs/agent/self-hosted/scoped-agent-tokens) · [Private repository access](https://buildkite.com/docs/agent/self-hosted/code-access)
2. In Bunny's dashboard, deploy the project's public Linux AMD64 image into one region. Set minimum and maximum replicas to one. Leave public endpoints and persistent volumes empty. The agent connects outbound. [Bunny deployment](https://bunny.net/docs/magic-containers/deploy) · [Buildkite job dispatch](https://buildkite.com/docs/agent/self-hosted/configure/job-dispatch)
3. Set the variables below. Use one app per independently named or scheduled agent. Replicas of a single app share their environment, so use a name pattern such as `ci-linux-%random` for that case. The example queue key is operator-chosen. [Buildkite agent configuration](https://buildkite.com/docs/agent/self-hosted/configure)

~~~dotenv
BUILDKITE_AGENT_TOKEN=<operator-supplied-token>
BUILDKITE_AGENT_QUEUE=ci-linux
BUILDKITE_AGENT_NAME=ci-linux-01
~~~

4. Target the queue from a pipeline. Route the initial pipeline-upload step to it too if this is the team's only queue. Start with a language-independent smoke job.

~~~yaml
steps:
  - label: "Verify runner"
    agents:
      queue: ci-linux
    command: 'uname -m && git --version'
~~~

## Runner image and workload support

- Pin the upstream Buildkite agent and base image. Include Git, Bash, and CA certificates. Give the non-root agent a writable home and checkout directory. Preserve signal delivery to the agent. Publish a Dockerfile that teams can extend with Python, Node, Go, or their own tools. [Official agent images](https://buildkite.com/docs/agent/self-hosted/install/docker)
- Start with trusted pipelines. Jobs share a long-lived container and can leave files or processes behind. Jobs requiring a local Docker daemon, Docker Compose, or Testcontainers need another queue or a remote service. A predeclared database sidecar is an optional recipe. [Bunny's CI case study](https://bunny.net/blog/we-cut-our-ci-bill-by-85-by-running-github-actions-on-magic-containers/) · [Buildkite resource controls](https://buildkite.com/docs/agent/self-hosted/resource-controls)
- Upload artifacts before cleanup. Bound checkout and cache growth. Exceeding 10 GiB of ephemeral writes evicts the pod. Measure scratch usage on a representative pipeline. [Ephemeral storage](https://bunny.net/docs/magic-containers/ephemeral-storage)

## Releases, templates, and upgrades

Maintain the image source, deployment template, smoke pipeline, and operator guide in one open-source repository. A Bun-managed release builds and tests the image on a Docker-capable builder, publishes an immutable version tag to public GHCR, verifies the digest, and publishes the matching installation template and release notes. A new install uses the current stable release. An existing install retains its chosen version until the owner upgrades.

Bunny has a dashboard gallery and an example template repository. Its public API exposes container templates scoped to an individual app. Third-party gallery submissions and upstream synchronization still need confirmation from Bunny. Ship the project-owned template independently. If Bunny accepts submissions, use its supported sync or review process. Bunny's private registry is an option for an operator's custom images. [Gallery](https://bunny.net/docs/magic-containers/templates) · [Example repository](https://github.com/BunnyWay/bunnynet-mc-templates) · [Public API specification](https://api-mc.opsbunny.net/docs/public/swagger.json) · [Bunny Container Registry](https://bunny.net/docs/magic-containers/bunny-container-registry)

Support dashboard installation and upgrades first. An optional external Bun CLI checks releases, reports deployed and available versions, and applies a selected release. Before changing a running app, pause dispatch to the affected agents and wait for active jobs to finish. Verify the new agent registers on the intended queue and passes a smoke job. Record the previous version and digest for rollback. Defer on drain timeout. For an undeployed app, stage the requested version for the next start. Keep Bunny and Buildkite management credentials with the operator's management tools. [Bunny image updates](https://bunny.net/docs/magic-containers/update) · [Buildkite agent pause](https://buildkite.com/docs/agent/self-hosted/pausing-and-resuming)

## Availability and cost

Offer always-on and scheduled capacity. For scheduled capacity, an external scheduler uses an IANA timezone and working window. At closing time, pause and drain the affected agents, then undeploy the app. At opening time, deploy and wait for Buildkite registration. A mixed fleet can leave one runner available for urgent overnight jobs. If the whole queue is offline, work waits for the next start. A scheduler running on the sleeping queue cannot wake it. Make repeated requests safe and serialize scheduled stops with upgrades. [Bunny undeploy](https://bunny.net/docs/magic-containers/undeploy) · [Graceful shutdown](https://bunny.net/docs/magic-containers/graceful-shutdown)

Bunny bills consumed CPU and hourly memory in 64 MB blocks, including variable overhead. An idle or paused process still occupies memory. Undeploy preserves app configuration and discards ephemeral caches. Reserved IPs and provisioned volumes can still cost money. Benchmark idle billed RAM after a real job, cold-start delay through checkout, queue wait, and cost per successful build against the operator's current setup. Bunny's reported 85% saving came from its own standing GitHub Actions fleet. Its per-job estimate was a projection. [Bunny pricing](https://bunny.net/docs/magic-containers/pricing) · [Buildkite pricing](https://buildkite.com/pricing/) · [Case study](https://bunny.net/blog/we-cut-our-ci-bill-by-85-by-running-github-actions-on-magic-containers/)

## Optional web UI in the operator's Bunny account

The runner works with the Bunny and Buildkite dashboards alone. A team that wants one place to manage its agents can install the web UI separately. All UI resources live in that team's account and remain available when every worker is undeployed.

**Hosting and credentials.** Build the frontend with Bun. Publish the resulting HTML, JavaScript, and CSS to a Bunny Storage Zone and serve them over HTTPS through a CDN Pull Zone. Deploy a small management API as a standalone Bunny Edge Script on a separate API hostname. The script runs in Bunny's supported runtime. Provision the operator’s Bunny scoped API key and Buildkite management token as Edge Script secrets during setup. The browser receives only a short-lived operator session and explicitly selected status fields. Keep credentials out of frontend builds, browser storage, URLs, runner environments, and logs. The basic runner still needs its own Buildkite *agent* token. [Static site hosting](https://bunny.net/docs/storage/static-site-hosting/index) · [Standalone Edge Scripts](https://bunny.net/docs/scripting/standalone/overview) · [Script secrets](https://bunny.net/docs/scripting/secrets)

**Scoped keys for operators and maintainers.** Design for master-key-free operation. Each operator creates a scoped key for managing their enrolled runner apps and a separate deployment credential for their UI resources. Our release automation uses its own credentials for project-owned resources. Public GHCR releases need registry credentials only. Where the provider permits it, bind each management key to named resource IDs and the smallest set of actions. Creating resources can require wider product permissions, so allow operators to create them in the dashboard and enroll them by ID. Rotate expiring keys independently of the runner image. [Scoped key setup and resource restrictions](https://bunny.net/docs/account/scoped-api-keys)

Bunny documents scoped-key support for the Core Platform and Scripting APIs. Coverage of the Magic Containers endpoints and the Storage upload path used by this design needs a beta-account check. Record support for each operation and verify an unrelated app is inaccessible. Where a scoped key cannot perform an action, link to the dashboard for that step. For static uploads, validate the supported zone-specific credential separately from permissions to configure a zone or deploy a script. [Scoped API authentication and endpoint coverage](https://bunny.net/docs/api-reference/scoped-api-keys) · [Storage HTTP API](https://bunny.net/docs/storage/http)

**Access.** Start with a single-account installation. Use the operator's OIDC identity provider and authorize an explicit operator identity or group. Configure the API with the Bunny app IDs and Buildkite cluster it may manage. Validate authorization for every read and write, restrict browser requests to the configured UI origin, and protect cookie-authenticated mutations against CSRF. Bypass CDN caching for the whole API hostname and send private, no-store responses. Return summaries of managed apps rather than raw upstream payloads that can contain environment variables. [Standalone script caching](https://bunny.net/docs/scripting/standalone/overview)

### Operator controls

| Control | Behavior |
| --- | --- |
| Fleet status | Show managed apps, region, queue, current and available image version, requested replicas, running pods, and connected, busy, or draining agents. Keep counts separate so a running pod with a failed registration is visible. Show last observation time when either provider is unavailable. |
| Increase capacity | In fixed-size mode, set Bunny's autoscaling minimum and maximum to the same positive number. Label it **instances per region** and preview the total across configured regions. Validate account limits. For example, changing one region from 1 to 3 should produce three distinct agents on the same queue. |
| Decrease capacity | Bunny controls which pods it removes. For a shared app, pause and drain all of its eligible agents before reducing the replica count, recheck membership, then resume surviving agents that this operation paused. Keep other apps on the queue serving. Abort or defer if fleet membership or busy state cannot be verified. Use one app per agent when operators need to select the exact worker to retire. |
| Stop and start | A desired count of zero means drain and undeploy the app. Remember the last positive count for the next start. Show whether the stop is manual or scheduled, and when the next scheduled transition will occur. |
| Rename and configure | Offer separate fields for the Bunny app name and the Buildkite agent display name or replica naming pattern. Address both by stable provider IDs. Apply a queue or agent-name change through the runner environment and verify registration after redeploy. Preserve unrelated settings and secrets when editing a field. Reject duplicate fixed names for shared replicas or prompt for a pattern. |
| Updates and schedule | Show release notes, installed and proposed versions, upgrade and rollback actions, and the job that is delaying a drain. Expose the same timezone and availability policy used by the CLI. Users can edit these while workers are off. |

Bunny documents app-name patching, container environment updates, deploy/undeploy, account limits, and per-app autoscaling. Replica settings apply in each region. Use Buildkite membership and job state for safe drains, including a stable mapping from agent registration to Bunny app and pod IDs. Add those IDs as agent tags at startup and resolve them within the enrolled queue and cluster. [Magic Containers API schema](https://api-mc.opsbunny.net/docs/public/swagger.json) · [Replica semantics](https://bunny.net/docs/magic-containers/autoscaling) · [Bunny pod metadata](https://bunny.net/docs/magic-containers/app-metadata)

**Changes that outlive a browser request.** The API should accept the desired change and return an operation ID. Persist the target, previous state, pause ownership, and progress in an operator-owned store. Let the external scheduler advance pending operations through short, retryable steps even if the browser closes. Use one active operation per app and reject stale edits from another tab or the CLI. If a job exceeds the drain deadline, defer the change and release pauses established for it. Recheck pause validity before mutation. After an API timeout, read back provider state before retrying. Report completion when Bunny capacity and Buildkite registration agree. Reuse the same operations for CLI, UI, and scheduling once management is installed. [Edge Script execution limits](https://bunny.net/docs/scripting/limits) · [Buildkite pause semantics](https://buildkite.com/docs/agent/self-hosted/pausing-and-resuming)

**Cost and feasibility check.** Budget the optional Storage, CDN, Edge Script, state store, and scheduler separately from worker compute. Prototype authentication, uncached API access, and provider reads before enabling changes. Use the Bunny Database and external cron design specified below. Measure their costs before recommending the managed installation to small teams. Verify available API-key scopes and required Buildkite permissions in a pilot account.

## Delivery milestones

1. Prove the worker on Bunny. Run passing and failing jobs, private checkout, cancellation, artifact upload, restart, and two named agents on one queue.
2. Publish the first licensed release, reproducible image, versioned template, and dashboard quickstart. Have a second operator complete a fresh install. Verify upgrade and rollback.
3. Implement the shared operation engine, optional Bun CLI, and an external scheduler example. Exercise a job running past closing time, clock changes, missed or duplicate invocations, and a failed morning registration.
4. Release the optional dashboard as a separate install. Start read-only, then add scaling, renaming, schedules, and updates. Pilot 1 → 3 → 1 → off → 1 in one region with a long job in flight. Verify the job finishes, the right agents resume, unrelated apps retain their settings, and the interface stays available while the fleet is off. Check that a second user without access cannot read a cached response or change a runner. Interrupt an upgrade midway and verify it can resume or roll back after the browser closes.
5. Measure one representative week before choosing further automation. A possible future Bun controller could reserve work through Buildkite's Stacks API, start a fresh Bunny worker with a job acquisition token, and clean it up. Validate cold-start latency, app quotas, and orphan cleanup before offering queue-triggered wake. [Buildkite Stacks API](https://buildkite.com/docs/apis/agent-api/stacks) · [Bunny limits](https://bunny.net/docs/magic-containers/limits)

## Engineering work packages

The paths and commands below are deliverables for the implementing programmer. Create them as their package is implemented. Verify the corresponding exit criteria before starting work that depends on them. Provider documentation establishes the HTTP contracts. Rows marked **pilot** require observations from an operator-owned test deployment before enabling the corresponding feature.

### 1. Build and prove the worker

1. Create `runner/Dockerfile`, `runner/entrypoint.sh`, `examples/smoke/.buildkite/pipeline.yml`, and `docs/quickstart.md`. Start the project tooling with a root `package.json`, pinned Bun version and `bun.lock`. Implement `bun run check`, `bun test`, and `bun run image:build` as reproducible contributor entry points. Keep Bun dependencies and build output outside the worker image.
2. Select a released Buildkite Ubuntu image with `--queue` support. Resolve a real Linux AMD64 digest, commit the tag and digest to the Dockerfile, and record the agent version returned by the built image. Inspect the entrypoint for **that pin**. The upstream Ubuntu 24.04 packaging uses `/buildkite/buildkite-agent.cfg`, `CMD ["start"]`, and an entrypoint that invokes `tini` and configures SSH. Implement the project wrapper as the new `ENTRYPOINT`, retain `CMD ["start"]`, and end with `exec /usr/local/bin/buildkite-agent-entrypoint "$@"` if the selected artifact matches this contract. A process launched by `run-parts` cannot export environment variables to the parent. [Upstream packaging](https://github.com/buildkite/agent/tree/main/packaging/docker/ubuntu-24.04)
3. For `start`, require nonempty `BUILDKITE_AGENT_TOKEN` and `BUILDKITE_AGENT_QUEUE`. Report missing variable names without values and exit nonzero. Honor explicit `BUILDKITE_AGENT_NAME`. Default to `bunny-%random`. Consume Bunny's injected `BUNNYNET_MC_APPID`, `BUNNYNET_MC_PODID`, and `BUNNYNET_MC_REGION`. Append `bunny-app-id`, `bunny-pod-id`, `bunny-region`, and a baked-in `runner-release` to `BUILDKITE_AGENT_TAGS`. Preserve user tags, reject collisions with reserved keys and invalid delimiters, and allow local smoke runs without Bunny metadata. Pass inspection commands such as `--version` through without demanding a token. Configure one agent process per pod.
4. Run as a named unprivileged user. At build time provide writable home, checkout, temporary, and plugin directories. Keep the wrapper, config and hooks read-only to jobs. Verify ownership with the base image's declared volume semantics. Check writes by running the final image as its default user. Include no Docker socket mount or Bunny management credential. Use the agent's checkout and artifact hooks for their intended lifecycle. Start with clean checkouts and conservative pruning confined to the agent-owned work directory between jobs. Test interrupted jobs and disk usage across multiple checkouts before enabling more aggressive cleanup.
5. Build locally with `docker buildx build --platform linux/amd64 --load -t bk-bunny:dev ./runner`. Run `docker run --rm bk-bunny:dev --version` and `docker run --rm bk-bunny:dev start` to exercise version and missing-token behavior. For a private pilot, push a versioned image to an operator-connected registry, create the self-hosted queue, and use the dashboard settings above. In Buildkite's pipeline settings, add a command step running `buildkite-agent pipeline upload .buildkite/pipeline.yml` on that queue. Put the smoke pipeline at that path in the pilot repository. Use the private checkout instructions when applicable. [Docker agent](https://buildkite.com/docs/agent/self-hosted/install/docker) · [Queue settings](https://buildkite.com/docs/agent/queues)

**Done when** the same image handles `uname -m`, private checkout, an intentional nonzero exit, cancellation, and an artifact retrievable from Buildkite. Capture a redacted run URL or job ID for each. Restart the app and observe a new registration. Deploy a second agent with another exact name on the same queue and run two parallel smoke jobs. Confirm which job ran on which pod using the registration tags. The normal job must run without Bun installed.

### 2. Define the release and installation artifacts

Keep one version authority in the release Git tag. Add `tools/release.ts`, `templates/runner.json`, and a static `release.json` asset on each release. Implement the sample below as a **project schema** with parsing and validation. It is input to our installer. Only the adapter renders provider payloads. A Bunny gallery listing can use its own schema when Bunny confirms a contribution path.

```json
{
  "schemaVersion": 1,
  "version": "0.1.0",
  "repository": "ghcr.io/jatmn/buildkite-magic-containers",
  "platform": "linux/amd64",
  "digest": "<resolved sha256 digest>",
  "agentVersion": "<reported by the published image>",
  "sourceCommit": "<full git SHA>",
  "templateAsset": "runner.json"
}
```

Build the commit referenced by the release tag on an AMD64-capable builder. Record which registry digest Bunny will pull, resolve its platform manifest if the tag names an index, and smoke-test the pulled artifact. Validate digest syntax, supported schema version, platform, commit and version before producing the template. Pin the release reference inside the template. Publish the image first, upload the matching manifest, template, checksums and notes to a draft release, then publish the release. Promote the stable installation link only after all artifacts can be fetched. If a retry finds the image tag already assigned, reuse it only after verifying its digest and source revision. Never silently retag an existing release. Keep the pilot package private until a public release is approved.

The template declares one container, `min=max=1`, a user-selected base region, empty endpoints and volumes, the agent-token prompt, a required queue and optional name. Resolve registry IDs in the installing account. Ship a Bun validation command that rejects stored token values, copied example IDs, accidental public ports, and floating image versions. `updates` compares the operator's installed digest with the selected stable release, handles prereleases explicitly, and shows release notes. Report operator-derived images as custom, preserving their image reference. Offer release subscriptions independently of the CLI. Test the sequence with two private versions so upgrading, deferring, redeploying a pinned version, and rollback all have observable results.

### 3. Implement read-only provider adapters before writes

Put HTTP serialization in `packages/providers/{bunny,buildkite}.ts`. Use `fetch`, typed request/response parsers and injectable transport. Share the code between Bun and the Edge Script. Keep Bun filesystem and process APIs in the CLI adapter. Provide fixtures containing only the fields the product consumes. Never serialize provider responses wholesale into logs, operation records, or status responses.

| Action | Provider call and fields | Interpretation |
| --- | --- | --- |
| Enroll | Under `https://api.bunny.net/mc`, `GET /apps/{appId}`, `GET /apps/{appId}/containers/{containerId}` and `GET /apps/{appId}/autoscaling`. Save the operator-supplied Buildkite org slug, cluster ID, queue UUID and queue key. | Enroll explicit IDs. Verify the worker image, app/container association, and one-region fixed-size settings. Account-wide enumeration is optional. |
| Observe and size | `GET /apps/{appId}/overview` supplies `activeInstances`, `desiredInstances`, regional pods and container status. `GET /limits` includes per-region and per-app maxima. `PUT /apps/{appId}/autoscaling` takes `{"min":N,"max":N}`. | The API minimum is 1. A target of zero selects undeploy. For v1 automated mutations support one base region and fixed replicas. Show other placements read-only with a dashboard link until tested. |
| Start or stop | `POST /apps/{appId}/deploy` or `/undeploy`. After an accepted request, poll app and overview state across ticks. | On conflict or lost response read back current state. An HTTP success alone never marks the worker ready. |
| Edit metadata | `PATCH /apps/{appId}` with only `name`. For image changes use `PATCH /apps/{appId}/containers/{containerId}` with the selected `imageTag` and `imageDigest` on the enrolled registry/repository. | Pilot how edits affect sleeping apps, when a rollout starts, and which values Bunny returns. Do not send an app-wide container array for a one-field change. |
| Edit runtime env | `PUT /apps/{appId}/containers/{containerId}/env` **replaces the entire map**. | Start queue/name editing in Bunny's dashboard. Enable automatic env edits only after demonstrating secret-preserving updates and protection against concurrent dashboard edits. If values are masked, freshness cannot be guaranteed, or no suitable partial operation exists, keep the dashboard path. Never reconstruct the map from a browser DTO. |
| Find agents | Under `https://api.buildkite.com/v2/organizations/{org}`, `GET /agents?cluster_queue_id={queueUUID}` with `read_agents`. Follow pagination, then match exact app/pod tags, queue and connected state. Read `GET /agents/{id}` for a known member. | Keep actual registration UUIDs. Use the current `job` for activity. Keep offline, unknown, and idle distinct. A display name can repeat across registrations. |
| Drain and resume | `PUT /agents/{id}/pause` with `note` and `timeout_in_minutes`, and `PUT /agents/{id}/resume`. Requires `write_agents` and applicable organization permission. | Persist pause intent and provider outcome per registration. A `422` can mean already paused or disconnected. Re-read and classify. Preserve pre-existing and ambiguous pauses. |

Send Bunny scoped keys as `AccessKey` and Buildkite management tokens as bearer credentials. Apply request deadlines and bounded backoff with jitter for temporary failures. Respect `Retry-After`. A 401 or 403 disables the affected capability and surfaces a configuration diagnostic. A missing app is an enrollment problem. Surface quota/validation errors with sanitized field names. Retry a mutation only after evaluating its postcondition. [Bunny API schema](https://api-mc.opsbunny.net/docs/public/swagger.json) · [Buildkite Agents API](https://buildkite.com/docs/apis/rest-api/agents) · [Bunny scoped authentication](https://bunny.net/docs/api-reference/scoped-api-keys)

**Beta capability record.** In a disposable app, exercise selected-resource reads, overview, limits, scaling, deploy, undeploy, app rename, image changes and the env sentinel case separately. Use two harmless env sentinels and a disposable agent token. Verify unrelated values survive a candidate edit without printing them. Confirm the same credential cannot access an unrelated app. Record date, product permission shown in Bunny's dashboard, endpoint, result and fallback in `docs/provider-capabilities.md`. Repeat independently for static asset upload, CDN settings and Edge Script deploy/secrets. Ship supported operations individually. No implementation gate requires sharing a master key.

### 4. Persist intent and reconcile it safely

Implement `packages/control/` as a state machine with an injected clock, store and provider clients. Each call to `advance(operationId)` reads current state, performs at most one bounded provider mutation, records the result, and returns the next eligible poll time. Status-only CLI commands can run directly using read credentials. For mutating operations choose a single owner per installation. A CLI-only installation uses local SQLite and a single executor on the operator's host. A hosted installation uses Bunny Database, and both the CLI and browser submit to the same management API. When moving from local to hosted mode, drain outstanding operations, disable the old timer, import settings and re-enroll by ID before enabling the new executor. [Bunny Database client and transactions](https://bunny.net/docs/database/tools/database-client) · [Database durability and consistency](https://bunny.net/docs/database/durability-and-consistency)

Implement the following initial migration in `packages/control/migrations/001.sql`. Use UTC integer timestamps and parameterized SQL. The table sketch specifies keys and constraints the acceptance tests exercise.

| Table | Required columns and invariants |
| --- | --- |
| `apps` | Primary key `app_id`, `container_id`, `org_slug`, `cluster_id`, `queue_id`, `queue_key`, `revision`, `last_positive_count`, `desired_version`, `previous_digest`, `schedule_json`, `override_until`. Positive counts are at least 1. Keep provider observations separate from desired settings. |
| `operations` | Primary key `id`, `app_id` foreign key, `request_key`, `request_hash`, `expected_revision`, `kind`, `target_json`, `phase`, `next_at`, `deadline`, `lease_owner`, `lease_until`, `generation`, `finished_at`, `error_code`. Unique `(app_id,request_key)`. Partial unique index on `app_id WHERE finished_at IS NULL`. Persist target and prior image references for upgrades. |
| `agent_pauses` | Composite key `(operation_id,agent_id)`, `pod_id`, `disposition`, `requested_at`, `expires_at`. Distinguish pre-existing, requested, acknowledged, uncertain, and released. Save only safe identifiers. |
| `operation_events` | Operation ID, sequence, time, initiating identity, phase transition and sanitized outcome. Unique `(operation_id,sequence)`. Store enough to explain a deferred operation without retaining raw provider payloads. |

On submission, use an immediate transaction. Return the same operation for a repeated request key with identical payload. A reused key with a different payload or an out-of-date revision yields a conflict. Atomically compare the app revision, insert the operation, and increment the revision. If any prerequisite fails, roll back all three. Use a conditional lease claim and generation check for each persisted transition. The database batch API commits all statements together; a zero-row UPDATE is successful SQL, so explicitly enforce its precondition inside the transaction or use a guarded insert with a database constraint that aborts the batch. Test this with two independent clients. Replication can return stale observations. Make writes conditional at the primary. A lease cannot cancel an HTTP request already in flight. Record intent before sending, stop dispatching when a lease is lost, and read back provider state on takeover. If ownership or effects are ambiguous, require reconciliation before repeating a write.

| Phase | Implementation and exit condition |
| --- | --- |
| `inspect` | Fetch fresh provider state. Verify IDs, capability, image ownership, placement, target bounds, and a consistent set of pod-to-agent matches. Persist the prior configuration. Finish immediately if the desired state is already observed. |
| `drain` | Needed for stop, scale-down, replacement and restart-inducing settings. Paginate the queue. Pause every affected connected registration using an operation-specific note and a timeout extending past the drain deadline and mutation window. Leave pre-paused agents paused. Bound concurrency. Re-enumerate members and wait for their jobs, including cleanup, to finish. New members re-enter this phase. A missing/unknown member, expired pause, or unclear dispatch state prevents mutation. |
| `apply` | Recheck membership and pauses immediately before changing Bunny. Persist the intended request, then make the narrow provider call. For a stopped app, stage edits in our store if modifying the provider config would wake it. When starting, apply the saved positive replica count and staged release in the order validated by the pilot. |
| `verify` | Poll for converged per-region count and expected registrations. After an upgrade check the release tag on every replacement agent. For a queue change resolve membership in the destination queue. For a stop verify the app is undeployed and old registrations have disconnected. Use bounded deadlines. A slow rollout remains pending. |
| `release` | Resume only surviving registrations whose pauses are attributable to this operation and whose ownership is still verifiable. Re-query failures. Preserve operator pauses, including ones created during recovery. If the API cannot establish ownership after a crash, allow the finite pause to expire and show the operator what happened. |
| `done`, `deferred`, `needs_attention` | Record final observed state. A deadline before mutation defers after cleaning up known pauses. An ambiguous post-mutation failure records the observed image/capacity and recovery choices. Offer rollback to the previously verified digest through another drained operation. Recheck provider drift before accepting new writes. |

**Safety boundary for maintenance.** Queue polling, per-agent pause, and a Bunny mutation span independent systems. They cannot provide an atomic dispatch barrier. In the pilot deliberately introduce a new registration during drain and an externally paused agent. Test provider pause visibility, note/expiry visibility, and how Bunny pod identifiers match agent tags. If safe fencing cannot be demonstrated for a shared queue, enable disruptive automation only for an operator-designated dedicated queue with a verified queue-wide dispatch pause, or defer to manual maintenance. Preserve an existing queue pause. Implement the dedicated-queue barrier using the queue’s `pause_dispatch` and `resume_dispatch` POST operations. Read `dispatch_paused`, actor, timestamp, and note before changing or releasing the barrier. Confirm the separate queue permissions before offering that mode. Never use a queue-wide pause on an undeclared shared queue. [Buildkite agent pausing](https://buildkite.com/docs/agent/self-hosted/pausing-and-resuming) · [Queue dispatch API](https://buildkite.com/docs/apis/rest-api/clusters/queues)

### 5. Expose operator commands and office hours

Ship `apps/cli/` with a `bk-bunny` executable built using Bun. Store non-secret configuration under the operator's config directory and provide credential references through the environment or OS secret store. `status` must work with read-only credentials. Accept explicit provider IDs when enrolling. Document consistent JSON output for automation, nonzero exit on permanent failure, and an operation ID for pending work. These are proposed command contracts.

```sh
bk-bunny enroll --app APP_ID --container CONTAINER_ID --org ORG --cluster CLUSTER_ID --queue-id QUEUE_UUID --queue ci-linux
bk-bunny status --app APP_ID --json
bk-bunny updates --app APP_ID
bk-bunny scale --app APP_ID --instances-per-region 3
bk-bunny upgrade --app APP_ID --version 0.1.1
bk-bunny operations get OPERATION_ID
bk-bunny schedule set --app APP_ID --tz America/Los_Angeles --days mon-fri --start 07:00 --end 19:00
bk-bunny stop --app APP_ID
bk-bunny start --app APP_ID
bk-bunny tick
```

Install a once-per-minute cron invocation of `bk-bunny tick` on an independent host for the reference deployment. Document an authenticated timer calling the hosted tick route as the hosted equivalent. A tick scans due windows and advances a bounded set of pending operations. A scheduler must continue ticking outside working hours and when jobs are busy. Store the IANA zone, weekdays and local start/end minutes. For v1 accept same-day windows, start inclusive and end exclusive, and reject reversed or equal boundaries with a field error. Compute the desired state from the **current** local time on every tick. This catches missed ticks and handles DST without running a stored wall-clock event twice. Save one request key per transition/window, and defer conflicting scheduled operations while a manual change is active. A manual start/stop takes precedence until the next window boundary unless explicitly cleared. Disabling the schedule preserves current capacity. On a missed weekend stop, reconcile to today's desired state. On expiry of a drain deadline, report deferred and retry with backoff while the stop window still applies. If opening time arrives before the stop was applied, release owned pauses and keep the fleet available. Test these paths with a fake clock, including both DST transitions.

### 6. Deliver the optional web UI

Use `apps/web/` for static HTML/CSS and browser TypeScript bundled with Bun, `apps/edge/` for the standalone Bunny HTTP entrypoint, and `packages/control/` for commands shared with the CLI. First release a read-only fleet view. Then attach forms to the same command validator and operation engine. Keep the shell available independently of runner availability. Use separate static and API hostnames under the operator's domain for the reference installation.

| Management route | Request or result |
| --- | --- |
| `GET /v1/apps` and `/v1/apps/{id}` | Return enrolled IDs, safe display names, desired counts, observed counts, observed agent busy state, version, observation time, and per-action capabilities. An unavailable provider yields unknown status with its last observation time. |
| `POST /v1/apps/{id}/operations` | Require an authenticated operator, CSRF protection, `Idempotency-Key`, a current revision, and a discriminated action such as `scale` with `instancesPerRegion`. Validate the app allowlist before provider access. Return `202` with `operationId`, or `409` with current revision/active operation ID for a conflict. |
| `GET /v1/operations/{id}` | Return phase, pending reason, safe error code and terminal status after checking access to the owning app. The UI can reload this resource after a closed tab or failed connection. |
| `PUT /v1/apps/{id}/schedule` | Validate the timezone and window against the same CLI schema. Apply a conditional revision update. Return the next transition and whether a manual override is active. |
| `POST /internal/tick` | Authenticate a separate scheduler credential, process a bounded batch, return promptly. Deduplicate work in SQL. Configure the timer in the operator's account or an existing reliable scheduler. |

Implement OIDC authorization code flow with PKCE using an Edge-compatible maintained library. Bind state and nonce to the login attempt, validate issuer, audience and expiry, and authorize an allowlisted subject or group. Keep an opaque, expiring session in a secure HttpOnly cookie. Configure exact trusted origin, credentialed CORS and CSRF checks on browser mutations. Filter upstream errors, discard secret-bearing fields, and enforce no-store/cache bypass on the API hostname including login and error paths. Put the Bunny scoped key, Buildkite management token, DB credential, OIDC credentials and scheduler secret in the script's secret store. Upload only public endpoints and version information in frontend configuration. [Standalone scripts](https://bunny.net/docs/scripting/standalone/overview) · [Script secrets](https://bunny.net/docs/scripting/secrets)

Deploy the bundle to a Storage Zone through a linked Pull Zone. Use immutable filenames for assets and short-lived caching of the HTML entry document so an upgrade never serves HTML referring to deleted assets. Keep the prior asset set for rollback. Register the API callback URI with the operator's identity provider, enroll app IDs server-side, then enable the timer. Verify status first using one allowed user and one unapproved identity. Before enabling writes, prove an unauthenticated second client cannot read a previously cached response, an unknown app ID cannot reach the provider, and an interrupted upgrade advances after closing the UI. [Bunny static site deployment](https://bunny.net/docs/storage/static-site-hosting/index)

### 7. Test, measure, and decide what to release

Run `bun install --frozen-lockfile`, `bun run check`, and `bun test` on each implementation PR. Use real temporary SQLite databases and a fake clock for control tests, plus a local HTTP fixture server for provider contracts. Stub at the provider transport boundary so validation, retries, state transitions, and persistence execute together. Run the AMD64 image build and local container checks on image changes. Live tests are a separate operator-invoked run against disposable resources. Store sanitized outcomes and dependency versions, and remove temporary resources when the operator finishes the pilot.

| Regression scenario | Observable pass condition |
| --- | --- |
| Retry and concurrent writers | Two clients submit against the same revision. Exactly one conflicting request is admitted. Replaying the accepted request returns its original ID. A crash after the provider accepted a mutation triggers readback before another attempt. |
| Existing work and pauses | A long job finishes and uploads its artifact before a stop, scale-down or upgrade. An agent paused by the operator remains paused. New or unmatched registrations defer unsafe changes. Agents outside the enrolled app are unaffected in shared-queue mode. |
| Capacity and configuration | Starting from one agent, request 3, then 1, then 0, then start again. Actual pod and registration counts converge at each step. Test provider quotas, duplicate fixed names, env preservation, an expired scoped key, and denied access to an unrelated app. |
| Releases | Old installs stay pinned after a new stable release and after scheduled wake. A fresh install selects the new digest. A failed upgrade exposes both observed and previous digests. A rollback restores registration and workload success. |
| Browser and timer | Close the browser during drain. The external timer completes or defers the operation. Duplicate timer calls do not repeat mutations. Cached frontend assets are usable during API downtime, and private responses never cross users. |
| Operator onboarding | Starting with only a Buildkite account, Bunny account and a repo, a second operator completes the dashboard-only worker quickstart. Record elapsed time and every missing permission or unexplained step. Repeat the optional controller setup separately. |

Use a fixed commit and a representative build. Record date, region, account tier, image digest, measured post-job idle RAM, billed CPU/RAM, egress, scheduled hours, queue wait, deployment-to-registration time, checkout time, job duration, success count, and storage charges. Include the controller's own measured or allocated costs. Separate provider-reported charges from estimates. Compare cost per successful build and queue wait against the same pipeline on the current runner. Publish measured results only after an operator has reviewed the run for comparability.

**First implementation PR.** Create the worker image, entrypoint, Bun project scripts, shell smoke example, and dashboard-only quickstart from work package 1. Its review evidence is an AMD64 build, version output, configuration failure with secret-safe diagnostics, and the result of a real Buildkite checkout on Bunny when credentials are available. If the live pilot is pending, identify exactly which acceptance cases remain unverified. Packages 2–6 can build on the verified worker independently of a gallery listing.

**Deferred experiment.** Only after measurement justifies queue-triggered wake, isolate it in a separate controller. Start with Buildkite's documented stack registration, scheduled-job reservation and job-scoped acquisition token exchange on a dedicated queue. Bound concurrent Bunny apps, correlate each job ID to one app, and reconcile canceled jobs, expired reservations, and orphaned apps after a restart. Price and validate it independently of the standing worker release. [Buildkite Stacks API](https://buildkite.com/docs/apis/agent-api/stacks)

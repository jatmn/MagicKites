# Self-hosted Buildkite agents on Bunny Magic Containers

Project plan · November 27, 2026 · Revised to include an optional operator web UI and scoped API keys

Give a team a versioned public image it can deploy in its own Bunny account. The operator supplies a Buildkite token and queue, optionally names the agent, and can run a shell job in that container. Buildkite owns job dispatch and job state. The operator owns the infrastructure, credentials, update timing, and bill. Use Bun for project dependencies, tests, packaging, and release tooling. Each build's language and toolchain are the operator's choice.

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

**Cost and feasibility check.** Budget the optional Storage, CDN, Edge Script, state store, and scheduler separately from worker compute. Prototype authentication, uncached API access, and provider reads before enabling changes. Choose the smallest durable store and external scheduler that can serialize app operations and wake a completely stopped fleet. Verify available API-key scopes and required Buildkite permissions in a pilot account.

## Delivery milestones

1. Prove the worker on Bunny. Run passing and failing jobs, private checkout, cancellation, artifact upload, restart, and two named agents on one queue.
2. Publish the first licensed release, reproducible image, versioned template, and dashboard quickstart. Have a second operator complete a fresh install. Verify upgrade and rollback.
3. Add the Bun management CLI and a scheduler example. Exercise a job running past closing time, clock changes, missed or duplicate invocations, and a failed morning registration.
4. Release the optional dashboard as a separate install. Start read-only, then add scaling, renaming, schedules, and updates. Pilot 1 → 3 → 1 → off → 1 in one region with a long job in flight. Verify the job finishes, the right agents resume, unrelated apps retain their settings, and the interface stays available while the fleet is off. Check that a second user without access cannot read a cached response or change a runner. Interrupt an upgrade midway and verify it can resume or roll back after the browser closes.
5. Measure one representative week before choosing further automation. A possible future Bun controller could reserve work through Buildkite's Stacks API, start a fresh Bunny worker with a job acquisition token, and clean it up. Validate cold-start latency, app quotas, and orphan cleanup before offering queue-triggered wake. [Buildkite Stacks API](https://buildkite.com/docs/apis/agent-api/stacks) · [Bunny limits](https://bunny.net/docs/magic-containers/limits)

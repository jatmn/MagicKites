# Run a Buildkite agent on Bunny Magic Containers

This walkthrough deploys one runner through the Bunny and Buildkite dashboards. For scheduled or automatically scaled pools—which use a [scoped Bunny API key](bunny-api-key.md) (`BUNNY_API_KEY`) with Magic Containers **Create**, **Read**, **Delete**, and **Statistics** permissions on `{"MagicContainers":["*"]}` and `GlobalAllow` off—see the [manager deployment guide](managed-deployment.md). Use a disposable self-hosted queue and a trusted pilot repository. Jobs share the agent's user and writable directories for the lifetime of the container. Bunny runners have no local Docker daemon—for container image builds, see the [remote BuildKit builder and supported matrix guide](remote-builder.md), or route Compose and Testcontainers jobs to a non-Bunny queue. Review [Bunny runner limits](runner-limits.md) before sizing images or heavy CI workloads.

To route GitHub Actions jobs through the manager, see
[Direct GitHub Actions routing alongside Buildkite](github-actions-routing.md).

## Build and check the image

From the project checkout, use the Bun version in `package.json`, Bash 4 or newer on `PATH`, and a Docker builder that supports Linux AMD64.

```sh
bun install --frozen-lockfile
bun run check
bun test
bun run image:build
docker run --rm bk-bunny:dev --version
docker run --rm bk-bunny:dev start
```

The root Bun checks cover the worker. Managed packages run their checks from their own directories.

The version command succeeds without credentials. The last command exits with status 64 and names the missing `BUILDKITE_AGENT_TOKEN` and `BUILDKITE_AGENT_QUEUE` variables.

There is no published MagicKites release yet. For the pilot, choose a new version tag and an image repository in your private registry. Log in to the registry using your operator credentials, then build and push the versioned image. Replace the example values with yours.

For GitHub Container Registry (GHCR), use a classic personal access token with
`write:packages` to push. Use separate credentials with `read:packages` for
package inspection and Bunny's private pulls. Pass the publisher token on
standard input to `docker login ghcr.io --username YOUR_LOGIN --password-stdin`.
If a push reports a scope error after a successful login, check
`write:packages` on the publisher token.
[GitHub Container Registry authentication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry)

Before pushing to an existing GHCR package for a private pilot, confirm it is
**Private** in its package settings, even if the source repository is public.
[GitHub package visibility](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)

```sh
pilot_version=0.1.0-pilot.1
pilot_image="registry.example.com/ci/bk-bunny:$pilot_version"

RUNNER_RELEASE="$pilot_version" RUNNER_IMAGE="$pilot_image" bun run image:build
docker run --rm "$pilot_image" --version
docker image push "$pilot_image"
```

For GHCR, run `docker logout ghcr.io` after pushing to remove the publisher
login. Confirm a newly published private pilot package is **Private**. Sign
back in with the same `read:packages` credentials that Bunny will use. Pass
the reader token on standard input to
`docker login ghcr.io --username BUNNY_PULL_USER --password-stdin`.

Resolve the published Linux AMD64 manifest digest and keep the tag bound to
it. Replace the repository and digest placeholders below. The explicit pull
verifies access with the reader credentials even if the image is already
cached. [Docker image pull](https://docs.docker.com/reference/cli/docker/image/pull/#pull-an-image-by-digest-immutable-identifier)

```sh
docker pull --platform linux/amd64 RUNNER_REPOSITORY@RUNNER_DIGEST
docker run --rm --platform linux/amd64 RUNNER_REPOSITORY@RUNNER_DIGEST --version
```

Save the version output as the single-line `agentVersion` for the pilot record
and any release manifest. Use a new tag for each new build. Run
`docker logout ghcr.io` after verification if you signed in to GHCR. Use the
same pull credentials when connecting the registry in Bunny. [Release image checks](../tools/README.md#gather-the-image-information)

Once a [GitHub release](https://github.com/jatmn/MagicKites/releases) is available, download its assets and check them against the release's `SHA256SUMS`. The verified `release.json` gives the runner repository and the digest to deploy.

```sh
jq -r '"\(.repository)@\(.digest)"' release.json
```

## Set up Buildkite

1. In **Agents**, open the pilot cluster and create a self-hosted queue with the
   key `ci-linux`. If you have reached your plan's cluster limit, add the
   queue to an existing cluster and use it for the pipeline and agent token.
   [Buildkite limits](https://buildkite.com/docs/platform/limits) · [Queue configuration](https://buildkite.com/docs/agent/queues)
2. In **Agent Tokens**, create a token with **Selected queues** limited to this queue. For this pilot enable **Run jobs**, **Upload steps**, **Upload artifacts** and **Write build metadata**. Keep the token for the Bunny container environment. [Scoped agent tokens](https://buildkite.com/docs/agent/self-hosted/scoped-agent-tokens)
3. Choose a checkout method for a private GitHub.com repository.
   - **GitHub App token.** In Buildkite organization **Settings → Repository
     Providers**, enable the full-access **GitHub** provider and install the
     app for this repository. Enable **Use GitHub App token for checkout** on
     the queue and add **Code repository access** to its agent token.
     **GitHub (Limited Access)** has no code access.
   - **Read-only SSH deploy key.** Leave **Use GitHub App token for checkout**
     off on the queue. In the repository's **Settings → Deploy keys**, add the
     public key of a dedicated SSH key pair with **Allow write access** clear.
     Generate the pair privately and leave its passphrase empty for unattended
     checkout.
     Store its private key as `PILOT_CHECKOUT_KEY` in the Buildkite cluster's
     **Secrets**, restrict access to the pilot pipeline and trusted branches,
     and enable **Read secrets** on the queue's agent token. Choose
     **Use remote URL** when creating the pipeline and enter
     `git@github.com:OWNER/REPO.git`.
     [Buildkite checkout credentials](https://buildkite.com/docs/agent/self-hosted/code-access) ·
     [GitHub deploy keys](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys#deploy-keys)
4. In your pilot repository, commit [the smoke example](../examples/smoke/.buildkite/pipeline.yml) at `.buildkite/pipeline.yml` in the repository root. Create a Buildkite pipeline for the repository in the same cluster as the queue. Use the YAML steps editor to configure its initial step. [Define pipeline steps](https://buildkite.com/docs/pipelines/configure/defining-steps)

```yaml
steps:
  - label: "Upload the pilot steps"
    agents:
      queue: ci-linux
    command: buildkite-agent pipeline upload --no-interpolation .buildkite/pipeline.yml
```

If you chose a different queue key, update the dashboard upload step above,
the top-level queue and both parallel steps in `.buildkite/pipeline.yml`, and
`BUILDKITE_AGENT_QUEUE` on the Bunny app. The initial step also checks out the
pilot repository. Keep `--no-interpolation` so each smoke job expands its own
shell variables, including the runner's app and pod IDs. [Dynamic pipelines](https://buildkite.com/docs/pipelines/configure/dynamic-pipelines)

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

### Protect the SSH pilot

Use a dedicated queue in a cluster that runs only trusted pipelines. Run
untrusted pull requests in a separate cluster and queue. For the manual SSH
pilot, leave all repository triggers off, including pull requests and
third-party forks. For an existing GitHub-connected pipeline, use
**Disable Incoming GitHub Webhook Processing** under **Settings → GitHub**
and leave GitHub Actions triggers off.
[GitHub build triggers](https://buildkite.com/docs/pipelines/source-control/github#disabling-incoming-github-webhook-processing) ·
[Workload isolation](https://buildkite.com/docs/platform/security/enforcing-security-controls#enforce-workload-and-credential-boundaries)

Give **Build & Read** or **Full Access** on the pilot pipeline only to trusted
operators and API identities. Start builds on a trusted branch and commit.
Require the intended pipeline, branch and queue in the deploy key's secret
access policy. Branch names alone can match builds from forks.
[Pipeline permissions](https://buildkite.com/docs/pipelines/security/permissions) ·
[Secret access policies](https://buildkite.com/docs/pipelines/security/secrets/buildkite-secrets/access-policies)

### Switch a pilot from GitHub App checkout to SSH

After you turn off **Use GitHub App token for checkout**, finish any active
jobs and replace the old pods using the [maintenance procedure](#maintain-or-remove-a-pilot-runner).
Buildkite Agent stores the SSH-to-HTTPS rewrite in global Git configuration,
which survives between jobs on a reused pod. Run the checkout smoke on a newly
registered runner. In its job, run `git remote get-url origin` and confirm it
returns the configured `git@github.com:OWNER/REPO.git` URL.
[Buildkite Agent's Git rewrite](https://github.com/buildkite/agent/blob/v4.13.0/internal/job/checkout_ssh.go#L47-L52)

## Deploy one Bunny app

1. In **Magic Containers → Image Registries**, connect the private registry with pull credentials. Create an app named `ci-linux-01` with one container using the versioned Linux AMD64 image. Check the digest shown by Bunny against the one you recorded. Leave the entrypoint and command at the image defaults. Leave endpoints and volumes empty, choose one base region, and set the termination grace period to 30 seconds. [Deploy an app](https://bunny.net/docs/magic-containers/deploy)
2. Set these variables on the container. Replace the token placeholder in the dashboard. The name is optional and defaults to `bunny-%random`. Use an exact name for the pilot so you can identify the agent after a restart.

   ```dotenv
   BUILDKITE_AGENT_TOKEN=<scoped-agent-token>
   BUILDKITE_AGENT_QUEUE=ci-linux
   BUILDKITE_AGENT_NAME=ci-linux-01
   BUILDKITE_AGENT_TAGS=pilot-runner=one
   ```

   `pilot-runner=one` routes a job to this runner during the two-app test. The runner adds the `bunny-app-id`, `bunny-pod-id`, `bunny-region`, and `runner-release` tags. Set the queue only with `BUILDKITE_AGENT_QUEUE`. Leave `queue` and the four runner-managed keys out of custom tags. [Bunny app metadata](https://bunny.net/docs/magic-containers/app-metadata)

3. Deploy, then check **Regions and Scaling** and set both the minimum and maximum replicas to **1** for this single-runner manual pilot. When scaling beyond one runner, see [planning apps, containers, and replicas](#planning-apps-containers-and-replicas) instead of creating one Bunny app per runner. [Autoscaling settings](https://bunny.net/docs/magic-containers/autoscaling)
4. In the Buildkite queue, confirm that `ci-linux-01` is connected on `ci-linux` and has the expected Bunny tags and `runner-release`. Compare the app and pod IDs with Bunny. If registration fails, check the Bunny container logs, the queue key, and the token's queue access and **Run jobs** permission.

## Optional runner resource limits

Bunny gives each pod **8 CPU cores and 32 GiB** on a standard account or
**1 CPU core and 4 GiB** on a trial account. For a manually deployed runner,
set `BK_BUNNY_JOB_CPU_MILLIS` and `BK_BUNNY_JOB_MEMORY_MIB` as container
environment variables. For example, `1500` means 1.5 cores and `2048` means
2 GiB. Use positive whole numbers within your account's per-pod maximum. Omit either
variable to leave that resource at Bunny's pod maximum.

The runner enforces one Buildkite agent per container and rejects
`BUILDKITE_AGENT_SPAWN` values other than `1`, `--spawn*` CLI flags, and
`BUILDKITE_AGENT_SPAWN_PER_CPU` / `BUILDKITE_AGENT_SPAWN_WITH_PRIORITY` because
all processes in one container share its 10 GiB ephemeral disk. With writable cgroup v2
controllers, the bundled bootstrap puts native job processes in a limited
child cgroup while the agent and telemetry reporter stay under the pod's own
maximum. When writable cgroup v2 controllers are unavailable or read-only
(such as Bunny Magic Containers under gVisor), the entrypoint falls back to
the in-container job limit supervisor (`bunny-limit-job`), which watches the
job's process tree via `/proc` every 50 ms:

- **CPU throttling and affinity:** Pins the job to `ceil(BK_BUNNY_JOB_CPU_MILLIS / 1000)`
  CPUs so tools such as `nproc`, `GOMAXPROCS`, and `os.availableParallelism()`
  observe the configured core count, and enforces the millicore rate using a
  token bucket (0.2 CPU-second burst) that pauses the job tree with `SIGSTOP`
  when budget runs out and resumes with `SIGCONT` as budget replenishes. On
  cancellation signals (`SIGTERM`, `SIGINT`, `SIGHUP`), paused processes are
  resumed first before forwarding the signal.
- **Emulated kernel OOM killer:** Sums each process's Proportional Set Size
  (`Pss` from `/proc/<pid>/smaps_rollup`, falling back to `RssAnon` from
  `/proc/<pid>/status` when `smaps_rollup` is unavailable) so shared pages are
  not double-counted across workers. When total job memory exceeds
  `BK_BUNNY_JOB_MEMORY_MIB`, sends `SIGKILL` only to the single highest-scoring
  process (largest accounted memory adjusted by `oom_score_adj`, never the
  supervisor or Buildkite agent), writes a kernel-style
  `Out of memory: Killed process <pid> (<comm>) total-vm:<kB>kB, anon-rss:<kB>kB, limit:<MiB>MiB`
  line to the job log, posts a Buildkite warning annotation when
  `buildkite-agent` is available, and lets the parent and sibling processes
  continue running.
- **Toolchain size hints:** Exports unset sizing defaults so build tools stay
  within the job's budget while explicit pipeline environment variables always
  take precedence: `MAGICKITES_MEMORY_LIMIT_MIB`, `CARGO_BUILD_JOBS`,
  `MAKEFLAGS`, `CMAKE_BUILD_PARALLEL_LEVEL`, `DOTNET_PROCESSOR_COUNT`,
  `DOTNET_GCHeapHardLimit` (75% of memory in hex bytes), `JAVA_TOOL_OPTIONS`
  (`-XX:MaxRAM` and `-XX:ActiveProcessorCount`), `GOMEMLIMIT` (90% of memory),
  and `NODE_OPTIONS` (`--max-old-space-size` at 75% of memory). `RLIMIT_AS`
  stays off so runtimes with large virtual address reservations work normally.
- **Runtime caveats under gVisor:** `/proc/meminfo` still reports Bunny's pod
  maximum, each container's writable filesystem remains bounded by Bunny's
  10 GiB per-container ephemeral disk limit (while Bunny's overview API reports
  a single per-pod figure and `df` inside the container reports ~8 PiB), and
  processes daemonized out of a job after its bootstrap exits are no longer
  tracked once the userspace supervisor returns.

Telemetry reads throttling from the job cgroup when the latest job attached to
its CPU quota, reads peak RSS, OOM kills, CPU throttling, and enforcement mode
from the supervisor when cgroup v2 counters are absent, and uses the pod
counter otherwise. Check the runner logs for a warning if neither writable
cgroup v2 controllers nor the job limit supervisor are available. Jobs on
external services need limits set there. For a manager-controlled pool, set the
defaults and runner-slot overrides in the
[manager dashboard](managed-deployment.md#runner-cpu-and-memory-limits).

### Planning apps, containers, and replicas

When you request a pool's maximum runner count and per-runner size, MagicKites
computes a packed layout of Bunny apps, runner containers per pod, and replicas
before you create the pool (visible in **Create pool**, **Runner setup**,
**Pool settings**, and via `POST /v1/pools/plan`):

- **One agent per container, shared pod CPU and memory:** Every runner
  container runs exactly one Buildkite agent and receives its own fixed 10 GiB
  ephemeral disk. Containers inside the same pod (including optional sidecars
  such as Postgres or Redis) share the pod's CPU and memory maximum. When
  packing multiple runners into one pod, MagicKites reserves a default 2 GiB
  memory buffer for pod overhead and RAM-backed `/tmp` (single-runner pods such
  as **XL** can still use the full pod maximum).
- **Fewest apps using replicas, plus at most one remainder app:** MagicKites
  packs full pods up to what fits in one pod (or your optional
  `maxRunnersPerPod` limit), scales identical pods with replicas up to the
  configured per-region replica limit (default **10**, configurable via
  `BK_BUNNY_MAX_REPLICAS_PER_APP`), and adds a smaller remainder app only when
  the requested runner count does not divide evenly. For example, requesting
  **10 Standard runners** (`2 cores / 8 GB` each) on an `8 cores / 32 GB` pod
  packs **3 runners per pod** into **App 1** (`3 runners/pod × 3 replicas = 9
runners`) plus **App 2 (remainder)** (`1 runner/pod × 1 replica = 1 runner`).
- **Pod-sized scale step and busy-sibling spin-down safety:** Containers inside
  one pod share a lifecycle and scale in unison. Scaling up adds whole pods up
  to the planned maximum, and scaling down removes a pod **only when every
  runner container inside that pod is idle**—a single running job keeps the
  whole pod (and its idle siblings) alive until the job finishes. When a plan
  includes a smaller remainder app, the remainder pod scales **first up** for
  small queues and **last down** when returning to zero.
- **Tuning `maxRunnersPerPod` (Max runners per group):** Leaving **Max runners
  per group** blank packs as many runners as fit per pod, which minimizes Bunny
  app count. Lowering it (down to `1`) shrinks the scaling step and reduces the
  chance that one long-running job keeps idle siblings running, at the cost of
  more pods (and more apps once replicas exceed the per-region replica limit).

## Runner telemetry

Runners the management container creates also report what only the container knows: memory and its pressure, OOM kills, CPU throttling, the builds directory's size, executables left running after a job, and each job's peak memory, CPU time and checkout and artifact durations. The entrypoint starts `bunny-telemetry-reporter`, a small POSIX shell script, in the background at low priority when `BK_BUNNY_TELEMETRY_URL`, `BK_BUNNY_TELEMETRY_TOKEN` and Bunny's pod ID are set, and removes the token from the agent's environment. The image's global hooks record job phases for it. It posts at most 4 KB every 10 seconds, keeps up to 100 finished-job records while the manager can't take them and sends them three at a time, and never affects the agent or a job. The finish hook reads the container's counters as each job ends, so a job's record isn't measured from the next one. A runner deployed by hand, without those variables, reports nothing.

Job code runs as the same user and can read or forge these reports, so the manager labels them as reported by the runner and uses them for nothing else.

## Run the pilot checks

Start each build at the commit with the smoke pipeline. For optional scenarios, set `SMOKE_SCENARIO` under **New Build → Options → Environment Variables**. Keep the image version fixed across the checks. [Start a new build](https://buildkite.com/docs/pipelines/starting-a-new-build)

| Check                   | What to observe                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Checkout and artifact   | Start with `SMOKE_SCENARIO` unset. Confirm a successful checkout of the private repository, an `x86_64` architecture check and Git version output. Download `smoke-output/runner.txt` from the job's **Artifacts** tab. Match its commit and agent name to the job and its pod ID to the agent's `bunny-pod-id` tag.                                                                                                                                    |
| Intentional failure     | Start a build with `SMOKE_SCENARIO=failure`. Confirm the failure step reports exit status 23 and the build fails.                                                                                                                                                                                                                                                                                                                                       |
| Cancellation            | Start a build with `SMOKE_SCENARIO=cancellation`. When the cancellation job prints `Ready to cancel`, cancel the build in Buildkite. Confirm the job is canceled, the agent stays or returns connected, and a fresh normal build runs successfully.                                                                                                                                                                                                     |
| Long job during a drain | Start a build with `SMOKE_SCENARIO=long`. The long job runs for three minutes and reports a heartbeat every 30 seconds. Use the agent and pod in its log to identify the runner and pause that agent while the job is still running, as described below. Confirm the same job succeeds and download `smoke-output/long-runner.txt` from its **Artifacts** tab. Match the commit, agent and pod in the artifact to the same job and runner.              |
| Restart                 | Record the Buildkite agent ID and its `bunny-pod-id` tag. Drain the agent using the maintenance procedure below, then restart the Bunny app. Confirm a connected agent with the same exact name and a new ID on the queue. Match its new `bunny-pod-id` tag to the running Bunny pod. Re-run the checkout and artifact job with the same pinned image. Confirm the job used the new agent ID with the [job lookup below](#verify-the-smoke-jobs-agent). |
| Two named runners       | On an account that allows at least two apps, deploy a second app with the same digest and queue, `BUILDKITE_AGENT_NAME=ci-linux-02` and `BUILDKITE_AGENT_TAGS=pilot-runner=two`. Start a build with `SMOKE_SCENARIO=parallel`. Verify both labeled jobs ran, check their execution times overlap, and compare their logs with the expected agent names and each agent's Bunny app and pod tags.                                                         |

A lookup by the previous Buildkite agent ID may still show a `stopped` registration with the same name and old pod tag. Check that the registration is absent from the connected agents on the queue and receives no new jobs. The restart check can pass while the old record is still visible. [Buildkite agent lookup](https://buildkite.com/docs/apis/rest-api/agents#get-an-agent)

Record a redacted build URL or job ID for each check, along with the image digest, region, agent version and observed result. Each job gets a fresh `TMPDIR`. The runner clears the previous job's temporary directory before starting the next job. Measure disk use with a representative job because Bunny can evict a pod when ephemeral writes exceed 10 GiB. [Ephemeral storage limits](https://bunny.net/docs/magic-containers/ephemeral-storage)

### Verify the smoke job's agent

Find the smoke job ID in Buildkite. Fetch its build by build number with a
token that has `read_builds` and include the jobs in the response. Find the
job with the matching `jobs[].id` and compare its `agent.id` with the new
connected agent's ID.
[Buildkite Get a build](https://buildkite.com/docs/apis/rest-api/builds#get-a-build)

For the checkout smoke job, compare the pod ID in `runner.txt` with the
connected agent's `bunny-pod-id` tag.

## Maintain or remove a pilot runner

Before a restart, image change, or undeploy, pause the agent in Buildkite with a timeout long enough to cover both the current job and the maintenance window. The default pause expires after five minutes. Let the job finish, including artifact uploads, and verify the agent is still paused and idle immediately before making the change in Bunny. If the pause expires, pause the agent again and repeat the drain check. Bunny sends SIGTERM and can force-kill the container when its grace period expires. [Buildkite agent pauses](https://buildkite.com/docs/agent/self-hosted/pausing-and-resuming) · [Bunny shutdown behavior](https://bunny.net/docs/magic-containers/graceful-shutdown)

To update, select the new versioned image in Bunny and repeat the normal smoke build after registration. For a published release, take the new digest from its `release.json`. Keep the previous image reference and digest so you can redeploy it using the same procedure. To end the pilot, drain and undeploy its apps, then revoke the pilot token once all runners using it have stopped. [Bunny image updates](https://bunny.net/docs/magic-containers/update) · [Bunny undeploy](https://bunny.net/docs/magic-containers/undeploy)

## Faster checkouts and cached builds

Full clean checkouts stay the default. Use a separate trusted queue for each
profile. On a manual runner set `BK_BUNNY_CHECKOUT` in the app environment.
For a managed pool bake the setting into a derived runner image with its own
version and digest. Existing pools continue to run their pinned image.

| Profile   | Use                                  | Tradeoff                                                            |
| --------- | ------------------------------------ | ------------------------------------------------------------------- |
| `full`    | Release, history and merge-base jobs | Fetches full history                                                |
| `shallow` | Jobs that only need recent source    | Depth 50 can omit tags, old commits and merge bases                 |
| `mirror`  | Repeated trusted builds on one pod   | Local Git objects consume ephemeral disk and disappear with the pod |

The `shallow` profile replaces `BUILDKITE_GIT_CLONE_FLAGS` with
`-v --depth=50` and `BUILDKITE_GIT_FETCH_FLAGS` with `-v --prune --depth=50`.
The `mirror` profile sets both `BUILDKITE_GIT_CLONE_FLAGS` and
`BUILDKITE_GIT_CLONE_MIRROR_FLAGS` to `-v` and sets `BUILDKITE_GIT_FETCH_FLAGS`
to `-v --prune`. Start with a fresh, writable `$HOME/git-mirrors` directory
if a previous checkout used shallow mirrors. Use `full` to keep
custom flags. Avoid conflicting CLI or job-level flags. Mirrors do not
isolate jobs or repositories. Keep unrelated trust domains on separate runners. See [Buildkite agent start](https://buildkite.com/docs/agent/cli/reference/start).

### Pool runner image variants

In managed deployments, each pool can select a runner image variant (`imageVariant`) in **Create pool**, **Pool settings → Image**, or **Runner setup** instead of installing large toolchains on every job. Existing pools with no variant set stay on their default runner image unchanged.

| Variant (`imageVariant`) | Preinstalled toolchain                        | Best for                                                             |
| ------------------------ | --------------------------------------------- | -------------------------------------------------------------------- |
| `base` (default)         | Standard Linux runner image                   | General shell scripts, Git checkouts, and lightweight CI jobs.       |
| `bun`                    | Base image with Bun                           | TypeScript, JavaScript, and Bun builds, tests, and web bundles.      |
| `rust`                   | Base image with Rust and Cargo                | Rust crates, Cargo builds, Clippy checks, and workspace test suites. |
| `node`                   | Base image with Node.js and npm               | Node.js services, npm or pnpm builds, and frontend test suites.      |
| `lua`                    | Base image with Lua and LuaRocks              | Lua scripts, embedded runtime libraries, and LuaRocks packages.      |
| `cpp`                    | Base image with C and C++ compilers and CMake | C and C++ builds with GCC or Clang, CMake, Make, and Ninja.          |

See [Choose a pool's runner image variant](managed-deployment.md#choose-a-pools-runner-image-variant) for API fields, tag conventions, and per-variant image overrides.

### Bun image and cache example

The optional `bun-runner` build target adds the same pinned Bun toolchain used by
the manager. The image build runs `bun --version` as the runner user and
requires 1.4.4. The ordinary runner skips this stage. Additional prebuilt
toolchain targets (`rust-runner`, `node-runner`, `lua-runner`, `cpp-runner`,
`github-actions-runner`, the optional `cpp-openwrt-runner` add-on, and the
in-pod rootless BuildKit `builder-runner` variant) are documented in
[Toolchain runner image variants](runner-variants.md). For ephemeral GitHub
Actions workflows using `RUNNER_MODE=github-actions` and just-in-time
registration, see [GitHub Actions runner mode](github-actions-mode.md). Build from the repository root with
a unique release tag and push and pin its registry digest as in the main guide.
For guidance on baking toolchains, browsers, and static archives into derived
runner images to stay within Bunny's 10 GiB disk cap, see
[Bunny runner limits](runner-limits.md#2-bake-toolchains-and-static-inputs-into-the-runner-image).

```sh
docker buildx build --platform linux/amd64 --target bun-runner \
  --build-context project=. --build-arg RUNNER_RELEASE=0.1.0-bun.1 \
  --tag registry.example.org/ci/runner:0.1.0-bun.1 --load ./runner
```

Use a dedicated `trusted-cache` queue in a cluster restricted to trusted
pipelines. Only allow reviewed revisions to run there, including the step
that uploads the pipeline. Keep untrusted pull requests on separate runners
without access to the store URL, credentials or registry. A queue name alone
cannot enforce this separation.

Copy [the example files](../examples/cache/.buildkite/) to the repository's
`.buildkite/` directory. This example builds MagicKites' web package. Upload
with `buildkite-agent pipeline upload --no-interpolation .buildkite/pipeline.yml`.
The no-store path installs from the lockfile and builds normally. With a store,
the example requires Buildkite agent 4.9.0 or later for `--download-timeout`.
The runner pins 4.13.0.

For [Buildkite Cache](https://buildkite.com/docs/pipelines/configure/cache),
configure a restricted `trusted-ci` registry, a common self-hosted
`BUILDKITE_AGENT_CACHE_STORE_URL` and temporary store access. Keep untrusted
builds off this registry and storage prefix. Branch keys only separate entries.
Use three-day expiry and multipart cleanup on the object store. Rotate the
cache version when changing build inputs outside Git. The example skips
dependency uploads above 256 MiB and limits restore downloads to 20 seconds.
A failed restore discards partial files and skips further cache requests for
that job. A failed save logs a warning. Install and build failures still fail
the job. The example treats `apps/web/dist` and `apps/web/.cache/bun` as
disposable. A restored bundle must contain a nonempty `dist/index.html` to
skip installation and compilation.

By default only Bun downloads are cached. The pipeline still publishes the
web bundle as an artifact. Set `BK_BUNNY_CACHE_WEB_DIST=on` only if jobs
frequently rebuild the same commit on the same branch with identical build
inputs. Each new commit needs its own entry. Compare upload, download and
storage charges against the build time saved on reruns.

[Bunny Storage S3](https://bunny.net/blog/you-can-now-manage-bunny-storage-with-the-bunny-net-cli/)
is in public preview. Confirm custom endpoint support, object lifecycle,
multipart writes and restores before relying on it for Buildkite Cache.
The example makes no assumption about preview interoperability and requires
no paid persistent volume.

## Multi-container sidecars (Postgres on localhost) and storage guidance

Existing runner-only pools stay the default with no extra
configuration. When jobs need a local database or cache service without Docker
in Docker, add an extra service to the pool in **Create pool** or **Runner
setup**. All services in a Bunny Magic Containers runner share the same
network namespace (`localhost`) and share Bunny's maximum CPU and memory
(normally **8 cores / 32 GB**, or **1 core / 4 GB** on trial
accounts).

### Example: Runner + Postgres sidecar on `localhost`

1. Keep the primary runner at **Standard** (`2 cores / 8 GB`) or
   another size that leaves room for the sidecar.
2. Under **Optional extra services (sidecars)**, click **+ Postgres (localhost:5432)** (or add `postgres` manually):
   - **Image:** `library/postgres:16-alpine` — use **Look up exact version** (or paste a verified Linux AMD64 `sha256:` image ID); templates never ship hardcoded placeholder digests
   - **CPU / memory share:** `1 core / 2048 MB` (total runner allocation: `3 cores / 10 GB`, well within `8 cores / 32 GB`; temporary disk is fixed at `10 GB` per service)
   - **Environment variables:** `POSTGRES_USER=ci`, `POSTGRES_PASSWORD=ci`, `POSTGRES_DB=ci_test` (encrypted at rest with `SECRETS_KEY` and never returned in plaintext after saving)
   - **Readiness probe:** TCP port `5432`
3. In your Buildkite pipeline step, connect directly to `localhost:5432` (a short `pg_isready` wait is still recommended because Bunny's overview API does not always report probe readiness independently of container `Running` status):

```yaml
steps:
  - label: "Integration tests"
    agents:
      queue: ci-linux
    command: |
      export DATABASE_URL="postgres://ci:ci@127.0.0.1:5432/ci_test"
      for i in $(seq 1 30); do pg_isready -h 127.0.0.1 -p 5432 && break; sleep 1; done
      bun test
```

A multi-container runner counts as ready only when **all** containers in the
pod match their pinned digests and report ready in Bunny's app overview
(honoring explicit `ready`/`healthStatus` fields when returned by Bunny as well
as pod and container `status`). If `postgres` crashes, restarts repeatedly, or
stays unready, Fleet marks the runner unhealthy, raises an alert, and the
control loop submits a rate-limited replacement (pausing the runner if repeated
failures hit the replacement cap).

### Temporary disk (10 GB cap), automatic cleanup, and persistent volumes

- **Fixed 10 GB temporary disk per service:** Each service gets its own 10 GB
  of temporary storage that is wiped when the runner stops (sidecars do not use
  up the runner's 10 GB). This is smaller than GitHub-hosted runners' 14 GB
  default. Bunny's API exposes only a single per-pod disk reading, not the sum
  of every service in a multi-service runner.
- **Forced post-job cleanup and pre-job guard:** After every job (pass, fail,
  or cancel), the built-in `pre-exit` hook runs `/usr/local/bin/bunny-cleanup-job`
  to remove the job's build checkout, job `/tmp` files, and workspace caches
  under `$HOME` without touching preinstalled image layers, then reports
  post-cleanup usage in runner telemetry. Before starting a job, the
  `environment` hook checks writable temporary disk usage and refuses a job at
  or above 90% of the 10 GB limit to prevent silent runner eviction.
- **80% / 90% warnings and eviction handling:** Fleet and Alerts warn above
  80% temporary disk usage and mark ≥90% critical so automatic scaling can pause or
  replace the runner before eviction. If Bunny stops a runner anyway, Activity
  and Analytics record `pod-evicted` as a distinct failure reason.
- **Optional persistent volumes:** Attach up to **2 persistent volumes** per
  runner, **1–100 GB** each, shared across services on the runner. Bunny persistent
  volumes provide **10 MB/s read/write throughput** and cost **$0.10/GB-month**
  per runner—use them for large caches or datasets that outgrow 10 GB
  temporary disk rather than IOPS-heavy build scratch directories.
- **Full sizing and sandbox guide:** See [Bunny runner limits](runner-limits.md)
  for measured disk, `/tmp` tmpfs, peak memory, gVisor workarounds, and speed
  comparisons against GitHub-hosted runners.

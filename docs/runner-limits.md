# Bunny runner limits and how to work within them

Bunny Magic Containers runs Buildkite agents inside gVisor-sandboxed containers with fixed per-container ephemeral disk and no local Docker daemon. This guide documents the hard limits measured in CI probe runs on December 15, 2026 (against a large Rust workspace and a full OpenWrt firmware build), practical patterns for staying within them, and expected build speeds compared with GitHub-hosted runners.

## Hard limits

### Ephemeral disk (10 GiB per container)

Each container on Bunny Magic Containers gets a fixed **10 GiB** ephemeral writable filesystem (smaller than GitHub-hosted runners' 14 GiB default). Exceeding 10 GiB causes Bunny to evict the pod and fail the running job.

- **Per-container scope (not shared across the pod):** The 10 GiB cap is enforced **per container**, not shared across the pod. In December 15, 2026 probe runs, a two-container pod held **6 GiB** of real data in each container (**~12 GiB** total across the pod) for **~4 minutes** with no eviction and no restarts.
- **Replicas and sidecars:** Each replica is its own pod with its own 10 GiB per container (in probe runs, two replicas each held **6 GiB** of a 10 GiB limit). Sidecar containers (such as Postgres or Redis) each get their own 10 GiB and do not consume the runner container's disk, though all containers in a pod still share the pod's CPU and memory maximum.
- **Shared overlay inside one container and the one-agent-per-container rule:** Every process inside a single container shares one writable overlay—`/`, `$HOME`, the agent's build and temp directories (`/var/lib/buildkite-agent/builds` and `/var/lib/buildkite-agent/tmp`), and `/var/tmp` all count toward the same 10 GiB cap. Because a single CI job can peak around **~7 GiB** on disk, running two Buildkite agents inside one container would share one 10 GiB overlay and risk eviction under ordinary load. MagicKites therefore enforces **one agent per container**: `runner/entrypoint.sh` sets `BUILDKITE_AGENT_SPAWN=1` and rejects any multi-agent spawn setting or CLI flag.
- **Three ways to add capacity:** One Bunny app can hold several runner containers (one agent each, each with its own 10 GiB), so you can add capacity in three ways:
  1. **More runner containers in one app** — each container runs one agent with its own 10 GiB disk; the pod's CPU and memory maximum decide how many fit (remembering that `/tmp` is RAM-backed and counts against pod memory).
  2. **More replicas** — each replica is its own pod with its own 10 GiB per container and its own pod CPU and memory.
  3. **More apps (only for remainders or replica limits)** — MagicKites' packing planner fills pods with multiple runner containers (each with its own 10 GiB disk), uses replicas for identical pods up to the configured per-region replica limit (default 10), and adds another app only for a smaller remainder pod or when more than the per-region replica limit is needed. See [how runner count and size map to apps, containers, and replicas](#how-runner-count-and-size-map-to-apps-containers-and-replicas).
- **Pre-job overhead:** Fixed runner checkout and toolchain setup consumed roughly **2.1–2.4 GiB** on disk before the job's build step started, leaving about **7.6–7.9 GiB** of writable disk for build output and caches.
- **Bunny API per-pod disk figure caveat:** Bunny's app overview exposes `ephemeralStorageUsageBytes` and `ephemeralStorageLimitBytes` as a **single per-pod figure**, with no per-container breakdown. In the two-container 6 + 6 GiB measurement, `ephemeralStorageUsageBytes` stayed at one container's **6 GiB** while both containers held 6 GiB, and the limit reported **`10,737,418,240` bytes** (10 GiB) for the whole pod. Dashboard disk readings, alerts, and the manager's 80% / 90% checks reflect that single per-pod figure; for multi-container pods (such as a runner plus a Postgres or Redis sidecar), do **not** read it as the sum of every container in the pod.
- **`df` / `statvfs` 8 PiB caveat:** Because Bunny enforces the 10 GiB limit from outside the container, `df` and `statvfs` inside the container report roughly **8 PiB** of space. Telemetry, the pre-job disk guard (`runner/cleanup-job.sh`), and pipeline scripts must measure **used bytes on the overlay** (for example with `du`), never free space from `df`.
- **Automatic cleanup and disk guard:** MagicKites' runner image runs `runner/cleanup-job.sh` (`/usr/local/bin/bunny-cleanup-job`) via the built-in `pre-exit` hook after every job (pass, fail, or cancel) to remove build checkouts, job temp files, runner-owned `/tmp` files, and common `$HOME` package caches without touching preinstalled image layers. Before starting a new job, the `environment` hook measures writable overlay usage with `du`, warns at **80%**, and refuses new jobs at or above **90%** of the 10 GiB limit to prevent eviction. In managed mode, Fleet and Alerts surface 80% / 90% warnings from Bunny's per-pod disk figure, the control loop pauses or replaces runners at ≥90%, and pod evictions are recorded as `pod-evicted`. See [temporary disk, automatic cleanup, and persistent volumes](quickstart.md#temporary-disk-10-gb-cap-automatic-cleanup-and-persistent-volumes).

### CPU and memory

Bunny Magic Containers provides up to **8 vCPU and 32 GiB of RAM per pod** on standard accounts (**1 vCPU and 4 GiB** on trial accounts).

- **Measured CPU:** AMD Zen 3 class, roughly **3.65 GHz**, one thread per core.
- **Pool sizing presets:** MagicKites exposes four presets matching common GitHub-hosted runner shapes—**Slim** (1 core / 5 GB), **Standard** (2 cores / 8 GB), **Large** (4 cores / 16 GB), and **XL** (8 cores / 32 GB)—plus custom limits up to your account's per-pod maximum. When a pool includes extra sidecar containers, all containers in the pod share that per-pod CPU and memory maximum.

### How runner count and size map to apps, containers, and replicas

Given a requested maximum runner count, per-runner CPU and memory, optional sidecars, and your account's per-pod and per-region replica limits (read from provider capabilities and manager configuration rather than hard-coded), MagicKites plans the fewest Bunny apps needed:

1. **Per-pod fit:** Subtract sidecar CPU/memory and pod headroom (2 GiB by default when packing more than one runner per pod so RAM-backed `/tmp` and pod overhead have breathing room; single-runner pods can still use the full per-pod maximum) from the per-pod maximum. Each runner container runs one Buildkite agent and receives its own 10 GiB disk. If even one runner plus sidecars cannot fit in a single pod, the planner rejects the layout before creation.
2. **Replicas and remainder app:** Pack full pods up to `min(fitByCpu, fitByMemory, maxRunnersPerPod)`, split identical pods into apps of at most `maxReplicasPerAppPerRegion` replicas (default 10 via `BK_BUNNY_MAX_REPLICAS_PER_APP`), and add at most one smaller remainder app when the requested count is not evenly divisible. For example, **10 Standard runners (`2 cores / 8 GB`)** on `8 cores / 32 GB` pack **3 runners per pod** → **App 1** (`3 containers/pod × 3 replicas = 9 runners`) + **App 2 (remainder)** (`1 container/pod × 1 replica = 1 runner`).
3. **Pod-sized scale step and spin-down safety:** The unit of scaling is one **pod**. Scaling up adds whole pods up to the planned maximum, and scaling down removes a pod **only when every runner container inside that pod is idle**. One busy job keeps its whole pod—including any idle sibling containers in the same pod—running until that job finishes. When a plan has a smaller remainder app, the remainder pod scales **first up** for small queues and **last down** when scaling back to zero.
4. **`maxRunnersPerPod` trade-off:** Full packing (leaving **Max runners per group** blank) minimizes Bunny app count, which helps when your account has a tight app quota. Capping `maxRunnersPerPod` (for example to `1` or `2`) reduces the pod scale step so idle runners can spin down sooner without waiting for a busy sibling in the same pod. Preview the exact app, unit, and replica breakdown in **Create pool**, **Runner setup**, **Pool settings**, or via `POST /v1/pools/plan`.

### `/tmp` (64 GiB tmpfs in RAM)

`/tmp` is mounted as a **64 GiB `tmpfs`** backed by pod RAM:

- Writes to `/tmp` do **not** count toward Bunny's 10 GiB ephemeral disk cap.
- Writes to `/tmp` **do** count against the pod's memory allocation.
- In December 15, 2026 probe runs, writing **12–14 GiB** to `/tmp` did **not** evict the pod, and the memory was released roughly **1 minute** after deleting the files.

Two implementation details in the MagicKites runner image matter when using `/tmp`:

1. **`TMPDIR` defaults to disk, not `/tmp`:** `runner/Dockerfile` sets `TMPDIR=/var/lib/buildkite-agent/tmp`, which lives on the 10 GiB container disk. Point build directories or caches (such as `CARGO_TARGET_DIR`) to `/tmp/...` explicitly if you want them on `tmpfs`.
2. **How `runner/cleanup-job.sh` currently handles `/tmp`:** After every job (`--post-job`), `cleanup-job.sh` deletes entries in `/tmp` owned by `buildkite-agent`. In addition, `measure_ephemeral_bytes` currently includes `$BK_BUNNY_SYSTEM_TMP_DIR` (`/tmp` by default) when computing the pre-job and post-job disk guard totals. While a job is running, files in `/tmp` use pod RAM rather than Bunny's 10 GiB disk; between jobs, automatic `pre-exit` cleanup clears runner-owned `/tmp` files before the next job's pre-job guard runs. Do not rely on leaving large files in `/tmp` across jobs, because they will either be cleaned up or count toward the pre-job 90% guard.

### No Docker daemon

Bunny Magic Containers does not provide a local Docker daemon (`dockerd`):

- No local `dockerd` socket on the base runner
- No job-started service containers (Docker-in-Docker, Docker Compose, or Testcontainers)

For Docker image builds, MagicKites supports two paths depending on the container runtime:

- **In-pod rootless BuildKit (`builder-runner`):** On container hosts that provide a multi-ID user namespace with a full 65,536 subordinate UID/GID range, the internal `builder-runner` target in [`runner/Dockerfile`](../runner/Dockerfile) ([shared runner image](runner-image.md#builder-runner)) runs rootless `buildkitd` as `buildkite-agent` with `docker buildx` wired to its local Unix socket and enforces pool CPU/memory limits on `buildkitd` and its children. At startup, `builder-runner` runs a pre-flight subordinate ID check and fails fast without starting `buildkitd` in single-ID user namespaces (such as gVisor).
- **Remote BuildKit builder or `crane`:** On runtimes without subordinate ID support (such as Bunny Magic Containers under gVisor), configure a **remote BuildKit builder** (`BUILDKIT_HOST` / `DOCKER_HOST` and encrypted builder credentials) on the pool or build `RUN`-less images natively with `crane`—see the [remote BuildKit builder and supported workload matrix](remote-builder.md).

If jobs need a database or cache service such as Postgres or Redis, configure a static sidecar container on the pool using MagicKites multi-container pools ([Issue #166](https://github.com/jatmn/MagicKites/issues/166); see the [Postgres sidecar guide](quickstart.md#multi-container-sidecars-postgres-on-localhost-and-storage-guidance)) or start the service binary directly inside the job. Route Docker Compose and Testcontainers jobs to a non-Bunny queue.

### gVisor sandbox differences

Bunny Magic Containers executes containers inside **gVisor** rather than on a standard Linux host kernel:

- **Networking and syscalls:** Non-ephemeral port behavior, `pidfd` syscalls, and some TCP reset behaviors differ from a normal Linux host.
- **Single-UID user namespace (`chown` / `fakeroot`):** Because the container runs in a single-UID user namespace, `chown` to another UID returns `EINVAL`, whereas `fakeroot` only ignores `EPERM`. This breaks tools that rely on `fakeroot` to assemble root filesystems (observed during OpenWrt `apk` rootfs assembly).
- **Resource isolation:** Writable cgroup v2 controllers are unavailable under gVisor, so MagicKites enforces configured CPU and memory limits via its userspace job supervisor (`bunny-limit-job`), while `/proc/meminfo` still reports Bunny's pod maximum. See [container runtime and job limit enforcement](provider-capabilities.md#container-runtime-and-job-limit-enforcement).

### Minimal image contents

Nothing is preinstalled in a runner container beyond what is baked into the runner image itself. The [shared runner image](runner-image.md#toolset) includes the Buildkite agent, Git, Bash, compilers and build tools, and installs Rust, Node, Bun and Go on first use—it does **not** include browsers for browser tests or project-specific dependencies unless you bake them into a derived image.

## How to work within the limits

### 1. Split CI into lanes

Run one job per crate, package, or test group instead of compiling and testing a whole monorepo inside one container.

- In probe runs on a large Rust workspace, building the whole workspace in a single job exceeded **9.5 GiB** on disk (right against Bunny's 10 GiB eviction threshold), while splitting into per-crate or per-group lanes kept each lane at **≤7.2 GiB**.

### 2. Bake toolchains and static inputs into the runner image

Build a derived runner image that preinstalls the toolchains and static assets your jobs always need—for example Rust, nightly lint toolchains, Node, browsers, prebuilt host tools, or toolchain archives and source downloads. Start from the [shared runner image](runner-image.md#use-your-own-container-image). It bakes in compilers and system libraries and installs Rust, Node, Bun and Go on first use, so bake a toolchain in only when every job needs it.

- **Measured impact:** Preinstalling toolchains and archives saved **2–4.7 GiB** of writable disk per job and cut a cold OpenWrt build from **~27 min to ~14 min**.
- **Image layers don't count toward the 10 GiB disk:** Bunny counts only what a container writes, including any image file a job changes, which is copied at full size ([Bunny's storage docs](https://bunny.net/docs/magic-containers/ephemeral-storage#what-doesnt-count)). A baked-in toolchain costs pull time, not job disk. A toolchain installed on first use takes job disk (see [Installed on first use](runner-image.md#installed-on-first-use)).

### 3. Put build output or caches in `/tmp` on larger pools

On pools with enough RAM (such as **Large** at 16 GB or **XL** at 32 GB), redirect heavy build output or caches onto `/tmp` so they consume RAM instead of the 10 GiB disk:

```sh
export CARGO_TARGET_DIR="/tmp/cargo-target"
```

- Writing `CARGO_TARGET_DIR` to `/tmp` adds **nothing** to Bunny's 10 GiB ephemeral disk cap.
- Size pool memory to cover **both** peak compiler/test RSS and peak `/tmp` contents at the same time.
- Delete large `/tmp` directories as soon as a step no longer needs them, and remember that reclaimed memory takes roughly **1 minute** to drop after deletion.

### 4. Pick pool size from peak memory

Size pools according to peak memory usage rather than CPU count alone:

- In probe runs, Rust test lanes running 8 parallel compiles peaked near **9.8 GiB** of memory.
- Workloads with that memory profile need at least the **Large** (`4 cores / 16 GB`) preset or larger, **or** you must cap compiler concurrency on smaller presets (for example lowering `CARGO_BUILD_JOBS` on **Standard** `2 cores / 8 GB`).
- MagicKites exports a default `CARGO_BUILD_JOBS` (along with `MAKEFLAGS`, `CMAKE_BUILD_PARALLEL_LEVEL`, `NODE_OPTIONS`, and `GOMEMLIMIT`) sized to the runner's configured limits when unset; explicit pipeline environment variables always take precedence.

### 5. Keep large caches on `/tmp` or external storage, not on disk alongside the build

Do not unpack multi-gigabyte caches onto the 10 GiB container disk next to a large build.

- **Measured failure mode:** A **3.3 GB archive + 6 GiB build** exceeds the 10 GiB disk cap once baseline checkout and toolchain files (~2.1–2.4 GiB) are present, triggering pod eviction.
- Keep large caches on `/tmp` (on a pool sized with enough RAM), in external object storage (such as [Buildkite Cache](quickstart.md#bun-image-and-cache-example)), or on an optional Bunny persistent volume (up to 2 volumes per app, 1–100 GB each, **$0.10/GB-month**, **10 MB/s** read/write throughput—suitable for large archives or datasets rather than IOPS-heavy scratch builds).

### 6. Clean up after every job

MagicKites enforces post-job cleanup after every job (pass, fail, or cancel) via `runner/cleanup-job.sh` ([Issue #166](https://github.com/jatmn/MagicKites/issues/166)), clearing `/var/lib/buildkite-agent/builds`, `/var/lib/buildkite-agent/tmp/job`, runner-owned entries in `/tmp`, and standard `$HOME` tool caches. If your pipeline writes large files to custom directories outside those paths, remove them in a `pre-exit` or step-level trap so reused pods stay well below the 80% warning and 90% pre-job rejection thresholds.

### 7. Handle gVisor sandbox differences

- **Host-networking and `pidfd` tests:** Skip or quarantine tests that rely on non-ephemeral port behavior, raw TCP reset semantics, or `pidfd` syscalls, or route that specific test lane to a VM-based queue.
- **Timing-sensitive tests:** Add targeted retries (for example `cargo nextest run --retries 2`) for tests that are sensitive to gVisor scheduling or syscall latency.
- **`fakeroot` + `chown` (`EINVAL` vs `EPERM`):** For builds that run `fakeroot` (such as OpenWrt `apk` rootfs assembly), compile and load a small `LD_PRELOAD` shim that intercepts `chown`, `fchown`, `lchown`, and `fchownat` and translates `EINVAL` to `EPERM` so `fakeroot` treats the single-UID user-namespace error the same way it treats `EPERM` on a standard Linux host.

### 8. Use `builder-runner`, a remote BuildKit builder, or non-Bunny queues for Docker workloads

- For Docker image builds on container hosts that provide a full 65,536 subordinate UID/GID range, use the [`builder-runner`](runner-image.md#builder-runner) target, which runs rootless `buildkitd` and exposes `docker buildx` while keeping all job steps non-root.
- On runtimes with a single-ID user namespace (such as gVisor on Bunny Magic Containers, where `builder-runner`'s pre-flight check exits early), configure a remote BuildKit builder on the pool and use `docker buildx --driver remote` (see [remote BuildKit builder and supported matrix](remote-builder.md)); for images without `RUN` steps, build natively and push with `crane`.
- Send Docker Compose, Testcontainers, Windows, macOS, `arm64`, GPU, and > 8 vCPU / > 32 GiB workloads to existing non-Bunny Buildkite queues.
- For integration tests that only need a known service such as Postgres or Redis, either add a static sidecar container to the pool in MagicKites (**Create pool** or **Runner setup**) or launch the service binary directly inside the job step.

## Small and heavy pools

Run pools of different sizes side by side by creating **one MagicKites pool per runner size**, each on its own Buildkite queue:

- **Light pool (for example `ci-small`):** Use **Slim** (`1 core / 5 GB`) or **Standard** (`2 cores / 8 GB`) with a higher runner cap for docs, website builds, formatting, and lint steps. Light pools usually fit comfortably on **Slim**.
- **Heavy pool (for example `ci-heavy`):** Use **Large** (`4 cores / 16 GB`) or **XL** (`8 cores / 32 GB`) with a lower runner cap for Rust/C++ compile, test, and firmware lanes that approach ~7 GiB on disk and need extra RAM (remembering that `/tmp` counts against pod memory when you put build output there).

Each pool scales up and idles down independently. Buildkite only assigns a job to agents listening on the step's requested queue (`agents: queue:`), so a quick docs or lint step on `ci-small` never occupies a heavy runner on `ci-heavy`. Combine queue routing with `if_changed` (or a dynamic pipeline upload script) so docs-only or website-only changes skip heavy compile and test steps altogether:

```yaml
steps:
  - label: "Docs & website check"
    if_changed:
      - "docs/**"
      - "website/**"
      - "README.md"
    agents:
      queue: ci-small
    command: bun run docs:check

  - label: "Lint"
    agents:
      queue: ci-small
    command: bun run lint

  - label: "Rust workspace tests"
    if_changed:
      - "Cargo.toml"
      - "Cargo.lock"
      - "crates/**"
    agents:
      queue: ci-heavy
    command: |
      export CARGO_TARGET_DIR="/tmp/cargo-target"
      cargo nextest run
```

> **One queue per pool:** Create a separate Buildkite queue and MagicKites pool for each size tier. A Buildkite queue in Queue scaling mode (**Follow waiting jobs, down to zero**) cannot be shared between two unarchived MagicKites pools.

## Expected speed vs GitHub-hosted runners

Measurements from December 15, 2026 compare a **cold Bunny runner (no cache)** against GitHub-hosted runners:

| Workload                           | Cold Bunny runner (no cache) vs GitHub-hosted                                    | Notes                                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Rust CI lanes                      | Slightly slower than a warm GitHub cache; about the same after a dependency bump | When dependencies change and both environments rebuild cold, wall-clock times converge.   |
| Cold OpenWrt toolchain build       | **~1.6–1.8× faster**                                                             | Benefits from AMD Zen 3 class ~3.65 GHz cores and up to 8 vCPU per pod.                   |
| Staged OpenWrt build               | **About the same time**                                                          | Pre-baking host tools/archives narrows cold-start overhead further (~27 min → ~14 min).   |
| Small incremental OpenWrt rebuilds | **~2× slower**                                                                   | Feeds, source downloads, and notice generation dominate wall-clock time on a cold runner. |

## Related guides

- [Remote BuildKit builder setup and supported workload matrix](remote-builder.md)
- [Deploy a manual runner, custom runner images, sidecars, and storage guidance](quickstart.md)
- [Deploy the manager and configure pool CPU and memory limits](managed-deployment.md#runner-cpu-and-memory-limits)
- [Provider capability record and gVisor job limit enforcement](provider-capabilities.md#container-runtime-and-job-limit-enforcement)

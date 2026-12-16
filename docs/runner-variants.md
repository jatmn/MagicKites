# Toolchain runner image variants

MagicKites ships a multi-stage [`runner/Dockerfile`](../runner/Dockerfile) with
a shared `base` stage and prebuilt toolchain targets for common CI ecosystems.
All variants keep the same Buildkite agent entrypoint, hooks, post-job disk
cleanup, resource limit supervisor, telemetry reporter, and non-root
`buildkite-agent` user (`uid 10001`).

## Why packages stay baked in instead of `sudo apt-get`

Runner containers always execute job steps as the unprivileged
`buildkite-agent` user without `sudo` or root privileges. Baking OS packages
and pinned toolchains into the runner image:

- Preserves the non-root job security boundary without granting container-wide
  package management privileges to CI scripts.
- Keeps builds reproducible by pinning base image digests, release versions,
  and SHA256 checksums in [`runner/versions.env`](../runner/versions.env).
- Avoids re-downloading compilers and system libraries on every job and avoids
  spending Bunny's 10 GiB writable ephemeral disk cap on toolchain downloads.
  See [Bunny runner limits](runner-limits.md#2-bake-toolchains-and-static-inputs-into-the-runner-image).

## Central pinned versions manifest

Every base image digest, toolchain version, and download SHA256 checksum is
recorded once in [`runner/versions.env`](../runner/versions.env). The `base`
stage installs that file read-only at `/etc/buildkite-agent/versions.env`, and
every variant stage, [`runner/smoke-variants.sh`](../runner/smoke-variants.sh),
and [`tests/runner-variants.test.ts`](../tests/runner-variants.test.ts) reads
from it so versions can be bumped together in a single place.

## Shared `base` stage (default `runner` target)

Every variant inherits `base`, which extends
`ghcr.io/buildkite/agent:4.13.0-ubuntu-24.04` (pinned by digest) with:

- **Buildkite agent:** `4.13.0`
- **Ubuntu 24.04 packages:** `git`, `curl`, `ca-certificates`, `python3`, `jq`,
  `zip`, `unzip`, `xz-utils`, `zstd`, `libatomic1`
- **Pinned binaries:** `crane` `0.22.1`

Building without `--target` produces the lean `runner` stage directly from
`base` and skips all toolchain stages.

## Available toolchain variants

| Target                                                                        | Purpose                                                                        | Key pinned versions & packages                                                                                                                                                                               |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bun-runner`                                                                  | Bun TypeScript / JavaScript builds                                             | Bun `1.4.4`                                                                                                                                                                                                  |
| `rust-runner`                                                                 | Rust builds, lints, and musl cross-targets                                     | `rustup` `1.29.3`, Rust `1.100.1` (`clippy`, `rustfmt`), `x86_64-unknown-linux-musl`, `aarch64-unknown-linux-musl`, `sccache` `0.21.0`, `build-essential`, `gcc`, `clang`, `lld`, `pkg-config`, `libssl-dev` |
| `node-runner`                                                                 | Multi-LTS Node, pnpm, and Bun builds                                           | Node `22.24.0`, `24.24.0` (default), `26.15.0`, `corepack` `0.37.0`, `pnpm` `12.29.0`, Bun `1.4.4`, `python3`                                                                                                |
| `lua-runner`                                                                  | Lua 5.2 and repository lint jobs                                               | `lua5.2`, `lua-check` (`luacheck`), `StyLua` `2.5.2`, `actionlint` `1.7.12`, `ruff` `0.17.3`                                                                                                                 |
| `cpp-runner`                                                                  | Native C/C++ and Go builds                                                     | `build-essential`, `cmake`, `ninja-build`, `gcc`, `clang`, `file`, `binutils`, `libssl-dev`, `libzmq3-dev`, `conan` `2.35.0`, Go `1.25.14`, `shellcheck`, `pipx`                                             |
| `cpp-openwrt-runner`                                                          | Optional OpenWrt build add-on over `cpp-runner`                                | All `cpp-runner` tools plus `gawk`, `gettext`, `libncurses-dev`, `python3-setuptools`, `wget`, `zlib1g-dev`                                                                                                  |
| `builder-runner`                                                              | In-pod Docker image builds via rootless BuildKit                               | BuildKit `0.35.2` (`buildkitd`, `buildctl`, `buildkit-runc`), `rootlesskit` `3.4.0`, Docker CLI `29.10.2`, `docker-buildx` `0.39.1`, `uidmap`, `fuse-overlayfs`                                              |
| `github-actions-runner`                                                       | Ephemeral self-hosted GitHub Actions JIT runner (`RUNNER_MODE=github-actions`) | `actions/runner` `2.339.0`, `libicu74`, `libkrb5-3`, `libssl3t64`, `libstdc++6`, `zlib1g`                                                                                                                    |
| [`pullfrog-runner`](github-actions-mode.md#pullfrog-on-a-managed-github-pool) | Pullfrog workflows on direct GitHub runners                                    | All `github-actions-runner` tools plus Node `24.24.0` with npm and npx, GitHub CLI `2.107.0`                                                                                                                 |

### `bun-runner`

Adds the pinned Bun `1.4.4` binary copied from the digest-pinned
`oven/bun:1.4.4-slim` image.

### `rust-runner`

Installs `rustup` `1.29.3` as `buildkite-agent` into
`RUSTUP_HOME=/home/buildkite-agent/.rustup` and
`CARGO_HOME=/home/buildkite-agent/.cargo` with default toolchain `1.100.1`,
`clippy`, `rustfmt`, and both `x86_64-unknown-linux-musl` and
`aarch64-unknown-linux-musl` targets, alongside `sccache` `0.21.0`,
`build-essential`, `gcc`, `clang`, `lld`, `pkg-config`, and `libssl-dev`.

Because `RUSTUP_HOME` and `CARGO_HOME` are owned and writable by
`buildkite-agent`, repositories with a `rust-toolchain.toml` work seamlessly
without root access, while post-job cleanup still clears
`$HOME/.cargo/registry` and `$HOME/.cargo/git` after each job.

### `node-runner`

Installs three pinned Node.js LTS lines under `/opt/node/22` (`22.24.0`),
`/opt/node/24` (`24.24.0`), and `/opt/node/26` (`26.15.0`), with Node 24 as the
default on `PATH` (`/opt/node/default/bin`), plus `corepack` `0.37.0`, `pnpm`
`12.29.0`, Bun `1.4.4`, and `python3`.

Jobs can invoke `node22`, `node24`, or `node26` directly, or prepend a specific
line's `bin/` directory to switch `node`, `npm`, and `npx` together:

```sh
export PATH="/opt/node/22/bin:$PATH"
node --version   # v22.24.0
```

```sh
export PATH="/opt/node/26/bin:$PATH"
node --version   # v26.15.0
```

### `lua-runner`

Installs `lua5.2` and native `lua-check` (`luacheck`) from Ubuntu 24.04
alongside SHA256-verified releases of `StyLua` `2.5.2`, `actionlint` `1.7.12`,
and `ruff` `0.17.3`.

### `cpp-runner`

Installs `build-essential`, `cmake`, `ninja-build`, `gcc`, `clang`, `file`,
`binutils`, `libssl-dev`, `libzmq3-dev`, `shellcheck`, `pipx`, `conan` `2.35.0`
(installed into `/opt/pipx` with `/usr/local/bin/conan`), and Go `1.25.14`
under `/usr/local/go/bin`.

### `builder-runner`

Builds on `base` to provide in-pod Docker image builds using rootless BuildKit
and the Docker Buildx `remote` driver without running a privileged Docker
daemon (`dockerd`). Every tool is pinned and SHA256-verified in
[`runner/versions.env`](../runner/versions.env):

- **BuildKit:** `0.35.2` (`buildkitd`, `buildctl`, `buildkit-runc`)
- **RootlessKit:** `3.4.0` (`rootlesskit`)
- **Docker CLI:** `29.10.2` (static `docker` client only; no `dockerd`)
- **Docker Buildx plugin:** `0.39.1` (`/usr/local/lib/docker/cli-plugins/docker-buildx`)
- **Ubuntu 24.04 packages:** `uidmap` (`newuidmap`, `newgidmap`) and `fuse-overlayfs`

#### Root-to-non-root entrypoint and subordinate ID pre-flight check

Unlike the other variants (which start directly as `USER buildkite-agent`),
`builder-runner` uses [`runner/builder-entrypoint.sh`](../runner/builder-entrypoint.sh)
(`/usr/local/bin/bunny-builder-entrypoint`) as `USER root` **solely** to perform
bootstrap setup before dropping privileges to `buildkite-agent` (`uid 10001`):

1. **Subordinate ID setup:** Idempotently configures `/etc/subuid` and
   `/etc/subgid` with a full 65,536-ID subordinate range
   (`buildkite-agent:100000:65536`) and creates `0700` `buildkite-agent`-owned
   directories for the BuildKit socket (`/run/buildkit`), state
   (`/home/buildkite-agent/.local/share/buildkit`), and `DOCKER_CONFIG`
   (`/home/buildkite-agent/.docker`).
2. **Pre-flight subordinate ID verification:** Before starting `buildkitd`,
   probes `rootlesskit --subid-source=static` as `buildkite-agent` to verify
   that `/proc/self/uid_map` and `/proc/self/gid_map` map at least 65,536 IDs.
   On runtimes that only allow a single-ID user namespace (where `chown` to
   non-root IDs returns `EINVAL`) or block `newuidmap`, the entrypoint exits
   non-zero **without starting `buildkitd`** and prints an actionable error
   pointing to the remote BuildKit builder fallback (`docs/remote-builder.md`,
   [Issue #199](https://github.com/jatmn/MagicKites/issues/199)).
3. **Rootless `buildkitd` + `docker buildx` wiring:** Starts rootless
   `buildkitd` as `buildkite-agent` via `rootlesskit --subid-source=static` on
   `unix:///run/buildkit/buildkitd.sock`, waits until `buildctl debug workers`
   succeeds, exports `BUILDKIT_HOST`, `DOCKER_CONFIG`, and `BUILDX_BUILDER`,
   and registers a default `magickites-local` Buildx builder using
   `--driver remote` pointed at the local Unix socket so `docker buildx build`,
   registry/local cache flags (`--cache-from`/`--cache-to`), `--mount=type=secret`,
   and `--mount=type=cache` work out of the box. By default,
   `bunny-builder-entrypoint` passes `--oci-worker-no-process-sandbox` to
   `buildkitd` so nested `buildkit-runc` steps run inside standard containers
   without remounting `/proc` or requiring `--privileged` /
   `systempaths=unconfined`; this shares `buildkitd`'s PID namespace with `RUN`
   steps (trusted CI builds). On hosts that permit mounting a fresh `/proc`
   inside the container, set `BK_BUILDER_PROCESS_SANDBOX=1` to enable the
   per-step PID process sandbox.
4. **Privilege drop for all job steps:** Drops privileges via
   `setpriv --reuid=10001 --regid=10001 --clear-groups --no-new-privs` before
   running `/usr/local/bin/bunny-buildkite-entrypoint` so every Buildkite job
   step executes as non-root `buildkite-agent`, while forwarding `SIGTERM` and
   `SIGINT` and tearing down `buildkitd` cleanly on exit.

#### Pool CPU and memory limits on `buildkitd`

When `BK_BUNNY_JOB_CPU_MILLIS` (or `BK_BUNNY_JOB_CPU_CORES`) or
`BK_BUNNY_JOB_MEMORY_MIB` is configured, `bunny-builder-entrypoint` applies the
same limit envelope from [`runner/limit-job.py`](../runner/limit-job.py) to
`buildkitd` and its child processes, sets `--oci-max-parallelism` to match the
configured CPU cores, sets `GOMEMLIMIT` to 90% of `BK_BUNNY_JOB_MEMORY_MIB`,
and forwards `BK_BUNNY_JOB_CPU_MILLIS` to `bunny-buildkite-entrypoint`.

### Optional OpenWrt add-on layer

For OpenWrt SDK or firmware builds, either build the included
`cpp-openwrt-runner` target directly:

```sh
docker buildx build --platform linux/amd64 --target cpp-openwrt-runner \
  --build-arg RUNNER_RELEASE=0.1.0-openwrt.1 \
  --tag registry.example.org/ci/runner-openwrt:0.1.0-openwrt.1 \
  --load -f runner/Dockerfile .
```

Or layer the extra OpenWrt host packages on top of a published `cpp-runner`
digest in your own `Dockerfile`, always returning to
`USER buildkite-agent:buildkite-agent`:

```dockerfile
FROM registry.example.org/ci/runner-cpp@sha256:<digest>
USER root
RUN set -eu; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        gawk \
        gettext \
        libncurses-dev \
        python3-setuptools \
        wget \
        zlib1g-dev; \
    rm -rf /var/lib/apt/lists/*
USER buildkite-agent:buildkite-agent
```

### `github-actions-runner`

Installs the SHA256-verified Linux x64 `actions/runner` `2.339.0` archive into
`/opt/actions-runner` alongside Ubuntu 24.04 `.NET` runtime dependencies
(`libicu74`, `libkrb5-3`, `libssl3t64`, `libstdc++6`, `zlib1g`) and sets
`RUNNER_MODE=github-actions` by default while staying on the non-root
`buildkite-agent` user (`uid 10001`). See the
[GitHub Actions runner mode guide](github-actions-mode.md) for JIT registration,
credential files, signal deregistration, and post-job cleanup details.

For managed GitHub or shared pools, see
[Direct GitHub Actions routing](github-actions-routing.md).

## Building and smoke-testing variants

Build any variant for Linux AMD64 from the repository root:

```sh
docker buildx build --platform linux/amd64 --target rust-runner \
  --build-arg RUNNER_RELEASE=0.1.0-rust.1 \
  --tag registry.example.org/ci/runner-rust:0.1.0-rust.1 \
  --load -f runner/Dockerfile .
```

The legacy context form (`--build-context project=. ./runner`) also continues
to work for every target.

Run the local smoke check across all seven default variants (`bun-runner`,
`rust-runner`, `node-runner`, `lua-runner`, `cpp-runner`,
`github-actions-runner`, `pullfrog-runner`), pass specific targets, or run the dedicated
`builder-runner` verification script (which builds `builder-runner` and
verifies building the vendored fixtures under `tests/fixtures/builder/`,
`apps/manager/Dockerfile`, and `runner/Dockerfile` through `docker buildx` with
no push):

```sh
bash scripts/verify.sh runner-variants
bash runner/smoke-variants.sh rust-runner node-runner
bash scripts/verify.sh builder
```

On a standard Linux CI host with Docker, running nested `rootlesskit` inside
`builder-runner` requires `--security-opt seccomp=unconfined`,
`--security-opt apparmor=unconfined`, and `--cap-add=SYS_ADMIN` (without
`--privileged`), which [`runner/smoke-builder.sh`](../runner/smoke-builder.sh)
sets automatically. On Ubuntu 24.04 hosts where
`kernel.apparmor_restrict_unprivileged_userns=1` is enabled by default,
unprivileged user namespaces are blocked even under `apparmor=unconfined`; set
`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` (as
[`.github/workflows/verify.yml`](../.github/workflows/verify.yml) does on its
ephemeral `ubuntu-24.04` runner) or load an AppArmor profile that grants
`userns`.

The smoke script verifies `runner/Dockerfile` digests against
`runner/versions.env`, builds each Linux AMD64 target, verifies the Buildkite
agent entrypoint and non-root `buildkite-agent` user, asserts every pinned tool
version, prints each built image size, and removes temporary images on exit.

# Shared runner image

MagicKites ships one shared runner image built from
[`runner/Dockerfile`](../runner/Dockerfile). Every pool runs it, and any
repository can run on a shared pool without choosing an image. Pools have no
toolchain variant to pick.

The image bakes in only what a job cannot install itself: compilers, system
libraries, Python and Lua, which need root. Rust, Node.js, pnpm, Bun and Go
install on first use, at the version the project asks for. This keeps the image
small to pull, but each toolchain a job installs uses that runner's 10 GiB disk
(see [Image size](#image-size)).

The image keeps the Buildkite agent entrypoint, hooks, post-job disk cleanup,
resource limit supervisor, telemetry reporter, and the non-root
`buildkite-agent` user (`uid 10001`). Job steps never run as root and the image
has no `sudo`.

## Build targets

| Target                  | Purpose                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- |
| `runner` (default)      | The shared image. Building without `--target` produces it.                                                  |
| `github-actions-runner` | The shared image plus the GitHub Actions runner program (`RUNNER_MODE=github-actions`). Pullfrog runs here. |

## Toolset

Pinned versions and SHA256 checksums live in
[`runner/versions.env`](../runner/versions.env). Ubuntu packages come from
Ubuntu 24.04 and pick up security updates when the image is rebuilt.

### Baked into the image

- Ubuntu 24.04 with Buildkite agent `4.13.0`
  (`ghcr.io/buildkite/agent:4.13.0-ubuntu-24.04`, pinned by digest)
- Docker CLI with the Buildx and Compose plugins, from the Buildkite agent
  image (client only; see [Use your own container image](#use-your-own-container-image))
- `git`, `curl`, `ca-certificates`, `jq`, `zip`, `unzip`, `xz-utils`, `zstd`,
  `file`, `binutils`, `libatomic1`
- C and C++: `build-essential` (`gcc`, `g++`, `make`), `clang`, `lld`,
  `pkg-config`, `cmake`, `ninja-build`, `libssl-dev`, `libzmq3-dev`, and
  `conan` `2.35.0`
- Python: `python3`, `python3-venv`, `pipx`, `ruff` `0.17.3`
- Lua: `lua5.2` with `liblua5.2-dev`, `luarocks`, `lua-check` (`luacheck`),
  StyLua `2.5.2`
- GitHub CLI (`gh`) `2.107.0`, `crane` `0.22.1`, `sccache` `0.21.0`,
  `actionlint` `1.7.12`, `shellcheck`
- Installers: `rustup` `1.29.3` and `mise` `2026.12.10`

### Installed on first use

| Tool                                       | Default version | Job checkout override file                               |
| ------------------------------------------ | --------------- | -------------------------------------------------------- |
| Rust (`rustc`, `cargo`)                    | `1.100.1`       | `rust-toolchain.toml`                                    |
| Node.js (`node`, `npm`, `npx`, `corepack`) | `24.24.0`       | `.nvmrc`, `.node-version`, `mise.toml`, `.tool-versions` |
| pnpm                                       | `12.29.0`       | `mise.toml`, `.tool-versions`                            |
| Bun                                        | `1.5.0`         | `.bun-version`, `mise.toml`, `.tool-versions`            |
| Go (`go`, `gofmt`)                         | `1.25.14`       | `.go-version`, `mise.toml`, `.tool-versions`             |

The table lists optional version files in each job’s checkout. The image defaults
come from [runner/versions.env](../runner/versions.env). This repository also
pins Bun in the `packageManager` field of its package manifests.

The first call to one of these commands downloads it, which takes a few seconds,
and later jobs on the same runner reuse it until the runner is replaced.
Downloads land on the runner's writable disk, so a job pays only for the
toolchains it uses. This repository pins their default versions, not their
checksums. `rustup` checks Rust downloads against the release manifest, and
mise applies whatever checksum checks its backend for each tool supports.
`runner/versions.env` pins checksums only for the mise release itself and for
what the image bakes in.

- **Rust:** `rustup` defaults to the pinned release with the minimal profile.
  List `clippy`, `rustfmt` or extra targets in `rust-toolchain.toml`
  (`components = ["clippy", "rustfmt"]`, `targets = [...]`), or run
  `rustup component add clippy rustfmt`.
- **Node.js, pnpm, Bun and Go:** [`mise`](https://mise.jdx.dev) installs them.
  `/usr/local/bin/mise` is a small bootstrap that fetches the pinned,
  checksum-verified mise release on first use. A `mise.toml` or
  `.tool-versions` in the checkout can pin these and any other tool mise
  supports; run `mise install` in a step to install them all up front.
- **GitHub Actions:** `RUNNER_TOOL_CACHE` and `AGENT_TOOLSDIRECTORY` point to the
  writable `/opt/hostedtoolcache`, so `setup-*` actions such as
  `actions/setup-node` and `actions/setup-go` work as on GitHub-hosted runners.

## Use your own container image

When the shared image is not enough, bring your own image instead of asking for
a new runner image. Bunny runners have no local Docker daemon, so pick the path
that fits the job:

- **Service containers.** For a database or cache such as Postgres or Redis,
  add a sidecar container to the pool under **Runner setup → Advanced** or
  **Pools → New pool → Advanced**. Jobs reach it on `localhost`. See
  [multi-container sidecars](quickstart.md#multi-container-sidecars-postgres-on-localhost-and-storage-guidance).
- **Run steps in your image.** Set the pool's remote builder `DOCKER_HOST` to a
  Docker daemon you run (see [remote BuildKit builder](remote-builder.md)). The
  Docker CLI in the shared image then runs containers there, including through
  the Buildkite Docker and Docker Compose plugins. Bind mounts resolve on the
  daemon's host, not on the runner, so a mounted checkout is not visible to the
  container. Send files in a build context or with `docker cp`.
- **Build images.** Configure a [remote BuildKit builder](remote-builder.md)
  under **Runner setup → Advanced**. Use the shared image's `docker buildx`
  client with the `remote` driver in your job.
- **A derived runner image.** Build `FROM` a published release of the shared
  image, add what your jobs always need, return to
  `USER buildkite-agent:buildkite-agent`, and pin the pool to your image's
  digest. See [Bunny runner limits](runner-limits.md#2-bake-toolchains-and-static-inputs-into-the-runner-image).
- **A Docker host queue.** Route Docker-in-Docker, Testcontainers, and similar
  jobs to a non-Bunny Buildkite queue with a local Docker daemon.

```dockerfile
FROM registry.example.org/ci/runner@sha256:<digest>
USER root
RUN set -eu; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends gawk gettext libncurses-dev wget; \
    rm -rf /var/lib/apt/lists/*
USER buildkite-agent:buildkite-agent
```

## Image size

The shared image is about 1.6 GiB uncompressed (`github-actions-runner` about
2.0 GiB). Every new runner pulls it. Pull time on Bunny is unmeasured.

Read-only image layers don't count toward Bunny's 10 GiB disk. Everything a job
writes does, including an image file it changes, which is copied at full size
([Bunny's storage docs](https://bunny.net/docs/magic-containers/ephemeral-storage#what-doesnt-count)). Toolchains installed on first use are writes: roughly 0.6 GiB for Rust,
0.2 GiB for Node.js, 0.2 GiB for Go and 0.1 GiB for Bun, plus 0.2 GiB for mise
itself. They stay installed for later jobs on the same runner, and the
`environment` hook counts them, along with `/opt/hostedtoolcache`, when it
refuses a job at 90% disk use. Bake a toolchain into a derived image when most
jobs need it and the disk it takes matters.

## Why packages stay baked in instead of `sudo apt-get`

Runner containers always execute job steps as the unprivileged
`buildkite-agent` user without `sudo` or root privileges. Baking OS packages
and pinned toolchains into the runner image:

- Preserves the non-root job security boundary without granting container-wide
  package management privileges to CI scripts.
- Keeps the image reproducible by pinning base image digests, release versions,
  and SHA256 checksums for everything baked in, in
  [`runner/versions.env`](../runner/versions.env).
- Avoids re-downloading compilers and system libraries, which a non-root job
  could not install anyway.
  See [Bunny runner limits](runner-limits.md#2-bake-toolchains-and-static-inputs-into-the-runner-image).

## Central pinned versions manifest

Every base image digest, toolchain version, and download SHA256 checksum is
recorded once in [`runner/versions.env`](../runner/versions.env). The shared
image installs that file read-only at `/etc/buildkite-agent/versions.env`, and
every target, [`runner/smoke-image.sh`](../runner/smoke-image.sh), and
[`tests/runner-image.test.ts`](../tests/runner-image.test.ts) read from it so
versions can be bumped together in a single place.

## `github-actions-runner`

Installs the SHA256-verified Linux x64 `actions/runner` `2.339.0` archive into
`/opt/actions-runner` alongside Ubuntu 24.04 `.NET` runtime dependencies
(`libicu74`, `libkrb5-3`, `libssl3t64`, `libstdc++6`, `zlib1g`) and sets
`RUNNER_MODE=github-actions` by default while staying on the non-root
`buildkite-agent` user (`uid 10001`). See the
[GitHub Actions runner mode guide](github-actions-mode.md) for JIT registration,
credential files, signal deregistration, and post-job cleanup details.

Pullfrog workflows use this target: the shared image has the GitHub CLI and
installs Node 24 on first use. For managed GitHub or shared pools, see
[Direct GitHub Actions routing](github-actions-routing.md).

## Building and smoke-testing

Build the shared image for Linux AMD64 from the repository root:

```sh
docker buildx build --platform linux/amd64 \
  --build-arg RUNNER_RELEASE=0.1.0 \
  --tag registry.example.org/ci/runner:0.1.0 \
  --load -f runner/Dockerfile .
```

Add `--target github-actions-runner` for GitHub Actions mode. Both targets
also support the legacy context form (`--build-context project=. ./runner`).

The smoke check builds the shared image and `github-actions-runner`, checks
that no language runtime is baked in, prints the version of every tool (which
installs the on-demand ones), checks each pinned default and that project
version files override it, checks that the tool cache and Rust homes are
writable by the non-root user, builds a tiny project with each toolchain, and
prints each image's uncompressed size. It needs network access for the
on-demand installs.

```sh
bash scripts/verify.sh runner-image
bash runner/smoke-image.sh runner
```

The smoke script verifies `runner/Dockerfile` digests against
`runner/versions.env`, builds each Linux AMD64 target, verifies the Buildkite
agent entrypoint and non-root `buildkite-agent` user, asserts every pinned tool
version, prints each built image size, and removes temporary images on exit.

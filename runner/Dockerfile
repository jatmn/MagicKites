# Fallback stage so both build invocations work:
#   docker buildx build --platform linux/amd64 --target <variant> -f runner/Dockerfile .
#   docker buildx build --platform linux/amd64 --target <variant> --build-context project=. ./runner
# Passing --build-context project=. overrides this empty stage with the repository root.
FROM scratch AS project

# Base image digest is mirrored in runner/versions.env (checked by smoke and unit tests).
FROM ghcr.io/buildkite/agent:4.13.0-ubuntu-24.04@sha256:d444fff8f3ed02a6db9ee27051e89994e7b978bc9eeecc94a7fec3403f173553 AS base

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Shared baseline utilities baked into every runner variant so jobs never need sudo apt-get.
# Ubuntu security updates supersede exact apt versions; base image digest is pinned in runner/versions.env.
# hadolint ignore=DL3008
RUN set -eu; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        git \
        curl \
        ca-certificates \
        python3 \
        jq \
        zip \
        unzip \
        xz-utils \
        zstd \
        libatomic1; \
    rm -rf /var/lib/apt/lists/*

# The upstream image declares /buildkite as a volume. Keep the runner's state
# and configuration outside it so a runtime mount cannot hide their ownership.
# Install all static runner files, pinned versions.env, crane, and LICENSE.md in a single layer.
RUN --mount=type=bind,source=.,target=/tmp/build-ctx \
    --mount=type=bind,from=project,target=/tmp/project-ctx \
    set -eu; \
    if [ -f /tmp/build-ctx/buildkite-agent.cfg ]; then \
        RUNNER_CTX=/tmp/build-ctx; \
        LICENSE_FILE=/tmp/project-ctx/LICENSE.md; \
    else \
        RUNNER_CTX=/tmp/build-ctx/runner; \
        LICENSE_FILE=/tmp/build-ctx/LICENSE.md; \
    fi; \
    groupadd --gid 10001 buildkite-agent; \
    useradd --uid 10001 --gid buildkite-agent --create-home --shell /bin/bash buildkite-agent; \
    install -d -m 0750 -o buildkite-agent -g buildkite-agent \
        /var/lib/buildkite-agent/builds /var/lib/buildkite-agent/plugins /var/lib/buildkite-agent/tmp \
        /var/lib/buildkite-agent/telemetry; \
    install -d -m 0755 /etc/buildkite-agent /etc/buildkite-agent/hooks /etc/ssh/ssh_config.d /usr/share/doc/magickites; \
    install -m 0444 "$RUNNER_CTX/buildkite-agent.cfg" /etc/buildkite-agent/buildkite-agent.cfg; \
    install -m 0444 "$RUNNER_CTX/versions.env" /etc/buildkite-agent/versions.env; \
    install -m 0444 "$RUNNER_CTX/github_known_hosts" /etc/ssh/magickites_github_known_hosts; \
    install -m 0444 "$RUNNER_CTX/github_ssh_config" /etc/ssh/ssh_config.d/50-magickites-github.conf; \
    install -m 0555 "$RUNNER_CTX/supervisor.py" /usr/local/bin/bunny-runner-supervisor; \
    install -m 0555 "$RUNNER_CTX/entrypoint.sh" /usr/local/bin/bunny-buildkite-entrypoint; \
    install -m 0555 "$RUNNER_CTX/github-actions-entrypoint.sh" /usr/local/bin/bunny-github-actions-entrypoint; \
    install -m 0555 "$RUNNER_CTX/bootstrap.sh" /usr/local/bin/bunny-buildkite-bootstrap; \
    install -m 0555 "$RUNNER_CTX/supervise-bootstrap.py" /usr/local/bin/bunny-supervise-bootstrap; \
    install -m 0555 "$RUNNER_CTX/limit-job.py" /usr/local/bin/bunny-limit-job; \
    install -m 0555 "$RUNNER_CTX/telemetry.sh" /usr/local/bin/bunny-telemetry-reporter; \
    install -m 0555 "$RUNNER_CTX/telemetry-mark.sh" /usr/local/bin/bunny-telemetry-mark; \
    install -m 0555 "$RUNNER_CTX/cleanup-job.sh" /usr/local/bin/bunny-cleanup-job; \
    install -m 0555 "$RUNNER_CTX"/hooks/* /etc/buildkite-agent/hooks/; \
    install -m 0444 "$LICENSE_FILE" /usr/share/doc/magickites/LICENSE.md; \
    . /etc/buildkite-agent/versions.env; \
    tmp="$(mktemp -d)"; \
    trap 'rm -rf "$tmp"' EXIT; \
    curl -fsSL "https://github.com/google/go-containerregistry/releases/download/v${CRANE_VERSION}/go-containerregistry_Linux_x86_64.tar.gz" -o "$tmp/crane.tar.gz"; \
    printf '%s  %s\n' "${CRANE_SHA256}" "$tmp/crane.tar.gz" | sha256sum -c -; \
    tar -xzf "$tmp/crane.tar.gz" -C "$tmp" crane; \
    install -m 0555 "$tmp/crane" /usr/local/bin/crane; \
    test "$(crane version)" = "${CRANE_VERSION}"

ARG RUNNER_RELEASE=dev
LABEL org.opencontainers.image.version="${RUNNER_RELEASE}"
RUN case "$RUNNER_RELEASE" in \
        ''|*[!a-zA-Z0-9._+-]*) printf '%s\n' 'Invalid RUNNER_RELEASE build argument' >&2; exit 1 ;; \
    esac \
    && printf '%s\n' "$RUNNER_RELEASE" > /etc/buildkite-agent/runner-release \
    && chmod 0444 /etc/buildkite-agent/runner-release

ENV HOME=/home/buildkite-agent \
    TMPDIR=/var/lib/buildkite-agent/tmp \
    BUILDKITE_AGENT_CONFIG=/etc/buildkite-agent/buildkite-agent.cfg \
    BUILDKITE_CLEAN_CHECKOUT=true

WORKDIR /home/buildkite-agent
USER buildkite-agent:buildkite-agent
ENTRYPOINT ["/usr/local/bin/bunny-buildkite-entrypoint"]
CMD ["start"]

# BuildKit skips these toolchain stages for the default runner target.

# Bun toolchain digest is mirrored in runner/versions.env.
FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS bun-toolchain

FROM base AS bun-runner
COPY --from=bun-toolchain /usr/local/bin/bun /usr/local/bin/bun
RUN . /etc/buildkite-agent/versions.env && test "$(bun --version)" = "${BUN_VERSION}"

FROM base AS rust-runner
USER root
# Ubuntu security updates supersede exact apt versions; Rust/sccache versions are pinned in runner/versions.env.
# hadolint ignore=DL3008
RUN set -eu; \
    . /etc/buildkite-agent/versions.env; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        build-essential \
        gcc \
        clang \
        lld \
        pkg-config \
        libssl-dev; \
    rm -rf /var/lib/apt/lists/*; \
    tmp="$(mktemp -d)"; \
    trap 'rm -rf "$tmp"' EXIT; \
    curl -fsSL "https://github.com/mozilla/sccache/releases/download/v${SCCACHE_VERSION}/sccache-v${SCCACHE_VERSION}-x86_64-unknown-linux-musl.tar.gz" -o "$tmp/sccache.tar.gz"; \
    printf '%s  %s\n' "${SCCACHE_SHA256}" "$tmp/sccache.tar.gz" | sha256sum -c -; \
    tar -xzf "$tmp/sccache.tar.gz" -C "$tmp"; \
    install -m 0555 "$tmp/sccache-v${SCCACHE_VERSION}-x86_64-unknown-linux-musl/sccache" /usr/local/bin/sccache
ENV RUSTUP_HOME=/home/buildkite-agent/.rustup \
    CARGO_HOME=/home/buildkite-agent/.cargo \
    PATH="/home/buildkite-agent/.cargo/bin:${PATH}"
USER buildkite-agent:buildkite-agent
RUN set -eu; \
    . /etc/buildkite-agent/versions.env; \
    tmp="$(mktemp -d)"; \
    trap 'rm -rf "$tmp"' EXIT; \
    curl -fsSL "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/x86_64-unknown-linux-gnu/rustup-init" -o "$tmp/rustup-init"; \
    printf '%s  %s\n' "${RUSTUP_INIT_SHA256}" "$tmp/rustup-init" | sha256sum -c -; \
    chmod 0755 "$tmp/rustup-init"; \
    "$tmp/rustup-init" -y --no-modify-path --profile minimal \
        --default-toolchain "${RUST_TOOLCHAIN_VERSION}" \
        -c clippy -c rustfmt \
        -t x86_64-unknown-linux-musl -t aarch64-unknown-linux-musl; \
    rm -rf "${RUSTUP_HOME}/downloads" "${RUSTUP_HOME}/tmp"; \
    rustc --version | grep -Fq "rustc ${RUST_TOOLCHAIN_VERSION} "; \
    cargo clippy --version; \
    rustfmt --version; \
    sccache --version | grep -Fq "sccache ${SCCACHE_VERSION}"

FROM base AS node-runner
COPY --from=bun-toolchain /usr/local/bin/bun /usr/local/bin/bun
USER root
RUN set -eu; \
    . /etc/buildkite-agent/versions.env; \
    tmp="$(mktemp -d)"; \
    trap 'rm -rf "$tmp"' EXIT; \
    install_node() { \
        major="$1"; version="$2"; sha="$3"; \
        tarball="$tmp/node-v${version}.tar.xz"; \
        curl -fsSL "https://nodejs.org/dist/v${version}/node-v${version}-linux-x64.tar.xz" -o "$tarball"; \
        printf '%s  %s\n' "$sha" "$tarball" | sha256sum -c -; \
        mkdir -p "/opt/node/${major}"; \
        tar -xJf "$tarball" -C "/opt/node/${major}" --strip-components=1; \
        rm -f "$tarball" "/opt/node/${major}/bin/corepack"; \
        ln -sfn "/opt/node/${major}/bin/node" "/usr/local/bin/node${major}"; \
    }; \
    install_node 22 "${NODE22_VERSION}" "${NODE22_SHA256}"; \
    install_node 24 "${NODE24_VERSION}" "${NODE24_SHA256}"; \
    install_node 26 "${NODE26_VERSION}" "${NODE26_SHA256}"; \
    ln -sfn "/opt/node/${NODE_DEFAULT_MAJOR}" /opt/node/default; \
    curl -fsSL "https://registry.npmjs.org/corepack/-/corepack-${COREPACK_VERSION}.tgz" -o "$tmp/corepack.tgz"; \
    printf '%s  %s\n' "${COREPACK_SHA256}" "$tmp/corepack.tgz" | sha256sum -c -; \
    mkdir -p /opt/corepack; \
    tar -xzf "$tmp/corepack.tgz" -C /opt/corepack --strip-components=1; \
    chmod 0755 /opt/corepack/dist/corepack.js; \
    ln -sfn /opt/corepack/dist/corepack.js /usr/local/bin/corepack; \
    curl -fsSL "https://github.com/pnpm/pnpm/releases/download/v${PNPM_VERSION}/pnpm-linux-x64.tar.gz" -o "$tmp/pnpm.tar.gz"; \
    printf '%s  %s\n' "${PNPM_SHA256}" "$tmp/pnpm.tar.gz" | sha256sum -c -; \
    tar -xzf "$tmp/pnpm.tar.gz" -C "$tmp"; \
    install -m 0555 "$tmp/pnpm" /usr/local/bin/pnpm
ENV PATH="/opt/node/default/bin:${PATH}"
USER buildkite-agent:buildkite-agent
RUN set -eu; \
    . /etc/buildkite-agent/versions.env; \
    case "${NODE_DEFAULT_MAJOR}" in \
        22) default_node_version="${NODE22_VERSION}" ;; \
        24) default_node_version="${NODE24_VERSION}" ;; \
        26) default_node_version="${NODE26_VERSION}" ;; \
        *) printf 'Unsupported NODE_DEFAULT_MAJOR: %s\n' "${NODE_DEFAULT_MAJOR}" >&2; exit 1 ;; \
    esac; \
    test "$(node22 --version)" = "v${NODE22_VERSION}"; \
    test "$(node24 --version)" = "v${NODE24_VERSION}"; \
    test "$(node26 --version)" = "v${NODE26_VERSION}"; \
    test "$(node --version)" = "v${default_node_version}"; \
    test "$(corepack --version)" = "${COREPACK_VERSION}"; \
    test "$(pnpm --version)" = "${PNPM_VERSION}"; \
    test "$(bun --version)" = "${BUN_VERSION}"; \
    python3 --version

FROM base AS lua-runner
USER root
# Ubuntu security updates supersede exact apt versions; StyLua/actionlint/ruff versions are pinned in runner/versions.env.
# hadolint ignore=DL3008
RUN set -eu; \
    . /etc/buildkite-agent/versions.env; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        lua5.2 \
        lua-check; \
    rm -rf /var/lib/apt/lists/*; \
    tmp="$(mktemp -d)"; \
    trap 'rm -rf "$tmp"' EXIT; \
    curl -fsSL "https://github.com/JohnnyMorganz/StyLua/releases/download/v${STYLUA_VERSION}/stylua-linux-x86_64.zip" -o "$tmp/stylua.zip"; \
    printf '%s  %s\n' "${STYLUA_SHA256}" "$tmp/stylua.zip" | sha256sum -c -; \
    unzip -q "$tmp/stylua.zip" -d "$tmp/stylua"; \
    install -m 0555 "$tmp/stylua/stylua" /usr/local/bin/stylua; \
    curl -fsSL "https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/actionlint_${ACTIONLINT_VERSION}_linux_amd64.tar.gz" -o "$tmp/actionlint.tar.gz"; \
    printf '%s  %s\n' "${ACTIONLINT_SHA256}" "$tmp/actionlint.tar.gz" | sha256sum -c -; \
    tar -xzf "$tmp/actionlint.tar.gz" -C "$tmp"; \
    install -m 0555 "$tmp/actionlint" /usr/local/bin/actionlint; \
    curl -fsSL "https://github.com/astral-sh/ruff/releases/download/${RUFF_VERSION}/ruff-x86_64-unknown-linux-gnu.tar.gz" -o "$tmp/ruff.tar.gz"; \
    printf '%s  %s\n' "${RUFF_SHA256}" "$tmp/ruff.tar.gz" | sha256sum -c -; \
    tar -xzf "$tmp/ruff.tar.gz" -C "$tmp"; \
    install -m 0555 "$tmp/ruff-x86_64-unknown-linux-gnu/ruff" /usr/local/bin/ruff
USER buildkite-agent:buildkite-agent
RUN set -eu; \
    . /etc/buildkite-agent/versions.env; \
    lua5.2 -v; \
    luacheck --version; \
    stylua --version | grep -Fq "stylua ${STYLUA_VERSION}"; \
    actionlint -version | grep -Fq "${ACTIONLINT_VERSION}"; \
    ruff --version | grep -Fq "ruff ${RUFF_VERSION}"

FROM base AS cpp-runner
USER root
# Ubuntu security updates supersede exact apt versions; Go/Conan versions are pinned in runner/versions.env.
# hadolint ignore=DL3008
RUN set -eu; \
    . /etc/buildkite-agent/versions.env; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        build-essential \
        cmake \
        ninja-build \
        gcc \
        clang \
        file \
        binutils \
        libssl-dev \
        libzmq3-dev \
        shellcheck \
        pipx \
        python3-venv; \
    rm -rf /var/lib/apt/lists/*; \
    PIPX_HOME=/opt/pipx PIPX_BIN_DIR=/usr/local/bin pipx install "conan==${CONAN_VERSION}"; \
    chmod -R a+rX /opt/pipx; \
    rm -rf /root/.cache; \
    tmp="$(mktemp -d)"; \
    trap 'rm -rf "$tmp"' EXIT; \
    curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz" -o "$tmp/go.tar.gz"; \
    printf '%s  %s\n' "${GO_SHA256}" "$tmp/go.tar.gz" | sha256sum -c -; \
    tar -C /usr/local -xzf "$tmp/go.tar.gz"
ENV PATH="/usr/local/go/bin:${PATH}"
USER buildkite-agent:buildkite-agent
RUN set -eu; \
    . /etc/buildkite-agent/versions.env; \
    gcc --version; \
    clang --version; \
    cmake --version; \
    ninja --version; \
    file --version; \
    ld --version; \
    shellcheck --version; \
    pipx --version; \
    conan --version | grep -Fq "Conan version ${CONAN_VERSION}"; \
    go version | grep -Fq "go${GO_VERSION} "

# Optional OpenWrt add-on layer extending cpp-runner.
FROM cpp-runner AS cpp-openwrt-runner
USER root
# Ubuntu security updates supersede exact apt versions; base image digest is pinned in runner/versions.env.
# hadolint ignore=DL3008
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

# In-pod Docker image builder variant (rootless BuildKit + Docker Buildx remote driver).
# Starts as root solely to configure /etc/subuid and /etc/subgid and verify subordinate
# IDs in bunny-builder-entrypoint, then immediately drops to buildkite-agent (uid 10001)
# for both rootless buildkitd and all Buildkite agent / job processes.
FROM base AS builder-runner
USER root
# Ubuntu security updates supersede exact apt versions; BuildKit/rootlesskit/Docker versions are pinned in runner/versions.env.
# hadolint ignore=DL3008
RUN --mount=type=bind,source=.,target=/tmp/build-ctx \
    set -eu; \
    if [ -f /tmp/build-ctx/builder-entrypoint.sh ]; then \
        RUNNER_CTX=/tmp/build-ctx; \
    else \
        RUNNER_CTX=/tmp/build-ctx/runner; \
    fi; \
    . /etc/buildkite-agent/versions.env; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        uidmap \
        fuse-overlayfs; \
    rm -rf /var/lib/apt/lists/*; \
    install -m 0555 "$RUNNER_CTX/builder-entrypoint.sh" /usr/local/bin/bunny-builder-entrypoint; \
    install -d -m 0755 /usr/local/lib/docker/cli-plugins; \
    install -d -m 0700 -o buildkite-agent -g buildkite-agent \
        /run/buildkit /home/buildkite-agent/.docker /home/buildkite-agent/.local/share/buildkit; \
    tmp="$(mktemp -d)"; \
    trap 'rm -rf "$tmp"' EXIT; \
    curl -fsSL "https://github.com/moby/buildkit/releases/download/v${BUILDKIT_VERSION}/buildkit-v${BUILDKIT_VERSION}.linux-amd64.tar.gz" -o "$tmp/buildkit.tar.gz"; \
    printf '%s  %s\n' "${BUILDKIT_SHA256}" "$tmp/buildkit.tar.gz" | sha256sum -c -; \
    tar -xzf "$tmp/buildkit.tar.gz" -C "$tmp" bin/buildkitd bin/buildctl bin/buildkit-runc; \
    install -m 0555 "$tmp/bin/buildkitd" /usr/local/bin/buildkitd; \
    install -m 0555 "$tmp/bin/buildctl" /usr/local/bin/buildctl; \
    install -m 0555 "$tmp/bin/buildkit-runc" /usr/local/bin/buildkit-runc; \
    curl -fsSL "https://github.com/rootless-containers/rootlesskit/releases/download/v${ROOTLESSKIT_VERSION}/rootlesskit-x86_64.tar.gz" -o "$tmp/rootlesskit.tar.gz"; \
    printf '%s  %s\n' "${ROOTLESSKIT_SHA256}" "$tmp/rootlesskit.tar.gz" | sha256sum -c -; \
    tar -xzf "$tmp/rootlesskit.tar.gz" -C "$tmp" rootlesskit; \
    install -m 0555 "$tmp/rootlesskit" /usr/local/bin/rootlesskit; \
    curl -fsSL "https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER_CLI_VERSION}.tgz" -o "$tmp/docker.tgz"; \
    printf '%s  %s\n' "${DOCKER_CLI_SHA256}" "$tmp/docker.tgz" | sha256sum -c -; \
    tar -xzf "$tmp/docker.tgz" -C "$tmp" docker/docker; \
    install -m 0555 "$tmp/docker/docker" /usr/local/bin/docker; \
    curl -fsSL "https://github.com/docker/buildx/releases/download/v${DOCKER_BUILDX_VERSION}/buildx-v${DOCKER_BUILDX_VERSION}.linux-amd64" -o "$tmp/docker-buildx"; \
    printf '%s  %s\n' "${DOCKER_BUILDX_SHA256}" "$tmp/docker-buildx" | sha256sum -c -; \
    install -m 0555 "$tmp/docker-buildx" /usr/local/lib/docker/cli-plugins/docker-buildx
ENV DOCKER_CONFIG=/home/buildkite-agent/.docker
VOLUME /home/buildkite-agent/.local/share/buildkit
USER buildkite-agent:buildkite-agent
RUN set -eu; \
    . /etc/buildkite-agent/versions.env; \
    buildkitd --version | grep -Fq "v${BUILDKIT_VERSION}"; \
    buildctl --version | grep -Fq "v${BUILDKIT_VERSION}"; \
    command -v buildkit-runc > /dev/null; \
    rootlesskit --version | grep -Fq "rootlesskit version ${ROOTLESSKIT_VERSION}"; \
    docker --version | grep -Fq "${DOCKER_CLI_VERSION}"; \
    docker buildx version | grep -Fq "v${DOCKER_BUILDX_VERSION}"; \
    command -v newuidmap newgidmap fuse-overlayfs setpriv > /dev/null; \
    bash -n /usr/local/bin/bunny-builder-entrypoint
# Entrypoint starts as root solely to configure /etc/subuid and immediately drops to buildkite-agent (uid 10001).
# hadolint ignore=DL3002
USER root
ENTRYPOINT ["/usr/local/bin/bunny-builder-entrypoint"]
CMD ["start"]

FROM base AS github-actions-runner
USER root
# Ubuntu security updates supersede exact apt versions; GitHub Actions runner version is pinned in runner/versions.env.
# hadolint ignore=DL3008
RUN set -eu; \
    . /etc/buildkite-agent/versions.env; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        libicu74 \
        libkrb5-3 \
        libssl3t64 \
        libstdc++6 \
        zlib1g; \
    rm -rf /var/lib/apt/lists/*; \
    tmp="$(mktemp -d)"; \
    trap 'rm -rf "$tmp"' EXIT; \
    curl -fsSL "https://github.com/actions/runner/releases/download/v${GITHUB_ACTIONS_RUNNER_VERSION}/actions-runner-linux-x64-${GITHUB_ACTIONS_RUNNER_VERSION}.tar.gz" -o "$tmp/actions-runner.tar.gz"; \
    printf '%s  %s\n' "${GITHUB_ACTIONS_RUNNER_SHA256}" "$tmp/actions-runner.tar.gz" | sha256sum -c -; \
    install -d -m 0755 /opt/actions-runner; \
    tar --no-same-owner -xzf "$tmp/actions-runner.tar.gz" -C /opt/actions-runner; \
    chmod -R a+rX /opt/actions-runner; \
    install -m 0755 -o buildkite-agent -g buildkite-agent \
        /opt/actions-runner/run-helper.sh.template /opt/actions-runner/run-helper.sh; \
    install -d -m 0750 -o buildkite-agent -g buildkite-agent \
        /opt/actions-runner/_diag \
        /opt/actions-runner/_work
ENV RUNNER_MODE=github-actions \
    GITHUB_ACTIONS_RUNNER_DIR=/opt/actions-runner \
    GITHUB_ACTIONS_WORK_DIR=/var/lib/buildkite-agent/builds
USER buildkite-agent:buildkite-agent
RUN set -eu; \
    . /etc/buildkite-agent/versions.env; \
    test "$("${GITHUB_ACTIONS_RUNNER_DIR}/bin/Runner.Listener" --version)" = "${GITHUB_ACTIONS_RUNNER_VERSION}"

FROM github-actions-runner AS pullfrog-runner
# Pullfrog bootstraps its CLI with npx. Copy the full pinned Node 24 tree.
COPY --from=node-runner /opt/node/24 /opt/node/24
ENV PATH="/opt/node/24/bin:$PATH"
USER root
RUN set -eu; \
    . /etc/buildkite-agent/versions.env; \
    tmp="$(mktemp -d)"; \
    trap 'rm -rf "$tmp"' EXIT; \
    archive="gh_${GH_VERSION}_linux_amd64"; \
    curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/$archive.tar.gz" -o "$tmp/gh.tar.gz"; \
    printf '%s  %s\n' "$GH_SHA256" "$tmp/gh.tar.gz" | sha256sum -c -; \
    tar -xzf "$tmp/gh.tar.gz" -C "$tmp" "$archive/bin/gh" "$archive/LICENSE"; \
    install -m 0555 "$tmp/$archive/bin/gh" /usr/local/bin/gh; \
    install -m 0444 "$tmp/$archive/LICENSE" /usr/share/doc/magickites/gh-LICENSE
USER buildkite-agent:buildkite-agent

FROM base AS runner

#!/usr/bin/env bash
set -euo pipefail

repo_root=$(git rev-parse --show-toplevel)
cd -- "$repo_root"

# shellcheck source=runner/versions.env
. runner/versions.env

# Ensure Dockerfile FROM digests stay synchronized with runner/versions.env.
if ! grep -Fq "FROM ${BUILDKITE_AGENT_IMAGE} AS base" runner/Dockerfile; then
    printf 'runner/Dockerfile base image does not match BUILDKITE_AGENT_IMAGE in runner/versions.env\n' >&2
    exit 1
fi

# The shared image and the GitHub Actions mode image built on it.
default_targets=(runner github-actions-runner)
if (( $# > 0 )); then
    targets=("$@")
else
    targets=("${default_targets[@]}")
fi

for target in "${targets[@]}"; do
    case "$target" in
        runner|github-actions-runner) ;;
        *)
            printf 'Unknown runner image target: %s\n' "$target" >&2
            printf 'Usage: %s [runner|github-actions-runner]...\n' "$0" >&2
            exit 2
            ;;
    esac
done

scratch=$(mktemp -d)
run_id=${scratch##*/}
label="org.buildkite-magic-containers.smoke-image=$run_id"
declare -a built_images=()
declare -a size_rows=()

cleanup() {
    local img owned failed=0
    local -a containers=()
    mapfile -t containers < <(docker ps -aq --filter "label=$label" 2>/dev/null || true)
    for cid in "${containers[@]}"; do
        if [[ -n "$cid" ]]; then
            docker container rm --force --volumes "$cid" > /dev/null 2>&1 || failed=1
        fi
    done
    for img in "${built_images[@]}"; do
        owned=$(docker image inspect --format '{{index .Config.Labels "org.buildkite-magic-containers.smoke-image"}}' "$img" 2>/dev/null) || owned=
        if [[ "$owned" == "$run_id" ]]; then
            docker image rm --force "$img" > /dev/null 2>&1 || failed=1
        fi
    done
    rm -rf -- "$scratch" || failed=1
    if (( failed )); then
        printf 'Warning: cleanup encountered an error for run %s\n' "$run_id" >&2
    fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

format_size() {
    local bytes=$1
    awk -v b="$bytes" 'BEGIN {
        mib = b / (1024 * 1024);
        if (mib >= 1024) {
            printf "%.2f GiB (%.1f MiB, %d bytes)", mib / 1024, mib, b;
        } else {
            printf "%.1f MiB (%d bytes)", mib, b;
        }
    }'
}

local_builder_args=()
if [[ -n "${VERIFY_BUILDX_CACHE_DIR:-}" ]] && docker buildx inspect default > /dev/null 2>&1; then
    local_builder_args=(--builder default)
fi

for target in "${targets[@]}"; do
    image="bk-bunny-${target}:smoke-${run_id}"
    if docker image inspect "$image" > /dev/null 2>&1; then
        printf 'Smoke image tag already exists (%s).\n' "$image" >&2
        exit 1
    fi
    built_images+=("$image")

    printf '\n=== Building image target: %s ===\n' "$target"
    docker buildx build "${local_builder_args[@]}" \
        --platform linux/amd64 \
        --target "$target" \
        --load \
        --label "$label" \
        --tag "$image" \
        -f runner/Dockerfile .

    test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" = linux/amd64

    size_bytes=$(docker image inspect --format '{{.Size}}' "$image")
    size_human=$(format_size "$size_bytes")
    size_rows+=("| \`${target}\` | ${size_human} |")
    printf 'Built %s — uncompressed size: %s\n' "$target" "$size_human"

    run=(docker run --rm --platform linux/amd64 --pull never --network none --label "$label")

    # 1. Verify entrypoint works and fails secret-safely without credentials.
    if [[ "$target" == github-actions-runner ]]; then
        gh_ver=$("${run[@]}" "$image" --version)
        printf 'entrypoint --version (github-actions): %s\n' "$gh_ver"
        [[ "$gh_ver" == "${GITHUB_ACTIONS_RUNNER_VERSION}" ]]

        start_status=0
        start_out=$("${run[@]}" "$image" start 2>&1) || start_status=$?
        if [[ "$start_status" != 64 || "$start_out" != *'missing required environment variables: GITHUB_ACTIONS_TOKEN GITHUB_ACTIONS_SCOPE'* ]]; then
            printf 'Target %s: expected exit 64 missing-config from github-actions entrypoint, got exit %s: %s\n' "$target" "$start_status" "$start_out" >&2
            exit 1
        fi

        # Exercise the pinned launcher's manual trap with a helper paused like a CPU-limited job.
        "${run[@]}" -i --entrypoint /bin/bash "$image" -eu <<'SMOKE'
cd "$(mktemp -d)"
cp /opt/actions-runner/run.sh .
cat >run-helper.sh.template <<'HELPER'
#!/bin/bash
(sleep 0.2; kill -CONT "$$") &
kill -STOP "$$"
touch resumed
HELPER
chmod +x run-helper.sh.template
RUNNER_MANUALLY_TRAP_SIG=1 timeout 10 ./run.sh
test -f resumed
SMOKE

        # Confirm Buildkite mode remains intact when explicitly selected.
        agent_ver=$("${run[@]}" --env RUNNER_MODE=buildkite "$image" --version)
        printf 'entrypoint --version (buildkite): %s\n' "$agent_ver"
        [[ "$agent_ver" == "buildkite-agent version ${BUILDKITE_AGENT_VERSION}"* ]]

        bk_status=0
        bk_out=$("${run[@]}" --env RUNNER_MODE=buildkite "$image" start 2>&1) || bk_status=$?
        if [[ "$bk_status" != 64 || "$bk_out" != *'missing required environment variables: BUILDKITE_AGENT_TOKEN BUILDKITE_AGENT_QUEUE'* ]]; then
            printf 'Target %s: expected exit 64 missing-config in buildkite mode, got exit %s: %s\n' "$target" "$bk_status" "$bk_out" >&2
            exit 1
        fi
    else
        agent_ver=$("${run[@]}" "$image" --version)
        printf 'entrypoint --version: %s\n' "$agent_ver"
        [[ "$agent_ver" == "buildkite-agent version ${BUILDKITE_AGENT_VERSION}"* ]]

        start_status=0
        start_out=$("${run[@]}" "$image" start 2>&1) || start_status=$?
        if [[ "$start_status" != 64 || "$start_out" != *'missing required environment variables: BUILDKITE_AGENT_TOKEN BUILDKITE_AGENT_QUEUE'* ]]; then
            printf 'Target %s: expected exit 64 missing-config from entrypoint, got exit %s: %s\n' "$target" "$start_status" "$start_out" >&2
            exit 1
        fi
    fi

    # 2. Verify the non-root user, that language runtimes are not baked in, that they
    # install on first use at the pinned defaults or the project's own versions, and
    # that jobs build with every toolchain. Runtime installs need the network.
    # shellcheck disable=SC2016
    docker run --rm --platform linux/amd64 --pull never --label "$label" \
        --env "TARGET=$target" --entrypoint /bin/bash "$image" -euo pipefail -c '
        trap '\''printf "Smoke check failed: %s\n" "$BASH_COMMAND" >&2'\'' ERR
        . /etc/buildkite-agent/versions.env

        first_line() {
            local out
            out=$("$@" 2>&1)
            printf "%s\n" "${out%%$'\''\n'\''*}"
        }

        uid=$(id -u)
        uname=$(id -un)
        printf "user: %s (uid=%s)\n" "$uname" "$uid"
        test "$uname" = buildkite-agent
        test "$uid" -ne 0
        test ! -w /etc/buildkite-agent/versions.env
        if command -v sudo; then exit 1; fi

        # Language runtimes stay out of the image; jobs install them on first use.
        test ! -e /opt/node
        test ! -e /usr/local/go
        test ! -d "$RUSTUP_HOME/toolchains" || test -z "$(ls -A "$RUSTUP_HOME/toolchains")"
        test ! -e "$MISE_DATA_DIR/bin"
        [[ "$(RUSTUP_AUTO_INSTALL=0 rustup --version 2> /dev/null)" == *"rustup ${RUSTUP_VERSION}"* ]]

        printf "\n--- Shared image toolchain versions (runtimes install on first use) ---\n"
        first_line git --version
        first_line gcc --version
        first_line g++ --version
        first_line clang --version
        first_line make --version
        first_line cmake --version
        printf "ninja %s\n" "$(ninja --version)"
        printf "node %s\n" "$(node --version)"
        printf "npm %s\n" "$(npm --version)"
        printf "pnpm %s\n" "$(pnpm --version)"
        printf "bun %s\n" "$(bun --version)"
        rustc --version
        cargo --version
        python3 --version
        first_line lua -v
        first_line luarocks --version
        go version
        first_line gh --version
        jq --version
        docker --version
        printf -- "---\n\n"

        # Other shared tools
        first_line curl --version
        first_line ld.lld --version
        printf "pkg-config %s\n" "$(pkg-config --version)"
        pkg-config --exists openssl
        dpkg -s build-essential libssl-dev libzmq3-dev libatomic1 ca-certificates > /dev/null
        zip_out=$(zip -v)
        printf "%s\n" "$zip_out" | grep -m1 "Info-ZIP" || true
        first_line unzip -v
        first_line xz --version
        first_line zstd --version
        first_line file --version
        first_line ld --version
        first_line luacheck --version
        first_line shellcheck --version
        printf "pipx %s\n" "$(pipx --version)"
        printf "corepack %s\n" "$(corepack --version)"
        first_line npx --version
        first_line mise --version

        # Pinned defaults when the project names no version.
        test "$(crane version)" = "$CRANE_VERSION"
        [[ "$(mise --version)" == "${MISE_VERSION} "* ]]
        test "$(node --version)" = "v${NODE_VERSION}"
        test "$(pnpm --version)" = "$PNPM_VERSION"
        test "$(bun --version)" = "$BUN_VERSION"
        [[ "$(go version)" == "go version go${GO_VERSION} "* ]]
        [[ "$(rustc --version)" == "rustc ${RUST_TOOLCHAIN_VERSION} "* ]]
        [[ "$(sccache --version)" == "sccache ${SCCACHE_VERSION}"* ]]
        [[ "$(first_line gh --version)" == "gh version $GH_VERSION "* ]]
        # The base image ships the Docker client with Buildx and Compose for jobs
        # that use a remote builder or their own container image.
        docker buildx version > /dev/null
        docker compose version > /dev/null
        [[ "$(stylua --version)" == "stylua ${STYLUA_VERSION}"* ]]
        [[ "$(first_line actionlint -version)" == "${ACTIONLINT_VERSION}"* ]]
        [[ "$(ruff --version)" == "ruff ${RUFF_VERSION}"* ]]
        [[ "$(conan --version)" == "Conan version ${CONAN_VERSION}"* ]]

        # A checkout'\''s own version files win over the defaults.
        project=/var/lib/buildkite-agent/builds/smoke-versions
        mkdir -p "$project"
        printf "22\n" > "$project/.nvmrc"
        [[ "$(cd "$project" && node --version)" == v22.* ]]
        printf "[toolchain]\nchannel = \"%s\"\ncomponents = [\"clippy\", \"rustfmt\"]\n" "$RUST_TOOLCHAIN_VERSION" > "$project/rust-toolchain.toml"
        (cd "$project" && first_line cargo clippy --version && rustfmt --version)
        printf "[tools]\ngo = \"1.24\"\n" > "$project/mise.toml"
        [[ "$(cd "$project" && go version)" == "go version go1.24."* ]]
        rm -rf -- "$project"

        # Writable homes for rustup, cargo and setup-* tool caches.
        test -w "$RUSTUP_HOME"
        test -w "$CARGO_HOME"
        test "${RUNNER_TOOL_CACHE-}" = /opt/hostedtoolcache
        test "${AGENT_TOOLSDIRECTORY-}" = "$RUNNER_TOOL_CACHE"
        # setup-* actions install into <tool cache>/<tool>/<version>/<arch>.
        mkdir -p "$RUNNER_TOOL_CACHE/node/24.0.0/x64"
        touch "$RUNNER_TOOL_CACHE/node/24.0.0/x64.complete"
        rm -rf -- "$RUNNER_TOOL_CACHE/node"

        # Build a tiny project with each toolchain, without fetching dependencies.
        work=$(mktemp -d)
        trap "rm -rf -- \"$work\"" EXIT

        mkdir -p "$work/rust/src"
        printf "[toolchain]\nchannel = \"%s\"\n" "$RUST_TOOLCHAIN_VERSION" > "$work/rust/rust-toolchain.toml"
        printf "[package]\nname = \"smoke\"\nversion = \"0.1.0\"\nedition = \"2021\"\n" > "$work/rust/Cargo.toml"
        printf "fn main() { println!(\"rust ok\"); }\n" > "$work/rust/src/main.rs"
        [[ "$(cd "$work/rust" && rustc --version)" == "rustc ${RUST_TOOLCHAIN_VERSION} "* ]]
        (cd "$work/rust" && cargo run --quiet --offline) | grep -Fxq "rust ok"

        mkdir -p "$work/cpp"
        printf "cmake_minimum_required(VERSION 3.20)\nproject(smoke CXX)\nadd_executable(smoke main.cpp)\n" > "$work/cpp/CMakeLists.txt"
        printf "#include <iostream>\nint main() { std::cout << \"cpp ok\" << std::endl; }\n" > "$work/cpp/main.cpp"
        cmake -S "$work/cpp" -B "$work/cpp/build" -G Ninja > /dev/null
        cmake --build "$work/cpp/build" > /dev/null
        "$work/cpp/build/smoke" | grep -Fxq "cpp ok"

        mkdir -p "$work/go"
        printf "module example.org/smoke\n\ngo 1.22\n" > "$work/go/go.mod"
        printf "package main\n\nimport \"fmt\"\n\nfunc main() { fmt.Println(\"go ok\") }\n" > "$work/go/main.go"
        (cd "$work/go" && GOPROXY=off go run .) | grep -Fxq "go ok"

        node -e "console.log(\"node ok\")" | grep -Fxq "node ok"
        printf "console.log(\"bun ok\");\n" > "$work/smoke.ts"
        bun "$work/smoke.ts" | grep -Fxq "bun ok"
        lua -e "print(\"lua ok\")" | grep -Fxq "lua ok"
        python3 -c "print(\"python ok\")" | grep -Fxq "python ok"

        if [[ "$TARGET" == github-actions-runner ]]; then
            test "${RUNNER_MODE-}" = github-actions
            test "${GITHUB_ACTIONS_RUNNER_DIR-}" = /opt/actions-runner
            test "${GITHUB_ACTIONS_WORK_DIR-}" = /var/lib/buildkite-agent/builds
            test -x /usr/local/bin/bunny-github-actions-entrypoint
            test ! -w /usr/local/bin/bunny-github-actions-entrypoint
            test -x /opt/actions-runner/run.sh
            test ! -w /opt/actions-runner/run.sh
            test -x /opt/actions-runner/run-helper.sh
            test -w /opt/actions-runner/run-helper.sh
            cp -f /opt/actions-runner/run-helper.sh.template /opt/actions-runner/run-helper.sh
            test -w /opt/actions-runner/_diag
            test -w /opt/actions-runner/_work
            mkdir -p /opt/actions-runner/_work/stale-checkout
            touch /opt/actions-runner/_diag/keep
            ln -s ../_diag /opt/actions-runner/_work/diagnostics
            BK_BUNNY_BUILDS_DIR=/opt/actions-runner/_work /usr/local/bin/bunny-cleanup-job --post-job
            test ! -e /opt/actions-runner/_work/stale-checkout
            test ! -L /opt/actions-runner/_work/diagnostics
            test -f /opt/actions-runner/_diag/keep
            test -w "$GITHUB_ACTIONS_WORK_DIR"
            dpkg -s libicu74 libkrb5-3 libssl3t64 libstdc++6 zlib1g > /dev/null
            gha_ver=$("${GITHUB_ACTIONS_RUNNER_DIR}/bin/Runner.Listener" --version)
            printf "actions/runner %s\n" "$gha_ver"
            test "$gha_ver" = "$GITHUB_ACTIONS_RUNNER_VERSION"
            # Pullfrog bootstraps its CLI with npx on Node 24 and uses gh, tar and gzip.
            test "$(node --version)" = "v$NODE_VERSION"
            first_line tar --version
            first_line gzip --version
        fi
    '

    # Free disk space promptly after verifying each image so CI runners never run low on disk.
    docker image rm --force "$image" > /dev/null
done

printf '\n### Runner Image Sizes (linux/amd64, uncompressed)\n\n'
printf '| Target | Image Size |\n'
printf '| --- | --- |\n'
for row in "${size_rows[@]}"; do
    printf '%s\n' "$row"
done

if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    {
        printf '### Runner Image Sizes (linux/amd64, uncompressed)\n\n'
        printf '| Target | Image Size |\n'
        printf '| --- | --- |\n'
        for row in "${size_rows[@]}"; do
            printf '%s\n' "$row"
        done
    } >> "$GITHUB_STEP_SUMMARY"
fi

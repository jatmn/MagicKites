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
if ! grep -Fq "FROM ${BUN_TOOLCHAIN_IMAGE} AS bun-toolchain" runner/Dockerfile; then
    printf 'runner/Dockerfile bun-toolchain image does not match BUN_TOOLCHAIN_IMAGE in runner/versions.env\n' >&2
    exit 1
fi

default_variants=(bun-runner rust-runner node-runner lua-runner cpp-runner github-actions-runner pullfrog-runner)
if (( $# > 0 )); then
    variants=("$@")
else
    variants=("${default_variants[@]}")
fi

for variant in "${variants[@]}"; do
    case "$variant" in
        runner|bun-runner|rust-runner|node-runner|lua-runner|cpp-runner|cpp-openwrt-runner|builder-runner|github-actions-runner|pullfrog-runner) ;;
        *)
            printf 'Unknown runner variant: %s\n' "$variant" >&2
            printf 'Usage: %s [runner|bun-runner|rust-runner|node-runner|lua-runner|cpp-runner|cpp-openwrt-runner|builder-runner|github-actions-runner|pullfrog-runner]...\n' "$0" >&2
            exit 2
            ;;
    esac
done

scratch=$(mktemp -d)
run_id=${scratch##*/}
label="org.buildkite-magic-containers.smoke-variants=$run_id"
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
        owned=$(docker image inspect --format '{{index .Config.Labels "org.buildkite-magic-containers.smoke-variants"}}' "$img" 2>/dev/null) || owned=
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

for variant in "${variants[@]}"; do
    if [[ "$variant" == builder-runner ]]; then
        bash runner/smoke-builder.sh
        continue
    fi
    image="bk-bunny-${variant}:smoke-${run_id}"
    if docker image inspect "$image" > /dev/null 2>&1; then
        printf 'Smoke image tag already exists (%s).\n' "$image" >&2
        exit 1
    fi
    built_images+=("$image")

    printf '\n=== Building variant: %s ===\n' "$variant"
    docker buildx build "${local_builder_args[@]}" \
        --platform linux/amd64 \
        --target "$variant" \
        --load \
        --label "$label" \
        --tag "$image" \
        -f runner/Dockerfile .

    test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" = linux/amd64

    size_bytes=$(docker image inspect --format '{{.Size}}' "$image")
    size_human=$(format_size "$size_bytes")
    size_rows+=("| \`${variant}\` | ${size_human} |")
    printf 'Built %s — size: %s\n' "$variant" "$size_human"

    run=(docker run --rm --platform linux/amd64 --pull never --network none --label "$label")

    # 1. Verify entrypoint works and fails secret-safely without credentials.
    if [[ "$variant" == github-actions-runner || "$variant" == pullfrog-runner ]]; then
        gh_ver=$("${run[@]}" "$image" --version)
        printf 'entrypoint --version (github-actions): %s\n' "$gh_ver"
        [[ "$gh_ver" == "${GITHUB_ACTIONS_RUNNER_VERSION}" ]]

        start_status=0
        start_out=$("${run[@]}" "$image" start 2>&1) || start_status=$?
        if [[ "$start_status" != 64 || "$start_out" != *'missing required environment variables: GITHUB_ACTIONS_TOKEN GITHUB_ACTIONS_SCOPE'* ]]; then
            printf 'Variant %s: expected exit 64 missing-config from github-actions entrypoint, got exit %s: %s\n' "$variant" "$start_status" "$start_out" >&2
            exit 1
        fi

        # Confirm Buildkite mode remains intact when explicitly selected.
        agent_ver=$("${run[@]}" --env RUNNER_MODE=buildkite "$image" --version)
        printf 'entrypoint --version (buildkite): %s\n' "$agent_ver"
        [[ "$agent_ver" == "buildkite-agent version ${BUILDKITE_AGENT_VERSION}"* ]]

        bk_status=0
        bk_out=$("${run[@]}" --env RUNNER_MODE=buildkite "$image" start 2>&1) || bk_status=$?
        if [[ "$bk_status" != 64 || "$bk_out" != *'missing required environment variables: BUILDKITE_AGENT_TOKEN BUILDKITE_AGENT_QUEUE'* ]]; then
            printf 'Variant %s: expected exit 64 missing-config in buildkite mode, got exit %s: %s\n' "$variant" "$bk_status" "$bk_out" >&2
            exit 1
        fi
    else
        agent_ver=$("${run[@]}" "$image" --version)
        printf 'entrypoint --version: %s\n' "$agent_ver"
        [[ "$agent_ver" == "buildkite-agent version ${BUILDKITE_AGENT_VERSION}"* ]]

        start_status=0
        start_out=$("${run[@]}" "$image" start 2>&1) || start_status=$?
        if [[ "$start_status" != 64 || "$start_out" != *'missing required environment variables: BUILDKITE_AGENT_TOKEN BUILDKITE_AGENT_QUEUE'* ]]; then
            printf 'Variant %s: expected exit 64 missing-config from entrypoint, got exit %s: %s\n' "$variant" "$start_status" "$start_out" >&2
            exit 1
        fi
    fi

    # 2. Verify non-root user, shared base utilities, and variant-specific pinned toolchains.
    # shellcheck disable=SC2016
    "${run[@]}" --env "VARIANT=$variant" --entrypoint /bin/bash "$image" -euo pipefail -c '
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

        # Base utilities
        first_line git --version
        first_line curl --version
        first_line python3 --version
        first_line jq --version
        zip_out=$(zip -v)
        printf "%s\n" "$zip_out" | grep -m1 "Info-ZIP" || true
        first_line unzip -v
        first_line xz --version
        first_line zstd --version
        dpkg -s libatomic1 ca-certificates > /dev/null
        crane_ver=$(crane version)
        printf "crane %s\n" "$crane_ver"
        test "$crane_ver" = "$CRANE_VERSION"

        case "$VARIANT" in
            runner)
                ;;
            bun-runner)
                bun_ver=$(bun --version)
                printf "bun %s\n" "$bun_ver"
                test "$bun_ver" = "$BUN_VERSION"
                ;;
            rust-runner)
                rustup_ver=$(rustup --version)
                rustc_ver=$(rustc --version)
                cargo_ver=$(cargo --version)
                clippy_ver=$(cargo clippy --version)
                rustfmt_ver=$(rustfmt --version)
                sccache_ver=$(sccache --version)
                printf "%s\n%s\n%s\n%s\n%s\n%s\n" "$rustup_ver" "$rustc_ver" "$cargo_ver" "$clippy_ver" "$rustfmt_ver" "$sccache_ver"
                first_line gcc --version
                first_line clang --version
                first_line ld.lld --version
                printf "pkg-config %s\n" "$(pkg-config --version)"
                pkg-config --exists openssl
                [[ "$rustup_ver" == *"rustup ${RUSTUP_VERSION}"* ]]
                [[ "$rustc_ver" == "rustc ${RUST_TOOLCHAIN_VERSION} "* ]]
                [[ "$sccache_ver" == "sccache ${SCCACHE_VERSION}"* ]]
                targets=$(rustup target list --installed)
                printf "rustup targets:\n%s\n" "$targets"
                grep -Fxq "x86_64-unknown-linux-musl" <<< "$targets"
                grep -Fxq "aarch64-unknown-linux-musl" <<< "$targets"
                test -w "$RUSTUP_HOME"
                test -w "$CARGO_HOME"
                tc_dir=$(mktemp -d)
                trap "rm -rf -- \"$tc_dir\"" EXIT
                printf "[toolchain]\nchannel = \"%s\"\n" "$RUST_TOOLCHAIN_VERSION" > "$tc_dir/rust-toolchain.toml"
                tc_rustc=$(cd "$tc_dir" && rustc --version)
                [[ "$tc_rustc" == "rustc ${RUST_TOOLCHAIN_VERSION} "* ]]
                ;;
            node-runner)
                n22=$(node22 --version)
                n24=$(node24 --version)
                n26=$(node26 --version)
                ndef=$(node --version)
                cp_ver=$(corepack --version)
                pnpm_ver=$(pnpm --version)
                bun_ver=$(bun --version)
                printf "node(default)=%s node22=%s node24=%s node26=%s corepack=%s pnpm=%s bun=%s\n" \
                    "$ndef" "$n22" "$n24" "$n26" "$cp_ver" "$pnpm_ver" "$bun_ver"
                eval "expected_default=v\${NODE${NODE_DEFAULT_MAJOR}_VERSION}"
                test "$n22" = "v${NODE22_VERSION}"
                test "$n24" = "v${NODE24_VERSION}"
                test "$n26" = "v${NODE26_VERSION}"
                test "$ndef" = "$expected_default"
                test "$(PATH="/opt/node/22/bin:$PATH" node --version)" = "v${NODE22_VERSION}"
                PATH="/opt/node/22/bin:$PATH" npm --version > /dev/null
                test "$(PATH="/opt/node/26/bin:$PATH" node --version)" = "v${NODE26_VERSION}"
                PATH="/opt/node/26/bin:$PATH" npm --version > /dev/null
                test "$cp_ver" = "$COREPACK_VERSION"
                test "$pnpm_ver" = "$PNPM_VERSION"
                test "$bun_ver" = "$BUN_VERSION"
                ;;
            lua-runner)
                first_line lua5.2 -v
                first_line luacheck --version
                stylua_ver=$(stylua --version)
                actionlint_ver=$(first_line actionlint -version)
                ruff_ver=$(ruff --version)
                printf "%s\nactionlint %s\n%s\n" "$stylua_ver" "$actionlint_ver" "$ruff_ver"
                [[ "$stylua_ver" == "stylua ${STYLUA_VERSION}"* ]]
                [[ "$actionlint_ver" == "${ACTIONLINT_VERSION}"* ]]
                [[ "$ruff_ver" == "ruff ${RUFF_VERSION}"* ]]
                ;;
            cpp-runner|cpp-openwrt-runner)
                first_line gcc --version
                first_line g++ --version
                first_line clang --version
                first_line cmake --version
                printf "ninja %s\n" "$(ninja --version)"
                first_line file --version
                first_line ld --version
                first_line shellcheck --version
                printf "pipx %s\n" "$(pipx --version)"
                dpkg -s build-essential libssl-dev libzmq3-dev > /dev/null
                conan_ver=$(conan --version)
                go_ver=$(go version)
                printf "%s\n%s\n" "$conan_ver" "$go_ver"
                [[ "$conan_ver" == "Conan version ${CONAN_VERSION}"* ]]
                [[ "$go_ver" == "go version go${GO_VERSION} "* ]]
                if [[ "$VARIANT" == cpp-openwrt-runner ]]; then
                    first_line gawk --version
                    first_line gettext --version
                    first_line wget --version
                    dpkg -s libncurses-dev python3-setuptools zlib1g-dev > /dev/null
                fi
                ;;
            github-actions-runner|pullfrog-runner)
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
                test -w "$GITHUB_ACTIONS_WORK_DIR"
                dpkg -s libicu74 libkrb5-3 libssl3t64 libstdc++6 zlib1g > /dev/null
                gha_ver=$("${GITHUB_ACTIONS_RUNNER_DIR}/bin/Runner.Listener" --version)
                printf "actions/runner %s\n" "$gha_ver"
                test "$gha_ver" = "$GITHUB_ACTIONS_RUNNER_VERSION"
                if [[ "$VARIANT" == pullfrog-runner ]]; then
                    test "$(node --version)" = "v$NODE24_VERSION"
                    first_line npx --version
                    gh_ver=$(first_line gh --version)
                    printf "%s\n" "$gh_ver"
                    [[ "$gh_ver" == "gh version $GH_VERSION "* ]]
                    first_line tar --version
                    first_line gzip --version
                    if command -v sudo; then exit 1; fi
                fi
                ;;
        esac
    '

    # Free disk space promptly after verifying each variant so CI runners never run low on disk.
    docker image rm --force "$image" > /dev/null
done

printf '\n### Runner Variant Image Sizes (linux/amd64)\n\n'
printf '| Variant | Image Size |\n'
printf '| --- | --- |\n'
for row in "${size_rows[@]}"; do
    printf '%s\n' "$row"
done

if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    {
        printf '### Runner Variant Image Sizes (linux/amd64)\n\n'
        printf '| Variant | Image Size |\n'
        printf '| --- | --- |\n'
        for row in "${size_rows[@]}"; do
            printf '%s\n' "$row"
        done
    } >> "$GITHUB_STEP_SUMMARY"
fi

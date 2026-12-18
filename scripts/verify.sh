#!/usr/bin/env bash
set -euo pipefail

cd -- "$(git rev-parse --show-toplevel)"

verify_lint() {
    bun install --frozen-lockfile --prefer-offline > /dev/null
    bun run lint
}

# Bun 1.4 prints a duration on each pass. Preserve its exit status via pipefail.
run_tests() {
    bun test "$@" 2>&1 | awk '
        { print }
        /^\(pass\) .*\[[0-9.]+m?s\]$/ {
            ms = substr($NF, 2) + 0
            if ($NF !~ /ms\]$/) ms *= 1000
            if (ms >= 2000 && ms > slowest) {
                slowest = ms
                slow = $0
            }
        }
        END {
            if (slow) {
                gsub(/%/, "%25", slow)
                gsub(/\r/, "%0D", slow)
                print "::warning title=Slow Bun test::" slow ". Compare this case with the base."
            }
        }'
}

verify_packages() {
    git ls-files -z -- package.json ':(glob)tools/**/package.json' \
        ':(glob)packages/**/package.json' ':(glob)apps/**/package.json' | {
        local manifest directory lockfile jobs idx running=0 failed=0
        local -a directories=() warm=() ordered=() tail_dirs=() pids=() logs=() names=()
        local -A is_warm=()
        while IFS= read -r -d '' manifest; do
            directory=$(dirname -- "$manifest")
            lockfile="$directory/bun.lock"
            if [[ ! -f "$lockfile" ]] || ! git --literal-pathspecs ls-files --error-unmatch -- "$lockfile" > /dev/null 2>&1; then
                printf 'Expected a tracked lockfile at %s\n' "$lockfile" >&2
                return 1
            fi
            directories+=("$directory")
        done

        if (( ${#directories[@]} == 0 )); then
            printf 'No tracked Bun packages to verify.\n'
            return
        fi

        # Populate the global Bun cache with distinct dependency sets first so parallel
        # offline-preferring installs never contend on cold cache downloads.
        for directory in "${directories[@]}"; do
            case "$directory" in
                .|apps/web|packages/control/store|apps/manager/auth)
                    warm+=("$directory")
                    is_warm["$directory"]=1
                    ;;
            esac
        done
        for directory in "${warm[@]}"; do
            (cd -- "$directory" && bun install --frozen-lockfile)
        done

        # Schedule the heaviest test suites first so the critical path finishes earlier.
        for directory in packages/control/engine apps/manager/server packages/control/loop . tools packages/control/store; do
            for existing in "${directories[@]}"; do
                if [[ "$existing" == "$directory" ]]; then
                    ordered+=("$directory")
                    break
                fi
            done
        done
        for directory in "${directories[@]}"; do
            case "$directory" in
                packages/control/engine|apps/manager/server|packages/control/loop|.|tools|packages/control/store) ;;
                *) tail_dirs+=("$directory") ;;
            esac
        done
        if (( ${#tail_dirs[@]} > 0 )); then
            ordered+=("${tail_dirs[@]}")
        fi

        jobs=${VERIFY_JOBS:-$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}
        if ! [[ "$jobs" =~ ^[1-9][0-9]*$ ]]; then jobs=4; fi

        local log_dir
        log_dir=$(mktemp -d)
        trap 'rm -rf -- "$log_dir"' EXIT

        pids=()
        logs=()
        names=()
        running=0
        for idx in "${!ordered[@]}"; do
            directory=${ordered[$idx]}
            local log_file="$log_dir/check-$idx.log"
            if [[ -n "${is_warm[$directory]:-}" ]]; then
                (cd -- "$directory" && bun run check && run_tests) >"$log_file" 2>&1 &
            else
                (cd -- "$directory" && bun install --frozen-lockfile --prefer-offline > /dev/null && bun run check && run_tests) >"$log_file" 2>&1 &
            fi
            pids+=("$!")
            logs+=("$log_file")
            names+=("$directory")
            running=$((running + 1))
            if (( running >= jobs )); then
                wait -n || true
                running=$((running - 1))
            fi
        done
        for idx in "${!pids[@]}"; do
            local status=0
            wait "${pids[$idx]}" || status=$?
            printf 'Checking %s\n' "${names[$idx]}"
            cat -- "${logs[$idx]}"
            if (( status != 0 )); then failed=1; fi
        done
        if (( failed )); then return 1; fi
    }
    if [[ "${VERIFY_SKIP_LINT:-0}" != "1" ]]; then
        verify_lint
    fi
}

hash_file() {
    if command -v sha256sum > /dev/null 2>&1; then
        sha256sum -- "$1" | awk '{print $1}'
    else
        shasum -a 256 -- "$1" | awk '{print $1}'
    fi
}

cleanup_runner() {
    local owned failed=0
    owned=$(docker container inspect --format '{{index .Config.Labels "org.buildkite-magic-containers.verify"}}' "$container" 2>/dev/null) || owned=
    if [[ "$owned" == "$run_id" ]]; then
        docker container rm --force --volumes "$container" > /dev/null || failed=1
    fi
    owned=$(docker image inspect --format '{{index .Config.Labels "org.buildkite-magic-containers.verify"}}' "$image" 2>/dev/null) || owned=
    if [[ "$owned" == "$run_id" ]]; then
        docker image rm "$image" > /dev/null || failed=1
    fi
    rmdir -- "$scratch" || failed=1
    if (( failed )); then exit 1; fi
}

verify_runner() {
    if [[ ! -f runner/Dockerfile ]]; then
        printf 'No runner Dockerfile to verify.\n'
        return
    fi
    scratch=$(mktemp -d)
    run_id=${scratch##*/}
    image="bk-bunny:verify-$run_id"
    container="bk-bunny-verify-$run_id"
    label="org.buildkite-magic-containers.verify=$run_id"
    trap cleanup_runner EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    if docker image inspect "$image" > /dev/null 2>&1; then
        printf 'Verification image tag already exists (%s).\n' "$image" >&2
        exit 1
    fi
    local -a builder_args=()
    if [[ -n "${VERIFY_BUILDX_CACHE_DIR:-}" ]] && docker buildx inspect default > /dev/null 2>&1; then
        # Build directly in the host daemon so the runner image avoids tar-streaming through a docker-container builder.
        builder_args=(--builder default)
    fi
    docker buildx build "${builder_args[@]}" --platform linux/amd64 --load --label "$label" --tag "$image" --build-context project=. ./runner
    test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" = linux/amd64

    local -a run=(docker run --rm --platform linux/amd64 --pull never --network none --name "$container" --label "$label")
    local output status=0
    output=$("${run[@]}" "$image" --version)
    printf '%s\n' "$output"
    [[ "$output" == 'buildkite-agent version '* ]]

    output=$("${run[@]}" "$image" start 2>&1) || status=$?
    if [[ "$status" != 64 || "$output" != *'missing required environment variables: BUILDKITE_AGENT_TOKEN BUILDKITE_AGENT_QUEUE'* ]]; then
        printf 'Expected secret-safe missing configuration (exit 64), got exit %s.\n' "$status" >&2
        exit 1
    fi

    local expected_license_sha expected_versions_sha
    expected_license_sha=$(hash_file LICENSE.md)
    expected_versions_sha=$(hash_file runner/versions.env)
    # Variables in the command expand inside the container.
    # shellcheck disable=SC2016
    "${run[@]}" --env "EXPECTED_LICENSE_SHA=$expected_license_sha" --env "EXPECTED_VERSIONS_SHA=$expected_versions_sha" --entrypoint /bin/bash "$image" -eu -c '
        test "$(id -un)" = buildkite-agent
        test "$(id -u)" -ne 0
        for directory in "$HOME" "$TMPDIR" /var/lib/buildkite-agent/builds /var/lib/buildkite-agent/plugins; do
            probe=$(mktemp "$directory/.verify.XXXXXXXX")
            rm -- "$probe"
        done
        test ! -w "$BUILDKITE_AGENT_CONFIG"
        test ! -w /etc/buildkite-agent/versions.env
        test ! -w /etc/buildkite-agent/hooks
        test ! -w /usr/local/bin/bunny-buildkite-entrypoint
        # Runner helpers and telemetry hooks are installed read-only.
        for file in /usr/local/bin/bunny-github-actions-entrypoint \
            /usr/local/bin/bunny-supervise-bootstrap /usr/local/bin/bunny-limit-job \
            /usr/local/bin/bunny-telemetry-reporter /usr/local/bin/bunny-telemetry-mark \
            /usr/local/bin/bunny-cleanup-job \
            /etc/buildkite-agent/hooks/environment /etc/buildkite-agent/hooks/pre-exit; do
            test -x "$file"
            test ! -w "$file"
        done
        bash -n /usr/local/bin/bunny-github-actions-entrypoint
        sh -n /usr/local/bin/bunny-telemetry-reporter
        sh -n /usr/local/bin/bunny-cleanup-job
        for tool in git python3 curl jq zip unzip xz zstd crane nice du tr sed sort head tail; do command -v "$tool" > /dev/null; done
        dpkg -s libatomic1 ca-certificates > /dev/null
        . /etc/buildkite-agent/versions.env
        test "$(crane version)" = "$CRANE_VERSION"
        # With telemetry unset the reporter exits at once.
        env -u BK_BUNNY_TELEMETRY_URL /usr/local/bin/bunny-telemetry-reporter
        test "$(sha256sum /usr/share/doc/magickites/LICENSE.md | cut -d" " -f1)" = "$EXPECTED_LICENSE_SHA"
        test "$(sha256sum /etc/buildkite-agent/versions.env | cut -d" " -f1)" = "$EXPECTED_VERSIONS_SHA"
    '

    local cgroup_memory
    cgroup_memory=$(docker info --format '{{.CgroupVersion}} {{.MemoryLimit}}')
    if [[ $cgroup_memory == '2 true' ]]; then
        status=0
        "${run[@]}" --user 0 --memory=256m --memory-swap=256m --cgroupns=private \
            --cap-add=SYS_ADMIN --security-opt apparmor=unconfined \
            --env BUILDKITE_AGENT_TOKEN=fixture-token --env BUILDKITE_AGENT_QUEUE=fixture-queue \
            --env BK_BUNNY_JOB_MEMORY_MIB=64 \
            --mount "type=bind,source=$PWD/scripts/verify-runner-oom.sh,target=/usr/local/bin/buildkite-agent,readonly" \
            --entrypoint /usr/local/bin/buildkite-agent "$image" setup || status=$?
        [[ $status == 0 || $status == 77 ]]
    else
        printf '%s\n' 'Skipping delegated memory OOM smoke test (Docker cgroup v2 memory controller unavailable).'
    fi

    "${run[@]}" --memory=256m --memory-swap=256m \
        --env BUILDKITE_AGENT_TOKEN=fixture-token --env BUILDKITE_AGENT_QUEUE=fixture-queue \
        --env BK_BUNNY_JOB_CPU_MILLIS=1000 --env BK_BUNNY_JOB_MEMORY_MIB=64 \
        --env BK_BUNNY_TELEMETRY_CGROUP=/nonexistent \
        --mount "type=bind,source=$PWD/scripts/verify-runner-oom.sh,target=/usr/local/bin/buildkite-agent,readonly" \
        --entrypoint /usr/local/bin/buildkite-agent "$image" supervisor
}

verify_manager() {
    if [[ ! -f apps/manager/Dockerfile ]]; then
        printf 'No manager Dockerfile to verify.\n'
        return
    fi
    scratch=$(mktemp -d)
    run_id=${scratch##*/}
    image="bk-bunny-manager:verify-$run_id"
    container="bk-bunny-manager-verify-$run_id"
    label="org.buildkite-magic-containers.verify=$run_id"
    trap cleanup_runner EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    if docker image inspect "$image" > /dev/null 2>&1; then
        printf 'Verification image tag already exists (%s).\n' "$image" >&2
        exit 1
    fi
    local -a cache_args=()
    local cache_in="" cache_out=""
    if [[ -n "${VERIFY_BUILDX_CACHE_DIR:-}" ]]; then
        cache_in="${VERIFY_BUILDX_CACHE_DIR}-manager"
        if [[ -f "$cache_in/index.json" ]]; then
            cache_args+=(--cache-from "type=local,src=$cache_in")
        fi
        if [[ "${VERIFY_BUILDX_CACHE_WRITE:-true}" == true ]]; then
            cache_out="${VERIFY_BUILDX_CACHE_DIR}-manager-new"
            rm -rf -- "$cache_out"
            cache_args+=(--cache-to "type=local,dest=$cache_out,mode=max")
        fi
    fi
    docker buildx build --platform linux/amd64 --load "${cache_args[@]}" --label "$label" --tag "$image" --file apps/manager/Dockerfile .
    if [[ -n "$cache_out" && -d "$cache_out" ]]; then
        rm -rf -- "$cache_in"
        mv -- "$cache_out" "$cache_in"
    fi
    test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" = linux/amd64
    test "$(docker image inspect --format '{{.Config.User}}' "$image")" = 65532:65532

    local -a run=(docker run --rm --platform linux/amd64 --pull never --network none --name "$container" --label "$label")
    local output status=0
    # Loading the bundle resolves every import before the configuration check.
    output=$("${run[@]}" "$image" 2>&1) || status=$?
    if [[ "$status" != 64 || "$output" != *'missing required environment variables: PUBLIC_URL'* ]]; then
        printf 'Expected secret-safe missing configuration (exit 64), got exit %s.\n' "$status" >&2
        exit 1
    fi
    local expected_license_sha
    expected_license_sha=$(hash_file LICENSE.md)
    # Read UI and license files as the image's user in a single container invocation.
    output=$("${run[@]}" --env "EXPECTED_LICENSE_SHA=$expected_license_sha" --entrypoint bun "$image" -e '
        const fs = require("node:fs");
        const crypto = require("node:crypto");
        const htmlOk = fs.readFileSync("/app/web/index.html", "utf8").startsWith("<!doctype html>");
        const licenseSha = crypto.createHash("sha256").update(fs.readFileSync("/usr/share/doc/magickites/LICENSE.md")).digest("hex");
        console.log(htmlOk && licenseSha === process.env.EXPECTED_LICENSE_SHA);
    ')
    [[ "$output" == true ]]
}

cleanup_control_store() {
    local name owned failed=0
    for name in "${sqld_containers[@]:-}"; do
        [[ -n "$name" ]] || continue
        owned=$(docker container inspect --format '{{index .Config.Labels "org.buildkite-magic-containers.verify"}}' "$name" 2>/dev/null) || owned=
        if [[ "$owned" == "$run_id" ]]; then
            docker container rm --force --volumes "$name" > /dev/null || failed=1
        fi
    done
    if [[ -n "${scratch:-}" && -d "$scratch" ]]; then
        rmdir -- "$scratch" || failed=1
    fi
    if (( failed )); then exit 1; fi
}

start_sqld_reference() {
    local container_name=$1
    local image=$2
    local label=$3
    local addr i
    docker run --detach --rm --publish 127.0.0.1:0:8080 --name "$container_name" --label "$label" "$image" > /dev/null
    addr=$(docker port "$container_name" 8080/tcp | head -n1)
    if [[ -z "$addr" ]]; then
        printf 'Could not determine loopback address for %s.\n' "$container_name" >&2
        return 1
    fi
    for (( i = 0; i < 60; i++ )); do
        if curl --silent --fail "http://${addr}/health" > /dev/null 2>&1; then
            printf '%s\n' "$addr"
            return 0
        fi
        sleep 0.25
    done
    printf 'Timed out waiting for %s at http://%s/health.\n' "$container_name" "$addr" >&2
    docker logs "$container_name" >&2 || true
    return 1
}

verify_control_store() {
    # Matches the libSQL server (SQLite 3.45.1) engine used by Bunny Database.
    local sqld_image='ghcr.io/tursodatabase/libsql-server:v0.24.32@sha256:dedf5273da945d90f3b85fe367ed8f821349117ac2c488bf43c4a6bf9f2123e0'
    local expected_sqlite_version='3.45.1'
    scratch=$(mktemp -d)
    run_id=${scratch##*/}
    local label="org.buildkite-magic-containers.verify=$run_id"
    sqld_containers=("bk-bunny-sqld-fresh-$run_id" "bk-bunny-sqld-upgrade-$run_id")
    trap cleanup_control_store EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM

    local fresh_addr upgrade_addr
    fresh_addr=$(start_sqld_reference "${sqld_containers[0]}" "$sqld_image" "$label")
    upgrade_addr=$(start_sqld_reference "${sqld_containers[1]}" "$sqld_image" "$label")

    (
        cd -- packages/control/store
        bun install --frozen-lockfile --prefer-offline > /dev/null
        CONTROL_STORE_REFERENCE_URL="http://${fresh_addr}" \
        CONTROL_STORE_UPGRADE_REFERENCE_URL="http://${upgrade_addr}" \
        CONTROL_STORE_EXPECTED_SQLITE_VERSION="${expected_sqlite_version}" \
            run_tests bunny.integration.test.ts
    )
}

case "${1-}" in
    lint) verify_lint ;;
    packages) verify_packages ;;
    control-store) verify_control_store ;;
    runner) verify_runner ;;
    runner-image) shift; bash runner/smoke-image.sh "$@" ;;
    manager) verify_manager ;;
    *) printf 'Usage: %s {lint|packages|control-store|runner|runner-image|manager}\n' "$0" >&2; exit 2 ;;
esac

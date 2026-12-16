#!/usr/bin/env bash
set -euo pipefail

repo_root=$(git rev-parse --show-toplevel)
cd -- "$repo_root"

# shellcheck disable=SC1091
. runner/versions.env

if ! grep -Fq "FROM ${BUILDKITE_AGENT_IMAGE} AS base" runner/Dockerfile; then
    printf 'runner/Dockerfile base image does not match BUILDKITE_AGENT_IMAGE in runner/versions.env\n' >&2
    exit 1
fi

scratch=$(mktemp -d)
run_id=${scratch##*/}
label="org.buildkite-magic-containers.smoke-builder=$run_id"
image="bk-bunny-builder-runner:smoke-${run_id}"

cleanup() {
    local owned failed=0
    local -a containers=()
    mapfile -t containers < <(docker ps -aq --filter "label=$label" 2>/dev/null || true)
    for cid in "${containers[@]}"; do
        if [[ -n "$cid" ]]; then
            docker container rm --force --volumes "$cid" > /dev/null 2>&1 || failed=1
        fi
    done
    owned=$(docker image inspect --format '{{index .Config.Labels "org.buildkite-magic-containers.smoke-builder"}}' "$image" 2>/dev/null) || owned=
    if [[ "$owned" == "$run_id" ]]; then
        docker image rm --force "$image" > /dev/null 2>&1 || failed=1
    fi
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

if docker image inspect "$image" > /dev/null 2>&1; then
    printf 'Smoke image tag already exists (%s).\n' "$image" >&2
    exit 1
fi

printf '\n=== Building variant: builder-runner ===\n'
docker buildx build "${local_builder_args[@]}" \
    --platform linux/amd64 \
    --target builder-runner \
    --load \
    --label "$label" \
    --tag "$image" \
    -f runner/Dockerfile .

test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" = linux/amd64

size_bytes=$(docker image inspect --format '{{.Size}}' "$image")
size_human=$(format_size "$size_bytes")
printf 'Built builder-runner — size: %s\n' "$size_human"

# 1. Metadata fast path (--version) runs without starting buildkitd and drops to buildkite-agent.
printf '\n=== Check 1: metadata fast path (--version) ===\n'
agent_ver=$(docker run --rm --platform linux/amd64 --pull never --network none --label "$label" "$image" --version)
printf 'entrypoint --version: %s\n' "$agent_ver"
[[ "$agent_ver" == "buildkite-agent version ${BUILDKITE_AGENT_VERSION}"* ]]

# 2. Negative pre-flight check: without subordinate ID mapping (no-new-privileges blocks newuidmap),
#    builder-entrypoint.sh must fail clearly and point to remote BuildKit fallback WITHOUT starting buildkitd.
printf '\n=== Check 2: pre-flight subordinate ID failure path ===\n'
preflight_status=0
preflight_out=$(docker run --rm --platform linux/amd64 --pull never --network none --label "$label" \
    --security-opt no-new-privileges:true \
    --env BK_BUILDER_AGENT_ENTRYPOINT=/bin/true \
    "$image" 2>&1) || preflight_status=$?
printf '%s\n' "$preflight_out"
if (( preflight_status == 0 )); then
    printf 'Expected non-zero exit when subordinate ID mapping is unavailable.\n' >&2
    exit 1
fi
[[ "$preflight_out" == *'subordinate UID/GID'* ]]
[[ "$preflight_out" == *'buildkitd was NOT started'* ]]
[[ "$preflight_out" == *'docs/remote-builder.md'* ]]

# Minimal flags needed for nested rootlesskit user namespaces inside Docker on a standard Linux CI host.
# Note: Ubuntu 24.04 defaults to kernel.apparmor_restrict_unprivileged_userns=1, which blocks
# unprivileged user namespaces even under apparmor=unconfined unless relaxed on the host.
if [[ -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]] \
    && [[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || true)" == 1 ]]; then
    printf 'Warning: host has kernel.apparmor_restrict_unprivileged_userns=1, which blocks nested rootlesskit even under apparmor=unconfined (run: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0).\n' >&2
fi
builder_run=(
    docker run --rm
    --platform linux/amd64
    --pull never
    --label "$label"
    --security-opt seccomp=unconfined
    --security-opt apparmor=unconfined
    --cap-add=SYS_ADMIN
)

# 3. Normal Buildkite agent start without credentials delegates after builder startup and exits 64 cleanly.
printf '\n=== Check 3: Buildkite agent delegation (secret-safe missing env exit 64) ===\n'
start_status=0
start_out=$("${builder_run[@]}" --network none "$image" start 2>&1) || start_status=$?
if [[ "$start_status" != 64 || "$start_out" != *'missing required environment variables: BUILDKITE_AGENT_TOKEN BUILDKITE_AGENT_QUEUE'* ]]; then
    printf 'Expected exit 64 missing-config from delegated entrypoint, got exit %s: %s\n' "$start_status" "$start_out" >&2
    exit 1
fi
printf 'Delegated start exited 64 cleanly.\n'

# 4. Pool CPU/memory limit wiring (#153): confirm buildkitd runs under bunny-limit-job with --oci-max-parallelism.
printf '\n=== Check 4: pool CPU/memory limit supervision on buildkitd ===\n'
# shellcheck disable=SC2016
"${builder_run[@]}" --network none \
    --env BK_BUNNY_JOB_CPU_MILLIS=2000 \
    --env BK_BUNNY_JOB_MEMORY_MIB=2048 \
    --env BK_BUILDER_AGENT_ENTRYPOINT=/bin/bash \
    "$image" -euo pipefail -c '
        test "$(id -u)" -eq 10001
        buildctl debug workers
        ps_out=$(ps -ef)
        printf "%s\n" "$ps_out" | grep -F "bunny-limit-job"
        printf "%s\n" "$ps_out" | grep -F -- "--oci-max-parallelism=2"
    '

# 5. Full in-pod build verification: vendored fixtures, apps/manager/Dockerfile, and runner/Dockerfile (no push).
printf '\n=== Check 5: in-pod docker buildx builds (fixtures + manager + runner, no push) ===\n'
# shellcheck disable=SC2016
"${builder_run[@]}" \
    --mount "type=bind,source=${repo_root},target=/workspace,readonly" \
    --env BK_BUILDER_AGENT_ENTRYPOINT=/bin/bash \
    "$image" -euo pipefail -c '
        . /etc/buildkite-agent/versions.env

        uid=$(id -u)
        uname=$(id -un)
        printf "job user: %s (uid=%s)\n" "$uname" "$uid"
        test "$uname" = buildkite-agent
        test "$uid" -eq 10001

        grep -Fxq "buildkite-agent:100000:65536" /etc/subuid
        grep -Fxq "buildkite-agent:100000:65536" /etc/subgid

        test "$BUILDKIT_HOST" = "unix:///run/buildkit/buildkitd.sock"
        test -S /run/buildkit/buildkitd.sock
        test "$(stat -c "%a" /run/buildkit)" = "700"
        test "$(stat -c "%u" /run/buildkit/buildkitd.sock)" = "10001"

        buildctl debug workers
        inspect_out=$(docker buildx inspect)
        printf "%s\n" "$inspect_out"
        grep -Fq "Driver:        remote" <<< "$inspect_out" || grep -Eq "Driver:[[:space:]]+remote" <<< "$inspect_out"
        grep -Fq "unix:///run/buildkit/buildkitd.sock" <<< "$inspect_out"

        work_dir=$(mktemp -d)
        trap "rm -rf -- \"$work_dir\"" EXIT
        out_dir="$work_dir/out"
        cache_dir="$work_dir/cache"
        mkdir -p "$out_dir" "$cache_dir"

        printf "\n--- Building fixture: Dockerfile.nonroot-owner ---\n"
        docker buildx build \
            --platform linux/amd64 \
            --progress=plain \
            -f /workspace/tests/fixtures/builder/Dockerfile.nonroot-owner \
            --output "type=oci,dest=${out_dir}/nonroot-owner.tar" \
            /workspace/tests/fixtures/builder
        test -s "${out_dir}/nonroot-owner.tar"

        printf "\n--- Building fixture: Dockerfile.supp-groups ---\n"
        docker buildx build \
            --platform linux/amd64 \
            --progress=plain \
            -f /workspace/tests/fixtures/builder/Dockerfile.supp-groups \
            --output "type=oci,dest=${out_dir}/supp-groups.tar" \
            /workspace/tests/fixtures/builder
        test -s "${out_dir}/supp-groups.tar"

        printf "\n--- Building fixture: Dockerfile.secrets-cache (pass 1: secret + cache-to) ---\n"
        secret_value="magickites-fixture-secret-token-9f8e7d6c5b"
        printf "%s" "$secret_value" > "$work_dir/github_token.txt"
        chmod 0600 "$work_dir/github_token.txt"
        docker buildx build \
            --platform linux/amd64 \
            --progress=plain \
            -f /workspace/tests/fixtures/builder/Dockerfile.secrets-cache \
            --secret "id=github_token,src=${work_dir}/github_token.txt" \
            --cache-to "type=local,dest=${cache_dir},mode=max" \
            --output "type=oci,dest=${out_dir}/secrets-cache-1.tar,compression=uncompressed" \
            /workspace/tests/fixtures/builder
        test -s "${out_dir}/secrets-cache-1.tar"
        test -f "${cache_dir}/index.json"
        # Positive control: confirm uncompressed layer blobs are searchable before checking secret absence.
        grep -aFq "cache-verified" "${out_dir}/secrets-cache-1.tar"
        if grep -aFq "$secret_value" "${out_dir}/secrets-cache-1.tar"; then
            printf "ERROR: plaintext secret leaked into exported OCI image!\n" >&2
            exit 1
        fi

        printf "\n--- Building fixture: Dockerfile.secrets-cache (pass 2: secret + cache-from) ---\n"
        docker buildx build \
            --platform linux/amd64 \
            --progress=plain \
            -f /workspace/tests/fixtures/builder/Dockerfile.secrets-cache \
            --secret "id=github_token,src=${work_dir}/github_token.txt" \
            --cache-from "type=local,src=${cache_dir}" \
            --output "type=oci,dest=${out_dir}/secrets-cache-2.tar" \
            /workspace/tests/fixtures/builder
        test -s "${out_dir}/secrets-cache-2.tar"

        printf "\n--- Building repo Dockerfile: apps/manager/Dockerfile ---\n"
        docker buildx build \
            --platform linux/amd64 \
            --progress=plain \
            -f /workspace/apps/manager/Dockerfile \
            --output "type=oci,dest=${out_dir}/manager.tar" \
            /workspace
        test -s "${out_dir}/manager.tar"

        printf "\n--- Building repo Dockerfile: runner/Dockerfile (default runner target) ---\n"
        docker buildx build \
            --platform linux/amd64 \
            --progress=plain \
            -f /workspace/runner/Dockerfile \
            --output "type=oci,dest=${out_dir}/runner.tar" \
            /workspace
        test -s "${out_dir}/runner.tar"

        printf "\nAll in-pod BuildKit builds succeeded cleanly as non-root buildkite-agent!\n"
    '

size_row="| \`builder-runner\` | ${size_human} |"
printf '\n### Builder Runner Image Size (linux/amd64)\n\n'
printf '| Variant | Image Size |\n'
printf '| --- | --- |\n'
printf '%s\n' "$size_row"

if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    {
        printf '### Builder Runner Image Size (linux/amd64)\n\n'
        printf '| Variant | Image Size |\n'
        printf '| --- | --- |\n'
        printf '%s\n' "$size_row"
    } >> "$GITHUB_STEP_SUMMARY"
fi

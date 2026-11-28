#!/usr/bin/env bash
set -euo pipefail

cd -- "$(git rev-parse --show-toplevel)"

verify_packages() {
    git ls-files -z -- package.json ':(glob)tools/**/package.json' \
        ':(glob)packages/**/package.json' ':(glob)apps/**/package.json' | {
        local manifest directory lockfile
        local -a directories=()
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

        for directory in "${directories[@]}"; do
            (cd -- "$directory" && bun install --frozen-lockfile)
        done
        for directory in "${directories[@]}"; do
            printf 'Checking %s\n' "$directory"
            (cd -- "$directory" && bun run check && bun test)
        done
    }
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
    docker buildx build --platform linux/amd64 --load --label "$label" --tag "$image" --build-context project=. ./runner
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

    # Variables in the command expand inside the container.
    # shellcheck disable=SC2016
    "${run[@]}" --entrypoint /bin/bash "$image" -eu -c '
        test "$(id -un)" = buildkite-agent
        test "$(id -u)" -ne 0
        for directory in "$HOME" "$TMPDIR" /var/lib/buildkite-agent/builds /var/lib/buildkite-agent/plugins; do
            probe=$(mktemp "$directory/.verify.XXXXXXXX")
            rm -- "$probe"
        done
        test ! -w "$BUILDKITE_AGENT_CONFIG"
        test ! -w /etc/buildkite-agent/hooks
        test ! -w /usr/local/bin/bunny-buildkite-entrypoint
    '
    "${run[@]}" --entrypoint cat "$image" /usr/share/doc/magickites/LICENSE.md | cmp - LICENSE.md
}

case "${1-}" in
    packages) verify_packages ;;
    runner) verify_runner ;;
    *) printf 'Usage: %s {packages|runner}\n' "$0" >&2; exit 2 ;;
esac

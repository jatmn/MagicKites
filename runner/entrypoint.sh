#!/bin/bash
set -euo pipefail

fail() {
    printf 'bunny runner: %s\n' "$1" >&2
    exit 64
}

append_bunny_tag() {
    local key=$1 variable=$2 value
    value=${!variable-}
    if [[ -n $value ]]; then
        if [[ $value == *[=,[:cntrl:]]* ]]; then
            fail "$variable contains an invalid tag delimiter"
        fi
        tags="${tags:+$tags,}$key=$value"
    fi
}

configure_start() {
    local argument variable tags
    local -a missing=()
    local tag_list='^[a-zA-Z0-9_.-]+(=[^=,[:cntrl:]]+)?(,[a-zA-Z0-9_.-]+(=[^=,[:cntrl:]]+)?)*$'
    local reserved='(^|,)(queue|bunny-app-id|bunny-pod-id|bunny-region|runner-release)(=|,|$)'

    for argument in "$@"; do
        case $argument in
            -h|--help) return ;;
            --queue|--queue=*|--tags|--tags=*|--spawn|--spawn=*|--spawn-per-cpu|--spawn-per-cpu=*)
                fail "configure queue and tags through the runner environment; the runner starts one agent"
                ;;
        esac
    done

    for variable in BUILDKITE_AGENT_TOKEN BUILDKITE_AGENT_QUEUE; do
        [[ -n ${!variable-} ]] || missing+=("$variable")
    done
    if (( ${#missing[@]} > 0 )); then
        fail "missing required environment variables: ${missing[*]}"
    fi

    tags=${BUILDKITE_AGENT_TAGS-}
    if [[ -n $tags && ! $tags =~ $tag_list ]]; then
        fail "BUILDKITE_AGENT_TAGS must be a comma-separated list of keys or key=value pairs"
    fi
    if [[ ${tags,,} =~ $reserved ]]; then
        fail "BUILDKITE_AGENT_TAGS contains a reserved key"
    fi
    append_bunny_tag bunny-app-id BUNNYNET_MC_APPID
    append_bunny_tag bunny-pod-id BUNNYNET_MC_PODID
    append_bunny_tag bunny-region BUNNYNET_MC_REGION
    tags="${tags:+$tags,}runner-release=$(</etc/buildkite-agent/runner-release)"

    export BUILDKITE_AGENT_NAME="${BUILDKITE_AGENT_NAME:-bunny-%random}"
    export BUILDKITE_AGENT_TAGS="$tags"
    export BUILDKITE_AGENT_SPAWN=1
    unset BUILDKITE_AGENT_SPAWN_PER_CPU
}

# Runner telemetry, when the manager set it up: start the reporter in the
# background at low priority, and keep its token out of the agent's and jobs'
# environment. The reporter never holds up the agent, and the agent still
# receives the container's signals first.
start_telemetry() {
    if [[ -n ${BK_BUNNY_TELEMETRY_URL-} && -n ${BK_BUNNY_TELEMETRY_TOKEN-} && -n ${BUNNYNET_MC_PODID-} ]]; then
        nice -n 19 /usr/local/bin/bunny-telemetry-reporter < /dev/null > /dev/null 2>&1 &
    fi
    unset BK_BUNNY_TELEMETRY_URL BK_BUNNY_TELEMETRY_TOKEN
}

if [[ ${1-} == start ]]; then
    configure_start "${@:2}"
    start_telemetry
fi

exec /usr/local/bin/buildkite-agent-entrypoint "$@"

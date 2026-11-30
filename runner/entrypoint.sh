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
    local argument variable tags spawn=1 cpu_spawn_cap
    local -a missing=()
    local tag_list='^[a-zA-Z0-9_.-]+(=[^=,[:cntrl:]]+)?(,[a-zA-Z0-9_.-]+(=[^=,[:cntrl:]]+)?)*$'
    local reserved='(^|,)(queue|bunny-app-id|bunny-pod-id|bunny-region|runner-release)(=|,|$)'

    for argument in "$@"; do
        case $argument in
            -h|--help) return 1 ;;
            --queue|--queue=*|--tags|--tags=*|--spawn|--spawn=*|--spawn-per-cpu|--spawn-per-cpu=*|--spawn-with-priority|--spawn-with-priority=*)
                fail "configure queue and tags through the runner environment; the runner starts one agent per pod"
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
    validate_resource_limit "${BK_BUNNY_JOB_CPU_MILLIS-}" "CPU limit in millicores"
    validate_resource_limit "${BK_BUNNY_JOB_MEMORY_MIB-}" "memory limit in MiB"
    if [[ -n ${BK_BUNNY_JOB_CPU_MILLIS-} ]]; then
        cpu_spawn_cap=$((BK_BUNNY_JOB_CPU_MILLIS / 1000))
        (( cpu_spawn_cap >= 1 )) || cpu_spawn_cap=1
        # One registration per pod keeps fleet attribution and drain safe.
        (( spawn <= cpu_spawn_cap )) || spawn=$cpu_spawn_cap
    fi
    export BUILDKITE_AGENT_SPAWN="$spawn"
    unset BUILDKITE_AGENT_SPAWN_PER_CPU BUILDKITE_AGENT_SPAWN_WITH_PRIORITY
}

validate_resource_limit() {
    if [[ -n $1 && ! $1 =~ ^[1-9][0-9]{0,8}$ ]]; then
        fail "$2 must be a positive whole number"
    fi
}

warn_unenforced() {
    printf 'bunny runner: warning: configured native job %s limit could not be enforced (cgroup v2 controller or delegation unavailable)\n' "$1" >&2
}

# Only enable controllers on a private cgroup. Enabling a controller
# affects all its children, so leave shared cgroups to the container runtime.
private_cgroup() {
    local directory=$1 pid child
    {
        IFS= read -r pid && [[ $pid == "$$" ]] && ! IFS= read -r _
    } < "$directory/cgroup.procs" || return 1
    for child in "$directory"/*/; do
        [[ ! -d $child ]] || return 1
    done
}

set_cgroup_limit() {
    local controller=$1 limit=$2 current=$3 group=$4 private=$5
    if [[ ! -e $group/$controller.max ]] && "$private"; then
        printf '+%s\n' "$controller" > "$current/cgroup.subtree_control" || return 1
    fi
    [[ -w $group/$controller.max ]] && printf '%s\n' "$limit" > "$group/$controller.max"
}

# The agent and every native job descendant inherit the limits of this child.
# Staying inside the runner's original cgroup preserves Bunny's enclosing limits.
limit_agent_tree() {
    local cpu=${BK_BUNNY_JOB_CPU_MILLIS-} memory=${BK_BUNNY_JOB_MEMORY_MIB-}
    [[ -n $cpu || -n $memory ]] || return 0
    local mount=/sys/fs/cgroup membership current group line private=false
    local cpu_applied=false memory_applied=false
    if [[ -r /proc/self/cgroup && $(stat -f -c %T "$mount" 2>/dev/null) == cgroup2fs ]]; then
        while IFS= read -r line; do
            if [[ $line == 0::/* ]]; then
                membership=${line#0::}
                break
            fi
        done < /proc/self/cgroup
        if [[ -n ${membership-} && $membership != */../* && $membership != */.. ]]; then
            current=${mount}${membership%/}
            if [[ -w $current/cgroup.procs ]]; then
                if private_cgroup "$current" 2>/dev/null; then private=true; fi
                if group=$(mktemp -d "$current/magickites.XXXXXXXX" 2>/dev/null); then
                    if [[ -w $group/cgroup.procs ]] && { printf '%s\n' "$$" > "$group/cgroup.procs"; } 2>/dev/null; then
                        if [[ -n $cpu ]] &&
                            set_cgroup_limit cpu "$((cpu * 1000)) $((1000 * 1000))" "$current" "$group" "$private" 2>/dev/null; then
                            cpu_applied=true
                        fi
                        if [[ -n $memory ]] &&
                            set_cgroup_limit memory "$((memory * 1024 * 1024))" "$current" "$group" "$private" 2>/dev/null; then
                            memory_applied=true
                        fi
                    else
                        rmdir -- "$group" 2>/dev/null || true
                    fi
                fi
            fi
        fi
    fi
    if [[ -n $cpu ]] && ! $cpu_applied; then warn_unenforced CPU; fi
    if [[ -n $memory ]] && ! $memory_applied; then warn_unenforced memory; fi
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

if [[ ${1-} == start ]] && configure_start "${@:2}"; then
    limit_agent_tree
    start_telemetry
fi

exec /usr/local/bin/buildkite-agent-entrypoint "$@"

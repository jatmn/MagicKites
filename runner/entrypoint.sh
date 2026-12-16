#!/bin/bash
set -euo pipefail

# Re-exec with a clean environment before starting any long-lived processes.
# FD 9 carries just the bootstrap line and is closed before launching helpers.
unset supervisor_token
supervisor_token=
if [[ -n ${MAGICKITES_RUNNER_TOKEN-} ]]; then
    supervisor_token=$MAGICKITES_RUNNER_TOKEN
    unset MAGICKITES_RUNNER_TOKEN
    export MAGICKITES_RUNNER_FD=9
    exec /bin/bash "$0" "$@" 9<<<"$supervisor_token"
elif [[ ${MAGICKITES_RUNNER_FD-} == 9 ]]; then
    IFS= read -r supervisor_token <&9
    exec 9<&-
    unset MAGICKITES_RUNNER_FD
fi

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
    local argument variable tags runner_release=
    local -a missing=()
    local tag_list='^[a-zA-Z0-9_.-]+(=[^=,[:cntrl:]]+)?(,[a-zA-Z0-9_.-]+(=[^=,[:cntrl:]]+)?)*$'
    local reserved='(^|,)(queue|bunny-app-id|bunny-pod-id|bunny-region|runner-release)(=|,|$)'

    for argument in "$@"; do
        case $argument in
            -h|--help) return 1 ;;
            --queue|--queue=*|--tags|--tags=*)
                fail "configure queue and tags through the runner environment; each container runs one agent"
                ;;
            --spawn|--spawn=*|--spawn-per-cpu|--spawn-per-cpu=*|--spawn-with-priority|--spawn-with-priority=*)
                fail "multiple agents per container are not supported; each container runs one agent (BUILDKITE_AGENT_SPAWN=1)"
                ;;
        esac
    done

    for variable in BUILDKITE_AGENT_TOKEN BUILDKITE_AGENT_QUEUE; do
        [[ -n ${!variable-} ]] || missing+=("$variable")
    done
    if (( ${#missing[@]} > 0 )); then
        fail "missing required environment variables: ${missing[*]}"
    fi

    # Keep clean worktrees in every profile. Never combine shallow fetches with mirrors.
    case ${BK_BUNNY_CHECKOUT:-full} in
        full) ;;
        shallow)
            [[ -z ${BUILDKITE_GIT_MIRRORS_PATH-} ]] || fail "shallow checkout cannot use Git mirrors"
            export BUILDKITE_GIT_CLONE_FLAGS="-v --depth=50"
            export BUILDKITE_GIT_FETCH_FLAGS="-v --prune --depth=50"
            ;;
        mirror)
            # Use the agent's full-history defaults even if the image inherited shallow flags.
            export BUILDKITE_GIT_CLONE_FLAGS="-v"
            export BUILDKITE_GIT_CLONE_MIRROR_FLAGS="-v"
            export BUILDKITE_GIT_FETCH_FLAGS="-v --prune"
            export BUILDKITE_GIT_MIRRORS_PATH="$HOME/git-mirrors"
            [[ -d $BUILDKITE_GIT_MIRRORS_PATH ]] || mkdir -p -- "$BUILDKITE_GIT_MIRRORS_PATH" || fail "could not create Git mirror directory"
            [[ -w $BUILDKITE_GIT_MIRRORS_PATH && -x $BUILDKITE_GIT_MIRRORS_PATH ]] \
                || fail "Git mirror directory must be writable and searchable"
            ;;
        *) fail "BK_BUNNY_CHECKOUT must be full, shallow or mirror" ;;
    esac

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
    IFS= read -r runner_release < /etc/buildkite-agent/runner-release || [[ -f /etc/buildkite-agent/runner-release && -r /etc/buildkite-agent/runner-release ]] || fail "missing runner-release metadata"
    tags="${tags:+$tags,}runner-release=$runner_release"

    export BUILDKITE_AGENT_NAME="${BUILDKITE_AGENT_NAME:-bunny-%random}"
    export BUILDKITE_AGENT_TAGS="$tags"
    validate_resource_limit "${BK_BUNNY_JOB_CPU_MILLIS-}" "CPU limit in millicores"
    validate_resource_limit "${BK_BUNNY_JOB_MEMORY_MIB-}" "memory limit in MiB"
    # All processes in a container share its 10 GiB ephemeral disk; enforce one agent per container.
    if [[ -n ${BUILDKITE_AGENT_SPAWN-} && ${BUILDKITE_AGENT_SPAWN} != 1 ]]; then
        fail "BUILDKITE_AGENT_SPAWN must be 1; each container runs one agent because all processes in a container share its 10 GiB ephemeral disk"
    fi
    if [[ -n ${BUILDKITE_AGENT_SPAWN_PER_CPU-} ]]; then
        fail "BUILDKITE_AGENT_SPAWN_PER_CPU is not supported; each container runs one agent"
    fi
    if [[ -n ${BUILDKITE_AGENT_SPAWN_WITH_PRIORITY-} ]]; then
        fail "BUILDKITE_AGENT_SPAWN_WITH_PRIORITY is not supported; each container runs one agent"
    fi
    export BUILDKITE_AGENT_SPAWN=1
    unset BUILDKITE_AGENT_SPAWN_PER_CPU BUILDKITE_AGENT_SPAWN_WITH_PRIORITY
}

validate_resource_limit() {
    if [[ -n $1 && ! $1 =~ ^[1-9][0-9]{0,8}$ ]]; then
        fail "$2 must be a positive whole number"
    fi
}

warn_unenforced() {
    printf 'bunny runner: warning: configured native job %s limit could not be enforced (bundled bootstrap, writable cgroup v2 controller, and job limit supervisor unavailable)\n' "$1" >&2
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
    [[ -w $group/$controller.max ]] || return 1
    if [[ $controller == memory ]]; then
        # Kill the bootstrap with its descendants so the agent sees a failed job.
        [[ -w $group/memory.oom.group ]] && printf '1\n' > "$group/memory.oom.group" || return 1
    fi
    printf '%s\n' "$limit" > "$group/$controller.max"
}

# Custom launch modes may bypass the bundled native bootstrap.
uses_native_bootstrap() {
    local config=/etc/buildkite-agent/buildkite-agent.cfg
    [[ ${BUILDKITE_AGENT_CONFIG:-$config} == "$config" && -z ${BUILDKITE_BOOTSTRAP_SCRIPT_PATH-} &&
       ${BUILDKITE_EXECUTOR:-exec} == exec && ${BUILDKITE_KUBERNETES_EXEC:-false} == false ]] || return 1
    while (( $# > 0 )); do
        case $1 in
            --config|--config=*|--bootstrap-script|--bootstrap-script=*|--kubernetes-exec|--kubernetes-exec=*) return 1 ;;
            --executor=exec) ;;
            --executor) [[ ${2-} == exec ]] || return 1; shift ;;
            --executor=*) return 1 ;;
        esac
        shift
    done
}

# The runner's original cgroup stays the parent so Bunny's limits still apply.
# Keep the control plane and jobs in separate leaves: an internal cgroup must
# be empty before cgroup v2 can enable its controllers for children.
limit_native_jobs() {
    local cpu=${BK_BUNNY_JOB_CPU_MILLIS-} memory=${BK_BUNNY_JOB_MEMORY_MIB-}
    [[ -n $cpu || -n $memory ]] || return 0
    local mount=/sys/fs/cgroup membership current job_group agent_group line quoted_job_group private=false
    local cpu_applied=false memory_applied=false cpu_supervised=false memory_supervised=false
    local limit_job=/usr/local/bin/bunny-limit-job
    local bootstrap_cmd=
    local -a sup_args=()
    local quote="'" escaped_quote="'\\''"
    if uses_native_bootstrap "$@"; then
        if [[ -r /proc/self/cgroup && $(stat -f -c %T "$mount" 2>/dev/null) == cgroup2fs ]]; then
            while IFS= read -r line; do
                if [[ $line == 0::/* ]]; then
                    membership=${line#0::}
                    break
                fi
            done < /proc/self/cgroup
            # Buildkite expands environment references in its bootstrap command.
            if [[ -n ${membership-} && $membership != *'$'* && $membership != */../* && $membership != */.. ]]; then
                current=${mount}${membership%/}
                if [[ -w $current/cgroup.procs ]]; then
                    if private_cgroup "$current" 2>/dev/null; then private=true; fi
                    if job_group=$(mktemp -d "$current/magickites-jobs.XXXXXXXX" 2>/dev/null); then
                        if [[ -w $job_group/cgroup.procs ]] &&
                            agent_group=$(mktemp -d "$current/magickites-agent.XXXXXXXX" 2>/dev/null) &&
                            { printf '%s\n' "$$" > "$agent_group/cgroup.procs"; } 2>/dev/null; then
                            if [[ -n $cpu ]] &&
                                set_cgroup_limit cpu "$((cpu * 1000)) $((1000 * 1000))" "$current" "$job_group" "$private" 2>/dev/null; then
                                cpu_applied=true
                            fi
                            if [[ -n $memory ]] &&
                                set_cgroup_limit memory "$((memory * 1024 * 1024))" "$current" "$job_group" "$private" 2>/dev/null; then
                                memory_applied=true
                            fi
                        elif [[ -n ${agent_group-} ]]; then
                            rmdir -- "$agent_group" 2>/dev/null || true
                        fi
                        if $cpu_applied || $memory_applied; then
                            # Buildkite parses this command into argv before merging job env.
                            quoted_job_group="'${job_group//"$quote"/"$escaped_quote"}'"
                            bootstrap_cmd="/usr/local/bin/bunny-buildkite-bootstrap --job-cgroup $quoted_job_group"
                            if $memory_applied; then
                                bootstrap_cmd="/usr/local/bin/bunny-supervise-bootstrap $quoted_job_group $bootstrap_cmd --require-memory-cgroup"
                            fi
                            if $cpu_applied; then export BK_BUNNY_JOB_CPU_CGROUP="$job_group"; fi
                        else
                            rmdir -- "$job_group" 2>/dev/null || true
                        fi
                    fi
                fi
            fi
        fi

        if [[ -x $limit_job ]]; then
            if [[ -n $cpu ]] && ! $cpu_applied; then
                sup_args+=(--cpu-millis "$cpu")
                cpu_supervised=true
            fi
            if [[ -n $memory ]] && ! $memory_applied; then
                sup_args+=(--memory-mib "$memory")
                memory_supervised=true
            fi
            if (( ${#sup_args[@]} > 0 )); then
                bootstrap_cmd="$limit_job ${sup_args[*]} -- ${bootstrap_cmd:-/usr/local/bin/bunny-buildkite-bootstrap}"
            fi
        fi

        if [[ -n $bootstrap_cmd ]]; then
            export BUILDKITE_BOOTSTRAP_SCRIPT_PATH="$bootstrap_cmd"
        fi
    fi

    if $cpu_supervised || $memory_supervised; then
        export BK_BUNNY_LIMIT_ENFORCEMENT=supervisor
    elif $cpu_applied || $memory_applied; then
        export BK_BUNNY_LIMIT_ENFORCEMENT=cgroup-v2
    else
        export BK_BUNNY_LIMIT_ENFORCEMENT=none
    fi

    if [[ -n $cpu ]] && ! $cpu_applied && ! $cpu_supervised; then warn_unenforced CPU; fi
    if [[ -n $memory ]] && ! $memory_applied && ! $memory_supervised; then warn_unenforced memory; fi
}

# Runner telemetry, when the manager set it up: start the reporter in the
# background at low priority, and keep its token out of the agent's and jobs'
# environment. The reporter never holds up the agent, and the agent still
# receives the container's signals first.
start_telemetry() {
    local reporter=/usr/local/bin/bunny-telemetry-reporter
    if [[ -n ${BUNNYNET_MC_PODID-} ]]; then
        if [[ -n $supervisor_token ]]; then
            nice -n 19 "$reporter" --supervisor <<<"$supervisor_token" > /dev/null 2>&1 &
        elif [[ -n ${BK_BUNNY_TELEMETRY_URL-} && -n ${BK_BUNNY_TELEMETRY_TOKEN-} ]]; then
            nice -n 19 "$reporter" < /dev/null > /dev/null 2>&1 &
        fi
    fi
    unset BK_BUNNY_TELEMETRY_URL BK_BUNNY_TELEMETRY_TOKEN supervisor_token
}

case ${RUNNER_MODE:-buildkite} in
    buildkite) ;;
    supervised)
        [[ ${1-start} == start && $# -le 1 ]] || fail "supervised mode expects start"
        [[ -n $supervisor_token ]] || fail "missing MAGICKITES_RUNNER_TOKEN"
        # A Buildkite-only image has the supervisor but cannot accept GitHub work.
        # Fail before credential renewal, which is the manager's readiness signal.
        actions_dir=${GITHUB_ACTIONS_RUNNER_DIR:-/opt/actions-runner}
        [[ -x $actions_dir/run.sh && -x $actions_dir/bin/Runner.Listener ]] ||
            fail "supervised mode requires the github-actions-runner image target with the GitHub Actions listener"
        exec /usr/local/bin/bunny-runner-supervisor <<<"$supervisor_token"
        ;;
    github-actions)
        if [[ -n $supervisor_token ]]; then start_telemetry; fi
        exec "${BUNNY_GITHUB_ACTIONS_ENTRYPOINT:-/usr/local/bin/bunny-github-actions-entrypoint}" "$@"
        ;;
    *)
        fail "RUNNER_MODE must be buildkite or github-actions or supervised"
        ;;
esac

if [[ ${1-} == start ]] && configure_start "${@:2}"; then
    unset BK_BUNNY_JOB_CPU_CGROUP BK_BUNNY_LIMIT_ENFORCEMENT
    limit_native_jobs "${@:2}"
    start_telemetry
    unset BK_BUNNY_JOB_CPU_CGROUP
fi

exec /usr/local/bin/buildkite-agent-entrypoint "$@"

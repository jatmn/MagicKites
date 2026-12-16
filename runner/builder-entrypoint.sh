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
    printf 'bunny builder: %s\n' "$1" >&2
    exit "${2:-1}"
}

builder_user=${BK_BUILDER_USER:-buildkite-agent}
builder_uid=${BK_BUILDER_UID:-10001}
builder_gid=${BK_BUILDER_GID:-10001}
builder_home=${BK_BUILDER_HOME:-${HOME:-/home/buildkite-agent}}
subuid_file=${BK_BUILDER_SUBUID_FILE:-/etc/subuid}
subgid_file=${BK_BUILDER_SUBGID_FILE:-/etc/subgid}
subid_start=${BK_BUILDER_SUBID_START:-100000}
subid_count=${BK_BUILDER_SUBID_COUNT:-65536}
runtime_dir=${BK_BUILDER_RUNTIME_DIR:-/run/buildkit}
state_dir=${BK_BUILDER_STATE_DIR:-${builder_home}/.local/share/buildkit}
docker_config_dir=${BK_BUILDER_DOCKER_CONFIG:-${DOCKER_CONFIG:-${builder_home}/.docker}}
builder_name=${BK_BUILDER_NAME:-magickites-local}
ready_timeout=${BK_BUILDER_READY_TIMEOUT:-30}
snapshotter=${BK_BUILDER_SNAPSHOTTER:-auto}
process_sandbox=${BK_BUILDER_PROCESS_SANDBOX:-0}
agent_entrypoint=${BK_BUILDER_AGENT_ENTRYPOINT:-/usr/local/bin/bunny-buildkite-entrypoint}
limit_job_bin=${BK_BUILDER_LIMIT_JOB:-/usr/local/bin/bunny-limit-job}
setpriv_bin=${BK_BUILDER_SETPRIV_BIN:-}
rootlesskit_bin=${BK_BUILDER_ROOTLESSKIT_BIN:-rootlesskit}
buildkitd_bin=${BK_BUILDER_BUILDKITD_BIN:-buildkitd}
buildctl_bin=${BK_BUILDER_BUILDCTL_BIN:-buildctl}
docker_bin=${BK_BUILDER_DOCKER_BIN:-docker}

validate_positive_int() {
    local value=$1 label=$2
    if [[ -n $value && ! $value =~ ^[1-9][0-9]{0,8}$ ]]; then
        fail "$label must be a positive whole number" 64
    fi
}

parse_cpu_cores_to_millis() {
    local raw=$1
    if [[ ! $raw =~ ^([0-9]+(\.[0-9]+)?|\.[0-9]+)$ ]]; then
        fail "BK_BUNNY_JOB_CPU_CORES must be a positive number" 64
    fi
    local millis
    millis=$(awk -v c="$raw" 'BEGIN {
        m = int(c * 1000 + 0.999999);
        if (m <= 0) {
            exit 1;
        }
        printf "%d\n", m;
    }') || fail "BK_BUNNY_JOB_CPU_CORES must be greater than zero" 64
    printf '%s\n' "$millis"
}

need_privdrop() {
    [[ -n $setpriv_bin || $(id -u) -eq 0 ]]
}

# Run a command as buildkite-agent without --no-new-privs so rootlesskit can
# invoke setuid newuidmap/newgidmap to establish its user namespace.
run_as_builder() {
    if need_privdrop; then
        local sp=${setpriv_bin:-setpriv}
        "$sp" --reuid="$builder_uid" --regid="$builder_gid" --clear-groups -- "$@"
    else
        "$@"
    fi
}

# Run the Buildkite agent / job process as non-root buildkite-agent with
# --no-new-privs so job steps never acquire setuid privileges.
run_as_builder_job() {
    if need_privdrop; then
        local sp=${setpriv_bin:-setpriv}
        "$sp" --reuid="$builder_uid" --regid="$builder_gid" --clear-groups --no-new-privs -- "$@"
    else
        "$@"
    fi
}

exec_as_builder() {
    if need_privdrop; then
        local sp=${setpriv_bin:-setpriv}
        exec "$sp" --reuid="$builder_uid" --regid="$builder_gid" --clear-groups -- "$@"
    else
        exec "$@"
    fi
}

exec_as_builder_job() {
    if need_privdrop; then
        local sp=${setpriv_bin:-setpriv}
        exec "$sp" --reuid="$builder_uid" --regid="$builder_gid" --clear-groups --no-new-privs -- "$@"
    else
        exec "$@"
    fi
}

# Fast path for metadata/help invocations: never spin up buildkitd just to
# print the Buildkite agent version or CLI usage.
if [[ $agent_entrypoint == /usr/local/bin/bunny-buildkite-entrypoint ]]; then
    case ${1-} in
        --version|-v|version|--help|-h|help)
            export HOME="$builder_home" USER="$builder_user" DOCKER_CONFIG="$docker_config_dir"
            exec_as_builder_job "$agent_entrypoint" "$@"
            ;;
    esac
fi

validate_positive_int "$builder_uid" "BK_BUILDER_UID"
validate_positive_int "$builder_gid" "BK_BUILDER_GID"
validate_positive_int "$subid_start" "BK_BUILDER_SUBID_START"
validate_positive_int "$subid_count" "BK_BUILDER_SUBID_COUNT"
validate_positive_int "$ready_timeout" "BK_BUILDER_READY_TIMEOUT"

cpu_millis=${BK_BUNNY_JOB_CPU_MILLIS-}
memory_mib=${BK_BUNNY_JOB_MEMORY_MIB-}
validate_positive_int "$cpu_millis" "BK_BUNNY_JOB_CPU_MILLIS"
if [[ -z $cpu_millis && -n ${BK_BUNNY_JOB_CPU_CORES-} ]]; then
    cpu_millis=$(parse_cpu_cores_to_millis "$BK_BUNNY_JOB_CPU_CORES")
    export BK_BUNNY_JOB_CPU_MILLIS="$cpu_millis"
fi
validate_positive_int "$memory_mib" "BK_BUNNY_JOB_MEMORY_MIB"

ensure_subid_entry() {
    local file=$1 user=$2 start=$3 count=$4
    local desired="${user}:${start}:${count}"
    local parent
    parent=$(dirname -- "$file")
    mkdir -p -- "$parent"

    if [[ -f $file ]]; then
        local -a matches=()
        local line
        while IFS= read -r line || [[ -n $line ]]; do
            if [[ $line == "${user}:"* ]]; then
                matches+=("$line")
            fi
        done < "$file"
        if (( ${#matches[@]} == 1 )) && [[ ${matches[0]} == "$desired" ]]; then
            return 0
        fi
    fi

    local tmp
    tmp=$(mktemp "${parent}/.subid.XXXXXXXX")
    if [[ -f $file ]]; then
        local line
        while IFS= read -r line || [[ -n $line ]]; do
            if [[ -n $line && $line != "${user}:"* ]]; then
                printf '%s\n' "$line" >> "$tmp"
            fi
        done < "$file"
    fi
    printf '%s\n' "$desired" >> "$tmp"
    chmod 0644 -- "$tmp"
    mv -f -- "$tmp" "$file"
}

prepare_builder_dir() {
    local dir=$1
    if [[ $(id -u) -eq 0 ]]; then
        install -d -m 0700 -o "$builder_uid" -g "$builder_gid" -- "$dir"
        chown "$builder_uid:$builder_gid" -- "$dir"
        chmod 0700 -- "$dir"
    else
        mkdir -p -- "$dir"
        chmod 0700 -- "$dir"
    fi
}

ensure_subid_entry "$subuid_file" "$builder_user" "$subid_start" "$subid_count"
ensure_subid_entry "$subgid_file" "$builder_user" "$subid_start" "$subid_count"

prepare_builder_dir "$runtime_dir"
prepare_builder_dir "${runtime_dir}/tmp"
prepare_builder_dir "$state_dir"
prepare_builder_dir "$docker_config_dir"

socket_path="${runtime_dir}/buildkitd.sock"
buildkitd_log="${runtime_dir}/buildkitd.log"
rm -f -- "$socket_path"

# Pre-flight subordinate ID check: verify newuidmap/newgidmap actually map a
# full subordinate UID/GID range for buildkite-agent BEFORE starting buildkitd.
preflight_subids() {
    local probe_out probe_status=0
    if [[ -n ${BK_BUILDER_SUBID_PROBE_CMD-} ]]; then
        probe_out=$(
            HOME="$builder_home" USER="$builder_user" XDG_RUNTIME_DIR="$runtime_dir" \
                run_as_builder /bin/sh -c "$BK_BUILDER_SUBID_PROBE_CMD" 2>&1
        ) || probe_status=$?
    else
        local probe_script
        probe_script="uid_count=\$(awk '{s+=\$3} END {print s+0}' /proc/self/uid_map)
gid_count=\$(awk '{s+=\$3} END {print s+0}' /proc/self/gid_map)
[ \"\$uid_count\" -ge ${subid_count} ] && [ \"\$gid_count\" -ge ${subid_count} ] || {
    printf 'mapped uid_count=%s gid_count=%s (need >= %s)\n' \"\$uid_count\" \"\$gid_count\" '${subid_count}' >&2
    exit 1
}"
        probe_out=$(
            HOME="$builder_home" USER="$builder_user" XDG_RUNTIME_DIR="$runtime_dir" \
                run_as_builder "$rootlesskit_bin" --subid-source=static -- /bin/sh -c "$probe_script" 2>&1
        ) || probe_status=$?
    fi

    if (( probe_status != 0 )); then
        {
            printf 'bunny builder: subordinate UID/GID range check failed for %s (need %s subordinate IDs via newuidmap/newgidmap).\n' \
                "$builder_user" "$subid_count"
            printf 'bunny builder: in-pod rootless BuildKit cannot run in a single-ID user namespace (where chown to non-root IDs returns EINVAL) or without subordinate ID mapping.\n'
            printf 'bunny builder: buildkitd was NOT started. Use the remote BuildKit builder fallback (docs/remote-builder.md, Issue #199) for runtimes without subordinate ID support.\n'
            if [[ -n $probe_out ]]; then
                printf 'bunny builder: probe output: %s\n' "$probe_out"
            fi
        } >&2
        exit 1
    fi
}

preflight_subids

buildkitd_pid=
agent_pid=
cleaned_up=0

stop_buildkitd() {
    local pid=${buildkitd_pid-}
    buildkitd_pid=
    if [[ -n $pid ]] && kill -0 "$pid" 2>/dev/null; then
        kill -TERM "$pid" 2>/dev/null || true
        local waited=0
        while kill -0 "$pid" 2>/dev/null && (( waited < 25 )); do
            sleep 0.2
            waited=$((waited + 1))
        done
        if kill -0 "$pid" 2>/dev/null; then
            kill -KILL "$pid" 2>/dev/null || true
        fi
        wait "$pid" 2>/dev/null || true
    fi
    rm -f -- "$socket_path" 2>/dev/null || true
}

cleanup() {
    if (( cleaned_up )); then
        return
    fi
    cleaned_up=1
    stop_buildkitd
}

# shellcheck disable=SC2317,SC2329 # invoked indirectly via trap
handle_signal() {
    local sig=$1 code=$2
    if [[ -n ${agent_pid-} ]] && kill -0 "$agent_pid" 2>/dev/null; then
        kill "-$sig" "$agent_pid" 2>/dev/null || true
        wait "$agent_pid" 2>/dev/null || true
    fi
    cleanup
    exit "$code"
}

trap cleanup EXIT
trap 'handle_signal INT 130' INT
trap 'handle_signal TERM 143' TERM

# Build the rootless buildkitd command and apply pool CPU/memory limits (#153).
declare -a buildkitd_cmd=(
    "$rootlesskit_bin"
    --subid-source=static
    --state-dir="${runtime_dir}/rootlesskit"
    --
    "$buildkitd_bin"
    --rootless
    --addr "unix://${socket_path}"
    --root "$state_dir"
    --oci-worker-snapshotter="$snapshotter"
)

if [[ $process_sandbox != 1 ]]; then
    buildkitd_cmd+=(--oci-worker-no-process-sandbox)
fi

declare -a buildkitd_env=(
    "HOME=${builder_home}"
    "USER=${builder_user}"
    "XDG_RUNTIME_DIR=${runtime_dir}"
    "TMPDIR=${runtime_dir}/tmp"
)

if [[ -n $cpu_millis ]]; then
    parallelism=$(( (cpu_millis + 999) / 1000 ))
    if (( parallelism < 1 )); then parallelism=1; fi
    buildkitd_cmd+=(--oci-max-parallelism="$parallelism")
fi

if [[ -n $memory_mib ]]; then
    gomem_mib=$(( (memory_mib * 9) / 10 ))
    if (( gomem_mib < 1 )); then gomem_mib=1; fi
    buildkitd_env+=("GOMEMLIMIT=${gomem_mib}MiB")
fi

if [[ -n $cpu_millis || -n $memory_mib ]] && [[ -x $limit_job_bin ]]; then
    declare -a limit_args=("$limit_job_bin")
    if [[ -n $cpu_millis ]]; then
        limit_args+=(--cpu-millis "$cpu_millis")
    fi
    if [[ -n $memory_mib ]]; then
        limit_args+=(--memory-mib "$memory_mib")
    fi
    limit_args+=(--)
    buildkitd_cmd=("${limit_args[@]}" "${buildkitd_cmd[@]}")
fi

(exec_as_builder env "${buildkitd_env[@]}" "${buildkitd_cmd[@]}") >"$buildkitd_log" 2>&1 &
buildkitd_pid=$!

# Wait for rootless buildkitd to serve workers on the Unix socket.
ready=0
max_attempts=$(( ready_timeout * 5 ))
for (( attempt = 0; attempt < max_attempts; attempt++ )); do
    if ! kill -0 "$buildkitd_pid" 2>/dev/null; then
        printf 'bunny builder: buildkitd exited prematurely during startup\n' >&2
        if [[ -s $buildkitd_log ]]; then
            cat -- "$buildkitd_log" >&2
        fi
        exit 1
    fi
    if HOME="$builder_home" USER="$builder_user" XDG_RUNTIME_DIR="$runtime_dir" \
        run_as_builder "$buildctl_bin" --addr "unix://${socket_path}" debug workers >/dev/null 2>&1; then
        ready=1
        break
    fi
    sleep 0.2
done

if (( ! ready )); then
    printf 'bunny builder: timed out after %ss waiting for buildkitd at unix://%s\n' \
        "$ready_timeout" "$socket_path" >&2
    if [[ -s $buildkitd_log ]]; then
        cat -- "$buildkitd_log" >&2
    fi
    exit 1
fi

export HOME="$builder_home"
export USER="$builder_user"
export XDG_RUNTIME_DIR="$runtime_dir"
export DOCKER_CONFIG="$docker_config_dir"
export BUILDKIT_HOST="unix://${socket_path}"
export BUILDX_BUILDER="$builder_name"

# Configure docker buildx remote builder as buildkite-agent pointing at the local socket.
run_as_builder_job "$docker_bin" buildx rm "$builder_name" >/dev/null 2>&1 || true
run_as_builder_job "$docker_bin" buildx create \
    --name "$builder_name" \
    --driver remote \
    --use \
    "unix://${socket_path}" >/dev/null

# Verify privilege drop lands on non-root before executing the Buildkite agent.
dropped_uid=$(run_as_builder_job id -u)
if [[ $dropped_uid == 0 ]]; then
    fail "refusing to execute Buildkite agent as root (uid 0)"
fi

if [[ -n $supervisor_token ]]; then
    (export MAGICKITES_RUNNER_FD=9; exec_as_builder_job "$agent_entrypoint" "$@") 9<<<"$supervisor_token" &
else
    (exec_as_builder_job "$agent_entrypoint" "$@") &
fi
agent_pid=$!
unset supervisor_token
agent_status=0
wait "$agent_pid" || agent_status=$?
agent_pid=
cleanup
exit "$agent_status"

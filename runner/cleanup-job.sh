#!/bin/sh
# Forced post-job disk cleanup and pre-job ephemeral usage guard.
# Removes job build checkouts, job temp files and user workspace caches after
# every job (pass, fail or cancel) without touching preinstalled image layers.
set -u

mode=${1:---post-job}
state=${BK_BUNNY_TELEMETRY_STATE:-/var/lib/buildkite-agent/telemetry}
cleanup_file=${BK_BUNNY_CLEANUP_STATE:-$state/cleanup.state}
builds_dir=${BK_BUNNY_BUILDS_DIR:-/var/lib/buildkite-agent/builds}
tmp_dir=${BK_BUNNY_TMP_DIR:-/var/lib/buildkite-agent/tmp}
job_tmp_dir=${BK_BUNNY_JOB_TMP_DIR:-$tmp_dir/job}
sys_tmp_dir=${BK_BUNNY_SYSTEM_TMP_DIR:-/tmp}
home_dir=${HOME:-/home/buildkite-agent}
# Toolchains installed on first use. Bunny counts these writes, so the guard
# measures them, but cleanup keeps them for later jobs on the same runner.
rustup_dir=${RUSTUP_HOME:-$home_dir/.rustup}
mise_data_dir=${MISE_DATA_DIR:-$home_dir/.local/share/mise}
tool_cache_dir=${RUNNER_TOOL_CACHE:-}
plugins_dir=${BUILDKITE_PLUGINS_PATH:-/var/lib/buildkite-agent/plugins}
# Bunny Magic Containers fixed ephemeral limit: 10 GiB per container.
limit_bytes=${BK_BUNNY_EPHEMERAL_LIMIT_BYTES:-10737418240}
warn_pct=${BK_BUNNY_DISK_WARN_PERCENT:-80}
reject_pct=${BK_BUNNY_DISK_REJECT_PERCENT:-90}
checkout_profile=${BK_BUNNY_CHECKOUT:-full}

case $limit_bytes in ''|*[!0-9]*|0) limit_bytes=10737418240 ;; esac
case $warn_pct in ''|*[!0-9]*) warn_pct=80 ;; esac
case $reject_pct in ''|*[!0-9]*) reject_pct=90 ;; esac

# Refuse to clean root or empty paths.
safe_dir() {
    case ${1-} in
        # The shipped Actions installation is protected except for the work
        # directory and the direct entries enumerated by clean_directory_contents.
        /opt/actions-runner/_work/*/*|/opt/actions-runner/_work/.|/opt/actions-runner/_work/..)
            return 1 ;;
        /opt/actions-runner/_work|/opt/actions-runner/_work/*)
            [ "$builds_dir" = /opt/actions-runner/_work ] && [ ! -L "$builds_dir" ]
            return ;;
        ''|/|/usr|/usr/*|/bin|/bin/*|/sbin|/sbin/*|/lib|/lib/*|/lib64|/lib64/*|/etc|/etc/*|/opt|/opt/*|/proc|/proc/*|/sys|/sys/*|/dev|/dev/*)
            return 1 ;;
        /*) return 0 ;;
        *) return 1 ;;
    esac
}

remove_path() {
    _target=$1
    safe_dir "$_target" || return 0
    [ -e "$_target" ] || [ -L "$_target" ] || return 0
    if rm -rf -- "$_target" 2>/dev/null; then
        return 0
    fi
    if [ ! -L "$_target" ] && [ -d "$_target" ]; then
        chmod -R u+rwX -- "$_target" 2>/dev/null || true
    fi
    rm -rf -- "$_target" 2>/dev/null
}

clean_directory_contents() {
    _dir=$1
    safe_dir "$_dir" || return 0
    [ -d "$_dir" ] && [ ! -L "$_dir" ] || return 0
    _rc=0
    for _entry in "$_dir"/* "$_dir"/.[!.]* "$_dir"/..?*; do
        [ -e "$_entry" ] || [ -L "$_entry" ] || continue
        # Buildkite still reads and writes its wrapper files after pre-exit
        # returns. Bootstrap wipes the entire job temp root on the next job.
        if [ "$mode" = --post-job ] && [ -d "$_entry" ] && [ ! -L "$_entry" ]; then
            if [ "$_dir" = "$job_tmp_dir" ] && /usr/bin/test "$_entry" -ef "${TMPDIR-}"; then
                (clean_directory_contents "$_entry" keep-wrappers) || _rc=1
                continue
            fi
            if [ "${2-}" = keep-wrappers ]; then
                case ${_entry##*/} in buildkite-agent-hook-wrapper*) continue ;; esac
            fi
        fi
        remove_path "$_entry" || _rc=1
    done
    return "$_rc"
}

dir_bytes() {
    _d=$1
    [ -d "$_d" ] || { printf '0\n'; return 0; }
    _kb=$(timeout 5 du -sk "$_d" 2>/dev/null) || _kb=0
    _kb=${_kb%%	*}
    _kb=${_kb%% *}
    case $_kb in ''|*[!0-9]*) _kb=0 ;; esac
    printf '%s\n' "$((_kb * 1024))"
}

measure_ephemeral_bytes() {
    _total=0
    for _dir in \
        "$builds_dir" \
        "$tmp_dir" \
        "$home_dir/.cache" \
        "$home_dir/.npm" \
        "$home_dir/.bun/install/cache" \
        "$home_dir/.cargo/registry" \
        "$home_dir/.cargo/git" \
        "$home_dir/.gradle/caches" \
        "$home_dir/.m2/repository" \
        "$home_dir/go/pkg/mod" \
        "$home_dir/.local/share/pnpm" \
        "$home_dir/.yarn" \
        "$rustup_dir" \
        "$mise_data_dir" \
        "$plugins_dir" \
        "$tool_cache_dir"
    do
        [ -n "$_dir" ] || continue
        _b=$(dir_bytes "$_dir")
        _total=$((_total + _b))
    done
    if [ "$checkout_profile" = mirror ] && [ -d "$home_dir/git-mirrors" ]; then
        _b=$(dir_bytes "$home_dir/git-mirrors")
        _total=$((_total + _b))
    fi
    if [ -n "$sys_tmp_dir" ] && [ -d "$sys_tmp_dir" ] && [ "$sys_tmp_dir" != "$tmp_dir" ] && [ "$sys_tmp_dir" != "$builds_dir" ]; then
        _b=$(dir_bytes "$sys_tmp_dir")
        _total=$((_total + _b))
    fi
    printf '%s\n' "$_total"
}

run_cleanup() {
    _failed=0
    # 1. Remove build checkout and any stale workspaces under builds_dir.
    if [ -n "${BUILDKITE_BUILD_CHECKOUT_PATH-}" ]; then
        case $BUILDKITE_BUILD_CHECKOUT_PATH in
            "$builds_dir"/*) remove_path "$BUILDKITE_BUILD_CHECKOUT_PATH" || _failed=1 ;;
        esac
    fi
    clean_directory_contents "$builds_dir" || _failed=1

    # 2. Remove job temp files under job_tmp_dir and owned files in /tmp
    # (never touching $state or agent-level files outside job_tmp_dir).
    clean_directory_contents "$job_tmp_dir" || _failed=1
    if mkdir -p -- "$job_tmp_dir" 2>/dev/null; then
        chmod 0700 -- "$job_tmp_dir" 2>/dev/null || true
    fi

    if safe_dir "$sys_tmp_dir" && [ -d "$sys_tmp_dir" ] && [ ! -L "$sys_tmp_dir" ]; then
        _uid=$(id -u 2>/dev/null || printf '')
        if [ -n "$_uid" ]; then
            for _entry in "$sys_tmp_dir"/* "$sys_tmp_dir"/.[!.]* "$sys_tmp_dir"/..?*; do
                [ -e "$_entry" ] || [ -L "$_entry" ] || continue
                case $state in
                    "$_entry"|"$_entry"/*) continue ;;
                esac
                # Only remove entries owned by the runner user, never root-owned runtime files.
                _owner=$(stat -c '%u' "$_entry" 2>/dev/null || printf '')
                [ "$_owner" = "$_uid" ] || continue
                remove_path "$_entry" || _failed=1
            done
        fi
    fi

    # 3. Remove workspace tool caches under $HOME without touching preinstalled image layers.
    for _cache in \
        "$home_dir/.cache" \
        "$home_dir/.npm" \
        "$home_dir/.bun/install/cache" \
        "$home_dir/.cargo/registry" \
        "$home_dir/.cargo/git" \
        "$home_dir/.gradle/caches" \
        "$home_dir/.m2/repository" \
        "$home_dir/go/pkg/mod" \
        "$home_dir/.local/share/pnpm" \
        "$home_dir/.yarn"
    do
        clean_directory_contents "$_cache" || _failed=1
    done

    return "$_failed"
}

guard_level() {
    _used=$1
    if [ "$limit_bytes" -le 0 ]; then
        printf 'ok\n'
        return 0
    fi
    _pct=$((_used * 100 / limit_bytes))
    if [ "$_pct" -ge "$reject_pct" ]; then
        printf 'exceeded\n'
    elif [ "$_pct" -ge "$warn_pct" ]; then
        printf 'warning\n'
    else
        printf 'ok\n'
    fi
}

write_cleanup_state() {
    _outcome=$1
    _post_bytes=$2
    _used_bytes=$3
    _guard=$4
    _dir=${cleanup_file%/*}
    [ -d "$_dir" ] || mkdir -p -- "$_dir" 2>/dev/null || return 0
    _now=$(date +%s 2>/dev/null || printf '0')
    {
        [ -n "$_outcome" ] && printf 'outcome=%s\n' "$_outcome"
        [ -n "$_post_bytes" ] && printf 'post_cleanup_bytes=%s\n' "$_post_bytes"
        printf 'ephemeral_used_bytes=%s\n' "$_used_bytes"
        printf 'ephemeral_limit_bytes=%s\n' "$limit_bytes"
        printf 'disk_guard=%s\n' "$_guard"
        printf 'updated_at=%s\n' "$_now"
    } > "$cleanup_file.tmp" 2>/dev/null && mv "$cleanup_file.tmp" "$cleanup_file" 2>/dev/null || true
    if [ -r "$state/reporter.pid" ]; then
        _pid=
        IFS= read -r _pid < "$state/reporter.pid" 2>/dev/null || true
        case $_pid in ''|*[!0-9]*) ;; *) kill -USR1 "$_pid" 2>/dev/null || true ;; esac
    fi
}

read_existing_cleanup_field() {
    _field=$1
    _val=
    if [ -f "$cleanup_file" ] && [ -r "$cleanup_file" ]; then
        while IFS='=' read -r _k _v || [ -n "$_k" ]; do
            if [ "$_k" = "$_field" ]; then
                _val=$_v
                break
            fi
        done < "$cleanup_file" 2>/dev/null
    fi
    printf '%s\n' "$_val"
}

case $mode in
    --post-job)
        if run_cleanup; then
            outcome=ok
        else
            outcome=failed
            printf 'bunny runner: warning: post-job disk cleanup could not remove all workspace files\n' >&2
        fi
        used=$(measure_ephemeral_bytes)
        guard=$(guard_level "$used")
        write_cleanup_state "$outcome" "$used" "$used" "$guard"
        if [ "$guard" = warning ] || [ "$guard" = exceeded ]; then
            pct=$((used * 100 / limit_bytes))
            printf 'bunny runner: warning: ephemeral disk usage after cleanup is %s%% (%s / %s bytes)\n' "$pct" "$used" "$limit_bytes" >&2
        fi
        # Do not claim another job when the sweep could not free enough space.
        if [ "${MAGICKITES_SUPERVISED_JOB-}" = 1 ] && { [ "$outcome" = failed ] || [ "$guard" = exceeded ]; }; then
            exit 1
        fi
        exit 0
        ;;
    --pre-job)
        used=$(measure_ephemeral_bytes)
        guard=$(guard_level "$used")
        prev_outcome=$(read_existing_cleanup_field outcome)
        prev_post=$(read_existing_cleanup_field post_cleanup_bytes)
        if [ "$guard" = exceeded ]; then
            if run_cleanup; then
                prev_outcome=ok
            else
                prev_outcome=failed
            fi
            used=$(measure_ephemeral_bytes)
            prev_post=$used
            guard=$(guard_level "$used")
        fi
        write_cleanup_state "$prev_outcome" "$prev_post" "$used" "$guard"
        pct=$((used * 100 / limit_bytes))
        if [ "$guard" = exceeded ]; then
            printf 'bunny runner: ephemeral disk usage (%s%%, %s / %s bytes) is at or above %s%% of the 10 GiB limit; refusing job to avoid pod eviction\n' \
                "$pct" "$used" "$limit_bytes" "$reject_pct" >&2
            exit 1
        fi
        if [ "$guard" = warning ]; then
            printf 'bunny runner: warning: ephemeral disk usage is %s%% (%s / %s bytes) before job start\n' "$pct" "$used" "$limit_bytes" >&2
        fi
        exit 0
        ;;
    *)
        printf 'Usage: %s {--post-job|--pre-job}\n' "$0" >&2
        exit 64
        ;;
esac

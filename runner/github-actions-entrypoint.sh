#!/bin/bash
set -euo pipefail

fail() {
    printf 'bunny runner: %s\n' "$1" >&2
    exit 64
}

fail_runtime() {
    printf 'bunny runner: %s\n' "$1" >&2
    exit 1
}

validate_resource_limit() {
    if [[ -n $1 && ! $1 =~ ^[1-9][0-9]{0,8}$ ]]; then
        fail "$2 must be a positive whole number"
    fi
}

read_secret_file() {
    local var_name=$1 file_path=$2 target_var=$3 content=
    if [[ ! -f $file_path || ! -r $file_path ]]; then
        fail "$var_name is not a readable file"
    fi
    content=$(<"$file_path") || fail "could not read $var_name"
    content=${content%"${content##*[![:space:]]}"}
    content=${content#"${content%%[![:space:]]*}"}
    if [[ -z $content ]]; then
        fail "$var_name is empty"
    fi
    printf -v "$target_var" '%s' "$content"
}

runner_dir=${GITHUB_ACTIONS_RUNNER_DIR:-/opt/actions-runner}

case ${1-} in
    -v|--version)
        if [[ -x $runner_dir/bin/Runner.Listener ]]; then
            exec "$runner_dir/bin/Runner.Listener" --version
        elif [[ -x $runner_dir/run.sh ]]; then
            exec "$runner_dir/run.sh" --version
        else
            fail "actions/runner is not installed at $runner_dir"
        fi
        ;;
    -h|--help)
        printf 'Usage: bunny-github-actions-entrypoint [start|--version|--help]\n'
        exit 0
        ;;
    ""|start)
        if (( $# > 1 )); then
            case ${2-} in
                -h|--help)
                    printf 'Usage: bunny-github-actions-entrypoint [start|--version|--help]\n'
                    exit 0
                    ;;
                *)
                    fail "unsupported arguments for github-actions runner mode"
                    ;;
            esac
        fi
        ;;
    *)
        fail "unsupported command for github-actions runner mode (expected start, --version, or --help)"
        ;;
esac

# Capture credentials in non-exported shell variables and scrub the process environment
# immediately so neither helper commands nor job steps can inspect registration secrets.
_gh_token=
_gh_jit_config=

if [[ -n ${GITHUB_ACTIONS_JIT_CONFIG-} && -n ${GITHUB_ACTIONS_JIT_CONFIG_FILE-} ]]; then
    fail "set only one of GITHUB_ACTIONS_JIT_CONFIG or GITHUB_ACTIONS_JIT_CONFIG_FILE"
elif [[ -n ${GITHUB_ACTIONS_JIT_CONFIG-} ]]; then
    _gh_jit_config=$GITHUB_ACTIONS_JIT_CONFIG
elif [[ -n ${GITHUB_ACTIONS_JIT_CONFIG_FILE-} ]]; then
    read_secret_file GITHUB_ACTIONS_JIT_CONFIG_FILE "$GITHUB_ACTIONS_JIT_CONFIG_FILE" _gh_jit_config
fi

if [[ -n ${GITHUB_ACTIONS_TOKEN-} && -n ${GITHUB_ACTIONS_TOKEN_FILE-} ]]; then
    fail "set only one of GITHUB_ACTIONS_TOKEN or GITHUB_ACTIONS_TOKEN_FILE"
elif [[ -n ${GITHUB_ACTIONS_TOKEN-} ]]; then
    _gh_token=$GITHUB_ACTIONS_TOKEN
elif [[ -n ${GITHUB_ACTIONS_TOKEN_FILE-} ]]; then
    read_secret_file GITHUB_ACTIONS_TOKEN_FILE "$GITHUB_ACTIONS_TOKEN_FILE" _gh_token
fi

unset GITHUB_ACTIONS_TOKEN GITHUB_ACTIONS_TOKEN_FILE GITHUB_ACTIONS_JIT_CONFIG GITHUB_ACTIONS_JIT_CONFIG_FILE

if [[ -n $_gh_token && $_gh_token == *[[:cntrl:]]* ]]; then
    fail "GITHUB_ACTIONS_TOKEN must not contain control characters"
fi
if [[ -n $_gh_jit_config && $_gh_jit_config == *[[:cntrl:]]* ]]; then
    fail "GITHUB_ACTIONS_JIT_CONFIG must not contain control characters"
fi

validate_resource_limit "${BK_BUNNY_JOB_CPU_MILLIS-}" "CPU limit in millicores"
validate_resource_limit "${BK_BUNNY_JOB_MEMORY_MIB-}" "memory limit in MiB"

api_url=${GITHUB_API_URL:-https://api.github.com}
api_url=${api_url%/}
if [[ ! $api_url =~ ^https?://[^[:space:]]+$ ]]; then
    fail "GITHUB_API_URL must be a valid http:// or https:// URL"
fi

work_dir=${GITHUB_ACTIONS_WORK_DIR:-/var/lib/buildkite-agent/builds}
if [[ -z $work_dir || $work_dir == *[[:cntrl:]]* ]]; then
    fail "GITHUB_ACTIONS_WORK_DIR must be a valid path"
fi

api_timeout=${GITHUB_ACTIONS_API_TIMEOUT:-30}
if [[ ! $api_timeout =~ ^[1-9][0-9]{0,3}$ ]]; then
    fail "GITHUB_ACTIONS_API_TIMEOUT must be a positive whole number of seconds"
fi

scope=${GITHUB_ACTIONS_SCOPE-}
org=${GITHUB_ACTIONS_ORG-}
repo=${GITHUB_ACTIONS_REPO-}
scope_path=
runner_id=
runner_name=
runner_group_id=${GITHUB_ACTIONS_RUNNER_GROUP_ID:-1}
labels_csv=${GITHUB_ACTIONS_LABELS:-self-hosted,linux,x64,magickites}

resolve_scope_path() {
    case $scope in
        org)
            if [[ -z $org ]]; then
                fail "missing required environment variable: GITHUB_ACTIONS_ORG"
            fi
            if [[ ! $org =~ ^[A-Za-z0-9._-]+$ || $org == "." || $org == ".." ]]; then
                fail "GITHUB_ACTIONS_ORG must be a valid GitHub organization name"
            fi
            scope_path="orgs/$org"
            ;;
        repo)
            if [[ -z $repo ]]; then
                fail "missing required environment variable: GITHUB_ACTIONS_REPO"
            fi
            if [[ ! $repo =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]]; then
                fail "GITHUB_ACTIONS_REPO must be in owner/repo format"
            fi
            local owner=${repo%%/*} name=${repo#*/}
            if [[ $owner == "." || $owner == ".." || $name == "." || $name == ".." ]]; then
                fail "GITHUB_ACTIONS_REPO must be in owner/repo format"
            fi
            scope_path="repos/$repo"
            ;;
        *)
            fail "GITHUB_ACTIONS_SCOPE must be org or repo"
            ;;
    esac
}

if [[ -z $_gh_jit_config ]]; then
    missing=()
    [[ -n $_gh_token ]] || missing+=("GITHUB_ACTIONS_TOKEN")
    [[ -n $scope ]] || missing+=("GITHUB_ACTIONS_SCOPE")
    if (( ${#missing[@]} > 0 )); then
        fail "missing required environment variables: ${missing[*]} (or set GITHUB_ACTIONS_TOKEN_FILE / GITHUB_ACTIONS_JIT_CONFIG)"
    fi
    resolve_scope_path

    if [[ ! $runner_group_id =~ ^[1-9][0-9]*$ ]]; then
        fail "GITHUB_ACTIONS_RUNNER_GROUP_ID must be a positive integer"
    fi

    if [[ -n ${GITHUB_ACTIONS_RUNNER_NAME-} ]]; then
        runner_name=$GITHUB_ACTIONS_RUNNER_NAME
        if (( ${#runner_name} > 64 )); then
            fail "GITHUB_ACTIONS_RUNNER_NAME must be at most 64 characters"
        fi
    else
        default_host=${BUNNYNET_MC_PODID:-$(hostname 2>/dev/null || printf 'runner')}
        runner_name="magickites-${default_host}"
        runner_name=${runner_name:0:64}
    fi
    if [[ -z $runner_name || $runner_name == *[[:cntrl:]]* ]]; then
        fail "GITHUB_ACTIONS_RUNNER_NAME must not be empty or contain control characters"
    fi
    if [[ $labels_csv == *[[:cntrl:]]* ]]; then
        fail "GITHUB_ACTIONS_LABELS must not contain control characters"
    fi
else
    if [[ $_gh_jit_config == *$'\n'* || $_gh_jit_config == *$'\r'* ]]; then
        fail "GITHUB_ACTIONS_JIT_CONFIG must be a single-line encoded value"
    fi
    if [[ -n ${GITHUB_ACTIONS_RUNNER_ID-} ]]; then
        if [[ ! ${GITHUB_ACTIONS_RUNNER_ID} =~ ^[1-9][0-9]*$ ]]; then
            fail "GITHUB_ACTIONS_RUNNER_ID must be a positive integer"
        fi
        runner_id=${GITHUB_ACTIONS_RUNNER_ID}
    fi
    if [[ -n $scope ]]; then
        resolve_scope_path
    fi
fi

runner_pid=
caught_signal=
forwarded_signal=false
deregistered=false
cleaned_up=false

# shellcheck disable=SC2317,SC2329 # invoked indirectly via trap
on_signal() {
    local sig=$1
    if [[ -z $caught_signal ]]; then
        caught_signal=$sig
    fi
    if [[ -n $runner_pid ]]; then
        forwarded_signal=true
        kill "-$sig" "$runner_pid" 2>/dev/null || true
    fi
}

trap 'on_signal TERM' TERM
trap 'on_signal INT' INT

# Actions resolves relative work folders against its installation. Do not
# allow a relative cleanup target to reach the installation itself or its parent.
if [[ $work_dir != /* ]]; then
    install_dir=$(realpath -- "$runner_dir") || fail "invalid Actions runner directory"
    work_dir=$(realpath -m -- "$install_dir/$work_dir") || fail "invalid Actions work directory"
    [[ $work_dir == "$install_dir/"* ]] || fail "relative Actions work directory must stay under the runner"
fi

run_disk_cleanup() {
    BK_BUNNY_BUILDS_DIR="${BK_BUNNY_BUILDS_DIR:-$work_dir}" \
        "${BUNNY_CLEANUP_SCRIPT:-/usr/local/bin/bunny-cleanup-job}" "$1"
}

# A pre-job sweep can empty the job temp directory. Run it before staging
# the supervised listener or requesting a manual registration.
[[ -x $runner_dir/run.sh ]] || fail "actions/runner executable not found at $runner_dir/run.sh"
run_disk_cleanup --pre-job || exit 1
[[ -z $caught_signal ]] || exit 0

if [[ ${MAGICKITES_SUPERVISED_JOB-} == 1 ]]; then
    # The listener writes JIT files next to bin/. Keep the image read-only
    # and dispose of the registration even if run.sh is killed mid-job.
    job_tmp=${BK_BUNNY_JOB_TMP_DIR:-${BK_BUNNY_TMP_DIR:-/var/lib/buildkite-agent/tmp}/job}
    mkdir -p -- "$job_tmp"
    chmod 0700 -- "$job_tmp"
    scratch=$(mktemp -d -- "$job_tmp/actions.XXXXXXXX")
    cp -R --reflink=auto -- "$runner_dir"/{bin,run.sh,run-helper.sh.template} "$scratch/"
    ln -s -- "$runner_dir/externals" "$scratch/externals"
    runner_dir=$scratch
fi
run_sh="$runner_dir/run.sh"

register_jit_runner() {
    local py_register reg_out reg_rc=0
    py_register='
import json, re, sys, urllib.error, urllib.request

api_url, scope_path, name, group_id_raw, labels_csv, work_folder, timeout_raw = sys.argv[1:8]
token = sys.stdin.readline().rstrip("\r\n")
if not token:
    sys.stderr.write("bunny runner: missing GitHub Actions registration token\n")
    sys.exit(64)

labels = [part.strip() for part in labels_csv.split(",") if part.strip()]
if not labels:
    sys.stderr.write("bunny runner: GITHUB_ACTIONS_LABELS must contain at least one non-empty label\n")
    sys.exit(64)

def redact(text, secrets):
    out = str(text)
    for secret in secrets:
        if secret:
            out = out.replace(secret, "[REDACTED]")
    out = re.sub(r"(?i)\bauthorization\s*[:=]\s*(?:(?:bearer|token)\s+)?\S+", "[REDACTED]", out)
    out = re.sub(r"(?i)\b(?:bearer|token)\s+\S+", "[REDACTED]", out)
    return out

payload = json.dumps({
    "name": name,
    "runner_group_id": int(group_id_raw),
    "labels": labels,
    "work_folder": work_folder,
}).encode("utf-8")

url = f"{api_url}/{scope_path}/actions/runners/generate-jitconfig"
req = urllib.request.Request(
    url,
    data=payload,
    method="POST",
    headers={
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "magickites-runner",
    },
)

try:
    with urllib.request.urlopen(req, timeout=int(timeout_raw)) as resp:
        status = getattr(resp, "status", resp.getcode())
        raw_body = resp.read(1024 * 1024)
except urllib.error.HTTPError as exc:
    detail = ""
    try:
        err_body = exc.read(4096).decode("utf-8", errors="replace")
        parsed_err = json.loads(err_body)
        if isinstance(parsed_err, dict) and isinstance(parsed_err.get("message"), str):
            detail = parsed_err["message"]
    except Exception:
        detail = ""
    detail = redact(detail, [token]).strip()
    if len(detail) > 200:
        detail = detail[:200] + "..."
    if detail:
        sys.stderr.write(f"bunny runner: GitHub Actions JIT registration failed with HTTP {exc.code}: {detail}\n")
    else:
        sys.stderr.write(f"bunny runner: GitHub Actions JIT registration failed with HTTP {exc.code}\n")
    sys.exit(1)
except (urllib.error.URLError, TimeoutError, OSError) as exc:
    reason = getattr(exc, "reason", exc)
    sys.stderr.write(f"bunny runner: GitHub Actions JIT registration request failed: {redact(reason, [token])}\n")
    sys.exit(1)

if status < 200 or status >= 300:
    sys.stderr.write(f"bunny runner: GitHub Actions JIT registration failed with HTTP {status}\n")
    sys.exit(1)

try:
    data = json.loads(raw_body.decode("utf-8"))
except (UnicodeDecodeError, ValueError):
    sys.stderr.write("bunny runner: GitHub Actions JIT registration returned invalid JSON\n")
    sys.exit(1)

if not isinstance(data, dict):
    sys.stderr.write("bunny runner: GitHub Actions JIT registration returned an unexpected JSON payload\n")
    sys.exit(1)

runner_obj = data.get("runner")
encoded = data.get("encoded_jit_config")
runner_id = runner_obj.get("id") if isinstance(runner_obj, dict) else None

if (
    not isinstance(runner_id, int)
    or isinstance(runner_id, bool)
    or runner_id <= 0
    or not isinstance(encoded, str)
    or not encoded.strip()
    or "\n" in encoded
    or "\r" in encoded
):
    sys.stderr.write("bunny runner: GitHub Actions JIT registration response missing runner.id or encoded_jit_config\n")
    sys.exit(1)

sys.stdout.write(f"{runner_id}\n{encoded}\n")
'
    # Token flows over an in-memory kernel pipe via bash builtin printf (never argv or disk).
    if reg_out=$(printf '%s\n' "$_gh_token" | python3 -I -c "$py_register" \
        "$api_url" "$scope_path" "$runner_name" "$runner_group_id" "$labels_csv" "$work_dir" "$api_timeout"); then
        reg_rc=0
    else
        reg_rc=$?
    fi
    if (( reg_rc != 0 )); then
        exit "$reg_rc"
    fi

    runner_id=${reg_out%%$'\n'*}
    _gh_jit_config=${reg_out#*$'\n'}
    unset reg_out
    if [[ ! $runner_id =~ ^[1-9][0-9]*$ || -z $_gh_jit_config || $_gh_jit_config == *$'\n'* ]]; then
        fail_runtime "GitHub Actions JIT registration returned malformed runner metadata"
    fi
}

deregister_runner() {
    if $deregistered || [[ -z $runner_id || -z $_gh_token || -z $scope_path ]]; then
        return 0
    fi
    deregistered=true

    local py_delete
    py_delete='
import json, re, sys, urllib.error, urllib.request

api_url, scope_path, runner_id, timeout_raw = sys.argv[1:5]
token = sys.stdin.readline().rstrip("\r\n")
if not token:
    sys.exit(0)

def redact(text, secrets):
    out = str(text)
    for secret in secrets:
        if secret:
            out = out.replace(secret, "[REDACTED]")
    out = re.sub(r"(?i)\bauthorization\s*[:=]\s*(?:(?:bearer|token)\s+)?\S+", "[REDACTED]", out)
    out = re.sub(r"(?i)\b(?:bearer|token)\s+\S+", "[REDACTED]", out)
    return out

url = f"{api_url}/{scope_path}/actions/runners/{runner_id}"
req = urllib.request.Request(
    url,
    method="DELETE",
    headers={
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "magickites-runner",
    },
)

try:
    with urllib.request.urlopen(req, timeout=int(timeout_raw)) as resp:
        resp.read(256)
except urllib.error.HTTPError as exc:
    if exc.code == 404:
        sys.exit(0)
    detail = ""
    try:
        err_body = exc.read(4096).decode("utf-8", errors="replace")
        parsed_err = json.loads(err_body)
        if isinstance(parsed_err, dict) and isinstance(parsed_err.get("message"), str):
            detail = parsed_err["message"]
    except Exception:
        detail = ""
    detail = redact(detail, [token]).strip()
    if len(detail) > 200:
        detail = detail[:200] + "..."
    if detail:
        sys.stderr.write(f"bunny runner: warning: failed to remove GitHub Actions runner registration (HTTP {exc.code}: {detail})\n")
    else:
        sys.stderr.write(f"bunny runner: warning: failed to remove GitHub Actions runner registration (HTTP {exc.code})\n")
except (urllib.error.URLError, TimeoutError, OSError) as exc:
    reason = getattr(exc, "reason", exc)
    sys.stderr.write(f"bunny runner: warning: failed to remove GitHub Actions runner registration: {redact(reason, [token])}\n")
'
    printf '%s\n' "$_gh_token" | python3 -I -c "$py_delete" \
        "$api_url" "$scope_path" "$runner_id" "$api_timeout" || true
}

run_post_job_cleanup() {
    # Supervised orders are cleaned after the wrapper exits, even if it was killed.
    if $cleaned_up || [[ ${MAGICKITES_SUPERVISED_JOB-} == 1 ]]; then
        return 0
    fi
    cleaned_up=true

    run_disk_cleanup --post-job ||
        printf 'bunny runner: warning: post-job cleanup exited with status %s\n' "$?" >&2
}

mkdir -p -- "$work_dir" || fail_runtime "could not create GitHub Actions work directory"

if [[ -z $caught_signal && -z $_gh_jit_config ]]; then
    register_jit_runner
fi

if [[ -n $caught_signal ]]; then
    deregister_runner
    run_post_job_cleanup
    exit 0
fi

runner_cmd=("$run_sh" --jitconfig "$_gh_jit_config")
cpu_limit=${BK_BUNNY_JOB_CPU_MILLIS-}
memory_limit=${BK_BUNNY_JOB_MEMORY_MIB-}
if [[ -n $cpu_limit || -n $memory_limit ]]; then
    limit_job=${BUNNY_LIMIT_JOB:-/usr/local/bin/bunny-limit-job}
    if [[ -x $limit_job ]]; then
        sup_args=()
        if [[ -n $cpu_limit ]]; then sup_args+=(--cpu-millis "$cpu_limit"); fi
        if [[ -n $memory_limit ]]; then sup_args+=(--memory-mib "$memory_limit"); fi
        runner_cmd=("$limit_job" "${sup_args[@]}" -- "${runner_cmd[@]}")
    else
        printf 'bunny runner: warning: configured native job resource limit could not be enforced (job limit supervisor unavailable)\n' >&2
    fi
fi

# Enable upstream actions/runner's manual signal trap (runWithManualTrap in run.sh)
# so SIGTERM/SIGINT sent to run.sh is forwarded via kill -INT -$PID to run-helper.sh
# and bin/Runner.Listener, and run.sh waits for the listener process tree to exit
# before returning.
export RUNNER_MANUALLY_TRAP_SIG=1

# Non-interactive bash sets SIGINT/SIGQUIT to SIG_IGN for background jobs; restore
# default dispositions before exec so actions/runner receives forwarded SIGINT cleanly.
python3 -I -c '
import os, signal, sys
signal.signal(signal.SIGINT, signal.SIG_DFL)
signal.signal(signal.SIGQUIT, signal.SIG_DFL)
os.execvp(sys.argv[1], sys.argv[1:])
' "${runner_cmd[@]}" &
runner_pid=$!
unset _gh_jit_config runner_cmd

# Close the race window if a signal arrived between the pre-launch check and runner_pid=$!.
if [[ -n $caught_signal ]] && ! $forwarded_signal; then
    forwarded_signal=true
    kill "-$caught_signal" "$runner_pid" 2>/dev/null || true
fi

runner_rc=0
while kill -0 "$runner_pid" 2>/dev/null; do
    if wait "$runner_pid"; then
        runner_rc=0
        break
    else
        runner_rc=$?
        if ! kill -0 "$runner_pid" 2>/dev/null; then
            break
        fi
    fi
done
runner_pid=

if [[ -n $caught_signal ]]; then
    deregister_runner
    run_post_job_cleanup
    exit 0
fi

run_post_job_cleanup
exit "$runner_rc"

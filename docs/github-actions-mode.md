# GitHub Actions runner mode (just-in-time registration)

Choose the execution mode with `RUNNER_MODE`.

- `RUNNER_MODE=buildkite` (default) — runs the Buildkite agent entrypoint unchanged.
- `RUNNER_MODE=github-actions` — registers an ephemeral self-hosted GitHub Actions
  runner using GitHub's just-in-time (JIT) registration API, runs a single job,
  cleans up ephemeral workspace state, and exits.
- [`RUNNER_MODE=supervised`](supervised-runner.md) accepts one manager-issued work
  order at a time. For manager-driven GitHub and shared pools, follow
  [Direct GitHub Actions routing alongside Buildkite](github-actions-routing.md).

Any unrecognized `RUNNER_MODE` value is rejected immediately with exit code `64`.

## Manager job reconciliation

The manager holding the lease polls repositories enabled in the GitHub App
settings when it acquires the lease. It checks active repositories about once
a minute and idle ones every five minutes. No additional environment variables
are required. Buildkite polling runs independently.

The manager revalidates queued and in-progress run lists and reads each
attempt's jobs even when the run list is unchanged. When a job disappears
from both lists, the manager checks it directly. If only that job returns
404, the manager keeps its last status and delays the next direct check by
15 minutes. The repository scan can still succeed. Jobs waiting for approval
use a five-minute interval and do not keep an otherwise idle repository active.

The manager expires jobs still queued after 24 hours at the end of the poll
cycle, even if a scan failed or GitHub throttled the installation. A late
start can correct a local expiry. A confirmed completion stays terminal.
The queue timeout does not apply to [approval waits](https://docs.github.com/en/actions/reference/limits).
Polling uses the same ledger as signed webhooks and does not dispatch jobs.

Each installation has a local budget of 60 units, replenished at one unit
per second. Requests cost one unit, except for [authenticated conditional
reads](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#use-conditional-requests)
that return 304. Those cost a quarter unit to limit bursts. GitHub retry and
reset times take precedence.

A five-minute interval provides 300 units in steady state. Two run-list
reads per idle repository allow up to 150 repositories with full responses
or 600 with only 304s, before token requests, job reads and network delays.
A fleet warning appears after 15 minutes without a successful scan. Check
how many repositories share the installation, App access and API limits.
A successful scan clears the warning.

## `github-actions-runner` image target

The multi-stage [`runner/Dockerfile`](../runner/Dockerfile) includes a
`github-actions-runner` target built directly on `base`. It keeps the shared
non-root `buildkite-agent` user (`uid 10001`), base utilities, entrypoint
wrapper, disk guard and cleanup, and job resource limit supervisor, and adds:

- **Pinned `actions/runner`:** `2.339.0` (Linux x64, SHA256-verified from
  [`runner/versions.env`](../runner/versions.env)) installed read-only under
  `/opt/actions-runner` with writable `/opt/actions-runner/run-helper.sh`,
  `/opt/actions-runner/_diag`, `/opt/actions-runner/_work`, and
  `/var/lib/buildkite-agent/builds`
- **Ubuntu 24.04 `.NET` runtime dependencies:** `libicu74`, `libkrb5-3`,
  `libssl3t64`, `libstdc++6`, `zlib1g`
- **Default environment:** `RUNNER_MODE=github-actions`,
  `GITHUB_ACTIONS_RUNNER_DIR=/opt/actions-runner`,
  `GITHUB_ACTIONS_WORK_DIR=/var/lib/buildkite-agent/builds`

Build and smoke-test the image locally from the repository root:

```sh
docker buildx build --platform linux/amd64 --target github-actions-runner \
  --build-arg RUNNER_RELEASE=0.1.0-gha.1 \
  --tag registry.example.org/ci/runner-gha:0.1.0-gha.1 \
  --load -f runner/Dockerfile .

bash runner/smoke-image.sh github-actions-runner
```

The `github-actions-runner` image still contains the Buildkite agent binary and
can switch back to Buildkite mode by setting `RUNNER_MODE=buildkite`.

## Pullfrog on a managed GitHub pool

Use the `github-actions-runner` image above. The shared image it builds on has
the GitHub CLI (`gh`), Git, curl, jq, CA certificates, tar and gzip, installs
Node 24 with `npm` and `npx` on first use, and runs without `sudo`. Publish the image and
pin its Linux AMD64 digest in a [supervised pool](supervised-runner.md#managed-pools).

Enable your repository in **Settings → GitHub App**. In the pool’s **Settings → Routing**,
assign the pool the same [labels](../apps/web/README.md#github-pool-routing)
as the job. Comment, review and dispatch workflows all arrive as ordinary
`workflow_job` events. A job can occupy a runner for the full
`timeout-minutes` (65 here). Give long runs a dedicated pool and label
if they would delay light jobs.

For a fork PR, [Contributors only](supervised-runner.md#fork-policy-and-approvals)
allows a verified owner’s comment or review even when someone else opened
the PR. **Block forks** holds jobs with a fork or unknown head. The example’s
`magickites-issue-*` label lets it
[verify the commented PR](github-actions-routing.md#comment-workflows-under-block-forks).
Keep GitHub’s own approvals in place and restrict the pool to trusted workflows.

After [setting up Pullfrog](https://github.com/pullfrog/pullfrog#readme),
put this example on the default branch in `.github/workflows/pullfrog.yml`.
Replace `octocat/hello-world` and the labels. In this personally owned
repository, the owner can comment `@pullfrog review` on a PR to request a
review. The job checks out the trusted default branch and gives the action
a fixed request with the PR number.

```yaml
name: Pullfrog
on:
  issue_comment:
    types: [created]

jobs:
  pullfrog:
    if: >-
      github.repository == 'octocat/hello-world' &&
      github.event.issue.pull_request &&
      github.run_attempt == 1 &&
      github.event.comment.user.id == github.event.repository.owner.id &&
      github.event.comment.body == '@pullfrog review'
    runs-on:
      [
        self-hosted,
        linux,
        x64,
        magickites,
        "magickites-issue-${{ github.event.issue.number }}",
      ]
    timeout-minutes: 65
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ github.event.repository.default_branch }}
          persist-credentials: false
      - uses: pullfrog/pullfrog@9eb4e93d38160a21b0e85b759ab8ea9fecaf5e58 # v0.1.138
        with:
          prompt: Review pull request ${{ github.event.issue.number }} and post your findings there.
          push: disabled
          shell: restricted
```

The action uses the job’s GitHub token and OIDC. This example uses Pullfrog’s
encrypted credential store. If you use GitHub Actions secrets, pass provider
keys only to the action step. Keep workflow secrets and model keys out of
MagicKites settings, runner configuration and logs.

Allow outbound HTTPS (TCP 443) to the manager and
[GitHub’s runner endpoints](https://docs.github.com/en/actions/reference/runners/self-hosted-runners#communication),
including `github.com`, `api.github.com`, `codeload.github.com`,
`*.actions.githubusercontent.com`, `results-receiver.actions.githubusercontent.com`
and `*.blob.core.windows.net`. Include Pullfrog (`pullfrog.com` and
`uploads.pullfrog.com`), `registry.npmjs.org` for its CLI, your agent’s
download hosts and the configured model provider APIs.

## Configuration

### Mode 1: In-container JIT registration (token + scope)

Provide a GitHub Personal Access Token or GitHub App installation token with
self-hosted runner management permission (`Administration: write` for repository
scope or `Self-hosted runners: write` for organization scope) via an environment
variable or a mounted secret file:

| Variable                         | Required                                 | Default                            | Description                                                                                                                                                    |
| -------------------------------- | ---------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RUNNER_MODE`                    | Yes (default on `github-actions-runner`) | `buildkite`                        | Set to `github-actions` to enable GitHub Actions JIT mode.                                                                                                     |
| `GITHUB_ACTIONS_TOKEN`           | One of token or `*_FILE`                 | —                                  | GitHub PAT or installation token used to mint a JIT config and remove the runner on termination.                                                               |
| `GITHUB_ACTIONS_TOKEN_FILE`      | One of token or `*_FILE`                 | —                                  | Path to a readable file containing the token (leading/trailing whitespace is stripped). Set only one of `GITHUB_ACTIONS_TOKEN` or `GITHUB_ACTIONS_TOKEN_FILE`. |
| `GITHUB_ACTIONS_SCOPE`           | Yes                                      | —                                  | Registration scope: `org` or `repo`.                                                                                                                           |
| `GITHUB_ACTIONS_ORG`             | When scope is `org`                      | —                                  | Target GitHub organization login (calls `/orgs/{org}/actions/runners/...`).                                                                                    |
| `GITHUB_ACTIONS_REPO`            | When scope is `repo`                     | —                                  | Target repository in `owner/repo` format (calls `/repos/{owner}/{repo}/actions/runners/...`).                                                                  |
| `GITHUB_API_URL`                 | No                                       | `https://api.github.com`           | Base URL for the GitHub REST API (override for GitHub Enterprise Server or local testing).                                                                     |
| `GITHUB_ACTIONS_RUNNER_NAME`     | No                                       | `magickites-<pod-or-host>`         | Runner name registered with GitHub (up to 64 characters).                                                                                                      |
| `GITHUB_ACTIONS_LABELS`          | No                                       | `self-hosted,linux,x64,magickites` | Comma-separated runner labels applied to the JIT registration.                                                                                                 |
| `GITHUB_ACTIONS_RUNNER_GROUP_ID` | No                                       | `1`                                | Positive integer runner group ID.                                                                                                                              |
| `GITHUB_ACTIONS_WORK_DIR`        | No                                       | `/var/lib/buildkite-agent/builds`  | Working directory passed as `work_folder` and cleaned by `cleanup-job.sh` after the job.                                                                       |
| `GITHUB_ACTIONS_API_TIMEOUT`     | No                                       | `30`                               | Timeout in seconds for GitHub API registration and removal calls.                                                                                              |
| `BK_BUNNY_JOB_CPU_MILLIS`        | No                                       | Unset                              | Optional CPU limit in millicores enforced through `bunny-limit-job`.                                                                                           |
| `BK_BUNNY_JOB_MEMORY_MIB`        | No                                       | Unset                              | Optional memory limit in MiB enforced through `bunny-limit-job`.                                                                                               |

Example container environment for an organization-scoped runner:

```dotenv
RUNNER_MODE=github-actions
GITHUB_ACTIONS_SCOPE=org
GITHUB_ACTIONS_ORG=example-org
GITHUB_ACTIONS_TOKEN_FILE=/run/secrets/github_actions_token
GITHUB_ACTIONS_LABELS=self-hosted,linux,x64,magickites
```

Example container environment for a repository-scoped runner:

```dotenv
RUNNER_MODE=github-actions
GITHUB_ACTIONS_SCOPE=repo
GITHUB_ACTIONS_REPO=octocat/hello-world
GITHUB_ACTIONS_TOKEN=<scoped-installation-token>
```

### Mode 2: Pre-minted JIT config

When an upstream controller or orchestrator mints the JIT configuration before
starting the container, pass the encoded config directly without giving the
container a GitHub API token:

| Variable                         | Required                      | Description                                                                                                                    |
| -------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `GITHUB_ACTIONS_JIT_CONFIG`      | One of JIT config or `*_FILE` | Pre-encoded JIT configuration string returned by `generate-jitconfig`.                                                         |
| `GITHUB_ACTIONS_JIT_CONFIG_FILE` | One of JIT config or `*_FILE` | Path to a readable file containing the pre-encoded JIT configuration.                                                          |
| `GITHUB_ACTIONS_RUNNER_ID`       | No                            | Optional numeric runner ID (paired with token + scope) if you also want the container to call `DELETE` on termination signals. |

## Ephemeral one-job lifecycle

1. **Validate configuration:** The entrypoint checks `RUNNER_MODE`, credentials,
   scope, labels, runner group ID, resource limits, and `/opt/actions-runner/run.sh`
   before making any GitHub API call. Invalid or missing settings exit `64`
   immediately. Before registration or listener setup, the disk guard clears
   stale work if needed. If usage stays at or above the rejection threshold
   (90% by default), the runner refuses the job. A supervised runner that
   remains over the threshold after cleanup stops accepting work.
2. **Request JIT config:** When no pre-minted JIT config is provided, the
   entrypoint calls:
   - Organization scope: `POST ${GITHUB_API_URL}/orgs/${GITHUB_ACTIONS_ORG}/actions/runners/generate-jitconfig`
   - Repository scope: `POST ${GITHUB_API_URL}/repos/${GITHUB_ACTIONS_REPO}/actions/runners/generate-jitconfig`
     with JSON `{ name, runner_group_id, labels, work_folder }` and validates the
     returned `runner.id` and `encoded_jit_config`. Any HTTP error, invalid JSON,
     or missing field prints a redacted diagnostic to stderr and exits non-zero
     without starting `actions/runner`.
3. **Run one job:** The entrypoint launches
   `/opt/actions-runner/run.sh --jitconfig <encoded_jit_config>` (wrapped with
   `bunny-limit-job` when `BK_BUNNY_JOB_CPU_MILLIS` or `BK_BUNNY_JOB_MEMORY_MIB`
   is set). Because JIT runners are ephemeral by design in GitHub Actions, the
   runner executes at most one job and then exits.
4. **Post-job cleanup:** After `actions/runner` finishes, the entrypoint runs
   `/usr/local/bin/bunny-cleanup-job --post-job` against
   `GITHUB_ACTIONS_WORK_DIR`, job temp directories, and user workspace caches,
   then exits with the runner's exit code.

## Signal handling and deregistration

When the container receives `SIGTERM` or `SIGINT` (for example during a Bunny
Magic Containers scale-down or replacement):

1. The entrypoint exports `RUNNER_MANUALLY_TRAP_SIG=1` when launching
   `run.sh` so upstream `run.sh` traps `SIGTERM`/`SIGINT`, forwards `SIGINT` to
   the `run-helper.sh` and `bin/Runner.Listener` process group (`kill -INT -$PID`),
   and waits for the listener process tree to stop before exiting.
2. Only after the entire runner process tree has exited, if the entrypoint
   registered the runner (or received a runner ID alongside credentials), it
   removes the registration via:
   - `DELETE ${GITHUB_API_URL}/orgs/${GITHUB_ACTIONS_ORG}/actions/runners/${RUNNER_ID}`
   - `DELETE ${GITHUB_API_URL}/repos/${GITHUB_ACTIONS_REPO}/actions/runners/${RUNNER_ID}`
     (`404 Not Found` is treated as already removed.)
3. It runs `/usr/local/bin/bunny-cleanup-job --post-job` and exits `0`.

## Security boundaries

- **Non-root execution:** `actions/runner` and all workflow steps execute as the
  unprivileged `buildkite-agent` user (`uid 10001`). Runner binaries under
  `/opt/actions-runner` and `/usr/local/bin/bunny-*` stay read-only.
- **Registration token isolation vs. upstream `--jitconfig` argv:**
  `GITHUB_ACTIONS_TOKEN`, `GITHUB_ACTIONS_TOKEN_FILE`,
  `GITHUB_ACTIONS_JIT_CONFIG`, and `GITHUB_ACTIONS_JIT_CONFIG_FILE` are
  scrubbed from the environment before starting `actions/runner`, and API
  tokens pass to the Python HTTP helper over an in-memory stdin pipe rather
  than command-line arguments or temporary files. However, upstream
  `actions/runner` receives its short-lived single-job `encoded_jit_config` on
  argv (`run.sh --jitconfig <encoded_jit_config>`), so same-UID workflow steps
  can read it from `/proc/<pid>/cmdline` while the runner process is alive.
- **Redacted diagnostics:** Tokens, `Authorization` / `Bearer` headers, and
  `encoded_jit_config` values are never logged to stdout or stderr on success or
  failure; API error messages are scrubbed before output.
- **Trusted workloads:** As with Buildkite mode, Bunny Magic Containers provide
  no local Docker daemon and enforce a fixed 10 GiB per-container temporary disk
  limit. Review [Bunny runner limits](runner-limits.md) and
  the [shared runner image](runner-image.md) before sizing workloads.

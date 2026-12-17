# Supervised runner

`RUNNER_MODE=supervised` runs one manager-issued order at a time.

For GitHub App setup and pool configuration, see
[Direct GitHub Actions routing alongside Buildkite](github-actions-routing.md).

## Managed pools

For GitHub or shared pools, build and publish
[`github-actions-runner`](github-actions-mode.md#github-actions-runner-image-target).
It also runs [Pullfrog](github-actions-mode.md#pullfrog-on-a-managed-github-pool)
workflows, which need Node 24 and the GitHub CLI. Pin the image’s
Linux AMD64 digest in the pool before enabling writes. The manager preserves your
registry and pin. The supervised entrypoint checks for the Actions listener
before renewing its bootstrap credential. Configure the canonical HTTPS
manager URL and [proxy authentication](managed-deployment.md#troubleshoot-runner-telemetry)
if TLS terminates upstream. Upgrade all eligible managers before switching.
Leave room under the pool, fleet and app limits for one replacement.
The manager replaces legacy shared agents individually when idle, after
the new supervisor checks in. Buildkite pools keep their usual startup,
queue metrics and registration-based drain.

Queue scaling counts eligible waiting, reserved and running work once per
job. Shared pools refresh the Buildkite snapshot even at zero runners.
Signed webhook events and changes from polling wake the control loop.
Approval holds and queued jobs cancelled before pickup contribute no demand.
The pool can reach zero after the queue and runners stay idle together for
the configured interval. Schedules, budgets and capacity limits still apply.

A supervisor checks in by renewing its credential. A draining runner can
finish its current order but cannot receive another. GitHub handles a
running cancellation and the supervisor reports the exit. Claims expire
even when no runner polls. Confirmed app loss settles running work locally
and releases unstarted reservations. The manager removes stale and
undelivered registrations using the GitHub runner IDs it created, with
[repository Administration write permission](https://docs.github.com/en/rest/actions/self-hosted-runners#delete-a-self-hosted-runner-from-a-repository).
Cleanup waits for repository access if the installation is suspended or
the repository is disabled.

## Choosing a job

A GitHub pool serves jobs from its enabled repositories. A shared pool also
includes Buildkite jobs from the Jobs page’s live snapshot. Use a dedicated
queue key. The manager considers scheduled commands with that queue alone
or an empty list of rules for the default queue. An ambiguous queue or an
extra agent tag constraint prevents direct acquisition. The Buildkite API
token needs GraphQL access and `write_clusters` to read jobs and create
[queue-restricted tokens](https://buildkite.com/docs/apis/rest-api/clusters/agent-tokens).
The manager gives each order its own token expiring in about 11 minutes.

By default the manager chooses the oldest eligible job by GitHub creation time
or Buildkite runnable time (creation time if absent), then first receipt.
[Optional queue priority](../apps/web/README.md#queue-priority) applies before
these tie breakers. The receipt survives retries. Only the lease holder can assign
work with writes enabled. It checks the runner and job again after contacting
the provider. If token creation or JIT registration fails, the manager skips
that receipt for 30 seconds. Other eligible jobs can proceed. The failed
job keeps its arrival time when the delay ends.

An unanswered order expires after 60 seconds. The supervisor’s launch
report starts the Buildkite heartbeat. For GitHub, the first launch report
allows 120 seconds for pickup and confirmation by workflow event or polling.
Repeated launch reports and heartbeats cannot extend this deadline until
GitHub confirms which job started. If confirmation never arrives, the
supervisor stops the listener when the manager refuses its next report.
The manager matches its runner name and returns a displaced job to its
original place. A late completion can still populate job history.

**Best-effort FIFO** is the default. GitHub may select a different job
matching the same runner in the same repository. **Strict FIFO** requires
all workflows targeting these runners to include one unique label per job.
In the pool’s **Settings → Routing**, turn on **Strict FIFO** for
the pool and save. Include the ordinary configured labels plus a unique
label in each workflow. For a single test job, use this pattern.

```yaml
runs-on:
  [
    self-hosted,
    linux,
    x64,
    magickites,
    "magickites-job-${{ github.run_id }}-${{ github.run_attempt }}-test",
  ]
```

Use a distinct suffix for every job and matrix entry. Leave room for this
label within GitHub’s 100-label limit. The manager withholds ambiguous
registrations, including a strict job that another known queued job could
take. GitHub matches any workflow asking for a subset of the offered labels,
so an unlabelled workflow arriving later can still interfere. Restrict these
runners to trusted repositories and workflows.

### Fork policy and approvals

In **Settings → GitHub App**, explicitly enable each repository. New
repositories start disabled, including public ones. A change in visibility
disables the repository and clears its override. Use **Pool routing → Fork
policy** to choose a policy for a GitHub or shared pool. A repository override
takes precedence over the pool setting. With both unset, private repositories
use **Contributors only** and public repositories use **Block forks**.

| Policy            | Who can run                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| Block forks       | Only jobs with a known base-repository head. An unknown PR head stays blocked.                   |
| Contributors only | A verified owner, member or collaborator, including a qualifying comment author on a fork PR.    |
| Require approval  | A verified contributor on a known base-repository job runs directly. Other jobs need a decision. |
| Allow all         | Any job with complete run metadata, subject to the ordinary queue and GitHub checks.             |

Self-hosted runners can execute untrusted code. Read GitHub’s [secure use
guidance](https://docs.github.com/en/actions/reference/security/secure-use)
before enabling public repositories. Keep GitHub's own fork approvals enabled.

The manager looks up the [workflow run attempt](https://docs.github.com/en/rest/actions/workflow-runs)
with Actions read access. For pull requests it uses the linked PR author and
head repository. Grant the App **Pull requests → Read-only** so it can look up
the author when the run includes only the PR number. If GitHub omits the link
on a `pull_request` run, the manager [filters the base repository's pull requests
by head owner and branch](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests).
If either field is unavailable, it checks [pull requests associated with the
commit](https://docs.github.com/en/rest/commits/commits#list-pull-requests-associated-with-a-commit).
The manager checks the base and head repositories, head SHA and, when supplied,
head branch before counting matches. It accepts exactly one match on a complete
result page. Ambiguous or paginated results leave the author unknown.

**Contributors only** allows verified owners, members and
collaborators. It blocks everyone else, including known outside contributors
and unknown authors. **Require approval** holds every fork for a decision,
including forks from known members.

For comments and reviews the manager uses the author and association when
supplied, or the original
[run actor](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts)
when GitHub omits the comment or review. A rerun does not promote the person
who requested it to original author. An `issue_comment` run counts as a base
job only with a [`magickites-issue-*` label](github-actions-routing.md#comment-workflows-under-block-forks)
naming a base-repository pull request. For an identified actor without an
association, the manager checks [repository collaborator status](https://docs.github.com/en/rest/collaborators/collaborators)
with Metadata read access on the same repository. A 404 counts as a
non-contributor. Temporary lookup failures keep the job in verification while
the manager retries with backoff. Push, schedule and manual dispatch events
on the repository count as base jobs.

Open **Jobs → Approvals** to inspect the reason and follow the job link
before deciding. A manager or admin for the matching pool can approve or reject
a pending job when writes are enabled. The manager records the account ID and
time. An approval applies only to that job and pool. Rejection permanently
denies the job a MagicKites runner. GitHub's own waiting state cannot be
overridden here. The job must first reach GitHub's queued state.

### When a queued workflow blocks a runner

GitHub chooses the job for each registration. A queued `pull_request` job
can take a runner whose labels satisfy all of its requirements, even when
the manager intended it for a push. The manager withholds those
registrations while an overlapping job is held in the same repository. A job
asking only for `self-hosted` can therefore idle every matching GitHub
runner until that job leaves the queue. The manager does not cancel it.
Other repositories, disjoint label sets and eligible Buildkite jobs can
still run.

Check the repository’s Actions queue for overlapping requirements. Cancel
the held workflow in GitHub if appropriate, or let it finish on another
eligible runner. The next completion event or polling update clears the
hold. **Jobs** names the held job, the jobs it holds and their overlapping
labels, with links to each in GitHub. Dismissing it there only denies it a
MagicKites runner. For future runs, give pull requests a distinct required label that
these runners do not offer. A comment job’s issue label already does this.
A strict label alone cannot exclude a workflow asking only for the ordinary
labels.

Best-effort pools also hold jobs requesting a reserved `magickites-job-*`
label. Remove it from those workflows or enable strict mode after every
matching workflow has adopted a unique per-job label.

## Launch contract

Use the `github-actions-runner` target, which contains both agents, with the
default `start` command and a single runner per app. Supply the canonical HTTPS
origin `MAGICKITES_MANAGER_URL`, `MAGICKITES_RUNNER_ID` and the bootstrap
`MAGICKITES_RUNNER_TOKEN`. Bunny supplies `BUNNYNET_MC_APPID` and
`BUNNYNET_MC_PODID`. For shared pools also supply `BUILDKITE_AGENT_QUEUE`
and the usual agent name and resource settings. Omit persistent provider
credentials, JIT configuration and legacy telemetry secrets.

Run the Linux image as its unprivileged user without `CAP_SYS_PTRACE`.
Before reading the bootstrap credential, the supervisor makes itself
[non-dumpable](https://man7.org/linux/man-pages/man2/PR_SET_DUMPABLE.2const.html)
and registers as a [child subreaper](https://man7.org/linux/man-pages/man2/PR_SET_CHILD_SUBREAPER.2const.html).
If either operation fails, startup stops before the first renewal or claim.

The supervisor owns [runner credential renewal](../apps/manager/server/README.md).
It rotates on startup and after ten minutes, including during a job. The
reporter sends JSON over private pipes and the supervisor posts it to
`/v1/runner/telemetry`. All requests use the current bearer token,
`X-MagicKites-Runner-Id` and `X-MagicKites-App-Id` over HTTPS. The runner
retries an initial HTTP 401 for up to two minutes while the manager
records its app ID. A refused rotated credential ends dispatch. After a restart,
the manager [replaces a runner](managed-deployment.md#troubleshoot-runner-telemetry)
that can only present the original bootstrap, even if GitHub still lists its
job as running. During a job the supervisor checks the reporter on each
heartbeat. While idle it checks before each poll. If the reporter exits,
the supervisor restarts it at the next check, with at least five seconds
between launches.

## Manager protocol

Use JSON POSTs and the existing `work-order:claim` and `work-order:report`
scopes. Bind each claim to the authenticated runner and pool. Keep claim
ownership, expiry, provider reconciliation and the decision to reuse a
container in the manager.

| Endpoint            | Request                                                                                              | Response                                                                                                      |
| ------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `/v1/runner/claim`  | `{"waitSeconds":20}`                                                                                 | HTTP 204 when idle, or HTTP 200 with a run order or `{"action":"drain"}`                                      |
| `/v1/runner/report` | `{"claimId":"c1","event":"started"}` or the same with `"heartbeat"` every five seconds while running | HTTP 204 to continue, or HTTP 200 with `{"action":"continue"}`, `{"action":"cancel"}` or `{"action":"drain"}` |
| `/v1/runner/report` | `{"claimId":"c1","event":"finished","exitStatus":0,"cancelled":false,"cleanupOk":true}`              | HTTP 204 to allow another claim or HTTP 200 with `{"action":"drain"}` to exit                                 |

Use a unique claim ID of up to 128 ASCII letters, digits, dots, underscores
or hyphens. Orders have exactly the fields shown. Limit the JSON response
to 96 KiB. The following examples use placeholders.

```json
{
  "action": "run",
  "claimId": "c1",
  "source": "buildkite",
  "jobId": "0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f",
  "agentToken": "short-lived-order-token"
}
```

The manager verifies queue eligibility and supplies a short-lived agent
token for this runner and order. Only that agent launch gets the token in
its environment. The [Buildkite start command](https://buildkite.com/docs/agent/cli/reference/start)
uses `--acquire-job <uuid> --reflect-exit-status`. Direct acquisition ignores
job tags, so the manager must enforce eligibility before claiming.

```json
{
  "action": "run",
  "claimId": "c2",
  "source": "github",
  "runnerName": "mk-c2",
  "jitConfig": "ZW5jb2RlZA=="
}
```

Mint a [one-job JIT registration](https://docs.github.com/en/actions/reference/runners/self-hosted-runners)
with this name (same alphabet as the claim ID, maximum 64 characters) and
work folder `/var/lib/buildkite-agent/builds`. Keep all GitHub API credentials
in the manager. The [pinned listener](https://github.com/actions/runner/blob/v2.339.0/src/Runner.Listener/Runner.cs#L217-L240)
writes registration files beside its binaries. The wrapper stages a
disposable listener in job scratch and shares the read-only external tools.
Match the actual workflow job by runner name in the manager. A start report
means the wrapper launched. GitHub can select another eligible job.

## Failure and shutdown

An unanswered claim may expire. The runner backs off on network failures,
rate limits and immediate empty polls. Handle repeated reports idempotently
and accept a terminal report even after a failed start. A launch failure
reports 127. A signal exit reports 128 plus the signal number. GitHub status
is the wrapper exit code. Provider events determine workflow conclusions.

A running job requires a confirmed claim. A refused renewal or report,
or three failed attempts to renew or report a start or heartbeat, stops
the agent and retires the container. This prevents continued work after
the manager may have reassigned a claim. A malformed HTTP 200 heartbeat
reply counts as a missed acknowledgement and uses the same retry budget.
The supervisor still attempts cleanup and a final report. A dispatch
failure, including exhausted heartbeat retries, exits with status 1 even
when cleanup and the final report succeed. The log includes the route,
status or exception class, wrapper exit status and the separate helper
and workspace cleanup results. If only the finish report fails, the job
has already exited and the manager must reconcile its outcome.

A drain lets the current agent finish. Cancellation and SIGTERM forward a
stop, with 30 seconds for the agent and 12 for cleanup within the managed
60-second termination grace. After the agent exits, the supervisor stops
its process group and checks `/proc/thread-self/children` for adopted
helpers, including those in separate sessions. It allows up to two seconds
to terminate and reap them. Missing process information or survivors make
cleanup unsuccessful. The supervisor runs `bunny-cleanup-job --post-job`
and waits for the finish acknowledgement before polling again. A forced
stop, failed cleanup or unacknowledged finish prevents reuse.
Only reuse a container across jobs in the same trust boundary. Workspace
cleanup does not isolate arbitrary code running under the same OS user.

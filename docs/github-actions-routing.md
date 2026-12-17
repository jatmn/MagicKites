# Direct GitHub Actions routing alongside Buildkite

Use the [MagicKites](https://magickites.app) manager to run GitHub Actions
jobs directly on Bunny Magic Containers. GitHub dispatches the workflow and
records the result. Buildkite remains fully supported. **Existing Buildkite
pools stay on Buildkite when you upgrade. No configuration change is needed.**

Open **Pools → New pool** and choose **Job routing**. For GitHub Actions or
shared pools, expand **Advanced** to set labels and allowed repositories.

| Route               | What the pool serves                       | What to configure                                                                          |
| ------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Buildkite (default) | Buildkite agents listening on their queue  | Keep the [managed Buildkite setup](managed-deployment.md).                                 |
| GitHub Actions      | Jobs from one or more enabled repositories | Select repositories and labels. Omit the pool’s Buildkite queue and agent token.           |
| Shared              | Buildkite and GitHub jobs in one queue     | Configure both routes with a dedicated Buildkite queue key and a queue-scoped agent token. |

Upgrade every manager eligible for takeover before switching routes. To
change an existing pool, drain it, let outstanding operations settle and use
**Runner setup**. Switching to GitHub Actions clears the pool’s Buildkite
settings. Supply the queue and token again before rolling back to a
[manager that requires them on every pool](../apps/manager/server/README.md#pools-and-operations).

## Deploy with GitHub Actions only

For a new installation, follow [managed deployment](managed-deployment.md)
for the database, Bunny credentials, dashboard sign-in and HTTPS endpoint.
Skip Buildkite queue setup. **New pool** selects GitHub Actions automatically. Leave `BUILDKITE_ORG`, `BUILDKITE_API_TOKEN`,
`BK_BUNNY_WEBHOOK_SECRET` and `BK_BUNNY_UPGRADE_SMOKE_PIPELINE` unset.

Run the [managed preflight](managed-deployment.md#run-the-managed-preflight)
with just `--region`, `--registry`, `--manager-image` and `--runner-image`.
Leave `BUILDKITE_PREFLIGHT_REPOSITORY_TOKEN` unset. Use the supervised
runner image described below. The preflight checks Bunny
resources. Verify GitHub App access separately when you enable repositories.

For Buildkite or shared pools, set **both** `BUILDKITE_ORG` and `BUILDKITE_API_TOKEN`
and follow the [Buildkite setup](managed-deployment.md#prepare-manager-credentials).
Before removing both settings from an existing deployment, switch all
active pools to GitHub Actions or archive the pools that still use Buildkite.
Otherwise the manager reports `buildkite-configuration-required` and stays
unavailable until you restore the settings and restart it.

## Connect a GitHub App

The routing App is separate from the OAuth App for dashboard sign-in.
Start with one trusted private repository. For a personal private repository,
install on the owner’s account. For an organization, check that its Actions
policy allows repository-level self-hosted runners.

1. In the owner’s GitHub **Settings → Developer settings → GitHub Apps**,
   choose **New GitHub App**. Give it a name and homepage. Choose **Only on
   this account** if the owner is the only installation target.
2. Activate the JSON webhook on the manager’s canonical `PUBLIC_URL` host,
   for example `https://magickites.example.org/github/events`. Generate a
   random webhook secret and keep TLS verification enabled.
3. Set these **Repository permissions**, subscribe to **Workflow job**
   (`workflow_job`) and create the App. GitHub also sends `installation`
   and `installation_repositories` events automatically.

   | Permission     | Access                | Purpose                                                 |
   | -------------- | --------------------- | ------------------------------------------------------- |
   | Metadata       | Read-only (automatic) | Discover repositories and verify collaborators          |
   | Actions        | Read-only             | Receive job events and reconcile workflow runs and jobs |
   | Pull requests  | Read-only             | Resolve PR authors and heads when the run lacks details |
   | Administration | Read and write        | Create and remove repository runner registrations       |

4. Record the numeric **App ID**, generate a private key and save the PEM
   securely. In **Install App**, select your personal account or organization
   and grant access only to the intended repositories.
5. As an installation Admin in MagicKites, open **Settings → GitHub App**.
   Enter the App ID, upload the PEM, enter the same webhook secret and choose
   **Save App**. Expand the installation and enable each trusted repository.
   **Every new repository starts disabled, including public repositories.**
   Replacing App credentials requires enabling repositories again.

Forward the raw request body, `X-Hub-Signature-256`, `X-GitHub-Delivery` and
`X-GitHub-Event` unchanged through the proxy. The manager verifies the
HMAC-SHA256 signature over the original bytes. In GitHub’s recent deliveries,
redeliver the ping after setup and check for HTTP 204. The endpoint returns
404 before configuration and 401 on an invalid signature. A duplicate
delivery ID also returns 204 without repeating the update.

## Match workflows to a pool

Build and publish the [github-actions-runner image](github-actions-mode.md#github-actions-runner-image-target)
and pin its Linux AMD64 digest in the GitHub or shared pool. Keep the base
image selection so a toolchain override cannot remove the Actions listener.
If TLS terminates upstream, configure the manager’s
[proxy authentication](managed-deployment.md#troubleshoot-runner-telemetry).
The manager sets `RUNNER_MODE=supervised` so each container runs one agent
at a time. The [manual runner mode](github-actions-mode.md#configuration)
uses credentials supplied by hand.

Configure routing during pool creation or open the pool’s **Settings →
Routing** page. Clear **All enabled repositories** to choose
a subset. Leaving it checked includes repositories enabled later. Only
share a pool among workloads you trust equally, including Buildkite jobs.

In **Label sets**, enter one comma-separated set per line. The default is
`self-hosted,linux,x64,magickites`. To reserve larger runners for heavy
builds, give two pools different sets and use the corresponding workflow line.

| Pool  | Label set                                | Workflow job                                           |
| ----- | ---------------------------------------- | ------------------------------------------------------ |
| Light | `self-hosted,linux,x64,magickites-light` | `runs-on: [self-hosted, linux, x64, magickites-light]` |
| Heavy | `self-hosted,linux,x64,magickites-heavy` | `runs-on: [self-hosted, linux, x64, magickites-heavy]` |

MagicKites matches the ordinary labels exactly, ignoring case and order.
Keep priority and per-job labels out of pool settings. The lowest **Pool
order** wins ties, then pool ID. GitHub-hosted image labels such as
`ubuntu-latest` rule out a match. Check **Jobs → Unrouted GitHub jobs**
with all pools selected if a job never appears in its pool.

### Choose who can run

Set **Fork policy** on the pool or override it for a repository in **Settings
→ GitHub App**. The repository override wins. With neither set, the defaults
depend on repository visibility.

| Policy                              | Eligible jobs                                                                                                   |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Contributors only (private default) | A verified owner, member or collaborator, including a qualifying comment author on a fork PR                    |
| Block forks (public default)        | A known base-repository head. Forks and unknown heads stay blocked.                                             |
| Require approval                    | Verified contributors on known base jobs run directly. All others need a decision.                              |
| Allow all                           | Any actor, subject to run verification and GitHub’s own gates. Untrusted code could run on your infrastructure. |

Keep GitHub’s own approvals enabled. Under **Jobs → Approvals**, a
pool Manager or Admin with writes enabled can review the trigger and approve
or reject a pending decision. Other held jobs appear under **Jobs**, where
they can be dismissed. Rejection or dismissal denies the job a MagicKites
runner. Cancel the run in GitHub to remove it from GitHub’s queue. The App
requests no Actions write permission, so the manager cannot cancel it.

### Comment workflows under Block forks

GitHub runs an `issue_comment` workflow from the default branch and does not
report which pull request the comment is on. **Block forks** therefore holds
these jobs as unknown. To run comments on base-repository pull requests, add
a reserved label built from the issue number:

```yaml
runs-on:
  [
    self-hosted,
    linux,
    x64,
    magickites,
    "magickites-issue-${{ github.event.issue.number }}",
  ]
```

For `issue_comment` runs only, the manager looks up that number with
**Pull requests → Read-only** before dispatch. A pull request whose head is in
the base repository runs. A fork or deleted fork, a plain issue, a failed
lookup, or a job with no or several issue labels stays blocked. Other events
ignore the label for fork checks. Build it only from
`github.event.issue.number`, never from comment text.

Pool matching ignores the label and the runner registration offers it, so it
counts toward the 100-label limit. A held comment job then no longer
withholds runners from jobs asking only for the pool’s labels or for another
issue. A held job asking only for the pool’s labels can still take a comment
job’s runner, so it still withholds that runner.

### Start with one runner

Set pool and fleet limits and a Fixed target of one. Complete the
[manager checks before enabling writes](managed-deployment.md#validate-before-enabling-writes).
Run a trusted job with the pool’s labels. Check **Jobs** for its repository,
labels and position, then confirm the runner and result in GitHub Actions.

For a shared pool, give the manager’s Buildkite API token GraphQL access and
`write_clusters` for job discovery and token creation. Use queue-only job
rules. Ambiguous queue keys and extra agent tag constraints prevent direct
acquisition. See [how the supervisor chooses a job](supervised-runner.md#choosing-a-job).

## Order jobs across sources

Every GitHub or shared pool has one FIFO queue across all its repositories
and, for shared pools, eligible Buildkite jobs. The manager uses GitHub
creation time or Buildkite runnable time (creation time if absent), then
first receipt to break ties.

**Best-effort FIFO** is the default. GitHub can give the listener another
matching job in the same repository. The manager records the actual match
by runner name and preserves the displaced job’s place.

For **Strict FIFO**, add one unique `magickites-job-*` label to every
targeting job and matrix entry, then turn on **Strict FIFO** in **Pool
routing**. Use a different suffix for each job and matrix combination.

```yaml
runs-on:
  [
    self-hosted,
    linux,
    x64,
    magickites-light,
    "magickites-job-${{ github.run_id }}-${{ github.run_attempt }}-lint",
  ]
```

Strict mode trades workflow maintenance and possible idle time for tighter
ordering. The manager withholds ambiguous registrations. Best-effort pools
hold jobs using the reserved label. GitHub accepts runners offering a
superset of requested labels, so a new job asking only for `self-hosted`
can still take a runner. To prevent a
[held PR job from blocking other work](supervised-runner.md#when-a-queued-workflow-blocks-a-runner),
require a label in the PR job’s `runs-on` that this pool’s runners do not
offer. Give the intended PR runners that label. Adding a unique label only
to the other jobs still lets the PR job match those runners.

**Priority is off by default.** Under the pool’s **Settings → Routing → Queue priority**, turn
on **Enable priority** to serve higher values first and use FIFO within a
level. Add `magickites-priority-high` (+1) or `magickites-priority-low` (−1)
to `runs-on`. Normal priority is 0. Optionally honor Buildkite job priority
and raise waiting jobs one level after a configured interval. Pool Managers
and Admins can [move waiting jobs](../apps/web/README.md#queue-priority)
in **Jobs** with writes enabled.

## Runner credentials and isolation

The manager encrypts App settings with `SECRETS_KEY` and keeps installation
tokens to itself. Each supervisor claims work over HTTPS with a
[15-minute credential](../apps/manager/server/README.md#runner-telemetry)
that it rotates on startup and every ten minutes. For GitHub, the manager
requests a one-job just-in-time (JIT) registration
scoped to the selected repository, even in an organization. Personal private
repositories need no organization runner group. For Buildkite in a shared
pool, each order carries an agent token restricted to the pool's queue. The
manager sets the expiry 11 minutes ahead, rounded down to the nearest second,
to allow for request latency and clock skew against Buildkite's 10-minute
minimum at creation.

A one-job registration can run in a reused container. Workflow steps run
as the same unprivileged user and can see the short-lived JIT argument.
[Workspace cleanup](supervised-runner.md#failure-and-shutdown) cannot
isolate hostile code. Avoid public repositories and untrusted PRs. Restrict
workflow token permissions and keep secrets out of runner settings and logs.

## Pullfrog on MagicKites

Pin the `github-actions-runner` image; it has the GitHub CLI and installs Node 24 on first use. Follow the
[Pullfrog setup and example workflow](github-actions-mode.md#pullfrog-on-a-managed-github-pool)
on the default branch. Replace the personal repository placeholder and
match the default `magickites` label set. The owner can comment `@pullfrog review` on a PR. Consider a
dedicated label and pool if the 65-minute job timeout could delay short jobs.

## Operate and recover

- **Capacity.** Fixed and Activity scaling remain available. Queue scaling
  counts eligible waiting, reserved and running jobs and can wake from zero.
  Shared pools refresh Buildkite jobs even at zero. Holds and jobs cancelled
  before pickup add no demand. Schedules, budgets, pool and fleet limits and
  [Bunny runner limits](runner-limits.md) still apply.
- **Missed webhooks.** The lease holder [reconciles jobs](github-actions-mode.md#manager-job-reconciliation)
  on takeover, then about every minute for active repositories and every
  five minutes for idle ones. If an installation change was missed or its
  delivery exceeded 64 KiB, use **Refresh from GitHub**. Redeliver failed revocations and
  confirm affected repositories are disabled or removed.
- **Cancellation and timeouts.** Cancel in GitHub Actions. GitHub handles a
  running cancellation and the supervisor reports the exit. The manager
  expires jobs queued for 24 hours, excluding GitHub approval waits. Set
  `timeout-minutes` for running jobs within GitHub’s five-day execution limit.
- **Stale registrations.** Unanswered orders expire after 60 seconds.
  After launch, GitHub pickup must be confirmed within 120 seconds. The
  manager removes stale or undelivered registrations by the runner IDs it
  created. Cleanup waits for access if a repository is disabled or the
  installation suspended.
- **Rate limits.** The poller shares 60 units per installation and refills
  one per second. A conditional 304 costs a quarter unit. GitHub retry and
  reset times take precedence. Check App access and API limits if scans
  fail for 15 minutes. Allow at most 100 labels per registration including
  priority and strict labels. GitHub limits registrations to 1,500 per
  five minutes per repository, organization or enterprise.
- **Cost.** Self-hosted runners use no GitHub Actions minutes. Budget for
  Bunny resources and any billable GitHub artifact or cache storage.

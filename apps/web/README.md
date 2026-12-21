# Fleet dashboard

**Browser requirements** — Use Chrome 123+, Safari 17.5+ or Firefox 120+.
Both themes rely on native CSS [`light-dark()`](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Values/color_value/light-dark).
The dashboard build emits no fallback colors for older browsers.

The dashboard opens on **Fleet**, which summarizes active runners, completed jobs, CPU, memory and items needing attention. Select **Active runners** or **Runners** to search, filter and export the runner list. Use the section links for **Pools**, **Jobs**, **Alerts**, **Analytics**, **Costs**, **Savings**, **Releases**, and **Settings**. Each section can be bookmarked, and each pool has a detail link in **Pools**. Expand **Pools** in the navigation to open a pool’s pages directly.

**Alerts** shows open, acknowledged and resolved alerts. Informational alerts appear under **Open** with a separate count. Users with alert permissions can acknowledge warnings and critical alerts or dismiss visible alerts in their scope. **Activity log** lists recent events. Choose **View details** for an event, or filter by category, pool and search text before exporting CSV or JSON.

**Costs → History** compares UTC months with recorded usage over the last 400 days. The earliest month may have only partial data. Expand a month for its pools, select a month or pool to open its overview, or export all rows as CSV. The chart marks the first daily maximum across the selected range. Runner hours and peaks use observed pod lifetimes from first sighting through the last observed minute. This matches Analytics running runners at minute resolution. Wider Analytics buckets average the count and can smooth out short peaks. Delayed collection marks the month partial without extending a pod’s observed lifetime. Jobs count when they finish. Partial rows warn of missing usage measurements. Idle and busy estimates also need sampled activity.

**Settings** opens **General** with the dashboard hostname as the installation name and the current manager version. **Buildkite** checks queue read access for visible pools. It cannot verify write permissions or verify queue access without a queue to check. **Bunny** shows custom prices, then API key checks, then regions, collapsed by default. Older price links open that page. **Domain** shows the manager domain, extra hosts, CNAME target and GitHub OAuth callback read-only from the deployment configuration. Use **Maintenance** to preview fleet actions. The controls available on each page depend on your grants.

Open **Settings → Limits** to compare each pool’s runner maximum, replicas per app and region, runners per pod, CPU, memory and temporary disk. Select a capacity warning to open the pool’s **Settings → Capacity** page. The fleet capacity meter shows live runner counts. Limits counts occupied runner slots, including packed runners and slots awaiting confirmed removal. Pod CPU and memory show the largest per-pod reservations in each pool, including sidecars and the planner’s multi-runner reserve. Each replica has its own pod. When runner disk telemetry is missing, Bunny reports one pod figure without a container breakdown.

Installation policy viewers also see fleet runner slots and Bunny app usage. App counts use the last account inventory, adjusted for confirmed changes and pending creates. **Re-check Bunny permissions** refreshes that inventory. Each app can hold several runners.

Installation Admins can open **Settings → API usage** to compare outbound Buildkite and Bunny traffic by purpose. Counts include every HTTP attempt, including retries. Runner logs appear separately from fleet observations. Filter by REST or GraphQL and choose the last hour, day or 30 days. The 30-day view groups 720 hours including the current partial hour. Each row scales to its own peak. A circle marks a rate limit and a square marks an error. The status shows the reported cause and turns critical when at least 20% of attempts fail. The panel refreshes every 30 seconds.

The manager reports [Buildkite REST quotas](https://buildkite.com/docs/apis/rest-api) and [GraphQL complexity](https://buildkite.com/docs/apis/graphql/graphql-resource-limits) from response headers. Quotas cover all clients sharing the limit. Request totals cover MagicKites only. Missing headers leave utilization unknown. Alerts open at 80% usage and clear below that threshold or at reset. Without a reset, a sample expires after five minutes. An HTTP 429 keeps a separate alert active for five minutes after the latest occurrence.

Installation Admins can open **Settings → GitHub App** to [connect an App](../manager/server/README.md#github-app-settings).
Enable each public or private repository individually. **Manage repository access on GitHub** opens the installation's
repository access page. **Sync repositories** reads what each installation grants and removes repositories it no longer grants.
**Reload settings** reads the saved selection. Replacing App credentials disables all repositories. Pool restrictions remain in place.
Suspended installations lose access immediately on receipt of their signed event.
After a suspension, a removal and reinstall, or a switch from all repositories to selected repositories
without a list of removals, review the selection and enable the intended repositories again.

Open **Jobs → History** for finished jobs recorded over the last 400 days. Search matches part of a job label or branch. Other text filters match exactly, including the pipeline name or slug. Finish dates include both selected UTC days. Choose **Apply filters** to bookmark the results. Select a job to see its build across the pools you can view, or select its source to open it at the provider. **Older jobs** advances through results. **Export CSV** starts at the newest match and includes all matching pages up to 5,000 jobs or about eight million characters. Narrow the filters if the export exceeds either limit.

Open a job with a recorded build for **List** or **Timeline**. Both include retries as separate jobs, combine live Buildkite and GitHub jobs with recorded attempts, and show only pools you can view. **History** on this page opens the matching history filter for export. Select a runner to open its current details or follow **Runner job history** for a runner that has left the fleet. The link uses the recorded pod or live job when available. If several runner containers match, choose a pod and container.

Elapsed time spans the first queue time to the last finish, or the live snapshot for work in progress. Total wait and run sum each attempt separately, so parallel jobs can add up to more than elapsed time. Startup highlights the measured registration interval inside the first observed wait on that runner. This overlap cannot prove which job triggered scaling. The waterfall places code download first and file transfers last because the runner reports durations only. Running is the remaining execution time when both are known. Missing phase readings stay unknown. Large builds show 100 rows at a time. **Load more jobs** fetches the next 1,000 attempts and totals appear once all pages are loaded.

The collector samples recently verified agents, so some jobs may be missing. A dash marks a missing reading. GitHub history includes completed jobs matched to a managed runner.

Open a pool to see **Overview**. Select **Runners** for that pool’s runners, or **Jobs** for its live queue and recent jobs. Starting jobs count as waiting. Select **Jobs in period** to open **Analytics → Jobs** for the same pool and period. The CPU and memory cards link to **Analytics → Resources**.

The activity chart draws one line per runner state, averaging complete runner observations. A runner shutting down while finishing a job counts once as shutting down. The waiting jobs line reconstructs the highest number of jobs waiting at once in each interval from recorded queue and start times. It excludes unfinished jobs and can understate earlier peaks while work is in progress. Gaps indicate missing evidence. Scaling markers open the selected event in **Activity log**.

Open **Pools → New pool** (`#/pools/new`) as an installation Admin, even when no pools exist. Older `#/setup` links redirect here. Enter the pool name and region, choose a runner size, then choose how to route jobs. Each size card estimates the hourly CPU and memory cost for one runner at Bunny’s standard rates. Expand **Advanced** for manual image settings, **Maximum runners**, extra services, volumes or a remote builder.

If no regions appear, enter a region code in **Name and region**. If no Buildkite clusters appear, enter the cluster and queue details in **Job routing**. When choices are available, use **Advanced** to switch to manual entry.

Choose **Create pool** and review any token warnings. If you can view the new pool and its settings, the dashboard opens **Settings → Scaling**. Runners start after scaling settings are saved. If you can only view status, open **Overview**. If you can’t view the pool, select **View pools**. Ask a pool administrator to save scaling settings if you can’t open or edit **Scaling**.

Use **Schedule** for working hours, **Capacity** for runner limits and **Runner setup** for runner configuration.

Select a runner name to open its detail page. Expand **Technical details** for identifiers and diagnostics, or **Logs** to read logs with permission. The page offers authorized users **Pause runner**, **Resume runner**, **Replace runner**, and **Shut down runner** for the selected runner. The panel shows Bunny-write and safety-check gates and tracks the action after submission. **Activity log** also shows runner actions after you leave the page.

The fleet maintenance dialog restores focus when dismissed. Escape and backdrop dismissal depend on the dialog’s busy state and unsaved edits. When creating a pool or changing an agent token produces token check warnings, the dashboard displays categorized status badges and concrete next steps before scaling up.

The dashboard uses the manager's authenticated `GET /v1/session` and `GET /v1/fleet` routes. Use **Settings → Capacity** on a pool to change **Maximum runners right now**. Admins can also set **Maximum runners** for that pool and use fleet capacity settings for **Maximum runners (all pools)** and **Bunny app limit**. Analytics loads the chart renderer on demand. Fleet keeps alerts live and leaves costs, budgets and versions to their own pages. Controls a role can't use are shown disabled or left out. A signed-out visitor can open `/auth/github/start`. In visible tabs the dashboard streams fleet and activity updates, including action progress, and falls back to refreshing every few seconds when live updates are unavailable. Provider readings are scoped to the pools the session can access.

**Releases** lists the runner version for each pool. Choose a verified registry tag, including a pilot, then select **Update**. **Roll back** restores the exact previous image. **Technical details** opens a row under the pool with the image digests, the option to allow one fewer runner during replacement, and manual fields for images outside the list. While a pool updates, its status says what the update waits for, and **Retry update** replaces the next idle outdated runner now. Where a busy or paused runner holds the update up, **Force update** replaces it at once after a confirmation that names the job it ends. The pool’s runner and **Runner setup** pages show the same status. **Settings → General** shows the manager version.

Use **Refresh** on **Releases** to check for new tags. Background polling tracks rollout progress and usually reuses the current list. With an incomplete list, **Update available** means the manager verified an update but could not confirm the newest tag. Choose a tag explicitly to enable **Update**.

Failed actions show a notification at the edge of the window. If a version change fails, correct the issue and retry. A conflicting settings revision reloads the pool’s current values. If only the runner inventory changed, check the new runner list before retrying with your draft.

The dashboard uses React components with local shadcn/ui primitives, Tailwind's Bun plugin, TanStack Query for reads, and Apache ECharts for analytics. The settings, costs and releases editors remain in their own modules. Their writes still go directly to the manager with its CSRF token and use the existing revision and retry rules. The dashboard cancels and clears session-scoped reads on account or access changes.

Use the inline pool power switch (**On**, **Off**, or **Shutting down**) on
a pool's detail page or in Pool settings to stop new runners and shut down
runners after their jobs finish, or toggle it back on to return to the saved
schedule and scaling settings. Activity records both actions and any shutdown
failures.

A pool Admin can delete a pool from the **Danger zone** at the bottom of its
settings pages when the manager allows pool deletion. The confirmation names
the pool and each runner it removes. Nothing changes until you confirm. The
pool turns off, its runners finish their jobs and are removed with their
Bunny apps, and the pool shows **Deleting** until it leaves the pool list.
Costs, Savings, Analytics, Jobs and Alerts keep its history under its name.
Where they would link to a deleted pool or one of its runners, they show the
name with a **Pool deleted** or **Runner deleted** tip instead.

Use Bun 1.5.0. From the repository root, validate and bundle the dashboard and check its fleet API:

```sh
cd apps/web
bun install --frozen-lockfile
bun run check
bun test
bun run build
cd ../manager/fleet
bun install --frozen-lockfile
bun run check
bun test
```

On **Pools**, filter by status or search by pool name, ID, queue or region. **Runners** shows busy runners out of connected runners. **Version** is the configured pool release, even during a rollout. Open a pool by name to change its power or settings.

On **Overview**, choose **1h**, **24h**, **7d** or **30d**. The **Pool activity** chart uses completed intervals, so recent live counts can be newer. Select **View Analytics** to explore the runner observations for that pool and period.

Open **Analytics** to choose a metric, scope and range. Focus or tap the info icon beside **Data coverage** for the source and handling of missing readings. On **Overview**, the **Runners** card shows busy and idle counts. Its info icon lists any runners starting or shutting down. The chart shares a cursor between average and peak lines and supports zooming into buckets without treating missing measurements as zero.

The [manager server](../manager/server/README.md) builds this page into its image and serves it at `/` with `Cache-Control: private, no-store`, alongside the API and GitHub sign-in routes. Only the content-hashed JavaScript and CSS files are cacheable. `index.html` declares `<meta name="color-scheme" content="light dark">` so dark-mode browsers avoid a light flash on initial load while keeping strict CSP with no inline scripts or styles; if dashboard initialization throws, `entry.ts` displays an error alert with a **Reload** button. Fleet health and summary cards explain missing readings inline. Runner details distinguish configured limits from Bunny pod maximums. The manager records when it first observes a restart counter increase for the same container. Bunny supplies no exact restart time, so a nonzero count at first observation has an unknown time.

## GitHub pool routing

Installation Admins can configure GitHub or shared pools in **New pool → Advanced**
or from the pool’s **Settings → Routing** page.
**Runner setup** changes the routing backend for an empty pool. Switching back
from Buildkite restores the previous selection, or the defaults for a new route.

**Jobs** shows running jobs and the waiting queue. Choose a pool to start a runner, change intake or set its wait alert. Use **Actions** on a waiting job to change its priority. **Failed & canceled** combines recent Buildkite jobs with up to 100 GitHub failures, timeouts and cancellations from the last seven UTC days on GitHub and shared pools. Use **GitHub failure history** for older results. Retry Buildkite jobs or builds here and choose **Open GitHub** to rerun workflows in Actions. Select a job's reason, or a **History** row's details, to see how it ended: the exit status or GitHub conclusion, the step, whether the runner or the job's step caused it, who canceled it when the provider or MagicKites recorded that, and a link to its logs. Search narrows the list, while retrying a build includes matching failures outside the search.
Held and blocked GitHub jobs appear in **Jobs** with their cause and the jobs holding them.
**Details** shows the policy evidence, the blocker chain and the pull request or Actions links.
A pool Manager or Admin can **Dismiss** a held job. It never gets a MagicKites runner,
but GitHub keeps it queued, still holding overlapping jobs, until the run is cancelled there.
**Approvals** lists only jobs awaiting a decision, for installations with GitHub or shared pools.
Approving a job allows it to enter the queue once other holds clear.
**Overview** links to approvals when a pool needs a dashboard decision, and to Jobs when it has held jobs.
Shared pools show known jobs by provider and flag incomplete queue readings.
A supervisor shown as **Reserved** is busy but the job start is still unconfirmed.

The default set is `self-hosted,linux,x64,magickites`. Enter one comma-separated set per line.
For example, give a light pool `self-hosted,linux,x64,magickites-light` and a heavy pool
`self-hosted,linux,x64,magickites-heavy`. Clear **All enabled repositories** to restrict
a pool to specific repositories. Removing a repository from the App preserves its ID
in restricted lists so that losing the final selection cannot open the pool to everyone.

[GitHub requires every requested label](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/use-in-a-workflow)
on the runner. Configure a set matching all ordinary labels in the workflow's
`runs-on` list. Order, case and repeated labels do not matter. For example, a job
requesting `self-hosted,linux,gpu` stays unrouted if the only set is `self-hosted,linux`.
Labels starting with `magickites-job-` are reserved for strict FIFO and do not affect
pool selection. Neither do
[`magickites-issue-` labels](../../docs/github-actions-routing.md#comment-workflows-under-block-forks).
[Strict FIFO](../../docs/supervised-runner.md#choosing-a-job) is off by default. A best-effort pool holds jobs requesting a reserved label.
A queued `pull_request` job can also block all matching registrations in the
same repository until it leaves the queue. See [how to clear a hold](../../docs/supervised-runner.md#when-a-queued-workflow-blocks-a-runner).
Turn on strict mode only after every workflow targeting this
pool requests a unique per-job label. Among eligible sets the lowest pool order wins (default 100),
followed by pool ID and set order. Switching to Buildkite disables routing and
preserves the settings for a later switch back.

Use **Unrouted GitHub jobs** under **Jobs → All pools** to check unmatched queued jobs. Only installation
Admins can see them because they belong to no pool. GitHub-hosted image labels
starting with `ubuntu-`, `windows-`, `macos-` or `xcode-` rule out a match.
Select **Include GitHub-hosted jobs** to see these jobs too. Conflicting requests
that also specify `self-hosted` always appear. MagicKites leaves unmatched jobs
available to other runners. Matching prepares the configured set and a unique
runner name for JIT registration. Dispatch is separate from this routing step.

## Queue priority

In **Pools**, select a GitHub or shared pool and open **Settings → Routing**.
By default **Jobs** lists eligible work in arrival order, with first receipt
breaking ties. Turn on **Enable priority** to serve higher numbers first.
Equal priorities still use arrival and receipt order.

- Normal priority is 0. Add `magickites-priority-high` (+1) or
  `magickites-priority-low` (−1) to a workflow’s `runs-on` labels.
  Leave these labels out of pool settings. They travel with the GitHub runner
  registration even when priority is off and count toward the 100-label limit.
  Fork workflows can also request high priority. Once a job passes the pool’s
  fork policy, its labels count just like those from the base repository.
  Use a separate pool if untrusted jobs should never outrank trusted work.
- **Honor Buildkite job priority** uses the signed Buildkite priority in a
  shared pool. Otherwise Buildkite jobs start at 0.
- Optionally enter a whole number of minutes to raise each waiting job by
  one level once it has waited longer than that interval. Leave blank to disable aging.

With writes enabled, pool Managers and Admins can move a waiting job up,
down or to the top in **Jobs**. Manual priorities override automatic values
in that pool and survive provider refreshes. A move places the selected job
beside its target and copies the target’s base priority and aging time.
Both jobs receive the same one-time increase, even if it already applied
before the move. Jobs still shows each job’s actual wait. Other jobs keep
their priorities. These moves change only MagicKites dispatch.
Moving a job in a Buildkite-only pool continues to
change its priority in Buildkite. [Strict FIFO](../../docs/supervised-runner.md#choosing-a-job)
still requires unique labels when priority is on.

## Savings and scaling presets

**Costs** reports monthly usage, history and breakdowns by pool and region.
Set spending limits in **Budgets** and custom prices in **Settings → Bunny**.
For the month in progress, idle cost is the sum of each pool's idle cost in
its fully measured intervals so far, as on **Savings**. When measurement gaps
rule out the forecast but at least 75% of runner time is measured,
**Projected month** adds the recent daily average to spend so far and shows
the measured share.
**Costs → By region** compares the same outbound volume at your saved price
and a dated snapshot of [Bunny regional prices](https://bunny.net/docs/magic-containers/pricing).
CDN traffic is billed separately.

**Savings** uses the same access grants and reports as **Costs** and **Analytics**.
**Savings so far** subtracts estimated spend for the last seven complete UTC days
from the prior week’s estimate and reflects changes in workload and prices,
including saved custom prices. A negative value means spend rose.
Both periods need complete price coverage.
Cost per success pairs jobs with priced intervals. Idle cost includes paused
time and is the sum of the per-pool idle costs in **Savings by pool**.
Efficiency shows measured idle cost as a share of total spend, including
spend in intervals without activity data. The slider models removing that
share of measured idle time and updates the opportunity for each pool.
Eligible pools offer a **Scale to zero** action (after 2 min idle) beside
**Settings**; other pools show why in the **Scale to zero** column.
Under **Monthly projection**, add your hosting cost to
estimate the combined monthly cost. Provider figures stay separate.

**Runner sizing** compares current limits and suggestions for each pool based
on recent CPU and memory peaks and job pressure. Suggestions do not change limits.

In **Settings → Scaling**, open **Quick scaling presets & last 24 hours**. Scale-to-zero presets (**Scale to zero · 2 min idle**
and **Scale to zero · tuned to your jobs**) need a dedicated queue with advanced metrics. The tuned preset uses the median
gap of up to an hour between busy spells plus five minutes, rounded up
to whole minutes and capped at 30. If the last day has fewer than three such
gaps, it defaults to 10 min. It stays disabled while activity
loads or if the request fails. **Keep 1 runner ready** keeps one idle runner ready. **Working hours** uses
existing working hours. When the fixed draft differs from the opening target,
the preview shows both estimates. The opening target applies during scheduled
hours. Adjust any field before saving. Traffic changes never rewrite saved
scaling settings.

# Fleet dashboard

The dashboard opens on **Fleet**, which summarizes running resources and open alerts. Use the section links for **Pools**, **New pool**, **Activity**, **Analytics**, **Usage**, **Savings**, **Releases**, and **Settings**. Each section can be bookmarked, and each pool has a detail link in **Pools**.

An installation Admin can create a pool from **New pool**, including on a new installation with no pools. Creation saves the pool's configuration and **Maximum runners**, and a scaling policy if one is chosen. Without one, no runners start: open the pool's details and choose **Settings** to save it, or use **Open Settings** on the pool's scaling warning. The pool card also warns, with the same action, when **Maximum runners right now** holds it below what its scaling policy asks for. From **Settings**, open a pool directly and choose **Scaling**, **Schedule** or **Capacity**. Each section shows its save result next to its Save button.

The container dialog offers authorized users pause, resume, replacement and retirement for the selected runner. The panel shows provider-write and retirement gates and tracks the operation after submission. The Activity panel also shows operations after the container dialog closes.

Modal dialogs (pool creation, pool settings, runner configuration, and fleet maintenance) restore focus to the triggering control when dismissed, support Escape dismissal unless the dialog sets `closedby="none"`, the dialog or a descendant sets `data-busy="true"` (for example while a save is in flight), or its Close/Cancel button is disabled, and support backdrop-click dismissal only when idle and without unsaved edits (blocking backdrop dismissal after form input or whenever the dialog or a descendant sets `data-dirty="true"`, such as button-driven scaling presets). When creating a pool or rotating an agent token produces preflight warnings, the dialog displays categorized status badges and concrete next steps before scaling out.

The dashboard uses the manager's authenticated `GET /v1/session` and `GET /v1/fleet` routes. Each pool card opens its settings (schedule, start or stop, **Maximum runners right now**, scaling policy and, for Admins, **Maximum runners**) through the pool settings routes, and Admins also see the fleet capacity form (**Fleet maximum runners** and Bunny application quota). Analytics loads the chart renderer on demand. Fleet keeps alerts live and leaves usage, budgets and releases to their own pages. A Releases panel shows the latest published release with its notes as plain text, the manager's own release with a notice when a newer one is out, and each pool's release with how many runners still run an older one; Admins upgrade a pool to the latest release, set it to any version and image digest, such as an unpublished pilot build, or roll it back to the one it ran before. Controls a role can't use are shown disabled or left out. A signed-out visitor can open `/auth/github/start`. In visible tabs the dashboard streams fleet and activity updates, including operation progress, and falls back to polling when stream events are unavailable. Provider observations are scoped to the pools the session can access.

The dashboard uses React components with local shadcn/ui primitives, Tailwind's Bun plugin, TanStack Query for reads, TanStack Table for the runner and activity tables, and Apache ECharts for history. The settings, usage and release editors remain in their own modules. Their writes still go directly to the manager with its CSRF token and use the existing revision and retry rules. The dashboard cancels and clears session-scoped reads on account or access changes.

Use the inline pool power switch (**On**, **Off**, or **Draining**) on the
Pools list, a pool's detail page, or Pool settings to stop new runners and drain its managed
runners after their jobs finish, or toggle it back on to return to the saved
schedule and scaling policy. Activity records both actions and any drain
failures.

Use Bun 1.4.4. From the repository root, validate and bundle the dashboard and check its fleet API:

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

Analytics keeps the existing metric, scope and range selectors. The chart shares a cursor between average and peak lines and supports zooming into buckets without treating missing measurements as zero.

The [manager server](../manager/server/README.md) builds this page into its image and serves it at `/` with `Cache-Control: private, no-store`, alongside the API and GitHub sign-in routes. Only the content-hashed JavaScript and CSS files are cacheable. `index.html` declares `<meta name="color-scheme" content="light dark">` so dark-mode browsers avoid a light flash on initial load while keeping strict CSP with no inline scripts or styles; if dashboard initialization throws, `entry.ts` displays an error alert with a **Reload** button. Missing provider readings are displayed as **Unknown**.

## Savings and scaling profiles

**Savings** uses the same access grants and reports as Usage and Analytics.
Monthly estimates use the saved rate card. The seven-day comparison matches
successful jobs to complete corresponding price intervals and omits missing
pairs. Idle cost includes paused time and shows how many hours have prices
and activity data. The slider uses only those hours and flags partial weeks.
The transfer comparison applies the current saved rate and a dated snapshot
of [Bunny regional prices](https://bunny.net/docs/magic-containers/pricing)
to the same outbound volume. CDN traffic is billed separately.
Enter a monthly share of manager and database fees to model total costs.
Provider figures stay separate. Select a pool for sizing suggestions from
per-runner CPU and RAM peaks. Each metric needs six measured intervals for
every runner in the pool, including those retired during the week.
Suggestions do not change resource limits. The pool efficiency leaderboard ranks
pools by seven-day idle waste and offers a **Scale to zero when idle** (after
2 min idle) action only for pools with observed idle waste that do not already
scale to zero and have a runner maximum above 0; other pools display their
plain-language status instead.

In **Settings → Scaling**, open the profile preview. Scale-to-zero presets (2 min
idle and Balanced) need a dedicated Queue with advanced metrics. Balanced uses the median
observed gap of up to an hour between bursts plus five minutes, rounded up
to whole minutes and capped at 30. If the last day has fewer than three such
gaps, Balanced defaults to ten minutes. It stays disabled while activity
loads or if the request fails. Performance retains a warm agent. Scheduled uses
existing working hours. When the fixed draft differs from the opening target,
the preview shows both estimates. The opening target applies during scheduled
hours. Adjust any draft before saving. Traffic changes never rewrite a saved
policy.

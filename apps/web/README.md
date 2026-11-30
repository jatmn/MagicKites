# Fleet dashboard

An installation Admin can create a pool from the **Pools** section, including on a new installation with no pools. Creation saves the pool's configuration and ceiling. Open the pool's settings to set its scaling policy and start it when provider writes are enabled.

Use **Turn pool off** on a pool card to stop new runners and drain its managed
runners after their jobs finish. The card shows how many managed runners still
need removal. **Turn pool on** returns to the saved schedule and scaling policy.
Activity records both actions and any drain failures.

The container dialog offers authorized users pause, resume, replacement and retirement for the selected runner. The panel shows provider-write and retirement gates and tracks the operation after submission. The Activity panel also shows operations after the container dialog closes.

The dashboard uses the manager's authenticated `GET /v1/session` and `GET /v1/fleet` routes. Each pool card opens its settings (schedule, start or stop, operating limit, scaling policy and, for Admins, the ceiling) through the pool settings routes, and Admins also see the fleet capacity form. A history chart shows one metric for the fleet or a pool over a chosen range, with the average and the highest 1-minute average per bucket and gaps where data is missing. A Releases panel shows the latest published release with its notes as plain text, the manager's own release with a notice when a newer one is out, and each pool's release with how many runners still run an older one; Admins upgrade a pool to the latest release or roll it back to the one it ran before. Controls a role can't use are shown disabled or left out. A signed-out visitor can open `/auth/github/start`. In visible tabs the dashboard streams fleet and activity updates, including operation progress, and falls back to polling when stream events are unavailable. Provider observations are scoped to the pools the session can access.

Use Bun 1.4.4. From the repository root, validate the fleet API and browser code with:

```sh
cd apps/manager/fleet
bun install --frozen-lockfile
bun run check
bun test
cd ../../..
bun build apps/web/index.html --target browser --minify --outdir apps/web/dist
```

The [manager server](../manager/server/README.md) builds this page into its image and serves it at `/` with `Cache-Control: private, no-store`, alongside the API and GitHub sign-in routes. Only the content-hashed JavaScript and CSS files are cacheable. Missing provider readings are displayed as **Unknown**.

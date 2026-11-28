# Fleet dashboard

The dashboard uses the manager's authenticated `GET /v1/session` and `GET /v1/fleet` routes. A signed-out visitor can open `/auth/github/start`. The dashboard polls only in visible tabs and displays provider observations for the pools the session can access.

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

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

Serve the built `index.html` at the manager's canonical HTTPS origin alongside the API and GitHub sign-in routes. Serve the generated JavaScript and CSS paths referenced by that HTML. Apply `Cache-Control: private, no-store` to HTML and application responses. Only content-hashed static assets can use a cacheable response.

A runtime for this UI needs the manager's current GitHub grants, session store, and fleet snapshot reader. Missing provider readings are displayed as **Unknown**.

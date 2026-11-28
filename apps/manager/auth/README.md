# Manager authentication

Use a dedicated GitHub.com OAuth app for the manager. Register `/auth/github/callback` on the configured HTTPS origin and set `PUBLIC_URL`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `SESSION_KEY`. The session key is 32 random bytes encoded as unpadded base64url.

Set `BK_BUNNY_GRANTS` to comma-separated `numeric-id:role:pool-id` entries. Roles are `read-only`, `manager` and `admin`. Repeat the same ID and role to allow more pools. Use `*` for an installation-wide grant. An empty allowlist denies authorization.

The server supplies a durable session store, authenticates the original hostname and rate-limits login or denied requests. On each protected route, call `readPrincipal` and check the capability against the server-resolved resource scope before provider access. Browser writes use the exact `Origin` and the `X-CSRF-Token` from `/v1/session`. Verify CDN cache bypass and the default Bunny hostname during the deployment pilot.

Run `bun install --frozen-lockfile`, `bun run check` and `bun test` from this directory. The tests use an injected session store and GitHub response fixtures.

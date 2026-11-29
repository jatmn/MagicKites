# Manager authentication

Use a dedicated GitHub.com OAuth app for the manager. Register `/auth/github/callback` on the configured HTTPS origin and set `PUBLIC_URL`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `SESSION_KEY`. The session key is 32 random bytes encoded as unpadded base64url.

Set `BK_BUNNY_GRANTS` to comma-separated `numeric-id:role:pool-id` entries. Roles are `read-only`, `manager` and `admin`. Repeat the same ID and role to allow more pools. Use `*` for an installation-wide grant. An empty allowlist denies authorization.

The server supplies a durable session store, authenticates the original hostname and rate-limits login or denied requests. On each protected route, call `readPrincipal` and check the capability against the server-resolved resource scope before provider access. It returns null for missing, expired or revoked credentials and rejects when the session store is unavailable, so the route can answer `503` without signing the viewer out. Browser writes use the exact `Origin` and the `X-CSRF-Token` from `/v1/session`. Verify CDN cache bypass and the default Bunny hostname during the deployment pilot.

OAuth uses four host-only transaction cookie slots per browser, each expiring after five minutes. Callback responses leave the slots alone so a delayed response cannot delete a newer transaction's cookie. Completed and canceled attempts occupy their slots until expiration. If all four slots are occupied, a new start returns `429` until a slot expires. The four issued cookies and the session cookie together take less than 1.2 KiB in the request's `Cookie` field. Allow additional space for other cookies and headers and verify the total request budget at the CDN during the deployment pilot. Apply the login rate limit to the start route as well.

The handler rotates through slots for back-to-back starts, including starts that arrive before the browser receives either response. Starts that use the same cookie snapshot can still collide if their chosen slot is reused, for example across a server restart. If a sign-in's slot is overwritten, restart that sign-in.

The auth handler waits up to five seconds per session-store operation and signals cancellation at the deadline. Durable adapters should honor the signal where supported and use bounded backend requests. A timed-out write may have already committed, so the handler only issues or clears the session cookie after an acknowledged write. Reclaim expired rows, including revoked sessions, as new sessions are created.

Run `bun install --frozen-lockfile`, `bun run check` and `bun test` from this directory. The tests use an injected session store and GitHub response fixtures.

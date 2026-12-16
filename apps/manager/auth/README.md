# Manager authentication

Use a dedicated GitHub.com OAuth app for the manager. Register `/auth/github/callback` on the configured HTTPS origin and set `PUBLIC_URL`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `SESSION_KEY`. The session key is 32 random bytes encoded as unpadded base64url.

Set `BK_BUNNY_GRANTS` to comma-separated `numeric-id:role:pool-id` entries. Roles are `read-only`, `manager` and `admin`. Repeat the same ID and role to allow more pools. Use `*` for an installation-wide grant. Start with your own numeric GitHub ID as `admin:*` and keep a trusted installation Admin here for recovery. Environment grants remain in effect alongside saved grants. An empty list disables bootstrap access only. If you lose access, restore a trusted `<numeric-id>:admin:*` entry and redeploy.

## Manage access

Open **Users** as an installation Admin. Choose **Add user** and enter a GitHub login. MagicKites resolves it to a numeric ID so a rename preserves access. The directory shows direct grants, team membership, environment grants, status and last sign-in. Environment-only users show their login after signing in.

- Give a user direct grants or add them to a team under **Teams**. Each grant pairs a role or permission set with one pool ID or `*`. Grants add together. For example, a manager on `linux` with read-only access on `mac` can scale only `linux`.
- **Permission sets** let you select individual actions. Include view status for dashboard operations and view policy for settings. Budget details also require view usage. Installation actions such as creating pools and setting application quotas require `*`. Treat **manage users** on `*` as full administrative authority because it permits granting any role.
- Under **Invites**, choose grants and an expiry of 1–720 hours. For a targeted invite, enter a login and ask that person to sign in. For a single-use link, leave the login blank and copy the link immediately. Share it privately. The first GitHub account to redeem it gets those grants. Revoke unused invites here.
- Sign-ins without permissions show **No access** and create no session. Under **Access requests**, grant access and ask the person to sign in again, or ignore the request. A new attempt can reopen an ignored request.
- Suspend a user to keep their grants for later, or remove them to clear direct grants, memberships and targeted invites. Both end all sessions immediately. Environment Admins are protected. Change environment grants in the deployment configuration. Keep at least one installation Admin, including when editing team membership.
- **Audit log** shows sign-ins, denials and changes with the actor’s numeric GitHub ID and timestamp. Use **Older events** for earlier entries.

The control store holds the access policy. Requests check the current revision and session revocation, so dashboard changes need no redeploy. The manager also checks the current grants before dispatching operations.

## Sessions

The server supplies a durable session store, authenticates the original hostname and rate-limits login or denied requests. Dashboard sessions use a sliding idle window (default 7 days, configurable with `SESSION_IDLE_TIMEOUT_SECONDS`) capped by an absolute maximum lifetime (default 30 days, configurable with `SESSION_MAX_LIFETIME_SECONDS`). Authenticated requests extend the stored idle expiry when it trails the new target by more than one hour, and `GET /v1/session` re-issues the session cookie with `Max-Age` set to the remaining idle time (never beyond the absolute cap). Logout revokes the session and clears the cookie with `Max-Age=0`. On each protected route, call `readPrincipal` and check the capability against the server-resolved resource scope before provider access. It returns null for missing, expired or revoked credentials and rejects when the session store is unavailable (including on a failed session extension), so the route can answer `503` without signing the viewer out. Browser writes use the exact `Origin` and the `X-CSRF-Token` from `/v1/session`. Verify CDN cache bypass and the default Bunny hostname during the deployment pilot.

OAuth uses four host-only transaction cookie slots per browser, each expiring after five minutes. Callback responses leave the slots alone so a delayed response cannot delete a newer transaction's cookie. Completed and canceled attempts occupy their slots until expiration. If all four slots are occupied, a new start returns `429` until a slot expires. The four issued cookies and the session cookie together take less than 1.6 KiB in the request's `Cookie` field. Allow additional space for other cookies and headers and verify the total request budget at the CDN during the deployment pilot. Apply the login rate limit to the start route as well.

The handler rotates through slots for back-to-back starts, including starts that arrive before the browser receives either response. Starts that use the same cookie snapshot can still collide if their chosen slot is reused, for example across a server restart. If a sign-in's slot is overwritten, restart that sign-in.

The auth handler waits up to five seconds per session-store operation and signals cancellation at the deadline. Durable adapters should honor the signal where supported and use bounded backend requests. A timed-out write may have already committed, so the handler only issues or clears the session cookie after an acknowledged write. Reclaim expired rows, including revoked sessions, as new sessions are created.

Run `bun install --frozen-lockfile`, `bun run check` and `bun test` from this directory. The tests use an injected session store and GitHub response fixtures.

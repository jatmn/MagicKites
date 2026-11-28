# Read-only manager status routes

Mount this handler for `GET /v1/pools`, `GET /v1/pools/{id}` and `GET /v1/fleet`. Supply authorization that checks the original host and current session and returns `githubUserId` and `pools` in the same format as `GET /v1/session`. The fleet response includes these fields under `access`. Apply the requested scope in the snapshot reader before contacting providers. The handler filters its own result as well.

Feed the handler normalized pool, runner, pod and agent observations. Use `current: null` with the last observation time when the current pool observation is unavailable. A complete pool with no runners uses an empty runner list. Use `agent: "unknown"` when the registration lookup is unavailable and `agent: null` when it confirms the pod has no registration. Retain null resource measurements so the UI can distinguish gaps from observed zero values.

All responses use `Cache-Control: private, no-store`. Deployment also needs CDN cache bypass and a cross-user pilot on the canonical and provider-default hosts.

Run `bun install --frozen-lockfile`, `bun run check` and `bun test` from this directory.

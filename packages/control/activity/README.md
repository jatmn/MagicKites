# Pool activity and target decisions

Validate new Fixed and Activity settings against the current Admin ceiling and operating maximum. Keep validated settings as requested policy. Apply current limits separately when computing an admissible target so later ceiling changes can take effect without rewriting the requested values.

Feed `observePool` the latest matched Buildkite evidence and the preceding persisted observation. Mark an observation complete only after checking the current pool membership and each registration. Use one freshness bound consistently. After a gap, the next complete idle observation starts a fresh cooldown. A known job invalidates an idle interval even when the job ID is unavailable.

Call `poolDemand` with observed or already committed capacity, whichever is higher. Clamp the request within the same atomic admission that reserves fleet, account and budget headroom. A count or elapsed timer does not authorize deletion. A retiring runner must still have fresh membership and verifiable drain evidence, and an existing activity generation must be checked again before dispatch.

Run `bun install --frozen-lockfile`, `bun run check` and `bun test` from this directory.

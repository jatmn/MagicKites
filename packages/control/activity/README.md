# Pool activity and target decisions

Validate new Fixed and Activity settings against the current **Maximum runners** and **Maximum runners right now** limits. Keep validated settings as requested policy. Apply current limits separately when computing an admissible target so later limit changes can take effect without rewriting the requested values.

Feed `observePool` the latest matched Buildkite evidence and the preceding persisted observation. Mark an observation complete only after checking the current pool membership and each registration. Use one freshness bound consistently. After active work or an observation gap, both quiet intervals start at the next complete idle observation. A pool-wide finish timestamp can belong to an earlier finisher. A newer completion discovered during continuous idle observations still restarts the intervals if it occurred after the idle spell began. A known job invalidates an idle interval even when the job ID is unavailable.

When completed-job evidence is available, pass the job UUIDs whose finish time matches `latestFinish` in `latestFinishJobIds`. A newly discovered ID at the same timestamp advances the generation and starts both intervals at the observation time if the pool is idle. Persist the returned activity snapshot so a repeated report of the same job leaves the intervals alone. [Buildkite GraphQL job examples](https://buildkite.com/docs/apis/graphql/cookbooks/jobs#get-the-last-job-of-an-agent)

Call `poolDemand` with observed or already committed capacity, whichever is higher. Clamp the request within the same atomic admission that reserves fleet, account and budget headroom. A count or elapsed timer does not authorize deletion. A retiring runner must still have fresh membership and verifiable drain evidence, and an existing activity generation must be checked again before dispatch.

Run `bun install --frozen-lockfile`, `bun run check` and `bun test` from this directory.

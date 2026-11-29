# Control loop

`runPass(dependencies)` is one pass of the manager's control loop. The manager runs it every 60 seconds while it holds the lease and the schema is ready, and right after a pass submits an operation it kicks the operation pump. The pass changes nothing at a provider; it submits system operations that the [operation engine](../engine/README.md) carries out.

For each pool the pass:

1. **Observes activity.** It matches the pool queue's registrations to the runner apps and reads each agent's job state. The observation is complete only if every runner has exactly one connected registration whose state could be read. `observePool` turns it into the pool's activity and generation, and the pass stores it with each runner's last finish time.
2. **Resolves a target.** Without a scaling policy the pool is only observed. Otherwise the schedule and any manual override give the availability. `poolDemand` turns that, the policy and the activity into a demand, and `clampCapacity` applies the pool ceiling, operating maximum and the fleet ceiling left for the pool. A ceiling lowered after a policy was saved clamps the target and keeps the policy. The account quota is checked by the engine against the live inventory.
3. **Waits out the quiet time.** A scheduled close keeps the pool's runners until the pool has been idle for the policy's quiet time after the later of the close and its last job, so a late job still runs and restarts the countdown. A manual stop applies at once.
4. **Submits at most one operation.** If a capacity operation holds the pool, the pass waits for it, and a control-loop operation whose target no longer matches is superseded: its deadline moves to now, so the engine finishes any create or retirement in flight and starts nothing new. A person's operation always runs as asked. With `BK_BUNNY_WRITES` off, or a reduction without every pilot check in `BK_BUNNY_VERIFIED`, the pass submits nothing rather than an operation the engine would only defer. Otherwise, if the target differs from the pool's runners, it submits a system `scale` operation keyed by target, reason and schedule window. After deferrals in a row, whatever their intent, it waits five minutes, then ten, twenty and so on up to an hour before the next attempt.
5. **Refreshes one idle runner.** Only from complete evidence, at a settled Fixed, warm or manual target, with every runner ready, and only when the policy refreshes runners: the pass submits a `replace-runner` for one used, idle, unpaused runner whose own timer expired, at most once per idle spell. The engine creates the successor first when there is headroom.

The pass then records the heartbeat in the lease row. Budget holds and shutdowns join the pass with the usage step.

Run `bun install --frozen-lockfile`, `bun run check` and `bun test` from this directory. The tests use the SQLite control store, a fake clock and a fake Buildkite.

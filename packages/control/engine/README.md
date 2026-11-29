# Operation engine

`advance(dependencies, operationId)` performs one bounded step of a submitted operation and returns when to call it again, or `null` once it has finished. The manager's operation pump is the only caller. Every step commits through `commitOperationStep` under the current lease fence and the operation's generation, so a step from a manager that lost its lease, or a step another caller already took, aborts without effect.

## Sending provider mutations

Before a mutation goes out, the engine commits its intent: the runner row it is about to create, or the agent it is about to pause, with the time it was sent and `provider_effect_uncertain` set. Only then does it call the provider, and only if this manager still holds the lease and less than five seconds have passed since the intent was committed. A manager that lost the lease sends nothing; one that stalled past the window records that nothing was sent. A certain outcome is committed next. An uncertain one leaves the intent in place, and the next step reads the provider back instead of sending again, whether that step runs in the same process, after a restart or on a new lease holder. Readbacks continue while `BK_BUNNY_WRITES` is off; only new mutations stop. A step that only waits records when it is next due, so the pump doesn't retry it on every pass.

An operation can finish, for example as needing attention, while a provider effect is still unresolved. It keeps `provider_effect_uncertain`, so its pool or runner stays fenced from new operations, and the pump reads it back every minute until the effect resolves:

- **Create.** The engine looks for the pending runner's planned name. One app is recorded, and the next scale operation verifies it. No app after the two-minute window frees the slot. Several apps with that name wait for an operator to delete the extras.
- **Pause or resume.** The engine reads the agent's pause state and note. An effect that hasn't shown up within 15 minutes is taken as not applied.

The operation keeps its terminal phase, error code and finish time.

## Scale

`{ "runners": n }` grows a pool one runner at a time. For each new runner the engine:

1. **Admits it.** The pool's Admin ceiling and Manager operating maximum, the fleet ceiling, and the Admin-entered application quota must all allow one more. The quota is compared with every app in the account plus creations whose app ID is still unknown. A missing fleet policy defers the operation, and so does an initiator whose grant no longer covers the action. The runner row is inserted under a guard that re-reads the current policy and counts in the same transaction, so a limit an Admin lowered meanwhile applies and pools that share the fleet ceiling can't overrun it.
2. **Creates the app.** It takes the lowest slot no undeleted runner holds, names it from the pool's pattern, and refuses a name an unknown app already uses. Pool creation refuses a name pattern whose prefix overlaps another pool's, so two pools never plan the same name. The agent token is decrypted before the intent is recorded; one that can't be opened needs attention. The app gets the pool's pinned image and region, and its environment carries the token, the queue key and the runner name.
3. **Reads back an uncertain create.** It looks for the planned name in the account. A found app is recorded unless another runner already holds its ID, which needs attention. If nothing appears within two minutes, the slot is freed and the next step creates it again. A certain refusal frees the slot at once. Bunny's quota refusal also records a system revision of the fleet policy with a quota of zero, so nothing more is admitted, however the app count changes, until an Admin enters the quota again. Any other refusal needs attention.
4. **Verifies the registration.** The runner is ready when a connected registration on the pool's queue carries its app ID and the pool's release tag. Without one after 15 minutes, including while Buildkite can't be read, the operation needs attention.

A target below the current count retires runners one at a time, as described below. Runner retirement through the [drain decisions](../drain/README.md) is the next step of the roadmap.

## Retire and replace

Scale-down, `retire-runner` and `replace-runner` retire one runner at a time through the [drain decisions](../drain/README.md). Retirement deletes apps, so it runs only when the operator has recorded every pilot check in `BK_BUNNY_VERIFIED` (`registration-mapping`, `per-agent-pause-barrier`, `pause-note-and-expiry`, `resume` and `scoped-delete`); otherwise the API refuses it and the engine defers it with `retirement-not-verified`.

1. **Choose.** Scale-down takes a ready runner whose single registration is connected, idle and unpaused, preferring one on an older release, then the one idle longest, and moves on to the next when a runner's identity can't be read. A busy or paused runner is never chosen; the operation waits for an idle one until its deadline. `retire-runner` names its runner.
2. **Bind.** The drain binds to the runner's app ID, name, image repository and digest, its single pod and its single registration on the pool's queue.
3. **Drain.** Each step takes a fresh observation from Bunny and Buildkite, stamped before its first read, and then lets `advanceRetirement` decide. Only Bunny's 404 for the app, or Buildkite's for the registration, counts as absence. The engine commits each proposed pause, resume or delete under the fence, checks that it still holds the lease, re-reads the providers and confirms the same decision follows, and only then sends inside the drain's window. A proposal it didn't send, or one the provider refused outright, is recorded as unsent. Other outcomes are read back from the next observation. Final usage is taken after the pause and before deletion. A job that arrives meanwhile, including one the control loop recorded between reads, releases the drain's own pause and keeps the runner. An operator's pause stops the retirement and stays in place, and an operator can't pause a runner that is being retired.
4. **Finish.** A runner is deleted once its app is gone and its registration disconnected. A retirement whose effect stays unresolved finishes as needing attention and keeps reading back, with its pool fenced, until it settles. If it never settles, the fence lifts once the drain's finite pause has surely expired, 15 minutes after the retirement's deadline: the runner is recorded as deleted once its app is gone and its registration disconnected, and as ready while its app is still there. An accepted delete gets two hours to show before a still-running app counts as kept. A control-loop operation superseded mid-drain sends no new pause or delete and releases its own pause. A retirement that can't read the runner's identity gives up at its deadline without touching it.

`replace-runner` first checks that the named runner isn't paused by someone else. It creates the successor first when the pool, the fleet and the account quota have room, then retires the named runner, and deletes it only while the successor is still connected, so healthy capacity never dips. Without room, a person's replacement retires first and then grows the pool back, so capacity dips by one meanwhile; the control loop's automatic refresh waits for room instead.

## Pause and resume

`pause-agent` and `resume-agent` act on the single registration on the pool's queue that carries the runner's app ID. A pause sends the note `buildkite-magic-containers/operator/{operationId}` and a finite timeout. An unsent pause or resume past its 15-minute deadline is deferred, even while Buildkite can't be read. Buildkite's `422` is read back: an agent already in the requested state completes the operation, and anything else defers it. An uncertain send is confirmed by reading the pause state and note for up to a minute before the operation needs attention. The controller never releases an operator pause.

Run `bun install --frozen-lockfile`, `bun run check` and `bun test` from this directory. The tests use the SQLite control store, a fake clock and fake providers.

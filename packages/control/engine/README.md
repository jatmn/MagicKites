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

The API refuses a target below the current count before it becomes an operation, and the engine defers one that arrives anyway with `retirement-unavailable`. Runner retirement through the [drain decisions](../drain/README.md) is the next step of the roadmap.

## Pause and resume

`pause-agent` and `resume-agent` act on the single registration on the pool's queue that carries the runner's app ID. A pause sends the note `buildkite-magic-containers/operator/{operationId}` and a finite timeout. An unsent pause or resume past its 15-minute deadline is deferred, even while Buildkite can't be read. Buildkite's `422` is read back: an agent already in the requested state completes the operation, and anything else defers it. An uncertain send is confirmed by reading the pause state and note for up to a minute before the operation needs attention. The controller never releases an operator pause.

Run `bun install --frozen-lockfile`, `bun run check` and `bun test` from this directory. The tests use the SQLite control store, a fake clock and fake providers.

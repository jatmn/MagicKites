# Weekly runner availability

Pass the persisted time zone, ISO weekdays (Monday = 1), local start and end minutes, and opening target to `parseSchedule`. The evaluator takes the current UTC epoch time in milliseconds and returns the current and next transitions. Use the transition key within the pool and schedule revision when recording an intent.

A repeated local hour uses the first occurrence for an opening and the last occurrence for a closing. A boundary in a skipped hour moves to the first valid instant. A window that fits entirely inside the gap is skipped.

Set a scheduled manual override's expiry to the next transition when recording it. Overrides without a schedule may persist until cleared. Switching a schedule off preserves the current availability and allows capacity demand to be recalculated.

The controller must apply budget holds, capacity constraints and activity rules before changing the fleet. Run `bun install --frozen-lockfile`, `bun run check` and `bun test` from this directory.

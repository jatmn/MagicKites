# Weekly runner availability

Pass the persisted time zone, ISO weekdays (Monday = 1), local start and end minutes, and opening target to `parseSchedule`. The evaluator takes the current UTC epoch time in milliseconds and returns the current and next transitions. When recording an intent, combine the pool and schedule revision with the transition key. The key uses the scheduled local date and transition kind, so the same boundary keeps its identity if time zone data shifts its resolved UTC instant.

A repeated local hour uses the first occurrence for an opening and the last occurrence for a closing. A boundary in a skipped hour moves to the first valid instant. A window that fits entirely inside the gap is skipped. Overlapping or touching windows form one continuous open period.

Set a scheduled manual override's expiry to the next transition when recording it. An active open override accepts a positive safe integer count or `null` to leave capacity unpinned. The resolver throws a `RangeError` for an invalid active count. Overrides without a schedule may persist until cleared. Switching a schedule off preserves the current availability and allows capacity demand to be recalculated.

The controller must apply budget holds, capacity constraints and activity rules before changing the fleet. Run `bun install --frozen-lockfile`, `bun run check` and `bun test` from this directory.

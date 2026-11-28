# Dashboard metrics

This package selects chart ranges and aggregates provider and Buildkite minute data. It runs with Bun 1.4.4.

```sh
bun install --frozen-lockfile
bun run check
bun test
```

## Chart ranges

`selectMetricsRange` returns a half-open interval, display bucket width, and storage tier. It accepts UTC Unix milliseconds. Rolling ranges end at the last completed sample interval for the selected tier. The short presets use ten-second data when live samples are available and use minute data otherwise. Calendar presets begin at local midnight in a named time zone. Weeks begin on Monday. Custom ranges use progressively coarser stored tiers based on age and the 720-point limit.

## Minute roll-ups

Call `rollupMinuteSeries` with a metric, fleet, pool, or pod scope, the caller's allowed pool IDs, and the pod histories and samples for one installation. Each pod has one lifetime with a start and optional exclusive end. A minute that intersects that lifetime expects a sample. Supply historical pods alongside replacements so a retired pod's observations stay associated with its own worker name and region.

The roll-up selects the newest fetch for each authorized pod, metric, and minute. Replaying a fetch produces the same points. Conflicting observations at the same latest fetch time fail the roll-up. A partial reading contributes after a completed revision arrives. Closed minute values contribute to a bucket only when every expected pod has a reading for that minute. An observed zero participates normally. Missing or incomplete minutes reduce coverage and produce a gap when no complete minute remains.

Each average and peak comes from the sums across pods for individual complete minutes. The peak is the highest one-minute average. Coverage records expected and reported pod-minutes, expected and complete minutes, sources, and latest fetch time. Counter totals are available for closed buckets fully covered by the query with every expected minute present.

The manager supplies verified grants, normalized samples, and the pod history. It can use the range selector's read tier for live samples and stored five-minute, hourly, or daily history. The minute roll-up consumes at most 48 hours of minute data and emits at most 720 points.

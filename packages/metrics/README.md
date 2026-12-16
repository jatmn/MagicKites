# Dashboard metrics

This package selects chart ranges and aggregates provider and Buildkite minute data. It runs with Bun 1.4.4.

```sh
bun install --frozen-lockfile
bun run check
bun test
```

## Chart ranges

`selectMetricsRange` returns a half-open interval, display bucket width, and storage tier. It accepts UTC Unix milliseconds. Rolling ranges end at the last completed sample interval for the selected tier. The short presets use ten-second data when live samples cover the full window and use minute data otherwise. Calendar presets begin at local midnight in a named time zone. Weeks begin on Monday. Custom ranges use progressively coarser stored tiers based on age and the 720-point limit.

Use `planMetricsReads(range, now)` to turn the selected range into ordered, non-overlapping read spans. Read rows whose UTC start is in each span's half-open interval. Each row fits entirely in its span. At a calendar or custom boundary, the planner uses finer retained rows and returns `readTier: null` for any remainder that needs to appear as a gap. Keep the selected display bucket width when assembling the series.

Send `live` spans to the manager's ten-second in-memory snapshot series. Use `rollupMinuteSeries` for normalized provider or Buildkite minute observations. The manager reads stored five-minute, hourly, and daily rows directly.

## Minute roll-ups

Call `rollupMinuteSeries` with a metric, fleet, pool, or pod scope, the caller's allowed pool IDs, and the pod histories and samples for one installation. Each pod has one lifetime with a start and optional exclusive end. A minute that intersects that lifetime expects a sample. Supply historical pods alongside replacements so a retired pod's observations stay associated with its own worker name and region.

The roll-up selects the newest fetch for each authorized pod, metric, and minute. Replaying a fetch produces the same points. Conflicting observations at the same latest fetch time fail the roll-up. A partial reading is counted until it is superseded and contributes a value after a completed revision arrives. Closed minute values contribute to a bucket only when every expected pod has a reading for that minute. An observed zero participates normally. Query boundaries that cut through a source minute leave a gap for that portion, since the whole source value covers time outside the query.

Each average and peak comes from the sums across pods for individual complete minutes. The peak is the highest one-minute average. Coverage records expected, reported and partial pod-minutes, plus expected and complete minutes. Reported pod-minutes count finalized numeric values. Partial pod-minutes count provisional observations, including fetches before the minute closed. Sources and latest fetch time reflect the newest eligible observations, including partial and null readings and readings from incomplete fleet or pool minutes. Counter totals are available for closed buckets fully covered by the query with every expected minute present.

The manager supplies verified grants, normalized samples, and the pod history. The minute roll-up consumes at most 48 hours of minute data and emits at most 720 points. Displayed metric labels and units in `analytics.ts` use plain language (for example **Data sent out**, **Time until a runner is ready**, **Runner disk (temporary)**, and **Jobs stopped for running out of memory**), while API metric IDs and dimension keys remain stable.

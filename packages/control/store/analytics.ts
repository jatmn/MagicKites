import { analyticsMetrics, type AnalyticsChoices, type AnalyticsContainerTime, type AnalyticsMetric } from "../../metrics/analytics.ts";
import { planMetricsReads, type MetricsRange } from "../../metrics/ranges.ts";
import type { BatchRunner, BatchStatement } from "./batch.ts";
import { confirmAfterMs, ramBlockBytes, tierWidths } from "./metrics.ts";
import { analyticFilter, analyticGroup, releaseValue, type AnalyticsSelection } from "./analytics-scope.ts";

export const analyticsSeriesLimit = 24;
export class TooManyAnalyticsSeries extends Error {}

export interface AnalyticsRange extends MetricsRange {
  now: number;
  /** Preserve absolute UTC rollup boundaries when a pair cannot be aligned. */
  native: boolean;
  /** Use retained five-minute price inputs when hourly rows cannot be paired. */
  fineCost?: boolean;
}

export interface AnalyticsValue {
  id: string;
  at: number;
  value: number | null;
  samples: number;
  sourceFrom?: number;
  sourceTo?: number;
}

const maxRows = analyticsSeriesLimit * 721;
const bucket = (time: string) => `$anchor + CAST((${time} - $anchor) / $width AS INTEGER) * $width`;
const hour = tierWidths.hourly;
const fiveMinutes = tierWidths["five-minute"];
const rangeArgs = (range: AnalyticsRange) => ({ $from: range.from, $to: range.to, $width: range.bucketMilliseconds, $anchor: range.native ? 0 : range.from });

const runnerColumns = { pool: "r.pool_id", runner: "r.runner_id", release: releaseValue };
const podColumns = { ...runnerColumns, region: "p.region" };
const runnerRegion = { ...runnerColumns, region: "a.region" };
const samplesColumns = { ...runnerColumns, pool: "a.pool_id", region: "coalesce(s.value ->> '$.region', a.region)" };
const unconfirmedPod = `r.state IN ('starting', 'ready', 'draining') AND coalesce((
  SELECT position FROM metric_watermarks WHERE name = 'collected:' || p.app_id), 0) <= p.last_seen_at + ${confirmAfterMs}`;
// A still-deleting runner is not sufficient evidence that its pod ended.
const podEnded = `r.deleted_at IS NOT NULL OR coalesce((
  SELECT position FROM metric_watermarks WHERE name = 'collected:' || p.app_id), 0) > p.last_seen_at + ${confirmAfterMs}`;
const runnerState = "s.value ->> '$.state'";
const workload = "s.value ->> '$.activity'";
const sampleRows = `FROM analytics_samples AS a LEFT JOIN json_each(a.runners_json) AS s
  LEFT JOIN runners AS r ON r.runner_id = s.value ->> '$.runnerId' AND r.pool_id = a.pool_id`;

export async function readAnalyticsChoices(store: BatchRunner, selection: AnalyticsSelection, from: number, to: number): Promise<AnalyticsChoices> {
  // A retired runner can still have measurements. Keep discovery scoped by the
  // runner's actual pool, including its historical release and pod regions.
  const poolScope = analyticFilter(selection, { pool: "pool_id" });
  const runnerScope = analyticFilter(selection, { pool: "r.pool_id" });
  const podScope = analyticFilter(selection, podColumns);
  const sampleScope = analyticFilter(selection, samplesColumns);
  const [pools, runners, regions, releases] = await store.runBatch([
    { sql: `SELECT pool_id AS id FROM pools WHERE ${poolScope.sql} ORDER BY id`, args: poolScope.args },
    {
      sql: `SELECT r.runner_id AS id, r.planned_name || ' · ' || r.pool_id AS label FROM runners AS r
        WHERE ${runnerScope.sql} AND r.created_at < $to AND (r.deleted_at IS NULL OR r.deleted_at >= $from)
        ORDER BY r.planned_name, r.pool_id, r.created_at DESC`,
      args: { ...runnerScope.args, $from: from, $to: to },
    },
    {
      sql: `SELECT DISTINCT p.region AS id FROM pods AS p JOIN runners AS r USING (runner_id)
        WHERE ${podScope.sql} AND p.first_seen_at < $to AND p.last_seen_at >= $from
        UNION SELECT DISTINCT ${samplesColumns.region} AS id ${sampleRows}
          WHERE a.observed_at >= $from AND a.observed_at < $to AND ${sampleScope.sql} ORDER BY id`,
      args: { ...podScope.args, $from: from, $to: to },
    },
    {
      sql: `SELECT DISTINCT ${releaseValue} AS id FROM runners AS r WHERE ${runnerScope.sql}
        AND r.created_at < $to AND (r.deleted_at IS NULL OR r.deleted_at >= $from) ORDER BY id`,
      args: { ...runnerScope.args, $from: from, $to: to },
    },
  ]);
  const choices = (rows: typeof pools) => rows!.map(({ id, label }) => ({ id: String(id), label: String(label ?? id) }));
  return { pool: choices(pools), runner: choices(runners), region: choices(regions), release: choices(releases) };
}

function utilization(selection: AnalyticsSelection, range: AnalyticsRange, field: string): BatchStatement {
  const scope = analyticFilter(selection, samplesColumns);
  const group = analyticGroup(selection, samplesColumns);
  const lifecycle = field === "running" || field === "starting" || field === "draining";
  const observed = lifecycle ? runnerState : workload;
  const match = lifecycle ? field === "running" ? `(${runnerState}) = 'ready'` :
    field === "starting" ? `(${runnerState}) IN ('creating', 'starting')`
      : `(${runnerState}) IN ('draining', 'deleting')` : `(${workload}) = $state`;
  const value = field === "runners" ? "count(r.runner_id)"
    : `CASE WHEN count(r.runner_id) = count(${observed}) THEN sum(CASE WHEN ${match} THEN 1 ELSE 0 END) END`;
  return {
    sql: `WITH counts AS (
      SELECT ${group} AS id, a.slot, min(a.observed_at) AS actualAt, ${value} AS amount
      ${sampleRows} WHERE a.slot >= $from / 300000 * 300000 AND a.slot < $to
        AND a.observed_at >= $from AND a.observed_at < $to AND ${scope.sql}
      GROUP BY 1, a.slot
    )
    SELECT id, ${bucket("actualAt")} AS at, avg(amount) AS value, count(amount) AS samples
    FROM counts WHERE id IS NOT NULL GROUP BY id, at LIMIT ${maxRows + 1}`,
    args: { ...scope.args, ...rangeArgs(range), ...(field === "runners" || lifecycle ? {} : { $state: field }) },
  };
}

function jobs(selection: AnalyticsSelection, range: AnalyticsRange, field: string): BatchStatement {
  const scope = analyticFilter(selection, runnerRegion);
  const group = analyticGroup(selection, runnerRegion);
  const values: Record<string, string> = {
    jobs: "count(*)",
    successRate: "100.0 * sum(outcome = 'passed') / nullif(sum(outcome <> 'canceled'), 0)",
    passed: "sum(outcome = 'passed')",
    failed: "sum(outcome IN ('failed', 'soft-failed', 'timed-out'))",
    canceled: "sum(outcome = 'canceled')",
    timedOut: "sum(outcome = 'timed-out')",
    duration: "avg((finished_at - started_at) / 1000.0)",
    wait: "avg((started_at - runnable_at) / 1000.0)",
  };
  // A successful complete read can contribute a zero count; timing metrics
  // need an observed job. No provider read and no job leaves a gap.
  const count = field !== "duration" && field !== "wait" && field !== "successRate";
  const coveredScope = analyticFilter(selection, samplesColumns);
  const coveredGroup = analyticGroup(selection, samplesColumns);
  const poolFilter = analyticFilter({ ...selection, filters: selection.filters.pool ? { pool: selection.filters.pool } : {} }, { pool: "p.pool_id" });
  const selectedRunnerPool = selection.filters.runner ? `AND EXISTS (
    SELECT 1 FROM runners AS chosen WHERE chosen.pool_id = p.pool_id AND chosen.runner_id = $runner
  )` : "";
  const overlaps = "a.slot >= $firstSlot AND a.slot < $to AND a.slot + 300000 <= $now";
  const splitCoverage = range.bucketMilliseconds < fiveMinutes || range.from % fiveMinutes !== 0 || range.bucketMilliseconds % fiveMinutes !== 0;
  return {
    sql: `WITH${count && splitCoverage ? " RECURSIVE" : ""} observed AS (
      SELECT ${group} AS id, ${bucket("finished_at")} AS at, ${values[field]} AS value,
        ${field === "wait" ? "count(runnable_at)" : "count(*)"} AS samples
      FROM analytics_jobs AS a JOIN runners AS r USING (runner_id)
      WHERE finished_at >= $from AND finished_at < $to AND ${scope.sql}
      GROUP BY id, at
    )${count ? `, eligiblePools AS (
      SELECT p.pool_id, p.archived_at FROM pools AS p WHERE ${poolFilter.sql} ${selectedRunnerPool}
    ), poolSlots AS (
      SELECT a.slot
      FROM analytics_samples AS a JOIN eligiblePools AS p ON p.pool_id = a.pool_id
      WHERE ${overlaps}
      GROUP BY a.slot
      HAVING count(*) = (SELECT count(*) FROM eligiblePools AS p WHERE p.archived_at IS NULL OR p.archived_at > a.slot)
    ), observedSlots AS (
      SELECT ${coveredGroup} AS id, a.slot, count(r.runner_id) AS runners, count(j.runner_id) AS covered
      ${sampleRows}
      LEFT JOIN analytics_job_reads AS j ON j.runner_id = r.runner_id AND j.slot = a.slot
      JOIN poolSlots AS available ON available.slot = a.slot
      WHERE ${overlaps} AND ${coveredScope.sql}
      GROUP BY 1, a.slot
    ), ${splitCoverage ? `coverageParts AS (
      SELECT id, slot, ${bucket("max(slot, $from)")} AS at FROM observedSlots WHERE runners = covered
      UNION ALL
      SELECT id, slot, at + $width FROM coverageParts WHERE at + $width < min(slot + 300000, $to)
    ), covered AS (
      SELECT id, at, count(*) AS samples FROM coverageParts GROUP BY id, at
      HAVING sum(min(slot + 300000, at + $width, $to) - max(slot, at, $from))
        = min(at + $width, $to) - max(at, $from)
    )` : `covered AS (
      SELECT id, ${bucket("slot")} AS at, count(*) AS samples
      FROM observedSlots WHERE runners = covered
      GROUP BY id, at
      HAVING sum(min(slot + 300000, $to) - max(slot, $from))
        = min(at + $width, $to) - max(at, $from)
    )`}, points AS (
      SELECT * FROM observed WHERE value > 0 OR EXISTS (
        SELECT 1 FROM covered WHERE covered.at = observed.at AND covered.id = observed.id
      ) UNION ALL
      SELECT covered.id, covered.at, 0 AS value, covered.samples FROM covered
        WHERE NOT EXISTS (SELECT 1 FROM observed WHERE observed.at = covered.at AND observed.id = covered.id)
    )` : ""}
    SELECT * FROM ${count ? "points" : "observed"} WHERE id IS NOT NULL LIMIT ${maxRows + 1}`,
    args: { ...scope.args, ...rangeArgs(range), ...(count ? {
      $firstSlot: Math.floor(range.from / 300_000) * 300_000, $now: range.now,
    } : {}) },
  };
}

function registration(selection: AnalyticsSelection, range: AnalyticsRange): BatchStatement {
  const scope = analyticFilter(selection, runnerRegion);
  const group = analyticGroup(selection, runnerRegion);
  return {
    sql: `SELECT ${group} AS id, ${bucket("connected_at")} AS at, avg(duration_ms / 1000.0) AS value, count(*) AS samples
      FROM analytics_registrations AS a JOIN runners AS r USING (runner_id)
      WHERE connected_at >= $from AND connected_at < $to AND ${scope.sql} AND ${group} IS NOT NULL
      GROUP BY id, at LIMIT ${maxRows + 1}`,
    args: { ...scope.args, ...rangeArgs(range) },
  };
}

function operations(selection: AnalyticsSelection, range: AnalyticsRange, field: string): BatchStatement {
  const columns = {
    ...runnerColumns, pool: "o.pool_id",
    region: "(SELECT region FROM pods WHERE runner_id = r.runner_id AND first_seen_at <= o.finished_at ORDER BY first_seen_at DESC LIMIT 1)",
  };
  const scope = analyticFilter(selection, columns);
  const group = analyticGroup(selection, columns);
  const values: Record<string, string> = {
    scale: "o.kind = 'scale'",
    succeeded: "o.phase = 'done'",
    deferred: "o.phase = 'deferred'",
    errors: "o.phase = 'needs_attention'",
    timeouts: "(o.error_code LIKE '%timeout%' OR o.error_code LIKE '%deadline%')",
  };
  return {
    sql: `SELECT ${group} AS id, ${bucket("o.finished_at")} AS at,
        sum(CASE WHEN ${values[field]} THEN 1 ELSE 0 END) AS value, count(*) AS samples
      FROM operations AS o LEFT JOIN runners AS r ON r.pool_id = o.pool_id AND r.runner_id = o.runner_id
      WHERE o.finished_at >= $from AND o.finished_at < $to AND ${scope.sql} AND ${group} IS NOT NULL
      GROUP BY id, at LIMIT ${maxRows + 1}`,
    args: { ...scope.args, ...rangeArgs(range) },
  };
}

function resources(selection: AnalyticsSelection, range: AnalyticsRange,
  definition: Extract<typeof analyticsMetrics[AnalyticsMetric], { type: "resources" }>): BatchStatement | null {
  const metric = definition.field;
  const peak = "peak" in definition;
  const scope = analyticFilter(selection, podColumns);
  const group = analyticGroup(selection, podColumns);
  const spans = planMetricsReads(range, range.now).filter(({ readTier }) => readTier !== null);
  if (!spans.length) return null;
  const args: Record<string, unknown> = {
    ...scope.args, $width: range.bucketMilliseconds, $anchor: range.native ? 0 : range.from, $metric: metric,
  };
  const simpleScope = !selection.filters.region && !selection.filters.release && !selection.filters.runner;
  const aggregatePeak = peak && simpleScope ? selection.group === "pool" || (selection.group === "fleet" &&
    (selection.filters.pool || selection.pools !== "*" && selection.pools.length === 1)) ? "pool" :
    selection.group === "fleet" && selection.pools === "*" ? "fleet" : null : null;
  const timelines: string[] = [];
  const spansSql = spans.map(({ readTier, from, to }, index) => {
    const sourceFrom = `$from${index}`;
    const sourceTo = `$to${index}`;
    args[sourceFrom] = from;
    args[sourceTo] = to;
    const width = readTier === "minute" ? 60_000 : tierWidths[readTier as keyof typeof tierWidths];
    if (aggregatePeak && readTier !== "minute") {
      const sourceScope = aggregatePeak === "pool" ? analyticFilter(selection, { pool: "m.scope_id" }).sql
        : "$all = 1 AND json_array_length($pools) = 0";
      const id = selection.group === "pool" ? "m.scope_id" : "'*'";
      return `SELECT ${id} AS id, m.bucket_start AS started, ${width / 60_000} AS minutes, 0 AS integrated, m.peak AS readingPeak,
          m.peak IS NOT NULL AND m.complete_minutes = m.expected_minutes AND m.expected_minutes > 0 AS complete
        FROM metric_buckets AS m WHERE m.tier = '${readTier}' AND m.scope_kind = '${aggregatePeak}'
          AND m.metric = $metric AND ${sourceScope}
          AND m.bucket_start >= ${sourceFrom} AND m.bucket_start < ${sourceTo}
          AND m.bucket_start + ${width} <= ${bucket("m.bucket_start")} + $width`;
    }
    const podsCte = `pods${index}`;
    const spanSlots = `spanSlots${index}`;
    // Pre-filter pods active in [sourceFrom, sourceTo) and emit only each pod's
    // overlapping slots instead of a Cartesian join against the full timeline.
    timelines.push(`${podsCte} AS (
      SELECT ${group} AS id, p.pod_id AS pod,
        CASE WHEN p.first_seen_at <= ${sourceFrom} THEN ${sourceFrom}
          ELSE ${sourceFrom} + ((p.first_seen_at - ${sourceFrom}) / ${width}) * ${width} END AS firstAt,
        CASE WHEN ${unconfirmedPod} THEN ${sourceTo}
          ELSE min(${sourceTo}, p.last_seen_at + 1) END AS limitAt
      FROM pods AS p JOIN runners AS r ON p.runner_id = r.runner_id
      WHERE p.first_seen_at < ${sourceTo}
        AND (p.last_seen_at >= ${sourceFrom} OR (${unconfirmedPod}))
        AND ${scope.sql}
    ), ${spanSlots}(id, pod, at, limitAt) AS (
      SELECT id, pod, firstAt, limitAt FROM ${podsCte} WHERE firstAt < limitAt
      UNION ALL
      SELECT id, pod, at + ${width}, limitAt FROM ${spanSlots} WHERE at + ${width} < limitAt
    )`);
    const reading = readTier === "minute" ? {
      source: "pod_minutes",
      match: "m.pod_id = s.pod AND m.minute_start = s.at",
      integrated: "m.value",
      peak: "m.value",
      complete: "m.value IS NOT NULL AND m.partial = 0 AND m.fetched_at >= s.at + 60000",
    } : {
      source: "metric_buckets",
      match: `m.scope_kind = 'pod' AND m.scope_id = s.pod AND m.tier = '${readTier}' AND m.bucket_start = s.at`,
      integrated: "m.average * m.complete_minutes",
      peak: "m.peak",
      complete: "m.average IS NOT NULL AND m.expected_minutes > 0 AND m.complete_minutes = m.expected_minutes",
    };
    return `SELECT s.id AS id, s.at AS started, ${width / 60_000} AS minutes, ${reading.integrated} AS integrated,
        ${reading.peak} AS readingPeak,
        ${reading.complete} AS complete
      FROM ${spanSlots} AS s
      LEFT JOIN ${reading.source} AS m ON ${reading.match} AND m.metric = $metric
      WHERE s.at + ${width} <= ${bucket("s.at")} + $width`;
  });
  const value = metric === "outboundBytes" ? "sum(integrated) / 1e9"
    : `${peak ? "max(peak)" : "sum(integrated) / sum(minutes)"} ${metric === "cpuCores" ? "" : "/ 1073741824.0"}`;
  return {
    sql: `WITH RECURSIVE ${timelines.length ? timelines.join(", ") + ", " : ""}inputs AS (${spansSql.join(" UNION ALL ")}), observed AS (
      SELECT id, started, minutes, sum(integrated) AS integrated,
        CASE WHEN minutes = 1 OR count(*) = 1 THEN sum(readingPeak) END AS peak
      FROM inputs WHERE id IS NOT NULL GROUP BY id, started, minutes HAVING min(complete) = 1
    )
    SELECT id, ${bucket("started")} AS at, ${value} AS value, sum(minutes) AS samples,
      min(started) AS sourceFrom, max(started + minutes * 60000) AS sourceTo
    FROM observed GROUP BY id, at LIMIT ${maxRows + 1}`,
    args,
  };
}

function lifetimes(selection: AnalyticsSelection, range: AnalyticsRange, field: "hours" | "lifetime" | "active"): BatchStatement {
  const scope = analyticFilter(selection, podColumns);
  const group = analyticGroup(selection, podColumns);
  const lifetimes = `SELECT ${group} AS id, p.first_seen_at AS first, p.last_seen_at + 60000 AS through,
    (${podEnded}) AS ended
    FROM pods AS p JOIN runners AS r ON r.runner_id = p.runner_id
    WHERE p.first_seen_at < $to AND p.last_seen_at + 60000 >= $from AND ${scope.sql}`;
  return {
    sql: field === "lifetime" ? `WITH observed AS (${lifetimes})
      SELECT id, ${bucket("through")} AS at, avg((through - first) / 3600000.0) AS value, count(*) AS samples
      FROM observed WHERE ended AND id IS NOT NULL AND through >= $from AND through < $to
      GROUP BY id, at LIMIT ${maxRows + 1}` : `WITH RECURSIVE windows(at) AS (
        SELECT ${bucket("$from")} UNION ALL SELECT at + $width FROM windows WHERE at + $width < $to
      ), observed AS (${lifetimes})
      SELECT id, at, 1.0 * sum(min(through, at + $width, $to) - max(first, at, $from)) /
        ${field === "active" ? "(min(at + $width, $to) - max(at, $from))" : "3600000.0"} AS value,
        count(*) AS samples FROM windows JOIN observed ON first < min(at + $width, $to) AND through > max(at, $from)
      WHERE id IS NOT NULL GROUP BY id, at LIMIT ${maxRows + 1}`,
    args: { ...scope.args, ...rangeArgs(range) },
  };
}

export async function readAnalyticsContainerTimes(store: BatchRunner, selection: AnalyticsSelection, from: number, to: number): Promise<{
  containersList: AnalyticsContainerTime[]; moreContainers: boolean; lifetimeCounts: number[]; observedRunnerHours: number | null;
}> {
  const scope = analyticFilter(selection, podColumns);
  const periods = `SELECT p.pod_id AS podId, r.planned_name AS runner, r.pool_id AS poolId,
    (min($to, p.last_seen_at + 60000) - p.first_seen_at) / 3600000.0 AS hours,
    max(0, min($to, p.last_seen_at + 60000) - max($from, p.first_seen_at)) / 3600000.0 AS periodHours,
    (${podEnded}) AND p.last_seen_at + 60000 < $to AS ended
    FROM pods AS p JOIN runners AS r ON r.runner_id = p.runner_id
    WHERE p.first_seen_at < $to AND p.last_seen_at + 60000 >= $from AND ${scope.sql}`;
  const args = { ...scope.args, $from: from, $to: to };
  const [rows, summaryRows] = await store.runBatch([
    { sql: `SELECT * FROM (${periods}) ORDER BY hours DESC, podId LIMIT 51`, args },
    {
      sql: `SELECT
        sum(CASE WHEN ended AND hours < (5.0 / 60) THEN 1 ELSE 0 END) AS b0,
        sum(CASE WHEN ended AND hours >= (5.0 / 60) AND hours < 0.5 THEN 1 ELSE 0 END) AS b1,
        sum(CASE WHEN ended AND hours >= 0.5 AND hours < 2 THEN 1 ELSE 0 END) AS b2,
        sum(CASE WHEN ended AND hours >= 2 AND hours < 12 THEN 1 ELSE 0 END) AS b3,
        sum(CASE WHEN ended AND hours >= 12 THEN 1 ELSE 0 END) AS b4,
        sum(periodHours) AS hours
      FROM (${periods})`,
      args,
    },
  ]);
  const summary = summaryRows![0];
  const lifetimeCounts = summary ? [
    Number(summary.b0 ?? 0), Number(summary.b1 ?? 0), Number(summary.b2 ?? 0),
    Number(summary.b3 ?? 0), Number(summary.b4 ?? 0),
  ] : [0, 0, 0, 0, 0];
  return {
    containersList: rows!.slice(0, 50).map(({ podId, runner, poolId, hours, ended }) => ({
      podId: String(podId), runner: String(runner), poolId: String(poolId), hours: Number(hours), ended: ended === 1,
    })),
    moreContainers: rows!.length > 50, lifetimeCounts,
    observedRunnerHours: typeof summary?.hours === "number" ? summary.hours as number : null,
  };
}

export async function readAnalyticsJobMean(store: BatchRunner, selection: AnalyticsSelection, from: number, to: number): Promise<number | null> {
  const scope = analyticFilter(selection, runnerRegion);
  const [rows] = await store.runBatch([{
    sql: `SELECT avg((finished_at - started_at) / 1000.0) AS average
      FROM analytics_jobs AS a JOIN runners AS r USING (runner_id) WHERE finished_at >= $from AND finished_at < $to AND ${scope.sql}`,
    args: { ...scope.args, $from: from, $to: to },
  }]);
  return typeof rows![0]?.average === "number" ? rows![0]!.average as number : null;
}

function providerCosts(selection: AnalyticsSelection, range: AnalyticsRange): BatchStatement {
  const columns = { ...runnerColumns, region: "p.region" };
  const scope = analyticFilter(selection, columns);
  const group = analyticGroup(selection, columns);
  return {
    sql: `WITH ranked AS (
      SELECT c.app_id, c.pool_id, c.observed_at, c.monthly_cost, ${bucket("c.observed_at")} AS at,
        row_number() OVER (PARTITION BY c.app_id, ${bucket("c.observed_at")} ORDER BY c.observed_at DESC) AS recent
      FROM cost_snapshots AS c WHERE c.observed_at >= $from AND c.observed_at < $to
        AND ($all = 1 OR c.pool_id IN (SELECT value FROM json_each($pools)))
    ), snapshots AS (
      SELECT ${group} AS id, c.at, c.monthly_cost AS cost
      FROM ranked AS c JOIN runners AS r ON r.app_id = c.app_id AND r.pool_id = c.pool_id
      LEFT JOIN pods AS p ON p.pod_id = (
        SELECT pod_id FROM pods WHERE runner_id = r.runner_id AND first_seen_at <= c.observed_at
        ORDER BY first_seen_at DESC, pod_id LIMIT 1)
      WHERE c.recent = 1 AND ${scope.sql}
    )
    SELECT id, at, sum(cost) AS value, count(*) AS samples
    FROM snapshots WHERE id IS NOT NULL GROUP BY id, at LIMIT ${maxRows + 1}`,
    args: { ...scope.args, ...rangeArgs(range) },
  };
}

function costs(selection: AnalyticsSelection, range: AnalyticsRange, field: string): BatchStatement {
  const scope = analyticFilter(selection, podColumns);
  const group = analyticGroup(selection, podColumns);
  const idleScope = analyticFilter(selection, samplesColumns);
  const jobScope = analyticFilter(selection, runnerRegion);
  const jobGroup = analyticGroup(selection, runnerRegion);
  const summarizeSpend = field === "measuredSpend";
  const estimatedUtilization = field === "idleCost" || field === "busyCost";
  const interval = field === "perJob" || field === "perBuildMinute" ? "JOIN denoms AS d USING (id, at)" : "";
  // Basic SQLite works on both adapters, including builds without the optional ceil() function.
  const memBlocks = `CAST(m.average / ${ramBlockBytes}.0 AS INTEGER)`;
  const rounded = `(${memBlocks} + (m.average > ${memBlocks} * ${ramBlockBytes}))`;
  const value = field === "perJob" ? "spend / nullif(jobs, 0)" : field === "perBuildMinute" ? "spend / nullif(buildMinutes, 0)" : "spend";
  return {
    // As in measurePeriod, use one usage tier per hour and the rate effective
    // at that hour. The spend summary also reports missing price coverage.
    sql: `WITH RECURSIVE marks AS (
      SELECT min($to, coalesce((SELECT position FROM metric_watermarks WHERE name = 'rollup:five-minute'), $from)) AS through,
        coalesce((SELECT position FROM metric_watermarks WHERE name = 'rollup:hourly'), $from) AS hourly
    ), limits AS (
      SELECT through, CASE WHEN $width >= ${hour} AND NOT $fineCost THEN min(hourly, through / ${hour} * ${hour}) ELSE $fineRetainedFrom END AS split,
        ($from + ${hour - 1}) / ${hour} * ${hour} AS firstHour,
        ($from + ${fiveMinutes - 1}) / ${fiveMinutes} * ${fiveMinutes} AS firstFive FROM marks
    ), hours(started) AS (
      SELECT firstHour FROM limits WHERE firstHour + ${hour} <= split
      UNION ALL SELECT started + ${hour} FROM hours CROSS JOIN limits WHERE started + ${2 * hour} <= split
    ), fives(started) AS (
      SELECT max(firstFive, split) FROM limits WHERE max(firstFive, split) + ${fiveMinutes} <= through
      UNION ALL SELECT started + ${fiveMinutes} FROM fives CROSS JOIN limits WHERE started + ${2 * fiveMinutes} <= through
    ), edges(started) AS (
      -- An incomplete leading hour uses the retained five-minute rows.
      SELECT firstFive FROM limits WHERE firstFive + ${fiveMinutes} <= min(split, firstHour)
        AND firstFive >= $fineRetainedFrom
      UNION ALL SELECT started + ${fiveMinutes} FROM edges CROSS JOIN limits
        WHERE started + ${2 * fiveMinutes} <= min(split, firstHour)
    ), slots AS (
      SELECT started, 'hourly' AS tier, ${hour} AS width FROM hours
      UNION ALL SELECT started, 'five-minute', ${fiveMinutes} FROM fives
      UNION ALL SELECT started, 'five-minute', ${fiveMinutes} FROM edges
    ), ratedSlots AS (
      SELECT s.started, s.tier, s.width, c.effective_from, c.cpu_core_hour, c.ram_block_hour, c.egress_gb
      FROM slots AS s
      LEFT JOIN rate_cards AS c ON c.effective_from = (
        SELECT max(rate.effective_from) FROM rate_cards AS rate WHERE rate.effective_from <= s.started)
      WHERE s.started + s.width <= ${bucket("s.started")} + $width
    ), expected AS (
      SELECT ${group} AS id, r.runner_id AS runner, p.pod_id AS pod, p.first_seen_at / 60000 * 60000 AS first,
        CASE WHEN ${unconfirmedPod} THEN $to ELSE p.last_seen_at / 60000 * 60000 + 60000 END AS last
      FROM pods AS p JOIN runners AS r ON r.runner_id = p.runner_id
      WHERE p.first_seen_at < $to AND (p.last_seen_at >= $from OR (${unconfirmedPod})) AND ${scope.sql}
    ), podHours(id, runner, pod, started, limitAt) AS (
      SELECT p.id, p.runner, p.pod,
        CASE WHEN p.first <= l.firstHour THEN l.firstHour
          ELSE l.firstHour + ((p.first - l.firstHour) / ${hour}) * ${hour} END,
        min(l.split - ${hour} + 1, p.last)
      FROM expected AS p CROSS JOIN limits AS l
      WHERE l.firstHour + ${hour} <= l.split
        AND (CASE WHEN p.first <= l.firstHour THEN l.firstHour
          ELSE l.firstHour + ((p.first - l.firstHour) / ${hour}) * ${hour} END) < min(l.split - ${hour} + 1, p.last)
      UNION ALL
      SELECT id, runner, pod, started + ${hour}, limitAt FROM podHours WHERE started + ${hour} < limitAt
    ), podFives(id, runner, pod, started, limitAt) AS (
      SELECT p.id, p.runner, p.pod,
        CASE WHEN p.first <= max(l.firstFive, l.split) THEN max(l.firstFive, l.split)
          ELSE max(l.firstFive, l.split) + ((p.first - max(l.firstFive, l.split)) / ${fiveMinutes}) * ${fiveMinutes} END,
        min(l.through - ${fiveMinutes} + 1, p.last)
      FROM expected AS p CROSS JOIN limits AS l
      WHERE max(l.firstFive, l.split) + ${fiveMinutes} <= l.through
        AND (CASE WHEN p.first <= max(l.firstFive, l.split) THEN max(l.firstFive, l.split)
          ELSE max(l.firstFive, l.split) + ((p.first - max(l.firstFive, l.split)) / ${fiveMinutes}) * ${fiveMinutes} END) < min(l.through - ${fiveMinutes} + 1, p.last)
      UNION ALL
      SELECT id, runner, pod, started + ${fiveMinutes}, limitAt FROM podFives WHERE started + ${fiveMinutes} < limitAt
    ), podEdges(id, runner, pod, started, limitAt) AS (
      SELECT p.id, p.runner, p.pod,
        CASE WHEN p.first <= l.firstFive THEN l.firstFive
          ELSE l.firstFive + ((p.first - l.firstFive) / ${fiveMinutes}) * ${fiveMinutes} END,
        min(min(l.split, l.firstHour) - ${fiveMinutes} + 1, p.last)
      FROM expected AS p CROSS JOIN limits AS l
      WHERE l.firstFive + ${fiveMinutes} <= min(l.split, l.firstHour) AND l.firstFive >= $fineRetainedFrom
        AND (CASE WHEN p.first <= l.firstFive THEN l.firstFive
          ELSE l.firstFive + ((p.first - l.firstFive) / ${fiveMinutes}) * ${fiveMinutes} END) < min(min(l.split, l.firstHour) - ${fiveMinutes} + 1, p.last)
      UNION ALL
      SELECT id, runner, pod, started + ${fiveMinutes}, limitAt FROM podEdges WHERE started + ${fiveMinutes} < limitAt
    ), podSlots AS (
      SELECT id, runner, pod, started, 'hourly' AS tier FROM podHours
      UNION ALL SELECT id, runner, pod, started, 'five-minute' FROM podFives
      UNION ALL SELECT id, runner, pod, started, 'five-minute' FROM podEdges
    ), native AS (
      SELECT p.id, p.runner, p.pod, t.started AS bucket_start, t.width AS nativeWidth,
        sum(CASE m.metric
          WHEN 'cpuCores' THEN m.average * m.complete_minutes / 60.0 * t.cpu_core_hour
          WHEN 'ramBytes' THEN coalesce(m.total, ${rounded} * m.complete_minutes) / 60.0 * t.ram_block_hour
          WHEN 'outboundBytes' THEN m.average * m.complete_minutes / 1e9 * t.egress_gb END) / 1e6 AS cost,
        count(m.metric) = 3 AND min(m.average IS NOT NULL AND t.effective_from IS NOT NULL AND m.complete_minutes = m.expected_minutes) AS complete
      FROM podSlots AS p
      JOIN ratedSlots AS t ON t.tier = p.tier AND t.started = p.started
      LEFT JOIN metric_buckets AS m ON m.scope_kind = 'pod' AND m.scope_id = p.pod AND m.tier = t.tier
        AND m.bucket_start = t.started AND m.metric IN ('cpuCores', 'ramBytes', 'outboundBytes')
      GROUP BY p.id, p.runner, p.pod, t.started, t.width
    )${estimatedUtilization ? `, idle AS (
      SELECT r.runner_id AS runner, ${bucket("a.slot")} AS at, avg((${workload}) = 'idle' OR (${workload}) = 'paused') AS idleShares
      ${sampleRows} WHERE a.slot >= $from AND a.slot + 300000 <= $to AND ${idleScope.sql} AND r.runner_id IS NOT NULL
      GROUP BY runner, at HAVING count(${workload}) = count(r.runner_id)
    )` : ""}, priced AS (
      SELECT id, ${bucket("bucket_start")} AS at,
        sum(cost${estimatedUtilization ? field === "idleCost" ? " * idleShares" : " * (1 - idleShares)" : ""}) AS spend,
        count(*) AS samples, min(bucket_start) AS sourceFrom, max(bucket_start + nativeWidth) AS sourceTo,
        min(complete) AS complete
      FROM native ${estimatedUtilization ? `LEFT JOIN idle AS i ON native.runner = i.runner AND i.at = ${bucket("native.bucket_start")}` : ""}
      WHERE id IS NOT NULL GROUP BY id, ${bucket("bucket_start")}${summarizeSpend ? "" :
        ` HAVING min(complete) = 1${estimatedUtilization ? " AND count(idleShares) = count(*)" : ""}`}
    )${interval ? `, denoms AS (
      SELECT ${jobGroup} AS id, ${bucket("finished_at")} AS at, count(*) AS jobs,
        sum((finished_at - started_at) / 60000.0) AS buildMinutes
      FROM analytics_jobs AS a JOIN runners AS r USING (runner_id)
      WHERE finished_at >= $from AND finished_at < $to AND ${jobScope.sql}
      GROUP BY id, at
    )` : ""}
    ${summarizeSpend ? `SELECT sum(spend) AS value, coalesce(min(complete), 1) = 0 OR EXISTS (
      SELECT 1 FROM expected CROSS JOIN marks
      WHERE id IS NOT NULL AND max(first, through, $from) < min(last, $closedTo)
    ) AS incomplete FROM priced` :
      `SELECT id, at, ${value} AS value, samples, sourceFrom, sourceTo FROM priced ${interval} LIMIT ${maxRows + 1}`}`,
    args: { ...scope.args, ...rangeArgs(range), $fineCost: range.fineCost ? 1 : 0,
      $fineRetainedFrom: Math.ceil((range.now - 35 * 86_400_000) / fiveMinutes) * fiveMinutes,
      ...(summarizeSpend ? { $closedTo: Math.floor(Math.min(range.to, range.now) / 60_000) * 60_000 } : {}) },
  };
}

/** Build one analytics metric query so callers can batch multiple metrics into a single store roundtrip. */
export function buildAnalyticsValueQuery(
  selection: AnalyticsSelection, range: AnalyticsRange, metric: AnalyticsMetric,
): BatchStatement | null {
  const definition = analyticsMetrics[metric];
  return definition.type === "resources" ? resources(selection, range, definition)
    : definition.type === "utilization" ? utilization(selection, range, definition.field)
    : definition.type === "jobs" ? jobs(selection, range, definition.field)
    : definition.type === "registration" ? registration(selection, range)
    : definition.type === "operations" ? operations(selection, range, definition.field)
    : definition.type === "lifetime" ? lifetimes(selection, range, definition.field)
    : definition.field === "providerCost" ? providerCosts(selection, range)
    : costs(selection, range, definition.field);
}

/** Parse raw rows returned by `buildAnalyticsValueQuery`. */
export function parseAnalyticsValueRows(rows: readonly Record<string, unknown>[]): AnalyticsValue[] {
  if (rows.length > maxRows || new Set(rows.map(({ id }) => id)).size > analyticsSeriesLimit) throw new TooManyAnalyticsSeries();
  return rows.map(({ id, at, value, samples, sourceFrom, sourceTo }) => ({
    id: String(id), at: Number(at), value: value === null ? null : Number(value), samples: Number(samples),
    ...(typeof sourceFrom === "number" && typeof sourceTo === "number" ? { sourceFrom, sourceTo } : {}),
  }));
}

/** Build the spend summary statement so callers can batch it with other reads. */
export function buildAnalyticsSpendQuery(selection: AnalyticsSelection, range: AnalyticsRange): BatchStatement {
  return costs(selection, range, "measuredSpend");
}

/** Build the job-mean statement so callers can batch it with other reads. */
export function buildAnalyticsJobMeanQuery(selection: AnalyticsSelection, from: number, to: number): BatchStatement {
  const scope = analyticFilter(selection, runnerRegion);
  return {
    sql: `SELECT avg((finished_at - started_at) / 1000.0) AS average
      FROM analytics_jobs AS a JOIN runners AS r USING (runner_id) WHERE finished_at >= $from AND finished_at < $to AND ${scope.sql}`,
    args: { ...scope.args, $from: from, $to: to },
  };
}

/** Sum every priced measurement, retaining whether the stated period had gaps. */
export async function readAnalyticsSpend(store: BatchRunner, selection: AnalyticsSelection, range: AnalyticsRange) {
  const [[row]] = await store.runBatch([buildAnalyticsSpendQuery(selection, range)]);
  return {
    value: row!.value === null ? null : Number(row!.value),
    incomplete: Number(row!.incomplete) === 1,
  };
}

export async function readAnalyticsValues(
  store: BatchRunner, selection: AnalyticsSelection, range: AnalyticsRange, metric: AnalyticsMetric,
): Promise<AnalyticsValue[]> {
  const query = buildAnalyticsValueQuery(selection, range, metric);
  if (!query) return [];
  const [rows] = await store.runBatch([query]);
  return parseAnalyticsValueRows(rows!);
}

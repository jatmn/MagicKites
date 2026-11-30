import { analyticsMetrics, type AnalyticsChoices, type AnalyticsMetric } from "../../metrics/analytics.ts";
import { planMetricsReads, type MetricsRange } from "../../metrics/ranges.ts";
import type { BatchRunner, BatchStatement } from "./batch.ts";
import { confirmAfterMs, ramBlockBytes, tierWidths } from "./metrics.ts";
import { analyticFilter, analyticGroup, releaseValue, type AnalyticsSelection } from "./analytics-scope.ts";

export const analyticsSeriesLimit = 24;
export class TooManyAnalyticsSeries extends Error {}

interface AnalyticsRange extends MetricsRange {
  now: number;
}

interface AnalyticsValue {
  id: string;
  at: number;
  value: number | null;
  samples: number;
}

const maxRows = analyticsSeriesLimit * 721;
const bucket = (time: string) => `CAST(${time} / $width AS INTEGER) * $width`;
const hour = tierWidths.hourly;
const fiveMinutes = tierWidths["five-minute"];
const rangeArgs = (range: AnalyticsRange) => ({ $from: range.from, $to: range.to, $width: range.bucketMilliseconds });

const runnerColumns = { pool: "r.pool_id", runner: "r.runner_id", release: releaseValue };
const podColumns = { ...runnerColumns, region: "p.region" };
const runnerRegion = { ...runnerColumns, region: "a.region" };
const samplesColumns = { ...runnerColumns, pool: "a.pool_id", region: "coalesce(s.value ->> '$.region', a.region)" };
const unconfirmedPod = `r.state IN ('starting', 'ready', 'draining') AND coalesce((
  SELECT position FROM metric_watermarks WHERE name = 'collected:' || p.app_id), 0) <= p.last_seen_at + ${confirmAfterMs}`;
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

function utilization(selection: AnalyticsSelection, range: AnalyticsRange, field: "runners" | "busy" | "idle" | "paused"): BatchStatement {
  const scope = analyticFilter(selection, samplesColumns);
  const group = analyticGroup(selection, samplesColumns);
  const value = field === "runners" ? "count(r.runner_id)"
    : `CASE WHEN count(r.runner_id) = count(${workload}) THEN sum(CASE WHEN (${workload}) = $state THEN 1 ELSE 0 END) END`;
  return {
    sql: `WITH counts AS (
      SELECT ${group} AS id, a.slot, ${value} AS amount
      ${sampleRows} WHERE a.slot >= $from / 300000 * 300000 AND a.slot < $to
        AND a.observed_at >= $from AND a.observed_at < $to AND ${scope.sql}
      GROUP BY id, a.slot
    )
    SELECT id, ${bucket("slot")} AS at, avg(amount) AS value, count(amount) AS samples
    FROM counts WHERE id IS NOT NULL GROUP BY id, at LIMIT ${maxRows + 1}`,
    args: { ...scope.args, ...rangeArgs(range), ...(field === "runners" ? {} : { $state: field }) },
  };
}

function jobs(selection: AnalyticsSelection, range: AnalyticsRange, field: string): BatchStatement {
  const scope = analyticFilter(selection, runnerRegion);
  const group = analyticGroup(selection, runnerRegion);
  const values: Record<string, string> = {
    jobs: "count(*)",
    passed: "sum(outcome = 'passed')",
    failed: "sum(outcome IN ('failed', 'soft-failed', 'timed-out'))",
    canceled: "sum(outcome = 'canceled')",
    timedOut: "sum(outcome = 'timed-out')",
    duration: "avg((finished_at - started_at) / 1000.0)",
    wait: "avg((started_at - runnable_at) / 1000.0)",
  };
  // A successful complete read can contribute a zero count; timing metrics
  // need an observed job. No provider read and no job leaves a gap.
  const count = field !== "duration" && field !== "wait";
  const coveredScope = analyticFilter(selection, samplesColumns);
  const coveredGroup = analyticGroup(selection, samplesColumns);
  return {
    sql: `WITH observed AS (
      SELECT ${group} AS id, ${bucket("finished_at")} AS at, ${values[field]} AS value,
        ${field === "wait" ? "count(runnable_at)" : "count(*)"} AS samples
      FROM analytics_jobs AS a JOIN runners AS r USING (runner_id)
      WHERE finished_at >= $from AND finished_at < $to AND ${scope.sql}
      GROUP BY id, at
    )${count ? `, observedSlots AS (
      SELECT ${coveredGroup} AS id, a.slot, count(r.runner_id) AS runners, count(j.runner_id) AS covered
      ${sampleRows}
      LEFT JOIN analytics_job_reads AS j ON j.runner_id = r.runner_id AND j.slot = a.slot
      WHERE a.slot >= $from AND a.slot + 300000 <= $to AND ${coveredScope.sql}
      GROUP BY id, a.slot
    ), covered AS (
      SELECT id, ${bucket("slot")} AS at, count(*) AS samples
      FROM observedSlots GROUP BY id, at HAVING sum(runners) = sum(covered)
    ), points AS (
      SELECT * FROM observed UNION ALL
      SELECT covered.id, covered.at, 0 AS value, covered.samples FROM covered
        WHERE NOT EXISTS (SELECT 1 FROM observed WHERE observed.at = covered.at AND observed.id = covered.id)
    )` : ""}
    SELECT * FROM ${count ? "points" : "observed"} WHERE id IS NOT NULL LIMIT ${maxRows + 1}`,
    args: { ...scope.args, ...rangeArgs(range) },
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

function resources(selection: AnalyticsSelection, range: AnalyticsRange, metric: AnalyticsMetric): BatchStatement | null {
  const scope = analyticFilter(selection, podColumns);
  const group = analyticGroup(selection, podColumns);
  const spans = planMetricsReads(range, range.now).filter(({ readTier }) => readTier !== null);
  if (!spans.length) return null;
  const args: Record<string, unknown> = { ...scope.args, $width: range.bucketMilliseconds, $metric: metric };
  const timelines: string[] = [];
  const spansSql = spans.map(({ readTier, from, to }, index) => {
    const sourceFrom = `$from${index}`;
    const sourceTo = `$to${index}`;
    args[sourceFrom] = from;
    args[sourceTo] = to;
    const width = readTier === "minute" ? 60_000 : tierWidths[readTier as keyof typeof tierWidths];
    const times = `times${index}`;
    timelines.push(`${times}(at) AS (
      SELECT ${sourceFrom} UNION ALL SELECT at + ${width} FROM ${times} WHERE at + ${width} < ${sourceTo}
    )`);
    const reading = readTier === "minute" ? {
      source: "pod_minutes",
      match: "m.pod_id = p.pod_id AND m.minute_start = t.at",
      integrated: "m.value",
      complete: "m.value IS NOT NULL AND m.partial = 0 AND m.fetched_at >= t.at + 60000",
    } : {
      source: "metric_buckets",
      match: `m.scope_kind = 'pod' AND m.scope_id = p.pod_id AND m.tier = '${readTier}' AND m.bucket_start = t.at`,
      integrated: "m.average * m.complete_minutes",
      complete: "m.average IS NOT NULL AND m.expected_minutes > 0 AND m.complete_minutes = m.expected_minutes",
    };
    return `SELECT ${group} AS id, t.at AS started, ${width / 60_000} AS minutes, ${reading.integrated} AS integrated,
        ${reading.complete} AS complete
      FROM ${times} AS t JOIN pods AS p ON p.first_seen_at < t.at + ${width}
      JOIN runners AS r ON p.runner_id = r.runner_id
      LEFT JOIN ${reading.source} AS m ON ${reading.match} AND m.metric = $metric
      WHERE (p.last_seen_at >= t.at OR (${unconfirmedPod})) AND ${scope.sql}`;
  });
  const value = metric === "outboundBytes" ? "sum(integrated) / 1e9"
    : `sum(integrated) / sum(minutes) ${metric === "cpuCores" ? "" : "/ 1073741824.0"}`;
  return {
    sql: `WITH RECURSIVE ${timelines.join(", ")}, inputs AS (${spansSql.join(" UNION ALL ")}), observed AS (
      SELECT id, started, minutes, sum(integrated) AS integrated
      FROM inputs WHERE id IS NOT NULL GROUP BY id, started, minutes HAVING min(complete) = 1
    )
    SELECT id, ${bucket("started")} AS at, ${value} AS value, sum(minutes) AS samples
    FROM observed GROUP BY id, at LIMIT ${maxRows + 1}`,
    args,
  };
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
  const interval = field === "perJob" || field === "perBuildMinute" ? "JOIN denoms AS d USING (id, at)" : "";
  // Basic SQLite works on both adapters, including builds without the optional ceil() function.
  const memBlocks = `CAST(m.average / ${ramBlockBytes}.0 AS INTEGER)`;
  const rounded = `(${memBlocks} + (m.average > ${memBlocks} * ${ramBlockBytes}))`;
  const value = field === "perJob" ? "spend / nullif(jobs, 0)" : field === "perBuildMinute" ? "spend / nullif(buildMinutes, 0)" : "spend";
  return {
    // As in measurePeriod, use one usage tier per hour and the rate effective
    // at that hour. Exclude buckets with incomplete measurements or pricing.
    sql: `WITH RECURSIVE marks AS (
      SELECT min($to, coalesce((SELECT position FROM metric_watermarks WHERE name = 'rollup:five-minute'), $from)) AS through,
        coalesce((SELECT position FROM metric_watermarks WHERE name = 'rollup:hourly'), $from) AS hourly
    ), limits AS (
      SELECT through, min(hourly, through / ${hour} * ${hour}) AS split,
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
    ), expected AS (
      SELECT ${group} AS id, r.runner_id AS runner, p.pod_id AS pod, p.first_seen_at / 60000 * 60000 AS first,
        CASE WHEN ${unconfirmedPod} THEN $to ELSE p.last_seen_at / 60000 * 60000 + 60000 END AS last
      FROM pods AS p JOIN runners AS r ON r.runner_id = p.runner_id
      WHERE p.first_seen_at < $to AND (p.last_seen_at >= $from OR (${unconfirmedPod})) AND ${scope.sql}
    ), native AS (
      SELECT p.id, p.runner, p.pod, t.started AS bucket_start,
        sum(CASE m.metric
          WHEN 'cpuCores' THEN m.average * m.complete_minutes / 60.0 * c.cpu_core_hour
          WHEN 'ramBytes' THEN coalesce(m.total, ${rounded} * m.complete_minutes) / 60.0 * c.ram_block_hour
          WHEN 'outboundBytes' THEN m.average * m.complete_minutes / 1e9 * c.egress_gb END) / 1e6 AS cost,
        count(m.metric) = 3 AND min(m.average IS NOT NULL AND c.effective_from IS NOT NULL AND m.complete_minutes = m.expected_minutes) AS complete
      FROM slots AS t JOIN expected AS p ON p.first < t.started + t.width AND p.last > t.started
      LEFT JOIN metric_buckets AS m ON m.scope_kind = 'pod' AND m.scope_id = p.pod AND m.tier = t.tier
        AND m.bucket_start = t.started AND m.metric IN ('cpuCores', 'ramBytes', 'outboundBytes')
      LEFT JOIN rate_cards AS c ON c.effective_from = (
        SELECT max(rate.effective_from) FROM rate_cards AS rate WHERE rate.effective_from <= t.started)
      GROUP BY p.id, p.runner, p.pod, t.started
    )${field === "idleCost" ? `, idle AS (
      SELECT r.runner_id AS runner, ${bucket("a.slot")} AS at, avg((${workload}) = 'idle' OR (${workload}) = 'paused') AS idleShares
      ${sampleRows} WHERE a.slot >= $from AND a.slot + 300000 <= $to AND ${idleScope.sql} AND r.runner_id IS NOT NULL
      GROUP BY runner, at HAVING count(${workload}) = count(r.runner_id)
    )` : ""}, priced AS (
      SELECT id, ${bucket("bucket_start")} AS at,
        sum(cost${field === "idleCost" ? " * idleShares" : ""}) AS spend, count(*) AS samples
      FROM native ${field === "idleCost" ? `LEFT JOIN idle AS i ON native.runner = i.runner AND i.at = ${bucket("native.bucket_start")}` : ""}
      WHERE id IS NOT NULL GROUP BY id, ${bucket("bucket_start")} HAVING min(complete) = 1${field === "idleCost" ? " AND count(idleShares) = count(*)" : ""}
    )${interval ? `, denoms AS (
      SELECT ${jobGroup} AS id, ${bucket("finished_at")} AS at, count(*) AS jobs,
        sum((finished_at - started_at) / 60000.0) AS buildMinutes
      FROM analytics_jobs AS a JOIN runners AS r USING (runner_id)
      WHERE finished_at >= $from AND finished_at < $to AND ${jobScope.sql}
      GROUP BY id, at
    )` : ""}
    SELECT id, at, ${value} AS value, samples FROM priced ${interval} LIMIT ${maxRows + 1}`,
    args: { ...scope.args, ...rangeArgs(range), $fineRetainedFrom: range.now - 35 * 86_400_000 },
  };
}

export async function readAnalyticsValues(
  store: BatchRunner, selection: AnalyticsSelection, range: AnalyticsRange, metric: AnalyticsMetric,
): Promise<AnalyticsValue[]> {
  const definition = analyticsMetrics[metric];
  const query = definition.type === "resources" ? resources(selection, range, metric)
    : definition.type === "utilization" ? utilization(selection, range, definition.field)
    : definition.type === "jobs" ? jobs(selection, range, definition.field)
    : definition.type === "registration" ? registration(selection, range)
    : definition.type === "operations" ? operations(selection, range, definition.field)
    : definition.field === "providerCost" ? providerCosts(selection, range)
    : costs(selection, range, definition.field);
  if (!query) return [];
  const [rows] = await store.runBatch([query]);
  if (rows!.length > maxRows || new Set(rows!.map(({ id }) => id)).size > analyticsSeriesLimit) throw new TooManyAnalyticsSeries();
  return rows!.map(({ id, at, value, samples }) => ({
    id: String(id), at: Number(at), value: value === null ? null : Number(value), samples: Number(samples),
  }));
}

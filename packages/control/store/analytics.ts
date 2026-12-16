import {
  analyticsMetrics,
  type AnalyticsChoices,
  type AnalyticsContainerTime,
  type AnalyticsFilter,
  type AnalyticsMetric,
  type AnalyticsSummaryKpis,
  type PoolHealth,
  type PoolHealthResponse,
} from "../../metrics/analytics.ts";
import { planMetricsReads, type MetricsRange } from "../../metrics/ranges.ts";
import type { BatchRunner, BatchStatement } from "./batch.ts";
import {
  bunnyDefaultEgressSql,
  bunnyDefaultRateCard,
} from "../budget/usage.ts";
import { confirmAfterMs, ramBlockBytes, tierWidths } from "./metrics.ts";
import {
  analyticFilter,
  analyticGroup,
  releaseValue,
  sizeValue,
  type AnalyticsSelection,
} from "./analytics-scope.ts";
import type { PoolSelection } from "./contracts.ts";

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

export interface AnalyticsMetricRequest {
  key: string;
  metric: AnalyticsMetric;
  range: AnalyticsRange;
}

export interface PlannedAnalyticsBatch {
  statements: BatchStatement[];
  extract(results: readonly (readonly Record<string, unknown>[])[]): {
    values: Map<string, AnalyticsValue[] | Error>;
    retryRequests: AnalyticsMetricRequest[];
  };
}

const maxRows = analyticsSeriesLimit * 721;
const bucket = (time: string) =>
  `$anchor + CAST((${time} - $anchor) / $width AS INTEGER) * $width`;
const hour = tierWidths.hourly;
const fiveMinutes = tierWidths["five-minute"];
const allChoiceDimensions: readonly AnalyticsFilter[] = [
  "pool",
  "runner",
  "size",
  "region",
  "release",
];
const rangeArgs = (range: AnalyticsRange) => ({
  $from: range.from,
  $to: range.to,
  $width: range.bucketMilliseconds,
  $anchor: range.native ? 0 : range.from,
});

const runnerColumns = {
  pool: "r.pool_id",
  runner: "r.runner_id",
  size: sizeValue,
  release: releaseValue,
};
const podColumns = { ...runnerColumns, region: "p.region" };
const runnerRegion = { ...runnerColumns, region: "a.region" };
const jobColumns = {
  ...runnerRegion,
  size: "coalesce(a.size_label, r.size_label, 'Unknown')",
};
const samplesColumns = {
  ...runnerColumns,
  pool: "a.pool_id",
  region: "coalesce(s.value ->> '$.region', a.region)",
  size: "coalesce(s.value ->> '$.sizeLabel', a.size_label, r.size_label, 'Unknown')",
};
const jobResourceColumns = {
  ...runnerColumns,
  pool: "j.pool_id",
  runner: "j.runner_id",
  region:
    "coalesce(p.region, (SELECT region FROM pods WHERE runner_id = j.runner_id AND first_seen_at <= j.reported_at ORDER BY first_seen_at DESC LIMIT 1))",
};
export const unconfirmedPod = `r.state IN ('starting', 'ready', 'draining') AND coalesce((
  SELECT position FROM metric_watermarks WHERE name = 'collected:' || p.app_id), 0) <= p.last_seen_at + ${confirmAfterMs}`;
// A still-deleting runner is not sufficient evidence that its pod ended.
const podEnded = `r.deleted_at IS NOT NULL OR coalesce((
  SELECT position FROM metric_watermarks WHERE name = 'collected:' || p.app_id), 0) > p.last_seen_at + ${confirmAfterMs}`;
const runnerState = "s.value ->> '$.state'";
const workload = "s.value ->> '$.activity'";
const sampleRows = `FROM analytics_samples AS a LEFT JOIN json_each(a.runners_json) AS s
  LEFT JOIN runners AS r ON r.runner_id = s.value ->> '$.runnerId' AND r.pool_id = a.pool_id`;

/** Rank the same completed-job measurements for a selection or each of its pools. */
function rankedJobValues(source: "base" | "jobs", field: "duration" | "wait") {
  const pooled = source === "jobs";
  const partition = pooled ? "PARTITION BY pool_id" : "";
  return `SELECT ${pooled ? "pool_id, " : ""}${field} AS v,
    row_number() OVER (${partition} ORDER BY ${field}) AS rn, count(*) OVER (${partition}) AS n
    FROM ${source}${field === "wait" ? " WHERE wait IS NOT NULL" : ""}`;
}

function percentileExpr(p: number): string {
  const pos = `(1.0 + ${p} * (n - 1))`;
  const lo = `CAST(${pos} AS INTEGER)`;
  return `CASE WHEN count(*) > 0 THEN sum(CASE
    WHEN rn = ${lo} THEN v * (1.0 - (${pos} - ${lo}))
    WHEN rn = ${lo} + 1 THEN v * (${pos} - ${lo})
    ELSE 0.0 END) END`;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : value === null || value === undefined
      ? null
      : Number(value);
}

/** Build choice queries only for the requested dimensions so region scans are skipped when unneeded. */
export function buildAnalyticsChoicesQueries(
  selection: AnalyticsSelection,
  from: number,
  to: number,
  dimensions: readonly AnalyticsFilter[] = allChoiceDimensions,
): { dimensions: readonly AnalyticsFilter[]; statements: BatchStatement[] } {
  const poolScope = analyticFilter(selection, { pool: "pool_id" });
  const runnerScope = analyticFilter(selection, { pool: "r.pool_id" });
  const podScope = analyticFilter(selection, podColumns);
  const sampleScope = analyticFilter(selection, samplesColumns);
  const byDimension: Record<AnalyticsFilter, () => BatchStatement> = {
    pool: () => ({
      sql: `SELECT pool_id AS id FROM pools WHERE ${poolScope.sql} ORDER BY id`,
      args: poolScope.args,
    }),
    runner: () => ({
      sql: `SELECT r.runner_id AS id, r.planned_name || ' · ' || r.pool_id AS label FROM runners AS r
        WHERE ${runnerScope.sql} AND r.created_at < $to AND (r.deleted_at IS NULL OR r.deleted_at >= $from)
        ORDER BY r.planned_name, r.pool_id, r.created_at DESC`,
      args: { ...runnerScope.args, $from: from, $to: to },
    }),
    size: () => ({
      sql: `SELECT DISTINCT ${sizeValue} AS id FROM runners AS r
        WHERE ${runnerScope.sql} AND r.created_at < $to AND (r.deleted_at IS NULL OR r.deleted_at >= $from)
        UNION SELECT DISTINCT ${samplesColumns.size} AS id ${sampleRows}
          WHERE a.observed_at >= $from AND a.observed_at < $to AND ${sampleScope.sql} AND (r.runner_id IS NOT NULL OR a.size_label IS NOT NULL)
        UNION SELECT DISTINCT ${jobColumns.size} AS id FROM analytics_jobs AS a JOIN runners AS r USING (runner_id)
          WHERE a.finished_at >= $from AND a.finished_at < $to AND ${runnerScope.sql}
        ORDER BY id`,
      args: { ...runnerScope.args, ...sampleScope.args, $from: from, $to: to },
    }),
    region: () => ({
      sql: `SELECT DISTINCT p.region AS id FROM pods AS p JOIN runners AS r USING (runner_id)
        WHERE ${podScope.sql} AND p.first_seen_at < $to AND p.last_seen_at >= $from
        UNION SELECT DISTINCT ${samplesColumns.region} AS id ${sampleRows}
          WHERE a.observed_at >= $from AND a.observed_at < $to AND ${sampleScope.sql} ORDER BY id`,
      args: { ...podScope.args, $from: from, $to: to },
    }),
    release: () => ({
      sql: `SELECT DISTINCT ${releaseValue} AS id FROM runners AS r WHERE ${runnerScope.sql}
        AND r.created_at < $to AND (r.deleted_at IS NULL OR r.deleted_at >= $from) ORDER BY id`,
      args: { ...runnerScope.args, $from: from, $to: to },
    }),
  };
  return {
    dimensions,
    statements: dimensions.map((dimension) => byDimension[dimension]()),
  };
}

export function parseAnalyticsChoicesRows(
  dimensions: readonly AnalyticsFilter[],
  results: readonly (readonly Record<string, unknown>[])[],
): AnalyticsChoices {
  const out: AnalyticsChoices = {
    pool: [],
    runner: [],
    size: [],
    region: [],
    release: [],
  };
  dimensions.forEach((dimension, index) => {
    out[dimension] = (results[index] ?? []).map(({ id, label }) => ({
      id: String(id),
      label: String(label ?? id),
    }));
  });
  return out;
}

export async function readAnalyticsChoices(
  store: BatchRunner,
  selection: AnalyticsSelection,
  from: number,
  to: number,
  dimensions: readonly AnalyticsFilter[] = allChoiceDimensions,
): Promise<AnalyticsChoices> {
  // A retired runner can still have measurements. Keep discovery scoped by the
  // runner's actual pool, including its historical release and pod regions.
  if (!dimensions.length)
    return { pool: [], runner: [], size: [], region: [], release: [] };
  const built = buildAnalyticsChoicesQueries(selection, from, to, dimensions);
  const results = await store.runBatch(built.statements);
  return parseAnalyticsChoicesRows(built.dimensions, results);
}

function utilizationExpr(field: string): string {
  if (field === "runners") return "count(r.runner_id)";
  const lifecycle =
    field === "running" || field === "starting" || field === "draining";
  const observed = lifecycle ? runnerState : workload;
  const match =
    field === "running"
      ? `(${runnerState}) = 'ready'`
      : field === "starting"
        ? `(${runnerState}) IN ('creating', 'starting')`
        : field === "draining"
          ? `(${runnerState}) IN ('draining', 'deleting')`
          : `(${workload}) = '${field}'`;
  return `CASE WHEN count(r.runner_id) = count(${observed}) THEN sum(CASE WHEN ${match} THEN 1 ELSE 0 END) END`;
}

function utilizationMulti(
  selection: AnalyticsSelection,
  range: AnalyticsRange,
  fields: readonly string[],
): BatchStatement {
  const scope = analyticFilter(selection, samplesColumns);
  const group = analyticGroup(selection, samplesColumns);
  const innerCols = fields
    .map((field) => `${utilizationExpr(field)} AS m_${field}`)
    .join(", ");
  const outerCols = fields
    .map(
      (field) =>
        `avg(m_${field}) AS v_${field}, count(m_${field}) AS s_${field}`,
    )
    .join(", ");
  return {
    sql: `WITH counts AS (
      SELECT ${group} AS id, a.slot, min(a.observed_at) AS actualAt, ${innerCols}
      ${sampleRows} WHERE a.slot >= $from / 300000 * 300000 AND a.slot < $to
        AND a.observed_at >= $from AND a.observed_at < $to AND ${scope.sql}
      GROUP BY 1, a.slot
    )
    SELECT id, ${bucket("actualAt")} AS at, ${outerCols}
    FROM counts WHERE id IS NOT NULL GROUP BY id, at LIMIT ${maxRows + 1}`,
    args: { ...scope.args, ...rangeArgs(range) },
  };
}

const jobCountExpressions: Record<string, string> = {
  jobs: "count(*)",
  passed: "sum(outcome = 'passed')",
  failed: "sum(outcome IN ('failed', 'soft-failed', 'timed-out'))",
  canceled: "sum(outcome = 'canceled')",
  timedOut: "sum(outcome = 'timed-out')",
};

// Aggregate each eligible job once, including when summing pre-counted chart buckets.
const decidedJob = "outcome <> 'canceled'";
function successRateSql(bucketed = false) {
  const passed = bucketed ? "sum(passed)" : jobCountExpressions.passed;
  const decided = bucketed ? "sum(decided)" : `sum(${decidedJob})`;
  return `100.0 * ${passed} / nullif(${decided}, 0)`;
}

const jobStatExpressions: Record<string, { value: string; samples: string }> = {
  successRate: { value: successRateSql(), samples: "count(*)" },
  duration: {
    value: "avg((finished_at - started_at) / 1000.0)",
    samples: "count(*)",
  },
  wait: {
    value: "avg((started_at - runnable_at) / 1000.0)",
    samples: "count(runnable_at)",
  },
};

function jobsCountMulti(
  selection: AnalyticsSelection,
  range: AnalyticsRange,
  fields: readonly string[],
): BatchStatement {
  const scope = analyticFilter(selection, jobColumns);
  const group = analyticGroup(selection, jobColumns);
  const coveredScope = analyticFilter(selection, samplesColumns);
  const coveredGroup = analyticGroup(selection, samplesColumns);
  const poolFilter = analyticFilter(
    {
      ...selection,
      filters: selection.filters.pool ? { pool: selection.filters.pool } : {},
    },
    { pool: "p.pool_id" },
  );
  const selectedRunnerPool = selection.filters.runner
    ? `AND EXISTS (
    SELECT 1 FROM runners AS chosen WHERE chosen.pool_id = p.pool_id AND chosen.runner_id = $runner
  )`
    : "";
  const overlaps =
    "a.slot >= $firstSlot AND a.slot < $to AND a.slot + 300000 <= $now";
  const splitCoverage =
    range.bucketMilliseconds < fiveMinutes ||
    range.from % fiveMinutes !== 0 ||
    range.bucketMilliseconds % fiveMinutes !== 0;
  const observedCols = fields
    .map((field) => `${jobCountExpressions[field]} AS v_${field}`)
    .join(", ");
  const zeroCols = fields.map((field) => `0 AS v_${field}`).join(", ");
  const anyPositive = fields.map((field) => `v_${field} > 0`).join(" OR ");
  const selectObservedCols = fields
    .map((field) => `observed.v_${field}`)
    .join(", ");
  return {
    sql: `WITH${splitCoverage ? " RECURSIVE" : ""} observed AS (
      SELECT ${group} AS id, ${bucket("finished_at")} AS at, ${observedCols}, count(*) AS samples
      FROM analytics_jobs AS a JOIN runners AS r USING (runner_id)
      WHERE finished_at >= $from AND finished_at < $to AND ${scope.sql}
      GROUP BY id, at
    ), eligiblePools AS (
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
    ), ${
      splitCoverage
        ? `coverageParts AS (
      SELECT id, slot, ${bucket("max(slot, $from)")} AS at FROM observedSlots WHERE runners = covered
      UNION ALL
      SELECT id, slot, at + $width FROM coverageParts WHERE at + $width < min(slot + 300000, $to)
    ), covered AS (
      SELECT id, at, count(*) AS samples FROM coverageParts GROUP BY id, at
      HAVING sum(min(slot + 300000, at + $width, $to) - max(slot, at, $from))
        = min(at + $width, $to) - max(at, $from)
    )`
        : `covered AS (
      SELECT id, ${bucket("slot")} AS at, count(*) AS samples
      FROM observedSlots WHERE runners = covered
      GROUP BY id, at
      HAVING sum(min(slot + 300000, $to) - max(slot, $from))
        = min(at + $width, $to) - max(at, $from)
    )`
    }, points AS (
      SELECT observed.id, observed.at, ${selectObservedCols}, observed.samples,
        CASE WHEN EXISTS (SELECT 1 FROM covered WHERE covered.at = observed.at AND covered.id = observed.id) THEN 1 ELSE 0 END AS isCovered
      FROM observed WHERE (${anyPositive}) OR EXISTS (
        SELECT 1 FROM covered WHERE covered.at = observed.at AND covered.id = observed.id
      ) UNION ALL
      SELECT covered.id, covered.at, ${zeroCols}, covered.samples, 1 AS isCovered FROM covered
        WHERE NOT EXISTS (SELECT 1 FROM observed WHERE observed.at = covered.at AND observed.id = covered.id)
    )
    SELECT * FROM points WHERE id IS NOT NULL LIMIT ${maxRows + 1}`,
    args: {
      ...scope.args,
      ...rangeArgs(range),
      $firstSlot: Math.floor(range.from / 300_000) * 300_000,
      $now: range.now,
    },
  };
}

function jobsStatMulti(
  selection: AnalyticsSelection,
  range: AnalyticsRange,
  fields: readonly string[],
): BatchStatement {
  const scope = analyticFilter(selection, jobColumns);
  const group = analyticGroup(selection, jobColumns);
  const cols = fields
    .map(
      (field) =>
        `${jobStatExpressions[field]!.value} AS v_${field}, ${jobStatExpressions[field]!.samples} AS s_${field}`,
    )
    .join(", ");
  return {
    sql: `SELECT ${group} AS id, ${bucket("finished_at")} AS at, ${cols}
      FROM analytics_jobs AS a JOIN runners AS r USING (runner_id)
      WHERE finished_at >= $from AND finished_at < $to AND ${scope.sql} AND ${group} IS NOT NULL
      GROUP BY id, at LIMIT ${maxRows + 1}`,
    args: { ...scope.args, ...rangeArgs(range) },
  };
}

const jobTelemetryExpressions: Record<
  string,
  { value: string; samples: string }
> = {
  oomKills: { value: "sum(j.oom_kills)", samples: "count(j.oom_kills)" },
  cpuThrottled: {
    value: "sum(j.throttled_seconds)",
    samples: "count(j.throttled_seconds)",
  },
  checkoutSeconds: {
    value: "avg(j.checkout_seconds)",
    samples: "count(j.checkout_seconds)",
  },
  artifactSeconds: {
    value: "avg(j.artifact_seconds)",
    samples: "count(j.artifact_seconds)",
  },
  jobPeakMemory: {
    value: "max(j.peak_memory_bytes) / 1073741824.0",
    samples: "count(j.peak_memory_bytes)",
  },
  jobDiskGrowth: {
    value: "max(j.disk_growth_bytes) / 1073741824.0",
    samples: "count(j.disk_growth_bytes)",
  },
};

/** Runner-reported job telemetry over job_resources (diagnostic only, never used for billing/scaling). */
function jobTelemetry(
  selection: AnalyticsSelection,
  range: AnalyticsRange,
  fields: readonly string[],
): BatchStatement {
  const scope = analyticFilter(selection, jobResourceColumns);
  const group = analyticGroup(selection, jobResourceColumns);
  const cols = fields
    .map(
      (field) =>
        `${jobTelemetryExpressions[field]!.value} AS v_${field}, ${jobTelemetryExpressions[field]!.samples} AS s_${field}`,
    )
    .join(", ");
  const anySamples = fields
    .map((field) => `${jobTelemetryExpressions[field]!.samples} > 0`)
    .join(" OR ");
  return {
    sql: `SELECT ${group} AS id, ${bucket("j.reported_at")} AS at, ${cols}
      FROM job_resources AS j
      JOIN runners AS r ON r.runner_id = j.runner_id
      LEFT JOIN pods AS p ON p.pod_id = j.pod_id AND p.runner_id = j.runner_id
      WHERE j.reported_at >= $from AND j.reported_at < $to AND ${scope.sql} AND ${group} IS NOT NULL
      GROUP BY id, at HAVING ${anySamples} LIMIT ${maxRows + 1}`,
    args: { ...scope.args, ...rangeArgs(range) },
  };
}

function registration(
  selection: AnalyticsSelection,
  range: AnalyticsRange,
): BatchStatement {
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

const operationExpressions: Record<string, string> = {
  scale: "o.kind = 'scale'",
  succeeded: "o.phase = 'done'",
  deferred: "o.phase = 'deferred'",
  errors: "o.phase = 'needs_attention'",
  timeouts: "(o.error_code LIKE '%timeout%' OR o.error_code LIKE '%deadline%')",
};

function operationsMulti(
  selection: AnalyticsSelection,
  range: AnalyticsRange,
  fields: readonly string[],
): BatchStatement {
  const columns = {
    ...runnerColumns,
    pool: "o.pool_id",
    region:
      "(SELECT region FROM pods WHERE runner_id = r.runner_id AND first_seen_at <= o.finished_at ORDER BY first_seen_at DESC LIMIT 1)",
  };
  const scope = analyticFilter(selection, columns);
  const group = analyticGroup(selection, columns);
  const cols = fields
    .map(
      (field) =>
        `sum(CASE WHEN ${operationExpressions[field]} THEN 1 ELSE 0 END) AS v_${field}`,
    )
    .join(", ");
  return {
    sql: `SELECT ${group} AS id, ${bucket("o.finished_at")} AS at, ${cols}, count(*) AS samples
      FROM operations AS o LEFT JOIN runners AS r ON r.pool_id = o.pool_id AND r.runner_id = o.runner_id
      WHERE o.finished_at >= $from AND o.finished_at < $to AND ${scope.sql} AND ${group} IS NOT NULL
      GROUP BY id, at LIMIT ${maxRows + 1}`,
    args: { ...scope.args, ...rangeArgs(range) },
  };
}

function resourcesPair(
  selection: AnalyticsSelection,
  range: AnalyticsRange,
  metric: "cpuCores" | "ramBytes" | "ephemeralStorageBytes" | "outboundBytes",
  wantAvg: boolean,
  wantPeak: boolean,
): BatchStatement | null {
  const scope = analyticFilter(selection, podColumns);
  const group = analyticGroup(selection, podColumns);
  const spans = planMetricsReads(range, range.now).filter(
    ({ readTier }) => readTier !== null,
  );
  if (!spans.length) return null;
  const args: Record<string, unknown> = {
    ...scope.args,
    $width: range.bucketMilliseconds,
    $anchor: range.native ? 0 : range.from,
    $metric: metric,
  };
  const simpleScope =
    !selection.filters.region &&
    !selection.filters.release &&
    !selection.filters.runner &&
    !selection.filters.size;
  const aggregatePeak =
    wantPeak && simpleScope
      ? selection.group === "pool" ||
        (selection.group === "fleet" &&
          (selection.filters.pool ||
            (selection.pools !== "*" && selection.pools.length === 1)))
        ? "pool"
        : selection.group === "fleet" && selection.pools === "*"
          ? "fleet"
          : null
      : null;
  const hasCoarseAggregatePeak =
    aggregatePeak !== null &&
    spans.some(({ readTier }) => readTier !== "minute");
  const scale = metric === "cpuCores" ? "" : "/ 1073741824.0";
  const avgExpr =
    metric === "outboundBytes"
      ? "sum(integrated) / 1e9"
      : `sum(integrated) / sum(minutes) ${scale}`;
  const peakExpr = `max(peak) ${scale}`;

  const timelines: string[] = [];
  const podSpansSql: string[] = [];
  const coarsePeakSpansSql: string[] = [];
  let hasMinuteSpan = false;

  spans.forEach(({ readTier, from, to }, index) => {
    const sourceFrom = `$from${index}`;
    const sourceTo = `$to${index}`;
    args[sourceFrom] = from;
    args[sourceTo] = to;
    const width =
      readTier === "minute"
        ? 60_000
        : tierWidths[readTier as keyof typeof tierWidths];
    if (readTier === "minute") hasMinuteSpan = true;

    if (aggregatePeak && readTier !== "minute") {
      const sourceScope =
        aggregatePeak === "pool"
          ? analyticFilter(selection, { pool: "m.scope_id" }).sql
          : "$all = 1 AND json_array_length($pools) = 0";
      const id = selection.group === "pool" ? "m.scope_id" : "'*'";
      coarsePeakSpansSql.push(`SELECT ${id} AS id, m.bucket_start AS started, ${width / 60_000} AS minutes, 0 AS integrated, m.peak AS readingPeak,
          m.peak IS NOT NULL AND m.complete_minutes = m.expected_minutes AND m.expected_minutes > 0 AS complete
        FROM metric_buckets AS m WHERE m.tier = '${readTier}' AND m.scope_kind = '${aggregatePeak}'
          AND m.metric = $metric AND ${sourceScope}
          AND m.bucket_start >= ${sourceFrom} AND m.bucket_start < ${sourceTo}
          AND m.bucket_start + ${width} <= ${bucket("m.bucket_start")} + $width`);
      if (!wantAvg) return;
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
    const reading =
      readTier === "minute"
        ? {
            source: "pod_minutes",
            match: "m.pod_id = s.pod AND m.minute_start = s.at",
            integrated: "m.value",
            peak: "m.value",
            complete:
              "m.value IS NOT NULL AND m.partial = 0 AND m.fetched_at >= s.at + 60000",
          }
        : {
            source: "metric_buckets",
            match: `m.scope_kind = 'pod' AND m.scope_id = s.pod AND m.tier = '${readTier}' AND m.bucket_start = s.at`,
            integrated: "m.average * m.complete_minutes",
            peak: "m.peak",
            complete:
              "m.average IS NOT NULL AND m.expected_minutes > 0 AND m.complete_minutes = m.expected_minutes",
          };
    podSpansSql.push(`SELECT s.id AS id, s.at AS started, ${width / 60_000} AS minutes, ${reading.integrated} AS integrated,
        ${reading.peak} AS readingPeak,
        ${reading.complete} AS complete
      FROM ${spanSlots} AS s
      LEFT JOIN ${reading.source} AS m ON ${reading.match} AND m.metric = $metric
      WHERE s.at + ${width} <= ${bucket("s.at")} + $width`);
  });

  // Single-pass path: either peak-only, avg-only, or avg+peak sharing pod-level observations.
  if (!wantAvg || !wantPeak || !hasCoarseAggregatePeak) {
    const inputsSql = wantAvg
      ? podSpansSql
      : [...coarsePeakSpansSql, ...podSpansSql];
    const cols: string[] = [];
    if (wantAvg)
      cols.push(
        `${avgExpr} AS avgValue, sum(minutes) AS avgSamples, min(started) AS avgFrom, max(started + minutes * 60000) AS avgTo`,
      );
    if (wantPeak)
      cols.push(
        `${peakExpr} AS peakValue, sum(minutes) AS peakSamples, min(started) AS peakFrom, max(started + minutes * 60000) AS peakTo`,
      );
    return {
      sql: `WITH RECURSIVE ${timelines.length ? timelines.join(", ") + ", " : ""}inputs AS (${inputsSql.join(" UNION ALL ")}), observed AS (
        SELECT id, started, minutes, sum(integrated) AS integrated,
          CASE WHEN minutes = 1 OR count(*) = 1 THEN sum(readingPeak) END AS peak
        FROM inputs WHERE id IS NOT NULL GROUP BY id, started, minutes HAVING min(complete) = 1
      )
      SELECT id, ${bucket("started")} AS at, ${cols.join(", ")}
      FROM observed GROUP BY id, at LIMIT ${maxRows + 1}`,
      args,
    };
  }

  // Coalesced avg + simultaneous coarse aggregate peak in one query without rescanning minute spans.
  const peakUnion = [
    ...coarsePeakSpansSql.map(
      (sql) =>
        `SELECT id, started, minutes, readingPeak AS peak FROM (${sql}) WHERE id IS NOT NULL AND complete = 1`,
    ),
    ...(hasMinuteSpan
      ? ["SELECT id, started, minutes, peak FROM avgObserved WHERE minutes = 1"]
      : []),
  ];
  return {
    sql: `WITH RECURSIVE ${timelines.length ? timelines.join(", ") + ", " : ""}avgInputs AS (${podSpansSql.join(" UNION ALL ")}), avgObserved AS (
      SELECT id, started, minutes, sum(integrated) AS integrated,
        CASE WHEN minutes = 1 OR count(*) = 1 THEN sum(readingPeak) END AS peak
      FROM avgInputs WHERE id IS NOT NULL GROUP BY id, started, minutes HAVING min(complete) = 1
    ), avgRows AS (
      SELECT id, ${bucket("started")} AS at, ${avgExpr} AS avgValue, sum(minutes) AS avgSamples,
        min(started) AS avgFrom, max(started + minutes * 60000) AS avgTo
      FROM avgObserved GROUP BY id, at
    ), peakObserved AS (${peakUnion.join(" UNION ALL ")}), peakRows AS (
      SELECT id, ${bucket("started")} AS at, ${peakExpr} AS peakValue, sum(minutes) AS peakSamples,
        min(started) AS peakFrom, max(started + minutes * 60000) AS peakTo
      FROM peakObserved GROUP BY id, at
    ), combined AS (
      SELECT id, at, avgValue, avgSamples, avgFrom, avgTo, NULL AS peakValue, 0 AS peakSamples, NULL AS peakFrom, NULL AS peakTo FROM avgRows
      UNION ALL
      SELECT id, at, NULL, 0, NULL, NULL, peakValue, peakSamples, peakFrom, peakTo FROM peakRows
    )
    SELECT id, at,
      max(avgValue) AS avgValue, sum(avgSamples) AS avgSamples, min(avgFrom) AS avgFrom, max(avgTo) AS avgTo,
      max(peakValue) AS peakValue, sum(peakSamples) AS peakSamples, min(peakFrom) AS peakFrom, max(peakTo) AS peakTo
    FROM combined GROUP BY id, at LIMIT ${maxRows + 1}`,
    args,
  };
}

// Observed running time ends after the last sampled minute, even when
// collection is pending. Cost coverage separately expects further measurements.
export const observedPodStopSql = "p.last_seen_at + 60000";

function lifetimesMulti(
  selection: AnalyticsSelection,
  range: AnalyticsRange,
  fields: readonly ("hours" | "lifetime" | "active")[],
): BatchStatement {
  const scope = analyticFilter(selection, podColumns);
  const group = analyticGroup(selection, podColumns);
  const base = `SELECT ${group} AS id, p.first_seen_at AS first, ${observedPodStopSql} AS through,
    (${podEnded}) AS ended
    FROM pods AS p JOIN runners AS r ON r.runner_id = p.runner_id
    WHERE p.first_seen_at < $to AND ${observedPodStopSql} >= $from AND ${scope.sql}`;
  if (fields.length === 1 && fields[0] === "lifetime") {
    return {
      sql: `WITH observed AS (${base})
        SELECT id, ${bucket("through")} AS at, avg((through - first) / 3600000.0) AS v_lifetime, count(*) AS samples
        FROM observed WHERE ended AND id IS NOT NULL AND through >= $from AND through < $to
        GROUP BY id, at LIMIT ${maxRows + 1}`,
      args: { ...scope.args, ...rangeArgs(range) },
    };
  }
  const overlap =
    "1.0 * sum(min(through, at + $width, $to) - max(first, at, $from))";
  const cols = fields
    .map((field) =>
      field === "active"
        ? `${overlap} / (min(at + $width, $to) - max(at, $from)) AS v_active`
        : `${overlap} / 3600000.0 AS v_hours`,
    )
    .join(", ");
  return {
    sql: `WITH RECURSIVE windows(at) AS (
        SELECT ${bucket("$from")} UNION ALL SELECT at + $width FROM windows WHERE at + $width < $to
      ), observed AS (${base})
      SELECT id, at, ${cols}, count(*) AS samples
      FROM windows JOIN observed ON first < min(at + $width, $to) AND through > max(at, $from)
      WHERE id IS NOT NULL GROUP BY id, at LIMIT ${maxRows + 1}`,
    args: { ...scope.args, ...rangeArgs(range) },
  };
}

export async function readAnalyticsContainerTimes(
  store: BatchRunner,
  selection: AnalyticsSelection,
  from: number,
  to: number,
): Promise<{
  containersList: AnalyticsContainerTime[];
  moreContainers: boolean;
  lifetimeCounts: number[];
  observedRunnerHours: number | null;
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
    {
      sql: `SELECT * FROM (${periods}) ORDER BY hours DESC, podId LIMIT 51`,
      args,
    },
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
  const lifetimeCounts = summary
    ? [
        Number(summary.b0 ?? 0),
        Number(summary.b1 ?? 0),
        Number(summary.b2 ?? 0),
        Number(summary.b3 ?? 0),
        Number(summary.b4 ?? 0),
      ]
    : [0, 0, 0, 0, 0];
  return {
    containersList: rows!
      .slice(0, 50)
      .map(({ podId, runner, poolId, hours, ended }) => ({
        podId: String(podId),
        runner: String(runner),
        poolId: String(poolId),
        hours: Number(hours),
        ended: ended === 1,
      })),
    moreContainers: rows!.length > 50,
    lifetimeCounts,
    observedRunnerHours:
      typeof summary?.hours === "number" ? (summary.hours as number) : null,
  };
}

/** Build the 4 compact statements needed to compute executive KPIs + exact p50/p95 percentiles over [from, to). */
export function buildAnalyticsSummaryQueries(
  selection: AnalyticsSelection,
  from: number,
  to: number,
): BatchStatement[] {
  const jobScope = analyticFilter(selection, jobColumns);
  const regScope = analyticFilter(selection, runnerRegion);
  const sampleScope = analyticFilter(selection, samplesColumns);
  const telemetryScope = analyticFilter(selection, jobResourceColumns);
  return [
    {
      sql: `WITH base AS (
        SELECT (finished_at - started_at) / 1000.0 AS duration,
          CASE WHEN runnable_at IS NOT NULL THEN (started_at - runnable_at) / 1000.0 END AS wait,
          outcome
        FROM analytics_jobs AS a JOIN runners AS r USING (runner_id)
        WHERE finished_at >= $from AND finished_at < $to AND ${jobScope.sql}
      ), counts AS (
        SELECT count(*) AS totalJobs,
          coalesce(sum(outcome = 'passed'), 0) AS passedJobs,
          coalesce(sum(outcome IN ('failed', 'soft-failed', 'timed-out')), 0) AS failedJobs,
          coalesce(sum(outcome = 'timed-out'), 0) AS timedOutJobs,
          coalesce(sum(outcome = 'canceled'), 0) AS canceledJobs,
          ${jobStatExpressions.successRate!.value} AS successRate,
          avg(duration) AS averageJobSeconds
        FROM base
      ), dur_ranked AS (
        ${rankedJobValues("base", "duration")}
      ), wait_ranked AS (
        ${rankedJobValues("base", "wait")}
      )
      SELECT c.*,
        (SELECT ${percentileExpr(0.5)} FROM dur_ranked) AS durationP50Seconds,
        (SELECT ${percentileExpr(0.95)} FROM dur_ranked) AS durationP95Seconds,
        (SELECT ${percentileExpr(0.5)} FROM wait_ranked) AS queueWaitP50Seconds,
        (SELECT ${percentileExpr(0.95)} FROM wait_ranked) AS queueWaitP95Seconds
      FROM counts AS c`,
      args: { ...jobScope.args, $from: from, $to: to },
    },
    {
      sql: `WITH ranked AS (
        SELECT duration_ms / 1000.0 AS v, row_number() OVER (ORDER BY duration_ms) AS rn, count(*) OVER () AS n
        FROM analytics_registrations AS a JOIN runners AS r USING (runner_id)
        WHERE connected_at >= $from AND connected_at < $to AND ${regScope.sql}
      )
      SELECT ${percentileExpr(0.5)} AS registrationP50Seconds,
        ${percentileExpr(0.95)} AS registrationP95Seconds
      FROM ranked`,
      args: { ...regScope.args, $from: from, $to: to },
    },
    {
      sql: `SELECT avg(CASE WHEN (${workload}) IN ('idle', 'paused') THEN 1.0 ELSE 0.0 END) AS idleShare
        ${sampleRows}
        WHERE a.slot >= $from / 300000 * 300000 AND a.slot < $to
          AND a.observed_at >= $from AND a.observed_at < $to
          AND ${sampleScope.sql} AND r.runner_id IS NOT NULL AND (${workload}) IS NOT NULL`,
      args: { ...sampleScope.args, $from: from, $to: to },
    },
    {
      sql: `SELECT sum(j.oom_kills) AS oomKills, sum(j.throttled_seconds) AS throttledSeconds
        FROM job_resources AS j
        JOIN runners AS r ON r.runner_id = j.runner_id
        LEFT JOIN pods AS p ON p.pod_id = j.pod_id AND p.runner_id = j.runner_id
        WHERE j.reported_at >= $from AND j.reported_at < $to AND ${telemetryScope.sql}`,
      args: { ...telemetryScope.args, $from: from, $to: to },
    },
  ];
}

export function parseAnalyticsSummaryKpis(
  results: readonly (readonly Record<string, unknown>[])[],
): AnalyticsSummaryKpis {
  const jobs = results[0]?.[0] ?? {};
  const reg = results[1]?.[0] ?? {};
  const idle = results[2]?.[0] ?? {};
  const tel = results[3]?.[0] ?? {};
  return {
    totalJobs: Number(jobs.totalJobs ?? 0),
    passedJobs: Number(jobs.passedJobs ?? 0),
    failedJobs: Number(jobs.failedJobs ?? 0),
    timedOutJobs: Number(jobs.timedOutJobs ?? 0),
    canceledJobs: Number(jobs.canceledJobs ?? 0),
    successRate: optionalNumber(jobs.successRate),
    averageJobSeconds: optionalNumber(jobs.averageJobSeconds),
    durationP50Seconds: optionalNumber(jobs.durationP50Seconds),
    durationP95Seconds: optionalNumber(jobs.durationP95Seconds),
    queueWaitP50Seconds: optionalNumber(jobs.queueWaitP50Seconds),
    queueWaitP95Seconds: optionalNumber(jobs.queueWaitP95Seconds),
    registrationP50Seconds: optionalNumber(reg.registrationP50Seconds),
    registrationP95Seconds: optionalNumber(reg.registrationP95Seconds),
    idleShare: optionalNumber(idle.idleShare),
    oomKills: optionalNumber(tel.oomKills),
    throttledSeconds: optionalNumber(tel.throttledSeconds),
  };
}

function providerCosts(
  selection: AnalyticsSelection,
  range: AnalyticsRange,
): BatchStatement {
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

/** Microdollars for a measured metric row m, rate t and pod p. */
export function metricCostSql() {
  // Basic SQLite works on both adapters, including builds without the optional ceil() function.
  const memBlocks = `CAST(m.average / ${ramBlockBytes}.0 AS INTEGER)`;
  const rounded = `(${memBlocks} + (m.average > ${memBlocks} * ${ramBlockBytes}))`;
  return `CASE m.metric
          WHEN 'cpuCores' THEN m.average * m.complete_minutes / 60.0 * t.cpu_core_hour
          WHEN 'ramBytes' THEN coalesce(m.total, ${rounded} * m.complete_minutes) / 60.0 * t.ram_block_hour
          WHEN 'outboundBytes' THEN m.average * m.complete_minutes / 1e9 * coalesce(t.custom_egress_gb, ${bunnyDefaultEgressSql("p.region")}) END`;
}

/** Use only known activity, counting paused time as idle in both cost views. */
export function idleSharesSql(scope: string) {
  return `idleByFive AS (
      SELECT r.runner_id AS runner, a.slot AS at, avg((${workload}) = 'idle' OR (${workload}) = 'paused') AS idleShare
      ${sampleRows} WHERE a.slot >= $from AND a.slot + 300000 <= $to AND ${scope} AND r.runner_id IS NOT NULL
      GROUP BY r.runner_id, a.slot HAVING count(${workload}) = count(r.runner_id)
    ), idleByHour AS (
      SELECT runner, (at / ${hour}) * ${hour} AS at, avg(idleShare) AS idleShare
      FROM idleByFive GROUP BY runner, (at / ${hour}) * ${hour}
    )`;
}

function costsMulti(
  selection: AnalyticsSelection,
  range: AnalyticsRange,
  fields: readonly string[],
): BatchStatement {
  const scope = analyticFilter(selection, podColumns);
  const group = analyticGroup(selection, podColumns);
  const idleScope = analyticFilter(selection, samplesColumns);
  const jobScope = analyticFilter(selection, jobColumns);
  const jobGroup = analyticGroup(selection, jobColumns);
  const summarizeSpend = fields.length === 1 && fields[0] === "measuredSpend";
  const wantIdle = fields.includes("idleCost") || fields.includes("busyCost");
  const useFineIdle =
    wantIdle && (range.bucketMilliseconds <= hour || !!range.fineCost);
  const wantDenoms =
    fields.includes("perJob") || fields.includes("perBuildMinute");
  const idleExpr = "coalesce(i5.idleShare, ih.idleShare)";
  const selectCols: string[] = [];
  if (fields.includes("cost") || fields.includes("cumulativeCost"))
    selectCols.push("priced.spend AS v_cost");
  if (fields.includes("idleCost"))
    selectCols.push("priced.idleSpend AS v_idleCost");
  if (fields.includes("busyCost"))
    selectCols.push("priced.busySpend AS v_busyCost");
  if (fields.includes("perJob"))
    selectCols.push("priced.spend / nullif(d.jobs, 0) AS v_perJob");
  if (fields.includes("perBuildMinute"))
    selectCols.push(
      "priced.spend / nullif(d.buildMinutes, 0) AS v_perBuildMinute",
    );

  return {
    // As in measurePeriod, use one usage tier per hour and the rate effective
    // at that hour. When idle/busy attribution is requested on buckets <= 1h
    // and five-minute rows exist for the queried pods within retention, pair
    // each five-minute cost bucket 1-to-1 with its five-minute activity sample
    // so busy bursts do not bleed into idle spend.
    sql: `WITH RECURSIVE marks AS (
      SELECT min($to, coalesce((SELECT position FROM metric_watermarks WHERE name = 'rollup:five-minute'), $from)) AS through,
        coalesce((SELECT position FROM metric_watermarks WHERE name = 'rollup:hourly'), $from) AS hourly
    ), expected AS (
      SELECT ${group} AS id, r.runner_id AS runner, p.pod_id AS pod, p.region AS region, p.first_seen_at / 60000 * 60000 AS first,
        CASE WHEN ${unconfirmedPod} THEN $to ELSE p.last_seen_at / 60000 * 60000 + 60000 END AS last
      FROM pods AS p JOIN runners AS r ON r.runner_id = p.runner_id
      WHERE p.first_seen_at < $to AND (p.last_seen_at >= $from OR (${unconfirmedPod})) AND ${scope.sql}
    ), ${
      useFineIdle
        ? `fineStart AS (
      SELECT max($fineRetainedFrom, (min(m.bucket_start) / ${hour}) * ${hour}) AS at
      FROM metric_buckets AS m
      WHERE m.tier = 'five-minute' AND m.scope_kind = 'pod'
        AND m.scope_id IN (SELECT pod FROM expected)
        AND m.bucket_start >= $from AND m.bucket_start < $to
    ), `
        : ""
    }limits AS (
      SELECT through,
        CASE
          WHEN $fineCost THEN $fineRetainedFrom
          ${useFineIdle ? `WHEN (SELECT at FROM fineStart) IS NOT NULL THEN min(hourly, through / ${hour} * ${hour}, (SELECT at FROM fineStart))` : ""}
          WHEN $width >= ${hour} THEN min(hourly, through / ${hour} * ${hour})
          ELSE $fineRetainedFrom
        END AS split,
        ($from + ${hour - 1}) / ${hour} * ${hour} AS firstHour,
        ($from + ${fiveMinutes - 1}) / ${fiveMinutes} * ${fiveMinutes} AS firstFive
      FROM marks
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
      SELECT s.started, s.tier, s.width,
        coalesce(c.effective_from, 0) AS effective_from,
        coalesce(c.cpu_core_hour, ${bunnyDefaultRateCard.cpuCoreHour}) AS cpu_core_hour,
        coalesce(c.ram_block_hour, ${bunnyDefaultRateCard.ramBlockHour}) AS ram_block_hour,
        c.egress_gb AS custom_egress_gb
      FROM slots AS s
      LEFT JOIN rate_cards AS c ON c.effective_from = (
        SELECT max(rate.effective_from) FROM rate_cards AS rate WHERE rate.effective_from <= s.started)
      WHERE s.started + s.width <= ${bucket("s.started")} + $width
    ), podHours(id, runner, pod, region, started, limitAt) AS (
      SELECT p.id, p.runner, p.pod, p.region,
        CASE WHEN p.first <= l.firstHour THEN l.firstHour
          ELSE l.firstHour + ((p.first - l.firstHour) / ${hour}) * ${hour} END,
        min(l.split - ${hour} + 1, p.last)
      FROM expected AS p CROSS JOIN limits AS l
      WHERE l.firstHour + ${hour} <= l.split
        AND (CASE WHEN p.first <= l.firstHour THEN l.firstHour
          ELSE l.firstHour + ((p.first - l.firstHour) / ${hour}) * ${hour} END) < min(l.split - ${hour} + 1, p.last)
      UNION ALL
      SELECT id, runner, pod, region, started + ${hour}, limitAt FROM podHours WHERE started + ${hour} < limitAt
    ), podFives(id, runner, pod, region, started, limitAt) AS (
      SELECT p.id, p.runner, p.pod, p.region,
        CASE WHEN p.first <= max(l.firstFive, l.split) THEN max(l.firstFive, l.split)
          ELSE max(l.firstFive, l.split) + ((p.first - max(l.firstFive, l.split)) / ${fiveMinutes}) * ${fiveMinutes} END,
        min(l.through - ${fiveMinutes} + 1, p.last)
      FROM expected AS p CROSS JOIN limits AS l
      WHERE max(l.firstFive, l.split) + ${fiveMinutes} <= l.through
        AND (CASE WHEN p.first <= max(l.firstFive, l.split) THEN max(l.firstFive, l.split)
          ELSE max(l.firstFive, l.split) + ((p.first - max(l.firstFive, l.split)) / ${fiveMinutes}) * ${fiveMinutes} END) < min(l.through - ${fiveMinutes} + 1, p.last)
      UNION ALL
      SELECT id, runner, pod, region, started + ${fiveMinutes}, limitAt FROM podFives WHERE started + ${fiveMinutes} < limitAt
    ), podEdges(id, runner, pod, region, started, limitAt) AS (
      SELECT p.id, p.runner, p.pod, p.region,
        CASE WHEN p.first <= l.firstFive THEN l.firstFive
          ELSE l.firstFive + ((p.first - l.firstFive) / ${fiveMinutes}) * ${fiveMinutes} END,
        min(min(l.split, l.firstHour) - ${fiveMinutes} + 1, p.last)
      FROM expected AS p CROSS JOIN limits AS l
      WHERE l.firstFive + ${fiveMinutes} <= min(l.split, l.firstHour) AND l.firstFive >= $fineRetainedFrom
        AND (CASE WHEN p.first <= l.firstFive THEN l.firstFive
          ELSE l.firstFive + ((p.first - l.firstFive) / ${fiveMinutes}) * ${fiveMinutes} END) < min(min(l.split, l.firstHour) - ${fiveMinutes} + 1, p.last)
      UNION ALL
      SELECT id, runner, pod, region, started + ${fiveMinutes}, limitAt FROM podEdges WHERE started + ${fiveMinutes} < limitAt
    ), podSlots AS (
      SELECT id, runner, pod, region, started, 'hourly' AS tier FROM podHours
      UNION ALL SELECT id, runner, pod, region, started, 'five-minute' FROM podFives
      UNION ALL SELECT id, runner, pod, region, started, 'five-minute' FROM podEdges
    ), native AS (
      SELECT p.id, p.runner, p.pod, t.started AS bucket_start, t.width AS nativeWidth,
        sum(${metricCostSql()}) / 1e6 AS cost,
        count(m.metric) = 3 AND min(m.average IS NOT NULL AND t.effective_from IS NOT NULL AND m.complete_minutes = m.expected_minutes) AS complete
      FROM podSlots AS p
      JOIN ratedSlots AS t ON t.tier = p.tier AND t.started = p.started
      LEFT JOIN metric_buckets AS m ON m.scope_kind = 'pod' AND m.scope_id = p.pod AND m.tier = t.tier
        AND m.bucket_start = t.started AND m.metric IN ('cpuCores', 'ramBytes', 'outboundBytes')
      GROUP BY p.id, p.runner, p.pod, t.started, t.width
    )${wantIdle ? `, ${idleSharesSql(idleScope.sql)}` : ""}, priced AS (
      SELECT n.id, ${bucket("n.bucket_start")} AS at,
        sum(n.cost) AS spend,
        ${
          wantIdle
            ? `sum(n.cost * ${idleExpr}) AS idleSpend,
        sum(n.cost * (1.0 - ${idleExpr})) AS busySpend,`
            : ""
        }
        count(*) AS samples, min(n.bucket_start) AS sourceFrom, max(n.bucket_start + n.nativeWidth) AS sourceTo,
        min(n.complete) AS complete
      FROM native AS n
      ${
        wantIdle
          ? `LEFT JOIN idleByFive AS i5 ON n.nativeWidth = ${fiveMinutes} AND i5.runner = n.runner AND i5.at = n.bucket_start
      LEFT JOIN idleByHour AS ih ON n.nativeWidth = ${hour} AND ih.runner = n.runner AND ih.at = n.bucket_start`
          : ""
      }
      WHERE n.id IS NOT NULL GROUP BY n.id, ${bucket("n.bucket_start")}${
        summarizeSpend
          ? ""
          : ` HAVING min(n.complete) = 1${wantIdle ? ` AND count(${idleExpr}) = count(*)` : ""}`
      }
    )${
      wantDenoms
        ? `, denoms AS (
      SELECT ${jobGroup} AS id, ${bucket("finished_at")} AS at, count(*) AS jobs,
        sum((finished_at - started_at) / 60000.0) AS buildMinutes
      FROM analytics_jobs AS a JOIN runners AS r USING (runner_id)
      WHERE finished_at >= $from AND finished_at < $to AND ${jobScope.sql}
      GROUP BY id, at
    )`
        : ""
    }
    ${
      summarizeSpend
        ? `SELECT sum(spend) AS value, coalesce(min(complete), 1) = 0 OR EXISTS (
      SELECT 1 FROM expected CROSS JOIN marks
      WHERE id IS NOT NULL AND max(first, through, $from) < min(last, $closedTo)
    ) AS incomplete FROM priced`
        : `SELECT priced.id, priced.at, ${selectCols.join(", ")}, priced.samples, priced.sourceFrom, priced.sourceTo
      FROM priced ${wantDenoms ? "JOIN denoms AS d USING (id, at)" : ""} LIMIT ${maxRows + 1}`
    }`,
    args: {
      ...scope.args,
      ...rangeArgs(range),
      $fineCost: range.fineCost ? 1 : 0,
      $fineRetainedFrom:
        Math.ceil((range.now - 35 * 86_400_000) / fiveMinutes) * fiveMinutes,
      ...(summarizeSpend
        ? {
            $closedTo:
              Math.floor(Math.min(range.to, range.now) / 60_000) * 60_000,
          }
        : {}),
    },
  };
}

function checkSeriesLimit(values: AnalyticsValue[]): AnalyticsValue[] {
  if (
    values.length > maxRows ||
    new Set(values.map(({ id }) => id)).size > analyticsSeriesLimit
  ) {
    throw new TooManyAnalyticsSeries();
  }
  return values;
}

function rangeSignature(range: AnalyticsRange): string {
  return `${range.from}:${range.to}:${range.bucketMilliseconds}:${range.native ? 1 : 0}:${range.readTier}:${range.fineCost ? 1 : 0}`;
}

function coalesceFamily(metric: AnalyticsMetric): string {
  const def = analyticsMetrics[metric];
  if (def.type === "utilization") return "utilization";
  if (def.type === "jobTelemetry") return "jobTelemetry";
  if (def.type === "operations") return "operations";
  if (def.type === "jobs")
    return def.field === "duration" ||
      def.field === "wait" ||
      def.field === "successRate"
      ? "jobs-stat"
      : "jobs-count";
  if (def.type === "resources") return `resources:${def.field}`;
  if (def.type === "lifetime")
    return def.field === "lifetime" ? "lifetime:lifetime" : "lifetime:overlap";
  if (def.type === "cost") {
    if (def.field === "providerCost") return "providerCost";
    if (def.field === "idleCost" || def.field === "busyCost")
      return "cost-idle";
    if (def.field === "perJob" || def.field === "perBuildMinute")
      return "cost-unit";
    return "cost-base";
  }
  return def.type;
}

/**
 * Plan a coalesced set of analytics SQL statements for multiple metrics and/or
 * comparison periods so shared table scans execute once per range.
 */
export function planCoalescedAnalyticsQueries(
  selection: AnalyticsSelection,
  requests: readonly AnalyticsMetricRequest[],
): PlannedAnalyticsBatch {
  const groups = new Map<
    string,
    { family: string; range: AnalyticsRange; items: AnalyticsMetricRequest[] }
  >();
  for (const item of requests) {
    const family = coalesceFamily(item.metric);
    const groupKey = `${family}|${rangeSignature(item.range)}`;
    const existing = groups.get(groupKey);
    if (existing) existing.items.push(item);
    else groups.set(groupKey, { family, range: item.range, items: [item] });
  }

  const statements: BatchStatement[] = [];
  const bindings: Array<{
    stmtIndex: number;
    family: string;
    items: AnalyticsMetricRequest[];
  }> = [];

  for (const { family, range, items } of groups.values()) {
    const fields = [
      ...new Set(items.map(({ metric }) => analyticsMetrics[metric].field)),
    ];
    let stmt: BatchStatement | null = null;
    if (family === "utilization")
      stmt = utilizationMulti(selection, range, fields);
    else if (family === "jobTelemetry")
      stmt = jobTelemetry(selection, range, fields);
    else if (family === "operations")
      stmt = operationsMulti(selection, range, fields);
    else if (family === "jobs-count")
      stmt = jobsCountMulti(selection, range, fields);
    else if (family === "jobs-stat")
      stmt = jobsStatMulti(selection, range, fields);
    else if (family.startsWith("resources:")) {
      const resourceMetric = family.slice("resources:".length) as
        "cpuCores" | "ramBytes" | "ephemeralStorageBytes" | "outboundBytes";
      const wantAvg = items.some(
        ({ metric }) => !("peak" in analyticsMetrics[metric]),
      );
      const wantPeak = items.some(
        ({ metric }) => "peak" in analyticsMetrics[metric],
      );
      stmt = resourcesPair(selection, range, resourceMetric, wantAvg, wantPeak);
    } else if (family.startsWith("lifetime:")) {
      stmt = lifetimesMulti(
        selection,
        range,
        fields as ("hours" | "lifetime" | "active")[],
      );
    } else if (family.startsWith("cost-")) {
      const normalized = [
        ...new Set(
          fields.map((field) => (field === "cumulativeCost" ? "cost" : field)),
        ),
      ];
      stmt = costsMulti(selection, range, normalized);
    } else if (family === "providerCost")
      stmt = providerCosts(selection, range);
    else if (family === "registration") stmt = registration(selection, range);

    if (stmt) {
      const stmtIndex = statements.push(stmt) - 1;
      bindings.push({ stmtIndex, family, items });
    } else {
      bindings.push({ stmtIndex: -1, family, items });
    }
  }

  return {
    statements,
    extract(results) {
      const out = new Map<string, AnalyticsValue[] | Error>();
      const retryRequests: AnalyticsMetricRequest[] = [];
      for (const { stmtIndex, family, items } of bindings) {
        if (stmtIndex < 0) {
          for (const { key } of items) out.set(key, []);
          continue;
        }
        const rows = results[stmtIndex] ?? [];
        const overflowed = rows.length > maxRows;
        const canHaveSparseSibling =
          items.length > 1 &&
          (family === "jobTelemetry" ||
            family === "jobs-count" ||
            family.startsWith("resources:"));
        for (const item of items) {
          const def = analyticsMetrics[item.metric];
          try {
            if (family === "registration" || family === "providerCost") {
              out.set(item.key, parseAnalyticsValueRows(rows));
              continue;
            }
            if (family === "utilization") {
              const values = rows.map((row) => {
                const raw = row[`v_${def.field}`];
                return {
                  id: String(row.id),
                  at: Number(row.at),
                  value: raw === null ? null : Number(raw),
                  samples: Number(row[`s_${def.field}`] ?? 0),
                };
              });
              out.set(item.key, checkSeriesLimit(values));
            } else if (family === "jobTelemetry") {
              const values: AnalyticsValue[] = [];
              for (const row of rows) {
                const samples = Number(row[`s_${def.field}`] ?? 0);
                if (samples <= 0) continue;
                const raw = row[`v_${def.field}`];
                values.push({
                  id: String(row.id),
                  at: Number(row.at),
                  value: raw === null ? null : Number(raw),
                  samples,
                });
              }
              const checked = checkSeriesLimit(values);
              if (overflowed && canHaveSparseSibling) retryRequests.push(item);
              else out.set(item.key, checked);
            } else if (family === "operations") {
              const values = rows.map((row) => ({
                id: String(row.id),
                at: Number(row.at),
                value:
                  row[`v_${def.field}`] === null
                    ? null
                    : Number(row[`v_${def.field}`]),
                samples: Number(row.samples),
              }));
              out.set(item.key, checkSeriesLimit(values));
            } else if (family === "jobs-count") {
              const values: AnalyticsValue[] = [];
              for (const row of rows) {
                const raw = row[`v_${def.field}`];
                const num = raw === null ? 0 : Number(raw);
                if (num > 0 || Number(row.isCovered) === 1) {
                  values.push({
                    id: String(row.id),
                    at: Number(row.at),
                    value: num,
                    samples: Number(row.samples),
                  });
                }
              }
              const checked = checkSeriesLimit(values);
              if (overflowed && canHaveSparseSibling) retryRequests.push(item);
              else out.set(item.key, checked);
            } else if (family === "jobs-stat") {
              const values = rows.map((row) => ({
                id: String(row.id),
                at: Number(row.at),
                value:
                  row[`v_${def.field}`] === null
                    ? null
                    : Number(row[`v_${def.field}`]),
                samples: Number(row[`s_${def.field}`] ?? 0),
              }));
              out.set(item.key, checkSeriesLimit(values));
            } else if (family.startsWith("resources:")) {
              const isPeak = "peak" in def;
              const prefix = isPeak ? "peak" : "avg";
              const values: AnalyticsValue[] = [];
              for (const row of rows) {
                const samples = Number(row[`${prefix}Samples`] ?? 0);
                if (samples <= 0) continue;
                const raw = row[`${prefix}Value`];
                const sourceFrom = row[`${prefix}From`];
                const sourceTo = row[`${prefix}To`];
                values.push({
                  id: String(row.id),
                  at: Number(row.at),
                  value: raw === null ? null : Number(raw),
                  samples,
                  ...(typeof sourceFrom === "number" &&
                  typeof sourceTo === "number"
                    ? { sourceFrom, sourceTo }
                    : {}),
                });
              }
              const checked = checkSeriesLimit(values);
              if (overflowed && canHaveSparseSibling) retryRequests.push(item);
              else out.set(item.key, checked);
            } else if (family.startsWith("lifetime:")) {
              const values = rows.map((row) => ({
                id: String(row.id),
                at: Number(row.at),
                value:
                  row[`v_${def.field}`] === null
                    ? null
                    : Number(row[`v_${def.field}`]),
                samples: Number(row.samples),
              }));
              out.set(item.key, checkSeriesLimit(values));
            } else if (family.startsWith("cost-")) {
              const col = def.field === "cumulativeCost" ? "cost" : def.field;
              const values: AnalyticsValue[] = [];
              for (const row of rows) {
                const raw = row[`v_${col}`];
                values.push({
                  id: String(row.id),
                  at: Number(row.at),
                  value: raw === null ? null : Number(raw),
                  samples: Number(row.samples),
                  ...(typeof row.sourceFrom === "number" &&
                  typeof row.sourceTo === "number"
                    ? { sourceFrom: row.sourceFrom, sourceTo: row.sourceTo }
                    : {}),
                });
              }
              out.set(item.key, checkSeriesLimit(values));
            }
          } catch (error) {
            if (error instanceof TooManyAnalyticsSeries)
              out.set(item.key, error);
            else throw error;
          }
        }
      }
      return { values: out, retryRequests };
    },
  };
}

/** Build one analytics metric query so callers can batch multiple metrics into a single store roundtrip. */
export function buildAnalyticsValueQuery(
  selection: AnalyticsSelection,
  range: AnalyticsRange,
  metric: AnalyticsMetric,
): BatchStatement | null {
  const definition = analyticsMetrics[metric];
  if (definition.type === "resources") {
    const peak = "peak" in definition;
    const stmt = resourcesPair(selection, range, definition.field, !peak, peak);
    if (!stmt) return null;
    const prefix = peak ? "peak" : "avg";
    return {
      sql: `SELECT id, at, ${prefix}Value AS value, ${prefix}Samples AS samples, ${prefix}From AS sourceFrom, ${prefix}To AS sourceTo FROM (${stmt.sql})`,
      args: stmt.args,
    };
  }
  if (definition.type === "utilization") {
    const stmt = utilizationMulti(selection, range, [definition.field]);
    return {
      sql: `SELECT id, at, v_${definition.field} AS value, s_${definition.field} AS samples FROM (${stmt.sql})`,
      args: stmt.args,
    };
  }
  if (definition.type === "jobTelemetry") {
    const stmt = jobTelemetry(selection, range, [definition.field]);
    return {
      sql: `SELECT id, at, v_${definition.field} AS value, s_${definition.field} AS samples FROM (${stmt.sql})`,
      args: stmt.args,
    };
  }
  if (definition.type === "jobs") {
    const isStat =
      definition.field === "duration" ||
      definition.field === "wait" ||
      definition.field === "successRate";
    const stmt = isStat
      ? jobsStatMulti(selection, range, [definition.field])
      : jobsCountMulti(selection, range, [definition.field]);
    return {
      sql: isStat
        ? `SELECT id, at, v_${definition.field} AS value, s_${definition.field} AS samples FROM (${stmt.sql})`
        : `SELECT id, at, v_${definition.field} AS value, samples FROM (${stmt.sql})`,
      args: stmt.args,
    };
  }
  if (definition.type === "registration") return registration(selection, range);
  if (definition.type === "operations") {
    const stmt = operationsMulti(selection, range, [definition.field]);
    return {
      sql: `SELECT id, at, v_${definition.field} AS value, samples FROM (${stmt.sql})`,
      args: stmt.args,
    };
  }
  if (definition.type === "lifetime") {
    const stmt = lifetimesMulti(selection, range, [definition.field]);
    return {
      sql: `SELECT id, at, v_${definition.field} AS value, samples FROM (${stmt.sql})`,
      args: stmt.args,
    };
  }
  if (definition.field === "providerCost")
    return providerCosts(selection, range);
  const col = definition.field === "cumulativeCost" ? "cost" : definition.field;
  const stmt = costsMulti(selection, range, [col]);
  return {
    sql: `SELECT id, at, v_${col} AS value, samples, sourceFrom, sourceTo FROM (${stmt.sql})`,
    args: stmt.args,
  };
}

/** Parse raw rows returned by `buildAnalyticsValueQuery`. */
export function parseAnalyticsValueRows(
  rows: readonly Record<string, unknown>[],
): AnalyticsValue[] {
  if (
    rows.length > maxRows ||
    new Set(rows.map(({ id }) => id)).size > analyticsSeriesLimit
  )
    throw new TooManyAnalyticsSeries();
  return rows.map(({ id, at, value, samples, sourceFrom, sourceTo }) => ({
    id: String(id),
    at: Number(at),
    value: value === null ? null : Number(value),
    samples: Number(samples),
    ...(typeof sourceFrom === "number" && typeof sourceTo === "number"
      ? { sourceFrom, sourceTo }
      : {}),
  }));
}

/** Build the spend summary statement so callers can batch it with other reads. */
export function buildAnalyticsSpendQuery(
  selection: AnalyticsSelection,
  range: AnalyticsRange,
): BatchStatement {
  return costsMulti(selection, range, ["measuredSpend"]);
}

/** Sum every priced measurement, retaining whether the stated period had gaps. */
export async function readAnalyticsSpend(
  store: BatchRunner,
  selection: AnalyticsSelection,
  range: AnalyticsRange,
) {
  const [rows] = await store.runBatch([
    buildAnalyticsSpendQuery(selection, range),
  ]);
  const row = rows?.[0];
  return {
    value: row!.value === null ? null : Number(row!.value),
    incomplete: Number(row!.incomplete) === 1,
  };
}

export async function readAnalyticsValues(
  store: BatchRunner,
  selection: AnalyticsSelection,
  range: AnalyticsRange,
  metric: AnalyticsMetric,
): Promise<AnalyticsValue[]> {
  const query = buildAnalyticsValueQuery(selection, range, metric);
  if (!query) return [];
  const [rows] = await store.runBatch([query]);
  return parseAnalyticsValueRows(rows!);
}

export interface PoolPeriodJobCounts {
  readonly jobsRun: number;
  readonly passed: number;
  readonly failed: number;
  readonly canceled: number;
}

/** Build the per-pool completed job count statement so callers can batch it with fleet reads. */
export function poolPeriodJobCountsStatement(
  poolIds: PoolSelection,
  from: number,
  to: number,
): BatchStatement {
  return {
    sql: `SELECT pool_id AS poolId,
        count(*) AS jobsRun,
        coalesce(sum(outcome = 'passed'), 0) AS passed,
        coalesce(sum(outcome IN ('failed', 'soft-failed', 'timed-out')), 0) AS failed,
        coalesce(sum(outcome = 'canceled'), 0) AS canceled
      FROM analytics_jobs
      WHERE finished_at >= $from AND finished_at < $to
        AND ($all = 1 OR pool_id IN (SELECT value FROM json_each($pools)))
      GROUP BY pool_id`,
    args: {
      $from: from,
      $to: to,
      $all: poolIds === "*" ? 1 : 0,
      $pools: JSON.stringify(poolIds === "*" ? [] : poolIds),
    },
  };
}

/** Parse raw rows returned by `poolPeriodJobCountsStatement`. */
export function parsePoolPeriodJobCounts(
  rows: readonly Record<string, unknown>[],
): Map<string, PoolPeriodJobCounts> {
  return new Map(
    rows.map((row) => [
      String(row.poolId),
      {
        jobsRun: Number(row.jobsRun ?? 0),
        passed: Number(row.passed ?? 0),
        failed: Number(row.failed ?? 0),
        canceled: Number(row.canceled ?? 0),
      },
    ]),
  );
}

/** Count completed Buildkite jobs per pool over [from, to) for Fleet & Pools headers. */
export async function readPoolPeriodJobCounts(
  store: BatchRunner,
  poolIds: PoolSelection,
  from: number,
  to: number,
): Promise<Map<string, PoolPeriodJobCounts>> {
  const [rows] = await store.runBatch([
    poolPeriodJobCountsStatement(poolIds, from, to),
  ]);
  return parsePoolPeriodJobCounts(rows!);
}

/** Each runner contributes to exactly one segment. Shutting down takes
 * precedence over work (a draining runner may still be finishing a job). A
 * sample records activity only for a connected registration, so a runner
 * whose stored state is still starting counts by its activity once connected. */
export function buildPoolStateQuery(
  selection: AnalyticsSelection,
  range: AnalyticsRange,
): BatchStatement {
  const scope = analyticFilter(selection, samplesColumns);
  const states = ["busy", "idle", "paused", "starting", "draining"];
  return {
    sql: `WITH observations AS (
      SELECT a.slot, a.observed_at, s.value AS runner,
        CASE WHEN (${runnerState}) IN ('draining', 'deleting') THEN 'draining'
          WHEN (${runnerState}) IN ('creating', 'starting') THEN coalesce(${workload}, 'starting')
          ELSE ${workload} END AS status
      ${sampleRows}
      WHERE a.slot >= $from / 300000 * 300000 AND a.slot < $to
        AND a.observed_at >= $from AND a.observed_at < $to AND ${scope.sql}
    ), counts AS (
      SELECT slot, observed_at, ${states
        .map(
          (state) =>
            `sum(CASE WHEN status = '${state}' THEN 1 ELSE 0 END) AS ${state}`,
        )
        .join(", ")}
      FROM observations GROUP BY slot, observed_at HAVING count(runner) = count(status)
    )
    SELECT ${bucket("observed_at")} AS at, count(*) AS samples,
      ${states.map((state) => `avg(${state}) AS ${state}`).join(", ")}
    FROM counts GROUP BY at ORDER BY at`,
    args: { ...scope.args, ...rangeArgs(range) },
  };
}

/** Sweep recorded [runnable, started) intervals plus one boundary per output
 * bucket. Coalescing simultaneous arrivals and starts avoids a phantom peak.
 * A gap is unknown unless a recorded job explicitly started immediately. */
export function buildPoolWaitingQuery(
  selection: AnalyticsSelection,
  range: AnalyticsRange,
): BatchStatement {
  const scope = analyticFilter(selection, jobColumns);
  return {
    sql: `WITH RECURSIVE boundaries(t) AS (
      SELECT $from UNION ALL SELECT t + $width FROM boundaries WHERE t + $width < $to
    ), waits AS (
      SELECT max(a.runnable_at, $from) AS arrival, a.started_at AS departure,
        a.runnable_at = a.started_at AS immediate
      FROM analytics_jobs AS a JOIN runners AS r USING (runner_id)
      WHERE a.finished_at >= $from AND a.finished_at <= $now AND ${scope.sql}
        AND a.runnable_at < $to AND a.started_at >= $from
    ), changes(t, delta, immediate) AS (
      SELECT arrival, 1, immediate FROM waits
      UNION ALL SELECT departure, -1, 0 FROM waits WHERE departure < $to
      UNION ALL SELECT t, 0, 0 FROM boundaries
    ), depth AS (
      SELECT t, sum(sum(delta)) OVER (ORDER BY t) AS waiting, max(immediate) AS immediate
      FROM changes GROUP BY t
    )
    SELECT ${bucket("t")} AS at, max(waiting) AS waiting FROM depth
    GROUP BY at HAVING max(waiting) > 0 OR max(immediate) = 1 ORDER BY at`,
    args: { ...scope.args, ...rangeArgs(range), $now: range.now },
  };
}

/** One row per visible pool with recorded completions. Rank only current jobs
 * and aggregate sparse chart buckets in SQL to keep the response independent of job volume. */
export async function readPoolHealth(
  store: BatchRunner,
  selection: AnalyticsSelection,
  { from, to }: MetricsRange,
  bucketCount: number,
): Promise<PoolHealthResponse> {
  const scope = analyticFilter(selection, { pool: "a.pool_id" });
  const [rows] = await store.runBatch([
    {
      sql: `WITH jobs AS MATERIALIZED (
      SELECT a.pool_id, outcome, CAST((finished_at - $from) / $width AS INTEGER) AS bin,
        (finished_at - started_at) / 1000.0 AS duration, (started_at - runnable_at) / 1000.0 AS wait
      FROM analytics_jobs AS a JOIN pools AS p USING (pool_id)
      WHERE finished_at >= $from AND finished_at < $to AND p.archived_at IS NULL AND ${scope.sql}
    ), prior AS (
      SELECT a.pool_id, ${jobStatExpressions.successRate!.value} AS previousSuccessRate
      FROM analytics_jobs AS a
      WHERE finished_at >= $prior AND finished_at < $from AND ${scope.sql}
      GROUP BY a.pool_id
    ), durations AS (
      ${rankedJobValues("jobs", "duration")}
    ), waits AS (
      ${rankedJobValues("jobs", "wait")}
    ), durationStats AS (
      SELECT pool_id, ${percentileExpr(0.5)} AS durationP50Seconds, ${percentileExpr(0.95)} AS durationP95Seconds
      FROM durations GROUP BY pool_id
    ), waitStats AS (
      SELECT pool_id, ${percentileExpr(0.5)} AS queueWaitP50Seconds, ${percentileExpr(0.95)} AS queueWaitP95Seconds
      FROM waits GROUP BY pool_id
    ), bins AS (
      SELECT pool_id, bin, ${jobCountExpressions.passed} AS passed, ${jobCountExpressions.failed} AS failed,
        ${jobCountExpressions.canceled} AS canceled, sum(${decidedJob}) AS decided, avg(wait) AS waitSeconds
      FROM jobs GROUP BY pool_id, bin
    ), totals AS (
      SELECT pool_id, sum(passed + failed + canceled) AS totalJobs,
        ${successRateSql(true)} AS successRate,
        json_group_array(json_object('index', bin, 'passed', passed, 'failed', failed,
          'canceled', canceled, 'waitSeconds', waitSeconds)) AS buckets
      FROM bins GROUP BY pool_id
    )
    SELECT * FROM totals JOIN durationStats USING (pool_id)
      LEFT JOIN waitStats USING (pool_id) LEFT JOIN prior USING (pool_id)
    ORDER BY pool_id`,
      args: {
        ...scope.args,
        $from: from,
        $to: to,
        $prior: Math.max(0, 2 * from - to),
        $width: (to - from) / bucketCount,
      },
    },
  ]);
  return {
    from,
    to,
    bucketCount,
    pools: rows!.map((row) => ({
      poolId: String(row.pool_id),
      totalJobs: Number(row.totalJobs),
      successRate: optionalNumber(row.successRate),
      previousSuccessRate: optionalNumber(row.previousSuccessRate),
      durationP50Seconds: optionalNumber(row.durationP50Seconds),
      durationP95Seconds: optionalNumber(row.durationP95Seconds),
      queueWaitP50Seconds: optionalNumber(row.queueWaitP50Seconds),
      queueWaitP95Seconds: optionalNumber(row.queueWaitP95Seconds),
      // sqld rejects ORDER BY in json_group_array. Sort at most 30 sparse buckets here.
      buckets: (JSON.parse(String(row.buckets)) as PoolHealth["buckets"]).sort(
        (a, b) => a.index - b.index,
      ),
    })),
  };
}

import { bunnyDefaultRateCard } from "../budget/usage.ts";
import {
  idleSharesSql,
  metricCostSql,
  observedPodStopSql,
  unconfirmedPod,
} from "./analytics.ts";
import type { BatchRunner } from "./batch.ts";
import type { PoolSelection } from "./contracts.ts";
import { tierWidths } from "./metrics.ts";

const day = 86_400_000;
const hour = tierWidths.hourly;
const five = tierWidths["five-minute"];
const month = (at: string) => `strftime('%Y-%m', ${at} / 1000, 'unixepoch')`;
const visible = (pool: string) =>
  `($all OR ${pool} IN (SELECT value FROM json_each($pools)))`;

export interface UsageHistoryTotals {
  runnerHours: number | null;
  peak: number | null;
  peakAt: number | null;
  jobs: number;
  jobMinutes: number;
  /** USD microdollars, null where no measured usage could be priced. */
  cost: number | null;
  idleCost: number | null;
  busyCost: number | null;
  partial: boolean;
}

export interface UsageHistory {
  months: (UsageHistoryTotals & {
    month: string;
    pools: (UsageHistoryTotals & { poolId: string })[];
  })[];
  series: { at: number; count: number }[];
}

// Sweep half-open observed pod lifetimes. Combine simultaneous starts and
// stops before counting. Day boundaries carry the running count across UTC
// midnight without expanding every lifetime into a row for every minute.
const concurrency = `WITH RECURSIVE days(at) AS (
    SELECT $from - ($from % ${day}) UNION ALL SELECT at + ${day} FROM days WHERE at + ${day} < $to
  ), observed AS (
    SELECT r.pool_id AS pool, max(p.first_seen_at, $from) AS first, min(${observedPodStopSql}, $to) AS stop
    FROM pods p JOIN runners r ON r.runner_id = p.runner_id
    WHERE p.first_seen_at < $to AND ${observedPodStopSql} > $from AND ${visible("r.pool_id")}
  ), changes AS (
    SELECT pool, first AS at, 1 AS delta FROM observed
    UNION ALL SELECT pool, stop, -1 FROM observed
  ), events AS (
    SELECT pool, at, delta FROM changes
    UNION ALL SELECT NULL, at, delta FROM changes
    UNION ALL SELECT NULL, at, 0 FROM days
    UNION ALL SELECT pool, at, 0 FROM (SELECT DISTINCT pool FROM observed)
      CROSS JOIN days WHERE strftime('%d', at / 1000, 'unixepoch') = '01'
  ), running AS (
    SELECT pool, at, ${month("at")} AS period,
      sum(sum(delta)) OVER (PARTITION BY pool ORDER BY at) AS active,
      lead(at, 1, $to) OVER (PARTITION BY pool ORDER BY at) AS stop
    FROM events GROUP BY pool, at
  ), ranked AS (
    SELECT pool, at, period, active,
      sum((stop - at) * active) OVER (PARTITION BY pool, period) AS runtime,
      row_number() OVER (PARTITION BY pool, CASE WHEN pool IS NULL THEN at / ${day} ELSE period END
        ORDER BY active DESC, at) AS ranking
    FROM running WHERE active > 0 AND at < $to
  )
  SELECT pool, period, at, active, runtime FROM ranked WHERE ranking = 1 ORDER BY at`;

// Match the Costs tier boundary and the effective hourly card. Group in
// storage so the manager never receives a year's worth of pod buckets.
const pricing = `WITH marks AS (
    SELECT min($to, coalesce((SELECT position FROM metric_watermarks WHERE name = 'rollup:five-minute'), $from)) AS through,
      coalesce((SELECT position FROM metric_watermarks WHERE name = 'rollup:hourly'), $from) AS hourly
  ), limits AS (
    SELECT through, min(hourly, through / ${hour} * ${hour}) AS split FROM marks
  ), tiers AS (
    SELECT 'hourly' AS tier, $from AS first, split AS stop, ${hour} AS width FROM limits
    UNION ALL SELECT 'five-minute', max(split, $from), through, ${five} FROM limits
  ), ${idleSharesSql(visible("a.pool_id"))}, rates AS (
    SELECT effective_from, cpu_core_hour, ram_block_hour, egress_gb AS custom_egress_gb FROM rate_cards
    UNION ALL SELECT -1, ${bunnyDefaultRateCard.cpuCoreHour}, ${bunnyDefaultRateCard.ramBlockHour}, NULL
  ), priced AS (
    SELECT r.pool_id AS pool, ${month("m.bucket_start")} AS period, m.metric,
      m.complete_minutes AS minutes, m.complete_minutes = m.expected_minutes AS complete,
      ${metricCostSql()} AS spend, coalesce(i5.idleShare, ih.idleShare) AS idle
    FROM tiers s JOIN metric_buckets m ON m.tier = s.tier AND m.scope_kind = 'pod'
      AND m.bucket_start >= s.first AND m.bucket_start < s.stop AND m.bucket_start + s.width <= s.stop
    JOIN pods p ON p.pod_id = m.scope_id JOIN runners r ON r.runner_id = p.runner_id
    JOIN rates t ON t.effective_from = coalesce((SELECT max(effective_from) FROM rate_cards WHERE effective_from <= m.bucket_start), -1)
    LEFT JOIN idleByFive i5 ON s.width = ${five} AND i5.runner = r.runner_id AND i5.at = m.bucket_start
    -- Strip column affinity to let SQLite index the derived hour by both runner and time.
    LEFT JOIN idleByHour ih ON s.width = ${hour} AND ih.runner = r.runner_id AND ih.at = +m.bucket_start
    WHERE m.metric IN ('cpuCores', 'ramBytes', 'outboundBytes') AND m.average IS NOT NULL
      AND m.complete_minutes > 0 AND ${visible("r.pool_id")}
  )
  SELECT pool, period, metric, sum(minutes) AS minutes, min(complete) AS complete, sum(spend) AS cost,
    CASE WHEN count(idle) = count(*) THEN sum(spend * idle) END AS idleCost
  FROM priced GROUP BY pool, period, metric`;

function accumulator() {
  return {
    runtime: 0,
    peak: 0,
    peakAt: 0,
    jobs: 0,
    jobMs: 0,
    minutes: 0,
    complete: true,
    amounts: new Map<string, number>(),
    idle: 0 as number | null,
  };
}

type Accumulator = ReturnType<typeof accumulator>;

function totals(row: Accumulator): UsageHistoryTotals {
  const cost = row.amounts.size
    ? [...row.amounts.values()].reduce(
        (sum, value) => sum + Math.round(value),
        0,
      )
    : null;
  // Each observed pod-minute needs CPU, RAM and outbound traffic for a complete price.
  const partial =
    !row.runtime || !row.complete || row.minutes * 60000 !== row.runtime * 3;
  const idleCost =
    partial || row.idle === null || cost === null
      ? null
      : Math.min(cost, Math.round(row.idle));
  return {
    runnerHours: row.runtime ? row.runtime / hour : null,
    peak: row.peak || null,
    peakAt: row.peak ? row.peakAt : null,
    jobs: row.jobs,
    jobMinutes: row.jobMs / 60000,
    cost,
    idleCost,
    busyCost: idleCost === null || cost === null ? null : cost - idleCost,
    partial,
  };
}

export async function readUsageHistory(
  store: BatchRunner,
  poolIds: PoolSelection,
  from: number,
  to: number,
): Promise<UsageHistory> {
  const args = {
    $all: Number(poolIds === "*"),
    $pools: JSON.stringify(poolIds === "*" ? [] : poolIds),
    $from: from,
    $to: to,
  };
  const [peaks, prices, jobs, coverage] = await store.runBatch([
    { sql: concurrency, args },
    { sql: pricing, args },
    {
      sql: `SELECT pool_id AS pool, ${month("finished_at")} AS period, count(*) AS jobs,
        sum(finished_at - started_at) AS jobMs FROM analytics_jobs
      WHERE finished_at >= $from AND finished_at < $to AND ${visible("pool_id")}
      GROUP BY pool_id, period`,
      args,
    },
    // Keep snapshots visible even if all telemetry is missing. A stalled
    // collection signals incomplete coverage, never extra observed runners.
    {
      sql: `SELECT pool_id AS pool, ${month("observed_at")} AS period, NULL AS missingFrom
      FROM cost_snapshots WHERE observed_at >= $from AND observed_at < $to AND ${visible("pool_id")}
      GROUP BY pool_id, period
      UNION ALL SELECT r.pool_id, NULL, max($from, min(${observedPodStopSql}))
      FROM pods p JOIN runners r ON r.runner_id = p.runner_id
      WHERE ${unconfirmedPod} AND ${observedPodStopSql} < $to AND ${visible("r.pool_id")}
      GROUP BY r.pool_id
      UNION ALL SELECT r.pool_id, NULL, max($from, min(r.created_at))
      FROM runners r WHERE r.deleted_at IS NULL AND r.app_id IS NOT NULL
        AND r.state IN ('starting', 'ready', 'draining') AND r.created_at < $to - 300000
        AND NOT EXISTS (SELECT 1 FROM metric_watermarks WHERE name = 'collected:' || r.app_id)
        AND ${visible("r.pool_id")} GROUP BY r.pool_id`,
      args,
    },
  ]);
  const periods = new Map<string, Map<string | null, Accumulator>>();
  const series: UsageHistory["series"] = [];
  function get(period: unknown, pool: string | null) {
    const key = String(period);
    if (!periods.has(key)) periods.set(key, new Map());
    const rows = periods.get(key)!;
    if (!rows.has(pool)) rows.set(pool, accumulator());
    return rows.get(pool)!;
  }
  for (const row of peaks!) {
    const pool = row.pool === null ? null : String(row.pool);
    const value = get(row.period, pool);
    value.runtime = Number(row.runtime);
    const count = Number(row.active);
    const at = Number(row.at);
    if (count > value.peak) {
      value.peak = count;
      value.peakAt = at;
    }
    if (pool === null) series.push({ at, count });
  }
  for (const row of prices!) {
    for (const pool of [String(row.pool), null]) {
      const value = get(row.period, pool);
      const metric = String(row.metric);
      value.amounts.set(
        metric,
        (value.amounts.get(metric) ?? 0) + Number(row.cost),
      );
      value.minutes += Number(row.minutes);
      if (!Number(row.complete)) value.complete = false;
      value.idle =
        row.idleCost === null || value.idle === null
          ? null
          : value.idle + Number(row.idleCost);
    }
  }
  for (const row of jobs!) {
    for (const pool of [String(row.pool), null]) {
      const value = get(row.period, pool);
      value.jobs += Number(row.jobs);
      value.jobMs += Number(row.jobMs);
    }
  }
  for (const row of coverage!) {
    if (row.period !== null) {
      get(row.period, String(row.pool));
      get(row.period, null);
      continue;
    }
    const at = new Date(Number(row.missingFrom));
    at.setUTCDate(1);
    at.setUTCHours(0, 0, 0, 0);
    while (at.getTime() < to) {
      const key = at.toISOString().slice(0, 7);
      get(key, String(row.pool)).complete = get(key, null).complete = false;
      at.setUTCMonth(at.getUTCMonth() + 1);
    }
  }
  const months = [...periods]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([month, rows]) => {
      if (Date.parse(month + "-01T00:00:00Z") < from) {
        for (const row of rows.values()) row.complete = false;
      }
      const pools = [...rows.keys()]
        .filter((key): key is string => key !== null)
        .sort()
        .map((poolId) => ({ poolId, ...totals(rows.get(poolId)!) }));
      const aggregate = rows.get(null)!;
      if (pools.some((pool) => pool.partial)) aggregate.complete = false;
      return { month, ...totals(aggregate), pools };
    });
  return { months, series };
}

import type { AnalyticsEvent } from "../../metrics/analytics.ts";
import type { BatchRunner, BatchStatement } from "./batch.ts";
import {
  analyticFilter,
  releaseValue,
  sizeValue,
  type AnalyticsSelection,
} from "./analytics-scope.ts";

export const analyticsEventLimit = 60;

export function buildAnalyticsEventsQuery(
  selection: AnalyticsSelection,
  from: number,
  to: number,
  id: string | null = null,
  scaleOnly = false,
): BatchStatement {
  const operationScope = analyticFilter(selection, {
    pool: "o.pool_id",
    runner: "r.runner_id",
    size: sizeValue,
    region:
      "(SELECT region FROM pods WHERE runner_id = r.runner_id AND first_seen_at <= e.occurred_at ORDER BY first_seen_at DESC LIMIT 1)",
    release: releaseValue,
  });
  const releaseScope = analyticFilter(selection, {
    pool: "release.pool_id",
    release: "release.version",
  });
  const powerScope = analyticFilter(selection, { pool: "power.pool_id" });
  const evictionScope = analyticFilter(selection, {
    pool: "eviction.pool_id",
    runner: "eviction.runner_id",
  });
  return {
    sql: `WITH events AS (
      SELECT 'op:' || e.operation_id || ':' || e.sequence AS id, e.occurred_at AS at, o.pool_id AS poolId,
        CASE WHEN e.to_phase = 'needs_attention' OR e.outcome_code LIKE '%timeout%' OR e.outcome_code LIKE '%error%' THEN 'error'
          WHEN e.to_phase = 'drain' AND e.from_phase IS NOT 'drain' THEN 'drain'
          WHEN o.kind = 'scale' THEN 'scale'
          WHEN o.kind = 'replace-runner' AND json_extract(o.target_json, '$.upgrade') = 1 THEN 'upgrade'
          WHEN o.kind IN ('pause-agent', 'pause-fleet', 'resume-agent') THEN 'pause'
          WHEN o.kind = 'retire-runner' THEN 'drain' END AS kind,
        o.kind AS action, e.outcome_code AS outcome
      FROM operation_events AS e JOIN operations AS o ON o.id = e.operation_id
      LEFT JOIN runners AS r ON r.pool_id = o.pool_id AND r.runner_id = o.runner_id
      WHERE e.occurred_at >= $from AND e.occurred_at < $to AND ${operationScope.sql}
        AND (e.sequence = 1 OR e.from_phase IS NULL OR e.to_phase IN ('done', 'deferred', 'needs_attention')
          OR e.to_phase = 'drain' AND e.from_phase IS NOT 'drain'
          OR e.outcome_code LIKE '%timeout%' OR e.outcome_code LIKE '%error%')
      UNION ALL
      SELECT 'release:' || release.pool_id || ':' || release.revision, release.changed_at, release.pool_id,
        'upgrade', 'Release changed', release.version
      FROM pool_releases AS release WHERE release.changed_at >= $from AND release.changed_at < $to AND ${releaseScope.sql}
      UNION ALL
      SELECT 'power:' || power.rowid, power.occurred_at, power.pool_id, 'drain', 'Pool turned off', NULL
      FROM pool_power_events AS power WHERE power.occurred_at >= $from AND power.occurred_at < $to
        AND power.power_off = 1 AND ${powerScope.sql}
      UNION ALL
      SELECT 'eviction:' || eviction.pod_id, eviction.occurred_at, eviction.pool_id, 'error', 'pod-evicted', eviction.reason
      FROM pod_evictions AS eviction WHERE eviction.occurred_at >= $from AND eviction.occurred_at < $to
        AND ${evictionScope.sql}
    ) SELECT * FROM events WHERE kind IS NOT NULL AND ($id IS NULL OR id = $id)
      ${scaleOnly ? "AND action = 'scale'" : ""}
      ORDER BY at DESC, id LIMIT $limit`,
    args: {
      ...operationScope.args,
      ...releaseScope.args,
      ...powerScope.args,
      ...evictionScope.args,
      $from: from,
      $to: to,
      $id: id,
      $limit: id ? 1 : analyticsEventLimit + 1,
    },
  };
}

export function parseAnalyticsEventRows(
  rows: readonly Record<string, unknown>[],
): AnalyticsEvent[] {
  return rows.map((row) => ({
    id: String(row.id),
    at: Number(row.at),
    poolId: String(row.poolId),
    kind: row.kind as AnalyticsEvent["kind"],
    action: String(row.action),
    outcome: row.outcome === null ? null : String(row.outcome),
  }));
}

export async function readAnalyticsEvents(
  store: BatchRunner,
  selection: AnalyticsSelection,
  from: number,
  to: number,
  id: string | null = null,
): Promise<AnalyticsEvent[]> {
  const [rows] = await store.runBatch([
    buildAnalyticsEventsQuery(selection, from, to, id),
  ]);
  return parseAnalyticsEventRows(rows!);
}

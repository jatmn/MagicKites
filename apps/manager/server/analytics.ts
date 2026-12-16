import {
  analyticsDimensions,
  analyticsMetrics,
  type AnalyticsDashboardResponse,
  type AnalyticsFilter,
  type AnalyticsMetric,
  type AnalyticsSeries,
  type AnalyticsSummary,
  type PoolAnalyticsOverview,
} from "../../../packages/metrics/analytics.ts";
import {
  bucketStart,
  isTimestamp,
  planMetricsReads,
  selectMetricsRange,
  type MetricsRange,
  type MetricsRangeRequest,
} from "../../../packages/metrics/ranges.ts";
import {
  analyticsEventLimit,
  buildAnalyticsEventsQuery,
  parseAnalyticsEventRows,
  readAnalyticsEvents,
} from "../../../packages/control/store/analytics-events.ts";
import {
  analyticsSeriesLimit,
  buildAnalyticsChoicesQueries,
  buildAnalyticsSpendQuery,
  buildAnalyticsSummaryQueries,
  buildAnalyticsValueQuery,
  buildPoolStateQuery,
  buildPoolWaitingQuery,
  parseAnalyticsChoicesRows,
  parseAnalyticsSummaryKpis,
  parseAnalyticsValueRows,
  planCoalescedAnalyticsQueries,
  readAnalyticsChoices,
  readAnalyticsContainerTimes,
  readPoolHealth,
  TooManyAnalyticsSeries,
  type AnalyticsMetricRequest,
  type AnalyticsRange,
  type AnalyticsValue,
} from "../../../packages/control/store/analytics.ts";
import type { BatchStatement } from "../../../packages/control/store/batch.ts";
import { tierWidths } from "../../../packages/control/store/metrics.ts";
import type { AnalyticsSelection } from "../../../packages/control/store/analytics-scope.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import { allowedPools, type GrantSummary } from "../auth/grants.ts";
import { liveAnalyticsBucket, type AnalyticsLive } from "./analytics-live.ts";

const minute = 60_000;
const fiveMinutes = 5 * minute;
const hour = 60 * minute;
const day = 24 * hour;
const maxRange = 366 * day;
const maxMetricsPerRequest = 16;
const presets = new Set([
  "5m",
  "30m",
  "1h",
  "5h",
  "12h",
  "24h",
  "3d",
  "7d",
  "30d",
  "90d",
  "1y",
]);
const dimensions = Object.keys(analyticsDimensions).filter(
  (key): key is AnalyticsFilter => key !== "fleet",
);
const safeId = /^[^\x00-\x1f\x7f]{1,256}$/;

function reply(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

/** Check both periods against the same elapsed bucket structure before overlaying them. */
function alignment(
  periods: readonly AnalyticsRange[],
  metric: AnalyticsMetric,
) {
  const definition = analyticsMetrics[metric];
  const priced =
    definition.type === "cost" && definition.field !== "providerCost";
  return periods.some((period) => {
    if (priced) {
      const sourceWidth =
        period.bucketMilliseconds >= hour && !period.fineCost
          ? hour
          : fiveMinutes;
      return (
        period.from % sourceWidth !== 0 ||
        period.bucketMilliseconds % sourceWidth !== 0
      );
    }
    if (definition.type !== "resources") return false;
    return planMetricsReads(period, period.now).some(({ readTier, from }) => {
      if (readTier === null || readTier === "live") return false;
      const sourceWidth = readTier === "minute" ? minute : tierWidths[readTier];
      return (
        (from - period.from) % sourceWidth !== 0 ||
        period.bucketMilliseconds % sourceWidth !== 0
      );
    });
  })
    ? "native"
    : "elapsed";
}

function mapSeries(
  values: AnalyticsValue[],
  interval: AnalyticsRange,
  labels: Map<string, string>,
  cumulative: boolean,
): AnalyticsSeries[] {
  const points = new Map<string, Map<number, AnalyticsValue>>();
  for (const value of values) {
    if (!points.has(value.id)) points.set(value.id, new Map());
    points.get(value.id)!.set(value.at, value);
  }
  const { from, to, bucketMilliseconds: width } = interval;
  return [...points]
    .sort(
      ([a], [b]) =>
        (labels.get(a) ?? a).localeCompare(labels.get(b) ?? b) ||
        a.localeCompare(b),
    )
    .map(([id, measurements]) => {
      const buckets: AnalyticsSeries["points"] = [];
      let running = 0;
      for (
        let at = interval.native ? bucketStart(from, width) : from;
        at < to;
        at += width
      ) {
        const point = measurements.get(at);
        if (cumulative && point?.value != null) running += point.value;
        buckets.push({
          at: Math.max(from, at),
          to: Math.min(to, at + width),
          value:
            point?.value == null ? null : cumulative ? running : point.value,
          samples: point?.samples ?? 0,
          ...(point?.sourceFrom === undefined
            ? {}
            : { sourceFrom: point.sourceFrom, sourceTo: point.sourceTo }),
        });
      }
      return { id, label: labels.get(id) ?? id, points: buckets };
    });
}

async function summary(
  store: BatchRunner,
  selection: AnalyticsSelection,
  range: MetricsRange,
  now: number,
  canSeeCost: boolean,
  compare: boolean,
  live?: AnalyticsLive,
): Promise<AnalyticsSummary> {
  const fleet = { ...selection, group: "fleet" as const };
  const date = new Date(now);
  const today = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
  );
  const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const statements: BatchStatement[] = [];
  const todayIdx =
    today < now && canSeeCost
      ? statements.push(
          buildAnalyticsSpendQuery(fleet, {
            from: today,
            to: now,
            now,
            native: false,
            bucketMilliseconds: day,
            readTier: "hourly",
          }),
        ) - 1
      : -1;
  const monthIdx =
    month !== today && month < now && canSeeCost
      ? statements.push(
          buildAnalyticsSpendQuery(fleet, {
            from: month,
            to: now,
            now,
            native: false,
            bucketMilliseconds: day,
            readTier: "hourly",
          }),
        ) - 1
      : -1;
  const currentKpiStart = statements.length;
  const currentKpiStmts = buildAnalyticsSummaryQueries(
    fleet,
    range.from,
    range.to,
  );
  statements.push(...currentKpiStmts);

  const priorFrom = Math.max(0, 2 * range.from - range.to);
  const includePrevious = compare && priorFrom < range.from;
  const priorKpiStart = includePrevious ? statements.length : -1;
  if (includePrevious)
    statements.push(
      ...buildAnalyticsSummaryQueries(fleet, priorFrom, range.from),
    );

  const results = await store.runBatch(statements);
  const spendAt = (idx: number) => {
    if (idx < 0) return null;
    const row = results[idx]![0]!;
    return {
      value: row.value === null ? null : Number(row.value),
      incomplete: Number(row.incomplete) === 1,
    };
  };
  const todaySpend = spendAt(todayIdx);
  const monthSpend = month === today ? todaySpend : spendAt(monthIdx);
  const currentKpis = parseAnalyticsSummaryKpis(
    results.slice(currentKpiStart, currentKpiStart + currentKpiStmts.length),
  );
  const previous = includePrevious
    ? parseAnalyticsSummaryKpis(
        results.slice(priorKpiStart, priorKpiStart + currentKpiStmts.length),
      )
    : null;
  return {
    containers: live?.currentContainers(fleet, now) ?? null,
    todayCost: todaySpend?.value ?? null,
    todayCostIncomplete: todaySpend?.incomplete ?? false,
    monthCost: monthSpend?.value ?? null,
    monthCostIncomplete: monthSpend?.incomplete ?? false,
    ...currentKpis,
    ...(compare ? { previous } : {}),
  };
}

async function poolOverview(
  store: BatchRunner,
  selection: AnalyticsSelection,
  interval: MetricsRange,
  now: number,
) {
  const width = Math.max(fiveMinutes, interval.bucketMilliseconds);
  const range = { ...interval, now, native: false, bucketMilliseconds: width };
  const { from, to } = range;
  // The first summary statement is the same completed-job population and exact
  // percentiles as Analytics. Skip pricing, registration and telemetry scans.
  const [jobs, states, waiting, actions] = await store.runBatch([
    buildAnalyticsSummaryQueries(selection, from, to)[0]!,
    buildPoolStateQuery(selection, range),
    buildPoolWaitingQuery(selection, range),
    buildAnalyticsEventsQuery(selection, from, to, null, true),
  ]);
  const { queueWaitP50Seconds, queueWaitP95Seconds } =
    parseAnalyticsSummaryKpis([jobs!]);
  const labels = new Map([
    ["busy", "Busy"],
    ["idle", "Idle"],
    ["paused", "Paused"],
    ["starting", "Starting"],
    ["draining", "Shutting down"],
    ["waiting", "Waiting jobs (peak)"],
  ]);
  const current = [...labels].map(([id, label]) => {
    const rows = id === "waiting" ? waiting! : states!;
    const values = rows.map((row) => ({
      id,
      at: Number(row.at),
      value: Number(row[id]),
      samples: Number(row.samples ?? 1),
    }));
    return (
      mapSeries(values, range, labels, false)[0] ?? { id, label, points: [] }
    );
  });
  const events = parseAnalyticsEventRows(actions!);
  return reply({
    from,
    to,
    width,
    current,
    previous: null,
    rateCardMissing: false,
    queueWaitP50Seconds,
    queueWaitP95Seconds,
    events: events.slice(0, analyticsEventLimit),
    moreEvents: events.length > analyticsEventLimit,
  } satisfies PoolAnalyticsOverview);
}

export async function readAnalytics(
  store: BatchRunner,
  grant: GrantSummary,
  params: URLSearchParams,
  now: number,
  live?: AnalyticsLive,
): Promise<Response> {
  const selection: AnalyticsSelection = {
    pools: grant.pools,
    group: "fleet",
    filters: {},
  };
  for (const dimension of dimensions) {
    const value = params.get(dimension);
    if (value !== null) {
      if (!safeId.test(value)) return reply({ error: "invalid-filter" }, 400);
      selection.filters[dimension] = value;
    }
  }
  if (
    selection.filters.pool &&
    grant.pools !== "*" &&
    !grant.pools.includes(selection.filters.pool)
  ) {
    return reply({ error: "not-found" }, 404);
  }
  if (params.has("event")) {
    const id = params.get("event")!;
    const at = Number(params.get("at"));
    if (
      !params.has("at") ||
      !safeId.test(id) ||
      !isTimestamp(at) ||
      at < 0 ||
      at > now
    )
      return reply({ error: "invalid-event" }, 400);
    const [event] = await readAnalyticsEvents(store, selection, at, at + 1, id);
    return event ? reply({ event }) : reply({ error: "not-found" }, 404);
  }
  const group = params.get("group") ?? "fleet";
  if (!Object.hasOwn(analyticsDimensions, group))
    return reply({ error: "invalid-group" }, 400);
  selection.group = group as AnalyticsSelection["group"];
  const many = params.has("metrics");
  let metrics = [
    ...new Set(
      many
        ? params.get("metrics")!.split(",")
        : [params.get("metric") ?? "runners"],
    ),
  ] as AnalyticsMetric[];
  if (
    metrics.length > maxMetricsPerRequest ||
    metrics.some((metric) => !Object.hasOwn(analyticsMetrics, metric))
  ) {
    return reply({ error: "invalid-metric" }, 400);
  }
  // Costs need both status and usage access. Keep the wider status selection for sibling metrics.
  let costSelection = selection;
  const usage = allowedPools(grant, "view-usage");
  const canSeeCost =
    usage === "*" ||
    (selection.filters.pool
      ? usage.includes(selection.filters.pool)
      : grant.pools !== "*" &&
        grant.pools.length > 0 &&
        grant.pools.every((id) => usage.includes(id)));
  if (
    !canSeeCost &&
    metrics.some((metric) => analyticsMetrics[metric].type === "cost")
  ) {
    const visible = selection.filters.pool
      ? []
      : grant.pools === "*"
        ? usage
        : grant.pools.filter((id) => usage.includes(id));
    if (visible.length) {
      costSelection = { ...selection, pools: visible };
    } else {
      metrics = metrics.filter(
        (metric) => analyticsMetrics[metric].type !== "cost",
      );
      if (!metrics.length) return reply({ error: "not-found" }, 404);
    }
  }
  const selectionFor = (metric: AnalyticsMetric) =>
    analyticsMetrics[metric].type === "cost" ? costSelection : selection;
  let request: MetricsRangeRequest;
  const preset = params.get("range") ?? (params.has("from") ? "custom" : "24h");
  if (presets.has(preset))
    request = {
      preset: preset as Exclude<
        MetricsRangeRequest,
        { from: number } | { timeZone: string }
      >["preset"],
      now,
    };
  else if (preset === "custom" && params.has("from") && params.has("to")) {
    const from = Number(params.get("from"));
    const to = Number(params.get("to"));
    if (from < 0 || to - from > maxRange)
      return reply({ error: "invalid-range" }, 400);
    request = { from, to, now };
  } else return reply({ error: "invalid-range" }, 400);
  let interval;
  try {
    interval = selectMetricsRange(request);
    if (preset === "5m" && live) {
      const to = bucketStart(now, liveAnalyticsBucket);
      interval = { ...interval, from: to - 5 * minute, to };
    }
  } catch {
    return reply({ error: "invalid-range" }, 400);
  }
  const compare = params.get("compare") === "1";
  if (params.get("poolOverview") === "1") {
    if (
      !selection.filters.pool ||
      Object.keys(selection.filters).length !== 1 ||
      group !== "fleet" ||
      compare ||
      !["1h", "24h", "7d", "30d"].includes(preset)
    )
      return reply({ error: "invalid-pool-overview" }, 400);
    return poolOverview(store, selection, interval, now);
  }
  if (params.get("summary") === "1")
    return reply(
      await summary(store, selection, interval, now, canSeeCost, compare, live),
    );
  if (params.get("poolHealth") === "1") {
    const bins = { "1h": 12, "24h": 24, "7d": 28, "30d": 30 } as const;
    if (
      !Object.hasOwn(bins, preset) ||
      group !== "fleet" ||
      compare ||
      Object.keys(selection.filters).some((key) => key !== "pool")
    )
      return reply({ error: "invalid-pool-health" }, 400);
    return reply(
      await readPoolHealth(
        store,
        selection,
        interval,
        bins[preset as keyof typeof bins],
      ),
    );
  }
  if (params.get("containers") === "1")
    return reply(
      await readAnalyticsContainerTimes(
        store,
        selection,
        interval.from,
        interval.to,
      ),
    );

  const starting = compare
    ? Math.max(0, 2 * interval.from - interval.to)
    : interval.from;
  const optionsOnly = params.get("options") === "1";
  if (optionsOnly) {
    return reply(
      await readAnalyticsChoices(
        store,
        { ...selection, filters: {} },
        starting,
        interval.to,
      ),
    );
  }

  // Reuse the label lookup as the pool roster, including runners retired during this period.
  // Comparisons and narrower filters have different rosters. Keep selector options fleet-wide.
  const poolRoster =
    group === "runner" &&
    selection.filters.pool !== undefined &&
    Object.keys(selection.filters).length === 1 &&
    !compare;
  const choiceDimensions: readonly AnalyticsFilter[] =
    selection.group === "fleet" ? [] : [selection.group];
  const choiceScope = poolRoster ? selection : { ...selection, filters: {} };

  const liveTo = bucketStart(now, liveAnalyticsBucket);
  const liveFrom = liveTo - 5 * minute;
  // Live observations contain only status data. Pricing always uses the stored cost scope.
  const liveMetrics =
    preset === "5m" && live
      ? metrics.filter((metric) => analyticsMetrics[metric].type !== "cost")
      : [];
  const liveCurrentAll = liveMetrics.length
    ? live!.readMany(selection, liveFrom, liveTo, liveMetrics)
    : null;
  const livePriorAll =
    liveCurrentAll && compare
      ? live!.readMany(selection, liveFrom - 5 * minute, liveFrom, liveMetrics)
      : null;
  const shorter = preset === "5m" || preset === "30m";

  interface PlannedMetric {
    metric: AnalyticsMetric;
    definition: (typeof analyticsMetrics)[AnalyticsMetric];
    range: AnalyticsRange;
    prior: AnalyticsRange;
    mode: "native" | "elapsed";
    useLive: boolean;
    liveCurrent: AnalyticsValue[] | null;
    livePrior: AnalyticsValue[] | null;
    currentKey: string | null;
    priorKey: string | null;
  }

  const storedRequests: AnalyticsMetricRequest[] = [];
  const planned: PlannedMetric[] = metrics.map((metric) => {
    const definition = analyticsMetrics[metric];
    const width = Math.max(
      interval.bucketMilliseconds,
      definition.type === "cost"
        ? shorter
          ? fiveMinutes
          : hour
        : definition.type === "utilization" ||
            (!shorter && definition.type === "jobs")
          ? fiveMinutes
          : minute,
    );
    let range: AnalyticsRange = {
      ...interval,
      bucketMilliseconds: width,
      now,
      native: false,
    };
    let prior = {
      ...range,
      from: Math.max(0, 2 * range.from - range.to),
      to: range.from,
    };
    if (compare && definition.type === "resources") {
      try {
        const retained = selectMetricsRange({
          from: prior.from,
          to: prior.to,
          now,
        });
        if (retained.bucketMilliseconds > prior.bucketMilliseconds) {
          range = { ...range, bucketMilliseconds: retained.bucketMilliseconds };
          prior = {
            ...prior,
            bucketMilliseconds: retained.bucketMilliseconds,
            readTier: retained.readTier,
          };
        }
      } catch {
        // A prior period can extend beyond retention. Its series stays a gap.
      }
    }
    const both = compare ? [range, prior] : [range];
    if (alignment(both, metric) === "native") {
      const canPair = (w: number, days: number) =>
        both.every(
          (period) =>
            period.from >= now - days * day &&
            period.from % w === 0 &&
            period.bucketMilliseconds % w === 0,
        );
      if (
        definition.type === "cost" &&
        metric !== "providerCost" &&
        canPair(fiveMinutes, 35)
      ) {
        range.fineCost = prior.fineCost = true;
      }
      if (definition.type === "resources") {
        if (canPair(minute, 2)) range.readTier = prior.readTier = "minute";
        else if (canPair(fiveMinutes, 35))
          range.readTier = prior.readTier = "five-minute";
      }
    }
    const mode = alignment(both, metric);
    range.native = prior.native = mode === "native";

    const liveCurrent = liveCurrentAll?.[metric] ?? null;
    const livePrior =
      liveCurrent && compare ? (livePriorAll?.[metric] ?? null) : null;
    const useLive = liveCurrent !== null && (!compare || livePrior !== null);
    if (useLive) {
      range = {
        ...range,
        from: liveFrom,
        to: liveTo,
        bucketMilliseconds: liveAnalyticsBucket,
        native: false,
      };
      prior = { ...range, from: liveFrom - 5 * minute, to: liveFrom };
    }
    let currentKey: string | null = null;
    let priorKey: string | null = null;
    if (!useLive) {
      currentKey = `cur:${metric}`;
      storedRequests.push({ key: currentKey, metric, range });
      if (compare) {
        priorKey = `pri:${metric}`;
        storedRequests.push({ key: priorKey, metric, range: prior });
      }
    }
    return {
      metric,
      definition,
      range,
      prior,
      mode,
      useLive,
      liveCurrent,
      livePrior,
      currentKey,
      priorKey,
    };
  });

  // Coalesce choices, events, and all stored metrics into one store batch.
  const batchStatements: BatchStatement[] = [];
  const choiceBuilt = choiceDimensions.length
    ? buildAnalyticsChoicesQueries(
        choiceScope,
        starting,
        interval.to,
        choiceDimensions,
      )
    : null;
  const choiceStart = choiceBuilt ? batchStatements.length : -1;
  if (choiceBuilt) batchStatements.push(...choiceBuilt.statements);

  const eventsIdx =
    batchStatements.push(
      buildAnalyticsEventsQuery(
        selection,
        interval.from,
        preset === "5m" ? now : interval.to,
      ),
    ) - 1;

  const metricPlans = [];
  for (const [scope, requests] of Map.groupBy(storedRequests, ({ metric }) =>
    selectionFor(metric),
  )) {
    const plan = planCoalescedAnalyticsQueries(scope, requests);
    metricPlans.push({ plan, start: batchStatements.length });
    batchStatements.push(...plan.statements);
  }

  const batchResults = await store.runBatch(batchStatements);
  const choices = choiceBuilt
    ? parseAnalyticsChoicesRows(
        choiceBuilt.dimensions,
        batchResults.slice(
          choiceStart,
          choiceStart + choiceBuilt.statements.length,
        ),
      )
    : { pool: [], runner: [], size: [], region: [], release: [] };
  const events = parseAnalyticsEventRows(batchResults[eventsIdx]!);
  // The built-in Bunny default rate card is active from install whenever no custom card overrides it.
  const rateCardMissing = false;
  const extracted = new Map<string, AnalyticsValue[] | Error>();
  const retryRequests: AnalyticsMetricRequest[] = [];
  for (const { plan, start } of metricPlans) {
    const result = plan.extract(
      batchResults.slice(start, start + plan.statements.length),
    );
    for (const [key, values] of result.values) extracted.set(key, values);
    retryRequests.push(...result.retryRequests);
  }
  if (retryRequests.length) {
    const retryPairs = retryRequests.flatMap((req) => {
      const stmt = buildAnalyticsValueQuery(
        selectionFor(req.metric),
        req.range,
        req.metric,
      );
      return stmt ? [{ req, stmt }] : [];
    });
    const retryResults = retryPairs.length
      ? await store.runBatch(retryPairs.map(({ stmt }) => stmt))
      : [];
    retryPairs.forEach(({ req }, index) => {
      try {
        extracted.set(req.key, parseAnalyticsValueRows(retryResults[index]!));
      } catch (error) {
        if (error instanceof TooManyAnalyticsSeries)
          extracted.set(req.key, error);
        else throw error;
      }
    });
  }

  const labels = new Map(
    (selection.group === "fleet"
      ? [{ id: "*", label: "Visible fleet" }]
      : choices[selection.group]
    ).map(({ id, label }) => [id, label]),
  );
  const eventPage = events.slice(0, analyticsEventLimit);
  const moreEvents = events.length > analyticsEventLimit;
  const reports: AnalyticsDashboardResponse["reports"] = {};
  const seriesLimited: AnalyticsMetric[] = [];

  for (const plan of planned) {
    const {
      metric,
      definition,
      range,
      prior,
      mode,
      useLive,
      liveCurrent,
      livePrior,
      currentKey,
      priorKey,
    } = plan;
    try {
      let current: AnalyticsValue[];
      let previous: AnalyticsValue[] | null;
      if (useLive) {
        current = liveCurrent!;
        previous = livePrior;
      } else {
        const curRaw = currentKey ? (extracted.get(currentKey) ?? []) : [];
        if (curRaw instanceof Error) throw curRaw;
        current = curRaw;
        if (!compare) {
          previous = null;
        } else {
          const priRaw = priorKey ? (extracted.get(priorKey) ?? []) : [];
          if (priRaw instanceof Error) throw priRaw;
          previous = priRaw;
        }
      }
      const ids = new Set(
        [...current, ...(previous ?? [])].map(({ id }) => id),
      );
      if (ids.size > analyticsSeriesLimit) {
        throw new TooManyAnalyticsSeries();
      }
      // A clipped comparison at the Unix epoch cannot be overlaid as an equal-duration range.
      const effectiveAlignment = useLive
        ? "elapsed"
        : compare && range.to - range.from !== prior.to - prior.from
          ? "native"
          : mode;
      const cumulative = metric === "cumulativeCost";
      reports[metric] = {
        from: range.from,
        to: range.to,
        width: range.bucketMilliseconds,
        alignment: effectiveAlignment,
        source: useLive ? "live" : "stored",
        current: mapSeries(current, range, labels, cumulative),
        ...(poolRoster &&
        definition.type === "resources" &&
        choices.runner.some(({ id }) => !ids.has(id))
          ? { missingRunners: true }
          : {}),
        previous:
          previous === null
            ? null
            : {
                from: prior.from,
                to: prior.to,
                series: mapSeries(previous, prior, labels, cumulative),
              },
        events: many
          ? []
          : eventPage.filter(({ at }) => at >= range.from && at < range.to),
        moreEvents,
        rateCardMissing:
          definition.type === "cost" &&
          metric !== "providerCost" &&
          rateCardMissing,
      };
    } catch (error) {
      if (error instanceof TooManyAnalyticsSeries) seriesLimited.push(metric);
      else throw error;
    }
  }
  if (many)
    return reply({
      reports,
      seriesLimited,
      events: eventPage,
      moreEvents,
    } satisfies AnalyticsDashboardResponse);
  return reports[metrics[0]!]
    ? reply(reports[metrics[0]!])
    : reply({ error: "too-many-series" }, 422);
}

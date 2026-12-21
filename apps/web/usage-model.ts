/** Usage figures for display. Amounts arrive as integer USD microdollars. */
import {
  bunnyDefaultRateCard,
  bunnyRegionalEgress,
  bunnyRegionalEgressForCode,
  type BuiltinRateCard,
} from "../../packages/control/budget/bunny-rates.ts";
import type { VolumeEstimate } from "../../packages/control/store/usage.ts";
import { csvCell } from "./analytics-model.ts";
import {
  formatDisplaySizeLabel,
  formatMicrodollars,
  formatMicrodollarsPrecise,
  csvDollars,
  csvQuantity,
} from "./format.ts";

export { csvCell };

/** Convert Bunny's 64 MB block-hour price (microdollars) to a per-GB-hour display price (microdollars). */
export function ramBlockToGbHour(ramBlockHour: number): number {
  if (ramBlockHour === 313) return 5_000;
  return ramBlockHour * 16;
}

/** Convert a per-GB-hour price (microdollars) to Bunny's 64 MB block-hour price (rounded up). */
export function gbHourToRamBlock(gbHourMicrodollars: number): number {
  return Math.ceil(gbHourMicrodollars / 16);
}

export type PricingSource = "default" | "custom" | "mixed" | "none";

export interface DefaultRateCardView {
  id: "bunny-default";
  name: string;
  effectiveFrom: number;
  cpuCoreHour: number;
  ramBlockHour: number;
  egressGb: number;
  regionalEgress?: BuiltinRateCard["regionalEgress"];
  unknownRegionEgressGb?: number;
  source: string;
  updatedAt: string;
}

export interface RateCardHistoryView {
  id: number;
  effectiveFrom: number;
  cpuCoreHour: number;
  ramBlockHour: number;
  egressGb: number;
  changedAt: number;
  status: "replaced" | "retired";
  retiredAt: number;
}

/** Fallback metadata referencing the shared built-in Bunny default rate card. */
export const bunnyDefaultRateCardFallback: DefaultRateCardView =
  bunnyDefaultRateCard;

/** Operator-facing label describing which prices were used for a usage period. */
export function describePricingSource(
  source: PricingSource | undefined,
  hasActiveCustomCard: boolean,
): string {
  switch (source) {
    case "custom":
      return "Priced with custom prices";
    case "mixed":
      return "Priced with Bunny standard & custom prices";
    case "default":
      return "Priced with Bunny standard prices";
    case "none":
      return "No price set";
    default:
      return hasActiveCustomCard
        ? "Priced with custom prices"
        : "Priced with Bunny standard prices";
  }
}

/** Usage returns installation rates in ascending effective order, including future changes. */
export function activeRateCard<T extends { effectiveFrom: number }>(
  cards: readonly T[],
  now: number,
) {
  return cards.findLast((card) => card.effectiveFrom <= now);
}

/** Published Bunny regional egress tiers (shared with built-in default pricing). */
export const regionalEgress = bunnyRegionalEgress;

/** Microdollars from a dollar amount typed into a form, or null when it isn't one. */
export function parseDollars(text: string): number | null {
  const match = /^\s*\$?(\d{1,9})(?:\.(\d{1,6}))?\s*$/.exec(text);
  if (!match) return null;
  return Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0"));
}

/** The share of expected pod-minutes that was measured, as a whole percent, or null when nothing ran. */
export function coveragePercent(totals: {
  expectedPodMinutes: number;
  completePodMinutes: number;
}): number | null {
  if (totals.expectedPodMinutes === 0) return null;
  return Math.floor(
    (totals.completePodMinutes / totals.expectedPodMinutes) * 100,
  );
}

export function describeForecast(estimate: {
  forecast: { monthEndMicrodollars: number; lookbackDays: number } | null;
  forecastUnavailable:
    "too-early" | "insufficient-coverage" | "unpriced" | null;
}): string {
  if (estimate.forecast) {
    const { monthEndMicrodollars, lookbackDays } = estimate.forecast;
    return `${formatMicrodollars(monthEndMicrodollars)} by month end, if the last ${lookbackDays} complete day${lookbackDays === 1 ? "" : "s"} continue`;
  }
  switch (estimate.forecastUnavailable) {
    case "too-early":
      return "No forecast until a full day of this month is measured";
    case "unpriced":
      return "No forecast: some recent usage has no price set";
    default:
      return "No forecast: recent days have too many measurement gaps";
  }
}

/** The current and previous twelve UTC months as `YYYY-MM`, newest first. */
export function recentMonths(now: number): string[] {
  const date = new Date(now);
  return Array.from({ length: 13 }, (_, back) => {
    const month = new Date(
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - back, 1),
    );
    return `${month.getUTCFullYear()}-${String(month.getUTCMonth() + 1).padStart(2, "0")}`;
  });
}

export interface BudgetView {
  scope: { kind: "fleet" } | { kind: "pool"; poolId: string };
  policy: {
    revision: number;
    mode: "warn" | "block" | "shutdown";
    limitMicrodollars: number | null;
    reserveMicrodollars: number;
    warningMicrodollars: number | null;
    runnerAllowanceMicrodollars: number;
  };
  hold: {
    mode: "block" | "shutdown";
    latchedAtMs: number;
    periodStartMs?: number;
    reason: "zero-limit" | "exhausted";
    spendMicrodollars: number | null;
  } | null;
  /** The fleet's per-runner allowance, which every create reserves. */
  effectiveAllowanceMicrodollars: number;
  holdGeneration: number;
  usage: {
    spendMicrodollars: number;
    coveredThroughMs: number;
    complete: boolean;
    source: string;
  } | null;
  usageStatus:
    | "fresh"
    | "stale"
    | "missing"
    | "incomplete"
    | "wrong-period"
    | "unverified";
  warning: boolean;
  headroomMicrodollars: number | null;
  exhausted: boolean;
}

const usageStatusText: Record<BudgetView["usageStatus"], string> = {
  fresh: "usage is current",
  stale: "usage is out of date",
  missing: "no usage measured yet",
  incomplete: "usage has gaps",
  "wrong-period": "usage is from another month",
  unverified: "the estimate hasn't been checked against Bunny's bill yet",
};

/** One line on where a budget stands and what it is doing to its runners. */
export function describeBudgetStanding(
  budget: BudgetView,
  currentPeriodStartMs?: number,
): string {
  const spent = budget.usage
    ? formatMicrodollars(budget.usage.spendMicrodollars)
    : "not yet measured";
  const limit =
    budget.policy.limitMicrodollars === null
      ? "no limit"
      : formatMicrodollars(budget.policy.limitMicrodollars);
  // A spending stop stays in force whatever the settings now say, until an Admin lifts it.
  if (budget.hold) {
    const latchedAt = new Date(budget.hold.latchedAtMs)
      .toISOString()
      .slice(0, 16)
      .replace("T", " ");
    const priorMonth =
      currentPeriodStartMs !== undefined &&
      budget.hold.periodStartMs !== undefined &&
      budget.hold.periodStartMs < currentPeriodStartMs;
    if (priorMonth) {
      const holdMonth = new Date(budget.hold.periodStartMs!)
        .toISOString()
        .slice(0, 7);
      return budget.hold.mode === "shutdown"
        ? `Spending stopped in a previous UTC month (${holdMonth}, ${latchedAt} UTC): runners shutting down until reviewed and lifted. Spent ${spent} of ${limit}.`
        : `Spending stopped in a previous UTC month (${holdMonth}, ${latchedAt} UTC): no new runners until reviewed and lifted. Spent ${spent} of ${limit}.`;
    }
    return budget.hold.mode === "shutdown"
      ? `Spending stopped since ${latchedAt} UTC: runners shutting down. Spent ${spent} of ${limit}.`
      : `Spending stopped since ${latchedAt} UTC: no new runners; running ones keep working. Spent ${spent} of ${limit}.`;
  }
  if (budget.policy.limitMicrodollars === null) return "No limit set.";
  if (budget.exhausted)
    return `Spent ${spent} of ${limit}: budget used up; the next check applies ${budget.policy.mode === "warn" ? "a warning" : "a spending stop"}.`;
  const enforcing = budget.policy.mode !== "warn";
  if (enforcing && budget.usageStatus !== "fresh")
    return `Spent ${spent} of ${limit}. New runners wait: ${usageStatusText[budget.usageStatus]}.`;
  const headroom =
    budget.headroomMicrodollars === null
      ? ""
      : ` · ${formatMicrodollars(budget.headroomMicrodollars)} left for new runners`;
  // Without an allowance nothing is set aside, so several runners can start before usage measures them.
  const unreserved =
    enforcing && budget.effectiveAllowanceMicrodollars === 0
      ? " Nothing is set aside per new runner, so runners started before the next check aren't counted yet."
      : "";
  return `Spent ${spent} of ${limit}${budget.warning ? " · past warning level" : ""}${headroom}.${unreserved}`;
}

const dayMs = 86_400_000;
const lookbackDays = 7;
export const spendAnomalyMultiplier = 2;
export const spendAnomalyFloorMicrodollars = 500_000;

export interface DailySpendPoint {
  dayStart: number;
  cost: { total: number };
  pricedMinutes?: { any: number };
  unpricedPodMinutes?: number;
}

export interface BudgetRunway {
  dailyBurnRateMicrodollars: number | null;
  projectedMonthEndMicrodollars: number | null;
  projectedOverrunMicrodollars: number;
  daysRemainingInPeriod: number;
  daysUntilExhaustion: number | null;
  status: "on-track" | "projected-overrun" | "exceeded" | "insufficient-data";
}

export interface SpendAnomaly {
  dayStart: number;
  spendMicrodollars: number;
  baselineAverageMicrodollars: number;
  baselineDays: number;
  deltaMicrodollars: number;
  multiplier: number;
}

/** Runner-reported 7-day job telemetry summary per pool (advisory only). */
export interface PoolJobInsightsView {
  poolId: string;
  jobCount: number;
  maxPeakMemoryBytes: number | null;
  p95PeakMemoryBytes: number | null;
  avgCpuCores: number | null;
  maxCpuCores: number | null;
  oomKills: number;
  throttledSeconds: number;
  throttledJobs: number;
  avgCheckoutSeconds: number | null;
  avgArtifactSeconds: number | null;
  maxDiskGrowthBytes: number | null;
}

function isUnpricedOnly(entry: DailySpendPoint): boolean {
  return (
    (entry.unpricedPodMinutes ?? 0) > 0 && (entry.pricedMinutes?.any ?? 1) === 0
  );
}

function completeUtcDays(
  days: readonly DailySpendPoint[],
  throughMs?: number,
): DailySpendPoint[] {
  const cutoff =
    throughMs === undefined ? Infinity : Math.floor(throughMs / dayMs) * dayMs;
  return days
    .filter((entry) => entry.dayStart < cutoff && !isUnpricedOnly(entry))
    .sort((a, b) => a.dayStart - b.dayStart);
}

/** Daily burn rate in integer microdollars from forecast or trailing complete UTC days. */
export function dailyBurnRate(estimate: {
  forecast?: { dailyAverageMicrodollars?: number } | null;
  days?: readonly DailySpendPoint[];
  through: number;
}): number | null {
  const forecastDaily = estimate.forecast?.dailyAverageMicrodollars;
  if (
    typeof forecastDaily === "number" &&
    Number.isFinite(forecastDaily) &&
    forecastDaily >= 0
  ) {
    return Math.round(forecastDaily);
  }
  const complete = completeUtcDays(estimate.days ?? [], estimate.through);
  if (!complete.length) return null;
  const trailing = complete.slice(-lookbackDays);
  return Math.round(
    trailing.reduce((sum, entry) => sum + entry.cost.total, 0) /
      trailing.length,
  );
}

/** The least measured share, in percent, that still supports a measured-pace projection. */
export const minimumProjectionCoverage = 75;

export type MonthProjection =
  | { kind: "forecast"; microdollars: number; lookbackDays: number }
  | { kind: "measured-pace"; microdollars: number; coverage: number }
  | {
      kind: "unavailable";
      reason: "too-early" | "unpriced" | "insufficient-coverage" | "no-day";
      coverage: number | null;
    };

/**
 * Month-end spend: the manager's forecast, or, when measurement gaps rule
 * that out but at least `minimumProjectionCoverage` percent is measured,
 * spend so far plus the recent daily average for the rest of the month (the
 * same pace the budget runway uses), with the measured share.
 */
export function projectMonth(data: {
  period: { end: number };
  estimate: {
    through: number;
    totals: {
      cost: { total: number };
      expectedPodMinutes: number;
      completePodMinutes: number;
    };
    days?: readonly DailySpendPoint[];
    forecast: {
      monthEndMicrodollars: number;
      lookbackDays: number;
      dailyAverageMicrodollars?: number;
    } | null;
    forecastUnavailable:
      "too-early" | "insufficient-coverage" | "unpriced" | null;
  };
}): MonthProjection {
  const { estimate } = data;
  if (estimate.forecast)
    return {
      kind: "forecast",
      microdollars: estimate.forecast.monthEndMicrodollars,
      lookbackDays: estimate.forecast.lookbackDays,
    };
  const coverage = coveragePercent(estimate.totals);
  if (
    estimate.forecastUnavailable === "too-early" ||
    estimate.forecastUnavailable === "unpriced"
  )
    return {
      kind: "unavailable",
      reason: estimate.forecastUnavailable,
      coverage,
    };
  // Unmeasured minutes aren't priced, so a pace from a gappy month runs low.
  if (coverage === null || coverage < minimumProjectionCoverage)
    return { kind: "unavailable", reason: "insufficient-coverage", coverage };
  const burn = dailyBurnRate(estimate);
  if (burn === null) return { kind: "unavailable", reason: "no-day", coverage };
  return {
    kind: "measured-pace",
    microdollars: Math.round(
      estimate.totals.cost.total +
        (burn * Math.max(0, data.period.end - estimate.through)) / dayMs,
    ),
    coverage,
  };
}

/** Project budget runway and month-end overrun against a monthly budget limit. */
export function computeBudgetRunway(input: {
  limitMicrodollars: number | null;
  spendMicrodollars: number;
  dailyAverageMicrodollars: number | null;
  projectedMonthEndMicrodollars?: number | null;
  nowMs: number;
  periodEndMs: number;
}): BudgetRunway {
  const daysRemainingInPeriod = Math.max(
    0,
    (input.periodEndMs - input.nowMs) / dayMs,
  );
  const burnRate =
    input.dailyAverageMicrodollars !== null &&
    Number.isFinite(input.dailyAverageMicrodollars) &&
    input.dailyAverageMicrodollars >= 0
      ? Math.round(input.dailyAverageMicrodollars)
      : null;
  const projectedMonthEnd =
    input.projectedMonthEndMicrodollars !== undefined &&
    input.projectedMonthEndMicrodollars !== null
      ? Math.round(input.projectedMonthEndMicrodollars)
      : burnRate !== null
        ? Math.round(input.spendMicrodollars + burnRate * daysRemainingInPeriod)
        : null;

  if (input.limitMicrodollars === null) {
    return {
      dailyBurnRateMicrodollars: burnRate,
      projectedMonthEndMicrodollars: projectedMonthEnd,
      projectedOverrunMicrodollars: 0,
      daysRemainingInPeriod,
      daysUntilExhaustion: null,
      status: "insufficient-data",
    };
  }

  if (input.spendMicrodollars >= input.limitMicrodollars) {
    const projected = projectedMonthEnd ?? input.spendMicrodollars;
    return {
      dailyBurnRateMicrodollars: burnRate,
      projectedMonthEndMicrodollars: projected,
      projectedOverrunMicrodollars: Math.max(
        0,
        projected - input.limitMicrodollars,
      ),
      daysRemainingInPeriod,
      daysUntilExhaustion: 0,
      status: "exceeded",
    };
  }

  if (burnRate === null || projectedMonthEnd === null) {
    return {
      dailyBurnRateMicrodollars: burnRate,
      projectedMonthEndMicrodollars: projectedMonthEnd,
      projectedOverrunMicrodollars: 0,
      daysRemainingInPeriod,
      daysUntilExhaustion: null,
      status: "insufficient-data",
    };
  }

  const remainingBudget = input.limitMicrodollars - input.spendMicrodollars;
  const daysUntilExhaustion = burnRate > 0 ? remainingBudget / burnRate : null;
  const projectedOverrunMicrodollars = Math.max(
    0,
    projectedMonthEnd - input.limitMicrodollars,
  );
  return {
    dailyBurnRateMicrodollars: burnRate,
    projectedMonthEndMicrodollars: projectedMonthEnd,
    projectedOverrunMicrodollars,
    daysRemainingInPeriod,
    daysUntilExhaustion,
    status: projectedOverrunMicrodollars > 0 ? "projected-overrun" : "on-track",
  };
}

/** Y-axis ticks in microdollars, from zero to a round top at or above the peak, in two to four steps. */
export function spendAxisTicks(peakMicrodollars: number): number[] {
  const peak = Math.max(peakMicrodollars, 10_000);
  const raw = peak / 4;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const factor = [1, 2, 2.5, 5].find((f) => f * magnitude >= raw) ?? 10;
  const step = factor * magnitude;
  const steps = Math.ceil(peak / step);
  return Array.from({ length: steps + 1 }, (_, index) =>
    Math.round(index * step),
  );
}

/** A spend axis tick. Sub-dollar scales keep the extra digits that tell ticks apart. */
export function formatSpendAxisTick(
  microdollars: number,
  topMicrodollars: number,
): string {
  return topMicrodollars < 1_000_000
    ? formatMicrodollarsPrecise(microdollars)
    : formatMicrodollars(microdollars);
}

/** Detect a spend spike on the newest complete UTC day vs the trailing 7-day baseline. */
export function detectSpendAnomaly(
  days: readonly DailySpendPoint[],
  throughMs?: number,
): SpendAnomaly | null {
  const complete = completeUtcDays(days, throughMs);
  if (complete.length < 2) return null;
  const latest = complete[complete.length - 1]!;
  const windowStart = latest.dayStart - lookbackDays * dayMs;
  const baseline = complete
    .slice(0, -1)
    .filter((entry) => entry.dayStart >= windowStart);
  if (!baseline.length) return null;
  const baselineAvg =
    baseline.reduce((sum, entry) => sum + entry.cost.total, 0) /
    baseline.length;
  if (baselineAvg <= 0) return null;
  const delta = latest.cost.total - baselineAvg;
  if (
    latest.cost.total < spendAnomalyMultiplier * baselineAvg ||
    delta < spendAnomalyFloorMicrodollars
  ) {
    return null;
  }
  return {
    dayStart: latest.dayStart,
    spendMicrodollars: latest.cost.total,
    baselineAverageMicrodollars: Math.round(baselineAvg),
    baselineDays: baseline.length,
    deltaMicrodollars: Math.round(delta),
    multiplier: latest.cost.total / baselineAvg,
  };
}

/** Map a Bunny region code to its published Bunny regional egress tier, or null if unknown. */
export const regionalEgressForCode = bunnyRegionalEgressForCode;

export interface UsageExportTotals {
  runnerHours: number;
  jobs?: number;
  coreHours: number;
  ramGbHours: number;
  egressGb: number;
  cost: { cpu: number; ram: number; egress: number; total: number };
}

export interface UsageExportSizeEntry extends UsageExportTotals {
  size: string;
}

export interface UsageExportPoolEntry extends UsageExportTotals {
  poolId: string;
  sizes?: UsageExportSizeEntry[];
}

export interface UsageExportSizeGroup extends UsageExportTotals {
  size: string;
  pools?: Array<{ poolId: string } & UsageExportTotals>;
}

export interface UsageExportInput {
  volumeEstimate?: VolumeEstimate;
  period: { start: number; end: number; current: boolean };
  estimate: {
    through: number;
    totals: UsageExportTotals;
    pools: UsageExportPoolEntry[];
    sizes?: UsageExportSizeGroup[];
    regions?: Array<{ region: string } & UsageExportTotals>;
    days?: Array<{ dayStart: number } & UsageExportTotals>;
    forecast: {
      monthEndMicrodollars: number;
      lookbackDays: number;
      dailyAverageMicrodollars?: number;
    } | null;
  };
  jobInsights?: {
    source: "runner-reported";
    windowDays: number;
    from: number;
    to: number;
    pools: PoolJobInsightsView[];
  };
}

/** Build a CSV export covering monthly pool totals, per-size breakdown, regional breakdown, and daily spend series. */
export function buildUsageCsv(data: UsageExportInput): string {
  const header = [
    "Section",
    "Scope",
    "Size",
    "Runner hours",
    "Jobs",
    "CPU hours",
    "Memory GB-hours",
    "Data sent out (GB)",
    "CPU (USD)",
    "Memory (USD)",
    "Data sent out (USD)",
    "Total (USD)",
    "Volume GB-hours",
    "Volume estimate outside total (USD)",
    "Apps missing volume data",
  ];
  const row = (
    section: string,
    scope: string,
    size: string,
    t: UsageExportTotals,
    volumes?: VolumeEstimate,
  ) =>
    [
      section,
      scope,
      size ? formatDisplaySizeLabel(size) : "",
      csvQuantity(t.runnerHours),
      String(t.jobs ?? 0),
      csvQuantity(t.coreHours),
      csvQuantity(t.ramGbHours),
      csvQuantity(t.egressGb),
      csvDollars(t.cost.cpu),
      csvDollars(t.cost.ram),
      csvDollars(t.cost.egress),
      csvDollars(t.cost.total),
      volumes?.gbHours == null ? null : csvQuantity(volumes.gbHours),
      csvDollars(volumes?.costMicrodollars ?? null),
      volumes?.unknownApps,
    ]
      .map(csvCell)
      .join(",");

  const lines = [header.join(",")];
  lines.push(
    row("total", "all", "", data.estimate.totals, data.volumeEstimate),
  );
  for (const pool of data.estimate.pools) {
    lines.push(row("pool", pool.poolId, "", pool));
    for (const sizeEntry of pool.sizes ?? []) {
      lines.push(row("pool-size", pool.poolId, sizeEntry.size, sizeEntry));
    }
  }
  for (const sizeEntry of data.estimate.sizes ?? []) {
    lines.push(
      row(
        "size",
        formatDisplaySizeLabel(sizeEntry.size),
        sizeEntry.size,
        sizeEntry,
      ),
    );
  }
  for (const region of data.estimate.regions ?? [])
    lines.push(row("region", region.region, "", region));
  for (const entry of data.estimate.days ?? []) {
    lines.push(
      row(
        "day",
        new Date(entry.dayStart).toISOString().slice(0, 10),
        "",
        entry,
      ),
    );
  }
  return lines.join("\n") + "\n";
}

/** Build a structured JSON export of the monthly usage report. */
export function buildUsageJson(data: UsageExportInput): string {
  const burnRate = dailyBurnRate(data.estimate);
  const anomaly = detectSpendAnomaly(
    data.estimate.days ?? [],
    data.estimate.through,
  );
  return (
    JSON.stringify(
      {
        period: {
          start: new Date(data.period.start).toISOString(),
          end: new Date(data.period.end).toISOString(),
          current: data.period.current,
        },
        through: new Date(data.estimate.through).toISOString(),
        totals: data.estimate.totals,
        volumeEstimate: data.volumeEstimate,
        dailyBurnRateMicrodollars: burnRate,
        forecast: data.estimate.forecast,
        anomaly,
        pools: data.estimate.pools,
        sizes: data.estimate.sizes ?? [],
        regions: data.estimate.regions ?? [],
        days: (data.estimate.days ?? []).map((entry) => ({
          date: new Date(entry.dayStart).toISOString().slice(0, 10),
          ...entry,
        })),
        ...(data.jobInsights ? { jobInsights: data.jobInsights } : {}),
      },
      null,
      2,
    ) + "\n"
  );
}

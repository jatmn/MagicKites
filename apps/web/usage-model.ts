/** Usage figures for display. Amounts arrive as integer USD microdollars. */
import { csvCell } from "./analytics-model.ts";

export { csvCell };

export type PricingSource = "default" | "custom" | "mixed" | "none";

export interface DefaultRateCardView {
  id: "bunny-default";
  name: string;
  effectiveFrom: number;
  cpuCoreHour: number;
  ramBlockHour: number;
  egressGb: number;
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

/** Fallback metadata matching the server's built-in Bunny default rate card. */
export const bunnyDefaultRateCardFallback: DefaultRateCardView = {
  id: "bunny-default",
  name: "Bunny default",
  effectiveFrom: 0,
  cpuCoreHour: 20_000,
  ramBlockHour: 313,
  egressGb: 10_000,
  source: "https://bunny.net/docs/magic-containers/pricing",
  updatedAt: "2026-04-01",
};

/** Operator-facing label describing which rate card priced a usage period. */
export function describePricingSource(source: PricingSource | undefined, hasActiveCustomCard: boolean): string {
  switch (source) {
    case "custom": return "Priced with custom rate card";
    case "mixed": return "Priced with Bunny default & custom rate card";
    case "default": return "Priced with Bunny default rates";
    case "none": return "Not priced";
    default: return hasActiveCustomCard ? "Priced with custom rate card" : "Priced with Bunny default rates";
  }
}

/** Usage returns installation rates in ascending effective order, including future changes. */
export function activeRateCard<T extends { effectiveFrom: number }>(cards: readonly T[], now: number) {
  return cards.findLast(card => card.effectiveFrom <= now);
}

/** Public comparison only. Saved rates apply installation-wide and have no regional breakdown. */
export const regionalEgress = {
  source: "https://bunny.net/docs/magic-containers/pricing",
  checked: "2026-12-14",
  microdollarsPerGb: {
    "Europe and North America": 10_000,
    "Asia and Oceania": 30_000,
    "South America": 45_000,
    "Middle East and Africa": 60_000,
  },
} as const;

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const smallUsd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6 });

/** Dollars from microdollars, with sub-cent precision only for amounts under a dollar (such as rates). */
export function formatMicrodollars(amount: number): string {
  return (Math.abs(amount) < 1_000_000 ? smallUsd : usd).format(amount / 1_000_000);
}

/** Microdollars from a dollar amount typed into a form, or null when it isn't one. */
export function parseDollars(text: string): number | null {
  const match = /^\s*\$?(\d{1,9})(?:\.(\d{1,6}))?\s*$/.exec(text);
  if (!match) return null;
  return Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0"));
}

/** The share of expected pod-minutes that was measured, as a whole percent, or null when nothing ran. */
export function coveragePercent(totals: { expectedPodMinutes: number; completePodMinutes: number }): number | null {
  if (totals.expectedPodMinutes === 0) return null;
  return Math.floor(totals.completePodMinutes / totals.expectedPodMinutes * 100);
}

export function describeForecast(estimate: {
  forecast: { monthEndMicrodollars: number; lookbackDays: number } | null;
  forecastUnavailable: "too-early" | "insufficient-coverage" | "unpriced" | null;
}): string {
  if (estimate.forecast) {
    const { monthEndMicrodollars, lookbackDays } = estimate.forecast;
    return `${formatMicrodollars(monthEndMicrodollars)} by month end, if the last ${lookbackDays} complete day${lookbackDays === 1 ? "" : "s"} continue`;
  }
  switch (estimate.forecastUnavailable) {
    case "too-early": return "No forecast until a full day of this month is measured";
    case "unpriced": return "No forecast: some recent usage has no rate card";
    default: return "No forecast: recent days have too many measurement gaps";
  }
}

/** The current and previous twelve UTC months as `YYYY-MM`, newest first. */
export function recentMonths(now: number): string[] {
  const date = new Date(now);
  return Array.from({ length: 13 }, (_, back) => {
    const month = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - back, 1));
    return `${month.getUTCFullYear()}-${String(month.getUTCMonth() + 1).padStart(2, "0")}`;
  });
}

export interface BudgetView {
  scope: { kind: "fleet" } | { kind: "pool"; poolId: string };
  policy: { revision: number; mode: "warn" | "block" | "shutdown"; limitMicrodollars: number | null; reserveMicrodollars: number; warningMicrodollars: number | null; runnerAllowanceMicrodollars: number };
  hold: { mode: "block" | "shutdown"; latchedAtMs: number; periodStartMs?: number; reason: "zero-limit" | "exhausted"; spendMicrodollars: number | null } | null;
  /** The fleet's per-runner allowance, which every create reserves. */
  effectiveAllowanceMicrodollars: number;
  holdGeneration: number;
  usage: { spendMicrodollars: number; coveredThroughMs: number; complete: boolean; source: string } | null;
  usageStatus: "fresh" | "stale" | "missing" | "incomplete" | "wrong-period" | "unverified";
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
  unverified: "the estimate isn't verified in the pilot yet",
};

/** One line on where a budget stands and what it is doing to its runners. */
export function describeBudgetStanding(budget: BudgetView, currentPeriodStartMs?: number): string {
  const spent = budget.usage ? formatMicrodollars(budget.usage.spendMicrodollars) : "unknown";
  const limit = budget.policy.limitMicrodollars === null ? "no limit" : formatMicrodollars(budget.policy.limitMicrodollars);
  // A latched hold stays in force whatever the policy now says, until an Admin releases it.
  if (budget.hold) {
    const latchedAt = new Date(budget.hold.latchedAtMs).toISOString().slice(0, 16).replace("T", " ");
    const priorMonth = currentPeriodStartMs !== undefined && budget.hold.periodStartMs !== undefined &&
      budget.hold.periodStartMs < currentPeriodStartMs;
    if (priorMonth) {
      const holdMonth = new Date(budget.hold.periodStartMs!).toISOString().slice(0, 7);
      return budget.hold.mode === "shutdown"
        ? `Shutdown hold latched in a previous UTC month (${holdMonth}, ${latchedAt} UTC): draining runners to zero until reviewed and released. Spent ${spent} of ${limit}.`
        : `Hold latched in a previous UTC month (${holdMonth}, ${latchedAt} UTC): no new runners until reviewed and released. Spent ${spent} of ${limit}.`;
    }
    return budget.hold.mode === "shutdown"
      ? `Shutdown hold since ${latchedAt} UTC: draining runners to zero. Spent ${spent} of ${limit}.`
      : `Hold since ${latchedAt} UTC: no new runners; running ones keep working. Spent ${spent} of ${limit}.`;
  }
  if (budget.policy.limitMicrodollars === null) return "No limit set.";
  if (budget.exhausted) return `Spent ${spent} of ${limit}: exhausted; the next pass applies ${budget.policy.mode === "warn" ? "a warning" : "a hold"}.`;
  const enforcing = budget.policy.mode !== "warn";
  if (enforcing && budget.usageStatus !== "fresh") return `Spent ${spent} of ${limit}. New runners wait: ${usageStatusText[budget.usageStatus]}.`;
  const headroom = budget.headroomMicrodollars === null ? "" : ` · ${formatMicrodollars(budget.headroomMicrodollars)} left for new runners`;
  // Without an allowance nothing is reserved, so several runners can start before usage measures them.
  const unreserved = enforcing && budget.effectiveAllowanceMicrodollars === 0 ? " No per-runner reservation is set, so runners started before the next measurement aren't counted yet." : "";
  return `Spent ${spent} of ${limit}${budget.warning ? " · past its warning" : ""}${headroom}.${unreserved}`;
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
  return (entry.unpricedPodMinutes ?? 0) > 0 && (entry.pricedMinutes?.any ?? 1) === 0;
}

function completeUtcDays(days: readonly DailySpendPoint[], throughMs?: number): DailySpendPoint[] {
  const cutoff = throughMs === undefined ? Infinity : Math.floor(throughMs / dayMs) * dayMs;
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
  if (typeof forecastDaily === "number" && Number.isFinite(forecastDaily) && forecastDaily >= 0) {
    return Math.round(forecastDaily);
  }
  const complete = completeUtcDays(estimate.days ?? [], estimate.through);
  if (!complete.length) return null;
  const trailing = complete.slice(-lookbackDays);
  return Math.round(trailing.reduce((sum, entry) => sum + entry.cost.total, 0) / trailing.length);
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
  const daysRemainingInPeriod = Math.max(0, (input.periodEndMs - input.nowMs) / dayMs);
  const burnRate = input.dailyAverageMicrodollars !== null && Number.isFinite(input.dailyAverageMicrodollars) && input.dailyAverageMicrodollars >= 0
    ? Math.round(input.dailyAverageMicrodollars)
    : null;
  const projectedMonthEnd = input.projectedMonthEndMicrodollars !== undefined && input.projectedMonthEndMicrodollars !== null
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
      projectedOverrunMicrodollars: Math.max(0, projected - input.limitMicrodollars),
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
  const projectedOverrunMicrodollars = Math.max(0, projectedMonthEnd - input.limitMicrodollars);
  return {
    dailyBurnRateMicrodollars: burnRate,
    projectedMonthEndMicrodollars: projectedMonthEnd,
    projectedOverrunMicrodollars,
    daysRemainingInPeriod,
    daysUntilExhaustion,
    status: projectedOverrunMicrodollars > 0 ? "projected-overrun" : "on-track",
  };
}

/** Detect a spend spike on the newest complete UTC day vs the trailing 7-day baseline. */
export function detectSpendAnomaly(days: readonly DailySpendPoint[], throughMs?: number): SpendAnomaly | null {
  const complete = completeUtcDays(days, throughMs);
  if (complete.length < 2) return null;
  const latest = complete[complete.length - 1]!;
  const windowStart = latest.dayStart - lookbackDays * dayMs;
  const baseline = complete.slice(0, -1).filter((entry) => entry.dayStart >= windowStart);
  if (!baseline.length) return null;
  const baselineAvg = baseline.reduce((sum, entry) => sum + entry.cost.total, 0) / baseline.length;
  if (baselineAvg <= 0) return null;
  const delta = latest.cost.total - baselineAvg;
  if (latest.cost.total < spendAnomalyMultiplier * baselineAvg || delta < spendAnomalyFloorMicrodollars) {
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

type EgressZone = keyof typeof regionalEgress.microdollarsPerGb;

const regionZoneMap: Readonly<Record<string, EgressZone>> = {
  // Europe and North America
  DE: "Europe and North America", NL: "Europe and North America", UK: "Europe and North America", GB: "Europe and North America",
  FR: "Europe and North America", ES: "Europe and North America", IT: "Europe and North America", SE: "Europe and North America",
  PL: "Europe and North America", CZ: "Europe and North America", RO: "Europe and North America", BG: "Europe and North America",
  AT: "Europe and North America", CH: "Europe and North America", BE: "Europe and North America", NO: "Europe and North America",
  DK: "Europe and North America", FI: "Europe and North America", IE: "Europe and North America", PT: "Europe and North America",
  NY: "Europe and North America", LA: "Europe and North America", MI: "Europe and North America", WA: "Europe and North America",
  TX: "Europe and North America", IL: "Europe and North America", GA: "Europe and North America", VA: "Europe and North America",
  CA: "Europe and North America", US: "Europe and North America", NJ: "Europe and North America", FL: "Europe and North America",
  EU: "Europe and North America", NA: "Europe and North America",
  // Asia and Oceania
  SG: "Asia and Oceania", JP: "Asia and Oceania", HK: "Asia and Oceania", KR: "Asia and Oceania",
  IN: "Asia and Oceania", AU: "Asia and Oceania", NZ: "Asia and Oceania", SY: "Asia and Oceania",
  TW: "Asia and Oceania", ID: "Asia and Oceania", MY: "Asia and Oceania", TH: "Asia and Oceania",
  AP: "Asia and Oceania", OC: "Asia and Oceania",
  // South America
  BR: "South America", SP: "South America", AR: "South America", CL: "South America",
  PE: "South America", UY: "South America", SA: "South America", LATAM: "South America",
  // Middle East and Africa
  ZA: "Middle East and Africa", AE: "Middle East and Africa", BH: "Middle East and Africa",
  QA: "Middle East and Africa", EG: "Middle East and Africa", KE: "Middle East and Africa",
  NG: "Middle East and Africa", TR: "Middle East and Africa", MEA: "Middle East and Africa",
};

/** Map a Bunny region code to its published Bunny regional egress tier, or null if unknown. */
export function regionalEgressForCode(region: string): { zone: EgressZone; microdollarsPerGb: number } | null {
  const zone = regionZoneMap[region.trim().toUpperCase()];
  if (!zone) return null;
  return { zone, microdollarsPerGb: regionalEgress.microdollarsPerGb[zone] };
}

export interface UsageExportTotals {
  runnerHours: number;
  coreHours: number;
  ramGbHours: number;
  egressGb: number;
  cost: { cpu: number; ram: number; egress: number; total: number };
}

export interface UsageExportInput {
  period: { start: number; end: number; current: boolean };
  estimate: {
    through: number;
    totals: UsageExportTotals;
    pools: Array<{ poolId: string } & UsageExportTotals>;
    regions?: Array<{ region: string } & UsageExportTotals>;
    days?: Array<{ dayStart: number } & UsageExportTotals>;
    forecast: { monthEndMicrodollars: number; lookbackDays: number; dailyAverageMicrodollars?: number } | null;
  };
  jobInsights?: { source: "runner-reported"; windowDays: number; from: number; to: number; pools: PoolJobInsightsView[] };
}

function usdFixed(microdollars: number): string {
  return (microdollars / 1_000_000).toFixed(6);
}

/** Build a CSV export covering monthly pool totals, regional breakdown, and daily spend series. */
export function buildUsageCsv(data: UsageExportInput): string {
  const header = ["section", "scope", "runner_hours", "core_hours", "ram_gb_hours", "egress_gb", "cpu_usd", "memory_usd", "egress_usd", "total_usd"];
  const row = (section: string, scope: string, t: UsageExportTotals) => [
    section, scope,
    t.runnerHours.toFixed(4), t.coreHours.toFixed(4), t.ramGbHours.toFixed(4), t.egressGb.toFixed(4),
    usdFixed(t.cost.cpu), usdFixed(t.cost.ram), usdFixed(t.cost.egress), usdFixed(t.cost.total),
  ].map(csvCell).join(",");

  const lines = [header.join(",")];
  lines.push(row("total", "all", data.estimate.totals));
  for (const pool of data.estimate.pools) lines.push(row("pool", pool.poolId, pool));
  for (const region of data.estimate.regions ?? []) lines.push(row("region", region.region, region));
  for (const entry of data.estimate.days ?? []) {
    lines.push(row("day", new Date(entry.dayStart).toISOString().slice(0, 10), entry));
  }
  return lines.join("\n") + "\n";
}

/** Build a structured JSON export of the monthly usage report. */
export function buildUsageJson(data: UsageExportInput): string {
  const burnRate = dailyBurnRate(data.estimate);
  const anomaly = detectSpendAnomaly(data.estimate.days ?? [], data.estimate.through);
  return JSON.stringify({
    period: {
      start: new Date(data.period.start).toISOString(),
      end: new Date(data.period.end).toISOString(),
      current: data.period.current,
    },
    through: new Date(data.estimate.through).toISOString(),
    totals: data.estimate.totals,
    dailyBurnRateMicrodollars: burnRate,
    forecast: data.estimate.forecast,
    anomaly,
    pools: data.estimate.pools,
    regions: data.estimate.regions ?? [],
    days: (data.estimate.days ?? []).map((entry) => ({
      date: new Date(entry.dayStart).toISOString().slice(0, 10),
      ...entry,
    })),
    ...(data.jobInsights ? { jobInsights: data.jobInsights } : {}),
  }, null, 2) + "\n";
}

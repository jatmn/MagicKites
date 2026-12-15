const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
/** Bunny bills memory in 64 MB blocks. Whether that is 64 MiB is a pilot check; the estimate assumes it. */
export { ramBlockBytes } from "../store/metrics.ts";
import { ramBlockBytes } from "../store/metrics.ts";
/** Egress is priced per decimal GB. */
const gigabyte = 1e9;
/** A day counts toward the forecast only when this share of its expected pod-minutes was measured. */
const forecastCoverage = 0.95;
const forecastLookbackDays = 7;

export interface UsageBucket {
  podId: string;
  poolId: string;
  region: string;
  metric: "cpuCores" | "ramBytes" | "outboundBytes";
  tier: "five-minute" | "hourly";
  bucketStart: number;
  /** Average over the bucket's complete minutes: cores, bytes, or bytes per minute for egress. */
  average: number | null;
  /** For a pod's memory, its 64 MB block-minutes; null where the roll-up didn't store them. */
  total?: number | null;
  expectedMinutes: number;
  completeMinutes: number;
}

/** When a pod was expected: from its first closed minute to the end of its last. */
export interface UsagePod {
  podId: string;
  poolId: string;
  region: string;
  activeFrom: number;
  activeUntil: number;
}

export interface UsageRateCard {
  effectiveFrom: number;
  cpuCoreHour: number;
  ramBlockHour: number;
  egressGb: number;
}

export interface UsageTotals {
  coreHours: number;
  ramBlockHours: number;
  ramGbHours: number;
  egressGb: number;
  runnerHours: number;
  /** Pod-minutes a runner existed, and how many of them every priced metric measured. */
  expectedPodMinutes: number;
  completePodMinutes: number;
  /** Measured pod-minutes no rate card covered. */
  unpricedPodMinutes: number;
  /** Priced pod-minutes per metric and the minimum covered by any metric. */
  pricedMinutes: { any: number; cpu: number; ram: number; egress: number };
  /** Integer microdollars for the priced, measured minutes. */
  cost: { cpu: number; ram: number; egress: number; total: number };
}

export interface UsageForecast {
  monthEndMicrodollars: number;
  lookbackDays: number;
  dailyAverageMicrodollars: number;
}

export interface UsageEstimate {
  from: number;
  /** Measured through this time; later minutes aren't rolled up yet. */
  through: number;
  totals: UsageTotals;
  pools: Array<{ poolId: string } & UsageTotals>;
  regions: Array<{ region: string } & UsageTotals>;
  days: Array<{ dayStart: number } & UsageTotals>;
  /** True when every expected minute was measured and priced. */
  complete: boolean;
  forecast: UsageForecast | null;
  forecastUnavailable: "too-early" | "insufficient-coverage" | "unpriced" | null;
}

type Accumulator = Omit<UsageTotals, "cost"> & { cpuCost: number; ramCost: number; egressCost: number };

function empty(): Accumulator {
  return {
    coreHours: 0, ramBlockHours: 0, ramGbHours: 0, egressGb: 0, runnerHours: 0,
    expectedPodMinutes: 0, completePodMinutes: 0, unpricedPodMinutes: 0,
    pricedMinutes: { any: 0, cpu: 0, ram: 0, egress: 0 }, cpuCost: 0, ramCost: 0, egressCost: 0,
  };
}

function finish(total: Accumulator): UsageTotals {
  const { cpuCost, ramCost, egressCost, ...rest } = total;
  const cost = { cpu: Math.round(cpuCost), ram: Math.round(ramCost), egress: Math.round(egressCost), total: 0 };
  cost.total = cost.cpu + cost.ram + cost.egress;
  // Derived from whole pod-minutes, so it doesn't drift with summed fractions.
  return { ...rest, runnerHours: rest.expectedPodMinutes / 60, cost };
}

function cardAt(cards: readonly UsageRateCard[], at: number): UsageRateCard | null {
  let found: UsageRateCard | null = null;
  for (const card of cards) if (card.effectiveFrom <= at && (!found || card.effectiveFrom > found.effectiveFrom)) found = card;
  return found;
}

/**
 * Estimate runner cost from per-pod buckets over [from, through). Each pod
 * hour uses its hourly bucket when there is one and its five-minute buckets
 * otherwise, so nothing is counted twice. CPU is priced per core-hour, memory
 * per 64 MB block-hour rounded up per bucket, and egress per GB, with the
 * rate card in effect at each bucket's start. Missing minutes are reported,
 * never priced as zero, including spans of a pod's life with no bucket at
 * all, such as a manager outage longer than the roll-up can rebuild.
 */
export function estimateUsage(input: {
  buckets: readonly UsageBucket[];
  /** The pods the buckets belong to, so a span with no bucket at all reads as missing, not as no runner. */
  pods?: readonly UsagePod[];
  rateCards: readonly UsageRateCard[];
  from: number;
  through: number;
  periodEnd: number;
}): UsageEstimate {
  const { from, through } = input;
  const width = (tier: UsageBucket["tier"]) => tier === "hourly" ? hour : 5 * minute;
  // Pick one tier per pod hour.
  const hourlyByPod = new Map<string, Set<number>>();
  for (const bucket of input.buckets) {
    if (bucket.tier === "hourly") {
      let hours = hourlyByPod.get(bucket.podId);
      if (!hours) {
        hours = new Set();
        hourlyByPod.set(bucket.podId, hours);
      }
      hours.add(bucket.bucketStart);
    }
  }
  // Group the chosen buckets by pod and start, so a bucket's three metrics are read together.
  const groups = new Map<string, UsageBucket[]>();
  const coveredHoursByPod = new Map<string, Set<number>>();
  const coveredFivesByPod = new Map<string, Set<number>>();
  for (const bucket of input.buckets) {
    if (bucket.bucketStart < from || bucket.bucketStart + width(bucket.tier) > through) continue;
    const hourStart = Math.floor(bucket.bucketStart / hour) * hour;
    const useHourly = hourlyByPod.get(bucket.podId)?.has(hourStart) === true;
    if ((bucket.tier === "hourly") !== useHourly) continue;
    const key = `${bucket.podId}\0${bucket.tier}\0${bucket.bucketStart}`;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
      const map = bucket.tier === "hourly" ? coveredHoursByPod : coveredFivesByPod;
      let set = map.get(bucket.podId);
      if (!set) {
        set = new Set();
        map.set(bucket.podId, set);
      }
      set.add(bucket.bucketStart);
    }
    list.push(bucket);
  }

  const totals = empty();
  const pools = new Map<string, Accumulator>();
  const regions = new Map<string, Accumulator>();
  const days = new Map<number, Accumulator>();
  for (const group of groups.values()) {
    const { poolId, region, bucketStart } = group[0]!;
    const metric = (name: UsageBucket["metric"]) => group.find((bucket) => bucket.metric === name);
    const cpu = metric("cpuCores");
    const ram = metric("ramBytes");
    const egress = metric("outboundBytes");
    const expected = Math.max(...group.map(({ expectedMinutes }) => expectedMinutes));
    const measured = (bucket: UsageBucket | undefined) => bucket && bucket.average !== null ? bucket.completeMinutes : 0;
    // Minutes where all three were measured. Buckets don't say which minutes each metric missed, so
    // count the fewest the three can share.
    const cpuMinutes = measured(cpu), ramMinutes = measured(ram), egressMinutes = measured(egress);
    const availableMinutes = Math.max(cpuMinutes, ramMinutes, egressMinutes);
    const complete = Math.max(0, cpuMinutes + ramMinutes + egressMinutes - 2 * expected);
    const coreHours = cpu?.average != null ? cpu.average * cpu.completeMinutes / 60 : 0;
    // Memory uses the stored block-minutes, which add up the same in every tier; an older bucket
    // without them rounds its average up instead.
    const ramBlockHours = ram?.total != null ? ram.total / 60
      : ram?.average != null ? Math.ceil(ram.average / ramBlockBytes) * ram.completeMinutes / 60 : 0;
    const ramGbHours = ram?.average != null ? ram.average / gigabyte * ram.completeMinutes / 60 : 0;
    const egressGb = egress?.average != null ? egress.average * egress.completeMinutes / gigabyte : 0;
    const card = cardAt(input.rateCards, bucketStart);
    const dayStart = Math.floor(bucketStart / day) * day;
    for (const target of [
      totals,
      pools.get(poolId) ?? pools.set(poolId, empty()).get(poolId)!,
      regions.get(region) ?? regions.set(region, empty()).get(region)!,
      days.get(dayStart) ?? days.set(dayStart, empty()).get(dayStart)!,
    ]) {
      target.coreHours += coreHours;
      target.ramBlockHours += ramBlockHours;
      target.ramGbHours += ramGbHours;
      target.egressGb += egressGb;
      target.expectedPodMinutes += expected;
      target.completePodMinutes += complete;
      if (card) {
        target.pricedMinutes.any += availableMinutes;
        target.pricedMinutes.cpu += cpuMinutes;
        target.pricedMinutes.ram += ramMinutes;
        target.pricedMinutes.egress += egressMinutes;
        target.cpuCost += coreHours * card.cpuCoreHour;
        target.ramCost += ramBlockHours * card.ramBlockHour;
        target.egressCost += egressGb * card.egressGb;
      } else {
        target.unpricedPodMinutes += availableMinutes;
      }
    }
  }

  // Five-minute slots of a pod's life that no chosen bucket covers were never measured.
  for (const pod of input.pods ?? []) {
    const start = Math.max(from, Math.floor(pod.activeFrom / (5 * minute)) * 5 * minute);
    const limit = Math.min(through, pod.activeUntil);
    const podHours = coveredHoursByPod.get(pod.podId);
    const podFives = coveredFivesByPod.get(pod.podId);
    for (let at = start; at < limit; ) {
      const hourStart = Math.floor(at / hour) * hour;
      if (podHours?.has(hourStart)) {
        // Entire hour is covered by an hourly bucket — skip straight to the next hour.
        at = hourStart + hour;
        continue;
      }
      if (!podFives?.has(at)) {
        const missing = Math.round((Math.min(at + 5 * minute, pod.activeUntil, through) - Math.max(at, pod.activeFrom)) / minute);
        if (missing > 0) {
          const dayStart = Math.floor(at / day) * day;
          for (const target of [
            totals,
            pools.get(pod.poolId) ?? pools.set(pod.poolId, empty()).get(pod.poolId)!,
            regions.get(pod.region) ?? regions.set(pod.region, empty()).get(pod.region)!,
            days.get(dayStart) ?? days.set(dayStart, empty()).get(dayStart)!,
          ]) {
            target.expectedPodMinutes += missing;
          }
        }
      }
      at += 5 * minute;
    }
  }

  const finished = finish(totals);
  const complete = finished.completePodMinutes === finished.expectedPodMinutes && finished.unpricedPodMinutes === 0;

  // Forecast from the latest complete UTC days of this period, each measured well enough.
  let forecast: UsageForecast | null = null;
  let forecastUnavailable: UsageEstimate["forecastUnavailable"] = null;
  const lastCompleteDay = Math.floor(through / day) * day;
  const lookback: UsageTotals[] = [];
  for (let start = lastCompleteDay - day; start >= from && lookback.length < forecastLookbackDays; start -= day) {
    lookback.push(finish(days.get(start) ?? empty()));
  }
  const underMeasured = (total: UsageTotals) =>
    total.expectedPodMinutes > 0 && total.completePodMinutes < total.expectedPodMinutes * forecastCoverage;
  if (!lookback.length) forecastUnavailable = "too-early";
  else if (finished.unpricedPodMinutes > 0) forecastUnavailable = "unpriced";
  // The month so far is part of the forecast, so it must be measured well enough too.
  else if (lookback.some(underMeasured) || underMeasured(finished)) {
    forecastUnavailable = "insufficient-coverage";
  } else {
    const dailyAverage = lookback.reduce((sum, total) => sum + total.cost.total, 0) / lookback.length;
    forecast = {
      monthEndMicrodollars: Math.round(finished.cost.total + dailyAverage * Math.max(0, input.periodEnd - through) / day),
      lookbackDays: lookback.length,
      dailyAverageMicrodollars: Math.round(dailyAverage),
    };
  }

  return {
    from,
    through,
    totals: finished,
    pools: [...pools].sort(([a], [b]) => a.localeCompare(b)).map(([poolId, total]) => ({ poolId, ...finish(total) })),
    regions: [...regions].sort(([a], [b]) => a.localeCompare(b)).map(([region, total]) => ({ region, ...finish(total) })),
    days: [...days].sort(([a], [b]) => a - b).map(([dayStart, total]) => ({ dayStart, ...finish(total) })),
    complete,
    forecast,
    forecastUnavailable,
  };
}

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

/** Minimum spike multiple and dollar delta ($0.50) to avoid alerting on micro-spend noise. */
export const spendAnomalyMultiplier = 2;
export const spendAnomalyFloorMicrodollars = 500_000;

function isUnpricedOnly(entry: DailySpendPoint): boolean {
  return (entry.unpricedPodMinutes ?? 0) > 0 && (entry.pricedMinutes?.any ?? 1) === 0;
}

function completeUtcDays(days: readonly DailySpendPoint[], throughMs?: number): DailySpendPoint[] {
  const cutoff = throughMs === undefined ? Infinity : Math.floor(throughMs / day) * day;
  return days
    .filter((entry) => entry.dayStart < cutoff && !isUnpricedOnly(entry))
    .sort((a, b) => a.dayStart - b.dayStart);
}

/** Daily burn rate in integer microdollars from the forecast or trailing complete UTC days. */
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
  const trailing = complete.slice(-forecastLookbackDays);
  const sum = trailing.reduce((total, entry) => total + entry.cost.total, 0);
  return Math.round(sum / trailing.length);
}

/** Project budget runway and month-end overrun against a monthly limit. */
export function computeBudgetRunway(input: {
  limitMicrodollars: number | null;
  spendMicrodollars: number;
  dailyAverageMicrodollars: number | null;
  projectedMonthEndMicrodollars?: number | null;
  nowMs: number;
  periodEndMs: number;
}): BudgetRunway {
  const daysRemainingInPeriod = Math.max(0, (input.periodEndMs - input.nowMs) / day);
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

/**
 * Compare the newest complete UTC day against the trailing 7-day baseline
 * (excluding that day). Flags an anomaly when spend is at least 2x baseline
 * and at least $0.50 above baseline.
 */
export function detectSpendAnomaly(days: readonly DailySpendPoint[], throughMs?: number): SpendAnomaly | null {
  const complete = completeUtcDays(days, throughMs);
  if (complete.length < 2) return null;
  const latest = complete[complete.length - 1]!;
  const windowStart = latest.dayStart - forecastLookbackDays * day;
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

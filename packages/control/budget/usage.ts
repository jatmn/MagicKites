const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
/** Bunny bills memory in 64 MB blocks. Whether that is 64 MiB is a pilot check; the estimate assumes it. */
export { ramBlockBytes } from "../store/metrics.ts";
import { ramBlockBytes } from "../store/metrics.ts";
import { canonicalRunnerSizeLabel } from "../store/runner-resources.ts";
export {
  bunnyDefaultEgressForRegion,
  bunnyDefaultEgressSql,
  bunnyDefaultRateCard,
  bunnyDefaultUnknownRegionEgressGb,
  bunnyRegionalEgress,
  bunnyRegionalEgressForCode,
  bunnyRegionZoneMap,
  type BuiltinRateCard,
  type EgressZone,
} from "./bunny-rates.ts";
import {
  bunnyDefaultEgressForRegion,
  bunnyDefaultRateCard,
} from "./bunny-rates.ts";
/** Egress is priced per decimal GB. */
const gigabyte = 1e9;
/** A day counts toward the forecast only when this share of its expected pod-minutes was measured. */
const forecastCoverage = 0.95;
const forecastLookbackDays = 7;

export interface UsageBucket {
  podId: string;
  poolId: string;
  region: string;
  size?: string;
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
  size?: string;
  activeFrom: number;
  activeUntil: number;
}

export interface UsageJobCount {
  poolId: string;
  size?: string;
  jobs: number;
}

export interface UsageRateCard {
  effectiveFrom: number;
  cpuCoreHour: number;
  ramBlockHour: number;
  egressGb: number;
  kind?: "default" | "custom";
}

/**
 * Combine active custom rate cards with the built-in Bunny default fallback.
 * Custom cards come first so an explicit custom card at effectiveFrom = 0
 * supersedes the built-in default.
 */
export function withDefaultRateCard(
  customCards: readonly UsageRateCard[],
): UsageRateCard[] {
  return [
    ...customCards.map((card) => ({
      ...card,
      kind: card.kind ?? ("custom" as const),
    })),
    bunnyDefaultRateCard,
  ];
}

export type PricingSource = "default" | "custom" | "mixed" | "none";

export interface UsageTotals {
  coreHours: number;
  ramBlockHours: number;
  ramGbHours: number;
  egressGb: number;
  runnerHours: number;
  /** Completed jobs attributed to this scope in the period. */
  jobs?: number;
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

export interface UsageSizeBreakdown extends UsageTotals {
  size: string;
  jobs: number;
}

export interface PoolUsageSummary extends UsageTotals {
  poolId: string;
  jobs: number;
  sizes: UsageSizeBreakdown[];
}

export interface SizeUsageSummary extends UsageTotals {
  size: string;
  jobs: number;
  pools: Array<{ poolId: string; jobs: number } & UsageTotals>;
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
  pools: PoolUsageSummary[];
  sizes: SizeUsageSummary[];
  regions: Array<{ region: string } & UsageTotals>;
  days: Array<{ dayStart: number } & UsageTotals>;
  /** True when every expected minute was measured and priced. */
  complete: boolean;
  /** Which rate card kind priced measured usage in this period. */
  pricingSource: PricingSource;
  forecast: UsageForecast | null;
  forecastUnavailable:
    "too-early" | "insufficient-coverage" | "unpriced" | null;
}

type Accumulator = Omit<UsageTotals, "cost" | "jobs"> & {
  jobs: number;
  cpuCost: number;
  ramCost: number;
  egressCost: number;
};

function empty(): Accumulator {
  return {
    coreHours: 0,
    ramBlockHours: 0,
    ramGbHours: 0,
    egressGb: 0,
    runnerHours: 0,
    jobs: 0,
    expectedPodMinutes: 0,
    completePodMinutes: 0,
    unpricedPodMinutes: 0,
    pricedMinutes: { any: 0, cpu: 0, ram: 0, egress: 0 },
    cpuCost: 0,
    ramCost: 0,
    egressCost: 0,
  };
}

function finish(total: Accumulator): UsageTotals & { jobs: number } {
  const { cpuCost, ramCost, egressCost, ...rest } = total;
  const cost = {
    cpu: Math.round(cpuCost),
    ram: Math.round(ramCost),
    egress: Math.round(egressCost),
    total: 0,
  };
  cost.total = cost.cpu + cost.ram + cost.egress;
  // Derived from whole pod-minutes, so it doesn't drift with summed fractions.
  return { ...rest, runnerHours: rest.expectedPodMinutes / 60, cost };
}

/** Allocate integer microdollars across sub-entries using largest-remainder rounding so subtotals sum exactly to targetTotal. */
function allocateRounded(
  rawValues: readonly number[],
  targetTotal: number,
): number[] {
  const rounded = rawValues.map((value) => Math.round(value));
  const diff = targetTotal - rounded.reduce((sum, value) => sum + value, 0);
  if (diff === 0 || rounded.length === 0) return rounded;
  const ranked = rawValues
    .map((raw, index) => ({
      index,
      residual: diff > 0 ? raw - rounded[index]! : rounded[index]! - raw,
    }))
    .sort((a, b) => b.residual - a.residual || a.index - b.index);
  const step = diff > 0 ? 1 : -1;
  for (let i = 0; i < Math.abs(diff); i++) {
    rounded[ranked[i % ranked.length]!.index]! += step;
  }
  return rounded;
}

function sumFinishedEntries(
  entries: readonly (UsageTotals & { jobs: number })[],
): UsageTotals & { jobs: number } {
  const acc: UsageTotals & { jobs: number } = {
    coreHours: 0,
    ramBlockHours: 0,
    ramGbHours: 0,
    egressGb: 0,
    runnerHours: 0,
    jobs: 0,
    expectedPodMinutes: 0,
    completePodMinutes: 0,
    unpricedPodMinutes: 0,
    pricedMinutes: { any: 0, cpu: 0, ram: 0, egress: 0 },
    cost: { cpu: 0, ram: 0, egress: 0, total: 0 },
  };
  for (const entry of entries) {
    acc.coreHours += entry.coreHours;
    acc.ramBlockHours += entry.ramBlockHours;
    acc.ramGbHours += entry.ramGbHours;
    acc.egressGb += entry.egressGb;
    acc.jobs += entry.jobs;
    acc.expectedPodMinutes += entry.expectedPodMinutes;
    acc.completePodMinutes += entry.completePodMinutes;
    acc.unpricedPodMinutes += entry.unpricedPodMinutes;
    acc.pricedMinutes.any += entry.pricedMinutes.any;
    acc.pricedMinutes.cpu += entry.pricedMinutes.cpu;
    acc.pricedMinutes.ram += entry.pricedMinutes.ram;
    acc.pricedMinutes.egress += entry.pricedMinutes.egress;
    acc.cost.cpu += entry.cost.cpu;
    acc.cost.ram += entry.cost.ram;
    acc.cost.egress += entry.cost.egress;
    acc.cost.total += entry.cost.total;
  }
  acc.runnerHours = acc.expectedPodMinutes / 60;
  return acc;
}

function sortRateCards(
  cards: readonly UsageRateCard[],
): readonly UsageRateCard[] {
  if (cards.length <= 1) return cards;
  const sorted = [...cards].sort((a, b) => a.effectiveFrom - b.effectiveFrom);
  // Keep the first card for any duplicate effectiveFrom to preserve strict-greater tie-breaking.
  const unique: UsageRateCard[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const card = sorted[i]!;
    if (card.effectiveFrom !== unique[unique.length - 1]!.effectiveFrom)
      unique.push(card);
  }
  return unique;
}

function cardAt(
  sortedCards: readonly UsageRateCard[],
  at: number,
): UsageRateCard | null {
  const count = sortedCards.length;
  if (count === 0) return null;
  if (count === 1)
    return sortedCards[0]!.effectiveFrom <= at ? sortedCards[0]! : null;
  let lo = 0;
  let hi = count - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedCards[mid]!.effectiveFrom <= at) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found === -1 ? null : sortedCards[found]!;
}

interface BucketGroup {
  poolId: string;
  region: string;
  size: string;
  bucketStart: number;
  hourly: boolean;
  expected: number;
  cpu: UsageBucket | undefined;
  ram: UsageBucket | undefined;
  egress: UsageBucket | undefined;
}

function measuredMinutes(bucket: UsageBucket | undefined): number {
  return bucket && bucket.average !== null ? bucket.completeMinutes : 0;
}

function getOrCreate<K>(map: Map<K, Accumulator>, key: K): Accumulator {
  let acc = map.get(key);
  if (!acc) {
    acc = empty();
    map.set(key, acc);
  }
  return acc;
}

interface GroupContribution {
  coreHours: number;
  ramBlockHours: number;
  ramGbHours: number;
  egressGb: number;
  expected: number;
  complete: number;
  priced: boolean;
  availableMinutes: number;
  cpuMinutes: number;
  ramMinutes: number;
  egressMinutes: number;
  cpuCost: number;
  ramCost: number;
  egressCost: number;
}

function addGroupContribution(
  target: Accumulator,
  contribution: GroupContribution,
): void {
  target.coreHours += contribution.coreHours;
  target.ramBlockHours += contribution.ramBlockHours;
  target.ramGbHours += contribution.ramGbHours;
  target.egressGb += contribution.egressGb;
  target.expectedPodMinutes += contribution.expected;
  target.completePodMinutes += contribution.complete;
  if (contribution.priced) {
    target.pricedMinutes.any += contribution.availableMinutes;
    target.pricedMinutes.cpu += contribution.cpuMinutes;
    target.pricedMinutes.ram += contribution.ramMinutes;
    target.pricedMinutes.egress += contribution.egressMinutes;
    target.cpuCost += contribution.cpuCost;
    target.ramCost += contribution.ramCost;
    target.egressCost += contribution.egressCost;
  } else {
    target.unpricedPodMinutes += contribution.availableMinutes;
  }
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
  /** Completed jobs per (poolId, size) in the period. */
  jobs?: readonly UsageJobCount[];
  rateCards: readonly UsageRateCard[];
  from: number;
  through: number;
  periodEnd: number;
}): UsageEstimate {
  const { from, through } = input;
  // Pick one tier per pod hour.
  let hourlyByPod: Map<string, Set<number>> | undefined;
  for (const bucket of input.buckets) {
    if (bucket.tier === "hourly") {
      hourlyByPod ??= new Map();
      let hours = hourlyByPod.get(bucket.podId);
      if (!hours) {
        hours = new Set();
        hourlyByPod.set(bucket.podId, hours);
      }
      hours.add(bucket.bucketStart);
    }
  }
  // Group the chosen buckets by pod and start, so a bucket's three metrics are read together.
  const groupsByPod = new Map<string, Map<number, BucketGroup>>();
  const groupList: BucketGroup[] = [];
  for (const bucket of input.buckets) {
    const isHourly = bucket.tier === "hourly";
    const bucketWidth = isHourly ? hour : 5 * minute;
    if (bucket.bucketStart < from || bucket.bucketStart + bucketWidth > through)
      continue;
    const hourStart = Math.floor(bucket.bucketStart / hour) * hour;
    const useHourly = hourlyByPod?.get(bucket.podId)?.has(hourStart) === true;
    if (isHourly !== useHourly) continue;
    let podGroups = groupsByPod.get(bucket.podId);
    if (!podGroups) {
      podGroups = new Map();
      groupsByPod.set(bucket.podId, podGroups);
    }
    let group = podGroups.get(bucket.bucketStart);
    if (!group) {
      group = {
        poolId: bucket.poolId,
        region: bucket.region,
        size: bucket.size && bucket.size.trim() ? bucket.size : "Unknown",
        bucketStart: bucket.bucketStart,
        hourly: isHourly,
        expected: bucket.expectedMinutes,
        cpu: undefined,
        ram: undefined,
        egress: undefined,
      };
      podGroups.set(bucket.bucketStart, group);
      groupList.push(group);
    } else if (bucket.expectedMinutes > group.expected) {
      group.expected = bucket.expectedMinutes;
    }
    if (bucket.metric === "cpuCores") {
      if (group.cpu === undefined) group.cpu = bucket;
    } else if (bucket.metric === "ramBytes") {
      if (group.ram === undefined) group.ram = bucket;
    } else if (bucket.metric === "outboundBytes") {
      if (group.egress === undefined) group.egress = bucket;
    }
  }

  const sortedCards = sortRateCards(input.rateCards);
  let usedDefault = false;
  let usedCustom = false;
  const totals = empty();
  const pools = new Map<string, Accumulator>();
  const poolSizes = new Map<string, Map<string, Accumulator>>();
  const regions = new Map<string, Accumulator>();
  const days = new Map<number, Accumulator>();
  const getPoolSize = (poolId: string, size: string) => {
    let bySize = poolSizes.get(poolId);
    if (!bySize) {
      bySize = new Map();
      poolSizes.set(poolId, bySize);
    }
    // Stored labels may spell the same spec differently ("1 vCPU / 1 GiB", "1 core / 1 GB").
    return getOrCreate(bySize, canonicalRunnerSizeLabel(size));
  };
  // Reuse one structured contribution record across groups so named fields cannot be transposed.
  const contribution: GroupContribution = {
    coreHours: 0,
    ramBlockHours: 0,
    ramGbHours: 0,
    egressGb: 0,
    expected: 0,
    complete: 0,
    priced: false,
    availableMinutes: 0,
    cpuMinutes: 0,
    ramMinutes: 0,
    egressMinutes: 0,
    cpuCost: 0,
    ramCost: 0,
    egressCost: 0,
  };
  for (let i = 0; i < groupList.length; i++) {
    const group = groupList[i]!;
    const { poolId, region, size, bucketStart, expected, cpu, ram, egress } =
      group;
    // Minutes where all three were measured. Buckets don't say which minutes each metric missed, so
    // count the fewest the three can share.
    const cpuMinutes = measuredMinutes(cpu);
    const ramMinutes = measuredMinutes(ram);
    const egressMinutes = measuredMinutes(egress);
    const availableMinutes = Math.max(cpuMinutes, ramMinutes, egressMinutes);
    const complete = Math.max(
      0,
      cpuMinutes + ramMinutes + egressMinutes - 2 * expected,
    );
    const coreHours =
      cpu?.average != null ? (cpu.average * cpu.completeMinutes) / 60 : 0;
    // Memory uses the stored block-minutes, which add up the same in every tier; an older bucket
    // without them rounds its average up instead.
    const ramBlockHours =
      ram?.total != null
        ? ram.total / 60
        : ram?.average != null
          ? (Math.ceil(ram.average / ramBlockBytes) * ram.completeMinutes) / 60
          : 0;
    const ramGbHours =
      ram?.average != null
        ? ((ram.average / gigabyte) * ram.completeMinutes) / 60
        : 0;
    const egressGb =
      egress?.average != null
        ? (egress.average * egress.completeMinutes) / gigabyte
        : 0;
    const card = cardAt(sortedCards, bucketStart);
    if (card !== null && availableMinutes > 0) {
      if (card.kind === "default") usedDefault = true;
      else usedCustom = true;
    }
    const dayStart = Math.floor(bucketStart / day) * day;
    contribution.coreHours = coreHours;
    contribution.ramBlockHours = ramBlockHours;
    contribution.ramGbHours = ramGbHours;
    contribution.egressGb = egressGb;
    contribution.expected = expected;
    contribution.complete = complete;
    contribution.priced = card !== null;
    contribution.availableMinutes = availableMinutes;
    contribution.cpuMinutes = cpuMinutes;
    contribution.ramMinutes = ramMinutes;
    contribution.egressMinutes = egressMinutes;
    contribution.cpuCost = card ? coreHours * card.cpuCoreHour : 0;
    contribution.ramCost = card ? ramBlockHours * card.ramBlockHour : 0;
    const egressRate = card
      ? card.kind === "default"
        ? bunnyDefaultEgressForRegion(region)
        : card.egressGb
      : 0;
    contribution.egressCost = egressGb * egressRate;
    addGroupContribution(totals, contribution);
    addGroupContribution(getOrCreate(pools, poolId), contribution);
    addGroupContribution(getPoolSize(poolId, size), contribution);
    addGroupContribution(getOrCreate(regions, region), contribution);
    addGroupContribution(getOrCreate(days, dayStart), contribution);
  }

  // Five-minute slots of a pod's life that no chosen bucket covers were never measured.
  for (const pod of input.pods ?? []) {
    const start = Math.max(
      from,
      Math.floor(pod.activeFrom / (5 * minute)) * 5 * minute,
    );
    const limit = Math.min(through, pod.activeUntil);
    const podGroups = groupsByPod.get(pod.podId);
    const podSizeLabel = pod.size && pod.size.trim() ? pod.size : "Unknown";
    let podPool: Accumulator | undefined;
    let podPoolSize: Accumulator | undefined;
    let podRegion: Accumulator | undefined;
    for (let at = start; at < limit;) {
      const hourStart = Math.floor(at / hour) * hour;
      if (podGroups?.get(hourStart)?.hourly) {
        // Entire hour is covered by an hourly bucket — skip straight to the next hour.
        at = hourStart + hour;
        continue;
      }
      if (!podGroups?.has(at)) {
        const missing = Math.round(
          (Math.min(at + 5 * minute, pod.activeUntil, through) -
            Math.max(at, pod.activeFrom)) /
            minute,
        );
        if (missing > 0) {
          const dayStart = Math.floor(at / day) * day;
          totals.expectedPodMinutes += missing;
          (podPool ??= getOrCreate(pools, pod.poolId)).expectedPodMinutes +=
            missing;
          (podPoolSize ??= getPoolSize(
            pod.poolId,
            podSizeLabel,
          )).expectedPodMinutes += missing;
          (podRegion ??= getOrCreate(regions, pod.region)).expectedPodMinutes +=
            missing;
          getOrCreate(days, dayStart).expectedPodMinutes += missing;
        }
      }
      at += 5 * minute;
    }
  }

  for (const entry of input.jobs ?? []) {
    if (!Number.isFinite(entry.jobs) || entry.jobs <= 0) continue;
    const size = entry.size && entry.size.trim() ? entry.size : "Unknown";
    totals.jobs += entry.jobs;
    getOrCreate(pools, entry.poolId).jobs += entry.jobs;
    getPoolSize(entry.poolId, size).jobs += entry.jobs;
  }

  const finished = finish(totals);
  const complete =
    finished.completePodMinutes === finished.expectedPodMinutes &&
    finished.unpricedPodMinutes === 0;
  let pricingSource: PricingSource;
  if (usedDefault && usedCustom) pricingSource = "mixed";
  else if (usedCustom) pricingSource = "custom";
  else if (usedDefault) pricingSource = "default";
  else if (finished.unpricedPodMinutes > 0) pricingSource = "none";
  else {
    const active = cardAt(sortedCards, Math.max(from, through - 1));
    pricingSource =
      active === null
        ? "none"
        : active.kind === "default"
          ? "default"
          : "custom";
  }

  // Forecast from the latest complete UTC days of this period, each measured well enough.
  let forecast: UsageForecast | null = null;
  let forecastUnavailable: UsageEstimate["forecastUnavailable"] = null;
  const lastCompleteDay = Math.floor(through / day) * day;
  const lookback: UsageTotals[] = [];
  for (
    let start = lastCompleteDay - day;
    start >= from && lookback.length < forecastLookbackDays;
    start -= day
  ) {
    lookback.push(finish(days.get(start) ?? empty()));
  }
  const underMeasured = (total: UsageTotals) =>
    total.expectedPodMinutes > 0 &&
    total.completePodMinutes < total.expectedPodMinutes * forecastCoverage;
  if (!lookback.length) forecastUnavailable = "too-early";
  else if (finished.unpricedPodMinutes > 0) forecastUnavailable = "unpriced";
  // The month so far is part of the forecast, so it must be measured well enough too.
  else if (lookback.some(underMeasured) || underMeasured(finished)) {
    forecastUnavailable = "insufficient-coverage";
  } else {
    const dailyAverage =
      lookback.reduce((sum, total) => sum + total.cost.total, 0) /
      lookback.length;
    forecast = {
      monthEndMicrodollars: Math.round(
        finished.cost.total +
          (dailyAverage * Math.max(0, input.periodEnd - through)) / day,
      ),
      lookbackDays: lookback.length,
      dailyAverageMicrodollars: Math.round(dailyAverage),
    };
  }

  // Build pool rows with reconciled per-size breakdowns so size subtotals sum cleanly to each pool total.
  const sizePoolMap = new Map<
    string,
    Array<{ poolId: string; jobs: number } & UsageTotals>
  >();
  const poolSummaries: PoolUsageSummary[] = [...pools]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([poolId, total]) => {
      const poolFinished = finish(total);
      const rawSizes = [...(poolSizes.get(poolId)?.entries() ?? [])].sort(
        ([a], [b]) => a.localeCompare(b),
      );
      const cpuAlloc = allocateRounded(
        rawSizes.map(([, acc]) => acc.cpuCost),
        poolFinished.cost.cpu,
      );
      const ramAlloc = allocateRounded(
        rawSizes.map(([, acc]) => acc.ramCost),
        poolFinished.cost.ram,
      );
      const egressAlloc = allocateRounded(
        rawSizes.map(([, acc]) => acc.egressCost),
        poolFinished.cost.egress,
      );
      const sizes: UsageSizeBreakdown[] = rawSizes.map(([size, acc], index) => {
        const base = finish(acc);
        const cpu = cpuAlloc[index]!;
        const ram = ramAlloc[index]!;
        const egress = egressAlloc[index]!;
        const reconciled: UsageSizeBreakdown = {
          ...base,
          size,
          cost: { cpu, ram, egress, total: cpu + ram + egress },
        };
        const forSize = sizePoolMap.get(size) ?? [];
        forSize.push({ ...base, poolId, cost: reconciled.cost });
        sizePoolMap.set(size, forSize);
        return reconciled;
      });
      return { poolId, ...poolFinished, sizes };
    });

  const sizeSummaries: SizeUsageSummary[] = [...sizePoolMap]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([size, poolEntries]) => {
      const sortedPools = [...poolEntries].sort((a, b) =>
        a.poolId.localeCompare(b.poolId),
      );
      return {
        size,
        ...sumFinishedEntries(sortedPools),
        pools: sortedPools,
      };
    });

  return {
    from,
    through,
    totals: finished,
    pools: poolSummaries,
    sizes: sizeSummaries,
    regions: [...regions]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([region, total]) => ({ region, ...finish(total) })),
    days: [...days]
      .sort(([a], [b]) => a - b)
      .map(([dayStart, total]) => ({ dayStart, ...finish(total) })),
    complete,
    pricingSource,
    forecast,
    forecastUnavailable,
  };
}

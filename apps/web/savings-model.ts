import type { AnalyticsDashboardResponse, AnalyticsResponse } from "../../packages/metrics/analytics.ts";
import type { PoolJobInsightsView } from "./usage-model.ts";

export function measured(report?: AnalyticsResponse) {
  return report?.current.flatMap(series => series.points.filter(p => p.value !== null && p.samples > 0)) ?? [];
}

/** Only divide observations covering the same intervals. Empty and missing are distinct. */
export function costPerPass(cost?: AnalyticsResponse, passed?: AnalyticsResponse) {
  if (!cost || !passed || cost.rateCardMissing || cost.width % passed.width !== 0 ||
      cost.from !== passed.from || cost.to !== passed.to) return null;
  const jobs = new Map(measured(passed).map(p => [p.at, p]));
  let spend = 0;
  let count = 0;
  let buckets = 0;
  for (const point of measured(cost)) {
    const end = point.to ?? point.at + cost.width;
    let cursor = point.at;
    let successes = 0;
    while (cursor < end) {
      const job = jobs.get(cursor);
      if (!job) break;
      const next = job.to ?? cursor + passed.width;
      if (next <= cursor || next > end) break;
      successes += job.value!;
      cursor = next;
    }
    if (cursor !== end) continue;
    spend += point.value!;
    count += successes;
    buckets++;
  }
  return count > 0 ? { amount: spend / count, buckets, count } : null;
}

/** The fleet request spans whole hours. Count gaps even if an interval is omitted. */
export function idleSpend(report?: AnalyticsResponse) {
  if (!report || report.rateCardMissing || report.current.length !== 1) return null;
  const points = measured(report);
  if (!points.length) return null;
  const expected = Math.ceil((report.to - report.from) / report.width);
  return { amount: points.reduce((sum, p) => sum + p.value!, 0), buckets: points.length, expected };
}

export type SizingConfidence = "high" | "partial";

export interface SizingResult {
  peak: number;
  suggested: number;
  samples: number;
  measuredRunners: number;
  confidence: SizingConfidence;
  source: "metrics" | "job-telemetry" | "combined";
}

export interface SizingOptions {
  /** Optional runner-reported job peak in the same output units (mCPU or MiB). */
  telemetryPeak?: number | null;
  /** Number of runner-reported jobs contributing to `telemetryPeak`. */
  telemetryJobs?: number;
  /** True when analytics truncated runner series (for example >24 ephemeral runners in 7 days). */
  seriesLimited?: boolean;
}

/**
 * Use individual runners' peaks across all available samples (including short-lived
 * ephemeral/Economy runners and optional runner-reported job telemetry), surfacing
 * confidence rather than returning null for sparse runners.
 */
export function sizing(
  report: AnalyticsResponse | undefined,
  runners: readonly { id: string }[] | null | undefined,
  units: number,
  step: number,
  options?: SizingOptions,
): SizingResult | null {
  if (!runners) return null;
  const measuredIds = new Set<string>();
  let metricsPeak = 0;
  let samples = 0;
  let measuredRunners = 0;
  let allDense = true;

  for (const series of report?.current ?? []) {
    let seriesSamples = 0;
    for (const point of series.points) {
      if (point.value === null || point.samples <= 0) continue;
      seriesSamples++;
      samples++;
      metricsPeak = Math.max(metricsPeak, point.value * units);
    }
    if (seriesSamples > 0) {
      measuredRunners++;
      measuredIds.add(series.id);
      if (seriesSamples < 6) allDense = false;
    }
  }

  const telemetryPeak = options?.telemetryPeak != null && Number.isFinite(options.telemetryPeak) && options.telemetryPeak > 0
    ? options.telemetryPeak
    : 0;
  const peak = Math.max(metricsPeak, telemetryPeak);
  if (peak <= 0) return null;

  const allActiveMeasured = runners.every((runner) => measuredIds.has(runner.id));
  const source: SizingResult["source"] = metricsPeak > 0 && telemetryPeak > 0
    ? "combined"
    : metricsPeak > 0 ? "metrics" : "job-telemetry";
  const highConfidence = metricsPeak > 0 && measuredRunners > 0 && !report?.missingRunners &&
    !options?.seriesLimited && allActiveMeasured && allDense;
  const totalSamples = samples + (telemetryPeak > 0 ? Math.max(1, options?.telemetryJobs ?? 1) : 0);

  return {
    peak,
    suggested: Math.ceil(peak * 1.25 / step) * step,
    samples: totalSamples,
    measuredRunners,
    confidence: highConfidence ? "high" : "partial",
    source,
  };
}

export type CpuSizingStatus = "cpu-throttled" | "over-provisioned" | "under-provisioned" | "right-sized" | "insufficient";
export type RamSizingStatus = "oom-risk" | "over-provisioned" | "under-provisioned" | "right-sized" | "insufficient";

export interface RightSizingAdvice {
  cpu: {
    status: CpuSizingStatus;
    peakMillis: number | null;
    currentMillis: number | null;
    recommendedMillis: number | null;
    headroomPercent: number | null;
    confidence: SizingConfidence | null;
    samples: number;
    warning: string | null;
  };
  ram: {
    status: RamSizingStatus;
    peakMiB: number | null;
    currentMiB: number | null;
    recommendedMiB: number | null;
    headroomPercent: number | null;
    confidence: SizingConfidence | null;
    samples: number;
    warning: string | null;
  };
  estimatedMonthlySavingsMicrodollars: number | null;
}

const bytesPerMiB = 1024 * 1024;

/**
 * Cross-check observed runner peaks and runner-reported job telemetry (OOM kills,
 * CPU throttling) against pool resource limits to produce safe right-sizing advice.
 */
export function evaluateRightSizing(input: {
  cpu: SizingResult | null;
  ram: SizingResult | null;
  limits?: { cpuMillis?: number; memoryMiB?: number };
  podCeiling?: { cpuMillis: number; memoryBytes: number };
  insights?: PoolJobInsightsView | null;
  rateCard?: { cpuCoreHour: number; ramBlockHour: number } | null;
  monthlyRunnerHours?: number | null;
}): RightSizingAdvice {
  const currentCpu = input.limits?.cpuMillis ?? null;
  const currentRam = input.limits?.memoryMiB ?? null;
  const ceilingCpu = input.podCeiling?.cpuMillis ?? null;
  const ceilingRam = input.podCeiling ? Math.floor(input.podCeiling.memoryBytes / bytesPerMiB) : null;
  const clampCpu = (value: number) => ceilingCpu ? Math.min(value, Math.floor(ceilingCpu / 100) * 100) : value;
  const clampRam = (value: number) => ceilingRam ? Math.min(value, Math.floor(ceilingRam / 64) * 64) : value;

  const oomKills = input.insights?.oomKills ?? 0;
  const throttledJobs = input.insights?.throttledJobs ?? 0;
  const throttledSeconds = input.insights?.throttledSeconds ?? 0;

  let ramAdvice: RightSizingAdvice["ram"];
  if (oomKills > 0) {
    const base = Math.max(currentRam ?? 0, input.ram?.peak ?? 0);
    let target = base > 0 ? Math.ceil(base * 1.5 / 64) * 64 : 1024;
    if (currentRam !== null && target <= currentRam) target = Math.ceil((currentRam + 256) / 64) * 64;
    ramAdvice = {
      status: "oom-risk",
      peakMiB: input.ram ? Math.ceil(input.ram.peak) : null,
      currentMiB: currentRam,
      recommendedMiB: clampRam(target),
      headroomPercent: currentRam && input.ram ? Math.round((1 - input.ram.peak / currentRam) * 100) : null,
      confidence: input.ram?.confidence ?? "partial",
      samples: input.ram?.samples ?? input.insights?.jobCount ?? 0,
      warning: `OOM risk: ${oomKills} OOM kill${oomKills === 1 ? "" : "s"} reported in runner job telemetry over the last 7 days. Increase memory instead of shrinking.`,
    };
  } else if (input.ram) {
    const recommendedMiB = clampRam(input.ram.suggested);
    const headroomPercent = currentRam && currentRam > 0 ? Math.round((1 - input.ram.peak / currentRam) * 100) : null;
    const status: RamSizingStatus = currentRam !== null && recommendedMiB < currentRam
      ? "over-provisioned"
      : currentRam !== null && recommendedMiB > currentRam
        ? "under-provisioned"
        : "right-sized";
    ramAdvice = {
      status,
      peakMiB: Math.ceil(input.ram.peak),
      currentMiB: currentRam,
      recommendedMiB,
      headroomPercent,
      confidence: input.ram.confidence,
      samples: input.ram.samples,
      warning: null,
    };
  } else {
    ramAdvice = {
      status: "insufficient", peakMiB: null, currentMiB: currentRam, recommendedMiB: null,
      headroomPercent: null, confidence: null, samples: 0, warning: null,
    };
  }

  let cpuAdvice: RightSizingAdvice["cpu"];
  if (throttledJobs > 0 || throttledSeconds >= 5) {
    const base = Math.max(currentCpu ?? 0, input.cpu?.peak ?? 0);
    let target = base > 0 ? Math.ceil(base * 1.25 / 100) * 100 : 1000;
    if (currentCpu !== null && target <= currentCpu) target = Math.ceil((currentCpu + 500) / 100) * 100;
    cpuAdvice = {
      status: "cpu-throttled",
      peakMillis: input.cpu ? Math.ceil(input.cpu.peak) : null,
      currentMillis: currentCpu,
      recommendedMillis: clampCpu(target),
      headroomPercent: currentCpu && input.cpu ? Math.round((1 - input.cpu.peak / currentCpu) * 100) : null,
      confidence: input.cpu?.confidence ?? "partial",
      samples: input.cpu?.samples ?? input.insights?.jobCount ?? 0,
      warning: `CPU throttling detected (${throttledJobs} throttled job${throttledJobs === 1 ? "" : "s"}, ${throttledSeconds.toFixed(1)}s throttled in runner telemetry). Raise CPU cores instead of shrinking.`,
    };
  } else if (input.cpu) {
    const recommendedMillis = clampCpu(input.cpu.suggested);
    const headroomPercent = currentCpu && currentCpu > 0 ? Math.round((1 - input.cpu.peak / currentCpu) * 100) : null;
    const status: CpuSizingStatus = currentCpu !== null && recommendedMillis < currentCpu
      ? "over-provisioned"
      : currentCpu !== null && recommendedMillis > currentCpu
        ? "under-provisioned"
        : "right-sized";
    cpuAdvice = {
      status,
      peakMillis: Math.ceil(input.cpu.peak),
      currentMillis: currentCpu,
      recommendedMillis,
      headroomPercent,
      confidence: input.cpu.confidence,
      samples: input.cpu.samples,
      warning: null,
    };
  } else {
    cpuAdvice = {
      status: "insufficient", peakMillis: null, currentMillis: currentCpu, recommendedMillis: null,
      headroomPercent: null, confidence: null, samples: 0, warning: null,
    };
  }

  let estimatedMonthlySavingsMicrodollars: number | null = null;
  if (input.rateCard && input.monthlyRunnerHours && input.monthlyRunnerHours > 0) {
    const savedCpuCores = cpuAdvice.status === "over-provisioned" && currentCpu !== null && cpuAdvice.recommendedMillis !== null
      ? Math.max(0, (currentCpu - cpuAdvice.recommendedMillis) / 1000)
      : 0;
    const savedRamBlocks = ramAdvice.status === "over-provisioned" && currentRam !== null && ramAdvice.recommendedMiB !== null
      ? Math.max(0, Math.ceil(currentRam / 64) - Math.ceil(ramAdvice.recommendedMiB / 64))
      : 0;
    const estimated = Math.round(
      input.monthlyRunnerHours * (savedCpuCores * input.rateCard.cpuCoreHour + savedRamBlocks * input.rateCard.ramBlockHour),
    );
    if (estimated > 0) estimatedMonthlySavingsMicrodollars = estimated;
  }

  return { cpu: cpuAdvice, ram: ramAdvice, estimatedMonthlySavingsMicrodollars };
}

export interface PoolLeaderboardInput {
  id: string;
  name: string;
  region: string;
  desired?: number | null;
  observed?: number | null;
  power?: { off: boolean; remaining: number };
  control?: { policyNotice?: { issues: readonly string[] } };
}

export interface PoolEfficiencyRow {
  poolId: string;
  poolName: string;
  region: string;
  scalingSummary: string;
  spendUsd: number | null;
  idleWasteUsd: number | null;
  busyCostUsd: number | null;
  idlePercent: number | null;
  passedJobs: number | null;
  failedJobs: number | null;
  costPerJobUsd: number | null;
  costPerBuildMinuteUsd: number | null;
}

function sumPoolMetric(report: AnalyticsResponse | undefined, poolId: string): number | null {
  if (!report || report.rateCardMissing) return null;
  const series = report.current.find((s) => s.id === poolId);
  if (!series) return null;
  let total = 0;
  let count = 0;
  for (const point of series.points) {
    if (point.value === null || point.samples <= 0) continue;
    total += point.value;
    count++;
  }
  return count > 0 ? total : null;
}

function meanPoolMetric(report: AnalyticsResponse | undefined, poolId: string): number | null {
  if (!report || report.rateCardMissing) return null;
  const series = report.current.find((s) => s.id === poolId);
  if (!series) return null;
  let total = 0;
  let count = 0;
  for (const point of series.points) {
    if (point.value === null || point.samples <= 0) continue;
    total += point.value;
    count++;
  }
  return count > 0 ? total / count : null;
}

function describePoolScaling(pool: PoolLeaderboardInput): string {
  if (pool.power?.off) return "Powered off";
  const issues = pool.control?.policyNotice?.issues;
  if (issues?.includes("missing-scaling-policy")) return "No policy";
  if (issues?.includes("invalid-scaling-policy")) return "Invalid policy";
  if (pool.desired === 0 && (pool.observed ?? 0) === 0) return "Scale-to-zero (idle)";
  if (pool.desired !== null && pool.desired !== undefined) return `Active (target ${pool.desired})`;
  return "Observed";
}

/** Build a per-pool cost and efficiency leaderboard sorted by idle waste descending. */
export function buildPoolLeaderboard(
  pools: readonly PoolLeaderboardInput[],
  reports?: AnalyticsDashboardResponse["reports"],
): PoolEfficiencyRow[] {
  const rows = pools.map((pool): PoolEfficiencyRow => {
    const spendUsd = sumPoolMetric(reports?.cost, pool.id);
    const idleWasteUsd = sumPoolMetric(reports?.idleCost, pool.id);
    const busyCostUsd = sumPoolMetric(reports?.busyCost, pool.id);
    const passedJobs = sumPoolMetric(reports?.passed, pool.id);
    const failedJobs = sumPoolMetric(reports?.failed, pool.id);
    const totalJobs = (passedJobs ?? 0) + (failedJobs ?? 0);
    const idlePercent = spendUsd !== null && idleWasteUsd !== null && spendUsd > 0
      ? Math.round((idleWasteUsd / spendUsd) * 100)
      : null;
    const costPerJobUsd = spendUsd !== null && totalJobs > 0
      ? spendUsd / totalJobs
      : meanPoolMetric(reports?.perJob, pool.id);
    const costPerBuildMinuteUsd = meanPoolMetric(reports?.perBuildMinute, pool.id);

    return {
      poolId: pool.id,
      poolName: pool.name,
      region: pool.region,
      scalingSummary: describePoolScaling(pool),
      spendUsd,
      idleWasteUsd,
      busyCostUsd,
      idlePercent,
      passedJobs,
      failedJobs,
      costPerJobUsd,
      costPerBuildMinuteUsd,
    };
  });

  return rows.sort((a, b) => {
    const idleA = a.idleWasteUsd ?? -1;
    const idleB = b.idleWasteUsd ?? -1;
    if (idleB !== idleA) return idleB - idleA;
    const spendA = a.spendUsd ?? -1;
    const spendB = b.spendUsd ?? -1;
    if (spendB !== spendA) return spendB - spendA;
    return a.poolName.localeCompare(b.poolName);
  });
}

/** Estimate short gaps between bursts. Missing observations split the history. */
export function suggestedCooldown(report?: AnalyticsResponse) {
  if (!report || report.width !== 300_000 || report.current.length !== 1) return null;
  const gaps: number[] = [];
  let lastBusy: number | undefined;
  for (const p of report.current[0]!.points) {
    if (p.value === null || !p.samples) lastBusy = undefined;
    else if (p.value > 0) {
      if (lastBusy !== undefined) {
        const minutes = (p.at - lastBusy - report.width) / 60_000;
        if (minutes > 0 && minutes <= 60) gaps.push(minutes);
      }
      lastBusy = p.at;
    }
  }
  if (gaps.length < 3) return null;
  gaps.sort((a, b) => a - b);
  const middle = Math.floor(gaps.length / 2);
  const median = gaps.length % 2 ? gaps[middle]! : (gaps[middle - 1]! + gaps[middle]!) / 2;
  return Math.min(30, Math.ceil(median + 5));
}

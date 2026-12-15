import type { AnalyticsDashboardResponse, AnalyticsResponse } from "../../packages/metrics/analytics.ts";
import type { PoolScalingMode } from "../../packages/control/store/policy.ts";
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
  /** Peak observed strictly from Bunny metric buckets, or null when only runner-reported telemetry exists. */
  metricPeak: number | null;
  suggested: number;
  /** Suggested limit computed strictly from Bunny metric buckets, or null when no metric peak exists. */
  metricSuggested: number | null;
  /** Valid Bunny metric buckets observed across runner series. */
  metricSamples: number;
  /** Runner-reported jobs contributing advisory telemetry peak (0 when unused). */
  jobSamples: number;
  measuredRunners: number;
  confidence: SizingConfidence;
  source: "metrics" | "job-telemetry" | "combined";
}

export interface SizingOptions {
  /** Optional runner-reported job peak in the same output units (mCPU or MiB). Advisory only. */
  telemetryPeak?: number | null;
  /** Number of runner-reported jobs contributing to `telemetryPeak`. */
  telemetryJobs?: number;
  /** True when analytics truncated runner series (for example >24 ephemeral runners in 7 days). */
  seriesLimited?: boolean;
}

/**
 * Use individual runners' peaks across all available samples (including short-lived
 * ephemeral/scale-to-zero runners and optional runner-reported job telemetry), surfacing
 * confidence and separate metric-bucket vs job counts rather than returning null.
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
  let metricSamples = 0;
  let measuredRunners = 0;
  let allDense = true;

  for (const series of report?.current ?? []) {
    let seriesSamples = 0;
    for (const point of series.points) {
      if (point.value === null || point.samples <= 0) continue;
      seriesSamples++;
      metricSamples++;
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
  const jobSamples = telemetryPeak > 0 ? Math.max(1, options?.telemetryJobs ?? 1) : 0;
  const metricPeak = metricsPeak > 0 ? metricsPeak : null;
  const metricSuggested = metricPeak !== null ? Math.ceil(metricPeak * 1.25 / step) * step : null;

  return {
    peak,
    metricPeak,
    suggested: Math.ceil(peak * 1.25 / step) * step,
    metricSuggested,
    metricSamples,
    jobSamples,
    measuredRunners,
    confidence: highConfidence ? "high" : "partial",
    source,
  };
}

export type CpuSizingStatus = "cpu-throttled" | "over-provisioned" | "under-provisioned" | "right-sized" | "advisory-only" | "insufficient";
export type RamSizingStatus = "oom-risk" | "over-provisioned" | "under-provisioned" | "right-sized" | "advisory-only" | "insufficient";

export interface RightSizingAdvice {
  cpu: {
    status: CpuSizingStatus;
    peakMillis: number | null;
    metricPeakMillis: number | null;
    currentMillis: number | null;
    recommendedMillis: number | null;
    headroomPercent: number | null;
    confidence: SizingConfidence | null;
    metricSamples: number;
    jobSamples: number;
    atCeiling: boolean;
    warning: string | null;
  };
  ram: {
    status: RamSizingStatus;
    peakMiB: number | null;
    metricPeakMiB: number | null;
    currentMiB: number | null;
    recommendedMiB: number | null;
    headroomPercent: number | null;
    confidence: SizingConfidence | null;
    metricSamples: number;
    jobSamples: number;
    atCeiling: boolean;
    warning: string | null;
  };
  /** Estimated upper-bound monthly envelope savings sized from Bunny metric buckets (and conservatively suppressed if runner telemetry vetoes shrinking). */
  estimatedMonthlySavingsMicrodollars: number | null;
}

const bytesPerMiB = 1024 * 1024;

/**
 * Cross-check observed Bunny runner peaks and runner-reported job telemetry (OOM kills,
 * CPU throttling) against pool resource limits. Over-provisioned savings estimates are
 * sized from Bunny metric buckets and never created or inflated by runner-reported job
 * telemetry (which never feeds billing or budgets). Runner-reported telemetry acts
 * conservatively as an advisory safety veto that can suppress shrink recommendations
 * and savings estimates when OOM kills, CPU throttling, or runner-reported peaks exceed
 * the metric-derived target.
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
  const maxCpu = ceilingCpu !== null ? Math.floor(ceilingCpu / 100) * 100 : null;
  const maxRam = ceilingRam !== null ? Math.floor(ceilingRam / 64) * 64 : null;
  const clampCpu = (value: number) => maxCpu !== null ? Math.min(value, maxCpu) : value;
  const clampRam = (value: number) => maxRam !== null ? Math.min(value, maxRam) : value;

  const oomKills = input.insights?.oomKills ?? 0;
  const throttledJobs = input.insights?.throttledJobs ?? 0;
  const throttledSeconds = input.insights?.throttledSeconds ?? 0;

  let ramAdvice: RightSizingAdvice["ram"];
  if (oomKills > 0) {
    const effectiveRam = currentRam ?? maxRam;
    const atCeiling = maxRam !== null && effectiveRam !== null && effectiveRam >= maxRam;
    let recommendedMiB: number | null = null;
    let warning: string;
    if (atCeiling) {
      const ceilingGiB = Number((maxRam! / 1024).toFixed(2));
      warning = `OOM risk: ${oomKills} OOM kill${oomKills === 1 ? "" : "s"} reported in runner job telemetry over the last 7 days. This pool is already at the Bunny pod maximum memory (${ceilingGiB} GiB); consider splitting jobs or reducing per-job memory usage.`;
    } else {
      const base = Math.max(currentRam ?? 0, input.ram?.peak ?? 0);
      let target = base > 0 ? Math.ceil(base * 1.5 / 64) * 64 : 1024;
      if (currentRam !== null && target <= currentRam) target = Math.ceil((currentRam + 256) / 64) * 64;
      recommendedMiB = clampRam(target);
      warning = `OOM risk: ${oomKills} OOM kill${oomKills === 1 ? "" : "s"} reported in runner job telemetry over the last 7 days. Increase memory instead of shrinking.`;
    }
    ramAdvice = {
      status: "oom-risk",
      peakMiB: input.ram ? Math.ceil(input.ram.peak) : null,
      metricPeakMiB: input.ram?.metricPeak != null ? Math.ceil(input.ram.metricPeak) : null,
      currentMiB: currentRam,
      recommendedMiB,
      headroomPercent: currentRam && input.ram?.metricPeak != null ? Math.round((1 - input.ram.metricPeak / currentRam) * 100) : null,
      confidence: input.ram?.confidence ?? "partial",
      metricSamples: input.ram?.metricSamples ?? 0,
      jobSamples: input.ram?.jobSamples || (input.insights?.jobCount ?? 0),
      atCeiling,
      warning,
    };
  } else if (input.ram && input.ram.metricPeak !== null && input.ram.metricSuggested !== null) {
    const metricTargetMiB = clampRam(input.ram.metricSuggested);
    const telemetryVeto = input.ram.peak > metricTargetMiB;
    const recommendedMiB = telemetryVeto ? clampRam(input.ram.suggested) : metricTargetMiB;
    const headroomPercent = currentRam && currentRam > 0 ? Math.round((1 - input.ram.peak / currentRam) * 100) : null;
    const status: RamSizingStatus = telemetryVeto
      ? "advisory-only"
      : currentRam !== null && metricTargetMiB < currentRam
        ? "over-provisioned"
        : currentRam !== null && metricTargetMiB > currentRam
          ? "under-provisioned"
          : "right-sized";
    ramAdvice = {
      status,
      peakMiB: Math.ceil(input.ram.peak),
      metricPeakMiB: Math.ceil(input.ram.metricPeak),
      currentMiB: currentRam,
      recommendedMiB,
      headroomPercent,
      confidence: input.ram.confidence,
      metricSamples: input.ram.metricSamples,
      jobSamples: input.ram.jobSamples,
      atCeiling: false,
      warning: null,
    };
  } else if (input.ram) {
    // Advisory runner-reported peak only (no Bunny metric buckets): never classify as over-provisioned or estimate savings.
    ramAdvice = {
      status: "advisory-only",
      peakMiB: Math.ceil(input.ram.peak),
      metricPeakMiB: null,
      currentMiB: currentRam,
      recommendedMiB: clampRam(input.ram.suggested),
      headroomPercent: null,
      confidence: input.ram.confidence,
      metricSamples: 0,
      jobSamples: input.ram.jobSamples,
      atCeiling: false,
      warning: null,
    };
  } else {
    ramAdvice = {
      status: "insufficient", peakMiB: null, metricPeakMiB: null, currentMiB: currentRam, recommendedMiB: null,
      headroomPercent: null, confidence: null, metricSamples: 0, jobSamples: 0, atCeiling: false, warning: null,
    };
  }

  let cpuAdvice: RightSizingAdvice["cpu"];
  if (throttledJobs > 0 || throttledSeconds >= 5) {
    const effectiveCpu = currentCpu ?? maxCpu;
    const atCeiling = maxCpu !== null && effectiveCpu !== null && effectiveCpu >= maxCpu;
    let recommendedMillis: number | null = null;
    let warning: string;
    if (atCeiling) {
      const ceilingCores = Number((maxCpu! / 1000).toFixed(2));
      warning = `CPU throttling detected (${throttledJobs} throttled job${throttledJobs === 1 ? "" : "s"}, ${throttledSeconds.toFixed(1)}s throttled in runner telemetry). This pool is already at the Bunny pod maximum CPU (${ceilingCores} cores); consider splitting jobs or reducing per-job concurrency.`;
    } else {
      const base = Math.max(currentCpu ?? 0, input.cpu?.peak ?? 0);
      let target = base > 0 ? Math.ceil(base * 1.25 / 100) * 100 : 1000;
      if (currentCpu !== null && target <= currentCpu) target = Math.ceil((currentCpu + 500) / 100) * 100;
      recommendedMillis = clampCpu(target);
      warning = `CPU throttling detected (${throttledJobs} throttled job${throttledJobs === 1 ? "" : "s"}, ${throttledSeconds.toFixed(1)}s throttled in runner telemetry). Raise CPU cores instead of shrinking.`;
    }
    cpuAdvice = {
      status: "cpu-throttled",
      peakMillis: input.cpu ? Math.ceil(input.cpu.peak) : null,
      metricPeakMillis: input.cpu?.metricPeak != null ? Math.ceil(input.cpu.metricPeak) : null,
      currentMillis: currentCpu,
      recommendedMillis,
      headroomPercent: currentCpu && input.cpu?.metricPeak != null ? Math.round((1 - input.cpu.metricPeak / currentCpu) * 100) : null,
      confidence: input.cpu?.confidence ?? "partial",
      metricSamples: input.cpu?.metricSamples ?? 0,
      jobSamples: input.cpu?.jobSamples || (input.insights?.jobCount ?? 0),
      atCeiling,
      warning,
    };
  } else if (input.cpu && input.cpu.metricPeak !== null && input.cpu.metricSuggested !== null) {
    const metricTargetMillis = clampCpu(input.cpu.metricSuggested);
    const telemetryVeto = input.cpu.peak > metricTargetMillis;
    const recommendedMillis = telemetryVeto ? clampCpu(input.cpu.suggested) : metricTargetMillis;
    const headroomPercent = currentCpu && currentCpu > 0 ? Math.round((1 - input.cpu.peak / currentCpu) * 100) : null;
    const status: CpuSizingStatus = telemetryVeto
      ? "advisory-only"
      : currentCpu !== null && metricTargetMillis < currentCpu
        ? "over-provisioned"
        : currentCpu !== null && metricTargetMillis > currentCpu
          ? "under-provisioned"
          : "right-sized";
    cpuAdvice = {
      status,
      peakMillis: Math.ceil(input.cpu.peak),
      metricPeakMillis: Math.ceil(input.cpu.metricPeak),
      currentMillis: currentCpu,
      recommendedMillis,
      headroomPercent,
      confidence: input.cpu.confidence,
      metricSamples: input.cpu.metricSamples,
      jobSamples: input.cpu.jobSamples,
      atCeiling: false,
      warning: null,
    };
  } else if (input.cpu) {
    cpuAdvice = {
      status: "advisory-only",
      peakMillis: Math.ceil(input.cpu.peak),
      metricPeakMillis: null,
      currentMillis: currentCpu,
      recommendedMillis: clampCpu(input.cpu.suggested),
      headroomPercent: null,
      confidence: input.cpu.confidence,
      metricSamples: 0,
      jobSamples: input.cpu.jobSamples,
      atCeiling: false,
      warning: null,
    };
  } else {
    cpuAdvice = {
      status: "insufficient", peakMillis: null, metricPeakMillis: null, currentMillis: currentCpu, recommendedMillis: null,
      headroomPercent: null, confidence: null, metricSamples: 0, jobSamples: 0, atCeiling: false, warning: null,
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
  scalingMode?: PoolScalingMode;
  effectiveOperatingMaximum?: number;
  power?: { off: boolean; remaining: number };
  control?: { policyNotice?: { issues: readonly string[] } };
}

export interface ScaleToZeroMetrics {
  spendUsd: number | null;
  idleWasteUsd: number | null;
  busyCostUsd?: number | null;
  passedJobs?: number | null;
  failedJobs?: number | null;
  scalingSummary?: string;
}

export type ScaleToZeroActionState =
  | { readonly kind: "action"; readonly label: "Scale to zero when idle"; readonly detail: "after 2 min idle" }
  | {
    readonly kind: "status";
    readonly reason: "already-scale-to-zero" | "maximum-zero" | "no-idle-data" | "no-idle-waste";
    readonly text: string;
  };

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
  scaleToZeroAction?: ScaleToZeroActionState;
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
  if (pool.scalingMode === "invalid" || issues?.includes("invalid-scaling-policy")) return "Invalid policy";
  if (pool.scalingMode === null || issues?.includes("missing-scaling-policy")) return "No policy";
  if (pool.scalingMode === "queue") {
    if (pool.desired === 0 && (pool.observed ?? 0) === 0) return "Scale-to-zero (idle)";
    if (pool.desired !== null && pool.desired !== undefined) return `Scale-to-zero (target ${pool.desired})`;
    return "Scale-to-zero";
  }
  if (pool.scalingMode === undefined && pool.desired === 0 && (pool.observed ?? 0) === 0) return "Scale-to-zero (idle)";
  if (pool.desired !== null && pool.desired !== undefined) return `Active (target ${pool.desired})`;
  return "Observed";
}

/** Decide whether a pool should offer the Scale to zero when idle action or plain-language status text. */
export function evaluateScaleToZeroAction(
  pool: Pick<PoolLeaderboardInput, "scalingMode" | "effectiveOperatingMaximum" | "desired" | "observed" | "power" | "control">,
  metrics: ScaleToZeroMetrics,
): ScaleToZeroActionState {
  const issues = pool.control?.policyNotice?.issues;
  const missingOrInvalidPolicy = pool.scalingMode === null || pool.scalingMode === "invalid" ||
    Boolean(issues?.includes("missing-scaling-policy") || issues?.includes("invalid-scaling-policy"));

  const alreadyScaleToZero = pool.scalingMode === "queue" || (
    pool.scalingMode === undefined && (
      metrics.scalingSummary?.startsWith("Scale-to-zero") ||
      (!pool.power?.off && !missingOrInvalidPolicy && pool.desired === 0 && (pool.observed ?? 0) === 0)
    )
  );
  if (alreadyScaleToZero) {
    return { kind: "status", reason: "already-scale-to-zero", text: "Already scales to zero" };
  }

  const maximumZero = (pool.effectiveOperatingMaximum !== undefined && pool.effectiveOperatingMaximum < 1) ||
    (pool.effectiveOperatingMaximum === undefined && Boolean(issues?.includes("missing-pool-ceiling")));
  if (maximumZero) {
    return { kind: "status", reason: "maximum-zero", text: "Set maximum runners first" };
  }

  const idleWaste = metrics.idleWasteUsd;
  if (idleWaste === null || !Number.isFinite(idleWaste)) {
    return { kind: "status", reason: "no-idle-data", text: "No idle data yet" };
  }

  if (idleWaste <= 0) {
    const hasObservedUsage =
      (metrics.spendUsd !== null && Number.isFinite(metrics.spendUsd) && metrics.spendUsd > 0) ||
      (metrics.busyCostUsd !== undefined && metrics.busyCostUsd !== null && Number.isFinite(metrics.busyCostUsd) && metrics.busyCostUsd > 0) ||
      ((metrics.passedJobs ?? 0) + (metrics.failedJobs ?? 0) > 0);
    if (hasObservedUsage) {
      return { kind: "status", reason: "no-idle-waste", text: "No idle waste" };
    }
    return { kind: "status", reason: "no-idle-data", text: "No idle data yet" };
  }

  return { kind: "action", label: "Scale to zero when idle", detail: "after 2 min idle" };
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
    const scalingSummary = describePoolScaling(pool);

    return {
      poolId: pool.id,
      poolName: pool.name,
      region: pool.region,
      scalingSummary,
      spendUsd,
      idleWasteUsd,
      busyCostUsd,
      idlePercent,
      passedJobs,
      failedJobs,
      costPerJobUsd,
      costPerBuildMinuteUsd,
      scaleToZeroAction: evaluateScaleToZeroAction(pool, {
        spendUsd,
        idleWasteUsd,
        busyCostUsd,
        passedJobs,
        failedJobs,
        scalingSummary,
      }),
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

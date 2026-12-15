import { expect, test } from "bun:test";
import type { AnalyticsResponse } from "../../packages/metrics/analytics.ts";
import {
  buildPoolLeaderboard, costPerPass, evaluateRightSizing, evaluateScaleToZeroAction, idleSpend, sizing, suggestedCooldown,
} from "./savings-model.ts";
import { activeRateCard } from "./usage-model.ts";

function series(width: number, values: (number | null)[]): AnalyticsResponse {
  return {
    from: 0, to: width * values.length, width, rateCardMissing: false, previous: null, events: [], moreEvents: false,
    current: [{ id: "*", label: "Fleet", points: values.map((value, i) => ({
      value, at: width * i, to: width * (i + 1), samples: value === null ? 0 : 1,
    })) }],
  };
}

test("match whole hourly price buckets to both half-hour job counts and keep zero distinct from unknown", () => {
  expect(costPerPass(series(60, [9, 12]), series(30, [2, 1, null, 6]))).toEqual({ amount: 3, buckets: 1, count: 3 });
  expect(costPerPass(series(60, [9]), series(30, [0, 0]))).toBeNull();
  expect(idleSpend(series(60, [null]))).toBeNull();
  expect(idleSpend(series(60, [0]))?.amount).toBe(0);
});

test("idle coverage counts measured zeroes and leaves missing hours out of the estimate", () => {
  const idle = series(60, [2, null, 0, 3]);
  expect(idleSpend(idle)).toEqual({ amount: 5, buckets: 3, expected: 4 });
  idle.current[0]!.points.splice(1, 1);
  expect(idleSpend(idle)).toEqual({ amount: 5, buckets: 3, expected: 4 });
  expect(idleSpend({ ...idle, rateCardMissing: true })).toBeNull();
});

test("sizing handles long-lived pools with high confidence and ephemeral/limited pools with partial confidence", () => {
  const runners = [{ id: "*" }];
  // Zero peaks or unavailable runner inventory still return null.
  expect(sizing(series(60, [0, 0, 0, 0, 0, 0]), runners, 1024, 64)).toBeNull();
  expect(sizing(series(60, [1, 1, 1, 1, 1, 2]), null, 1024, 64)).toBeNull();

  // Dense >=6 intervals with all active runners measured yields high confidence and pure metricSamples.
  const pool = series(60, [1, 1, 1, 1, 1, 2]);
  expect(sizing(pool, runners, 1024, 64)).toEqual({
    peak: 2048, metricPeak: 2048, suggested: 2560, metricSuggested: 2560,
    metricSamples: 6, jobSamples: 0, measuredRunners: 1, confidence: "high", source: "metrics",
  });

  // Short-lived ephemeral runner (<6 intervals) still produces a recommendation with partial confidence.
  const ephemeral = series(60, [1.5, 2, null]);
  expect(sizing(ephemeral, [], 1024, 64)).toEqual({
    peak: 2048, metricPeak: 2048, suggested: 2560, metricSuggested: 2560,
    metricSamples: 2, jobSamples: 0, measuredRunners: 1, confidence: "partial", source: "metrics",
  });

  // Newly started runner not yet in measuredIds or missingRunners downgrades confidence to partial instead of returning null.
  expect(sizing({ ...pool, missingRunners: true }, runners, 1024, 64)?.confidence).toBe("partial");
  expect(sizing(pool, [...runners, { id: "new-runner" }], 1024, 64)?.confidence).toBe("partial");
  expect(sizing(pool, runners, 1024, 64, { seriesLimited: true })?.confidence).toBe("partial");

  // Runner-reported job telemetry peak provides advisory sizing with null metricPeak and separate jobSamples.
  expect(sizing(undefined, [], 1024, 64, { telemetryPeak: 1500, telemetryJobs: 8 })).toEqual({
    peak: 1500, metricPeak: null, suggested: 1920, metricSuggested: null,
    metricSamples: 0, jobSamples: 8, measuredRunners: 0, confidence: "partial", source: "job-telemetry",
  });

  // Combined mode keeps metricPeak/metricSamples separate from telemetry peak/jobSamples.
  expect(sizing(pool, runners, 1024, 64, { telemetryPeak: 3000, telemetryJobs: 4 })).toEqual({
    peak: 3000, metricPeak: 2048, suggested: 3776, metricSuggested: 2560,
    metricSamples: 6, jobSamples: 4, measuredRunners: 1, confidence: "high", source: "combined",
  });
});

test("evaluateRightSizing enforces trust boundaries, OOM/throttling guardrails, and pod-ceiling handling", () => {
  const cpuPeak = {
    peak: 800, metricPeak: 800, suggested: 1000, metricSuggested: 1000,
    metricSamples: 12, jobSamples: 0, measuredRunners: 1, confidence: "high" as const, source: "metrics" as const,
  };
  const ramPeak = {
    peak: 1024, metricPeak: 1024, suggested: 1280, metricSuggested: 1280,
    metricSamples: 12, jobSamples: 0, measuredRunners: 1, confidence: "high" as const, source: "metrics" as const,
  };

  // Over-provisioned pool with clean telemetry recommends shrinking and estimates monthly envelope savings from Bunny metrics.
  const over = evaluateRightSizing({
    cpu: cpuPeak,
    ram: ramPeak,
    limits: { cpuMillis: 4000, memoryMiB: 4096 },
    rateCard: { cpuCoreHour: 20_000, ramBlockHour: 1_000 },
    monthlyRunnerHours: 100,
  });
  expect(over.cpu).toMatchObject({ status: "over-provisioned", recommendedMillis: 1000, headroomPercent: 80, atCeiling: false, warning: null });
  expect(over.ram).toMatchObject({ status: "over-provisioned", recommendedMiB: 1280, headroomPercent: 75, atCeiling: false, warning: null });
  // Saved 3 cores * $0.02 * 100h = $6.00 + saved 44 blocks (64-20) * $0.001 * 100h = $4.40 -> $10.40 = 10_400_000.
  expect(over.estimatedMonthlySavingsMicrodollars).toBe(10_400_000);

  // Runner-reported job telemetry alone (no Bunny metric buckets) NEVER classifies as over-provisioned or estimates dollar savings.
  const telemetryOnly = evaluateRightSizing({
    cpu: {
      peak: 500, metricPeak: null, suggested: 700, metricSuggested: null,
      metricSamples: 0, jobSamples: 6, measuredRunners: 0, confidence: "partial", source: "job-telemetry",
    },
    ram: {
      peak: 512, metricPeak: null, suggested: 640, metricSuggested: null,
      metricSamples: 0, jobSamples: 6, measuredRunners: 0, confidence: "partial", source: "job-telemetry",
    },
    limits: { cpuMillis: 4000, memoryMiB: 4096 },
    rateCard: { cpuCoreHour: 20_000, ramBlockHour: 1_000 },
    monthlyRunnerHours: 100,
  });
  expect(telemetryOnly.cpu.status).toBe("advisory-only");
  expect(telemetryOnly.ram.status).toBe("advisory-only");
  expect(telemetryOnly.estimatedMonthlySavingsMicrodollars).toBeNull();

  // OOM kills NEVER recommend shrinking RAM, and CPU throttling NEVER recommends shrinking CPU.
  const riskyInsights = {
    poolId: "pool-a", jobCount: 10, maxPeakMemoryBytes: 1800 * 1024 * 1024, p95PeakMemoryBytes: 1500 * 1024 * 1024,
    avgCpuCores: 1.2, maxCpuCores: 1.9, oomKills: 2, throttledSeconds: 8.5, throttledJobs: 3,
    avgCheckoutSeconds: 4, avgArtifactSeconds: 2, maxDiskGrowthBytes: 1024,
  };
  const risky = evaluateRightSizing({
    cpu: cpuPeak,
    ram: ramPeak,
    limits: { cpuMillis: 2000, memoryMiB: 2048 },
    podCeiling: { cpuMillis: 8000, memoryBytes: 32 * 1024 ** 3 },
    insights: riskyInsights,
    rateCard: { cpuCoreHour: 20_000, ramBlockHour: 1_000 },
    monthlyRunnerHours: 100,
  });
  expect(risky.ram).toMatchObject({ status: "oom-risk", atCeiling: false });
  expect(risky.ram.recommendedMiB).toBeGreaterThan(2048);
  expect(risky.ram.warning).toContain("OOM risk");
  expect(risky.cpu).toMatchObject({ status: "cpu-throttled", atCeiling: false });
  expect(risky.cpu.recommendedMillis).toBeGreaterThan(2000);
  expect(risky.cpu.warning).toContain("CPU throttling");
  expect(risky.estimatedMonthlySavingsMicrodollars).toBeNull();

  // When already at Bunny pod ceiling (explicitly or via unset limits), emit atCeiling with null target instead of recommending same value.
  const atCeiling = evaluateRightSizing({
    cpu: cpuPeak,
    ram: ramPeak,
    limits: undefined,
    podCeiling: { cpuMillis: 4000, memoryBytes: 8 * 1024 ** 3 },
    insights: riskyInsights,
  });
  expect(atCeiling.ram).toMatchObject({ status: "oom-risk", atCeiling: true, recommendedMiB: null });
  expect(atCeiling.ram.warning).toContain("already at the Bunny pod maximum memory");
  expect(atCeiling.cpu).toMatchObject({ status: "cpu-throttled", atCeiling: true, recommendedMillis: null });
  expect(atCeiling.cpu.warning).toContain("already at the Bunny pod maximum CPU");
});

test("evaluateScaleToZeroAction enforces visibility rules across scaling modes, maximums, and idle metrics", () => {
  // Actionable: observed idle waste > 0, not on queue mode, runner maximum >= 1.
  expect(evaluateScaleToZeroAction(
    { scalingMode: "fixed", effectiveOperatingMaximum: 3, desired: 3, observed: 3 },
    { spendUsd: 12, idleWasteUsd: 8, busyCostUsd: 4, passedJobs: 3, failedJobs: 0 },
  )).toEqual({ kind: "action", label: "Scale to zero when idle", detail: "after 2 min idle" });

  expect(evaluateScaleToZeroAction(
    { scalingMode: "activity", effectiveOperatingMaximum: 2, desired: 1, observed: 1 },
    { spendUsd: 6, idleWasteUsd: 1.5, busyCostUsd: 4.5 },
  )).toEqual({ kind: "action", label: "Scale to zero when idle", detail: "after 2 min idle" });

  // Already scales to zero: queue mode never renders an action button, even when busy or with historical idle waste.
  expect(evaluateScaleToZeroAction(
    { scalingMode: "queue", effectiveOperatingMaximum: 4, desired: 2, observed: 2 },
    { spendUsd: 10, idleWasteUsd: 1.25, busyCostUsd: 8.75 },
  )).toEqual({ kind: "status", reason: "already-scale-to-zero", text: "Already scales to zero" });

  expect(evaluateScaleToZeroAction(
    { scalingMode: "queue", effectiveOperatingMaximum: 0, desired: 0, observed: 0 },
    { spendUsd: null, idleWasteUsd: null },
  )).toEqual({ kind: "status", reason: "already-scale-to-zero", text: "Already scales to zero" });

  // Maximum runners is 0 (no policy or fixed policy): cannot apply busyTarget >= 1.
  expect(evaluateScaleToZeroAction(
    { scalingMode: null, effectiveOperatingMaximum: 0 },
    { spendUsd: null, idleWasteUsd: null },
  )).toEqual({ kind: "status", reason: "maximum-zero", text: "Set maximum runners first" });

  expect(evaluateScaleToZeroAction(
    { scalingMode: "fixed", effectiveOperatingMaximum: 0 },
    { spendUsd: 9, idleWasteUsd: 5 },
  )).toEqual({ kind: "status", reason: "maximum-zero", text: "Set maximum runners first" });

  expect(evaluateScaleToZeroAction(
    { control: { policyNotice: { issues: ["missing-scaling-policy", "missing-pool-ceiling"] } } },
    { spendUsd: null, idleWasteUsd: null },
  )).toEqual({ kind: "status", reason: "maximum-zero", text: "Set maximum runners first" });

  // No spend / no observed idle measurements yet -> "No idle data yet".
  expect(evaluateScaleToZeroAction(
    { scalingMode: "fixed", effectiveOperatingMaximum: 2 },
    { spendUsd: null, idleWasteUsd: null },
  )).toEqual({ kind: "status", reason: "no-idle-data", text: "No idle data yet" });

  expect(evaluateScaleToZeroAction(
    { scalingMode: "fixed", effectiveOperatingMaximum: 2 },
    { spendUsd: 0, idleWasteUsd: 0, busyCostUsd: 0, passedJobs: 0, failedJobs: 0 },
  )).toEqual({ kind: "status", reason: "no-idle-data", text: "No idle data yet" });

  // Observed usage with zero idle waste -> "No idle waste".
  expect(evaluateScaleToZeroAction(
    { scalingMode: "fixed", effectiveOperatingMaximum: 2 },
    { spendUsd: 6, idleWasteUsd: 0, busyCostUsd: 6, passedJobs: 12, failedJobs: 0 },
  )).toEqual({ kind: "status", reason: "no-idle-waste", text: "No idle waste" });
});

test("buildPoolLeaderboard sorts pools by idle waste descending and handles partial analytics", () => {
  const poolSeries = (entries: Array<[string, number[]]>) => ({
    from: 0, to: 3600_000, width: 3600_000, rateCardMissing: false, previous: null, events: [], moreEvents: false,
    current: entries.map(([id, vals]) => ({
      id, label: id, points: vals.map((value, i) => ({ at: i * 3600_000, value, samples: 1 })),
    })),
  });
  const pools = [
    { id: "pool-lean", name: "Lean", region: "DE", desired: 0, observed: 0, scalingMode: "queue" as const, effectiveOperatingMaximum: 3 },
    { id: "pool-idle", name: "Idle Heavy", region: "NY", desired: 3, observed: 3, scalingMode: "fixed" as const, effectiveOperatingMaximum: 3 },
    { id: "pool-empty", name: "Unused", region: "SG", power: { off: true, remaining: 0 }, scalingMode: "fixed" as const, effectiveOperatingMaximum: 2 },
  ];
  const rows = buildPoolLeaderboard(pools, {
    cost: poolSeries([["pool-lean", [4]], ["pool-idle", [10]]]),
    idleCost: poolSeries([["pool-lean", [0.5]], ["pool-idle", [7.5]]]),
    busyCost: poolSeries([["pool-lean", [3.5]], ["pool-idle", [2.5]]]),
    passed: poolSeries([["pool-lean", [8]], ["pool-idle", [2]]]),
    failed: poolSeries([["pool-lean", [0]], ["pool-idle", [2]]]),
    perBuildMinute: poolSeries([["pool-lean", [0.02]], ["pool-idle", [0.15]]]),
  });
  expect(rows.map((r) => r.poolId)).toEqual(["pool-idle", "pool-lean", "pool-empty"]);
  expect(rows[0]).toMatchObject({
    spendUsd: 10, idleWasteUsd: 7.5, idlePercent: 75, passedJobs: 2, failedJobs: 2,
    costPerJobUsd: 2.5, costPerBuildMinuteUsd: 0.15, scalingSummary: "Active (target 3)",
    scaleToZeroAction: { kind: "action", label: "Scale to zero when idle", detail: "after 2 min idle" },
  });
  expect(rows[1]).toMatchObject({
    spendUsd: 4, idleWasteUsd: 0.5, idlePercent: 13, costPerJobUsd: 0.5, scalingSummary: "Scale-to-zero (idle)",
    scaleToZeroAction: { kind: "status", reason: "already-scale-to-zero", text: "Already scales to zero" },
  });
  expect(rows[2]).toMatchObject({
    spendUsd: null, idleWasteUsd: null, scalingSummary: "Powered off",
    scaleToZeroAction: { kind: "status", reason: "no-idle-data", text: "No idle data yet" },
  });
});

test("the rate comparison uses the current saved rate, including free egress", () => {
  const cards = [{ effectiveFrom: 10, egressGb: 0 }, { effectiveFrom: 20, egressGb: 25_000 }];
  expect(activeRateCard(cards, 9)).toBeUndefined();
  expect(activeRateCard(cards, 19)?.egressGb).toBe(0);
  expect(activeRateCard(cards, 20)?.egressGb).toBe(25_000);
});

test("a cooldown recommendation requires several observed gaps and never bridges missing activity", () => {
  expect(suggestedCooldown(series(300_000, [1, 0, 1, 0, 1, null, 1]))).toBeNull();
  expect(suggestedCooldown(series(300_000, [1, 0, 1, 0, 1, 0, 0, 1]))).toBe(10);
  // Gaps of 5, 5, 10 and 10 minutes give 7.5 + 5, rounded up for a whole-minute policy.
  expect(suggestedCooldown(series(300_000, [1, 0, 1, 0, 1, 0, 0, 1, 0, 0, 1]))).toBe(13);
});

test("evaluateRightSizing vetoes over-provisioned shrink and savings when runner telemetry peaks above metric target", () => {
  const cpu = sizing(series(1_800_000, [0.8, 0.8]), [{ id: "r1" }], 1000, 100, {
    telemetryPeak: 3000, telemetryJobs: 5,
  });
  const ram = sizing(series(1_800_000, [512 * 1024 * 1024]), [{ id: "r1" }], 1 / (1024 * 1024), 64, {
    telemetryPeak: 3072, telemetryJobs: 5,
  });
  const advice = evaluateRightSizing({
    cpu, ram,
    limits: { cpuMillis: 4000, memoryMiB: 4096 },
    podCeiling: { cpuMillis: 8000, memoryBytes: 16 * 1024 ** 3 },
    rateCard: { cpuCoreHour: 20_000, ramBlockHour: 500 },
    monthlyRunnerHours: 100,
  });
  expect(advice.cpu.status).toBe("advisory-only");
  expect(advice.cpu.recommendedMillis).toBeGreaterThanOrEqual(3000);
  expect(advice.ram.status).toBe("advisory-only");
  expect(advice.ram.recommendedMiB).toBeGreaterThanOrEqual(3072);
  expect(advice.estimatedMonthlySavingsMicrodollars).toBeNull();
});

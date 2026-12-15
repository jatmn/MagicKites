import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Pool } from "./fleet-model.ts";
import { queries } from "./queries.ts";
import Savings, {
  PoolEfficiencyLeaderboard, RunnerSizing, planSavingsRefresh, projectMonthlyRunnerHours, runScaleToZeroApply,
} from "./savings.tsx";
import { buildPoolLeaderboard } from "./savings-model.ts";
import type { UsageResponse } from "./usage.tsx";
import type { PoolJobInsightsView } from "./usage-model.ts";

const queryKey = ["savings", "/v1/analytics?range=7d&group=runner&metrics=cpuPeak,ramPeak&pool=pool-a"];
const empty = { reports: {}, seriesLimited: [], events: [], moreEvents: false };
const render = (runners: [] | null) => renderToStaticMarkup(<RunnerSizing poolId="pool-a" runners={runners} />);

afterEach(() => {
  queries.removeQueries({ queryKey, exact: true });
});

test("only an observed pool mounts the sizing query, even when the runner list is empty", () => {
  const paused = render(null);
  expect(paused).toContain("current runner list is unavailable");
  expect(paused).not.toContain("Insufficient");
  expect(queries.getQueryState(queryKey)).toBeUndefined();

  expect(render([])).toContain("Reading runner peaks");
  expect(queries.getQueryState(queryKey)).toBeDefined();
  queries.setQueryData(queryKey, empty);
  const observed = render([]);
  expect(observed).toContain("Insufficient CPU samples");
  expect(observed).toContain("Insufficient memory samples");
  expect(observed).not.toContain("retired runners");
});

test("historical peaks and retry are available only while the pool is observed", async () => {
  const points = Array.from({ length: 6 }, (_, at) => ({ at, value: 1, samples: 1 }));
  const cpuPeak = {
    from: 0, to: 6, width: 1, rateCardMissing: false, previous: null, events: [], moreEvents: false,
    current: [{ id: "retired", label: "Retired runner", points }],
  };
  queries.setQueryData(queryKey, { ...empty, reports: { cpuPeak } });
  // Keep the failed refresh cached until the server render, which has no mounted observers.
  await expect(queries.fetchQuery({
    queryKey, gcTime: Infinity, queryFn: async () => { throw new Error("offline"); },
  })).rejects.toThrow("offline");

  const paused = render(null);
  expect(paused).toContain("current runner list is unavailable");
  expect(paused).not.toContain("CPU peaked");
  expect(paused).not.toContain("Retry");
  const observed = render([]);
  expect(observed).toContain("Retry");
  expect(observed).toContain("peaks from retired runners");
  expect(observed).toContain("CPU peaked at 1000 mCPU");
  expect(observed).toContain("Insufficient memory samples");
});

test("ephemeral pools with sparse samples or seriesLimited still size with partial confidence and job telemetry guardrails", () => {
  // Sparse ephemeral runner (only 2 intervals) + seriesLimited -> still renders recommendation with Partial badge.
  const sparsePeak = {
    from: 0, to: 2, width: 1, rateCardMissing: false, previous: null, events: [], moreEvents: false,
    current: [{ id: "ephemeral-1", label: "Ephemeral", points: [{ at: 0, value: 0.8, samples: 1 }, { at: 1, value: 1.0, samples: 1 }] }],
  };
  queries.setQueryData(queryKey, {
    ...empty,
    seriesLimited: ["cpuPeak"],
    reports: { cpuPeak: sparsePeak, ramPeak: sparsePeak },
  });

  const insights: PoolJobInsightsView = {
    poolId: "pool-a", jobCount: 5, maxPeakMemoryBytes: 1536 * 1024 * 1024, p95PeakMemoryBytes: 1280 * 1024 * 1024,
    avgCpuCores: 0.9, maxCpuCores: 1.2, oomKills: 2, throttledSeconds: 6.4, throttledJobs: 2,
    avgCheckoutSeconds: 3, avgArtifactSeconds: 2, maxDiskGrowthBytes: 1024,
  };
  const riskyHtml = renderToStaticMarkup(
    <RunnerSizing poolId="pool-a" runners={[]} resourceLimits={{ cpuMillis: 2000, memoryMiB: 2048 }} jobInsights={insights} />,
  );
  expect(riskyHtml).toContain("Partial · 2 buckets · 5 jobs");
  expect(riskyHtml).toContain("OOM risk");
  expect(riskyHtml).toContain("Do not shrink memory");
  expect(riskyHtml).toContain("CPU throttling detected");
  expect(riskyHtml).toContain("Consider raising CPU");

  // When already at Bunny pod ceiling, renders ceiling-specific guidance instead of suggesting raising to the same value.
  const ceilingHtml = renderToStaticMarkup(
    <RunnerSizing poolId="pool-a" runners={[]} podCeiling={{ cpuMillis: 4000, memoryBytes: 8 * 1024 ** 3 }} jobInsights={insights} />,
  );
  expect(ceilingHtml).toContain("Already at the Bunny pod maximum CPU");
  expect(ceilingHtml).toContain("Already at the Bunny pod maximum memory");
  expect(ceilingHtml).not.toContain("Consider raising CPU");

  // Clean telemetry on an over-provisioned pool shows headroom and estimated monthly savings from Bunny metric buckets.
  const cleanHtml = renderToStaticMarkup(
    <RunnerSizing
      poolId="pool-a"
      runners={[]}
      resourceLimits={{ cpuMillis: 4000, memoryMiB: 4096 }}
      rateCard={{ cpuCoreHour: 20_000, ramBlockHour: 1_000 }}
      monthlyRunnerHours={100}
    />,
  );
  expect(cleanHtml).toContain("Partial · 2 buckets");
  expect(cleanHtml).toContain("75% headroom");
  expect(cleanHtml).toContain("Estimated envelope reduction");
});

test("PoolEfficiencyLeaderboard renders plain-language scale-to-zero action only on eligible idle-waste pools", () => {
  const poolSeries = (entries: Array<[string, number[]]>) => ({
    from: 0, to: 3600_000, width: 3600_000, rateCardMissing: false, previous: null, events: [], moreEvents: false,
    current: entries.map(([id, vals]) => ({
      id, label: id, points: vals.map((value, i) => ({ at: i * 3600_000, value, samples: 1 })),
    })),
  });
  const pools = [
    { id: "pool-idle", name: "Idle Pool", region: "DE", desired: 3, observed: 3, scalingMode: "fixed", effectiveOperatingMaximum: 3 },
    { id: "pool-lean", name: "Lean Pool", region: "NY", desired: 1, observed: 1, scalingMode: "queue", effectiveOperatingMaximum: 3 },
    { id: "pool-busy-only", name: "Busy Pool", region: "SG", desired: 2, observed: 2, scalingMode: "fixed", effectiveOperatingMaximum: 2 },
    { id: "pool-fresh", name: "Fresh Pool", region: "LA", desired: 1, observed: 0, scalingMode: "fixed", effectiveOperatingMaximum: 2 },
    { id: "pool-unconfigured", name: "Zero Max Pool", region: "UK", desired: null, observed: 0, scalingMode: null, effectiveOperatingMaximum: 0 },
  ] as unknown as Pool[];
  const rows = buildPoolLeaderboard(pools, {
    cost: poolSeries([["pool-idle", [12]], ["pool-lean", [4]], ["pool-busy-only", [6]]]),
    idleCost: poolSeries([["pool-idle", [9]], ["pool-lean", [0.5]], ["pool-busy-only", [0]]]),
    busyCost: poolSeries([["pool-idle", [3]], ["pool-lean", [3.5]], ["pool-busy-only", [6]]]),
    passed: poolSeries([["pool-idle", [4]], ["pool-lean", [8]], ["pool-busy-only", [10]]]),
    failed: poolSeries([["pool-idle", [1]], ["pool-lean", [0]], ["pool-busy-only", [0]]]),
    perBuildMinute: poolSeries([["pool-idle", [0.12]], ["pool-lean", [0.02]], ["pool-busy-only", [0.05]]]),
  });

  const html = renderToStaticMarkup(
    <PoolEfficiencyLeaderboard
      pools={pools}
      rows={rows}
      applyScaleToZero={async () => "ok"}
      onApplyScaleToZero={() => {}}
      openSettings={() => {}}
    />,
  );
  expect(html).toContain("Pool efficiency leaderboard");
  expect(html.toLowerCase()).not.toContain("economy");
  expect(html.indexOf("Idle Pool")).toBeLessThan(html.indexOf("Lean Pool"));
  expect(html).toContain("75% idle");
  expect(html).toContain("4 / 1");
  expect(html).toContain("Settings");

  // Only the eligible idle-waste row renders the Scale to zero when idle button + timeout hint.
  expect(html.match(/Scale to zero when idle/g)?.length).toBe(1);
  expect(html.match(/after 2 min idle/g)?.length).toBe(2); // visible <small> hint + button aria-label

  const rowBlocks = html.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) ?? [];
  const rowFor = (name: string) => rowBlocks.find((tr) => tr.includes(name)) ?? "";
  expect(rowFor("Idle Pool")).toContain("Scale to zero when idle");
  expect(rowFor("Idle Pool")).toContain("after 2 min idle");
  expect(rowFor("Lean Pool")).toContain("Already scales to zero");
  expect(rowFor("Lean Pool")).not.toContain("Scale to zero when idle");
  expect(rowFor("Busy Pool")).toContain("No idle waste");
  expect(rowFor("Busy Pool")).not.toContain("Scale to zero when idle");
  expect(rowFor("Fresh Pool")).toContain("No idle data yet");
  expect(rowFor("Fresh Pool")).not.toContain("Scale to zero when idle");
  expect(rowFor("Zero Max Pool")).toContain("Set maximum runners first");
  expect(rowFor("Zero Max Pool")).not.toContain("Scale to zero when idle");
});

test("Savings single-pool quick action shows Scale to zero when idle only when eligible and omits Economy wording", () => {
  const singlePool = (overrides: Record<string, unknown>) => ({
    id: "pool-a", name: "Pool A", region: "DE", desired: 2, observed: 2,
    runners: null, scalingMode: "fixed", effectiveOperatingMaximum: 2,
    ...overrides,
  }) as unknown as Pool;

  // Without idle data yet, single-pool card shows plain status instead of an action button.
  const noDataHtml = renderToStaticMarkup(
    <Savings pools={[singlePool({})]} applyScaleToZero={async () => "ok"} openSettings={() => {}} />,
  );
  expect(noDataHtml.toLowerCase()).not.toContain("economy");
  expect(noDataHtml).toContain("No idle data yet");
  expect(noDataHtml).not.toContain("Scale to zero when idle");

  // Already on queue mode: shows "Already scales to zero" with no action button.
  const alreadyHtml = renderToStaticMarkup(
    <Savings pools={[singlePool({ scalingMode: "queue" })]} applyScaleToZero={async () => "ok"} openSettings={() => {}} />,
  );
  expect(alreadyHtml.toLowerCase()).not.toContain("economy");
  expect(alreadyHtml).toContain("Already scales to zero");
  expect(alreadyHtml).not.toContain("Scale to zero when idle");

  // No policy + maximum 0: shows "Set maximum runners first" with no action button.
  const zeroMaxHtml = renderToStaticMarkup(
    <Savings pools={[singlePool({ scalingMode: null, effectiveOperatingMaximum: 0 })]} applyScaleToZero={async () => "ok"} openSettings={() => {}} />,
  );
  expect(zeroMaxHtml.toLowerCase()).not.toContain("economy");
  expect(zeroMaxHtml).toContain("Set maximum runners first");
  expect(zeroMaxHtml).not.toContain("Scale to zero when idle");

  // Eligible pool with observed idle waste > 0 renders the Scale to zero when idle action + timeout hint.
  const to = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const poolWeekKey = [
    "savings",
    `/v1/analytics?from=${to - 7 * 86_400_000}&to=${to}&group=pool&metrics=cost,idleCost,busyCost,passed,failed,perJob,perBuildMinute`,
  ];
  const makeSeries = (value: number) => ({
    from: to - 7 * 86_400_000, to, width: 3_600_000, rateCardMissing: false, previous: null, events: [], moreEvents: false,
    current: [{ id: "pool-a", label: "Pool A", points: [{ at: to - 3_600_000, value, samples: 1 }] }],
  });
  queries.setQueryData(poolWeekKey, {
    ...empty,
    reports: { cost: makeSeries(12), idleCost: makeSeries(8), busyCost: makeSeries(4) },
  });
  try {
    const eligibleHtml = renderToStaticMarkup(
      <Savings pools={[singlePool({})]} applyScaleToZero={async () => "ok"} openSettings={() => {}} />,
    );
    expect(eligibleHtml.toLowerCase()).not.toContain("economy");
    expect(eligibleHtml).toContain("Scale to zero when idle");
    expect(eligibleHtml).toContain("after 2 min idle");
  } finally {
    queries.removeQueries({ queryKey: poolWeekKey, exact: true });
  }
});

test("runScaleToZeroApply catches rejections and planSavingsRefresh avoids disabled or duplicate refetches", async () => {
  expect(await runScaleToZeroApply({ name: "Idle Pool" }, async () => "Saved.")).toBe("Saved.");
  expect(await runScaleToZeroApply({ name: "Idle Pool" }, async () => { throw new Error("network down"); }))
    .toBe("Could not save scale-to-zero policy for Idle Pool.");

  // Same hour with no pools: do not force disabled poolWeek refetch.
  expect(planSavingsRefresh(3_600_000, 3_600_000, 0)).toEqual({
    updateTo: null, refetchUsage: true, refetchWeek: true, refetchPoolWeek: false,
  });
  // Same hour with pools: refetch both week and poolWeek.
  expect(planSavingsRefresh(3_600_000, 3_600_000, 2)).toEqual({
    updateTo: null, refetchUsage: true, refetchWeek: true, refetchPoolWeek: true,
  });
  // Hour rolled over: update `to` and let the new query keys fetch instead of refetching stale keys.
  expect(planSavingsRefresh(3_600_000, 7_200_000, 2)).toEqual({
    updateTo: 7_200_000, refetchUsage: true, refetchWeek: false, refetchPoolWeek: false,
  });

  // Monthly runner-hour extrapolation is suppressed whenever forecastUnavailable is non-null.
  const start = Date.UTC(2026, 10, 1);
  const end = Date.UTC(2026, 11, 1);
  const baseUsage = {
    period: { start, end, current: true },
    estimate: {
      through: start + 10 * 86_400_000,
      pools: [{ poolId: "pool-a", runnerHours: 20 }],
      forecastUnavailable: null,
    },
  } as unknown as UsageResponse;
  expect(projectMonthlyRunnerHours(baseUsage, "pool-a")).toBeCloseTo(60, 6);
  expect(projectMonthlyRunnerHours({
    ...baseUsage,
    estimate: { ...baseUsage.estimate, forecastUnavailable: "too-early" },
  }, "pool-a")).toBeNull();
  expect(projectMonthlyRunnerHours({
    ...baseUsage,
    estimate: { ...baseUsage.estimate, forecastUnavailable: "insufficient-coverage" },
  }, "pool-a")).toBeNull();
});

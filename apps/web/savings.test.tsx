import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Pool } from "./fleet-model.ts";
import { queries } from "./queries.ts";
import {
  PoolEfficiencyLeaderboard, RunnerSizing, planSavingsRefresh, projectMonthlyRunnerHours, runEconomyApply,
} from "./savings.tsx";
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
  expect(ceilingHtml).toContain("Already at the Bunny pod CPU ceiling");
  expect(ceilingHtml).toContain("Already at the Bunny pod memory ceiling");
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

test("PoolEfficiencyLeaderboard renders ranked pools with idle waste and direct actions", () => {
  const pools = [
    { id: "pool-idle", name: "Idle Pool", region: "DE" },
    { id: "pool-lean", name: "Lean Pool", region: "NY" },
  ] as unknown as Pool[];
  const html = renderToStaticMarkup(
    <PoolEfficiencyLeaderboard
      pools={pools}
      rows={[
        {
          poolId: "pool-idle", poolName: "Idle Pool", region: "DE", scalingSummary: "Active (target 3)",
          spendUsd: 12, idleWasteUsd: 9, busyCostUsd: 3, idlePercent: 75, passedJobs: 4, failedJobs: 1,
          costPerJobUsd: 2.4, costPerBuildMinuteUsd: 0.12,
        },
        {
          poolId: "pool-lean", poolName: "Lean Pool", region: "NY", scalingSummary: "Scale-to-zero (idle)",
          spendUsd: 4, idleWasteUsd: 0.5, busyCostUsd: 3.5, idlePercent: 13, passedJobs: 8, failedJobs: 0,
          costPerJobUsd: 0.5, costPerBuildMinuteUsd: 0.02,
        },
      ]}
      applyEconomy={async () => "ok"}
      onApplyEconomy={() => {}}
      openSettings={() => {}}
    />,
  );
  expect(html).toContain("Pool efficiency leaderboard");
  expect(html.indexOf("Idle Pool")).toBeLessThan(html.indexOf("Lean Pool"));
  expect(html).toContain("75% idle");
  expect(html).toContain("4 / 1");
  expect(html).toContain("Apply Economy");
  expect(html).toContain("Settings");
});

test("runEconomyApply catches rejections and planSavingsRefresh avoids disabled or duplicate refetches", async () => {
  expect(await runEconomyApply({ name: "Idle Pool" }, async () => "Saved.")).toBe("Saved.");
  expect(await runEconomyApply({ name: "Idle Pool" }, async () => { throw new Error("network down"); }))
    .toBe("Could not apply Economy scaling policy for Idle Pool.");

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

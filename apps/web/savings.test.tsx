import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildTransferDonutOptions,
  RegionalTransferDonut,
  type ChartPalette,
} from "./analytics-chart.tsx";
import type { Pool } from "./fleet-model.ts";
import { queries } from "./queries.ts";
import Savings, {
  PoolEfficiencyLeaderboard,
  RegionalTransferCard,
  RunnerSizing,
  planSavingsRefresh,
  projectMonthlyRunnerHours,
  runScaleToZeroApply,
} from "./savings.tsx";
import {
  LOW_TRANSFER_THRESHOLD_GB,
  buildPoolLeaderboard,
  buildRegionalTransferComparison,
  formatTransferGb,
} from "./savings-model.ts";
import type { UsageResponse } from "./usage.tsx";
import { regionalEgress, type PoolJobInsightsView } from "./usage-model.ts";

const queryKey = [
  "savings",
  "/v1/analytics?range=7d&group=runner&metrics=cpuPeak,ramPeak&pool=pool-a",
];
const empty = { reports: {}, seriesLimited: [], events: [], moreEvents: false };
const render = (runners: [] | null) =>
  renderToStaticMarkup(<RunnerSizing poolId="pool-a" runners={runners} />);

afterEach(() => {
  queries.removeQueries({ queryKey, exact: true });
});

test("only an observed pool mounts the sizing query, even when the runner list is empty", () => {
  const paused = render(null);
  expect(paused).toContain("current runner list is unavailable");
  expect(paused).not.toContain("Insufficient");
  expect(queries.getQueryState(queryKey)).toBeUndefined();

  expect(render([])).toContain("Loading runner usage");
  expect(queries.getQueryState(queryKey)).toBeDefined();
  queries.setQueryData(queryKey, empty);
  const observed = render([]);
  expect(observed).toContain("Not enough CPU readings yet");
  expect(observed).toContain("Not enough memory readings yet");
  expect(observed).not.toContain("finished runners");
});

test("historical peaks and retry are available only while the pool is observed", async () => {
  const points = Array.from({ length: 6 }, (_, at) => ({
    at,
    value: 1,
    samples: 1,
  }));
  const cpuPeak = {
    from: 0,
    to: 6,
    width: 1,
    rateCardMissing: false,
    previous: null,
    events: [],
    moreEvents: false,
    current: [{ id: "retired", label: "Retired runner", points }],
  };
  queries.setQueryData(queryKey, { ...empty, reports: { cpuPeak } });
  // Keep the failed refresh cached until the server render, which has no mounted observers.
  await expect(
    queries.fetchQuery({
      queryKey,
      gcTime: Infinity,
      queryFn: async () => {
        throw new Error("offline");
      },
    }),
  ).rejects.toThrow("offline");

  const paused = render(null);
  expect(paused).toContain("current runner list is unavailable");
  expect(paused).not.toContain("CPU peaked");
  expect(paused).not.toContain("Retry");
  const observed = render([]);
  expect(observed).toContain("Retry");
  expect(observed).toContain("peaks from finished runners");
  expect(observed).toContain("CPU peaked at 1 core");
  expect(observed).toContain("Not enough memory readings yet");
});

test("ephemeral pools with sparse samples or seriesLimited still size with low confidence and job telemetry guardrails", () => {
  // Sparse ephemeral runner (only 2 intervals) + seriesLimited -> still renders recommendation with Low confidence badge.
  const sparsePeak = {
    from: 0,
    to: 2,
    width: 1,
    rateCardMissing: false,
    previous: null,
    events: [],
    moreEvents: false,
    current: [
      {
        id: "ephemeral-1",
        label: "Ephemeral",
        points: [
          { at: 0, value: 0.8, samples: 1 },
          { at: 1, value: 1.0, samples: 1 },
        ],
      },
    ],
  };
  queries.setQueryData(queryKey, {
    ...empty,
    seriesLimited: ["cpuPeak"],
    reports: { cpuPeak: sparsePeak, ramPeak: sparsePeak },
  });

  const insights: PoolJobInsightsView = {
    poolId: "pool-a",
    jobCount: 5,
    maxPeakMemoryBytes: 1536 * 1024 * 1024,
    p95PeakMemoryBytes: 1280 * 1024 * 1024,
    avgCpuCores: 0.9,
    maxCpuCores: 1.2,
    oomKills: 2,
    throttledSeconds: 6.4,
    throttledJobs: 2,
    avgCheckoutSeconds: 3,
    avgArtifactSeconds: 2,
    maxDiskGrowthBytes: 1024,
  };
  const riskyHtml = renderToStaticMarkup(
    <RunnerSizing
      poolId="pool-a"
      runners={[]}
      resourceLimits={{ cpuMillis: 2000, memoryMiB: 2048 }}
      jobInsights={insights}
    />,
  );
  expect(riskyHtml).toContain("Low confidence · 2 readings · 5 jobs");
  expect(riskyHtml).toContain("Memory may run out");
  expect(riskyHtml).toContain("Don&#x27;t shrink memory");
  expect(riskyHtml).toContain("CPU is the limit");
  expect(riskyHtml).toContain("Consider raising CPU");

  // When already at Bunny runner ceiling, renders ceiling-specific guidance instead of suggesting raising to the same value.
  const ceilingHtml = renderToStaticMarkup(
    <RunnerSizing
      poolId="pool-a"
      runners={[]}
      podCeiling={{ cpuMillis: 4000, memoryBytes: 8 * 1024 ** 3 }}
      jobInsights={insights}
    />,
  );
  expect(ceilingHtml).toContain("Already at Bunny&#x27;s maximum CPU");
  expect(ceilingHtml).toContain("Already at Bunny&#x27;s maximum memory");
  expect(ceilingHtml).not.toContain("Consider raising CPU");

  // Clean telemetry on an over-provisioned pool shows spare capacity and estimated monthly savings.
  const cleanHtml = renderToStaticMarkup(
    <RunnerSizing
      poolId="pool-a"
      runners={[]}
      resourceLimits={{ cpuMillis: 4000, memoryMiB: 4096 }}
      rateCard={{ cpuCoreHour: 20_000, ramBlockHour: 1_000 }}
      monthlyRunnerHours={100}
    />,
  );
  expect(cleanHtml).toContain("Low confidence · 2 readings");
  expect(cleanHtml).toContain("75% spare");
  expect(cleanHtml).toContain("You could save up to");
});

test("PoolEfficiencyLeaderboard renders plain-language scale-to-zero action only on eligible idle-waste pools", () => {
  const poolSeries = (entries: Array<[string, number[]]>) => ({
    from: 0,
    to: 3600_000,
    width: 3600_000,
    rateCardMissing: false,
    previous: null,
    events: [],
    moreEvents: false,
    current: entries.map(([id, vals]) => ({
      id,
      label: id,
      points: vals.map((value, i) => ({ at: i * 3600_000, value, samples: 1 })),
    })),
  });
  const pools = [
    {
      id: "pool-idle",
      name: "Idle Pool",
      region: "DE",
      desired: 3,
      observed: 3,
      scalingMode: "fixed",
      effectiveOperatingMaximum: 3,
    },
    {
      id: "pool-lean",
      name: "Lean Pool",
      region: "NY",
      desired: 1,
      observed: 1,
      scalingMode: "queue",
      effectiveOperatingMaximum: 3,
    },
    {
      id: "pool-busy-only",
      name: "Busy Pool",
      region: "SG",
      desired: 2,
      observed: 2,
      scalingMode: "fixed",
      effectiveOperatingMaximum: 2,
    },
    {
      id: "pool-fresh",
      name: "Fresh Pool",
      region: "LA",
      desired: 1,
      observed: 0,
      scalingMode: "fixed",
      effectiveOperatingMaximum: 2,
    },
    {
      id: "pool-unconfigured",
      name: "Zero Max Pool",
      region: "UK",
      desired: null,
      observed: 0,
      scalingMode: null,
      effectiveOperatingMaximum: 0,
    },
  ] as unknown as Pool[];
  const rows = buildPoolLeaderboard(pools, {
    cost: poolSeries([
      ["pool-idle", [12]],
      ["pool-lean", [4]],
      ["pool-busy-only", [6]],
    ]),
    idleCost: poolSeries([
      ["pool-idle", [9]],
      ["pool-lean", [0.5]],
      ["pool-busy-only", [0]],
    ]),
    busyCost: poolSeries([
      ["pool-idle", [3]],
      ["pool-lean", [3.5]],
      ["pool-busy-only", [6]],
    ]),
    passed: poolSeries([
      ["pool-idle", [4]],
      ["pool-lean", [8]],
      ["pool-busy-only", [10]],
    ]),
    failed: poolSeries([
      ["pool-idle", [1]],
      ["pool-lean", [0]],
      ["pool-busy-only", [0]],
    ]),
    perBuildMinute: poolSeries([
      ["pool-idle", [0.12]],
      ["pool-lean", [0.02]],
      ["pool-busy-only", [0.05]],
    ]),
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
  expect(html).toContain("Pools ranked by idle cost (last 7 days)");
  expect(html.toLowerCase()).not.toContain("economy");
  expect(html.indexOf("Idle Pool")).toBeLessThan(html.indexOf("Lean Pool"));
  expect(html).toContain("75% idle");
  expect(html).toContain("4 / 1");
  expect(html).toContain("Settings");

  // Only the eligible idle-waste row renders the Scale to zero when idle button + timeout hint.
  expect(html.match(/Scale to zero when idle/g)?.length).toBe(1);
  expect(html.match(/after 2 min idle/g)?.length).toBe(2); // visible <small> hint + button aria-label

  const rowBlocks = html.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) ?? [];
  const rowFor = (name: string) =>
    rowBlocks.find((tr) => tr.includes(name)) ?? "";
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
  const singlePool = (overrides: Record<string, unknown>) =>
    ({
      id: "pool-a",
      name: "Pool A",
      region: "DE",
      desired: 2,
      observed: 2,
      runners: null,
      scalingMode: "fixed",
      effectiveOperatingMaximum: 2,
      ...overrides,
    }) as unknown as Pool;

  // Without idle data yet, single-pool card shows plain status instead of an action button.
  const noDataHtml = renderToStaticMarkup(
    <Savings
      pools={[singlePool({})]}
      applyScaleToZero={async () => "ok"}
      openSettings={() => {}}
    />,
  );
  expect(noDataHtml.toLowerCase()).not.toContain("economy");
  expect(noDataHtml).toContain("No idle data yet");
  expect(noDataHtml).not.toContain("Scale to zero when idle");

  // Already on queue mode: shows "Already scales to zero" with no action button.
  const alreadyHtml = renderToStaticMarkup(
    <Savings
      pools={[singlePool({ scalingMode: "queue" })]}
      applyScaleToZero={async () => "ok"}
      openSettings={() => {}}
    />,
  );
  expect(alreadyHtml.toLowerCase()).not.toContain("economy");
  expect(alreadyHtml).toContain("Already scales to zero");
  expect(alreadyHtml).not.toContain("Scale to zero when idle");

  // No policy + maximum 0: shows "Set maximum runners first" with no action button.
  const zeroMaxHtml = renderToStaticMarkup(
    <Savings
      pools={[singlePool({ scalingMode: null, effectiveOperatingMaximum: 0 })]}
      applyScaleToZero={async () => "ok"}
      openSettings={() => {}}
    />,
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
    from: to - 7 * 86_400_000,
    to,
    width: 3_600_000,
    rateCardMissing: false,
    previous: null,
    events: [],
    moreEvents: false,
    current: [
      {
        id: "pool-a",
        label: "Pool A",
        points: [{ at: to - 3_600_000, value, samples: 1 }],
      },
    ],
  });
  queries.setQueryData(poolWeekKey, {
    ...empty,
    reports: {
      cost: makeSeries(12),
      idleCost: makeSeries(8),
      busyCost: makeSeries(4),
    },
  });
  try {
    const eligibleHtml = renderToStaticMarkup(
      <Savings
        pools={[singlePool({})]}
        applyScaleToZero={async () => "ok"}
        openSettings={() => {}}
      />,
    );
    expect(eligibleHtml.toLowerCase()).not.toContain("economy");
    expect(eligibleHtml).toContain("Scale to zero when idle");
    expect(eligibleHtml).toContain("after 2 min idle");
  } finally {
    queries.removeQueries({ queryKey: poolWeekKey, exact: true });
  }
});

test("runScaleToZeroApply catches rejections and planSavingsRefresh avoids disabled or duplicate refetches", async () => {
  expect(
    await runScaleToZeroApply({ name: "Idle Pool" }, async () => "Saved."),
  ).toBe("Saved.");
  expect(
    await runScaleToZeroApply({ name: "Idle Pool" }, async () => {
      throw new Error("network down");
    }),
  ).toBe("Could not save scale-to-zero policy for Idle Pool.");

  // Same hour with no pools: do not force disabled poolWeek refetch.
  expect(planSavingsRefresh(3_600_000, 3_600_000, 0)).toEqual({
    updateTo: null,
    refetchUsage: true,
    refetchWeek: true,
    refetchPoolWeek: false,
  });
  // Same hour with pools: refetch both week and poolWeek.
  expect(planSavingsRefresh(3_600_000, 3_600_000, 2)).toEqual({
    updateTo: null,
    refetchUsage: true,
    refetchWeek: true,
    refetchPoolWeek: true,
  });
  // Hour rolled over: update `to` and let the new query keys fetch instead of refetching stale keys.
  expect(planSavingsRefresh(3_600_000, 7_200_000, 2)).toEqual({
    updateTo: 7_200_000,
    refetchUsage: true,
    refetchWeek: false,
    refetchPoolWeek: false,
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
  expect(
    projectMonthlyRunnerHours(
      {
        ...baseUsage,
        estimate: { ...baseUsage.estimate, forecastUnavailable: "too-early" },
      },
      "pool-a",
    ),
  ).toBeNull();
  expect(
    projectMonthlyRunnerHours(
      {
        ...baseUsage,
        estimate: {
          ...baseUsage.estimate,
          forecastUnavailable: "insufficient-coverage",
        },
      },
      "pool-a",
    ),
  ).toBeNull();
});

test("buildTransferDonutOptions uses theme palette tokens for donut slices and tooltips in light and dark themes", () => {
  const comparison = buildRegionalTransferComparison({
    totalEgressGb: 12.4,
    regions: [
      { region: "DE", egressGb: 10 },
      { region: "SG", egressGb: 2.4 },
    ],
    savedEgressMicrodollarsPerGb: 10_000,
  });
  const lightPalette: ChartPalette = {
    text: "#43536a",
    ink: "#101b2e",
    paper: "#ffffff",
    surface: "#e6ecf5",
    border: "#6a7a91",
    fieldBorder: "#52627a",
    brush: "#2563eb38",
    series: [
      "#0a6e4c",
      "#1d58c4",
      "#a84c08",
      "#a32d6b",
      "#6f5c08",
      "#5e3ec2",
      "#0d6b85",
      "#b8293d",
    ],
    events: {
      scale: "#0d6b85",
      upgrade: "#5e3ec2",
      pause: "#a84c08",
      drain: "#43536a",
      error: "#b8293d",
    },
  };
  const darkPalette: ChartPalette = {
    text: "#b4c4dc",
    ink: "#f1f6ff",
    paper: "#151e2c",
    surface: "#223045",
    border: "#788cac",
    fieldBorder: "#92a7c7",
    brush: "#60a5fa44",
    series: [
      "#5ee3b3",
      "#8cb8ff",
      "#ffb366",
      "#ff99cc",
      "#ebd367",
      "#c4a6ff",
      "#6bd1ee",
      "#ff8f9e",
    ],
    events: {
      scale: "#6bd1ee",
      upgrade: "#c4a6ff",
      pause: "#ffb366",
      drain: "#b4c4dc",
      error: "#ff8f9e",
    },
  };

  for (const palette of [lightPalette, darkPalette]) {
    const options = buildTransferDonutOptions({
      slices: comparison.trafficSlices,
      palette,
    });
    const series = (
      Array.isArray(options.series) ? options.series[0] : options.series
    ) as {
      type: string;
      radius: [string, string];
      itemStyle: { borderColor: string };
      data: Array<{
        name: string;
        value: number;
        itemStyle: { color: string };
        slice: unknown;
      }>;
    };
    expect(series.type).toBe("pie");
    expect(series.radius).toEqual(["58%", "86%"]);
    expect(series.itemStyle.borderColor).toBe(palette.surface!);
    expect(series.data).toHaveLength(2);
    const [firstSeries, secondSeries] = palette.series;
    expect(firstSeries).toBeDefined();
    expect(secondSeries).toBeDefined();
    expect(series.data[0]!.itemStyle.color).toBe(firstSeries ?? "");
    expect(series.data[1]!.itemStyle.color).toBe(secondSeries ?? "");

    const tooltip = options.tooltip as {
      backgroundColor: string;
      borderColor: string;
      textStyle: { color: string };
      formatter: (item: { data: unknown }) => string;
    };
    expect(tooltip.backgroundColor).toBe(palette.paper);
    expect(tooltip.borderColor).toBe(palette.fieldBorder);
    expect(tooltip.textStyle.color).toBe(palette.ink);
    expect(tooltip.formatter({ data: series.data[0]! })).toBe(
      "Europe and North America (DE)\n10 GB · 81%",
    );
  }

  const donutHtml = renderToStaticMarkup(
    <RegionalTransferDonut
      slices={comparison.trafficSlices}
      totalLabel={comparison.formattedTotal}
    />,
  );
  expect(donutHtml).toContain('class="transfer-donut-chart"');
  expect(donutHtml).toContain('role="img"');
  expect(donutHtml).toContain(
    'aria-label="Data sent out by pricing region: 12.4 GB total. Europe and North America 10 GB (81%), Asia and Oceania 2.4 GB (19%)"',
  );
  expect(donutHtml).toContain("<strong>12.4 GB</strong>");
});

test("RegionalTransferCard renders compact empty and low-traffic states with dynamic threshold and accessible exact values", () => {
  const threshold = formatTransferGb(LOW_TRANSFER_THRESHOLD_GB);
  const emptyHtml = renderToStaticMarkup(
    <RegionalTransferCard
      comparison={buildRegionalTransferComparison({
        totalEgressGb: 0,
        savedEgressMicrodollarsPerGb: null,
      })}
    />,
  );
  expect(emptyHtml).toContain("Data sent out, by region");
  expect(emptyHtml).toContain('data-state="empty"');
  expect(emptyHtml).toContain("0 MB");
  expect(emptyHtml).toContain("No data sent out recorded this month yet.");
  expect(emptyHtml).toContain("Using Bunny&#x27;s standard regional prices.");
  expect(emptyHtml).not.toContain("transfer-donut-chart");
  expect(emptyHtml).not.toContain("Loading chart");
  expect(emptyHtml).not.toContain("transfer-rates-table");
  expect(emptyHtml).toContain(regionalEgress.source);
  expect(emptyHtml).toContain(`checked ${regionalEgress.checked}`);

  const lowHtml = renderToStaticMarkup(
    <RegionalTransferCard
      comparison={buildRegionalTransferComparison({
        totalEgressGb: 0.0002,
        regions: [{ region: "DE", egressGb: 0.0002 }],
        savedEgressMicrodollarsPerGb: 10_000,
      })}
    />,
  );
  expect(lowHtml).toContain('data-state="low"');
  expect(lowHtml).toContain("200 KB");
  expect(lowHtml).toContain(`under ${threshold}`);
  expect(lowHtml).toContain(`reaches ${threshold}`);
  expect(lowHtml).toContain("&lt; $0.01");
  expect(lowHtml).toContain('tabindex="0"');
  expect(lowHtml).toContain('title="Exact: $0.000002"');
  expect(lowHtml).toContain('data-exact="Exact: $0.000002"');
  expect(lowHtml).toContain('aria-label="&lt; $0.01 (Exact: $0.000002)"');
  expect(lowHtml).not.toContain("0.00 GB");
  expect(lowHtml).not.toContain("transfer-donut-chart");
  expect(lowHtml).not.toContain("Loading chart");
  expect(lowHtml).toContain(regionalEgress.source);
  expect(lowHtml).toContain(`checked ${regionalEgress.checked}`);
});

test("RegionalTransferCard renders month-to-date labels, lazy donut slot, keyboard-accessible sub-cent costs, and source footnote", () => {
  // Small active transfer (5 MB): adaptive MB unit + keyboard-focusable < $0.01 with exact detail.
  const subCentHtml = renderToStaticMarkup(
    <RegionalTransferCard
      comparison={buildRegionalTransferComparison({
        totalEgressGb: 0.005,
        regions: [{ region: "DE", egressGb: 0.005 }],
        savedEgressMicrodollarsPerGb: 10_000,
      })}
    />,
  );
  expect(subCentHtml).toContain("5 MB");
  expect(subCentHtml).not.toContain("0.00 GB");
  expect(subCentHtml).toContain("&lt; $0.01");
  expect(subCentHtml).toContain('tabindex="0"');
  expect(subCentHtml).toContain('title="Exact: $0.00005"');
  expect(subCentHtml).toContain('aria-label="&lt; $0.01 (Exact: $0.00005)"');
  expect(subCentHtml).toContain('class="transfer-donut-chart"');
  expect(subCentHtml).toContain("Current rate");
  expect(subCentHtml).toContain("Est. cost to date");
  expect(subCentHtml).not.toContain("Est. month cost");
  expect(subCentHtml).not.toContain("/mo");

  // Multi-region active transfer renders both pricing zones, highlights current rate, shows to-date diffs, and keeps footnote.
  const multiHtml = renderToStaticMarkup(
    <RegionalTransferCard
      comparison={buildRegionalTransferComparison({
        totalEgressGb: 12.4,
        regions: [
          { region: "DE", egressGb: 6.2 },
          { region: "NY", egressGb: 3.8 },
          { region: "SG", egressGb: 2.4 },
        ],
        savedEgressMicrodollarsPerGb: 10_000,
      })}
    />,
  );
  expect(multiHtml).toContain("12.4 GB");
  expect(multiHtml).toContain("sent out so far");
  expect(multiHtml).toContain("Data sent out by region");
  expect(multiHtml).toContain("(DE, NY)");
  expect(multiHtml).toContain("(SG)");
  expect(multiHtml).toContain("Price comparison by region");
  expect(multiHtml).toContain("Est. cost to date");
  expect(multiHtml).not.toContain("Est. month cost");
  expect(multiHtml).not.toContain("/mo");
  expect(multiHtml).toContain("+$0.25 to date");
  expect(multiHtml).toContain('title="Exact difference to date: +$0.248"');
  expect(multiHtml).toContain('data-current="true"');
  expect(multiHtml).toContain("Current rate");
  expect(multiHtml).toContain("+$0.02/GB");
  expect(multiHtml).toContain("+$0.035/GB");
  expect(multiHtml).toContain("+$0.05/GB");
  expect(multiHtml).toContain("$0.12");
  expect(multiHtml).toContain("$0.37");
  expect(multiHtml).toContain("$0.56");
  expect(multiHtml).toContain("$0.74");
  expect(multiHtml).toContain(regionalEgress.source);
  expect(multiHtml).toContain(`checked ${regionalEgress.checked}`);
  expect(multiHtml.toLowerCase()).not.toContain("ceiling");
});

test("Savings page wires regional transfer card from usage data for both zero and multi-region traffic", () => {
  const usageKey = ["savings", "/v1/usage?"];
  const makeTotals = (egressGb: number) => ({
    coreHours: 1,
    ramBlockHours: 16,
    ramGbHours: 1,
    egressGb,
    runnerHours: 1,
    expectedPodMinutes: 60,
    completePodMinutes: 60,
    unpricedPodMinutes: 0,
    pricedMinutes: { cpu: 60, ram: 60, egress: 60, any: 60 },
    cost: {
      cpu: 20_000,
      ram: 16_000,
      egress: Math.round(egressGb * 10_000),
      total: 36_000 + Math.round(egressGb * 10_000),
    },
  });
  const baseUsage = (
    egressGb: number,
    regions: Array<{ region: string; egressGb: number }>,
  ) =>
    ({
      period: {
        start: Date.UTC(2026, 11, 1),
        end: Date.UTC(2027, 0, 1),
        current: true,
      },
      estimate: {
        through: Date.UTC(2026, 11, 10),
        totals: makeTotals(egressGb),
        pools: [],
        regions: regions.map((r) => ({
          region: r.region,
          ...makeTotals(r.egressGb),
        })),
        complete: true,
        forecast: null,
        forecastUnavailable: "too-early" as const,
        source: "validated-estimate" as const,
        measured: true,
        lastCollectedAt: Date.UTC(2026, 11, 10),
      },
      rateCards: [
        {
          effectiveFrom: 0,
          cpuCoreHour: 20_000,
          ramBlockHour: 1_000,
          egressGb: 10_000,
        },
      ],
      provider: { monthlyCost: null, apps: 0, observedAt: null, note: "" },
      assumptions: [],
    }) as unknown as UsageResponse;

  try {
    queries.setQueryData(usageKey, baseUsage(0, []));
    const zeroHtml = renderToStaticMarkup(<Savings pools={[]} />);
    expect(zeroHtml).toContain("Data sent out, by region");
    expect(zeroHtml).toContain('data-state="empty"');
    expect(zeroHtml).toContain("0 MB");

    queries.setQueryData(
      usageKey,
      baseUsage(4.5, [
        { region: "DE", egressGb: 3.5 },
        { region: "BR", egressGb: 1.0 },
      ]),
    );
    const activeHtml = renderToStaticMarkup(<Savings pools={[]} />);
    expect(activeHtml).toContain("4.5 GB");
    expect(activeHtml).toContain("Europe and North America");
    expect(activeHtml).toContain("South America");
    expect(activeHtml).toContain('class="transfer-donut-chart"');
    expect(activeHtml).toContain("+$0.035/GB");
  } finally {
    queries.removeQueries({ queryKey: usageKey, exact: true });
  }
});

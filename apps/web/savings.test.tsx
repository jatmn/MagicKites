import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildTransferDonutOptions,
  RegionalTransferDonut,
  type ChartPalette,
} from "./analytics-chart.tsx";
import type { Pool } from "./fleet-model.ts";
import { queries } from "./queries.ts";
import { setDeletedPools } from "./deleted-pools.ts";
import { RegionalTransferCard } from "./regional-transfer.tsx";
import Savings, {
  efficiencyDetails,
  PoolEfficiencyLeaderboard,
  RunnerSizing,
  sizingEvidence,
  type RunnerSizingProps,
  forecastMonthEnd,
  planSavingsRefresh,
  projectMonthlyRunnerHours,
  runScaleToZeroApply,
} from "./savings.tsx";
import {
  spendReduction,
  LOW_TRANSFER_THRESHOLD_GB,
  buildPoolLeaderboard,
  buildRegionalTransferComparison,
  formatTransferGb,
} from "./savings-model.ts";
import { DetailList } from "./ui/technical-details.tsx";
import { UsageDetails, type UsageResponse } from "./usage.tsx";
import {
  projectMonth,
  regionalEgress,
  type PoolJobInsightsView,
} from "./usage-model.ts";

const queryKey = [
  "savings",
  "/v1/analytics?range=7d&group=runner&metrics=cpuPeak,ramPeak&pool=pool-a",
];
const empty = { reports: {}, seriesLimited: [], events: [], moreEvents: false };
const render = (runners: [] | null) =>
  renderToStaticMarkup(<RunnerSizing poolId="pool-a" runners={runners} />);
// The sizing row plus the "Peaks and advice" list its details sheet opens.
const sizingView = (
  props: Omit<RunnerSizingProps, "poolId" | "runners"> = {},
) => {
  const row = renderToStaticMarkup(
    <RunnerSizing poolId="pool-a" runners={[]} {...props} />,
  );
  expect(row).toContain('aria-label="Peaks and advice for pool-a"');
  const { details } = sizingEvidence(
    { poolId: "pool-a", runners: [], ...props },
    queries.getQueryData(queryKey),
  );
  return row + renderToStaticMarkup(<DetailList items={details} />);
};

afterEach(() => {
  queries.removeQueries({ queryKey, exact: true });
});

test("only an observed pool mounts the sizing query, even when the runner list is empty", () => {
  const paused = render(null);
  expect(paused).toContain("Runner list missing");
  expect(paused).not.toContain("Insufficient");
  expect(queries.getQueryState(queryKey)).toBeUndefined();

  expect(render([])).toContain("Loading runner usage");
  expect(queries.getQueryState(queryKey)).toBeDefined();
  queries.setQueryData(queryKey, empty);
  const observed = render([]);
  expect(observed).toContain("Missing readings");
  expect(observed).not.toContain("finished runners");
  queries.setQueryData(queryKey, {
    ...empty,
    seriesLimited: ["cpuPeak", "ramPeak"],
  });
  expect(render([])).toContain("Runner series limit reached");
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
  expect(paused).toContain("Runner list missing");
  expect(paused).not.toContain("CPU peaked");
  expect(paused).not.toContain("Retry");
  const observed = sizingView();
  expect(observed).toContain("Retry");
  expect(observed).not.toContain("No runners are running");
  expect(observed).toContain("1 core");
  expect(observed).toContain("Refresh failed");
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
  const riskyHtml = sizingView({
    resourceLimits: { cpuMillis: 2000, memoryMiB: 2048 },
    jobInsights: insights,
  });
  expect(riskyHtml).toContain("Low confidence · 2 readings · 5 jobs");
  expect(riskyHtml).toContain("Memory may run out");
  expect(riskyHtml).toContain("Increase memory instead of shrinking");
  expect(riskyHtml).toContain("CPU is the limit");
  expect(riskyHtml).toContain("CPU pressure");

  // When already at Bunny runner ceiling, renders ceiling-specific guidance instead of suggesting raising to the same value.
  const ceilingHtml = sizingView({
    podCeiling: { cpuMillis: 4000, memoryBytes: 8 * 1024 ** 3 },
    jobInsights: insights,
  });
  expect(ceilingHtml).toContain("Already at Bunny&#x27;s maximum CPU");
  expect(ceilingHtml).toContain("Already at Bunny&#x27;s maximum memory");
  expect(ceilingHtml).not.toContain("Consider raising CPU");

  // Clean telemetry on an over-provisioned pool shows spare capacity and estimated monthly savings.
  const cleanHtml = sizingView({
    resourceLimits: { cpuMillis: 4000, memoryMiB: 4096 },
    rateCard: { cpuCoreHour: 20_000, ramBlockHour: 1_000 },
    monthlyRunnerHours: 100,
  });
  expect(cleanHtml).toContain("Low confidence · 2 readings");
  expect(cleanHtml).toContain("75% spare");
  expect(cleanHtml).toContain("Potential monthly savings");
  const incomplete = sizingView({
    resourceLimits: { cpuMillis: 4000, memoryMiB: 4096 },
    insightsMissing: true,
  });
  expect(incomplete).toContain("CPU peak");
  expect(incomplete).not.toContain("1.25 cores");
  expect(incomplete).not.toContain("1.25 GB");
  expect(incomplete).not.toContain("Potential monthly savings");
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
  expect(html).toContain("Savings by pool");
  expect(html.toLowerCase()).not.toContain("economy");
  expect(html.indexOf("Idle Pool")).toBeLessThan(html.indexOf("Lean Pool"));
  // Efficiency figures open in the row's details sheet, not a disclosure inside the cell.
  expect(html).toContain('aria-label="Efficiency for Idle Pool"');
  expect(html).not.toContain('data-slot="technical-details"');
  const idleRow = rows.find((row) => row.poolName === "Idle Pool");
  if (!idleRow) throw new Error("Expected Idle Pool row");
  const details = renderToStaticMarkup(
    <DetailList items={efficiencyDetails(idleRow)} />,
  );
  expect(details).toContain("75%");
  expect(details).toMatch(/Passed jobs<\/dt><dd[^>]*>4</);
  expect(details).toMatch(/Failed jobs<\/dt><dd[^>]*>1</);
  expect(details).toContain("Measured idle cost as % of spend");
  expect(html).toContain("Settings");

  // Only the eligible idle-waste row renders the short Scale to zero button; the idle delay is its tooltip.
  expect(html.match(/<span>Scale to zero<\/span>/g)?.length).toBe(1);
  expect(html).toContain('aria-label="Scale to zero for Idle Pool"');
  expect(html).toContain('data-hint="Scale to zero after 2 min idle"');
  expect(html).not.toContain("<span>Scale to zero after 2 min idle</span>");
  // While a pool saves, its accessible name carries the visible "Saving…" text.
  const saving = renderToStaticMarkup(
    <PoolEfficiencyLeaderboard
      pools={pools}
      rows={rows}
      busyPoolId={idleRow.poolId}
      applyScaleToZero={async () => "ok"}
      onApplyScaleToZero={() => {}}
      openSettings={() => {}}
    />,
  );
  expect(saving).toContain('aria-label="Saving… for Idle Pool"');
  expect(saving).toContain("<span>Saving…</span>");

  const rowBlocks = html.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) ?? [];
  const rowFor = (name: string) =>
    rowBlocks.find((tr) => tr.includes(name)) ?? "";
  // Status badges sit in their own column, never in the Actions cell beside buttons.
  const cells = (name: string) =>
    rowFor(name).match(/<td[^>]*>[\s\S]*?<\/td>/g) ?? [];
  const statusCell = (name: string) => cells(name).at(-2) ?? "";
  const actionCell = (name: string) => cells(name).at(-1) ?? "";
  expect(html).toMatch(/>Scale to zero<\/th>[\s\S]*?>Actions<\/th>/);
  expect(actionCell("Idle Pool")).toContain(
    'aria-label="Scale to zero for Idle Pool"',
  );
  expect(statusCell("Idle Pool")).not.toContain("status-badge");
  for (const [name, text] of [
    ["Lean Pool", "Already scales to zero"],
    ["Busy Pool", "No idle waste"],
    ["Fresh Pool", "No idle data yet"],
    ["Zero Max Pool", "Set maximum runners first"],
  ] as const) {
    expect(statusCell(name)).toContain(text);
    expect(actionCell(name)).not.toContain(text);
    expect(actionCell(name)).not.toContain("Scale to zero");
  }
  // Every Actions cell starts with Settings, so buttons line up row to row.
  for (const name of ["Idle Pool", "Lean Pool", "Zero Max Pool"]) {
    expect(actionCell(name)).toMatch(
      /^<td[^>]*><div[^>]*><button[^>]*aria-label="Settings for /,
    );
  }
  expect(actionCell("Idle Pool").indexOf("Settings for")).toBeLessThan(
    actionCell("Idle Pool").indexOf("Scale to zero for"),
  );
  // Without the scale-to-zero action, the status column is left out.
  const readOnly = renderToStaticMarkup(
    <PoolEfficiencyLeaderboard
      pools={pools}
      rows={rows}
      openSettings={() => {}}
    />,
  );
  expect(readOnly).not.toContain(">Scale to zero</th>");
  expect(readOnly).not.toContain("Already scales to zero");
});

test("Savings single-pool quick action shows Scale to zero only when eligible and omits Economy wording", () => {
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
  expect(noDataHtml).not.toContain('aria-label="Scale to zero for Pool A"');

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
  expect(alreadyHtml).not.toContain('aria-label="Scale to zero for Pool A"');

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
  expect(zeroMaxHtml).not.toContain('aria-label="Scale to zero for Pool A"');

  // Eligible pool with observed idle waste > 0 renders the Scale to zero action with the idle delay as its tooltip.
  const to = Math.floor(Date.now() / 86_400_000) * 86_400_000;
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
    expect(eligibleHtml).toContain('aria-label="Scale to zero for Pool A"');
    expect(eligibleHtml).toContain(
      'data-hint="Scale to zero after 2 min idle"',
    );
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
  expect(donutHtml).toContain("h-52 w-full");
  expect(donutHtml).toContain('role="img"');
  expect(donutHtml).toContain(
    'aria-label="Data sent out by pricing region: 12.4 GB total. Europe and North America 10 GB (81%), Asia and Oceania 2.4 GB (19%)"',
  );
  expect(donutHtml).toContain(">12.4 GB</strong>");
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
  expect(emptyHtml).toContain("No data sent out this month.");
  expect(emptyHtml).toContain("Bunny regional prices");
  expect(emptyHtml).not.toContain("Loading chart");
  expect(emptyHtml).not.toContain("Regional data price comparison");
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
  expect(lowHtml).toContain(">Custom price $0.01/GB<");
  expect(lowHtml).toContain(`under ${threshold}`);
  expect(lowHtml).toContain("&lt; $0.01");
  expect(lowHtml).toContain('data-slot="tooltip-trigger"');
  expect(lowHtml).toContain('aria-label="&lt; $0.01 (Exact: $0.000002)"');
  expect(lowHtml).not.toContain("0.00 GB");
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
  expect(subCentHtml).toContain('data-slot="tooltip-trigger"');
  expect(subCentHtml).toContain('aria-label="&lt; $0.01 (Exact: $0.00005)"');
  expect(subCentHtml).toMatch(
    /Loading chart|role="img" aria-label="Data sent out by pricing region/,
  );
  expect(subCentHtml).toContain("Custom price");
  expect(subCentHtml).toContain("Estimated cost");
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
  expect(multiHtml).toContain("Sent");
  expect(multiHtml).toContain("Data sent out by region");
  expect(multiHtml).toContain("DE, NY");
  expect(multiHtml).toContain(">SG<");
  expect(multiHtml).toContain("Price comparison by region");
  expect(multiHtml).toContain("Estimated cost");
  expect(multiHtml).not.toContain("Est. month cost");
  expect(multiHtml).not.toContain("/mo");
  expect(multiHtml).toContain("+$0.25");
  expect(multiHtml).toContain("Exact difference: +$0.248");
  expect(multiHtml).toContain("Custom price");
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

const renderRegion = (data: UsageResponse) =>
  renderToStaticMarkup(
    <UsageDetails tab="by-region" pool="" budgets={null} data={data} />,
  );

test("Only Costs by region shows transfer for measured zero and multi-region traffic", () => {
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

  const zeroHtml = renderRegion(baseUsage(0, []));
  expect(zeroHtml).toContain("Data sent out, by region");
  expect(zeroHtml).toContain('data-state="empty"');
  expect(zeroHtml).toContain("0 MB");
  const missing = baseUsage(0, []);
  missing.estimate.totals.pricedMinutes.egress = 0;
  missing.estimate.totals.completePodMinutes = 0;
  expect(renderRegion(missing)).not.toContain("0 MB");
  expect(renderRegion(missing)).toContain("No transfer measurements");
  const small = baseUsage(0.00006, [{ region: "DE", egressGb: 0.00006 }]);
  small.estimate.complete = false;
  expect(renderRegion(small)).toContain("Partial coverage");
  expect(renderRegion(small)).toContain("60 KB");
  const active = baseUsage(4.5, [
    { region: "DE", egressGb: 3.5 },
    { region: "BR", egressGb: 1 },
  ]);
  const activeHtml = renderRegion(active);
  expect(activeHtml).toContain("4.5 GB");
  expect(activeHtml).toContain("Europe and North America");
  expect(activeHtml).toContain("South America");
  expect(activeHtml).toMatch(
    /Loading chart|role="img" aria-label="Data sent out by pricing region/,
  );
  expect(activeHtml).toContain("+$0.035/GB");
  expect(activeHtml.match(/Price comparison by region/g)).toHaveLength(1);
  try {
    queries.setQueryData(usageKey, active);
    const pools = [
      { id: "pool-a", name: "Pool A", runners: null },
      { id: "pool-b", name: "Pool B", runners: null },
    ] as unknown as Pool[];
    const savings = renderToStaticMarkup(<Savings pools={pools} />);
    const sizing = renderToStaticMarkup(<Savings pools={pools} sizingPage />);
    expect(savings).not.toContain("Price comparison by region");
    expect(savings.match(/<table /g)).toHaveLength(1);
    expect(savings).toContain('href="#/savings/sizing"');
    expect(savings).toMatch(
      /aria-label="[^".]*workload[^".]*prices[^".]*saved custom prices\."/,
    );
    expect(savings).toContain("Savings opportunity");
    expect(savings).not.toContain("Suggested CPU");
    expect(sizing).toContain("Suggested CPU");
    expect(sizing).toContain("Suggested memory");
    expect(sizing).toContain("Pool A");
    expect(sizing).toContain("Pool B");
    expect(sizing).not.toContain("Savings opportunity");
    expect(sizing).not.toContain("Price comparison by region");
  } finally {
    queries.removeQueries({ queryKey: ["savings"] });
  }
});

const point = (at: number, value: number, samples = 1) => ({
  at,
  value,
  samples,
});
const series = (at: number, value: number, samples = 1) => [
  { id: "fleet", label: "Fleet", points: [point(at, value, samples)] },
];

test("spend reduction needs consecutive, fully priced windows and accepts genuine zeros", () => {
  const report = {
    from: 1,
    to: 2,
    width: 1,
    current: series(1, 2),
    previous: { from: 0, to: 1, series: series(0, 3) },
    events: [],
    moreEvents: false,
    rateCardMissing: false,
  };
  expect(spendReduction(report)).toBe(1);
  expect(spendReduction({ ...report, current: series(1, 5) })).toBe(-2);
  expect(spendReduction({ ...report, current: series(1, 3) })).toBe(0);
  expect(spendReduction({ ...report, current: series(1, 0) })).toBe(3);
  expect(spendReduction({ ...report, current: series(1, 0, 0) })).toBeNull();
  expect(spendReduction({ ...report, rateCardMissing: true })).toBeNull();
  expect(spendReduction({ ...report, previous: null })).toBeNull();
  expect(
    spendReduction({
      ...report,
      current: [
        {
          id: "fleet",
          label: "Fleet",
          points: [{ ...point(1, 2), sourceTo: 1.5 }],
        },
      ],
    }),
  ).toBeNull();
});

test("Savings headline idle cost is the sum of the pool rows, and each card states its baseline", () => {
  const to = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  const poolWeekKey = [
    "savings",
    `/v1/analytics?from=${to - 7 * 86_400_000}&to=${to}&group=pool&metrics=cost,idleCost,busyCost,passed,failed,perJob,perBuildMinute`,
  ];
  const report = (values: Record<string, number>) => ({
    from: to - 7 * 86_400_000,
    to,
    width: 3_600_000,
    rateCardMissing: false,
    previous: null,
    events: [],
    moreEvents: false,
    current: Object.entries(values).map(([id, value]) => ({
      id,
      label: id,
      points: [{ at: to - 3_600_000, value, samples: 1 }],
    })),
  });
  const pools = ["pool-a", "pool-b", "pool-c"].map((id) => ({
    id,
    name: id.toUpperCase(),
    region: "DE",
    runners: null,
  })) as unknown as Pool[];
  queries.setQueryData(poolWeekKey, {
    ...empty,
    reports: {
      cost: report({ "pool-a": 10, "pool-b": 6 }),
      idleCost: report({ "pool-a": 3, "pool-b": 2 }),
    },
  });
  try {
    const html = renderToStaticMarkup(<Savings pools={pools} />);
    const card = (label: string) =>
      html.match(
        new RegExp(
          `<span>${label.replace(/[()]/g, "\\$&")}</span>[\\s\\S]*?data-slot="stat-detail"[^>]*>([^<]*)<`,
        ),
      );
    // $3.00 + $2.00 from the rows below; pool-c has no idle reading yet.
    const idle = card("Idle cost (last 7 days)");
    expect(idle?.[0]).toContain(">$5.00<");
    expect(idle?.[1]).toBe("Sum of 2 of 3 pools");
    expect(html).toContain(">$3.00<");
    expect(html).toContain(">$2.00<");
    const opportunity = card("Savings opportunity");
    expect(opportunity?.[0]).toContain(">$2.50<");
    expect(opportunity?.[1]).toBe("50% of idle time removed");
    expect(html).toMatch(
      /aria-label="Measured against the last 7 days’ idle cost[^"]*"/,
    );
    expect(html).toMatch(/aria-label="Measured against the prior 7 days[^"]*"/);
    expect(html).toMatch(
      /title="Models removing this share of the idle runner time[^"]*"/,
    );
  } finally {
    queries.removeQueries({ queryKey: ["savings"] });
  }
});

test("Savings keeps a deleted pool's past spend under its stored name, as a label rather than a link", () => {
  const to = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  const poolWeekKey = [
    "savings",
    `/v1/analytics?from=${to - 7 * 86_400_000}&to=${to}&group=pool&metrics=cost,idleCost,busyCost,passed,failed,perJob,perBuildMinute`,
  ];
  const report = (values: Record<string, number>) => ({
    from: to - 7 * 86_400_000,
    to,
    width: 3_600_000,
    rateCardMissing: false,
    previous: null,
    events: [],
    moreEvents: false,
    current: Object.entries(values).map(([id, value]) => ({
      id,
      label: id,
      points: [{ at: to - 3_600_000, value, samples: 1 }],
    })),
  });
  const pools = ["pool-a", "pool-b"].map((id) => ({
    id,
    name: id.toUpperCase(),
    region: "DE",
    runners: null,
  })) as unknown as Pool[];
  queries.setQueryData(poolWeekKey, {
    ...empty,
    reports: {
      cost: report({ "pool-a": 10, "pool-old": 6 }),
      idleCost: report({ "pool-a": 3, "pool-old": 2 }),
    },
  });
  setDeletedPools(["pool-old", "pool-gone"]);
  try {
    const html = renderToStaticMarkup(<Savings pools={pools} />);
    expect(html).toContain('href="#/pools/pool-a"');
    expect(html).not.toContain('href="#/pools/pool-old"');
    expect(html).toMatch(
      /data-hint="Pool deleted"[^>]*><span[^>]*data-deleted="pool"[^>]*>pool-old<\/span>/,
    );
    expect(html).toContain(">Deleted<");
    // A deleted pool without spend in these 7 days is not listed.
    expect(html).not.toContain("pool-gone");
    // The headline still counts the deleted pool's idle cost: $3.00 + $2.00.
    expect(html).toContain(">$5.00<");
    expect(html).not.toContain("Settings for pool-old");
  } finally {
    queries.removeQueries({ queryKey: ["savings"] });
    setDeletedPools([]);
  }
});

test("Savings monthly projection uses only the manager's forecast and never extrapolates past measurement gaps", () => {
  const day = 86_400_000;
  const start = Date.UTC(2026, 10, 1);
  const gappy = {
    period: { start, end: Date.UTC(2026, 11, 1), current: true },
    estimate: {
      through: start + 10 * day,
      totals: {
        cost: { total: 20_000_000 },
        expectedPodMinutes: 1_000,
        completePodMinutes: 900,
      },
      pools: [{ poolId: "pool-a", runnerHours: 20 }],
      days: Array.from({ length: 10 }, (_, index) => ({
        dayStart: start + index * day,
        cost: { total: 2_000_000 },
      })),
      forecast: null,
      forecastUnavailable: "insufficient-coverage",
    },
  } as unknown as UsageResponse;
  // Costs would project a measured pace here; Savings stays blank, like its runner-hour projection.
  expect(projectMonth(gappy).kind).toBe("measured-pace");
  expect(forecastMonthEnd(gappy)).toBeNull();
  expect(projectMonthlyRunnerHours(gappy, "pool-a")).toBeNull();
  expect(forecastMonthEnd(undefined)).toBeNull();
  expect(
    forecastMonthEnd({
      ...gappy,
      estimate: {
        ...gappy.estimate,
        forecast: { monthEndMicrodollars: 70_000_000, lookbackDays: 7 },
        forecastUnavailable: null,
      },
    }),
  ).toBe(70_000_000);
});

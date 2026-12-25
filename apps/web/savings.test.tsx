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
import { analyticsReport, analyticsSeries } from "./tests/analytics-report.ts";
import { hides, shows } from "./tests/markup.ts";
import { DetailList } from "./ui/technical-details.tsx";
import { UsageDetails, type UsageResponse } from "./usage.tsx";
import {
  projectMonth,
  regionalEgress,
  type PoolJobInsightsView,
} from "./usage-model.ts";

const day = 86_400_000;
const hour = 3_600_000;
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

/** One hourly reading per pool for each metric, in the last hour before `to`. */
const poolReports = (
  metrics: Record<string, Record<string, number>>,
  from = 0,
  to = hour,
  labels: Record<string, string> = {},
) =>
  Object.fromEntries(
    Object.entries(metrics).map(([metric, pools]) => [
      metric,
      analyticsReport({
        from,
        to,
        width: hour,
        current: Object.entries(pools).map(([id, value]) =>
          analyticsSeries(id, [value], {
            from: to - hour,
            label: labels[id] ?? id,
          }),
        ),
      }),
    ]),
  );
/** Caches the last seven full days of pool readings where Savings looks for them. */
const cachePoolWeek = (
  metrics: Record<string, Record<string, number>>,
  labels?: Record<string, string>,
) => {
  const to = Math.floor(Date.now() / day) * day;
  const from = to - 7 * day;
  queries.setQueryData(
    [
      "savings",
      `/v1/analytics?from=${from}&to=${to}&group=pool&metrics=cost,idleCost,busyCost,passed,failed,perJob,perBuildMinute`,
    ],
    { ...empty, reports: poolReports(metrics, from, to, labels) },
  );
};
const listedPools = (...ids: string[]) =>
  ids.map((id) => ({
    id,
    name: id.toUpperCase(),
    region: "DE",
    runners: null,
  })) as unknown as Pool[];
const renderSavings = (
  pools: Pool[],
  props: Partial<Parameters<typeof Savings>[0]> = {},
) => renderToStaticMarkup(<Savings pools={pools} {...props} />);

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
  const cpuPeak = analyticsReport({
    to: 6,
    width: 1,
    current: [
      analyticsSeries("retired", [1, 1, 1, 1, 1, 1], {
        label: "Retired runner",
        width: 1,
      }),
    ],
  });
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
  shows(paused, "Runner list missing");
  hides(paused, "CPU peaked", "Retry");
  const observed = sizingView();
  shows(observed, "Retry");
  hides(observed, "No runners are running");
  shows(observed, "1 core", "Refresh failed");
});

test("ephemeral pools with sparse samples or seriesLimited still size with low confidence and job telemetry guardrails", () => {
  // Sparse ephemeral runner (only 2 intervals) + seriesLimited -> still renders recommendation with Low confidence badge.
  const sparsePeak = analyticsReport({
    to: 2,
    width: 1,
    current: [
      analyticsSeries("ephemeral-1", [0.8, 1.0], {
        label: "Ephemeral",
        width: 1,
      }),
    ],
  });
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
  shows(riskyHtml, "Low confidence · 2 readings · 5 jobs");
  shows(riskyHtml, "Memory may run out");
  shows(riskyHtml, "Increase memory instead of shrinking", "CPU is the limit");
  shows(riskyHtml, "CPU pressure");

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
  shows(cleanHtml, "Low confidence · 2 readings", "75% spare");
  shows(cleanHtml, "Potential monthly savings");
  const incomplete = sizingView({
    resourceLimits: { cpuMillis: 4000, memoryMiB: 4096 },
    insightsMissing: true,
  });
  shows(incomplete, "CPU peak");
  hides(incomplete, "1.25 cores", "1.25 GB", "Potential monthly savings");
});

test("PoolEfficiencyLeaderboard renders plain-language scale-to-zero action only on eligible idle-waste pools", () => {
  const pools = (
    [
      ["pool-idle", "Idle Pool", "DE", 3, 3, "fixed", 3],
      ["pool-lean", "Lean Pool", "NY", 1, 1, "queue", 3],
      ["pool-busy-only", "Busy Pool", "SG", 2, 2, "fixed", 2],
      ["pool-fresh", "Fresh Pool", "LA", 1, 0, "fixed", 2],
      ["pool-unconfigured", "Zero Max Pool", "UK", null, 0, null, 0],
    ] as const
  ).map(
    ([
      id,
      name,
      region,
      desired,
      observed,
      scalingMode,
      effectiveOperatingMaximum,
    ]) => ({
      id,
      name,
      region,
      desired,
      observed,
      scalingMode,
      effectiveOperatingMaximum,
    }),
  ) as unknown as Pool[];
  const rows = buildPoolLeaderboard(
    pools,
    poolReports({
      cost: { "pool-idle": 12, "pool-lean": 4, "pool-busy-only": 6 },
      idleCost: { "pool-idle": 9, "pool-lean": 0.5, "pool-busy-only": 0 },
      busyCost: { "pool-idle": 3, "pool-lean": 3.5, "pool-busy-only": 6 },
      passed: { "pool-idle": 4, "pool-lean": 8, "pool-busy-only": 10 },
      failed: { "pool-idle": 1, "pool-lean": 0, "pool-busy-only": 0 },
      perBuildMinute: {
        "pool-idle": 0.12,
        "pool-lean": 0.02,
        "pool-busy-only": 0.05,
      },
    }),
  );
  const readOnly = {
    pools,
    rows,
    openSettings: () => {},
  };
  const editable = {
    ...readOnly,
    applyScaleToZero: async () => "ok",
    onApplyScaleToZero: () => {},
  };

  const html = renderToStaticMarkup(
    <PoolEfficiencyLeaderboard {...editable} />,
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
    <PoolEfficiencyLeaderboard {...editable} busyPoolId={idleRow.poolId} />,
  );
  shows(saving, 'aria-label="Saving… for Idle Pool"', "<span>Saving…</span>");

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
  hides(
    renderToStaticMarkup(<PoolEfficiencyLeaderboard {...readOnly} />),
    ">Scale to zero</th>",
    "Already scales to zero",
  );
});

const renderSingle = (overrides: object = {}) => {
  const pool = {
    id: "pool-a",
    name: "Pool A",
    region: "DE",
    desired: 2,
    observed: 2,
    runners: null,
    scalingMode: "fixed",
    effectiveOperatingMaximum: 2,
    ...overrides,
  } as unknown as Pool;
  const html = renderSavings([pool], {
    applyScaleToZero: async () => "ok",
    openSettings: () => {},
  });
  hides(html.toLowerCase(), "economy");
  return html;
};

test("Savings single-pool quick action shows Scale to zero only when eligible and omits Economy wording", () => {
  // Without idle data, in queue mode, or without a policy and a maximum of 0, the card shows plain status instead of an action button.
  for (const [overrides, status] of [
    [{}, "No idle data yet"],
    [{ scalingMode: "queue" }, "Already scales to zero"],
    [
      { scalingMode: null, effectiveOperatingMaximum: 0 },
      "Set maximum runners first",
    ],
  ] as const) {
    const html = renderSingle(overrides);
    shows(html, status);
    hides(html, 'aria-label="Scale to zero for Pool A"');
  }

  // Eligible pool with observed idle waste > 0 renders the Scale to zero action with the idle delay as its tooltip.
  cachePoolWeek(
    {
      cost: { "pool-a": 12 },
      idleCost: { "pool-a": 8 },
      busyCost: { "pool-a": 4 },
    },
    { "pool-a": "Pool A" },
  );
  try {
    shows(
      renderSingle(),
      'aria-label="Scale to zero for Pool A"',
      'data-hint="Scale to zero after 2 min idle"',
    );
  } finally {
    queries.removeQueries({ queryKey: ["savings"] });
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

  for (const [now, poolCount, updateTo, refetchWeek, refetchPoolWeek] of [
    // Same hour with no pools: do not force disabled poolWeek refetch.
    [hour, 0, null, true, false],
    // Same hour with pools: refetch both week and poolWeek.
    [hour, 2, null, true, true],
    // Hour rolled over: update `to` and let the new query keys fetch instead of refetching stale keys.
    [2 * hour, 2, 2 * hour, false, false],
  ] as const)
    expect(planSavingsRefresh(hour, now, poolCount)).toEqual({
      updateTo,
      refetchUsage: true,
      refetchWeek,
      refetchPoolWeek,
    });

  // Monthly runner-hour extrapolation is suppressed whenever forecastUnavailable is non-null.
  const start = Date.UTC(2026, 10, 1);
  const end = Date.UTC(2026, 11, 1);
  const baseUsage = {
    period: { start, end, current: true },
    estimate: {
      through: start + 10 * day,
      pools: [{ poolId: "pool-a", runnerHours: 20 }],
      forecastUnavailable: null,
    },
  } as unknown as UsageResponse;
  expect(projectMonthlyRunnerHours(baseUsage, "pool-a")).toBeCloseTo(60, 6);
  for (const forecastUnavailable of [
    "too-early",
    "insufficient-coverage",
  ] as const)
    expect(
      projectMonthlyRunnerHours(
        {
          ...baseUsage,
          estimate: { ...baseUsage.estimate, forecastUnavailable },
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
  shows(donutHtml, "h-52 w-full", 'role="img"');
  expect(donutHtml).toContain(
    'aria-label="Data sent out by pricing region: 12.4 GB total. Europe and North America 10 GB (81%), Asia and Oceania 2.4 GB (19%)"',
  );
  shows(donutHtml, ">12.4 GB</strong>");
});

const renderTransfer = (
  input: Parameters<typeof buildRegionalTransferComparison>[0],
) =>
  renderToStaticMarkup(
    <RegionalTransferCard
      comparison={buildRegionalTransferComparison(input)}
    />,
  );

test("RegionalTransferCard renders compact empty and low-traffic states with dynamic threshold and accessible exact values", () => {
  const threshold = formatTransferGb(LOW_TRANSFER_THRESHOLD_GB);
  const emptyHtml = renderTransfer({
    totalEgressGb: 0,
    savedEgressMicrodollarsPerGb: null,
  });
  shows(emptyHtml, "Data sent out, by region", 'data-state="empty"', "0 MB");
  shows(emptyHtml, "No data sent out this month.", "Bunny regional prices");
  hides(emptyHtml, "Loading chart", "Regional data price comparison");
  shows(emptyHtml, regionalEgress.source, `checked ${regionalEgress.checked}`);

  const lowHtml = renderTransfer({
    totalEgressGb: 0.0002,
    regions: [{ region: "DE", egressGb: 0.0002 }],
    savedEgressMicrodollarsPerGb: 10_000,
  });
  shows(lowHtml, 'data-state="low"', "200 KB", ">Custom price $0.01/GB<");
  shows(lowHtml, `under ${threshold}`, "&lt; $0.01");
  shows(lowHtml, 'data-slot="tooltip-trigger"');
  shows(lowHtml, 'aria-label="&lt; $0.01 (Exact: $0.000002)"');
  hides(lowHtml, "0.00 GB", "Loading chart");
  shows(lowHtml, regionalEgress.source, `checked ${regionalEgress.checked}`);
});

test("RegionalTransferCard renders month-to-date labels, lazy donut slot, keyboard-accessible sub-cent costs, and source footnote", () => {
  // Small active transfer (5 MB): adaptive MB unit + keyboard-focusable < $0.01 with exact detail.
  const subCentHtml = renderTransfer({
    totalEgressGb: 0.005,
    regions: [{ region: "DE", egressGb: 0.005 }],
    savedEgressMicrodollarsPerGb: 10_000,
  });
  shows(subCentHtml, "5 MB");
  hides(subCentHtml, "0.00 GB");
  shows(subCentHtml, "&lt; $0.01", 'data-slot="tooltip-trigger"');
  shows(subCentHtml, 'aria-label="&lt; $0.01 (Exact: $0.00005)"');
  expect(subCentHtml).toMatch(
    /Loading chart|role="img" aria-label="Data sent out by pricing region/,
  );
  shows(subCentHtml, "Custom price", "Estimated cost");
  hides(subCentHtml, "Est. month cost", "/mo");

  // Multi-region active transfer renders both pricing zones, highlights current rate, shows to-date diffs, and keeps footnote.
  const multiHtml = renderTransfer({
    totalEgressGb: 12.4,
    regions: [
      { region: "DE", egressGb: 6.2 },
      { region: "NY", egressGb: 3.8 },
      { region: "SG", egressGb: 2.4 },
    ],
    savedEgressMicrodollarsPerGb: 10_000,
  });
  shows(multiHtml, "12.4 GB", "Sent", "Data sent out by region", "DE, NY");
  shows(multiHtml, ">SG<", "Price comparison by region", "Estimated cost");
  hides(multiHtml, "Est. month cost", "/mo");
  shows(multiHtml, "+$0.25", "Exact difference: +$0.248", "Custom price");
  shows(multiHtml, "+$0.02/GB", "+$0.035/GB", "+$0.05/GB", "$0.12", "$0.37");
  shows(multiHtml, "$0.56", "$0.74", regionalEgress.source);
  shows(multiHtml, `checked ${regionalEgress.checked}`);
  expect(multiHtml.toLowerCase()).not.toContain("ceiling");
});

const renderRegion = (data: UsageResponse) =>
  renderToStaticMarkup(
    <UsageDetails tab="by-region" pool="" budgets={null} data={data} />,
  );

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

const regionalUsage = (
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

test("Only Costs by region shows transfer for measured zero and multi-region traffic", () => {
  const usageKey = ["savings", "/v1/usage?"];

  const zeroHtml = renderRegion(regionalUsage(0, []));
  shows(zeroHtml, "Data sent out, by region", 'data-state="empty"', "0 MB");
  const missing = regionalUsage(0, []);
  missing.estimate.totals.pricedMinutes.egress = 0;
  missing.estimate.totals.completePodMinutes = 0;
  expect(renderRegion(missing)).not.toContain("0 MB");
  expect(renderRegion(missing)).toContain("No transfer measurements");
  const small = regionalUsage(0.00006, [{ region: "DE", egressGb: 0.00006 }]);
  small.estimate.complete = false;
  expect(renderRegion(small)).toContain("Partial coverage");
  expect(renderRegion(small)).toContain("60 KB");
  const active = regionalUsage(4.5, [
    { region: "DE", egressGb: 3.5 },
    { region: "BR", egressGb: 1 },
  ]);
  const activeHtml = renderRegion(active);
  shows(activeHtml, "4.5 GB", "Europe and North America", "South America");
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
    const savings = renderSavings(pools);
    const sizing = renderSavings(pools, { sizingPage: true });
    expect(savings).not.toContain("Price comparison by region");
    expect(savings.match(/<table /g)).toHaveLength(1);
    expect(savings).toContain('href="#/savings/sizing"');
    expect(savings).toMatch(
      /aria-label="[^".]*workload[^".]*prices[^".]*saved custom prices\."/,
    );
    expect(savings).toContain("Savings opportunity");
    expect(savings).not.toContain("Suggested CPU");
    shows(sizing, "Suggested CPU", "Suggested memory", "Pool A", "Pool B");
    hides(sizing, "Savings opportunity", "Price comparison by region");
  } finally {
    queries.removeQueries({ queryKey: ["savings"] });
  }
});

const series = (from: number, value: number, samples = 1) => [
  {
    id: "fleet",
    label: "Fleet",
    points: [{ at: from, value, samples }],
  },
];

test("spend reduction needs consecutive, fully priced windows and accepts genuine zeros", () => {
  const report = analyticsReport({
    from: 1,
    to: 2,
    width: 1,
    current: series(1, 2),
    previous: { from: 0, to: 1, series: series(0, 3) },
  });
  const partial = [
    {
      id: "fleet",
      label: "Fleet",
      points: [{ at: 1, value: 2, samples: 1, sourceTo: 1.5 }],
    },
  ];
  for (const [change, reduction] of [
    [{}, 1],
    [{ current: series(1, 5) }, -2],
    [{ current: series(1, 3) }, 0],
    [{ current: series(1, 0) }, 3],
    [{ current: series(1, 0, 0) }, null],
    [{ rateCardMissing: true }, null],
    [{ previous: null }, null],
    [{ current: partial }, null],
  ] as const)
    expect(
      spendReduction({ ...report, ...change } as typeof report),
      JSON.stringify(change),
    ).toBe(reduction);
});

test("Savings headline idle cost is the sum of the pool rows, and each card states its baseline", () => {
  const pools = listedPools("pool-a", "pool-b", "pool-c");
  cachePoolWeek({
    cost: { "pool-a": 10, "pool-b": 6 },
    idleCost: { "pool-a": 3, "pool-b": 2 },
  });
  try {
    const html = renderSavings(pools);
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
    shows(html, ">$3.00<", ">$2.00<");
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
  const pools = listedPools("pool-a", "pool-b");
  cachePoolWeek({
    cost: { "pool-a": 10, "pool-old": 6 },
    idleCost: { "pool-a": 3, "pool-old": 2 },
  });
  setDeletedPools(["pool-old", "pool-gone"]);
  try {
    const html = renderSavings(pools);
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

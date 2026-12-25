import { PoolOverview } from "./pool-overview.tsx";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PoolSnapshot } from "../manager/fleet/routes.ts";
import {
  containerRows,
  sameRunnerRow,
  selectRows,
  type ContainerRow,
  type FleetResponse,
  type Pool,
} from "./fleet-model.ts";
import { dashboardHref, parseDashboardRoute } from "./dashboard-navigation.ts";
import {
  collectFleetAttentionItems,
  FleetAttention,
  PoolDirectory,
  summarizeFleetHealth,
} from "./dashboard-pages.tsx";
import {
  FleetTotals,
  initialRunnerTableState,
  PoolsPanel,
  RunnerTable,
} from "./fleet-view.tsx";
import { RunnerDetail, RunnerDiagnostics } from "./runner-detail.tsx";
import { PoolLayoutFields } from "./pool-layout-fields.tsx";
import {
  buildRemoteBuilderPayload,
  emptyRemoteBuilderDraft,
  remoteBuilderDraftFromConfig,
  RemoteBuilderFields,
  validateRemoteBuilderDraft,
} from "./remote-builder-fields.tsx";
import {
  computeResourceEnvelope,
  readResourceLimits,
  ResourceLimitFields,
  runnerLimitsGuideUrl,
  runnerSizePresets,
} from "./runner-resource-fields.tsx";
import {
  ALLOWED_REMOTE_BUILDER_CREDENTIAL_KEYS,
  defaultPodResourceCeiling,
  minimumPodResourceCeiling,
} from "../../packages/control/store/runner-resources.ts";
import {
  readFleet,
  requestFleet,
  snapshotContainer,
  snapshotPod,
  snapshotPool,
  snapshotRunner,
} from "./tests/fleet-snapshots.ts";
import { hides, shows } from "./tests/markup.ts";

const mib = 2 ** 20;
const gib = 2 ** 30;

/** A pod on Bunny's default 8-core, 32 GB maximum with one running container. */
const podOn = (
  id: string,
  pod: Parameters<typeof snapshotPod>[1] = {},
  container: Parameters<typeof snapshotContainer>[1] = {},
) =>
  snapshotPod(id, {
    cpuLimitCores: 8,
    ramLimitBytes: 32 * gib,
    containers: [snapshotContainer(`c-${id}`, container)],
    ...pod,
  });

const renderDiagnostics = (row: ContainerRow) =>
  renderToStaticMarkup(<RunnerDiagnostics row={row} />);
const renderDetail = (row: ContainerRow, viewLogs = false) =>
  renderToStaticMarkup(<RunnerDetail row={row} viewLogs={viewLogs} />);

/** The rows a runner table filter keeps, by worker name. */
const filterRows = (
  rows: ContainerRow[],
  filter: Partial<typeof initialRunnerTableState.filter>,
) =>
  selectRows(
    rows,
    { ...initialRunnerTableState.filter, ...filter },
    "worker",
    "ascending",
  );

function renderRunnerTable(
  pools: readonly Pool[],
  rows: ReturnType<typeof containerRows>,
) {
  return renderToStaticMarkup(
    <RunnerTable
      rows={rows}
      pools={pools}
      completeCoverage
      state={initialRunnerTableState}
      onChange={() => {}}
    />,
  );
}

function renderPoolPanel(
  pool: Pool,
  options: Pick<
    Parameters<typeof PoolsPanel>[0],
    "period" | "onPeriodChange"
  > = {},
) {
  return renderToStaticMarkup(
    <PoolsPanel
      pool={pool}
      status=""
      {...options}
      actions={{
        deleting: new Set(),
        power: {
          changes: new Map(),
          gates: undefined,
          allowed: () => false,
          change: () => {},
        },
      }}
    />,
  );
}

/** The headline value and detail text of the KPI card with this label. */
function statCard(html: string, label: string) {
  const card =
    html
      .split('data-slot="stat-card"')
      .find((part) => new RegExp(`>${label}<`).test(part)) ?? "";
  return {
    value: /data-slot="stat-value"[^>]*>([^<]*)</.exec(card)?.[1],
    detail: /data-slot="stat-detail"[^>]*>([^<]*)</.exec(card)?.[1],
  };
}

test("renders observed usage against configured runner limits without leaking Bunny pod maximums onto Fleet or Pool cards", async () => {
  const { pools } = await readFleet({
    readJobCounts: async () =>
      new Map([["pool", { jobsRun: 14, passed: 12, failed: 2 }]]),
    readPools: async () => [
      snapshotPool("pool", {
        revision: 0,
        name: "Pool",
        region: "region",
        desired: 3,
        effectiveOperatingMaximum: 6,
        inFlight: 1,
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        current: {
          runners: [
            snapshotRunner("runner", {
              name: "Runner",
              resourceLimits: { cpuMillis: 1_250, memoryMiB: 512 },
              pods: [
                podOn("pod", {
                  region: "region",
                  cpuCores: 0.5,
                  ramBytes: 256 * mib,
                }),
              ],
            }),
          ],
        },
      }),
    ],
  });
  const rows = containerRows(pools);
  const table = renderRunnerTable(pools, rows);
  expect(table).toContain('href="#/pools/pool"');
  expect(table).not.toContain("All pools");
  expect(table.match(/data-slot="table-head"/g)).toHaveLength(7);
  expect(table).toContain(
    'role="meter" aria-label="Runner CPU use" aria-valuemin="0" aria-valuemax="1.25" aria-valuenow="0.5" aria-valuetext="0.5 cores / 1.25 cores · 40%"',
  );
  expect(table).toContain(
    'aria-label="Runner memory use" aria-valuemin="0" aria-valuemax="536870912" aria-valuenow="268435456" aria-valuetext="256 MB / 512 MB · 50%"',
  );
  expect(
    table.match(/data-slot="utilization-bar" data-level="low"/g),
  ).toHaveLength(2);
  const [first] = rows;
  if (!first) throw new Error("Expected a runner");
  const [unplanned] = containerRows([
    { ...first.pool, runners: [{ ...first.runner, pods: [] }] },
  ]);
  if (!unplanned) throw new Error("Expected a podless runner");
  expect(unplanned.pod.region).toBe("");
  expect(renderRunnerTable(pools, [unplanned])).toContain(
    "Region not recorded",
  );
  const diagnostics = renderDiagnostics(unplanned);
  expect(diagnostics).not.toContain("Planned region");
  expect(diagnostics).toContain("Not recorded");
  const detail = renderDiagnostics(first);
  shows(detail, "Custom · 1.25 cores / 512 MB", "0.5 cores / 1.25 cores · 40%");
  shows(detail, "256 MB / 512 MB · 50%");
  hides(detail, "Bunny per pod");
  const runnerPage = renderDetail(first);
  expect(statCard(runnerPage, "CPU")).toEqual({
    value: "0.5",
    detail: "0.5 cores / 1.25 cores · 40%",
  });
  expect(statCard(runnerPage, "Memory").value).toBe("256 MB");

  const pool = renderPoolPanel(pools[0]!, {
    period: "24h",
    onPeriodChange: () => {},
  });
  shows(pool, 'id="pools-heading"', 'href="#/pools"');
  expect(pool.match(/data-slot="stat-card"/g)).toHaveLength(6);
  shows(pool, "Standard · 2 cores / 8 GB", "1 × Custom", "0.5 cores");
  shows(pool, ">0.5 cores / 1.25 cores · 40%<");
  // The CPU headline is the number alone; the unit stays in the detail.
  expect(statCard(pool, "CPU")).toEqual({
    value: "0.5",
    detail: "0.5 cores / 1.25 cores · 40%",
  });
  expect(statCard(pool, "Memory").value).toBe("256 MB");
  // Without a configured limit the unit moves to the detail on its own.
  const [limited] = pools;
  if (!limited) throw new Error("Expected a pool");
  const { resourceLimits: _poolLimits, ...unlimited } = limited;
  const unlimitedHtml = renderToStaticMarkup(
    <PoolOverview
      pool={{
        ...unlimited,
        runners:
          unlimited.runners?.map(
            ({ resourceLimits: _runnerLimits, ...runner }) => runner,
          ) ?? null,
      }}
      period="7d"
    />,
  );
  expect(statCard(unlimitedHtml, "CPU")).toEqual({
    value: "0.5",
    detail: "0.5 cores",
  });
  expect(pool).toContain(
    'aria-label="Pool CPU use" aria-valuemin="0" aria-valuemax="1.25" aria-valuenow="0.5"',
  );
  hides(pool, "% of limit");
  shows(pool, "256 MB", "Jobs in period", "12 passed, 2 failed");
  const pending = renderToStaticMarkup(
    <PoolOverview pool={first.pool} period="7d" />,
  );
  expect(pending).toMatch(/>Jobs in period<.*?data-slot="stat-value"[^>]*>—</);
  expect(pending).not.toContain("12 passed");
  expect(pool).not.toContain("Bunny per pod");
});

test("shows near and over-limit diagnostics with actual usage, and filters runners by Size", async () => {
  const fleet = await readFleet({
    readPools: async () => [
      snapshotPool("pool-mix", {
        revision: 1,
        name: "Mixed pool",
        desired: 3,
        effectiveOperatingMaximum: 5,
        inFlight: 3,
        lastObservedAt: Date.now(),
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        current: {
          runners: [
            snapshotRunner("r-near", {
              release: "1.0.0",
              resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
              // 1.9 / 2.0 = 95% (>90% attention), even though Bunny pod ceiling is 8 vCPU.
              pods: [podOn("near", { cpuCores: 1.9, ramBytes: 4 * gib })],
            }),
            snapshotRunner("r-over", {
              release: "1.0.0",
              resourceLimits: { cpuMillis: 1_000, memoryMiB: 5_120 },
              // 1.2 / 1.0 = 120% (>100%: bar capped at value="1" while label displays 1.2 cores / 1 core (120%)).
              pods: [podOn("over", { cpuCores: 1.2, ramBytes: 6 * gib })],
            }),
          ],
        },
      }),
    ],
  });
  const rows = containerRows(fleet.pools);
  const html = renderRunnerTable(fleet.pools, rows);

  shows(html, "Standard · 2 cores / 8 GB", "Slim · 1 core / 5 GB");
  const details = rows.map(renderDiagnostics).join("");
  shows(details, "1.9 cores / 2 cores · 95%", "Near limit");
  shows(details, "1.2 cores / 1 core · 120%");
  // Over the limit, the gauge stays within its range and the text states the real share.
  expect(details).toContain(
    'aria-valuemax="1" aria-valuenow="1" aria-valuetext="1.2 cores / 1 core · 120%" data-slot="utilization-gauge" data-level="high"',
  );
  expect(details).toContain("Over limit");
  expect(html).toContain(">All sizes</option>");

  // Size filter narrows rows to the chosen size.
  const onlySlim = filterRows(rows, { size: "Slim · 1 core / 5 GB" });
  expect(onlySlim.map((r) => r.runner.id)).toEqual(["r-over"]);

  // Pool card shows runner count by size.
  const poolHtml = renderPoolPanel(fleet.pools[0]!);
  expect(poolHtml).toContain("1 × Slim, 1 × Standard");
});

/** One reporting pool with one busy runner, no limits and no job history. */
const totals = {
  desiredRunners: null,
  inFlightRunners: 0,
  observedRunners: 1,
  activeRunners: 1,
  observedPools: 1,
  unreportingPools: 0,
  totalPools: 1,
  readyPods: 1,
  connectedAgents: 1,
  busyAgents: 1,
  idleAgents: 0,
  pausedAgents: 0,
  startingRunners: 0,
  drainingRunners: 0,
  unregisteredPods: 0,
  totalRestarts: 0,
  jobsRunningNow: 1,
  jobsRun: null,
  jobsPassed: null,
  jobsFailed: null,
  cpuCores: null,
  cpuLimitCores: null,
  cpuUtilizationRatio: null,
  ramBytes: gib,
  ramLimitBytes: null,
  ramUtilizationRatio: null,
  egressBytesPerSecond: 0,
};

test("FleetTotals displays partial-fleet counts with coverage tip, visible reasons when zero report, and URL-synced period routes", () => {
  const partialHtml = renderToStaticMarkup(
    <FleetTotals
      period="7d"
      onPeriodChange={() => {}}
      values={{
        ...totals,
        desiredRunners: 4,
        inFlightRunners: 2,
        observedRunners: 2,
        activeRunners: 2,
        observedPools: 2,
        unreportingPools: 1,
        totalPools: 3,
        readyPods: 2,
        connectedAgents: 2,
        idleAgents: 1,
        jobsRun: 42,
        jobsPassed: 40,
        jobsFailed: 2,
        cpuCores: 1.5,
        cpuLimitCores: 16,
        cpuUtilizationRatio: 1.5 / 16,
        configuredCpuCores: 4,
        configuredCpuUtilizationRatio: 1.5 / 4,
        ramBytes: 4 * gib,
        ramLimitBytes: 64 * gib,
        ramUtilizationRatio: 4 / 64,
        configuredRamBytes: 16 * gib,
        configuredRamUtilizationRatio: 4 / 16,
      }}
    />,
  );
  shows(partialHtml, "1 pool not reporting", "Jobs run (7 d)", ">42<");
  shows(partialHtml, "40 passed, 2 failed", ">1.5 cores / 4 cores · 37.5%<");
  expect(statCard(partialHtml, "CPU").value).toBe("1.5");
  expect(statCard(partialHtml, "Memory").value).toBe("4 GB");
  expect(partialHtml).toContain(
    'aria-label="CPU use" aria-valuemin="0" aria-valuemax="4" aria-valuenow="1.5"',
  );
  expect(partialHtml).not.toContain("16 cores");

  const zeroHtml = renderToStaticMarkup(
    <FleetTotals
      period="24h"
      values={{
        ...totals,
        observedRunners: null,
        activeRunners: null,
        observedPools: 0,
        unreportingPools: 2,
        totalPools: 2,
        readyPods: null,
        connectedAgents: null,
        busyAgents: null,
        idleAgents: null,
        pausedAgents: null,
        startingRunners: null,
        drainingRunners: null,
        unregisteredPods: null,
        totalRestarts: null,
        jobsRunningNow: null,
        configuredCpuCores: null,
        configuredCpuUtilizationRatio: null,
        ramBytes: null,
        configuredRamBytes: null,
        configuredRamUtilizationRatio: null,
        egressBytesPerSecond: null,
      }}
    />,
  );
  shows(zeroHtml, "2 pools not reporting", "No pools reporting");
  shows(zeroHtml, "No job history yet");
  // The KPI cards give reasons; the traffic card below states its own.
  const zeroCards = zeroHtml.split('<section data-slot="card"')[0] ?? "";
  expect(zeroCards).not.toContain("unavailable");
  expect(zeroCards.match(/>—</g)).toHaveLength(4);

  // Period query parameter round-trips cleanly through dashboard navigation helpers.
  expect(dashboardHref({ section: "fleet", period: "24h" })).toBe("#/fleet");
  for (const [href, route] of [
    ["#/fleet?period=7d", { section: "fleet", period: "7d" }],
    ["#/pools?period=30d", { section: "pools", period: "30d" }],
    [
      "#/pools/pool-a?period=1h",
      { section: "pools", poolId: "pool-a", period: "1h" },
    ],
  ] as const) {
    expect(dashboardHref(route)).toBe(href);
    expect(parseDashboardRoute(href)).toEqual(route);
  }
});

/** The CPU and memory inputs of a limits editor as submitted. */
function limitFields(cpu?: string, memory?: string, prefix = "limit") {
  const fields = new FormData();
  if (cpu !== undefined) fields.set(`${prefix}Cpu`, cpu);
  if (memory !== undefined) fields.set(`${prefix}Memory`, memory);
  return fields;
}

const renderLimits = (
  props: Partial<Parameters<typeof ResourceLimitFields>[0]>,
) =>
  renderToStaticMarkup(
    <ResourceLimitFields
      ceiling={defaultPodResourceCeiling}
      prefix="poolLimit"
      {...props}
    />,
  );

const readLimits = (cpu?: string, memory?: string) =>
  readResourceLimits(
    limitFields(cpu, memory),
    "limit",
    defaultPodResourceCeiling,
  );

test("the resource editor accepts fractional cores and whole MiB within the ceiling", () => {
  expect(readLimits()).toEqual({});
  expect(readLimits("1.001", "512")).toEqual({
    cpuMillis: 1_001,
    memoryMiB: 512,
  });
  expect(() => readLimits("0.0005", "512")).toThrow("increments");
  expect(() => readLimits("8", "32769")).toThrow("whole MB");
  expect(() => readLimits("8", "1.5")).toThrow("whole MB");
});

test("closed grandfather gap: over-limit saved limits are rejected on save and input max stays capped at active runner maximum", () => {
  const saved = { cpuMillis: 2_000, memoryMiB: 8_192 };
  const read = (cpu: string, memory: string) =>
    readResourceLimits(
      limitFields(cpu, memory),
      "limit",
      minimumPodResourceCeiling,
      saved,
    );
  const editor = renderLimits({
    ceiling: minimumPodResourceCeiling,
    limits: saved,
    prefix: "limit",
  });
  shows(editor, 'max="1"', 'max="4096"', "Above Bunny&#x27;s maximum");
  shows(editor, "10 GB per runner");
  expect(() => read("2", "8192")).toThrow("increments");
  expect(read("1", "4096")).toEqual({ cpuMillis: 1_000, memoryMiB: 4_096 });
});

test("a refused limit is marked next to its own input", () => {
  const fields = limitFields("0.0005");
  let refused: (Error & { field?: string }) | undefined;
  try {
    readResourceLimits(fields, "limit", defaultPodResourceCeiling);
  } catch (error) {
    refused = error as Error & { field?: string };
  }
  expect(refused?.field).toBe("limitCpu");
  const editor = renderLimits({
    prefix: "limit",
    errors: { limitCpu: refused!.message },
  });
  expect(editor).toMatch(
    /<input[^>]* aria-invalid="true" aria-describedby="limitCpu-error"[^>]* name="limitCpu"/,
  );
  expect(editor).toContain(`id="limitCpu-error">${refused!.message}</span>`);
  expect(editor.match(/aria-invalid/g)).toHaveLength(1);
});

test("presets match GitHub runner shapes, disable sizes above pod maximum with reasons, and envelope computes 64 MiB blocks", () => {
  const fullPresets = runnerSizePresets(defaultPodResourceCeiling);
  expect(
    fullPresets.map((p) => [p.id, p.cpuMillis, p.memoryMiB, p.available]),
  ).toEqual([
    ["slim", 1_000, 5_120, true],
    ["compact", 2_000, 2_048, true],
    ["standard", 2_000, 8_192, true],
    ["large", 4_000, 16_384, true],
    ["xl", 8_000, 32_768, true],
  ]);

  const trialPresets = runnerSizePresets(minimumPodResourceCeiling);
  expect(
    trialPresets.every((p) => !p.available && p.unavailableReason !== null),
  ).toBe(true);
  expect(trialPresets.find((p) => p.id === "slim")?.unavailableReason).toBe(
    "Above Bunny's maximum memory (4 GB)",
  );
  expect(trialPresets.find((p) => p.id === "compact")?.unavailableReason).toBe(
    "Above Bunny's maximum CPU (1 core)",
  );

  // 700 MiB -> Math.ceil(700 / 64) = 11 Bunny 64 MiB blocks.
  const rightSized = computeResourceEnvelope(
    { cpuText: "2", memoryText: "700" },
    defaultPodResourceCeiling,
    4,
  );
  expect(rightSized).toMatchObject({
    effectiveCpuCores: 2,
    effectiveMemoryMiB: 700,
    memoryBlocks64MiB: 11,
    cpuCeilingPercent: 25,
    memoryCeilingPercent: 2,
    sizing: "right-sized",
    poolMaxRunners: 4,
    poolMaxCpuCores: 8,
    poolMaxMemoryMiB: 2_800,
    poolMaxMemoryBlocks64MiB: 44,
  });

  // Blank inputs inherit the pod maximum (100% -> near-ceiling).
  const inherited = computeResourceEnvelope(
    { cpuText: "", memoryText: "" },
    defaultPodResourceCeiling,
    2,
  );
  expect(inherited).toMatchObject({
    effectiveCpuCores: 8,
    effectiveMemoryMiB: 32_768,
    cpuInherited: true,
    memoryInherited: true,
    memoryBlocks64MiB: 512,
    cpuCeilingPercent: 100,
    memoryCeilingPercent: 100,
    sizing: "near-ceiling",
    poolMaxCpuCores: 16,
    poolMaxMemoryMiB: 65_536,
  });

  const html = renderLimits({
    limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
    maxRunners: 3,
  });
  shows(html, "Resulting runner size", "Good size", "Slim · 1 core / 5 GB");
  shows(html, "(like ubuntu-slim)", "Standard · 2 cores / 8 GB");
  shows(html, "(like ubuntu-latest (private))", "Large · 4 cores / 16 GB");
  shows(html, "(like ubuntu-latest (public) / 4-core)", "XL · 8 cores / 32 GB");
  shows(html, "(like 8-core larger)", "10 GB per runner", "128 × 64 MB blocks");
  shows(html, "25% of Bunny&#x27;s maximum CPU");
  shows(html, "25% of Bunny&#x27;s maximum memory", "Pool total (3 runners)");
  shows(html, "6 cores · 24 GB");
  shows(html, "min-h-7 px-2.5 py-1 text-[length:var(--text-xs)]");
  hides(html, "!min-h-7");
  expect(runnerLimitsGuideUrl).toBe(
    "https://github.com/jatmn/MagicKites/blob/main/docs/runner-limits.md",
  );
  expect(html).toContain(
    "Each size sets CPU and memory limits with 10 GB of temporary disk per runner.",
  );
  expect(html).toContain(
    `<a href="${runnerLimitsGuideUrl}" target="_blank" rel="noopener noreferrer">Runner limits guide</a>`,
  );
  expect(html.replace(/<[^>]+>/g, " ").toLowerCase()).not.toContain("ceiling");

  // On a 4 core / 32 GB account, XL is disabled with an exact reason.
  const fourCoreHtml = renderLimits({
    ceiling: { cpuMillis: 4_000, memoryBytes: 32 * gib },
  });
  expect(fourCoreHtml).toMatch(
    /<button[^>]*disabled=""[^>]*aria-label="XL · 8 cores \/ 32 GB \(like 8-core larger\) — Above Bunny&#x27;s maximum CPU \(4 cores\)"/,
  );
});

const readCpuOnly = (
  cpu: string,
  prefix: string,
  ...rest: [
    ceiling?: Parameters<typeof readResourceLimits>[2],
    saved?: Parameters<typeof readResourceLimits>[3],
    options?: Parameters<typeof readResourceLimits>[4],
  ]
) => {
  const [ceiling = defaultPodResourceCeiling, ...others] = rest;
  const fields = limitFields(cpu, "", prefix);
  return readResourceLimits(fields, prefix, ceiling, ...others);
};

test("custom CPU-only entry defaults memory to 4 GiB per vCPU for pools while overrides still inherit pool memory", () => {
  expect(readCpuOnly("4", "poolLimit")).toEqual({
    cpuMillis: 4_000,
    memoryMiB: 16_384,
  });

  // Caps to pod maximum memory if 4 GiB/vCPU exceeds account pod maximum memory.
  expect(
    readCpuOnly("4", "poolLimit", { cpuMillis: 4_000, memoryBytes: 8 * gib }),
  ).toEqual({ cpuMillis: 4_000, memoryMiB: 8_192 });

  // Legacy CPU-only saved pool limit stays untouched during unrelated edits.
  expect(
    readCpuOnly("2", "poolLimit", undefined, { cpuMillis: 2_000 }),
  ).toEqual({
    cpuMillis: 2_000,
  });

  // Runner overrides leave blank memory omitted so it inherits the pool limit.
  expect(
    readCpuOnly("3", "override0", undefined, undefined, {
      defaultMemoryForCpu: false,
    }),
  ).toEqual({ cpuMillis: 3_000 });

  // Untouched legacy CPU-only saved pool limit displays Bunny's maximum memory (matching what runs and saves unchanged).
  const legacyCpuOnlyHtml = renderLimits({ limits: { cpuMillis: 4_000 } });
  shows(legacyCpuOnlyHtml, "32 GB (Bunny&#x27;s maximum)");
  shows(legacyCpuOnlyHtml, 'placeholder="Bunny&#x27;s maximum (not set)"');
  hides(legacyCpuOnlyHtml, "default 4 GB/core");

  // New/edited CPU-only pool envelope previews the 4 GiB/vCPU default.
  expect(
    computeResourceEnvelope(
      { cpuText: "4", memoryText: "" },
      defaultPodResourceCeiling,
    ),
  ).toMatchObject({
    effectiveCpuCores: 4,
    effectiveMemoryMiB: 16_384,
    memorySource: "cpu-default",
    memoryDefaultCapped: false,
  });
  expect(
    computeResourceEnvelope(
      { cpuText: "4", memoryText: "" },
      defaultPodResourceCeiling,
      null,
      null,
      { defaultMemoryForCpu: false },
    ),
  ).toMatchObject({
    effectiveCpuCores: 4,
    effectiveMemoryMiB: 32_768,
    memorySource: "ceiling",
  });
});

test("invalid resource limits show invalid sizing and overrides inherit pool limits without a pod-ceiling clear button", () => {
  for (const [cpuText, memoryText, sizes] of [
    ["0.0005", "512", { effectiveCpuCores: null, effectiveMemoryMiB: 512 }],
    ["2", "1.5", { effectiveCpuCores: 2, effectiveMemoryMiB: null }],
    ["-1", "512", { effectiveCpuCores: null }],
  ] as const)
    expect(
      computeResourceEnvelope(
        { cpuText, memoryText },
        defaultPodResourceCeiling,
      ),
    ).toMatchObject({ ...sizes, sizing: "invalid" });

  const inherited = computeResourceEnvelope(
    { cpuText: "3", memoryText: "" },
    defaultPodResourceCeiling,
    null,
    { cpuMillis: 2_000, memoryMiB: 2_048 },
  );
  expect(inherited).toMatchObject({
    effectiveCpuCores: 3,
    effectiveMemoryMiB: 2_048,
    cpuSource: "explicit",
    memorySource: "pool",
    sizing: "right-sized",
  });

  const overridePartial = renderLimits({
    limits: { cpuMillis: 3_000 },
    prefix: "override0",
    isOverride: true,
    inheritedLimits: { cpuMillis: 2_000, memoryMiB: 2_048 },
  });
  hides(overridePartial, "Use Bunny&#x27;s maximum");
  shows(overridePartial, "2 GB (from pool)", "Good size");

  const overrideBlank = renderLimits({
    prefix: "override1",
    isOverride: true,
    inheritedLimits: {},
  });
  expect(overrideBlank).not.toContain("Use Bunny&#x27;s maximum");
  expect(overrideBlank).toContain("Set at least one limit");
  expect(overrideBlank).not.toContain("Close to Bunny&#x27;s maximum");

  const invalidRender = renderLimits({
    limits: { cpuMillis: 0, memoryMiB: 512 },
  });
  expect(invalidRender).toContain("Invalid limit");
  expect(invalidRender).not.toContain("Good size");
});

/** A connected agent, busy when it has a job. */
const agentOn = (
  id: string,
  job: {
    id: string;
    label: string;
    startedAt: number;
    webUrl: string;
  } | null = null,
) => ({
  id: `agent-${id}`,
  name: `bk-${id}`,
  connection: "connected" as const,
  activity: job ? ("busy" as const) : ("idle" as const),
  paused: false,
  job,
});

test("renders real runner lifecycle states, job links, failure reasons, and stale last-known age consistently in RunnerTable and RunnerDetail", async () => {
  const now = Date.now();
  const jobUrl = "https://buildkite.com/acme/pipeline/builds/42#job-1";
  // Two cores without memory readings, before Buildkite answered.
  const unread = {
    status: "Running",
    agent: "unknown" as const,
    cpuLimitCores: 2,
    ramLimitBytes: null,
  };
  const { pools } = await readFleet({
    readPools: async () => [
      snapshotPool("pool-live", {
        revision: 1,
        name: "Live pool",
        inFlight: 4,
        lastObservedAt: now,
        current: {
          agentsReadable: true,
          runners: [
            snapshotRunner("r-queued", {
              name: "ci-queued",
              plannedRegion: "la",
              state: "creating",
            }),
            snapshotRunner("r-pulling", {
              name: "ci-pulling",
              plannedRegion: "la",
              state: "starting",
              pods: [
                podOn(
                  "pull",
                  { ...unread, status: "Pending" },
                  { status: "PullingImage", ready: false },
                ),
              ],
            }),
            snapshotRunner("r-busy", {
              name: "ci-busy",
              release: "0.2.0",
              pods: [
                podOn(
                  "busy",
                  {
                    ...unread,
                    firstSeenAt: now - 60_000,
                    agent: agentOn("busy", {
                      id: "job-1",
                      label: "Build & test",
                      startedAt: now - 10_000,
                      webUrl: jobUrl,
                    }),
                    cpuCores: 1,
                  },
                  { status: "Running" },
                ),
              ],
            }),
            snapshotRunner("r-failed", {
              name: "ci-failed",
              release: "0.2.0",
              pods: [
                podOn(
                  "failed",
                  { ...unread, region: "LA", firstSeenAt: now - 120_000 },
                  {
                    status: "CrashLoopBackOff",
                    ready: false,
                    restarts: 3,
                    exitCode: 137,
                  },
                ),
              ],
            }),
          ],
        },
      }),
      snapshotPool("pool-stale", {
        revision: 1,
        name: "Stale pool",
        queue: "ci-stale",
        region: "NY",
        inFlight: 1,
        lastObservedAt: now - 40_000,
        queueAgents: null,
        current: {
          agentsReadable: false,
          runners: [
            snapshotRunner("r-stale", {
              name: "ci-stale",
              release: "0.2.0",
              pods: [
                podOn(
                  "stale",
                  {
                    ...unread,
                    region: "NY",
                    firstSeenAt: now - 300_000,
                    lastKnownAgent: {
                      observedAt: now - 40_000,
                      agent: agentOn("stale"),
                    },
                    cpuCores: 0.1,
                  },
                  { status: "Running" },
                ),
              ],
            }),
          ],
        },
      }),
    ],
  });
  const rows = containerRows(pools, now);
  const tableHtml = renderRunnerTable(pools, rows);
  const rowOf = (id: string) => rows.find((row) => row.runner.id === id)!;
  expect(rowOf("r-queued").pod.region).toBe("la");
  expect(rowOf("r-pulling").pod.region).toBe("DE");
  expect(tableHtml).toContain("Planned · la");
  expect(tableHtml.match(/<option value="la"/gi)).toHaveLength(1);
  for (const region of ["la", "LA"]) {
    const selected = filterRows(rows, { region });
    expect(selected.map((row) => row.worker)).toEqual([
      "ci-failed",
      "ci-queued",
    ]);
  }
  shows(tableHtml, "Queued", "Pulling image", "Running job");
  shows(tableHtml, `href="${jobUrl}"`, "Build &amp; test", "Failed");
  shows(tableHtml, "Restarting repeatedly");
  expect(tableHtml).toMatch(/Idle, last seen 4\d s ago/);
  expect(tableHtml).toContain('data-tone="attention"');
  expect(tableHtml).toContain("MagicKites couldn&#x27;t read Buildkite agents");

  const staleDetailHtml = renderDetail(rowOf("r-stale"));
  expect(staleDetailHtml).toMatch(/Idle, last seen 4\d s ago/);
  shows(staleDetailHtml, 'data-tone="attention"');
  shows(staleDetailHtml, "MagicKites couldn&#x27;t read Buildkite agents");
  expect(renderDiagnostics(rowOf("r-stale"))).toContain("Last checked");

  const failedDetailHtml = renderDetail(rowOf("r-failed"));
  shows(failedDetailHtml, "Failed", "Restarting repeatedly");

  const queuedDetailHtml = renderDetail(rowOf("r-queued"), true);
  expect(queuedDetailHtml).toContain("Queued");
  expect(renderDiagnostics(rowOf("r-queued"))).toContain("Not created yet");
  expect(queuedDetailHtml).not.toContain("Show recent logs");
});

test("surfaces limit enforcement state in fleet table, pool overview, and pool directory without showing unenforced or unreported limits as enforced", async () => {
  const now = Date.now();
  const baseReported = {
    receivedAt: now,
    memoryBytes: 64 * mib,
    memoryPressure: null,
    oomKills: 0,
    throttledSeconds: 0,
    buildsBytes: 4096,
    leftovers: [],
    job: null,
  };
  const reportedByPod = new Map<
    string,
    typeof baseReported & {
      limitEnforcement?: "cgroup-v2" | "supervisor" | "none";
    }
  >([
    ["pod-cgroup", { ...baseReported, limitEnforcement: "cgroup-v2" }],
    ["pod-sup", { ...baseReported, limitEnforcement: "supervisor" }],
    ["pod-none", { ...baseReported, limitEnforcement: "none" }],
    ["pod-partial-sup", { ...baseReported, limitEnforcement: "supervisor" }],
  ]);
  const limits = { resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 } };
  function enforcementPool(
    name: string,
    settings: Pick<PoolSnapshot, "resourceLimits">,
    runners: [runner: string, pod: string][],
  ): PoolSnapshot {
    return snapshotPool(`pool-${name.toLowerCase()}`, {
      revision: 1,
      name: `${name} pool`,
      inFlight: runners.length,
      lastObservedAt: now,
      ...settings,
      current: {
        runners: runners.map(([runner, pod]) =>
          snapshotRunner(`r-${runner}`, {
            release: "0.2.0",
            ...settings,
            pods: [
              podOn(
                pod,
                {
                  firstSeenAt: now - 30_000,
                  status: "Running",
                  cpuCores: 0.5,
                  ramBytes: 256 * mib,
                },
                { status: "Running" },
              ),
            ],
          }),
        ),
      },
    });
  }

  const { pools } = await readFleet({
    reported: (podId) => reportedByPod.get(podId) ?? null,
    readPools: async () => [
      enforcementPool("Enforced", limits, [
        ["cg", "pod-cgroup"],
        ["sup", "pod-sup"],
      ]),
      enforcementPool("Unenforced", limits, [
        ["ok", "pod-sup"],
        ["none", "pod-none"],
      ]),
      enforcementPool("Unreported", limits, [
        ["p1", "pod-partial-sup"],
        ["p2", "pod-missing"],
      ]),
      enforcementPool("Unlimited", {}, [["unlim", "pod-unlim"]]),
    ],
  });

  // 1. All active runners reporting cgroup-v2 or supervisor -> Enforced.
  const panelOf = (id: string) =>
    renderPoolPanel(pools.find((pool) => pool.id === id)!);
  const enforcedPanel = panelOf("pool-enforced");
  hides(enforcedPanel, "Limits not enforced", ">Enforced<");

  // 2. Any runner reporting none -> Not enforced (never looks active/enforced).
  const unenforcedPanel = panelOf("pool-unenforced");
  expect(unenforcedPanel).toContain("Limits not enforced");
  expect(unenforcedPanel).not.toContain(">Enforced<");

  // 3. Any runner missing telemetry -> Not checked (never Enforced).
  const unreportedPanel = panelOf("pool-unreported");
  hides(unreportedPanel, "Not checked", "Limits not enforced", ">Enforced<");

  // 4. Pool with no configured limits -> no enforcement row.
  const unlimitedPanel = panelOf("pool-unlimited");
  expect(unlimitedPanel).not.toContain("Limit enforcement");

  // 5. Only failed enforcement needs attention in the directory.
  const directory = renderToStaticMarkup(<PoolDirectory pools={pools} />);
  expect(directory).not.toContain(">Enforced<");
  expect(directory).toContain(">Limits not enforced<");
  expect(directory).not.toContain(">Not checked<");
  expect(directory.toLowerCase()).not.toContain("ceiling");

  // Per-runner enforcement is shown in the technical details.
  const rows = containerRows(pools, now);
  const table = rows.map(renderDiagnostics).join("");
  const labels = table.replace(/<span aria-hidden="true"[^>]*><\/span>/g, "");
  expect(labels).toContain(
    'title="Enforced (cgroup v2) · Measured inside the runner">Enforced</span>',
  );
  expect(labels).toContain(
    'title="Enforced (in-container supervisor) · Measured inside the runner">Enforced</span>',
  );
  expect(labels).toContain(
    'title="Not enforced (Bunny&#x27;s maximum applies) · Measured inside the runner">Not enforced</span>',
  );
  expect(table).toContain("Awaiting limit report");
  expect(table.toLowerCase()).not.toContain("ceiling");

  const missingRow = rows.find((r) => r.runner.id === "r-p2")!;
  const updatedRow = {
    ...missingRow,
    pod: {
      ...missingRow.pod,
      reported: { ...baseReported, limitEnforcement: "supervisor" as const },
    },
  };
  expect(sameRunnerRow(missingRow, updatedRow)).toBe(false);
});

test("flags grandfathered over-limit pools in Fleet, marks runners unhealthy when an extra container fails, and renders PoolLayoutFields headroom without ceiling prose", async () => {
  const now = Date.now();
  const postgres = {
    name: "postgres",
    registryId: "dockerhub",
    image: {
      namespace: "library",
      name: "postgres",
      tag: "16-alpine",
      digest: `sha256:${"d".repeat(64)}`,
    },
  };
  const fleetData = await readFleet({
    readPodCeiling: async () => minimumPodResourceCeiling,
    readPools: async () => [
      snapshotPool("pool-over", {
        revision: 3,
        name: "Over-limit pool",
        inFlight: 1,
        lastObservedAt: now,
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        runnerResources: {
          limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
          overrides: [],
        },
        extraContainers: [{ ...postgres, cpuMillis: 1_000, memoryMiB: 2_048 }],
        volumes: [{ name: "pgdata", sizeGb: 20 }],
        current: {
          agentsReadable: true,
          runners: [
            snapshotRunner("r-multi", {
              name: "ci-pg-01",
              release: "0.2.0",
              digest: postgres.image.digest,
              pods: [
                podOn("multi", {
                  firstSeenAt: now - 30_000,
                  status: "Running",
                  agent: agentOn("multi"),
                  cpuCores: 0.5,
                  ramBytes: 256 * mib,
                  ephemeralBytes: Math.round(8.5 * gib),
                  ephemeralLimitBytes: 10 * gib,
                  containers: [
                    snapshotContainer("c-runner", { status: "Running" }),
                    snapshotContainer("c-pg", {
                      name: "postgres",
                      status: "CrashLoopBackOff",
                      ready: false,
                      restarts: 2,
                      exitCode: 1,
                    }),
                  ],
                }),
              ],
            }),
          ],
        },
      }),
    ],
  });
  const { pools } = fleetData;
  expect(pools[0]!.podLimitsExceeded?.length).toBeGreaterThan(0);

  // Fleet surfaces an immediate visible alert banner + Pool Settings link BEFORE any scale-up is attempted.
  const attentionHtml = renderToStaticMarkup(
    <FleetAttention data={fleetData} canCreate={false} />,
  );
  shows(attentionHtml, "Over-limit pool: saved limits exceed active maximum");
  shows(attentionHtml, 'data-slot="attention-item"', "#/pools/pool-over");
  expect(summarizeFleetHealth(fleetData, undefined)).toMatchObject({
    label: "Critical",
    tone: "critical",
  });
  expect(collectFleetAttentionItems(fleetData, undefined)).toContainEqual(
    expect.objectContaining({
      id: "pool-limits:pool-over",
      severity: "critical",
      href: "#/pools/pool-over",
    }),
  );

  const panelHtml = renderPoolPanel(pools[0]!);
  shows(panelHtml, "Saved limits exceed Bunny’s maximum");
  hides(panelHtml, "Services per runner", "Persistent volumes");
  expect(panelHtml.replace(/<[^>]+>/g, " ").toLowerCase()).not.toContain(
    "ceiling",
  );

  // Even the runner row is marked Failed when sibling sidecar postgres is in CrashLoopBackOff.
  const rows = containerRows(pools, now);
  const runnerRow = rows.find((row) => row.container.name === "runner")!;
  expect(runnerRow.state).toBe("Failed");
  expect(runnerRow.lifecycle?.detail).toContain(
    "Service postgres: Restarting repeatedly",
  );

  const detailHtml = renderDiagnostics(runnerRow);
  shows(detailHtml, 'data-slot="card-title">Services</h2>', "postgres");
  shows(detailHtml, "CrashLoopBackOff", "Restarts: 2");

  // PoolLayoutFields shows live spare capacity, fixed 10 GB disk, 10 MB/s, $0.10/GB-month, and exact over-limit errors.
  const layoutHtml = renderToStaticMarkup(
    <PoolLayoutFields
      ceiling={defaultPodResourceCeiling}
      runnerLimits={{ cpuMillis: 7_000, memoryMiB: 28_672 }}
      extraContainers={[
        {
          ...postgres,
          keepEnvironmentKeys: ["POSTGRES_PASSWORD"],
          cpuMillis: 2_000,
          memoryMiB: 8_192,
        },
      ]}
      volumes={[
        { name: "cache", sizeGb: 25, runnerMountPath: "/var/lib/ci-cache" },
      ]}
      onExtraContainersChange={() => {}}
      onVolumesChange={() => {}}
    />,
  );
  shows(layoutHtml, "Above Bunny&#x27;s maximum", "9 cores of 8 cores");
  shows(layoutHtml, "1 of 2 configured");
  expect(layoutHtml).not.toMatch(/<p[ >]/);
  shows(layoutHtml, "10 GB per service", "10 GB (fixed per service)");
  shows(layoutHtml, "Look up exact version", "Saved variables (values hidden");
  shows(layoutHtml, "POSTGRES_PASSWORD", "10 MB/s read/write");
  shows(layoutHtml, "$0.10/GB-month", "$2.50/mo per replica");
  expect(layoutHtml).toContain(
    "Total CPU (9 cores across runner and extra services) is above Bunny&#x27;s maximum (8 cores).",
  );
  expect(layoutHtml.replace(/<[^>]+>/g, " ").toLowerCase()).not.toContain(
    "ceiling",
  );
});

test("FleetTotals displays partial configured-limit coverage, canceled jobs, and no busy-share meter on Jobs card", async () => {
  const fleet = await readFleet({
    readJobCounts: async () =>
      new Map([
        [
          "pool-configured",
          { jobsRun: 15, passed: 10, failed: 2, canceled: 3 },
        ],
      ]),
    readPools: async () => [
      snapshotPool("pool-configured", {
        revision: 1,
        name: "Configured",
        desired: 1,
        inFlight: 1,
        lastObservedAt: Date.now(),
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        current: {
          runners: [
            snapshotRunner("r1", {
              release: "1.0.0",
              resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
              pods: [podOn("p1", { cpuCores: 1.5, ramBytes: 4 * gib })],
            }),
          ],
        },
      }),
      snapshotPool("pool-unconfigured", {
        revision: 1,
        name: "Unconfigured",
        desired: 1,
        inFlight: 1,
        lastObservedAt: Date.now(),
        current: {
          runners: [
            snapshotRunner("r2", {
              release: "1.0.0",
              pods: [podOn("p2", { cpuCores: 3.0, ramBytes: 12 * gib })],
            }),
          ],
        },
      }),
    ],
  });
  const totalsHtml = renderToStaticMarkup(
    <FleetTotals
      values={fleet.totals}
      period="24h"
      onPeriodChange={() => {}}
    />,
  );
  expect(totalsHtml).toContain(
    "1.5 cores used against 2 cores configured across 1 of 2 runners",
  );
  shows(totalsHtml, "4 GB used against 8 GB configured across 1 of 2 runners");
  shows(totalsHtml, "1.5 cores / 2 cores · 75% (partial)");
  shows(totalsHtml, "4 GB / 8 GB · 50% (partial)");
  shows(totalsHtml, 'data-slot="utilization-gauge" data-level="elevated"');
  shows(totalsHtml, "10 passed, 2 failed, 3 canceled");
  hides(totalsHtml, 'data-metric="jobs"');

  const poolHtml = renderPoolPanel(fleet.pools[0]!, { period: "24h" });
  expect(poolHtml).toContain("10 passed, 2 failed, 3 canceled");

  // RunnerDetail matches Fleet/Pool configured-limit rules for both configured and unconfigured pools.
  const rows = containerRows(fleet.pools);
  const configuredDetail = renderDiagnostics(rows[0]!);
  shows(configuredDetail, "CPU used / limit", "Memory used / limit");
  shows(configuredDetail, "1.5 cores / 2 cores · 75%", "4 GB / 8 GB · 50%");
  hides(configuredDetail, "Bunny maximum");

  const byMaximum = filterRows(rows, { size: "Bunny maximum" });
  expect(byMaximum.map((row) => row.runner.id)).toEqual(["r2"]);
  const unconfiguredDetail = renderDetail(rows[1]!);
  shows(unconfiguredDetail, ">CPU<", ">Memory<");
  hides(unconfiguredDetail, "No limit set");
  shows(unconfiguredDetail, "Bunny maximum", "3 cores / 8 cores");
  shows(unconfiguredDetail, "12 GB / 32 GB");
});

test("Fleet distinguishes an unreadable Buildkite queue from runner startup and shows recorded data", async () => {
  const fleet = await readFleet({
    readPools: async () => [
      snapshotPool("pilot", {
        name: "Pilot",
        inFlight: 1,
        lastObservedAt: 1,
        queueAgents: null,
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        current: {
          agentsReadable: false,
          runners: [
            snapshotRunner("runner", {
              state: "starting",
              recordedRelease: "0.1.0-pilot.4",
              resourceLimits: { cpuMillis: 1_000 },
              pods: [
                podOn(
                  "pod",
                  { status: "Running", agent: "unknown", ramBytes: 0 },
                  {
                    restarts: 2,
                    exitCode: 137,
                    reason: "OOMKilled",
                    restartObservedAt: 1_800_000_000_000,
                  },
                ),
              ],
            }),
          ],
        },
      }),
    ],
  });
  expect(summarizeFleetHealth(fleet, undefined).label).toBe("Attention");
  const attention = collectFleetAttentionItems(fleet, {
    alerts: Array.from({ length: 5 }, (_, i) => ({
      kind: "test",
      key: String(i),
      severity: "warning",
      message: "Warning " + i,
    })),
  });
  expect(attention.filter((item) => item.id.startsWith("alert:"))).toHaveLength(
    5,
  );
  expect(attention).toContainEqual(
    expect.objectContaining({
      id: "pool-buildkite:pilot",
      href: "#/pools/pilot",
    }),
  );
  const rows = containerRows(fleet.pools);
  const table = renderRunnerTable(fleet.pools, rows);
  const detail = renderDetail(rows[0]!);
  for (const html of [table, detail]) {
    expect(html).toContain("0.1.0-pilot.4");
    expect(html).toContain("MagicKites couldn&#x27;t read Buildkite agents");
    expect(html).not.toContain("Connecting to Buildkite");
  }
  shows(detail, "1 core", "8 GB");
  const diagnostics = rows.map(renderDiagnostics).join("");
  shows(diagnostics, "OOMKilled", new Date(1_800_000_000_000).toISOString());
  expect(table).not.toContain(">Not checked<");
  expect(detail).not.toContain("Idle");
  expect(filterRows(rows, { release: "0.1.0-pilot.4" })).toHaveLength(1);
});

test("RemoteBuilderFields renders plain-language no-Docker note, preserves masked credentials, validates endpoints, and clears cleanly", async () => {
  const hosts = {
    dockerHost: "tcp://docker.internal:2376",
    buildkitHost: "tls://buildkit.internal:1234",
  };
  const initialDraft = remoteBuilderDraftFromConfig({
    ...hosts,
    credentialsConfigured: true,
    credentialKeys: ["BUILDKIT_TLS_CA", "BUILDKIT_TLS_KEY"],
  });
  expect(initialDraft).toEqual({
    ...hosts,
    keepCredentialKeys: ["BUILDKIT_TLS_CA", "BUILDKIT_TLS_KEY"],
    credentialRows: [],
  });
  expect(validateRemoteBuilderDraft(initialDraft)).toEqual([]);
  expect(buildRemoteBuilderPayload(initialDraft)).toEqual({
    ...hosts,
    keepCredentialKeys: ["BUILDKIT_TLS_CA", "BUILDKIT_TLS_KEY"],
  });

  // Rotating one key drops it from keepCredentialKeys while keeping other saved keys intact.
  const rotatedDraft = {
    ...initialDraft,
    credentialRows: [
      { id: 1, key: "BUILDKIT_TLS_KEY", value: "new-key-value" },
    ],
  };
  expect(buildRemoteBuilderPayload(rotatedDraft)).toEqual({
    ...hosts,
    keepCredentialKeys: ["BUILDKIT_TLS_CA"],
    credentials: { BUILDKIT_TLS_KEY: "new-key-value" },
  });

  // Clearing returns null so PUT /v1/pools/:id/configuration clears remote_builder_json.
  expect(buildRemoteBuilderPayload(emptyRemoteBuilderDraft())).toBeNull();

  // Invalid endpoint with embedded credentials surfaces live validation alert in rendered markup.
  const badDraft = {
    dockerHost: "",
    buildkitHost: "tcp://user:pass@buildkit.internal:1234",
    keepCredentialKeys: ["BUILDKIT_TLS_KEY"],
    credentialRows: [],
  };
  const issues = validateRemoteBuilderDraft(badDraft);
  expect(issues).toContainEqual(
    expect.objectContaining({
      code: "invalid-remote-builder",
      field: "remoteBuilder.buildkitHost",
    }),
  );

  const html = renderToStaticMarkup(
    <RemoteBuilderFields draft={badDraft} onChange={() => {}} />,
  );
  expect(html).toContain(
    "Bunny runners have no local Docker daemon, so use a remote BuildKit or Docker builder",
  );
  expect(html).not.toMatch(/<p[ >]/);
  expect(html).toContain(
    "Saved credentials (values hidden; kept unless removed or replaced):",
  );
  expect(html).toContain("BUILDKIT_TLS_KEY");
  expect(html).toContain("must not embed credentials in the endpoint URL");
  expect(html.replace(/<[^>]+>/g, " ").toLowerCase()).not.toContain("ceiling");

  // Keep configured endpoints off Overview and never expose stored secrets.
  const response = await requestFleet({
    readPools: async () => [
      snapshotPool("pool-bk", {
        revision: 1,
        name: "BuildKit pool",
        lastObservedAt: Date.now(),
        remoteBuilder: {
          buildkitHost: "tls://buildkit.internal:1234",
          credentials: { BUILDKIT_TLS_KEY: "should-never-leak" },
          sealedCredentials: "v1:should-never-leak",
        },
      }),
    ],
  });
  const fleetText = await response.text();
  hides(fleetText, "should-never-leak", "v1:");
  const fleet = JSON.parse(fleetText) as FleetResponse;
  const panelHtml = renderPoolPanel(fleet.pools[0]!);
  expect(fleetText).toContain("tls://buildkit.internal:1234");
  hides(panelHtml, "tls://buildkit.internal:1234", "Remote image builder");

  // Add builder credential button is disabled once every allowlisted credential key is already used across saved and pending rows.
  const allKeysUsedHtml = renderToStaticMarkup(
    <RemoteBuilderFields
      draft={{
        dockerHost: "",
        buildkitHost: "tcp://buildkit.internal:1234",
        keepCredentialKeys: [
          ...ALLOWED_REMOTE_BUILDER_CREDENTIAL_KEYS.slice(0, 14),
        ],
        credentialRows: ALLOWED_REMOTE_BUILDER_CREDENTIAL_KEYS.slice(14).map(
          (key, index) => ({
            id: index + 1,
            key,
            value: "val",
          }),
        ),
      }}
      onChange={() => {}}
    />,
  );
  expect(allKeysUsedHtml).toMatch(
    /<button\b[^>]*\bdisabled=""[^>]*>[\s\S]*?Add builder credential<\/span><\/button>/,
  );
});

test("CPU KPI headlines show only the number and keep the unit in the detail without a limit", () => {
  const values = {
    ...totals,
    desiredRunners: 1,
    jobsRun: 3,
    jobsPassed: 3,
    jobsFailed: 0,
    cpuCores: 0.02,
  };
  const html = renderToStaticMarkup(
    <FleetTotals period="24h" values={values} />,
  );
  expect(statCard(html, "CPU")).toEqual({
    value: "0.02",
    detail: "0.02 cores",
  });
  // Memory keeps its unit in the headline and adds no duplicate detail.
  expect(statCard(html, "Memory")).toEqual({
    value: "1 GB",
    detail: undefined,
  });
  const one = renderToStaticMarkup(
    <FleetTotals period="24h" values={{ ...values, cpuCores: 1 }} />,
  );
  expect(statCard(one, "CPU")).toEqual({ value: "1", detail: "1 core" });
});

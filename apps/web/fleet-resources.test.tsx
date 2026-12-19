import { PoolOverview } from "./pool-overview.tsx";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createFleetRoutes } from "../manager/fleet/routes.ts";
import {
  containerRows,
  sameRunnerRow,
  selectRows,
  type FleetResponse,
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
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readJobCounts: async () =>
      new Map([["pool", { jobsRun: 14, passed: 12, failed: 2 }]]),
    readPools: async () => [
      {
        id: "pool",
        revision: 0,
        name: "Pool",
        queue: "queue",
        region: "region",
        desired: 3,
        effectiveOperatingMaximum: 6,
        inFlight: 1,
        lastObservedAt: null,
        queueAgents: [],
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        current: {
          runners: [
            {
              id: "runner",
              name: "Runner",
              state: "ready",
              release: "",
              digest: null,
              resourceLimits: { cpuMillis: 1_250, memoryMiB: 512 },
              pods: [
                {
                  id: "pod",
                  region: "region",
                  firstSeenAt: null,
                  status: "running",
                  agent: null,
                  cpuCores: 0.5,
                  cpuLimitCores: 8,
                  ramBytes: 256 * 2 ** 20,
                  ramLimitBytes: 32 * 2 ** 30,
                  ephemeralBytes: null,
                  ephemeralLimitBytes: null,
                  egressBytesPerSecond: null,
                  containers: [
                    {
                      id: "container",
                      name: "runner",
                      ready: true,
                      restarts: 0,
                      exitCode: null,
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  });
  const { pools } = (await (
    await route(new Request("https://example.invalid/v1/fleet"))
  ).json()) as FleetResponse;
  const table = renderToStaticMarkup(
    <RunnerTable
      rows={containerRows(pools)}
      pools={pools}
      completeCoverage
      state={initialRunnerTableState}
      onChange={() => {}}
    />,
  );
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
  const [first] = containerRows(pools);
  if (!first) throw new Error("Expected a runner");
  const detail = renderToStaticMarkup(<RunnerDiagnostics row={first} />);
  expect(detail).toContain("Custom · 1.25 cores / 512 MB");
  expect(detail).toContain("0.5 cores / 1.25 cores · 40%");
  expect(detail).toContain("256 MB / 512 MB · 50%");
  expect(detail).not.toContain("Bunny per pod");
  const runnerPage = renderToStaticMarkup(
    <RunnerDetail row={first} viewLogs={false} />,
  );
  expect(statCard(runnerPage, "CPU")).toEqual({
    value: "0.5",
    detail: "0.5 cores / 1.25 cores · 40%",
  });
  expect(statCard(runnerPage, "Memory").value).toBe("256 MB");

  const pool = renderToStaticMarkup(
    <PoolsPanel
      pool={pools[0]!}
      status=""
      period="24h"
      onPeriodChange={() => {}}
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
  expect(pool).toContain('id="pools-heading"');
  expect(pool).toContain('href="#/pools"');
  expect(pool.match(/data-slot="stat-card"/g)).toHaveLength(6);
  expect(pool).toContain("Standard · 2 cores / 8 GB");
  expect(pool).toContain("1 × Custom");
  expect(pool).toContain("0.5 cores");
  expect(pool).toContain(">0.5 cores / 1.25 cores · 40%<");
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
  expect(pool).not.toContain("% of limit");
  expect(pool).toContain("256 MB");
  expect(pool).toContain("Jobs in period");
  expect(pool).toContain("12 passed, 2 failed");
  const pending = renderToStaticMarkup(
    <PoolOverview pool={first.pool} period="7d" />,
  );
  expect(pending).toMatch(/>Jobs in period<.*?data-slot="stat-value"[^>]*>—</);
  expect(pending).not.toContain("12 passed");
  expect(pool).not.toContain("Bunny per pod");
});

test("shows near and over-limit diagnostics with actual usage, and filters runners by Size", async () => {
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () => [
      {
        id: "pool-mix",
        revision: 1,
        name: "Mixed pool",
        queue: "ci-mix",
        region: "DE",
        desired: 3,
        effectiveOperatingMaximum: 5,
        inFlight: 3,
        lastObservedAt: Date.now(),
        queueAgents: [],
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        current: {
          runners: [
            {
              id: "r-near",
              name: "ci-near",
              state: "ready",
              release: "1.0.0",
              digest: null,
              resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
              pods: [
                {
                  id: "pod-near",
                  region: "DE",
                  firstSeenAt: null,
                  status: "running",
                  agent: null,
                  // 1.9 / 2.0 = 95% (>90% attention), even though Bunny pod ceiling is 8 vCPU.
                  cpuCores: 1.9,
                  cpuLimitCores: 8,
                  ramBytes: 4 * 2 ** 30,
                  ramLimitBytes: 32 * 2 ** 30,
                  ephemeralBytes: null,
                  ephemeralLimitBytes: null,
                  egressBytesPerSecond: null,
                  containers: [
                    {
                      id: "c-near",
                      name: "runner",
                      ready: true,
                      restarts: 0,
                      exitCode: null,
                    },
                  ],
                },
              ],
            },
            {
              id: "r-over",
              name: "ci-over",
              state: "ready",
              release: "1.0.0",
              digest: null,
              resourceLimits: { cpuMillis: 1_000, memoryMiB: 5_120 },
              pods: [
                {
                  id: "pod-over",
                  region: "DE",
                  firstSeenAt: null,
                  status: "running",
                  agent: null,
                  // 1.2 / 1.0 = 120% (>100%: bar capped at value="1" while label displays 1.2 cores / 1 core (120%)).
                  cpuCores: 1.2,
                  cpuLimitCores: 8,
                  ramBytes: 6 * 2 ** 30,
                  ramLimitBytes: 32 * 2 ** 30,
                  ephemeralBytes: null,
                  ephemeralLimitBytes: null,
                  egressBytesPerSecond: null,
                  containers: [
                    {
                      id: "c-over",
                      name: "runner",
                      ready: true,
                      restarts: 0,
                      exitCode: null,
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  });

  const fleet = (await (
    await route(new Request("https://example.invalid/v1/fleet"))
  ).json()) as FleetResponse;
  const rows = containerRows(fleet.pools);
  const html = renderToStaticMarkup(
    <RunnerTable
      rows={rows}
      pools={fleet.pools}
      completeCoverage
      state={initialRunnerTableState}
      onChange={() => {}}
    />,
  );

  expect(html).toContain("Standard · 2 cores / 8 GB");
  expect(html).toContain("Slim · 1 core / 5 GB");
  const details = rows
    .map((row) => renderToStaticMarkup(<RunnerDiagnostics row={row} />))
    .join("");
  expect(details).toContain("1.9 cores / 2 cores · 95%");
  expect(details).toContain("Near limit");
  expect(details).toContain("1.2 cores / 1 core · 120%");
  // Over the limit, the gauge stays within its range and the text states the real share.
  expect(details).toContain(
    'aria-valuemax="1" aria-valuenow="1" aria-valuetext="1.2 cores / 1 core · 120%" data-slot="utilization-gauge" data-level="high"',
  );
  expect(details).toContain("Over limit");
  expect(html).toContain(">All sizes</option>");

  // Size filter narrows rows to the chosen size.
  const onlySlim = selectRows(
    rows,
    { ...initialRunnerTableState.filter, size: "Slim · 1 core / 5 GB" },
    "worker",
    "ascending",
  );
  expect(onlySlim.map((r) => r.runner.id)).toEqual(["r-over"]);

  // Pool card shows runner count by size.
  const poolHtml = renderToStaticMarkup(
    <PoolsPanel
      pool={fleet.pools[0]!}
      status=""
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
  expect(poolHtml).toContain("1 × Slim, 1 × Standard");
});

test("FleetTotals displays partial-fleet counts with coverage tip, visible reasons when zero report, and URL-synced period routes", () => {
  const partialHtml = renderToStaticMarkup(
    <FleetTotals
      period="7d"
      onPeriodChange={() => {}}
      values={{
        desiredRunners: 4,
        inFlightRunners: 2,
        observedRunners: 2,
        activeRunners: 2,
        observedPools: 2,
        unreportingPools: 1,
        totalPools: 3,
        readyPods: 2,
        connectedAgents: 2,
        busyAgents: 1,
        idleAgents: 1,
        pausedAgents: 0,
        startingRunners: 0,
        drainingRunners: 0,
        unregisteredPods: 0,
        totalRestarts: 0,
        jobsRunningNow: 1,
        jobsRun: 42,
        jobsPassed: 40,
        jobsFailed: 2,
        cpuCores: 1.5,
        cpuLimitCores: 16,
        cpuUtilizationRatio: 1.5 / 16,
        configuredCpuCores: 4,
        configuredCpuUtilizationRatio: 1.5 / 4,
        ramBytes: 4 * 2 ** 30,
        ramLimitBytes: 64 * 2 ** 30,
        ramUtilizationRatio: 4 / 64,
        configuredRamBytes: 16 * 2 ** 30,
        configuredRamUtilizationRatio: 4 / 16,
        egressBytesPerSecond: 0,
      }}
    />,
  );
  expect(partialHtml).toContain("1 pool not reporting");
  expect(partialHtml).toContain("Jobs run (7 d)");
  expect(partialHtml).toContain(">42<");
  expect(partialHtml).toContain("40 passed, 2 failed");
  expect(partialHtml).toContain(">1.5 cores / 4 cores · 37.5%<");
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
        desiredRunners: null,
        inFlightRunners: 0,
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
        jobsRun: null,
        jobsPassed: null,
        jobsFailed: null,
        cpuCores: null,
        cpuLimitCores: null,
        cpuUtilizationRatio: null,
        configuredCpuCores: null,
        configuredCpuUtilizationRatio: null,
        ramBytes: null,
        ramLimitBytes: null,
        ramUtilizationRatio: null,
        configuredRamBytes: null,
        configuredRamUtilizationRatio: null,
        egressBytesPerSecond: null,
      }}
    />,
  );
  expect(zeroHtml).toContain("2 pools not reporting");
  expect(zeroHtml).toContain("No pools reporting");
  expect(zeroHtml).toContain("No job history yet");
  // The KPI cards give reasons; the traffic card below states its own.
  const zeroCards = zeroHtml.split('<section data-slot="card"')[0] ?? "";
  expect(zeroCards).not.toContain("unavailable");
  expect(zeroCards.match(/>—</g)).toHaveLength(4);

  // Period query parameter round-trips cleanly through dashboard navigation helpers.
  expect(dashboardHref({ section: "fleet", period: "24h" })).toBe("#/fleet");
  expect(dashboardHref({ section: "fleet", period: "7d" })).toBe(
    "#/fleet?period=7d",
  );
  expect(dashboardHref({ section: "pools", period: "30d" })).toBe(
    "#/pools?period=30d",
  );
  expect(
    dashboardHref({ section: "pools", poolId: "pool-a", period: "1h" }),
  ).toBe("#/pools/pool-a?period=1h");
  expect(parseDashboardRoute("#/fleet?period=7d")).toEqual({
    section: "fleet",
    period: "7d",
  });
  expect(parseDashboardRoute("#/pools?period=30d")).toEqual({
    section: "pools",
    period: "30d",
  });
  expect(parseDashboardRoute("#/pools/pool-a?period=1h")).toEqual({
    section: "pools",
    poolId: "pool-a",
    period: "1h",
  });
});

test("the resource editor accepts fractional cores and whole MiB within the ceiling", () => {
  const fields = new FormData();
  expect(
    readResourceLimits(fields, "limit", defaultPodResourceCeiling),
  ).toEqual({});
  fields.set("limitCpu", "1.001");
  fields.set("limitMemory", "512");
  expect(
    readResourceLimits(fields, "limit", defaultPodResourceCeiling),
  ).toEqual({ cpuMillis: 1_001, memoryMiB: 512 });
  fields.set("limitCpu", "0.0005");
  expect(() =>
    readResourceLimits(fields, "limit", defaultPodResourceCeiling),
  ).toThrow("increments");
  fields.set("limitCpu", "8");
  fields.set("limitMemory", "32769");
  expect(() =>
    readResourceLimits(fields, "limit", defaultPodResourceCeiling),
  ).toThrow("whole MB");
  fields.set("limitMemory", "1.5");
  expect(() =>
    readResourceLimits(fields, "limit", defaultPodResourceCeiling),
  ).toThrow("whole MB");
});

test("closed grandfather gap: over-limit saved limits are rejected on save and input max stays capped at active runner maximum", () => {
  const saved = { cpuMillis: 2_000, memoryMiB: 8_192 };
  const fields = new FormData();
  fields.set("limitCpu", "2");
  fields.set("limitMemory", "8192");
  const editor = renderToStaticMarkup(
    <ResourceLimitFields
      ceiling={minimumPodResourceCeiling}
      limits={saved}
      prefix="limit"
    />,
  );
  expect(editor).toContain('max="1"');
  expect(editor).toContain('max="4096"');
  expect(editor).toContain("Above Bunny&#x27;s maximum");
  expect(editor).toContain("10 GB per runner");
  expect(() =>
    readResourceLimits(fields, "limit", minimumPodResourceCeiling, saved),
  ).toThrow("increments");
  fields.set("limitCpu", "1");
  fields.set("limitMemory", "4096");
  expect(
    readResourceLimits(fields, "limit", minimumPodResourceCeiling, saved),
  ).toEqual({ cpuMillis: 1_000, memoryMiB: 4_096 });
});

test("a refused limit is marked next to its own input", () => {
  const fields = new FormData();
  fields.set("limitCpu", "0.0005");
  let refused: (Error & { field?: string }) | undefined;
  try {
    readResourceLimits(fields, "limit", defaultPodResourceCeiling);
  } catch (error) {
    refused = error as Error & { field?: string };
  }
  expect(refused?.field).toBe("limitCpu");
  const editor = renderToStaticMarkup(
    <ResourceLimitFields
      ceiling={defaultPodResourceCeiling}
      prefix="limit"
      errors={{ limitCpu: refused!.message }}
    />,
  );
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

  const html = renderToStaticMarkup(
    <ResourceLimitFields
      ceiling={defaultPodResourceCeiling}
      limits={{ cpuMillis: 2_000, memoryMiB: 8_192 }}
      prefix="poolLimit"
      maxRunners={3}
    />,
  );
  expect(html).toContain("Resulting runner size");
  expect(html).toContain("Good size");
  expect(html).toContain("Slim · 1 core / 5 GB");
  expect(html).toContain("(like ubuntu-slim)");
  expect(html).toContain("Standard · 2 cores / 8 GB");
  expect(html).toContain("(like ubuntu-latest (private))");
  expect(html).toContain("Large · 4 cores / 16 GB");
  expect(html).toContain("(like ubuntu-latest (public) / 4-core)");
  expect(html).toContain("XL · 8 cores / 32 GB");
  expect(html).toContain("(like 8-core larger)");
  expect(html).toContain("10 GB per runner");
  expect(html).toContain("128 × 64 MB blocks");
  expect(html).toContain("25% of Bunny&#x27;s maximum CPU");
  expect(html).toContain("25% of Bunny&#x27;s maximum memory");
  expect(html).toContain("Pool total (3 runners)");
  expect(html).toContain("6 cores · 24 GB");
  expect(html).toContain("min-h-7 px-2.5 py-1 text-[length:var(--text-xs)]");
  expect(html).not.toContain("!min-h-7");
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
  const fourCoreHtml = renderToStaticMarkup(
    <ResourceLimitFields
      ceiling={{ cpuMillis: 4_000, memoryBytes: 32 * 2 ** 30 }}
      prefix="poolLimit"
    />,
  );
  expect(fourCoreHtml).toMatch(
    /<button[^>]*disabled=""[^>]*aria-label="XL · 8 cores \/ 32 GB \(like 8-core larger\) — Above Bunny&#x27;s maximum CPU \(4 cores\)"/,
  );
});

test("custom CPU-only entry defaults memory to 4 GiB per vCPU for pools while overrides still inherit pool memory", () => {
  const poolFields = new FormData();
  poolFields.set("poolLimitCpu", "4");
  poolFields.set("poolLimitMemory", "");
  expect(
    readResourceLimits(poolFields, "poolLimit", defaultPodResourceCeiling),
  ).toEqual({
    cpuMillis: 4_000,
    memoryMiB: 16_384,
  });

  // Caps to pod maximum memory if 4 GiB/vCPU exceeds account pod maximum memory.
  expect(
    readResourceLimits(poolFields, "poolLimit", {
      cpuMillis: 4_000,
      memoryBytes: 8 * 2 ** 30,
    }),
  ).toEqual({
    cpuMillis: 4_000,
    memoryMiB: 8_192,
  });

  // Legacy CPU-only saved pool limit stays untouched during unrelated edits.
  const untouched = new FormData();
  untouched.set("poolLimitCpu", "2");
  untouched.set("poolLimitMemory", "");
  expect(
    readResourceLimits(untouched, "poolLimit", defaultPodResourceCeiling, {
      cpuMillis: 2_000,
    }),
  ).toEqual({
    cpuMillis: 2_000,
  });

  // Runner overrides leave blank memory omitted so it inherits the pool limit.
  const overrideFields = new FormData();
  overrideFields.set("override0Cpu", "3");
  overrideFields.set("override0Memory", "");
  expect(
    readResourceLimits(
      overrideFields,
      "override0",
      defaultPodResourceCeiling,
      undefined,
      { defaultMemoryForCpu: false },
    ),
  ).toEqual({
    cpuMillis: 3_000,
  });

  // Untouched legacy CPU-only saved pool limit displays Bunny's maximum memory (matching what runs and saves unchanged).
  const legacyCpuOnlyHtml = renderToStaticMarkup(
    <ResourceLimitFields
      ceiling={defaultPodResourceCeiling}
      limits={{ cpuMillis: 4_000 }}
      prefix="poolLimit"
    />,
  );
  expect(legacyCpuOnlyHtml).toContain("32 GB (Bunny&#x27;s maximum)");
  expect(legacyCpuOnlyHtml).toContain(
    'placeholder="Bunny&#x27;s maximum (not set)"',
  );
  expect(legacyCpuOnlyHtml).not.toContain("default 4 GB/core");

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
  expect(
    computeResourceEnvelope(
      { cpuText: "0.0005", memoryText: "512" },
      defaultPodResourceCeiling,
    ),
  ).toMatchObject({
    effectiveCpuCores: null,
    effectiveMemoryMiB: 512,
    sizing: "invalid",
  });
  expect(
    computeResourceEnvelope(
      { cpuText: "2", memoryText: "1.5" },
      defaultPodResourceCeiling,
    ),
  ).toMatchObject({
    effectiveCpuCores: 2,
    effectiveMemoryMiB: null,
    sizing: "invalid",
  });
  expect(
    computeResourceEnvelope(
      { cpuText: "-1", memoryText: "512" },
      defaultPodResourceCeiling,
    ),
  ).toMatchObject({
    effectiveCpuCores: null,
    sizing: "invalid",
  });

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

  const overridePartial = renderToStaticMarkup(
    <ResourceLimitFields
      ceiling={defaultPodResourceCeiling}
      limits={{ cpuMillis: 3_000 }}
      prefix="override0"
      isOverride
      inheritedLimits={{ cpuMillis: 2_000, memoryMiB: 2_048 }}
    />,
  );
  expect(overridePartial).not.toContain("Use Bunny&#x27;s maximum");
  expect(overridePartial).toContain("2 GB (from pool)");
  expect(overridePartial).toContain("Good size");

  const overrideBlank = renderToStaticMarkup(
    <ResourceLimitFields
      ceiling={defaultPodResourceCeiling}
      prefix="override1"
      isOverride
      inheritedLimits={{}}
    />,
  );
  expect(overrideBlank).not.toContain("Use Bunny&#x27;s maximum");
  expect(overrideBlank).toContain("Set at least one limit");
  expect(overrideBlank).not.toContain("Close to Bunny&#x27;s maximum");

  const invalidRender = renderToStaticMarkup(
    <ResourceLimitFields
      ceiling={defaultPodResourceCeiling}
      limits={{ cpuMillis: 0, memoryMiB: 512 }}
      prefix="poolLimit"
    />,
  );
  expect(invalidRender).toContain("Invalid limit");
  expect(invalidRender).not.toContain("Good size");
});

test("renders real runner lifecycle states, job links, failure reasons, and stale last-known age consistently in RunnerTable and RunnerDetail", async () => {
  const now = Date.now();
  const jobUrl = "https://buildkite.com/acme/pipeline/builds/42#job-1";
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () => [
      {
        id: "pool-live",
        revision: 1,
        name: "Live pool",
        queue: "ci-linux",
        region: "DE",
        inFlight: 4,
        lastObservedAt: now,
        queueAgents: [],
        current: {
          agentsReadable: true,
          runners: [
            {
              id: "r-queued",
              name: "ci-queued",
              state: "creating",
              release: "",
              digest: null,
              pods: [],
            },
            {
              id: "r-pulling",
              name: "ci-pulling",
              state: "starting",
              release: "",
              digest: null,
              pods: [
                {
                  id: "pod-pull",
                  region: "DE",
                  firstSeenAt: null,
                  status: "Pending",
                  agent: "unknown",
                  cpuCores: null,
                  cpuLimitCores: 2,
                  ramBytes: null,
                  ramLimitBytes: null,
                  ephemeralBytes: null,
                  ephemeralLimitBytes: null,
                  egressBytesPerSecond: null,
                  containers: [
                    {
                      id: "c-pull",
                      name: "runner",
                      status: "PullingImage",
                      ready: false,
                      restarts: 0,
                      exitCode: null,
                    },
                  ],
                },
              ],
            },
            {
              id: "r-busy",
              name: "ci-busy",
              state: "ready",
              release: "0.2.0",
              digest: null,
              pods: [
                {
                  id: "pod-busy",
                  region: "DE",
                  firstSeenAt: now - 60_000,
                  status: "Running",
                  agent: {
                    id: "agent-busy",
                    name: "bk-busy",
                    connection: "connected",
                    activity: "busy",
                    paused: false,
                    job: {
                      id: "job-1",
                      label: "Build & test",
                      startedAt: now - 10_000,
                      webUrl: jobUrl,
                    },
                  },
                  cpuCores: 1,
                  cpuLimitCores: 2,
                  ramBytes: null,
                  ramLimitBytes: null,
                  ephemeralBytes: null,
                  ephemeralLimitBytes: null,
                  egressBytesPerSecond: null,
                  containers: [
                    {
                      id: "c-busy",
                      name: "runner",
                      status: "Running",
                      ready: true,
                      restarts: 0,
                      exitCode: null,
                    },
                  ],
                },
              ],
            },
            {
              id: "r-failed",
              name: "ci-failed",
              state: "ready",
              release: "0.2.0",
              digest: null,
              pods: [
                {
                  id: "pod-failed",
                  region: "DE",
                  firstSeenAt: now - 120_000,
                  status: "Running",
                  agent: "unknown",
                  cpuCores: null,
                  cpuLimitCores: 2,
                  ramBytes: null,
                  ramLimitBytes: null,
                  ephemeralBytes: null,
                  ephemeralLimitBytes: null,
                  egressBytesPerSecond: null,
                  containers: [
                    {
                      id: "c-failed",
                      name: "runner",
                      status: "CrashLoopBackOff",
                      ready: false,
                      restarts: 3,
                      exitCode: 137,
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
      {
        id: "pool-stale",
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
            {
              id: "r-stale",
              name: "ci-stale",
              state: "ready",
              release: "0.2.0",
              digest: null,
              pods: [
                {
                  id: "pod-stale",
                  region: "NY",
                  firstSeenAt: now - 300_000,
                  status: "Running",
                  agent: "unknown",
                  lastKnownAgent: {
                    observedAt: now - 40_000,
                    agent: {
                      id: "agent-stale",
                      name: "bk-stale",
                      connection: "connected",
                      activity: "idle",
                      paused: false,
                      job: null,
                    },
                  },
                  cpuCores: 0.1,
                  cpuLimitCores: 2,
                  ramBytes: null,
                  ramLimitBytes: null,
                  ephemeralBytes: null,
                  ephemeralLimitBytes: null,
                  egressBytesPerSecond: null,
                  containers: [
                    {
                      id: "c-stale",
                      name: "runner",
                      status: "Running",
                      ready: true,
                      restarts: 0,
                      exitCode: null,
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  });

  const { pools } = (await (
    await route(new Request("https://example.invalid/v1/fleet"))
  ).json()) as FleetResponse;
  const rows = containerRows(pools, now);
  const tableHtml = renderToStaticMarkup(
    <RunnerTable
      rows={rows}
      pools={pools}
      completeCoverage
      state={initialRunnerTableState}
      onChange={() => {}}
    />,
  );

  expect(tableHtml).toContain("Queued");
  expect(tableHtml).toContain("Pulling image");
  expect(tableHtml).toContain("Running job");
  expect(tableHtml).toContain(`href="${jobUrl}"`);
  expect(tableHtml).toContain("Build &amp; test");
  expect(tableHtml).toContain("Failed");
  expect(tableHtml).toContain("Restarting repeatedly");
  expect(tableHtml).toMatch(/Idle, last seen 4\d s ago/);
  expect(tableHtml).toContain('data-tone="attention"');
  expect(tableHtml).toContain("MagicKites couldn&#x27;t read Buildkite agents");

  const staleRow = rows.find((row) => row.runner.id === "r-stale")!;
  const staleDetailHtml = renderToStaticMarkup(
    <RunnerDetail row={staleRow} viewLogs={false} />,
  );
  expect(staleDetailHtml).toMatch(/Idle, last seen 4\d s ago/);
  expect(staleDetailHtml).toContain('data-tone="attention"');
  expect(staleDetailHtml).toContain(
    "MagicKites couldn&#x27;t read Buildkite agents",
  );
  expect(renderToStaticMarkup(<RunnerDiagnostics row={staleRow} />)).toContain(
    "Last checked",
  );

  const failedRow = rows.find((row) => row.runner.id === "r-failed")!;
  const failedDetailHtml = renderToStaticMarkup(
    <RunnerDetail row={failedRow} viewLogs={false} />,
  );
  expect(failedDetailHtml).toContain("Failed");
  expect(failedDetailHtml).toContain("Restarting repeatedly");

  const queuedRow = rows.find((row) => row.runner.id === "r-queued")!;
  const queuedDetailHtml = renderToStaticMarkup(
    <RunnerDetail row={queuedRow} viewLogs={true} />,
  );
  expect(queuedDetailHtml).toContain("Queued");
  expect(renderToStaticMarkup(<RunnerDiagnostics row={queuedRow} />)).toContain(
    "Not created yet",
  );
  expect(queuedDetailHtml).not.toContain("Show recent logs");
});

test("surfaces limit enforcement state in fleet table, pool overview, and pool directory without showing unenforced or unreported limits as enforced", async () => {
  const now = Date.now();
  const baseReported = {
    receivedAt: now,
    memoryBytes: 64 * 2 ** 20,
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
  const makePod = (id: string) => ({
    id,
    region: "DE",
    firstSeenAt: now - 30_000,
    status: "Running",
    agent: null,
    cpuCores: 0.5,
    cpuLimitCores: 8,
    ramBytes: 256 * 2 ** 20,
    ramLimitBytes: 32 * 2 ** 30,
    ephemeralBytes: null,
    ephemeralLimitBytes: null,
    egressBytesPerSecond: null,
    containers: [
      {
        id: `c-${id}`,
        name: "runner",
        status: "Running",
        ready: true,
        restarts: 0,
        exitCode: null,
      },
    ],
  });

  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    reported: (podId) => reportedByPod.get(podId) ?? null,
    readPools: async () => [
      {
        id: "pool-enforced",
        revision: 1,
        name: "Enforced pool",
        queue: "q-enforced",
        region: "DE",
        inFlight: 2,
        lastObservedAt: now,
        queueAgents: [],
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
        current: {
          runners: [
            {
              id: "r-cg",
              name: "ci-cg",
              state: "ready",
              release: "0.2.0",
              digest: null,
              resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
              pods: [makePod("pod-cgroup")],
            },
            {
              id: "r-sup",
              name: "ci-sup",
              state: "ready",
              release: "0.2.0",
              digest: null,
              resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
              pods: [makePod("pod-sup")],
            },
          ],
        },
      },
      {
        id: "pool-unenforced",
        revision: 1,
        name: "Unenforced pool",
        queue: "q-unenforced",
        region: "DE",
        inFlight: 2,
        lastObservedAt: now,
        queueAgents: [],
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
        current: {
          runners: [
            {
              id: "r-ok",
              name: "ci-ok",
              state: "ready",
              release: "0.2.0",
              digest: null,
              resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
              pods: [makePod("pod-sup")],
            },
            {
              id: "r-none",
              name: "ci-none",
              state: "ready",
              release: "0.2.0",
              digest: null,
              resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
              pods: [makePod("pod-none")],
            },
          ],
        },
      },
      {
        id: "pool-unreported",
        revision: 1,
        name: "Unreported pool",
        queue: "q-unreported",
        region: "DE",
        inFlight: 2,
        lastObservedAt: now,
        queueAgents: [],
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
        current: {
          runners: [
            {
              id: "r-p1",
              name: "ci-p1",
              state: "ready",
              release: "0.2.0",
              digest: null,
              resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
              pods: [makePod("pod-partial-sup")],
            },
            {
              id: "r-p2",
              name: "ci-p2",
              state: "ready",
              release: "0.2.0",
              digest: null,
              resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
              pods: [makePod("pod-missing")],
            },
          ],
        },
      },
      {
        id: "pool-unlimited",
        revision: 1,
        name: "Unlimited pool",
        queue: "q-unlimited",
        region: "DE",
        inFlight: 1,
        lastObservedAt: now,
        queueAgents: [],
        current: {
          runners: [
            {
              id: "r-unlim",
              name: "ci-unlim",
              state: "ready",
              release: "0.2.0",
              digest: null,
              pods: [makePod("pod-unlim")],
            },
          ],
        },
      },
    ],
  });

  const { pools } = (await (
    await route(new Request("https://example.invalid/v1/fleet"))
  ).json()) as FleetResponse;
  const actions = {
    deleting: new Set<string>(),
    power: {
      changes: new Map(),
      gates: undefined,
      allowed: () => false,
      change: () => {},
    },
  };

  // 1. All active runners reporting cgroup-v2 or supervisor -> Enforced.
  const enforcedPool = pools.find((p) => p.id === "pool-enforced")!;
  const enforcedPanel = renderToStaticMarkup(
    <PoolsPanel pool={enforcedPool} status="" actions={actions} />,
  );
  expect(enforcedPanel).not.toContain("Limits not enforced");
  expect(enforcedPanel).not.toContain(">Enforced<");

  // 2. Any runner reporting none -> Not enforced (never looks active/enforced).
  const unenforcedPool = pools.find((p) => p.id === "pool-unenforced")!;
  const unenforcedPanel = renderToStaticMarkup(
    <PoolsPanel pool={unenforcedPool} status="" actions={actions} />,
  );
  expect(unenforcedPanel).toContain("Limits not enforced");
  expect(unenforcedPanel).not.toContain(">Enforced<");

  // 3. Any runner missing telemetry -> Not checked (never Enforced).
  const unreportedPool = pools.find((p) => p.id === "pool-unreported")!;
  const unreportedPanel = renderToStaticMarkup(
    <PoolsPanel pool={unreportedPool} status="" actions={actions} />,
  );
  expect(unreportedPanel).not.toContain("Not checked");
  expect(unreportedPanel).not.toContain("Limits not enforced");
  expect(unreportedPanel).not.toContain(">Enforced<");

  // 4. Pool with no configured limits -> no enforcement row.
  const unlimitedPool = pools.find((p) => p.id === "pool-unlimited")!;
  const unlimitedPanel = renderToStaticMarkup(
    <PoolsPanel pool={unlimitedPool} status="" actions={actions} />,
  );
  expect(unlimitedPanel).not.toContain("Limit enforcement");

  // 5. Only failed enforcement needs attention in the directory.
  const directory = renderToStaticMarkup(<PoolDirectory pools={pools} />);
  expect(directory).not.toContain(">Enforced<");
  expect(directory).toContain(">Limits not enforced<");
  expect(directory).not.toContain(">Not checked<");
  expect(directory.toLowerCase()).not.toContain("ceiling");

  // Per-runner enforcement is shown in the technical details.
  const rows = containerRows(pools, now);
  const table = rows
    .map((row) => renderToStaticMarkup(<RunnerDiagnostics row={row} />))
    .join("");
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
  const pgDigest = `sha256:${"d".repeat(64)}`;
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readPodCeiling: async () => minimumPodResourceCeiling,
    readPools: async () => [
      {
        id: "pool-over",
        revision: 3,
        name: "Over-limit pool",
        queue: "ci-pg",
        region: "DE",
        inFlight: 1,
        lastObservedAt: now,
        queueAgents: [],
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        runnerResources: {
          limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
          overrides: [],
        },
        extraContainers: [
          {
            name: "postgres",
            registryId: "dockerhub",
            image: {
              namespace: "library",
              name: "postgres",
              tag: "16-alpine",
              digest: pgDigest,
            },
            cpuMillis: 1_000,
            memoryMiB: 2_048,
          },
        ],
        volumes: [{ name: "pgdata", sizeGb: 20 }],
        current: {
          agentsReadable: true,
          runners: [
            {
              id: "r-multi",
              name: "ci-pg-01",
              state: "ready",
              release: "0.2.0",
              digest: pgDigest,
              pods: [
                {
                  id: "pod-multi",
                  region: "DE",
                  firstSeenAt: now - 30_000,
                  status: "Running",
                  agent: {
                    id: "a-1",
                    name: "ci-pg-01",
                    connection: "connected",
                    activity: "idle",
                    paused: false,
                    job: null,
                  },
                  cpuCores: 0.5,
                  cpuLimitCores: 8,
                  ramBytes: 256 * 2 ** 20,
                  ramLimitBytes: 32 * 2 ** 30,
                  ephemeralBytes: Math.round(8.5 * 2 ** 30),
                  ephemeralLimitBytes: 10 * 2 ** 30,
                  egressBytesPerSecond: null,
                  containers: [
                    {
                      id: "c-runner",
                      name: "runner",
                      status: "Running",
                      ready: true,
                      restarts: 0,
                      exitCode: null,
                    },
                    {
                      id: "c-pg",
                      name: "postgres",
                      status: "CrashLoopBackOff",
                      ready: false,
                      restarts: 2,
                      exitCode: 1,
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  });

  const fleetData = (await (
    await route(new Request("https://example.invalid/v1/fleet"))
  ).json()) as FleetResponse;
  const { pools } = fleetData;
  expect(pools[0]!.podLimitsExceeded?.length).toBeGreaterThan(0);

  // Fleet surfaces an immediate visible alert banner + Pool Settings link BEFORE any scale-up is attempted.
  const attentionHtml = renderToStaticMarkup(
    <FleetAttention data={fleetData} canCreate={false} />,
  );
  expect(attentionHtml).toContain(
    "Over-limit pool: saved limits exceed active maximum",
  );
  expect(attentionHtml).toContain('data-slot="attention-item"');
  expect(attentionHtml).toContain("#/pools/pool-over");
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

  const actions = {
    deleting: new Set<string>(),
    power: {
      changes: new Map(),
      gates: undefined,
      allowed: () => false,
      change: () => {},
    },
  };
  const panelHtml = renderToStaticMarkup(
    <PoolsPanel pool={pools[0]!} status="" actions={actions} />,
  );
  expect(panelHtml).toContain("Saved limits exceed Bunny’s maximum");
  expect(panelHtml).not.toContain("Services per runner");
  expect(panelHtml).not.toContain("Persistent volumes");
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

  const detailHtml = renderToStaticMarkup(
    <RunnerDiagnostics row={runnerRow} />,
  );
  expect(detailHtml).toContain('data-slot="card-title">Services</h2>');
  expect(detailHtml).toContain("postgres");
  expect(detailHtml).toContain("CrashLoopBackOff");
  expect(detailHtml).toContain("Restarts: 2");

  // PoolLayoutFields shows live spare capacity, fixed 10 GB disk, 10 MB/s, $0.10/GB-month, and exact over-limit errors.
  const layoutHtml = renderToStaticMarkup(
    <PoolLayoutFields
      ceiling={defaultPodResourceCeiling}
      runnerLimits={{ cpuMillis: 7_000, memoryMiB: 28_672 }}
      extraContainers={[
        {
          name: "postgres",
          registryId: "dockerhub",
          image: {
            namespace: "library",
            name: "postgres",
            tag: "16-alpine",
            digest: pgDigest,
          },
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
  expect(layoutHtml).toContain("Above Bunny&#x27;s maximum");
  expect(layoutHtml).toContain("9 cores of 8 cores");
  expect(layoutHtml).toContain("1 of 2 configured");
  expect(layoutHtml).not.toMatch(/<p[ >]/);
  expect(layoutHtml).toContain("10 GB per service");
  expect(layoutHtml).toContain("10 GB (fixed per service)");
  expect(layoutHtml).toContain("Look up exact version");
  expect(layoutHtml).toContain("Saved variables (values hidden");
  expect(layoutHtml).toContain("POSTGRES_PASSWORD");
  expect(layoutHtml).toContain("10 MB/s read/write");
  expect(layoutHtml).toContain("$0.10/GB-month");
  expect(layoutHtml).toContain("$2.50/mo per runner");
  expect(layoutHtml).toContain(
    "Total CPU (9 cores across runner and extra services) is above Bunny&#x27;s maximum (8 cores).",
  );
  expect(layoutHtml.replace(/<[^>]+>/g, " ").toLowerCase()).not.toContain(
    "ceiling",
  );
});

test("FleetTotals displays partial configured-limit coverage, canceled jobs, and no busy-share meter on Jobs card", async () => {
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readJobCounts: async () =>
      new Map([
        [
          "pool-configured",
          { jobsRun: 15, passed: 10, failed: 2, canceled: 3 },
        ],
      ]),
    readPools: async () => [
      {
        id: "pool-configured",
        revision: 1,
        name: "Configured",
        queue: "ci-cfg",
        region: "DE",
        desired: 1,
        inFlight: 1,
        lastObservedAt: Date.now(),
        queueAgents: [],
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        current: {
          runners: [
            {
              id: "r1",
              name: "ci-1",
              state: "ready",
              release: "1.0.0",
              digest: null,
              resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
              pods: [
                {
                  id: "p1",
                  region: "DE",
                  firstSeenAt: null,
                  status: "running",
                  agent: null,
                  cpuCores: 1.5,
                  cpuLimitCores: 8,
                  ramBytes: 4 * 2 ** 30,
                  ramLimitBytes: 32 * 2 ** 30,
                  ephemeralBytes: null,
                  ephemeralLimitBytes: null,
                  egressBytesPerSecond: null,
                  containers: [
                    {
                      id: "c1",
                      name: "runner",
                      ready: true,
                      restarts: 0,
                      exitCode: null,
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
      {
        id: "pool-unconfigured",
        revision: 1,
        name: "Unconfigured",
        queue: "ci-uncfg",
        region: "DE",
        desired: 1,
        inFlight: 1,
        lastObservedAt: Date.now(),
        queueAgents: [],
        current: {
          runners: [
            {
              id: "r2",
              name: "ci-2",
              state: "ready",
              release: "1.0.0",
              digest: null,
              pods: [
                {
                  id: "p2",
                  region: "DE",
                  firstSeenAt: null,
                  status: "running",
                  agent: null,
                  cpuCores: 3.0,
                  cpuLimitCores: 8,
                  ramBytes: 12 * 2 ** 30,
                  ramLimitBytes: 32 * 2 ** 30,
                  ephemeralBytes: null,
                  ephemeralLimitBytes: null,
                  egressBytesPerSecond: null,
                  containers: [
                    {
                      id: "c2",
                      name: "runner",
                      ready: true,
                      restarts: 0,
                      exitCode: null,
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  });

  const fleet = (await (
    await route(new Request("https://example.invalid/v1/fleet"))
  ).json()) as FleetResponse;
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
  expect(totalsHtml).toContain(
    "4 GB used against 8 GB configured across 1 of 2 runners",
  );
  expect(totalsHtml).toContain("1.5 cores / 2 cores · 75% (partial)");
  expect(totalsHtml).toContain("4 GB / 8 GB · 50% (partial)");
  expect(totalsHtml).toContain(
    'data-slot="utilization-gauge" data-level="elevated"',
  );
  expect(totalsHtml).toContain("10 passed, 2 failed, 3 canceled");
  expect(totalsHtml).not.toContain('data-metric="jobs"');

  const poolHtml = renderToStaticMarkup(
    <PoolsPanel
      pool={fleet.pools[0]!}
      status=""
      period="24h"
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
  expect(poolHtml).toContain("10 passed, 2 failed, 3 canceled");

  // RunnerDetail matches Fleet/Pool configured-limit rules for both configured and unconfigured pools.
  const rows = containerRows(fleet.pools);
  const configuredDetail = renderToStaticMarkup(
    <RunnerDiagnostics row={rows[0]!} />,
  );
  expect(configuredDetail).toContain("CPU used / limit");
  expect(configuredDetail).toContain("Memory used / limit");
  expect(configuredDetail).toContain("1.5 cores / 2 cores · 75%");
  expect(configuredDetail).toContain("4 GB / 8 GB · 50%");
  expect(configuredDetail).not.toContain("Bunny maximum");

  const byMaximum = selectRows(
    rows,
    { ...initialRunnerTableState.filter, size: "Bunny maximum" },
    "worker",
    "ascending",
  );
  expect(byMaximum.map((row) => row.runner.id)).toEqual(["r2"]);
  const unconfiguredDetail = renderToStaticMarkup(
    <RunnerDetail row={rows[1]!} viewLogs={false} />,
  );
  expect(unconfiguredDetail).toContain(">CPU<");
  expect(unconfiguredDetail).toContain(">Memory<");
  expect(unconfiguredDetail).not.toContain("No limit set");
  expect(unconfiguredDetail).toContain("Bunny maximum");
  expect(unconfiguredDetail).toContain("3 cores / 8 cores");
  expect(unconfiguredDetail).toContain("12 GB / 32 GB");
});

test("Fleet distinguishes an unreadable Buildkite queue from runner startup and shows recorded data", async () => {
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () => [
      {
        id: "pilot",
        name: "Pilot",
        queue: "ci",
        region: "DE",
        inFlight: 1,
        lastObservedAt: 1,
        queueAgents: null,
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        current: {
          agentsReadable: false,
          runners: [
            {
              id: "runner",
              name: "runner-test-01",
              state: "starting",
              release: "",
              recordedRelease: "0.1.0-pilot.4",
              digest: null,
              resourceLimits: { cpuMillis: 1_000 },
              pods: [
                {
                  id: "pod",
                  region: "DE",
                  firstSeenAt: null,
                  status: "Running",
                  agent: "unknown",
                  cpuCores: null,
                  cpuLimitCores: 8,
                  ramBytes: 0,
                  ramLimitBytes: 32 * 2 ** 30,
                  ephemeralBytes: null,
                  ephemeralLimitBytes: null,
                  egressBytesPerSecond: null,
                  containers: [
                    {
                      id: "c",
                      name: "runner",
                      ready: true,
                      restarts: 2,
                      exitCode: 137,
                      reason: "OOMKilled",
                      restartObservedAt: 1_800_000_000_000,
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  });
  const fleet = (await (
    await route(new Request("https://example.invalid/v1/fleet"))
  ).json()) as FleetResponse;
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
  const table = renderToStaticMarkup(
    <RunnerTable
      rows={rows}
      pools={fleet.pools}
      completeCoverage
      state={initialRunnerTableState}
      onChange={() => {}}
    />,
  );
  const detail = renderToStaticMarkup(
    <RunnerDetail row={rows[0]!} viewLogs={false} />,
  );
  for (const html of [table, detail]) {
    expect(html).toContain("0.1.0-pilot.4");
    expect(html).toContain("MagicKites couldn&#x27;t read Buildkite agents");
    expect(html).not.toContain("Connecting to Buildkite");
  }
  expect(detail).toContain("1 core");
  expect(detail).toContain("8 GB");
  const diagnostics = rows
    .map((row) => renderToStaticMarkup(<RunnerDiagnostics row={row} />))
    .join("");
  expect(diagnostics).toContain("OOMKilled");
  expect(diagnostics).toContain(new Date(1_800_000_000_000).toISOString());
  expect(table).not.toContain(">Not checked<");
  expect(detail).not.toContain("Idle");
  expect(
    selectRows(
      rows,
      { ...initialRunnerTableState.filter, release: "0.1.0-pilot.4" },
      "worker",
      "ascending",
    ),
  ).toHaveLength(1);
});

test("RemoteBuilderFields renders plain-language no-Docker note, preserves masked credentials, validates endpoints, and clears cleanly", async () => {
  const initialDraft = remoteBuilderDraftFromConfig({
    dockerHost: "tcp://docker.internal:2376",
    buildkitHost: "tls://buildkit.internal:1234",
    credentialsConfigured: true,
    credentialKeys: ["BUILDKIT_TLS_CA", "BUILDKIT_TLS_KEY"],
  });
  expect(initialDraft).toEqual({
    dockerHost: "tcp://docker.internal:2376",
    buildkitHost: "tls://buildkit.internal:1234",
    keepCredentialKeys: ["BUILDKIT_TLS_CA", "BUILDKIT_TLS_KEY"],
    credentialRows: [],
  });
  expect(validateRemoteBuilderDraft(initialDraft)).toEqual([]);
  expect(buildRemoteBuilderPayload(initialDraft)).toEqual({
    dockerHost: "tcp://docker.internal:2376",
    buildkitHost: "tls://buildkit.internal:1234",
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
    dockerHost: "tcp://docker.internal:2376",
    buildkitHost: "tls://buildkit.internal:1234",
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
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () => [
      {
        id: "pool-bk",
        revision: 1,
        name: "BuildKit pool",
        queue: "ci-build",
        region: "DE",
        inFlight: 0,
        lastObservedAt: Date.now(),
        queueAgents: [],
        remoteBuilder: {
          buildkitHost: "tls://buildkit.internal:1234",
          credentials: { BUILDKIT_TLS_KEY: "should-never-leak" },
          sealedCredentials: "v1:should-never-leak",
        },
        current: { runners: [] },
      },
    ],
  });
  const fleetText = await (
    await route(new Request("https://example.invalid/v1/fleet"))
  ).text();
  expect(fleetText).not.toContain("should-never-leak");
  expect(fleetText).not.toContain("v1:");
  const fleet = JSON.parse(fleetText) as FleetResponse;
  const panelHtml = renderToStaticMarkup(
    <PoolsPanel
      pool={fleet.pools[0]!}
      status=""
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
  expect(fleetText).toContain("tls://buildkit.internal:1234");
  expect(panelHtml).not.toContain("tls://buildkit.internal:1234");
  expect(panelHtml).not.toContain("Remote image builder");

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
    desiredRunners: 1,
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
    jobsRun: 3,
    jobsPassed: 3,
    jobsFailed: 0,
    cpuCores: 0.02,
    cpuLimitCores: null,
    cpuUtilizationRatio: null,
    ramBytes: 2 ** 30,
    ramLimitBytes: null,
    ramUtilizationRatio: null,
    egressBytesPerSecond: 0,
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

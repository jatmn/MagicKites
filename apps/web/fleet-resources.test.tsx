import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createFleetRoutes } from "../manager/fleet/routes.ts";
import { containerRows, type FleetResponse } from "./fleet-model.ts";
import { initialRunnerTableState, PoolsPanel, RunnerTable } from "./fleet-view.tsx";
import { RunnerDetail } from "./runner-detail.tsx";
import {
  clampedResourcePresets, computeResourceEnvelope, readResourceLimits, ResourceLimitFields,
} from "./runner-resource-fields.tsx";
import { defaultPodResourceCeiling, minimumPodResourceCeiling } from "../../packages/control/store/runner-resources.ts";

test("renders observed usage, resolved runner limits and Bunny's pod ceiling", async () => {
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () => [{
      id: "pool", revision: 0, name: "Pool", queue: "queue", region: "region",
      inFlight: 1, lastObservedAt: null, queueAgents: [], resourceLimits: { cpuMillis: 3_000, memoryMiB: 2_048 },
      current: { runners: [{
        id: "runner", name: "Runner", state: "ready", release: "", digest: null,
        resourceLimits: { cpuMillis: 1_250, memoryMiB: 512 },
        pods: [{
          id: "pod", region: "region", firstSeenAt: null, status: "running", agent: null,
          cpuCores: 0.5, cpuLimitCores: 2, ramBytes: 256 * 2 ** 20, ramLimitBytes: null,
          ephemeralBytes: null, ephemeralLimitBytes: null, egressBytesPerSecond: null,
          containers: [{ id: "container", name: "runner", ready: true, restarts: 0, exitCode: null }],
        }],
      }] },
    }],
  });
  const { pools } = await (await route(new Request("https://example.invalid/v1/fleet"))).json() as FleetResponse;
  const table = renderToStaticMarkup(<RunnerTable rows={containerRows(pools)} pools={pools} completeCoverage
    open={() => {}} state={initialRunnerTableState} onChange={() => {}} />);
  expect(table).toContain('href="#/pools/pool"');
  expect(table).not.toContain("All pools");
  expect(table).toContain("0.5 cores");
  expect(table).toContain("Configured 1.25 cores");
  expect(table).toContain("Bunny per pod 2 cores");
  expect(table).toContain("256 MiB");
  expect(table).toContain("Configured 512 MiB");
  expect(table).toContain("Bunny per pod 32 GiB");

  const pool = renderToStaticMarkup(<PoolsPanel pool={pools[0]!} status=""
    actions={{ deleting: new Set(), power: { changes: new Map(), gates: undefined, allowed: () => false, change: () => {} } }} />);
  expect(pool).toContain('id="pools-heading">Pool overview</h2>');
  expect(pool).toContain('<a href="#/pools">← All pools</a>');
  expect(pool).toContain("Pool default 3 cores");
  expect(pool).toContain("Pool default 2 GiB");
  expect(pool).toContain("Bunny per pod 8 cores");
});

test("the resource editor accepts fractional cores and whole MiB within the ceiling", () => {
  const fields = new FormData();
  expect(readResourceLimits(fields, "limit", defaultPodResourceCeiling)).toEqual({});
  fields.set("limitCpu", "1.001");
  fields.set("limitMemory", "512");
  expect(readResourceLimits(fields, "limit", defaultPodResourceCeiling)).toEqual({ cpuMillis: 1_001, memoryMiB: 512 });
  fields.set("limitCpu", "0.0005");
  expect(() => readResourceLimits(fields, "limit", defaultPodResourceCeiling)).toThrow("increments");
  fields.set("limitCpu", "8");
  fields.set("limitMemory", "32769");
  expect(() => readResourceLimits(fields, "limit", defaultPodResourceCeiling)).toThrow("whole MiB");
  fields.set("limitMemory", "1.5");
  expect(() => readResourceLimits(fields, "limit", defaultPodResourceCeiling)).toThrow("whole MiB");
});

test("existing limits can stay above the temporary trial bounds during unrelated edits", () => {
  const saved = { cpuMillis: 2_000, memoryMiB: 8_192 };
  const fields = new FormData();
  fields.set("limitCpu", "2");
  fields.set("limitMemory", "8192");
  const editor = renderToStaticMarkup(<ResourceLimitFields ceiling={minimumPodResourceCeiling} limits={saved} prefix="limit" />);
  expect(editor).toContain('max="2"');
  expect(editor).toContain('max="8192"');
  expect(readResourceLimits(fields, "limit", minimumPodResourceCeiling, saved)).toEqual(saved);
  fields.set("limitCpu", "1.5");
  expect(() => readResourceLimits(fields, "limit", minimumPodResourceCeiling, saved)).toThrow("increments");
  fields.set("limitCpu", "2");
  fields.set("limitMemory", "8191");
  expect(() => readResourceLimits(fields, "limit", minimumPodResourceCeiling, saved)).toThrow("whole MiB");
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
  const editor = renderToStaticMarkup(<ResourceLimitFields ceiling={defaultPodResourceCeiling} prefix="limit"
    errors={{ limitCpu: refused!.message }} />);
  expect(editor).toMatch(/<input aria-invalid="true" aria-describedby="limitCpu-error"[^>]* name="limitCpu"/);
  expect(editor).toContain(`<span class="field-error" id="limitCpu-error">${refused!.message}</span>`);
  expect(editor.match(/aria-invalid/g)).toHaveLength(1);
});

test("presets clamp to the live Bunny pod ceiling and envelope computes 64 MiB blocks and pool max footprint", () => {
  const fullPresets = clampedResourcePresets(defaultPodResourceCeiling);
  expect(fullPresets.map((p) => [p.id, p.cpuMillis, p.memoryMiB, p.clamped])).toEqual([
    ["small", 1_000, 1_024, false],
    ["standard", 2_000, 4_096, false],
    ["heavy", 4_000, 8_192, false],
  ]);

  const trialPresets = clampedResourcePresets(minimumPodResourceCeiling);
  expect(trialPresets.map((p) => [p.id, p.cpuMillis, p.memoryMiB, p.clamped])).toEqual([
    ["small", 1_000, 1_024, false],
    ["standard", 1_000, 4_096, true],
    ["heavy", 1_000, 4_096, true],
  ]);

  // 700 MiB -> Math.ceil(700 / 64) = 11 Bunny 64 MiB blocks.
  const rightSized = computeResourceEnvelope({ cpuText: "2", memoryText: "700" }, defaultPodResourceCeiling, 4);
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

  // Blank inputs inherit the pod ceiling (100% -> near-ceiling).
  const inherited = computeResourceEnvelope({ cpuText: "", memoryText: "" }, defaultPodResourceCeiling, 2);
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
    <ResourceLimitFields ceiling={defaultPodResourceCeiling} limits={{ cpuMillis: 2_000, memoryMiB: 4_096 }}
      prefix="poolLimit" maxRunners={3} />,
  );
  expect(html).toContain("Provisioned envelope");
  expect(html).toContain("Right-sized");
  expect(html).toContain("Small 1 vCPU / 1 GiB");
  expect(html).toContain("Standard 2 vCPU / 4 GiB");
  expect(html).toContain("Heavy 4 vCPU / 8 GiB");
  expect(html).toContain("64 × 64 MiB blocks");
  expect(html).toContain("25% of pod maximum CPU");
  expect(html).toContain("13% of pod maximum memory");
  expect(html).toContain("Pool max envelope (3 runners)");
  expect(html).toContain("6 cores · 12 GiB");
  expect(html).toContain("!min-h-7 !px-2.5 !py-1 !text-xs");
});

test("invalid resource limits show invalid sizing and overrides inherit pool limits without a pod-ceiling clear button", () => {
  expect(computeResourceEnvelope({ cpuText: "0.0005", memoryText: "512" }, defaultPodResourceCeiling)).toMatchObject({
    effectiveCpuCores: null, effectiveMemoryMiB: 512, sizing: "invalid",
  });
  expect(computeResourceEnvelope({ cpuText: "2", memoryText: "1.5" }, defaultPodResourceCeiling)).toMatchObject({
    effectiveCpuCores: 2, effectiveMemoryMiB: null, sizing: "invalid",
  });
  expect(computeResourceEnvelope({ cpuText: "-1", memoryText: "512" }, defaultPodResourceCeiling)).toMatchObject({
    effectiveCpuCores: null, sizing: "invalid",
  });

  const inherited = computeResourceEnvelope(
    { cpuText: "3", memoryText: "" },
    defaultPodResourceCeiling,
    null,
    { cpuMillis: 2_000, memoryMiB: 2_048 },
  );
  expect(inherited).toMatchObject({
    effectiveCpuCores: 3, effectiveMemoryMiB: 2_048, cpuSource: "explicit", memorySource: "pool", sizing: "right-sized",
  });

  const overridePartial = renderToStaticMarkup(
    <ResourceLimitFields ceiling={defaultPodResourceCeiling} limits={{ cpuMillis: 3_000 }} prefix="override0"
      isOverride inheritedLimits={{ cpuMillis: 2_000, memoryMiB: 2_048 }} />,
  );
  expect(overridePartial).not.toContain("Use pod maximum");
  expect(overridePartial).toContain("2048 MiB (inherited from pool)");
  expect(overridePartial).toContain("Right-sized");

  const overrideBlank = renderToStaticMarkup(
    <ResourceLimitFields ceiling={defaultPodResourceCeiling} prefix="override1" isOverride inheritedLimits={{}} />,
  );
  expect(overrideBlank).not.toContain("Use pod maximum");
  expect(overrideBlank).toContain("Set at least one limit");
  expect(overrideBlank).not.toContain("Near pod maximum");

  const invalidRender = renderToStaticMarkup(
    <ResourceLimitFields ceiling={defaultPodResourceCeiling} limits={{ cpuMillis: 0, memoryMiB: 512 }} prefix="poolLimit" />,
  );
  expect(invalidRender).toContain("Invalid limit");
  expect(invalidRender).not.toContain("Right-sized");
});

test("renders real runner lifecycle states, job links, failure reasons, and stale last-known age consistently in RunnerTable and RunnerDetail", async () => {
  const now = Date.now();
  const jobUrl = "https://buildkite.com/acme/pipeline/builds/42#job-1";
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () => [
      {
        id: "pool-live", revision: 1, name: "Live pool", queue: "ci-linux", region: "DE",
        inFlight: 4, lastObservedAt: now, queueAgents: [],
        current: {
          agentsReadable: true,
          runners: [
            { id: "r-queued", name: "ci-queued", state: "creating", release: "", digest: null, pods: [] },
            {
              id: "r-pulling", name: "ci-pulling", state: "starting", release: "", digest: null,
              pods: [{
                id: "pod-pull", region: "DE", firstSeenAt: null, status: "Pending", agent: "unknown",
                cpuCores: null, cpuLimitCores: 2, ramBytes: null, ramLimitBytes: null,
                ephemeralBytes: null, ephemeralLimitBytes: null, egressBytesPerSecond: null,
                containers: [{ id: "c-pull", name: "runner", status: "PullingImage", ready: false, restarts: 0, exitCode: null }],
              }],
            },
            {
              id: "r-busy", name: "ci-busy", state: "ready", release: "0.2.0", digest: null,
              pods: [{
                id: "pod-busy", region: "DE", firstSeenAt: now - 60_000, status: "Running",
                agent: {
                  id: "agent-busy", name: "bk-busy", connection: "connected", activity: "busy", paused: false,
                  job: { id: "job-1", label: "Build & test", startedAt: now - 10_000, webUrl: jobUrl },
                },
                cpuCores: 1, cpuLimitCores: 2, ramBytes: null, ramLimitBytes: null,
                ephemeralBytes: null, ephemeralLimitBytes: null, egressBytesPerSecond: null,
                containers: [{ id: "c-busy", name: "runner", status: "Running", ready: true, restarts: 0, exitCode: null }],
              }],
            },
            {
              id: "r-failed", name: "ci-failed", state: "ready", release: "0.2.0", digest: null,
              pods: [{
                id: "pod-failed", region: "DE", firstSeenAt: now - 120_000, status: "Running", agent: "unknown",
                cpuCores: null, cpuLimitCores: 2, ramBytes: null, ramLimitBytes: null,
                ephemeralBytes: null, ephemeralLimitBytes: null, egressBytesPerSecond: null,
                containers: [{ id: "c-failed", name: "runner", status: "CrashLoopBackOff", ready: false, restarts: 3, exitCode: 137 }],
              }],
            },
          ],
        },
      },
      {
        id: "pool-stale", revision: 1, name: "Stale pool", queue: "ci-stale", region: "NY",
        inFlight: 1, lastObservedAt: now - 40_000, queueAgents: null,
        current: {
          agentsReadable: false,
          runners: [{
            id: "r-stale", name: "ci-stale", state: "ready", release: "0.2.0", digest: null,
            pods: [{
              id: "pod-stale", region: "NY", firstSeenAt: now - 300_000, status: "Running",
              agent: "unknown",
              lastKnownAgent: {
                observedAt: now - 40_000,
                agent: { id: "agent-stale", name: "bk-stale", connection: "connected", activity: "idle", paused: false, job: null },
              },
              cpuCores: 0.1, cpuLimitCores: 2, ramBytes: null, ramLimitBytes: null,
              ephemeralBytes: null, ephemeralLimitBytes: null, egressBytesPerSecond: null,
              containers: [{ id: "c-stale", name: "runner", status: "Running", ready: true, restarts: 0, exitCode: null }],
            }],
          }],
        },
      },
    ],
  });

  const { pools } = await (await route(new Request("https://example.invalid/v1/fleet"))).json() as FleetResponse;
  const rows = containerRows(pools, now);
  const tableHtml = renderToStaticMarkup(
    <RunnerTable rows={rows} pools={pools} completeCoverage open={() => {}} state={initialRunnerTableState} onChange={() => {}} />,
  );

  expect(tableHtml).toContain("Queued");
  expect(tableHtml).toContain("Pulling image");
  expect(tableHtml).toContain("Running job");
  expect(tableHtml).toContain(`href="${jobUrl}"`);
  expect(tableHtml).toContain("Build &amp; test");
  expect(tableHtml).toContain("Failed");
  expect(tableHtml).toContain("CrashLoopBackOff");
  expect(tableHtml).toMatch(/Idle, last seen 4\ds ago/);
  expect(tableHtml).toContain("badge attention stale");
  expect(tableHtml).toContain("Buildkite temporarily unreachable");

  const staleRow = rows.find((row) => row.runner.id === "r-stale")!;
  const staleDetailHtml = renderToStaticMarkup(<RunnerDetail row={staleRow} viewLogs={false} />);
  expect(staleDetailHtml).toMatch(/Idle, last seen 4\ds ago/);
  expect(staleDetailHtml).toContain("badge attention stale");
  expect(staleDetailHtml).toContain("Buildkite temporarily unreachable");
  expect(staleDetailHtml).toContain("Last observed state");

  const failedRow = rows.find((row) => row.runner.id === "r-failed")!;
  const failedDetailHtml = renderToStaticMarkup(<RunnerDetail row={failedRow} viewLogs={false} />);
  expect(failedDetailHtml).toContain("Failed");
  expect(failedDetailHtml).toContain("CrashLoopBackOff");

  const queuedRow = rows.find((row) => row.runner.id === "r-queued")!;
  const queuedDetailHtml = renderToStaticMarkup(<RunnerDetail row={queuedRow} viewLogs={true} />);
  expect(queuedDetailHtml).toContain("Queued");
  expect(queuedDetailHtml).toContain("Not created yet");
  expect(queuedDetailHtml).not.toContain("Show recent logs");
});

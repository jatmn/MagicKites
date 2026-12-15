import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createFleetRoutes } from "../manager/fleet/routes.ts";
import { containerRows, sameRunnerRow, type FleetResponse } from "./fleet-model.ts";
import { PoolDirectory } from "./dashboard-pages.tsx";
import { initialRunnerTableState, PoolsPanel, RunnerTable } from "./fleet-view.tsx";
import { RunnerDetail } from "./runner-detail.tsx";
import {
  computeResourceEnvelope, readResourceLimits, ResourceLimitFields, runnerSizePresets,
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

test("presets match GitHub runner shapes, disable sizes above pod maximum with reasons, and envelope computes 64 MiB blocks", () => {
  const fullPresets = runnerSizePresets(defaultPodResourceCeiling);
  expect(fullPresets.map((p) => [p.id, p.cpuMillis, p.memoryMiB, p.available])).toEqual([
    ["slim", 1_000, 5_120, true],
    ["standard", 2_000, 8_192, true],
    ["large", 4_000, 16_384, true],
    ["xl", 8_000, 32_768, true],
    ["2xl", 16_000, 65_536, false],
  ]);
  expect(fullPresets.find((p) => p.id === "2xl")?.unavailableReason).toBe("Exceeds pod maximum (8 vCPU / 32 GiB)");

  const trialPresets = runnerSizePresets(minimumPodResourceCeiling);
  expect(trialPresets.every((p) => !p.available && p.unavailableReason !== null)).toBe(true);
  expect(trialPresets.find((p) => p.id === "slim")?.unavailableReason).toBe("Exceeds pod maximum memory (4 GiB)");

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

  // Blank inputs inherit the pod maximum (100% -> near-ceiling).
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
    <ResourceLimitFields ceiling={defaultPodResourceCeiling} limits={{ cpuMillis: 2_000, memoryMiB: 8_192 }}
      prefix="poolLimit" maxRunners={3} />,
  );
  expect(html).toContain("Provisioned envelope");
  expect(html).toContain("Right-sized");
  expect(html).toContain("Slim · 1 vCPU / 5 GiB");
  expect(html).toContain("(like ubuntu-slim)");
  expect(html).toContain("Standard · 2 vCPU / 8 GiB");
  expect(html).toContain("(like ubuntu-latest (private))");
  expect(html).toContain("Large · 4 vCPU / 16 GiB");
  expect(html).toContain("(like ubuntu-latest (public) / 4-core)");
  expect(html).toContain("XL · 8 vCPU / 32 GiB");
  expect(html).toContain("(like 8-core larger)");
  expect(html).toContain("2XL · 16 vCPU / 64 GiB");
  expect(html).toContain("(like 16-core larger)");
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="2XL · 16 vCPU \/ 64 GiB \(like 16-core larger\) — Exceeds pod maximum \(8 vCPU \/ 32 GiB\)"/);
  expect(html).toContain("Exceeds pod maximum (8 vCPU / 32 GiB)");
  expect(html).toContain("128 × 64 MiB blocks");
  expect(html).toContain("25% of pod maximum CPU");
  expect(html).toContain("25% of pod maximum memory");
  expect(html).toContain("Pool max envelope (3 runners)");
  expect(html).toContain("6 cores · 24 GiB");
  expect(html).toContain("!min-h-7 !px-2.5 !py-1 !text-xs");
  expect(html.replace(/<[^>]+>/g, " ").toLowerCase()).not.toContain("ceiling");

  // On a 16 vCPU / 64 GiB account, 2XL is enabled too.
  const largeAccountHtml = renderToStaticMarkup(
    <ResourceLimitFields ceiling={{ cpuMillis: 16_000, memoryBytes: 64 * 2 ** 30 }} prefix="poolLimit" />,
  );
  expect(largeAccountHtml).not.toMatch(/<button[^>]*disabled=""[^>]*aria-label="2XL/);
});

test("custom CPU-only entry defaults memory to 4 GiB per vCPU for pools while overrides still inherit pool memory", () => {
  const poolFields = new FormData();
  poolFields.set("poolLimitCpu", "4");
  poolFields.set("poolLimitMemory", "");
  expect(readResourceLimits(poolFields, "poolLimit", defaultPodResourceCeiling)).toEqual({
    cpuMillis: 4_000,
    memoryMiB: 16_384,
  });

  // Caps to pod maximum memory if 4 GiB/vCPU exceeds account pod maximum memory.
  expect(readResourceLimits(poolFields, "poolLimit", { cpuMillis: 4_000, memoryBytes: 8 * 2 ** 30 })).toEqual({
    cpuMillis: 4_000,
    memoryMiB: 8_192,
  });

  // Legacy CPU-only saved pool limit stays untouched during unrelated edits.
  const untouched = new FormData();
  untouched.set("poolLimitCpu", "2");
  untouched.set("poolLimitMemory", "");
  expect(readResourceLimits(untouched, "poolLimit", defaultPodResourceCeiling, { cpuMillis: 2_000 })).toEqual({
    cpuMillis: 2_000,
  });

  // Runner overrides leave blank memory omitted so it inherits the pool limit.
  const overrideFields = new FormData();
  overrideFields.set("override0Cpu", "3");
  overrideFields.set("override0Memory", "");
  expect(readResourceLimits(overrideFields, "override0", defaultPodResourceCeiling, undefined, { defaultMemoryForCpu: false })).toEqual({
    cpuMillis: 3_000,
  });

  // Untouched legacy CPU-only saved pool limit displays pod maximum memory (matching what runs and saves unchanged).
  const legacyCpuOnlyHtml = renderToStaticMarkup(
    <ResourceLimitFields ceiling={defaultPodResourceCeiling} limits={{ cpuMillis: 4_000 }} prefix="poolLimit" />,
  );
  expect(legacyCpuOnlyHtml).toContain("32768 MiB (pod maximum)");
  expect(legacyCpuOnlyHtml).toContain('placeholder="Pod maximum (unset)"');
  expect(legacyCpuOnlyHtml).not.toContain("default 4 GiB/vCPU");

  // New/edited CPU-only pool envelope previews the 4 GiB/vCPU default.
  expect(computeResourceEnvelope({ cpuText: "4", memoryText: "" }, defaultPodResourceCeiling)).toMatchObject({
    effectiveCpuCores: 4,
    effectiveMemoryMiB: 16_384,
    memorySource: "cpu-default",
    memoryDefaultCapped: false,
  });
  expect(computeResourceEnvelope({ cpuText: "4", memoryText: "" }, defaultPodResourceCeiling, null, null, { defaultMemoryForCpu: false })).toMatchObject({
    effectiveCpuCores: 4,
    effectiveMemoryMiB: 32_768,
    memorySource: "ceiling",
  });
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
  const reportedByPod = new Map<string, typeof baseReported & { limitEnforcement?: "cgroup-v2" | "supervisor" | "none" }>([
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
    containers: [{ id: `c-${id}`, name: "runner", status: "Running", ready: true, restarts: 0, exitCode: null }],
  });

  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    reported: (podId) => reportedByPod.get(podId) ?? null,
    readPools: async () => [
      {
        id: "pool-enforced", revision: 1, name: "Enforced pool", queue: "q-enforced", region: "DE",
        inFlight: 2, lastObservedAt: now, queueAgents: [], resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
        current: {
          runners: [
            { id: "r-cg", name: "ci-cg", state: "ready", release: "0.2.0", digest: null, resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 }, pods: [makePod("pod-cgroup")] },
            { id: "r-sup", name: "ci-sup", state: "ready", release: "0.2.0", digest: null, resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 }, pods: [makePod("pod-sup")] },
          ],
        },
      },
      {
        id: "pool-unenforced", revision: 1, name: "Unenforced pool", queue: "q-unenforced", region: "DE",
        inFlight: 2, lastObservedAt: now, queueAgents: [], resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
        current: {
          runners: [
            { id: "r-ok", name: "ci-ok", state: "ready", release: "0.2.0", digest: null, resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 }, pods: [makePod("pod-sup")] },
            { id: "r-none", name: "ci-none", state: "ready", release: "0.2.0", digest: null, resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 }, pods: [makePod("pod-none")] },
          ],
        },
      },
      {
        id: "pool-unreported", revision: 1, name: "Unreported pool", queue: "q-unreported", region: "DE",
        inFlight: 2, lastObservedAt: now, queueAgents: [], resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
        current: {
          runners: [
            { id: "r-p1", name: "ci-p1", state: "ready", release: "0.2.0", digest: null, resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 }, pods: [makePod("pod-partial-sup")] },
            { id: "r-p2", name: "ci-p2", state: "ready", release: "0.2.0", digest: null, resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 }, pods: [makePod("pod-missing")] },
          ],
        },
      },
      {
        id: "pool-unlimited", revision: 1, name: "Unlimited pool", queue: "q-unlimited", region: "DE",
        inFlight: 1, lastObservedAt: now, queueAgents: [],
        current: {
          runners: [
            { id: "r-unlim", name: "ci-unlim", state: "ready", release: "0.2.0", digest: null, pods: [makePod("pod-unlim")] },
          ],
        },
      },
    ],
  });

  const { pools } = await (await route(new Request("https://example.invalid/v1/fleet"))).json() as FleetResponse;
  const actions = { deleting: new Set<string>(), power: { changes: new Map(), gates: undefined, allowed: () => false, change: () => {} } };

  // 1. All active runners reporting cgroup-v2 or supervisor -> Enforced.
  const enforcedPool = pools.find((p) => p.id === "pool-enforced")!;
  const enforcedPanel = renderToStaticMarkup(<PoolsPanel pool={enforcedPool} status="" actions={actions} />);
  expect(enforcedPanel).toContain("<dt>Limit enforcement</dt>");
  expect(enforcedPanel).toContain('<span class="badge good" title="Enforced (cgroup v2 and in-container supervisor) · Reported by runner">Enforced</span>');
  expect(enforcedPanel).not.toContain("Not enforced");

  // 2. Any runner reporting none -> Not enforced (never looks active/enforced).
  const unenforcedPool = pools.find((p) => p.id === "pool-unenforced")!;
  const unenforcedPanel = renderToStaticMarkup(<PoolsPanel pool={unenforcedPool} status="" actions={actions} />);
  expect(unenforcedPanel).toContain("<dt>Limit enforcement</dt>");
  expect(unenforcedPanel).toContain('<span class="badge attention" title="Not enforced (pod maximum applies) on one or more runners · Reported by runner">Not enforced</span>');
  expect(unenforcedPanel).not.toContain(">Enforced<");

  // 3. Any runner missing telemetry -> Unverified (never Enforced).
  const unreportedPool = pools.find((p) => p.id === "pool-unreported")!;
  const unreportedPanel = renderToStaticMarkup(<PoolsPanel pool={unreportedPool} status="" actions={actions} />);
  expect(unreportedPanel).toContain("<dt>Limit enforcement</dt>");
  expect(unreportedPanel).toContain('<span class="badge inactive" title="One or more runners have not reported limit enforcement yet">Unverified</span>');
  expect(unreportedPanel).not.toContain(">Enforced<");

  // 4. Pool with no configured limits -> no enforcement row.
  const unlimitedPool = pools.find((p) => p.id === "pool-unlimited")!;
  const unlimitedPanel = renderToStaticMarkup(<PoolsPanel pool={unlimitedPool} status="" actions={actions} />);
  expect(unlimitedPanel).not.toContain("Limit enforcement");

  // 5. PoolDirectory renders matching badges across pools.
  const directory = renderToStaticMarkup(
    <PoolDirectory pools={pools} power={actions.power} canCreate={false} />,
  );
  expect(directory).toContain(">Enforced<");
  expect(directory).toContain(">Not enforced<");
  expect(directory).toContain(">Unverified<");
  expect(directory.toLowerCase()).not.toContain("ceiling");

  // 6. Fleet RunnerTable renders per-runner badges and sameRunnerRow reacts to enforcement changes.
  const rows = containerRows(pools, now);
  const table = renderToStaticMarkup(
    <RunnerTable rows={rows} pools={pools} completeCoverage open={() => {}} state={initialRunnerTableState} onChange={() => {}} />,
  );
  expect(table).toContain('title="Enforced (cgroup v2) · Reported by runner">Enforced</span>');
  expect(table).toContain('title="Enforced (in-container supervisor) · Reported by runner">Enforced</span>');
  expect(table).toContain('title="Not enforced (pod maximum applies) · Reported by runner">Not enforced</span>');
  expect(table).toContain('title="Runner has not reported limit enforcement yet">Unverified</span>');
  expect(table.toLowerCase()).not.toContain("ceiling");

  const missingRow = rows.find((r) => r.runner.id === "r-p2")!;
  const updatedRow = {
    ...missingRow,
    pod: { ...missingRow.pod, reported: { ...baseReported, limitEnforcement: "supervisor" as const } },
  };
  expect(sameRunnerRow(missingRow, updatedRow)).toBe(false);
});

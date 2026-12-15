import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createFleetRoutes } from "../manager/fleet/routes.ts";
import { containerRows, type FleetResponse } from "./fleet-model.ts";
import { initialRunnerTableState, PoolsPanel, RunnerTable } from "./fleet-view.tsx";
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

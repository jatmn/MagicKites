import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createFleetRoutes } from "../manager/fleet/routes.ts";
import { containerRows, type FleetResponse } from "./fleet-model.ts";
import { initialRunnerTableState, PoolsPanel, RunnerTable } from "./fleet-view.tsx";
import { readResourceLimits, ResourceLimitFields } from "./runner-resource-fields.tsx";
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

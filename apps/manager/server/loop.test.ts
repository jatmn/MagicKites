import { expect, test } from "bun:test";
import { ControlLoop } from "./loop.ts";

test("a slow metrics job neither delays a pass nor runs twice, and stop gives up on it after its wait", async () => {
  let metricReads = 0;
  // Every store read the metrics job makes hangs, as a stalled provider or database would.
  const hung = { runBatch: () => { metricReads++; return new Promise<never>(() => {}); } };
  const loop = new ControlLoop({
    loop: {
      store: { runBatch: async () => [], submitOperation: async () => ({ status: "lease_lost" as const }) },
      lease: () => null, buildkite: { listAgents: async () => [], getAgentStatus: async () => { throw new Error("unused"); } },
      writesEnabled: false, verified: new Set(), now: () => 0,
    },
    metrics: { store: hung, lease: () => ({ holderId: "a", fence: 1 }), bunny: { getOverview: async () => { throw new Error("unused"); }, getCharts: async () => { throw new Error("unused"); } }, now: () => 0 },
    holdsLease: () => true,
    onSubmitted: () => {},
  });
  const started = performance.now();
  await loop.pass();
  await loop.pass();
  expect(performance.now() - started).toBeLessThan(500);
  // The second pass found the first job still running and started none.
  expect(metricReads).toBe(1);
  const stopping = performance.now();
  await loop.stop(50);
  expect(performance.now() - stopping).toBeLessThan(500);
});

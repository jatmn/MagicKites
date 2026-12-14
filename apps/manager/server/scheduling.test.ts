import { expect, jest, test } from "bun:test";
import type { EngineDependencies } from "../../../packages/control/engine/engine.ts";
import { ControlLoop } from "./loop.ts";
import { OperationPump } from "./pump.ts";

// Let the async pass and its finalizer settle before advancing to the next deadline.
const nextTurn = setImmediate;
async function elapse(ms: number) {
  jest.advanceTimersByTime(ms);
  await new Promise<void>(resolve => nextTurn(resolve));
}

test("hints during a pass coalesce with rechecks without increasing collection frequency", async () => {
  const passes: number[] = [];
  const collections = { metrics: 0, costs: 0, analytics: 0 };
  const unexpected = async () => { throw new Error("unexpected provider read"); };
  const collector = (name: keyof typeof collections) => ({
    // Stop each background job at its first store read, before any provider work.
    store: { runBatch: async () => { collections[name]++; throw new Error("offline"); } },
    lease: () => ({ holderId: "leader", fence: 1 }),
    now: () => Date.now(),
  });
  let leader = false;
  const loop = new ControlLoop({
    loop: {
      store: { runBatch: unexpected, submitOperation: unexpected },
      lease: () => { passes.push(Date.now()); return null; },
      buildkite: { listAgents: unexpected, getAgentStatus: unexpected },
      writesEnabled: false, verified: new Set(), now: () => Date.now(),
    },
    metrics: { ...collector("metrics"), bunny: { getApp: unexpected, getOverview: unexpected, getCharts: unexpected } },
    usage: { ...collector("costs"), bunny: { getApp: unexpected, getSummary: unexpected } },
    analytics: { ...collector("analytics"), buildkite: { getAgentJobs: unexpected } },
    holdsLease: () => leader,
    onSubmitted: () => {},
  });
  jest.useFakeTimers({ now: 100_000 });
  try {
    loop.wake();
    leader = true;
    await elapse(1000);
    expect(passes).toEqual([]);
    loop.wake();
    jest.advanceTimersByTime(0);
    loop.wake();
    loop.wake();
    await elapse(0);
    await elapse(15_000);
    loop.wake();
    await elapse(14_999);
    expect(passes).toEqual([101_000]);
    await elapse(1);
    expect(passes).toEqual([101_000, 131_000]);
    expect(collections).toEqual({ metrics: 1, costs: 1, analytics: 1 });
    // A regular poll and the final recheck are due together.
    await elapse(30_000);
    expect(passes).toEqual([101_000, 131_000, 161_000]);
    expect(collections).toEqual({ metrics: 2, costs: 2, analytics: 2 });
    await elapse(1_000);
    loop.wake();
    await elapse(0);
    expect(passes).toHaveLength(3);
    loop.kick();
    await elapse(0);
    expect(passes.at(-1)).toBe(162_000);
    // An immediate administrative kick cannot replace the delayed queue read.
    await elapse(1_000);
    loop.kick();
    await elapse(0);
    await elapse(29_000);
    expect(passes.slice(-3)).toEqual([162_000, 163_000, 192_000]);
    expect(collections).toEqual({ metrics: 2, costs: 2, analytics: 2 });
  } finally {
    await loop.stop();
    jest.useRealTimers();
  }
});

test("the pump yields at the batch boundary, follows a near deadline and caps idle sleep", async () => {
  const pending = [{ id: "one", due: 100_000 }, { id: "two", due: 100_000 }, { id: "three", due: 103_000 }];
  const reads: number[] = [];
  const steps: string[] = [];
  // A due operation can have finished by the time the engine loads it.
  const unused = () => { throw new Error("operation already finished"); };
  const engine: EngineDependencies = {
    bunny: { listApps: unused, getApp: unused, getOverview: unused },
    bunnyWrite: { createRunnerApp: unused, deleteApp: unused },
    buildkite: { listAgents: unused, getAgent: unused, getAgentStatus: unused },
    buildkiteWrite: { pauseAgent: unused, resumeAgent: unused },
    writesEnabled: false, verified: new Set(), terminationGracePeriodSeconds: 60,
    openAgentToken: unused, authorized: unused, newId: unused,
    now: () => Date.now(), lease: () => ({ holderId: "leader", fence: 1 }),
    store: { runBatch: async statements => {
      if (statements.length === 1) {
        reads.push(Date.now());
        return [pending.slice(0, Number(statements[0]!.args!.$limit))];
      }
      steps.push(pending.shift()!.id);
      return statements.map(() => []);
    } },
  };
  const pump = new OperationPump({ engine, holdsLease: () => true, batchSize: 1 });
  jest.useFakeTimers({ now: 100_000 });
  try {
    pump.start();
    await elapse(0);
    expect(steps).toEqual(["one"]);
    await elapse(49);
    expect(steps).toEqual(["one"]);
    await elapse(1);
    expect(steps).toEqual(["one", "two"]);
    await elapse(2950);
    expect(steps).toEqual(["one", "two", "three"]);
    await elapse(30_000);
    expect(reads).toEqual([100_000, 100_050, 103_000, 133_000]);
    pump.kick();
    await elapse(0);
    expect(reads).toHaveLength(5);
  } finally {
    await pump.stop();
    jest.useRealTimers();
  }
});

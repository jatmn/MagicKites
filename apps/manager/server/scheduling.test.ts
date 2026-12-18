import { expect, jest, test } from "bun:test";
import type { EngineDependencies } from "../../../packages/control/engine/engine.ts";
import { ControlLoop } from "./loop.ts";
import { OperationPump } from "./pump.ts";

// Let the async pass and its finalizer settle before advancing to the next deadline.
const nextTurn = setImmediate;
const settle = () => new Promise<void>((resolve) => nextTurn(resolve));
async function elapse(ms: number) {
  jest.advanceTimersByTime(ms);
  await settle();
}

test("hints during a pass coalesce with rechecks without increasing collection frequency", async () => {
  const passes: number[] = [];
  const collections = { metrics: 0, costs: 0, analytics: 0 };
  const unexpected = async () => {
    throw new Error("unexpected provider read");
  };
  const collector = (name: keyof typeof collections) => ({
    // Stop each background job at its first store read, before any provider work.
    store: {
      runBatch: async () => {
        collections[name]++;
        throw new Error("offline");
      },
    },
    lease: () => ({ holderId: "leader", fence: 1 }),
    now: () => Date.now(),
  });
  let leader = false;
  const loop = new ControlLoop({
    loop: {
      store: { runBatch: unexpected, submitOperation: unexpected },
      lease: () => {
        passes.push(Date.now());
        return null;
      },
      buildkite: { listAgents: unexpected, getAgentStatus: unexpected },
      writesEnabled: false,
      verified: new Set(),
      now: () => Date.now(),
    },
    metrics: {
      ...collector("metrics"),
      bunny: {
        getApp: unexpected,
        getOverview: unexpected,
        getCharts: unexpected,
      },
    },
    usage: {
      ...collector("costs"),
      bunny: { getApp: unexpected, getSummary: unexpected },
    },
    analytics: {
      ...collector("analytics"),
      buildkite: { getAgentJobs: unexpected },
    },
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
    // Run the zero-delay pass without advancing its start time, then hint before it settles.
    jest.advanceTimersByTime(0);
    const first = Date.now();
    loop.wake();
    loop.wake();
    await settle();
    await elapse(15_000);
    loop.wake();
    await elapse(14_999);
    expect(passes).toEqual([first]);
    await elapse(1);
    expect(passes).toEqual([first, first + 30_000]);
    expect(collections).toEqual({ metrics: 1, costs: 1, analytics: 1 });
    // A regular poll and the final recheck are due together.
    await elapse(30_000);
    expect(passes).toEqual([first, first + 30_000, first + 60_000]);
    expect(collections).toEqual({ metrics: 2, costs: 2, analytics: 2 });
    await elapse(1_000);
    loop.wake();
    await elapse(1);
    expect(passes).toHaveLength(3);
    loop.kick();
    await elapse(0);
    const kicked = Date.now();
    expect(passes.at(-1)).toBe(kicked);
    // A kick just before 10 seconds cannot replace the delayed queue read.
    await elapse(9_999);
    loop.kick();
    await elapse(0);
    await elapse(29_999);
    expect(passes.slice(-2)).toEqual([kicked, kicked + 9_999]);
    await elapse(1);
    expect(passes.slice(-3)).toEqual([kicked, kicked + 9_999, kicked + 39_999]);
    expect(collections).toEqual({ metrics: 2, costs: 2, analytics: 2 });

    // Start after the regular poll so it cannot consume the next recheck.
    await elapse(first + 120_000 - Date.now());
    expect(passes.at(-1)).toBe(first + 120_000);
    loop.wake();
    loop.kick();
    await elapse(0);
    const fresh = Date.now();
    // At exactly 10 seconds a kick covers the recheck.
    await elapse(10_000);
    loop.kick();
    await elapse(0);
    await elapse(30_000);
    expect(passes.slice(-2)).toEqual([fresh, fresh + 10_000]);
  } finally {
    await loop.stop();
    jest.useRealTimers();
  }
});

test("a hint during an unhinted pass waits 30 seconds from that pass start", async () => {
  const passes: number[] = [];
  const unexpected = async () => {
    throw new Error("unexpected provider read");
  };
  const loop = new ControlLoop({
    loop: {
      store: { runBatch: unexpected, submitOperation: unexpected },
      lease: () => {
        passes.push(Date.now());
        return null;
      },
      buildkite: { listAgents: unexpected, getAgentStatus: unexpected },
      writesEnabled: false,
      verified: new Set(),
      now: () => Date.now(),
    },
    holdsLease: () => true,
    onSubmitted: () => {},
  });
  jest.useFakeTimers({ now: 100_000 });
  try {
    loop.kick();
    jest.advanceTimersByTime(0);
    const start = Date.now();
    loop.wake();
    await settle();
    await elapse(29_999);
    expect(passes).toEqual([start]);
    await elapse(1);
    expect(passes).toEqual([start, start + 30_000]);
  } finally {
    await loop.stop();
    jest.useRealTimers();
  }
});

test("the pump yields at the batch boundary, follows a near deadline and caps idle sleep", async () => {
  const pending = [
    { id: "one", due: 100_000 },
    { id: "two", due: 100_000 },
    { id: "three", due: 103_000 },
  ];
  const reads: number[] = [];
  const steps: string[] = [];
  // A due operation can have finished by the time the engine loads it.
  const unused = () => {
    throw new Error("operation already finished");
  };
  const engine: EngineDependencies = {
    bunny: { listApps: unused, getApp: unused, getOverview: unused },
    bunnyWrite: { createRunnerApp: unused, deleteApp: unused },
    buildkite: { listAgents: unused, getAgent: unused, getAgentStatus: unused },
    buildkiteWrite: { pauseAgent: unused, resumeAgent: unused },
    writesEnabled: false,
    verified: new Set(),
    terminationGracePeriodSeconds: 60,
    openAgentToken: unused,
    authorized: unused,
    newId: unused,
    now: () => Date.now(),
    lease: () => ({ holderId: "leader", fence: 1 }),
    store: {
      runBatch: async (statements) => {
        if (statements.length === 1) {
          reads.push(Date.now());
          return [pending.slice(0, Number(statements[0]!.args!.$limit))];
        }
        steps.push(pending.shift()!.id);
        return statements.map(() => []);
      },
    },
  };
  const pump = new OperationPump({
    engine,
    holdsLease: () => true,
    batchSize: 1,
  });
  jest.useFakeTimers({ now: 100_000 });
  try {
    pump.start();
    await elapse(0);
    const first = Date.now();
    expect(steps).toEqual(["one"]);
    await elapse(49);
    expect(steps).toEqual(["one"]);
    await elapse(1);
    expect(steps).toEqual(["one", "two"]);
    await elapse(103_000 - Date.now());
    expect(steps).toEqual(["one", "two", "three"]);
    await elapse(30_000);
    expect(reads).toEqual([first, first + 50, 103_000, 133_000]);
    pump.kick();
    await elapse(0);
    expect(reads).toHaveLength(5);
    await pump.pass();
    expect(reads).toHaveLength(6);
    await elapse(30_000);
    expect(reads).toHaveLength(7);
  } finally {
    await pump.stop();
    jest.useRealTimers();
  }
});

test("OperationPump.pass() never overlaps an in-flight kicked pass", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const unused = () => {
    throw new Error("unused");
  };
  const engine: EngineDependencies = {
    bunny: { listApps: unused, getApp: unused, getOverview: unused },
    bunnyWrite: { createRunnerApp: unused, deleteApp: unused },
    buildkite: { listAgents: unused, getAgent: unused, getAgentStatus: unused },
    buildkiteWrite: { pauseAgent: unused, resumeAgent: unused },
    writesEnabled: false,
    verified: new Set(),
    terminationGracePeriodSeconds: 60,
    openAgentToken: unused,
    authorized: unused,
    newId: unused,
    now: () => Date.now(),
    lease: () => ({ holderId: "leader", fence: 1 }),
    store: {
      runBatch: async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        calls++;
        if (calls === 1) {
          started.resolve();
          await gate.promise;
        }
        active--;
        return [[]];
      },
    },
  };
  const pump = new OperationPump({ engine, holdsLease: () => true });
  try {
    pump.kick();
    await started.promise;
    const direct = pump.pass();
    await Bun.sleep(5);
    expect(maxActive).toBe(1);
    gate.resolve();
    await direct;
    expect(maxActive).toBe(1);
    expect(calls).toBe(2);
  } finally {
    await pump.stop();
  }
});

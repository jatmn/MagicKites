import { expect, jest, test } from "bun:test";
import { ControlLoop } from "./loop.ts";

// Let the async pass and its finalizer settle before advancing to the next deadline.
const nextTurn = setImmediate;
const settle = () => new Promise<void>((resolve) => nextTurn(resolve));
async function elapse(ms: number) {
  jest.advanceTimersByTime(ms);
  await settle();
}

const unexpected = async () => {
  throw new Error("unexpected provider read");
};

/** Loop dependencies that record each pass and stop it before any read. */
const loopOf = (passes: number[]) => ({
  store: { runBatch: unexpected, submitOperation: unexpected },
  lease: () => {
    passes.push(Date.now());
    return null;
  },
  buildkite: { listAgents: unexpected, getAgentStatus: unexpected },
  writesEnabled: false,
  verified: new Set<never>(),
  now: () => Date.now(),
});

test("hints during a pass coalesce with rechecks without increasing collection frequency", async () => {
  const passes: number[] = [];
  const collections = { metrics: 0, costs: 0, analytics: 0 };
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
    loop: loopOf(passes),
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
  const loop = new ControlLoop({
    loop: loopOf(passes),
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

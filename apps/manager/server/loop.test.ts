import { expect, test } from "bun:test";
import { ControlLoop, type ControlLoopOptions } from "./loop.ts";

const lease = () => ({ holderId: "a", fence: 1 });
const unused = async () => {
  throw new Error("unused");
};
const unexpectedApp = async () => {
  throw new Error("unexpected app lookup");
};

// Without a pass lease the loop runs only its background jobs.
function loopOptions(): ControlLoopOptions {
  return {
    loop: {
      store: {
        runBatch: async () => [],
        submitOperation: async () => ({ status: "lease_lost" as const }),
      },
      lease: () => null,
      buildkite: { listAgents: async () => [], getAgentStatus: unused },
      writesEnabled: false,
      verified: new Set(),
      now: () => 0,
    },
    holdsLease: () => true,
    onSubmitted: () => {},
  };
}

const metricsWith = (runBatch: () => Promise<never>) => ({
  store: { runBatch },
  lease,
  bunny: { getApp: unexpectedApp, getOverview: unused, getCharts: unused },
  now: () => 0,
});

test("a slow metrics job neither delays a pass nor runs twice, and stop gives up on it after its wait", async () => {
  let metricReads = 0;
  const loop = new ControlLoop({
    ...loopOptions(),
    // Every metrics read hangs, as a stalled provider or database would.
    metrics: metricsWith(() => {
      metricReads++;
      return new Promise<never>(() => {});
    }),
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

test("a pending cost-sampling round doesn't hold up metric collection", async () => {
  let metricReads = 0;
  let costReads = 0;
  const loop = new ControlLoop({
    ...loopOptions(),
    // Metric reads fail at once; cost reads hang.
    metrics: metricsWith(() => {
      metricReads++;
      return Promise.reject(new Error("down"));
    }),
    usage: {
      store: {
        runBatch: () => {
          costReads++;
          return new Promise<never>(() => {});
        },
      },
      lease,
      bunny: {
        getApp: unexpectedApp,
        getSummary: async () => ({ monthlyCost: 0 }),
      },
      now: () => 0,
    },
  });
  await loop.pass();
  await Bun.sleep(10);
  await loop.pass();
  await Bun.sleep(10);
  expect(metricReads).toBe(2);
  expect(costReads).toBe(1);
  await loop.stop(20);
});

test("overlapping start, wake and kick never overlap a running pass, coalesce into one follow-up, and stop clears timers", async () => {
  let active = 0;
  let maxActive = 0;
  let passLoads = 0;
  const started = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const options = loopOptions();
  options.loop.lease = lease;
  options.loop.now = () => 1_000_000;
  options.loop.store.runBatch = async (statements) => {
    const isLoad = statements[0]?.sql.includes("fleetOccupied") ?? false;
    if (isLoad) passLoads++;
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      if (isLoad && passLoads === 1) {
        started.resolve();
        await gate.promise;
      } else if (isLoad && passLoads === 2) {
        secondStarted.resolve();
      }
      return statements.map((statement, index) =>
        index === 0 && statement.sql.includes("fleetOccupied")
          ? [{ fleetCeiling: null, fleetOccupied: 0 }]
          : [],
      );
    } finally {
      active--;
    }
  };
  const loop = new ControlLoop(options);

  loop.start();
  await started.promise;

  // Overlapping start(), wake(), and repeated kick() while a pass is in flight must never overlap runPass.
  loop.start();
  loop.wake();
  loop.kick();
  loop.kick();
  await Bun.sleep(10);
  expect(maxActive).toBe(1);
  expect(passLoads).toBe(1);

  // Releasing the first pass runs exactly one coalesced follow-up pass.
  gate.resolve();
  await secondStarted.promise;
  await Bun.sleep(15);
  expect(maxActive).toBe(1);
  expect(passLoads).toBe(2);

  // After stop(), pending timers are cleared and further start/wake/kick calls do not schedule work.
  await loop.stop(50);
  loop.start();
  loop.wake();
  loop.kick();
  await Bun.sleep(15);
  expect(passLoads).toBe(2);
});

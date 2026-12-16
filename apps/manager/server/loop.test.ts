import { expect, test } from "bun:test";
import { ControlLoop } from "./loop.ts";

test("a slow metrics job neither delays a pass nor runs twice, and stop gives up on it after its wait", async () => {
  let metricReads = 0;
  // Every store read the metrics job makes hangs, as a stalled provider or database would.
  const hung = {
    runBatch: () => {
      metricReads++;
      return new Promise<never>(() => {});
    },
  };
  const loop = new ControlLoop({
    loop: {
      store: {
        runBatch: async () => [],
        submitOperation: async () => ({ status: "lease_lost" as const }),
      },
      lease: () => null,
      buildkite: {
        listAgents: async () => [],
        getAgentStatus: async () => {
          throw new Error("unused");
        },
      },
      writesEnabled: false,
      verified: new Set(),
      now: () => 0,
    },
    metrics: {
      store: hung,
      lease: () => ({ holderId: "a", fence: 1 }),
      bunny: {
        getApp: async () => {
          throw new Error("unexpected app lookup");
        },
        getOverview: async () => {
          throw new Error("unused");
        },
        getCharts: async () => {
          throw new Error("unused");
        },
      },
      now: () => 0,
    },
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

test("a pending cost-sampling round doesn't hold up metric collection", async () => {
  let metricReads = 0;
  let costReads = 0;
  const lease = () => ({ holderId: "a", fence: 1 });
  const loop = new ControlLoop({
    loop: {
      store: {
        runBatch: async () => [],
        submitOperation: async () => ({ status: "lease_lost" as const }),
      },
      lease: () => null,
      buildkite: {
        listAgents: async () => [],
        getAgentStatus: async () => {
          throw new Error("unused");
        },
      },
      writesEnabled: false,
      verified: new Set(),
      now: () => 0,
    },
    // Metric reads fail at once; cost reads hang.
    metrics: {
      store: {
        runBatch: () => {
          metricReads++;
          return Promise.reject(new Error("down"));
        },
      },
      lease,
      bunny: {
        getApp: async () => {
          throw new Error("unexpected app lookup");
        },
        getOverview: async () => {
          throw new Error("unused");
        },
        getCharts: async () => {
          throw new Error("unused");
        },
      },
      now: () => 0,
    },
    usage: {
      store: {
        runBatch: () => {
          costReads++;
          return new Promise<never>(() => {});
        },
      },
      lease,
      bunny: {
        getApp: async () => {
          throw new Error("unexpected app lookup");
        },
        getSummary: async () => ({ monthlyCost: 0 }),
      },
      now: () => 0,
    },
    holdsLease: () => true,
    onSubmitted: () => {},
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
  const loop = new ControlLoop({
    loop: {
      store: {
        runBatch: async (statements) => {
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
        },
        submitOperation: async () => ({ status: "lease_lost" as const }),
      },
      lease: () => ({ holderId: "a", fence: 1 }),
      buildkite: {
        listAgents: async () => [],
        getAgentStatus: async () => {
          throw new Error("unused");
        },
      },
      writesEnabled: false,
      verified: new Set(),
      now: () => 1_000_000,
    },
    holdsLease: () => true,
    onSubmitted: () => {},
  });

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

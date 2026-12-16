import { expect, jest, spyOn, test } from "bun:test";
import type { EngineDependencies } from "../../../packages/control/engine/engine.ts";
import type { ManagerLease } from "../../../packages/control/store/contracts.ts";
import { LeaseKeeper, type LeaseStore } from "./lease.ts";
import { OperationPump } from "./pump.ts";

const nextTurn = setImmediate;
const settle = () => new Promise<void>((resolve) => nextTurn(resolve));
async function elapse(ms: number) {
  jest.advanceTimersByTime(ms);
  await settle();
}

function makeEngine(
  runBatch: EngineDependencies["store"]["runBatch"],
): EngineDependencies {
  const unused = () => {
    throw new Error("unused");
  };
  return {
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
    store: { runBatch },
  };
}

function makeLease(fence: number, leaseUntil = 130_000): ManagerLease {
  return { holderId: "manager-a", fence, leaseUntil };
}

test("OperationPump duplicate start() is idempotent and never overlaps passes", async () => {
  const gate = Promise.withResolvers<void>();
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const pump = new OperationPump({
    engine: makeEngine(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      calls++;
      if (calls === 1) await gate.promise;
      active--;
      return [[]];
    }),
    holdsLease: () => true,
  });

  jest.useFakeTimers({ now: 100_000 });
  try {
    pump.start();
    pump.start();
    pump.start();
    await elapse(1);
    expect(calls).toBe(1);
    expect(maxActive).toBe(1);

    // Calling start() again while a pass is in flight must not schedule an overlapping pass.
    pump.start();
    await elapse(1);
    expect(calls).toBe(1);
    expect(maxActive).toBe(1);

    gate.resolve();
    await settle();
    expect(calls).toBe(1);
    expect(maxActive).toBe(1);
  } finally {
    await pump.stop();
    jest.useRealTimers();
  }
});

test("OperationPump repeated kick() while an immediate timer is armed does not duplicate runs or re-arm", async () => {
  let calls = 0;
  const pump = new OperationPump({
    engine: makeEngine(async () => {
      calls++;
      return [[]];
    }),
    holdsLease: () => true,
  });

  jest.useFakeTimers({ now: 100_000 });
  const setTimeoutSpy = spyOn(globalThis, "setTimeout");
  const clearTimeoutSpy = spyOn(globalThis, "clearTimeout");
  try {
    pump.kick();
    const setsAfterFirstKick = setTimeoutSpy.mock.calls.length;
    const clearsAfterFirstKick = clearTimeoutSpy.mock.calls.length;

    pump.kick();
    pump.kick();
    pump.kick();
    expect(setTimeoutSpy.mock.calls.length).toBe(setsAfterFirstKick);
    expect(clearTimeoutSpy.mock.calls.length).toBe(clearsAfterFirstKick);

    await elapse(1);
    expect(calls).toBe(1);

    // A kick while a delayed sleep timer is armed replaces the delayed timer once, then coalesces.
    const setsBeforeWake = setTimeoutSpy.mock.calls.length;
    const clearsBeforeWake = clearTimeoutSpy.mock.calls.length;
    pump.kick();
    pump.kick();
    pump.kick();
    expect(clearTimeoutSpy.mock.calls.length).toBe(clearsBeforeWake + 1);
    expect(setTimeoutSpy.mock.calls.length).toBe(setsBeforeWake + 1);

    await elapse(1);
    expect(calls).toBe(2);
  } finally {
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
    await pump.stop();
    jest.useRealTimers();
  }
});

test("OperationPump stop(0) returns immediately and clears pending retries cleanly", async () => {
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const pump = new OperationPump({
    engine: makeEngine(async () => {
      calls++;
      await gate.promise;
      return [[]];
    }),
    holdsLease: () => true,
  });

  jest.useFakeTimers({ now: 100_000 });
  try {
    pump.start();
    await elapse(1);
    expect(calls).toBe(1);

    // Queue a retry while the pass is in flight, then stop(0) before the pass finishes.
    pump.kick();
    let stopped = false;
    const stopping = pump.stop(0).then(() => {
      stopped = true;
    });
    await settle();
    expect(stopped).toBe(true);
    await stopping;

    gate.resolve();
    await settle();
    await elapse(60_000);
    expect(calls).toBe(1);

    // Subsequent start/kick after stop must remain no-ops.
    pump.start();
    pump.kick();
    await elapse(60_000);
    expect(calls).toBe(1);
  } finally {
    gate.resolve();
    jest.useRealTimers();
  }
});

test("LeaseKeeper step() is a no-op after stop() and stop() aborts mid-renewal/mid-claim", async () => {
  // After stop(), step() performs no store operations.
  let calls = 0;
  const idleStore: LeaseStore = {
    claimLease: () => {
      calls++;
      return makeLease(1);
    },
    renewLease: () => {
      calls++;
      return makeLease(1);
    },
    releaseLease: () => {
      calls++;
      return true;
    },
    applyMigrations: () => {
      calls++;
      return true;
    },
  };
  const stoppedKeeper = new LeaseKeeper({
    store: idleStore,
    holderId: "manager-a",
  });
  await stoppedKeeper.stop();
  await stoppedKeeper.step();
  expect(calls).toBe(0);
  expect(stoppedKeeper.lease).toBeNull();

  // Stopping while a renewal fails must not re-claim a fresh lease.
  const renewGate = Promise.withResolvers<ManagerLease | null>();
  let claimCount = 0;
  const midRenewalStore: LeaseStore = {
    claimLease: () => {
      claimCount++;
      return makeLease(claimCount);
    },
    renewLease: () => renewGate.promise,
    releaseLease: () => true,
    applyMigrations: () => true,
  };
  const midRenewal = new LeaseKeeper({
    store: midRenewalStore,
    holderId: "manager-a",
    ttlMs: 30_000,
    intervalMs: 10_000,
  });
  jest.useFakeTimers({ now: 100_000 });
  try {
    midRenewal.start(() => {});
    await elapse(1);
    expect(claimCount).toBe(1);
    expect(midRenewal.schemaReady).toBe(true);

    // Advance to renewal attempt, then stop while renewLease is in flight.
    jest.advanceTimersByTime(10_000);
    const stopping = midRenewal.stop();
    renewGate.resolve(null);
    await stopping;
    expect(claimCount).toBe(1);
    expect(midRenewal.lease).toBeNull();
  } finally {
    await midRenewal.stop();
    jest.useRealTimers();
  }

  // Stopping while claimLease is in flight skips migrations and releases the claimed lease.
  const claimGate = Promise.withResolvers<ManagerLease | null>();
  let migrations = 0;
  const released: number[] = [];
  const midClaimStore: LeaseStore = {
    claimLease: () => claimGate.promise,
    renewLease: () => null,
    releaseLease: (lease) => {
      released.push(lease.fence);
      return true;
    },
    applyMigrations: () => {
      migrations++;
      return true;
    },
  };
  const midClaim = new LeaseKeeper({
    store: midClaimStore,
    holderId: "manager-a",
    ttlMs: 30_000,
    intervalMs: 10_000,
  });
  jest.useFakeTimers({ now: 100_000 });
  try {
    midClaim.start(() => {});
    jest.advanceTimersByTime(1);
    const stopping = midClaim.stop();
    claimGate.resolve(makeLease(7));
    await stopping;
    expect(migrations).toBe(0);
    expect(midClaim.schemaReady).toBe(false);
    expect(released).toEqual([7]);
    expect(midClaim.lease).toBeNull();
  } finally {
    await midClaim.stop();
    jest.useRealTimers();
  }
});

test("LeaseKeeper identity-checked lease clearing does not clobber a newer lease", async () => {
  const lease1 = makeLease(1);
  const lease2 = makeLease(2, 160_000);
  const staleRenew = Promise.withResolvers<ManagerLease | null>();
  let renewCalls = 0;
  let claimCalls = 0;
  const store: LeaseStore = {
    claimLease: () => (++claimCalls === 1 ? lease1 : null),
    renewLease: () => (++renewCalls === 1 ? staleRenew.promise : lease2),
    releaseLease: () => true,
    applyMigrations: () => true,
  };
  const keeper = new LeaseKeeper({ store, holderId: "manager-a" });
  await keeper.step();
  expect(keeper.lease).toBe(lease1);

  // First renewal stalls; a newer renewal replaces #lease with lease2.
  const slowStep = keeper.step();
  await keeper.step();
  expect(keeper.lease).toBe(lease2);

  // Stale renewal returning null must not clobber lease2.
  staleRenew.resolve(null);
  await slowStep;
  expect(keeper.lease).toBe(lease2);
});

test("LeaseKeeper concurrent stop() calls share a single releaseLease() and both wait for it", async () => {
  const releaseGate = Promise.withResolvers<boolean>();
  let releaseCalls = 0;
  const store: LeaseStore = {
    claimLease: () => makeLease(1),
    renewLease: () => makeLease(1),
    releaseLease: () => {
      releaseCalls++;
      return releaseGate.promise;
    },
    applyMigrations: () => true,
  };
  const keeper = new LeaseKeeper({ store, holderId: "manager-a" });
  await keeper.step();
  expect(keeper.lease?.fence).toBe(1);

  let firstDone = false;
  let secondDone = false;
  const firstStop = keeper.stop().then(() => {
    firstDone = true;
  });
  const secondStop = keeper.stop().then(() => {
    secondDone = true;
  });
  await settle();
  expect(releaseCalls).toBe(1);
  expect(firstDone).toBe(false);
  expect(secondDone).toBe(false);

  releaseGate.resolve(true);
  await Promise.all([firstStop, secondStop]);
  expect(firstDone).toBe(true);
  expect(secondDone).toBe(true);
  expect(releaseCalls).toBe(1);
  expect(keeper.lease).toBeNull();
});

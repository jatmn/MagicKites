import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteControlStore } from "./sqlite.ts";
import { GuardFailedError } from "./batch.ts";
import { commitOperationStep, createPool, setFleetCapacity } from "./operations.ts";
import { clearBudgetHold, readBudgetEventsForScopes, readBudgets, recordBudgetEvaluations, setBudgetPolicy } from "./budget.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "budget-store-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const now = 1_800_000_000_000;
  const store = new SqliteControlStore(join(directory, "store.sqlite"), () => now, { synchronous: "OFF", journalMode: "MEMORY" });
  cleanup.push(() => store.close());
  const lease = store.claimLease("budget-test", 86_400_000)!;
  store.applyMigrations(lease);
  await createPool(store, {
    poolId: "pool-a", orgSlug: "o", clusterId: "c", queueId: "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b", queueKey: "q", region: "DE",
    registryId: "1", namePattern: "a-%02d", encryptedAgentToken: new Uint8Array([1]), desiredVersion: "1",
    image: { namespace: "j", name: "r", digest: `sha256:${"b".repeat(64)}` }, adminCeiling: 3, actorId: "1", now, namePrefix: "a-",
  });
  await setFleetCapacity(store, { applicationQuota: 10, fleetCeiling: 10, expectedRevision: 0, actorId: "1", now });
  const policy = (expectedRevision: number, limit: number) => setBudgetPolicy(store, {
    scope: { kind: "fleet", id: "*" }, expectedRevision, mode: "block", limitMicrodollars: limit, reserveMicrodollars: 0,
    warningMicrodollars: null, runnerAllowanceMicrodollars: 10, actorId: "1", now,
  });
  const operation = async (key: string) => {
    const result = store.submitOperation({ poolId: "pool-a", requestKey: key, requestHash: key, expectedRevision: (await readRevision()), kind: "scale",
      affectsCapacity: false, targetJson: "{}", initiatorType: "github", initiatorId: "1", reason: "t", policyRevision: 0, deadline: now + 60_000 });
    if (result.status !== "accepted") throw new Error(result.status);
    return result.operationId;
  };
  const readRevision = async () => Number((await store.runBatch([{ sql: "SELECT revision FROM pools" }]))[0]![0]!.revision);
  return { store, lease, now, policy, operation };
}

test("a policy edit advances the scope's version, so evaluations and creates judged on the old one are refused", async () => {
  const f = await fixture();
  expect(await f.policy(0, 1_000)).toBe(1);
  const read = (await readBudgets(f.store, "*")).fleet;
  expect(await f.policy(1, 2_000)).toBe(2);
  await expect(recordBudgetEvaluations(f.store, f.lease, [{
    scope: read.scope, expectedVersion: read.version, hold: null, holdGeneration: 0, usage: null, latched: false,
  }], f.now)).rejects.toBeInstanceOf(GuardFailedError);
});

test("a create's reservation must fit the headroom left after outstanding reservations", async () => {
  const f = await fixture();
  await f.policy(0, 1_000);
  const { fleet } = await readBudgets(f.store, ["pool-a"]);
  const admission = (operationId: string) => commitOperationStep(f.store, f.lease, {
    operationId, expectedGeneration: 0, fromPhase: "inspect", phase: "inspect", nextAt: f.now, progress: {}, now: f.now,
    budget: { poolId: "pool-a", fleetVersion: fleet.version, poolVersion: 0, allowance: 10, coveredUntil: f.now + 60_000, fleetGross: 15, poolGross: null },
  });
  await admission(await f.operation("one"));
  expect((await readBudgets(f.store, ["pool-a"])).fleet.reservedMicrodollars).toBe(10);
  // Another operation's 10 doesn't fit the 5 left.
  await expect(admission(await f.operation("two"))).rejects.toMatchObject({ guard: "budget" });
});

test("a hold is cleared only at the generation, version and policy revision that were read", async () => {
  const f = await fixture();
  await f.policy(0, 1_000);
  const { fleet } = await readBudgets(f.store, "*");
  const hold = { mode: "block" as const, latchedAtMs: f.now, periodStartMs: 0, policyRevision: 1, reason: "exhausted" as const, spendMicrodollars: 1, coveredThroughMs: f.now };
  await recordBudgetEvaluations(f.store, f.lease, [{ scope: fleet.scope, expectedVersion: fleet.version, hold, holdGeneration: 4, usage: null, latched: true }], f.now);
  const held = (await readBudgets(f.store, "*")).fleet;
  const release = (change: object) => clearBudgetHold(f.store, {
    scope: held.scope, expectedVersion: held.version, expectedHoldGeneration: 4, expectedPolicyRevision: 1, actorId: "1", now: f.now, detail: {}, ...change,
  });
  expect(await release({ expectedHoldGeneration: 3 })).toBe(false);
  expect(await release({ expectedVersion: held.version - 1 })).toBe(false);
  expect(await release({ expectedPolicyRevision: 2 })).toBe(false);
  expect(await release({})).toBe(true);
  expect(await release({ expectedVersion: held.version + 1 })).toBe(false);
});

test("readBudgetEventsForScopes returns partitioned events for fleet and pool scopes in one query", async () => {
  const f = await fixture();
  await f.policy(0, 1_000);
  await setBudgetPolicy(f.store, {
    scope: { kind: "pool", id: "pool-a" }, expectedRevision: 0, mode: "warn", limitMicrodollars: 500,
    reserveMicrodollars: 0, warningMicrodollars: null, runnerAllowanceMicrodollars: 0, actorId: "1", now: f.now + 10,
  });
  await setBudgetPolicy(f.store, {
    scope: { kind: "pool", id: "pool-a" }, expectedRevision: 1, mode: "block", limitMicrodollars: 600,
    reserveMicrodollars: 0, warningMicrodollars: null, runnerAllowanceMicrodollars: 0, actorId: "1", now: f.now + 20,
  });
  const byScope = await readBudgetEventsForScopes(f.store, [{ kind: "fleet", id: "*" }, { kind: "pool", id: "pool-a" }], 1);
  expect(byScope.get("fleet:*")).toHaveLength(1);
  expect(byScope.get("pool:pool-a")).toHaveLength(1);
  expect(byScope.get("pool:pool-a")![0]!.at).toBe(f.now + 20);
  expect((await readBudgetEventsForScopes(f.store, [])).size).toBe(0);
});

test("readBudgets returns exact policies for empty, single, multi-pool, and wildcard selections", async () => {
  const f = await fixture();
  await createPool(f.store, {
    poolId: "pool-b", orgSlug: "o", clusterId: "c", queueId: "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5c", queueKey: "q2", region: "DE",
    registryId: "1", namePattern: "b-%02d", encryptedAgentToken: new Uint8Array([1]), desiredVersion: "1",
    image: { namespace: "j", name: "r", digest: `sha256:${"b".repeat(64)}` }, adminCeiling: 3, actorId: "1", now: f.now, namePrefix: "b-",
  });
  await f.policy(0, 1_000);
  await setBudgetPolicy(f.store, {
    scope: { kind: "pool", id: "pool-a" }, expectedRevision: 0, mode: "block", limitMicrodollars: 400,
    reserveMicrodollars: 50, warningMicrodollars: 300, runnerAllowanceMicrodollars: 0, actorId: "1", now: f.now + 1,
  });

  const fleetOnly = await readBudgets(f.store, []);
  expect(fleetOnly.fleet.policy).toMatchObject({ revision: 1, limitMicrodollars: 1_000 });
  expect(fleetOnly.pools.size).toBe(0);

  const single = await readBudgets(f.store, ["pool-a"]);
  expect(single.pools.size).toBe(1);
  expect(single.pools.get("pool-a")!.policy).toMatchObject({
    revision: 1, mode: "block", limitMicrodollars: 400, reserveMicrodollars: 50, warningMicrodollars: 300,
  });

  const multi = await readBudgets(f.store, ["pool-a", "pool-b"]);
  expect([...multi.pools.keys()].sort()).toEqual(["pool-a", "pool-b"]);
  expect(multi.pools.get("pool-b")!.policy.revision).toBe(0);

  const all = await readBudgets(f.store, "*");
  expect([...all.pools.keys()].sort()).toEqual(["pool-a", "pool-b"]);
});

test("recordBudgetEvaluations batches multi-scope writes atomically and rolls back on any version mismatch", async () => {
  const f = await fixture();
  await f.policy(0, 1_000);
  await setBudgetPolicy(f.store, {
    scope: { kind: "pool", id: "pool-a" }, expectedRevision: 0, mode: "block", limitMicrodollars: 500,
    reserveMicrodollars: 0, warningMicrodollars: null, runnerAllowanceMicrodollars: 0, actorId: "1", now: f.now,
  });
  const before = await readBudgets(f.store, ["pool-a"]);
  const hold = {
    mode: "block" as const, latchedAtMs: f.now, periodStartMs: 0, policyRevision: 1,
    reason: "exhausted" as const, spendMicrodollars: 500, coveredThroughMs: f.now,
  };
  await recordBudgetEvaluations(f.store, f.lease, [
    { scope: before.fleet.scope, expectedVersion: before.fleet.version, hold: null, holdGeneration: 0, usage: null, latched: false },
    { scope: before.pools.get("pool-a")!.scope, expectedVersion: before.pools.get("pool-a")!.version, hold, holdGeneration: 1, usage: null, latched: true },
  ], f.now + 5);

  const after = await readBudgets(f.store, ["pool-a"]);
  expect(after.fleet.version).toBe(before.fleet.version + 1);
  expect(after.pools.get("pool-a")!.version).toBe(before.pools.get("pool-a")!.version + 1);
  expect(after.pools.get("pool-a")!.hold).toEqual(hold);
  const events = await readBudgetEventsForScopes(f.store, [{ kind: "pool", id: "pool-a" }]);
  expect(events.get("pool:pool-a")![0]).toMatchObject({ kind: "hold-latched", actor: "system:control-loop" });

  // Stale version on the second scope must abort the entire multi-scope batch.
  await expect(recordBudgetEvaluations(f.store, f.lease, [
    { scope: after.fleet.scope, expectedVersion: after.fleet.version, hold: null, holdGeneration: 0, usage: null, latched: false },
    { scope: after.pools.get("pool-a")!.scope, expectedVersion: before.pools.get("pool-a")!.version, hold: null, holdGeneration: 1, usage: null, latched: false },
  ], f.now + 10)).rejects.toBeInstanceOf(GuardFailedError);

  const unchanged = await readBudgets(f.store, ["pool-a"]);
  expect(unchanged.fleet.version).toBe(after.fleet.version);
  expect(unchanged.pools.get("pool-a")!.version).toBe(after.pools.get("pool-a")!.version);
});

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteControlStore } from "../store/sqlite.ts";
import { createPool, setFleetCapacity } from "../store/operations.ts";
import { latestCostSnapshots } from "../store/usage.ts";
import { collectCostSnapshots, type UsageDependencies } from "./usage.ts";

const minute = 60_000;
const digest = `sha256:${"b".repeat(64)}`;
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "usage-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, "store.sqlite");
  let now = Date.parse("2026-11-30T10:00:30Z");
  const store = new SqliteControlStore(filename, () => now, {
    synchronous: "OFF",
    journalMode: "MEMORY",
  });
  const observe = new Database(filename);
  observe.run("PRAGMA synchronous = OFF");
  cleanup.push(
    () => observe.close(),
    () => store.close(),
  );
  const lease = store.claimLease("usage-test", 86_400_000)!;
  store.applyMigrations(lease);
  await createPool(store, {
    poolId: "pool-a",
    orgSlug: "org",
    clusterId: "c",
    queueId: "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b",
    queueKey: "ci",
    region: "DE",
    registryId: "1",
    namePattern: "ci-%02d",
    encryptedAgentToken: new Uint8Array([1]),
    desiredVersion: "0.2.0",
    image: { namespace: "jatmn", name: "runner", digest },
    adminCeiling: 3,
    actorId: "1",
    now,
    namePrefix: "ci-",
  });
  await setFleetCapacity(store, {
    applicationQuota: 10,
    fleetCeiling: 10,
    expectedRevision: 0,
    actorId: "1",
    now,
  });
  for (const [id, app] of [
    ["runner-1", "app-1"],
    ["runner-2", "app-2"],
  ] as const) {
    observe.run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key,
      created_at) VALUES ('${id}', 'pool-a', ${id.at(-1)}, 'ci-0${id.at(-1)}', '${app}', '${digest}', 'ready', 'k-${id}', 1)`);
  }
  const costs = new Map<string, number>([
    ["app-1", 1.5],
    ["app-2", 2],
  ]);
  const calls: string[] = [];
  const deps: UsageDependencies = {
    store,
    lease: () => lease,
    now: () => now,
    bunny: {
      getApp: async () => {
        throw new Error("unexpected app lookup");
      },
      getSummary: async (appId) => {
        calls.push(appId);
        const cost = costs.get(appId);
        if (cost === undefined) throw new Error("unavailable");
        return { monthlyCost: cost };
      },
    },
  };
  return {
    store,
    deps,
    costs,
    calls,
    advance(ms: number) {
      now += ms;
    },
    get now() {
      return now;
    },
  };
}

test("samples every runner app's monthlyCost every five minutes and reports each app's newest sample", async () => {
  const f = await fixture();
  expect(await collectCostSnapshots(f.deps)).toEqual({
    apps: 2,
    failed: 0,
    failedPools: [],
  });
  // Within five minutes nothing is read.
  f.advance(4 * minute);
  expect(await collectCostSnapshots(f.deps)).toBeNull();
  expect(f.calls).toHaveLength(2);

  // A failed read skips that app; its last good sample still stands.
  f.costs.set("app-1", 3);
  f.costs.delete("app-2");
  f.advance(minute);
  const logs: unknown[] = [];
  f.deps.log = (event, detail) => logs.push([event, detail]);
  expect(await collectCostSnapshots(f.deps)).toEqual({
    apps: 1,
    failed: 1,
    failedPools: ["pool-a"],
  });
  expect(logs).toEqual([
    [
      "cost-snapshot-app-error",
      { pool: "pool-a", app: "app-2", error: "unexpected" },
    ],
  ]);
  const latest = await latestCostSnapshots(f.store, {
    poolIds: "*",
    from: 0,
    to: f.now + 1,
  });
  expect(latest.map(({ appId, monthlyCost }) => [appId, monthlyCost])).toEqual([
    ["app-1", 3],
    ["app-2", 2],
  ]);
  expect(
    await latestCostSnapshots(f.store, {
      poolIds: ["pool-b"],
      from: 0,
      to: f.now + 1,
    }),
  ).toEqual([]);
});

test("records nothing without the lease", async () => {
  const f = await fixture();
  expect(
    await collectCostSnapshots({ ...f.deps, lease: () => null }),
  ).toBeNull();
  expect(f.calls).toEqual([]);
});

test("a round where every read failed still waits five minutes before the next", async () => {
  const f = await fixture();
  f.costs.clear();
  expect(await collectCostSnapshots(f.deps)).toEqual({
    apps: 0,
    failed: 2,
    failedPools: ["pool-a"],
  });
  f.advance(minute);
  expect(await collectCostSnapshots(f.deps)).toBeNull();
  expect(f.calls).toHaveLength(2);
});

test("latestCostSnapshots picks each app's newest sample within the requested window and pool filter", async () => {
  const f = await fixture();
  const t0 = f.now;
  await collectCostSnapshots(f.deps);
  f.costs.set("app-1", 4.25);
  f.costs.set("app-2", 5.5);
  f.advance(5 * minute);
  const t1 = f.now;
  await collectCostSnapshots(f.deps);
  f.costs.set("app-1", 9.99);
  f.advance(5 * minute);
  await collectCostSnapshots(f.deps);

  const windowSnapshots = await latestCostSnapshots(f.store, {
    poolIds: ["pool-a"],
    from: t0,
    to: t1 + 1,
  });
  expect(windowSnapshots).toEqual([
    { appId: "app-1", poolId: "pool-a", observedAt: t1, monthlyCost: 4.25 },
    { appId: "app-2", poolId: "pool-a", observedAt: t1, monthlyCost: 5.5 },
  ]);
});

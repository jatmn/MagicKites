import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteControlStore } from "./sqlite.ts";
import { commitOperationStep, createPool } from "./operations.ts";
import { readActivity, readAlertFacts, readDatabaseBytes } from "./activity.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

async function fixture(poolCount = 2) {
  const directory = mkdtempSync(join(tmpdir(), "activity-store-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  let now = 1_800_000_000_000;
  const filename = join(directory, "store.sqlite");
  const store = new SqliteControlStore(filename, () => now, { synchronous: "OFF", journalMode: "MEMORY" });
  cleanup.push(() => store.close());
  const lease = store.claimLease("activity-test", 86_400_000)!;
  store.applyMigrations(lease);
  for (let n = 0; n < poolCount; n++) {
    await createPool(store, {
      poolId: `pool-${n}`, orgSlug: "o", clusterId: "c", queueId: "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b", queueKey: `q${n}`, region: "DE",
      registryId: "1", namePattern: `p${n}-%02d`, encryptedAgentToken: new Uint8Array([1]), desiredVersion: "1",
      image: { namespace: "j", name: "r", digest: `sha256:${"b".repeat(64)}` }, adminCeiling: 3, actorId: "1", now, namePrefix: `p${n}-`,
    });
  }
  let keys = 0;
  /** An operation that takes one step and finishes, as the engine records it. */
  const finishedOperation = async (poolId: string) => {
    const revision = Number((await store.runBatch([{ sql: "SELECT revision FROM pools WHERE pool_id = $id", args: { $id: poolId } }]))[0]![0]!.revision);
    const key = `k-${++keys}`;
    const result = store.submitOperation({ poolId, requestKey: key, requestHash: key, expectedRevision: revision, kind: "pause-agent",
      affectsCapacity: false, targetJson: "{}", initiatorType: "github", initiatorId: "1", reason: "t", policyRevision: 0, deadline: now + 60_000 });
    if (result.status !== "accepted") throw new Error(result.status);
    now += 1_000;
    await commitOperationStep(store, lease, {
      operationId: result.operationId, expectedGeneration: 0, fromPhase: "inspect", phase: "done", nextAt: now, progress: {}, now,
      finished: true, uncertain: true, outcome: "pause-agent-sent",
    });
    return result.operationId;
  };
  return { store, lease, filename, finishedOperation, advance(ms: number) { now += ms; }, get now() { return now; } };
}

test("an operation confirmed by a later readback is ordered by that readback, not by when it finished", async () => {
  const f = await fixture();
  const confirmed = await f.finishedOperation("pool-0");
  for (let n = 0; n < 120; n++) await f.finishedOperation("pool-0");
  // The readback confirms the effect: the finish time stays, the uncertainty clears, and a newer step is recorded.
  f.advance(1_000);
  await commitOperationStep(f.store, f.lease, {
    operationId: confirmed, expectedGeneration: 1, fromPhase: "done", phase: "done", nextAt: f.now, progress: {}, now: f.now,
    finished: true, finishedAt: 1_800_000_001_000, uncertain: false, outcome: "retired",
  });
  for (const scope of ["*", ["pool-0"]] as const) {
    expect((await readActivity(f.store, scope))[0]).toMatchObject({ kind: "operation", operation: { id: confirmed, lastOutcome: "retired" } });
  }
});

test("a grant of more pools than one compound statement takes still reads the feed", async () => {
  const f = await fixture(501);
  const last = await f.finishedOperation("pool-500");
  const pools = Array.from({ length: 501 }, (_, n) => `pool-${n}`);
  expect((await readActivity(f.store, pools))[0]).toMatchObject({ kind: "operation", poolId: "pool-500", operation: { id: last } });
});

test("a step written by an older manager, without the activity time, still moves its operation in the feed", async () => {
  const f = await fixture();
  const old = await f.finishedOperation("pool-0");
  for (let n = 0; n < 120; n++) await f.finishedOperation("pool-0");
  // A manager from before migration 8 records a readback the way it always did.
  f.advance(1_000);
  await f.store.runBatch([{
    sql: `INSERT INTO operation_events (operation_id, sequence, occurred_at, initiator_type, initiator_id, from_phase, to_phase, outcome_code)
      VALUES ($id, 2, $now, 'system', 'operation-engine', 'done', 'done', 'retired')`,
    args: { $id: old, $now: f.now },
  }]);
  expect((await readActivity(f.store, ["pool-0"]))[0]).toMatchObject({ operation: { id: old } });
});

test("a scoped feed is driven by the grant even once the planner has statistics", async () => {
  const f = await fixture();
  for (let n = 0; n < 300; n++) await f.finishedOperation(n % 30 === 0 ? "pool-0" : "pool-1");
  const observe = new Database(f.filename);
  cleanup.push(() => observe.close());
  observe.run("ANALYZE");
  // Capture the feed's operations statement and ask SQLite how it would run it, for a scoped caller and one
  // with every pool.
  for (const scope of [["pool-0"], "*"] as const) {
    const statements: Array<{ sql: string; args?: Record<string, unknown> }> = [];
    await readActivity({
      runBatch: (batch) => { statements.push(...(batch as typeof statements)); return f.store.runBatch(batch); },
    }, scope);
    const feed = statements.find(({ sql }) => sql.includes("WITH candidates"))!;
    const plan = (observe.query(`EXPLAIN QUERY PLAN ${feed.sql}`).all(feed.args as never) as Array<{ detail: string }>).map(({ detail }) => detail);
    if (scope !== "*") expect(plan).toContain("SCAN granted VIRTUAL TABLE INDEX 1:");
    // Every read of operations is an index search, apart from the small partial index of capacity operations.
    expect(plan.filter((detail) => /^SCAN (o|recent|nth|operations)\b/.test(detail) && !detail.includes("operations_pool_capacity"))).toEqual([]);
  }
});

test("readAlertFacts skips the database size pragma round-trip when a cached byte count is supplied", async () => {
  const f = await fixture();
  const actualBytes = await readDatabaseBytes(f.store);
  expect(typeof actualBytes).toBe("number");
  expect(actualBytes!).toBeGreaterThan(0);

  const sqls: string[] = [];
  const facts = await readAlertFacts({
    runBatch: (batch) => {
      sqls.push(...batch.map(({ sql }) => sql));
      return f.store.runBatch(batch);
    },
  }, ["pool-0"], f.now, { databaseBytes: actualBytes });
  expect(facts.databaseBytes).toBe(actualBytes);
  expect(sqls.some((sql) => sql.includes("pragma_page_count"))).toBe(false);
  expect(sqls.some((sql) => sql.includes("json_valid"))).toBe(false);
});

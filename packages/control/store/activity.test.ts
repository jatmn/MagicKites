import { createApiUsage, readApiUsage } from "./api-usage.ts";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteControlStore } from "./sqlite.ts";
import { commitOperationStep, createPool } from "./operations.ts";
import {
  acknowledgeAlertStates,
  dismissAlertStates,
  readActivity,
  readAlertFacts,
  readAlertStatesByKeys,
  readDatabaseBytes,
  reconcileAlertStates,
} from "./activity.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

async function fixture(poolCount = 2) {
  const directory = mkdtempSync(join(tmpdir(), "activity-store-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  let now = 1_800_000_000_000;
  const filename = join(directory, "store.sqlite");
  const store = new SqliteControlStore(filename, () => now, {
    synchronous: "OFF",
    journalMode: "MEMORY",
  });
  cleanup.push(() => store.close());
  const lease = store.claimLease("activity-test", 86_400_000)!;
  store.applyMigrations(lease);
  for (let n = 0; n < poolCount; n++) {
    await createPool(store, {
      poolId: `pool-${n}`,
      orgSlug: "o",
      clusterId: "c",
      queueId: "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b",
      queueKey: `q${n}`,
      region: "DE",
      registryId: "1",
      namePattern: `p${n}-%02d`,
      encryptedAgentToken: new Uint8Array([1]),
      desiredVersion: "1",
      image: { namespace: "j", name: "r", digest: `sha256:${"b".repeat(64)}` },
      adminCeiling: 3,
      actorId: "1",
      now,
      namePrefix: `p${n}-`,
    });
  }
  let keys = 0;
  /** An operation that takes one step and finishes, as the engine records it. */
  const finishedOperation = async (poolId: string) => {
    const revision = Number(
      (
        await store.runBatch([
          {
            sql: "SELECT revision FROM pools WHERE pool_id = $id",
            args: { $id: poolId },
          },
        ])
      )[0]![0]!.revision,
    );
    const key = `k-${++keys}`;
    const result = store.submitOperation({
      poolId,
      requestKey: key,
      requestHash: key,
      expectedRevision: revision,
      kind: "pause-agent",
      affectsCapacity: false,
      targetJson: "{}",
      initiatorType: "github",
      initiatorId: "1",
      reason: "t",
      policyRevision: 0,
      deadline: now + 60_000,
    });
    if (result.status !== "accepted") throw new Error(result.status);
    now += 1_000;
    await commitOperationStep(store, lease, {
      operationId: result.operationId,
      expectedGeneration: 0,
      fromPhase: "inspect",
      phase: "done",
      nextAt: now,
      progress: {},
      now,
      finished: true,
      uncertain: true,
      outcome: "pause-agent-sent",
    });
    return result.operationId;
  };
  return {
    store,
    lease,
    filename,
    finishedOperation,
    advance(ms: number) {
      now += ms;
    },
    get now() {
      return now;
    },
  };
}

test("an operation confirmed by a later readback is ordered by that readback, not by when it finished", async () => {
  const f = await fixture();
  const confirmed = await f.finishedOperation("pool-0");
  for (let n = 0; n < 120; n++) await f.finishedOperation("pool-0");
  // The readback confirms the effect: the finish time stays, the uncertainty clears, and a newer step is recorded.
  f.advance(1_000);
  await commitOperationStep(f.store, f.lease, {
    operationId: confirmed,
    expectedGeneration: 1,
    fromPhase: "done",
    phase: "done",
    nextAt: f.now,
    progress: {},
    now: f.now,
    finished: true,
    finishedAt: 1_800_000_001_000,
    uncertain: false,
    outcome: "retired",
  });
  for (const scope of ["*", ["pool-0"]] as const) {
    expect((await readActivity(f.store, scope))[0]).toMatchObject({
      kind: "operation",
      operation: { id: confirmed, lastOutcome: "retired" },
    });
  }
});

test("a grant of more pools than one compound statement takes still reads the feed", async () => {
  const f = await fixture(501);
  const last = await f.finishedOperation("pool-500");
  const pools = Array.from({ length: 501 }, (_, n) => `pool-${n}`);
  expect((await readActivity(f.store, pools))[0]).toMatchObject({
    kind: "operation",
    poolId: "pool-500",
    operation: { id: last },
  });
});

test("a step written by an older manager, without the activity time, still moves its operation in the feed", async () => {
  const f = await fixture();
  const old = await f.finishedOperation("pool-0");
  for (let n = 0; n < 120; n++) await f.finishedOperation("pool-0");
  // A manager from before migration 8 records a readback the way it always did.
  f.advance(1_000);
  await f.store.runBatch([
    {
      sql: `INSERT INTO operation_events (operation_id, sequence, occurred_at, initiator_type, initiator_id, from_phase, to_phase, outcome_code)
      VALUES ($id, 2, $now, 'system', 'operation-engine', 'done', 'done', 'retired')`,
      args: { $id: old, $now: f.now },
    },
  ]);
  expect((await readActivity(f.store, ["pool-0"]))[0]).toMatchObject({
    operation: { id: old },
  });
});

test("a scoped feed is driven by the grant even once the planner has statistics", async () => {
  const f = await fixture();
  for (let n = 0; n < 300; n++)
    await f.finishedOperation(n % 30 === 0 ? "pool-0" : "pool-1");
  const observe = new Database(f.filename);
  cleanup.push(() => observe.close());
  observe.run("ANALYZE");
  // Capture the feed's operations statement and ask SQLite how it would run it, for a scoped caller and one
  // with every pool.
  for (const scope of [["pool-0"], "*"] as const) {
    const statements: Array<{ sql: string; args?: Record<string, unknown> }> =
      [];
    await readActivity(
      {
        runBatch: (batch) => {
          statements.push(...(batch as typeof statements));
          return f.store.runBatch(batch);
        },
      },
      scope,
    );
    const feed = statements.find(({ sql }) => sql.includes("WITH candidates"))!;
    const plan = (
      observe
        .query(`EXPLAIN QUERY PLAN ${feed.sql}`)
        .all(feed.args as never) as Array<{ detail: string }>
    ).map(({ detail }) => detail);
    if (scope !== "*")
      expect(plan).toContain("SCAN granted VIRTUAL TABLE INDEX 1:");
    // Every read of operations is an index search, apart from the small partial index of capacity operations.
    expect(
      plan.filter(
        (detail) =>
          /^SCAN (o|recent|nth|operations)\b/.test(detail) &&
          !detail.includes("operations_pool_capacity"),
      ),
    ).toEqual([]);
  }
});

test("readAlertFacts skips the database size pragma round-trip when a cached byte count is supplied", async () => {
  const f = await fixture();
  const actualBytes = await readDatabaseBytes(f.store);
  expect(typeof actualBytes).toBe("number");
  expect(actualBytes!).toBeGreaterThan(0);

  const sqls: string[] = [];
  const facts = await readAlertFacts(
    {
      runBatch: (batch) => {
        sqls.push(...batch.map(({ sql }) => sql));
        return f.store.runBatch(batch);
      },
    },
    ["pool-0"],
    f.now,
    { databaseBytes: actualBytes },
  );
  expect(facts.databaseBytes).toBe(actualBytes);
  expect(sqls.some((sql) => sql.includes("pragma_page_count"))).toBe(false);
  expect(sqls.some((sql) => sql.includes("json_valid"))).toBe(false);
});

test("reconcileAlertStates deduplicates, avoids polling count inflation, auto-resolves, and reopens on recurrence", async () => {
  const f = await fixture();
  const baseAlert = {
    key: "container-restarts:pool-0:pod-1",
    kind: "container-restarts",
    severity: "warning" as const,
    message: "p0-01's container has restarted 3 times.",
    poolId: "pool-0",
    poolName: "Linux",
    runnerId: "runner-1",
    runnerName: "p0-01",
    podId: "pod-1",
    link: "#/pools/pool-0",
    eventFingerprint: "restarts:3:up",
  };

  // 1. First observation opens alert with count = 1.
  const first = await reconcileAlertStates(
    f.store,
    ["pool-0"],
    [baseAlert],
    f.now,
  );
  expect(first.active).toEqual([
    expect.objectContaining({
      key: baseAlert.key,
      status: "open",
      count: 1,
      firstSeenAt: f.now,
      lastSeenAt: f.now,
      acknowledgedBy: null,
      acknowledgedAt: null,
      resolvedAt: null,
    }),
  ]);
  expect(first.resolved).toEqual([]);

  // 2. Identical polling tick does not inflate count, change lastSeenAt, or write to SQLite.
  const firstTime = f.now;
  f.advance(10_000);
  let writesOnIdenticalPoll = 0;
  const spyStore = {
    runBatch: (batch: Parameters<typeof f.store.runBatch>[0]) => {
      if (batch.some(({ sql }) => /\b(?:INSERT|UPDATE|DELETE)\b/i.test(sql)))
        writesOnIdenticalPoll++;
      return f.store.runBatch(batch);
    },
  };
  const poll = await reconcileAlertStates(
    spyStore,
    ["pool-0"],
    [baseAlert],
    f.now,
  );
  expect(writesOnIdenticalPoll).toBe(0);
  expect(poll.active[0]).toMatchObject({
    count: 1,
    firstSeenAt: firstTime,
    lastSeenAt: firstTime,
  });

  // 3. A genuinely new event (4th restart) bumps count and updates lastSeenAt while keeping firstSeenAt.
  f.advance(30_000);
  const fourthRestart = {
    ...baseAlert,
    message: "p0-01's container has restarted 4 times.",
    eventFingerprint: "restarts:4:up",
  };
  const recurred = await reconcileAlertStates(
    f.store,
    ["pool-0"],
    [fourthRestart],
    f.now,
  );
  expect(recurred.active[0]).toMatchObject({
    status: "open",
    count: 2,
    firstSeenAt: firstTime,
    lastSeenAt: f.now,
  });

  // 4. Acknowledge persists actor/time; degraded unobserved pool does not falsely auto-resolve.
  f.advance(5_000);
  const ackAt = f.now;
  await acknowledgeAlertStates(f.store, [baseAlert.key], "alice", ackAt);
  const duringOutage = await reconcileAlertStates(
    f.store,
    ["pool-0"],
    [],
    f.now,
    {
      unobservedPoolIds: new Set(["pool-0"]),
    },
  );
  expect(duringOutage.active).toEqual([
    expect.objectContaining({
      key: baseAlert.key,
      status: "acknowledged",
      acknowledgedBy: "alice",
      acknowledgedAt: ackAt,
    }),
  ]);
  expect(duringOutage.resolved).toEqual([]);

  // 5. Once observable and cleared, the alert auto-resolves with resolvedAt.
  f.advance(15_000);
  const resolvedAt = f.now;
  const cleared = await reconcileAlertStates(
    f.store,
    ["pool-0"],
    [],
    resolvedAt,
  );
  expect(cleared.active).toEqual([]);
  expect(cleared.resolved).toEqual([
    expect.objectContaining({
      key: baseAlert.key,
      status: "resolved",
      resolvedAt,
      count: 2,
      acknowledgedBy: "alice",
      acknowledgedAt: ackAt,
    }),
  ]);

  // 6. Recurring after resolution reopens to open, clears resolved/acknowledged fields, and bumps count.
  f.advance(60_000);
  const reopened = await reconcileAlertStates(
    f.store,
    ["pool-0"],
    [fourthRestart],
    f.now,
  );
  expect(reopened.active).toEqual([
    expect.objectContaining({
      key: baseAlert.key,
      status: "open",
      count: 3,
      firstSeenAt: firstTime,
      lastSeenAt: f.now,
      acknowledgedBy: null,
      acknowledgedAt: null,
      resolvedAt: null,
    }),
  ]);
  expect(reopened.resolved).toEqual([]);

  // 7. Dismissing hides while unchanged, stays hidden on clear, and reopens if it recurs later.
  f.advance(5_000);
  await dismissAlertStates(f.store, [baseAlert.key], "alice", f.now);
  expect(
    (await readAlertStatesByKeys(f.store, [baseAlert.key]))[0],
  ).toMatchObject({
    status: "dismissed",
    dismissedBy: "alice",
  });
  f.advance(10_000);
  const stillHidden = await reconcileAlertStates(
    f.store,
    ["pool-0"],
    [fourthRestart],
    f.now,
  );
  expect(stillHidden.active).toEqual([]);
  expect(stillHidden.resolved).toEqual([]);

  // Condition clears while dismissed -> still hidden, marked cleared internally.
  f.advance(10_000);
  const clearedWhileDismissed = await reconcileAlertStates(
    f.store,
    ["pool-0"],
    [],
    f.now,
  );
  expect(clearedWhileDismissed.active).toEqual([]);
  expect(clearedWhileDismissed.resolved).toEqual([]);

  // Condition recurs after clearing -> reopens to open!
  f.advance(10_000);
  const reopenedFromDismiss = await reconcileAlertStates(
    f.store,
    ["pool-0"],
    [fourthRestart],
    f.now,
  );
  expect(reopenedFromDismiss.active).toEqual([
    expect.objectContaining({
      key: baseAlert.key,
      status: "open",
      count: 4,
      firstSeenAt: firstTime,
      lastSeenAt: f.now,
    }),
  ]);
});

test("reconcileAlertStates isolates pool-scoped callers from other pools and fleet-only alerts", async () => {
  const f = await fixture();
  await reconcileAlertStates(
    f.store,
    "*",
    [
      {
        key: "budget-hold:fleet",
        kind: "budget-hold",
        severity: "critical",
        message: "Fleet budget exhausted.",
        link: "#/usage/budgets",
        eventFingerprint: "hold:1",
      },
      {
        key: "provider-stale:pool-1",
        kind: "provider-stale",
        severity: "warning",
        message: "Pool 1 stale.",
        poolId: "pool-1",
        poolName: "Pool 1",
        link: "#/pools/pool-1",
        eventFingerprint: "unobserved",
      },
    ],
    f.now,
  );

  // A pool-0 caller sees neither pool-1 nor fleet budget alerts and does not auto-resolve them.
  f.advance(10_000);
  const pool0View = await reconcileAlertStates(f.store, ["pool-0"], [], f.now);
  expect(pool0View.active).toEqual([]);
  expect(pool0View.resolved).toEqual([]);

  // Wildcard caller still sees both intact and open.
  const rows = await readAlertStatesByKeys(f.store, [
    "budget-hold:fleet",
    "provider-stale:pool-1",
  ]);
  expect(rows.map(({ key, status }) => [key, status])).toEqual([
    ["budget-hold:fleet", "open"],
    ["provider-stale:pool-1", "open"],
  ]);
});

test("API usage replays ambiguous commits once, combines managers and minutes, and prunes old data", async () => {
  const f = await fixture(0);
  const read = (range: "1h" | "24h" | "30d") =>
    readApiUsage(f.store, f.now, range, { sql: "SELECT 1" });
  let lost = true;
  const one = createApiUsage(
    {
      async runBatch(batch) {
        const rows = await f.store.runBatch(batch);
        if (lost) {
          lost = false;
          throw new Error("lost acknowledgement");
        }
        return rows;
      },
    },
    () => f.now,
  );
  const two = createApiUsage(f.store, () => f.now);
  const record = one.client("Buildkite")("jobs");
  record(
    "rate-limited",
    new Headers({ "RateLimit-Remaining": "0", "RateLimit-Limit": "100" }),
  );
  await expect(one.flush()).rejects.toThrow("lost acknowledgement");
  record("success");
  f.advance(1_000);
  two.client("Buildkite")("jobs")(
    "error",
    new Headers({ "RateLimit-Limit": "100", "RateLimit-Remaining": "98" }),
  );
  await two.flush();
  await one.flush();
  expect((await read("1h")).buckets).toMatchObject([
    { requests: 3, limited: 1, errors: 1 },
  ]);
  expect((await read("1h")).quotas).toMatchObject([
    { limit: 100, remaining: 98 },
  ]);
  f.advance(60_000);
  record("success");
  await one.flush();
  expect((await read("1h")).buckets).toHaveLength(2);
  expect((await read("24h")).buckets).toMatchObject([
    { requests: 4, limited: 1, errors: 1 },
  ]);
  // A lost acknowledgement during compaction must not duplicate the hour.
  f.advance(25 * 3_600_000);
  lost = true;
  record("success");
  await expect(one.flush()).rejects.toThrow("lost acknowledgement");
  await one.flush();
  expect((await read("24h")).buckets).toMatchObject([{ requests: 1 }]);
  expect((await read("30d")).buckets).toMatchObject([
    { requests: 4, limited: 1, errors: 1 },
    { requests: 1, limited: 0, errors: 0 },
  ]);
  expect(
    (
      await f.store.runBatch([
        { sql: "SELECT count(*) AS n FROM api_usage_minutes" },
      ])
    )[0],
  ).toEqual([{ n: 1 }]);
  expect(
    (
      await f.store.runBatch([
        { sql: "SELECT requests, limited, errors FROM api_usage_hours" },
      ])
    )[0],
  ).toEqual([{ requests: 4, limited: 1, errors: 1 }]);
  f.advance(31 * 86_400_000);
  record("success");
  await one.flush();
  expect((await read("30d")).buckets).toMatchObject([{ requests: 1 }]);
  expect(
    (
      await f.store.runBatch([
        { sql: "SELECT count(*) AS n FROM api_usage_hours" },
      ])
    )[0],
  ).toEqual([{ n: 0 }]);
  expect(
    (
      await f.store.runBatch([
        { sql: "SELECT count(*) AS n FROM api_usage_minutes" },
      ])
    )[0],
  ).toEqual([{ n: 1 }]);
});

test("API usage compacts a full month once across the minute and hour boundary", async () => {
  const f = await fixture(0);
  const minute = 60_000;
  f.advance(59 * minute);
  // One observation per minute, including the minute just outside the window.
  await f.store.runBatch([
    {
      sql: `WITH RECURSIVE points(at) AS (
            SELECT $now - 43200 * 60000 UNION ALL SELECT at + 60000 FROM points WHERE at < $now - 60000
          ) INSERT INTO api_usage_minutes
          SELECT at, 'Bunny', 'REST', 'logs', 'prior', 1, 0, 0, NULL FROM points`,
      args: { $now: f.now },
    },
  ]);
  const usage = createApiUsage(f.store, () => f.now);
  usage.client("Bunny")("logs")("error");
  await usage.flush();
  const read = (range: "1h" | "24h" | "30d") =>
    readApiUsage(f.store, f.now, range, { sql: "SELECT 1" });
  const month = await read("30d");
  expect(month.buckets.map((row) => row.requests)).toEqual(
    Array(30).fill(1440),
  );
  expect(month.buckets.at(-1)?.errors).toBe(1);
  expect((await read("24h")).buckets.map((row) => row.requests)).toEqual(
    Array(24).fill(60),
  );
  expect((await read("1h")).buckets.map((row) => row.requests)).toEqual(
    Array(60).fill(1),
  );
  const [counts] = await f.store.runBatch([
    {
      sql: "SELECT (SELECT count(*) FROM api_usage_minutes) AS minutes, (SELECT count(*) FROM api_usage_hours) AS hours",
    },
  ]);
  expect(counts).toEqual([{ minutes: 1500, hours: 695 }]);
});

test("API usage keeps each error cause's latest time across managers and drops it after 30 days", async () => {
  const f = await fixture(0);
  const read = (range: "1h" | "24h" | "30d") =>
    readApiUsage(f.store, f.now, range, { sql: "SELECT 1" });
  const one = createApiUsage(f.store, () => f.now);
  const two = createApiUsage(f.store, () => f.now);
  const jobs = one.client("Buildkite")("jobs", "GraphQL");
  jobs("error", undefined, "HTTP 403");
  jobs("success");
  one.client("Bunny")("fleet")("error", undefined, "No response");
  await one.flush();
  f.advance(60_000);
  two.client("Buildkite")("jobs", "GraphQL")("error", undefined, "HTTP 403");
  await two.flush();
  // An older replay from the first manager must not move the time back.
  await one.flush();
  expect((await read("1h")).errorCauses).toEqual([
    {
      provider: "Buildkite",
      api: "GraphQL",
      purpose: "jobs",
      cause: "HTTP 403",
      lastAt: f.now,
    },
    {
      provider: "Bunny",
      api: "REST",
      purpose: "fleet",
      cause: "No response",
      lastAt: f.now - 60_000,
    },
  ]);
  f.advance(2 * 3_600_000);
  expect((await read("1h")).errorCauses).toEqual([]);
  expect((await read("24h")).errorCauses).toHaveLength(2);
  f.advance(31 * 86_400_000);
  one.client("Bunny")("fleet")("success");
  await one.flush();
  const [rows] = await f.store.runBatch([
    { sql: "SELECT count(*) AS n FROM api_error_causes" },
  ]);
  expect(rows).toEqual([{ n: 0 }]);
});

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  insertOperationArgs,
  migrations,
  insertOperationSql,
  submissionStateArgs,
  submissionStateSql,
} from "./contracts";
import {
  ControlStoreBusyError,
  SqliteControlStore,
  type OperationSubmission,
  type OperationSubmissionResult,
} from "./sqlite";

interface Fixture {
  first: SqliteControlStore;
  second: SqliteControlStore;
  observe: Database;
  setTime(time: number): void;
}

async function withStore(run: (fixture: Fixture) => void | Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "control-store-"));
  const filename = join(directory, "store.sqlite");
  const opened: Array<SqliteControlStore | Database> = [];
  let now = 1_000;
  const clock = () => now;
  try {
    const first = new SqliteControlStore(filename, clock);
    opened.push(first);
    const second = new SqliteControlStore(filename, clock);
    opened.push(second);
    const observe = new Database(filename);
    opened.push(observe);
    observe.run("PRAGMA foreign_keys = ON");
    await run({
      first,
      second,
      observe,
      setTime(time) {
        now = time;
      },
    });
  } finally {
    for (const database of opened.reverse()) database.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function migrationHistory(database: Database) {
  return database.query("SELECT version, applied_at FROM schema_migrations ORDER BY version").all();
}

function tableExists(database: Database, name: string): boolean {
  return database.query<unknown, [string]>(`
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?
  `).get(name) !== null;
}

test("independent managers renew and take over a lease without accepting stale fences", () => {
  return withStore(({ first, second, setTime }) => {
    const lease = first.claimLease("manager-a", 100)!;
    expect(lease).toEqual({ holderId: "manager-a", fence: 1, leaseUntil: 1_100 });
    expect(second.claimLease("manager-b", 100)).toBeNull();
    expect(second.claimLease("manager-a", 100)).toBeNull();

    setTime(1_050);
    expect(first.renewLease(lease, 80)).toEqual({ ...lease, leaseUntil: 1_130 });
    expect(first.renewLease(lease, 10)).toEqual({ ...lease, leaseUntil: 1_130 });

    setTime(1_130);
    expect(first.releaseLease(lease)).toBe(false);
    const takeover = second.claimLease("manager-b", 100)!;
    expect(takeover).toEqual({ holderId: "manager-b", fence: 2, leaseUntil: 1_230 });
    expect(first.renewLease(lease, 100)).toBeNull();
    expect(first.releaseLease(lease)).toBe(false);
    expect(second.renewLease(takeover, 100)).toEqual(takeover);

    expect(second.releaseLease(takeover)).toBe(true);
    const next = second.claimLease("manager-b", 100)!;
    expect(next.fence).toBe(3);
    expect(second.releaseLease(takeover)).toBe(false);
    expect(second.renewLease(next, 100)).toEqual(next);
  });
});

test("reports contention as transient and can claim after the writer leaves", () => {
  return withStore(({ first, second, observe }) => {
    observe.run("BEGIN IMMEDIATE");
    try {
      expect(() => first.claimLease("manager-a", 100)).toThrow(ControlStoreBusyError);
    } finally {
      observe.run("ROLLBACK");
    }

    expect(second.claimLease("manager-b", 100)).toEqual({
      holderId: "manager-b", fence: 1, leaseUntil: 1_100,
    });
  });
});

test("only the current fence applies the schema and records each migration once", () => {
  return withStore(({ first, second, observe, setTime }) => {
    const expired = first.claimLease("manager-a", 100)!;
    setTime(1_100);
    const current = second.claimLease("manager-b", 100)!;
    expect(first.applyMigrations(expired)).toBe(false);
    expect(tableExists(observe, "pools")).toBe(false);
    expect(migrationHistory(observe)).toEqual([]);

    expect(second.applyMigrations(current)).toBe(true);
    expect(tableExists(observe, "pools")).toBe(true);
    expect(tableExists(observe, "web_sessions")).toBe(true);
    setTime(1_150);
    expect(second.applyMigrations(current)).toBe(true);
    expect(migrationHistory(observe)).toEqual([{ version: 1, applied_at: 1_100 }, { version: 2, applied_at: 1_100 }]);
  });
});

test("rolls back partial DDL and migration history when schema application fails", () => {
  return withStore(({ first, observe }) => {
    const lease = first.claimLease("manager", 100)!;
    observe.run("CREATE TABLE runners (old INTEGER)");
    expect(() => first.applyMigrations(lease)).toThrow("table runners already exists");
    expect(tableExists(observe, "pools")).toBe(false);
    expect(migrationHistory(observe)).toEqual([]);

    observe.run("DROP TABLE runners");
    expect(first.applyMigrations(lease)).toBe(true);
    expect(migrationHistory(observe)).toEqual([{ version: 1, applied_at: 1_000 }, { version: 2, applied_at: 1_000 }]);
  });
});

function seedPools(database: Database): void {
  const insert = database.query<unknown, [string]>(`
    INSERT INTO pools (
      pool_id, org_slug, cluster_id, queue_id, queue_key, region, registry_id,
      name_pattern, encrypted_agent_token, desired_version
    ) VALUES (?, 'org', 'cluster', 'queue-id', 'queue-key', 'DE', 'registry', 'ci-%d', x'CAFE', '0.1.0')
  `);
  insert.run("pool-a");
  insert.run("pool-b");
}

function addRunner(database: Database, id: string, pool: string, slot: number, appId: string | null): void {
  database.query<unknown, [string, string, number, string, string | null]>(`
    INSERT INTO runners (
      runner_id, pool_id, slot, planned_name, app_id, release_digest,
      state, create_request_key, created_at
    ) VALUES (?, ?, ?, ?, ?, 'fixture-digest', 'creating', 'fixture-request', 1000)
  `).run(id, pool, slot, id, appId);
}

test("preserves app identity and reuses a slot only after deletion", () => {
  return withStore(({ first, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    seedPools(observe);
    addRunner(observe, "one", "pool-a", 1, "app-a");
    expect(() => addRunner(observe, "two", "pool-a", 1, null)).toThrow(
      "UNIQUE constraint failed: runners.pool_id, runners.slot",
    );
    observe.run("UPDATE runners SET state = 'deleted', deleted_at = 1100 WHERE runner_id = 'one'");
    addRunner(observe, "two", "pool-a", 1, null);
    expect(() => addRunner(observe, "other", "pool-b", 1, "app-a")).toThrow(
      "UNIQUE constraint failed: runners.app_id",
    );
  });
});

test("serializes unfinished operations per pool and runner, including uncertain terminal effects", () => {
  return withStore(({ first, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    seedPools(observe);
    addRunner(observe, "one", "pool-a", 1, "app-a");
    addRunner(observe, "two", "pool-a", 2, "app-b");
    const insert = observe.query<unknown, [string, string, string, string, number]>(`
      INSERT INTO operations (
        id, pool_id, runner_id, request_key, request_hash, expected_revision, kind,
        affects_capacity, target_json, initiator_type, initiator_id, reason,
        policy_revision, phase, next_at, deadline
      ) VALUES (?, ?, ?, ?, 'hash', 0, 'replace', ?, '{}', 'user', '1', 'manual',
                0, 'inspect', 1000, 2000)
    `);
    insert.run("first", "pool-a", "one", "key-1", 1);
    expect(() => insert.run("duplicate-runner", "pool-a", "one", "key-2", 0)).toThrow(
      "UNIQUE constraint failed: operations.runner_id",
    );
    expect(() => insert.run("duplicate-pool", "pool-a", "two", "key-2", 1)).toThrow(
      "UNIQUE constraint failed: operations.pool_id",
    );
    expect(() => insert.run("cross-pool", "pool-b", "two", "key-2", 1)).toThrow(
      "FOREIGN KEY constraint failed",
    );

    observe.run(`
      UPDATE operations
      SET phase = 'needs_attention', finished_at = 1200, provider_effect_uncertain = 1
      WHERE id = 'first'
    `);
    expect(() => insert.run("uncertain", "pool-a", "two", "key-2", 1)).toThrow(
      "UNIQUE constraint failed: operations.pool_id",
    );

    observe.run("UPDATE operations SET provider_effect_uncertain = 0 WHERE id = 'first'");
    expect(() => insert.run("repeat-key", "pool-a", "two", "key-1", 1)).toThrow(
      "UNIQUE constraint failed: operations.pool_id, operations.request_key",
    );
    expect(insert.run("second", "pool-a", "two", "key-2", 1).changes).toBe(1);
  });
});

function submission(overrides: Partial<OperationSubmission> = {}): OperationSubmission {
  return {
    poolId: "pool-a",
    requestKey: "initial",
    requestHash: "initial-hash",
    expectedRevision: 0,
    kind: "scale",
    affectsCapacity: true,
    targetJson: '{"runners":2}',
    initiatorType: "user",
    initiatorId: "1",
    reason: "manual",
    policyRevision: 0,
    deadline: 2_000,
    ...overrides,
  };
}

function operationId(result: OperationSubmissionResult): string {
  if (result.status !== "accepted" || result.replayed) {
    throw new Error("Expected a newly accepted operation");
  }
  return result.operationId;
}

test("operation admission searches the active capacity and runner indexes", () => {
  return withStore(({ first, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    const command = submission({ runnerId: "one" });
    for (const [sql, args] of [
      [submissionStateSql, submissionStateArgs(command)],
      [insertOperationSql, insertOperationArgs(command, "operation", 1_000)],
    ] as const) {
      const plan = observe.query<{ detail: string }, [typeof args]>(
        `EXPLAIN QUERY PLAN ${sql}`,
      ).all(args).map(({ detail }) => detail).join("\n");
      expect(plan).toMatch(/SEARCH operations USING INDEX operations_pool_capacity\b/);
      expect(plan).toMatch(/SEARCH operations USING INDEX operations_runner\b/);
    }
  });
});

test("another connection sees revision conflicts and replays the original request after newer submissions", () => {
  return withStore(({ first, second, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    seedPools(observe);
    const initial = submission();
    const originalId = operationId(first.submitOperation(initial));
    expect(second.submitOperation(submission({ requestHash: "different" }))).toEqual({
      status: "conflict", reason: "request_key", currentRevision: 1,
    });
    expect(second.submitOperation(submission({ requestKey: "stale" }))).toEqual({
      status: "conflict", reason: "revision", currentRevision: 1,
    });

    observe.query(`
      UPDATE operations SET phase = 'done', finished_at = 1100 WHERE id = ?
    `).run(originalId);
    operationId(second.submitOperation(submission({
      requestKey: "newer",
      requestHash: "newer-hash",
      expectedRevision: 1,
    })));
    expect(first.submitOperation(initial)).toEqual({
      status: "accepted", operationId: originalId, replayed: true,
    });

    expect(observe.query("SELECT revision FROM pools WHERE pool_id = 'pool-a'").get()).toEqual({
      revision: 2,
    });
    expect(observe.query(`
      SELECT id, expected_revision, target_json FROM operations
      WHERE pool_id = 'pool-a' AND request_key = 'initial'
    `).all()).toEqual([{ id: originalId, expected_revision: 0, target_json: initial.targetJson }]);
    expect(observe.query("SELECT count(*) AS total FROM operations").get()).toEqual({ total: 2 });
  });
});

test("reports incompatible operations in the addressed pool, including uncertain terminal ones", () => {
  return withStore(({ first, second, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    seedPools(observe);
    addRunner(observe, "one", "pool-a", 1, "app-a");
    addRunner(observe, "two", "pool-a", 2, "app-b");
    const pauseId = operationId(first.submitOperation(submission({
      runnerId: "one", kind: "pause", affectsCapacity: false,
    })));
    expect(second.submitOperation(submission({
      runnerId: "one", requestKey: "replace", expectedRevision: 1,
    }))).toEqual({
      status: "conflict", reason: "active_operation", currentRevision: 1, activeOperationId: pauseId,
    });
    expect(second.submitOperation(submission({ poolId: "pool-b", runnerId: "one" }))).toEqual({
      status: "not_found", resource: "runner",
    });
    expect(second.submitOperation(submission({ poolId: "unknown" }))).toEqual({
      status: "not_found", resource: "pool",
    });
    operationId(second.submitOperation(submission({ poolId: "pool-b" })));

    const replacementId = operationId(second.submitOperation(submission({
      runnerId: "two", requestKey: "replace", expectedRevision: 1,
    })));
    observe.query(`
      UPDATE operations SET phase = 'needs_attention', finished_at = 1100,
        provider_effect_uncertain = 1 WHERE id = ?
    `).run(replacementId);
    expect(first.submitOperation(submission({ requestKey: "grow", expectedRevision: 2 }))).toEqual({
      status: "conflict",
      reason: "active_operation",
      currentRevision: 2,
      activeOperationId: replacementId,
    });
  });
});

test("an operation constraint failure leaves the pool revision unchanged", () => {
  return withStore(({ first, second, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    seedPools(observe);
    const otherPoolOperationId = operationId(first.submitOperation(submission({ poolId: "pool-b" })));

    expect(() => second.submitOperation(submission({ retryOf: otherPoolOperationId }))).toThrow(
      "FOREIGN KEY constraint failed",
    );
    expect(observe.query("SELECT revision FROM pools WHERE pool_id = 'pool-a'").get()).toEqual({
      revision: 0,
    });
    expect(observe.query("SELECT id FROM operations WHERE pool_id = 'pool-a'").all()).toEqual([]);
    operationId(first.submitOperation(submission()));
  });
});

test("stores session digests as BLOBs and preserves expiry and revocation across connections", () => {
  return withStore(async ({ first, second, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    const rawToken = Buffer.alloc(32, 7).toString("base64url");
    const rawCsrf = Buffer.alloc(32, 8).toString("base64url");
    const session = {
      tokenHash: createHash("sha256").update(rawToken).digest("base64url"),
      githubUserId: 42,
      login: "display-name",
      csrfVerifier: createHash("sha256").update(rawCsrf).digest("base64url"),
      expiresAt: 4_102_444_800_457,
      revokedAt: null,
    };
    await first.create(session);
    expect(await second.find(session.tokenHash)).toEqual(session);
    expect(await second.find(rawToken)).toBeNull();
    expect(observe.query(`
      SELECT typeof(token_hash) AS hashType, length(token_hash) AS hashLength,
        typeof(csrf_verifier) AS csrfType, hex(csrf_verifier) AS csrf
      FROM web_sessions
    `).get()).toEqual({
      hashType: "blob",
      hashLength: 32,
      csrfType: "blob",
      csrf: Buffer.from(session.csrfVerifier, "base64url").toString("hex").toUpperCase(),
    });

    const revokedAt = session.expiresAt - 123;
    await second.revoke(session.tokenHash, revokedAt);
    await first.revoke(session.tokenHash, revokedAt + 1);
    expect(await first.find(session.tokenHash)).toEqual({ ...session, revokedAt });

    const active = { ...session, tokenHash: Buffer.alloc(32, 10).toString("base64url") };
    const expired = { ...session, tokenHash: Buffer.alloc(32, 11).toString("base64url"), expiresAt: 2 };
    await first.create(active);
    await first.create(expired);
    observe.run("UPDATE web_sessions SET expires_at = 2, revoked_at = 1 WHERE revoked_at IS NOT NULL");

    await expect(first.create(active)).rejects.toThrow("UNIQUE constraint failed");
    expect(await second.find(expired.tokenHash)).toEqual(expired);
    expect((await second.find(session.tokenHash))?.revokedAt).toBe(1);

    const latest = { ...session, tokenHash: Buffer.alloc(32, 12).toString("base64url") };
    await second.create(latest);
    expect(await first.find(expired.tokenHash)).toBeNull();
    expect(await first.find(session.tokenHash)).toBeNull();
    expect(await first.find(active.tokenHash)).toEqual(active);
    expect(await first.find(latest.tokenHash)).toEqual(latest);
    expect(observe.query("SELECT COUNT(*) AS total FROM web_sessions").get()).toEqual({ total: 2 });
  });
});

test("lists selected pools with their undeleted runners and no agent token", () => {
  return withStore(({ first, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    seedPools(observe);
    addRunner(observe, "second", "pool-a", 2, null);
    addRunner(observe, "first", "pool-a", 1, "app-a");
    addRunner(observe, "gone", "pool-a", 3, "app-gone");
    addRunner(observe, "other", "pool-b", 1, "app-b");
    observe.run("UPDATE runners SET state = 'deleted', deleted_at = 2000 WHERE runner_id = 'gone'");

    const runner = (runnerId: string, slot: number, appId: string | null) => ({
      runnerId, slot, plannedName: runnerId, appId, releaseDigest: "fixture-digest", state: "creating",
    });
    const pool = (poolId: string, runners: ReturnType<typeof runner>[]) => ({
      poolId, queueId: "queue-id", queueKey: "queue-key", region: "DE", namePattern: "ci-%d",
      desiredVersion: "0.1.0", runners,
    });
    expect(first.listPools(["pool-a", "missing"])).toEqual([
      pool("pool-a", [runner("first", 1, "app-a"), runner("second", 2, null)]),
    ]);
    expect(first.listPools("*")).toEqual([
      pool("pool-a", [runner("first", 1, "app-a"), runner("second", 2, null)]),
      pool("pool-b", [runner("other", 1, "app-b")]),
    ]);
    expect(first.listPools([])).toEqual([]);
    expect(() => first.listPools("pool-a" as never)).toThrow(TypeError);
  });
});

test("an older manager accepts a schema a newer one extended and rejects a diverging history", () => {
  return withStore(({ first, observe }) => {
    const lease = first.claimLease("manager", 100)!;
    expect(first.applyMigrations(lease)).toBe(true);
    // A newer manager applied an additive version this binary doesn't know.
    observe.run("INSERT INTO schema_migrations (version, applied_at) VALUES (99, 1000)");
    expect(first.applyMigrations(lease)).toBe(true);
    observe.run("DELETE FROM schema_migrations");
    observe.run("INSERT INTO schema_migrations (version, applied_at) VALUES (7, 1000)");
    expect(() => first.applyMigrations(lease)).toThrow("migration history is incompatible");
  });
});

test("upgrades a version 1 store in place and keeps its rows", () => {
  return withStore(({ first, observe }) => {
    const lease = first.claimLease("manager", 100)!;
    // Reproduce a store that a manager from before migration 2 created.
    observe.run(migrations[0]!.sql);
    observe.run("INSERT INTO schema_migrations (version, applied_at) VALUES (1, 500)");
    seedPools(observe);
    addRunner(observe, "existing", "pool-a", 1, "app-a");

    expect(first.applyMigrations(lease)).toBe(true);
    expect(migrationHistory(observe)).toEqual([{ version: 1, applied_at: 500 }, { version: 2, applied_at: 1_000 }]);
    expect(observe.query("SELECT runner_id, telemetry_token_hash FROM runners").all())
      .toEqual([{ runner_id: "existing", telemetry_token_hash: null }]);
    for (const table of ["pool_activity", "runner_activity", "capacity_policy", "capacity_reservations", "pods", "pod_registrations"]) {
      expect(tableExists(observe, table)).toBe(true);
    }
  });
});

test("control tables enforce their scope, ownership and uniqueness rules", () => {
  return withStore(({ first, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    seedPools(observe);
    addRunner(observe, "one", "pool-a", 1, "app-a");
    addRunner(observe, "two", "pool-a", 2, "app-b");
    const rejects = (sql: string) => expect(() => observe.run(sql)).toThrow();

    const digest = "x'" + "ab".repeat(32) + "'";
    observe.run(`UPDATE runners SET telemetry_token_hash = ${digest} WHERE runner_id = 'one'`);
    rejects(`UPDATE runners SET telemetry_token_hash = ${digest} WHERE runner_id = 'two'`);
    rejects("UPDATE runners SET telemetry_token_hash = x'ab' WHERE runner_id = 'two'");

    const policy = (columns: string) => `
      INSERT INTO capacity_policy (scope_kind, scope_id, revision, application_quota, admin_ceiling,
        operating_maximum, scaling_json, actor_type, actor_id, changed_at) VALUES (${columns}, 'github', '1234', 1)`;
    observe.run(policy("'fleet', '*', 1, 20, 10, NULL, NULL"));
    observe.run(policy("'pool', 'pool-a', 1, NULL, 6, 4, '{\"mode\":\"fixed\"}'"));
    rejects(policy("'pool', 'pool-a', 1, NULL, 6, 4, NULL"));
    rejects(policy("'fleet', 'pool-a', 2, 20, 10, NULL, NULL"));
    rejects(policy("'fleet', '*', 2, 20, 10, 4, NULL"));
    rejects(policy("'pool', 'pool-a', 2, 5, 6, 4, NULL"));
    rejects(policy("'pool', 'pool-a', 2, NULL, 4, 6, NULL"));
    rejects(policy("'pool', 'pool-a', 2, NULL, 6, 4, 'not json'"));

    observe.run(`INSERT INTO pool_activity (pool_id, generation, state, observed_at, idle_since, snapshot_json)
      VALUES ('pool-a', 0, 'idle', 10, 5, '{}')`);
    rejects(`INSERT INTO pool_activity (pool_id, generation, state, observed_at, idle_since, snapshot_json)
      VALUES ('pool-b', 0, 'active', 10, 5, '{}')`);
    rejects(`INSERT INTO pool_activity (pool_id, generation, state, observed_at, idle_since, snapshot_json)
      VALUES ('missing', 0, 'idle', 10, 5, '{}')`);

    observe.run(`INSERT INTO runner_activity (runner_id, generation, last_job_id, last_finished_at,
      refreshed_generation, observed_at) VALUES ('one', 3, 'job', 9, 3, 10)`);
    rejects(`INSERT INTO runner_activity (runner_id, generation, last_job_id, last_finished_at,
      refreshed_generation, observed_at) VALUES ('two', 3, 'job', 9, 4, 10)`);
    // A finish time can be known without its job ID, but not the other way round.
    rejects(`INSERT INTO runner_activity (runner_id, generation, last_job_id, observed_at) VALUES ('two', 0, 'job', 10)`);
    observe.run(`INSERT INTO runner_activity (runner_id, generation, last_finished_at, observed_at) VALUES ('two', 0, 9, 10)`);

    rejects(`INSERT INTO capacity_reservations (operation_id, scope_kind, scope_id, instances, reserved_at, covered_until)
      VALUES ('missing-operation', 'pool', 'pool-a', 1, 10, 20)`);

    observe.run("INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-1', 'one', 'app-a', 'DE', 1, 2)");
    rejects("INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-2', 'missing', 'app-a', 'DE', 1, 2)");
    observe.run("INSERT INTO pod_registrations (pod_id, agent_id, agent_name, first_seen_at, last_seen_at) VALUES ('pod-1', 'agent', 'ci-01', 1, 2)");
    rejects("INSERT INTO pod_registrations (pod_id, agent_id, agent_name, first_seen_at, last_seen_at) VALUES ('pod-1', 'agent', 'ci-01', 3, 2)");

    // A pinned image must be sha256 and 64 lowercase hex characters.
    observe.run(`UPDATE pools SET image_digest = 'sha256:${"a".repeat(64)}' WHERE pool_id = 'pool-a'`);
    rejects(`UPDATE pools SET image_digest = 'sha256:${"g".repeat(64)}' WHERE pool_id = 'pool-a'`);
    rejects(`UPDATE pools SET image_digest = 'sha256:${"A".repeat(64)}' WHERE pool_id = 'pool-a'`);
    rejects(`UPDATE pools SET image_digest = 'sha512:${"a".repeat(64)}' WHERE pool_id = 'pool-a'`);
    // Bound so SQLite receives the whole value, NUL and trailing bytes included.
    expect(() => observe.query("UPDATE pools SET image_digest = ? WHERE pool_id = 'pool-a'")
      .run(`sha256:${"a".repeat(64)}\0extra`)).toThrow();
    observe.run("UPDATE pools SET image_digest = NULL WHERE pool_id = 'pool-a'");
  });
});

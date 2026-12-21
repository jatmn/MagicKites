import { Database } from "bun:sqlite";
import { ddlStatements } from "./bunny.ts";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readAnalyticsValues } from "./analytics";
import { loadLoopState, recordObservation } from "./loop";
import { readLiveJobQueues } from "./work-orders";
import {
  readAllPodMinutes,
  readPodMinutes,
  recordPodMinutes,
  type PodMinuteRow,
} from "./metrics";
import { recordJobResources } from "./telemetry";
import {
  readRateCardHistory,
  readRateCards,
  readUsagePeriodInputs,
  readVolumeEstimate,
  retireRateCard,
  saveRateCard,
  syncBuiltinRateCard,
} from "./usage";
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
  loadEngineState,
  readConfigurationRollout,
  readPoolConfiguration,
  setPoolConfiguration,
} from "./operations";
import { readPoolReleaseRollouts, readPoolReleases } from "./releases";
import { completeRun, issueTarget, nextJob, recordJob } from "./github-jobs";
import { routeChanges } from "./github-routes";
import {
  ControlStoreBusyError,
  parameterNames,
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

async function withStore(
  run: (fixture: Fixture) => void | Promise<void>,
  options?: { busyTimeoutMs?: number },
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "control-store-"));
  const filename = join(directory, "store.sqlite");
  const opened: Array<SqliteControlStore | Database> = [];
  let now = 1_000;
  const clock = () => now;
  try {
    const storeOptions = {
      synchronous: "OFF" as const,
      journalMode: "MEMORY" as const,
      ...options,
    };
    const first = new SqliteControlStore(filename, clock, storeOptions);
    opened.push(first);
    const second = new SqliteControlStore(filename, clock, storeOptions);
    opened.push(second);
    const observe = new Database(filename);
    opened.push(observe);
    observe.run("PRAGMA foreign_keys = ON");
    observe.run("PRAGMA synchronous = OFF");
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
  return database
    .query("SELECT version, applied_at FROM schema_migrations ORDER BY version")
    .all();
}

function expectedMigrationHistory(
  appliedAt: number,
  firstAppliedAt = appliedAt,
) {
  return Array.from({ length: 53 }, (_, index) => ({
    version: index + 1,
    applied_at: index === 0 ? firstAppliedAt : appliedAt,
  }));
}

function tableExists(database: Database, name: string): boolean {
  return (
    database
      .query<unknown, [string]>(
        `
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?
  `,
      )
      .get(name) !== null
  );
}

test("independent managers renew and take over a lease without accepting stale fences", () => {
  return withStore(({ first, second, setTime }) => {
    const lease = first.claimLease("manager-a", 100)!;
    expect(lease).toEqual({
      holderId: "manager-a",
      fence: 1,
      leaseUntil: 1_100,
    });
    expect(second.claimLease("manager-b", 100)).toBeNull();
    expect(second.claimLease("manager-a", 100)).toBeNull();

    setTime(1_050);
    expect(first.renewLease(lease, 80)).toEqual({
      ...lease,
      leaseUntil: 1_130,
    });
    expect(first.renewLease(lease, 10)).toEqual({
      ...lease,
      leaseUntil: 1_130,
    });

    setTime(1_130);
    expect(first.releaseLease(lease)).toBe(false);
    const takeover = second.claimLease("manager-b", 100)!;
    expect(takeover).toEqual({
      holderId: "manager-b",
      fence: 2,
      leaseUntil: 1_230,
    });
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
  return withStore(
    ({ first, second, observe }) => {
      observe.run("BEGIN IMMEDIATE");
      try {
        expect(() => first.claimLease("manager-a", 100)).toThrow(
          ControlStoreBusyError,
        );
      } finally {
        observe.run("ROLLBACK");
      }

      expect(second.claimLease("manager-b", 100)).toEqual({
        holderId: "manager-b",
        fence: 1,
        leaseUntil: 1_100,
      });
    },
    { busyTimeoutMs: 10 },
  );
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
    expect(migrationHistory(observe)).toEqual(expectedMigrationHistory(1_100));
  });
});

test("rolls back partial DDL and migration history when schema application fails", () => {
  return withStore(({ first, observe }) => {
    const lease = first.claimLease("manager", 100)!;
    observe.run("CREATE TABLE runners (old INTEGER)");
    expect(() => first.applyMigrations(lease)).toThrow(
      "table runners already exists",
    );
    expect(tableExists(observe, "pools")).toBe(false);
    expect(migrationHistory(observe)).toEqual([]);

    observe.run("DROP TABLE runners");
    expect(first.applyMigrations(lease)).toBe(true);
    expect(migrationHistory(observe)).toEqual(expectedMigrationHistory(1_000));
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

function addRunner(
  database: Database,
  id: string,
  pool: string,
  slot: number,
  appId: string | null,
): void {
  database
    .query<unknown, [string, string, number, string, string | null]>(
      `
    INSERT INTO runners (
      runner_id, pool_id, slot, planned_name, app_id, release_digest,
      state, create_request_key, created_at
    ) VALUES (?, ?, ?, ?, ?, 'fixture-digest', 'creating', 'fixture-request', 1000)
  `,
    )
    .run(id, pool, slot, id, appId);
}

test("a live pool saves runner setup, advancing its config revision only on a change, and keeps the route, revision, prefix and queue guards", () => {
  return withStore(async ({ first, observe }) => {
    const lease = first.claimLease("manager", 100);
    if (!lease) throw new Error("The test store has no lease");
    first.applyMigrations(lease);
    seedPools(observe);
    observe.run(
      "UPDATE pools SET name_pattern = 'build-%d', queue_id = 'queue-b' WHERE pool_id = 'pool-b'",
    );
    observe.run(`INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, operating_maximum,
      scaling_json, actor_type, actor_id, changed_at) VALUES ('pool', 'pool-a', 1, 3, 3, '{"mode":"queue"}', 'github', '1', 1)`);
    addRunner(observe, "one", "pool-a", 1, "app-a");
    observe.run(`INSERT INTO operations (id, pool_id, request_key, request_hash, expected_revision,
      kind, affects_capacity, target_json, initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline)
      VALUES ('op', 'pool-a', 'req', 'hash', 0, 'scale', 1, '{}', 'system', 'control-loop', 'test', 0, 'apply', 1, 2)`);
    const revisions = (poolId = "pool-a") =>
      observe
        .query(
          "SELECT revision, config_revision AS config FROM pools WHERE pool_id = ?",
        )
        .get(poolId) as { revision: number; config: number };
    const save = (
      change: Partial<Parameters<typeof setPoolConfiguration>[1]>,
      poolId = "pool-a",
    ) =>
      setPoolConfiguration(first, {
        poolId,
        revision: revisions(poolId).revision,
        actor: "1",
        now: 1_000,
        ...change,
      });
    expect(await readConfigurationRollout(first, "pool-a")).toEqual({
      runners: 1,
      outdated: 0,
    });
    // Rollable changes save beside a live runner and an active operation.
    expect(await save({ region: "UK" })).toBe("saved");
    expect(revisions()).toEqual({ revision: 1, config: 1 });
    expect(await readConfigurationRollout(first, "pool-a")).toEqual({
      runners: 1,
      outdated: 1,
    });
    // The same values again advance only the pool revision.
    expect(await save({ region: "UK", volumes: [] })).toBe("saved");
    expect(revisions()).toEqual({ revision: 2, config: 1 });
    expect(await save({ token: new Uint8Array([1, 2]) })).toBe("saved");
    expect(revisions()).toEqual({ revision: 3, config: 2 });
    expect(
      await save({
        runnerResources: { limits: { cpuMillis: 2_000 }, overrides: [] },
        name: { pattern: "ci-live-%d", prefix: "ci-live-" },
      }),
    ).toBe("saved");
    expect(revisions()).toEqual({ revision: 4, config: 3 });
    expect(await save({ region: "FR", revision: 3 })).toBe("revision-conflict");
    expect(
      await save({ name: { pattern: "build-x-%d", prefix: "build-x-" } }),
    ).toBe("prefix-overlap");
    expect(
      await save(
        { queue: { clusterId: "cluster", queueId: "queue-id", queueKey: "k" } },
        "pool-b",
      ),
    ).toBe("queue-in-use");
    // Moving live runners to another route or queue still needs the pool empty and settled.
    expect(await save({ routingBackend: "github" })).toBe("pool-not-empty");
    expect(
      await save({
        queue: { clusterId: "cluster", queueId: "queue-c", queueKey: "k" },
      }),
    ).toBe("pool-not-empty");
    observe.run("UPDATE runners SET deleted_at = 2000, state = 'deleted'");
    expect(await save({ routingBackend: "github" })).toBe("operation-active");
    observe.run(
      "UPDATE operations SET finished_at = 2000, phase = 'done' WHERE id = 'op'",
    );
    expect(await save({ routingBackend: "github" })).toBe("saved");
    expect(revisions()).toEqual({ revision: 5, config: 4 });
    expect(revisions("pool-b")).toEqual({ revision: 0, config: 0 });
  });
});

test("setup progress follows a retired packed app through lost create and registration", () =>
  withStore(async ({ first, observe }) => {
    const lease = first.claimLease("manager", 100);
    if (!lease) throw new Error("missing lease");
    first.applyMigrations(lease);
    seedPools(observe);
    const progress = () => readConfigurationRollout(first, "pool-a");
    const pending = { runners: 6, outdated: 6 };
    addRunner(observe, "old", "pool-a", 1, "app-a");
    observe.run(`UPDATE pools SET config_revision = 1;
      UPDATE runners SET state = 'deleted', deleted_at = 2000, resource_limits_json = '{"containersPerPod":2,"replicas":3}';
      INSERT INTO operations (id,pool_id,runner_id,request_key,request_hash,expected_revision,kind,affects_capacity,target_json,
        initiator_type,initiator_id,reason,policy_revision,phase,next_at,deadline,progress_json)
      VALUES ('op','pool-a','old','key','hash',0,'replace-runner',1,'{"runnerId":"old","configRevision":1,"retireFirst":true}',
        'system','control-loop','config-rollout',0,'drain',2000,9000,'{"step":"retire","restoreTo":6}')`);
    // Polling progress must not compete for the control loop's write lock.
    observe.run("BEGIN IMMEDIATE");
    try {
      expect(await progress()).toEqual(pending);
      const { rollouts } = await readPoolReleaseRollouts(first, ["pool-a"]);
      expect(rollouts.get("pool-a")?.missing?.capacity).toBe(6);
    } finally {
      observe.run("ROLLBACK");
    }
    // A create-first operation can carry restoreTo even when the original disappears.
    observe.run(
      `UPDATE operations SET progress_json = '{"restoreTo":12,"thenRetire":"old"}'`,
    );
    expect(await progress()).toEqual({ runners: 0, outdated: 0 });
    addRunner(observe, "new", "pool-a", 1, null);
    observe.run(`UPDATE runners SET resource_limits_json = '{"containersPerPod":2,"replicas":3}',
        create_request_key = 'op:1', config_revision = 1 WHERE runner_id = 'new';
      UPDATE operations SET phase = 'needs_attention', provider_effect_uncertain = 1, finished_at = 3000,
        progress_json = '{"step":"create","runnerId":"new","restoreTo":6}'`);
    expect(await progress()).toEqual(pending);
    // Reconciliation can clear the create progress before late registration.
    observe.run(`UPDATE runners SET app_id = 'app-b', state = 'starting' WHERE runner_id = 'new';
      UPDATE operations SET provider_effect_uncertain = 0, progress_json = '{}';
      INSERT INTO operation_events (operation_id, sequence, occurred_at, initiator_type, initiator_id, to_phase, outcome_code)
        VALUES ('op', 1, 2000, 'system', 'operation-engine', 'inspect', 'retired')`);
    expect(await progress()).toEqual(pending);
    observe.run("UPDATE runners SET state = 'ready' WHERE runner_id = 'new'");
    expect(await progress()).toEqual({ runners: 6, outdated: 0 });
    operationId(first.submitOperation(submission()));
    observe.run(
      "UPDATE runners SET state = 'deleted', deleted_at = 4000 WHERE runner_id = 'new'",
    );
    expect(await progress()).toEqual({ runners: 0, outdated: 0 });
  }));

test("rolling a Buildkite queue reserves both queues and keeps each live runner on its original route", () => {
  return withStore(async ({ first, second, observe }) => {
    const lease = first.claimLease("manager", 100);
    if (!lease) throw new Error("missing lease");
    first.applyMigrations(lease);
    seedPools(observe);
    const old = {
      clusterId: "cluster",
      queueId: "queue-id",
      queueKey: "queue-key",
    };
    const queue = { ...old, queueId: "next-id", queueKey: "next-key" };
    const other = { ...old, queueId: "other-id", queueKey: "other-key" };
    observe.run(
      "UPDATE pools SET queue_id = 'other-id', queue_key = 'other-key' WHERE pool_id = 'pool-b'",
    );
    addRunner(observe, "one", "pool-a", 1, "app-a");
    addRunner(observe, "two", "pool-a", 2, "app-b");
    observe.run(
      `UPDATE runners SET resource_limits_json = '{"containersPerPod":2,"replicas":3}' WHERE slot = 1`,
    );
    const save = (
      change: Partial<Parameters<typeof setPoolConfiguration>[1]> = {},
    ) =>
      setPoolConfiguration(first, {
        poolId: "pool-a",
        revision: 0,
        actor: "1",
        now: 1000,
        rollQueue: true,
        token: new Uint8Array([1]),
        queue,
        ...change,
      });
    observe.run("UPDATE runners SET state = 'ready'");
    expect(await save()).toBe("pool-not-empty");
    observe.run(
      "UPDATE pools SET image_namespace = 'jatmn', image_name = 'runner', image_digest = ?",
      ["sha256:" + "a".repeat(64)],
    );
    observe.run(`INSERT INTO capacity_policy(scope_kind,scope_id,revision,application_quota,admin_ceiling,scaling_json,actor_type,actor_id,changed_at)
      VALUES ('pool','pool-a',1,NULL,3,'{"mode":"fixed","fixedCount":2,"shutdownQuietMinutes":0,"runnerRefreshMinutes":null}','github','1',1),
        ('fleet','*',1,4,4,NULL,'github','1',1)`);
    expect(await save()).toBe("pool-not-empty");
    observe.run(
      "UPDATE runners SET release_digest = (SELECT image_digest FROM pools WHERE pool_id = 'pool-a')",
    );
    // Seven slots in use plus six more for the largest replacement.
    const limits = (
      pool: number,
      operating: number | null,
      fleet: number,
      apps: number,
    ) => {
      observe.run(
        "UPDATE capacity_policy SET admin_ceiling=?, operating_maximum=? WHERE scope_kind='pool'",
        [pool, operating],
      );
      observe.run(
        "UPDATE capacity_policy SET admin_ceiling=?, application_quota=? WHERE scope_kind='fleet'",
        [fleet, apps],
      );
    };
    limits(12, null, 13, 3);
    expect(await save()).toBe("queue-change-capacity");
    limits(13, 12, 13, 3);
    expect(await save()).toBe("queue-change-capacity");
    limits(13, null, 12, 3);
    expect(await save()).toBe("queue-change-capacity");
    limits(13, null, 13, 2);
    expect(await save()).toBe("queue-change-capacity");
    limits(13, null, 13, 3);
    expect(await save({ rollQueue: false })).toBe("pool-not-empty");
    expect(await save({ token: new Uint8Array() })).toBe("pool-not-empty");
    expect(await save({ routingBackend: "shared" })).toBe("pool-not-empty");
    expect(await save({ queue: { ...queue, clusterId: "other" } })).toBe(
      "pool-not-empty",
    );
    expect(await save({ queue: { ...queue, queueId: "QUEUE-ID" } })).toBe(
      "pool-not-empty",
    );
    expect(await save({ queue: { ...queue, queueKey: "QUEUE-KEY" } })).toBe(
      "pool-not-empty",
    );
    expect(await save({ queue: other })).toBe("queue-in-use");
    observe.run("UPDATE runners SET state = 'starting' WHERE slot = 2");
    expect(await save()).toBe("pool-not-empty");
    observe.run("UPDATE runners SET state = 'ready'");
    observe.run("UPDATE pools SET power_off = 1");
    expect(await save()).toBe("pool-not-empty");
    observe.run("UPDATE pools SET power_off = 0");
    const op = operationId(first.submitOperation(submission()));
    expect(await save({ revision: 1 })).toBe("operation-active");
    observe.run(
      "UPDATE operations SET phase = 'needs_attention', finished_at = 1001, provider_effect_uncertain = 1",
    );
    expect(await save({ revision: 1 })).toBe("operation-active");
    observe.run(
      `UPDATE operations SET provider_effect_uncertain = 0, progress_json = '{"pausedForShutdown":1}'`,
    );
    expect(await save({ revision: 1 })).toBe("operation-active");
    observe.run("UPDATE operations SET progress_json = '{}'");
    expect(await save()).toBe("revision-conflict");
    expect(await save({ revision: 1 })).toBe("saved");
    expect(await readPoolConfiguration(second, "pool-a")).toMatchObject({
      ...queue,
      agentTokenRevision: 2,
      previousQueue: { ...old, runners: 7 },
    });
    expect(await readConfigurationRollout(second, "pool-a")).toEqual({
      runners: 7,
      outdated: 7,
    });
    expect(
      (await loadEngineState(second, op))?.runners[0]?.previousQueue,
    ).toEqual(old);
    expect(
      (await loadLoopState(second)).pools[0]?.runners[1]?.previousQueue,
    ).toEqual(old);
    expect(await readLiveJobQueues(second)).toContainEqual({
      clusterId: "cluster",
      queueId: old.queueId,
    });
    expect(await save({ revision: 2, queue: old })).toBe("pool-not-empty");
    expect(await save({ revision: 2, rollQueue: false, queue })).toBe("saved");
    operationId(
      first.submitOperation(
        submission({
          expectedRevision: 3,
          requestKey: "handoff",
          kind: "replace-runner",
          reason: "config-rollout",
          runnerId: "one",
        }),
      ),
    );
    expect(await readPoolConfiguration(second, "pool-a")).toMatchObject({
      revision: 4,
      agentTokenRevision: 3,
    });
    addRunner(observe, "three", "pool-a", 3, "app-c");
    observe.run(
      "UPDATE runners SET config_revision = (SELECT config_revision FROM pools WHERE pool_id = 'pool-a') WHERE slot = 3",
    );
    expect(
      second.listPools(["pool-a"])[0]?.runners.map((r) => r.previousQueue),
    ).toEqual([old, old, undefined]);
    const claim = (target = old) =>
      setPoolConfiguration(second, {
        poolId: "pool-b",
        revision: 0,
        actor: "2",
        now: 1002,
        queue: target,
      });
    expect(await claim(queue)).toBe("queue-in-use");
    observe.run(
      "UPDATE runners SET state = 'deleted', deleted_at = 1002 WHERE slot = 1",
    );
    expect(
      (await readPoolConfiguration(second, "pool-a"))?.previousQueue?.runners,
    ).toBe(1);
    expect(await readConfigurationRollout(second, "pool-a")).toEqual({
      runners: 2,
      outdated: 1,
    });
    expect(await claim()).toBe("queue-in-use");
    expect(await claim({ ...old, queueId: "recreated" })).toBe("queue-in-use");
    observe.run(
      "UPDATE runners SET state = 'deleted', deleted_at = 1003 WHERE slot = 2",
    );
    expect(await readPoolConfiguration(second, "pool-a")).not.toHaveProperty(
      "previousQueue",
    );
    expect(await readLiveJobQueues(second)).not.toContainEqual({
      clusterId: "cluster",
      queueId: old.queueId,
    });
    expect(await claim()).toBe("saved");
  });
});

test("pod minute batches preserve ordering and the lease fence across the 32-row boundary", () => {
  return withStore(async ({ first, observe }) => {
    const lease = first.claimLease("manager", 100)!;
    first.applyMigrations(lease);
    seedPools(observe);
    addRunner(observe, "one", "pool-a", 1, "app-a");
    const rows: PodMinuteRow[] = Array.from({ length: 33 }, (_, i) => ({
      podId: "pod-a",
      poolId: "pool-a",
      metric: "cpuCores",
      minuteStart: i * 60_000,
      value: i,
      partial: false,
      fetchedAt: 2_000_000,
    }));
    const corrected = { ...rows[0]!, value: 42, partial: true };
    const stale = { ...rows[1]!, value: 77, fetchedAt: 1_999_999 };
    const batches: number[][] = [];
    await recordPodMinutes(
      {
        runBatch(statements) {
          batches.push(
            statements
              .filter(({ sql }) => sql.startsWith("INSERT INTO pod_minutes "))
              .map(
                ({ args }) =>
                  Object.values(args!).filter((value) => value === "pod-a")
                    .length,
              ),
          );
          return first.runBatch(statements);
        },
      },
      lease,
      [
        {
          podId: "pod-a",
          runnerId: "one",
          appId: "app-a",
          region: "DE",
          firstSeenAt: 0,
          lastSeenAt: 32 * 60_000,
        },
      ],
      [...rows, corrected, stale],
    );
    expect(batches).toEqual([[32, 3]]);
    const read = async () => {
      const result = await readPodMinutes(first, {
        poolIds: "*",
        metric: "cpuCores",
        from: 0,
        to: 33 * 60_000,
      });
      return result.rows.sort((a, b) => a.minuteStart - b.minuteStart);
    };
    expect(await read()).toEqual([corrected, ...rows.slice(1)]);
    observe.run(
      "INSERT INTO pod_registrations (pod_id, agent_id, agent_name, first_seen_at, last_seen_at) VALUES ('pod-a', 'agent-1', 'ci-01', 0, 100)",
    );
    expect(
      (
        await readPodMinutes(first, {
          poolIds: "*",
          metric: "cpuCores",
          from: 0,
          to: 33 * 60_000,
        })
      ).pods[0]?.workerName,
    ).toBe("ci-01");
    expect(
      (
        await readAllPodMinutes(first, {
          poolIds: "*",
          from: 0,
          to: 33 * 60_000,
        })
      ).pods[0]?.workerName,
    ).toBeNull();
    first.releaseLease(lease);
    await expect(recordPodMinutes(first, lease, [], rows)).rejects.toThrow(
      "lease",
    );
    expect((await read())[0]).toEqual(corrected);
  });
});

test("preserves app identity and reuses a slot only after deletion", () => {
  return withStore(({ first, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    seedPools(observe);
    addRunner(observe, "one", "pool-a", 1, "app-a");
    expect(() => addRunner(observe, "two", "pool-a", 1, null)).toThrow(
      "UNIQUE constraint failed: runners.pool_id, runners.slot",
    );
    observe.run(
      "UPDATE runners SET state = 'deleted', deleted_at = 1100 WHERE runner_id = 'one'",
    );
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
    const insert = observe.query<
      unknown,
      [string, string, string, string, number]
    >(`
      INSERT INTO operations (
        id, pool_id, runner_id, request_key, request_hash, expected_revision, kind,
        affects_capacity, target_json, initiator_type, initiator_id, reason,
        policy_revision, phase, next_at, deadline
      ) VALUES (?, ?, ?, ?, 'hash', 0, 'replace', ?, '{}', 'user', '1', 'manual',
                0, 'inspect', 1000, 2000)
    `);
    insert.run("first", "pool-a", "one", "key-1", 1);
    expect(() =>
      insert.run("duplicate-runner", "pool-a", "one", "key-2", 0),
    ).toThrow("UNIQUE constraint failed: operations.runner_id");
    expect(() =>
      insert.run("duplicate-pool", "pool-a", "two", "key-2", 1),
    ).toThrow("UNIQUE constraint failed: operations.pool_id");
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

    observe.run(
      "UPDATE operations SET provider_effect_uncertain = 0 WHERE id = 'first'",
    );
    expect(() => insert.run("repeat-key", "pool-a", "two", "key-1", 1)).toThrow(
      "UNIQUE constraint failed: operations.pool_id, operations.request_key",
    );
    expect(insert.run("second", "pool-a", "two", "key-2", 1).changes).toBe(1);
  });
});

function submission(
  overrides: Partial<OperationSubmission> = {},
): OperationSubmission {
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

test("fleet and pool volume reports search intervals by end time", () => {
  return withStore(async ({ first }) => {
    const lease = first.claimLease("manager", 100);
    if (!lease) throw new Error("missing lease");
    first.applyMigrations(lease);
    const period = { from: 1000, to: 2000, monthMs: 30 * 86_400_000 };
    const plan = async (poolIds: "*" | string[]) => {
      let details = "";
      await readVolumeEstimate(
        {
          runBatch: async (batch) => {
            const sql = batch.map((item) => ({
              ...item,
              sql: "EXPLAIN QUERY PLAN " + item.sql,
            }));
            const result = await first.runBatch(sql);
            details = result
              .flat()
              .map((row) => row.detail)
              .join("\n");
            return first.runBatch(batch);
          },
        },
        { ...period, poolIds },
      );
      return details;
    };
    expect(await plan("*")).toMatch(/SEARCH runners .*\(<expr>>/);
    expect(await plan(["pool-a"])).toMatch(
      /SEARCH runners .*\(pool_id=\? AND <expr>>/,
    );
  });
});

test("operation admission searches the active capacity and runner indexes", () => {
  return withStore(({ first, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    const command = submission({ runnerId: "one" });
    for (const [sql, args] of [
      [submissionStateSql, submissionStateArgs(command)],
      [insertOperationSql, insertOperationArgs(command, "operation", 1_000)],
    ] as const) {
      const plan = observe
        .query<{ detail: string }, [typeof args]>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(args)
        .map(({ detail }) => detail)
        .join("\n");
      expect(plan).toMatch(
        /SEARCH operations USING INDEX operations_pool_capacity\b/,
      );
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
    expect(
      second.submitOperation(submission({ requestHash: "different" })),
    ).toEqual({
      status: "conflict",
      reason: "request_key",
      currentRevision: 1,
    });
    expect(second.submitOperation(submission({ requestKey: "stale" }))).toEqual(
      {
        status: "conflict",
        reason: "revision",
        currentRevision: 1,
      },
    );

    observe
      .query(
        `
      UPDATE operations SET phase = 'done', finished_at = 1100 WHERE id = ?
    `,
      )
      .run(originalId);
    operationId(
      second.submitOperation(
        submission({
          requestKey: "newer",
          requestHash: "newer-hash",
          expectedRevision: 1,
        }),
      ),
    );
    expect(first.submitOperation(initial)).toEqual({
      status: "accepted",
      operationId: originalId,
      replayed: true,
    });

    expect(
      observe
        .query("SELECT revision FROM pools WHERE pool_id = 'pool-a'")
        .get(),
    ).toEqual({
      revision: 2,
    });
    expect(
      observe
        .query(
          `
      SELECT id, expected_revision, target_json FROM operations
      WHERE pool_id = 'pool-a' AND request_key = 'initial'
    `,
        )
        .all(),
    ).toEqual([
      { id: originalId, expected_revision: 0, target_json: initial.targetJson },
    ]);
    expect(
      observe.query("SELECT count(*) AS total FROM operations").get(),
    ).toEqual({ total: 2 });
  });
});

test("reports incompatible operations in the addressed pool, including uncertain terminal ones", () => {
  return withStore(({ first, second, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    seedPools(observe);
    addRunner(observe, "one", "pool-a", 1, "app-a");
    addRunner(observe, "two", "pool-a", 2, "app-b");
    const pauseId = operationId(
      first.submitOperation(
        submission({
          runnerId: "one",
          kind: "pause",
          affectsCapacity: false,
        }),
      ),
    );
    expect(
      second.submitOperation(
        submission({
          runnerId: "one",
          requestKey: "replace",
          expectedRevision: 1,
        }),
      ),
    ).toEqual({
      status: "conflict",
      reason: "active_operation",
      currentRevision: 1,
      activeOperationId: pauseId,
    });
    expect(
      second.submitOperation(submission({ poolId: "pool-b", runnerId: "one" })),
    ).toEqual({
      status: "not_found",
      resource: "runner",
    });
    expect(second.submitOperation(submission({ poolId: "unknown" }))).toEqual({
      status: "not_found",
      resource: "pool",
    });
    operationId(second.submitOperation(submission({ poolId: "pool-b" })));

    const replacementId = operationId(
      second.submitOperation(
        submission({
          runnerId: "two",
          requestKey: "replace",
          expectedRevision: 1,
        }),
      ),
    );
    observe
      .query(
        `
      UPDATE operations SET phase = 'needs_attention', finished_at = 1100,
        provider_effect_uncertain = 1 WHERE id = ?
    `,
      )
      .run(replacementId);
    expect(
      first.submitOperation(
        submission({ requestKey: "grow", expectedRevision: 2 }),
      ),
    ).toEqual({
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
    const otherPoolOperationId = operationId(
      first.submitOperation(submission({ poolId: "pool-b" })),
    );

    expect(() =>
      second.submitOperation(submission({ retryOf: otherPoolOperationId })),
    ).toThrow("FOREIGN KEY constraint failed");
    expect(
      observe
        .query("SELECT revision FROM pools WHERE pool_id = 'pool-a'")
        .get(),
    ).toEqual({
      revision: 0,
    });
    expect(
      observe.query("SELECT id FROM operations WHERE pool_id = 'pool-a'").all(),
    ).toEqual([]);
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
      absoluteExpiresAt: 4_105_036_800_457,
      revokedAt: null,
    };
    await first.create(session);
    expect(await second.find(session.tokenHash)).toEqual(session);
    expect(await second.find(rawToken)).toBeNull();
    expect(
      observe
        .query(
          `
      SELECT typeof(token_hash) AS hashType, length(token_hash) AS hashLength,
        typeof(csrf_verifier) AS csrfType, hex(csrf_verifier) AS csrf
      FROM web_sessions
    `,
        )
        .get(),
    ).toEqual({
      hashType: "blob",
      hashLength: 32,
      csrfType: "blob",
      csrf: Buffer.from(session.csrfVerifier, "base64url")
        .toString("hex")
        .toUpperCase(),
    });

    const touchedExpiresAt = session.expiresAt + 86_400_000;
    await second.touch(session.tokenHash, touchedExpiresAt);
    expect(await first.find(session.tokenHash)).toEqual({
      ...session,
      expiresAt: touchedExpiresAt,
    });

    const revokedAt = session.expiresAt - 123;
    await second.revoke(session.tokenHash, revokedAt);
    await first.revoke(session.tokenHash, revokedAt + 1);
    await first.touch(session.tokenHash, touchedExpiresAt + 86_400_000);
    expect(await first.find(session.tokenHash)).toEqual({
      ...session,
      expiresAt: touchedExpiresAt,
      revokedAt,
    });

    const active = {
      ...session,
      tokenHash: Buffer.alloc(32, 10).toString("base64url"),
    };
    const expired = {
      ...session,
      tokenHash: Buffer.alloc(32, 11).toString("base64url"),
      expiresAt: 2,
    };
    await first.create(active);
    await first.create(expired);
    observe.run(
      "UPDATE web_sessions SET expires_at = 2, revoked_at = 1 WHERE revoked_at IS NOT NULL",
    );

    await expect(first.create(active)).rejects.toThrow(
      "UNIQUE constraint failed",
    );
    expect(await second.find(expired.tokenHash)).toEqual(expired);
    expect((await second.find(session.tokenHash))?.revokedAt).toBe(1);

    const latest = {
      ...session,
      tokenHash: Buffer.alloc(32, 12).toString("base64url"),
    };
    await second.create(latest);
    expect(await first.find(expired.tokenHash)).toBeNull();
    expect(await first.find(session.tokenHash)).toBeNull();
    expect(await first.find(active.tokenHash)).toEqual(active);
    expect(await first.find(latest.tokenHash)).toEqual(latest);
    expect(
      observe.query("SELECT COUNT(*) AS total FROM web_sessions").get(),
    ).toEqual({ total: 2 });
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
    observe.run(
      "UPDATE runners SET state = 'deleted', deleted_at = 2000 WHERE runner_id = 'gone'",
    );

    const runner = (runnerId: string, slot: number, appId: string | null) => ({
      runnerId,
      slot,
      plannedName: runnerId,
      appId,
      releaseDigest: "fixture-digest",
      state: "creating",
    });
    const pool = (poolId: string, runners: ReturnType<typeof runner>[]) => ({
      poolId,
      revision: 0,
      routingBackend: "buildkite" as const,
      queueId: "queue-id",
      queueKey: "queue-key",
      region: "DE",
      namePattern: "ci-%d",
      desiredVersion: "0.1.0",
      runners,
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
    observe.run(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (99, 1000)",
    );
    expect(first.applyMigrations(lease)).toBe(true);
    observe.run("DELETE FROM schema_migrations");
    observe.run(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (9, 1000)",
    );
    expect(() => first.applyMigrations(lease)).toThrow(
      "migration history is incompatible",
    );
  });
});

test("upgrades a version 1 store in place and keeps its rows", () => {
  return withStore(({ first, observe }) => {
    const lease = first.claimLease("manager", 100)!;
    // Reproduce a store that a manager from before migration 2 created.
    observe.run(migrations[0]!.sql);
    observe.run(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (1, 500)",
    );
    seedPools(observe);
    addRunner(observe, "existing", "pool-a", 1, "app-a");

    expect(first.applyMigrations(lease)).toBe(true);
    expect(migrationHistory(observe)).toEqual(
      expectedMigrationHistory(1_000, 500),
    );
    expect(
      observe
        .query("SELECT runner_id, telemetry_token_hash FROM runners")
        .all(),
    ).toEqual([{ runner_id: "existing", telemetry_token_hash: null }]);
    expect(
      observe
        .query(
          "SELECT image_namespace, image_name, image_digest FROM pools WHERE pool_id = 'pool-a'",
        )
        .get(),
    ).toEqual({ image_namespace: null, image_name: null, image_digest: null });
    for (const table of [
      "pool_activity",
      "runner_activity",
      "capacity_policy",
      "capacity_reservations",
      "pods",
      "pod_registrations",
    ]) {
      expect(tableExists(observe, table)).toBe(true);
    }
  });
});

test("retains the timeout of a starting runner from a version 10 database", () => {
  return withStore(({ first, observe }) => {
    const lease = first.claimLease("manager", 100)!;
    observe.transaction(() => {
      for (const migration of migrations.filter(
        ({ version }) => version <= 10,
      )) {
        observe.exec(migration.sql);
        observe.run(
          "INSERT INTO schema_migrations (version, applied_at) VALUES (?, 500)",
          [migration.version],
        );
      }
      seedPools(observe);
      addRunner(observe, "old", "pool-a", 1, "app-a");
      addRunner(observe, "unverified", "pool-b", 1, "app-b");
      observe.run("UPDATE runners SET state = 'starting'");
      observe.run(
        "UPDATE runners SET create_request_key = 'old-operation:1' WHERE runner_id = 'old'",
      );
      observe.run(`INSERT INTO operations (
          id, pool_id, request_key, request_hash, expected_revision, kind, affects_capacity, target_json,
          initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline, finished_at, error_code
        ) VALUES ('old-operation', 'pool-a', 'request', 'hash', 0, 'scale', 1, '{"runners":1}',
          'system', 'control-loop', 'fixed', 1, 'needs_attention', 1000, 1000, 1000, 'registration-timeout')`);
    })();

    expect(first.applyMigrations(lease)).toBe(true);
    expect(
      observe
        .query(
          "SELECT runner_id, state, registration_timeout FROM runners ORDER BY runner_id",
        )
        .all(),
    ).toEqual([
      { runner_id: "old", state: "starting", registration_timeout: "scale" },
      {
        runner_id: "unverified",
        state: "starting",
        registration_timeout: null,
      },
    ]);
  });
});

test("migration 22 backfills pre-migration sessions with absolute_expires_at equal to expires_at", () => {
  return withStore(async ({ first, observe }) => {
    const lease = first.claimLease("manager", 100)!;
    const tokenHash = createHash("sha256")
      .update("legacy-session-token")
      .digest("base64url");
    const csrfVerifier = createHash("sha256")
      .update("legacy-csrf-token")
      .digest("base64url");
    const originalExpiresAt = 4_102_444_800_000;
    observe.transaction(() => {
      for (const migration of migrations.filter(
        ({ version }) => version <= 21,
      )) {
        observe.exec(migration.sql);
        observe.run(
          "INSERT INTO schema_migrations (version, applied_at) VALUES (?, 500)",
          [migration.version],
        );
      }
      observe
        .query(
          `
        INSERT INTO web_sessions (token_hash, github_user_id, github_login, csrf_verifier, expires_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, NULL)
      `,
        )
        .run(
          Buffer.from(tokenHash, "base64url"),
          42,
          "legacy-user",
          Buffer.from(csrfVerifier, "base64url"),
          originalExpiresAt,
        );
    })();

    expect(first.applyMigrations(lease)).toBe(true);
    expect(await first.find(tokenHash)).toEqual({
      tokenHash,
      githubUserId: 42,
      login: "legacy-user",
      csrfVerifier,
      expiresAt: originalExpiresAt,
      absoluteExpiresAt: originalExpiresAt,
      revokedAt: null,
    });
  });
});

test("re-opening a SQLite store preserves active sessions and touched expiry across restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "control-store-restart-"));
  const filename = join(directory, "store.sqlite");
  const session = {
    tokenHash: createHash("sha256")
      .update("persisted-token")
      .digest("base64url"),
    githubUserId: 77,
    login: "operator",
    csrfVerifier: createHash("sha256")
      .update("persisted-csrf")
      .digest("base64url"),
    expiresAt: 4_102_444_800_000,
    absoluteExpiresAt: 4_105_036_800_000,
    revokedAt: null,
  };
  const extendedExpiresAt = session.expiresAt + 172_800_000;
  try {
    const first = new SqliteControlStore(filename, () => 1_000, {
      synchronous: "OFF",
    });
    try {
      expect(
        first.applyMigrations(first.claimLease("manager-1", 60_000)!),
      ).toBe(true);
      await first.create(session);
      await first.touch(session.tokenHash, extendedExpiresAt);
    } finally {
      first.close();
    }

    const reopened = new SqliteControlStore(filename, () => 2_000, {
      synchronous: "OFF",
    });
    try {
      expect(await reopened.find(session.tokenHash)).toEqual({
        ...session,
        expiresAt: extendedExpiresAt,
      });
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("pool image pins are complete and contain valid components", () => {
  return withStore(({ first, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    seedPools(observe);

    const digest = `sha256:${"a".repeat(64)}`;
    const pin =
      observe.query(`UPDATE pools SET image_namespace = ?, image_name = ?, image_digest = ?
      WHERE pool_id = 'pool-a'`);
    pin.run("ci", "runner", digest);
    expect(() => pin.run("ci", null, digest)).toThrow(
      "pools_image_pin_complete",
    );
    expect(() => pin.run(null, "runner", digest)).toThrow(
      "pools_image_pin_complete",
    );
    expect(() => pin.run("ci", "runner", null)).toThrow(
      "pools_image_pin_complete",
    );
    // Bind the value so SQLite receives the NUL and trailing bytes.
    expect(() => pin.run("ci\0extra", "runner", digest)).toThrow(
      "pools_image_namespace",
    );
    expect(() => pin.run("ci", "runner\0extra", digest)).toThrow(
      "pools_image_name",
    );
    for (const invalid of [
      `sha256:${"g".repeat(64)}`,
      `sha256:${"A".repeat(64)}`,
      `sha512:${"a".repeat(64)}`,
      `${digest}\0extra`,
    ]) {
      expect(() => pin.run("ci", "runner", invalid)).toThrow(
        "pools_image_digest",
      );
    }
    pin.run(null, null, null);
  });
});

test("activity rows preserve observation times and refresh ownership", () => {
  return withStore(({ first, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    seedPools(observe);
    addRunner(observe, "one", "pool-a", 1, "app-a");
    addRunner(observe, "two", "pool-a", 2, "app-b");
    const refreshId = operationId(
      first.submitOperation(
        submission({ kind: "replace-runner", runnerId: "one" }),
      ),
    );

    const poolActivity = observe.query(`INSERT INTO pool_activity
      (pool_id, generation, state, observed_at, idle_since, snapshot_json) VALUES (?, 0, ?, 10, ?, '{}')`);
    poolActivity.run("pool-a", "idle", 10);
    expect(() => poolActivity.run("pool-b", "active", 5)).toThrow(
      "idle_since IS NULL OR state = 'idle'",
    );
    expect(() => poolActivity.run("pool-b", "idle", 11)).toThrow(
      "idle_since <= observed_at",
    );
    expect(() => poolActivity.run("missing", "idle", 5)).toThrow(
      "FOREIGN KEY constraint failed",
    );

    const runnerActivity =
      observe.query(`INSERT INTO runner_activity (runner_id, generation, last_job_id,
      last_finished_at, refreshed_generation, refresh_operation_id, observed_at) VALUES (?, 3, ?, ?, ?, ?, 10)`);
    runnerActivity.run("one", "job", 10, 3, refreshId);
    expect(() => runnerActivity.run("two", "job", 9, 4, null)).toThrow(
      "refreshed_generation <= generation",
    );
    expect(() => runnerActivity.run("two", "job", null, null, null)).toThrow(
      "last_job_id IS NULL OR last_finished_at IS NOT NULL",
    );
    expect(() => runnerActivity.run("two", null, 11, null, null)).toThrow(
      "last_finished_at <= observed_at",
    );
    expect(() => runnerActivity.run("two", null, 9, 3, refreshId)).toThrow(
      "FOREIGN KEY constraint failed",
    );
    // Buildkite can supply a finish time without its job ID.
    runnerActivity.run("two", null, 9, null, null);
  });
});

test("capacity policy and reservations are recorded against their own scope", () => {
  return withStore(({ first, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    seedPools(observe);
    const operation = operationId(first.submitOperation(submission()));
    const policy =
      observe.query(`INSERT INTO capacity_policy (scope_kind, scope_id, revision, application_quota,
      admin_ceiling, operating_maximum, scaling_json, actor_type, actor_id, changed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'github', '1234', 1)`);
    const scaling =
      '{"mode":"fixed","shutdownQuietMinutes":0,"runnerRefreshMinutes":null}';
    policy.run("fleet", "*", 1, 20, 10, null, null);
    policy.run("pool", "pool-a", 1, null, 6, 6, null);
    policy.run("pool", "pool-a", 2, null, 6, 6, scaling);
    // An Admin ceiling change preserves the Manager's saved maximum and scaling.
    policy.run("pool", "pool-a", 3, null, 4, 6, scaling);
    expect(
      observe
        .query(
          `SELECT admin_ceiling, operating_maximum, scaling_json FROM capacity_policy
      WHERE scope_kind = 'pool' AND scope_id = 'pool-a' ORDER BY revision DESC LIMIT 1`,
        )
        .get(),
    ).toEqual({
      admin_ceiling: 4,
      operating_maximum: 6,
      scaling_json: scaling,
    });

    expect(() => policy.run("pool", "pool-a", 3, null, 4, 6, scaling)).toThrow(
      "UNIQUE constraint failed: capacity_policy",
    );
    expect(() => policy.run("fleet", "pool-a", 2, 20, 10, null, null)).toThrow(
      "scope_id = '*'",
    );
    expect(() => policy.run("fleet", "*", 2, 20, 10, 4, null)).toThrow(
      "operating_maximum IS NULL",
    );
    expect(() => policy.run("pool", "pool-a", 4, 5, 6, 4, scaling)).toThrow(
      "application_quota IS NULL",
    );
    expect(() =>
      policy.run("pool", "pool-a", 4, null, 6, 4, "not json"),
    ).toThrow("json_valid(scaling_json)");
    expect(() => policy.run("pool", "missing", 1, null, 6, 4, scaling)).toThrow(
      "FOREIGN KEY constraint failed",
    );

    const reserve = observe.query(`INSERT INTO capacity_reservations
      (operation_id, scope_kind, scope_id, instances, reserved_at, covered_until, released_at)
      VALUES (?, ?, ?, 1, 10, 20, ?)`);
    reserve.run(operation, "pool", "pool-a", null);
    // A create intent that never creates an app can give back its reservation early.
    reserve.run(operation, "fleet", "*", 15);
    expect(() => reserve.run(operation, "fleet", "wrong", null)).toThrow(
      "scope_id = '*'",
    );
    expect(() => reserve.run(operation, "pool", "pool-b", null)).toThrow(
      "FOREIGN KEY constraint failed",
    );
    expect(() => reserve.run(operation, "pool", "missing", null)).toThrow(
      "FOREIGN KEY constraint failed",
    );
    expect(() => reserve.run("missing-operation", "fleet", "*", null)).toThrow(
      "FOREIGN KEY constraint failed",
    );
  });
});

test("runner tokens and pod registration history enforce identity", () => {
  return withStore(({ first, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    seedPools(observe);
    addRunner(observe, "one", "pool-a", 1, "app-a");
    addRunner(observe, "two", "pool-a", 2, "app-b");

    const setToken = observe.query(
      "UPDATE runners SET telemetry_token_hash = ? WHERE runner_id = ?",
    );
    const digest = Buffer.alloc(32, 0xab);
    setToken.run(digest, "one");
    expect(() => setToken.run(digest, "two")).toThrow(
      "UNIQUE constraint failed: runners.telemetry_token_hash",
    );
    expect(() => setToken.run(Buffer.from([0xab]), "two")).toThrow(
      "length(telemetry_token_hash) = 32",
    );

    const pod =
      observe.query(`INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, 'DE', 1, 2)`);
    pod.run("pod-1", "one", "app-a");
    expect(() => pod.run("pod-2", "one", "app-b")).toThrow(
      "FOREIGN KEY constraint failed",
    );
    expect(() => pod.run("pod-2", "missing", "app-a")).toThrow(
      "FOREIGN KEY constraint failed",
    );

    const register = observe.query(`INSERT INTO pod_registrations
      (pod_id, agent_id, agent_name, first_seen_at, last_seen_at) VALUES ('pod-1', ?, ?, ?, ?)`);
    register.run("agent-1", "ci-01", 1, 2);
    register.run("agent-2", "ci-02", 3, 4);
    expect(() => register.run("agent-1", "ci-01", 1, 2)).toThrow(
      "UNIQUE constraint failed: pod_registrations",
    );
    expect(() => register.run("agent-3", "ci-03", 5, 4)).toThrow(
      "last_seen_at >= first_seen_at",
    );
    expect(
      observe
        .query(
          "SELECT agent_name FROM pod_registrations ORDER BY first_seen_at",
        )
        .all(),
    ).toEqual([{ agent_name: "ci-01" }, { agent_name: "ci-02" }]);
  });
});

test("a statement given a parameter it doesn't use is refused, as Bunny Database refuses it", async () => {
  await withStore(async ({ first }) => {
    expect(
      await first.runBatch([{ sql: "SELECT $a AS a", args: { $a: 1 } }]),
    ).toEqual([[{ a: 1 }]]);
    await expect(
      first.runBatch([{ sql: "SELECT $a AS a", args: { $a: 1, $ab: 2 } }]),
    ).rejects.toThrow("no parameter $ab");
    // A name inside a string or a comment isn't a parameter; SQLite's extended names are.
    await expect(
      first.runBatch([{ sql: "SELECT '$b' AS a -- $c", args: { $b: 1 } }]),
    ).rejects.toThrow("no parameter $b");
    await expect(
      first.runBatch([{ sql: "SELECT 1 AS a /* $c */", args: { $c: 1 } }]),
    ).rejects.toThrow("no parameter $c");
    expect(
      await first.runBatch([
        {
          sql: "SELECT $scope::name(tag) AS a",
          args: { "$scope::name(tag)": 3 },
        },
      ]),
    ).toEqual([[{ a: 3 }]]);
  });
});

test("migration 019 creates composite hot-query indexes and parameterNames evicts oldest key only", () => {
  return withStore(({ first, observe }) => {
    expect(first.applyMigrations(first.claimLease("manager", 100)!)).toBe(true);
    const indexes = new Set(
      (
        observe
          .query("SELECT name FROM sqlite_schema WHERE type = 'index'")
          .all() as Array<{ name: string }>
      ).map(({ name }) => name),
    );
    for (const expected of [
      "metric_buckets_usage",
      "capacity_policy_changed",
      "budget_events_occurred",
      "pool_events_occurred",
      "pods_runner_seen",
    ]) {
      expect(indexes.has(expected)).toBe(true);
    }

    const prefix = `SELECT $p FROM t_${crypto.randomUUID().replaceAll("-", "")}_`;
    const firstSql = `${prefix}0`;
    const firstSet = parameterNames(firstSql);
    let recentSql = "";
    let recentSet: Set<string> | null = null;
    for (let i = 1; i <= 520; i++) {
      const sql = `${prefix}${i}`;
      const parsed = parameterNames(sql);
      if (i === 510) {
        recentSql = sql;
        recentSet = parsed;
      }
    }
    // Single-entry eviction keeps recent entries cached while evicting the oldest.
    expect(parameterNames(recentSql)).toBe(recentSet!);
    expect(parameterNames(firstSql)).not.toBe(firstSet);
  });
});

test("recordJobResources throttles 400-day pruning to once per hour per store", () => {
  return withStore(async ({ first, observe }) => {
    const lease = first.claimLease("manager", 100)!;
    first.applyMigrations(lease);
    seedPools(observe);
    addRunner(observe, "one", "pool-a", 1, "app-a");
    const day = 86_400_000;
    const base = 500 * day;
    const job = (id: string, reportedAt: number) => ({
      jobId: id,
      runnerId: "one",
      poolId: "pool-a",
      podId: "pod-1",
      startedAt: 1,
      finishedAt: 2,
      peakMemoryBytes: 100,
      cpuSeconds: 1,
      diskGrowthBytes: 0,
      oomKills: 0,
      throttledSeconds: 0,
      checkoutSeconds: 0,
      artifactSeconds: 0,
      reportedAt,
    });
    const deleteCounts: number[] = [];
    const tracked = {
      runBatch(statements: Parameters<typeof first.runBatch>[0]) {
        deleteCounts.push(
          statements.filter(({ sql }) =>
            sql.startsWith("DELETE FROM job_resources"),
          ).length,
        );
        return first.runBatch(statements);
      },
    };
    const id1 = "00000000-0000-4000-8000-000000000001";
    const id2 = "00000000-0000-4000-8000-000000000002";
    const id3 = "00000000-0000-4000-8000-000000000003";
    const idOld = "00000000-0000-4000-8000-000000000099";
    observe.run(`INSERT INTO job_resources (job_id, runner_id, pool_id, pod_id, started_at, finished_at, reported_at)
      VALUES ('${idOld}', 'one', 'pool-a', 'pod-1', 1, 2, ${base - 401 * day})`);
    await recordJobResources(tracked, [job(id1, base)], base);
    await recordJobResources(tracked, [job(id2, base + 60_000)], base + 60_000);
    await recordJobResources(
      tracked,
      [job(id3, base + 60 * 60_000)],
      base + 60 * 60_000,
    );
    expect(deleteCounts).toEqual([1, 0, 1]);
    expect(
      observe.query("SELECT job_id FROM job_resources ORDER BY job_id").all(),
    ).toEqual([{ job_id: id1 }, { job_id: id2 }, { job_id: id3 }]);
  });
});

test("saveRateCard and retireRateCard preserve full history and audit events, and syncBuiltinRateCard records updates once", () => {
  return withStore(async ({ first, observe }) => {
    const lease = first.claimLease("manager", 100)!;
    first.applyMigrations(lease);
    const hour = 3_600_000;

    // Adding a custom card records a rate-card-added event and leaves history empty.
    const added = await saveRateCard(first, {
      effectiveFrom: hour,
      cpuCoreHour: 25_000,
      ramBlockHour: 400,
      egressGb: 15_000,
      actorId: "42",
      changedAt: 10_000,
    });
    expect(added).toEqual({ action: "added", replaced: [] });
    expect(await readRateCards(first)).toHaveLength(1);
    expect(await readRateCardHistory(first)).toEqual([]);

    // A plain add at an existing effectiveFrom conflicts instead of silently overwriting.
    const conflict = await saveRateCard(first, {
      effectiveFrom: hour,
      cpuCoreHour: 30_000,
      ramBlockHour: 500,
      egressGb: 20_000,
      actorId: "43",
      changedAt: 15_000,
    });
    expect(conflict).toEqual({ action: "conflict", replaced: [] });
    expect(await readRateCards(first)).toEqual([
      {
        effectiveFrom: hour,
        cpuCoreHour: 25_000,
        ramBlockHour: 400,
        egressGb: 15_000,
        actorId: "42",
        changedAt: 10_000,
      },
    ]);

    // Replacing with an explicit replaceEffectiveFrom archives the old card with status='replaced' and writes rate-card-replaced.
    const replaced = await saveRateCard(
      first,
      {
        effectiveFrom: hour,
        cpuCoreHour: 30_000,
        ramBlockHour: 500,
        egressGb: 20_000,
        actorId: "43",
        changedAt: 20_000,
      },
      { replaceEffectiveFrom: hour },
    );
    expect(replaced.action).toBe("replaced");
    expect(replaced.replaced).toEqual([
      {
        effectiveFrom: hour,
        cpuCoreHour: 25_000,
        ramBlockHour: 400,
        egressGb: 15_000,
        actorId: "42",
        changedAt: 10_000,
      },
    ]);
    expect(await readRateCards(first)).toEqual([
      {
        effectiveFrom: hour,
        cpuCoreHour: 30_000,
        ramBlockHour: 500,
        egressGb: 20_000,
        actorId: "43",
        changedAt: 20_000,
      },
    ]);

    // Replacing a nonexistent target also returns conflict without touching existing cards.
    expect(
      await saveRateCard(
        first,
        {
          effectiveFrom: hour * 2,
          cpuCoreHour: 30_000,
          ramBlockHour: 500,
          egressGb: 20_000,
          actorId: "43",
          changedAt: 25_000,
        },
        { replaceEffectiveFrom: hour * 9 },
      ),
    ).toEqual({ action: "conflict", replaced: [] });

    // Retiring removes the active card, archives it with status='retired', and records rate-card-retired.
    const retired = await retireRateCard(first, {
      effectiveFrom: hour,
      actorId: "44",
      now: 30_000,
    });
    expect(retired).toMatchObject({ effectiveFrom: hour, cpuCoreHour: 30_000 });
    expect(await readRateCards(first)).toEqual([]);
    expect(
      await retireRateCard(first, {
        effectiveFrom: hour,
        actorId: "44",
        now: 31_000,
      }),
    ).toBeNull();

    const history = await readRateCardHistory(first);
    expect(history).toMatchObject([
      {
        effectiveFrom: hour,
        cpuCoreHour: 30_000,
        status: "retired",
        retiredAt: 30_000,
        retiredBy: "44",
      },
      {
        effectiveFrom: hour,
        cpuCoreHour: 25_000,
        status: "replaced",
        retiredAt: 20_000,
        retiredBy: "43",
      },
    ]);

    // Syncing built-in default rate card initializes quietly, stays quiet on unchanged restarts, and audits real changes once.
    const v1 = {
      id: "bunny-default" as const,
      cpuCoreHour: 20_000,
      ramBlockHour: 313,
      egressGb: 10_000,
      updatedAt: "2026-04-01",
      source: "https://bunny.net/docs/magic-containers/pricing",
    };
    expect(await syncBuiltinRateCard(first, v1, 40_000)).toEqual({
      status: "initialized",
    });
    expect(await syncBuiltinRateCard(first, v1, 45_000)).toEqual({
      status: "unchanged",
    });

    const v2 = { ...v1, cpuCoreHour: 22_000, updatedAt: "2026-06-01" };
    const updated = await syncBuiltinRateCard(first, v2, 50_000);
    expect(updated).toEqual({ status: "updated", previous: v1 });
    expect(await syncBuiltinRateCard(first, v2, 55_000)).toEqual({
      status: "unchanged",
    });

    const events = observe
      .query(
        "SELECT kind, actor_type AS actorType, actor_id AS actorId FROM rate_card_events ORDER BY rowid",
      )
      .all();
    expect(events).toEqual([
      { kind: "rate-card-added", actorType: "github", actorId: "42" },
      { kind: "rate-card-replaced", actorType: "github", actorId: "43" },
      { kind: "rate-card-retired", actorType: "github", actorId: "44" },
      {
        kind: "default-rate-card-updated",
        actorType: "system",
        actorId: "manager",
      },
    ]);
  });
});

test("migration 024 backfills size_label on runners, analytics_jobs, and analytics_samples and reports unconfigured history as Unknown", () => {
  return withStore(async ({ first, observe }) => {
    const lease = first.claimLease("manager", 10_000)!;
    // Apply migrations 1..23 directly so we can seed pre-024 historical rows.
    for (const entry of migrations.filter((m) => m.version < 24)) {
      observe.run(entry.sql);
      observe.run(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
        [entry.version, 1_000],
      );
    }
    seedPools(observe);

    const insertRunner = observe.query(`
      INSERT INTO runners (
        runner_id, pool_id, slot, planned_name, app_id, release_digest, release_version,
        state, create_request_key, created_at, resource_limits_json
      ) VALUES (?, 'pool-a', ?, ?, ?, 'sha256:${"a".repeat(64)}', '0.1.0', 'ready', ?, 1000, ?)
    `);
    insertRunner.run(
      "r-slim",
      1,
      "ci-1",
      "app-1",
      "k1",
      JSON.stringify({ cpuMillis: 1_000, memoryMiB: 5_120 }),
    );
    insertRunner.run(
      "r-std",
      2,
      "ci-2",
      "app-2",
      "k2",
      JSON.stringify({ cpuMillis: 2_000, memoryMiB: 8_192 }),
    );
    insertRunner.run(
      "r-std-2",
      8,
      "ci-8",
      "app-8",
      "k8",
      JSON.stringify({ cpuMillis: 2_000, memoryMiB: 8_192 }),
    );
    insertRunner.run(
      "r-large",
      3,
      "ci-3",
      "app-3",
      "k3",
      JSON.stringify({ cpuMillis: 4_000, memoryMiB: 16_384 }),
    );
    insertRunner.run(
      "r-xl",
      4,
      "ci-4",
      "app-4",
      "k4",
      JSON.stringify({ cpuMillis: 8_000, memoryMiB: 32_768 }),
    );
    insertRunner.run(
      "r-custom",
      5,
      "ci-5",
      "app-5",
      "k5",
      JSON.stringify({ cpuMillis: 1_250, memoryMiB: 512 }),
    );
    insertRunner.run(
      "r-legacy-cores",
      6,
      "ci-6",
      "app-6",
      "k6",
      JSON.stringify({ cpuCores: 3, memoryMiB: 6_144 }),
    );
    insertRunner.run("r-null", 7, "ci-7", "app-7", "k7", null);

    const slot = 300_000;
    observe.run(`
      INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, started_at, finished_at, outcome)
      VALUES
        ('j-std', 'r-std', 'pool-a', 'DE', 300000, 360000, 'passed'),
        ('j-null', 'r-null', 'pool-a', 'DE', 300000, 360000, 'passed')
    `);
    observe.run(
      `
      INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json)
      VALUES
        ('pool-a', ?, ?, 'DE', ?),
        ('pool-a', ?, ?, 'DE', ?),
        ('pool-a', ?, ?, 'DE', ?),
        ('pool-a', ?, ?, 'DE', ?),
        ('pool-a', ?, ?, 'DE', ?),
        ('pool-a', ?, ?, 'DE', ?)
    `,
      [
        slot,
        slot + 10_000,
        JSON.stringify([
          { runnerId: "r-std", activity: "idle", state: "ready" },
        ]),
        slot + 300_000,
        slot + 310_000,
        JSON.stringify([
          { runnerId: "r-null", activity: "idle", state: "ready" },
        ]),
        slot + 600_000,
        slot + 610_000,
        JSON.stringify([
          { runnerId: "r-std", activity: "idle", state: "ready" },
          { runnerId: "r-std-2", activity: "busy", state: "ready" },
        ]),
        slot + 900_000,
        slot + 910_000,
        JSON.stringify([
          { runnerId: "r-slim", activity: "idle", state: "ready" },
          { runnerId: "r-std", activity: "busy", state: "ready" },
        ]),
        slot + 1_200_000,
        slot + 1_210_000,
        JSON.stringify([
          { runnerId: "r-std", activity: "idle", state: "ready" },
          { runnerId: "r-null", activity: "busy", state: "ready" },
        ]),
        slot + 1_500_000,
        slot + 1_510_000,
        "[]",
      ],
    );

    // Now apply migration 024 via the normal migration path.
    expect(first.applyMigrations(lease)).toBe(true);

    const runnerLabels = observe
      .query(
        "SELECT runner_id AS id, size_label AS label FROM runners ORDER BY slot",
      )
      .all();
    expect(runnerLabels).toEqual([
      { id: "r-slim", label: "Slim · 1 vCPU / 5 GiB" },
      { id: "r-std", label: "Standard · 2 vCPU / 8 GiB" },
      { id: "r-large", label: "Large · 4 vCPU / 16 GiB" },
      { id: "r-xl", label: "XL · 8 vCPU / 32 GiB" },
      { id: "r-custom", label: "Custom · 1.25 vCPU / 512 MiB" },
      { id: "r-legacy-cores", label: "Custom · 3 vCPU / 6 GiB" },
      { id: "r-null", label: null },
      { id: "r-std-2", label: "Standard · 2 vCPU / 8 GiB" },
    ]);

    const jobLabels = observe
      .query(
        "SELECT job_id AS id, size_label AS label FROM analytics_jobs ORDER BY job_id",
      )
      .all();
    expect(jobLabels).toEqual([
      { id: "j-null", label: null },
      { id: "j-std", label: "Standard · 2 vCPU / 8 GiB" },
    ]);

    const sampleLabels = observe
      .query(
        "SELECT slot, size_label AS label FROM analytics_samples ORDER BY slot",
      )
      .all();
    expect(sampleLabels).toEqual([
      { slot, label: "Standard · 2 vCPU / 8 GiB" },
      { slot: slot + 300_000, label: null },
      { slot: slot + 600_000, label: "Standard · 2 vCPU / 8 GiB" },
      { slot: slot + 900_000, label: null },
      { slot: slot + 1_200_000, label: null },
      { slot: slot + 1_500_000, label: null },
    ]);

    // Sample-backed analytics resolve each runner's own size across single, multi-runner,
    // mixed-size, and mixed labelled+unlabelled samples (never mislabeling r-null as Standard).
    const sampleRunnersBySize = await readAnalyticsValues(
      first,
      { pools: "*", group: "size", filters: {} },
      {
        from: slot,
        to: slot + 1_800_000,
        bucketMilliseconds: 300_000,
        readTier: "five-minute",
        native: true,
        now: slot + 1_800_000,
      },
      "runners",
    );
    expect(
      sampleRunnersBySize
        .map(({ id, at, value }) => [id, at, value])
        .sort(
          (a, b) =>
            Number(a[1]) - Number(b[1]) ||
            String(a[0]).localeCompare(String(b[0])),
        ),
    ).toEqual([
      ["Standard · 2 vCPU / 8 GiB", slot, 1],
      ["Unknown", slot + 300_000, 1],
      ["Standard · 2 vCPU / 8 GiB", slot + 600_000, 2],
      ["Slim · 1 vCPU / 5 GiB", slot + 900_000, 1],
      ["Standard · 2 vCPU / 8 GiB", slot + 900_000, 1],
      ["Standard · 2 vCPU / 8 GiB", slot + 1_200_000, 1],
      ["Unknown", slot + 1_200_000, 1],
      ["Unknown", slot + 1_500_000, 0],
    ]);

    // Live recordObservation obeys the same invariant: a mixed labelled + unlabelled sample keeps size_label NULL.
    await recordObservation(first, lease, {
      poolId: "pool-a",
      activity: {
        generation: 1,
        state: "active",
        observedAt: slot + 1_810_000,
        idleSince: null,
      },
      snapshot: {},
      runners: [],
      analytics: {
        region: "DE",
        runners: [
          {
            runnerId: "r-std",
            activity: "idle",
            region: "DE",
            state: "ready",
            sizeLabel: "Standard · 2 vCPU / 8 GiB",
          },
          {
            runnerId: "r-null",
            activity: "busy",
            region: "DE",
            state: "ready",
            sizeLabel: null,
          },
        ],
      },
    });
    expect(
      observe
        .query(
          "SELECT size_label AS label FROM analytics_samples WHERE slot = ?",
        )
        .get(slot + 1_800_000),
    ).toEqual({ label: null });

    // Analytics & usage queries report NULL historical size_label as 'Unknown' (never 'Default').
    const analyticsSizes = await readAnalyticsValues(
      first,
      { pools: "*", group: "size", filters: {} },
      {
        from: slot,
        to: slot + 600_000,
        bucketMilliseconds: 300_000,
        readTier: "five-minute",
        native: true,
        now: slot + 600_000,
      },
      "passed",
    );
    expect(analyticsSizes.map(({ id, value }) => [id, value]).sort()).toEqual([
      ["Standard · 2 vCPU / 8 GiB", 1],
      ["Unknown", 1],
    ]);

    const usageInputs = await readUsagePeriodInputs(first, {
      poolIds: "*",
      from: slot,
      end: slot + 600_000,
      now: slot + 600_000,
    });
    expect(
      usageInputs.jobs.map(({ size, jobs }) => [size, jobs]).sort(),
    ).toEqual([
      ["Standard · 2 vCPU / 8 GiB", 1],
      ["Unknown", 1],
    ]);
  });
});

test("migration 042 moves toolchain variant pools onto the shared image and drops pools.image_variant", () => {
  return withStore(async ({ first, observe }) => {
    const lease = first.claimLease("manager", 10_000)!;
    const previous = migrations.filter(({ version }) => version < 42);
    for (const migration of previous) {
      observe.exec(migration.sql);
      observe.run("INSERT INTO schema_migrations VALUES (?, 1000)", [
        migration.version,
      ]);
    }
    const digest = `sha256:${"a".repeat(64)}`;
    seedPools(observe);
    observe.run(
      "UPDATE pools SET image_namespace = 'jatmn', image_name = 'runner', image_digest = ?",
      [digest],
    );
    observe.run(
      "UPDATE pools SET image_variant = 'rust' WHERE pool_id = 'pool-b'",
    );
    // A runner the variant tag started, and one already on the shared image.
    addRunner(observe, "variant", "pool-b", 1, "app-b");
    observe.run(
      "UPDATE runners SET release_digest = 'tag:0.1.0-rust', state = 'ready' WHERE runner_id = 'variant'",
    );
    addRunner(observe, "shared", "pool-a", 1, "app-a");
    observe.run(
      "UPDATE runners SET release_digest = ?, state = 'ready' WHERE runner_id = 'shared'",
      [digest],
    );

    expect(first.applyMigrations(lease)).toBe(true);
    const columns = observe
      .query<{ name: string }, []>(
        "SELECT name FROM pragma_table_info('pools')",
      )
      .all()
      .map(({ name }) => name);
    expect(columns).not.toContain("image_variant");
    expect(
      observe
        .query(
          "SELECT pool_id, desired_version, image_digest FROM pools ORDER BY pool_id",
        )
        .all(),
    ).toEqual([
      { pool_id: "pool-a", desired_version: "0.1.0", image_digest: digest },
      { pool_id: "pool-b", desired_version: "0.1.0", image_digest: digest },
    ]);
    expect(first.listPools(["pool-b"])[0]).not.toHaveProperty("imageVariant");
    expect(await readPoolConfiguration(first, "pool-b")).not.toHaveProperty(
      "imageVariant",
    );
    // The variant pool's runner is outdated, so the next upgrade replaces it
    // with the pool's pinned release of the shared image.
    const releases = await readPoolReleases(first, ["pool-a", "pool-b"]);
    expect(
      releases.map(({ poolId, digest: pin, runners, outdated }) => ({
        poolId,
        pin,
        runners,
        outdated,
      })),
    ).toEqual([
      { poolId: "pool-a", pin: digest, runners: 1, outdated: 0 },
      { poolId: "pool-b", pin: digest, runners: 1, outdated: 1 },
    ]);
  });
});

function githubJob(id: number, run: number, labels: string[]) {
  return recordJob({
    id,
    repository: 2,
    installation: 20,
    run,
    attempt: 1,
    createdAt: 1000 + id,
    statusAt: 1000,
    labels,
    status: "queued",
    conclusion: null,
    runnerName: null,
  });
}

// Later migrations add columns today's recordJob writes, so insert the
// queued job the way the schema before migration 045 stores it.
function githubJobBefore045(id: number, run: number, labels: string[]) {
  return {
    sql: `INSERT INTO github_jobs (job_id, repository_id, installation_id, run_id, run_attempt, created_at,
        labels, status, status_at, received_at)
      VALUES ($id, 2, 20, $run, 1, $created, $labels, 'queued', 1000, 1000)`,
    args: {
      $id: id,
      $run: run,
      $created: 1000 + id,
      $labels: JSON.stringify(labels),
    },
  };
}

test("migration 045 routes and offers reserved issue labels without weakening overlap holds", () => {
  return withStore(async ({ first, observe }) => {
    const lease = first.claimLease("manager", 10_000);
    if (!lease) throw new Error("Expected the manager lease");
    for (const migration of migrations.filter(({ version }) => version < 45)) {
      observe.exec(migration.sql);
      observe.run("INSERT INTO schema_migrations VALUES (?, 1000)", [
        migration.version,
      ]);
    }
    seedPools(observe);
    observe.run("UPDATE pools SET routing_backend = 'shared'");
    observe.run(
      "INSERT INTO github_installations VALUES (20, 'team', 'Organization', NULL)",
    );
    observe.run(
      "INSERT INTO github_repositories (repository_id, installation_id, full_name, private, enabled) VALUES (2, 20, 'team/app', 0, 1)",
    );
    // A route saved before the label was reserved must not stand in for gpu.
    observe.run(
      `UPDATE pool_label_route_settings SET position = 1, labels_json = '["linux","magickites-issue-7"]'
       WHERE pool_id = 'pool-b'`,
    );
    const base = ["self-hosted", "linux", "x64", "magickites"];
    await first.runBatch([
      githubJobBefore045(1, 1, [...base, "MagicKites-Issue-7"]),
      githubJobBefore045(2, 2, base),
      githubJobBefore045(3, 3, ["linux", "gpu", "magickites-issue-7"]),
      githubJobBefore045(4, 4, [...base, "magickites-issue-8"]),
    ]);
    const routes = () =>
      observe
        .query(
          "SELECT job_id, pool_id, matched_labels FROM github_open_routes ORDER BY job_id",
        )
        .all();
    expect(routes()).toEqual([
      { job_id: 1, pool_id: null, matched_labels: "[]" },
      { job_id: 2, pool_id: "pool-a", matched_labels: JSON.stringify(base) },
      { job_id: 3, pool_id: null, matched_labels: "[]" },
      { job_id: 4, pool_id: null, matched_labels: "[]" },
    ]);

    expect(first.applyMigrations(lease)).toBe(true);
    expect(routes()).toEqual([
      {
        job_id: 1,
        pool_id: "pool-a",
        matched_labels: JSON.stringify([...base, "magickites-issue-7"]),
      },
      { job_id: 2, pool_id: "pool-a", matched_labels: JSON.stringify(base) },
      { job_id: 3, pool_id: null, matched_labels: '["magickites-issue-7"]' },
      {
        job_id: 4,
        pool_id: "pool-a",
        matched_labels: JSON.stringify([...base, "magickites-issue-8"]),
      },
    ]);
    expect(
      routeChanges({
        poolId: "pool-a",
        poolRevision: 0,
        position: 1,
        labelSets: [["linux", "MagicKites-Issue-7"]],
        repositories: [],
      }),
    ).toBeNull();

    const dispatch = (forks: Record<number, [string, number | null]>) => {
      for (const [id, [event, fork]] of Object.entries(forks))
        observe.run(
          "UPDATE github_jobs SET event = ?, evidence_event = ?, is_fork = ? WHERE job_id = ?",
          [event, event, fork, Number(id)],
        );
      return observe
        .query(
          `SELECT job_id, p.policy_result, d.allowed FROM github_dispatch d JOIN github_policy p USING (job_id)
           WHERE job_id IN (1, 2, 4) ORDER BY job_id`,
        )
        .all();
    };
    // A held comment job asks for a label the manual job's runner never offers.
    expect(
      dispatch({
        1: ["issue_comment", 1],
        2: ["workflow_dispatch", 0],
        4: ["issue_comment", 0],
      }),
    ).toEqual([
      { job_id: 1, policy_result: "blocked-fork", allowed: 0 },
      { job_id: 2, policy_result: "allowed", allowed: 1 },
      { job_id: 4, policy_result: "allowed", allowed: 1 },
    ]);
    // GitHub could give a comment job's runner to a held job asking for a subset.
    expect(
      dispatch({
        1: ["issue_comment", 0],
        2: ["workflow_dispatch", null],
        4: ["issue_comment", 0],
      }),
    ).toEqual([
      { job_id: 1, policy_result: "allowed", allowed: 0 },
      { job_id: 2, policy_result: "blocked-fork", allowed: 0 },
      { job_id: 4, policy_result: "allowed", allowed: 0 },
    ]);
    observe.run("UPDATE github_jobs SET status = 'completed' WHERE job_id = 2");
    expect(dispatch({})).toEqual([
      { job_id: 1, policy_result: "allowed", allowed: 1 },
      { job_id: 4, policy_result: "allowed", allowed: 1 },
    ]);
    // The issue label counts toward GitHub's 100-label registration limit.
    const labels = Array.from({ length: 99 }, (_, i) => `label-${i}`);
    const limit = (size: number) => {
      observe.run(
        "UPDATE pool_label_route_settings SET labels_json = ? WHERE pool_id = 'pool-a'",
        [JSON.stringify(labels.slice(0, size))],
      );
      observe.run("UPDATE github_jobs SET labels = ? WHERE job_id = 1", [
        JSON.stringify([...labels.slice(0, size), "magickites-issue-7"]),
      ]);
      return observe
        .query("SELECT allowed FROM github_dispatch WHERE job_id = 1")
        .get();
    };
    expect(limit(99)).toEqual({ allowed: 1 });
    labels.push("one-too-many");
    expect(limit(100)).toEqual({ allowed: 0 });
  });
});

test("comment evidence is shared only with jobs requesting the same issue label", () => {
  return withStore(async ({ first, observe }) => {
    const lease = first.claimLease("manager", 10_000);
    if (!lease) throw new Error("Expected the manager lease");
    first.applyMigrations(lease);
    observe.run(
      "INSERT INTO github_installations VALUES (20, 'team', 'Organization', NULL)",
    );
    observe.run(
      "INSERT INTO github_repositories (repository_id, installation_id, full_name, private, enabled) VALUES (2, 20, 'team/app', 0, 1)",
    );
    await first.runBatch([
      githubJob(51, 5, ["self-hosted", "MagicKites-Issue-7"]),
      githubJob(52, 5, ["self-hosted", "magickites-issue-8"]),
      githubJob(53, 5, ["self-hosted"]),
      githubJob(54, 5, [
        "self-hosted",
        "magickites-issue-7",
        "magickites-issue-8",
      ]),
      githubJob(55, 5, ["self-hosted", "magickites-issue-07"]),
    ]);
    const reserved = await first.runBatch(Array(5).fill(nextJob));
    const keys = Object.fromEntries(
      reserved.map(([row]) => [row?.job_id, row?.issue_key]),
    );
    expect(keys).toEqual({
      51: "magickites-issue-7",
      52: "magickites-issue-8",
      53: null,
      54: "*",
      55: "magickites-issue-07",
    });
    expect(Object.values(keys).map(issueTarget)).toEqual([
      7,
      8,
      null,
      null,
      null,
    ]);
    await first.runBatch([
      completeRun(2, 20, 51, 5, {
        event: "issue_comment",
        actor: "owner",
        triggeringActor: "owner",
        attempt: 1,
        createdAt: 1000,
        issueKey: "magickites-issue-7",
        evidence: { actor: "owner", association: "OWNER", fork: false },
      }),
    ]);
    // A later job for the same label reuses the evidence. Others look it up.
    await first.runBatch([
      githubJob(56, 5, ["self-hosted", "MAGICKITES-ISSUE-7"]),
      githubJob(57, 5, ["self-hosted"]),
      githubJob(58, 5, ["self-hosted", "magickites-issue-8"]),
    ]);
    const rows = () =>
      observe
        .query(
          "SELECT job_id, event, is_fork, evidence_event, lookup_at IS NOT NULL AS pending FROM github_jobs ORDER BY job_id",
        )
        .all();
    const unchecked = {
      event: null,
      is_fork: null,
      evidence_event: null,
      pending: 1,
    };
    const checked = {
      event: "issue_comment",
      is_fork: 0,
      evidence_event: "issue_comment",
      pending: 0,
    };
    expect(rows()).toEqual([
      { job_id: 51, ...checked },
      { job_id: 52, ...unchecked },
      { job_id: 53, ...unchecked },
      { job_id: 54, ...unchecked },
      { job_id: 55, ...unchecked },
      { job_id: 56, ...checked },
      { job_id: 57, ...unchecked },
      { job_id: 58, ...unchecked },
    ]);
    // Without the label, comment evidence covers every unlabeled sibling.
    await first.runBatch([
      completeRun(2, 20, 53, 5, {
        event: "issue_comment",
        actor: "owner",
        triggeringActor: "owner",
        attempt: 1,
        createdAt: 1000,
        issueKey: null,
        evidence: { actor: "owner", association: "OWNER", fork: null },
      }),
    ]);
    expect(
      observe
        .query(
          "SELECT job_id FROM github_jobs WHERE evidence_event IS NOT NULL ORDER BY job_id",
        )
        .all(),
    ).toEqual([{ job_id: 51 }, { job_id: 53 }, { job_id: 56 }, { job_id: 57 }]);
    for (const issueTargetValue of [
      ["magickites-issue-999999999999999", 999_999_999_999_999],
      ["magickites-issue-1000000000000000", null],
      ["magickites-issue-", null],
      ["magickites-issue-+7", null],
      ["magickites-issue-7 ", null],
      ["magickites-issue-0", null],
      [7, null],
    ] as const)
      expect(issueTarget(issueTargetValue[0])).toBe(issueTargetValue[1]);
  });
});

test("pool routing rebuild checks foreign keys before commit and preserves existing settings and dependents", () => {
  return withStore(async ({ first, observe }) => {
    const lease = first.claimLease("manager", 10_000)!;
    const previous = migrations.filter(({ version }) => version < 29);
    for (const migration of previous) {
      observe.exec(migration.sql);
      observe.run("INSERT INTO schema_migrations VALUES (?, 1000)", [
        migration.version,
      ]);
    }
    seedPools(observe);
    observe.run(
      "UPDATE pools SET image_variant = 'rust', revision = 5, encrypted_agent_token = x'0000FF' WHERE pool_id = 'pool-b'",
    );
    addRunner(observe, "one", "pool-a", 1, "app-a");
    observe.run(`INSERT INTO operations (id, pool_id, runner_id, request_key, request_hash, expected_revision,
      kind, affects_capacity, target_json, initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline)
      VALUES ('op', 'pool-a', 'one', 'req', 'hash', 0, 'replace-runner', 1, '{}', 'github', '1', 'test', 0, 'inspect', 1, 2)`);
    observe.run(
      `INSERT INTO pool_releases (pool_id, revision, version, digest, reduced_capacity, actor_id, changed_at)
      VALUES ('pool-b', 5, '0.1.0', ?, 0, '1', 1000)`,
      ["sha256:" + "a".repeat(64)],
    );
    const read = (table: string) =>
      observe
        .query<Record<string, unknown>, []>(
          `SELECT * FROM ${table} ORDER BY rowid`,
        )
        .all();
    observe.run(`INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, started_at, finished_at, outcome)
      VALUES ('prior', 'one', 'pool-a', 'DE', 100, 200, 'passed')`);
    const schema = () =>
      observe
        .query<{ name: string; sql: string | null }, []>(
          "SELECT name, sql FROM sqlite_schema WHERE type IN ('index', 'trigger') ORDER BY name",
        )
        .all();
    const pools = read("pools");
    const before = schema();
    const children = () => ["runners", "operations", "pool_releases"].map(read);
    const history = children();
    // A pre-existing dangling reference forces the final validation to fail after the swap.
    observe.exec(
      "PRAGMA foreign_keys = OFF; UPDATE runners SET pool_id = 'missing'; PRAGMA foreign_keys = ON",
    );
    expect(() => first.applyMigrations(lease)).toThrow();
    expect(read("pools")).toEqual(pools);
    expect(tableExists(observe, "pools_new")).toBe(false);
    expect(schema()).toEqual(before);
    expect(migrationHistory(observe)).toHaveLength(previous.length);
    observe.run("UPDATE runners SET pool_id = 'pool-a'");
    expect(first.applyMigrations(lease)).toBe(true);
    expect(read("pools")).toEqual(
      pools.map(({ image_variant: _removed, ...row }) => ({
        ...row,
        routing_backend: "buildkite",
        legacy_image_pin: null,
        strict_fifo: 0,
        fork_policy: null,
        priority_enabled: 0,
        honor_buildkite_priority: 0,
        priority_aging_minutes: null,
        config_revision: 0,
        delete_requested_at: null,
        delete_requested_by: null,
        additional_regions_json: "[]",
      })),
    );
    history[0] = history[0]!.map((row) => ({
      ...row,
      supervised: 0,
      supervisor_seen_at: null,
      supervisor_pause_note: null,
      supervisor_paused_at: null,
      supervisor_pause_minutes: null,
      config_revision: 0,
      volume_gb: null,
      volume_end_unconfirmed: 0,
      planned_region: "DE",
      previous_queue_json: null,
    }));
    expect(children()).toEqual(history);
    // Migration 030 replaces two indexes for cursor pagination. Every other existing object must survive.
    const replaced = new Set([
      "analytics_jobs_time",
      "analytics_jobs_pool_finished",
    ]);
    expect(schema()).toEqual(
      expect.arrayContaining(before.filter((row) => !replaced.has(row.name))),
    );
    const columns = (name: string) =>
      observe
        .query<{ name: string }, [string]>(
          "SELECT name FROM pragma_index_info(?) ORDER BY seqno",
        )
        .all(name)
        .map((row) => row.name);
    expect(columns("analytics_jobs_time")).toEqual(["finished_at", "job_id"]);
    expect(columns("analytics_jobs_pool_finished")).toEqual([
      "pool_id",
      "finished_at",
      "job_id",
    ]);
    expect(columns("analytics_jobs_build")).toEqual([
      "build_id",
      "finished_at",
      "job_id",
    ]);
    expect(read("analytics_jobs")).toEqual([
      {
        job_id: "prior",
        runner_id: "one",
        pool_id: "pool-a",
        region: "DE",
        started_at: 100,
        finished_at: 200,
        outcome: "passed",
        runnable_at: null,
        size_label: null,
        source: null,
        pipeline_name: null,
        pipeline_slug: null,
        repository: null,
        branch: null,
        build_number: null,
        build_id: null,
        label: null,
        web_url: null,
        exit_status: null,
        pull_number: null,
        conclusion: null,
        failed_step: null,
        signal: null,
        signal_reason: null,
        canceled_by: null,
        ending_recorded: null,
      },
    ]);
    expect(observe.query("PRAGMA foreign_key_check").all()).toEqual([]);
    for (const value of ["github", "other"]) {
      expect(() =>
        observe.run("UPDATE pools SET routing_backend = ?", [value]),
      ).toThrow();
    }
    for (const route of ["buildkite", "shared"]) {
      for (const field of [
        "org_slug",
        "cluster_id",
        "queue_id",
        "queue_key",
        "encrypted_agent_token",
      ]) {
        expect(() =>
          observe.run(`UPDATE pools SET routing_backend = ?, ${field} = NULL`, [
            route,
          ]),
        ).toThrow();
      }
      expect(() =>
        observe.run(
          "UPDATE pools SET routing_backend = ?, encrypted_agent_token = x''",
          [route],
        ),
      ).toThrow();
    }
  });
});

test("supervisor migration statements are independently executable through the Bunny DDL splitter", () => {
  const db = new Database(":memory:");
  try {
    for (const migration of migrations) {
      if (migration.version < 37) db.exec(migration.sql);
      else
        for (const statement of ddlStatements(migration.sql)) db.run(statement);
    }
    expect(
      db
        .query(
          "SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name = 'supervisor_missing'",
        )
        .get(),
    ).toEqual({ name: "supervisor_missing" });
  } finally {
    db.close();
  }
});

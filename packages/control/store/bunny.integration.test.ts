import { createApiUsage, readApiUsage } from "./api-usage";
import {
  connect,
  Database,
  ENV_DATABASE_AUTH_TOKEN,
  ENV_DATABASE_URL,
} from "@bunny.net/database-client";
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  BunnyControlStore,
  BunnyControlStoreError,
  ddlStatements,
} from "./bunny";
import { migrations, type OperationSubmission } from "./contracts";
import { GuardFailedError } from "./batch";
import { issueRunnerCredential, mintRunnerToken } from "./runner-credentials";
import { reserveOrder, dispatchOrder, reportOrder } from "./work-orders";
import {
  githubRegistration,
  routeChanges,
  routeDirectory,
} from "./github-routes";
import {
  completeRun,
  nextJob,
  nextRefresh,
  pendingWork,
  receipt,
  recordJob,
} from "./github-jobs";
import {
  archivePool,
  commitOperationStep,
  createPool,
  leaseAndShutdownHold,
  loadEngineState,
  markRunnerAppMissing,
  setFleetCapacity,
} from "./operations";
import { readPodMinutes, recordPodMinutes } from "./metrics";
import {
  readPoolReleaseRollouts,
  readPoolReleases,
  setPoolRelease,
} from "./releases";
import { readActivity } from "./activity";
import { readAnalyticsValues, readPoolHealth } from "./analytics";
import { loadLoopState } from "./loop";
import { readUsagePeriodInputs } from "./usage";
import { readUsageHistory } from "./usage-history";

const referenceUrl = process.env.CONTROL_STORE_REFERENCE_URL;
const upgradeReferenceUrl = process.env.CONTROL_STORE_UPGRADE_REFERENCE_URL;
const expectedSqliteVersion = process.env.CONTROL_STORE_EXPECTED_SQLITE_VERSION;

function requireLoopbackReferenceUrl(raw: string): URL {
  const url = new URL(raw);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.port === ""
  ) {
    throw new Error(
      "The reference test requires a disposable loopback sqld instance",
    );
  }
  return url;
}

test("opening the Bunny store supplies a transport deadline by default", async () => {
  const observed = Promise.withResolvers<AbortSignal | null>();
  const recordRequest: typeof fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      observed.resolve(init?.signal ?? null);
      throw new Error("Fixture stops the request before it leaves the process");
    },
    { preconnect: fetch.preconnect },
  );
  await expect(
    BunnyControlStore.open({
      url: "http://127.0.0.1:8080",
      fetch: recordRequest,
    }),
  ).rejects.toMatchObject({ kind: "database" });
  expect(await observed.promise).toBeInstanceOf(AbortSignal);
});

test("Bunny bootstrap and signalled sessions use the credentials selected at opening", async () => {
  const environmentUrl = "http://127.0.0.1:8080";
  const explicitUrl = "http://127.0.0.1:8081";
  const environmentToken = "fixture-environment-token";
  const explicitToken = "fixture-explicit-token";
  const requests: Array<{ url: string; authorization: string | null }> = [];
  const recordRequest: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      const {
        requests: [
          {
            batch: { steps },
          },
        ],
      } = JSON.parse(String(init?.body)) as {
        requests: [{ batch: { steps: unknown[] } }];
      };
      return Response.json({
        results: [
          {
            type: "ok",
            response: {
              result: {
                step_results: steps.map(() => ({
                  cols: [],
                  rows: [],
                  affected_row_count: 0,
                  last_insert_rowid: null,
                })),
                step_errors: steps.map(() => null),
              },
            },
          },
        ],
      });
    },
    { preconnect: fetch.preconnect },
  );
  const environment = [ENV_DATABASE_URL, ENV_DATABASE_AUTH_TOKEN].map(
    (name) => [name, process.env[name]] as const,
  );
  try {
    const cases = [
      {
        config: { url: explicitUrl },
        url: explicitUrl,
        authorization: `Bearer ${environmentToken}`,
      },
      {
        config: {},
        url: environmentUrl,
        authorization: `Bearer ${environmentToken}`,
      },
      {
        config: { url: explicitUrl, authToken: explicitToken },
        url: explicitUrl,
        authorization: `Bearer ${explicitToken}`,
      },
      { config: { authToken: "" }, url: environmentUrl, authorization: null },
    ];
    for (const { config, url, authorization } of cases) {
      process.env[ENV_DATABASE_URL] = environmentUrl;
      process.env[ENV_DATABASE_AUTH_TOKEN] = environmentToken;
      const store = await BunnyControlStore.open({
        ...config,
        fetch: recordRequest,
      });
      process.env[ENV_DATABASE_URL] = "http://127.0.0.1:8082";
      process.env[ENV_DATABASE_AUTH_TOKEN] = "fixture-changed-token";
      await store.find(
        Buffer.alloc(32).toString("base64url"),
        new AbortController().signal,
      );
      const expected = { url: `${url}/v2/pipeline`, authorization };
      expect(requests.splice(0)).toEqual([expected, expected]);
    }
  } finally {
    for (const [name, value] of environment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("read-only batches use BEGIN DEFERRED, writes use BEGIN IMMEDIATE, and session calls reuse one Database client", async () => {
  const beginSqls: string[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const recordRequest: typeof fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      const {
        requests: [
          {
            batch: { steps },
          },
        ],
      } = JSON.parse(String(init?.body)) as {
        requests: [{ batch: { steps: Array<{ stmt: { sql: string } }> } }];
      };
      const begin = steps.find(({ stmt }) => stmt.sql.startsWith("BEGIN "));
      if (begin) beginSqls.push(begin.stmt.sql);
      return Response.json({
        results: [
          {
            type: "ok",
            response: {
              result: {
                step_results: steps.map(() => ({
                  cols: [],
                  rows: [],
                  affected_row_count: 0,
                  last_insert_rowid: null,
                })),
                step_errors: steps.map(() => null),
              },
            },
          },
        ],
      });
    },
    { preconnect: fetch.preconnect },
  );

  const origBatch = Database.prototype.batch;
  const batchSpy = spyOn(Database.prototype, "batch");
  const seenInstances = new Set<Database>();
  batchSpy.mockImplementation(function (this: Database, statements, options) {
    seenInstances.add(this);
    return origBatch.bind(this)(statements, options);
  });

  try {
    const store = await BunnyControlStore.open({
      url: "http://127.0.0.1:8080",
      fetch: recordRequest,
    });
    beginSqls.length = 0;

    // Pure SELECT batch -> BEGIN DEFERRED
    await store.runBatch([{ sql: "SELECT 1 AS ok" }]);
    // listPools -> BEGIN DEFERRED
    await store.listPools("*");
    // find with AbortSignal -> BEGIN IMMEDIATE (reads primary for revocation visibility), reusing the same Database client
    const c1 = new AbortController();
    await store.find(Buffer.alloc(32, 1).toString("base64url"), c1.signal);
    // write batch -> BEGIN IMMEDIATE
    await store.runBatch([
      { sql: "UPDATE pools SET revision = revision WHERE 1 = 0" },
    ]);
    // touch with AbortSignal -> BEGIN IMMEDIATE, still reusing the same Database client
    const c2 = new AbortController();
    await store.touch(
      Buffer.alloc(32, 1).toString("base64url"),
      Date.now() + 60_000,
      c2.signal,
    );
    // revoke with AbortSignal -> BEGIN IMMEDIATE, still reusing the same Database client
    const c3 = new AbortController();
    await store.revoke(
      Buffer.alloc(32, 2).toString("base64url"),
      Date.now(),
      c3.signal,
    );

    expect(beginSqls).toEqual([
      "BEGIN DEFERRED",
      "BEGIN DEFERRED",
      "BEGIN IMMEDIATE",
      "BEGIN IMMEDIATE",
      "BEGIN IMMEDIATE",
      "BEGIN IMMEDIATE",
    ]);
    expect(seenInstances.size).toBe(1);
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
  } finally {
    batchSpy.mockRestore();
  }
});

test("BunnyControlStore preserves TIMEOUT client error code without leaking raw transport details", async () => {
  const timeoutFetch: typeof fetch = Object.assign(
    async () => {
      const error = new Error("secret internal host 10.0.0.99 timed out");
      error.name = "TimeoutError";
      throw error;
    },
    { preconnect: fetch.preconnect },
  );
  const store = await BunnyControlStore.open({
    url: "http://127.0.0.1:8080",
    fetch: Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const {
          requests: [
            {
              batch: { steps },
            },
          ],
        } = JSON.parse(String(init?.body)) as {
          requests: [{ batch: { steps: unknown[] } }];
        };
        return Response.json({
          results: [
            {
              type: "ok",
              response: {
                result: {
                  step_results: steps.map(() => ({
                    cols: [],
                    rows: [],
                    affected_row_count: 0,
                    last_insert_rowid: null,
                  })),
                  step_errors: steps.map(() => null),
                },
              },
            },
          ],
        });
      },
      { preconnect: fetch.preconnect },
    ),
  });
  expect(store).toBeDefined();
  await expect(
    BunnyControlStore.open({
      url: "http://127.0.0.1:8080",
      fetch: timeoutFetch,
    }),
  ).rejects.toMatchObject({
    kind: "database",
    code: "TIMEOUT",
    message: "Bunny Database control batch failed (database)",
  });
});

test.skipIf(!referenceUrl)(
  "runs the control store contract through the official SDK and sqld",
  async () => {
    const url = requireLoopbackReferenceUrl(referenceUrl!);

    const config = { url: url.toString(), authToken: "", timeout: 5_000 };
    const observer = connect(config);
    if (expectedSqliteVersion) {
      const version = await observer
        .prepare<{ version: string }>("SELECT sqlite_version() AS version")
        .first("version");
      expect(version).toBe(expectedSqliteVersion);
    }
    if (await observer.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").first()) {
      throw new Error("The reference database must be empty");
    }
    const batch = Database.prototype.batch;
    const withoutForeignKeys = spyOn(
      Database.prototype,
      "batch",
    ).mockImplementationOnce(function (this: Database, statements, options) {
      return batch.bind(this)(statements, { ...options, foreignKeys: false });
    });
    try {
      await expect(BunnyControlStore.open(config)).rejects.toMatchObject({
        kind: "foreign_keys",
      });
    } finally {
      withoutForeignKeys.mockRestore();
    }
    expect(
      await observer.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").first(),
    ).toBeNull();
    const first = await BunnyControlStore.open(config);
    const second = await BunnyControlStore.open(config);
    const initialLease = (await first.claimLease("first", 60_000))!;
    expect(initialLease.fence).toBe(1);
    expect(await second.claimLease("second", 60_000)).toBeNull();
    expect((await first.renewLease(initialLease, 60_000))?.fence).toBe(1);

    await observer
      .prepare("UPDATE manager_lease SET lease_until = 0 WHERE id = 1")
      .run();
    const takeover = (await second.claimLease("second", 60_000))!;
    expect(takeover.fence).toBe(2);
    expect(await first.renewLease(initialLease, 60_000)).toBeNull();
    expect(await first.releaseLease(initialLease)).toBe(false);
    expect(await first.applyMigrations(initialLease)).toBe(false);

    await observer.prepare("CREATE TABLE runners (legacy INTEGER)").run();
    await expect(second.applyMigrations(takeover)).rejects.toBeInstanceOf(
      BunnyControlStoreError,
    );
    expect(
      await observer.prepare("SELECT version FROM schema_migrations").all(),
    ).toEqual([]);
    expect(
      await observer
        .prepare("SELECT name FROM sqlite_schema WHERE name = 'pools'")
        .first(),
    ).toBeNull();
    await observer.prepare("DROP TABLE runners").run();
    expect(await second.applyMigrations(takeover)).toBe(true);
    expect(await first.applyMigrations(takeover)).toBe(true);
    expect(
      await observer
        .prepare("SELECT version FROM schema_migrations ORDER BY version")
        .all(),
    ).toEqual(migrations.map(({ version }) => ({ version })));
    // The hosted batch adapter must keep changes() and duplicate rollback local to the receipt transaction.
    const delivery = receipt("delivery-1", "workflow_job");
    const job = {
      id: 13,
      repository: 5,
      installation: 3,
      run: 9,
      attempt: 1,
      createdAt: 1000,
      statusAt: 1000,
      labels: ["linux"],
      status: "queued",
      conclusion: null,
      runnerName: null,
    };
    await first.runBatch([
      {
        sql: "INSERT INTO github_installations VALUES (3, 'test', 'Organization', NULL)",
      },
      {
        sql: "INSERT INTO github_repositories (repository_id, installation_id, full_name, private, enabled, fork_policy_override) VALUES (5, 3, 'test/app', 1, 1, NULL)",
      },
      ...delivery,
      recordJob(job),
    ]);
    await expect(
      second.runBatch([
        ...delivery,
        recordJob({ ...job, status: "completed" }),
      ]),
    ).rejects.toMatchObject({ guard: "github-duplicate" });
    expect((await second.runBatch([nextJob]))[0]![0]).toMatchObject({
      job_id: 13,
      repository: "test/app",
    });
    const [reserved, pending] = await first.runBatch([nextJob, pendingWork]);
    expect(reserved).toEqual([]);
    expect(Number(pending![0]!.delay)).toBeGreaterThan(0);
    await first.runBatch([...receipt("installation-1", "installation", 3)]);
    expect((await second.runBatch([nextRefresh]))[0]![0]).toMatchObject({
      refresh_attempts: 1,
      installation_id: 3,
    });
    expect((await first.runBatch([nextRefresh]))[0]).toEqual([]);
    expect(
      await observer
        .prepare("SELECT status FROM github_jobs WHERE job_id = 13")
        .first("status"),
    ).toBe("queued");

    // A newer manager's additive version doesn't stop this one.
    await observer
      .prepare(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (99, 0)",
      )
      .run();
    expect(await second.applyMigrations(takeover)).toBe(true);
    await observer
      .prepare("DELETE FROM schema_migrations WHERE version = 99")
      .run();

    for (const pool of ["pool-a", "pool-b"]) {
      await observer
        .prepare(
          `
      INSERT INTO pools (
        pool_id, org_slug, cluster_id, queue_id, queue_key, region, registry_id,
        name_pattern, encrypted_agent_token, desired_version
      ) VALUES (?, 'org', 'cluster', 'queue-id', 'queue-key', 'DE', 'registry', 'ci-%d', x'CAFE', '0.1.0')
    `,
        )
        .bind(pool)
        .run();
    }
    await observer
      .prepare(
        `
    INSERT INTO runners (
      runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at
    ) VALUES ('runner-b', 'pool-b', 1, 'ci-1', 'app-b', 'fixture-digest', 'ready', 'fixture-request', 1000)
  `,
      )
      .run();
    expect(await first.listPools(["pool-b", "missing"])).toEqual([
      {
        poolId: "pool-b",
        revision: 0,
        routingBackend: "buildkite",
        queueId: "queue-id",
        queueKey: "queue-key",
        region: "DE",
        namePattern: "ci-%d",
        desiredVersion: "0.1.0",
        runners: [
          {
            runnerId: "runner-b",
            slot: 1,
            plannedName: "ci-1",
            appId: "app-b",
            releaseDigest: "fixture-digest",
            state: "ready",
          },
        ],
      },
    ]);
    expect(
      (await first.listPools("*")).map(({ poolId, runners }) => [
        poolId,
        runners.length,
      ]),
    ).toEqual([
      ["pool-a", 0],
      ["pool-b", 1],
    ]);

    await first.runBatch([
      {
        sql: "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-b'",
      },
    ]);
    const routes = routeChanges({
      poolId: "pool-b",
      poolRevision: 0,
      position: 1,
      labelSets: [["Linux"]],
      repositories: [5],
    });
    const info = await first.runBatch([...routes!, routeDirectory]);
    expect(info.at(-1)).toEqual([
      expect.objectContaining({
        poolId: "pool-b",
        sets: '[["Linux"]]',
        repos: "[5]",
      }),
    ]);
    expect(await githubRegistration(second, "pool-b", 13)).toMatchObject({
      repositoryId: 5,
      labels: ["Linux"],
    });
    await first.runBatch([
      {
        sql: "UPDATE pools SET routing_backend = 'buildkite' WHERE pool_id = 'pool-b'",
      },
    ]);
    expect(await githubRegistration(second, "pool-b", 13)).toBeNull();
    await first.runBatch([
      {
        sql: "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-b'",
      },
    ]);
    expect(await githubRegistration(second, "pool-b", 13)).toMatchObject({
      repositoryId: 5,
      labels: ["Linux"],
    });
    // A job can be observed on a different adapter from the worker that claims it.
    const proof = {
      runnerId: "runner-b",
      appId: "app-b",
      hash: mintRunnerToken().hash,
    };
    await first.runBatch([
      issueRunnerCredential(proof.runnerId, proof.hash),
      recordJob({
        ...job,
        metadata: { event: "push", actor: "test", triggeringActor: null },
      }),
    ]);
    await expect(
      reserveOrder(first, initialLease, proof, "shared"),
    ).rejects.toMatchObject({ guard: "lease" });
    // Event metadata alone does not prove the actor's association.
    expect(
      await reserveOrder(second, takeover, proof, "shared"),
    ).toBeUndefined();
    await first.runBatch([
      completeRun(job.repository, job.installation, job.id, job.run, {
        event: "push",
        actor: "test",
        triggeringActor: null,
        attempt: job.attempt,
        createdAt: job.createdAt,
        evidence: { actor: "test", association: "MEMBER", fork: false },
      }),
    ]);
    const order = await reserveOrder(second, takeover, proof, "shared");
    expect(order).toMatchObject({ labels_json: '["Linux"]', repository_id: 5 });
    expect(
      await reserveOrder(first, takeover, proof, "shared"),
    ).toBeUndefined();
    expect(await dispatchOrder(first, takeover, proof, order!, 42)).toBe(true);
    expect(
      await reportOrder(
        second,
        takeover,
        proof,
        String(order!.claim_id),
        "started",
      ),
    ).toBe(true);
    expect(
      await reportOrder(
        second,
        takeover,
        proof,
        String(order!.claim_id),
        "finished",
      ),
    ).toBe(true);
    await first.runBatch([recordJob({ ...job, labels: ["linux", "gpu"] })]);
    expect(await githubRegistration(second, "pool-b", 13)).toBeNull();
    await first.runBatch([
      {
        sql: "UPDATE pools SET routing_backend = 'buildkite' WHERE pool_id = 'pool-b'",
      },
    ]);

    const command: OperationSubmission = {
      poolId: "pool-a",
      requestKey: "first-attempt",
      requestHash: "fixture-hash",
      expectedRevision: 0,
      kind: "scale",
      affectsCapacity: true,
      targetJson: '{"runners":2}',
      initiatorType: "user",
      initiatorId: "1",
      reason: "manual",
      policyRevision: 0,
      deadline: Date.now() + 60_000,
    };
    const concurrent = {
      ...command,
      requestKey: "other-attempt",
      requestHash: "other-hash",
    };
    const [firstResult, secondResult] = await Promise.all([
      first.submitOperation(command),
      second.submitOperation(concurrent),
    ]);
    expect([firstResult.status, secondResult.status].sort()).toEqual([
      "accepted",
      "conflict",
    ]);
    const [winner, request] =
      firstResult.status === "accepted"
        ? [firstResult, command]
        : [secondResult, concurrent];
    if (winner.status !== "accepted")
      throw new Error("Expected an accepted operation");
    expect(await second.submitOperation(request)).toEqual({
      ...winner,
      replayed: true,
    });
    expect(
      await first.submitOperation({ ...request, requestHash: "mismatch" }),
    ).toEqual({
      status: "conflict",
      reason: "request_key",
      currentRevision: 1,
    });
    expect(
      await second.submitOperation({
        ...command,
        requestKey: "third",
        expectedRevision: 1,
      }),
    ).toEqual({
      status: "conflict",
      reason: "active_operation",
      currentRevision: 1,
      activeOperationId: winner.operationId,
    });

    let dropResponse = false;
    const dropAfterReply: typeof fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await fetch(input, init);
        if (dropResponse) {
          await response.arrayBuffer();
          throw new Error("Lost acknowledgment");
        }
        return response;
      },
      { preconnect: fetch.preconnect },
    );
    const disconnecting = await BunnyControlStore.open({
      ...config,
      fetch: dropAfterReply,
    });
    const otherPool = { ...command, poolId: "pool-b" };
    await expect(
      first.submitOperation({ ...otherPool, retryOf: winner.operationId }),
    ).rejects.toMatchObject({
      kind: "constraint",
    });
    dropResponse = true;
    await expect(
      disconnecting.submitOperation(otherPool),
    ).rejects.toMatchObject({
      kind: "database",
    });
    const retry = await second.submitOperation(otherPool);
    expect(retry).toMatchObject({ status: "accepted", replayed: true });

    await observer
      .prepare(
        `
    UPDATE operations SET phase = 'done', finished_at = next_at WHERE pool_id = 'pool-a'
  `,
      )
      .run();
    await observer
      .prepare(
        `
    CREATE TRIGGER fixture_skip_revision BEFORE UPDATE OF revision ON pools
    WHEN OLD.pool_id = 'pool-a'
    BEGIN
      SELECT RAISE(IGNORE);
    END
  `,
      )
      .run();
    await expect(
      first.submitOperation({
        ...command,
        requestKey: "skip-bump",
        expectedRevision: 1,
      }),
    ).rejects.toBeInstanceOf(BunnyControlStoreError);

    const [revisions, operations] = await observer.batch(
      [
        observer.prepare(
          "SELECT pool_id, revision FROM pools ORDER BY pool_id",
        ),
        observer.prepare("SELECT pool_id, id FROM operations ORDER BY pool_id"),
      ],
      { mode: "immediate" },
    );
    expect(revisions.rows).toEqual([
      { pool_id: "pool-a", revision: 1 },
      { pool_id: "pool-b", revision: 1 },
    ]);
    expect(operations.rows).toHaveLength(2);
    expect(operations.rows[0]?.id).toBe(winner.operationId);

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
      await observer
        .prepare(
          `
    SELECT typeof(token_hash) AS hashType, length(token_hash) AS hashLength,
      typeof(csrf_verifier) AS csrfType, hex(csrf_verifier) AS csrf
    FROM web_sessions
  `,
        )
        .first(),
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
    await observer
      .prepare(
        "UPDATE web_sessions SET expires_at = 2, revoked_at = 1 WHERE revoked_at IS NOT NULL",
      )
      .run();

    await expect(first.create(active)).rejects.toMatchObject({
      kind: "constraint",
    });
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
      await observer
        .prepare("SELECT COUNT(*) AS total FROM web_sessions")
        .first(),
    ).toEqual({ total: 2 });

    let stalledRequest:
      ReturnType<typeof Promise.withResolvers<AbortSignal | null>> | undefined;
    const stallFetch: typeof fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!stalledRequest) return fetch(input, init);
        const signal = init?.signal;
        stalledRequest.resolve(signal ?? null);
        if (!signal) throw new Error("Missing transport signal");
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      },
      { preconnect: fetch.preconnect },
    );
    const cancellable = await BunnyControlStore.open({
      ...config,
      fetch: stallFetch,
    });
    for (const operation of [
      (signal: AbortSignal) => cancellable.create(session, signal),
      (signal: AbortSignal) => cancellable.find(active.tokenHash, signal),
      (signal: AbortSignal) =>
        cancellable.touch(active.tokenHash, active.expiresAt + 1, signal),
      (signal: AbortSignal) =>
        cancellable.revoke(active.tokenHash, revokedAt, signal),
    ]) {
      stalledRequest = Promise.withResolvers<AbortSignal | null>();
      const controller = new AbortController();
      const reason = new Error("Session store operation timed out");
      const pending = operation(controller.signal);
      const signal = await stalledRequest.promise;
      controller.abort(reason);
      expect(signal?.reason).toBe(reason);
      await expect(pending).rejects.toMatchObject({ kind: "database" });
    }
    stalledRequest = undefined;
    expect(await cancellable.find(active.tokenHash)).toEqual(active);

    // The engine's guarded batches behave the same on libSQL.
    const digest = `sha256:${"d".repeat(64)}`;
    expect(
      await createPool(second, {
        poolId: "pool-engine",
        orgSlug: "org",
        clusterId: "cluster",
        queueId: "queue-id",
        queueKey: "ci",
        region: "DE",
        registryId: "1",
        namePattern: "engine-%02d",
        encryptedAgentToken: new Uint8Array([1, 2, 3]),
        desiredVersion: "0.2.0",
        image: { namespace: "jatmn", name: "runner", digest },
        adminCeiling: 1,
        actorId: "1234",
        now: 1,
        namePrefix: "engine-",
      }),
    ).toBe("created");
    expect(
      await createPool(second, {
        poolId: "pool-engine",
        orgSlug: "org",
        clusterId: "cluster",
        queueId: "queue-id",
        queueKey: "ci",
        region: "DE",
        registryId: "1",
        namePattern: "engine-%02d",
        encryptedAgentToken: new Uint8Array([1]),
        desiredVersion: "0.2.0",
        image: { namespace: "jatmn", name: "runner", digest },
        adminCeiling: 1,
        actorId: "1234",
        now: 1,
        namePrefix: "engine-",
      }),
    ).toBe("exists");
    expect(
      await createPool(second, {
        poolId: "pool-other",
        orgSlug: "org",
        clusterId: "cluster",
        queueId: "queue-id",
        queueKey: "ci",
        region: "DE",
        registryId: "1",
        namePattern: "engine-1%d",
        encryptedAgentToken: new Uint8Array([1]),
        desiredVersion: "0.2.0",
        image: { namespace: "jatmn", name: "runner", digest },
        adminCeiling: 1,
        actorId: "1234",
        now: 1,
        namePrefix: "engine-1",
      }),
    ).toBe("prefix-overlap");
    expect(
      await setFleetCapacity(second, {
        applicationQuota: 5,
        fleetCeiling: 5,
        expectedRevision: 0,
        actorId: "1234",
        now: 1,
      }),
    ).toBe(1);
    expect(
      await setFleetCapacity(second, {
        applicationQuota: 5,
        fleetCeiling: 5,
        expectedRevision: 0,
        actorId: "1234",
        now: 1,
      }),
    ).toBeNull();
    // Saving the fleet capacity advanced every pool's revision.
    const engineOperation = await second.submitOperation({
      ...command,
      poolId: "pool-engine",
      requestKey: "engine",
      expectedRevision: 1,
      deadline: Number.MAX_SAFE_INTEGER,
    });
    if (engineOperation.status !== "accepted")
      throw new Error("expected an accepted operation");
    const loaded = (await loadEngineState(
      second,
      engineOperation.operationId,
    ))!;
    expect(loaded.pool).toMatchObject({
      poolId: "pool-engine",
      image: { namespace: "jatmn", name: "runner", digest },
    });
    expect([...loaded.pool.encryptedAgentToken]).toEqual([1, 2, 3]);
    expect(loaded.limits).toMatchObject({
      applicationQuota: 5,
      fleetCeiling: 5,
      poolCeiling: 1,
      operatingMaximum: 1,
    });
    const runnerStep = {
      operationId: engineOperation.operationId,
      expectedGeneration: 0,
      fromPhase: "inspect" as const,
      phase: "apply" as const,
      nextAt: 2,
      progress: { step: "create" },
      now: 2,
      uncertain: true,
      insertRunner: {
        runnerId: "engine-runner",
        poolId: "pool-engine",
        slot: 1,
        plannedName: "engine-01",
        releaseDigest: digest,
        releaseVersion: "0.2.0",
        createRequestKey: "engine:1",
        createdAt: 2,
        target: 1,
        accountApps: 0,
      },
    };
    await commitOperationStep(second, takeover, runnerStep);
    // The database keeps each operation's latest step for the activity feed, whatever wrote it.
    expect(
      await observer
        .prepare(
          `SELECT activity_at FROM operations WHERE id = '${engineOperation.operationId}'`,
        )
        .all(),
    ).toEqual([{ activity_at: 2 }]);
    // A stale generation, an exhausted pool limit and a stale fence each abort the whole batch.
    await expect(
      commitOperationStep(second, takeover, runnerStep),
    ).rejects.toMatchObject({ guard: "operation" });
    await expect(
      commitOperationStep(second, takeover, {
        ...runnerStep,
        expectedGeneration: 1,
        insertRunner: {
          ...runnerStep.insertRunner,
          runnerId: "second",
          slot: 2,
          plannedName: "engine-02",
        },
      }),
    ).rejects.toBeInstanceOf(GuardFailedError);
    const { insertRunner: _ignoredInsertRunner, ...runnerStepWithoutInsert } =
      runnerStep;
    await expect(
      commitOperationStep(second, initialLease, {
        ...runnerStepWithoutInsert,
        expectedGeneration: 1,
      }),
    ).rejects.toMatchObject({ guard: "lease" });
    expect(
      await observer
        .prepare(
          "SELECT runner_id, state FROM runners WHERE pool_id = 'pool-engine'",
        )
        .all(),
    ).toEqual([{ runner_id: "engine-runner", state: "creating" }]);
    expect(
      (await loadEngineState(second, engineOperation.operationId))!.operation,
    ).toMatchObject({
      phase: "apply",
      generation: 1,
      uncertain: true,
      progress: { step: "create" },
    });

    // A fenced submission from a stale lease commits nothing; the current fence is accepted.
    const fenced = {
      ...command,
      poolId: "pool-engine",
      requestKey: "fenced",
      requestHash: "fenced",
      expectedRevision: 2,
      deadline: Number.MAX_SAFE_INTEGER,
    };
    expect(
      await second.submitOperation({ ...fenced, fence: initialLease }),
    ).toEqual({ status: "lease_lost" });
    expect(
      await second.submitOperation({ ...fenced, fence: takeover }),
    ).toMatchObject({ status: "conflict", reason: "active_operation" });

    // Adopt the app before recording its pod, which references the runner's bound app ID.
    await commitOperationStep(second, takeover, {
      operationId: engineOperation.operationId,
      expectedGeneration: 1,
      fromPhase: "apply",
      phase: "verify",
      nextAt: 3,
      progress: { step: "register" },
      now: 3,
      updateRunner: {
        runnerId: "engine-runner",
        state: "starting",
        appId: "app-engine",
      },
    });

    // Metric history binds each statement's own parameters, which Bunny Database requires.
    await recordPodMinutes(
      second,
      takeover,
      [
        {
          podId: "pod-engine",
          runnerId: "engine-runner",
          appId: "app-engine",
          region: "DE",
          firstSeenAt: 60_000,
          lastSeenAt: 60_000,
        },
      ],
      [
        {
          podId: "pod-engine",
          poolId: "pool-engine",
          metric: "cpuCores",
          minuteStart: 60_000,
          value: 1,
          partial: false,
          fetchedAt: 200_000,
        },
      ],
      { appId: "app-engine", through: 200_000 },
    );
    const history = await readPodMinutes(second, {
      poolIds: ["pool-engine"],
      metric: "cpuCores",
      from: 0,
      to: 180_000,
    });
    expect(history.rows).toEqual([
      expect.objectContaining({
        podId: "pod-engine",
        minuteStart: 60_000,
        value: 1,
      }),
    ]);
    expect(history.pods).toEqual([
      expect.objectContaining({ podId: "pod-engine", poolId: "pool-engine" }),
    ]);

    expect(
      await readUsageHistory(second, ["pool-engine"], 0, 180_000),
    ).toMatchObject({
      months: [{ month: "1970-01", peak: 1, peakAt: 60_000, partial: true }],
      series: [{ at: 60_000, count: 1 }],
    });

    let usageTime = 120_000;
    const usageMeter = createApiUsage(first, () => usageTime);
    usageMeter.client("Bunny")("fleet")(
      "rate-limited",
      new Headers({ "RateLimit-Remaining": "0" }),
    );
    await usageMeter.flush();
    expect(
      await readApiUsage(second, 121_000, "1h", { sql: "SELECT 1" }),
    ).toMatchObject({
      quotas: [{ remaining: 0 }],
      buckets: [{ requests: 1, limited: 1, at: 120_000 }],
    });

    usageTime += 25 * 3_600_000;
    usageMeter.client("Bunny")("logs")("success");
    await usageMeter.flush();
    expect(
      (await readApiUsage(second, usageTime, "30d", { sql: "SELECT 1" }))
        .buckets,
    ).toMatchObject([
      { purpose: "fleet", requests: 1, limited: 1 },
      { purpose: "logs", requests: 1, limited: 0 },
    ]);

    // The lease and a pool's shutdown hold come back from one statement.
    expect(await leaseAndShutdownHold(second, takeover, "pool-engine")).toEqual(
      { lease: true, hold: false },
    );
    expect(
      await leaseAndShutdownHold(second, initialLease, "pool-engine"),
    ).toEqual({ lease: false, hold: false });

    // A release change is guarded by the pool revision, records what it replaced, and shows in activity and the loop.
    const poolRevision = Number(
      (
        (await observer
          .prepare("SELECT revision FROM pools WHERE pool_id = 'pool-engine'")
          .all()) as Array<{ revision: number }>
      )[0]!.revision,
    );
    const nextDigest = `sha256:${"e".repeat(64)}`;
    const releaseChange = {
      poolId: "pool-engine",
      version: "0.3.0",
      digest: nextDigest,
      reducedCapacity: true,
      actorId: "1234",
      now: 3,
    };
    expect(
      await setPoolRelease(second, {
        ...releaseChange,
        expectedRevision: poolRevision + 1,
      }),
    ).toBe("revision-conflict");
    expect(
      await setPoolRelease(second, {
        ...releaseChange,
        expectedRevision: poolRevision,
      }),
    ).toBe("saved");
    expect(await readPoolReleases(second, ["pool-engine"])).toEqual([
      expect.objectContaining({
        poolId: "pool-engine",
        revision: poolRevision + 1,
        version: "0.3.0",
        digest: nextDigest,
        previous: { version: "0.2.0", digest },
        reducedCapacity: true,
        changedBy: "github:1234",
        runners: 1,
        outdated: 1,
      }),
    ]);
    // The rollout's stored facts read on the reference engine too.
    const { rollouts } = await readPoolReleaseRollouts(second, ["pool-engine"]);
    expect(rollouts.get("pool-engine")?.runners).toEqual([
      expect.objectContaining({ release: true, setup: false }),
    ]);
    expect(
      (await readActivity(second, ["pool-engine"])).filter(
        ({ kind }) => kind === "release",
      ),
    ).toEqual([
      expect.objectContaining({
        poolId: "pool-engine",
        actor: "github:1234",
        detail: expect.objectContaining({ version: "0.3.0" }),
      }),
    ]);
    expect(
      (await loadLoopState(second)).pools.find(
        ({ poolId }) => poolId === "pool-engine",
      ),
    ).toMatchObject({ imageDigest: nextDigest, reducedCapacityUpgrade: true });

    // Two collectors can see the same missing app, but only the current lease can mark it gone.
    await expect(
      markRunnerAppMissing(
        second,
        initialLease,
        "engine-runner",
        "app-engine",
        200_001,
      ),
    ).rejects.toMatchObject({ guard: "lease" });
    await markRunnerAppMissing(
      second,
      takeover,
      "engine-runner",
      "app-engine",
      200_002,
    );
    await markRunnerAppMissing(
      second,
      takeover,
      "engine-runner",
      "app-engine",
      200_003,
    );
    const removed = (await readActivity(second, ["pool-engine"])).filter(
      ({ action }) => action === "runner-app-missing",
    );
    expect(removed).toEqual([
      expect.objectContaining({
        at: 200_002,
        detail: {
          runnerId: "engine-runner",
          runnerName: "engine-01",
          appId: "app-engine",
        },
      }),
    ]);
    await expect(
      commitOperationStep(second, takeover, {
        operationId: engineOperation.operationId,
        expectedGeneration: 2,
        fromPhase: "verify",
        phase: "inspect",
        nextAt: 200_003,
        progress: {},
        now: 200_003,
        updateRunner: { runnerId: "engine-runner", state: "ready" },
      }),
    ).rejects.toMatchObject({ guard: "runner" });
    expect(
      (await loadEngineState(second, engineOperation.operationId))!.runners,
    ).toEqual([]);

    await observer
      .prepare(
        `
    INSERT INTO pools (pool_id, org_slug, cluster_id, queue_id, queue_key, region, registry_id,
      name_pattern, encrypted_agent_token, desired_version)
    SELECT 'pool-archive', org_slug, cluster_id, queue_id, queue_key, region, registry_id,
      name_pattern, encrypted_agent_token, desired_version FROM pools WHERE pool_id = 'pool-a'
  `,
      )
      .run();
    const insertWithoutArchiveCheck = (id: string, poolId: string) =>
      observer
        .prepare(
          `
    INSERT INTO operations (id, pool_id, request_key, request_hash, expected_revision, kind, affects_capacity,
      target_json, initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline, finished_at)
    VALUES (?, ?, ?, 'fixture', 0, 'scale', 1, '{}', 'user', '1', 'manual', 0, 'done', 5, 5, 5)
  `,
        )
        .bind(id, poolId, id)
        .run();
    await insertWithoutArchiveCheck("before-archive", "pool-archive");
    expect(await archivePool(second, "pool-archive", 0, "1234", 6)).toBe(
      "archived",
    );
    await expect(
      insertWithoutArchiveCheck("after-archive", "pool-archive"),
    ).rejects.toThrow("pool is archived");

    expect(await second.releaseLease(takeover)).toBe(true);
  },
  20_000,
);

test.skipIf(!upgradeReferenceUrl)(
  "upgrades a pre-024 sqld database with historical rows through migration 024 and later",
  async () => {
    const url = requireLoopbackReferenceUrl(upgradeReferenceUrl!);
    const config = { url: url.toString(), authToken: "", timeout: 5_000 };
    const observer = connect(config);
    if (expectedSqliteVersion) {
      const version = await observer
        .prepare<{ version: string }>("SELECT sqlite_version() AS version")
        .first("version");
      expect(version).toBe(expectedSqliteVersion);
    }
    if (await observer.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").first()) {
      throw new Error("The upgrade reference database must be empty");
    }

    const store = await BunnyControlStore.open(config);
    const lease = (await store.claimLease("upgrade-manager", 60_000))!;

    // Apply migrations 1..23 to reproduce the live store state before migration 024.
    for (const entry of migrations.filter(
      (migration) => migration.version < 24,
    )) {
      await observer.batch(
        [
          ...ddlStatements(entry.sql).map((sql) => observer.prepare(sql)),
          observer
            .prepare(
              "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
            )
            .bind(entry.version, 1_000),
        ],
        { mode: "immediate" },
      );
    }

    await observer
      .prepare(
        `
    INSERT INTO pools (
      pool_id, org_slug, cluster_id, queue_id, queue_key, region, registry_id,
      name_pattern, encrypted_agent_token, desired_version
    ) VALUES ('pool-a', 'org', 'cluster', 'queue-id', 'queue-key', 'DE', 'registry', 'ci-%d', x'CAFE', '0.1.0')
  `,
      )
      .run();

    const insertRunnerSql = `
    INSERT INTO runners (
      runner_id, pool_id, slot, planned_name, app_id, release_digest, release_version,
      state, create_request_key, created_at, resource_limits_json
    ) VALUES (?, 'pool-a', ?, ?, ?, 'sha256:${"a".repeat(64)}', '0.1.0', 'ready', ?, 1000, ?)
  `;
    const runners: Array<
      [string, number, string, string, string, string | null]
    > = [
      [
        "r-slim",
        1,
        "ci-1",
        "app-1",
        "k1",
        JSON.stringify({ cpuMillis: 1_000, memoryMiB: 5_120 }),
      ],
      [
        "r-std",
        2,
        "ci-2",
        "app-2",
        "k2",
        JSON.stringify({ cpuMillis: 2_000, memoryMiB: 8_192 }),
      ],
      [
        "r-std-2",
        3,
        "ci-3",
        "app-3",
        "k3",
        JSON.stringify({ cpuMillis: 2_000, memoryMiB: 8_192 }),
      ],
      [
        "r-large",
        4,
        "ci-4",
        "app-4",
        "k4",
        JSON.stringify({ cpuMillis: 4_000, memoryMiB: 16_384 }),
      ],
      [
        "r-xl",
        5,
        "ci-5",
        "app-5",
        "k5",
        JSON.stringify({ cpuMillis: 8_000, memoryMiB: 32_768 }),
      ],
      [
        "r-custom",
        6,
        "ci-6",
        "app-6",
        "k6",
        JSON.stringify({ cpuMillis: 1_250, memoryMiB: 512 }),
      ],
      [
        "r-legacy-cores",
        7,
        "ci-7",
        "app-7",
        "k7",
        JSON.stringify({ cpuCores: 3, memoryMiB: 6_144 }),
      ],
      ["r-null", 8, "ci-8", "app-8", "k8", null],
    ];
    await observer.batch(
      runners.map((params) =>
        observer.prepare(insertRunnerSql).bind(...params),
      ),
      { mode: "immediate" },
    );

    const slot = 300_000;
    await observer.batch(
      [
        observer.prepare(`
      INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, started_at, finished_at, outcome)
      VALUES
        ('j-std', 'r-std', 'pool-a', 'DE', 300000, 360000, 'passed'),
        ('j-null', 'r-null', 'pool-a', 'DE', 300000, 360000, 'passed')
    `),
        observer
          .prepare(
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
          )
          .bind(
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
          ),
      ],
      { mode: "immediate" },
    );

    // Keep real dependents across the pool rebuild, including a second pool with different token bytes.
    await observer.batch(
      [
        observer.prepare(`INSERT INTO pools (pool_id, org_slug, cluster_id, queue_id, queue_key, region, registry_id,
      name_pattern, encrypted_agent_token, desired_version) VALUES
      ('pool-b', 'org-b', 'cluster-b', 'id-b', 'key-b', 'US', 'registry', 'more-%d', x'00FF', '0.2.0')`),
        observer.prepare(`INSERT INTO operations (id, pool_id, runner_id, request_key, request_hash, expected_revision,
      kind, affects_capacity, target_json, initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline)
      VALUES ('op', 'pool-a', 'r-slim', 'req', 'hash', 0, 'replace-runner', 1, '{}', 'github', '1', 'test', 0, 'inspect', 1, 2)`),
        observer
          .prepare(
            `INSERT INTO pool_releases (pool_id, revision, version, digest, reduced_capacity, actor_id, changed_at)
      VALUES ('pool-b', 1, '0.2.0', ?, 0, '1', 1000)`,
          )
          .bind("sha256:" + "a".repeat(64)),
      ],
      { mode: "immediate" },
    );
    const poolColumns =
      "pool_id, org_slug, cluster_id, queue_id, queue_key, hex(encrypted_agent_token) AS token";
    const oldPools = await observer
      .prepare(`SELECT ${poolColumns} FROM pools ORDER BY pool_id`)
      .all();
    const schema = () =>
      observer
        .prepare(
          `SELECT name, sql FROM sqlite_schema WHERE
    (type = 'index' AND tbl_name = 'pools') OR (type = 'trigger' AND sql LIKE '%FROM pools%') ORDER BY name`,
        )
        .all();
    const before = await schema();

    // Hrana commits each migration separately. Make the pool swap fail at its final foreign-key check.
    await observer.batch(
      [
        observer.prepare(
          "CREATE TABLE orphan_fixture (pool_id TEXT REFERENCES pools(pool_id))",
        ),
        observer.prepare("INSERT INTO orphan_fixture VALUES ('missing')"),
      ],
      { mode: "immediate", foreignKeys: false },
    );
    await expect(store.applyMigrations(lease)).rejects.toBeInstanceOf(
      BunnyControlStoreError,
    );
    expect(
      await observer
        .prepare("SELECT max(version) AS version FROM schema_migrations")
        .first("version"),
    ).toBe(28);
    expect(
      await observer
        .prepare(
          "SELECT name FROM pragma_table_info('pools') WHERE name = 'routing_backend'",
        )
        .all(),
    ).toEqual([]);
    expect(await schema()).toEqual(before);
    expect(
      await observer
        .prepare(`SELECT ${poolColumns} FROM pools ORDER BY pool_id`)
        .all(),
    ).toEqual(oldPools);
    await observer.prepare("DROP TABLE orphan_fixture").run();
    expect(await store.applyMigrations(lease)).toBe(true);
    expect(
      await observer
        .prepare("SELECT version FROM schema_migrations ORDER BY version")
        .all(),
    ).toEqual(migrations.map(({ version }) => ({ version })));

    expect(
      await observer
        .prepare(
          `SELECT ${poolColumns}, routing_backend FROM pools ORDER BY pool_id`,
        )
        .all(),
    ).toEqual(
      oldPools.map((row) => ({ ...row, routing_backend: "buildkite" })),
    );
    expect(await schema()).toEqual(before);
    expect(
      await observer.prepare("SELECT * FROM pragma_foreign_key_check").all(),
    ).toEqual([]);
    expect(
      await observer
        .prepare("SELECT runner_id FROM operations WHERE id = 'op'")
        .all(),
    ).toEqual([{ runner_id: "r-slim" }]);
    expect(
      await observer
        .prepare("SELECT version FROM pool_releases WHERE pool_id = 'pool-b'")
        .all(),
    ).toEqual([{ version: "0.2.0" }]);
    expect(
      await observer
        .prepare(
          "SELECT runner_id AS id, size_label AS label FROM runners ORDER BY slot",
        )
        .all(),
    ).toEqual([
      { id: "r-slim", label: "Slim · 1 vCPU / 5 GiB" },
      { id: "r-std", label: "Standard · 2 vCPU / 8 GiB" },
      { id: "r-std-2", label: "Standard · 2 vCPU / 8 GiB" },
      { id: "r-large", label: "Large · 4 vCPU / 16 GiB" },
      { id: "r-xl", label: "XL · 8 vCPU / 32 GiB" },
      { id: "r-custom", label: "Custom · 1.25 vCPU / 512 MiB" },
      { id: "r-legacy-cores", label: "Custom · 3 vCPU / 6 GiB" },
      { id: "r-null", label: null },
    ]);

    expect(
      await observer
        .prepare(
          "SELECT job_id AS id, size_label AS label FROM analytics_jobs ORDER BY job_id",
        )
        .all(),
    ).toEqual([
      { id: "j-null", label: null },
      { id: "j-std", label: "Standard · 2 vCPU / 8 GiB" },
    ]);

    expect(
      await observer
        .prepare(
          "SELECT slot, size_label AS label FROM analytics_samples ORDER BY slot",
        )
        .all(),
    ).toEqual([
      { slot, label: "Standard · 2 vCPU / 8 GiB" },
      { slot: slot + 300_000, label: null },
      { slot: slot + 600_000, label: "Standard · 2 vCPU / 8 GiB" },
      { slot: slot + 900_000, label: null },
      { slot: slot + 1_200_000, label: null },
      { slot: slot + 1_500_000, label: null },
    ]);

    const health = await readPoolHealth(
      store,
      { pools: ["pool-a"], group: "fleet", filters: {} },
      {
        from: slot,
        to: slot + 3_600_000,
        bucketMilliseconds: 300_000,
        readTier: "five-minute",
      },
      12,
    );
    expect(health.pools).toMatchObject([
      {
        poolId: "pool-a",
        totalJobs: 2,
        successRate: 100,
        durationP50Seconds: 60,
        queueWaitP95Seconds: null,
        buckets: [
          { index: 0, passed: 2, failed: 0, canceled: 0, waitSeconds: null },
        ],
      },
    ]);

    // Verify sample-backed analytics across the entire seeded window, including multi-runner,
    // mixed-size, and mixed labelled+unlabelled samples.
    const sampleRunnersBySize = await readAnalyticsValues(
      store,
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

    const analyticsSizes = await readAnalyticsValues(
      store,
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
    expect(
      analyticsSizes
        .map(({ id, at, value }) => [id, at, value])
        .sort(
          (a, b) =>
            String(a[0]).localeCompare(String(b[0])) ||
            Number(a[1]) - Number(b[1]),
        ),
    ).toEqual([
      ["Standard · 2 vCPU / 8 GiB", slot, 1],
      ["Unknown", slot, 1],
    ]);

    const usageInputs = await readUsagePeriodInputs(store, {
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

    expect(await store.releaseLease(lease)).toBe(true);
  },
  20_000,
);

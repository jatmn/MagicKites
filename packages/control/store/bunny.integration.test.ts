import { connect, Database } from "@bunny.net/database-client";
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { BunnyControlStore, BunnyControlStoreError } from "./bunny";
import type { OperationSubmission } from "./contracts";

const referenceUrl = process.env.CONTROL_STORE_REFERENCE_URL;

test("opening the Bunny store supplies a transport deadline by default", async () => {
  const observed = Promise.withResolvers<AbortSignal | null>();
  const recordRequest: typeof fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
    observed.resolve(init?.signal ?? null);
    throw new Error("Fixture stops the request before it leaves the process");
  }, { preconnect: fetch.preconnect });
  await expect(BunnyControlStore.open({ url: "http://127.0.0.1:8080", fetch: recordRequest }))
    .rejects.toMatchObject({ kind: "database" });
  expect(await observed.promise).toBeInstanceOf(AbortSignal);
});

test.skipIf(!referenceUrl)("runs the control store contract through the official SDK and sqld", async () => {
  const url = new URL(referenceUrl!);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port === "") {
    throw new Error("The reference test requires a disposable loopback sqld instance");
  }

  const config = { url: url.toString(), authToken: "", timeout: 5_000 };
  const observer = connect(config);
  if (await observer.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").first()) {
    throw new Error("The reference database must be empty");
  }
  const batch = Database.prototype.batch;
  const withoutForeignKeys = spyOn(Database.prototype, "batch").mockImplementationOnce(
    function (this: Database, statements, options) {
      return batch.bind(this)(statements, { ...options, foreignKeys: false });
    },
  );
  try {
    await expect(BunnyControlStore.open(config)).rejects.toMatchObject({ kind: "foreign_keys" });
  } finally {
    withoutForeignKeys.mockRestore();
  }
  expect(await observer.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").first()).toBeNull();
  const first = await BunnyControlStore.open(config);
  const second = await BunnyControlStore.open(config);
  const initialLease = (await first.claimLease("first", 60_000))!;
  expect(initialLease.fence).toBe(1);
  expect(await second.claimLease("second", 60_000)).toBeNull();
  expect((await first.renewLease(initialLease, 60_000))?.fence).toBe(1);

  await observer.prepare("UPDATE manager_lease SET lease_until = 0 WHERE id = 1").run();
  const takeover = (await second.claimLease("second", 60_000))!;
  expect(takeover.fence).toBe(2);
  expect(await first.renewLease(initialLease, 60_000)).toBeNull();
  expect(await first.releaseLease(initialLease)).toBe(false);
  expect(await first.applyMigrations(initialLease)).toBe(false);

  await observer.prepare("CREATE TABLE runners (legacy INTEGER)").run();
  await expect(second.applyMigrations(takeover)).rejects.toBeInstanceOf(BunnyControlStoreError);
  expect(await observer.prepare("SELECT version FROM schema_migrations").all()).toEqual([]);
  expect(await observer.prepare("SELECT name FROM sqlite_schema WHERE name = 'pools'").first()).toBeNull();
  await observer.prepare("DROP TABLE runners").run();
  expect(await second.applyMigrations(takeover)).toBe(true);
  expect(await first.applyMigrations(takeover)).toBe(true);
  expect(await observer.prepare("SELECT version FROM schema_migrations").all()).toEqual([{ version: 1 }]);

  for (const pool of ["pool-a", "pool-b"]) {
    await observer.prepare(`
      INSERT INTO pools (
        pool_id, org_slug, cluster_id, queue_id, queue_key, region, registry_id,
        name_pattern, encrypted_agent_token, desired_version
      ) VALUES (?, 'org', 'cluster', 'queue-id', 'queue-key', 'DE', 'registry', 'ci-%d', x'CAFE', '0.1.0')
    `).bind(pool).run();
  }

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
  const concurrent = { ...command, requestKey: "other-attempt", requestHash: "other-hash" };
  const [firstResult, secondResult] = await Promise.all([
    first.submitOperation(command),
    second.submitOperation(concurrent),
  ]);
  expect([firstResult.status, secondResult.status].sort()).toEqual(["accepted", "conflict"]);
  const [winner, request] = firstResult.status === "accepted"
    ? [firstResult, command]
    : [secondResult, concurrent];
  if (winner.status !== "accepted") throw new Error("Expected an accepted operation");
  expect(await second.submitOperation(request)).toEqual({
    ...winner,
    replayed: true,
  });
  expect(await first.submitOperation({ ...request, requestHash: "mismatch" })).toEqual({
    status: "conflict", reason: "request_key", currentRevision: 1,
  });
  expect(await second.submitOperation({ ...command, requestKey: "third", expectedRevision: 1 })).toEqual({
    status: "conflict", reason: "active_operation", currentRevision: 1, activeOperationId: winner.operationId,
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
  const disconnecting = await BunnyControlStore.open({ ...config, fetch: dropAfterReply });
  const otherPool = { ...command, poolId: "pool-b" };
  await expect(first.submitOperation({ ...otherPool, retryOf: winner.operationId })).rejects.toMatchObject({
    kind: "constraint",
  });
  dropResponse = true;
  await expect(disconnecting.submitOperation(otherPool)).rejects.toMatchObject({
    kind: "database",
  });
  const retry = await second.submitOperation(otherPool);
  expect(retry).toMatchObject({ status: "accepted", replayed: true });

  await observer.prepare(`
    UPDATE operations SET phase = 'done', finished_at = next_at WHERE pool_id = 'pool-a'
  `).run();
  await observer.prepare(`
    CREATE TRIGGER fixture_skip_revision BEFORE UPDATE OF revision ON pools
    WHEN OLD.pool_id = 'pool-a'
    BEGIN
      SELECT RAISE(IGNORE);
    END
  `).run();
  await expect(first.submitOperation({ ...command, requestKey: "skip-bump", expectedRevision: 1 }))
    .rejects.toBeInstanceOf(BunnyControlStoreError);

  const [revisions, operations] = await observer.batch([
    observer.prepare("SELECT pool_id, revision FROM pools ORDER BY pool_id"),
    observer.prepare("SELECT pool_id, id FROM operations ORDER BY pool_id"),
  ], { mode: "immediate" });
  expect(revisions.rows).toEqual([{ pool_id: "pool-a", revision: 1 }, { pool_id: "pool-b", revision: 1 }]);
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
    revokedAt: null,
  };
  await first.create(session);
  expect(await second.find(session.tokenHash)).toEqual(session);
  expect(await second.find(rawToken)).toBeNull();
  expect(await observer.prepare(`
    SELECT typeof(token_hash) AS hashType, length(token_hash) AS hashLength,
      typeof(csrf_verifier) AS csrfType, hex(csrf_verifier) AS csrf
    FROM web_sessions
  `).first()).toEqual({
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
  await observer.prepare("UPDATE web_sessions SET expires_at = 2, revoked_at = 1 WHERE revoked_at IS NOT NULL").run();

  await expect(first.create(active)).rejects.toMatchObject({ kind: "constraint" });
  expect(await second.find(expired.tokenHash)).toEqual(expired);
  expect((await second.find(session.tokenHash))?.revokedAt).toBe(1);

  const latest = { ...session, tokenHash: Buffer.alloc(32, 12).toString("base64url") };
  await second.create(latest);
  expect(await first.find(expired.tokenHash)).toBeNull();
  expect(await first.find(session.tokenHash)).toBeNull();
  expect(await first.find(active.tokenHash)).toEqual(active);
  expect(await first.find(latest.tokenHash)).toEqual(latest);
  expect(await observer.prepare("SELECT COUNT(*) AS total FROM web_sessions").first()).toEqual({ total: 2 });

  let stalledRequest: ReturnType<typeof Promise.withResolvers<AbortSignal | null>> | undefined;
  const stallFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!stalledRequest) return fetch(input, init);
      const signal = init?.signal;
      stalledRequest.resolve(signal ?? null);
      if (!signal) throw new Error("Missing transport signal");
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
    { preconnect: fetch.preconnect },
  );
  const cancellable = await BunnyControlStore.open({ ...config, fetch: stallFetch });
  for (const operation of [
    (signal: AbortSignal) => cancellable.create(session, signal),
    (signal: AbortSignal) => cancellable.find(active.tokenHash, signal),
    (signal: AbortSignal) => cancellable.revoke(active.tokenHash, revokedAt, signal),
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
  expect(await second.releaseLease(takeover)).toBe(true);
}, 20_000);

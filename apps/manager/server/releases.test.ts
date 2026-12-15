import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubGrants } from "../auth/grants.ts";
import type { AuthenticatedPrincipal } from "../auth/github.ts";
import type { BatchRunner, BatchStatement } from "../../../packages/control/store/batch.ts";
import { archivePool, createPool } from "../../../packages/control/store/operations.ts";
import { setPoolCapacity } from "../../../packages/control/store/policy.ts";
import { SqliteControlStore } from "../../../packages/control/store/sqlite.ts";
import { ReleaseCheckError, type PublishedRelease } from "../../../packages/providers/releases.ts";
import { createReleaseRoutes, ReleaseWatcher } from "./releases.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

const digest = (c: string) => `sha256:${c.repeat(64)}`;

function publishedRelease(version: string, d: string): PublishedRelease {
  return {
    tag: `v${version}`,
    prerelease: false,
    publishedAt: "2027-01-10T00:00:00Z",
    url: `https://github.com/jatmn/MagicKites/releases/tag/v${version}`,
    notes: `Release ${version}`,
    manifest: {
      schemaVersion: 1,
      version,
      repository: "ghcr.io/jatmn/runner",
      platform: "linux/amd64",
      digest: d,
      agentVersion: "3.90.0",
      sourceCommit: "a".repeat(40),
      templateAsset: "runner.json",
      managerDigest: digest("d"),
      managerTemplateAsset: "manager.json",
    },
  };
}

async function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), "releases-route-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1_800_000_000_000;
  const sqlite = new SqliteControlStore(join(dir, "store.sqlite"), () => now, { synchronous: "OFF", journalMode: "MEMORY" });
  cleanup.push(() => sqlite.close());
  const lease = sqlite.claimLease("releases-test", 86_400_000)!;
  sqlite.applyMigrations(lease);

  for (const [poolId, queueId, prefix, pattern] of [
    ["pool-a", "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b", "a-", "a-%02d"],
    ["pool-b", "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5c", "b-", "b-%02d"],
  ] as const) {
    await createPool(sqlite, {
      poolId, orgSlug: "o", clusterId: "c", queueId, queueKey: `q-${poolId}`, region: "DE",
      registryId: "reg-1", namePattern: pattern, encryptedAgentToken: new Uint8Array([1]), desiredVersion: "0.1.0",
      image: { namespace: "jatmn", name: "runner", digest: digest("a") }, adminCeiling: 3, actorId: "3", now, namePrefix: prefix,
    });
  }

  let batchCalls = 0;
  const store: BatchRunner = {
    async runBatch(statements: readonly BatchStatement[]) {
      batchCalls++;
      return sqlite.runBatch(statements);
    },
  };

  let latestRelease: PublishedRelease | null = publishedRelease("0.2.0", digest("b"));
  const watcher = new ReleaseWatcher({
    source: {
      async latest() {
        if (!latestRelease) throw new ReleaseCheckError("no-release");
        return latestRelease;
      },
    },
    channel: "stable",
    now: () => now,
  });
  await watcher.check();

  const grants = new GitHubGrants("1:read-only:pool-a,2:read-only:pool-b,3:admin:*,4:read-only:*");
  const route = createReleaseRoutes({
    readPrincipal: async (request): Promise<AuthenticatedPrincipal | null> => {
      const id = request.headers.get("X-User-Id");
      if (!id) return null;
      const num = Number(id);
      return { githubUserId: num, login: `user-${id}`, role: grants.roleFor(num) ?? "read-only" };
    },
    grants,
    store,
    watcher,
    managerRelease: "0.1.0",
    releaseRegistryId: "reg-1",
    now: () => now,
  });

  const get = (userId: number) => route(new Request("https://manager.example/v1/releases", {
    headers: { "X-User-Id": String(userId) },
  }));

  const put = (userId: number, poolId: string, body: Record<string, unknown>) =>
    route(new Request(`https://manager.example/v1/pools/${poolId}/release`, {
      method: "PUT",
      headers: { "X-User-Id": String(userId), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }));

  return {
    sqlite,
    route,
    watcher,
    get,
    put,
    get now() { return now; },
    set now(value: number) { now = value; },
    get batchCalls() { return batchCalls; },
    resetBatchCalls() { batchCalls = 0; },
    setLatestRelease(release: PublishedRelease | null) { latestRelease = release; },
  };
}

test("GET /v1/releases enforces RBAC isolation and immediately reflects out-of-band pool mutations", async () => {
  const f = await createFixture();
  f.resetBatchCalls();

  // User 1 sees only pool-a; user 2 sees only pool-b; wildcard users see both.
  const r1 = await f.get(1);
  expect(r1.status).toBe(200);
  expect((await r1.json()).pools).toMatchObject([{ poolId: "pool-a", revision: 0 }]);
  expect(f.batchCalls).toBe(1);

  const r2 = await f.get(2);
  expect(r2.status).toBe(200);
  expect((await r2.json()).pools).toMatchObject([{ poolId: "pool-b", revision: 0 }]);

  const r4 = await f.get(4);
  expect(r4.status).toBe(200);
  expect((await r4.json()).pools.map((p: { poolId: string }) => p.poolId)).toEqual(["pool-a", "pool-b"]);

  // An external revision bump (e.g. policy edit) and pool archive must be visible immediately at the same timestamp.
  await setPoolCapacity(f.sqlite, { poolId: "pool-a", expectedRevision: 1, operatingMaximum: 2, actorId: "3", now: f.now });
  expect(await archivePool(f.sqlite, "pool-b", 0, "3", f.now)).toBe("archived");

  const r3After = await (await f.get(3)).json();
  expect(r3After.pools).toMatchObject([{ poolId: "pool-a", revision: 1 }]);
  expect((await (await f.get(2)).json()).pools).toEqual([]);
});

test("PUT /v1/pools/:id/release commits in 2 DB batches, returns fresh state on revision conflict, and reflects watcher updates", async () => {
  const f = await createFixture();
  f.resetBatchCalls();

  // Save uses 2 DB batches: readPoolReleaseWithReplacement + applyPoolRelease (write + readback in one batch).
  const updated = await f.put(3, "pool-a", { revision: 0, version: "0.2.0", digest: digest("b") });
  expect(updated.status).toBe(200);
  expect((await updated.json()).pool).toMatchObject({
    poolId: "pool-a", version: "0.2.0", digest: digest("b"), revision: 1,
    previous: { version: "0.1.0", digest: digest("a") },
  });
  expect(f.batchCalls).toBe(2);

  // Stale revision returns 409 with the latest stored pool release.
  const conflict = await f.put(3, "pool-a", { revision: 0, version: "0.3.0", digest: digest("c") });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({
    error: "revision-conflict",
    pool: { poolId: "pool-a", version: "0.2.0", revision: 1 },
  });

  // Watcher updates are reflected live on GET /v1/releases.
  f.setLatestRelease(publishedRelease("0.3.0", digest("c")));
  await f.watcher.check();
  const listed = await (await f.get(1)).json();
  expect(listed.latest).toMatchObject({ version: "0.3.0", digest: digest("c") });
  expect(listed.pools[0]).toMatchObject({ poolId: "pool-a", version: "0.2.0", revision: 1, upgradeAvailable: true });
});

test("ReleaseWatcher.start() is idempotent, prevents duplicate timers across restarts, and preserves error semantics", async () => {
  let checks = 0;
  let now = 100;
  const firstCheckGate = Promise.withResolvers<PublishedRelease>();
  let mode: "gate" | "ok" | "fail" = "gate";

  const watcher = new ReleaseWatcher({
    source: {
      async latest() {
        checks++;
        if (mode === "gate") return firstCheckGate.promise;
        if (mode === "fail") throw new ReleaseCheckError("unavailable");
        return publishedRelease("1.0.0", digest("e"));
      },
    },
    channel: "stable",
    intervalMs: 25,
    now: () => now,
  });
  cleanup.push(() => watcher.stop());

  // Calling start() twice must not launch a duplicate check or duplicate timer loop.
  watcher.start();
  watcher.start();
  expect(checks).toBe(1);

  // Stopping and restarting while the initial check is still in flight must not double-schedule timers.
  watcher.stop();
  watcher.start();
  expect(checks).toBe(1); // Shares the in-flight #running promise.

  const initialDone = watcher.check();
  firstCheckGate.resolve(publishedRelease("0.9.0", digest("b")));
  await initialDone;
  expect(watcher.state).toMatchObject({ release: { manifest: { version: "0.9.0" } }, checkedAt: 100, error: null });

  // Wait for ~1 interval (25ms); with a single timer, at most 1-2 scheduled ticks should fire (not exponential/doubled).
  mode = "fail";
  now = 200;
  await Bun.sleep(40);
  watcher.stop();
  const countAfterStop = checks;
  expect(countAfterStop).toBeGreaterThanOrEqual(2);
  expect(countAfterStop).toBeLessThanOrEqual(3);
  // Failed check keeps the last good release while recording error and checkedAt.
  expect(watcher.state).toMatchObject({ release: { manifest: { version: "0.9.0" } }, checkedAt: 200, error: "unavailable" });

  // No further checks run after stop().
  await Bun.sleep(45);
  expect(checks).toBe(countAfterStop);
});

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubGrants } from "../auth/grants.ts";
import type { AuthenticatedPrincipal } from "../auth/github.ts";
import type {
  BatchRunner,
  BatchStatement,
} from "../../../packages/control/store/batch.ts";
import {
  archivePool,
  createPool,
} from "../../../packages/control/store/operations.ts";
import { setPoolCapacity } from "../../../packages/control/store/policy.ts";
import { readPoolReleaseWithReplacement } from "../../../packages/control/store/releases.ts";
import { SqliteControlStore } from "../../../packages/control/store/sqlite.ts";
import {
  ReleaseCheckError,
  type PublishedRelease,
} from "../../../packages/providers/releases.ts";
import { ProviderError } from "../../../packages/providers/http.ts";
import {
  createReleaseRoutes,
  ReleaseWatcher,
  type ReleaseRoutesOptions,
} from "./releases.ts";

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

async function createFixture(
  options: {
    registry?: ReleaseRoutesOptions["registry"];
    upgradeSmoke?: { matchesCluster(clusterId: string): Promise<boolean> };
    onRunBatch?: (
      callIndex: number,
      sqlite: SqliteControlStore,
    ) => Promise<void> | void;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "releases-route-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1_800_000_000_000;
  const sqlite = new SqliteControlStore(join(dir, "store.sqlite"), () => now, {
    synchronous: "OFF",
    journalMode: "MEMORY",
  });
  cleanup.push(() => sqlite.close());
  const lease = sqlite.claimLease("releases-test", 86_400_000)!;
  sqlite.applyMigrations(lease);

  for (const [poolId, queueId, prefix, pattern] of [
    ["pool-a", "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b", "a-", "a-%02d"],
    ["pool-b", "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5c", "b-", "b-%02d"],
  ] as const) {
    await createPool(sqlite, {
      poolId,
      orgSlug: "o",
      clusterId: "c",
      queueId,
      queueKey: `q-${poolId}`,
      region: "DE",
      registryId: "reg-1",
      namePattern: pattern,
      encryptedAgentToken: new Uint8Array([1]),
      desiredVersion: "0.1.0",
      image: { namespace: "jatmn", name: "runner", digest: digest("a") },
      adminCeiling: 3,
      actorId: "3",
      now,
      namePrefix: prefix,
    });
  }

  let batchCalls = 0;
  const store: BatchRunner = {
    async runBatch(statements: readonly BatchStatement[]) {
      const callIndex = ++batchCalls;
      await options.onRunBatch?.(callIndex, sqlite);
      return sqlite.runBatch(statements);
    },
  };

  let latestRelease: PublishedRelease | null = publishedRelease(
    "0.2.0",
    digest("b"),
  );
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

  const grants = new GitHubGrants(
    "1:read-only:pool-a,2:read-only:pool-b,3:admin:*,4:read-only:*",
  );
  const logs: Record<string, string | number>[] = [];
  const route = createReleaseRoutes({
    log: (event, detail) => logs.push({ event, ...detail }),
    readPrincipal: async (request): Promise<AuthenticatedPrincipal | null> => {
      const id = request.headers.get("X-User-Id");
      if (!id) return null;
      const num = Number(id);
      return {
        githubUserId: num,
        login: `user-${id}`,
        role: grants.roleFor(num) ?? "read-only",
      };
    },
    grants,
    store,
    watcher,
    managerRelease: "0.1.0",
    ...(options.registry ? { registry: options.registry } : {}),
    releaseRegistryId: "reg-1",
    ...(options.upgradeSmoke !== undefined
      ? { upgradeSmoke: options.upgradeSmoke }
      : {}),
    now: () => now,
  });

  const get = (userId: number, query = "") =>
    route(
      new Request("https://manager.example/v1/releases" + query, {
        headers: { "X-User-Id": String(userId) },
      }),
    );

  const put = (userId: number, poolId: string, body: Record<string, unknown>) =>
    route(
      new Request(`https://manager.example/v1/pools/${poolId}/release`, {
        method: "PUT",
        headers: {
          "X-User-Id": String(userId),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );

  return {
    sqlite,
    logs,
    route,
    watcher,
    get,
    put,
    get now() {
      return now;
    },
    set now(value: number) {
      now = value;
    },
    get batchCalls() {
      return batchCalls;
    },
    resetBatchCalls() {
      batchCalls = 0;
    },
    setLatestRelease(release: PublishedRelease | null) {
      latestRelease = release;
    },
  };
}

test("release rejections log only the pool, status and safe reason", async () => {
  const f = await createFixture();
  const secret = "synthetic-sensitive-value";
  await f.get(1);
  const pin = { revision: 0, version: "0.1.0", digest: digest("a") };
  await f.put(1, "pool-a", pin);
  await f.put(3, "pool-a", { ...pin, digest: secret });
  await f.put(3, "pool-a", pin);
  await f.route(
    new Request(
      "https://manager.example.org/v1/pools/pool-a/release?ignored=" + secret,
      { method: "PUT", headers: { authorization: secret } },
    ),
  );
  expect(f.logs).toEqual([
    {
      event: "pool-release-rejected",
      poolId: "pool-a",
      status: 403,
      error: "forbidden",
    },
    {
      event: "pool-release-rejected",
      poolId: "pool-a",
      status: 400,
      error: "invalid-field",
    },
    {
      event: "pool-release-rejected",
      poolId: "pool-a",
      status: 409,
      error: "unchanged",
    },
    {
      event: "pool-release-rejected",
      poolId: "pool-a",
      status: 401,
      error: "authentication-required",
    },
  ]);
  const published = publishedRelease("0.2.0", digest("b"));
  published.manifest.repository = "registry.example.org/other/runner";
  f.setLatestRelease(published);
  await f.watcher.check();
  const refused = await f.put(3, "pool-a", {
    revision: 0,
    version: "0.2.0",
    digest: digest("b"),
  });
  expect(refused.status).toBe(409);
  expect(f.logs.at(-1)).toEqual({
    event: "pool-release-rejected",
    poolId: "pool-a",
    status: 409,
    error: "release-not-pullable",
  });
  const broken = await createFixture({
    onRunBatch: () => {
      throw new Error(secret);
    },
  });
  expect((await broken.put(3, "pool-b", pin)).status).toBe(503);
  expect(broken.logs).toEqual([
    {
      event: "pool-release-rejected",
      poolId: "pool-b",
      status: 503,
      error: "releases-unavailable",
    },
  ]);
});

test("GET /v1/releases enforces RBAC isolation and immediately reflects out-of-band pool mutations", async () => {
  const f = await createFixture();
  f.resetBatchCalls();

  // User 1 sees only pool-a; user 2 sees only pool-b; wildcard users see both.
  const r1 = await f.get(1);
  expect(r1.status).toBe(200);
  expect((await r1.json()).pools).toMatchObject([
    { poolId: "pool-a", revision: 0 },
  ]);
  expect(f.batchCalls).toBe(1);

  const r2 = await f.get(2);
  expect(r2.status).toBe(200);
  expect((await r2.json()).pools).toMatchObject([
    { poolId: "pool-b", revision: 0 },
  ]);

  const r4 = await f.get(4);
  expect(r4.status).toBe(200);
  expect(
    (await r4.json()).pools.map((p: { poolId: string }) => p.poolId),
  ).toEqual(["pool-a", "pool-b"]);

  // An external revision bump (e.g. policy edit) and pool archive must be visible immediately at the same timestamp.
  await setPoolCapacity(f.sqlite, {
    poolId: "pool-a",
    expectedRevision: 1,
    operatingMaximum: 2,
    actorId: "3",
    now: f.now,
  });
  expect(await archivePool(f.sqlite, "pool-b", 0, "3", f.now)).toBe("archived");

  const r3After = await (await f.get(3)).json();
  expect(r3After.pools).toMatchObject([{ poolId: "pool-a", revision: 1 }]);
  expect((await (await f.get(2)).json()).pools).toEqual([]);
});

test("shared release discovery exposes only verified pins and rejects shorter published repository suffixes", async () => {
  let lists = 0;
  let resolutions = 0;
  let tags = ["1.0.0", "0.2.0", "0.3.0", "latest", "0.3.0"];
  const f = await createFixture({
    registry: {
      async listImageTags() {
        lists++;
        return tags;
      },
      async resolveImageDigest(_id, { tag }) {
        resolutions++;
        if (tag === "1.0.0") throw new Error("private upstream response");
        return tag === "0.2.0" ? digest("b") : digest("c");
      },
    },
  });
  const release = publishedRelease("0.2.0", digest("b"));
  release.manifest.repository = "ghcr.io/other/jatmn/runner";
  f.setLatestRelease(release);
  await f.watcher.check();
  const progress = await (await f.get(3, "?progress=1")).json();
  expect(progress.pools[0].versions).toBeUndefined();
  expect(lists).toBe(0);
  const view = await (await f.get(3, "?discover=1")).json();
  expect(lists).toBe(1);
  expect(resolutions).toBe(3);
  expect(view.pools).toHaveLength(2);
  for (const pool of view.pools) {
    expect(pool).toMatchObject({
      discoveryError: "partial",
      versions: [{ version: "0.3.0", digest: digest("c") }],
      smokeError: null,
    });
  }
  expect(JSON.stringify(view)).not.toContain("private upstream response");

  // The published digest from the wrong repository must stay out of the
  // picker, but verifying and excluding it completes its lookup.
  tags = ["0.2.0", "0.3.0"];
  const complete = await (await f.get(3, "?discover=1")).json();
  expect(complete.pools[0]).toMatchObject({
    discoveryError: null,
    versions: [{ version: "0.3.0", digest: digest("c") }],
    upgradeAvailable: true,
  });
  tags = ["0.2.0"];
  const excluded = await (await f.get(3, "?discover=1")).json();
  expect(excluded.pools[0]).toMatchObject({
    discoveryError: "no-versions",
    versions: [],
    upgradeAvailable: false,
  });
  const rejected = await f.put(3, "pool-a", {
    version: "0.2.0",
    digest: digest("b"),
    revision: 0,
  });
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toMatchObject({
    error: "release-not-pullable",
  });
});

test("PUT /v1/pools/:id/release commits in 2 DB batches, returns fresh state on revision conflict, and reflects watcher updates", async () => {
  const f = await createFixture();
  f.resetBatchCalls();

  // Save uses 2 DB batches: readPoolReleaseWithReplacement + applyPoolRelease (write + readback in one batch).
  const updated = await f.put(3, "pool-a", {
    revision: 0,
    version: "0.2.0",
    digest: digest("b"),
  });
  expect(updated.status).toBe(200);
  expect((await updated.json()).pool).toMatchObject({
    poolId: "pool-a",
    version: "0.2.0",
    digest: digest("b"),
    revision: 1,
    previous: { version: "0.1.0", digest: digest("a") },
  });
  expect(f.batchCalls).toBe(2);

  // Stale revision returns 409 with the latest stored pool release.
  const conflict = await f.put(3, "pool-a", {
    revision: 0,
    version: "0.3.0",
    digest: digest("c"),
  });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({
    error: "revision-conflict",
    pool: { poolId: "pool-a", version: "0.2.0", revision: 1 },
  });

  expect(f.logs).toEqual([
    {
      event: "pool-release-rejected",
      poolId: "pool-a",
      status: 409,
      error: "revision-conflict",
    },
  ]);

  // Watcher updates are reflected live on GET /v1/releases.
  f.setLatestRelease(publishedRelease("0.3.0", digest("c")));
  await f.watcher.check();
  const listed = await (await f.get(1)).json();
  expect(listed.latest).toMatchObject({
    version: "0.3.0",
    digest: digest("c"),
  });
  expect(listed.pools[0]).toMatchObject({
    poolId: "pool-a",
    version: "0.2.0",
    revision: 1,
    upgradeAvailable: true,
  });
});

test("PUT /v1/pools/:id/release enforces upgrade-smoke gating when needsReplacement is true and guards concurrent runner inventory changes", async () => {
  // 1. Live runner on older digest sets needsReplacement === true and requires configured, compatible upgradeSmoke.
  const noSmoke = await createFixture();
  await noSmoke.sqlite.runBatch([
    {
      sql: `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, release_version,
            state, create_request_key, created_at)
          VALUES ('runner-old', 'pool-a', 1, 'a-01', 'app-old', $digest, '0.1.0', 'ready', 'req-old', $now)`,
      args: { $digest: digest("a"), $now: noSmoke.now },
    },
  ]);
  expect(
    await readPoolReleaseWithReplacement(noSmoke.sqlite, "pool-a", digest("b")),
  ).toMatchObject({
    needsReplacement: true,
    pool: { poolId: "pool-a", runners: 1, outdated: 0 },
  });
  expect(
    await readPoolReleaseWithReplacement(noSmoke.sqlite, "pool-a", digest("a")),
  ).toMatchObject({
    needsReplacement: false,
  });

  const preview = await (await noSmoke.get(3, "?discover=1")).json();
  expect(preview.pools).toMatchObject([
    {
      poolId: "pool-a",
      liveDigest: digest("a"),
      smokeError: "upgrade-smoke-not-configured",
    },
    { poolId: "pool-b", liveDigest: null, smokeError: null },
  ]);
  const missingSmoke = await noSmoke.put(3, "pool-a", {
    revision: 0,
    version: "0.2.0",
    digest: digest("b"),
  });
  expect(missingSmoke.status).toBe(409);
  expect(await missingSmoke.json()).toEqual({
    error: "upgrade-smoke-not-configured",
  });

  expect(noSmoke.logs).toEqual([
    {
      event: "pool-release-rejected",
      poolId: "pool-a",
      status: 409,
      error: "upgrade-smoke-not-configured",
    },
  ]);

  // 2. With upgradeSmoke configured, validate unavailable (503), cluster mismatch (409), and matching cluster (200).
  let smokeMode: "error" | "mismatch" | "ok" = "error";
  const checkedClusters: string[] = [];
  const withSmoke = await createFixture({
    upgradeSmoke: {
      async matchesCluster(clusterId) {
        checkedClusters.push(clusterId);
        if (smokeMode === "error")
          throw new ProviderError(
            "forbidden",
            403,
            undefined,
            "synthetic-private-body",
          );
        return smokeMode === "ok";
      },
    },
  });
  await withSmoke.sqlite.runBatch([
    {
      sql: `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, release_version,
            state, create_request_key, created_at)
          VALUES ('runner-old', 'pool-a', 1, 'a-01', 'app-old', $digest, '0.1.0', 'ready', 'req-old', $now)`,
      args: { $digest: digest("a"), $now: withSmoke.now },
    },
  ]);

  const preflight = async () =>
    (await (await withSmoke.get(3, "?discover=1")).json()).pools[0].smokeError;
  expect(await preflight()).toBe("upgrade-smoke-pipeline-unavailable");
  const unavailable = await withSmoke.put(3, "pool-a", {
    revision: 0,
    version: "0.2.0",
    digest: digest("b"),
  });
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({
    error: "upgrade-smoke-pipeline-unavailable",
  });

  smokeMode = "mismatch";
  expect(await preflight()).toBe("upgrade-smoke-cluster-mismatch");
  const mismatch = await withSmoke.put(3, "pool-a", {
    revision: 0,
    version: "0.2.0",
    digest: digest("b"),
  });
  expect(mismatch.status).toBe(409);
  expect(await mismatch.json()).toEqual({
    error: "upgrade-smoke-cluster-mismatch",
  });

  smokeMode = "ok";
  expect(await preflight()).toBeNull();
  const accepted = await withSmoke.put(3, "pool-a", {
    revision: 0,
    version: "0.2.0",
    digest: digest("b"),
  });
  expect(accepted.status).toBe(200);
  expect(withSmoke.logs).toEqual([
    {
      event: "pool-release-rejected",
      poolId: "pool-a",
      status: 503,
      error: "upgrade-smoke-pipeline-unavailable",
      providerStatus: 403,
    },
    {
      event: "pool-release-rejected",
      poolId: "pool-a",
      status: 409,
      error: "upgrade-smoke-cluster-mismatch",
    },
  ]);
  expect((await accepted.json()).pool).toMatchObject({
    poolId: "pool-a",
    version: "0.2.0",
    digest: digest("b"),
    revision: 1,
    runners: 1,
    outdated: 1,
  });
  expect(checkedClusters).toEqual(["c", "c", "c", "c", "c", "c"]);

  // 3. When a pool has no runners at read time (needsReplacement === false), a runner appearing before
  //    applyPoolRelease triggers the runner-inventory-changed guard and returns 409 with fresh pool state.
  let injected = false;
  const raced = await createFixture({
    async onRunBatch(callIndex, sqlite) {
      // Call 1 is readPoolReleaseWithReplacement; inject a live runner right before call 2 (applyPoolRelease).
      if (callIndex === 2 && !injected) {
        injected = true;
        await sqlite.runBatch([
          {
            sql: `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, release_version,
                  state, create_request_key, created_at)
                VALUES ('runner-race', 'pool-a', 1, 'a-01', 'app-race', $digest, '0.1.0', 'ready', 'req-race', 1800000000000)`,
            args: { $digest: digest("a") },
          },
        ]);
      }
    },
  });
  raced.resetBatchCalls();
  const conflict = await raced.put(3, "pool-a", {
    revision: 0,
    version: "0.2.0",
    digest: digest("b"),
  });
  expect(conflict.status).toBe(409);
  expect(raced.logs).toEqual([
    {
      event: "pool-release-rejected",
      poolId: "pool-a",
      status: 409,
      error: "runner-inventory-changed",
    },
  ]);
  expect(await conflict.json()).toMatchObject({
    error: "runner-inventory-changed",
    pool: {
      poolId: "pool-a",
      version: "0.1.0",
      revision: 0,
      runners: 1,
      outdated: 0,
    },
  });
});

test("ReleaseWatcher.start() is idempotent, prevents duplicate timers across restarts, and preserves error semantics", async () => {
  let checks = 0;
  let now = 100;
  const firstCheckGate = Promise.withResolvers<PublishedRelease>();
  const secondCheckStarted = Promise.withResolvers<void>();
  const secondCheckGate = Promise.withResolvers<PublishedRelease>();

  const watcher = new ReleaseWatcher({
    source: {
      async latest() {
        const call = ++checks;
        if (call === 1) return firstCheckGate.promise;
        if (call === 2) {
          secondCheckStarted.resolve();
          return secondCheckGate.promise;
        }
        return publishedRelease("1.0.0", digest("e"));
      },
    },
    channel: "stable",
    intervalMs: 15,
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
  // Let all .finally() callbacks on the first check schedule their timers, then stop().
  // Without #runId, the stale start() chain's timer would leak past stop() and fire after 15ms.
  await Promise.resolve();
  watcher.stop();
  expect(watcher.state).toMatchObject({
    release: { manifest: { version: "0.9.0" } },
    checkedAt: 100,
    error: null,
  });
  await Bun.sleep(25);
  expect(checks).toBe(1);

  // Restarting launches the next check cleanly; failing it retains the last good release.
  now = 200;
  watcher.start();
  await secondCheckStarted.promise;
  expect(checks).toBe(2);
  const secondDone = watcher.check();
  watcher.stop();
  secondCheckGate.reject(new ReleaseCheckError("unavailable"));
  await secondDone;

  // Failed check keeps the last good release while recording error and checkedAt.
  expect(checks).toBe(2);
  expect(watcher.state).toMatchObject({
    release: { manifest: { version: "0.9.0" } },
    checkedAt: 200,
    error: "unavailable",
  });

  await Bun.sleep(25);
  expect(checks).toBe(2);
});

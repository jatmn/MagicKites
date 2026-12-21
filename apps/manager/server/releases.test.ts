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

test("live replacements gate only Buildkite pools on upgrade smoke and guard concurrent inventory changes", async () => {
  // 1. Live runner on older digest sets needsReplacement === true and requires configured, compatible upgradeSmoke.
  const noSmoke = await createFixture();
  await seedRunner(noSmoke, "runner-old", 1, digest("a"));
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

  const checkSupervised = async (f: typeof noSmoke) => {
    await seedRunner(f, "supervised", 1, digest("a"), "pool-b");
    // User 2 can discover only pool-b. Even a cached pipeline error for its cluster must stay on pool-a.
    const discovered = await (await f.get(2, "?discover=1")).json();
    expect(discovered.pools).toMatchObject([
      { poolId: "pool-b", smokeError: null },
    ]);
    const next = { revision: 0, version: "0.2.0", digest: digest("b") };
    expect((await f.put(3, "pool-b", next)).status).toBe(200);
    // The missing registry is still reported, independently of smoke checks.
    const stored = await (await f.get(2)).json();
    expect(stored.pools[0]).toMatchObject({
      smokeError: null,
      rollout: { state: "registry-error" },
    });
    // Once the new image is live, restoring the previous pin requires another replacement.
    await f.sqlite.runBatch([
      {
        sql: "UPDATE runners SET release_digest = $digest, release_version = '0.2.0' WHERE runner_id = 'supervised'",
        args: { $digest: next.digest },
      },
    ]);
    const previous = { revision: 1, version: "0.1.0", digest: digest("a") };
    expect((await f.put(3, "pool-b", previous)).status).toBe(200);
  };
  await noSmoke.sqlite.runBatch([
    {
      sql: `UPDATE pools SET routing_backend = 'github', org_slug = NULL, cluster_id = NULL, queue_id = NULL,
      queue_key = NULL, encrypted_agent_token = NULL WHERE pool_id = 'pool-b'`,
    },
  ]);
  await checkSupervised(noSmoke);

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
  await seedRunner(withSmoke, "runner-old", 1, digest("a"));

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

  await withSmoke.sqlite.runBatch([
    {
      sql: "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-b'",
    },
  ]);
  await checkSupervised(withSmoke);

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

test("GET /v1/releases answers from the last discovery and never waits on a slow registry", async () => {
  let lists = 0;
  let smokeChecks = 0;
  const registry = Promise.withResolvers<void>();
  const listing = Promise.withResolvers<void>();
  const f = await createFixture({
    registry: {
      async listImageTags() {
        lists++;
        listing.resolve();
        await registry.promise;
        return ["0.2.0", "0.3.0"];
      },
      async resolveImageDigest(_id, { tag }) {
        await registry.promise;
        return tag === "0.2.0" ? digest("b") : digest("c");
      },
    },
    upgradeSmoke: {
      async matchesCluster() {
        smokeChecks++;
        await registry.promise;
        return true;
      },
    },
  });
  await f.sqlite.runBatch([
    {
      sql: `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, release_version,
            state, create_request_key, created_at)
          VALUES ('runner-a1', 'pool-a', 1, 'a-01', 'app-a1', $digest, '0.1.0', 'ready', 'req-a1', $now)`,
      args: { $digest: digest("a"), $now: f.now },
    },
  ]);

  // Nothing discovered yet: the stored state comes back without a registry or smoke call.
  const started = performance.now();
  const first = await (await f.get(3)).json();
  const firstMs = performance.now() - started;
  expect(firstMs).toBeLessThan(1_000);
  expect(lists).toBe(0);
  expect(smokeChecks).toBe(0);
  expect(first.pools[0]).toMatchObject({ poolId: "pool-a", version: "0.1.0" });
  expect(first.pools[0].versions).toBeUndefined();
  expect(first.pools[0].smokeError).toBeUndefined();

  // Discovery runs as its own request. While it waits on the registry, stored reads still answer first.
  const order: string[] = [];
  const discovering = f.get(3, "?discover=1").then(async (response) => {
    order.push("discover");
    return response.json();
  });
  await listing.promise;
  const during = await (await f.get(3)).json();
  order.push("stored");
  expect(during.pools[0].versions).toBeUndefined();
  expect(order).toEqual(["stored"]);
  registry.resolve();
  const discovered = await discovering;
  expect(order).toEqual(["stored", "discover"]);
  expect(discovered.pools[0]).toMatchObject({
    versions: [
      { version: "0.3.0", digest: digest("c") },
      { version: "0.2.0", digest: digest("b") },
    ],
    discoveryError: null,
    smokeError: null,
    upgradeAvailable: true,
  });

  // The next stored read shows the same results without asking the registry again.
  const cached = await (await f.get(3)).json();
  expect(lists).toBe(1);
  expect(smokeChecks).toBe(1);
  expect(cached.pools[0]).toMatchObject({
    versions: discovered.pools[0].versions,
    discoveryError: null,
    smokeError: null,
    upgradeAvailable: true,
  });
  // A read-only user sees the cached results only for the pools its grant shows.
  expect((await (await f.get(2)).json()).pools).toMatchObject([
    { poolId: "pool-b", versions: discovered.pools[1].versions },
  ]);

  // A newly published release was not filtered into the cached list, so the list waits for discovery.
  f.setLatestRelease(publishedRelease("0.4.0", digest("d")));
  await f.watcher.check();
  const republished = await (await f.get(3)).json();
  expect(republished.pools[0].versions).toBeUndefined();
  expect(republished.pools[0].smokeError).toBeNull();
});

test("a slow registry delays only the discovery request", async () => {
  const delayMs = 1_500;
  const f = await createFixture({
    registry: {
      async listImageTags() {
        await Bun.sleep(delayMs);
        return ["0.2.0"];
      },
      async resolveImageDigest() {
        return digest("b");
      },
    },
  });
  const timed = async (query: string) => {
    const started = performance.now();
    await (await f.get(3, query)).json();
    return performance.now() - started;
  };
  const stored = await timed("");
  const discovered = await timed("?discover=1");
  expect(stored).toBeLessThan(250);
  expect(discovered).toBeGreaterThanOrEqual(delayMs - 50);
});

async function seedRunner(
  f: Awaited<ReturnType<typeof createFixture>>,
  runnerId: string,
  slot: number,
  releaseDigest: string,
  poolId = "pool-a",
) {
  await f.sqlite.runBatch([
    {
      sql: `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, release_version,
            state, create_request_key, created_at)
          VALUES ($runner, $pool, $slot, $name, $app, $digest, '0.1.0', 'ready', $key, $now)`,
      args: {
        $runner: runnerId,
        $slot: slot,
        $pool: poolId,
        $name: `${poolId.slice(-1)}-0${slot}`,
        $app: `app-${runnerId}`,
        $digest: releaseDigest,
        $key: `req-${runnerId}`,
        $now: f.now,
      },
    },
  ]);
}

/** The control loop's latest observation of pool-a's runners. */
async function observe(
  f: Awaited<ReturnType<typeof createFixture>>,
  activity: Record<string, "idle" | "busy" | "paused">,
) {
  await f.sqlite.runBatch([
    {
      sql: `INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json)
          VALUES ('pool-a', $at / 300000 * 300000, $at, 'DE', $runners)
          ON CONFLICT (pool_id, slot) DO UPDATE SET observed_at = excluded.observed_at, runners_json = excluded.runners_json`,
      args: {
        $at: f.now,
        $runners: JSON.stringify(
          Object.entries(activity).map(([runnerId, value]) => ({
            runnerId,
            activity: value,
            state: "ready",
          })),
        ),
      },
    },
  ]);
}

async function replacement(
  f: Awaited<ReturnType<typeof createFixture>>,
  values: {
    id: string;
    phase: string;
    at: number;
    finishedAt?: number;
    errorCode?: string;
    reason?: string;
  },
) {
  await f.sqlite.runBatch([
    {
      sql: `INSERT INTO operations (id, pool_id, runner_id, request_key, request_hash, expected_revision, kind,
            affects_capacity, target_json, initiator_type, initiator_id, reason, policy_revision, phase, next_at,
            deadline, finished_at, error_code, activity_at)
          VALUES ($id, 'pool-a', 'runner-old', $id, $id, 0, 'replace-runner', 1, '{"upgrade":true}', 'system',
            'control-loop', $reason, 0, $phase, $at, $at + 7200000, $finished, $error, $at)`,
      args: {
        $id: values.id,
        $reason: values.reason ?? "upgrade",
        $phase: values.phase,
        $at: values.at,
        $finished: values.finishedAt ?? null,
        $error: values.errorCode ?? null,
      },
    },
  ]);
}

test("each pool's rollout reports what it waits on from stored runner, observation and operation state", async () => {
  let registryUp = true;
  const f = await createFixture({
    registry: {
      async listImageTags() {
        if (!registryUp) throw new Error("synthetic registry outage");
        return ["0.1.0"];
      },
      async resolveImageDigest() {
        return digest("a");
      },
    },
    upgradeSmoke: { matchesCluster: async () => true },
  });
  const rollout = async () => {
    const view = await (await f.get(3)).json();
    expect(view.pools[1]).toMatchObject({ poolId: "pool-b", rollout: null });
    return view.pools[0].rollout;
  };
  // A pool on its pinned release with no runners has nothing to roll out.
  expect(await rollout()).toBeNull();
  await seedRunner(f, "runner-old", 1, digest("z"));
  await seedRunner(f, "runner-new", 2, digest("a"));
  const packed = {
    sql: `UPDATE runners SET resource_limits_json = '{"containersPerPod":2,"replicas":3}' WHERE slot = 1`,
  };
  await f.sqlite.runBatch([packed]);
  const base = { runners: 7, remaining: 6 };
  expect((await (await f.get(3)).json()).pools[0]).toMatchObject({
    runners: 7,
    outdated: 6,
  });

  // Not yet observed: the rollout waits, and nothing can be retried.
  expect(await rollout()).toMatchObject({
    ...base,
    state: "waiting",
    reason: null,
    candidates: [],
  });
  await observe(f, { "runner-old": "busy", "runner-new": "idle" });
  await f.sqlite.runBatch([
    {
      sql: `INSERT INTO runner_activity (runner_id, generation, active_job_id, observed_at)
          VALUES ('runner-old', 1, '00000000-0000-4000-8000-00000000b001', $now)`,
      args: { $now: f.now },
    },
  ]);
  expect(await rollout()).toMatchObject({
    ...base,
    state: "waiting-for-busy",
    runnerIds: ["runner-old"],
    candidates: [],
    // The job a Force update would end, canceled through Buildkite on a Buildkite pool.
    jobs: [
      {
        runnerId: "runner-old",
        jobId: "00000000-0000-4000-8000-00000000b001",
        canceled: true,
      },
    ],
  });
  await f.sqlite.runBatch([{ sql: "DELETE FROM runner_activity" }]);
  await observe(f, { "runner-old": "paused", "runner-new": "idle" });
  expect(await rollout()).toMatchObject({
    state: "waiting-for-paused",
    reason: null,
    runnerIds: ["runner-old"],
  });
  await observe(f, { "runner-old": "idle", "runner-new": "busy" });
  expect(await rollout()).toMatchObject({
    state: "waiting",
    reason: null,
    candidates: ["runner-old"],
  });

  // A pass can decline the replacement without submitting an operation.
  await f.sqlite.runBatch([
    {
      sql: `INSERT INTO pool_activity (pool_id, generation, state, observed_at, snapshot_json)
      SELECT pool_id, 0, 'idle', $at, json_object('rolloutWait', json_object('revision', revision, 'reason', 'budget-hold'))
      FROM pools WHERE pool_id = 'pool-a'`,
      args: { $at: f.now },
    },
  ]);
  expect(await rollout()).toMatchObject({
    state: "waiting",
    reason: "budget-hold",
  });
  await f.sqlite.runBatch([
    {
      sql: "UPDATE pool_activity SET snapshot_json = json_set(snapshot_json, '$.rolloutWait.revision', -1)",
    },
  ]);
  expect(await rollout()).toMatchObject({ reason: null });

  // The latest rollout replacement explains the state, with when it last changed.
  const at = f.now - 60_000;
  await replacement(f, { id: "op-1", phase: "drain", at });
  expect(await rollout()).toMatchObject({
    state: "replacing",
    runnerIds: ["runner-old"],
    since: at,
  });

  async function finish(phase: string, errorCode: string, reason = "upgrade") {
    await f.sqlite.runBatch([{ sql: "DELETE FROM operations" }]);
    await replacement(f, {
      id: `op-${errorCode}`,
      phase,
      at,
      finishedAt: at,
      errorCode,
      reason,
    });
  }
  async function needsAttention(reason: string) {
    await finish("needs_attention", reason);
    expect(await rollout()).toMatchObject({ state: "needs-attention", reason });
  }
  await finish("deferred", "upgrade-smoke-failed");
  expect(await rollout()).toMatchObject({
    state: "smoke-failed",
    reason: "upgrade-smoke-failed",
    since: at,
  });
  expect((await rollout()).smokeRetry).toBeUndefined();
  // The engine parks a failed check for readback; Releases offers its retry once, as the route accepts it.
  const parkSmoke = (progress: string) =>
    f.sqlite.runBatch([
      {
        sql: `UPDATE operations SET phase = 'needs_attention', provider_effect_uncertain = 1, progress_json = $progress`,
        args: { $progress: progress },
      },
    ]);
  await parkSmoke('{"step":"smoke"}');
  expect((await rollout()).smokeRetry).toEqual({
    operationId: "op-upgrade-smoke-failed",
    queued: false,
  });
  await parkSmoke('{"step":"smoke","triggerPending":true}');
  expect((await rollout()).smokeRetry).toMatchObject({ queued: true });
  await needsAttention("replacement-preflight-unknown");
  await finish("deferred", "replacement-headroom");
  expect(await rollout()).toMatchObject({
    state: "waiting",
    reason: "replacement-headroom",
    candidates: ["runner-old"],
  });
  // Superseded is a normal end. An unconfirmed check still needs attention.
  await finish("deferred", "upgrade-smoke-superseded");
  expect(await rollout()).toMatchObject({ state: "waiting", reason: null });
  await needsAttention("upgrade-smoke-unconfirmed");
  await needsAttention("upgrade-smoke-trigger-deadline");
  await needsAttention("upgrade-smoke-read-unavailable");
  await finish("deferred", "upgrade-smoke-cluster-mismatch");
  expect(await rollout()).toMatchObject({
    state: "smoke-failed",
    reason: "upgrade-smoke-cluster-mismatch",
  });
  // An idle refresh is not part of the rollout.
  await finish(
    "needs_attention",
    "replacement-preflight-unknown",
    "idle-refresh",
  );
  expect(await rollout()).toMatchObject({ state: "waiting", reason: null });

  // A failed registry lookup is shown once discovery has run.
  registryUp = false;
  await f.get(3, "?discover=1");
  expect(await rollout()).toMatchObject({
    state: "registry-error",
    reason: "registry-unavailable",
  });
  // A smoke pipeline that can't run blocks a release rollout.
  const noSmoke = await createFixture();
  await seedRunner(noSmoke, "runner-old", 1, digest("z"));
  await noSmoke.get(3, "?discover=1");
  expect((await (await noSmoke.get(3)).json()).pools[0].rollout).toMatchObject({
    state: "smoke-failed",
    reason: "upgrade-smoke-not-configured",
  });

  // A pool that is off or shutting down waits until it runs again.
  await f.sqlite.runBatch([
    { sql: "UPDATE pools SET power_off = 1 WHERE pool_id = 'pool-a'" },
  ]);
  expect(await rollout()).toMatchObject({
    state: "waiting-for-paused",
    reason: "pool-off",
  });
  await f.sqlite.runBatch([
    { sql: "UPDATE pools SET power_off = 0 WHERE pool_id = 'pool-a'" },
  ]);

  // A release change after the last failure starts over, and counts from the change.
  await finish("deferred", "upgrade-smoke-failed");
  registryUp = true;
  await f.get(3, "?discover=1");
  const changed = await f.put(3, "pool-a", {
    revision: 0,
    version: "0.2.0",
    digest: digest("b"),
  });
  expect(changed.status).toBe(200);
  expect((await changed.json()).pool).toMatchObject({
    runners: 7,
    outdated: 7,
  });
  expect(await rollout()).toMatchObject({
    state: "waiting",
    reason: null,
    since: f.now,
    runners: 7,
    remaining: 7,
  });

  // The updated sibling stays live while the packed app retires first.
  await replacement(f, { id: "restore", phase: "inspect", at: f.now });
  await f.sqlite.runBatch([
    {
      sql: "UPDATE runners SET state = 'deleted', deleted_at = created_at WHERE runner_id = 'runner-old'",
    },
    {
      sql: "UPDATE runners SET release_digest = $current WHERE runner_id = 'runner-new'",
      args: { $current: digest("b") },
    },
    {
      sql: `UPDATE operations SET target_json = '{"runnerId":"runner-old","upgrade":true,"retireFirst":true}',
          progress_json = '{"restoreTo":7}' WHERE id = 'restore'`,
    },
  ]);
  const pending = {
    runners: 7,
    outdated: 6,
    rollout: { ...base, state: "replacing", candidates: [] },
  };
  expect((await (await f.get(3)).json()).pools[0]).toMatchObject(pending);
  await f.sqlite.runBatch([
    {
      sql: "UPDATE operations SET error_code = 'application-quota' WHERE id = 'restore'",
    },
  ]);
  expect(await rollout()).toMatchObject({
    ...base,
    state: "waiting",
    reason: "application-quota",
  });

  await seedRunner(f, "runner-next", 1, digest("b"));
  await f.sqlite.runBatch([
    packed,
    {
      sql: "UPDATE runners SET state = 'starting', create_request_key = 'restore:1' WHERE runner_id = 'runner-next'",
    },
    {
      sql: `UPDATE operations SET error_code = NULL, progress_json = '{"step":"smoke","restoreTo":7,"runnerId":"runner-next"}' WHERE id = 'restore'`,
    },
  ]);
  expect((await (await f.get(3)).json()).pools[0]).toMatchObject(pending);
  await f.sqlite.runBatch([
    {
      sql: "UPDATE runners SET state = 'ready' WHERE runner_id = 'runner-next'",
    },
  ]);
  expect(await rollout()).toBeNull();

  // On a GitHub pool the engine can't cancel the job; deleting the runner interrupts it.
  const github = await createFixture({
    upgradeSmoke: { matchesCluster: async () => true },
  });
  await seedRunner(github, "runner-old", 1, digest("z"));
  await observe(github, { "runner-old": "busy" });
  await github.sqlite.runBatch([
    {
      sql: `INSERT INTO runner_activity (runner_id, generation, active_job_id, observed_at)
          VALUES ('runner-old', 1, '00000000-0000-4000-8000-00000000b002', $now)`,
      args: { $now: github.now },
    },
    {
      sql: `UPDATE pools SET routing_backend = 'github', org_slug = NULL, cluster_id = NULL, queue_id = NULL,
          queue_key = NULL, encrypted_agent_token = NULL WHERE pool_id = 'pool-a'`,
    },
  ]);
  expect((await (await github.get(3)).json()).pools[0].rollout).toMatchObject({
    state: "waiting-for-busy",
    jobs: [
      {
        runnerId: "runner-old",
        jobId: "00000000-0000-4000-8000-00000000b002",
        canceled: false,
      },
    ],
  });

  // A saved runner setup rolls out the same way.
  const setup = await createFixture();
  await seedRunner(setup, "runner-old", 1, digest("a"));
  await setup.sqlite.runBatch([
    packed,
    {
      sql: "UPDATE pools SET config_revision = config_revision + 1 WHERE pool_id = 'pool-a'",
    },
  ]);
  expect((await (await setup.get(3)).json()).pools[0].rollout).toMatchObject({
    state: "waiting",
    runners: 6,
    remaining: 6,
  });
  await replacement(setup, {
    id: "config",
    phase: "inspect",
    at: setup.now,
    reason: "config-rollout",
  });
  await setup.sqlite.runBatch([
    { sql: "UPDATE runners SET state = 'deleted', deleted_at = created_at" },
    {
      sql: `UPDATE operations SET target_json = '{"runnerId":"runner-old","configRevision":1,"retireFirst":true}', progress_json = '{"restoreTo":6}'`,
    },
  ]);
  expect((await (await setup.get(3)).json()).pools[0]).toMatchObject({
    outdated: 0,
    rollout: { state: "replacing", runners: 6, remaining: 6, candidates: [] },
  });
});

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubGrants } from "../auth/grants.ts";
import { createPool } from "../../../packages/control/store/operations.ts";
import { SqliteControlStore } from "../../../packages/control/store/sqlite.ts";
import { recordJobResources } from "../../../packages/control/store/telemetry.ts";
import { createUsageRoutes } from "./usage.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

const day = 86_400_000;
const now = Date.UTC(2026, 11, 15, 12, 0, 0);

function jobId(n: number): string {
  return `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`;
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "usage-routes-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SqliteControlStore(join(dir, "store.sqlite"), () => now, {
    synchronous: "OFF",
    journalMode: "MEMORY",
  });
  cleanup.push(() => store.close());
  const lease = store.claimLease("usage-route-test", day)!;
  store.applyMigrations(lease);

  for (const [i, poolId] of ["pool-a", "pool-b"].entries()) {
    await createPool(store, {
      poolId, orgSlug: "o", clusterId: "c", queueId: "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b", queueKey: `q${i}`, region: "DE",
      registryId: "1", namePattern: `p${i}-%02d`, encryptedAgentToken: new Uint8Array([1]), desiredVersion: "1",
      image: { namespace: "j", name: "r", digest: `sha256:${"b".repeat(64)}` }, adminCeiling: 4, actorId: "1", now, namePrefix: `p${i}-`,
    });
    await store.runBatch([{
      sql: `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
        VALUES ($runner, $pool, 1, $runner, $app, 'digest', 'ready', $req, $at)`,
      args: { $runner: `runner-${poolId}`, $pool: poolId, $app: `app-${poolId}`, $req: `req-${poolId}`, $at: now },
    }]);
  }

  // Current month job telemetry (within trailing 7 days of Dec 15 12:00 UTC).
  await recordJobResources(store, [
    {
      jobId: jobId(1), runnerId: "runner-pool-a", poolId: "pool-a", podId: "pod-a",
      startedAt: 1000, finishedAt: 1060, peakMemoryBytes: 512 * 1024 * 1024, cpuSeconds: 90,
      diskGrowthBytes: 1024, oomKills: 1, throttledSeconds: 2.5, checkoutSeconds: 5, artifactSeconds: 3,
      reportedAt: now - 2 * day,
    },
    {
      jobId: jobId(2), runnerId: "runner-pool-b", poolId: "pool-b", podId: "pod-b",
      startedAt: 2000, finishedAt: 2060, peakMemoryBytes: 256 * 1024 * 1024, cpuSeconds: 30,
      diskGrowthBytes: 2048, oomKills: 0, throttledSeconds: 0, checkoutSeconds: 2, artifactSeconds: 1,
      reportedAt: now - day,
    },
    // Prior month telemetry (Nov 28 UTC: within trailing 7 days of Dec 1 00:00 UTC).
    {
      jobId: jobId(3), runnerId: "runner-pool-a", poolId: "pool-a", podId: "pod-a",
      startedAt: 3000, finishedAt: 3060, peakMemoryBytes: 1024 * 1024 * 1024, cpuSeconds: 120,
      diskGrowthBytes: 4096, oomKills: 0, throttledSeconds: 0, checkoutSeconds: 4, artifactSeconds: 2,
      reportedAt: Date.UTC(2026, 10, 28, 12, 0, 0),
    },
  ], now);

  const grants = new GitHubGrants("1:admin:*,2:read-only:pool-a");
  const route = createUsageRoutes({
    store,
    grants,
    verified: new Set(),
    now: () => now,
    async readPrincipal(request) {
      const id = request.headers.get("X-Test-User");
      if (!id) return null;
      const githubUserId = Number(id);
      return { githubUserId, login: `user-${id}`, role: grants.roleFor(githubUserId) ?? "read-only" };
    },
  });

  return { route };
}

test("GET /v1/usage returns runner-reported 7-day jobInsights scoped by RBAC and period", async () => {
  const { route } = await setup();

  // Installation admin sees both pools' current 7-day job insights.
  const adminRes = await route(new Request("https://manager.test/v1/usage", { headers: { "X-Test-User": "1" } }));
  expect(adminRes.status).toBe(200);
  const adminBody = await adminRes.json() as {
    period: { current: boolean };
    jobInsights: { source: string; windowDays: number; from: number; to: number; pools: Array<{ poolId: string; jobCount: number; oomKills: number; throttledJobs: number; maxPeakMemoryBytes: number }> };
  };
  expect(adminBody.period.current).toBe(true);
  expect(adminBody.jobInsights).toMatchObject({
    source: "runner-reported",
    windowDays: 7,
    from: now - 7 * day,
    to: now,
  });
  expect(adminBody.jobInsights.pools.map((p) => p.poolId)).toEqual(["pool-a", "pool-b"]);
  expect(adminBody.jobInsights.pools[0]).toMatchObject({
    poolId: "pool-a",
    jobCount: 1,
    oomKills: 1,
    throttledJobs: 1,
    maxPeakMemoryBytes: 512 * 1024 * 1024,
  });

  // Pool-scoped viewer sees only pool-a in jobInsights and gets 404 for pool-b.
  const scopedRes = await route(new Request("https://manager.test/v1/usage", { headers: { "X-Test-User": "2" } }));
  expect(scopedRes.status).toBe(200);
  const scopedBody = await scopedRes.json() as typeof adminBody;
  expect(scopedBody.jobInsights.pools.map((p) => p.poolId)).toEqual(["pool-a"]);

  const deniedPool = await route(new Request("https://manager.test/v1/usage?pool=pool-b", { headers: { "X-Test-User": "2" } }));
  expect(deniedPool.status).toBe(404);

  // Historical month (2026-11) scopes jobInsights to the trailing 7 days ending at period.endMs (Dec 1 00:00 UTC).
  const novRes = await route(new Request("https://manager.test/v1/usage?month=2026-11", { headers: { "X-Test-User": "1" } }));
  expect(novRes.status).toBe(200);
  const novBody = await novRes.json() as typeof adminBody;
  expect(novBody.period.current).toBe(false);
  expect(novBody.jobInsights.to).toBe(Date.UTC(2026, 11, 1));
  expect(novBody.jobInsights.from).toBe(Date.UTC(2026, 11, 1) - 7 * day);
  expect(novBody.jobInsights.pools).toHaveLength(1);
  expect(novBody.jobInsights.pools[0]).toMatchObject({
    poolId: "pool-a",
    jobCount: 1,
    maxPeakMemoryBytes: 1024 * 1024 * 1024,
  });

  // Unauthenticated and ungranted requests still enforce auth boundaries.
  expect((await route(new Request("https://manager.test/v1/usage"))).status).toBe(401);
  expect((await route(new Request("https://manager.test/v1/usage", { headers: { "X-Test-User": "999" } }))).status).toBe(403);
});

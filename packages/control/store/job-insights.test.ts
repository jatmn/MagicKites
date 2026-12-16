import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteControlStore } from "./sqlite.ts";
import { createPool } from "./operations.ts";
import { recordJobResources, type JobResources } from "./telemetry.ts";
import { readPoolJobInsights } from "./job-insights.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

const day = 86_400_000;
const baseTime = Date.UTC(2026, 11, 10, 12, 0, 0);

async function fixture(poolIds = ["pool-a", "pool-b"]) {
  const dir = mkdtempSync(join(tmpdir(), "job-insights-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SqliteControlStore(
    join(dir, "store.sqlite"),
    () => baseTime,
    {
      synchronous: "OFF",
      journalMode: "MEMORY",
    },
  );
  cleanup.push(() => store.close());
  const lease = store.claimLease("insights-test", day)!;
  store.applyMigrations(lease);

  for (let i = 0; i < poolIds.length; i++) {
    const poolId = poolIds[i]!;
    await createPool(store, {
      poolId,
      orgSlug: "o",
      clusterId: "c",
      queueId: "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b",
      queueKey: `q${i}`,
      region: "DE",
      registryId: "1",
      namePattern: `p${i}-%02d`,
      encryptedAgentToken: new Uint8Array([1]),
      desiredVersion: "1",
      image: { namespace: "j", name: "r", digest: `sha256:${"a".repeat(64)}` },
      adminCeiling: 4,
      actorId: "1",
      now: baseTime,
      namePrefix: `p${i}-`,
    });
    await store.runBatch([
      {
        sql: `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
        VALUES ($runner, $pool, 1, $runner, $app, 'digest', 'ready', $req, $at)`,
        args: {
          $runner: `runner-${poolId}`,
          $pool: poolId,
          $app: `app-${poolId}`,
          $req: `req-${poolId}`,
          $at: baseTime,
        },
      },
    ]);
  }
  return store;
}

function jobId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

test("aggregates per-pool memory p95/max, CPU cores, OOM kills, throttling, phases and disk growth", async () => {
  const store = await fixture(["pool-a", "pool-b"]);
  // 20 jobs in pool-a with peak memory 100 MiB .. 2000 MiB (100 MiB steps).
  const jobs: JobResources[] = Array.from({ length: 20 }, (_, i) => ({
    jobId: jobId(i + 1),
    runnerId: "runner-pool-a",
    poolId: "pool-a",
    podId: "pod-a",
    startedAt: 1_700_000_000 + i * 100,
    // 60 seconds wall duration except job 0 has 0s (clamped to 1s).
    finishedAt: 1_700_000_000 + i * 100 + (i === 0 ? 0 : 60),
    peakMemoryBytes: (i + 1) * 100 * 1024 * 1024,
    // Job 0: 2 cpuSeconds / max(1, 0) = 2 cores; Jobs 1..19: 60 cpuSeconds / 60s = 1 core.
    cpuSeconds: i === 0 ? 2 : 60,
    diskGrowthBytes: i === 19 ? 50_000 : -10_000,
    oomKills: i === 18 ? 2 : 0,
    // Threshold is strictly > 1 second: 1.0 does not count, 1.5 and 3.5 count (2 throttled jobs).
    throttledSeconds: i === 1 ? 1.0 : i === 2 ? 1.5 : i === 3 ? 3.5 : 0,
    checkoutSeconds: i < 2 ? 10 + i * 2 : null,
    artifactSeconds: i < 2 ? 4 + i * 4 : null,
    reportedAt: baseTime - day + i * 1_000,
  }));
  // 1 job in pool-b with all nullable metrics null (and negative disk growth).
  jobs.push({
    jobId: jobId(99),
    runnerId: "runner-pool-b",
    poolId: "pool-b",
    podId: "pod-b",
    startedAt: 1_700_000_500,
    finishedAt: 1_700_000_530,
    peakMemoryBytes: null,
    cpuSeconds: null,
    diskGrowthBytes: -512,
    oomKills: null,
    throttledSeconds: null,
    checkoutSeconds: null,
    artifactSeconds: null,
    reportedAt: baseTime - day,
  });

  await recordJobResources(store, jobs, baseTime);

  const insights = await readPoolJobInsights(store, {
    poolIds: "*",
    from: baseTime - 7 * day,
    to: baseTime,
  });
  expect(insights).toHaveLength(2);

  const poolA = insights[0]!;
  expect(poolA.poolId).toBe("pool-a");
  expect(poolA.jobCount).toBe(20);
  expect(poolA.maxPeakMemoryBytes).toBe(20 * 100 * 1024 * 1024);
  // 95th percentile of 1..20 is item 19 (1900 MiB).
  expect(poolA.p95PeakMemoryBytes).toBe(19 * 100 * 1024 * 1024);
  expect(poolA.maxCpuCores).toBeCloseTo(2, 6);
  expect(poolA.avgCpuCores).toBeCloseTo((2 + 19 * 1) / 20, 6);
  expect(poolA.oomKills).toBe(2);
  expect(poolA.throttledSeconds).toBeCloseTo(6.0, 6);
  expect(poolA.throttledJobs).toBe(2);
  expect(poolA.avgCheckoutSeconds).toBeCloseTo(11, 6);
  expect(poolA.avgArtifactSeconds).toBeCloseTo(6, 6);
  expect(poolA.maxDiskGrowthBytes).toBe(50_000);

  expect(insights[1]).toEqual({
    poolId: "pool-b",
    jobCount: 1,
    maxPeakMemoryBytes: null,
    p95PeakMemoryBytes: null,
    avgCpuCores: null,
    maxCpuCores: null,
    oomKills: 0,
    throttledSeconds: 0,
    throttledJobs: 0,
    avgCheckoutSeconds: null,
    avgArtifactSeconds: null,
    maxDiskGrowthBytes: -512,
  });
});

test("enforces poolIds RBAC scope and [from, to) time window strictly", async () => {
  const store = await fixture(["pool-a", "pool-b"]);
  const from = baseTime - 7 * day;
  const to = baseTime;
  await recordJobResources(
    store,
    [
      // Strictly before window -> excluded.
      {
        jobId: jobId(1),
        runnerId: "runner-pool-a",
        poolId: "pool-a",
        podId: "pod-a",
        startedAt: 100,
        finishedAt: 160,
        peakMemoryBytes: 1000,
        cpuSeconds: 10,
        diskGrowthBytes: 0,
        oomKills: 1,
        throttledSeconds: 5,
        checkoutSeconds: 1,
        artifactSeconds: 1,
        reportedAt: from - 1,
      },
      // At exact `from` -> included.
      {
        jobId: jobId(2),
        runnerId: "runner-pool-a",
        poolId: "pool-a",
        podId: "pod-a",
        startedAt: 200,
        finishedAt: 260,
        peakMemoryBytes: 2000,
        cpuSeconds: 30,
        diskGrowthBytes: 10,
        oomKills: 0,
        throttledSeconds: 0,
        checkoutSeconds: 2,
        artifactSeconds: 3,
        reportedAt: from,
      },
      // At exact `to` -> excluded.
      {
        jobId: jobId(3),
        runnerId: "runner-pool-a",
        poolId: "pool-a",
        podId: "pod-a",
        startedAt: 300,
        finishedAt: 360,
        peakMemoryBytes: 9000,
        cpuSeconds: 60,
        diskGrowthBytes: 99,
        oomKills: 3,
        throttledSeconds: 9,
        checkoutSeconds: 9,
        artifactSeconds: 9,
        reportedAt: to,
      },
      // In window for pool-b -> excluded when scoped to pool-a only.
      {
        jobId: jobId(4),
        runnerId: "runner-pool-b",
        poolId: "pool-b",
        podId: "pod-b",
        startedAt: 400,
        finishedAt: 460,
        peakMemoryBytes: 5000,
        cpuSeconds: 60,
        diskGrowthBytes: 50,
        oomKills: 1,
        throttledSeconds: 4,
        checkoutSeconds: 5,
        artifactSeconds: 5,
        reportedAt: from + day,
      },
    ],
    baseTime,
  );

  const scopedA = await readPoolJobInsights(store, {
    poolIds: ["pool-a"],
    from,
    to,
  });
  expect(scopedA).toHaveLength(1);
  expect(scopedA[0]).toMatchObject({
    poolId: "pool-a",
    jobCount: 1,
    maxPeakMemoryBytes: 2000,
    oomKills: 0,
    throttledJobs: 0,
  });

  // Empty pool grant or invalid range returns [] immediately.
  expect(await readPoolJobInsights(store, { poolIds: [], from, to })).toEqual(
    [],
  );
  expect(
    await readPoolJobInsights(store, { poolIds: "*", from: to, to }),
  ).toEqual([]);

  // Aggregates in SQL in one batch returning at most 1 row per pool per statement.
  const rowCounts: number[][] = [];
  await readPoolJobInsights(
    {
      async runBatch(statements) {
        const results = await store.runBatch(statements);
        rowCounts.push(results.map((r) => r.length));
        return results;
      },
    },
    { poolIds: "*", from, to },
  );
  expect(rowCounts).toEqual([[2, 2]]);
});

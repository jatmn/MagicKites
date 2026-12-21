import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubGrants } from "../auth/grants.ts";
import { readAnalyticsValues } from "../../../packages/control/store/analytics.ts";
import { readUsageHistory } from "../../../packages/control/store/usage-history.ts";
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
      image: { namespace: "j", name: "r", digest: `sha256:${"b".repeat(64)}` },
      adminCeiling: 4,
      actorId: "1",
      now,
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
          $at: now,
        },
      },
    ]);
  }

  // Current month job telemetry (within trailing 7 days of Dec 15 12:00 UTC).
  await recordJobResources(
    store,
    [
      {
        jobId: jobId(1),
        runnerId: "runner-pool-a",
        poolId: "pool-a",
        podId: "pod-a",
        startedAt: 1000,
        finishedAt: 1060,
        peakMemoryBytes: 512 * 1024 * 1024,
        cpuSeconds: 90,
        diskGrowthBytes: 1024,
        oomKills: 1,
        throttledSeconds: 2.5,
        checkoutSeconds: 5,
        artifactSeconds: 3,
        reportedAt: now - 2 * day,
      },
      {
        jobId: jobId(2),
        runnerId: "runner-pool-b",
        poolId: "pool-b",
        podId: "pod-b",
        startedAt: 2000,
        finishedAt: 2060,
        peakMemoryBytes: 256 * 1024 * 1024,
        cpuSeconds: 30,
        diskGrowthBytes: 2048,
        oomKills: 0,
        throttledSeconds: 0,
        checkoutSeconds: 2,
        artifactSeconds: 1,
        reportedAt: now - day,
      },
      // Prior month telemetry (Nov 28 UTC: within trailing 7 days of Dec 1 00:00 UTC).
      {
        jobId: jobId(3),
        runnerId: "runner-pool-a",
        poolId: "pool-a",
        podId: "pod-a",
        startedAt: 3000,
        finishedAt: 3060,
        peakMemoryBytes: 1024 * 1024 * 1024,
        cpuSeconds: 120,
        diskGrowthBytes: 4096,
        oomKills: 0,
        throttledSeconds: 0,
        checkoutSeconds: 4,
        artifactSeconds: 2,
        reportedAt: Date.UTC(2026, 10, 28, 12, 0, 0),
      },
    ],
    now,
  );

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
      return {
        githubUserId,
        login: `user-${id}`,
        role: grants.roleFor(githubUserId) ?? "read-only",
      };
    },
  });

  return { route, store };
}

test("GET /v1/usage scopes volume estimates and 7-day job insights by pool and period", async () => {
  const { route, store } = await setup();
  // A 20 GB app was confirmed a day after intent and deleted after ten days of December.
  // Pool B predates allocation records.
  await store.runBatch([
    {
      sql: `UPDATE runners SET created_at = $start - 16 * $day,
        app_acknowledged_at = $start - 15 * $day,
        volume_gb = 20, state = 'deleted', deleted_at = $start + 10 * $day
        WHERE pool_id = 'pool-a'`,
      args: { $start: Date.UTC(2026, 11, 1), $day: day },
    },
    {
      sql: "UPDATE runners SET created_at = $before WHERE pool_id = 'pool-b'",
      args: { $before: now - day },
    },
  ]);

  // Installation admin sees both pools' current 7-day job insights.
  const adminRes = await route(
    new Request("https://manager.test/v1/usage", {
      headers: { "X-Test-User": "1" },
    }),
  );
  expect(adminRes.status).toBe(200);
  const adminBody = (await adminRes.json()) as {
    period: { current: boolean };
    jobInsights: {
      source: string;
      windowDays: number;
      from: number;
      to: number;
      pools: Array<{
        poolId: string;
        jobCount: number;
        oomKills: number;
        throttledJobs: number;
        maxPeakMemoryBytes: number;
      }>;
    };
  };
  expect(adminBody.period.current).toBe(true);
  expect(adminBody).toMatchObject({
    volumeEstimate: { gbHours: 4800, unknownApps: 1 },
    estimate: { totals: { cost: { total: 0 } } },
  });
  expect(adminBody.jobInsights).toMatchObject({
    source: "runner-reported",
    windowDays: 7,
    from: now - 7 * day,
    to: now,
  });
  expect(adminBody.jobInsights.pools.map((p) => p.poolId)).toEqual([
    "pool-a",
    "pool-b",
  ]);
  expect(adminBody.jobInsights.pools[0]).toMatchObject({
    poolId: "pool-a",
    jobCount: 1,
    oomKills: 1,
    throttledJobs: 1,
    maxPeakMemoryBytes: 512 * 1024 * 1024,
  });

  // Pool-scoped viewer sees only pool-a in jobInsights and gets 404 for pool-b.
  const scopedRes = await route(
    new Request("https://manager.test/v1/usage", {
      headers: { "X-Test-User": "2" },
    }),
  );
  expect(scopedRes.status).toBe(200);
  const scopedBody = (await scopedRes.json()) as typeof adminBody;
  expect(scopedBody).toMatchObject({
    volumeEstimate: {
      gbHours: 4800,
      costMicrodollars: 645_161,
      unknownApps: 0,
    },
  });
  expect(scopedBody.jobInsights.pools.map((p) => p.poolId)).toEqual(["pool-a"]);

  const legacy = await route(
    new Request("https://manager.test/v1/usage?pool=pool-b", {
      headers: { "X-Test-User": "1" },
    }),
  );
  expect(await legacy.json()).toMatchObject({
    volumeEstimate: { gbHours: null, costMicrodollars: null, unknownApps: 1 },
  });

  const deniedPool = await route(
    new Request("https://manager.test/v1/usage?pool=pool-b", {
      headers: { "X-Test-User": "2" },
    }),
  );
  expect(deniedPool.status).toBe(404);

  // Historical month (2026-11) scopes jobInsights to the trailing 7 days ending at period.endMs (Dec 1 00:00 UTC).
  const novRes = await route(
    new Request("https://manager.test/v1/usage?month=2026-11", {
      headers: { "X-Test-User": "1" },
    }),
  );
  expect(novRes.status).toBe(200);
  const novBody = (await novRes.json()) as typeof adminBody;
  expect(novBody.period.current).toBe(false);
  expect(novBody).toMatchObject({
    volumeEstimate: { gbHours: 7200, costMicrodollars: 1_000_000 },
  });
  expect(novBody.jobInsights.to).toBe(Date.UTC(2026, 11, 1));
  expect(novBody.jobInsights.from).toBe(Date.UTC(2026, 11, 1) - 7 * day);
  expect(novBody.jobInsights.pools).toHaveLength(1);
  expect(novBody.jobInsights.pools[0]).toMatchObject({
    poolId: "pool-a",
    jobCount: 1,
    maxPeakMemoryBytes: 1024 * 1024 * 1024,
  });

  // Unauthenticated and ungranted requests still enforce auth boundaries.
  expect(
    (await route(new Request("https://manager.test/v1/usage"))).status,
  ).toBe(401);
  expect(
    (
      await route(
        new Request("https://manager.test/v1/usage", {
          headers: { "X-Test-User": "999" },
        }),
      )
    ).status,
  ).toBe(403);
});

test("Costs history uses scoped pod lifetimes, monthly prices and completed jobs across sources", async () => {
  const { route, store } = await setup();
  const month = Date.UTC(2026, 11, 1);
  const minute = 60_000;
  const hour = 60 * minute;
  const get = (user = "1", params = "") =>
    route(
      new Request("https://manager.test/v1/usage?history=1" + params, {
        headers: user ? { "X-Test-User": user } : {},
      }),
    );
  expect((await get("")).status).toBe(401);
  expect((await get("999")).status).toBe(403);
  expect((await get("2", "&pool=pool-b")).status).toBe(404);
  expect(await (await get()).json()).toMatchObject({ months: [], series: [] });

  await store.runBatch([
    {
      sql: `INSERT INTO metric_watermarks (name, position) VALUES
      ('rollup:hourly', $now), ('rollup:five-minute', $now), ('collected:app-pool-a', $now), ('collected:app-pool-b', $now)`,
      args: { $now: now },
    },
    {
      sql: `INSERT INTO rate_cards (effective_from, cpu_core_hour, ram_block_hour, egress_gb, actor_id, changed_at)
      VALUES ($month, 60000, 600, 10000, '1', $month)`,
      args: { $month: month },
    },
    {
      sql: `INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES
      ('one', 'runner-pool-a', 'app-pool-a', 'DE', $prev, $end),
      ('two', 'runner-pool-b', 'app-pool-b', 'DE', $overlap, $end),
      ('three', 'runner-pool-b', 'app-pool-b', 'DE', $next, $next)`,
      args: {
        $prev: month - minute,
        $end: month + hour - minute,
        $overlap: month + hour - 2 * minute,
        $next: month + hour,
      },
    },
    {
      sql: `INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, started_at, finished_at, outcome, source) VALUES
      ('a', 'runner-pool-a', 'pool-a', 'DE', $prev, $month, 'passed', 'github'),
      ('b', 'runner-pool-b', 'pool-b', 'DE', $month, $end, 'failed', 'buildkite')`,
      args: { $prev: month - minute, $month: month, $end: month + 2 * minute },
    },
    {
      sql: `INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json)
      VALUES ('pool-a', $month, $month, 'DE', '[{"runnerId":"runner-pool-a","activity":"idle"}]')`,
      args: { $month: month },
    },
    {
      sql: `INSERT INTO metric_buckets (tier, scope_kind, scope_id, metric, bucket_start, average, total,
      expected_minutes, complete_minutes, fetched_at) VALUES
      ('hourly', 'pod', 'one', 'cpuCores', $month, 1, NULL, 60, 60, $now),
      ('hourly', 'pod', 'one', 'ramBytes', $month, 1, 120, 60, 60, $now),
      ('hourly', 'pod', 'one', 'outboundBytes', $month, 0, NULL, 60, 60, $now),
      ('five-minute', 'pod', 'one', 'cpuCores', $month, 99, NULL, 5, 5, $now)`,
      args: { $month: month, $now: now },
    },
  ]);
  const all = await (await get()).json();
  expect(all.months).toHaveLength(2);
  expect(all.months[0]).toMatchObject({
    month: "2026-12",
    runnerHours: 1.05,
    jobs: 2,
    jobMinutes: 3,
    peak: 2,
    peakAt: month + hour - 2 * minute,
    cost: 61_200,
    partial: true,
    pools: [
      { poolId: "pool-a", peak: 1 },
      { poolId: "pool-b", peak: 1, cost: null },
    ],
  });
  expect(all.months[1]).toMatchObject({
    month: "2026-11",
    peak: 1,
    peakAt: month - minute,
    partial: true,
    cost: null,
  });
  const scoped = await (await get("2")).json();
  expect(scoped.months[0]).toMatchObject({
    month: "2026-12",
    peak: 1,
    peakAt: month,
    runnerHours: 1,
    jobs: 1,
    jobMinutes: 1,
    partial: false,
    cost: 61_200,
    idleCost: 61_200,
    busyCost: 0,
  });
  expect(JSON.stringify(scoped)).not.toContain("pool-b");
  expect(await (await get("1", "&pool=pool-a")).json()).toEqual(scoped);
  const overview = await (
    await route(
      new Request("https://manager.test/v1/usage?pool=pool-a", {
        headers: { "X-Test-User": "2" },
      }),
    )
  ).json();
  expect(scoped.months[0].cost).toBe(overview.estimate.totals.cost.total);
  await store.runBatch([
    {
      sql: "DELETE FROM metric_watermarks WHERE name = 'collected:app-pool-a'",
    },
    {
      sql: `INSERT INTO cost_snapshots (app_id, pool_id, observed_at, monthly_cost)
      VALUES ('app-pool-a', 'pool-a', $oldest, 100), ('app-pool-b', 'pool-b', $other, 100)`,
      args: { $oldest: Date.UTC(2025, 11, 1), $other: Date.UTC(2026, 2, 1) },
    },
  ]);
  const stalled = await (await get("2")).json();
  expect(stalled.months).toHaveLength(3);
  expect(stalled.months[0]).toMatchObject({
    partial: true,
    peak: 1,
    runnerHours: 1,
    cost: 61_200,
    idleCost: null,
  });
  expect(stalled.months[2]).toMatchObject({
    month: "2025-12",
    partial: true,
    cost: null,
    peak: null,
    runnerHours: null,
  });
  expect(stalled.series).toEqual(scoped.series);
});

test("Costs History includes retained days before the picker and clips the oldest overview", async () => {
  const { route, store } = await setup();
  const from = now - 400 * day;
  const hour = 3_600_000;
  const request = (params: string) =>
    route(
      new Request("https://manager.test/v1/usage?" + params, {
        headers: { "X-Test-User": "2" },
      }),
    );
  await store.runBatch([
    {
      sql: "UPDATE runners SET created_at = $start, app_acknowledged_at = $start, volume_gb = 10 WHERE pool_id = 'pool-a'",
      args: { $start: Date.UTC(2025, 10, 1) },
    },
    {
      sql: `INSERT INTO metric_watermarks (name, position) VALUES
      ('rollup:hourly', $now), ('rollup:five-minute', $now), ('collected:app-pool-a', $now)`,
      args: { $now: now },
    },
    {
      sql: `INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES
      ('old', 'runner-pool-a', 'app-pool-a', 'DE', $before, $end),
      ('carry', 'runner-pool-a', 'app-pool-a', 'DE', $first, $last)`,
      args: {
        $before: from - hour,
        $end: from + hour - 60_000,
        $first: Date.UTC(2025, 10, 30, 23),
        $last: Date.UTC(2025, 11, 1, 0, 59),
      },
    },
    {
      sql: `INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, started_at, finished_at, outcome) VALUES
      ('before', 'runner-pool-a', 'pool-a', 'DE', $before, $before, 'passed'),
      ('at', 'runner-pool-a', 'pool-a', 'DE', $before, $from, 'passed')`,
      args: { $before: from - hour, $from: from },
    },
  ]);
  const history = await (await request("history=1")).json();
  expect(history.months).toMatchObject([
    { month: "2025-12", runnerHours: 1, peakAt: Date.UTC(2025, 11, 1) },
    {
      month: "2025-11",
      jobs: 1,
      jobMinutes: 60,
      partial: true,
      peakAt: from,
      runnerHours: 2,
    },
  ]);
  expect(history.series.map((p: { at: number }) => p.at)).toEqual([
    from,
    Date.UTC(2025, 10, 30, 23),
    Date.UTC(2025, 11, 1),
  ]);
  expect((await request("month=2025-11")).status).toBe(400);
  expect((await request("history=1&month=2025-10")).status).toBe(400);
  const overview = await request("history=1&month=2025-11");
  expect(overview.status).toBe(200);
  expect(await overview.json()).toMatchObject({
    period: { start: Date.UTC(2025, 10, 1) },
    estimate: { from, complete: false },
    volumeEstimate: {
      from: Date.UTC(2025, 10, 1),
      gbHours: 7200,
      costMicrodollars: 1_000_000,
      unknownApps: 0,
    },
  });
});

test("History peaks match Analytics running runners while collection stalls and after it resumes", async () => {
  const { store } = await setup();
  const minute = 60_000;
  const from = Date.UTC(2026, 11, 1);
  const to = from + 6 * minute;
  // The first pod's collection stalls. Extending it to the end of the
  // range would count three runners when the two later pods overlap.
  await store.runBatch([
    {
      sql: `INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES
      ('pending', 'runner-pool-a', 'app-pool-a', 'DE', $from, $from),
      ('later', 'runner-pool-b', 'app-pool-b', 'DE', $second, $fourth),
      ('overlap', 'runner-pool-b', 'app-pool-b', 'DE', $fourth, $fourth)`,
      args: { $from: from, $second: from + minute, $fourth: from + 3 * minute },
    },
    {
      sql: "INSERT INTO metric_watermarks (name, position) VALUES ('collected:app-pool-b', $now)",
      args: { $now: now },
    },
  ]);
  async function compare() {
    const active = await readAnalyticsValues(
      store,
      { group: "fleet", pools: "*", filters: {} },
      {
        from,
        to,
        now,
        native: true,
        readTier: "minute",
        bucketMilliseconds: minute,
      },
      "activePods",
    );
    expect(active.map((row) => row.value).sort()).toEqual([1, 1, 1, 2]);
    const peak = Math.max(...active.map((row) => row.value!));
    const peakAt = active.find((row) => row.value === peak)!.at;
    const history = await readUsageHistory(store, "*", from, to);
    expect(history.months).toMatchObject([{ peak, peakAt, partial: true }]);
    expect(history.series).toEqual([{ at: peakAt, count: peak }]);
  }
  await compare();
  await store.runBatch([
    {
      sql: "INSERT INTO metric_watermarks (name, position) VALUES ('collected:app-pool-a', $now)",
      args: { $now: now },
    },
  ]);
  await compare();
});

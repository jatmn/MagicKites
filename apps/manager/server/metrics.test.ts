import { afterEach, expect, test } from "bun:test";
import { GitHubGrants } from "../auth/grants.ts";
import type { AuthenticatedPrincipal } from "../auth/github.ts";
import type {
  BatchRunner,
  BatchStatement,
} from "../../../packages/control/store/batch.ts";
import { createPool } from "../../../packages/control/store/operations.ts";
import { SqliteControlStore } from "../../../packages/control/store/sqlite.ts";
import { createMetricsRoutes, type SeriesPoint } from "./metrics.ts";

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const dayMs = 24 * hourMs;
const digest = `sha256:${"a".repeat(64)}`;

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

interface MetricsResponse {
  metric: string;
  unit: string;
  scope: { kind: string; id: string | null };
  from: number;
  to: number;
  bucketMilliseconds: number;
  points: SeriesPoint[];
}

async function createFixture(initialNow: number) {
  let now = initialNow;
  const sqlite = new SqliteControlStore(":memory:", () => now);
  cleanup.push(() => sqlite.close());
  const lease = sqlite.claimLease("metrics-test", 86_400_000)!;
  expect(sqlite.applyMigrations(lease)).toBe(true);

  for (const [poolId, queueId, prefix, pattern] of [
    ["pool-a", "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b", "a-", "a-%02d"],
    ["pool-b", "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5c", "b-", "b-%02d"],
    ["pool-c", "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5d", "c-", "c-%02d"],
  ] as const) {
    await createPool(sqlite, {
      poolId,
      orgSlug: "org",
      clusterId: "cluster",
      queueId,
      queueKey: `q-${poolId}`,
      region: "DE",
      registryId: "reg-1",
      namePattern: pattern,
      encryptedAgentToken: new Uint8Array([1]),
      desiredVersion: "0.2.0",
      image: { namespace: "jatmn", name: "runner", digest },
      adminCeiling: 3,
      actorId: "1",
      now,
      namePrefix: prefix,
    });
  }

  let batchCalls = 0;
  const store: BatchRunner = {
    async runBatch(statements: readonly BatchStatement[]) {
      batchCalls++;
      return sqlite.runBatch(statements);
    },
  };

  const grants = new GitHubGrants(
    "1:admin:*,2:read-only:pool-a,3:read-only:pool-a,3:read-only:pool-b",
  );
  const route = createMetricsRoutes({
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
    now: () => now,
  });

  const get = (userId: number | null, query: string) =>
    route(
      new Request(`https://manager.example/v1/metrics?${query}`, {
        headers: userId === null ? {} : { "X-User-Id": String(userId) },
      }),
    );

  async function seedPod(
    poolId: string,
    runnerId: string,
    appId: string,
    podId: string,
    firstSeenAt: number,
    lastSeenAt: number,
  ) {
    await sqlite.runBatch([
      {
        sql: `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, release_version,
                state, create_request_key, created_at)
              VALUES ($runnerId, $poolId, 1, $name, $appId, $digest, '0.2.0', 'ready', $key, $createdAt)`,
        args: {
          $runnerId: runnerId,
          $poolId: poolId,
          $name: `${poolId}-01`,
          $appId: appId,
          $digest: digest,
          $key: `req-${runnerId}`,
          $createdAt: firstSeenAt,
        },
      },
      {
        sql: `INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at)
              VALUES ($podId, $runnerId, $appId, 'DE', $firstSeenAt, $lastSeenAt)`,
        args: {
          $podId: podId,
          $runnerId: runnerId,
          $appId: appId,
          $firstSeenAt: firstSeenAt,
          $lastSeenAt: lastSeenAt,
        },
      },
      {
        sql: `INSERT INTO metric_watermarks (name, position) VALUES ($name, $pos)
              ON CONFLICT (name) DO UPDATE SET position = max(position, excluded.position)`,
        args: { $name: `collected:${appId}`, $pos: lastSeenAt + 10 * minuteMs },
      },
    ]);
  }

  async function seedBuckets(
    rows: Array<{
      tier: "five-minute" | "hourly" | "daily";
      scopeKind: "fleet" | "pool" | "pod";
      scopeId: string;
      metric: "cpuCores" | "ramBytes" | "outboundBytes";
      bucketStart: number;
      average: number | null;
      peak: number | null;
      total: number | null;
      expectedMinutes: number;
      completeMinutes: number;
    }>,
  ) {
    await sqlite.runBatch(
      rows.map((row) => ({
        sql: `INSERT INTO metric_buckets (tier, scope_kind, scope_id, metric, bucket_start, average, peak, total,
              expected_minutes, complete_minutes, fetched_at)
            VALUES ($tier, $scopeKind, $scopeId, $metric, $bucketStart, $average, $peak, $total,
              $expectedMinutes, $completeMinutes, $fetchedAt)`,
        args: {
          $tier: row.tier,
          $scopeKind: row.scopeKind,
          $scopeId: row.scopeId,
          $metric: row.metric,
          $bucketStart: row.bucketStart,
          $average: row.average,
          $peak: row.peak,
          $total: row.total,
          $expectedMinutes: row.expectedMinutes,
          $completeMinutes: row.completeMinutes,
          $fetchedAt: now,
        },
      })),
    );
  }

  async function seedMinutes(
    rows: Array<{
      podId: string;
      poolId: string;
      metric: "cpuCores" | "ramBytes" | "outboundBytes";
      minuteStart: number;
      value: number;
    }>,
  ) {
    await sqlite.runBatch(
      rows.map((row) => ({
        sql: `INSERT INTO pod_minutes (pod_id, pool_id, metric, minute_start, value, partial, source, fetched_at)
            VALUES ($podId, $poolId, $metric, $minuteStart, $value, 0, 'bunny-minute', $fetchedAt)`,
        args: {
          $podId: row.podId,
          $poolId: row.poolId,
          $metric: row.metric,
          $minuteStart: row.minuteStart,
          $value: row.value,
          $fetchedAt: row.minuteStart + minuteMs,
        },
      })),
    );
  }

  return {
    sqlite,
    get,
    seedPod,
    seedBuckets,
    seedMinutes,
    get batchCalls() {
      return batchCalls;
    },
    resetBatchCalls() {
      batchCalls = 0;
    },
    setNow(value: number) {
      now = value;
    },
  };
}

test("GET /v1/metrics coalesces daily, hourly, five-minute, and pod_minutes spans into one batch with exact mergeSpans math", async () => {
  // Jan 4 02:07 UTC -> this-year spans:
  //   [Jan 1 00:00, Jan 4 00:00) daily (3 buckets; Jan 2 left empty as a gap)
  //   [Jan 4 00:00, Jan 4 02:00) hourly (2 hours)
  //   [Jan 4 02:00, Jan 4 02:05) five-minute (1 bucket)
  //   [Jan 4 02:05, Jan 4 02:07) minute / pod_minutes (2 minutes)
  const jan1 = Date.UTC(2027, 0, 1, 0, 0, 0);
  const jan3 = jan1 + 2 * dayMs;
  const jan4 = jan1 + 3 * dayMs;
  const now = jan4 + 2 * hourMs + 7 * minuteMs;
  const f = await createFixture(now);

  await f.seedPod(
    "pool-a",
    "runner-a",
    "app-a",
    "pod-a",
    jan4 + 2 * hourMs + 5 * minuteMs,
    jan4 + 2 * hourMs + 6 * minuteMs,
  );
  await f.seedBuckets([
    // Daily rows for Jan 1 and Jan 3 (Jan 2 intentionally omitted to verify missing history stays a gap).
    {
      tier: "daily",
      scopeKind: "fleet",
      scopeId: "*",
      metric: "outboundBytes",
      bucketStart: jan1,
      average: 100,
      peak: 250,
      total: 144_000,
      expectedMinutes: 1440,
      completeMinutes: 1440,
    },
    {
      tier: "daily",
      scopeKind: "fleet",
      scopeId: "*",
      metric: "outboundBytes",
      bucketStart: jan3,
      average: 200,
      peak: 400,
      total: 288_000,
      expectedMinutes: 1440,
      completeMinutes: 1440,
    },
    // Hourly rows on Jan 4: 00:00 (avg 10, 60m, total 600) and 01:00 (avg 20, 60m, total 1200).
    {
      tier: "hourly",
      scopeKind: "fleet",
      scopeId: "*",
      metric: "outboundBytes",
      bucketStart: jan4,
      average: 10,
      peak: 30,
      total: 600,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
    {
      tier: "hourly",
      scopeKind: "fleet",
      scopeId: "*",
      metric: "outboundBytes",
      bucketStart: jan4 + hourMs,
      average: 20,
      peak: 55,
      total: 1200,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
    // Five-minute row on Jan 4 02:00: avg 40, 5m, total 200, peak 70.
    {
      tier: "five-minute",
      scopeKind: "fleet",
      scopeId: "*",
      metric: "outboundBytes",
      bucketStart: jan4 + 2 * hourMs,
      average: 40,
      peak: 70,
      total: 200,
      expectedMinutes: 5,
      completeMinutes: 5,
    },
    // Also seed ramBytes on Jan 1 to verify ramBytes total is always nulled in chart output.
    {
      tier: "daily",
      scopeKind: "fleet",
      scopeId: "*",
      metric: "ramBytes",
      bucketStart: jan1,
      average: 1_000,
      peak: 2_000,
      total: 99_999,
      expectedMinutes: 1440,
      completeMinutes: 1440,
    },
  ]);
  // Two raw pod_minutes on Jan 4 02:05 (60) and 02:06 (90) -> avg 75, peak 90, total 150, 2m complete.
  await f.seedMinutes([
    {
      podId: "pod-a",
      poolId: "pool-a",
      metric: "outboundBytes",
      minuteStart: jan4 + 2 * hourMs + 5 * minuteMs,
      value: 60,
    },
    {
      podId: "pod-a",
      poolId: "pool-a",
      metric: "outboundBytes",
      minuteStart: jan4 + 2 * hourMs + 6 * minuteMs,
      value: 90,
    },
  ]);

  f.resetBatchCalls();
  const response = await f.get(
    1,
    "metric=outboundBytes&scope=fleet&preset=this-year&timeZone=UTC",
  );
  expect(response.status).toBe(200);
  expect(f.batchCalls).toBe(1);

  const body = (await response.json()) as MetricsResponse;
  expect(body.bucketMilliseconds).toBe(dayMs);
  expect(body.points).toHaveLength(4);
  expect(body.points[0]).toEqual({
    bucketStart: jan1,
    average: 100,
    peak: 250,
    total: 144_000,
    expectedMinutes: 1440,
    completeMinutes: 1440,
  });
  // Jan 2 gap stays null, never zero.
  expect(body.points[1]).toEqual({
    bucketStart: jan1 + dayMs,
    average: null,
    peak: null,
    total: null,
    expectedMinutes: 0,
    completeMinutes: 0,
  });
  expect(body.points[2]).toEqual({
    bucketStart: jan3,
    average: 200,
    peak: 400,
    total: 288_000,
    expectedMinutes: 1440,
    completeMinutes: 1440,
  });
  // Jan 4 merges hourly (120m: 600 + 1200 = 1800) + five-minute (5m: 200) + pod_minutes (2m: 60 + 90 = 150)
  // => weighted average = 2150 / 127 across 127 complete minutes, peak = max(55, 70, 90) = 90.
  // Because Jan 4 is still open (end > now), rollupMinuteSeries leaves its total null and mergeSpans keeps it null.
  expect(body.points[3]!.bucketStart).toBe(jan4);
  expect(body.points[3]!.expectedMinutes).toBe(127);
  expect(body.points[3]!.completeMinutes).toBe(127);
  expect(body.points[3]!.peak).toBe(90);
  expect(body.points[3]!.total).toBeNull();
  expect(body.points[3]!.average).toBeCloseTo(2_150 / 127, 10);

  // Verify ramBytes strips block-minute totals in chart output.
  f.resetBatchCalls();
  const ramRes = await f.get(
    1,
    "metric=ramBytes&scope=fleet&preset=this-year&timeZone=UTC",
  );
  expect(ramRes.status).toBe(200);
  expect(f.batchCalls).toBe(1);
  const ramBody = (await ramRes.json()) as MetricsResponse;
  expect(ramBody.points[0]).toMatchObject({
    bucketStart: jan1,
    average: 1_000,
    peak: 2_000,
    total: null,
  });
});

test("GET /v1/metrics handles calendar this-month across non-UTC offset boundaries in one batch", async () => {
  // Asia/Kolkata is UTC+05:30:
  // Local 2027-02-01 00:00:00 IST == 2027-01-31 18:30:00 UTC.
  // At now = 2027-01-31 22:17:00 UTC (2027-02-01 03:47:00 IST):
  //   from = 18:30 UTC, to = 22:17 UTC, bucketMilliseconds = 2h
  //   Display buckets: [18:00, 20:00), [20:00, 22:00), [22:00, 24:00) => 3 points!
  //   Read spans:
  //     [18:30, 19:00) -> five-minute (leading partial hour before hourly alignment)
  //     [19:00, 22:00) -> hourly (19:00 inside [18:00, 20:00), plus 20:00 & 21:00 combined in [20:00, 22:00))
  //     [22:00, 22:15) -> five-minute
  //     [22:15, 22:17) -> minute / pod_minutes
  const jan31_1800 = Date.UTC(2027, 0, 31, 18, 0, 0);
  const jan31_1830 = jan31_1800 + 30 * minuteMs;
  const jan31_1900 = jan31_1800 + hourMs;
  const jan31_2000 = jan31_1800 + 2 * hourMs;
  const jan31_2100 = jan31_1800 + 3 * hourMs;
  const jan31_2200 = jan31_1800 + 4 * hourMs;
  const now = jan31_2200 + 17 * minuteMs;
  const f = await createFixture(now);

  await f.seedPod(
    "pool-a",
    "runner-a",
    "app-a",
    "pod-a",
    jan31_2200 + 15 * minuteMs,
    jan31_2200 + 16 * minuteMs,
  );
  await f.seedBuckets([
    // Leading five-minute slot [18:30, 18:35): cpu avg 4, peak 5, 5m.
    {
      tier: "five-minute",
      scopeKind: "fleet",
      scopeId: "*",
      metric: "cpuCores",
      bucketStart: jan31_1830,
      average: 4,
      peak: 5,
      total: null,
      expectedMinutes: 5,
      completeMinutes: 5,
    },
    // Hourly [19:00, 20:00) joins the same [18:00, 20:00) display bucket via mergeSpans: avg 2, peak 3, 60m.
    {
      tier: "hourly",
      scopeKind: "fleet",
      scopeId: "*",
      metric: "cpuCores",
      bucketStart: jan31_1900,
      average: 2,
      peak: 3,
      total: null,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
    // Hourly [20:00, 21:00) (avg 1, 30m complete) + [21:00, 22:00) (avg 3, 60m complete) combine into [20:00, 22:00).
    {
      tier: "hourly",
      scopeKind: "fleet",
      scopeId: "*",
      metric: "cpuCores",
      bucketStart: jan31_2000,
      average: 1,
      peak: 2,
      total: null,
      expectedMinutes: 60,
      completeMinutes: 30,
    },
    {
      tier: "hourly",
      scopeKind: "fleet",
      scopeId: "*",
      metric: "cpuCores",
      bucketStart: jan31_2100,
      average: 3,
      peak: 6,
      total: null,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
    // Trailing five-minute [22:00, 22:05): avg 2, peak 2.5, 5m.
    {
      tier: "five-minute",
      scopeKind: "fleet",
      scopeId: "*",
      metric: "cpuCores",
      bucketStart: jan31_2200,
      average: 2,
      peak: 2.5,
      total: null,
      expectedMinutes: 5,
      completeMinutes: 5,
    },
    // Closed multi-span bucket [18:00, 20:00) for additive outboundBytes sums totals across five-minute + hourly spans.
    {
      tier: "five-minute",
      scopeKind: "fleet",
      scopeId: "*",
      metric: "outboundBytes",
      bucketStart: jan31_1830,
      average: 50,
      peak: 80,
      total: 250,
      expectedMinutes: 5,
      completeMinutes: 5,
    },
    {
      tier: "hourly",
      scopeKind: "fleet",
      scopeId: "*",
      metric: "outboundBytes",
      bucketStart: jan31_1900,
      average: 20,
      peak: 40,
      total: 1_200,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
  ]);
  // Trailing pod_minutes [22:15, 22:17): 5 cores, 7 cores -> avg 6, peak 7, 2m.
  await f.seedMinutes([
    {
      podId: "pod-a",
      poolId: "pool-a",
      metric: "cpuCores",
      minuteStart: jan31_2200 + 15 * minuteMs,
      value: 5,
    },
    {
      podId: "pod-a",
      poolId: "pool-a",
      metric: "cpuCores",
      minuteStart: jan31_2200 + 16 * minuteMs,
      value: 7,
    },
  ]);

  f.resetBatchCalls();
  const response = await f.get(
    1,
    "metric=cpuCores&scope=fleet&preset=this-month&timeZone=Asia/Kolkata",
  );
  expect(response.status).toBe(200);
  expect(f.batchCalls).toBe(1);

  const body = (await response.json()) as MetricsResponse;
  expect(body.from).toBe(jan31_1830);
  expect(body.to).toBe(now);
  expect(body.bucketMilliseconds).toBe(2 * hourMs);
  expect(body.points).toHaveLength(3);

  // [18:00, 20:00): merged 5m @ 4 + 60m @ 2 => (20 + 120) / 65, peak 5.
  expect(body.points[0]!.bucketStart).toBe(jan31_1800);
  expect(body.points[0]!.expectedMinutes).toBe(65);
  expect(body.points[0]!.completeMinutes).toBe(65);
  expect(body.points[0]!.peak).toBe(5);
  expect(body.points[0]!.average).toBeCloseTo(140 / 65, 10);

  // [20:00, 22:00): combined 30m @ 1 + 60m @ 3 => (30 + 180) / 90 = 210 / 90, expected 120, complete 90, peak 6.
  expect(body.points[1]!.bucketStart).toBe(jan31_2000);
  expect(body.points[1]!.expectedMinutes).toBe(120);
  expect(body.points[1]!.completeMinutes).toBe(90);
  expect(body.points[1]!.peak).toBe(6);
  expect(body.points[1]!.average).toBeCloseTo(210 / 90, 10);

  // [22:00, 24:00): merged 5m @ 2 + 2m @ (5, 7) => (10 + 12) / 7, peak 7.
  expect(body.points[2]!.bucketStart).toBe(jan31_2200);
  expect(body.points[2]!.expectedMinutes).toBe(7);
  expect(body.points[2]!.completeMinutes).toBe(7);
  expect(body.points[2]!.peak).toBe(7);
  expect(body.points[2]!.average).toBeCloseTo(22 / 7, 10);

  // Verify mergeSpans sums totals across five-minute + hourly spans on the closed [18:00, 20:00) bucket.
  f.resetBatchCalls();
  const outboundRes = await f.get(
    1,
    "metric=outboundBytes&scope=fleet&preset=this-month&timeZone=Asia/Kolkata",
  );
  expect(outboundRes.status).toBe(200);
  expect(f.batchCalls).toBe(1);
  const outboundBody = (await outboundRes.json()) as MetricsResponse;
  expect(outboundBody.points[0]!.bucketStart).toBe(jan31_1800);
  expect(outboundBody.points[0]!.total).toBe(1_450);
  expect(outboundBody.points[0]!.peak).toBe(80);
  expect(outboundBody.points[0]!.average).toBeCloseTo(1_450 / 65, 10);
});

test("GET /v1/metrics enforces RBAC across single-pool, multi-pool summed fleet, and pod scopes", async () => {
  const feb1 = Date.UTC(2027, 1, 1, 0, 0, 0);
  const now = feb1 + 2 * hourMs;
  const f = await createFixture(now);

  await f.seedPod("pool-a", "runner-a", "app-a", "pod-a", feb1, feb1 + hourMs);
  await f.seedPod("pool-b", "runner-b", "app-b", "pod-b", feb1, feb1 + hourMs);
  await f.seedBuckets([
    // Hour 00:00: pool-a complete (avg 1, total 60), pool-b complete (avg 2, total 120), pool-c (avg 10, total 600).
    {
      tier: "hourly",
      scopeKind: "pool",
      scopeId: "pool-a",
      metric: "outboundBytes",
      bucketStart: feb1,
      average: 1,
      peak: 3,
      total: 60,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
    {
      tier: "hourly",
      scopeKind: "pool",
      scopeId: "pool-b",
      metric: "outboundBytes",
      bucketStart: feb1,
      average: 2,
      peak: 5,
      total: 120,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
    {
      tier: "hourly",
      scopeKind: "pool",
      scopeId: "pool-c",
      metric: "outboundBytes",
      bucketStart: feb1,
      average: 10,
      peak: 20,
      total: 600,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
    // Hour 01:00: pool-a complete, pool-b incomplete (50/60) -> summed fleet must leave average & total null for hour 01:00.
    {
      tier: "hourly",
      scopeKind: "pool",
      scopeId: "pool-a",
      metric: "outboundBytes",
      bucketStart: feb1 + hourMs,
      average: 4,
      peak: 8,
      total: 240,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
    {
      tier: "hourly",
      scopeKind: "pool",
      scopeId: "pool-b",
      metric: "outboundBytes",
      bucketStart: feb1 + hourMs,
      average: 6,
      peak: 9,
      total: 300,
      expectedMinutes: 60,
      completeMinutes: 50,
    },
    // Pod-level bucket for pod-a.
    {
      tier: "hourly",
      scopeKind: "pod",
      scopeId: "pod-a",
      metric: "outboundBytes",
      bucketStart: feb1,
      average: 1,
      peak: 3,
      total: 60,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
  ]);

  // Unauthenticated caller is rejected with 401.
  expect(
    (
      await f.get(
        null,
        "metric=outboundBytes&scope=fleet&preset=this-month&timeZone=UTC",
      )
    ).status,
  ).toBe(401);

  // User 2 (pool-a only): fleet scope returns pool-a's unsummed rows directly (preserving peak).
  f.resetBatchCalls();
  const singlePoolFleet = await f.get(
    2,
    "metric=outboundBytes&scope=fleet&preset=this-month&timeZone=UTC",
  );
  expect(singlePoolFleet.status).toBe(200);
  expect(f.batchCalls).toBe(1);
  const singleBody = (await singlePoolFleet.json()) as MetricsResponse;
  expect(singleBody.points).toEqual([
    {
      bucketStart: feb1,
      average: (1 * 60 + 4 * 60) / 120,
      peak: 8,
      total: 300,
      expectedMinutes: 120,
      completeMinutes: 120,
    },
  ]);

  // User 2 cannot read pool-b or pod-b.
  expect(
    (
      await f.get(
        2,
        "metric=outboundBytes&scope=pool&id=pool-b&preset=this-month&timeZone=UTC",
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await f.get(
        2,
        "metric=outboundBytes&scope=pod&id=pod-b&preset=this-month&timeZone=UTC",
      )
    ).status,
  ).toBe(404);

  // User 2 can read pod-a (1 pod-ownership lookup + 1 coalesced metrics read batch).
  f.resetBatchCalls();
  const podRes = await f.get(
    2,
    "metric=outboundBytes&scope=pod&id=pod-a&preset=this-month&timeZone=UTC",
  );
  expect(podRes.status).toBe(200);
  expect(f.batchCalls).toBe(2);
  expect(((await podRes.json()) as MetricsResponse).points).toEqual([
    {
      bucketStart: feb1,
      average: 1,
      peak: 3,
      total: 60,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
  ]);

  // User 3 (pool-a + pool-b, excluding pool-c): fleet scope sums pool-a & pool-b per stored bucket,
  // drops peak to null, omits pool-c, and treats incomplete hour 01:00 as unmeasured for the sum.
  f.resetBatchCalls();
  const multiPoolFleet = await f.get(
    3,
    "metric=outboundBytes&scope=fleet&preset=this-month&timeZone=UTC",
  );
  expect(multiPoolFleet.status).toBe(200);
  expect(f.batchCalls).toBe(1);
  expect(((await multiPoolFleet.json()) as MetricsResponse).points).toEqual([
    {
      bucketStart: feb1,
      average: 3, // only hour 00:00 (1 + 2) had every granted pool complete
      peak: null,
      total: null, // hour 01:00 was incomplete so the 2h display total stays unknown
      expectedMinutes: 120,
      completeMinutes: 60,
    },
  ]);
});

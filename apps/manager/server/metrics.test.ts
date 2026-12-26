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

type Metric = "cpuCores" | "ramBytes" | "outboundBytes";
const tierMinutes = { "five-minute": 5, hourly: 60, daily: 1440 };

const point = (
  bucketStart: number,
  [average, peak, total]: [number | null, number | null, number | null],
  expectedMinutes: number,
  completeMinutes = expectedMinutes,
) => ({
  bucketStart,
  average,
  peak,
  total,
  expectedMinutes,
  completeMinutes,
});

const month = (scope: string) =>
  `metric=outboundBytes&scope=${scope}&preset=this-month&timeZone=UTC`;

async function createFixture(now: number) {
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

  /** A successful read, checked against the number of store batches it may use. */
  async function read(userId: number, query: string, batches = 1) {
    batchCalls = 0;
    const response = await get(userId, query);
    expect(response.status).toBe(200);
    expect(batchCalls).toBe(batches);
    return (await response.json()) as MetricsResponse;
  }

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

  /** Each row covers all of its tier's minutes unless it says how many completed. */
  async function seedBuckets(
    scopeKind: "fleet" | "pool" | "pod",
    scopeId: string,
    rows: Array<
      [
        tier: keyof typeof tierMinutes,
        metric: Metric,
        bucketStart: number,
        average: number,
        peak: number,
        total: number | null,
        completeMinutes?: number,
      ]
    >,
  ) {
    await sqlite.runBatch(
      rows.map(([tier, metric, start, average, peak, total, complete]) => ({
        sql: `INSERT INTO metric_buckets (tier, scope_kind, scope_id, metric, bucket_start, average, peak, total,
              expected_minutes, complete_minutes, fetched_at)
            VALUES ($tier, $scopeKind, $scopeId, $metric, $bucketStart, $average, $peak, $total,
              $expectedMinutes, $completeMinutes, $fetchedAt)`,
        args: {
          $tier: tier,
          $scopeKind: scopeKind,
          $scopeId: scopeId,
          $metric: metric,
          $bucketStart: start,
          $average: average,
          $peak: peak,
          $total: total,
          $expectedMinutes: tierMinutes[tier],
          $completeMinutes: complete ?? tierMinutes[tier],
          $fetchedAt: now,
        },
      })),
    );
  }

  /** Raw minutes of pod-a in pool-a. */
  async function seedMinutes(
    metric: Metric,
    rows: Array<[minuteStart: number, value: number]>,
  ) {
    await sqlite.runBatch(
      rows.map(([minuteStart, value]) => ({
        sql: `INSERT INTO pod_minutes (pod_id, pool_id, metric, minute_start, value, partial, source, fetched_at)
            VALUES ('pod-a', 'pool-a', $metric, $minuteStart, $value, 0, 'bunny-minute', $fetchedAt)`,
        args: {
          $metric: metric,
          $minuteStart: minuteStart,
          $value: value,
          $fetchedAt: minuteStart + minuteMs,
        },
      })),
    );
  }

  return { get, read, seedPod, seedBuckets, seedMinutes };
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
  await f.seedBuckets("fleet", "*", [
    // Daily rows for Jan 1 and Jan 3 (Jan 2 intentionally omitted to verify missing history stays a gap).
    ["daily", "outboundBytes", jan1, 100, 250, 144_000],
    ["daily", "outboundBytes", jan3, 200, 400, 288_000],
    // Hourly rows on Jan 4: 00:00 (avg 10, 60m, total 600) and 01:00 (avg 20, 60m, total 1200).
    ["hourly", "outboundBytes", jan4, 10, 30, 600],
    ["hourly", "outboundBytes", jan4 + hourMs, 20, 55, 1200],
    // Five-minute row on Jan 4 02:00: avg 40, 5m, total 200, peak 70.
    ["five-minute", "outboundBytes", jan4 + 2 * hourMs, 40, 70, 200],
    // Also seed ramBytes on Jan 1 to verify ramBytes total is always nulled in chart output.
    ["daily", "ramBytes", jan1, 1_000, 2_000, 99_999],
  ]);
  // Two raw pod_minutes on Jan 4 02:05 (60) and 02:06 (90) -> avg 75, peak 90, total 150, 2m complete.
  await f.seedMinutes("outboundBytes", [
    [jan4 + 2 * hourMs + 5 * minuteMs, 60],
    [jan4 + 2 * hourMs + 6 * minuteMs, 90],
  ]);

  const body = await f.read(
    1,
    "metric=outboundBytes&scope=fleet&preset=this-year&timeZone=UTC",
  );
  expect(body.bucketMilliseconds).toBe(dayMs);
  expect(body.points).toHaveLength(4);
  expect(body.points.slice(0, 3)).toEqual([
    point(jan1, [100, 250, 144_000], 1440),
    // Jan 2 gap stays null, never zero.
    point(jan1 + dayMs, [null, null, null], 0),
    point(jan3, [200, 400, 288_000], 1440),
  ]);
  // Jan 4 merges hourly (120m: 600 + 1200 = 1800) + five-minute (5m: 200) + pod_minutes (2m: 60 + 90 = 150)
  // => weighted average = 2150 / 127 across 127 complete minutes, peak = max(55, 70, 90) = 90.
  // Because Jan 4 is still open (end > now), rollupMinuteSeries leaves its total null and mergeSpans keeps it null.
  const [, , , open] = body.points;
  expect(open).toMatchObject({
    bucketStart: jan4,
    expectedMinutes: 127,
    completeMinutes: 127,
    peak: 90,
    total: null,
  });
  expect(open?.average).toBeCloseTo(2_150 / 127, 10);

  // Verify ramBytes strips block-minute totals in chart output.
  const ram = await f.read(
    1,
    "metric=ramBytes&scope=fleet&preset=this-year&timeZone=UTC",
  );
  expect(ram.points[0]).toMatchObject({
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
  await f.seedBuckets("fleet", "*", [
    // Leading five-minute slot [18:30, 18:35): cpu avg 4, peak 5, 5m.
    ["five-minute", "cpuCores", jan31_1830, 4, 5, null],
    // Hourly [19:00, 20:00) joins the same [18:00, 20:00) display bucket via mergeSpans: avg 2, peak 3, 60m.
    ["hourly", "cpuCores", jan31_1900, 2, 3, null],
    // Hourly [20:00, 21:00) (avg 1, 30m complete) + [21:00, 22:00) (avg 3, 60m complete) combine into [20:00, 22:00).
    ["hourly", "cpuCores", jan31_2000, 1, 2, null, 30],
    ["hourly", "cpuCores", jan31_2100, 3, 6, null],
    // Trailing five-minute [22:00, 22:05): avg 2, peak 2.5, 5m.
    ["five-minute", "cpuCores", jan31_2200, 2, 2.5, null],
    // Closed multi-span bucket [18:00, 20:00) for additive outboundBytes sums totals across five-minute + hourly spans.
    ["five-minute", "outboundBytes", jan31_1830, 50, 80, 250],
    ["hourly", "outboundBytes", jan31_1900, 20, 40, 1_200],
  ]);
  // Trailing pod_minutes [22:15, 22:17): 5 cores, 7 cores -> avg 6, peak 7, 2m.
  await f.seedMinutes("cpuCores", [
    [jan31_2200 + 15 * minuteMs, 5],
    [jan31_2200 + 16 * minuteMs, 7],
  ]);

  const body = await f.read(
    1,
    "metric=cpuCores&scope=fleet&preset=this-month&timeZone=Asia/Kolkata",
  );
  expect(body.from).toBe(jan31_1830);
  expect(body.to).toBe(now);
  expect(body.bucketMilliseconds).toBe(2 * hourMs);
  expect(body.points).toHaveLength(3);
  for (const [i, bucketStart, expectedMinutes, completeMinutes, peak, sum] of [
    // [18:00, 20:00): merged 5m @ 4 + 60m @ 2 => (20 + 120) / 65, peak 5.
    [0, jan31_1800, 65, 65, 5, 140],
    // [20:00, 22:00): combined 30m @ 1 + 60m @ 3 => (30 + 180) / 90 = 210 / 90, expected 120, complete 90, peak 6.
    [1, jan31_2000, 120, 90, 6, 210],
    // [22:00, 24:00): merged 5m @ 2 + 2m @ (5, 7) => (10 + 12) / 7, peak 7.
    [2, jan31_2200, 7, 7, 7, 22],
  ] as const) {
    expect(body.points[i]).toMatchObject({
      bucketStart,
      expectedMinutes,
      completeMinutes,
      peak,
    });
    expect(body.points[i]?.average).toBeCloseTo(sum / completeMinutes, 10);
  }

  // Verify mergeSpans sums totals across five-minute + hourly spans on the closed [18:00, 20:00) bucket.
  const outbound = await f.read(
    1,
    "metric=outboundBytes&scope=fleet&preset=this-month&timeZone=Asia/Kolkata",
  );
  expect(outbound.points[0]).toMatchObject({
    bucketStart: jan31_1800,
    total: 1_450,
    peak: 80,
  });
  expect(outbound.points[0]?.average).toBeCloseTo(1_450 / 65, 10);
});

test("GET /v1/metrics enforces RBAC across single-pool, multi-pool summed fleet, and pod scopes", async () => {
  const feb1 = Date.UTC(2027, 1, 1, 0, 0, 0);
  const now = feb1 + 2 * hourMs;
  const f = await createFixture(now);

  await f.seedPod("pool-a", "runner-a", "app-a", "pod-a", feb1, feb1 + hourMs);
  await f.seedPod("pool-b", "runner-b", "app-b", "pod-b", feb1, feb1 + hourMs);
  // Hour 00:00: pool-a complete (avg 1, total 60), pool-b complete (avg 2, total 120), pool-c (avg 10, total 600).
  // Hour 01:00: pool-a complete, pool-b incomplete (50/60) -> summed fleet must leave average & total null for hour 01:00.
  await f.seedBuckets("pool", "pool-a", [
    ["hourly", "outboundBytes", feb1, 1, 3, 60],
    ["hourly", "outboundBytes", feb1 + hourMs, 4, 8, 240],
  ]);
  await f.seedBuckets("pool", "pool-b", [
    ["hourly", "outboundBytes", feb1, 2, 5, 120],
    ["hourly", "outboundBytes", feb1 + hourMs, 6, 9, 300, 50],
  ]);
  await f.seedBuckets("pool", "pool-c", [
    ["hourly", "outboundBytes", feb1, 10, 20, 600],
  ]);
  await f.seedBuckets("pod", "pod-a", [
    ["hourly", "outboundBytes", feb1, 1, 3, 60],
  ]);

  // Unauthenticated caller is rejected with 401.
  expect((await f.get(null, month("fleet"))).status).toBe(401);

  // User 2 (pool-a only): fleet scope returns pool-a's unsummed rows directly (preserving peak).
  expect((await f.read(2, month("fleet"))).points).toEqual([
    point(feb1, [(1 * 60 + 4 * 60) / 120, 8, 300], 120),
  ]);

  // User 2 cannot read pool-b or pod-b.
  expect((await f.get(2, month("pool&id=pool-b"))).status).toBe(404);
  expect((await f.get(2, month("pod&id=pod-b"))).status).toBe(404);

  // User 2 can read pod-a (1 pod-ownership lookup + 1 coalesced metrics read batch).
  expect((await f.read(2, month("pod&id=pod-a"), 2)).points).toEqual([
    point(feb1, [1, 3, 60], 60),
  ]);

  // User 3 (pool-a + pool-b, excluding pool-c): fleet scope sums pool-a & pool-b per stored bucket,
  // drops peak to null, omits pool-c, and treats incomplete hour 01:00 as unmeasured for the sum.
  expect((await f.read(3, month("fleet"))).points).toEqual([
    // Only hour 00:00 (1 + 2) had every granted pool complete, so the 2h display total stays unknown.
    point(feb1, [3, null, null], 120, 60),
  ]);

  // Each pool measured four of five minutes. Which ones isn't stored, so their sum is unknown, not zero.
  const partial: Parameters<typeof f.seedBuckets>[2] = [
    ["five-minute", "cpuCores", feb1 + hourMs, 1, 1, null, 4],
  ];
  await f.seedBuckets("pool", "pool-a", partial);
  await f.seedBuckets("pool", "pool-b", partial);
  const recent = "metric=cpuCores&scope=fleet&preset=24h";
  const at = async (user: number) =>
    (await f.read(user, recent)).points.filter(
      ({ bucketStart }) => bucketStart === feb1 + hourMs,
    );
  expect(await at(3)).toEqual([point(feb1 + hourMs, [null, null, null], 5, 0)]);
  // One pool needs no sum and keeps its measured minutes.
  expect(await at(2)).toEqual([point(feb1 + hourMs, [1, 1, null], 5, 4)]);
});

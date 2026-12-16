import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderError } from "../../providers/http.ts";
import { SqliteControlStore } from "../store/sqlite.ts";
import { createPool, setFleetCapacity } from "../store/operations.ts";
import { readBuckets, readPodMinutes } from "../store/metrics.ts";
import {
  collectMetrics,
  rollupTiers,
  type MetricsDependencies,
} from "./metrics.ts";

const minute = 60_000;
const digest = `sha256:${"b".repeat(64)}`;
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "metrics-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, "store.sqlite");
  let now = Date.parse("2026-11-30T10:00:30Z");
  const store = new SqliteControlStore(filename, () => now, {
    synchronous: "OFF",
    journalMode: "MEMORY",
  });
  const observe = new Database(filename);
  observe.run("PRAGMA synchronous = OFF");
  cleanup.push(
    () => observe.close(),
    () => store.close(),
  );
  const lease = store.claimLease("metrics-test", 86_400_000)!;
  store.applyMigrations(lease);
  await createPool(store, {
    poolId: "pool-a",
    orgSlug: "org",
    clusterId: "c",
    queueId: "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b",
    queueKey: "ci",
    region: "DE",
    registryId: "1",
    namePattern: "ci-%02d",
    encryptedAgentToken: new Uint8Array([1]),
    desiredVersion: "0.2.0",
    image: { namespace: "jatmn", name: "runner", digest },
    adminCeiling: 3,
    actorId: "1",
    now,
    namePrefix: "ci-",
  });
  await setFleetCapacity(store, {
    applicationQuota: 10,
    fleetCeiling: 10,
    expectedRevision: 0,
    actorId: "1",
    now,
  });
  observe.run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key,
    created_at) VALUES ('runner-1', 'pool-a', 1, 'ci-01', 'app-1', '${digest}', 'ready', 'k', 1)`);

  // Bunny reports CPU as a percent of an 8-core allocation; the newest minute is still open.
  let cpuAllocation: number | null = 8;
  const chartValues = new Map<number, number>();
  const deps: MetricsDependencies = {
    store,
    lease: () => lease,
    now: () => now,
    bunny: {
      getApp: async () => {
        throw new Error("unexpected app lookup");
      },
      getOverview: async () => ({
        status: "active",
        activeInstances: 1,
        desiredInstances: 1,
        limits: {
          cpuCores: cpuAllocation,
          ramBytes: 1,
          outboundBytesPerSecond: null,
        },
        regions: [],
      }),
      getCharts: async (_appId, query) => {
        const buckets = [...chartValues]
          .filter(
            ([at]) =>
              at >= query.from.getTime() - minute && at <= query.to.getTime(),
          )
          .map(([at, value]) => ({ at: new Date(at).toISOString(), value }));
        const series = [{ pod: "pod-1", region: "DE", buckets }];
        return {
          instances: [],
          cpuPercent: series,
          ramBytes: series,
          trafficBytes: series,
          ephemeralStorageBytes: series,
          ephemeralStorageLimitBytes: [],
          volumeCapacity: [],
          releases: [],
        };
      },
    },
  };
  return {
    store,
    observe,
    deps,
    chartValues,
    setAllocation(value: number | null) {
      cpuAllocation = value;
      // Use a fresh client reference so mid-test allocation changes bypass the per-client overview cache.
      deps.bunny = { ...deps.bunny };
    },
    advance(ms: number) {
      now += ms;
    },
    get now() {
      return now;
    },
  };
}

test("invalid CPU points are logged once and per-app reads report a sanitized failure", async () => {
  const f = await fixture();
  const at = Math.floor(f.now / minute) * minute;
  f.chartValues.set(at - minute, 50);
  f.chartValues.set(at, 25);
  f.setAllocation(-1);
  const logs: unknown[] = [];
  f.deps.log = (event, detail) => logs.push([event, detail]);
  expect(await collectMetrics(f.deps)).toMatchObject({
    failed: 0,
    failedPools: ["pool-a"],
  });
  const { rows } = await readPodMinutes(f.store, {
    poolIds: "*",
    metric: "cpuCores",
    from: at - minute,
    to: f.now,
  });
  expect(rows.map(({ value }) => value)).toEqual([null, null]);
  expect(logs).toEqual([
    ["metrics-cpu-conversion-error", { pool: "pool-a", app: "app-1" }],
  ]);

  f.deps.bunny.getCharts = async () => {
    throw new Error("private diagnostic");
  };
  expect(await collectMetrics(f.deps)).toMatchObject({
    failed: 1,
    failedPools: ["pool-a"],
  });
  expect(logs.at(-1)).toEqual([
    "metrics-app-error",
    { pool: "pool-a", app: "app-1", error: "unexpected" },
  ]);
});

test("stores provider minutes per pod, with CPU in cores and the open minute partial", async () => {
  const f = await fixture();
  const base = Math.floor(f.now / minute) * minute;
  const minuteStart = (offset: number) => base - offset * minute;
  f.chartValues.set(minuteStart(1), 50);
  f.chartValues.set(minuteStart(0), 25);
  expect(await collectMetrics(f.deps)).toEqual({
    apps: 1,
    minutes: 8,
    failed: 0,
    failedPools: [],
  });
  const { pods, rows } = await readPodMinutes(f.store, {
    poolIds: "*",
    metric: "cpuCores",
    from: minuteStart(5),
    to: f.now,
  });
  expect(
    rows.map(({ minuteStart: at, value, partial }) => [at, value, partial]),
  ).toEqual([
    [minuteStart(1), 4, false],
    [minuteStart(0), 2, true],
  ]);
  expect(pods).toEqual([
    expect.objectContaining({ podId: "pod-1", poolId: "pool-a", region: "DE" }),
  ]);

  // A later fetch revises the open minute; an older fetch never overwrites a newer one.
  f.chartValues.set(minuteStart(0), 75);
  f.advance(40_000);
  await collectMetrics(f.deps);
  const revised = await readPodMinutes(f.store, {
    poolIds: "*",
    metric: "cpuCores",
    from: minuteStart(5),
    to: f.now,
  });
  expect(
    revised.rows.find(({ minuteStart: at }) => at === minuteStart(0)),
  ).toMatchObject({ value: 6, partial: false });

  // Without the pod's allocation, CPU can't be converted and stays missing rather than zero.
  f.setAllocation(null);
  f.advance(minute);
  f.chartValues.set(minuteStart(-1), 10);
  await collectMetrics(f.deps);
  const missing = await readPodMinutes(f.store, {
    poolIds: "*",
    metric: "cpuCores",
    from: minuteStart(5),
    to: f.now,
  });
  expect(
    missing.rows.find(({ minuteStart: at }) => at === minuteStart(-1))?.value,
  ).toBeNull();
  const ram = await readPodMinutes(f.store, {
    poolIds: "*",
    metric: "ramBytes",
    from: minuteStart(5),
    to: f.now,
  });
  expect(
    ram.rows.find(({ minuteStart: at }) => at === minuteStart(-1))?.value,
  ).toBe(10);
});

test("rolls closed five-minute buckets up for the fleet, pool and pod, and resumes from its watermark", async () => {
  const f = await fixture();
  const start = Date.parse("2026-11-30T09:50:00Z");
  for (let n = 0; n < 10; n++)
    f.chartValues.set(start + n * minute, n < 5 ? 50 : 100);
  // Collect as the loop would: once a minute while time passes.
  f.advance(-11 * minute);
  for (let n = 0; n < 11; n++) {
    f.advance(minute);
    await collectMetrics(f.deps);
  }
  f.advance(2 * minute);
  expect(await rollupTiers(f.deps)).toBeGreaterThan(0);
  const pool = await readBuckets(f.store, {
    tier: "five-minute",
    scopeKind: "pool",
    scopeIds: ["pool-a"],
    metric: "cpuCores",
    from: start,
    to: start + 10 * minute,
  });
  expect(
    pool.map(({ bucketStart, average, peak, completeMinutes }) => [
      bucketStart,
      average,
      peak,
      completeMinutes,
    ]),
  ).toEqual([
    [start, 4, 4, 5],
    [start + 5 * minute, 8, 8, 5],
  ]);
  for (const [kind, id] of [
    ["fleet", "*"],
    ["pod", "pod-1"],
  ] as const) {
    expect(
      await readBuckets(f.store, {
        tier: "five-minute",
        scopeKind: kind,
        scopeIds: [id],
        metric: "cpuCores",
        from: start,
        to: start + 10 * minute,
      }),
    ).toHaveLength(2);
  }
  // A second run writes nothing new.
  expect(await rollupTiers(f.deps)).toBe(0);
});

test("pruning removes minutes past 48 hours", async () => {
  const f = await fixture();
  const old = Math.floor(f.now / minute) * minute - 3 * 24 * 60 * minute;
  f.observe.run(
    `INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-old', 'runner-1', 'app-1', 'DE', ${old}, ${old})`,
  );
  f.observe
    .run(`INSERT INTO pod_minutes (pod_id, pool_id, metric, minute_start, value, partial, source, fetched_at)
    VALUES ('pod-old', 'pool-a', 'ramBytes', ${old}, 1, 0, 'bunny-minute', ${old + minute})`);
  await rollupTiers(f.deps);
  expect(
    f.observe.query("SELECT count(*) AS n FROM pod_minutes").get(),
  ).toEqual({ n: 0 });
});

/** Two ready runners whose charts report one core per minute, with a switch to fail an app's reads. */
async function twoRunners() {
  const f = await fixture();
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key,
    created_at) VALUES ('runner-2', 'pool-a', 2, 'ci-02', 'app-2', '${digest}', 'ready', 'k2', 1)`);
  const failing = new Set<string>();
  const missing = new Set<string>();
  let allocation = 1;
  // Which pod reports each app's minute; null for none. Minutes are listed newest first when `reversed`.
  let podFor = (appId: string, _at: number): string | null =>
    appId === "app-1" ? "pod-1" : "pod-2";
  let reversed = false;
  const deps: MetricsDependencies = {
    ...f.deps,
    bunny: {
      getApp: async (appId) => {
        if (missing.has(appId)) throw new ProviderError("not-found", 404);
        throw new Error("unexpected app lookup");
      },
      getOverview: async () => ({
        status: "active",
        activeInstances: 1,
        desiredInstances: 1,
        limits: {
          cpuCores: allocation,
          ramBytes: 1,
          outboundBytesPerSecond: null,
        },
        regions: [],
      }),
      getCharts: async (appId, query) => {
        if (missing.has(appId)) throw new ProviderError("not-found", 404);
        if (failing.has(appId)) throw new Error("unavailable");
        const byPod = new Map<string, Array<{ at: string; value: number }>>();
        for (
          let at = Math.floor(query.from.getTime() / minute) * minute;
          at <= query.to.getTime();
          at += minute
        ) {
          const pod = podFor(appId, at);
          if (pod)
            byPod.set(pod, [
              ...(byPod.get(pod) ?? []),
              { at: new Date(at).toISOString(), value: 100 },
            ]);
        }
        const series = [...byPod].map(([pod, buckets]) => ({
          pod,
          region: "DE",
          buckets: reversed ? buckets.reverse() : buckets,
        }));
        return {
          instances: [],
          cpuPercent: series,
          ramBytes: series,
          trafficBytes: series,
          ephemeralStorageBytes: series,
          ephemeralStorageLimitBytes: [],
          volumeCapacity: [],
          releases: [],
        };
      },
    },
  };
  const start = Date.parse("2026-11-30T10:00:00Z");
  /** Run the loop's collection and roll-up once a minute, ten seconds past it. */
  async function run(
    fromMinute: number,
    toMinute: number,
    each: (at: number) => void = () => {},
  ) {
    for (let n = fromMinute; n < toMinute; n++) {
      f.advance(start + n * minute + 10_000 - f.now);
      each(f.now);
      await collectMetrics(deps);
      await rollupTiers(deps);
    }
  }
  const fleet = async (from: number, to: number) =>
    (
      await readBuckets(f.store, {
        tier: "five-minute",
        scopeKind: "fleet",
        scopeIds: ["*"],
        metric: "cpuCores",
        from: start + from * minute,
        to: start + to * minute,
      })
    ).map(({ bucketStart, average, completeMinutes, expectedMinutes }) => [
      (bucketStart - start) / minute,
      average,
      completeMinutes,
      expectedMinutes,
    ]);
  return {
    ...f,
    deps,
    failing,
    missing,
    start,
    run,
    fleet,
    setCpuAllocation(value: number) {
      allocation = value;
      deps.bunny = { ...deps.bunny };
    },
    setPods(next: typeof podFor) {
      podFor = next;
    },
    reverse() {
      reversed = true;
    },
  };
}

test("an app whose reads fail leaves its minutes missing, then backfills them and the buckets are recomputed", async () => {
  const f = await twoRunners();
  await f.run(-15, 0);
  f.failing.add("app-2");
  await f.run(0, 11);
  // While app-2 fails its runner is still expected, so the buckets are incomplete rather than a wrong average.
  expect(await f.fleet(0, 5)).toEqual([[0, null, 0, 5]]);
  f.failing.clear();
  await f.run(11, 20);
  expect(await f.fleet(0, 15)).toEqual([
    [0, 2, 5, 5],
    [5, 2, 5, 5],
    [10, 2, 5, 5],
  ]);
});

test("confirmed removal repairs rolled coverage gaps and a roll-up racing the removal", async () => {
  const f = await twoRunners();
  await f.run(-15, 0);
  f.failing.add("app-2");
  await f.run(0, 11);
  expect(await f.fleet(0, 5)).toEqual([[0, null, 0, 5]]);

  f.advance(2 * minute);
  let removed = false;
  await rollupTiers({
    ...f.deps,
    store: {
      async runBatch(statements) {
        const rows = await f.store.runBatch(statements);
        if (!removed && statements[0]?.sql.includes("FROM pods JOIN runners")) {
          removed = true;
          f.missing.add("app-2");
          expect(await collectMetrics(f.deps)).toMatchObject({
            apps: 1,
            failed: 0,
          });
        }
        return rows;
      },
    },
  });
  expect(removed).toBe(true);
  await rollupTiers(f.deps);
  expect(await f.fleet(0, 10)).toEqual([
    [0, 1, 5, 5],
    [5, 1, 5, 5],
  ]);
});

test("a deleted runner's last open minute doesn't leave a gap in the fleet", async () => {
  const f = await twoRunners();
  await f.run(-15, 15, (at) => {
    if (at > f.start + 3 * minute + 20_000)
      f.observe.run(
        `UPDATE runners SET state = 'deleted', deleted_at = ${at} WHERE runner_id = 'runner-2'`,
      );
  });
  // runner-2 ran through 10:02; its partial 10:03 isn't expected.
  expect(await f.fleet(0, 10)).toEqual([
    [0, 1.6, 5, 5],
    [5, 1, 5, 5],
  ]);
});

test("unchanged minutes aren't rewritten, and an unusable CPU allocation keeps the other metrics", async () => {
  const f = await twoRunners();
  await f.run(0, 3);
  const written = () =>
    f.observe
      .query(
        "SELECT max(fetched_at) AS at FROM pod_minutes WHERE minute_start < ?",
      )
      .get(f.start + minute) as { at: number };
  const before = written().at;
  await f.run(3, 5);
  expect(written().at).toBe(before);

  f.setCpuAllocation(0);
  await f.run(5, 7);
  const ram = await readPodMinutes(f.store, {
    poolIds: "*",
    metric: "ramBytes",
    from: f.start + 5 * minute,
    to: f.start + 6 * minute,
  });
  expect(ram.rows.length).toBeGreaterThan(0);
  const cpu = await readPodMinutes(f.store, {
    poolIds: "*",
    metric: "cpuCores",
    from: f.start + 5 * minute,
    to: f.start + 6 * minute,
  });
  expect(cpu.rows.every(({ value }) => value === null)).toBe(true);
});

test("a pod replaced inside its app ends at its last minute once a read no longer lists it", async () => {
  const f = await twoRunners();
  // pod-2 last reports at 10:02; its replacement pod-2b first reports at 10:08.
  f.setPods((appId, at) =>
    appId === "app-1"
      ? "pod-1"
      : at <= f.start + 2 * minute
        ? "pod-2"
        : at >= f.start + 8 * minute
          ? "pod-2b"
          : null,
  );
  await f.run(-10, 20);
  expect(await f.fleet(0, 15)).toEqual([
    [0, 1.6, 5, 5],
    [5, 1.4, 5, 5],
    [10, 2, 5, 5],
  ]);
});

test("a pod's open minute never counts as seen, whatever order the charts list minutes in", async () => {
  const f = await twoRunners();
  f.reverse();
  await f.run(0, 3);
  const pods = f.observe
    .query(
      "SELECT pod_id AS pod, last_seen_at AS last FROM pods ORDER BY pod_id",
    )
    .all() as Array<{ pod: string; last: number }>;
  // At 10:02:10 the newest closed minute is 10:01.
  expect(pods).toEqual([
    { pod: "pod-1", last: f.start + minute },
    { pod: "pod-2", last: f.start + minute },
  ]);
});

test("a read that no longer lists a pod ends it and recomputes the buckets rolled while it was still expected", async () => {
  const f = await twoRunners();
  await f.run(-15, 0);
  // app-2's reads fail for eleven minutes; when they recover its pod is gone.
  f.failing.add("app-2");
  await f.run(0, 11);
  expect(await f.fleet(0, 5)).toEqual([[0, null, 0, 5]]);
  f.failing.clear();
  f.setPods((appId) => (appId === "app-1" ? "pod-1" : null));
  await f.run(11, 20);
  expect(await f.fleet(0, 10)).toEqual([
    [0, 1, 5, 5],
    [5, 1, 5, 5],
  ]);
  // The recomputed buckets have no row for the gone pod.
  expect(
    await readBuckets(f.store, {
      tier: "five-minute",
      scopeKind: "pod",
      scopeIds: ["pod-2"],
      metric: "cpuCores",
      from: f.start,
      to: f.start + 10 * minute,
    }),
  ).toEqual([]);
});

test("a pod's memory total is its block-minutes, the same in five-minute and hourly buckets", async () => {
  const f = await fixture();
  const hourStart = Date.parse("2026-11-30T09:00:00Z");
  // 64 MiB for half an hour, then 128 MiB: 30 + 60 = 90 block-minutes.
  for (let n = 0; n < 60; n++)
    f.chartValues.set(
      hourStart + n * minute,
      n < 30 ? 64 * 1024 * 1024 : 128 * 1024 * 1024,
    );
  f.advance(hourStart - f.now);
  for (let n = 0; n < 63; n++) {
    f.advance(minute);
    await collectMetrics(f.deps);
    await rollupTiers(f.deps);
  }
  const query = {
    scopeKind: "pod" as const,
    scopeIds: ["pod-1"],
    metric: "ramBytes" as const,
    from: hourStart,
    to: hourStart + 60 * minute,
  };
  const fives = await readBuckets(f.store, { tier: "five-minute", ...query });
  expect(fives.reduce((sum, { total }) => sum + total!, 0)).toBe(90);
  expect(
    (await readBuckets(f.store, { tier: "hourly", ...query })).map(
      ({ total }) => total,
    ),
  ).toEqual([90]);
}, 30_000);

test("a rewind never rewrites a bucket older than the minutes can rebuild", async () => {
  const f = await fixture();
  const day = 24 * 60 * minute;
  const old = Math.floor(f.now / day) * day - 2 * day;
  f.observe
    .run(`INSERT INTO metric_buckets (tier, scope_kind, scope_id, metric, bucket_start, average, peak, total,
      expected_minutes, complete_minutes, fetched_at) VALUES ('daily', 'fleet', '*', 'cpuCores', ${old}, 2, 2, NULL, 1440, 1440, ${old + day})`);
  f.observe.run(
    `INSERT INTO metric_watermarks (name, position) VALUES ('rollup:daily', ${old})`,
  );
  await rollupTiers(f.deps);
  expect(
    await readBuckets(f.store, {
      tier: "daily",
      scopeKind: "fleet",
      scopeIds: ["*"],
      metric: "cpuCores",
      from: old,
      to: old + day,
    }),
  ).toEqual([expect.objectContaining({ average: 2, completeMinutes: 1440 })]);
});

test("catch-up still writes a bucket whose every minute is kept, and keeps a live app's last collection", async () => {
  const f = await fixture();
  // At 10:30, the hour from 11:00 two days ago started 47.5 hours back; all its minutes are still kept.
  f.advance(Date.parse("2026-11-30T10:30:00Z") - f.now);
  const hour = Date.parse("2026-11-28T11:00:00Z");
  f.observe
    .run(`INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at)
    VALUES ('pod-old', 'runner-1', 'app-1', 'DE', ${hour}, ${hour + 59 * minute})`);
  for (let n = 0; n < 60; n++) {
    f.observe
      .run(`INSERT INTO pod_minutes (pod_id, pool_id, metric, minute_start, value, partial, source, fetched_at)
      VALUES ('pod-old', 'pool-a', 'cpuCores', ${hour + n * minute}, 2, 0, 'bunny-minute', ${hour + (n + 1) * minute})`);
  }
  const stale = f.now - 3 * 24 * 60 * minute;
  f.observe.run(
    `INSERT INTO metric_watermarks (name, position) VALUES ('rollup:hourly', ${hour}), ('collected:app-1', ${stale}), ('collected:app-gone', ${stale})`,
  );
  await rollupTiers(f.deps);
  expect(
    await readBuckets(f.store, {
      tier: "hourly",
      scopeKind: "pool",
      scopeIds: ["pool-a"],
      metric: "cpuCores",
      from: hour,
      to: hour + 60 * minute,
    }),
  ).toEqual([expect.objectContaining({ average: 2, completeMinutes: 60 })]);
  // runner-1 is still ready, so its app's three-day-old collection mark survives pruning; an app no runner has loses its.
  expect(
    f.observe
      .query("SELECT name FROM metric_watermarks WHERE name LIKE 'collected:%'")
      .all(),
  ).toEqual([{ name: "collected:app-1" }]);
});

test("with nothing stored, the roll-up still records how far it has measured", async () => {
  const f = await fixture();
  f.observe.run("DELETE FROM runners");
  await rollupTiers(f.deps);
  expect(
    f.observe
      .query(
        "SELECT count(*) AS n FROM metric_watermarks WHERE name LIKE 'rollup:%'",
      )
      .get(),
  ).toEqual({ n: 3 });
});

test("collectMetrics caches positive CPU limits per app within TTL and invalidates on expiry or deletion", async () => {
  const f = await fixture();
  const base = Math.floor(f.now / minute) * minute;
  let overviewCalls = 0;
  let cpuCores: number | null = 4;
  f.deps.bunny = {
    ...f.deps.bunny,
    getOverview: async () => {
      overviewCalls++;
      return {
        status: "active",
        activeInstances: 1,
        desiredInstances: 1,
        limits: { cpuCores, ramBytes: 1, outboundBytesPerSecond: null },
        regions: [],
      };
    },
  };
  f.chartValues.set(base - minute, 50);
  await collectMetrics(f.deps);
  expect(overviewCalls).toBe(1);

  // Within TTL, getOverview is skipped and cached 4-core limit is reused.
  f.advance(minute);
  f.chartValues.set(base, 50);
  cpuCores = 8;
  await collectMetrics(f.deps);
  expect(overviewCalls).toBe(1);
  const beforeExpiry = await readPodMinutes(f.store, {
    poolIds: "*",
    metric: "cpuCores",
    from: base,
    to: base + minute,
  });
  expect(
    beforeExpiry.rows.find(({ minuteStart }) => minuteStart === base)?.value,
  ).toBe(2);

  // Past 10-minute TTL, getOverview refreshes and picks up the new 8-core limit.
  f.advance(10 * minute);
  f.chartValues.set(base + 10 * minute, 50);
  await collectMetrics(f.deps);
  expect(overviewCalls).toBe(2);
  const afterExpiry = await readPodMinutes(f.store, {
    poolIds: "*",
    metric: "cpuCores",
    from: base + 10 * minute,
    to: base + 11 * minute,
  });
  expect(
    afterExpiry.rows.find(
      ({ minuteStart }) => minuteStart === base + 10 * minute,
    )?.value,
  ).toBe(4);

  // Null allocations are never cached, so the next pass fetches again.
  cpuCores = null;
  f.advance(10 * minute);
  await collectMetrics(f.deps);
  expect(overviewCalls).toBe(3);
  f.advance(minute);
  await collectMetrics(f.deps);
  expect(overviewCalls).toBe(4);
});

test("rollupTiers pre-partitions across multiple pools and pods and prunes stale activity, reservations, and job_resources", async () => {
  const f = await fixture();
  await createPool(f.store, {
    poolId: "pool-b",
    orgSlug: "org",
    clusterId: "c",
    queueId: "5f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b",
    queueKey: "ci-b",
    region: "US",
    registryId: "1",
    namePattern: "b-%02d",
    encryptedAgentToken: new Uint8Array([1]),
    desiredVersion: "0.2.0",
    image: { namespace: "jatmn", name: "runner", digest },
    adminCeiling: 3,
    actorId: "1",
    now: f.now,
    namePrefix: "b-",
  });
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key,
    created_at) VALUES ('runner-2', 'pool-b', 1, 'b-01', 'app-2', '${digest}', 'ready', 'k2', 1)`);
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key,
    created_at, deleted_at) VALUES ('runner-gone', 'pool-a', 2, 'ci-02', 'app-gone', '${digest}', 'deleted', 'k3', 1, 100)`);
  const start = Date.parse("2026-11-30T09:50:00Z");
  f.observe
    .run(`INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at)
    VALUES ('pod-1', 'runner-1', 'app-1', 'DE', ${start}, ${start + 4 * minute}),
           ('pod-2', 'runner-2', 'app-2', 'US', ${start}, ${start + 4 * minute})`);
  for (let i = 0; i < 5; i++) {
    f.observe
      .run(`INSERT INTO pod_minutes (pod_id, pool_id, metric, minute_start, value, partial, source, fetched_at)
      VALUES ('pod-1', 'pool-a', 'cpuCores', ${start + i * minute}, 2, 0, 'bunny-minute', ${start + (i + 1) * minute}),
             ('pod-2', 'pool-b', 'cpuCores', ${start + i * minute}, 6, 0, 'bunny-minute', ${start + (i + 1) * minute})`);
  }
  const day = 24 * 60 * minute;
  f.observe
    .run(`INSERT INTO runner_activity (runner_id, generation, observed_at)
    VALUES ('runner-1', 1, ${f.now}), ('runner-gone', 1, ${f.now - 1000})`);
  f.observe
    .run(`INSERT INTO operations (id, pool_id, request_key, request_hash, expected_revision, kind, affects_capacity,
      target_json, initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline, finished_at)
    VALUES ('op-old', 'pool-a', 'rk1', 'rh1', 0, 'scale', 1, '{}', 'system', 'loop', 'test', 0, 'done', 1, 2, 2),
           ('op-new', 'pool-a', 'rk2', 'rh2', 0, 'scale', 1, '{}', 'system', 'loop', 'test', 0, 'done', 1, 2, 2)`);
  f.observe
    .run(`INSERT INTO capacity_reservations (operation_id, scope_kind, scope_id, instances, reserved_at, covered_until)
    VALUES ('op-old', 'fleet', '*', 1, 1, ${f.now - day - 1}), ('op-new', 'fleet', '*', 1, 1, ${f.now})`);
  f.observe
    .run(`INSERT INTO job_resources (job_id, runner_id, pool_id, pod_id, started_at, finished_at, reported_at)
    VALUES ('00000000-0000-4000-8000-000000000001', 'runner-1', 'pool-a', 'pod-1', 1, 2, ${f.now - 401 * day}),
           ('00000000-0000-4000-8000-000000000002', 'runner-1', 'pool-a', 'pod-1', 1, 2, ${f.now - day})`);

  await rollupTiers(f.deps);
  const fleet = await readBuckets(f.store, {
    tier: "five-minute",
    scopeKind: "fleet",
    scopeIds: ["*"],
    metric: "cpuCores",
    from: start,
    to: start + 5 * minute,
  });
  const poolA = await readBuckets(f.store, {
    tier: "five-minute",
    scopeKind: "pool",
    scopeIds: ["pool-a"],
    metric: "cpuCores",
    from: start,
    to: start + 5 * minute,
  });
  const poolB = await readBuckets(f.store, {
    tier: "five-minute",
    scopeKind: "pool",
    scopeIds: ["pool-b"],
    metric: "cpuCores",
    from: start,
    to: start + 5 * minute,
  });
  const pod1 = await readBuckets(f.store, {
    tier: "five-minute",
    scopeKind: "pod",
    scopeIds: ["pod-1"],
    metric: "cpuCores",
    from: start,
    to: start + 5 * minute,
  });
  const pod2 = await readBuckets(f.store, {
    tier: "five-minute",
    scopeKind: "pod",
    scopeIds: ["pod-2"],
    metric: "cpuCores",
    from: start,
    to: start + 5 * minute,
  });
  expect(fleet[0]?.average).toBe(8);
  expect(poolA[0]?.average).toBe(2);
  expect(poolB[0]?.average).toBe(6);
  expect(pod1[0]?.average).toBe(2);
  expect(pod2[0]?.average).toBe(6);

  expect(
    f.observe.query("SELECT runner_id FROM runner_activity").all(),
  ).toEqual([{ runner_id: "runner-1" }]);
  expect(
    f.observe.query("SELECT operation_id FROM capacity_reservations").all(),
  ).toEqual([{ operation_id: "op-new" }]);
  expect(f.observe.query("SELECT job_id FROM job_resources").all()).toEqual([
    { job_id: "00000000-0000-4000-8000-000000000002" },
  ]);
});

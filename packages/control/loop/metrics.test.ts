import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteControlStore } from "../store/sqlite.ts";
import { createPool, setFleetCapacity } from "../store/operations.ts";
import { readBuckets, readPodMinutes } from "../store/metrics.ts";
import { collectMetrics, rollupTiers, type MetricsDependencies } from "./metrics.ts";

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
  const store = new SqliteControlStore(filename, () => now);
  const observe = new Database(filename);
  cleanup.push(() => observe.close(), () => store.close());
  const lease = store.claimLease("metrics-test", 86_400_000)!;
  store.applyMigrations(lease);
  await createPool(store, {
    poolId: "pool-a", orgSlug: "org", clusterId: "c", queueId: "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b", queueKey: "ci",
    region: "DE", registryId: "1", namePattern: "ci-%02d", encryptedAgentToken: new Uint8Array([1]),
    desiredVersion: "0.2.0", image: { namespace: "jatmn", name: "runner", digest }, adminCeiling: 3, actorId: "1", now,
    namePrefix: "ci-",
  });
  await setFleetCapacity(store, { applicationQuota: 10, fleetCeiling: 10, expectedRevision: 0, actorId: "1", now });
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
      getOverview: async () => ({
        status: "active", activeInstances: 1, desiredInstances: 1,
        limits: { cpuCores: cpuAllocation, ramBytes: 1, outboundBytesPerSecond: null }, regions: [],
      }),
      getCharts: async (_appId, query) => {
        const buckets = [...chartValues].filter(([at]) => at >= query.from.getTime() - minute && at <= query.to.getTime())
          .map(([at, value]) => ({ at: new Date(at).toISOString(), value }));
        const series = [{ pod: "pod-1", region: "DE", buckets }];
        return {
          instances: [], cpuPercent: series, ramBytes: series, trafficBytes: series, ephemeralStorageBytes: series,
          ephemeralStorageLimitBytes: [], volumeCapacity: [], releases: [],
        };
      },
    },
  };
  return {
    store, observe, deps, chartValues,
    setAllocation(value: number | null) { cpuAllocation = value; },
    advance(ms: number) { now += ms; },
    get now() { return now; },
  };
}

test("stores provider minutes per pod, with CPU in cores and the open minute partial", async () => {
  const f = await fixture();
  const base = Math.floor(f.now / minute) * minute;
  const minuteStart = (offset: number) => base - offset * minute;
  f.chartValues.set(minuteStart(1), 50);
  f.chartValues.set(minuteStart(0), 25);
  expect(await collectMetrics(f.deps)).toEqual({ apps: 1, minutes: 8, failed: 0 });
  const { pods, rows } = await readPodMinutes(f.store, { poolIds: "*", metric: "cpuCores", from: minuteStart(5), to: f.now });
  expect(rows.map(({ minuteStart: at, value, partial }) => [at, value, partial])).toEqual([
    [minuteStart(1), 4, false],
    [minuteStart(0), 2, true],
  ]);
  expect(pods).toEqual([expect.objectContaining({ podId: "pod-1", poolId: "pool-a", region: "DE" })]);

  // A later fetch revises the open minute; an older fetch never overwrites a newer one.
  f.chartValues.set(minuteStart(0), 75);
  f.advance(40_000);
  await collectMetrics(f.deps);
  const revised = await readPodMinutes(f.store, { poolIds: "*", metric: "cpuCores", from: minuteStart(5), to: f.now });
  expect(revised.rows.find(({ minuteStart: at }) => at === minuteStart(0))).toMatchObject({ value: 6, partial: false });

  // Without the pod's allocation, CPU can't be converted and stays missing rather than zero.
  f.setAllocation(null);
  f.advance(minute);
  f.chartValues.set(minuteStart(-1), 10);
  await collectMetrics(f.deps);
  const missing = await readPodMinutes(f.store, { poolIds: "*", metric: "cpuCores", from: minuteStart(5), to: f.now });
  expect(missing.rows.find(({ minuteStart: at }) => at === minuteStart(-1))?.value).toBeNull();
  const ram = await readPodMinutes(f.store, { poolIds: "*", metric: "ramBytes", from: minuteStart(5), to: f.now });
  expect(ram.rows.find(({ minuteStart: at }) => at === minuteStart(-1))?.value).toBe(10);
});

test("rolls closed five-minute buckets up for the fleet, pool and pod, and resumes from its watermark", async () => {
  const f = await fixture();
  const start = Date.parse("2026-11-30T09:50:00Z");
  for (let n = 0; n < 10; n++) f.chartValues.set(start + n * minute, n < 5 ? 50 : 100);
  // Collect as the loop would: once a minute while time passes.
  f.advance(-11 * minute);
  for (let n = 0; n < 11; n++) {
    f.advance(minute);
    await collectMetrics(f.deps);
  }
  f.advance(2 * minute);
  expect(await rollupTiers(f.deps)).toBeGreaterThan(0);
  const pool = await readBuckets(f.store, {
    tier: "five-minute", scopeKind: "pool", scopeIds: ["pool-a"], metric: "cpuCores", from: start, to: start + 10 * minute,
  });
  expect(pool.map(({ bucketStart, average, peak, completeMinutes }) => [bucketStart, average, peak, completeMinutes])).toEqual([
    [start, 4, 4, 5],
    [start + 5 * minute, 8, 8, 5],
  ]);
  for (const [kind, id] of [["fleet", "*"], ["pod", "pod-1"]] as const) {
    expect(await readBuckets(f.store, { tier: "five-minute", scopeKind: kind, scopeIds: [id], metric: "cpuCores", from: start, to: start + 10 * minute }))
      .toHaveLength(2);
  }
  // A second run writes nothing new.
  expect(await rollupTiers(f.deps)).toBe(0);
});

test("pruning removes minutes past 48 hours", async () => {
  const f = await fixture();
  const old = Math.floor(f.now / minute) * minute - 3 * 24 * 60 * minute;
  f.observe.run(`INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-old', 'runner-1', 'app-1', 'DE', ${old}, ${old})`);
  f.observe.run(`INSERT INTO pod_minutes (pod_id, pool_id, metric, minute_start, value, partial, source, fetched_at)
    VALUES ('pod-old', 'pool-a', 'ramBytes', ${old}, 1, 0, 'bunny-minute', ${old + minute})`);
  await rollupTiers(f.deps);
  expect(f.observe.query("SELECT count(*) AS n FROM pod_minutes").get()).toEqual({ n: 0 });
});

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteControlStore } from "../../../packages/control/store/sqlite.ts";
import type { AnalyticsDashboardResponse, AnalyticsResponse } from "../../../packages/metrics/analytics.ts";
import { GitHubGrants } from "../auth/grants.ts";
import type { PoolSnapshot } from "../fleet/routes.ts";
import { AnalyticsLive } from "./analytics-live.ts";
import { readAnalytics } from "./analytics.ts";

const minute = 60_000;
const hour = 60 * minute;
const now = 1_800_000_000_000;

async function withStore(exercise: (db: Database, read: (query: string, live?: AnalyticsLive, all?: boolean) => Promise<Response>) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "analytics-test-"));
  const path = join(directory, "analytics.db");
  const store = new SqliteControlStore(path, () => now, { synchronous: "OFF", journalMode: "MEMORY" });
  const db = new Database(path);
  db.run("PRAGMA synchronous = OFF");
  const grant = new GitHubGrants("1:read-only:a").summarize(1)!;
  try {
    const lease = store.claimLease("holder", 60_000)!;
    store.applyMigrations(lease);
    for (const pool of ["a", "b"]) {
      db.run(`INSERT INTO pools (pool_id, org_slug, cluster_id, queue_id, queue_key, region, registry_id, name_pattern, encrypted_agent_token, desired_version)
        VALUES (?, 'org', 'cluster', 'queue', 'queue', 'DE', 'registry', 'ci-%02d', x'01', '1.0.0')`, [pool]);
      db.run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at, release_version)
        VALUES (?, ?, 1, ?, ?, 'sha256:fixture', 'ready', 'key', 1, '1.0.0')`, [pool, pool, `ci-${pool}`, `app-${pool}`]);
    }
    const installation = new GitHubGrants("1:read-only:*").summarize(1)!;
    await exercise(db, (params, live, all) => readAnalytics(store, all ? installation : grant, new URLSearchParams(params), now, live));
  } finally {
    store.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function report(response: Response): Promise<AnalyticsResponse> {
  expect(response.status).toBe(200);
  return await response.json() as AnalyticsResponse;
}

test("uses matched elapsed bins for an odd-duration custom comparison and shows native billing bounds separately", async () => {
  await withStore(async (db, read) => {
    const from = now - 105 * minute;
    const to = from + 87 * minute;
    const prior = from - (to - from);
    for (const [id, at, outcome] of [["prev", prior + minute, "passed"], ["current", from + minute, "failed"],
      ["canceled", from + 2 * minute, "canceled"], ["passed", from + 3 * minute, "passed"]] as const) {
      db.run("INSERT INTO analytics_jobs VALUES (?, 'a', 'a', 'DE', ?, ?, ?, ?)", [id, at - 3000, at - 2000, at, outcome]);
    }
    const jobs = await report(await read(`metric=jobs&from=${from}&to=${to}&compare=1`));
    expect(jobs.alignment).toBe("elapsed");
    const current = jobs.current[0]!.points;
    const previous = jobs.previous!.series[0]!.points;
    expect(current[0]).toMatchObject({ at: from, to: from + 5 * minute, value: 3 });
    expect(previous[0]).toMatchObject({ at: prior, to: prior + 5 * minute, value: 1 });
    expect(current.map(({ at, to }) => [at - from, to! - from])).toEqual(previous.map(({ at, to }) => [at - prior, to! - prior]));
    expect(current.at(-1)!.to).toBe(to);
    const success = await report(await read(`metric=successRate&from=${from}&to=${to}`));
    expect(success.current[0]!.points[0]!.value).toBe(50);

    const priceAt = now - hour;
    db.run("INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('p', 'a', 'app-a', 'DE', ?, ?)",
      [priceAt, priceAt + 4 * minute]);
    db.run("INSERT INTO metric_watermarks VALUES ('rollup:hourly', ?), ('rollup:five-minute', ?), ('collected:app-a', ?)", [now, now, now]);
    db.run("INSERT INTO rate_cards VALUES (?, 1000000, 0, 0, 'operator', ?)", [priceAt, priceAt]);
    for (const metric of ["cpuCores", "ramBytes", "outboundBytes"]) {
      db.run("INSERT INTO metric_buckets VALUES ('five-minute', 'pod', 'p', ?, ?, 1, 1, NULL, 5, 5, ?)", [metric, priceAt, now]);
    }
    const cost = await report(await read(`metric=cost&from=${from}&to=${to}&compare=1`));
    expect(cost.alignment).toBe("native");
    expect(cost.current[0]!.points.find(({ value }) => value !== null)).toMatchObject({
      at: priceAt, to, sourceFrom: priceAt, sourceTo: priceAt + 5 * minute,
    });
    const equal = await report(await read(`metric=cost&from=${from}&to=${from + 90 * minute}&compare=1`));
    expect(equal.alignment).toBe("elapsed");
    expect(equal.current[0]!.points[0]).toMatchObject({ at: from, to: from + hour, sourceFrom: priceAt, sourceTo: priceAt + 5 * minute });
  });
});

test("zero job buckets require every closed sampling slot in the output interval", async () => {
  await withStore(async (db, read) => {
    const from = now - 30 * 24 * hour;
    const bucketBefore = from - 2 * hour;
    function cover(at: number) {
      db.run("INSERT INTO analytics_samples VALUES ('a', ?, ?, 'DE', '[{\"runnerId\":\"a\",\"activity\":\"busy\"}]')", [at, at + 1]);
      db.run("INSERT INTO analytics_job_reads (runner_id, pool_id, region, slot) VALUES ('a', 'a', 'DE', ?)", [at]);
    }
    for (let at = from; at < from + 115 * minute; at += 5 * minute) cover(at);
    cover(bucketBefore);
    const missing = await report(await read("metric=jobs&range=30d&compare=1"));
    expect(missing.current).toEqual([]);
    expect(missing.previous?.series).toEqual([]);
    cover(from + 115 * minute);
    const complete = await report(await read("metric=jobs&range=30d&compare=1"));
    expect(complete.current[0]!.points[0]).toEqual({ at: from, to: from + 2 * hour, value: 0, samples: 24 });
    const incompleteFleet = await report(await read("metric=jobs&range=30d", undefined, true));
    expect(incompleteFleet.current).toEqual([]);
  });
});

function poolSnapshot(id: string, cpu: number, at: number): PoolSnapshot {
  return {
    id, name: id, inFlight: 0, queue: "queue", region: "DE", queueAgents: [], lastObservedAt: at,
    current: { runners: [{ id, name: `ci-${id}`, release: "1.0.0", digest: null, state: "ready", pods: [{
      id: `pod-${id}`, region: "DE", status: "Running", agent: null, firstSeenAt: null,
      containers: [{ id: "container", name: "runner", ready: true, restarts: null, exitCode: null }],
      cpuCores: cpu, cpuLimitCores: 2, ramBytes: 1073741824, ramLimitBytes: null,
      ephemeralBytes: null, ephemeralLimitBytes: null, egressBytesPerSecond: null,
    }] }] },
  };
}

test("shows scoped live 10-second observations for 5m and only stored minute resource points for 30m", async () => {
  await withStore(async (db, read) => {
    const live = new AnalyticsLive();
    for (const at of [now - 20_000, now - 10_000]) live.record([poolSnapshot("a", 0.5, at), poolSnapshot("b", 7, at)], at);
    const current = await (await read("metrics=cpuCores,cpuPeak,ramBytes,running&range=5m", live)).json() as AnalyticsDashboardResponse;
    const cpu = current.reports.cpuCores!;
    expect(cpu).toMatchObject({ from: now - 5 * minute, to: now, width: 10_000, source: "live" });
    expect(cpu.current[0]!.points.slice(-3).map(({ value }) => value)).toEqual([null, 0.5, 0.5]);
    expect(current.reports.cpuPeak?.current[0]?.points.at(-1)?.value).toBe(0.5);
    expect(current.reports.ramBytes?.current[0]?.points.at(-1)?.value).toBe(1);
    expect(current.reports.running?.current[0]?.points.at(-1)?.value).toBe(1);
    const at = now - 2 * minute;
    db.run("INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('p', 'a', 'app-a', 'DE', ?, ?)", [at, at]);
    db.run("INSERT INTO pod_minutes VALUES ('p', 'a', 'cpuCores', ?, 0.25, 0, 'bunny-minute', ?)", [at, at + minute]);
    const stored = await report(await read("metric=cpuCores&range=30m", live));
    expect(stored).toMatchObject({ from: now - 30 * minute, to: now, width: minute, source: "stored" });
    expect(stored.current[0]!.points.find(({ value }) => value !== null)).toMatchObject({
      at, to: at + minute, value: 0.25, sourceFrom: at, sourceTo: at + minute,
    });
  });
});


test("live history respects observation scope and does not turn an old cached provider read into a fresh sample", () => {
  const live = new AnalyticsLive();
  const earlier = now - 2 * minute;
  const other = now - minute;
  live.record([poolSnapshot("a", 0.25, earlier)], earlier);
  live.record([poolSnapshot("a", 0.25, earlier)], other);
  live.record([poolSnapshot("a", 0.5, other), poolSnapshot("b", 7, other)], other, true);
  const query = (pools: "*" | string[], group: "fleet" | "region" = "fleet") => live
    .read({ pools, group, filters: {} }, earlier, now, "cpuCores")?.map(({ at, value }) => [at, value]);
  expect(query("*")).toEqual([[other, 7.5]]);
  expect(query("*", "region")).toEqual([[other, 7.5]]);
  expect(query(["a", "b"])).toEqual([[other, 7.5]]);
  expect(query(["a"])).toEqual([[earlier, 0.25], [other, 0.5]]);
  expect(live.read({ pools: "*", group: "fleet", filters: { pool: "a" } }, earlier + 10_000, other, "cpuCores")).toBeNull();
});

test("keeps simultaneous coarse peaks and derives scoped observed pod lifetimes from provider history", async () => {
  await withStore(async (db, read) => {
    const from = now - 3 * 24 * hour;
    const to = from + 30 * minute;
    for (const [id, duration] of [["a", 15], ["b", 5]] as const) {
      db.run("INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES (?, ?, ?, 'DE', ?, ?)",
        [`pod-${id}`, id, `app-${id}`, from, from + (duration - 1) * minute]);
    }
    db.run("INSERT INTO metric_watermarks (name, position) VALUES ('collected:app-a', ?)", [to]);
    db.run("INSERT INTO metric_buckets VALUES ('five-minute', 'pool', 'a', 'cpuCores', ?, 2, 4, NULL, 5, 5, ?)",
      [from, from + 5 * minute]);
    db.run("INSERT INTO metric_buckets VALUES ('five-minute', 'pod', 'pod-a', 'cpuCores', ?, 1, 3, NULL, 5, 5, ?)",
      [from, from + 5 * minute]);
    const params = `from=${from}&to=${to}`;
    const pool = await report(await read(`metric=cpuPeak&group=pool&${params}`));
    const runner = await report(await read(`metric=cpuPeak&group=runner&${params}`));
    expect(pool.current[0]!.points[0]!.value).toBe(4);
    expect(runner.current[0]!.points[0]!.value).toBe(3);
    const scoped = () => read(`metrics=cpuPeak,ramPeak&group=runner&pool=a&${params}`, undefined, true)
      .then(response => response.json() as Promise<AnalyticsDashboardResponse>);
    const peaks = (await scoped()).reports;
    expect(peaks.cpuPeak!.missingRunners).toBeUndefined(); // Pool b is outside this report.
    expect(peaks.ramPeak!.missingRunners).toBe(true);
    db.run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, release_digest, state, create_request_key, created_at,
      deleted_at, release_version) VALUES ('retired', 'a', 2, 'ci-2', 'sha256:fixture', 'deleted', 'retired', 1, ?, '1.0.0')`, [from + minute]);
    expect((await scoped()).reports.cpuPeak!.missingRunners).toBe(true);
    const times = await (await read(`containers=1&${params}`)).json();
    expect(times).toMatchObject({
      observedRunnerHours: 0.25, lifetimeCounts: [0, 1, 0, 0, 0],
      containersList: [{ podId: "pod-a", ended: true, hours: 0.25 }],
    });
    const active = await report(await read(`metric=activePods&${params}`));
    expect(active.current[0]!.points.filter(({ value }) => value !== null).map(({ value }) => value)).toEqual([1, 1, 1]);
  });
});

test("Savings aggregates cost and idle spend only for granted pools", async () => {
  await withStore(async (db, read) => {
    const first = now - hour;
    db.run("INSERT INTO metric_watermarks VALUES ('rollup:hourly', ?), ('rollup:five-minute', ?)", [now, now]);
    db.run("INSERT INTO rate_cards VALUES (?, 1000000, 0, 0, 'operator', ?)", [first, first]);
    for (const [pool, cpu] of [["a", 1], ["b", 7]] as const) {
      db.run("INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES (?, ?, ?, 'DE', ?, ?)",
        [pool, pool, `app-${pool}`, first, now - minute]);
      db.run("INSERT INTO analytics_samples VALUES (?, ?, ?, 'DE', ?)",
        [pool, first, first + 1, JSON.stringify([{ runnerId: pool, activity: "idle" }])]);
      for (const metric of ["cpuCores", "ramBytes", "outboundBytes"]) {
        db.run("INSERT INTO metric_buckets VALUES ('hourly', 'pod', ?, ?, ?, ?, ?, NULL, 60, 60, ?)",
          [pool, metric, first, cpu, cpu, now]);
      }
    }
    const query = `metrics=cost,idleCost,passed&group=fleet&from=${first}&to=${now}`;
    expect((await read(query + "&pool=b")).status).toBe(404);
    for (const [scope, all, expected] of [["", false, 1], ["&pool=a", false, 1], ["", true, 8]] as const) {
      const { reports } = await (await read(query + scope, undefined, all)).json() as AnalyticsDashboardResponse;
      for (const metric of ["cost", "idleCost"] as const) expect(reports[metric]!.current[0]!.points[0]!.value).toBe(expected);
    }
  });
});

test("cost tiles retain priced spend alongside an unpriced hour in the same day", async () => {
  await withStore(async (db, read) => {
    const first = now - 2 * hour;
    const priced = first + hour;
    db.run("INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('p', 'a', 'app-a', 'DE', ?, ?)",
      [first, now - minute]);
    db.run("INSERT INTO metric_watermarks VALUES ('rollup:hourly', ?), ('rollup:five-minute', ?), ('collected:app-a', ?)", [now, now, now]);
    db.run("INSERT INTO rate_cards VALUES (?, 1000000, 0, 0, 'operator', ?)", [priced, priced]);
    for (const at of [first, priced]) for (const metric of ["cpuCores", "ramBytes", "outboundBytes"]) {
      db.run("INSERT INTO metric_buckets VALUES ('hourly', 'pod', 'p', ?, ?, 1, 1, NULL, 60, 60, ?)", [metric, at, now]);
    }
    const chart = await report(await read(`metric=cost&from=${first}&to=${now}`));
    expect(chart.current[0]!.points.map(({ value }) => value)).toEqual([null, 1]);
    const tiles = await (await read("summary=1")).json();
    expect(tiles).toMatchObject({ todayCost: 1, monthCost: 1, todayCostIncomplete: true, monthCostIncomplete: true });
    expect(await (await read("summary=1&pool=b", undefined, true)).json()).toMatchObject({ todayCost: null, monthCost: null });
  });
});

test("cost tiles mark closed expected usage beyond the rollup watermark as partial", async () => {
  await withStore(async (db, read) => {
    const first = now - 2 * hour;
    const through = now - hour;
    const addPod = (pod: string, runner: string, from: number, last: number) => db.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES (?, ?, ?, 'DE', ?, ?)",
      [pod, runner, `app-${runner}`, from, last],
    );
    addPod("p", "a", first, now - minute);
    addPod("other", "b", through, now - minute);
    db.run("INSERT INTO metric_watermarks VALUES ('rollup:hourly', ?), ('rollup:five-minute', ?), ('collected:app-a', ?)",
      [through, through, now]);
    db.run("INSERT INTO rate_cards VALUES (?, 1000000, 0, 0, 'operator', ?)", [first, first]);
    for (const metric of ["cpuCores", "ramBytes", "outboundBytes"]) {
      db.run("INSERT INTO metric_buckets VALUES ('hourly', 'pod', 'p', ?, ?, 1, 1, NULL, 60, 60, ?)", [metric, first, through]);
    }
    const tiles = async (params = "", all = false) => (await read(`summary=1${params}`, undefined, all)).json();
    expect(await tiles()).toMatchObject({ todayCost: 1, monthCost: 1, todayCostIncomplete: true, monthCostIncomplete: true });

    db.run("UPDATE pods SET last_seen_at = ? WHERE pod_id = 'p'", [through - minute]);
    addPod("new", "a", now, now);
    expect(await tiles()).toMatchObject({ todayCost: 1, monthCost: 1, todayCostIncomplete: false, monthCostIncomplete: false });
    expect(await tiles("&pool=b", true))
      .toMatchObject({ todayCost: null, monthCost: null, todayCostIncomplete: true, monthCostIncomplete: true });
    expect(await tiles("", true)).toMatchObject({ todayCost: 1, monthCost: 1, todayCostIncomplete: true, monthCostIncomplete: true });
  });
});

test("short job presets keep zero only inside known, closed coverage", async () => {
  await withStore(async (db, read) => {
    for (let slot = now - 30 * minute; slot < now; slot += 5 * minute) {
      db.run("INSERT INTO analytics_samples VALUES ('a', ?, ?, 'DE', '[{\"runnerId\":\"a\"}]')", [slot, slot + 1]);
      db.run("INSERT INTO analytics_job_reads (runner_id, pool_id, region, slot) VALUES ('a', 'a', 'DE', ?)", [slot]);
    }
    const values = async (range: string, metric = "jobs") => (await report(await read(`metric=${metric}&range=${range}`)))
      .current[0]?.points.map(({ value }) => value);
    expect(await values("5m")).toEqual(Array(5).fill(0));
    expect(await values("30m")).toEqual(Array(30).fill(0));
    const clipped = await report(await read(`metric=jobs&from=${now - 4.5 * minute}&to=${now - 0.5 * minute}`));
    expect(clipped.current[0]!.points).toEqual([{ at: now - 4.5 * minute, to: now - 0.5 * minute, value: 0, samples: 1 }]);
    db.run("DELETE FROM analytics_job_reads WHERE slot = ?", [now - 5 * minute]);
    db.run("INSERT INTO analytics_jobs VALUES ('known', 'a', 'a', 'DE', NULL, ?, ?, 'passed')", [now - 2 * minute, now - minute]);
    expect(await values("5m")).toEqual([null, null, null, null, 1]);
    expect(await values("30m")).toEqual([...Array(25).fill(0), null, null, null, null, 1]);
    expect(await values("5m", "failed")).toBeUndefined();
  });
});

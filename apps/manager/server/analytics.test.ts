import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyticsSeriesLimit } from "../../../packages/control/store/analytics.ts";
import { SqliteControlStore } from "../../../packages/control/store/sqlite.ts";
import type {
  BatchRunner,
  BatchStatement,
} from "../../../packages/control/store/batch.ts";
import type {
  AnalyticsDashboardResponse,
  AnalyticsResponse,
  AnalyticsSummary,
  PoolAnalyticsOverview,
  PoolHealthResponse,
} from "../../../packages/metrics/analytics.ts";
import { combineGrants, GitHubGrants } from "../auth/grants.ts";
import type { PoolSnapshot } from "../fleet/routes.ts";
import { AnalyticsLive } from "./analytics-live.ts";
import { readAnalytics } from "./analytics.ts";

const minute = 60_000;
const hour = 60 * minute;
const now = 1_800_000_000_000;

async function withStore(
  exercise: (
    db: Database,
    read: (
      query: string,
      live?: AnalyticsLive,
      all?: boolean,
    ) => Promise<Response>,
    store: BatchRunner,
  ) => Promise<void>,
) {
  const directory = mkdtempSync(join(tmpdir(), "analytics-test-"));
  const path = join(directory, "analytics.db");
  const store = new SqliteControlStore(path, () => now, {
    synchronous: "OFF",
    journalMode: "MEMORY",
  });
  const db = new Database(path);
  db.run("PRAGMA synchronous = OFF");
  const grant = new GitHubGrants("1:read-only:a").summarize(1)!;
  try {
    const lease = store.claimLease("holder", 60_000)!;
    store.applyMigrations(lease);
    for (const pool of ["a", "b"]) {
      db.run(
        `INSERT INTO pools (pool_id, org_slug, cluster_id, queue_id, queue_key, region, registry_id, name_pattern, encrypted_agent_token, desired_version)
        VALUES (?, 'org', 'cluster', 'queue', 'queue', 'DE', 'registry', 'ci-%02d', x'01', '1.0.0')`,
        [pool],
      );
      db.run(
        `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at, release_version)
        VALUES (?, ?, 1, ?, ?, 'sha256:fixture', 'ready', 'key', 1, '1.0.0')`,
        [pool, pool, `ci-${pool}`, `app-${pool}`],
      );
    }
    const installation = new GitHubGrants("1:read-only:*").summarize(1)!;
    await exercise(
      db,
      (params, live, all) =>
        readAnalytics(
          store,
          all ? installation : grant,
          new URLSearchParams(params),
          now,
          live,
        ),
      store,
    );
  } finally {
    store.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function report(response: Response): Promise<AnalyticsResponse> {
  expect(response.status).toBe(200);
  return (await response.json()) as AnalyticsResponse;
}

test("uses matched elapsed bins for an odd-duration custom comparison and shows native billing bounds separately", async () => {
  await withStore(async (db, read) => {
    const from = now - 105 * minute;
    const to = from + 87 * minute;
    const prior = from - (to - from);
    for (const [id, at, outcome] of [
      ["prev", prior + minute, "passed"],
      ["current", from + minute, "failed"],
      ["canceled", from + 2 * minute, "canceled"],
      ["passed", from + 3 * minute, "passed"],
    ] as const) {
      db.run(
        "INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome) VALUES (?, 'a', 'a', 'DE', ?, ?, ?, ?)",
        [id, at - 3000, at - 2000, at, outcome],
      );
    }
    const jobs = await report(
      await read(`metric=jobs&from=${from}&to=${to}&compare=1`),
    );
    expect(jobs.alignment).toBe("elapsed");
    const current = jobs.current[0]!.points;
    const previous = jobs.previous!.series[0]!.points;
    expect(current[0]).toMatchObject({
      at: from,
      to: from + 5 * minute,
      value: 3,
    });
    expect(previous[0]).toMatchObject({
      at: prior,
      to: prior + 5 * minute,
      value: 1,
    });
    expect(current.map(({ at, to }) => [at - from, to! - from])).toEqual(
      previous.map(({ at, to }) => [at - prior, to! - prior]),
    );
    expect(current.at(-1)!.to).toBe(to);
    const success = await report(
      await read(`metric=successRate&from=${from}&to=${to}`),
    );
    expect(success.current[0]!.points[0]!.value).toBe(50);

    const priceAt = now - hour;
    db.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('p', 'a', 'app-a', 'DE', ?, ?)",
      [priceAt, priceAt + 4 * minute],
    );
    db.run(
      "INSERT INTO metric_watermarks VALUES ('rollup:hourly', ?), ('rollup:five-minute', ?), ('collected:app-a', ?)",
      [now, now, now],
    );
    db.run("INSERT INTO rate_cards VALUES (?, 1000000, 0, 0, 'operator', ?)", [
      priceAt,
      priceAt,
    ]);
    for (const metric of ["cpuCores", "ramBytes", "outboundBytes"]) {
      db.run(
        "INSERT INTO metric_buckets VALUES ('five-minute', 'pod', 'p', ?, ?, 1, 1, NULL, 5, 5, ?)",
        [metric, priceAt, now],
      );
    }
    const cost = await report(
      await read(`metric=cost&from=${from}&to=${to}&compare=1`),
    );
    expect(cost.alignment).toBe("native");
    expect(
      cost.current[0]!.points.find(({ value }) => value !== null),
    ).toMatchObject({
      at: priceAt,
      to,
      sourceFrom: priceAt,
      sourceTo: priceAt + 5 * minute,
    });
    const equal = await report(
      await read(`metric=cost&from=${from}&to=${from + 90 * minute}&compare=1`),
    );
    expect(equal.alignment).toBe("elapsed");
    expect(equal.current[0]!.points[0]).toMatchObject({
      at: from,
      to: from + hour,
      sourceFrom: priceAt,
      sourceTo: priceAt + 5 * minute,
    });
  });
});

test("zero job buckets require every closed sampling slot in the output interval", async () => {
  await withStore(async (db, read) => {
    const from = now - 30 * 24 * hour;
    const bucketBefore = from - 2 * hour;
    function cover(at: number) {
      db.run(
        'INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json) VALUES (\'a\', ?, ?, \'DE\', \'[{"runnerId":"a","activity":"busy"}]\')',
        [at, at + 1],
      );
      db.run(
        "INSERT INTO analytics_job_reads (runner_id, pool_id, region, slot) VALUES ('a', 'a', 'DE', ?)",
        [at],
      );
    }
    for (let at = from; at < from + 115 * minute; at += 5 * minute) cover(at);
    cover(bucketBefore);
    const missing = await report(await read("metric=jobs&range=30d&compare=1"));
    expect(missing.current).toEqual([]);
    expect(missing.previous?.series).toEqual([]);
    cover(from + 115 * minute);
    const complete = await report(
      await read("metric=jobs&range=30d&compare=1"),
    );
    expect(complete.current[0]!.points[0]).toEqual({
      at: from,
      to: from + 2 * hour,
      value: 0,
      samples: 24,
    });
    const incompleteFleet = await report(
      await read("metric=jobs&range=30d", undefined, true),
    );
    expect(incompleteFleet.current).toEqual([]);
  });
});

function poolSnapshot(id: string, cpu: number, at: number): PoolSnapshot {
  return {
    id,
    name: id,
    inFlight: 0,
    queue: "queue",
    region: "DE",
    queueAgents: [],
    lastObservedAt: at,
    current: {
      runners: [
        {
          id,
          name: `ci-${id}`,
          release: "1.0.0",
          digest: null,
          state: "ready",
          pods: [
            {
              id: `pod-${id}`,
              region: "DE",
              status: "Running",
              agent: null,
              firstSeenAt: null,
              containers: [
                {
                  id: "container",
                  name: "runner",
                  ready: true,
                  restarts: null,
                  exitCode: null,
                },
              ],
              cpuCores: cpu,
              cpuLimitCores: 2,
              ramBytes: 1073741824,
              ramLimitBytes: null,
              ephemeralBytes: null,
              ephemeralLimitBytes: null,
              egressBytesPerSecond: null,
            },
          ],
        },
      ],
    },
  };
}

test("shows scoped live 10-second observations for 5m and only stored minute resource points for 30m", async () => {
  await withStore(async (db, read) => {
    const live = new AnalyticsLive();
    for (const at of [now - 20_000, now - 10_000])
      live.record([poolSnapshot("a", 0.5, at), poolSnapshot("b", 7, at)], at);
    const current = (await (
      await read("metrics=cpuCores,cpuPeak,ramBytes,running&range=5m", live)
    ).json()) as AnalyticsDashboardResponse;
    const cpu = current.reports.cpuCores!;
    expect(cpu).toMatchObject({
      from: now - 5 * minute,
      to: now,
      width: 10_000,
      source: "live",
    });
    expect(cpu.current[0]!.points.slice(-3).map(({ value }) => value)).toEqual([
      null,
      0.5,
      0.5,
    ]);
    expect(current.reports.cpuPeak?.current[0]?.points.at(-1)?.value).toBe(0.5);
    expect(current.reports.ramBytes?.current[0]?.points.at(-1)?.value).toBe(1);
    expect(current.reports.running?.current[0]?.points.at(-1)?.value).toBe(1);
    const at = now - 2 * minute;
    db.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('p', 'a', 'app-a', 'DE', ?, ?)",
      [at, at],
    );
    db.run(
      "INSERT INTO pod_minutes VALUES ('p', 'a', 'cpuCores', ?, 0.25, 0, 'bunny-minute', ?)",
      [at, at + minute],
    );
    const stored = await report(await read("metric=cpuCores&range=30m", live));
    expect(stored).toMatchObject({
      from: now - 30 * minute,
      to: now,
      width: minute,
      source: "stored",
    });
    expect(
      stored.current[0]!.points.find(({ value }) => value !== null),
    ).toMatchObject({
      at,
      to: at + minute,
      value: 0.25,
      sourceFrom: at,
      sourceTo: at + minute,
    });
  });
});

test("live history respects observation scope and does not turn an old cached provider read into a fresh sample", () => {
  const live = new AnalyticsLive();
  const earlier = now - 2 * minute;
  const other = now - minute;
  live.record([poolSnapshot("a", 0.25, earlier)], earlier);
  live.record([poolSnapshot("a", 0.25, earlier)], other);
  live.record(
    [poolSnapshot("a", 0.5, other), poolSnapshot("b", 7, other)],
    other,
    true,
  );
  const query = (pools: "*" | string[], group: "fleet" | "region" = "fleet") =>
    live
      .read({ pools, group, filters: {} }, earlier, now, "cpuCores")
      ?.map(({ at, value }) => [at, value]);
  expect(query("*")).toEqual([[other, 7.5]]);
  expect(query("*", "region")).toEqual([[other, 7.5]]);
  expect(query(["a", "b"])).toEqual([[other, 7.5]]);
  expect(query(["a"])).toEqual([
    [earlier, 0.25],
    [other, 0.5],
  ]);
  expect(
    live.read(
      { pools: "*", group: "fleet", filters: { pool: "a" } },
      earlier + 10_000,
      other,
      "cpuCores",
    ),
  ).toBeNull();
});

test("keeps simultaneous coarse peaks and derives scoped observed pod lifetimes from provider history", async () => {
  await withStore(async (db, read) => {
    const from = now - 3 * 24 * hour;
    const to = from + 30 * minute;
    for (const [id, duration] of [
      ["a", 15],
      ["b", 5],
    ] as const) {
      db.run(
        "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES (?, ?, ?, 'DE', ?, ?)",
        [`pod-${id}`, id, `app-${id}`, from, from + (duration - 1) * minute],
      );
    }
    db.run(
      "INSERT INTO metric_watermarks (name, position) VALUES ('collected:app-a', ?)",
      [to],
    );
    db.run(
      "INSERT INTO metric_buckets VALUES ('five-minute', 'pool', 'a', 'cpuCores', ?, 2, 4, NULL, 5, 5, ?)",
      [from, from + 5 * minute],
    );
    db.run(
      "INSERT INTO metric_buckets VALUES ('five-minute', 'pod', 'pod-a', 'cpuCores', ?, 1, 3, NULL, 5, 5, ?)",
      [from, from + 5 * minute],
    );
    const params = `from=${from}&to=${to}`;
    const pool = await report(
      await read(`metric=cpuPeak&group=pool&${params}`),
    );
    const runner = await report(
      await read(`metric=cpuPeak&group=runner&${params}`),
    );
    expect(pool.current[0]!.points[0]!.value).toBe(4);
    expect(runner.current[0]!.points[0]!.value).toBe(3);
    const scoped = () =>
      read(
        `metrics=cpuPeak,ramPeak&group=runner&pool=a&${params}`,
        undefined,
        true,
      ).then(
        (response) => response.json() as Promise<AnalyticsDashboardResponse>,
      );
    const peaks = (await scoped()).reports;
    expect(peaks.cpuPeak!.missingRunners).toBeUndefined(); // Pool b is outside this report.
    expect(peaks.ramPeak!.missingRunners).toBe(true);
    db.run(
      `INSERT INTO runners (runner_id, pool_id, slot, planned_name, release_digest, state, create_request_key, created_at,
      deleted_at, release_version) VALUES ('retired', 'a', 2, 'ci-2', 'sha256:fixture', 'deleted', 'retired', 1, ?, '1.0.0')`,
      [from + minute],
    );
    expect((await scoped()).reports.cpuPeak!.missingRunners).toBe(true);
    const times = await (await read(`containers=1&${params}`)).json();
    expect(times).toMatchObject({
      observedRunnerHours: 0.25,
      lifetimeCounts: [0, 1, 0, 0, 0],
      containersList: [{ podId: "pod-a", ended: true, hours: 0.25 }],
    });
    const active = await report(await read(`metric=activePods&${params}`));
    expect(
      active.current[0]!.points.filter(({ value }) => value !== null).map(
        ({ value }) => value,
      ),
    ).toEqual([1, 1, 1]);
  });
});

test("Savings aggregates cost and idle spend only for granted pools", async () => {
  await withStore(async (db, read) => {
    const first = now - hour;
    db.run(
      "INSERT INTO metric_watermarks VALUES ('rollup:hourly', ?), ('rollup:five-minute', ?)",
      [now, now],
    );
    db.run("INSERT INTO rate_cards VALUES (?, 1000000, 0, 0, 'operator', ?)", [
      first,
      first,
    ]);
    for (const [pool, cpu] of [
      ["a", 1],
      ["b", 7],
    ] as const) {
      db.run(
        "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES (?, ?, ?, 'DE', ?, ?)",
        [pool, pool, `app-${pool}`, first, now - minute],
      );
      db.run(
        "INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json) VALUES (?, ?, ?, 'DE', ?)",
        [
          pool,
          first,
          first + 1,
          JSON.stringify([{ runnerId: pool, activity: "idle" }]),
        ],
      );
      for (const metric of ["cpuCores", "ramBytes", "outboundBytes"]) {
        db.run(
          "INSERT INTO metric_buckets VALUES ('hourly', 'pod', ?, ?, ?, ?, ?, NULL, 60, 60, ?)",
          [pool, metric, first, cpu, cpu, now],
        );
      }
    }
    const query = `metrics=cost,idleCost,passed&group=fleet&from=${first}&to=${now}`;
    expect((await read(query + "&pool=b")).status).toBe(404);
    for (const [scope, all, expected] of [
      ["", false, 1],
      ["&pool=a", false, 1],
      ["", true, 8],
    ] as const) {
      const { reports } = (await (
        await read(query + scope, undefined, all)
      ).json()) as AnalyticsDashboardResponse;
      for (const metric of ["cost", "idleCost"] as const)
        expect(reports[metric]!.current[0]!.points[0]!.value).toBe(expected);
    }
  });
});

test("mixed analytics keep current, prior and live status for both pools while costs cover only the usage grant", async () => {
  await withStore(async (db, _, store) => {
    const grant = combineGrants(
      null,
      [
        { role: "Observer", pool: "*" },
        { role: "read-only", pool: "b" },
      ],
      [{ name: "Observer", capabilities: ["view-status"] }],
    )!;
    const live = new AnalyticsLive();
    for (const at of [now - 5 * minute - 10_000, now - 10_000]) {
      live.record(
        [poolSnapshot("a", 1, at), poolSnapshot("b", 2, at)],
        at,
        true,
      );
      for (const pool of ["a", "b"]) {
        db.run("INSERT INTO cost_snapshots VALUES (?, ?, ?, ?)", [
          `app-${pool}`,
          pool,
          at,
          pool === "a" ? 90 : 7,
        ]);
        db.run(
          `INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome)
          VALUES (?, ?, ?, 'DE', ?, ?, ?, 'passed')`,
          [pool + at, pool, pool, at - 1000, at - 500, at],
        );
      }
    }
    let calls = 0;
    const counted: BatchRunner = {
      runBatch(statements) {
        calls++;
        return store.runBatch(statements);
      },
    };
    const read = (query: string) =>
      readAnalytics(counted, grant, new URLSearchParams(query), now, live);
    const query = "metrics=providerCost,passed,cpuCores&compare=1&range=5m";
    const { reports } = (await (
      await read(query + "&group=pool")
    ).json()) as AnalyticsDashboardResponse;
    expect(calls).toBe(1);
    for (const metric of ["passed", "cpuCores", "providerCost"] as const) {
      const report = reports[metric]!;
      const visible = metric === "providerCost" ? ["b"] : ["a", "b"];
      expect(report.source).toBe(metric === "cpuCores" ? "live" : "stored");
      expect(report.current.map((s) => s.id)).toEqual(visible);
      expect(report.previous!.series.map((s) => s.id)).toEqual(visible);
    }
    const fleet = (await (
      await read(query)
    ).json()) as AnalyticsDashboardResponse;
    for (const [metric, expected] of [
      ["providerCost", 7],
      ["passed", 2],
      ["cpuCores", 3],
    ] as const) {
      const report = fleet.reports[metric]!;
      expect(report.current[0]!.points.at(-1)!.value).toBe(expected);
      expect(report.previous!.series[0]!.points.at(-1)!.value).toBe(expected);
    }
    const statusOnly = (await (
      await read(query + "&pool=a")
    ).json()) as AnalyticsDashboardResponse;
    expect(statusOnly.reports.providerCost).toBeUndefined();
    expect(statusOnly.reports.passed!.current[0]!.points.at(-1)!.value).toBe(1);
    expect((await read("metric=providerCost&pool=a")).status).toBe(404);
    const observer = combineGrants(
      null,
      [{ role: "Observer", pool: "*" }],
      [{ name: "Observer", capabilities: ["view-status"] }],
    )!;
    const noUsage = await readAnalytics(
      store,
      observer,
      new URLSearchParams(query),
      now,
      live,
    );
    const data = (await noUsage.json()) as AnalyticsDashboardResponse;
    expect(data.reports.providerCost).toBeUndefined();
    expect(data.reports.passed!.current[0]!.points.at(-1)!.value).toBe(2);
    expect((await read("metric=passed&pool=a")).status).toBe(200);
    const filtered = (await (
      await read(query + "&pool=b")
    ).json()) as AnalyticsDashboardResponse;
    expect(filtered.reports.cpuCores!.current[0]!.points.at(-1)!.value).toBe(2);
    expect(
      filtered.reports.providerCost!.current[0]!.points.at(-1)!.value,
    ).toBe(7);
  });
});

test("sparse status retries retain the wider pool scope alongside cost metrics", async () => {
  await withStore(async (db, _, store) => {
    const grant = combineGrants(
      null,
      [
        { role: "Observer", pool: "a" },
        { role: "read-only", pool: "b" },
      ],
      [{ name: "Observer", capabilities: ["view-status"] }],
    )!;
    db.run(
      `INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome)
      VALUES ('only', 'a', 'a', 'DE', ?, ?, ?, 'passed')`,
      [now - 3000, now - 2000, now - 1000],
    );
    let calls = 0;
    const overflow: BatchRunner = {
      async runBatch(statements) {
        calls++;
        const rows = await store.runBatch(statements);
        // Simulate reaching the coalesced SQL limit before the sparse passed event was read.
        return rows.map((result, i) =>
          statements[i]!.sql.includes("AS v_failed") &&
          statements[i]!.sql.includes("AS v_passed")
            ? Array(analyticsSeriesLimit * 721 + 1).fill({
                v_failed: 1,
                v_passed: 0,
                isCovered: 0,
              })
            : result,
        );
      },
    };
    const response = await readAnalytics(
      overflow,
      grant,
      new URLSearchParams("metrics=failed,passed,cost&group=pool"),
      now,
    );
    const { reports, seriesLimited } =
      (await response.json()) as AnalyticsDashboardResponse;
    expect(calls).toBe(2);
    expect(seriesLimited).toEqual(["failed"]);
    expect(reports.passed!.current.map((s) => s.id)).toEqual(["a"]);
  });
});

test("cost tiles price hours before a custom card with Bunny default rates and mark unmeasured hours as partial", async () => {
  await withStore(async (db, read) => {
    const first = now - 2 * hour;
    const priced = first + hour;
    db.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('p', 'a', 'app-a', 'DE', ?, ?)",
      [first, now - minute],
    );
    db.run(
      "INSERT INTO metric_watermarks VALUES ('rollup:hourly', ?), ('rollup:five-minute', ?), ('collected:app-a', ?)",
      [now, now, now],
    );
    db.run("INSERT INTO rate_cards VALUES (?, 1000000, 0, 0, 'operator', ?)", [
      priced,
      priced,
    ]);
    for (const at of [first, priced])
      for (const metric of ["cpuCores", "ramBytes", "outboundBytes"]) {
        db.run(
          "INSERT INTO metric_buckets VALUES ('hourly', 'pod', 'p', ?, ?, 1, 1, NULL, 60, 60, ?)",
          [metric, at, now],
        );
      }
    // First hour falls back to Bunny default ($0.02/core-h + $0.000313/block-h + 60 B egress), second hour uses the custom $1/core-hour card.
    const chart = await report(
      await read(`metric=cost&from=${first}&to=${now}`),
    );
    expect(chart.rateCardMissing).toBe(false);
    const defaultHourUsd = (20_000 + 313 + (60 / 1e9) * 10_000) / 1e6;
    expect(chart.current[0]!.points[0]!.value).toBeCloseTo(defaultHourUsd, 9);
    expect(chart.current[0]!.points[1]!.value).toBe(1);
    const tiles = await (await read("summary=1")).json();
    expect(tiles).toMatchObject({
      todayCostIncomplete: false,
      monthCostIncomplete: false,
    });
    expect(tiles.todayCost).toBeCloseTo(1 + defaultHourUsd, 9);
    expect(tiles.monthCost).toBeCloseTo(1 + defaultHourUsd, 9);
    expect(
      await (await read("summary=1&pool=b", undefined, true)).json(),
    ).toMatchObject({ todayCost: null, monthCost: null });

    // Removing the first hour's buckets leaves that hour unmeasured so tiles retain the measured hour and flag partial.
    db.run("DELETE FROM metric_buckets WHERE bucket_start = ?", [first]);
    const partialChart = await report(
      await read(`metric=cost&from=${first}&to=${now}`),
    );
    expect(partialChart.current[0]!.points.map(({ value }) => value)).toEqual([
      null,
      1,
    ]);
    const partialTiles = await (await read("summary=1")).json();
    expect(partialTiles).toMatchObject({
      todayCost: 1,
      monthCost: 1,
      todayCostIncomplete: true,
      monthCostIncomplete: true,
    });
  });
});

test("cost tiles mark closed expected usage beyond the rollup watermark as partial", async () => {
  await withStore(async (db, read) => {
    const first = now - 2 * hour;
    const through = now - hour;
    const addPod = (pod: string, runner: string, from: number, last: number) =>
      db.run(
        "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES (?, ?, ?, 'DE', ?, ?)",
        [pod, runner, `app-${runner}`, from, last],
      );
    addPod("p", "a", first, now - minute);
    addPod("other", "b", through, now - minute);
    db.run(
      "INSERT INTO metric_watermarks VALUES ('rollup:hourly', ?), ('rollup:five-minute', ?), ('collected:app-a', ?)",
      [through, through, now],
    );
    db.run("INSERT INTO rate_cards VALUES (?, 1000000, 0, 0, 'operator', ?)", [
      first,
      first,
    ]);
    for (const metric of ["cpuCores", "ramBytes", "outboundBytes"]) {
      db.run(
        "INSERT INTO metric_buckets VALUES ('hourly', 'pod', 'p', ?, ?, 1, 1, NULL, 60, 60, ?)",
        [metric, first, through],
      );
    }
    const tiles = async (params = "", all = false) =>
      (await read(`summary=1${params}`, undefined, all)).json();
    expect(await tiles()).toMatchObject({
      todayCost: 1,
      monthCost: 1,
      todayCostIncomplete: true,
      monthCostIncomplete: true,
    });

    db.run("UPDATE pods SET last_seen_at = ? WHERE pod_id = 'p'", [
      through - minute,
    ]);
    addPod("new", "a", now, now);
    expect(await tiles()).toMatchObject({
      todayCost: 1,
      monthCost: 1,
      todayCostIncomplete: false,
      monthCostIncomplete: false,
    });
    expect(await tiles("&pool=b", true)).toMatchObject({
      todayCost: null,
      monthCost: null,
      todayCostIncomplete: true,
      monthCostIncomplete: true,
    });
    expect(await tiles("", true)).toMatchObject({
      todayCost: 1,
      monthCost: 1,
      todayCostIncomplete: true,
      monthCostIncomplete: true,
    });
  });
});

test("short job presets keep zero only inside known, closed coverage", async () => {
  await withStore(async (db, read) => {
    for (let slot = now - 30 * minute; slot < now; slot += 5 * minute) {
      db.run(
        "INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json) VALUES ('a', ?, ?, 'DE', '[{\"runnerId\":\"a\"}]')",
        [slot, slot + 1],
      );
      db.run(
        "INSERT INTO analytics_job_reads (runner_id, pool_id, region, slot) VALUES ('a', 'a', 'DE', ?)",
        [slot],
      );
    }
    const values = async (range: string, metric = "jobs") =>
      (
        await report(await read(`metric=${metric}&range=${range}`))
      ).current[0]?.points.map(({ value }) => value);
    expect(await values("5m")).toEqual(Array(5).fill(0));
    expect(await values("30m")).toEqual(Array(30).fill(0));
    const clipped = await report(
      await read(
        `metric=jobs&from=${now - 4.5 * minute}&to=${now - 0.5 * minute}`,
      ),
    );
    expect(clipped.current[0]!.points).toEqual([
      { at: now - 4.5 * minute, to: now - 0.5 * minute, value: 0, samples: 1 },
    ]);
    db.run("DELETE FROM analytics_job_reads WHERE slot = ?", [
      now - 5 * minute,
    ]);
    db.run(
      "INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome) VALUES ('known', 'a', 'a', 'DE', NULL, ?, ?, 'passed')",
      [now - 2 * minute, now - minute],
    );
    expect(await values("5m")).toEqual([null, null, null, null, 1]);
    expect(await values("30m")).toEqual([
      ...Array(25).fill(0),
      null,
      null,
      null,
      null,
      1,
    ]);
    expect(await values("5m", "failed")).toBeUndefined();
  });
});

test("surfaces runner-reported job_resources telemetry with grant scoping and coalesced SQL", async () => {
  await withStore(async (db, read) => {
    const from = now - hour;
    const to = now;
    db.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-a', 'a', 'app-a', 'DE', ?, ?)",
      [from, to],
    );
    db.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-b', 'b', 'app-b', 'US', ?, ?)",
      [from, to],
    );
    const job1 = "11111111-1111-1111-1111-111111111111";
    const job2 = "22222222-2222-2222-2222-222222222222";
    const job3 = "33333333-3333-3333-3333-333333333333";
    const gib = 1073741824;
    db.run(
      `INSERT INTO job_resources VALUES (?, 'a', 'a', 'pod-a', 100, 160, ?, 12.5, ?, 2, 4.5, 10.0, 6.0, ?)`,
      [job1, 2 * gib, gib, from + 2 * minute],
    );
    db.run(
      `INSERT INTO job_resources VALUES (?, 'a', 'a', 'pod-a', 200, 260, ?, 10.0, ?, 1, 1.5, 20.0, 14.0, ?)`,
      [job2, 4 * gib, 3 * gib, from + 2 * minute + 10_000],
    );
    // Pool b should remain invisible to pool-a grant.
    db.run(
      `INSERT INTO job_resources VALUES (?, 'b', 'b', 'pod-b', 100, 160, ?, 50.0, ?, 99, 99.0, 99.0, 99.0, ?)`,
      [job3, 16 * gib, 16 * gib, from + 2 * minute],
    );

    const res = await read(
      `metrics=oomKills,cpuThrottled,checkoutSeconds,artifactSeconds,jobPeakMemory,jobDiskGrowth&from=${from}&to=${to}&region=DE&group=pool`,
    );
    expect(res.status).toBe(200);
    const { reports } = (await res.json()) as AnalyticsDashboardResponse;
    const firstNonNull = (m: keyof typeof reports) =>
      reports[m]!.current[0]!.points.find(({ value }) => value !== null)?.value;
    expect(firstNonNull("oomKills")).toBe(3);
    expect(firstNonNull("cpuThrottled")).toBe(6);
    expect(firstNonNull("checkoutSeconds")).toBe(15);
    expect(firstNonNull("artifactSeconds")).toBe(10);
    expect(firstNonNull("jobPeakMemory")).toBe(4);
    expect(firstNonNull("jobDiskGrowth")).toBe(3);
    // Pool b data must not leak into pool-a scoped query.
    expect(reports.oomKills!.current.map(({ id }) => id)).toEqual(["a"]);
  });
});

test("summary returns exact p50/p95 percentiles, job breakdown, idle share, telemetry, and previous period comparison", async () => {
  await withStore(async (db, read) => {
    const from = now - hour;
    const prior = from - hour;
    // Current period: 4 jobs with durations [10, 20, 30, 40] s and queue waits [2, 4, 6, 8] s
    const currentJobs = [
      ["c1", 10, 2, "passed"],
      ["c2", 20, 4, "passed"],
      ["c3", 30, 6, "failed"],
      ["c4", 40, 8, "timed-out"],
      ["c5", 50, 10, "canceled"],
    ] as const;
    // Note: durations across all 5 jobs: [10, 20, 30, 40, 50] -> p50 = 30, p95 = 1 + 0.95*4 = 4.8 -> 40*0.2 + 50*0.8 = 48
    // queue waits across all 5 jobs: [2, 4, 6, 8, 10] -> p50 = 6, p95 = 8*0.2 + 10*0.8 = 9.6
    currentJobs.forEach(([id, dur, wait, outcome], i) => {
      const fin = from + (i + 1) * minute;
      const start = fin - dur * 1000;
      const run = start - wait * 1000;
      db.run(
        "INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome) VALUES (?, 'a', 'a', 'DE', ?, ?, ?, ?)",
        [id, run, start, fin, outcome],
      );
    });
    // Prior period: 2 jobs with durations [100, 200] s -> p50 = 150, p95 = 195; 100% passed
    db.run(
      "INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome) VALUES ('p1', 'a', 'a', 'DE', ?, ?, ?, 'passed')",
      [prior + 50_000, prior + 60_000, prior + 160_000],
    );
    db.run(
      "INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome) VALUES ('p2', 'a', 'a', 'DE', ?, ?, ?, 'passed')",
      [prior + 20_000, prior + 40_000, prior + 240_000],
    );
    // Pool b job must be excluded from pool-a summary
    db.run(
      "INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome) VALUES ('b1', 'b', 'b', 'DE', ?, ?, ?, 'failed')",
      [from, from + 1000, from + 999_000],
    );

    // Registration latency: 10s in current
    db.run(
      "INSERT INTO analytics_registrations VALUES ('a', 'a', 'DE', ?, 10000)",
      [from + minute],
    );

    // Idle share: 3 samples in current (1 idle, 1 paused, 1 busy => 2/3)
    for (const [offset, activity] of [
      [0, "idle"],
      [5, "paused"],
      [10, "busy"],
    ] as const) {
      const slot = from + offset * minute;
      db.run(
        "INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json) VALUES ('a', ?, ?, 'DE', ?)",
        [slot, slot + 1, JSON.stringify([{ runnerId: "a", activity }])],
      );
    }
    // Prior period: 1 busy sample => idleShare = 0
    db.run(
      "INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json) VALUES ('a', ?, ?, 'DE', ?)",
      [prior, prior + 1, JSON.stringify([{ runnerId: "a", activity: "busy" }])],
    );

    // Runner-reported OOM & CPU throttle
    db.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-a', 'a', 'app-a', 'DE', ?, ?)",
      [prior, now],
    );
    db.run(
      "INSERT INTO job_resources VALUES ('11111111-1111-1111-1111-111111111111', 'a', 'a', 'pod-a', 1, 2, 100, 1, 0, 2, 7.5, 1, 1, ?)",
      [from + minute],
    );
    db.run(
      "INSERT INTO job_resources VALUES ('22222222-2222-2222-2222-222222222222', 'a', 'a', 'pod-a', 1, 2, 100, 1, 0, 5, 15.0, 1, 1, ?)",
      [prior + minute],
    );

    const res = await read(`summary=1&compare=1&from=${from}&to=${now}`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as AnalyticsSummary;
    expect(data).toMatchObject({
      totalJobs: 5,
      passedJobs: 2,
      failedJobs: 2,
      timedOutJobs: 1,
      canceledJobs: 1,
      successRate: 50,
      averageJobSeconds: 30,
      durationP50Seconds: 30,
      registrationP50Seconds: 10,
      registrationP95Seconds: 10,
      oomKills: 2,
      throttledSeconds: 7.5,
    });
    expect(data.durationP95Seconds).toBeCloseTo(48, 6);
    expect(data.queueWaitP50Seconds).toBeCloseTo(6, 6);
    expect(data.queueWaitP95Seconds).toBeCloseTo(9.6, 6);
    expect(data.idleShare).toBeCloseTo(2 / 3, 6);
    expect(data.previous).toMatchObject({
      totalJobs: 2,
      passedJobs: 2,
      failedJobs: 0,
      successRate: 100,
      durationP50Seconds: 150,
      idleShare: 0,
      oomKills: 5,
      throttledSeconds: 15,
    });
    expect(data.previous!.durationP95Seconds).toBeCloseTo(195, 6);
  });
});

test("idleCost pairs five-minute usage with five-minute activity samples so busy bursts do not bleed into idle spend", async () => {
  await withStore(async (db, read) => {
    const first = now - hour;
    db.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('p', 'a', 'app-a', 'DE', ?, ?)",
      [first, now - minute],
    );
    db.run(
      "INSERT INTO metric_watermarks VALUES ('rollup:hourly', ?), ('rollup:five-minute', ?), ('collected:app-a', ?)",
      [now, now, now],
    );
    // $1 / CPU core-hour, $0 RAM, $0 egress
    db.run("INSERT INTO rate_cards VALUES (?, 1000000, 0, 0, 'operator', ?)", [
      first,
      first,
    ]);
    // 12 five-minute buckets: slot 0 is busy at 12 cores ($1.00 for 5 min); slots 1..11 are idle at 0.12 cores ($0.01 each = $0.11)
    for (let i = 0; i < 12; i++) {
      const slot = first + i * 5 * minute;
      const busy = i === 0;
      const cpu = busy ? 12 : 0.12;
      db.run(
        "INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json) VALUES ('a', ?, ?, 'DE', ?)",
        [
          slot,
          slot + 1,
          JSON.stringify([{ runnerId: "a", activity: busy ? "busy" : "idle" }]),
        ],
      );
      for (const [metric, avg] of [
        ["cpuCores", cpu],
        ["ramBytes", 0],
        ["outboundBytes", 0],
      ] as const) {
        db.run(
          "INSERT INTO metric_buckets VALUES ('five-minute', 'pod', 'p', ?, ?, ?, ?, 0, 5, 5, ?)",
          [metric, slot, avg, avg, now],
        );
      }
    }
    // Also seed the rolled-up hourly bucket so we prove five-minute pairing is chosen over coarse hourly averaging.
    for (const [metric, avg] of [
      ["cpuCores", (12 + 11 * 0.12) / 12],
      ["ramBytes", 0],
      ["outboundBytes", 0],
    ] as const) {
      db.run(
        "INSERT INTO metric_buckets VALUES ('hourly', 'pod', 'p', ?, ?, ?, ?, 0, 60, 60, ?)",
        [metric, first, avg, avg, now],
      );
    }
    const { reports } = (await (
      await read(
        `metrics=cost,cumulativeCost,idleCost,busyCost&from=${first}&to=${now}`,
      )
    ).json()) as AnalyticsDashboardResponse;
    expect(reports.cost!.current[0]!.points[0]!.value).toBeCloseTo(1.11, 5);
    expect(reports.cumulativeCost!.current[0]!.points[0]!.value).toBeCloseTo(
      1.11,
      5,
    );
    expect(reports.busyCost!.current[0]!.points[0]!.value).toBeCloseTo(1.0, 5);
    expect(reports.idleCost!.current[0]!.points[0]!.value).toBeCloseTo(0.11, 5);
  });
});

test("coalesces utilization, resource, and cost queries into one store batch and skips region scan when unneeded", async () => {
  const directory = mkdtempSync(join(tmpdir(), "analytics-coalesce-"));
  const path = join(directory, "analytics.db");
  const store = new SqliteControlStore(path, () => now, {
    synchronous: "OFF",
    journalMode: "MEMORY",
  });
  const grant = new GitHubGrants("1:read-only:*").summarize(1)!;
  let batchCalls = 0;
  let statementsExecuted: BatchStatement[] = [];
  const spyStore: BatchRunner = {
    async runBatch(statements) {
      batchCalls++;
      statementsExecuted.push(...statements);
      return await store.runBatch(statements);
    },
  };
  try {
    const lease = store.claimLease("holder", 60_000)!;
    store.applyMigrations(lease);
    const res = await readAnalytics(
      spyStore,
      grant,
      new URLSearchParams(
        `metrics=running,starting,draining,busy,idle,paused,cpuCores,cpuPeak,ramBytes,ramPeak,cost,cumulativeCost,idleCost,busyCost&group=pool&from=${now - hour}&to=${now}`,
      ),
      now,
    );
    expect(res.status).toBe(200);
    // Single store.runBatch() round-trip for choices + events + all 14 metrics (built-in default rates always active)!
    expect(batchCalls).toBe(1);
    // 1 pool choice + 1 events + 1 utilization (6 metrics!) + 1 cpu (2) + 1 ram (2) + 1 cost-base (2) + 1 cost-idle (2) = 7 statements total instead of 20+
    expect(statementsExecuted.length).toBe(7);
    const body = (await res.json()) as AnalyticsDashboardResponse;
    expect(body.reports.cost?.rateCardMissing).toBe(false);
    // Region choice scan over analytics_samples must be skipped for group=pool
    expect(
      statementsExecuted.some(({ sql }) =>
        sql.includes("SELECT DISTINCT p.region"),
      ),
    ).toBe(false);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("AnalyticsLive streams outboundBytes egress, leaves oomKills to stored job_resources, and strictly bounds buffer size", () => {
  const live = new AnalyticsLive();
  // Record 90 buckets (> 72 maxPoints) to verify eviction loop keeps map strictly bounded
  for (let i = 0; i < 90; i++) {
    const t = now - (89 - i) * 10_000;
    const snap = poolSnapshot("a", 0.5, t);
    const withEgress: PoolSnapshot = {
      ...snap,
      current: {
        runners: [
          {
            ...snap.current!.runners[0]!,
            pods: [
              {
                ...snap.current!.runners[0]!.pods[0]!,
                egressBytesPerSecond: 50_000_000, // 50 MB/s * 10s = 0.5 GB per 10s bucket
              },
            ],
          },
        ],
      },
    };
    live.record([withEgress], t, true);
  }
  const batch = live.readMany(
    { pools: "*", group: "fleet", filters: {} },
    now - 5 * minute,
    now + 10_000,
    ["cpuCores", "outboundBytes", "oomKills"],
  );
  expect(batch.cpuCores!.at(-1)!.value).toBe(0.5);
  expect(batch.outboundBytes!.at(-1)!.value).toBeCloseTo(0.5, 6);
  // oomKills is excluded from liveGetters so 5m mode reads stored per-job job_resources consistently
  expect(batch.oomKills).toBeNull();
  // Points older than 12m retention must have been evicted
  expect(
    live.read(
      { pools: "*", group: "fleet", filters: {} },
      now - 15 * minute,
      now - 13 * minute,
      "cpuCores",
    ),
  ).toBeNull();
});

test("runner reporting a foreign pool pod_id in job_resources cannot spoof or read that pod's region", async () => {
  await withStore(async (db, read) => {
    const from = now - hour;
    const to = now;
    db.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-a', 'a', 'app-a', 'DE', ?, ?)",
      [from, to],
    );
    db.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-b', 'b', 'app-b', 'SECRET', ?, ?)",
      [from, to],
    );
    // Runner 'a' falsely reports pod-b (owned by runner 'b' in pool 'b', region 'SECRET')
    db.run(
      `INSERT INTO job_resources VALUES ('44444444-4444-4444-4444-444444444444', 'a', 'a', 'pod-b', 100, 160, 1024, 1.0, 0, 3, 5.0, 1.0, 1.0, ?)`,
      [from + 2 * minute],
    );

    // Must fall back to runner 'a's own pod region ('DE'), NEVER 'SECRET'
    const byRegion = await report(
      await read(`metric=oomKills&group=region&from=${from}&to=${to}`),
    );
    expect(byRegion.current.map(({ id }) => id)).toEqual(["DE"]);
    expect(
      byRegion.current[0]!.points.find(({ value }) => value !== null)?.value,
    ).toBe(3);

    const secretFiltered = await report(
      await read(`metric=oomKills&region=SECRET&from=${from}&to=${to}`),
    );
    expect(secretFiltered.current).toEqual([]);

    const secretSummary = (await (
      await read(`summary=1&region=SECRET&from=${from}&to=${to}`)
    ).json()) as AnalyticsSummary;
    expect(secretSummary.oomKills).toBeNull();
    expect(secretSummary.throttledSeconds).toBeNull();
  });
});

test("fineStart is scoped to queried pods, skipped for multi-hour buckets, and never drops hourly cost coverage", async () => {
  await withStore(async (db, read) => {
    const first = now - 2 * hour;
    db.run(
      "INSERT INTO metric_watermarks VALUES ('rollup:hourly', ?), ('rollup:five-minute', ?), ('collected:app-a', ?), ('collected:app-b', ?)",
      [now, now, now, now],
    );
    db.run("INSERT INTO rate_cards VALUES (?, 1000000, 0, 0, 'operator', ?)", [
      first,
      first,
    ]);
    // Pool 'a' only has hourly buckets; pool 'b' has five-minute buckets in the same window.
    db.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-a', 'a', 'app-a', 'DE', ?, ?)",
      [first, now - minute],
    );
    db.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-b', 'b', 'app-b', 'DE', ?, ?)",
      [first, now - minute],
    );
    for (const at of [first, first + hour]) {
      db.run(
        'INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json) VALUES (\'a\', ?, ?, \'DE\', \'[{"runnerId":"a","activity":"idle"}]\')',
        [at, at + 1],
      );
      for (const metric of ["cpuCores", "ramBytes", "outboundBytes"]) {
        db.run(
          "INSERT INTO metric_buckets VALUES ('hourly', 'pod', 'pod-a', ?, ?, 2, 2, 0, 60, 60, ?)",
          [metric, at, now],
        );
      }
    }
    for (const metric of ["cpuCores", "ramBytes", "outboundBytes"]) {
      db.run(
        "INSERT INTO metric_buckets VALUES ('five-minute', 'pod', 'pod-b', ?, ?, 5, 5, 0, 5, 5, ?)",
        [metric, first, now],
      );
    }
    // Pool 'a' query must ignore pool 'b's five-minute rows and retain pool 'a's hourly idleCost & cost!
    const { reports } = (await (
      await read(`metrics=cost,idleCost&from=${first}&to=${now}`)
    ).json()) as AnalyticsDashboardResponse;
    expect(reports.cost!.current[0]!.points.map(({ value }) => value)).toEqual([
      2, 2,
    ]);
    expect(
      reports.idleCost!.current[0]!.points.map(({ value }) => value),
    ).toEqual([2, 2]);

    // On a 30d window (bucketMilliseconds = 2h > 1h), idleCost uses hourly tier + idleByHour instead of 5m blow-up.
    // Even if pod-a has 1 stray five-minute row, 30d hourly idleCost must still use hourly buckets!
    for (const metric of ["cpuCores", "ramBytes", "outboundBytes"]) {
      db.run(
        "INSERT INTO metric_buckets VALUES ('five-minute', 'pod', 'pod-a', ?, ?, 2, 2, 0, 5, 5, ?)",
        [metric, first, now],
      );
    }
    const wide = (await (
      await read("metrics=cost,idleCost&range=30d")
    ).json()) as AnalyticsDashboardResponse;
    const costVal = wide.reports.cost!.current[0]!.points.find(
      ({ value }) => value !== null,
    )?.value;
    const idleVal = wide.reports.idleCost!.current[0]!.points.find(
      ({ value }) => value !== null,
    )?.value;
    expect(costVal).toBeCloseTo(4, 5);
    expect(idleVal).toBeCloseTo(4, 5);
  });
});

test("sparse metrics are not falsely series-limited by dense sibling metrics", async () => {
  await withStore(async (db, read) => {
    const from = now - hour;
    const to = now;
    db.run(
      "INSERT INTO metric_watermarks VALUES ('rollup:hourly', ?), ('rollup:five-minute', ?)",
      [now, now],
    );
    db.run("INSERT INTO rate_cards VALUES (?, 1000000, 0, 0, 'operator', ?)", [
      from,
      from,
    ]);
    // Seed 26 runners in pool 'a' (> analyticsSeriesLimit = 24) with cost & checkoutSeconds,
    // but only 1 runner with jobs (perJob) and oom_kills!
    for (let i = 1; i <= 26; i++) {
      const rid = `r-${i}`;
      const pid = `pod-${i}`;
      db.run(
        `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at, release_version)
        VALUES (?, 'a', ?, ?, ?, 'sha256:fixture', 'ready', ?, 1, '1.0.0')`,
        [rid, i + 10, `ci-${i}`, `app-${i}`, `key-${i}`],
      );
      db.run(
        "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES (?, ?, ?, 'DE', ?, ?)",
        [pid, rid, `app-${i}`, from, to - minute],
      );
      for (const metric of ["cpuCores", "ramBytes", "outboundBytes"]) {
        db.run(
          "INSERT INTO metric_buckets VALUES ('hourly', 'pod', ?, ?, ?, 1, 1, 0, 60, 60, ?)",
          [pid, metric, from, now],
        );
      }
      const jobUuid = `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`;
      db.run(
        "INSERT INTO job_resources VALUES (?, ?, 'a', ?, 1, 2, NULL, NULL, NULL, ?, NULL, 12.0, NULL, ?)",
        [jobUuid, rid, pid, i === 1 ? 2 : null, from + minute],
      );
    }
    db.run(
      "INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome) VALUES ('only-job', 'r-1', 'a', 'DE', ?, ?, ?, 'passed')",
      [from, from + 1000, from + 61_000],
    );

    const res = (await (
      await read(
        `metrics=cost,perJob,checkoutSeconds,oomKills&group=runner&from=${from}&to=${to}`,
      )
    ).json()) as AnalyticsDashboardResponse;
    expect(res.seriesLimited).toContain("cost");
    expect(res.seriesLimited).toContain("checkoutSeconds");
    expect(res.seriesLimited).not.toContain("perJob");
    expect(res.seriesLimited).not.toContain("oomKills");
    expect(res.reports.perJob!.current).toHaveLength(1);
    expect(res.reports.perJob!.current[0]!.points[0]!.value).toBeCloseTo(1, 5);
    expect(res.reports.oomKills!.current).toHaveLength(1);
    expect(
      res.reports.oomKills!.current[0]!.points.find(
        ({ value }) => value !== null,
      )?.value,
    ).toBe(2);
  });
});

test("analytics default egress pricing uses Bunny regional tiers and errs conservative for unknown regions", async () => {
  await withStore(async (db, read) => {
    const from = now - hour;
    const to = now;
    const perMinute1Gb = 1e9 / 60;
    db.run(
      "INSERT INTO metric_watermarks VALUES ('rollup:hourly', ?), ('rollup:five-minute', ?)",
      [now, now],
    );
    db.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-sg', 'a', 'app-a', 'SG', ?, ?)",
      [from, to - minute],
    );
    db.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-xx', 'b', 'app-b', 'XX', ?, ?)",
      [from, to - minute],
    );
    for (const pod of ["pod-sg", "pod-xx"]) {
      for (const [metric, value] of [
        ["cpuCores", 0],
        ["ramBytes", 0],
        ["outboundBytes", perMinute1Gb],
      ] as const) {
        db.run(
          "INSERT INTO metric_buckets VALUES ('hourly', 'pod', ?, ?, ?, ?, ?, 0, 60, 60, ?)",
          [pod, metric, from, value, value, now],
        );
      }
    }

    // No custom rate card: SG prices at $0.03/GB and unknown XX prices conservatively at $0.06/GB.
    const byDefault = await report(
      await read(
        `metric=cost&group=region&from=${from}&to=${to}`,
        undefined,
        true,
      ),
    );
    const defaultByRegion = Object.fromEntries(
      byDefault.current.map((s) => [s.id, s.points[0]!.value]),
    );
    expect(defaultByRegion.SG).toBeCloseTo(0.03, 6);
    expect(defaultByRegion.XX).toBeCloseTo(0.06, 6);

    // Custom rate card overrides every region with its single egress rate ($0.025/GB).
    db.run("INSERT INTO rate_cards VALUES (?, 0, 0, 25000, 'operator', ?)", [
      from,
      from,
    ]);
    const byCustom = await report(
      await read(
        `metric=cost&group=region&from=${from}&to=${to}`,
        undefined,
        true,
      ),
    );
    const customByRegion = Object.fromEntries(
      byCustom.current.map((s) => [s.id, s.points[0]!.value]),
    );
    expect(customByRegion.SG).toBeCloseTo(0.025, 6);
    expect(customByRegion.XX).toBeCloseTo(0.025, 6);
  });
});

test("analytics groups and filters by recorded runner size_label and preserves historical size after pool resize", async () => {
  await withStore(async (db, read) => {
    const from = now - hour;
    const to = now;
    const slot1 = from;
    const slot2 = from + 5 * minute;

    // Seed two runners in pool 'a' that started with different recorded sizes.
    db.run(
      "UPDATE runners SET size_label = 'Slim · 1 vCPU / 5 GiB' WHERE runner_id = 'a'",
    );
    db.run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at, release_version, size_label)
      VALUES ('a-std', 'a', 2, 'ci-02', 'app-a2', 'sha256:fixture', 'ready', 'k-a2', 1, '1.0.0', 'Standard · 2 vCPU / 8 GiB')`);

    // Historical samples record each runner's size_label in runners_json.
    db.run(
      "INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json, size_label) VALUES ('a', ?, ?, 'DE', ?, NULL)",
      [
        slot1,
        slot1 + 1,
        JSON.stringify([
          {
            runnerId: "a",
            activity: "busy",
            state: "ready",
            sizeLabel: "Slim · 1 vCPU / 5 GiB",
          },
          {
            runnerId: "a-std",
            activity: "idle",
            state: "ready",
            sizeLabel: "Standard · 2 vCPU / 8 GiB",
          },
        ]),
      ],
    );
    // Simulate a pool resize later: even if the pool's resource_limits_json changes, recorded size_label on samples & jobs persists.
    db.run("UPDATE pools SET runner_resources_json = ? WHERE pool_id = 'a'", [
      JSON.stringify({
        limits: { cpuMillis: 4_000, memoryMiB: 16_384 },
        overrides: [],
      }),
    ]);
    db.run(
      "INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome, size_label) VALUES ('j-slim', 'a', 'a', 'DE', ?, ?, ?, 'passed', 'Slim · 1 vCPU / 5 GiB')",
      [slot1, slot1 + 1_000, slot1 + 61_000],
    );
    db.run(
      "INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome, size_label) VALUES ('j-std', 'a-std', 'a', 'DE', ?, ?, ?, 'failed', 'Standard · 2 vCPU / 8 GiB')",
      [slot2, slot2 + 1_000, slot2 + 61_000],
    );

    // Choices expose recorded sizes.
    const choices = (await (
      await read(`options=1&from=${from}&to=${to}`)
    ).json()) as { size: Array<{ id: string; label: string }> };
    expect(choices.size.map(({ id }) => id)).toContain("Slim · 1 vCPU / 5 GiB");
    expect(choices.size.map(({ id }) => id)).toContain(
      "Standard · 2 vCPU / 8 GiB",
    );

    // group=size splits runners across their recorded sizes.
    const bySize = await report(
      await read(`metric=runners&group=size&from=${from}&to=${to}`),
    );
    expect(bySize.current.map(({ id }) => id).sort()).toEqual([
      "Slim · 1 vCPU / 5 GiB",
      "Standard · 2 vCPU / 8 GiB",
    ]);

    // Filtering by size restricts job counts strictly to that size.
    const slimJobs = await report(
      await read(
        `metric=jobs&size=${encodeURIComponent("Slim · 1 vCPU / 5 GiB")}&from=${from}&to=${to}`,
      ),
    );
    const slimTotal = slimJobs.current
      .flatMap((s) => s.points)
      .reduce((acc, p) => acc + (p.value ?? 0), 0);
    expect(slimTotal).toBe(1);

    const stdFailed = await report(
      await read(
        `metric=failed&size=${encodeURIComponent("Standard · 2 vCPU / 8 GiB")}&from=${from}&to=${to}`,
      ),
    );
    const stdFailedTotal = stdFailed.current
      .flatMap((s) => s.points)
      .reduce((acc, p) => acc + (p.value ?? 0), 0);
    expect(stdFailedTotal).toBe(1);
  });
});

test("pool overview reuses scoped summary waits, preserves missing data and sweeps recorded queue spans", async () => {
  await withStore(async (db, read, store) => {
    const query = "poolOverview=1&range=1h&pool=a";
    expect((await read("poolOverview=1&range=1h")).status).toBe(400);
    expect((await read("poolOverview=1&range=1h&pool=b")).status).toBe(404);
    expect((await read(query + "&runner=b")).status).toBe(400);
    const empty = (await (await read(query)).json()) as PoolAnalyticsOverview;
    expect(empty.queueWaitP50Seconds).toBeNull();
    expect(
      empty.current.every((series) =>
        series.points.every((point) => point.value === null),
      ),
    ).toBe(true);

    const from = now - hour;
    const job = (id: string, start: number, end: number, pool = "a") =>
      db.run(
        `INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome)
        VALUES (?, ?, ?, 'DE', ?, ?, ?, 'passed')`,
        [
          id,
          pool,
          pool,
          from + start * minute,
          from + end * minute,
          from + end * minute + 1000,
        ],
      );
    job("before", -6, -1);
    job("overlap", -4, 11);
    job("first", 1, 3);
    job("next", 3, 4);
    job("zero", 16, 16);
    job("hidden", 0, 30, "b");
    job("future", 42, 61);
    for (const pool of ["a", "b"]) {
      db.run(
        `INSERT INTO operations (id, pool_id, request_key, request_hash, expected_revision, kind,
        affects_capacity, target_json, initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline)
        VALUES (?, ?, 'key', 'hash', 0, 'scale', 1, '{}', 'system', 'test', 'test', 0, 'inspect', 1, 2)`,
        [pool, pool],
      );
      db.run(
        "INSERT INTO operation_events VALUES (?, 1, ?, 'system', 'test', NULL, 'inspect', NULL)",
        [pool, from + 500],
      );
    }
    db.run(
      `INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome)
      VALUES ('unknown','a','a','DE',NULL,?,?, 'passed')`,
      [from + 25 * minute, from + 26 * minute],
    );
    for (const [i, state, activity] of [
      [0, "ready", "paused"],
      [1, "draining", "busy"],
      [2, "starting", null],
      [3, "ready", null],
      // Connected and idle while the stored lifecycle state is still starting.
      [4, "starting", "idle"],
    ] as const) {
      const slot = from + i * 5 * minute;
      db.run(
        "INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json) VALUES ('a', ?, ?, 'DE', ?)",
        [slot, slot + 1, JSON.stringify([{ runnerId: "a", state, activity }])],
      );
    }
    let batches = 0;
    const response = await readAnalytics(
      {
        runBatch: async (batch) => {
          batches++;
          return store.runBatch(batch);
        },
      },
      new GitHubGrants("1:read-only:*").summarize(1)!,
      new URLSearchParams(query),
      now,
    );
    expect(batches).toBe(1);
    const data = (await response.json()) as PoolAnalyticsOverview;
    const values = (id: string) =>
      data.current
        .find((series) => series.id === id)!
        .points.map((p) => p.value);
    expect(values("waiting")).toEqual([
      2,
      1,
      1,
      0,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(values("paused").slice(0, 6)).toEqual([1, 0, 0, null, 0, null]);
    expect(data.events).toEqual([
      {
        id: "op:a:1",
        at: from + 500,
        kind: "scale",
        action: "scale",
        outcome: null,
        poolId: "a",
      },
    ]);
    expect(values("busy")[1]).toBe(0);
    expect(values("draining")[1]).toBe(1);
    expect(values("starting")[2]).toBe(1);
    expect(values("idle")[4]).toBe(1);
    expect(values("starting")[4]).toBe(0);
    for (const range of ["1h", "24h", "7d", "30d"]) {
      const result = (await (
        await read(`poolOverview=1&range=${range}&pool=a`)
      ).json()) as PoolAnalyticsOverview;
      const summary = (await (
        await read(`summary=1&range=${range}&pool=a`)
      ).json()) as AnalyticsSummary;
      expect(result.queueWaitP50Seconds).toBe(
        summary.queueWaitP50Seconds ?? null,
      );
      expect(result.queueWaitP95Seconds).toBe(
        summary.queueWaitP95Seconds ?? null,
      );
      expect(
        result.current.every(
          (s) =>
            s.points.length ===
            Math.ceil((result.to - result.from) / result.width),
        ),
      ).toBe(true);
      expect(
        result.current
          .find((s) => s.id === "waiting")!
          .points.some((p) => p.value === 2),
      ).toBe(true);
    }
    // The rolling period ends at the last whole minute. A job which was
    // waiting then and has since finished contributes up to that boundary.
    db.run(
      `INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome)
      VALUES ('crosses-end', 'a', 'a', 'DE', ?, ?, ?, 'passed')`,
      [now - minute, now + 5000, now + 8000],
    );
    const recent = await readAnalytics(
      store,
      new GitHubGrants("1:read-only:a").summarize(1)!,
      new URLSearchParams(query),
      now + 10_000,
    );
    const clipped = (await recent.json()) as PoolAnalyticsOverview;
    expect(clipped.to).toBe(now);
    expect(
      clipped.current.find((s) => s.id === "waiting")!.points.at(-1)?.value,
    ).toBe(1);
  });
});

test("pool health scopes both windows, preserves missing waits and matches Analytics over all Fleet periods", async () => {
  await withStore(async (db, read, store) => {
    const job = (
      id: string,
      pool: string,
      ago: number,
      duration: number,
      wait: number | null,
      outcome: string,
    ) => {
      const finish = now - ago;
      const start = finish - duration * 1000;
      db.run(
        `INSERT INTO analytics_jobs (job_id,runner_id,pool_id,region,runnable_at,started_at,finished_at,outcome)
        VALUES (?, ?, ?, 'DE', ?, ?, ?, ?)`,
        [
          id,
          pool,
          pool,
          wait === null ? null : start - wait * 1000,
          start,
          finish,
          outcome,
        ],
      );
    };
    expect(await (await read("poolHealth=1&range=1h")).json()).toMatchObject({
      pools: [],
    });
    job("prior", "a", hour * 2, 5, null, "passed");
    job("prior-cancel", "a", hour + 2 * minute, 5, null, "canceled");
    // Insert the latest bucket first. The API returns chronological buckets.
    job("a3", "a", minute, 20, null, "canceled");
    job("a1", "a", hour, 10, 0, "passed");
    job("a2", "a", 59 * minute, 40, 4, "soft-failed");
    job("future", "a", 0, 200, 100, "failed");
    job("b1", "b", 2 * minute, 42, null, "canceled");
    job("b2", "b", hour + 1, 40, 12, "timed-out");
    for (const range of ["1h", "24h", "7d", "30d"]) {
      const response = await read(`poolHealth=1&range=${range}`);
      expect(response.status).toBe(200);
      const report = (await response.json()) as PoolHealthResponse;
      expect(report.pools.map((pool) => pool.poolId)).toEqual(["a"]);
      const pool = report.pools[0]!;
      const summary = (await (
        await read(`summary=1&compare=1&pool=a&range=${range}`)
      ).json()) as AnalyticsSummary;
      expect(pool).toMatchObject({
        totalJobs: summary.totalJobs,
        successRate: summary.successRate,
        previousSuccessRate: summary.previous?.successRate,
        durationP50Seconds: summary.durationP50Seconds,
        durationP95Seconds: summary.durationP95Seconds,
        queueWaitP50Seconds: summary.queueWaitP50Seconds,
        queueWaitP95Seconds: summary.queueWaitP95Seconds,
      });
      expect(report.bucketCount).toBeLessThanOrEqual(30);
      if (range === "1h") {
        expect(pool.previousSuccessRate).toBe(100);
        expect(pool.successRate).toBe(50);
        expect(pool.buckets).toEqual([
          { index: 0, passed: 1, failed: 1, canceled: 0, waitSeconds: 2 },
          { index: 11, passed: 0, failed: 0, canceled: 1, waitSeconds: null },
        ]);
      }
    }
    const all = (await (
      await read("poolHealth=1&range=1h", undefined, true)
    ).json()) as PoolHealthResponse;
    expect(all.pools.find((pool) => pool.poolId === "b")).toMatchObject({
      totalJobs: 1,
      successRate: null,
      previousSuccessRate: 0,
      queueWaitP50Seconds: null,
      queueWaitP95Seconds: null,
    });
    expect((await read("poolHealth=1&pool=b")).status).toBe(404);
    expect((await read("poolHealth=1&range=90d")).status).toBe(400);
    expect((await read("poolHealth=1&runner=a")).status).toBe(400);
    let batches = 0;
    const scoped = await readAnalytics(
      {
        runBatch: (statements) => {
          batches++;
          return store.runBatch(statements);
        },
      },
      new GitHubGrants("1:read-only:*").summarize(1)!,
      new URLSearchParams("poolHealth=1&pool=a&range=1h"),
      now,
    );
    expect(batches).toBe(1);
    expect(
      ((await scoped.json()) as PoolHealthResponse).pools.map((p) => p.poolId),
    ).toEqual(["a"]);
  });
});

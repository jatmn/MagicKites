import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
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

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).toReversed()) step();
});

type Owner = { pool?: string; runner?: string; size?: string };

/** A migrated store with one runner in each of pools a and b, and row builders for its history. */
function openStore() {
  const directory = mkdtempSync(join(tmpdir(), "analytics-test-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "analytics.db");
  const store = new SqliteControlStore(path, () => now, {
    synchronous: "OFF",
    journalMode: "MEMORY",
  });
  cleanup.push(() => store.close());
  const db = new Database(path);
  cleanup.push(() => db.close());
  db.run("PRAGMA synchronous = OFF");
  store.applyMigrations(store.claimLease("holder", 60_000)!);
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
  /** Reads as an observer of pool a, or of the whole installation. */
  const read = (
    query: string,
    { live, all }: { live?: AnalyticsLive; all?: boolean } = {},
  ) =>
    readAnalytics(
      store,
      all ? installation : poolA,
      new URLSearchParams(query),
      now,
      live,
    );
  type ReadOptions = Parameters<typeof read>[1];
  return {
    db,
    store,
    read,
    report: (query: string, options?: ReadOptions) =>
      body<AnalyticsResponse>(read(query, options)),
    dashboard: (query: string, options?: ReadOptions) =>
      body<AnalyticsDashboardResponse>(read(query, options)),
    summary: (query: string, options?: ReadOptions) =>
      body<AnalyticsSummary>(read(`summary=1${query}`, options)),
    pod: (
      id: string,
      runner: string,
      firstSeenAt: number,
      lastSeenAt: number,
      region = "DE",
    ) =>
      db.run(
        "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
        [id, runner, `app-${runner}`, region, firstSeenAt, lastSeenAt],
      ),
    job: (
      id: string,
      [runnableAt, startedAt, finishedAt]: [number | null, number, number],
      outcome = "passed",
      { pool = "a", runner = pool, size }: Owner = {},
    ) =>
      db.run(
        `INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome, size_label)
        VALUES (?, ?, ?, 'DE', ?, ?, ?, ?, ?)`,
        [
          id,
          runner,
          pool,
          runnableAt,
          startedAt,
          finishedAt,
          outcome,
          size ?? null,
        ],
      ),
    sample: (slot: number, runners: object[], pool = "a") =>
      db.run(
        "INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json) VALUES (?, ?, ?, 'DE', ?)",
        [pool, slot, slot + 1, JSON.stringify(runners)],
      ),
    jobRead: (slot: number) =>
      db.run(
        "INSERT INTO analytics_job_reads (runner_id, pool_id, region, slot) VALUES ('a', 'a', 'DE', ?)",
        [slot],
      ),
    rolledUp: (apps: string[], through = now) => {
      for (const [name, at] of [
        ["rollup:hourly", through],
        ["rollup:five-minute", through],
        ...apps.map((app) => [`collected:${app}`, now] as const),
      ] as const)
        db.run("INSERT INTO metric_watermarks VALUES (?, ?)", [name, at]);
    },
    /** A custom card of $1 per CPU core-hour unless a case sets other prices. */
    rateCard: (at: number, cpu = 1_000_000, egress = 0) =>
      db.run("INSERT INTO rate_cards VALUES (?, ?, 0, ?, 'operator', ?)", [
        at,
        cpu,
        egress,
        at,
      ]),
    /** One complete bucket each of a pod's CPU, memory and egress. */
    usage: (
      tier: "hourly" | "five-minute",
      pod: string,
      at: number,
      [cpu, ram, egress]: readonly [number, number, number],
      total: 0 | null = null,
      fetchedAt = now,
    ) => {
      const minutes = tier === "hourly" ? 60 : 5;
      for (const [metric, value] of [
        ["cpuCores", cpu],
        ["ramBytes", ram],
        ["outboundBytes", egress],
      ] as const)
        db.run(
          "INSERT INTO metric_buckets VALUES (?, 'pod', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            tier,
            pod,
            metric,
            at,
            value,
            value,
            total,
            minutes,
            minutes,
            fetchedAt,
          ],
        );
    },
  };
}

const poolA = new GitHubGrants("1:read-only:a").summarize(1)!;
const installation = new GitHubGrants("1:read-only:*").summarize(1)!;

async function body<T>(request: Promise<Response>): Promise<T> {
  const response = await request;
  expect(response.status).toBe(200);
  return (await response.json()) as T;
}

/** The points of a report's first series. */
const points = (report: AnalyticsResponse | undefined) =>
  report!.current[0]!.points;
const values = (report: AnalyticsResponse | undefined) =>
  points(report).map(({ value }) => value);
const measured = (report: AnalyticsResponse | undefined) =>
  points(report).find(({ value }) => value !== null);

/** A store that counts the batches it passes on. */
function countBatches(store: BatchRunner) {
  const counted = {
    batches: 0,
    statements: [] as BatchStatement[],
    runBatch(statements: readonly BatchStatement[]) {
      counted.batches++;
      counted.statements.push(...statements);
      return store.runBatch(statements);
    },
  };
  return counted;
}

test("uses matched elapsed bins for an odd-duration custom comparison and shows native billing bounds separately", async () => {
  const { report, pod, job, rolledUp, rateCard, usage } = openStore();
  const from = now - 105 * minute;
  const to = from + 87 * minute;
  const prior = from - (to - from);
  for (const [id, at, outcome] of [
    ["prev", prior + minute, "passed"],
    ["current", from + minute, "failed"],
    ["canceled", from + 2 * minute, "canceled"],
    ["passed", from + 3 * minute, "passed"],
  ] as const) {
    job(id, [at - 3000, at - 2000, at], outcome);
  }
  const jobs = await report(`metric=jobs&from=${from}&to=${to}&compare=1`);
  expect(jobs.alignment).toBe("elapsed");
  const current = points(jobs);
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
  const success = await report(`metric=successRate&from=${from}&to=${to}`);
  expect(points(success)[0]!.value).toBe(50);

  const priceAt = now - hour;
  pod("p", "a", priceAt, priceAt + 4 * minute);
  rolledUp(["app-a"]);
  rateCard(priceAt);
  usage("five-minute", "p", priceAt, [1, 1, 1]);
  const cost = await report(`metric=cost&from=${from}&to=${to}&compare=1`);
  expect(cost.alignment).toBe("native");
  expect(measured(cost)).toMatchObject({
    at: priceAt,
    to,
    sourceFrom: priceAt,
    sourceTo: priceAt + 5 * minute,
  });
  const equal = await report(
    `metric=cost&from=${from}&to=${from + 90 * minute}&compare=1`,
  );
  expect(equal.alignment).toBe("elapsed");
  expect(points(equal)[0]).toMatchObject({
    at: from,
    to: from + hour,
    sourceFrom: priceAt,
    sourceTo: priceAt + 5 * minute,
  });
});

test("zero job buckets require every closed sampling slot in the output interval", async () => {
  const { report, sample, jobRead } = openStore();
  const from = now - 30 * 24 * hour;
  const bucketBefore = from - 2 * hour;
  function cover(at: number) {
    sample(at, [{ runnerId: "a", activity: "busy" }]);
    jobRead(at);
  }
  for (let at = from; at < from + 115 * minute; at += 5 * minute) cover(at);
  cover(bucketBefore);
  const missing = await report("metric=jobs&range=30d&compare=1");
  expect(missing.current).toEqual([]);
  expect(missing.previous?.series).toEqual([]);
  cover(from + 115 * minute);
  const complete = await report("metric=jobs&range=30d&compare=1");
  expect(points(complete)[0]).toEqual({
    at: from,
    to: from + 2 * hour,
    value: 0,
    samples: 24,
  });
  const incompleteFleet = await report("metric=jobs&range=30d", {
    all: true,
  });
  expect(incompleteFleet.current).toEqual([]);
});

type Pod = NonNullable<
  PoolSnapshot["current"]
>["runners"][number]["pods"][number];

function poolSnapshot(
  id: string,
  cpu: number,
  at: number,
  usage: Partial<Pod> = {},
): PoolSnapshot {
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
              ...usage,
            },
          ],
        },
      ],
    },
  };
}

test("shows scoped live 10-second observations for 5m and only stored minute resource points for 30m", async () => {
  const { db, report, dashboard, pod } = openStore();
  const live = new AnalyticsLive();
  for (const at of [now - 20_000, now - 10_000])
    live.record([poolSnapshot("a", 0.5, at), poolSnapshot("b", 7, at)], at);
  const { reports } = await dashboard(
    "metrics=cpuCores,cpuPeak,ramBytes,running&range=5m",
    { live },
  );
  expect(reports.cpuCores).toMatchObject({
    from: now - 5 * minute,
    to: now,
    width: 10_000,
    source: "live",
  });
  expect(values(reports.cpuCores).slice(-3)).toEqual([null, 0.5, 0.5]);
  expect(values(reports.cpuPeak).at(-1)).toBe(0.5);
  expect(values(reports.ramBytes).at(-1)).toBe(1);
  expect(values(reports.running).at(-1)).toBe(1);
  const at = now - 2 * minute;
  pod("p", "a", at, at);
  db.run(
    "INSERT INTO pod_minutes VALUES ('p', 'a', 'cpuCores', ?, 0.25, 0, 'bunny-minute', ?)",
    [at, at + minute],
  );
  const stored = await report("metric=cpuCores&range=30m", { live });
  expect(stored).toMatchObject({
    from: now - 30 * minute,
    to: now,
    width: minute,
    source: "stored",
  });
  expect(measured(stored)).toMatchObject({
    at,
    to: at + minute,
    value: 0.25,
    sourceFrom: at,
    sourceTo: at + minute,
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
  const { db, read, report, dashboard, pod } = openStore();
  const from = now - 3 * 24 * hour;
  const to = from + 30 * minute;
  pod("pod-a", "a", from, from + 14 * minute);
  pod("pod-b", "b", from, from + 4 * minute);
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
  const pool = await report(`metric=cpuPeak&group=pool&${params}`);
  const runner = await report(`metric=cpuPeak&group=runner&${params}`);
  expect(points(pool)[0]!.value).toBe(4);
  expect(points(runner)[0]!.value).toBe(3);
  const scoped = async () =>
    (
      await dashboard(`metrics=cpuPeak,ramPeak&group=runner&pool=a&${params}`, {
        all: true,
      })
    ).reports;
  const peaks = await scoped();
  expect(peaks.cpuPeak!.missingRunners).toBeUndefined(); // Pool b is outside this report.
  expect(peaks.ramPeak!.missingRunners).toBe(true);
  db.run(
    `INSERT INTO runners (runner_id, pool_id, slot, planned_name, release_digest, state, create_request_key, created_at,
      deleted_at, release_version) VALUES ('retired', 'a', 2, 'ci-2', 'sha256:fixture', 'deleted', 'retired', 1, ?, '1.0.0')`,
    [from + minute],
  );
  expect((await scoped()).cpuPeak!.missingRunners).toBe(true);
  const times = await (await read(`containers=1&${params}`)).json();
  expect(times).toMatchObject({
    observedRunnerHours: 0.25,
    lifetimeCounts: [0, 1, 0, 0, 0],
    containersList: [{ podId: "pod-a", ended: true, hours: 0.25 }],
  });
  const active = await report(`metric=activePods&${params}`);
  expect(values(active).filter((value) => value !== null)).toEqual([1, 1, 1]);
});

test("Savings aggregates cost and idle spend only for granted pools", async () => {
  const { read, dashboard, pod, sample, rolledUp, rateCard, usage } =
    openStore();
  const first = now - hour;
  rolledUp([]);
  rateCard(first);
  for (const [pool, cpu] of [
    ["a", 1],
    ["b", 7],
  ] as const) {
    pod(pool, pool, first, now - minute);
    sample(first, [{ runnerId: pool, activity: "idle" }], pool);
    usage("hourly", pool, first, [cpu, cpu, cpu]);
  }
  const query = `metrics=cost,idleCost,passed&group=fleet&from=${first}&to=${now}`;
  expect((await read(query + "&pool=b")).status).toBe(404);
  for (const [scope, all, expected] of [
    ["", false, 1],
    ["&pool=a", false, 1],
    ["", true, 8],
  ] as const) {
    const { reports } = await dashboard(query + scope, { all });
    for (const metric of ["cost", "idleCost"] as const)
      expect(points(reports[metric])[0]!.value).toBe(expected);
  }
});

test("mixed analytics keep current, prior and live status for both pools while costs cover only the usage grant", async () => {
  const { db, store, job } = openStore();
  const observe = { role: "Observer", pool: "*" };
  const viewStatus: Parameters<typeof combineGrants>[2] = [
    { name: "Observer", capabilities: ["view-status"] },
  ];
  const grant = combineGrants(
    null,
    [observe, { role: "read-only", pool: "b" }],
    viewStatus,
  )!;
  const live = new AnalyticsLive();
  for (const at of [now - 5 * minute - 10_000, now - 10_000]) {
    live.record([poolSnapshot("a", 1, at), poolSnapshot("b", 2, at)], at, true);
    for (const pool of ["a", "b"]) {
      db.run("INSERT INTO cost_snapshots VALUES (?, ?, ?, ?)", [
        `app-${pool}`,
        pool,
        at,
        pool === "a" ? 90 : 7,
      ]);
      job(pool + at, [at - 1000, at - 500, at], "passed", { pool });
    }
  }
  const counted = countBatches(store);
  const readAs = (access: typeof grant, query: string) =>
    readAnalytics(counted, access, new URLSearchParams(query), now, live);
  const reportsFor = async (query: string, access = grant) =>
    (await body<AnalyticsDashboardResponse>(readAs(access, query))).reports;
  const query = "metrics=providerCost,passed,cpuCores&compare=1&range=5m";
  const reports = await reportsFor(query + "&group=pool");
  expect(counted.batches).toBe(1);
  for (const metric of ["passed", "cpuCores", "providerCost"] as const) {
    const report = reports[metric]!;
    const visible = metric === "providerCost" ? ["b"] : ["a", "b"];
    expect(report.source).toBe(metric === "cpuCores" ? "live" : "stored");
    expect(report.current.map((s) => s.id)).toEqual(visible);
    expect(report.previous!.series.map((s) => s.id)).toEqual(visible);
  }
  const fleet = await reportsFor(query);
  for (const [metric, expected] of [
    ["providerCost", 7],
    ["passed", 2],
    ["cpuCores", 3],
  ] as const) {
    const report = fleet[metric]!;
    expect(values(report).at(-1)).toBe(expected);
    expect(report.previous!.series[0]!.points.at(-1)!.value).toBe(expected);
  }
  const statusOnly = await reportsFor(query + "&pool=a");
  expect(statusOnly.providerCost).toBeUndefined();
  expect(values(statusOnly.passed).at(-1)).toBe(1);
  expect((await readAs(grant, "metric=providerCost&pool=a")).status).toBe(404);
  const observer = combineGrants(null, [observe], viewStatus)!;
  const noUsage = await reportsFor(query, observer);
  expect(noUsage.providerCost).toBeUndefined();
  expect(values(noUsage.passed).at(-1)).toBe(2);
  expect((await readAs(grant, "metric=passed&pool=a")).status).toBe(200);
  const filtered = await reportsFor(query + "&pool=b");
  expect(values(filtered.cpuCores).at(-1)).toBe(2);
  expect(values(filtered.providerCost).at(-1)).toBe(7);
});

test("sparse status retries retain the wider pool scope alongside cost metrics", async () => {
  const { store, job } = openStore();
  const grant = combineGrants(
    null,
    [
      { role: "Observer", pool: "a" },
      { role: "read-only", pool: "b" },
    ],
    [{ name: "Observer", capabilities: ["view-status"] }],
  )!;
  job("only", [now - 3000, now - 2000, now - 1000]);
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
  const { reports, seriesLimited } = await body<AnalyticsDashboardResponse>(
    readAnalytics(
      overflow,
      grant,
      new URLSearchParams("metrics=failed,passed,cost&group=pool"),
      now,
    ),
  );
  expect(calls).toBe(2);
  expect(seriesLimited).toEqual(["failed"]);
  expect(reports.passed!.current.map((s) => s.id)).toEqual(["a"]);
});

test("cost tiles price hours before a custom card with Bunny default rates and mark unmeasured hours as partial", async () => {
  const { db, report, summary, pod, rolledUp, rateCard, usage } = openStore();
  const first = now - 2 * hour;
  const priced = first + hour;
  pod("p", "a", first, now - minute);
  rolledUp(["app-a"]);
  rateCard(priced);
  for (const at of [first, priced]) usage("hourly", "p", at, [1, 1, 1]);
  // First hour falls back to Bunny default ($0.02/core-h + $0.000313/block-h + 60 B egress), second hour uses the custom $1/core-hour card.
  const chart = await report(`metric=cost&from=${first}&to=${now}`);
  expect(chart.rateCardMissing).toBe(false);
  const defaultHourUsd = (20_000 + 313 + (60 / 1e9) * 10_000) / 1e6;
  expect(points(chart)[0]!.value).toBeCloseTo(defaultHourUsd, 9);
  expect(points(chart)[1]!.value).toBe(1);
  const tiles = await summary("");
  expect(tiles).toMatchObject({
    todayCostIncomplete: false,
    monthCostIncomplete: false,
  });
  expect(tiles.todayCost).toBeCloseTo(1 + defaultHourUsd, 9);
  expect(tiles.monthCost).toBeCloseTo(1 + defaultHourUsd, 9);
  expect(await summary("&pool=b", { all: true })).toMatchObject({
    todayCost: null,
    monthCost: null,
  });

  // Removing the first hour's buckets leaves that hour unmeasured so tiles retain the measured hour and flag partial.
  db.run("DELETE FROM metric_buckets WHERE bucket_start = ?", [first]);
  const partialChart = await report(`metric=cost&from=${first}&to=${now}`);
  expect(values(partialChart)).toEqual([null, 1]);
  expect(await summary("")).toMatchObject({
    todayCost: 1,
    monthCost: 1,
    todayCostIncomplete: true,
    monthCostIncomplete: true,
  });
});

test("cost tiles mark closed expected usage beyond the rollup watermark as partial", async () => {
  const { db, summary, pod, rolledUp, rateCard, usage } = openStore();
  const first = now - 2 * hour;
  const through = now - hour;
  pod("p", "a", first, now - minute);
  pod("other", "b", through, now - minute);
  rolledUp(["app-a"], through);
  rateCard(first);
  usage("hourly", "p", first, [1, 1, 1], null, through);
  expect(await summary("")).toMatchObject({
    todayCost: 1,
    monthCost: 1,
    todayCostIncomplete: true,
    monthCostIncomplete: true,
  });

  db.run("UPDATE pods SET last_seen_at = ? WHERE pod_id = 'p'", [
    through - minute,
  ]);
  pod("new", "a", now, now);
  expect(await summary("")).toMatchObject({
    todayCost: 1,
    monthCost: 1,
    todayCostIncomplete: false,
    monthCostIncomplete: false,
  });
  expect(await summary("&pool=b", { all: true })).toMatchObject({
    todayCost: null,
    monthCost: null,
    todayCostIncomplete: true,
    monthCostIncomplete: true,
  });
  expect(await summary("", { all: true })).toMatchObject({
    todayCost: 1,
    monthCost: 1,
    todayCostIncomplete: true,
    monthCostIncomplete: true,
  });
});

test("short job presets keep zero only inside known, closed coverage", async () => {
  const { db, report, job, sample, jobRead } = openStore();
  for (let slot = now - 30 * minute; slot < now; slot += 5 * minute) {
    sample(slot, [{ runnerId: "a" }]);
    jobRead(slot);
  }
  const jobValues = async (range: string) =>
    values(await report(`metric=jobs&range=${range}`));
  expect(await jobValues("5m")).toEqual(Array(5).fill(0));
  expect(await jobValues("30m")).toEqual(Array(30).fill(0));
  const clipped = await report(
    `metric=jobs&from=${now - 4.5 * minute}&to=${now - 0.5 * minute}`,
  );
  expect(points(clipped)).toEqual([
    { at: now - 4.5 * minute, to: now - 0.5 * minute, value: 0, samples: 1 },
  ]);
  db.run("DELETE FROM analytics_job_reads WHERE slot = ?", [now - 5 * minute]);
  job("known", [null, now - 2 * minute, now - minute]);
  expect(await jobValues("5m")).toEqual([null, null, null, null, 1]);
  expect(await jobValues("30m")).toEqual([
    ...Array(25).fill(0),
    ...Array(4).fill(null),
    1,
  ]);
  expect((await report("metric=failed&range=5m")).current).toEqual([]);
});

test("surfaces runner-reported job_resources telemetry with grant scoping and coalesced SQL", async () => {
  const { db, dashboard, pod } = openStore();
  const from = now - hour;
  const to = now;
  pod("pod-a", "a", from, to);
  pod("pod-b", "b", from, to, "US");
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

  const { reports } = await dashboard(
    `metrics=oomKills,cpuThrottled,checkoutSeconds,artifactSeconds,jobPeakMemory,jobDiskGrowth&from=${from}&to=${to}&region=DE&group=pool`,
  );
  for (const [metric, expected] of [
    ["oomKills", 3],
    ["cpuThrottled", 6],
    ["checkoutSeconds", 15],
    ["artifactSeconds", 10],
    ["jobPeakMemory", 4],
    ["jobDiskGrowth", 3],
  ] as const)
    expect([metric, measured(reports[metric])?.value]).toEqual([
      metric,
      expected,
    ]);
  // Pool b data must not leak into pool-a scoped query.
  expect(reports.oomKills!.current.map(({ id }) => id)).toEqual(["a"]);
});

test("summary returns exact p50/p95 percentiles, job breakdown, idle share, telemetry, and previous period comparison", async () => {
  const { db, summary, pod, job, sample } = openStore();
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
    job(id, [run, start, fin], outcome);
  });
  // Prior period: 2 jobs with durations [100, 200] s -> p50 = 150, p95 = 195; 100% passed
  job("p1", [prior + 50_000, prior + 60_000, prior + 160_000]);
  job("p2", [prior + 20_000, prior + 40_000, prior + 240_000]);
  // Pool b job must be excluded from pool-a summary
  job("b1", [from, from + 1000, from + 999_000], "failed", { pool: "b" });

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
  ] as const)
    sample(from + offset * minute, [{ runnerId: "a", activity }]);
  // Prior period: 1 busy sample => idleShare = 0
  sample(prior, [{ runnerId: "a", activity: "busy" }]);

  // Runner-reported OOM & CPU throttle
  pod("pod-a", "a", prior, now);
  db.run(
    "INSERT INTO job_resources VALUES ('11111111-1111-1111-1111-111111111111', 'a', 'a', 'pod-a', 1, 2, 100, 1, 0, 2, 7.5, 1, 1, ?)",
    [from + minute],
  );
  db.run(
    "INSERT INTO job_resources VALUES ('22222222-2222-2222-2222-222222222222', 'a', 'a', 'pod-a', 1, 2, 100, 1, 0, 5, 15.0, 1, 1, ?)",
    [prior + minute],
  );

  const data = await summary(`&compare=1&from=${from}&to=${now}`);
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

test("idleCost pairs five-minute usage with five-minute activity samples so busy bursts do not bleed into idle spend", async () => {
  const { dashboard, pod, sample, rolledUp, rateCard, usage } = openStore();
  const first = now - hour;
  pod("p", "a", first, now - minute);
  rolledUp(["app-a"]);
  // $1 / CPU core-hour, $0 RAM, $0 egress
  rateCard(first);
  // 12 five-minute buckets: slot 0 is busy at 12 cores ($1.00 for 5 min); slots 1..11 are idle at 0.12 cores ($0.01 each = $0.11)
  for (let i = 0; i < 12; i++) {
    const slot = first + i * 5 * minute;
    const busy = i === 0;
    sample(slot, [{ runnerId: "a", activity: busy ? "busy" : "idle" }]);
    usage("five-minute", "p", slot, [busy ? 12 : 0.12, 0, 0], 0);
  }
  // Also seed the rolled-up hourly bucket so we prove five-minute pairing is chosen over coarse hourly averaging.
  usage("hourly", "p", first, [(12 + 11 * 0.12) / 12, 0, 0], 0);
  const { reports } = await dashboard(
    `metrics=cost,cumulativeCost,idleCost,busyCost&from=${first}&to=${now}`,
  );
  expect(points(reports.cost)[0]!.value).toBeCloseTo(1.11, 5);
  expect(points(reports.cumulativeCost)[0]!.value).toBeCloseTo(1.11, 5);
  expect(points(reports.busyCost)[0]!.value).toBeCloseTo(1.0, 5);
  expect(points(reports.idleCost)[0]!.value).toBeCloseTo(0.11, 5);
});

test("coalesces utilization, resource, and cost queries into one store batch and skips region scan when unneeded", async () => {
  const { store } = openStore();
  const counted = countBatches(store);
  const { reports } = await body<AnalyticsDashboardResponse>(
    readAnalytics(
      counted,
      installation,
      new URLSearchParams(
        `metrics=running,starting,draining,busy,idle,paused,cpuCores,cpuPeak,ramBytes,ramPeak,cost,cumulativeCost,idleCost,busyCost&group=pool&from=${now - hour}&to=${now}`,
      ),
      now,
    ),
  );
  // Single store.runBatch() round-trip for choices + events + all 14 metrics (built-in default rates always active)!
  expect(counted.batches).toBe(1);
  // 1 pool choice + 1 events + 1 utilization (6 metrics!) + 1 cpu (2) + 1 ram (2) + 1 cost-base (2) + 1 cost-idle (2) = 7 statements total instead of 20+
  expect(counted.statements.length).toBe(7);
  expect(reports.cost?.rateCardMissing).toBe(false);
  // Region choice scan over analytics_samples must be skipped for group=pool
  expect(
    counted.statements.some(({ sql }) =>
      sql.includes("SELECT DISTINCT p.region"),
    ),
  ).toBe(false);
});

test("AnalyticsLive streams outboundBytes egress, leaves oomKills to stored job_resources, and strictly bounds buffer size", () => {
  const live = new AnalyticsLive();
  // Record 90 buckets (> 72 maxPoints) to verify eviction loop keeps map strictly bounded
  for (let i = 0; i < 90; i++) {
    const t = now - (89 - i) * 10_000;
    // 50 MB/s * 10s = 0.5 GB per 10s bucket
    const egress = { egressBytesPerSecond: 50_000_000 };
    live.record([poolSnapshot("a", 0.5, t, egress)], t, true);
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
  const { db, report, summary, pod } = openStore();
  const from = now - hour;
  const to = now;
  pod("pod-a", "a", from, to);
  pod("pod-b", "b", from, to, "SECRET");
  // Runner 'a' falsely reports pod-b (owned by runner 'b' in pool 'b', region 'SECRET')
  db.run(
    `INSERT INTO job_resources VALUES ('44444444-4444-4444-4444-444444444444', 'a', 'a', 'pod-b', 100, 160, 1024, 1.0, 0, 3, 5.0, 1.0, 1.0, ?)`,
    [from + 2 * minute],
  );

  // Must fall back to runner 'a's own pod region ('DE'), NEVER 'SECRET'
  const byRegion = await report(
    `metric=oomKills&group=region&from=${from}&to=${to}`,
  );
  expect(byRegion.current.map(({ id }) => id)).toEqual(["DE"]);
  expect(measured(byRegion)?.value).toBe(3);

  const secretFiltered = await report(
    `metric=oomKills&region=SECRET&from=${from}&to=${to}`,
  );
  expect(secretFiltered.current).toEqual([]);

  const secretSummary = await summary(`&region=SECRET&from=${from}&to=${to}`);
  expect(secretSummary.oomKills).toBeNull();
  expect(secretSummary.throttledSeconds).toBeNull();
});

test("fineStart is scoped to queried pods, skipped for multi-hour buckets, and never drops hourly cost coverage", async () => {
  const { dashboard, pod, sample, rolledUp, rateCard, usage } = openStore();
  const first = now - 2 * hour;
  rolledUp(["app-a", "app-b"]);
  rateCard(first);
  // Pool 'a' only has hourly buckets; pool 'b' has five-minute buckets in the same window.
  pod("pod-a", "a", first, now - minute);
  pod("pod-b", "b", first, now - minute);
  for (const at of [first, first + hour]) {
    sample(at, [{ runnerId: "a", activity: "idle" }]);
    usage("hourly", "pod-a", at, [2, 2, 2], 0);
  }
  usage("five-minute", "pod-b", first, [5, 5, 5], 0);
  // Pool 'a' query must ignore pool 'b's five-minute rows and retain pool 'a's hourly idleCost & cost!
  const { reports } = await dashboard(
    `metrics=cost,idleCost&from=${first}&to=${now}`,
  );
  expect(values(reports.cost)).toEqual([2, 2]);
  expect(values(reports.idleCost)).toEqual([2, 2]);

  // On a 30d window (bucketMilliseconds = 2h > 1h), idleCost uses hourly tier + idleByHour instead of 5m blow-up.
  // Even if pod-a has 1 stray five-minute row, 30d hourly idleCost must still use hourly buckets!
  usage("five-minute", "pod-a", first, [2, 2, 2], 0);
  const wide = (await dashboard("metrics=cost,idleCost&range=30d")).reports;
  expect(measured(wide.cost)?.value).toBeCloseTo(4, 5);
  expect(measured(wide.idleCost)?.value).toBeCloseTo(4, 5);
});

test("sparse metrics are not falsely series-limited by dense sibling metrics", async () => {
  const { db, dashboard, pod, job, rolledUp, rateCard, usage } = openStore();
  const from = now - hour;
  const to = now;
  rolledUp([]);
  rateCard(from);
  // Seed 26 runners in pool 'a' (> analyticsSeriesLimit = 24) with cost & checkoutSeconds,
  // but only 1 runner with jobs (perJob) and oom_kills!
  for (let i = 1; i <= 26; i++) {
    const rid = `r-${i}`;
    const pid = `pod-${i}`;
    db.run(
      `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at, release_version)
        VALUES (?, 'a', ?, ?, ?, 'sha256:fixture', 'ready', ?, 1, '1.0.0')`,
      [rid, i + 10, `ci-${i}`, `app-${rid}`, `key-${i}`],
    );
    pod(pid, rid, from, to - minute);
    usage("hourly", pid, from, [1, 1, 1], 0);
    const jobUuid = `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`;
    db.run(
      "INSERT INTO job_resources VALUES (?, ?, 'a', ?, 1, 2, NULL, NULL, NULL, ?, NULL, 12.0, NULL, ?)",
      [jobUuid, rid, pid, i === 1 ? 2 : null, from + minute],
    );
  }
  job("only-job", [from, from + 1000, from + 61_000], "passed", {
    runner: "r-1",
  });

  const res = await dashboard(
    `metrics=cost,perJob,checkoutSeconds,oomKills&group=runner&from=${from}&to=${to}`,
  );
  expect(res.seriesLimited).toContain("cost");
  expect(res.seriesLimited).toContain("checkoutSeconds");
  expect(res.seriesLimited).not.toContain("perJob");
  expect(res.seriesLimited).not.toContain("oomKills");
  expect(res.reports.perJob!.current).toHaveLength(1);
  expect(points(res.reports.perJob)[0]!.value).toBeCloseTo(1, 5);
  expect(res.reports.oomKills!.current).toHaveLength(1);
  expect(measured(res.reports.oomKills)?.value).toBe(2);
});

test("analytics default egress pricing uses Bunny regional tiers and errs conservative for unknown regions", async () => {
  const { report, pod, rolledUp, rateCard, usage } = openStore();
  const from = now - hour;
  const to = now;
  const perMinute1Gb = 1e9 / 60;
  rolledUp([]);
  pod("pod-sg", "a", from, to - minute, "SG");
  pod("pod-xx", "b", from, to - minute, "XX");
  for (const id of ["pod-sg", "pod-xx"])
    usage("hourly", id, from, [0, 0, perMinute1Gb], 0);
  const byRegion = async () =>
    Object.fromEntries(
      (
        await report(`metric=cost&group=region&from=${from}&to=${to}`, {
          all: true,
        })
      ).current.map((s) => [s.id, s.points[0]!.value]),
    );

  // No custom rate card: SG prices at $0.03/GB and unknown XX prices conservatively at $0.06/GB.
  const defaults = await byRegion();
  expect(defaults.SG).toBeCloseTo(0.03, 6);
  expect(defaults.XX).toBeCloseTo(0.06, 6);

  // Custom rate card overrides every region with its single egress rate ($0.025/GB).
  rateCard(from, 0, 25_000);
  const custom = await byRegion();
  expect(custom.SG).toBeCloseTo(0.025, 6);
  expect(custom.XX).toBeCloseTo(0.025, 6);
});

test("analytics groups and filters by recorded runner size_label and preserves historical size after pool resize", async () => {
  const { db, read, report, job, sample } = openStore();
  const from = now - hour;
  const to = now;
  const slot1 = from;
  const slot2 = from + 5 * minute;
  const slim = "Slim · 1 vCPU / 5 GiB";
  const standard = "Standard · 2 vCPU / 8 GiB";

  // Seed two runners in pool 'a' that started with different recorded sizes.
  db.run("UPDATE runners SET size_label = ? WHERE runner_id = 'a'", [slim]);
  db.run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at, release_version, size_label)
      VALUES ('a-std', 'a', 2, 'ci-02', 'app-a2', 'sha256:fixture', 'ready', 'k-a2', 1, '1.0.0', 'Standard · 2 vCPU / 8 GiB')`);

  // Historical samples record each runner's size_label in runners_json.
  sample(slot1, [
    { runnerId: "a", activity: "busy", state: "ready", sizeLabel: slim },
    {
      runnerId: "a-std",
      activity: "idle",
      state: "ready",
      sizeLabel: standard,
    },
  ]);
  // Simulate a pool resize later: even if the pool's resource_limits_json changes, recorded size_label on samples & jobs persists.
  db.run("UPDATE pools SET runner_resources_json = ? WHERE pool_id = 'a'", [
    JSON.stringify({
      limits: { cpuMillis: 4_000, memoryMiB: 16_384 },
      overrides: [],
    }),
  ]);
  job("j-slim", [slot1, slot1 + 1_000, slot1 + 61_000], "passed", {
    size: slim,
  });
  job("j-std", [slot2, slot2 + 1_000, slot2 + 61_000], "failed", {
    runner: "a-std",
    size: standard,
  });

  // Choices expose recorded sizes.
  const choices = await body<{ size: Array<{ id: string; label: string }> }>(
    read(`options=1&from=${from}&to=${to}`),
  );
  expect(choices.size.map(({ id }) => id)).toContain(slim);
  expect(choices.size.map(({ id }) => id)).toContain(standard);

  // group=size splits runners across their recorded sizes.
  const bySize = await report(
    `metric=runners&group=size&from=${from}&to=${to}`,
  );
  expect(bySize.current.map(({ id }) => id).sort()).toEqual([slim, standard]);

  // Filtering by size restricts job counts strictly to that size.
  const total = async (metric: string, size: string) =>
    (
      await report(
        `metric=${metric}&size=${encodeURIComponent(size)}&from=${from}&to=${to}`,
      )
    ).current
      .flatMap((s) => s.points)
      .reduce((acc, p) => acc + (p.value ?? 0), 0);
  expect(await total("jobs", slim)).toBe(1);
  expect(await total("failed", standard)).toBe(1);
});

test("pool overview reuses scoped summary waits, preserves missing data and sweeps recorded queue spans", async () => {
  const { db, store, read, summary, job, sample } = openStore();
  const query = "poolOverview=1&range=1h&pool=a";
  const overview = (query: string) => body<PoolAnalyticsOverview>(read(query));
  expect((await read("poolOverview=1&range=1h")).status).toBe(400);
  expect((await read("poolOverview=1&range=1h&pool=b")).status).toBe(404);
  expect((await read(query + "&runner=b")).status).toBe(400);
  const empty = await overview(query);
  expect(empty.queueWaitP50Seconds).toBeNull();
  expect(
    empty.current.every((series) =>
      series.points.every((point) => point.value === null),
    ),
  ).toBe(true);

  const from = now - hour;
  for (const [id, start, end, pool] of [
    ["before", -6, -1, "a"],
    ["overlap", -4, 11, "a"],
    ["first", 1, 3, "a"],
    ["next", 3, 4, "a"],
    ["zero", 16, 16, "a"],
    ["hidden", 0, 30, "b"],
    ["future", 42, 61, "a"],
  ] as const) {
    const ended = from + end * minute;
    job(id, [from + start * minute, ended, ended + 1000], "passed", { pool });
  }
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
  job("unknown", [null, from + 25 * minute, from + 26 * minute]);
  for (const [i, state, activity] of [
    [0, "ready", "paused"],
    [1, "draining", "busy"],
    [2, "starting", null],
    [3, "ready", null],
    // Connected and idle while the stored lifecycle state is still starting.
    [4, "starting", "idle"],
  ] as const)
    sample(from + i * 5 * minute, [{ runnerId: "a", state, activity }]);
  const counted = countBatches(store);
  const data = await body<PoolAnalyticsOverview>(
    readAnalytics(counted, installation, new URLSearchParams(query), now),
  );
  expect(counted.batches).toBe(1);
  const values = (id: string) =>
    data.current.find((series) => series.id === id)!.points.map((p) => p.value);
  expect(values("waiting")).toEqual([2, 1, 1, 0, ...Array(8).fill(null)]);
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
    const result = await overview(`poolOverview=1&range=${range}&pool=a`);
    const waits = await summary(`&range=${range}&pool=a`);
    expect(result.queueWaitP50Seconds).toBe(waits.queueWaitP50Seconds ?? null);
    expect(result.queueWaitP95Seconds).toBe(waits.queueWaitP95Seconds ?? null);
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
  job("crosses-end", [now - minute, now + 5000, now + 8000]);
  const clipped = await body<PoolAnalyticsOverview>(
    readAnalytics(store, poolA, new URLSearchParams(query), now + 10_000),
  );
  expect(clipped.to).toBe(now);
  expect(
    clipped.current.find((s) => s.id === "waiting")!.points.at(-1)?.value,
  ).toBe(1);
});

test("pool health scopes both windows, preserves missing waits and matches Analytics over all Fleet periods", async () => {
  const { store, read, summary, job } = openStore();
  const health = (query: string, options?: { all: boolean }) =>
    body<PoolHealthResponse>(read(`poolHealth=1${query}`, options));
  expect(await health("&range=1h")).toMatchObject({ pools: [] });
  for (const [id, pool, ago, duration, wait, outcome] of [
    ["prior", "a", hour * 2, 5, null, "passed"],
    ["prior-cancel", "a", hour + 2 * minute, 5, null, "canceled"],
    // Insert the latest bucket first. The API returns chronological buckets.
    ["a3", "a", minute, 20, null, "canceled"],
    ["a1", "a", hour, 10, 0, "passed"],
    ["a2", "a", 59 * minute, 40, 4, "soft-failed"],
    ["future", "a", 0, 200, 100, "failed"],
    ["b1", "b", 2 * minute, 42, null, "canceled"],
    ["b2", "b", hour + 1, 40, 12, "timed-out"],
  ] as const) {
    const start = now - ago - duration * 1000;
    job(
      id,
      [wait === null ? null : start - wait * 1000, start, now - ago],
      outcome,
      { pool },
    );
  }
  for (const range of ["1h", "24h", "7d", "30d"]) {
    const report = await health(`&range=${range}`);
    expect(report.pools.map((pool) => pool.poolId)).toEqual(["a"]);
    const pool = report.pools[0]!;
    const expected = await summary(`&compare=1&pool=a&range=${range}`);
    expect(pool).toMatchObject({
      totalJobs: expected.totalJobs,
      successRate: expected.successRate,
      previousSuccessRate: expected.previous?.successRate,
      durationP50Seconds: expected.durationP50Seconds,
      durationP95Seconds: expected.durationP95Seconds,
      queueWaitP50Seconds: expected.queueWaitP50Seconds,
      queueWaitP95Seconds: expected.queueWaitP95Seconds,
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
  const all = await health("&range=1h", { all: true });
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
  const counted = countBatches(store);
  const scoped = await body<PoolHealthResponse>(
    readAnalytics(
      counted,
      installation,
      new URLSearchParams("poolHealth=1&pool=a&range=1h"),
      now,
    ),
  );
  expect(counted.batches).toBe(1);
  expect(scoped.pools.map((p) => p.poolId)).toEqual(["a"]);
});

import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  PoolHealth,
  PoolHealthResponse,
} from "../../packages/metrics/analytics.ts";
import { createFleetRoutes } from "../manager/fleet/routes.ts";
import { parseDashboardRoute } from "./dashboard-navigation.ts";
import { PoolDirectory } from "./dashboard-pages.tsx";
import type { FleetResponse } from "./fleet-model.ts";
import { PoolsPanel } from "./fleet-view.tsx";
import { sortByHealth, type HealthSort } from "./pool-health.tsx";
import { queries } from "./queries.ts";

const a: PoolHealth = {
  poolId: "a&b",
  totalJobs: 5,
  successRate: 75,
  previousSuccessRate: 100,
  durationP50Seconds: 90,
  durationP95Seconds: 110,
  queueWaitP50Seconds: 0,
  queueWaitP95Seconds: 4,
  buckets: [
    { index: 2, passed: 3, failed: 1, canceled: 0, waitSeconds: 0 },
    { index: 27, passed: 0, failed: 0, canceled: 1, waitSeconds: 4 },
  ],
};

afterEach(() => queries.removeQueries({ queryKey: ["pool-health"] }));

test("stable pool health sorts preserve initial order on ties and put unknowns last", () => {
  const pools = ["empty", "second", "first", "slow", "partial"].map((id) => ({
    id,
  }));
  const readings = new Map([
    ["first", a],
    ["second", a],
    [
      "slow",
      {
        ...a,
        successRate: 20,
        durationP50Seconds: 200,
        queueWaitP50Seconds: 3,
        totalJobs: 2,
      },
    ],
    [
      "partial",
      {
        ...a,
        successRate: null,
        durationP50Seconds: 110,
        queueWaitP50Seconds: null,
        totalJobs: 12,
      },
    ],
  ]);
  const order = (field: HealthSort) =>
    sortByHealth(pools, field, readings).map((p) => p.id);
  expect(order("successRate")).toEqual([
    "slow",
    "second",
    "first",
    "empty",
    "partial",
  ]);
  expect(order("durationP50Seconds")).toEqual([
    "slow",
    "partial",
    "second",
    "first",
    "empty",
  ]);
  expect(order("queueWaitP50Seconds")).toEqual([
    "slow",
    "second",
    "first",
    "empty",
    "partial",
  ]);
  expect(order("totalJobs")).toEqual([
    "partial",
    "second",
    "first",
    "slow",
    "empty",
  ]);
  expect(order("default")).toEqual([
    "empty",
    "second",
    "first",
    "slow",
    "partial",
  ]);
  expect(sortByHealth(pools, "totalJobs")).toBe(pools);
});

test("the live directory renders before history, then list and detail link both charts to the same scoped Analytics period", async () => {
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () =>
      ["a&b", "empty", "partial"].map((id) => ({
        id,
        name: `Linux ${id}`,
        revision: 1,
        queue: "ci",
        region: "DE",
        inFlight: 0,
        lastObservedAt: null,
        queueAgents: [],
        current: { runners: [] },
      })),
  });
  const { pools } = (await (
    await route(new Request("https://example.invalid/v1/fleet"))
  ).json()) as FleetResponse;
  const list = (period: "7d" | "24h") =>
    renderToStaticMarkup(
      <PoolDirectory
        pools={pools}
        title="Runner pools"
        period={period}
        onPeriodChange={() => {}}
      />,
    );
  const loading = list("7d");
  expect(loading).toContain("Linux a&amp;b");
  expect(loading).toContain("Loading job history");
  const path = "/v1/analytics?poolHealth=1&range=7d";
  const key = ["pool-health", path];
  expect(
    queries.getQueryCache().findAll({ queryKey: ["pool-health"] }),
  ).toHaveLength(1);
  const data: PoolHealthResponse = {
    from: 0,
    to: 7 * 86400000,
    bucketCount: 28,
    pools: [
      a,
      {
        ...a,
        poolId: "partial",
        totalJobs: 1,
        successRate: null,
        previousSuccessRate: null,
        queueWaitP50Seconds: null,
        queueWaitP95Seconds: null,
        buckets: [
          { index: 0, passed: 0, failed: 0, canceled: 1, waitSeconds: null },
        ],
      },
    ],
  };
  queries.setQueryData(key, data);
  const directory = list("7d");
  expect(directory).toContain("No finished jobs recorded in the last 7d");
  expect(directory).toContain("No recorded waits");
  expect(directory).toContain("All canceled");
  expect(directory).toContain("Lowest success rate");
  expect(list("24h")).not.toContain("75%");
  queries.setQueryData(["pool-health", path + "&pool=a%26b"], {
    ...data,
    pools: [a],
  });
  const detail = renderToStaticMarkup(
    <PoolsPanel
      pool={pools.find((p) => p.id === a.poolId)!}
      period="7d"
      status=""
      actions={{
        deleting: new Set(),
        power: {
          changes: new Map(),
          gates: undefined,
          allowed: () => false,
          change: () => {},
        },
      }}
    />,
  );
  for (const html of [directory, detail]) {
    expect(html).toContain("Job health through");
    expect(html).toContain("Success excludes canceled jobs");
    expect(html).toContain("75%");
    expect(html).toContain("-25 pts vs prior 7d");
    expect(html).toContain("1 min 30 s");
    expect(html).toContain("95th percentile duration · 1 min 50 s");
    expect(html).toContain("0 s / 4 s");
    expect(html).toContain("3 passed, 1 failed, 1 canceled");
    expect(html).toContain('fill="var(--error)"');
    // Pool detail also links the two wait percentile tiles to the same Jobs view.
    const links = [
      ...html.matchAll(
        /<a [^>]*href="(#\/analytics\/jobs\?pool=a%26b[^"]+)"[^>]*>([\s\S]*?)<\/a>/g,
      ),
    ];
    expect(links).toHaveLength(html === detail ? 4 : 2);
    expect(
      links.filter(([, , contents]) => contents!.includes("<svg")),
    ).toHaveLength(2);
    for (const [, href] of links)
      expect(parseDashboardRoute(href!.replaceAll("&amp;", "&"))).toEqual({
        section: "history",
        tab: "jobs",
        poolId: a.poolId,
        period: "7d",
      });
  }
});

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

test("the directory skips history and pool detail links both charts to scoped Analytics", async () => {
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
  const list = renderToStaticMarkup(
    <PoolDirectory pools={pools} period="7d" />,
  );
  expect(list).toContain('href="#/pools/a%26b?period=7d"');
  expect(list).not.toContain("Loading job history");
  expect(list).not.toContain("Sort pools");
  const path = "/v1/analytics?poolHealth=1&range=7d";
  expect(queries.getQueryState(["pool-health", path])).toBeUndefined();
  const data: PoolHealthResponse = {
    from: 0,
    to: 7 * 86400000,
    bucketCount: 28,
    pools: [a],
  };
  queries.setQueryData(["pool-health", path + "&pool=a%26b"], data);
  const html = renderToStaticMarkup(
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
  expect(links).toHaveLength(4);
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
});

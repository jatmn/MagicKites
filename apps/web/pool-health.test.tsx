import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createFleetRoutes } from "../manager/fleet/routes.ts";
import { parseDashboardRoute } from "./dashboard-navigation.ts";
import { PoolDirectory } from "./dashboard-pages.tsx";
import type { FleetResponse } from "./fleet-model.ts";
import { PoolsPanel } from "./fleet-view.tsx";
import { queries } from "./queries.ts";

afterEach(() => queries.removeQueries({ queryKey: ["pool-overview"] }));

test("the directory and Overview avoid legacy health reads and link to scoped Analytics", async () => {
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
  const pool = pools.find((entry) => entry.id === "a&b");
  if (!pool) throw new Error("Missing pool");
  const html = renderToStaticMarkup(
    <PoolsPanel
      pool={pool}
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
  expect(html).not.toContain("Job health through");
  expect(
    queries.getQueryState(["pool-health", path + "&pool=a%26b"]),
  ).toBeUndefined();
  const links = [...html.matchAll(/href="(#\/analytics\/[^"]+)"/g)].map(
    ([, href]) => parseDashboardRoute((href ?? "").replaceAll("&amp;", "&")),
  );
  for (const tab of ["jobs", "runners", "resources"] as const) {
    expect(links).toContainEqual({
      section: "history",
      tab,
      poolId: pool.id,
      period: "7d",
    });
  }
});

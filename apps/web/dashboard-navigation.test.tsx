import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  dashboardHref,
  dashboardNavGroups,
  parseDashboardRoute,
  poolPageLinks,
  resolveDashboardRedirect,
  type DashboardRoute,
} from "./dashboard-navigation.ts";
import { DashboardNav } from "./dashboard-pages.tsx";
import { poolPageAccess } from "./settings.ts";

describe("dashboard navigation routes and redirects (#268)", () => {
  test("parses and round-trips every route in the #268 information architecture", () => {
    const cases: Array<[string, DashboardRoute]> = [
      ["#/fleet", { section: "fleet" }],
      ["#/fleet?period=7d", { section: "fleet", period: "7d" }],
      ["#/runners", { section: "runners" }],
      ["#/runners/ci-01", { section: "runners", runnerId: "ci-01" }],
      [
        "#/runners/ci-01/history",
        { section: "runners", runnerId: "ci-01", view: "history" },
      ],
      ["#/pools", { section: "pools" }],
      ["#/pools/new", { section: "setup" }],
      ["#/pools/%6Eew", { section: "pools", poolId: "new" }],
      [
        "#/pools/%6Eew/runner-setup",
        { section: "pools", poolId: "new", subpage: "runner-setup" },
      ],
      ["#/pools/pool-a", { section: "pools", poolId: "pool-a" }],
      [
        "#/pools/pool-a/runners",
        { section: "pools", poolId: "pool-a", subpage: "runners" },
      ],
      [
        "#/pools/pool-a/jobs",
        { section: "pools", poolId: "pool-a", subpage: "jobs" },
      ],
      [
        "#/pools/pool-a/settings",
        { section: "pools", poolId: "pool-a", subpage: "settings" },
      ],
      [
        "#/pools/pool-a/settings/scaling",
        {
          section: "pools",
          poolId: "pool-a",
          subpage: "settings",
          settingsSection: "scaling",
        },
      ],
      [
        "#/pools/pool-a/settings/schedule",
        {
          section: "pools",
          poolId: "pool-a",
          subpage: "settings",
          settingsSection: "schedule",
        },
      ],
      [
        "#/pools/pool-a/settings/capacity",
        {
          section: "pools",
          poolId: "pool-a",
          subpage: "settings",
          settingsSection: "capacity",
        },
      ],
      [
        "#/pools/pool-a/settings/routing",
        {
          section: "pools",
          poolId: "pool-a",
          subpage: "settings",
          settingsSection: "routing",
        },
      ],
      [
        "#/pools/pool-a/runner-setup",
        { section: "pools", poolId: "pool-a", subpage: "runner-setup" },
      ],
      ["#/jobs", { section: "jobs" }],
      ["#/jobs/failed", { section: "jobs", view: "failed" }],
      ["#/jobs/history", { section: "jobs", historyQuery: "" }],
      ["#/jobs/approvals", { section: "jobs", view: "approvals" }],
      [
        "#/jobs/build?source=github&build=42",
        { section: "jobs", build: { source: "github", id: "42" } },
      ],
      ["#/activity", { section: "activity" }],
      ["#/activity/log", { section: "activity", view: "log" }],
      [
        "#/activity/log?event=evt-1&at=1700000000000",
        {
          section: "activity",
          view: "log",
          event: { id: "evt-1", at: 1_700_000_000_000 },
        },
      ],
      ["#/releases", { section: "releases" }],
      ["#/analytics", { section: "history" }],
      ["#/analytics/overview", { section: "history", tab: "overview" }],
      ["#/analytics/jobs", { section: "history", tab: "jobs" }],
      ["#/usage", { section: "usage" }],
      ["#/usage/overview", { section: "usage", tab: "overview" }],
      ["#/usage/history", { section: "usage", tab: "history" }],
      ["#/usage/by-pool", { section: "usage", tab: "by-pool" }],
      ["#/usage/by-region", { section: "usage", tab: "by-region" }],
      [
        "#/costs/budgets",
        { section: "usage", tab: "budgets", budgetsPage: true },
      ],
      ["#/savings", { section: "savings" }],
      ["#/savings/sizing", { section: "savings", view: "sizing" }],
      ["#/settings", { section: "settings" }],
      ["#/settings/general", { section: "settings", page: "general" }],
      ["#/settings/github", { section: "settings", page: "github" }],
      ["#/settings/buildkite", { section: "settings", page: "buildkite" }],
      ["#/settings/bunny", { section: "settings", page: "bunny" }],
      ["#/settings/domain", { section: "settings", page: "domain" }],
      ["#/settings/api-usage", { section: "settings", page: "api-usage" }],
      ["#/settings/limits", { section: "settings", page: "limits" }],
      [
        "#/settings/limits?pool=pool-a",
        { section: "settings", page: "limits", limitPool: "pool-a" },
      ],
      ["#/settings/maintenance", { section: "settings", page: "maintenance" }],
      ["#/users", { section: "users" }],
      ["#/users/list", { section: "users", page: "list" }],
      ["#/users/requests", { section: "users", page: "requests" }],
      ["#/users/teams", { section: "users", page: "teams" }],
      ["#/users/permissions", { section: "users", page: "permissions" }],
      ["#/users/invites", { section: "users", page: "invites" }],
      ["#/users/audit", { section: "users", page: "audit" }],
    ];

    for (const [href, expected] of cases) {
      expect(parseDashboardRoute(href), `parse ${href}`).toEqual(expected);
      expect(dashboardHref(expected), `format ${href}`).toBe(href);
    }
  });

  test("redirects legacy routes to canonical #268 destinations without touching invites or empty hashes", () => {
    expect(resolveDashboardRedirect("")).toBeNull();
    expect(resolveDashboardRedirect("#invite=abc123")).toBeNull();
    expect(resolveDashboardRedirect("#")).toBe("#/fleet");
    expect(resolveDashboardRedirect("#/")).toBe("#/fleet");
    expect(resolveDashboardRedirect("#/setup")).toBe("#/pools/new");
    expect(resolveDashboardRedirect("#/history")).toBe("#/analytics");
    expect(resolveDashboardRedirect("#/history/resources")).toBe(
      "#/analytics/resources",
    );
    expect(
      resolveDashboardRedirect("#/history/jobs?pool=pool-a&period=7d"),
    ).toBe("#/analytics/jobs?pool=pool-a&period=7d");
    expect(resolveDashboardRedirect("#/alerts")).toBe("#/activity");
    const marker = "?event=op%3Aexample%3A1&at=0&pool=new&q=one%20two";
    for (const path of ["#/activity", "#/alerts"]) {
      expect(resolveDashboardRedirect(path + marker)).toBe(
        "#/activity/log" + marker,
      );
    }
    expect(resolveDashboardRedirect("#/activity/log" + marker)).toBeNull();
    expect(
      resolveDashboardRedirect("#/activity?event=invalid&at=no"),
    ).toBeNull();
    expect(resolveDashboardRedirect("#/costs")).toBe("#/usage");
    expect(resolveDashboardRedirect("#/costs/by-pool")).toBe("#/usage/by-pool");
    expect(resolveDashboardRedirect("#/costs/budgets")).toBeNull();
    expect(resolveDashboardRedirect("#/pools/new")).toBeNull();
    expect(resolveDashboardRedirect("#/analytics/overview")).toBeNull();
  });

  test("rejects malformed or traversal runner/pool IDs safely", () => {
    expect(parseDashboardRoute("#/runners/..")).toEqual({ section: "fleet" });
    expect(parseDashboardRoute("#/runners/%2e%2e")).toEqual({
      section: "fleet",
    });
    expect(parseDashboardRoute("#/pools/%E0%A4%A/runners")).toEqual({
      section: "fleet",
    });
    expect(parseDashboardRoute("#/pools/new/runners")).toEqual({
      section: "fleet",
    });
  });

  test("DashboardNav renders grouped navigation without top-level New pool and marks nested locations", () => {
    expect(dashboardNavGroups.map((group) => group.label)).toEqual([
      "Overview",
      "Pools",
      "Jobs",
      "Activity",
      "Releases",
      "Insights",
      "Admin",
    ]);

    const html = renderToStaticMarkup(
      <DashboardNav route={{ section: "setup" }} canSeeUsage manageUsers />,
    );

    for (const label of [
      "Overview",
      "Fleet",
      "Runners",
      "Pools",
      "Jobs",
      "Activity",
      "Alerts",
      "Releases",
      "Insights",
      "Analytics",
      "Costs",
      "Savings",
      "Admin",
      "Settings",
      "Users",
    ]) {
      expect(html).toContain(label);
    }
    expect(html).not.toContain("New pool");
    expect(html).not.toContain('href="#/setup"');
    expect(html).toContain(
      'href="#/pools" data-section="pools" aria-current="location"',
    );
    expect(html).toContain('href="#/analytics"');

    const limitedHtml = renderToStaticMarkup(
      <DashboardNav
        route={{ section: "runners", runnerId: "ci-01" }}
        canSeeUsage={false}
        manageUsers={false}
      />,
    );
    expect(limitedHtml).not.toContain('href="#/usage"');
    expect(limitedHtml).not.toContain('href="#/savings"');
    expect(limitedHtml).not.toContain('href="#/users"');
    expect(limitedHtml).toContain(
      'href="#/runners" data-section="runners" aria-current="location"',
    );
  });
});

function strip(html: string) {
  return html.replace(/ class="[^"]*"/g, "");
}

test("Pools in the sidebar expands to the pools and pages the user can open", () => {
  const session = {
    pools: ["linux-a", "arm-b"] as const,
    scopes: {
      "view-status": ["linux-a", "arm-b"],
      "view-policy": ["linux-a"],
      "set-runner-resources": ["arm-b"],
    },
    capabilities: {
      pool: ["view-status", "view-policy", "set-runner-resources"],
    },
  };
  expect(
    poolPageAccess({ capabilities: { pool: ["set-pool-region"] } }, "linux-a")
      .configure,
  ).toBe(true);
  const armB = {
    id: "arm-b",
    name: "ARM B",
    ...poolPageAccess(session, "arm-b"),
  };
  const pools = [
    { id: "linux-a", name: "Linux A", ...poolPageAccess(session, "linux-a") },
    armB,
  ];
  expect(pools.map(({ settings, configure }) => [settings, configure])).toEqual(
    [
      [true, false],
      [false, true],
    ],
  );
  expect(poolPageLinks("arm-b", armB).map(({ label }) => label)).toEqual([
    "Overview",
    "Runners",
    "Jobs",
    "Runner setup",
  ]);

  const nav = (href: string) =>
    strip(
      renderToStaticMarkup(
        <DashboardNav
          route={parseDashboardRoute(href)}
          canSeeUsage
          pools={pools}
        />,
      ),
    );
  const list = nav("#/pools");
  expect(list).toContain(
    '<a href="#/pools" data-section="pools" aria-current="page">',
  );
  expect(list).toMatch(
    /<button type="button" aria-expanded="true" aria-controls="([^"]+)" aria-label="Pools submenu">.*<ul id="\1">/,
  );
  expect(list.match(/aria-expanded="false"/g)).toHaveLength(2);
  for (const href of ["#/fleet", "#/usage"]) {
    expect(nav(href).match(/aria-expanded="false"/g)).toHaveLength(3);
  }

  expect(nav("#/pools/linux-a?period=7d")).toContain(
    'href="#/pools/linux-a?period=7d"',
  );
  const html = nav("#/pools/linux-a/settings/routing");
  expect(html).toContain(
    '<a href="#/pools" data-section="pools" aria-current="location">',
  );
  expect(html).toContain(
    'data-section="pool:linux-a" data-current="true" aria-expanded="true"',
  );
  expect(html).toContain('data-section="pool:arm-b" aria-expanded="false"');
  const visible = html.replace(/<ul id="[^"]+" hidden="">.*?<\/ul>/g, "");
  expect(visible.match(/href="[^"]+"/g)).toContain(
    'href="#/pools/linux-a/settings/scaling"',
  );
  expect(visible).toContain(
    '<a href="#/pools/linux-a/settings/scaling" data-section="pool:linux-a:settings" aria-current="page">',
  );
  expect(visible).not.toContain("#/pools/linux-a/runner-setup");
  expect(visible).not.toContain("#/pools/arm-b");
  expect(html).toContain('href="#/pools/arm-b/runner-setup"');
  expect(html).not.toContain('href="#/pools/arm-b/settings');
  expect(html.match(/aria-current="page"/g)).toHaveLength(1);
});

test("Settings restores the GitHub and Bunny price destinations through old bookmarks", () => {
  for (const [old, canonical] of [
    ["#/settings/github-app", "#/settings/github"],
    ["#/usage/budgets", "#/costs/budgets"],
    ["#/usage/rates", "#/settings/bunny"],
    ["#/costs/rates", "#/settings/bunny"],
  ] as const) {
    expect(resolveDashboardRedirect(old)).toBe(canonical);
    expect(dashboardHref(parseDashboardRoute(old))).toBe(canonical);
  }
});

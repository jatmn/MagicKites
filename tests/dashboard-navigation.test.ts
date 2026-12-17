import { describe, expect, test } from "bun:test";
import {
  analyticsTabs,
  dashboardHref,
  dashboardSections,
  isShortcutIgnoredTarget,
  navigationShortcuts,
  parseDashboardRoute,
  rememberDashboardDestination,
  resolveGoShortcut,
  takeDashboardDestination,
  usageTabs,
} from "../apps/web/dashboard-navigation.ts";

describe("dashboard navigation", () => {
  test("gives every section a distinct bookmark and opens Fleet at the root", () => {
    const links = dashboardSections.map(({ id }) =>
      dashboardHref({ section: id }),
    );
    expect(new Set(links).size).toBe(dashboardSections.length);
    expect(links.map((href) => parseDashboardRoute(href).section)).toEqual(
      dashboardSections.map(({ id }) => id),
    );
    expect(parseDashboardRoute("")).toEqual({ section: "fleet" });
  });

  test("round trips current and legacy pool IDs without treating them as paths", () => {
    for (const poolId of ["linux-amd64", "linux#β", "mac%ci", "pool_1"]) {
      const route = { section: "pools", poolId } as const;
      expect(parseDashboardRoute(dashboardHref(route))).toEqual(route);
    }
    expect(parseDashboardRoute("#/pools")).toEqual({ section: "pools" });
  });

  test("round trips every Usage tab and preserves #/usage as the default route", () => {
    expect(parseDashboardRoute("#/usage")).toEqual({ section: "usage" });
    expect(dashboardHref({ section: "usage" })).toBe("#/usage");
    for (const { id } of usageTabs) {
      const route = { section: "usage", tab: id } as const;
      const href = dashboardHref(route);
      expect(href).toBe(`#/usage/${id}`);
      expect(parseDashboardRoute(href)).toEqual(route);
    }
  });

  test("round trips every Analytics tab and supports #/history and #/analytics", () => {
    expect(parseDashboardRoute("#/history")).toEqual({ section: "history" });
    expect(parseDashboardRoute("#/analytics")).toEqual({ section: "history" });
    expect(dashboardHref({ section: "history" })).toBe("#/analytics");
    for (const { id } of analyticsTabs) {
      const route = { section: "history", tab: id } as const;
      const href = dashboardHref(route);
      expect(href).toBe(`#/analytics/${id}`);
      expect(parseDashboardRoute(href)).toEqual(route);
      expect(parseDashboardRoute(`#/history/${id}`)).toEqual(route);
    }
  });

  test("handles invalid or unrelated fragments without an arbitrary pool route", () => {
    for (const hash of [
      "#main",
      "#/unknown",
      "#/fleet/extra",
      "#/pools/",
      "#/pools/..",
      "#/pools/a/b",
      "#/pools/a%2Fb",
      "#/pools/a%5Cb",
      "#/pools/a%00b",
      "#/pools/%",
      "#/usage/",
      "#/usage/unknown",
      "#/usage/by-pool/extra",
      "#/analytics/",
      "#/analytics/unknown",
      "#/analytics/jobs/extra",
    ]) {
      expect(parseDashboardRoute(hash)).toEqual({ section: "fleet" });
    }
  });
});

function browserWithSessionStorage(hash: string) {
  const entries = new Map<string, string>();
  return {
    location: { hash },
    sessionStorage: {
      getItem: (key: string) => entries.get(key) ?? null,
      removeItem: (key: string) => {
        entries.delete(key);
      },
      setItem: (key: string, value: string) => {
        entries.set(key, value);
      },
    },
  };
}

describe("dashboard destination after sign-in", () => {
  test("restores the bookmark once when the OAuth callback returns to the root", () => {
    const browser = browserWithSessionStorage("#/pools/legacy%23linux");
    rememberDashboardDestination(browser);
    browser.location.hash = "";
    expect(takeDashboardDestination(browser)).toBe("#/pools/legacy%23linux");
    expect(takeDashboardDestination(browser)).toBeNull();
  });

  test("keeps an explicit route and discards the older destination", () => {
    const browser = browserWithSessionStorage("#/settings");
    rememberDashboardDestination(browser);
    browser.location.hash = "#/usage";
    expect(takeDashboardDestination(browser)).toBeNull();
    browser.location.hash = "";
    expect(takeDashboardDestination(browser)).toBeNull();
  });

  test("still works when the browser denies session storage", () => {
    const browser = {
      location: { hash: "#/activity" },
      get sessionStorage(): Storage {
        throw new Error("Storage unavailable");
      },
    };
    expect(() => rememberDashboardDestination(browser)).not.toThrow();
    expect(takeDashboardDestination(browser)).toBeNull();
  });
});

test("preserves a Usage tab bookmark through sign-in", () => {
  const link = dashboardHref({ section: "usage", tab: "by-region" });
  const browser = browserWithSessionStorage(link);
  rememberDashboardDestination(browser);
  browser.location.hash = "";
  expect(takeDashboardDestination(browser)).toBe("#/usage/by-region");
});

test("restores Budgets and Runner sizing directly after sign-in", () => {
  for (const [link, expected] of [
    ["#/usage/budgets", "#/costs/budgets"],
    ["#/costs/budgets", "#/costs/budgets"],
    ["#/savings/sizing", "#/savings/sizing"],
  ] as const) {
    const browser = browserWithSessionStorage(link);
    rememberDashboardDestination(browser);
    browser.location.hash = "";
    expect(takeDashboardDestination(browser)).toBe(expected);
  }
});

test("restores legacy price bookmarks on the Bunny page after sign-in", () => {
  for (const link of ["#/usage/rates", "#/costs/rates", "#/settings/bunny"]) {
    const browser = browserWithSessionStorage(link);
    rememberDashboardDestination(browser);
    browser.location.hash = "";
    expect(takeDashboardDestination(browser)).toBe("#/settings/bunny");
  }
});

test("preserves an Analytics tab bookmark through sign-in", () => {
  const link = dashboardHref({ section: "history", tab: "resources" });
  const browser = browserWithSessionStorage(link);
  rememberDashboardDestination(browser);
  browser.location.hash = "";
  expect(takeDashboardDestination(browser)).toBe("#/analytics/resources");
});

test("preserves an older analytics marker through sign-in and the Activity route", () => {
  const event = { id: "release:legacy#pool:12", at: 120_000 };
  const link = dashboardHref({ section: "activity", event });
  expect(link).toStartWith("#/activity/log?");
  expect(parseDashboardRoute(link)).toEqual({
    section: "activity",
    view: "log",
    event,
  });
  for (const path of ["#/activity/log", "#/activity", "#/alerts"]) {
    const browser = browserWithSessionStorage(
      link.replace("#/activity/log", path) + "&pool=new",
    );
    rememberDashboardDestination(browser);
    browser.location.hash = "";
    expect(takeDashboardDestination(browser)).toBe(link + "&pool=new");
  }
});

describe("operator keyboard shortcuts", () => {
  test("maps all g+<key> navigation shortcuts to valid dashboard sections", () => {
    const valid = new Set(dashboardSections.map(({ id }) => id));
    expect(
      navigationShortcuts.map(({ key, section }) => [key, section]),
    ).toEqual([
      ["f", "fleet"],
      ["j", "jobs"],
      ["p", "pools"],
      ["a", "activity"],
      ["h", "history"],
      ["u", "usage"],
      ["s", "savings"],
      ["r", "releases"],
      ["t", "settings"],
    ]);
    for (const { key, section } of navigationShortcuts) {
      expect(valid.has(section)).toBe(true);
      expect(resolveGoShortcut(key)).toBe(section);
      expect(resolveGoShortcut(key.toUpperCase())).toBe(section);
    }
    expect(resolveGoShortcut("x")).toBeNull();
  });

  test("ignores shortcuts inside editable controls or open dialogs", () => {
    expect(isShortcutIgnoredTarget({ tagName: "INPUT" })).toBe(true);
    expect(isShortcutIgnoredTarget({ tagName: "textarea" })).toBe(true);
    expect(isShortcutIgnoredTarget({ tagName: "SELECT" })).toBe(true);
    expect(
      isShortcutIgnoredTarget({ tagName: "DIV", isContentEditable: true }),
    ).toBe(true);
    expect(isShortcutIgnoredTarget({ tagName: "BUTTON" }, true)).toBe(true);
    expect(isShortcutIgnoredTarget({ tagName: "BODY" }, false)).toBe(false);
    expect(isShortcutIgnoredTarget({ tagName: "BUTTON" }, false)).toBe(false);
  });
});

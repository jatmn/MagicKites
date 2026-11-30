import { describe, expect, test } from "bun:test";
import {
  dashboardHref, dashboardSections, parseDashboardRoute,
  rememberDashboardDestination, takeDashboardDestination,
} from "../apps/web/dashboard-navigation.ts";

describe("dashboard navigation", () => {
  test("gives every section a distinct bookmark and opens Fleet at the root", () => {
    const links = dashboardSections.map(({ id }) => dashboardHref({ section: id }));
    expect(new Set(links).size).toBe(dashboardSections.length);
    expect(links.map((href) => parseDashboardRoute(href).section)).toEqual(dashboardSections.map(({ id }) => id));
    expect(parseDashboardRoute("")).toEqual({ section: "fleet" });
  });

  test("round trips current and legacy pool IDs without treating them as paths", () => {
    for (const poolId of ["linux-amd64", "linux#β", "mac%ci", "pool_1"]) {
      const route = { section: "pools", poolId } as const;
      expect(parseDashboardRoute(dashboardHref(route))).toEqual(route);
    }
    expect(parseDashboardRoute("#/pools")).toEqual({ section: "pools" });
  });

  test("handles invalid or unrelated fragments without an arbitrary pool route", () => {
    for (const hash of [
      "#main", "#/unknown", "#/fleet/extra", "#/pools/", "#/pools/..",
      "#/pools/a/b", "#/pools/a%2Fb", "#/pools/a%5Cb", "#/pools/a%00b", "#/pools/%",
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
      removeItem: (key: string) => { entries.delete(key); },
      setItem: (key: string, value: string) => { entries.set(key, value); },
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
      get sessionStorage(): Storage { throw new Error("Storage unavailable"); },
    };
    expect(() => rememberDashboardDestination(browser)).not.toThrow();
    expect(takeDashboardDestination(browser)).toBeNull();
  });
});

test("preserves an older analytics marker through sign-in and the Activity route", () => {
  const event = { id: "release:legacy#pool:12", at: 120_000 };
  const link = dashboardHref({ section: "activity", event });
  expect(parseDashboardRoute(link)).toEqual({ section: "activity", event });
  const browser = browserWithSessionStorage(link);
  rememberDashboardDestination(browser);
  browser.location.hash = "";
  expect(takeDashboardDestination(browser)).toBe(link);
});

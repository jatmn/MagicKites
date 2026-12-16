import type { AnalyticsEvent } from "../../packages/metrics/analytics.ts";

export const dashboardSections = [
  { id: "fleet", label: "Fleet" },
  { id: "jobs", label: "Jobs" },
  { id: "pools", label: "Pools" },
  { id: "setup", label: "New pool" },
  { id: "activity", label: "Activity" },
  { id: "history", label: "Analytics" },
  { id: "usage", label: "Costs" },
  { id: "savings", label: "Savings" },
  { id: "releases", label: "Releases" },
  { id: "settings", label: "Settings" },
  { id: "users", label: "Users" },
] as const;

export const usageTabs = [
  { id: "overview", label: "Overview" },
  { id: "history", label: "History" },
  { id: "by-pool", label: "By pool" },
  { id: "by-region", label: "By region" },
  { id: "budgets", label: "Budgets" },
  { id: "rates", label: "Bunny prices" },
] as const;

export type UsageTab = (typeof usageTabs)[number]["id"];

export const analyticsTabs = [
  { id: "overview", label: "Overview" },
  { id: "jobs", label: "Jobs" },
  { id: "resources", label: "Resources" },
  { id: "runners", label: "Runners" },
  { id: "cost", label: "Cost" },
  { id: "regions", label: "Regions" },
  { id: "operations", label: "Scaling actions" },
] as const;

export type AnalyticsTab = (typeof analyticsTabs)[number]["id"];

export const fleetPeriods = ["1h", "24h", "7d", "30d"] as const;
export type FleetPeriod = (typeof fleetPeriods)[number];

export function isFleetPeriod(
  value: string | null | undefined,
): value is FleetPeriod {
  return value === "1h" || value === "24h" || value === "7d" || value === "30d";
}

export type DashboardSection = (typeof dashboardSections)[number]["id"];
export type BuildRef = { source: "buildkite" | "github"; id: string };

export function buildHref(source: BuildRef["source"], id: string) {
  return dashboardHref({ section: "jobs", build: { source, id } });
}

export type DashboardRoute =
  | {
      section: Exclude<
        DashboardSection,
        | "fleet"
        | "pools"
        | "activity"
        | "usage"
        | "history"
        | "jobs"
        | "settings"
      >;
    }
  | { section: "settings"; limitPool?: string }
  | { section: "fleet"; period?: FleetPeriod }
  | {
      section: "jobs";
      poolId?: string;
      historyQuery?: string;
      build?: BuildRef;
    }
  | { section: "activity"; event?: ActivityLink }
  | { section: "pools"; poolId?: string; period?: FleetPeriod }
  | { section: "usage"; tab?: UsageTab }
  | {
      section: "history";
      tab?: AnalyticsTab;
      poolId?: string;
      period?: FleetPeriod;
    };

type ActivityLink = Pick<AnalyticsEvent, "at" | "id">;

export function analyticsEventHref(event: ActivityLink): string {
  return `#/activity?${new URLSearchParams({ event: event.id, at: String(event.at) })}`;
}

export function parseDashboardRoute(fragment: string): DashboardRoute {
  if (fragment === "#/settings/api-usage") return { section: "settings" };
  if (fragment === "#/jobs/history" || fragment.startsWith("#/jobs/history?")) {
    const params = new URLSearchParams(fragment.slice("#/jobs/history".length));
    return { section: "jobs", historyQuery: params.toString() };
  }
  if (fragment.startsWith("#/jobs/build?")) {
    const params = new URLSearchParams(fragment.slice("#/jobs/build?".length));
    const source = params.get("source");
    const id = params.get("build");
    if (
      id &&
      id.length <= 1024 &&
      (source === "buildkite" || source === "github")
    ) {
      return { section: "jobs", build: { source, id } };
    }
    return { section: "jobs" };
  }
  if (fragment.startsWith("#/jobs?")) {
    const params = new URLSearchParams(fragment.slice("#/jobs?".length));
    const poolId = params.get("pool");
    if (
      poolId &&
      /^[^/\\,*:\s\x00-\x1f\x7f]{1,128}$/.test(poolId) &&
      poolId !== "." &&
      poolId !== ".."
    ) {
      return { section: "jobs", poolId };
    }
    return { section: "jobs" };
  }
  if (fragment.startsWith("#/activity?")) {
    const params = new URLSearchParams(fragment.slice("#/activity?".length));
    const id = params.get("event");
    const rawAt = params.get("at");
    const at = Number(rawAt);
    if (
      id &&
      id.length <= 256 &&
      rawAt &&
      /^\d+$/.test(rawAt) &&
      Number.isSafeInteger(at)
    ) {
      return { section: "activity", event: { id, at } };
    }
    return { section: "activity" };
  }
  const queryStart = fragment.indexOf("?");
  const baseFragment =
    queryStart >= 0 ? fragment.slice(0, queryStart) : fragment;
  const queryParams =
    queryStart >= 0
      ? new URLSearchParams(fragment.slice(queryStart + 1))
      : null;
  const rawPeriod = queryParams?.get("period");
  const period = isFleetPeriod(rawPeriod) ? rawPeriod : undefined;

  if (baseFragment === "#/settings/limits") {
    const limitPool = queryParams?.get("pool");
    return limitPool
      ? { section: "settings", limitPool }
      : { section: "settings" };
  }
  if (baseFragment === "#/fleet") {
    return period ? { section: "fleet", period } : { section: "fleet" };
  }
  if (baseFragment === "#/pools") {
    return period ? { section: "pools", period } : { section: "pools" };
  }
  const section = dashboardSections.find(({ id }) => fragment === `#/${id}`);
  if (section) return { section: section.id };
  if (fragment === "#/analytics") return { section: "history" };
  const analyticsTab = /^#\/(?:analytics|history)\/([a-z-]+)$/.exec(
    baseFragment,
  );
  if (analyticsTab) {
    const tab = analyticsTabs.find(({ id }) => id === analyticsTab[1]);
    if (tab) {
      const poolId = queryParams?.get("pool");
      if (
        poolId &&
        /^[^/\\,*:\s\x00-\x1f\x7f]{1,128}$/.test(poolId) &&
        poolId !== "." &&
        poolId !== ".."
      ) {
        return {
          section: "history",
          tab: tab.id,
          poolId,
          period: period ?? "24h",
        };
      }
      return { section: "history", tab: tab.id };
    }
  }
  const usageTab = /^#\/usage\/([a-z-]+)$/.exec(fragment);
  if (usageTab) {
    const tab = usageTabs.find(({ id }) => id === usageTab[1]);
    if (tab) return { section: "usage", tab: tab.id };
  }
  const pool = /^#\/pools\/([^/]+)$/.exec(baseFragment);
  if (pool) {
    try {
      const poolId = decodeURIComponent(pool[1]!);
      // Match the manager's pool detail route, including IDs created before the current editor.
      if (
        /^[^/\\,*:\s\x00-\x1f\x7f]{1,128}$/.test(poolId) &&
        poolId !== "." &&
        poolId !== ".."
      ) {
        return period
          ? { section: "pools", poolId, period }
          : { section: "pools", poolId };
      }
    } catch {
      // Treat a malformed fragment as an unknown dashboard route.
    }
  }
  return { section: "fleet" };
}

export function dashboardHref(route: DashboardRoute): string {
  if (route.section === "settings" && route.limitPool) {
    return `#/settings/limits?${new URLSearchParams({ pool: route.limitPool })}`;
  }
  if (route.section === "jobs" && route.build) {
    return (
      "#/jobs/build?" +
      new URLSearchParams({ source: route.build.source, build: route.build.id })
    );
  }
  if (route.section === "jobs" && route.historyQuery !== undefined) {
    return (
      "#/jobs/history" + (route.historyQuery ? "?" + route.historyQuery : "")
    );
  }
  if (route.section === "jobs" && route.poolId)
    return `#/jobs?${new URLSearchParams({ pool: route.poolId })}`;
  if (route.section === "activity" && route.event)
    return analyticsEventHref(route.event);
  if (route.section === "usage" && route.tab !== undefined)
    return `#/usage/${route.tab}`;
  if (route.section === "history" && route.tab !== undefined) {
    const query = route.poolId
      ? `?${new URLSearchParams({ pool: route.poolId, period: route.period ?? "24h" })}`
      : "";
    return `#/analytics/${route.tab}${query}`;
  }
  if (route.section === "fleet") {
    return route.period && route.period !== "24h"
      ? `#/fleet?period=${route.period}`
      : "#/fleet";
  }
  if (route.section === "pools") {
    const suffix =
      route.poolId !== undefined ? `/${encodeURIComponent(route.poolId)}` : "";
    const query =
      route.period && route.period !== "24h" ? `?period=${route.period}` : "";
    return `#/pools${suffix}${query}`;
  }
  return `#/${route.section}`;
}

const signInDestination = "magickites.dashboard-destination";

interface DashboardBrowser {
  location: Pick<Location, "hash">;
  sessionStorage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}

/** The OAuth callback returns to the dashboard root. Keep the local route in this tab. */
export function rememberDashboardDestination(browser: DashboardBrowser) {
  try {
    if (!browser.location.hash.startsWith("#/")) {
      browser.sessionStorage.removeItem(signInDestination);
      return;
    }
    browser.sessionStorage.setItem(
      signInDestination,
      dashboardHref(parseDashboardRoute(browser.location.hash)),
    );
  } catch {
    // The dashboard root still works if the browser disallows session storage.
  }
}

/** Read once, after authentication, so a later visit or an explicit link wins. */
export function takeDashboardDestination(
  browser: DashboardBrowser,
): string | null {
  try {
    const pending = browser.sessionStorage.getItem(signInDestination);
    browser.sessionStorage.removeItem(signInDestination);
    if (browser.location.hash || !pending?.startsWith("#/")) return null;
    return dashboardHref(parseDashboardRoute(pending));
  } catch {
    return null;
  }
}

export const navigationShortcuts: ReadonlyArray<{
  key: string;
  section: DashboardSection;
  label: string;
}> = [
  { key: "f", section: "fleet", label: "Fleet" },
  { key: "j", section: "jobs", label: "Jobs" },
  { key: "p", section: "pools", label: "Pools" },
  { key: "a", section: "activity", label: "Activity" },
  { key: "h", section: "history", label: "Analytics" },
  { key: "u", section: "usage", label: "Costs" },
  { key: "s", section: "savings", label: "Savings" },
  { key: "r", section: "releases", label: "Releases" },
  { key: "t", section: "settings", label: "Settings" },
];

const goShortcutMap = new Map<string, DashboardSection>(
  navigationShortcuts.map(({ key, section }) => [key, section]),
);

export function resolveGoShortcut(key: string): DashboardSection | null {
  return goShortcutMap.get(key.toLowerCase()) ?? null;
}

export function isShortcutIgnoredTarget(
  target:
    | {
        tagName?: string;
        isContentEditable?: boolean;
        closest?: (selector: string) => unknown;
      }
    | null
    | undefined,
  hasOpenDialog = false,
): boolean {
  if (hasOpenDialog) return true;
  if (!target) return false;
  const tag = target.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  if (
    typeof target.closest === "function" &&
    target.closest("input, textarea, select, [contenteditable], dialog[open]")
  ) {
    return true;
  }
  return false;
}

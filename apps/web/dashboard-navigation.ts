import type { AnalyticsEvent } from "../../packages/metrics/analytics.ts";

export const dashboardSections = [
  { id: "fleet", label: "Fleet" },
  { id: "runners", label: "Runners" },
  { id: "pools", label: "Pools" },
  { id: "setup", label: "New pool" },
  { id: "jobs", label: "Jobs" },
  { id: "activity", label: "Alerts" },
  { id: "releases", label: "Releases" },
  { id: "history", label: "Analytics" },
  { id: "usage", label: "Costs" },
  { id: "savings", label: "Savings" },
  { id: "settings", label: "Settings" },
  { id: "users", label: "Users" },
] as const;

export type DashboardSection = (typeof dashboardSections)[number]["id"];

export interface DashboardNavGroupDef {
  readonly id: string;
  readonly label: string;
  readonly sections: readonly DashboardSection[];
}

/** Grouped left-navigation structure from #268. Top-level New pool is removed. */
export const dashboardNavGroups: readonly DashboardNavGroupDef[] = [
  { id: "overview", label: "Overview", sections: ["fleet", "runners"] },
  { id: "pools", label: "Pools", sections: ["pools"] },
  { id: "jobs", label: "Jobs", sections: ["jobs"] },
  { id: "activity", label: "Activity", sections: ["activity"] },
  { id: "releases", label: "Releases", sections: ["releases"] },
  {
    id: "insights",
    label: "Insights",
    sections: ["history", "usage", "savings"],
  },
  { id: "admin", label: "Admin", sections: ["settings", "users"] },
];

export const usageTabs = [
  { id: "overview", label: "Overview" },
  { id: "history", label: "History" },
  { id: "by-pool", label: "By pool" },
  { id: "by-region", label: "By region" },
] as const;
export type UsageTab = (typeof usageTabs)[number]["id"] | "budgets";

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

export const poolSettingsSections = [
  { id: "scaling", label: "Scaling" },
  { id: "schedule", label: "Schedule" },
  { id: "capacity", label: "Capacity" },
  { id: "routing", label: "Routing" },
] as const;

export type PoolSettingsSection = (typeof poolSettingsSections)[number]["id"];

export const settingsPages = [
  { id: "general", label: "General" },
  { id: "github", label: "GitHub App" },
  { id: "buildkite", label: "Buildkite" },
  { id: "bunny", label: "Bunny" },
  { id: "domain", label: "Domain" },
  { id: "api-usage", label: "API usage" },
  { id: "limits", label: "Limits" },
  { id: "runner-sizes", label: "Runner sizes" },
  { id: "maintenance", label: "Maintenance" },
] as const;

export type SettingsPage = (typeof settingsPages)[number]["id"];

export const usersPages = [
  { id: "list", label: "Users" },
  { id: "requests", label: "Access requests" },
  { id: "teams", label: "Teams" },
  { id: "permissions", label: "Permission sets" },
  { id: "invites", label: "Invites" },
  { id: "audit", label: "Audit log" },
] as const;

export type UsersPage = (typeof usersPages)[number]["id"];

export const fleetPeriods = ["1h", "24h", "7d", "30d"] as const;
export type FleetPeriod = (typeof fleetPeriods)[number];

export function isFleetPeriod(
  value: string | null | undefined,
): value is FleetPeriod {
  return value === "1h" || value === "24h" || value === "7d" || value === "30d";
}

export type BuildRef = { source: "buildkite" | "github"; id: string };

export function buildHref(source: BuildRef["source"], id: string) {
  return dashboardHref({ section: "jobs", build: { source, id } });
}

export type PoolSubpage = "runners" | "jobs" | "settings" | "runner-setup";

/** Pool pages the signed-in user may open beyond Overview, Runners and Jobs. */
export interface PoolPageAccess {
  readonly settings: boolean;
  readonly configure: boolean;
}

/** One pool's pages in menu order, limited to those the user can open. */
export function poolPageLinks(
  poolId: string,
  access: PoolPageAccess,
  period?: FleetPeriod,
): { id: "overview" | PoolSubpage; label: string; href: string }[] {
  const href = (subpage: PoolSubpage) =>
    dashboardHref({
      section: "pools",
      poolId,
      subpage,
      ...(subpage === "settings"
        ? { settingsSection: "scaling" as const }
        : {}),
    });
  return [
    {
      id: "overview",
      label: "Overview",
      href: dashboardHref({
        section: "pools",
        poolId,
        ...(period && { period }),
      }),
    },
    { id: "runners", label: "Runners", href: href("runners") },
    { id: "jobs", label: "Jobs", href: href("jobs") },
    ...(access.settings
      ? [{ id: "settings" as const, label: "Settings", href: href("settings") }]
      : []),
    ...(access.configure
      ? [
          {
            id: "runner-setup" as const,
            label: "Runner setup",
            href: href("runner-setup"),
          },
        ]
      : []),
  ];
}

export type DashboardRoute =
  | { section: "setup" }
  | { section: "releases" }
  | { section: "fleet"; period?: FleetPeriod }
  | {
      section: "runners";
      runnerId?: string;
      view?: "history";
      pod?: string;
      container?: string;
    }
  | {
      section: "pools";
      poolId?: string;
      period?: FleetPeriod;
      subpage?: PoolSubpage;
      settingsSection?: PoolSettingsSection;
    }
  | {
      section: "jobs";
      view?: "failed" | "approvals";
      poolId?: string;
      historyQuery?: string;
      build?: BuildRef;
    }
  | {
      section: "activity";
      view?: "log";
      event?: ActivityLink;
      logQuery?: string;
    }
  | {
      section: "history";
      tab?: AnalyticsTab;
      poolId?: string;
      period?: FleetPeriod;
    }
  | { section: "usage"; tab?: UsageTab; budgetsPage?: boolean }
  | { section: "savings"; view?: "sizing" }
  | { section: "settings"; page?: SettingsPage; limitPool?: string }
  | { section: "users"; page?: UsersPage };

type ActivityLink = Pick<AnalyticsEvent, "at" | "id">;

export function analyticsEventHref(event: ActivityLink): string {
  return `#/activity/log?${new URLSearchParams({ event: event.id, at: String(event.at) })}`;
}

function isValidEntityId(value: string, maxLength = 128): boolean {
  if (!value || value.length > maxLength || value === "." || value === "..") {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
    const ch = value[i];
    if (ch === "/" || ch === "\\" || ch === "," || ch === "*" || ch === ":") {
      return false;
    }
  }
  return true;
}

function decodeEntityId(
  raw: string | undefined,
  maxLength = 128,
): string | null {
  if (!raw) return null;
  try {
    const decoded = decodeURIComponent(raw);
    return isValidEntityId(decoded, maxLength) ? decoded : null;
  } catch {
    return null;
  }
}

function parseActivityEvent(
  params: URLSearchParams | null,
): ActivityLink | undefined {
  if (!params) return undefined;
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
    return { id, at };
  }
  return undefined;
}

/**
 * Resolve legacy hash routes to their canonical #268 destinations.
 * Returns `null` when the fragment is empty (so post-OAuth restore still works),
 * an invite link, or already canonical.
 */
export function resolveDashboardRedirect(fragment: string): string | null {
  if (!fragment || fragment.startsWith("#invite=")) return null;
  if (fragment === "#" || fragment === "#/") return "#/fleet";

  const queryStart = fragment.indexOf("?");
  const baseFragment =
    queryStart >= 0 ? fragment.slice(0, queryStart) : fragment;
  const rawQuery = queryStart >= 0 ? fragment.slice(queryStart) : "";

  if (baseFragment === "#/setup") return "#/pools/new";
  if (
    (baseFragment === "#/activity" || baseFragment === "#/alerts") &&
    parseActivityEvent(new URLSearchParams(rawQuery))
  ) {
    return `#/activity/log${rawQuery}`;
  }
  if (baseFragment === "#/alerts") return `#/activity${rawQuery}`;
  if (baseFragment === "#/history") return "#/analytics";

  const legacyHistoryTab = /^#\/history\/([a-z-]+)$/.exec(baseFragment);
  if (legacyHistoryTab) {
    const tab = analyticsTabs.find(({ id }) => id === legacyHistoryTab[1]);
    if (tab) return `#/analytics/${tab.id}${rawQuery}`;
  }

  if (baseFragment === "#/settings/github-app") return "#/settings/github";
  if (baseFragment === "#/usage/rates" || baseFragment === "#/costs/rates")
    return "#/settings/bunny";
  if (baseFragment === "#/usage/budgets") return "#/costs/budgets";
  if (baseFragment === "#/costs") return "#/usage";
  const costsTabMatch = /^#\/costs\/([a-z-]+)$/.exec(baseFragment);
  if (costsTabMatch) {
    const tab = usageTabs.find(({ id }) => id === costsTabMatch[1]);
    if (tab) return `#/usage/${tab.id}`;
  }

  return null;
}

export function parseDashboardRoute(fragment: string): DashboardRoute {
  const queryStart = fragment.indexOf("?");
  const baseFragment =
    queryStart >= 0 ? fragment.slice(0, queryStart) : fragment;
  const queryParams =
    queryStart >= 0
      ? new URLSearchParams(fragment.slice(queryStart + 1))
      : null;
  const rawPeriod = queryParams?.get("period");
  const period = isFleetPeriod(rawPeriod) ? rawPeriod : undefined;

  if (baseFragment === "#/setup" || baseFragment === "#/pools/new") {
    return { section: "setup" };
  }

  if (baseFragment === "#/jobs/history") {
    return { section: "jobs", historyQuery: queryParams?.toString() ?? "" };
  }
  if (baseFragment === "#/jobs/build") {
    const source = queryParams?.get("source");
    const id = queryParams?.get("build");
    if (
      id &&
      id.length <= 1024 &&
      (source === "buildkite" || source === "github")
    ) {
      return { section: "jobs", build: { source, id } };
    }
    return { section: "jobs" };
  }
  if (
    baseFragment === "#/jobs" ||
    baseFragment === "#/jobs/failed" ||
    baseFragment === "#/jobs/approvals"
  ) {
    const poolId = queryParams?.get("pool");
    const view =
      baseFragment === "#/jobs/failed"
        ? "failed"
        : baseFragment === "#/jobs/approvals"
          ? "approvals"
          : undefined;
    return {
      section: "jobs",
      ...(view ? { view } : {}),
      ...(poolId && isValidEntityId(poolId) ? { poolId } : {}),
    };
  }

  if (
    baseFragment === "#/activity/log" ||
    baseFragment === "#/activity" ||
    baseFragment === "#/alerts"
  ) {
    const event = parseActivityEvent(queryParams);
    if (!event && baseFragment !== "#/activity/log")
      return { section: "activity" };
    queryParams?.delete("event");
    queryParams?.delete("at");
    const logQuery = queryParams?.toString();
    return {
      section: "activity",
      view: "log",
      ...(event && { event }),
      ...(logQuery && { logQuery }),
    };
  }

  if (baseFragment === "#/settings/github-app")
    return { section: "settings", page: "github" };
  if (baseFragment === "#/usage/rates" || baseFragment === "#/costs/rates")
    return { section: "settings", page: "bunny" };
  if (baseFragment === "#/settings") {
    return { section: "settings" };
  }
  const settingsPageMatch = /^#\/settings\/([a-z-]+)$/.exec(baseFragment);
  if (settingsPageMatch) {
    const page = settingsPages.find(({ id }) => id === settingsPageMatch[1]);
    if (page) {
      if (page.id === "limits") {
        const limitPool = queryParams?.get("pool");
        return limitPool
          ? { section: "settings", page: "limits", limitPool }
          : { section: "settings", page: "limits" };
      }
      return { section: "settings", page: page.id };
    }
  }

  if (baseFragment === "#/users") {
    return { section: "users" };
  }
  const usersPageMatch = /^#\/users\/([a-z-]+)$/.exec(baseFragment);
  if (usersPageMatch) {
    const page = usersPages.find(({ id }) => id === usersPageMatch[1]);
    if (page) return { section: "users", page: page.id };
  }

  if (baseFragment === "#/fleet") {
    return period ? { section: "fleet", period } : { section: "fleet" };
  }

  if (baseFragment === "#/runners") {
    return { section: "runners" };
  }
  const runnerMatch = /^#\/runners\/([^/]+)(\/history)?$/.exec(baseFragment);
  if (runnerMatch) {
    const runnerId = decodeEntityId(runnerMatch[1], 256);
    if (runnerId) {
      if (runnerMatch[2])
        return { section: "runners", runnerId, view: "history" };
      const pod = queryParams?.get("pod");
      const container = queryParams?.get("container");
      return {
        section: "runners",
        runnerId,
        ...(pod && { pod }),
        ...(container && { container }),
      };
    }
  }

  if (baseFragment === "#/pools") {
    return period ? { section: "pools", period } : { section: "pools" };
  }
  const poolSettingsMatch =
    /^#\/pools\/([^/]+)\/settings(?:\/([a-z-]+))?$/.exec(baseFragment);
  if (poolSettingsMatch) {
    const poolId = decodeEntityId(poolSettingsMatch[1]);
    if (poolId && poolSettingsMatch[1] !== "new") {
      const settingsSection = poolSettingsMatch[2]
        ? poolSettingsSections.find(({ id }) => id === poolSettingsMatch[2])?.id
        : undefined;
      return settingsSection
        ? {
            section: "pools",
            poolId,
            subpage: "settings",
            settingsSection,
          }
        : { section: "pools", poolId, subpage: "settings" };
    }
  }
  const poolSubpageMatch =
    /^#\/pools\/([^/]+)\/(runners|jobs|runner-setup)$/.exec(baseFragment);
  if (poolSubpageMatch) {
    const poolId = decodeEntityId(poolSubpageMatch[1]);
    const subpage = poolSubpageMatch[2] as
      "runners" | "jobs" | "runner-setup" | undefined;
    if (poolId && poolSubpageMatch[1] !== "new" && subpage) {
      return { section: "pools", poolId, subpage };
    }
  }
  const poolMatch = /^#\/pools\/([^/]+)$/.exec(baseFragment);
  if (poolMatch) {
    const poolId = decodeEntityId(poolMatch[1]);
    if (poolId) {
      return period
        ? { section: "pools", poolId, period }
        : { section: "pools", poolId };
    }
  }

  if (baseFragment === "#/analytics" || baseFragment === "#/history") {
    return { section: "history" };
  }
  const analyticsTab = /^#\/(?:analytics|history)\/([a-z-]+)$/.exec(
    baseFragment,
  );
  if (analyticsTab) {
    const tab = analyticsTabs.find(({ id }) => id === analyticsTab[1]);
    if (tab) {
      const poolId = queryParams?.get("pool");
      if (poolId && isValidEntityId(poolId)) {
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

  if (
    baseFragment === "#/costs/budgets" ||
    baseFragment === "#/usage/budgets"
  ) {
    return { section: "usage", tab: "budgets", budgetsPage: true };
  }
  if (baseFragment === "#/usage" || baseFragment === "#/costs") {
    return { section: "usage" };
  }
  const usageTab = /^#\/(?:usage|costs)\/([a-z-]+)$/.exec(baseFragment);
  if (usageTab) {
    const tab = usageTabs.find(({ id }) => id === usageTab[1]);
    if (tab) return { section: "usage", tab: tab.id };
  }

  if (baseFragment === "#/savings/sizing") {
    return { section: "savings", view: "sizing" };
  }
  if (baseFragment === "#/savings") {
    return { section: "savings" };
  }

  if (baseFragment === "#/releases") {
    return { section: "releases" };
  }

  return { section: "fleet" };
}

export function dashboardHref(route: DashboardRoute): string {
  if (route.section === "setup") {
    return "#/pools/new";
  }
  if (route.section === "settings") {
    if (route.limitPool) {
      return `#/settings/limits?${new URLSearchParams({ pool: route.limitPool })}`;
    }
    if (route.page) return `#/settings/${route.page}`;
    return "#/settings";
  }
  if (route.section === "users") {
    return route.page ? `#/users/${route.page}` : "#/users";
  }
  if (route.section === "runners") {
    if (!route.runnerId) return "#/runners";
    const path = `#/runners/${encodeURIComponent(route.runnerId)}`;
    if (route.view === "history") return path + "/history";
    const query = new URLSearchParams();
    if (route.pod) query.set("pod", route.pod);
    if (route.container) query.set("container", route.container);
    return query.size ? path + "?" + query : path;
  }
  if (route.section === "jobs") {
    if (route.build) {
      return (
        "#/jobs/build?" +
        new URLSearchParams({
          source: route.build.source,
          build: route.build.id,
        })
      );
    }
    if (route.historyQuery !== undefined) {
      return (
        "#/jobs/history" + (route.historyQuery ? "?" + route.historyQuery : "")
      );
    }
    const page = route.view ? `#/jobs/${route.view}` : "#/jobs";
    return route.poolId
      ? `${page}?${new URLSearchParams({ pool: route.poolId })}`
      : page;
  }
  if (route.section === "activity") {
    if (!route.event && route.view !== "log") return "#/activity";
    const log = route.event
      ? analyticsEventHref(route.event)
      : "#/activity/log";
    return route.logQuery
      ? log + (route.event ? "&" : "?") + route.logQuery
      : log;
  }
  if (route.section === "usage") {
    if (route.budgetsPage || route.tab === "budgets") return "#/costs/budgets";
    if (route.tab !== undefined) return `#/usage/${route.tab}`;
    return "#/usage";
  }
  if (route.section === "savings") {
    return route.view === "sizing" ? "#/savings/sizing" : "#/savings";
  }
  if (route.section === "history") {
    if (route.tab !== undefined) {
      const query = route.poolId
        ? `?${new URLSearchParams({ pool: route.poolId, period: route.period ?? "24h" })}`
        : "";
      return `#/analytics/${route.tab}${query}`;
    }
    return "#/analytics";
  }
  if (route.section === "fleet") {
    return route.period && route.period !== "24h"
      ? `#/fleet?period=${route.period}`
      : "#/fleet";
  }
  if (route.section === "pools") {
    if (route.poolId !== undefined) {
      // Keep the literal "new" segment for creation, even if a pool has that ID.
      const encoded =
        route.poolId === "new" ? "%6Eew" : encodeURIComponent(route.poolId);
      if (route.subpage === "settings") {
        return route.settingsSection
          ? `#/pools/${encoded}/settings/${route.settingsSection}`
          : `#/pools/${encoded}/settings`;
      }
      if (route.subpage) {
        return `#/pools/${encoded}/${route.subpage}`;
      }
      const query =
        route.period && route.period !== "24h" ? `?period=${route.period}` : "";
      return `#/pools/${encoded}${query}`;
    }
    const query =
      route.period && route.period !== "24h" ? `?period=${route.period}` : "";
    return `#/pools${query}`;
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

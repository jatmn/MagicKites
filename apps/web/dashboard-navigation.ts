import type { AnalyticsEvent } from "../../packages/metrics/analytics.ts";

export const dashboardSections = [
  { id: "fleet", label: "Fleet" },
  { id: "pools", label: "Pools" },
  { id: "setup", label: "New pool" },
  { id: "activity", label: "Activity" },
  { id: "history", label: "Analytics" },
  { id: "usage", label: "Usage" },
  { id: "savings", label: "Savings" },
  { id: "releases", label: "Releases" },
  { id: "settings", label: "Settings" },
] as const;

export type DashboardSection = typeof dashboardSections[number]["id"];
export type DashboardRoute =
  | { section: Exclude<DashboardSection, "pools" | "activity"> }
  | { section: "activity"; event?: ActivityLink }
  | { section: "pools"; poolId?: string };

type ActivityLink = Pick<AnalyticsEvent, "at" | "id">;

export function analyticsEventHref(event: ActivityLink): string {
  return `#/activity?${new URLSearchParams({ event: event.id, at: String(event.at) })}`;
}

export function parseDashboardRoute(fragment: string): DashboardRoute {
  if (fragment.startsWith("#/activity?")) {
    const params = new URLSearchParams(fragment.slice("#/activity?".length));
    const id = params.get("event");
    const rawAt = params.get("at");
    const at = Number(rawAt);
    if (id && id.length <= 256 && rawAt && /^\d+$/.test(rawAt) && Number.isSafeInteger(at)) {
      return { section: "activity", event: { id, at } };
    }
    return { section: "activity" };
  }
  const section = dashboardSections.find(({ id }) => fragment === `#/${id}`);
  if (section) return { section: section.id };
  const pool = /^#\/pools\/([^/]+)$/.exec(fragment);
  if (pool) {
    try {
      const poolId = decodeURIComponent(pool[1]!);
      // Match the manager's pool detail route, including IDs created before the current editor.
      if (/^[^/\\,*:\s\x00-\x1f\x7f]{1,128}$/.test(poolId) && poolId !== "." && poolId !== "..") {
        return { section: "pools", poolId };
      }
    } catch {
      // Treat a malformed fragment as an unknown dashboard route.
    }
  }
  return { section: "fleet" };
}

export function dashboardHref(route: DashboardRoute): string {
  if (route.section === "activity" && route.event) return analyticsEventHref(route.event);
  const suffix = route.section === "pools" && route.poolId !== undefined ? `/${encodeURIComponent(route.poolId)}` : "";
  return `#/${route.section}${suffix}`;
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
    browser.sessionStorage.setItem(signInDestination, dashboardHref(parseDashboardRoute(browser.location.hash)));
  } catch {
    // The dashboard root still works if the browser disallows session storage.
  }
}

/** Read once, after authentication, so a later visit or an explicit link wins. */
export function takeDashboardDestination(browser: DashboardBrowser): string | null {
  try {
    const pending = browser.sessionStorage.getItem(signInDestination);
    browser.sessionStorage.removeItem(signInDestination);
    if (browser.location.hash || !pending?.startsWith("#/")) return null;
    return dashboardHref(parseDashboardRoute(pending));
  } catch {
    return null;
  }
}

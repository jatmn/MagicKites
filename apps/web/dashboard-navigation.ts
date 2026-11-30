export const dashboardSections = [
  { id: "fleet", label: "Fleet" },
  { id: "pools", label: "Pools" },
  { id: "setup", label: "Setup" },
  { id: "usage", label: "Usage / Billing" },
  { id: "activity", label: "Activity" },
  { id: "history", label: "History" },
  { id: "releases", label: "Releases" },
  { id: "settings", label: "Settings" },
] as const;

export type DashboardSection = typeof dashboardSections[number]["id"];
export type DashboardRoute =
  | { section: Exclude<DashboardSection, "pools"> }
  | { section: "pools"; poolId?: string };

export function parseDashboardRoute(fragment: string): DashboardRoute {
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

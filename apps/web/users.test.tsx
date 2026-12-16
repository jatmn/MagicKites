import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { canManageAlert } from "./activity-model.ts";
import { DashboardNav } from "./dashboard-pages.tsx";
import { canManagePoolJobs } from "./jobs-model.ts";

test("Users navigation requires installation user management", () => {
  const nav = (manageUsers: boolean) => renderToStaticMarkup(
    <DashboardNav route={{ section: "fleet" }} canCreate canSeeUsage manageUsers={manageUsers} />,
  );
  expect(nav(false)).not.toContain('href="#/users"');
  expect(nav(true)).toContain('href="#/users"');
});

test("an admin on one pool gets no job or alert controls on a read-only pool", () => {
  const session = {
    csrfToken: "", role: "admin", pools: ["a", "b"],
    capabilities: { installation: [], pool: ["pause-agent", "manage-alerts"] },
    scopes: { "pause-agent": ["b"], "manage-alerts": ["b"] },
  } as const;
  const alert = { key: "warn", kind: "test", severity: "warning", message: "Test" } as const;
  expect(canManagePoolJobs(session, "a")).toBe(false);
  expect(canManagePoolJobs(session, "b")).toBe(true);
  expect(canManageAlert(session, { ...alert, poolId: "a" })).toBe(false);
  expect(canManageAlert(session, { ...alert, poolId: "b" })).toBe(true);
  expect(canManageAlert(session, alert)).toBe(false);
});

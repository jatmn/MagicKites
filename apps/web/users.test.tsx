import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { combineGrants, GitHubGrants } from "../manager/auth/grants.ts";
import { poolCapabilities } from "./settings.ts";
import { canManageAlert } from "./activity-model.ts";
import { DashboardNav } from "./dashboard-pages.tsx";
import { canManagePoolJobs } from "./jobs-model.ts";
import { inviteUrl, startInvite } from "./invite.ts";

test("Users navigation requires installation user management", () => {
  const nav = (manageUsers: boolean) =>
    renderToStaticMarkup(
      <DashboardNav
        route={{ section: "fleet" }}
        canCreate
        canSeeUsage
        manageUsers={manageUsers}
      />,
    );
  expect(nav(false)).not.toContain('href="#/users"');
  expect(nav(true)).toContain('href="#/users"');
});

test("uniform manager grants keep their label and restrict controls to assigned pools", () => {
  const env = new GitHubGrants("101:manager:linux").summarize(101)!;
  const direct = combineGrants(null, [{ role: "manager", pool: "linux" }], [])!;
  for (const session of [env, direct]) {
    expect(session.role).toBe("manager");
    expect(session.scopes).toBeUndefined();
    expect(poolCapabilities(session, "linux")).toContain("scale");
    expect(poolCapabilities(session, "mac")).toEqual([]);
    expect(canManagePoolJobs({ ...session, csrfToken: "" }, "mac")).toBe(false);
  }
  const all = combineGrants(null, [{ role: "manager", pool: "*" }], [])!;
  expect(poolCapabilities(all, "mac")).toContain("scale");
  const admin = combineGrants(null, [{ role: "admin", pool: "linux" }], [])!;
  const alert = {
    key: "warn",
    kind: "test",
    severity: "warning",
    message: "Test",
  } as const;
  expect(
    canManageAlert({ ...admin, csrfToken: "" }, { ...alert, poolId: "mac" }),
  ).toBe(false);
  expect(canManageAlert({ ...admin, csrfToken: "" }, alert)).toBe(false);
});

test("an admin on one pool gets no job or alert controls on a read-only pool", () => {
  const session = {
    csrfToken: "",
    role: "admin",
    pools: ["a", "b"],
    capabilities: { installation: [], pool: ["pause-agent", "manage-alerts"] },
    scopes: { "pause-agent": ["b"], "manage-alerts": ["b"] },
  } as const;
  const alert = {
    key: "warn",
    kind: "test",
    severity: "warning",
    message: "Test",
  } as const;
  expect(canManagePoolJobs(session, "a")).toBe(false);
  expect(canManagePoolJobs(session, "b")).toBe(true);
  expect(canManageAlert(session, { ...alert, poolId: "a" })).toBe(false);
  expect(canManageAlert(session, { ...alert, poolId: "b" })).toBe(true);
  expect(canManageAlert(session, alert)).toBe(false);
});

test("invite links clear the fragment before posting the token and navigating to GitHub", async () => {
  const token = "_-a".repeat(14) + "1";
  const link = new URL(inviteUrl("https://ci.example.test", token));
  expect(link.pathname + link.search).toBe("/");
  expect(link.hash).toBe("#invite=" + token);
  const target = "https://github.com/login/oauth/authorize?state=fixture";
  const steps: string[] = [];
  const browser = {
    location: {
      hash: link.hash,
      replace: (url: string | URL) => steps.push(String(url)),
    },
    history: {
      replaceState: (state: unknown, _: string, url?: string | URL | null) => {
        expect(state).toBeNull();
        steps.push(String(url));
      },
    },
    async fetch(url: string, init: RequestInit) {
      steps.push(url);
      expect(init).toMatchObject({
        method: "POST",
        body: token,
        mode: "same-origin",
        redirect: "error",
      });
      return Response.json({ location: target });
    },
  };
  const signal = new AbortController().signal;
  await startInvite(browser, signal);
  expect(steps).toEqual(["/", "/auth/github/start", target]);
  steps.length = 0;
  browser.location.hash = "#/users";
  await startInvite(browser, signal);
  expect(steps).toEqual([]);
  browser.location.hash = "#invite=invalid";
  await expect(startInvite(browser, signal)).rejects.toThrow("Invalid invite");
  expect(steps).toEqual(["/"]);
});

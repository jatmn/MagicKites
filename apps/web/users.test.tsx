import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { combineGrants, GitHubGrants } from "../manager/auth/grants.ts";
import { poolCapabilities } from "./settings.ts";
import { canManageAlert } from "./activity-model.ts";
import { DashboardNav } from "./dashboard-pages.tsx";
import { canManagePoolJobs } from "./jobs-model.ts";
import { queries } from "./queries.ts";
import Users, { type Directory } from "./users.tsx";
import { AccessEditor } from "./users-editor.tsx";
import { usersPages } from "./dashboard-navigation.ts";
import { inviteUrl, startInvite } from "./invite.ts";

test("Users navigation requires installation user management", () => {
  const nav = (manageUsers: boolean) =>
    renderToStaticMarkup(
      <DashboardNav
        route={{ section: "fleet" }}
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

test("Users routes render one directory table, hiding numeric IDs and grant syntax", () => {
  const grants = [
    { role: "manager", pool: "*" },
    { role: "Admin", pool: "linux" },
  ];
  const user = {
    id: 7251846,
    login: "alex",
    lastSignIn: 1000,
    direct: grants,
    bootstrap: null,
    suspended: false,
    active: true,
    lastAdmin: false,
  };
  const data: Directory = {
    revision: 9,
    users: [
      user,
      { ...user, id: 7251847, login: "protected", lastAdmin: true },
      {
        ...user,
        id: 7251848,
        login: "bootstrap",
        direct: [],
        bootstrap: new GitHubGrants("7251848:admin:*").summarize(7251848),
      },
    ],
    teams: [
      {
        name: "Builders",
        members: [user.id],
        grants: [{ role: "Deploy", pool: "linux" }],
      },
    ],
    permissions: [
      { name: "Deploy", capabilities: ["view-status", "manage-users"] },
      { name: "Admin", capabilities: ["view-status"] },
    ],
    capabilities: ["view-status", "manage-users"],
    requests: [{ id: 7251849, login: "sam", requestedAt: 1000 }],
    invites: [{ id: "example-invite", expiresAt: 1, grants }],
    events: [
      {
        id: 1,
        actor: user.id,
        at: 1000,
        action: "update",
        detail: JSON.stringify({ id: user.id, grants }),
      },
    ],
  };
  const pools = [{ id: "linux", name: "Linux builds" }];
  const key = ["access"];
  const defaults = queries.getQueryDefaults(key);
  queries.setQueryDefaults(key, {
    initialData: { pages: [data], pageParams: [undefined] },
  });
  try {
    for (const { id, label } of usersPages) {
      const html = renderToStaticMarkup(
        <Users
          page={id}
          session={{
            csrfToken: "synthetic",
            capabilities: { installation: ["manage-users"], pool: [] },
          }}
          active={() => true}
          pools={pools}
        />,
      );
      expect(html).toContain('data-slot="side-menu"');
      expect(html).toContain(`href="#/users/${id}" aria-current="page"`);
      expect(html).toContain(`>${label}</h2>`);
      // Invites and Access requests explain themselves in one help tip by the title.
      const help = {
        requests:
          "A request is logged when a GitHub user without access signs in and sees the No access screen.",
        invites:
          "Create invite makes a single-use link to copy and share. MagicKites doesn&#x27;t send email.",
      }[id as string];
      if (help)
        expect(html).toMatch(
          new RegExp(
            `</h2><button[^>]*aria-label="${help.replaceAll(".", "\\.")}"`,
          ),
        );
      expect(html).toMatch(
        /Access requests<\/span><span[^>]+data-tone="attention"[^>]*>1<\/span>/,
      );
      expect(html.match(/data-slot="data-table"/g)).toHaveLength(1);
      expect(html).not.toMatch(/725184\d|\*|<details|Manage access|<select/);
      const table = html.slice(html.indexOf("<table"));
      expect(table).not.toContain('data-slot="technical-details"');
      expect(html).not.toContain("Refresh access settings");
      if (id === "list") {
        expect(html).toContain("Add user");
        expect(table).toContain(
          "Manager, Admin (permission set), Deploy (permission set)",
        );
        expect(table).toContain(">Admin</td>");
        expect(table).toContain("Installation and all pools, Linux builds");
        expect(table).toContain('aria-label="Details for alex"');
        expect(table.match(/>Suspend<\/button>/g)).toHaveLength(1);
        expect(table.match(/>Remove<\/button>/g)).toHaveLength(1);
        expect(table).toContain("Last admin");
      } else if (id === "requests") {
        expect(table).toContain(">sam<");
        expect(table).toContain('aria-label="Details for sam"');
        expect(table).toContain(">Approve</button>");
        expect(table).toMatch(/class="[^"]*danger[^"]*">Ignore<\/button>/);
      } else if (id === "teams") {
        expect(table).toContain("Builders");
        expect(table).toContain("Deploy (permission set) · Linux builds");
      } else if (id === "permissions") {
        expect(table).toMatch(/data-slot="status-badge"[^>]*>Manage users</);
      } else if (id === "invites") {
        expect(table).toContain("Single-use link");
        expect(table).toContain("Expired");
        expect(table).toMatch(/class="[^"]*danger[^"]*">Revoke<\/button>/);
      } else {
        expect(table).toContain(">alex<");
        expect(table).toContain("Updated grants");
        expect(table).toContain('data-slot="details-sheet-trigger"');
      }
    }
    const renderEditor = (options: typeof pools) =>
      renderToStaticMarkup(
        <AccessEditor
          editor={{ action: "update", user }}
          data={data}
          pools={options}
          cancel={() => {}}
          reject={() => {}}
          save={() => {}}
        />,
      );
    const pending = renderEditor([]);
    expect(pending).toContain('value="linux" selected="">linux</option>');
    expect(pending).not.toMatch(/<input[^>]+name="pool"/);
    const form = renderEditor(pools);
    expect(form).toContain('value="linux" selected="">Linux builds</option>');
    expect(form).not.toContain(">linux</option>");
    expect(form).toContain("Team · Builders");
    expect(form).toContain("Deploy (permission set) · Linux builds");
    expect(form).toContain('value="*" selected="">Installation and all pools');
    expect(form).toContain("Enter pool ID");
    expect(form).toContain("Remove grant");
    expect(form).not.toContain("7251846");
    // Shared card and form layout: one form section, each grant on a nested
    // panel, and Technical details on the shared styled disclosure at the end.
    expect(form.match(/data-slot="form-section"/g)).toHaveLength(1);
    expect(form).toContain(">Direct grants</label>");
    expect(form.match(/data-slot="panel"/g)?.length).toBeGreaterThan(0);
    expect(form).toMatch(
      /data-slot="panel"[\s\S]*Remove grant[\s\S]*Add grant[\s\S]*data-state="closed" data-slot="technical-details"[\s\S]*Technical details[\s\S]*Save direct grants/,
    );
  } finally {
    queries.removeQueries({ queryKey: key });
    queries.setQueryDefaults(key, defaults);
  }
});

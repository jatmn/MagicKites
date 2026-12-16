import { expect, test } from "bun:test";
import {
  combineGrants,
  GitHubGrants,
  type AuthorizationScope,
  type Capability,
} from "./grants.ts";

const pool = (poolId: string): AuthorizationScope => ({ kind: "pool", poolId });
const installation: AuthorizationScope = { kind: "installation" };

const viewerActions: Capability[] = [
  "view-status",
  "view-usage",
  "view-policy",
];
const managerActions: Capability[] = [
  "edit-schedule",
  "edit-scaling-policy",
  "set-manual-override",
  "pause-agent",
  "resume-agent",
  "replace-runner",
  "retire-runner",
  "view-logs",
  "start-pool",
  "stop-pool",
  "set-operating-limit",
  "scale",
  "set-runner-name-pattern",
  "set-runner-resources",
  "approve-github-job",
];
const adminPoolActions: Capability[] = [
  "delete-pool",
  "change-pool-queue",
  "change-agent-token",
  "set-pool-region",
  "change-pool-release",
  "upgrade",
  "rollback",
  "set-capacity-ceiling",
  "edit-budget-policy",
  "raise-budget",
  "release-hold",
  "manage-alerts",
];

test("enforces the full role matrix for an assigned pool", () => {
  const grants = new GitHubGrants(
    "101:read-only:linux,102:manager:linux,103:admin:linux",
  );
  const scope = pool("linux");

  expect(new Set(grants.capabilitiesFor(101, scope))).toEqual(
    new Set(viewerActions),
  );
  expect(new Set(grants.capabilitiesFor(102, scope))).toEqual(
    new Set([...viewerActions, ...managerActions]),
  );
  expect(new Set(grants.capabilitiesFor(103, scope))).toEqual(
    new Set([...viewerActions, ...managerActions, ...adminPoolActions]),
  );
});

test("keeps multiple pool grants exact and rejects cross-pool escalation across roles", () => {
  const grants = new GitHubGrants(
    "101:read-only:linux,101:read-only:macOS,102:manager:linux,103:admin:linux",
  );

  expect(grants.allows(101, "view-usage", pool("macOS"))).toBe(true);
  expect(grants.allows(101, "view-status", pool("macos"))).toBe(false);
  expect(grants.allows(102, "view-logs", pool("macOS"))).toBe(false);
  expect(grants.allows(103, "set-capacity-ceiling", pool("macOS"))).toBe(false);
  expect(grants.capabilitiesFor(103, pool("macOS"))).toEqual([]);
});

test("requires the explicit wildcard for fleet-wide policy and spend", () => {
  const grants = new GitHubGrants(
    "101:admin:linux,101:admin:windows,102:admin:*,103:manager:*,104:read-only:*",
  );
  expect(grants.capabilitiesFor(101, installation)).toEqual([]);
  expect(grants.capabilitiesFor(102, installation)).toEqual([
    "view-usage",
    "view-policy",
    "create-pool",
    "pause-fleet",
    "stop-fleet",
    "set-capacity-ceiling",
    "set-application-quota",
    "edit-budget-policy",
    "raise-budget",
    "release-hold",
    "manage-alerts",
    "manage-users",
  ]);
  expect(grants.capabilitiesFor(103, installation)).toEqual([
    "view-usage",
    "view-policy",
    "pause-fleet",
  ]);
  expect(grants.capabilitiesFor(104, installation)).toEqual([
    "view-usage",
    "view-policy",
  ]);
  expect(grants.allows(102, "delete-pool", pool("another-pool"))).toBe(true);
  expect(grants.allows(102, "create-pool", pool("linux"))).toBe(false);
  expect(grants.allows(102, "set-application-quota", pool("linux"))).toBe(
    false,
  );
  expect(grants.allows(102, "delete-pool", pool("*"))).toBe(false);
  expect(grants.allows(102, "view-status", pool(""))).toBe(false);
  expect(
    grants.allows(102, "view-status", pool(undefined as unknown as string)),
  ).toBe(false);
  expect(grants.allows(102, "toString" as Capability, pool("linux"))).toBe(
    false,
  );
});

test("keys access to the authenticated numeric ID across GitHub login renames", () => {
  const grants = new GitHubGrants("101:manager:linux");
  const original = { id: 101, login: "old-login" };
  const renamed = { id: 101, login: "new-login" };
  const reusedLogin = { id: 102, login: original.login };

  expect(grants.allows(original.id, "scale", pool("linux"))).toBe(true);
  expect(grants.allows(renamed.id, "scale", pool("linux"))).toBe(true);
  expect(grants.allows(reusedLogin.id, "view-status", pool("linux"))).toBe(
    false,
  );
});

test("using current grants reduces or revokes access for an existing session account", () => {
  const session = { accountId: 101 };
  const operator = new GitHubGrants("101:manager:*");
  const restricted = new GitHubGrants("101:read-only:linux");
  const removed = new GitHubGrants("102:manager:linux");

  expect(operator.allows(session.accountId, "scale", pool("linux"))).toBe(true);
  expect(restricted.roleFor(session.accountId)).toBe("read-only");
  expect(restricted.allows(session.accountId, "scale", pool("linux"))).toBe(
    false,
  );
  expect(
    restricted.allows(session.accountId, "view-status", pool("windows")),
  ).toBe(false);
  expect(removed.roleFor(session.accountId)).toBeNull();
  expect(removed.capabilitiesFor(session.accountId, pool("linux"))).toEqual([]);
});

test.each([undefined, "", " \n "])(
  "denies access with an empty allowlist",
  (value) => {
    const grants = new GitHubGrants(value);
    expect(grants.roleFor(101)).toBeNull();
    expect(grants.allows(101, "view-status", pool("linux"))).toBe(false);
    expect(grants.allows(101, "view-policy", installation)).toBe(false);
  },
);

test.each([
  "octocat:manager:linux",
  "0:admin:*",
  "090:admin:*",
  "9e1:admin:*",
  "9007199254740993:admin:*",
  "101:toString:*",
  "101:manager:",
  "101:manager:linux*",
  "101:manager:linux:additional-field",
  "101:manager:linux,",
])("rejects malformed configuration", (value) => {
  expect(() => new GitHubGrants(value)).toThrow(
    "Invalid BK_BUNNY_GRANTS entry",
  );
});

test("rejects conflicting roles for the same account instead of promoting access", () => {
  expect(() => new GitHubGrants("101:read-only:linux,101:admin:*")).toThrow(
    "Conflicting role",
  );
});

test("memoizes frozen grant summaries for configured accounts and returns null for unknown IDs", () => {
  const grants = new GitHubGrants(
    "101:manager:linux,101:manager:macOS,102:admin:*",
  );
  const first = grants.summarize(101);
  const second = grants.summarize(101);
  expect(first).not.toBeNull();
  expect(second).toBe(first);
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen(first!.pools)).toBe(true);
  expect(Object.isFrozen(first!.capabilities)).toBe(true);
  expect(Object.isFrozen(first!.capabilities.pool)).toBe(true);
  expect(Object.isFrozen(first!.capabilities.installation)).toBe(true);
  expect(first).toEqual({
    role: "manager",
    pools: ["linux", "macOS"],
    capabilities: {
      pool: [...viewerActions, ...managerActions],
      installation: [],
    },
  });

  const adminSummary = grants.summarize(102);
  expect(adminSummary).toBe(grants.summarize(102));
  expect(adminSummary?.pools).toBe("*");
  expect(grants.summarize(999_999)).toBeNull();
  expect(grants.hasInstallationAdmin()).toBe(true);
  expect(new GitHubGrants("101:admin:linux").hasInstallationAdmin()).toBe(
    false,
  );
  expect(new GitHubGrants("").hasInstallationAdmin()).toBe(false);
});

test("uniform built-in grants keep their role label and mixed grants retain exact scopes", () => {
  const admin = combineGrants(null, [{ role: "admin", pool: "*" }], []);
  expect(admin).toEqual(new GitHubGrants("101:admin:*").summarize(101));
  const base = new GitHubGrants("101:manager:linux").summarize(101);
  const team = combineGrants(base, [{ role: "manager", pool: "mac" }], []);
  expect(team).toEqual(
    new GitHubGrants("101:manager:linux,101:manager:mac").summarize(101),
  );
  const mixed = combineGrants(base, [{ role: "read-only", pool: "mac" }], []);
  expect(mixed?.scopes?.scale).toEqual(["linux"]);
  expect(mixed?.pools).toEqual(["linux", "mac"]);
});

test("explicit permission sets can delegate individual budget actions within one pool", () => {
  const grants = new GitHubGrants("");
  const grant = combineGrants(
    null,
    [{ role: "Budget", pool: "linux" }],
    [
      {
        name: "Budget",
        capabilities: ["raise-budget", "release-hold", "manage-alerts"],
      },
    ],
  )!;
  const principal = { githubUserId: 101, grant };
  for (const action of [
    "raise-budget",
    "release-hold",
    "manage-alerts",
  ] as const) {
    expect(grants.allows(principal, action, pool("linux"))).toBe(true);
    expect(grants.allows(principal, action, pool("mac"))).toBe(false);
    expect(grants.allows(principal, action, installation)).toBe(false);
  }
  expect(grants.allows(principal, "delete-pool", pool("linux"))).toBe(false);
});

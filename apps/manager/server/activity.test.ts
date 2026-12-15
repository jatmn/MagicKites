import { expect, test } from "bun:test";
import { computeAlerts, createActivityRoutes } from "./activity.ts";
import { GitHubGrants } from "../auth/grants.ts";
import type { PoolSnapshot } from "../fleet/routes.ts";

const now = 1_800_000_000_000;

function pod(overrides: Record<string, unknown> = {}) {
  return {
    id: "pod-1", region: "DE", firstSeenAt: null, status: "Running",
    containers: [{ id: "c", name: "runner", ready: true, restarts: 0, exitCode: null }],
    agent: { id: "a", name: "ci-01", connection: "connected" as const, activity: "idle" as const, paused: false, job: null },
    cpuCores: 0, cpuLimitCores: 1, ramBytes: 0, ramLimitBytes: 1, ephemeralBytes: 10, ephemeralLimitBytes: 100, egressBytesPerSecond: null,
    ...overrides,
  };
}

function pool(pods: unknown[], overrides: Partial<PoolSnapshot> = {}, state = "ready"): PoolSnapshot {
  return {
    id: "pool-a", name: "Linux", queue: "ci", region: "DE", desired: 1, inFlight: 1, lastObservedAt: now,
    queueAgents: null, current: { runners: [{ id: "runner-a", name: "ci-01", state, release: "0.1.0", digest: null, pods: pods as never }] },
    ...overrides,
  };
}

const healthy = { heartbeatAt: now - 30_000, overdue: [], registration: [], quotaHold: false, databaseBytes: 1_000_000 };

test("a healthy fleet raises no alerts", () => {
  expect(computeAlerts({ pools: [pool([pod()])], facts: healthy, budgets: [], now })).toEqual([]);
});

test("pod, agent and observation trouble each raise their alert", () => {
  const alerts = computeAlerts({
    pools: [
      pool([
        pod({ status: "Failed" }),
        pod({ id: "pod-2", containers: [{ id: "c", name: "runner", ready: false, restarts: 2, exitCode: 1 }] }),
        pod({ id: "pod-3", ephemeralBytes: 90 }),
        pod({ id: "pod-4", agent: "unknown" }),
        pod({ id: "pod-5", agent: { id: "a", name: "ci-01", connection: "offline", activity: "unknown", paused: null, job: null } }),
        pod({ id: "pod-6", containers: [{ id: "c", name: "runner", ready: true, restarts: 3, exitCode: 0 }] }),
      ]),
      pool([], { id: "pool-b", name: "Mac", current: null }),
      pool([pod()], { id: "pool-c", name: "Win", lastObservedAt: now - 10 * 60_000 }),
      // Buildkite can't be read for this pool: one alert for the pool, none per pod.
      pool([pod({ id: "pod-7", agent: "unknown" })], { id: "pool-d", name: "Arm" }),
    ],
    facts: { heartbeatAt: now - 10 * 60_000, overdue: [{ id: "op", poolId: "pool-a", kind: "scale", deadline: now - 30 * 60_000 }], registration: [], quotaHold: true, databaseBytes: 800 * 1024 ** 2 },
    budgets: [],
    now,
  });
  expect(alerts.map(({ kind, poolId, podId }) => [kind, poolId ?? null, podId ?? null])).toEqual([
    ["heartbeat-late", null, null],
    ["quota-hold", null, null],
    ["operation-overdue", "pool-a", null],
    ["database-size", null, null],
    ["pod-failing", "pool-a", "pod-1"],
    ["container-restarts", "pool-a", "pod-2"],
    ["storage-high", "pool-a", "pod-3"],
    ["unregistered-pod", "pool-a", "pod-4"],
    ["agent-disconnected", "pool-a", "pod-5"],
    ["container-restarts", "pool-a", "pod-6"],
    ["provider-stale", "pool-b", null],
    ["provider-stale", "pool-c", null],
    ["agents-unknown", "pool-d", null],
  ]);
});

test("a queue read that finds no agent for a ready pod flags the pod; a failed read flags the pool", () => {
  const read = pool([pod({ agent: "unknown" })]);
  const empty = { ...read, current: { ...read.current!, agentsReadable: true } };
  const failed = { ...read, current: { ...read.current!, agentsReadable: false } };
  expect(computeAlerts({ pools: [empty], facts: healthy, budgets: [], now }).map(({ kind }) => kind)).toEqual(["unregistered-pod"]);
  expect(computeAlerts({ pools: [failed], facts: healthy, budgets: [], now }).map(({ kind }) => kind)).toEqual(["agents-unknown"]);
});

test("registration verification problems surface even without a completed Bunny observation", () => {
  const starting = pool([], { current: null }, "starting");
  const registration = [
    { poolId: "pool-a", runnerId: "runner-a", runnerName: "ci-01", outcome: "registration-unknown-forbidden" },
    { poolId: "pool-a", runnerId: "runner-b", runnerName: "ci-02", outcome: "registration-timeout" },
  ];
  const alerts = computeAlerts({ pools: [starting], facts: { ...healthy, registration }, budgets: [], now });
  expect(alerts).toContainEqual(expect.objectContaining({
    kind: "registration-read-failed", runnerId: "runner-a", message: "Buildkite could not be read while verifying ci-01 (forbidden).",
  }));
  expect(alerts).toContainEqual(expect.objectContaining({
    kind: "registration-timeout", runnerId: "runner-b", message: "ci-02 did not verify its Buildkite registration within 15 minutes.",
  }));
});

test("a pod claimed by two registrations is flagged as ambiguous, not as having no agent", () => {
  const read = pool([pod({ agent: "unknown", agentAmbiguous: true })]);
  const claimed = { ...read, current: { ...read.current!, agentsReadable: true } };
  expect(computeAlerts({ pools: [claimed], facts: healthy, budgets: [], now }).map(({ kind }) => kind)).toEqual(["agent-ambiguous"]);
});

test("pods of runners being created or retired, and one old restart, raise nothing", () => {
  const starting = pool([pod({ status: "Pending", agent: "unknown" }), pod({ id: "pod-2" })], {}, "starting");
  const once = pool([pod({ containers: [{ id: "c", name: "runner", ready: true, restarts: 1, exitCode: 0 }] })]);
  expect(computeAlerts({ pools: [starting, once], facts: healthy, budgets: [], now })).toEqual([]);
});

test("budget holds and warnings raise alerts for the scopes given", () => {
  const base = {
    scope: { kind: "pool" as const, id: "pool-a" }, holdGeneration: 0, evaluatedAt: now, version: 1, reservedMicrodollars: 0,
    policy: { revision: 1, mode: "block" as const, limitMicrodollars: 1_000, reserveMicrodollars: 0, warningMicrodollars: 500, runnerAllowanceMicrodollars: 0, actorId: "1", changedAt: 0 },
    usage: { periodStartMs: Date.UTC(2027, 0, 1), coveredThroughMs: now, spendMicrodollars: 600, complete: true, source: "validated-estimate" as const },
  };
  const hold = { mode: "shutdown" as const, latchedAtMs: now, periodStartMs: 0, policyRevision: 1, reason: "exhausted" as const, spendMicrodollars: 1, coveredThroughMs: now };
  const stale = { ...base, scope: { kind: "pool" as const, id: "pool-b" }, hold: null, usage: { ...base.usage, coveredThroughMs: now - 60 * 60_000 } };
  const alerts = computeAlerts({ pools: [], facts: healthy, budgets: [{ ...base, hold: null }, { ...base, scope: { kind: "fleet", id: "*" }, hold }, stale], now });
  expect(alerts.map(({ kind, severity }) => [kind, severity])).toEqual([["budget-warning", "warning"], ["budget-hold", "critical"], ["budget-usage-stale", "warning"]]);
  expect(alerts[1]!.message).toContain("drained to zero");
});

test("the alerts request answers within its budget even when the session lookup is slow", async () => {
  const route = createActivityRoutes({
    readPrincipal: () => new Promise(() => {}), grants: new GitHubGrants("1234:read-only:*"),
    store: { runBatch: () => new Promise(() => {}) } as never, readPools: async () => [], bunny: { getLogs: async () => ({ items: [], nextOffset: null }) },
    alertsBudgetMs: 50,
  });
  const started = Date.now();
  const response = await route(new Request("https://ci-admin.example.test/v1/alerts"));
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("5");
  expect(Date.now() - started).toBeLessThan(1_000);
});

test("a stalled budget read leaves time to return the other alerts", async () => {
  const route = createActivityRoutes({
    readPrincipal: async () => ({ githubUserId: 1234, login: "reader", role: "read-only" }),
    grants: new GitHubGrants("1234:read-only:pool-a"),
    store: {
      runBatch: async (statements) => statements.some(({ sql }) => sql.includes("FROM s LEFT JOIN budget_state"))
        ? new Promise(() => {}) : statements.map(() => []),
    },
    readPools: async () => [pool([], { current: null })],
    bunny: { getLogs: async () => ({ items: [], nextOffset: null }) },
    alertsBudgetMs: 100,
  });
  const response = await route(new Request("https://ci-admin.example.test/v1/alerts"));
  expect(response.status).toBe(200);
  expect((await response.json()).alerts).toContainEqual(expect.objectContaining({ kind: "provider-stale", poolId: "pool-a" }));
});

test("caches databaseBytes for 5 minutes and shares 5s scoped activity/alerts queries without cross-grant leakage", async () => {
  let clock = now;
  let pragmaReads = 0;
  let activityReads = 0;
  let alertsReads = 0;
  const principals: Record<string, { githubUserId: number; login: string; role: "read-only" | "manager" | "admin" }> = {
    a1: { githubUserId: 1001, login: "alice", role: "read-only" },
    a2: { githubUserId: 1002, login: "bob", role: "read-only" },
    b1: { githubUserId: 2001, login: "carol", role: "read-only" },
    mgr: { githubUserId: 3001, login: "dave", role: "manager" },
  };
  const route = createActivityRoutes({
    now: () => clock,
    readPrincipal: async (req) => principals[req.headers.get("x-user") ?? ""] ?? null,
    grants: new GitHubGrants("1001:read-only:pool-a,1002:read-only:pool-a,2001:read-only:pool-b,3001:manager:pool-a"),
    store: {
      runBatch: async (statements) => {
        if (statements.some(({ sql }) => sql.includes("pragma_page_count"))) {
          pragmaReads++;
          return [[{ bytes: 2_000_000 }]];
        }
        if (statements.some(({ sql }) => sql.includes("WITH candidates (id)"))) {
          activityReads++;
        }
        if (statements.some(({ sql }) => sql.includes("manager_lease"))) {
          alertsReads++;
        }
        return statements.map(() => []);
      },
    },
    readPools: async (scope) => {
      const ids = "allPools" in scope ? ["pool-a", "pool-b"] : scope.poolIds;
      return ids.map((id) => pool([pod()], { id, name: id }));
    },
    bunny: { getLogs: async () => ({ items: [], nextOffset: null }) },
  });

  const req = (path: string, user: string) => route(new Request(`https://ci-admin.example.test${path}`, { headers: { "x-user": user } }));

  // Two different users with the exact same grant share one DB read, but each receives their own githubUserId.
  const [act1, act2] = await Promise.all([req("/v1/activity", "a1"), req("/v1/activity", "a2")]);
  expect((await act1.json()).access).toEqual({ githubUserId: 1001, pools: ["pool-a"] });
  expect((await act2.json()).access).toEqual({ githubUserId: 1002, pools: ["pool-a"] });
  expect(activityReads).toBe(1);

  // Different pool scope or different role/capabilities never reuse the cached entry.
  expect((await (await req("/v1/activity", "b1")).json()).access).toEqual({ githubUserId: 2001, pools: ["pool-b"] });
  expect((await (await req("/v1/activity", "mgr")).json()).access).toEqual({ githubUserId: 3001, pools: ["pool-a"] });
  expect(activityReads).toBe(3);

  // Alerts also share 5s cache for identical scope and reuse databaseBytes across scopes for 5 minutes.
  await Promise.all([req("/v1/alerts", "a1"), req("/v1/alerts", "a2")]);
  expect(alertsReads).toBe(1);
  expect(pragmaReads).toBe(1);

  // After 6s, alerts cache expires, but databaseBytes is still cached (5 min TTL).
  clock += 6_000;
  await req("/v1/alerts", "a1");
  expect(alertsReads).toBe(2);
  expect(pragmaReads).toBe(1);

  // After 5 more minutes, databaseBytes refreshes once.
  clock += 5 * 60_000;
  await req("/v1/alerts", "a1");
  expect(alertsReads).toBe(3);
  expect(pragmaReads).toBe(2);
});

test("invalidate() mid-flight prevents pre-mutation activity and alerts reads from populating the cache", async () => {
  let activityReads = 0;
  let alertsReads = 0;
  const activityGate = Promise.withResolvers<void>();
  const alertsGate = Promise.withResolvers<void>();
  const route = createActivityRoutes({
    now: () => now,
    readPrincipal: async () => ({ githubUserId: 1001, login: "alice", role: "read-only" }),
    grants: new GitHubGrants("1001:read-only:pool-a"),
    store: {
      runBatch: async (statements) => {
        if (statements.some(({ sql }) => sql.includes("WITH candidates (id)"))) {
          const call = ++activityReads;
          if (call === 1) await activityGate.promise;
        }
        if (statements.some(({ sql }) => sql.includes("manager_lease"))) {
          const call = ++alertsReads;
          if (call === 1) await alertsGate.promise;
        }
        return statements.map(() => []);
      },
    },
    readPools: async () => [pool([pod()], { id: "pool-a", name: "pool-a" })],
    bunny: { getLogs: async () => ({ items: [], nextOffset: null }) },
  });

  const firstActivity = route(new Request("https://ci-admin.example.test/v1/activity"));
  const firstAlerts = route(new Request("https://ci-admin.example.test/v1/alerts"));
  await Promise.resolve();
  await Promise.resolve();

  // Mutation happens while the first reads are still in flight.
  route.invalidate();
  activityGate.resolve();
  alertsGate.resolve();
  expect((await firstActivity).status).toBe(200);
  expect((await firstAlerts).status).toBe(200);

  // Subsequent reads must NOT get stale pre-mutation cached entries.
  expect((await route(new Request("https://ci-admin.example.test/v1/activity"))).status).toBe(200);
  expect((await route(new Request("https://ci-admin.example.test/v1/alerts"))).status).toBe(200);
  expect(activityReads).toBe(2);
  expect(alertsReads).toBe(2);
});

test("does not cache a failed null databaseBytes read for 5 minutes", async () => {
  let clock = now;
  let pragmaCalls = 0;
  let failPragma = true;
  const route = createActivityRoutes({
    now: () => clock,
    readPrincipal: async () => ({ githubUserId: 1001, login: "alice", role: "read-only" }),
    grants: new GitHubGrants("1001:read-only:pool-a"),
    store: {
      runBatch: async (statements) => {
        if (statements.some(({ sql }) => sql.includes("pragma_page_count"))) {
          pragmaCalls++;
          if (failPragma) throw new Error("transient pragma error");
          return [[{ bytes: 800 * 1024 ** 2 }]];
        }
        return statements.map(() => []);
      },
    },
    readPools: async () => [pool([pod()], { id: "pool-a", name: "pool-a" })],
    bunny: { getLogs: async () => ({ items: [], nextOffset: null }) },
  });

  const first = await (await route(new Request("https://ci-admin.example.test/v1/alerts"))).json();
  expect(first.alerts).not.toContainEqual(expect.objectContaining({ kind: "database-size" }));
  expect(pragmaCalls).toBe(1);

  // After the 5s alerts cache expires, the failed null databaseBytes must retry rather than stay cached for 5 minutes.
  failPragma = false;
  clock += 6_000;
  const second = await (await route(new Request("https://ci-admin.example.test/v1/alerts"))).json();
  expect(second.alerts).toContainEqual(expect.objectContaining({ kind: "database-size" }));
  expect(pragmaCalls).toBe(2);

  // Once a non-null reading succeeds, it is cached for 5 minutes.
  clock += 6_000;
  await route(new Request("https://ci-admin.example.test/v1/alerts"));
  expect(pragmaCalls).toBe(2);
});

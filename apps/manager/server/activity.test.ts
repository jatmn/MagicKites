import { createApiUsage } from "../../../packages/control/store/api-usage.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteControlStore } from "../../../packages/control/store/sqlite.ts";
import { computeAlerts, createActivityRoutes } from "./activity.ts";
import { GitHubGrants } from "../auth/grants.ts";
import type { PoolSnapshot } from "../fleet/routes.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

const now = 1_800_000_000_000;

function pod(overrides: Record<string, unknown> = {}) {
  return {
    id: "pod-1",
    region: "DE",
    firstSeenAt: null,
    status: "Running",
    containers: [
      { id: "c", name: "runner", ready: true, restarts: 0, exitCode: null },
    ],
    agent: {
      id: "a",
      name: "ci-01",
      connection: "connected" as const,
      activity: "idle" as const,
      paused: false,
      job: null,
    },
    cpuCores: 0,
    cpuLimitCores: 1,
    ramBytes: 0,
    ramLimitBytes: 1,
    ephemeralBytes: 10,
    ephemeralLimitBytes: 100,
    egressBytesPerSecond: null,
    ...overrides,
  };
}

function pool(
  pods: unknown[],
  overrides: Partial<PoolSnapshot> = {},
  state = "ready",
): PoolSnapshot {
  return {
    id: "pool-a",
    name: "Linux",
    queue: "ci",
    region: "DE",
    desired: 1,
    inFlight: 1,
    lastObservedAt: now,
    queueAgents: null,
    current: {
      runners: [
        {
          id: "runner-a",
          name: "ci-01",
          state,
          release: "0.1.0",
          digest: null,
          pods: pods as never,
        },
      ],
    },
    ...overrides,
  };
}

const healthy = {
  heartbeatAt: now - 30_000,
  overdue: [],
  registration: [],
  quotaHold: false,
  databaseBytes: 1_000_000,
};

test("a healthy fleet raises no alerts", () => {
  expect(
    computeAlerts({ pools: [pool([pod()])], facts: healthy, budgets: [], now }),
  ).toEqual([]);
});

test("pod, agent and observation trouble each raise their alert", () => {
  const alerts = computeAlerts({
    pools: [
      pool([
        pod({ status: "Failed" }),
        pod({
          id: "pod-2",
          containers: [
            { id: "c", name: "runner", ready: false, restarts: 2, exitCode: 1 },
          ],
        }),
        pod({ id: "pod-3", ephemeralBytes: 90 }),
        pod({ id: "pod-4", agent: "unknown" }),
        pod({
          id: "pod-5",
          agent: {
            id: "a",
            name: "ci-01",
            connection: "offline",
            activity: "unknown",
            paused: null,
            job: null,
          },
        }),
        pod({
          id: "pod-6",
          containers: [
            { id: "c", name: "runner", ready: true, restarts: 3, exitCode: 0 },
          ],
        }),
      ]),
      pool([], { id: "pool-b", name: "Mac", current: null }),
      pool([pod()], {
        id: "pool-c",
        name: "Win",
        lastObservedAt: now - 10 * 60_000,
      }),
      // Buildkite can't be read for this pool: one alert for the pool, none per pod.
      pool([pod({ id: "pod-7", agent: "unknown" })], {
        id: "pool-d",
        name: "Arm",
      }),
    ],
    facts: {
      heartbeatAt: now - 10 * 60_000,
      overdue: [
        {
          id: "op",
          poolId: "pool-a",
          kind: "scale",
          deadline: now - 30 * 60_000,
        },
      ],
      registration: [],
      quotaHold: true,
      databaseBytes: 800 * 1024 ** 2,
    },
    budgets: [],
    now,
  });
  expect(
    alerts.map(({ kind, poolId, podId }) => [
      kind,
      poolId ?? null,
      podId ?? null,
    ]),
  ).toEqual([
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
  const empty = {
    ...read,
    current: { ...read.current!, agentsReadable: true },
  };
  const failed = {
    ...read,
    current: { ...read.current!, agentsReadable: false },
  };
  expect(
    computeAlerts({ pools: [empty], facts: healthy, budgets: [], now }).map(
      ({ kind }) => kind,
    ),
  ).toEqual(["unregistered-pod"]);
  expect(
    computeAlerts({ pools: [failed], facts: healthy, budgets: [], now }).map(
      ({ kind }) => kind,
    ),
  ).toEqual(["agents-unknown"]);
});

test("registration verification problems surface even without a completed Bunny observation", () => {
  const starting = pool([], { current: null }, "starting");
  const registration = [
    {
      poolId: "pool-a",
      runnerId: "runner-a",
      runnerName: "ci-01",
      outcome: "registration-unknown-forbidden",
    },
    {
      poolId: "pool-a",
      runnerId: "runner-b",
      runnerName: "ci-02",
      outcome: "registration-timeout",
    },
  ];
  const alerts = computeAlerts({
    pools: [starting],
    facts: { ...healthy, registration },
    budgets: [],
    now,
  });
  expect(alerts).toContainEqual(
    expect.objectContaining({
      kind: "registration-read-failed",
      runnerId: "runner-a",
      message: "Couldn't check Buildkite while verifying ci-01.",
    }),
  );
  expect(alerts).toContainEqual(
    expect.objectContaining({
      kind: "registration-timeout",
      runnerId: "runner-b",
      message: "ci-02 didn't connect to Buildkite within 15 minutes.",
    }),
  );
});

test("distinguishes pod-evicted, unready extra containers, 80%/90% storage severity, and over-limit saved pools in alerts", () => {
  const alerts = computeAlerts({
    pools: [
      pool(
        [
          pod({ id: "pod-evicted", status: "Evicted", ephemeralBytes: 95 }),
          pod({ id: "pod-warn-disk", ephemeralBytes: 85 }),
          pod({
            id: "pod-sidecar-down",
            containers: [
              {
                id: "c1",
                name: "runner",
                ready: true,
                restarts: 0,
                exitCode: null,
              },
              {
                id: "c2",
                name: "postgres",
                status: "CrashLoopBackOff",
                ready: false,
                restarts: 2,
                exitCode: 1,
              },
            ],
          }),
        ],
        {
          resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
          runnerResources: {
            limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
            overrides: [],
          },
        },
      ),
    ],
    facts: healthy,
    budgets: [],
    podCeiling: { cpuMillis: 1_000, memoryBytes: 4 * 2 ** 30 },
    now,
  });

  expect(alerts).toContainEqual(
    expect.objectContaining({
      kind: "pod-limits-exceeded",
      severity: "critical",
      poolId: "pool-a",
    }),
  );
  expect(alerts).toContainEqual(
    expect.objectContaining({
      kind: "pod-evicted",
      severity: "critical",
      podId: "pod-evicted",
    }),
  );
  expect(alerts).toContainEqual(
    expect.objectContaining({
      kind: "storage-high",
      severity: "critical",
      podId: "pod-evicted",
    }),
  );
  expect(alerts).toContainEqual(
    expect.objectContaining({
      kind: "storage-high",
      severity: "warning",
      podId: "pod-warn-disk",
    }),
  );
  expect(alerts).toContainEqual(
    expect.objectContaining({
      kind: "container-unhealthy",
      severity: "critical",
      podId: "pod-sidecar-down",
    }),
  );

  // Multi-service pods clearly qualify Bunny's single per-pod disk figure in 80%/90% alerts.
  const multiServiceAlerts = computeAlerts({
    pools: [
      pool([
        pod({
          id: "pod-multi-warn",
          ephemeralBytes: 85,
          containers: [
            {
              id: "c1",
              name: "runner",
              ready: true,
              restarts: 0,
              exitCode: null,
            },
            {
              id: "c2",
              name: "postgres",
              ready: true,
              restarts: 0,
              exitCode: null,
            },
          ],
        }),
        pod({
          id: "pod-multi-crit",
          ephemeralBytes: 92,
          containers: [
            {
              id: "c1",
              name: "runner",
              ready: true,
              restarts: 0,
              exitCode: null,
            },
            {
              id: "c2",
              name: "redis",
              ready: true,
              restarts: 0,
              exitCode: null,
            },
          ],
        }),
      ]),
    ],
    facts: healthy,
    budgets: [],
    now,
  });
  expect(multiServiceAlerts).toContainEqual(
    expect.objectContaining({
      kind: "storage-high",
      severity: "warning",
      podId: "pod-multi-warn",
      message:
        "ci-01 has used over 80% (85%) of its temporary disk (Bunny figure — not the sum of all services).",
    }),
  );
  expect(multiServiceAlerts).toContainEqual(
    expect.objectContaining({
      kind: "storage-high",
      severity: "critical",
      podId: "pod-multi-crit",
      message:
        "ci-01 has used 92% of its temporary disk (Bunny figure — not the sum of all services) (90% or more); pause and replace it soon.",
    }),
  );
});

test("a pod claimed by two registrations is flagged as ambiguous, not as having no agent", () => {
  const read = pool([pod({ agent: "unknown", agentAmbiguous: true })]);
  const claimed = {
    ...read,
    current: { ...read.current!, agentsReadable: true },
  };
  expect(
    computeAlerts({ pools: [claimed], facts: healthy, budgets: [], now }).map(
      ({ kind }) => kind,
    ),
  ).toEqual(["agent-ambiguous"]);
});

test("pods of runners being created or retired, and one old restart, raise nothing", () => {
  const starting = pool(
    [pod({ status: "Pending", agent: "unknown" }), pod({ id: "pod-2" })],
    {},
    "starting",
  );
  const once = pool([
    pod({
      containers: [
        { id: "c", name: "runner", ready: true, restarts: 1, exitCode: 0 },
      ],
    }),
  ]);
  expect(
    computeAlerts({
      pools: [starting, once],
      facts: healthy,
      budgets: [],
      now,
    }),
  ).toEqual([]);
});

test("budget holds and warnings raise alerts for the scopes given", () => {
  const base = {
    scope: { kind: "pool" as const, id: "pool-a" },
    holdGeneration: 0,
    evaluatedAt: now,
    version: 1,
    reservedMicrodollars: 0,
    policy: {
      revision: 1,
      mode: "block" as const,
      limitMicrodollars: 1_000,
      reserveMicrodollars: 0,
      warningMicrodollars: 500,
      runnerAllowanceMicrodollars: 0,
      actorId: "1",
      changedAt: 0,
    },
    usage: {
      periodStartMs: Date.UTC(2027, 0, 1),
      coveredThroughMs: now,
      spendMicrodollars: 600,
      complete: true,
      source: "validated-estimate" as const,
    },
  };
  const hold = {
    mode: "shutdown" as const,
    latchedAtMs: now,
    periodStartMs: 0,
    policyRevision: 1,
    reason: "exhausted" as const,
    spendMicrodollars: 1,
    coveredThroughMs: now,
  };
  const stale = {
    ...base,
    scope: { kind: "pool" as const, id: "pool-b" },
    hold: null,
    usage: { ...base.usage, coveredThroughMs: now - 60 * 60_000 },
  };
  const alerts = computeAlerts({
    pools: [],
    facts: healthy,
    budgets: [
      { ...base, hold: null },
      { ...base, scope: { kind: "fleet", id: "*" }, hold },
      stale,
    ],
    now,
  });
  expect(alerts.map(({ kind, severity }) => [kind, severity])).toEqual([
    ["budget-warning", "warning"],
    ["budget-hold", "critical"],
    ["budget-usage-stale", "warning"],
  ]);
  expect(alerts[1]!.message).toContain("runners are shutting down");
});

test("the alerts request answers within its budget even when the session lookup is slow", async () => {
  const route = createActivityRoutes({
    readPrincipal: () => new Promise(() => {}),
    grants: new GitHubGrants("1234:read-only:*"),
    store: { runBatch: () => new Promise(() => {}) } as never,
    readPools: async () => [],
    bunny: { getLogs: async () => ({ items: [], nextOffset: null }) },
    alertsBudgetMs: 50,
  });
  const started = Date.now();
  const response = await route(
    new Request("https://ci-admin.example.test/v1/alerts"),
  );
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("5");
  expect(Date.now() - started).toBeLessThan(1_000);
});

test("a stalled budget read leaves time to return the other alerts", async () => {
  const route = createActivityRoutes({
    readPrincipal: async () => ({
      githubUserId: 1234,
      login: "reader",
      role: "read-only",
    }),
    grants: new GitHubGrants("1234:read-only:pool-a"),
    store: {
      runBatch: async (statements) =>
        statements.some(({ sql }) =>
          sql.includes("FROM s LEFT JOIN budget_state"),
        )
          ? new Promise(() => {})
          : statements.map(() => []),
    },
    readPools: async () => [pool([], { current: null })],
    bunny: { getLogs: async () => ({ items: [], nextOffset: null }) },
    alertsBudgetMs: 100,
  });
  const response = await route(
    new Request("https://ci-admin.example.test/v1/alerts"),
  );
  expect(response.status).toBe(200);
  expect((await response.json()).alerts).toContainEqual(
    expect.objectContaining({ kind: "provider-stale", poolId: "pool-a" }),
  );
});

test("caches databaseBytes for 5 minutes and shares 5s scoped activity/alerts queries without cross-grant leakage", async () => {
  let clock = now;
  let pragmaReads = 0;
  let activityReads = 0;
  let alertsReads = 0;
  const principals: Record<
    string,
    {
      githubUserId: number;
      login: string;
      role: "read-only" | "manager" | "admin";
    }
  > = {
    a1: { githubUserId: 1001, login: "alice", role: "read-only" },
    a2: { githubUserId: 1002, login: "bob", role: "read-only" },
    b1: { githubUserId: 2001, login: "carol", role: "read-only" },
    mgr: { githubUserId: 3001, login: "dave", role: "manager" },
  };
  const route = createActivityRoutes({
    now: () => clock,
    readPrincipal: async (req) =>
      principals[req.headers.get("x-user") ?? ""] ?? null,
    grants: new GitHubGrants(
      "1001:read-only:pool-a,1002:read-only:pool-a,2001:read-only:pool-b,3001:manager:pool-a",
    ),
    store: {
      runBatch: async (statements) => {
        if (statements.some(({ sql }) => sql.includes("pragma_page_count"))) {
          pragmaReads++;
          return [[{ bytes: 2_000_000 }]];
        }
        if (
          statements.some(({ sql }) => sql.includes("WITH candidates (id)"))
        ) {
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

  const req = (path: string, user: string) =>
    route(
      new Request(`https://ci-admin.example.test${path}`, {
        headers: { "x-user": user },
      }),
    );

  // Two different users with the exact same grant share one DB read, but each receives their own githubUserId.
  const [act1, act2] = await Promise.all([
    req("/v1/activity", "a1"),
    req("/v1/activity", "a2"),
  ]);
  expect((await act1.json()).access).toEqual({
    githubUserId: 1001,
    pools: ["pool-a"],
  });
  expect((await act2.json()).access).toEqual({
    githubUserId: 1002,
    pools: ["pool-a"],
  });
  expect(activityReads).toBe(1);

  // Different pool scope or different role/capabilities never reuse the cached entry.
  expect((await (await req("/v1/activity", "b1")).json()).access).toEqual({
    githubUserId: 2001,
    pools: ["pool-b"],
  });
  expect((await (await req("/v1/activity", "mgr")).json()).access).toEqual({
    githubUserId: 3001,
    pools: ["pool-a"],
  });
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
    readPrincipal: async () => ({
      githubUserId: 1001,
      login: "alice",
      role: "read-only",
    }),
    grants: new GitHubGrants("1001:read-only:pool-a"),
    store: {
      runBatch: async (statements) => {
        if (
          statements.some(({ sql }) => sql.includes("WITH candidates (id)"))
        ) {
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

  const firstActivity = route(
    new Request("https://ci-admin.example.test/v1/activity"),
  );
  const firstAlerts = route(
    new Request("https://ci-admin.example.test/v1/alerts"),
  );
  await Promise.resolve();
  await Promise.resolve();

  // Mutation happens while the first reads are still in flight.
  route.invalidate();
  activityGate.resolve();
  alertsGate.resolve();
  expect((await firstActivity).status).toBe(200);
  expect((await firstAlerts).status).toBe(200);

  // Subsequent reads must NOT get stale pre-mutation cached entries.
  expect(
    (await route(new Request("https://ci-admin.example.test/v1/activity")))
      .status,
  ).toBe(200);
  expect(
    (await route(new Request("https://ci-admin.example.test/v1/alerts")))
      .status,
  ).toBe(200);
  expect(activityReads).toBe(2);
  expect(alertsReads).toBe(2);
});

test("does not cache a failed null databaseBytes read for 5 minutes", async () => {
  let clock = now;
  let pragmaCalls = 0;
  let failPragma = true;
  const route = createActivityRoutes({
    now: () => clock,
    readPrincipal: async () => ({
      githubUserId: 1001,
      login: "alice",
      role: "read-only",
    }),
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

  const first = await (
    await route(new Request("https://ci-admin.example.test/v1/alerts"))
  ).json();
  expect(first.alerts).not.toContainEqual(
    expect.objectContaining({ kind: "database-size" }),
  );
  expect(pragmaCalls).toBe(1);

  // After the 5s alerts cache expires, the failed null databaseBytes must retry rather than stay cached for 5 minutes.
  failPragma = false;
  clock += 6_000;
  const second = await (
    await route(new Request("https://ci-admin.example.test/v1/alerts"))
  ).json();
  expect(second.alerts).toContainEqual(
    expect.objectContaining({ kind: "database-size" }),
  );
  expect(pragmaCalls).toBe(2);

  // Once a non-null reading succeeds, it is cached for 5 minutes.
  clock += 6_000;
  await route(new Request("https://ci-admin.example.test/v1/alerts"));
  expect(pragmaCalls).toBe(2);
});

test("computeAlerts deduplicates identical conditions, provides contextual links, and downgrades stopped-pool warnings to info", () => {
  const alerts = computeAlerts({
    pools: [
      pool([], {
        id: "pool-off",
        name: "Stopped Pool",
        inFlight: 0,
        power: { off: true, remaining: 0 },
        control: {
          policyNotice: { at: now, issues: ["missing-scaling-policy"] },
        },
        current: null,
      }),
      pool([], {
        id: "pool-on",
        name: "Active Pool",
        control: {
          policyNotice: { at: now, issues: ["missing-scaling-policy"] },
        },
      }),
    ],
    facts: {
      ...healthy,
      overdue: [
        {
          id: "op-1",
          poolId: "pool-on",
          kind: "scale",
          deadline: now - 20 * 60_000,
        },
        {
          id: "op-2",
          poolId: "pool-on",
          kind: "scale",
          deadline: now - 25 * 60_000,
        },
      ],
    },
    budgets: [],
    now,
  });

  // Two overdue scale operations on pool-on collapse into a single deduplicated alert with count 2.
  const overdue = alerts.filter(({ kind }) => kind === "operation-overdue");
  expect(overdue).toHaveLength(1);
  expect(overdue[0]).toMatchObject({
    key: "operation-overdue:pool-on:scale",
    count: 2,
    poolId: "pool-on",
    poolName: "Active Pool",
    link: "#/pools/pool-on",
  });

  // Stopped pool scaling-paused and provider-stale alerts are downgraded to info; active pool remains warning.
  expect(
    alerts.find(({ key }) => key === "scaling-paused:pool-off"),
  ).toMatchObject({
    severity: "info",
    poolId: "pool-off",
    poolName: "Stopped Pool",
    link: "#/pools/pool-off",
  });
  expect(
    alerts.find(({ key }) => key === "provider-stale:pool-off"),
  ).toMatchObject({
    severity: "info",
  });
  expect(
    alerts.find(({ key }) => key === "scaling-paused:pool-on"),
  ).toMatchObject({
    severity: "warning",
    poolId: "pool-on",
    poolName: "Active Pool",
  });
});

test("alert lifecycle API persists acknowledge/dismiss, enforces admin & pool scopes, filters by status, and excludes non-open alerts from openCount", async () => {
  const dir = mkdtempSync(join(tmpdir(), "alerts-api-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  let clock = now;
  const store = new SqliteControlStore(join(dir, "store.sqlite"), () => clock, {
    synchronous: "OFF",
    journalMode: "MEMORY",
  });
  cleanup.push(() => store.close());
  const lease = store.claimLease("alerts-test", 86_400_000)!;
  store.applyMigrations(lease);

  let poolAFailing = true;
  let poolBFailing = true;
  let heartbeatLate = true;
  const setHeartbeat = async (at: number) => {
    await store.runBatch([
      {
        sql: "UPDATE manager_lease SET last_heartbeat_at = $at WHERE id = 1",
        args: { $at: at },
      },
    ]);
  };
  await setHeartbeat(clock - 10 * 60_000);

  const principals: Record<
    string,
    {
      githubUserId: number;
      login: string;
      role: "read-only" | "manager" | "admin";
    }
  > = {
    viewer: { githubUserId: 100, login: "viewer", role: "read-only" },
    manager: { githubUserId: 200, login: "mgr", role: "manager" },
    poolAdmin: { githubUserId: 300, login: "pool-admin", role: "admin" },
    fleetAdmin: { githubUserId: 400, login: "fleet-admin", role: "admin" },
  };
  let wait: number | null = 0;
  const route = createActivityRoutes({
    now: () => clock,
    readPrincipal: async (req) =>
      principals[req.headers.get("x-user") ?? ""] ?? null,
    grants: new GitHubGrants(
      "100:read-only:*,200:manager:*,300:admin:pool-a,400:admin:*",
    ),
    store,
    readQueueSummaries: async () => {
      if (wait === null) throw new Error("Queue unavailable");
      return new Map(
        ["pool-a", "pool-b", "pool-off"].map((id) => [
          id,
          {
            poolId: id,
            poolName: id,
            queue: id,
            queueDepth: id === "pool-a" && wait ? 1 : 0,
            oldestWaitSeconds: wait,
            intakePaused: false,
            oldestWaitAlertThresholdSeconds: 300,
          },
        ]),
      );
    },
    readPools: async (scope) => {
      const ids =
        "allPools" in scope ? ["pool-a", "pool-b", "pool-off"] : scope.poolIds;
      const all: PoolSnapshot[] = [
        pool([pod({ status: poolAFailing ? "Failed" : "Running" })], {
          id: "pool-a",
          name: "Linux A",
        }),
        pool(
          [pod({ id: "pod-b1", status: poolBFailing ? "Failed" : "Running" })],
          { id: "pool-b", name: "Linux B" },
        ),
        pool([], {
          id: "pool-off",
          name: "Stopped Pool",
          inFlight: 0,
          power: { off: true, remaining: 0 },
          control: {
            policyNotice: { at: clock, issues: ["missing-scaling-policy"] },
          },
        }),
      ];
      return all.filter((entry) => ids.includes(entry.id));
    },
    bunny: { getLogs: async () => ({ items: [], nextOffset: null }) },
  });

  const get = (path: string, user: string) =>
    route(
      new Request(`https://ci-admin.example.test${path}`, {
        headers: { "x-user": user },
      }),
    );
  const post = (path: string, user: string, body: unknown) =>
    route(
      new Request(`https://ci-admin.example.test${path}`, {
        method: "POST",
        headers: { "x-user": user, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  // 1. Initial GET: 3 open actionable alerts (heartbeat-late, pool-a pod-failing, pool-b pod-failing) + 1 info alert (stopped pool).
  const initial = await (await get("/v1/alerts", "fleetAdmin")).json();
  expect(initial.openCount).toBe(3);
  expect(initial.criticalOpenCount).toBe(3);
  expect(initial.counts).toEqual({
    open: 3,
    acknowledged: 0,
    resolved: 0,
    info: 1,
  });
  expect(
    initial.alerts.find(
      (a: { key: string }) => a.key === "scaling-paused:pool-off",
    ),
  ).toMatchObject({
    severity: "info",
    status: "open",
  });

  // 2. Authorization checks: viewer & manager denied (403); poolAdmin denied on pool-b (404) and heartbeat-late (403), allowed on pool-a (200).
  expect(
    (
      await post("/v1/alerts/acknowledge", "viewer", {
        keys: ["pod-failing:pool-a:pod-1"],
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await post("/v1/alerts/acknowledge", "manager", {
        keys: ["pod-failing:pool-a:pod-1"],
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await post("/v1/alerts/acknowledge", "poolAdmin", {
        keys: ["pod-failing:pool-b:pod-b1"],
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await post("/v1/alerts/acknowledge", "poolAdmin", {
        keys: ["heartbeat-late"],
      })
    ).status,
  ).toBe(403);

  const ackPoolA = await post("/v1/alerts/acknowledge", "poolAdmin", {
    keys: ["pod-failing:pool-a:pod-1"],
  });
  expect(ackPoolA.status).toBe(200);
  const ackBody = await ackPoolA.json();
  expect(ackBody.updated).toEqual(["pod-failing:pool-a:pod-1"]);
  expect(ackBody.openCount).toBe(1); // Only heartbeat-late remains open for poolAdmin!
  expect(ackBody.counts).toEqual({
    open: 1,
    acknowledged: 1,
    resolved: 0,
    info: 0,
  });
  expect(
    ackBody.alerts.find(
      (a: { key: string }) => a.key === "pod-failing:pool-a:pod-1",
    ),
  ).toMatchObject({
    status: "acknowledged",
    acknowledgedBy: "pool-admin",
    acknowledgedAt: clock,
  });

  // 3. Status query filter works and rejects invalid values.
  const ackOnly = await (
    await get("/v1/alerts?status=acknowledged", "fleetAdmin")
  ).json();
  expect(ackOnly.alerts.map((a: { key: string }) => a.key)).toEqual([
    "pod-failing:pool-a:pod-1",
  ]);
  expect((await get("/v1/alerts?status=bogus", "fleetAdmin")).status).toBe(400);

  // 4. Bulk dismiss by fleetAdmin hides both heartbeat-late and pool-b alert.
  clock += 10_000;
  const dismissRes = await post("/v1/alerts/dismiss", "fleetAdmin", {
    keys: ["heartbeat-late", "pod-failing:pool-b:pod-b1"],
  });
  expect(dismissRes.status).toBe(200);
  const dismissedBody = await dismissRes.json();
  expect(dismissedBody.openCount).toBe(0);
  expect(dismissedBody.counts).toEqual({
    open: 0,
    acknowledged: 1,
    resolved: 0,
    info: 1,
  });
  expect(dismissedBody.alerts.map((a: { key: string }) => a.key)).toEqual([
    "scaling-paused:pool-off",
    "pod-failing:pool-a:pod-1",
  ]);

  // 5. Condition clears -> pool-a auto-resolves; heartbeat-late & pool-b stay dismissed (marked cleared).
  clock += 10_000;
  poolAFailing = false;
  poolBFailing = false;
  heartbeatLate = false;
  await setHeartbeat(heartbeatLate ? clock - 10 * 60_000 : clock - 5_000);
  const afterClear = await (await get("/v1/alerts", "fleetAdmin")).json();
  expect(afterClear.openCount).toBe(0);
  expect(afterClear.counts).toEqual({
    open: 0,
    acknowledged: 0,
    resolved: 1,
    info: 1,
  });
  expect(afterClear.resolved).toEqual([
    expect.objectContaining({
      key: "pod-failing:pool-a:pod-1",
      status: "resolved",
      resolvedAt: clock,
    }),
  ]);

  // 6. Both resolved (pool-a) and dismissed (pool-b) alerts reopen when conditions recur!
  clock += 10_000;
  poolAFailing = true;
  poolBFailing = true;
  const afterRecur = await (
    await get("/v1/alerts?status=open", "fleetAdmin")
  ).json();
  expect(afterRecur.openCount).toBe(2);
  expect(afterRecur.alerts).toContainEqual(
    expect.objectContaining({
      key: "pod-failing:pool-a:pod-1",
      status: "open",
      count: 2,
      acknowledgedBy: null,
      resolvedAt: null,
    }),
  );
  expect(afterRecur.alerts).toContainEqual(
    expect.objectContaining({
      key: "pod-failing:pool-b:pod-b1",
      status: "open",
      count: 2,
    }),
  );
  // A failed queue read is not evidence that the wait has cleared.
  const queue = async (seconds: number | null) => {
    wait = seconds;
    clock += 10_000;
    const page = await (await get("/v1/alerts", "fleetAdmin")).json();
    return page.alerts.find(
      (a: { kind: string }) => a.kind === "queue-wait-high",
    );
  };
  expect(await queue(350)).toMatchObject({ count: 1 });
  expect(await queue(null)).toMatchObject({ count: 1 });
  expect(await queue(370)).toMatchObject({ count: 1 });
  expect(await queue(0)).toBeUndefined();
});

test("missing Bunny Statistics permission raises one specific alert and suppresses forbidden-only pool collection warnings while keeping transient ones", () => {
  const alerts = computeAlerts({
    pools: [
      pool([pod()], { id: "pool-a", name: "Linux A" }),
      pool([pod()], { id: "pool-b", name: "Linux B" }),
    ],
    facts: healthy,
    budgets: [],
    statisticsPermissionMissing: true,
    collectionFailures: {
      metrics: ["pool-a", "pool-b"],
      costs: ["pool-a"],
      metricsForbidden: ["pool-a"],
      costsForbidden: ["pool-a"],
    },
    now,
  });

  expect(alerts).toContainEqual(
    expect.objectContaining({
      key: "bunny-statistics-permission-missing",
      kind: "bunny-statistics-permission-missing",
      severity: "warning",
      link: "#/settings",
      message: expect.stringContaining(
        "MagicKites' Bunny key is missing the Statistics permission, so CPU, memory, and cost readings are turned off",
      ),
    }),
  );
  // pool-a's failures were caused by missing Statistics permission, so generic warnings are suppressed.
  expect(
    alerts.find(
      (a) =>
        a.kind === "metrics-collection-unavailable" && a.poolId === "pool-a",
    ),
  ).toBeUndefined();
  expect(
    alerts.find(
      (a) => a.kind === "cost-collection-unavailable" && a.poolId === "pool-a",
    ),
  ).toBeUndefined();
  // pool-b's failure was transient, so its generic collection warning remains visible.
  expect(alerts).toContainEqual(
    expect.objectContaining({
      kind: "metrics-collection-unavailable",
      poolId: "pool-b",
      severity: "warning",
    }),
  );
});

test("API pressure is admin only, uses the alert lifecycle and clears after recovery or reset", async () => {
  let clock = now;
  const store = new SqliteControlStore(":memory:", () => clock);
  cleanup.push(() => store.close());
  store.applyMigrations(store.claimLease("usage", 86_400_000)!);
  const route = createActivityRoutes({
    now: () => clock,
    store,
    grants: new GitHubGrants("1:admin:*,2:manager:*,3:admin:pool-a"),
    readPrincipal: async (request) => ({
      githubUserId: Number(request.headers.get("x-id")),
      login: "fixture",
      role: request.headers.get("x-id") === "2" ? "manager" : "admin",
    }),
    readPools: async () => [],
    bunny: { getLogs: async () => ({ items: [], nextOffset: null }) },
  });
  const get = async (id = 1, action?: string, key?: string) => {
    const response = await route(
      new Request(
        "https://manager.test/v1/alerts" + (action ? "/" + action : ""),
        {
          headers: { "x-id": String(id), "Content-Type": "application/json" },
          method: action ? "POST" : "GET",
          ...(action ? { body: JSON.stringify({ keys: [key] }) } : {}),
        },
      ),
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  const usage = createApiUsage(store, () => clock);
  const read = usage.client("Buildkite")("fleet");
  const sample = (remaining: string) =>
    read(
      "success",
      new Headers({
        "RateLimit-Limit": "100",
        "RateLimit-Remaining": remaining,
        "RateLimit-Reset": "60",
      }),
    );
  sample("20");
  usage.client("Bunny")("scaling")("rate-limited");
  await usage.flush();
  const high = "api-rate-limit:Buildkite:REST:organization";
  const limited = "api-rate-limit:Bunny:REST:limited";
  const initial = await get();
  expect(initial.alerts).toContainEqual(
    expect.objectContaining({ key: high, link: "#/settings/api-usage" }),
  );
  expect(initial.alerts).toContainEqual(
    expect.objectContaining({ key: limited }),
  );
  for (const id of [2, 3])
    expect(JSON.stringify(await get(id))).not.toContain("api-rate-limit");
  expect((await get(1, "acknowledge", high)).alerts).toContainEqual(
    expect.objectContaining({ key: high, status: "acknowledged" }),
  );
  expect(
    JSON.stringify((await get(1, "dismiss", limited)).alerts),
  ).not.toContain(limited);
  clock += 10_000;
  sample("21");
  await usage.flush();
  const recovered = await get();
  expect(recovered.resolved).toContainEqual(
    expect.objectContaining({ key: high }),
  );
  expect(JSON.stringify(recovered.alerts)).not.toContain(limited);
  clock += 5 * 60_000;
  sample("5");
  await usage.flush();
  expect((await get()).alerts).toContainEqual(
    expect.objectContaining({ key: high, status: "open" }),
  );
  clock += 60_000;
  expect((await get()).resolved).toContainEqual(
    expect.objectContaining({ key: high }),
  );
});

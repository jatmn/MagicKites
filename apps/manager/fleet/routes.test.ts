import { expect, test } from "bun:test";
import {
  createFleetRoutes,
  FleetUnavailableError,
  type PoolSnapshot,
} from "./routes.ts";

const now = 1_800_000_000_000;
const githubUserId = 1234;
const job = {
  id: "job-1",
  label: "Unit tests",
  startedAt: now - 1_000,
  webUrl: "https://buildkite.com/ci/pipeline/builds/1",
  command: "private script",
};
const agent = {
  id: "registration-1",
  name: "ci-01",
  connection: "connected",
  activity: "busy",
  paused: false,
  job,
  pausedNote: "internal note",
} as const;
const queueAgent = { ...agent, podId: "pod-1", region: "DE", managed: true };
const pod = {
  id: "pod-1",
  region: "DE",
  firstSeenAt: now - 100_000,
  status: "ready",
  containers: [
    {
      id: "container-1",
      name: "runner",
      ready: true,
      restarts: 0,
      exitCode: null,
    },
  ],
  agent,
  cpuCores: 1,
  cpuLimitCores: 2,
  ramBytes: 0,
  ramLimitBytes: 1_024,
  ephemeralBytes: 10,
  ephemeralLimitBytes: 100_000,
  egressBytesPerSecond: null,
  logSearch: "private job output",
};
const runner = {
  id: "runner-1",
  name: "ci-01",
  state: "ready",
  release: "1.0.0",
  digest: "sha256:fixture",
  pods: [pod],
  environment: { BUILDKITE_AGENT_TOKEN: "fixture-private-token" },
};
const allowedPool: PoolSnapshot = {
  id: "pool-a",
  name: "CI",
  queue: "linux",
  region: "DE",
  desired: 2,
  inFlight: 1,
  lastObservedAt: now,
  queueAgents: [queueAgent],
  current: { runners: [runner] },
};
const privatePool: PoolSnapshot = {
  ...allowedPool,
  id: "pool-b",
  name: "Hidden pool",
  desired: 99,
  inFlight: 0,
  queueAgents: [],
  current: { runners: [] },
};
const unavailable: PoolSnapshot = {
  id: "pool-c",
  name: "Unavailable pool",
  queue: "linux",
  region: "DE",
  inFlight: 1,
  lastObservedAt: now - 1_000,
  queueAgents: null,
  current: null,
};

type Scope = Parameters<
  Parameters<typeof createFleetRoutes>[0]["readPools"]
>[0];

function fixture(
  scope: Scope | null,
  snapshots: readonly PoolSnapshot[] = [allowedPool, privatePool, unavailable],
) {
  const queries: Scope[] = [];
  const fetch = createFleetRoutes({
    readTargetLimit: async () => null,
    authorize: async () =>
      scope && {
        githubUserId,
        pools: "allPools" in scope ? "*" : scope.poolIds,
        csrfToken: "fixture-private-session-token",
      },
    readPools: async (query) => {
      queries.push(query);
      // The HTTP route must also filter an overbroad backend result.
      return snapshots;
    },
  });
  const read = (path: string, method = "GET") =>
    fetch(new Request(`https://ci.example.test${path}`, { method }));
  return { read, queries };
}

function isPrivate(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
}

test("returns no pool data before authentication and keeps the route allowlist closed", async () => {
  const { read, queries } = fixture(null);
  isPrivate(await read("/v1/fleet"), 401);
  isPrivate(await read("/v1/pools/pool-a"), 401);
  isPrivate(await read("/v1/pools", "POST"), 405);
  isPrivate(await read("/v1/policies/all"), 404);
  expect(queries).toEqual([]);
});

test("rejects unauthorized and invalid pool IDs before a store or provider lookup", async () => {
  const { read, queries } = fixture({ poolIds: ["pool-a"] });
  isPrivate(await read("/v1/pools/pool-b"), 404);
  isPrivate(await read("/v1/pools/pool-a%2Fpool-b"), 404);
  isPrivate(await read("/v1/pools/%"), 404);
  expect(queries).toEqual([]);
  isPrivate(await read("/v1/pools/pool-a"), 200);
  expect(queries).toEqual([{ poolIds: ["pool-a"] }]);
});

test("includes only server-scoped pools in the fleet totals and strips private fields", async () => {
  const { read, queries } = fixture({ poolIds: ["pool-a"] });
  const response = await read("/v1/fleet?pool=pool-b");
  isPrivate(response, 200);
  const text = await response.text();
  const data = JSON.parse(text);
  expect(data.access).toEqual({ githubUserId, pools: ["pool-a"] });
  expect(data.totals).toMatchObject({
    desiredRunners: 2,
    inFlightRunners: 1,
    observedRunners: 1,
    observedPools: 1,
    totalPools: 1,
    readyPods: 1,
    connectedAgents: 1,
    busyAgents: 1,
    idleAgents: 0,
    pausedAgents: 0,
    startingRunners: 0,
    drainingRunners: 0,
    unregisteredPods: 0,
    totalRestarts: 0,
    cpuCores: 1,
    cpuLimitCores: 2,
    cpuUtilizationRatio: 0.5,
    ramBytes: 0,
    ramLimitBytes: 1_024,
    ramUtilizationRatio: 0,
    egressBytesPerSecond: null,
  });
  expect(data.pools.map(({ id }: { id: string }) => id)).toEqual(["pool-a"]);
  expect(data.pools[0].runners[0].pods[0].agent.job.webUrl).toBe(job.webUrl);
  expect(queries).toEqual([{ poolIds: ["pool-a"] }]);
  for (const hidden of [
    "Hidden pool",
    "fixture-private-token",
    "internal note",
    "private script",
    "private job output",
  ]) {
    expect(text).not.toContain(hidden);
  }
});

test("hidden occupancy does not affect a pool-scoped fleet target", async () => {
  let outsideOccupancy = 1;
  let sharedReads = 0;
  let secondTarget = 2;
  const fetch = createFleetRoutes({
    authorize: async () => ({ githubUserId, pools: ["pool-a", "pool-c"] }),
    readPools: async () => [
      allowedPool,
      { ...unavailable, desired: secondTarget },
      { ...privatePool, inFlight: outsideOccupancy },
    ],
    readTargetLimit: async () => {
      sharedReads++;
      return 4 - outsideOccupancy;
    },
  });
  const read = async () => {
    const response = await fetch(
      new Request("https://ci.example.test/v1/fleet"),
    );
    isPrivate(response, 200);
    return response.json();
  };
  const before = await read();
  outsideOccupancy = 2;
  const after = await read();
  expect(after).toEqual(before);
  expect(
    after.pools.map(({ desired }: { desired: number }) => desired),
  ).toEqual([2, 2]);
  expect(after.totals.desiredRunners).toBeNull();

  // A single positive target is known without reconciling shared capacity.
  secondTarget = 0;
  expect((await read()).totals.desiredRunners).toBe(2);
  expect(sharedReads).toBe(0);
});

test("aggregates reporting pools during partial outages and returns null only when zero pools report", async () => {
  const { read, queries } = fixture({ allPools: true });
  const response = await read("/v1/fleet");
  isPrivate(response, 200);
  const data = await response.json();
  expect(data.access).toEqual({ githubUserId, pools: "*" });
  // 2 of 3 pools report: totals sum across reporting pools instead of blanking to null, with unreportingPools: 1.
  expect(data.totals).toMatchObject({
    desiredRunners: null,
    inFlightRunners: 2,
    observedRunners: 1,
    activeRunners: 1,
    observedPools: 2,
    unreportingPools: 1,
    totalPools: 3,
    readyPods: 1,
    connectedAgents: 1,
    busyAgents: 1,
    idleAgents: 0,
    jobsRunningNow: 1,
    cpuCores: 1,
    ramBytes: 0,
  });
  expect(data.pools).toContainEqual(
    expect.objectContaining({ id: "pool-b", observed: 0, runners: [] }),
  );
  expect(data.pools).toContainEqual(
    expect.objectContaining({
      id: "pool-c",
      desired: null,
      inFlight: 1,
      status: "unknown",
      observed: null,
      runners: null,
      lastObservedAt: now - 1_000,
      counts: null,
    }),
  );
  expect(queries).toEqual([{ allPools: true }]);

  // When zero pools report, fleet totals return null with unreportingPools equal to totalPools.
  const allUnavailable = await (
    await fixture({ allPools: true }, [unavailable]).read("/v1/fleet")
  ).json();
  expect(allUnavailable.totals).toMatchObject({
    observedPools: 0,
    unreportingPools: 1,
    totalPools: 1,
    observedRunners: null,
    activeRunners: null,
    readyPods: null,
    connectedAgents: null,
    busyAgents: null,
    idleAgents: null,
    jobsRunningNow: null,
    startingRunners: null,
    drainingRunners: null,
    cpuCores: null,
    ramBytes: null,
  });
});

test("reports unknown agent state separately from an unregistered pod and sanitizes job links", async () => {
  const unknownAgent = {
    ...agent,
    activity: "unknown" as const,
    paused: null,
    job: { ...job, webUrl: "javascript:alert(1)" },
  };
  const blobAgent = {
    ...agent,
    id: "registration-2",
    job: { ...job, webUrl: "blob:https://buildkite.com/fixture" },
  };
  const pods = [
    { ...pod, agent: unknownAgent },
    { ...pod, id: "pod-blob", agent: blobAgent },
    { ...pod, id: "pod-2", agent: null, ramBytes: null },
  ];
  const pool = {
    ...allowedPool,
    queueAgents: [
      { ...queueAgent, ...unknownAgent },
      { ...queueAgent, ...blobAgent, podId: "pod-blob" },
    ],
    current: { runners: [{ ...runner, pods }] },
  };
  const { read } = fixture({ allPools: true }, [pool]);
  const data = await (await read("/v1/fleet")).json();
  expect(data.totals).toMatchObject({
    connectedAgents: 2,
    busyAgents: null,
    idleAgents: null,
    pausedAgents: null,
    unregisteredPods: 1,
    ramBytes: null,
  });
  expect(data.pools[0].counts).toMatchObject({
    busy: null,
    idle: null,
    paused: null,
    jobsRunningNow: null,
  });
  const projectedPods = data.pools[0].runners[0].pods;
  expect(projectedPods[0].agent.job.webUrl).toBeNull();
  expect(projectedPods[1].agent.job.webUrl).toBeNull();
  expect(
    data.pools[0].queueAgents.map(
      ({ job }: { job: { webUrl: string | null } }) => job.webUrl,
    ),
  ).toEqual([null, null]);
});

test("counts each registration once when more than one pool uses the queue", async () => {
  const sharedQueue = {
    ...privatePool,
    queueAgents: [{ ...queueAgent, managed: false }],
    current: null,
  };
  const { read } = fixture({ allPools: true }, [allowedPool, sharedQueue]);
  const data = await (await read("/v1/fleet")).json();
  expect(data.totals).toMatchObject({
    connectedAgents: 1,
    busyAgents: 1,
    observedRunners: 1,
    unreportingPools: 1,
  });
  expect(
    data.pools.map(
      ({ queueAgents }: { queueAgents: Array<{ managed: boolean }> }) =>
        queueAgents[0]?.managed,
    ),
  ).toEqual([true, false]);
});

test("keeps pod observations when the registration lookup is unavailable", async () => {
  const pods = [
    { ...pod, agent: "unknown" as const },
    { ...pod, id: "pod-2", agent: null },
  ];
  const pool = {
    ...allowedPool,
    queueAgents: null,
    current: { runners: [{ ...runner, pods }], agentsReadable: false },
  };
  const { read } = fixture({ allPools: true }, [pool]);
  const data = await (await read("/v1/fleet")).json();
  expect(data.totals).toMatchObject({
    observedPools: 1,
    observedRunners: 1,
    readyPods: 2,
    cpuCores: 2,
    ramBytes: 0,
    connectedAgents: null,
    busyAgents: null,
    idleAgents: null,
    pausedAgents: null,
    unregisteredPods: null,
  });
  expect(data.pools[0].agentsReadable).toBe(false);
  expect(data.pools[0].runners[0].pods).toMatchObject([
    { id: "pod-1", agent: "unknown", cpuCores: 1 },
    { id: "pod-2", agent: null, cpuCores: 1 },
  ]);
});

test("returns private empty and sanitized error responses", async () => {
  const { read, queries } = fixture({ poolIds: [] });
  const empty = await read("/v1/pools");
  isPrivate(empty, 200);
  expect(await empty.json()).toEqual({ pools: [] });
  expect(queries).toEqual([]);

  const logged: Array<{
    event: string;
    detail?: Record<string, string | number>;
  }> = [];
  const deniedBackEnd = createFleetRoutes({
    readTargetLimit: async () => null,
    authorize: async () => ({ githubUserId, pools: ["pool-a"] }),
    readPools: async () => {
      throw new Error("private provider body");
    },
    log: (event, detail) =>
      logged.push(detail === undefined ? { event } : { event, detail }),
  });
  const response = await deniedBackEnd(
    new Request("https://ci.example.test/v1/pools"),
  );
  isPrivate(response, 503);
  expect(await response.json()).toEqual({
    error: "fleet-unavailable",
    reason: "internal",
  });
  expect(response.headers.get("Retry-After")).toBe("5");
  expect(response.headers.get("Server-Timing")).toContain("total;dur=");
  expect(logged).toEqual([
    {
      event: "fleet-unavailable",
      detail: {
        level: "warn",
        path: "/v1/pools",
        stage: "read-pools",
        reason: "internal",
        error: "Error",
      },
    },
  ]);
  expect(JSON.stringify(logged)).not.toContain("private provider body");

  logged.length = 0;
  const detailResponse = await deniedBackEnd(
    new Request("https://ci.example.test/v1/pools/pool-a"),
  );
  isPrivate(detailResponse, 503);
  expect(logged).toEqual([
    {
      event: "fleet-unavailable",
      detail: {
        level: "warn",
        path: "/v1/pools/:id",
        stage: "read-pools",
        reason: "internal",
        error: "Error",
      },
    },
  ]);
  expect(JSON.stringify(logged)).not.toContain("pool-a");

  logged.length = 0;
  const brokenAuth = createFleetRoutes({
    readTargetLimit: async () => null,
    authorize: async () => {
      throw new TypeError("secret session token");
    },
    readPools: async () => [],
    log: (event, detail) =>
      logged.push(detail === undefined ? { event } : { event, detail }),
  });
  const authFailed = await brokenAuth(
    new Request("https://ci.example.test/v1/fleet"),
  );
  isPrivate(authFailed, 503);
  expect(await authFailed.json()).toEqual({
    error: "fleet-unavailable",
    reason: "internal",
  });
  expect(logged).toEqual([
    {
      event: "fleet-unavailable",
      detail: {
        level: "warn",
        path: "/v1/fleet",
        stage: "authorize",
        reason: "internal",
        error: "TypeError",
      },
    },
  ]);
  expect(JSON.stringify(logged)).not.toContain("secret session token");
});

test("counts only connected queue agents and excludes offline and unknown entries from agent totals", async () => {
  const pool: PoolSnapshot = {
    ...allowedPool,
    queueAgents: [
      queueAgent,
      {
        ...queueAgent,
        id: "reg-idle",
        connection: "connected",
        activity: "idle",
        paused: true,
      },
      {
        ...queueAgent,
        id: "reg-offline",
        connection: "offline",
        activity: "unknown",
        paused: null,
      },
      {
        ...queueAgent,
        id: "reg-unknown",
        connection: "unknown",
        activity: "unknown",
        paused: null,
      },
    ],
  };
  const { read } = fixture({ allPools: true }, [pool]);
  const data = await (await read("/v1/fleet")).json();
  expect(data.totals).toMatchObject({
    connectedAgents: 2,
    busyAgents: 1,
    idleAgents: 1,
    pausedAgents: 1,
  });
});

test("computes startingRunners, totalRestarts, egressBytesPerSecond and utilization ratios while respecting RBAC and missing readings", async () => {
  const busyPod = {
    ...pod,
    id: "pod-1",
    containers: [
      { id: "c-1", name: "runner", ready: true, restarts: 2, exitCode: null },
      { id: "c-2", name: "sidecar", ready: true, restarts: 1, exitCode: null },
    ],
    cpuCores: 1.5,
    cpuLimitCores: 2,
    ramBytes: 512,
    ramLimitBytes: 1_024,
    egressBytesPerSecond: 120,
  };
  const startingPod = {
    ...pod,
    id: "pod-2",
    containers: [
      { id: "c-3", name: "runner", ready: false, restarts: 0, exitCode: null },
    ],
    cpuCores: 0.5,
    cpuLimitCores: 2,
    ramBytes: 256,
    ramLimitBytes: 1_024,
    egressBytesPerSecond: 80,
  };
  const scopedPool: PoolSnapshot = {
    ...allowedPool,
    current: {
      runners: [
        { ...runner, id: "runner-1", state: "ready", pods: [busyPod] },
        { ...runner, id: "runner-2", state: "starting", pods: [startingPod] },
        { ...runner, id: "runner-3", state: "creating", pods: [] },
      ],
    },
  };
  const hiddenPool: PoolSnapshot = {
    ...privatePool,
    current: {
      runners: [
        {
          ...runner,
          id: "runner-hidden",
          state: "starting",
          pods: [
            {
              ...pod,
              id: "pod-hidden",
              containers: [
                {
                  id: "c-h",
                  name: "runner",
                  ready: true,
                  restarts: 99,
                  exitCode: null,
                },
              ],
              cpuCores: 8,
              cpuLimitCores: 8,
              ramBytes: 4_096,
              ramLimitBytes: 4_096,
              egressBytesPerSecond: 9_999,
            },
          ],
        },
      ],
    },
  };

  // Pool-scoped viewer sees only their authorized pool's KPIs (creating and starting both count toward startingRunners).
  const scoped = await (
    await fixture({ poolIds: ["pool-a"] }, [scopedPool, hiddenPool]).read(
      "/v1/fleet",
    )
  ).json();
  expect(scoped.totals).toMatchObject({
    observedRunners: 3,
    startingRunners: 2,
    drainingRunners: 0,
    readyPods: 1,
    totalRestarts: 3,
    cpuCores: 2,
    cpuLimitCores: 4,
    cpuUtilizationRatio: 0.5,
    ramBytes: 768,
    ramLimitBytes: 2_048,
    ramUtilizationRatio: 0.375,
    egressBytesPerSecond: 200,
  });

  // Missing container restarts, missing egress, or incomplete pool observations stay null rather than zero.
  const partialPod = {
    ...startingPod,
    containers: [
      {
        id: "c-3",
        name: "runner",
        ready: true,
        restarts: null,
        exitCode: null,
      },
    ],
    egressBytesPerSecond: null,
  };
  const partialPool: PoolSnapshot = {
    ...scopedPool,
    current: {
      runners: [{ ...runner, state: "starting", pods: [busyPod, partialPod] }],
    },
  };
  const partial = await (
    await fixture({ allPools: true }, [partialPool]).read("/v1/fleet")
  ).json();
  expect(partial.totals).toMatchObject({
    startingRunners: 1,
    totalRestarts: null,
    egressBytesPerSecond: null,
    cpuUtilizationRatio: 0.5,
    ramUtilizationRatio: 0.375,
  });

  // Partial fleet observation keeps totals from reporting pools and tracks unreportingPools.
  const incomplete = await (
    await fixture({ allPools: true }, [scopedPool, unavailable]).read(
      "/v1/fleet",
    )
  ).json();
  expect(incomplete.totals).toMatchObject({
    observedPools: 1,
    unreportingPools: 1,
    totalPools: 2,
    startingRunners: 2,
    totalRestarts: 3,
    egressBytesPerSecond: 200,
    cpuUtilizationRatio: 0.5,
    ramUtilizationRatio: 0.375,
  });

  // Zero limits leave utilization ratios null instead of dividing by zero.
  const zeroLimitPool: PoolSnapshot = {
    ...allowedPool,
    current: {
      runners: [
        {
          ...runner,
          pods: [{ ...busyPod, cpuLimitCores: 0, ramLimitBytes: 0 }],
        },
      ],
    },
  };
  const zeroLimit = await (
    await fixture({ allPools: true }, [zeroLimitPool]).read("/v1/fleet")
  ).json();
  expect(zeroLimit.totals).toMatchObject({
    cpuCores: 1.5,
    cpuLimitCores: 0,
    cpuUtilizationRatio: null,
    ramBytes: 512,
    ramLimitBytes: 0,
    ramUtilizationRatio: null,
  });
});

test("projects sanitized lastKnownAgent and lastKnownRunners during provider outages without altering totals", async () => {
  const stalePod = {
    ...pod,
    agent: "unknown" as const,
    lastKnownAgent: {
      observedAt: now - 40_000,
      agent: {
        ...agent,
        job: { ...job, webUrl: "javascript:alert(1)" },
      },
    },
  };
  const buildkiteOutagePool: PoolSnapshot = {
    ...allowedPool,
    queueAgents: null,
    current: {
      runners: [{ ...runner, pods: [stalePod] }],
      agentsReadable: false,
    },
  };
  const bunnyOutagePool: PoolSnapshot = {
    ...unavailable,
    id: "pool-d",
    lastObservedAt: now - 30_000,
    lastKnownRunners: [{ ...runner, pods: [{ ...pod, agent }] }],
  };

  const response = await fixture({ allPools: true }, [
    buildkiteOutagePool,
    bunnyOutagePool,
  ]).read("/v1/fleet");
  isPrivate(response, 200);
  const text = await response.text();
  const data = JSON.parse(text);
  expect(data.totals).toMatchObject({
    observedPools: 1,
    unreportingPools: 1,
    totalPools: 2,
    observedRunners: 1,
    connectedAgents: null,
  });
  expect(data.pools[0]).toMatchObject({
    status: "observed",
    agentsReadable: false,
    runners: [
      {
        pods: [
          {
            agent: "unknown",
            lastKnownAgent: {
              observedAt: now - 40_000,
              agent: {
                id: agent.id,
                activity: "busy",
                job: { id: job.id, webUrl: null },
              },
            },
          },
        ],
      },
    ],
  });
  expect(data.pools[0].lastKnownRunners).toBeUndefined();
  expect(data.pools[1]).toMatchObject({
    id: "pool-d",
    status: "unknown",
    observed: null,
    runners: null,
    lastObservedAt: now - 30_000,
    lastKnownRunners: [
      {
        id: runner.id,
        pods: [
          { id: pod.id, agent: { id: agent.id, job: { webUrl: job.webUrl } } },
        ],
      },
    ],
  });
  for (const hidden of [
    "fixture-private-token",
    "internal note",
    "private script",
    "private job output",
  ]) {
    expect(text).not.toContain(hidden);
  }
});

test("projects pool scalingMode and effectiveOperatingMaximum when supplied", async () => {
  const queuePool: PoolSnapshot = {
    ...allowedPool,
    id: "pool-queue",
    scalingMode: "queue",
    effectiveOperatingMaximum: 4,
  };
  const zeroMaxPool: PoolSnapshot = {
    ...allowedPool,
    id: "pool-zero",
    scalingMode: null,
    effectiveOperatingMaximum: 0,
  };
  const response = await fixture({ allPools: true }, [
    queuePool,
    zeroMaxPool,
  ]).read("/v1/fleet");
  isPrivate(response, 200);
  const data = await response.json();
  expect(data.pools).toContainEqual(
    expect.objectContaining({
      id: "pool-queue",
      scalingMode: "queue",
      effectiveOperatingMaximum: 4,
    }),
  );
  expect(data.pools).toContainEqual(
    expect.objectContaining({
      id: "pool-zero",
      scalingMode: null,
      effectiveOperatingMaximum: 0,
    }),
  );
});

test("classifies every structured 503 reason without leaking secrets, URLs, or raw DB errors", async () => {
  const cases: Array<{
    label: string;
    error: Error;
    expectedReason: string;
    expectedRetryAfter: string;
  }> = [
    {
      label: "store-unavailable",
      error: Object.assign(
        new Error("SQLITE_CORRUPT at https://secret-db.internal:8080"),
        { name: "BunnyControlStoreError", code: "NETWORK" },
      ),
      expectedReason: "store-unavailable",
      expectedRetryAfter: "5",
    },
    {
      label: "store-timeout",
      error: Object.assign(new Error("timed out connecting to db.internal"), {
        name: "BunnyControlStoreError",
        code: "TIMEOUT",
      }),
      expectedReason: "store-timeout",
      expectedRetryAfter: "5",
    },
    {
      label: "provider-auth",
      error: Object.assign(new Error("Bearer super-secret-token rejected"), {
        name: "ProviderError",
        kind: "unauthorized",
        status: 401,
      }),
      expectedReason: "provider-auth",
      expectedRetryAfter: "5",
    },
    {
      label: "rate-limited",
      error: Object.assign(new Error("Buildkite 429"), {
        name: "ProviderError",
        kind: "rate-limited",
        status: 429,
        retryAfterMs: 12_000,
      }),
      expectedReason: "rate-limited",
      expectedRetryAfter: "12",
    },
    {
      label: "starting",
      error: new FleetUnavailableError("starting"),
      expectedReason: "starting",
      expectedRetryAfter: "5",
    },
    {
      label: "budget",
      error: new FleetUnavailableError("budget"),
      expectedReason: "budget",
      expectedRetryAfter: "5",
    },
    {
      label: "internal",
      error: new TypeError(
        "Cannot read properties of undefined (reading 'secret-db.internal')",
      ),
      expectedReason: "internal",
      expectedRetryAfter: "5",
    },
  ];

  for (const { error, expectedReason, expectedRetryAfter } of cases) {
    const logged: Array<{
      event: string;
      detail?: Record<string, string | number>;
    }> = [];
    const route = createFleetRoutes({
      authorize: async () => ({ githubUserId, pools: "*" }),
      readTargetLimit: async () => null,
      readPools: async () => {
        throw error;
      },
      log: (event, detail) =>
        logged.push(detail === undefined ? { event } : { event, detail }),
    });
    const response = await route(
      new Request("https://ci.example.test/v1/fleet"),
    );
    isPrivate(response, 503);
    expect(response.headers.get("Retry-After")).toBe(expectedRetryAfter);
    const bodyText = await response.text();
    expect(JSON.parse(bodyText)).toEqual({
      error: "fleet-unavailable",
      reason: expectedReason,
    });
    for (const secret of [
      "secret-db.internal",
      "db.internal",
      "super-secret-token",
      "SQLITE_CORRUPT",
    ]) {
      expect(bodyText).not.toContain(secret);
      expect(JSON.stringify(logged)).not.toContain(secret);
    }
    expect(logged).toEqual([
      {
        event: "fleet-unavailable",
        detail: {
          level: "warn",
          path: "/v1/fleet",
          stage: "read-pools",
          reason: expectedReason,
          error: error.name,
        },
      },
    ]);
  }
});

test("uses readFleetSnapshot for single-batch reads, emits Server-Timing, and projects stale & provider auth info", async () => {
  let snapshotCalls = 0;
  let legacyCalls = 0;
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId, pools: "*" }),
    readPools: async () => {
      legacyCalls++;
      return [];
    },
    readTargetLimit: async () => {
      legacyCalls++;
      return null;
    },
    archived: async () => {
      legacyCalls++;
      return [];
    },
    readFleetSnapshot: async (_scope, opts) => {
      snapshotCalls++;
      expect(opts).toEqual({ includeTargetLimit: true, includeArchived: true });
      return {
        pools: [
          {
            ...allowedPool,
            observationStale: {
              observedAt: now - 15_000,
              ageMs: 15_000,
              refreshing: true,
            },
            providerAuthErrors: [{ provider: "buildkite", status: 401 }],
          },
        ],
        targetLimit: 4,
        archivedPools: ["pool-old"],
        timings: { storeMs: 3.4, observeMs: 11.2 },
      };
    },
  });
  const response = await route(new Request("https://ci.example.test/v1/fleet"));
  isPrivate(response, 200);
  expect(snapshotCalls).toBe(1);
  expect(legacyCalls).toBe(0);
  const timing = response.headers.get("Server-Timing") ?? "";
  expect(timing).toContain("auth;dur=");
  expect(timing).toContain("store;dur=3.4");
  expect(timing).toContain("observe;dur=11.2");
  expect(timing).toContain("total;dur=");
  const data = await response.json();
  expect(data.archivedPools).toEqual(["pool-old"]);
  expect(data.pools[0].observationStale).toEqual({
    observedAt: now - 15_000,
    ageMs: 15_000,
    refreshing: true,
  });
  expect(data.pools[0].providerAuthErrors).toEqual([
    { provider: "buildkite", status: 401 },
  ]);
});

test("supports selectable job count periods (1h/24h/7d/30d), rejects invalid periods, and computes configured fleet limits", async () => {
  const seenPeriods: string[] = [];
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId, pools: "*" }),
    readTargetLimit: async () => null,
    readJobCounts: async (_scope, period) => {
      seenPeriods.push(period);
      if (period === "7d")
        return new Map([
          ["pool-a", { jobsRun: 58, passed: 50, failed: 5, canceled: 3 }],
        ]);
      return new Map([
        ["pool-a", { jobsRun: 12, passed: 9, failed: 1, canceled: 2 }],
      ]);
    },
    readPools: async () => [
      {
        ...allowedPool,
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        current: {
          runners: [
            {
              ...runner,
              resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
              pods: [
                {
                  ...pod,
                  cpuCores: 1.5,
                  cpuLimitCores: 8,
                  ramBytes: 4 * 2 ** 30,
                  ramLimitBytes: 32 * 2 ** 30,
                },
              ],
            },
          ],
        },
      },
      { ...privatePool, id: "pool-b" },
    ],
  });

  // Invalid period returns 400 before hitting providers.
  isPrivate(
    await route(new Request("https://ci.example.test/v1/fleet?period=99d")),
    400,
  );
  expect(seenPeriods).toEqual([]);

  // Default period is 24h, and passed + failed + canceled reconciles to jobsRun.
  const defRes = await route(new Request("https://ci.example.test/v1/fleet"));
  isPrivate(defRes, 200);
  const defData = await defRes.json();
  expect(defData.period).toBe("24h");
  expect(defData.totals).toMatchObject({
    jobsRun: 12,
    jobsPassed: 9,
    jobsFailed: 1,
    jobsCanceled: 2,
    jobsRunningNow: 1,
    configuredUsedCpuCores: 1.5,
    configuredCpuCores: 2,
    configuredCpuUtilizationRatio: 0.75,
    configuredCpuRunners: 1,
    unconfiguredCpuRunners: 0,
    configuredUsedRamBytes: 4 * 2 ** 30,
    configuredRamBytes: 8 * 2 ** 30,
    configuredRamUtilizationRatio: 0.5,
    configuredRamRunners: 1,
    unconfiguredRamRunners: 0,
  });
  expect(defData.pools[0].jobs).toEqual({
    period: "24h",
    jobsRun: 12,
    passed: 9,
    failed: 1,
    canceled: 2,
    runningNow: 1,
  });
  expect(defData.pools[0].runners[0].sizeLabel).toBe(
    "Standard · 2 cores / 8 GB",
  );

  // Explicit 7d period forwards to readJobCounts and updates totals & per-pool jobs.
  const weekRes = await route(
    new Request("https://ci.example.test/v1/fleet?period=7d"),
  );
  isPrivate(weekRes, 200);
  const weekData = await weekRes.json();
  expect(weekData.period).toBe("7d");
  expect(weekData.totals).toMatchObject({
    jobsRun: 58,
    jobsPassed: 50,
    jobsFailed: 5,
    jobsCanceled: 3,
  });
  expect(weekData.pools[0].jobs).toMatchObject({
    period: "7d",
    jobsRun: 58,
    passed: 50,
    failed: 5,
    canceled: 3,
  });
  expect(seenPeriods).toEqual(["24h", "7d"]);
});

test("partial configured limits aggregate only configured pods with matched numerators and report unconfigured counts", async () => {
  const mixedRoute = createFleetRoutes({
    authorize: async () => ({ githubUserId, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () => [
      {
        ...allowedPool,
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        current: {
          runners: [
            {
              ...runner,
              resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
              pods: [
                {
                  ...pod,
                  cpuCores: 1,
                  cpuLimitCores: 8,
                  ramBytes: 4 * 2 ** 30,
                  ramLimitBytes: 32 * 2 ** 30,
                },
              ],
            },
          ],
        },
      },
      {
        ...privatePool,
        id: "pool-unconfigured",
        current: {
          runners: [
            {
              ...runner,
              id: "runner-u",
              pods: [
                {
                  ...pod,
                  id: "pod-u",
                  cpuCores: 3,
                  cpuLimitCores: 8,
                  ramBytes: 12 * 2 ** 30,
                  ramLimitBytes: 32 * 2 ** 30,
                },
              ],
            },
          ],
        },
      },
    ],
  });
  const mixed = await (
    await mixedRoute(new Request("https://ci.example.test/v1/fleet"))
  ).json();
  // Numerator (1 core / 4 GiB) and denominator (2 cores / 8 GiB) cover ONLY the configured runner, never blanking the fleet.
  expect(mixed.totals).toMatchObject({
    cpuCores: 4,
    configuredUsedCpuCores: 1,
    configuredCpuCores: 2,
    configuredCpuUtilizationRatio: 0.5,
    configuredCpuRunners: 1,
    unconfiguredCpuRunners: 1,
    ramBytes: 16 * 2 ** 30,
    configuredUsedRamBytes: 4 * 2 ** 30,
    configuredRamBytes: 8 * 2 ** 30,
    configuredRamUtilizationRatio: 0.5,
    configuredRamRunners: 1,
    unconfiguredRamRunners: 1,
  });

  // Only when ZERO observed pods have configured limits do configuredCpuCores / configuredRamBytes become null.
  const noneRoute = createFleetRoutes({
    authorize: async () => ({ githubUserId, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () => [
      {
        ...privatePool,
        id: "pool-unconfigured",
        current: {
          runners: [
            {
              ...runner,
              id: "runner-u",
              pods: [
                { ...pod, id: "pod-u", cpuCores: 2, ramBytes: 4 * 2 ** 30 },
              ],
            },
          ],
        },
      },
    ],
  });
  const none = await (
    await noneRoute(new Request("https://ci.example.test/v1/fleet"))
  ).json();
  expect(none.totals).toMatchObject({
    configuredUsedCpuCores: null,
    configuredCpuCores: null,
    configuredCpuUtilizationRatio: null,
    configuredCpuRunners: 0,
    unconfiguredCpuRunners: 1,
    configuredUsedRamBytes: null,
    configuredRamBytes: null,
    configuredRamUtilizationRatio: null,
    configuredRamRunners: 0,
    unconfiguredRamRunners: 1,
  });
});

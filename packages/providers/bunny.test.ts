import { expect, test } from "bun:test";
import {
  BunnyClient,
  isBunnyContainerReady,
  probeBunnyPermissions,
} from "./bunny.ts";

const fixtureKey = "fixture-access-key";
const bucket = "2026-11-28T12:00:00Z";
const range = { from: new Date(bucket), to: new Date("2026-11-28T12:01:00Z") };

async function withBunny(
  handle: (url: URL) => Response,
  exercise: (client: BunnyClient, requested: URL[]) => Promise<void>,
) {
  const requested: URL[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (
        request.method !== "GET" ||
        request.headers.get("AccessKey") !== fixtureKey
      ) {
        return Response.json({ error: "bad request" }, { status: 400 });
      }
      return handle(new URL(request.url));
    },
  });

  try {
    const client = new BunnyClient({
      accessKey: fixtureKey,
      fetch(url, init) {
        requested.push(new URL(url));
        return fetch(new URL(url.pathname + url.search, server.url), init);
      },
    });
    await exercise(client, requested);
  } finally {
    await server.stop(true);
  }
}

const expectFailure = (read: Promise<unknown>, failure: object) =>
  expect(read).rejects.toMatchObject(failure);
const invalidRequest = { kind: "invalid-request" };
const invalidResponse = { kind: "invalid-response" };
const runnerApp = { id: "one", name: "runner", status: "active" };
const unmanagedApp = { id: "two", name: "unmanaged", status: "inactive" };

test("release discovery follows tag cursors and reports incomplete lists without changing setup suggestions", async () => {
  const image = { namespace: "example", name: "runners/linux" };
  const calls: (string | undefined)[] = [];
  let second: unknown = { items: [{ name: "2.0.0" }], cursor: null };
  const client = new BunnyClient({
    accessKey: fixtureKey,
    fetch: async (_url, init) => {
      const { cursor } = JSON.parse(String(init.body));
      calls.push(cursor);
      return Response.json(
        cursor
          ? second
          : {
              items: [{ name: "1.0.0" }],
              cursor: "opaque+token",
              meta: { totalItems: 2 },
            },
      );
    },
  });
  let incomplete = 0;
  const discover = () =>
    client.listImageTags("github", image, undefined, () => {
      incomplete++;
    });
  expect(await client.listImageTags("github", image)).toEqual(["1.0.0"]);
  expect(await discover()).toEqual(["1.0.0", "2.0.0"]);
  expect(calls).toEqual([undefined, undefined, "opaque+token"]);
  expect(incomplete).toBe(0);
  second = { items: [{ name: "1.0.0" }], cursor: "opaque+token" };
  expect(await discover()).toEqual(["1.0.0"]);
  expect(incomplete).toBe(1);
  second = { items: [{ name: "2.0.0" }], meta: { totalItems: 3 } };
  expect(await discover()).toEqual(["1.0.0", "2.0.0"]);
  expect(incomplete).toBe(2);
});

test("lists all app pages, forwarding the opaque response cursor as a query parameter", async () => {
  const cursor = "a+/==";
  await withBunny(
    (url) => {
      const next = url.searchParams.get("nextCursor");
      if (next === null) {
        return Response.json({
          items: [runnerApp],
          meta: { totalItems: 2 },
          cursor,
        });
      }
      expect(next).toBe(cursor);
      return Response.json({ items: [unmanagedApp], cursor: null });
    },
    async (client, requested) => {
      expect(await client.listApps()).toEqual([runnerApp, unmanagedApp]);
      expect(requested.map((url) => url.origin + url.pathname)).toEqual([
        "https://api.bunny.net/mc/apps",
        "https://api.bunny.net/mc/apps",
      ]);
    },
  );
});

test.each([
  [
    "a repeated app cursor instead of returning partial capacity data",
    [
      { items: [runnerApp], cursor: "repeated" },
      { items: [{ ...runnerApp, id: "two" }], cursor: "repeated" },
    ],
  ],
  [
    "an inventory page whose reported total indicates missing apps",
    [{ items: [runnerApp], meta: { totalItems: 2 }, cursor: null }],
  ],
  [
    "a terminal app page when an earlier total shows apps are missing",
    [
      { items: [runnerApp], meta: { totalItems: 3 }, cursor: "more" },
      { items: [unmanagedApp], cursor: null },
    ],
  ],
])("rejects %s", async (_case, pages) => {
  await withBunny(
    (url) => Response.json(pages[url.searchParams.has("nextCursor") ? 1 : 0]),
    async (client, requested) => {
      await expectFailure(client.listApps(), invalidResponse);
      expect(requested).toHaveLength(pages.length);
    },
  );
});

test("requires a matching total when the app cursor is omitted", async () => {
  let meta: { totalItems: number } | undefined;
  await withBunny(
    () => Response.json({ items: [runnerApp], meta }),
    async (client) => {
      await expectFailure(client.listApps(), invalidResponse);
      meta = { totalItems: 1 };
      expect(await client.listApps()).toEqual([runnerApp]);
    },
  );
});

test("rejects a missing Bunny access key during construction", () => {
  expect(() => new BunnyClient({ accessKey: undefined! })).toThrow(
    "Provider read failed (invalid-request)",
  );
});

test("projects app identity and image without retaining provider environment or addresses", async () => {
  const container = {
    id: "template-a",
    name: "agent",
    image: "ghcr.io/example/runner:0.1.0",
    imageDigest: `sha256:${"a".repeat(64)}`,
  };
  await withBunny(
    (url) => {
      expect(url.pathname).toBe("/mc/apps/runner-a");
      return Response.json({
        id: "runner-a",
        name: "ci-linux-01",
        status: "active",
        containerTemplates: [
          {
            ...container,
            environmentVariables: [
              { name: "BUILDKITE_AGENT_TOKEN", value: "fixture-secret" },
            ],
          },
        ],
        containerInstances: [{ podId: "pod-a", nodeIpAddress: "192.0.2.10" }],
      });
    },
    async (client) => {
      expect(await client.getApp("runner-a")).toEqual({
        id: "runner-a",
        name: "ci-linux-01",
        status: "active",
        containers: [container],
      });
    },
  );
});

test("rejects an app identity mismatch and invalid path segment", async () => {
  await withBunny(
    () => Response.json({ ...runnerApp, containerTemplates: [] }),
    async (client, requested) => {
      await expectFailure(client.getApp("runner-a"), invalidResponse);
      await expectFailure(client.getOverview(".."), invalidRequest);
      expect(requested).toHaveLength(1);
    },
  );
});

test("reads overview indicators and keeps missing pod measurements distinct from zero", async () => {
  await withBunny(
    (url) => {
      expect(url.pathname).toBe("/mc/apps/runner-a/overview");
      return Response.json({
        status: "active",
        activeInstances: { indicator: 1 },
        desiredInstances: 1,
        limits: { cpuCores: 8, ramBytes: 512_000_000 },
        regions: [
          {
            region: "DE",
            status: "progressing",
            pods: [
              {
                name: "pod-a",
                status: "ready",
                lastHeartBeat: bucket,
                cpuUsageCores: 0,
                ramUsageBytes: null,
                ephemeralStorageUsageBytes: 10,
                containers: [
                  {
                    id: "container-a",
                    name: "agent",
                    status: "ready",
                    numberOfRestarts: 2,
                    reason: "OOMKilled",
                    message: "private data",
                  },
                ],
              },
            ],
          },
        ],
      });
    },
    async (client) => {
      const overview = await client.getOverview("runner-a");
      expect(JSON.stringify(overview)).not.toContain("private data");
      expect(overview).toMatchObject({
        activeInstances: 1,
        desiredInstances: 1,
        limits: { cpuCores: 8 },
        regions: [
          {
            region: "DE",
            status: "progressing",
            pods: [
              {
                name: "pod-a",
                lastHeartbeat: bucket,
                cpuCores: 0,
                ramBytes: null,
                ephemeralStorageBytes: 10,
                containers: [
                  {
                    name: "agent",
                    restarts: 2,
                    reason: "OOMKilled",
                    exitCode: null,
                  },
                ],
              },
            ],
          },
        ],
      });
    },
  );
});

test("overview container readiness strictly honors explicit ready and healthStatus fields over Running status", async () => {
  const running = { status: "Running", numberOfRestarts: 0 };
  await withBunny(
    () =>
      Response.json({
        status: "Running",
        activeInstances: { indicator: 1 },
        desiredInstances: 1,
        limits: { cpuCores: 8, ramBytes: 32 * 2 ** 30 },
        regions: [
          {
            region: "DE",
            pods: [
              {
                name: "pod-probe",
                status: "Running",
                containers: [
                  { ...running, id: "c1", name: "runner", ready: true },
                  { ...running, id: "c2", name: "postgres", ready: false },
                  {
                    ...running,
                    id: "c3",
                    name: "redis",
                    healthStatus: "unhealthy",
                  },
                  { ...running, id: "c4", name: "legacy" },
                ],
              },
            ],
          },
        ],
      }),
    async (client) => {
      const overview = await client.getOverview("runner-probe");
      const containers = overview.regions[0]?.pods[0]?.containers;
      expect(
        containers?.map((c) => [c.name, isBunnyContainerReady(c)]),
      ).toEqual([
        ["runner", true],
        ["postgres", false],
        ["redis", false],
        ["legacy", true],
      ]);
    },
  );
});

test("keeps provider chart buckets by pod and exposes a summary without interpreting cost", async () => {
  await withBunny(
    (url) => {
      if (url.pathname === "/mc/apps/runner-a/summary") {
        return Response.json({
          monthlyCost: 1.02,
          latencyChart: { [bucket]: 0.1 },
        });
      }
      expect(url.pathname).toBe("/mc/apps/runner-a/statistics/charts");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        fromDate: range.from.toISOString(),
        toDate: range.to.toISOString(),
        granularity: "Minute",
      });
      return Response.json({
        instancesChart: { [bucket]: 1 },
        cpuUsageSplitChart: {
          "pod-a": { region: "DE", chart: { [bucket]: 25 } },
        },
        ramUsageSplitChart: {
          "pod-b": { region: "DE", chart: { [bucket]: null } },
        },
      });
    },
    async (client) => {
      expect(
        await client.getCharts("runner-a", { ...range, granularity: "Minute" }),
      ).toMatchObject({
        instances: [{ at: bucket, value: 1 }],
        cpuPercent: [
          { pod: "pod-a", region: "DE", buckets: [{ at: bucket, value: 25 }] },
        ],
        ramBytes: [
          {
            pod: "pod-b",
            region: "DE",
            buckets: [{ at: bucket, value: null }],
          },
        ],
      });
      expect(await client.getSummary("runner-a")).toEqual({
        monthlyCost: 1.02,
      });
    },
  );
});

test("serializes bounded log queries and projects the transient log page", async () => {
  await withBunny(
    (url) => {
      expect(url.pathname).toBe("/mc/apps/runner-a/logs");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        from: range.from.toISOString(),
        to: range.to.toISOString(),
        pod: "pod-a",
        container: "agent",
        search: "test + check",
        limit: "10",
        offset: "2",
      });
      return Response.json({
        items: [
          {
            logId: "log-a",
            timestamp: bucket,
            message: "Starting agent",
            labels: { pod: "pod-a", container: "agent", region: "DE" },
          },
        ],
        meta: { nextOffset: 3 },
      });
    },
    async (client, requested) => {
      expect(
        await client.getLogs("runner-a", {
          ...range,
          pod: "pod-a",
          container: "agent",
          search: "test + check",
          limit: 10,
          offset: 2,
        }),
      ).toEqual({
        items: [
          {
            id: "log-a",
            timestamp: bucket,
            message: "Starting agent",
            pod: "pod-a",
            container: "agent",
          },
        ],
        nextOffset: 3,
      });
      await expectFailure(
        client.getLogs("runner-a", { ...range, limit: 1_001 }),
        invalidRequest,
      );
      expect(requested).toHaveLength(1);
    },
  );
});

function scopedForbidden(detail?: string) {
  return Response.json(
    { errorKey: "scopedApiKey.forbidden", detail },
    { status: 403 },
  );
}

const deniedWithDetail = () => scopedForbidden("fixture-secret");

test("reports scoped permission errors without returning response text", async () => {
  await withBunny(deniedWithDetail, async (client, requested) => {
    const failure = {
      kind: "forbidden",
      status: 403,
      providerCode: "scopedApiKey.forbidden",
      message: "Provider read failed (forbidden)",
    };
    await expectFailure(client.getApp("runner-a"), failure);
    await expectFailure(client.listApps(), failure);
    expect(requested).toHaveLength(2);
  });
  await withBunny(
    () => Response.json({ errorKey: "fixture-secret" }, { status: 403 }),
    async (client) => {
      await expectFailure(client.listApps(), {
        kind: "forbidden",
        status: 403,
        providerCode: undefined,
      });
    },
  );
});

test("reads the account's per-pod ceilings from Bunny limits", async () => {
  await withBunny(
    (url) => {
      expect(url.pathname).toBe("/mc/limits");
      return Response.json({
        maxCpuMilliCoresPerPod: 1_000,
        maxMemoryBytesPerPod: 4 * 2 ** 30,
      });
    },
    async (client) => {
      expect(await client.getPodLimits()).toEqual({
        cpuMillis: 1_000,
        memoryBytes: 4 * 2 ** 30,
      });
    },
  );
});

const fixedNow = Date.parse("2026-11-28T12:15:00Z");
const probeClock = { now: () => fixedNow };
const probeApp = { id: "runner-a", name: "ci-01", status: "active" };

function probeRoutes({
  apps = [probeApp],
  charts,
  summary,
}: {
  apps?: (typeof probeApp)[];
  charts: (url: URL) => Response;
  summary: () => Response;
}) {
  return (url: URL) => {
    switch (url.pathname) {
      case "/dnszone":
      case "/pullzone":
        return new Response(null, { status: 403 });
      case "/mc/apps":
        return Response.json({ items: apps, cursor: null });
      case "/mc/apps/runner-a":
        return Response.json({ ...probeApp, containerTemplates: [] });
      case "/mc/apps/runner-a/statistics/charts":
        return charts(url);
      case "/mc/apps/runner-a/summary":
        return summary();
      default:
        return new Response("unexpected", { status: 404 });
    }
  };
}

const successfulReadChecks = [
  { id: "listApps", label: "List apps", permission: "Read", status: "ok" },
  { id: "getApp", label: "Read app", permission: "Read", status: "ok" },
] as const;

const chartsCheck = {
  id: "getCharts",
  label: "Metrics charts",
  permission: "Statistics",
} as const;
const summaryCheck = {
  id: "getSummary",
  label: "Cost summary",
  permission: "Statistics",
} as const;

const noAccess = { permission: "No access", status: "ok" } as const;
const deniedZoneChecks = [
  { id: "listDnsZones", label: "Manager key · DNS zones", ...noAccess },
  { id: "listPullZones", label: "Manager key · pull zones", ...noAccess },
] as const;

test("probeBunnyPermissions verifies listApps, getApp, statistics charts with fromDate and granularity, and cost summary", async () => {
  await withBunny(
    probeRoutes({
      apps: [{ id: "other-app", name: "other", status: "active" }, probeApp],
      charts(url) {
        expect(url.searchParams.get("fromDate")).toBe(
          "2026-11-28T12:00:00.000Z",
        );
        expect(url.searchParams.get("toDate")).toBe("2026-11-28T12:15:00.000Z");
        expect(url.searchParams.get("granularity")).toBe("Minute");
        return Response.json({ instancesChart: {} });
      },
      summary: () => Response.json({ monthlyCost: 1.5 }),
    }),
    async (client) => {
      const report = await probeBunnyPermissions(client, {
        ...probeClock,
        preferredAppId: "runner-a",
      });
      expect(report).toEqual({
        checkedAt: fixedNow,
        probedAppId: "runner-a",
        checks: [
          ...successfulReadChecks,
          { ...chartsCheck, status: "ok" },
          { ...summaryCheck, status: "ok" },
          ...deniedZoneChecks,
        ],
        missingPermissions: [],
      });
    },
  );
});

test("probeBunnyPermissions reports missing Statistics permission on 403 scopedApiKey.forbidden while distinguishing 5xx errors", async () => {
  await withBunny(
    probeRoutes({ charts: deniedWithDetail, summary: deniedWithDetail }),
    async (client) => {
      const report = await probeBunnyPermissions(client, probeClock);
      expect(report.probedAppId).toBe("runner-a");
      expect(report.missingPermissions).toEqual(["Statistics"]);
      const missing = {
        status: "missing-permission",
        failure: {
          kind: "forbidden",
          status: 403,
          providerCode: "scopedApiKey.forbidden",
        },
      } as const;
      expect(report.checks).toEqual([
        ...successfulReadChecks,
        { ...chartsCheck, ...missing },
        { ...summaryCheck, ...missing },
        ...deniedZoneChecks,
      ]);
    },
  );

  await withBunny(
    probeRoutes({
      charts: () =>
        new Response("upstream error", {
          status: 503,
          headers: { "Retry-After": "0" },
        }),
      summary: () => Response.json({ monthlyCost: 0.25 }),
    }),
    async (client, requested) => {
      const report = await probeBunnyPermissions(client, {
        ...probeClock,
        signal: AbortSignal.timeout(5_000),
      });
      expect(
        requested.filter(
          (url) => url.pathname === "/mc/apps/runner-a/statistics/charts",
        ),
      ).toHaveLength(3);
      expect(report.missingPermissions).toEqual([]);
      expect(
        report.checks.find((check) => check.id === "getCharts"),
      ).toMatchObject({
        status: "unavailable",
        failure: { kind: "unavailable", status: 503 },
      });
    },
  );
});

const noAppStatuses = [
  ["getApp", "skipped"],
  ["getCharts", "skipped"],
  ["getSummary", "skipped"],
  ["listDnsZones", "ok"],
  ["listPullZones", "ok"],
] as const;

test.each([
  [
    "handles zero-app accounts gracefully without falsely flagging missing Statistics",
    probeRoutes({
      apps: [],
      charts: deniedWithDetail,
      summary: deniedWithDetail,
    }),
    [],
    "ok",
  ],
  [
    "flags missing Read on 403 listApps and skips per-app probes when no app ID is known",
    () => scopedForbidden(),
    ["Read"],
    "missing-permission",
  ],
] as const)(
  "probeBunnyPermissions %s",
  async (_case, handle, missingPermissions, listStatus) => {
    await withBunny(handle, async (client, requested) => {
      const report = await probeBunnyPermissions(client, probeClock);
      expect(requested.map(({ pathname }) => pathname).toSorted()).toEqual([
        "/dnszone",
        "/mc/apps",
        "/pullzone",
      ]);
      expect(report.probedAppId).toBeNull();
      expect(report.missingPermissions).toEqual([...missingPermissions]);
      expect(
        report.checks.map((check) => [check.id, check.status] as const),
      ).toEqual([["listApps", listStatus], ...noAppStatuses]);
    });
  },
);

test("a manager key with empty resources can still be too broad, and 401 is inconclusive", async () => {
  await withBunny(
    (url) => {
      if (url.pathname === "/dnszone") return new Response("private response");
      if (url.pathname === "/pullzone")
        return new Response(null, { status: 401 });
      return scopedForbidden();
    },
    async (client) => {
      const report = await probeBunnyPermissions(client);
      expect(report.missingPermissions).toEqual(["Read"]);
      expect(report.checks.slice(4)).toMatchObject([
        { id: "listDnsZones", status: "over-broad" },
        {
          id: "listPullZones",
          status: "unavailable",
          failure: { status: 401 },
        },
      ]);
      expect(JSON.stringify(report)).not.toContain("private");
    },
  );
});

test("runner log requests are metered separately from fleet observation", async () => {
  const observed: string[] = [];
  const client = new BunnyClient({
    accessKey: fixtureKey,
    fetch: async () => Response.json({ items: [] }),
    meter: (purpose) => (outcome) => {
      observed.push(purpose + "/" + outcome);
    },
  });
  await client.getLogs("runner-a", range);
  expect(observed).toEqual(["logs/success"]);
});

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
          items: [{ id: "one", name: "runner", status: "active" }],
          meta: { totalItems: 2 },
          cursor,
        });
      }
      expect(next).toBe(cursor);
      return Response.json({
        items: [{ id: "two", name: "unmanaged", status: "inactive" }],
        cursor: null,
      });
    },
    async (client, requested) => {
      expect(await client.listApps()).toEqual([
        { id: "one", name: "runner", status: "active" },
        { id: "two", name: "unmanaged", status: "inactive" },
      ]);
      expect(requested.map((url) => url.origin + url.pathname)).toEqual([
        "https://api.bunny.net/mc/apps",
        "https://api.bunny.net/mc/apps",
      ]);
    },
  );
});

test("rejects a repeated app cursor instead of returning partial capacity data", async () => {
  await withBunny(
    (url) =>
      Response.json({
        items: [
          {
            id: url.searchParams.has("nextCursor") ? "two" : "one",
            name: "runner",
            status: "active",
          },
        ],
        cursor: "repeated",
      }),
    async (client, requested) => {
      await expect(client.listApps()).rejects.toMatchObject({
        kind: "invalid-response",
      });
      expect(requested).toHaveLength(2);
    },
  );
});

test("rejects an inventory page whose reported total indicates missing apps", async () => {
  await withBunny(
    () =>
      Response.json({
        items: [{ id: "one", name: "runner", status: "active" }],
        meta: { totalItems: 2 },
        cursor: null,
      }),
    async (client) => {
      await expect(client.listApps()).rejects.toMatchObject({
        kind: "invalid-response",
      });
    },
  );
});

test("rejects a terminal app page when an earlier total shows apps are missing", async () => {
  await withBunny(
    (url) =>
      Response.json(
        url.searchParams.has("nextCursor")
          ? {
              items: [{ id: "two", name: "unmanaged", status: "inactive" }],
              cursor: null,
            }
          : {
              items: [{ id: "one", name: "runner", status: "active" }],
              meta: { totalItems: 3 },
              cursor: "more",
            },
      ),
    async (client, requested) => {
      await expect(client.listApps()).rejects.toMatchObject({
        kind: "invalid-response",
      });
      expect(requested).toHaveLength(2);
    },
  );
});

test("requires a matching total when the app cursor is omitted", async () => {
  const app = { id: "one", name: "runner", status: "active" };
  let meta: { totalItems: number } | undefined;
  await withBunny(
    () => Response.json({ items: [app], meta }),
    async (client) => {
      await expect(client.listApps()).rejects.toMatchObject({
        kind: "invalid-response",
      });
      meta = { totalItems: 1 };
      expect(await client.listApps()).toEqual([app]);
    },
  );
});

test("rejects a missing Bunny access key during construction", () => {
  expect(() => new BunnyClient({ accessKey: undefined! })).toThrow(
    "Provider read failed (invalid-request)",
  );
});

test("projects app identity and image without retaining provider environment or addresses", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  await withBunny(
    (url) => {
      expect(url.pathname).toBe("/mc/apps/runner-a");
      return Response.json({
        id: "runner-a",
        name: "ci-linux-01",
        status: "active",
        containerTemplates: [
          {
            id: "template-a",
            name: "agent",
            image: "ghcr.io/example/runner:0.1.0",
            imageDigest: digest,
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
        containers: [
          {
            id: "template-a",
            name: "agent",
            image: "ghcr.io/example/runner:0.1.0",
            imageDigest: digest,
          },
        ],
      });
    },
  );
});

test("rejects an app identity mismatch and invalid path segment", async () => {
  await withBunny(
    () =>
      Response.json({
        id: "another-app",
        name: "other",
        status: "active",
        containerTemplates: [],
      }),
    async (client, requested) => {
      await expect(client.getApp("runner-a")).rejects.toMatchObject({
        kind: "invalid-response",
      });
      await expect(client.getOverview("..")).rejects.toMatchObject({
        kind: "invalid-request",
      });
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
                  {
                    id: "c1",
                    name: "runner",
                    status: "Running",
                    ready: true,
                    numberOfRestarts: 0,
                  },
                  {
                    id: "c2",
                    name: "postgres",
                    status: "Running",
                    ready: false,
                    numberOfRestarts: 0,
                  },
                  {
                    id: "c3",
                    name: "redis",
                    status: "Running",
                    healthStatus: "unhealthy",
                    numberOfRestarts: 0,
                  },
                  {
                    id: "c4",
                    name: "legacy",
                    status: "Running",
                    numberOfRestarts: 0,
                  },
                ],
              },
            ],
          },
        ],
      }),
    async (client) => {
      const overview = await client.getOverview("runner-probe");
      const containers = overview.regions[0]!.pods[0]!.containers;
      expect(isBunnyContainerReady(containers[0]!)).toBe(true);
      expect(isBunnyContainerReady(containers[1]!)).toBe(false);
      expect(isBunnyContainerReady(containers[2]!)).toBe(false);
      expect(isBunnyContainerReady(containers[3]!)).toBe(true);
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
      await expect(
        client.getLogs("runner-a", { ...range, limit: 1_001 }),
      ).rejects.toMatchObject({
        kind: "invalid-request",
      });
      expect(requested).toHaveLength(1);
    },
  );
});

test("reports scoped permission errors without returning response text", async () => {
  await withBunny(
    () =>
      Response.json(
        {
          errorKey: "scopedApiKey.forbidden",
          detail: "fixture-secret",
        },
        { status: 403 },
      ),
    async (client, requested) => {
      await expect(client.getApp("runner-a")).rejects.toMatchObject({
        kind: "forbidden",
        status: 403,
        message: "Provider read failed (forbidden)",
      });
      await expect(client.listApps()).rejects.toMatchObject({
        kind: "forbidden",
        status: 403,
        providerCode: "scopedApiKey.forbidden",
        message: "Provider read failed (forbidden)",
      });
      expect(requested).toHaveLength(2);
    },
  );
  await withBunny(
    () => Response.json({ errorKey: "fixture-secret" }, { status: 403 }),
    async (client) => {
      await expect(client.listApps()).rejects.toMatchObject({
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

const deniedZoneChecks = [
  {
    id: "listDnsZones",
    label: "Manager key · DNS zones",
    permission: "No access",
    status: "ok",
  },
  {
    id: "listPullZones",
    label: "Manager key · pull zones",
    permission: "No access",
    status: "ok",
  },
] as const;

test("probeBunnyPermissions verifies listApps, getApp, statistics charts with fromDate and granularity, and cost summary", async () => {
  const fixedNow = Date.parse("2026-11-28T12:15:00Z");
  await withBunny(
    (url) => {
      if (url.pathname === "/dnszone" || url.pathname === "/pullzone")
        return new Response(null, { status: 403 });
      if (url.pathname === "/mc/apps") {
        return Response.json({
          items: [
            { id: "other-app", name: "other", status: "active" },
            { id: "runner-a", name: "ci-01", status: "active" },
          ],
          cursor: null,
        });
      }
      if (url.pathname === "/mc/apps/runner-a") {
        return Response.json({
          id: "runner-a",
          name: "ci-01",
          status: "active",
          containerTemplates: [],
        });
      }
      if (url.pathname === "/mc/apps/runner-a/statistics/charts") {
        expect(url.searchParams.get("fromDate")).toBe(
          "2026-11-28T12:00:00.000Z",
        );
        expect(url.searchParams.get("toDate")).toBe("2026-11-28T12:15:00.000Z");
        expect(url.searchParams.get("granularity")).toBe("Minute");
        return Response.json({ instancesChart: {} });
      }
      if (url.pathname === "/mc/apps/runner-a/summary") {
        return Response.json({ monthlyCost: 1.5 });
      }
      return new Response("unexpected", { status: 404 });
    },
    async (client) => {
      const report = await probeBunnyPermissions(client, {
        preferredAppId: "runner-a",
        now: () => fixedNow,
      });
      expect(report).toEqual({
        checkedAt: fixedNow,
        probedAppId: "runner-a",
        checks: [
          {
            id: "listApps",
            label: "List apps",
            permission: "Read",
            status: "ok",
          },
          { id: "getApp", label: "Read app", permission: "Read", status: "ok" },
          {
            id: "getCharts",
            label: "Metrics charts",
            permission: "Statistics",
            status: "ok",
          },
          {
            id: "getSummary",
            label: "Cost summary",
            permission: "Statistics",
            status: "ok",
          },
          ...deniedZoneChecks,
        ],
        missingPermissions: [],
      });
    },
  );
});

test("probeBunnyPermissions reports missing Statistics permission on 403 scopedApiKey.forbidden while distinguishing 5xx errors", async () => {
  const fixedNow = Date.parse("2026-11-28T12:15:00Z");
  await withBunny(
    (url) => {
      if (url.pathname === "/dnszone" || url.pathname === "/pullzone")
        return new Response(null, { status: 403 });
      if (url.pathname === "/mc/apps") {
        return Response.json({
          items: [{ id: "runner-a", name: "ci-01", status: "active" }],
          cursor: null,
        });
      }
      if (url.pathname === "/mc/apps/runner-a") {
        return Response.json({
          id: "runner-a",
          name: "ci-01",
          status: "active",
          containerTemplates: [],
        });
      }
      if (
        url.pathname === "/mc/apps/runner-a/statistics/charts" ||
        url.pathname === "/mc/apps/runner-a/summary"
      ) {
        return Response.json(
          { errorKey: "scopedApiKey.forbidden", detail: "fixture-secret" },
          { status: 403 },
        );
      }
      return new Response("unexpected", { status: 404 });
    },
    async (client) => {
      const report = await probeBunnyPermissions(client, {
        now: () => fixedNow,
      });
      expect(report.probedAppId).toBe("runner-a");
      expect(report.missingPermissions).toEqual(["Statistics"]);
      expect(report.checks).toEqual([
        {
          id: "listApps",
          label: "List apps",
          permission: "Read",
          status: "ok",
        },
        { id: "getApp", label: "Read app", permission: "Read", status: "ok" },
        {
          id: "getCharts",
          label: "Metrics charts",
          permission: "Statistics",
          status: "missing-permission",
          failure: {
            kind: "forbidden",
            status: 403,
            providerCode: "scopedApiKey.forbidden",
          },
        },
        {
          id: "getSummary",
          label: "Cost summary",
          permission: "Statistics",
          status: "missing-permission",
          failure: {
            kind: "forbidden",
            status: 403,
            providerCode: "scopedApiKey.forbidden",
          },
        },
        ...deniedZoneChecks,
      ]);
    },
  );

  await withBunny(
    (url) => {
      if (url.pathname === "/dnszone" || url.pathname === "/pullzone")
        return new Response(null, { status: 403 });
      if (url.pathname === "/mc/apps") {
        return Response.json({
          items: [{ id: "runner-a", name: "ci-01", status: "active" }],
          cursor: null,
        });
      }
      if (url.pathname === "/mc/apps/runner-a") {
        return Response.json({
          id: "runner-a",
          name: "ci-01",
          status: "active",
          containerTemplates: [],
        });
      }
      if (url.pathname === "/mc/apps/runner-a/statistics/charts") {
        return new Response("upstream error", { status: 503 });
      }
      if (url.pathname === "/mc/apps/runner-a/summary") {
        return Response.json({ monthlyCost: 0.25 });
      }
      return new Response("unexpected", { status: 404 });
    },
    async (client) => {
      const report = await probeBunnyPermissions(client, {
        now: () => fixedNow,
        signal: AbortSignal.timeout(5_000),
      });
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

test("probeBunnyPermissions handles zero-app accounts gracefully without falsely flagging missing Statistics", async () => {
  const fixedNow = Date.parse("2026-11-28T12:15:00Z");
  await withBunny(
    (url) => {
      if (url.pathname === "/dnszone" || url.pathname === "/pullzone")
        return new Response(null, { status: 403 });
      expect(url.pathname).toBe("/mc/apps");
      return Response.json({ items: [], cursor: null });
    },
    async (client, requested) => {
      const report = await probeBunnyPermissions(client, {
        now: () => fixedNow,
      });
      expect(requested).toHaveLength(3);
      expect(report.probedAppId).toBeNull();
      expect(report.missingPermissions).toEqual([]);
      expect(report.checks.map((check) => [check.id, check.status])).toEqual([
        ["listApps", "ok"],
        ["getApp", "skipped"],
        ["getCharts", "skipped"],
        ["getSummary", "skipped"],
        ["listDnsZones", "ok"],
        ["listPullZones", "ok"],
      ]);
    },
  );
});

test("probeBunnyPermissions flags missing Read on 403 listApps and skips per-app probes when no app ID is known", async () => {
  const fixedNow = Date.parse("2026-11-28T12:15:00Z");
  await withBunny(
    () =>
      Response.json({ errorKey: "scopedApiKey.forbidden" }, { status: 403 }),
    async (client, requested) => {
      const report = await probeBunnyPermissions(client, {
        now: () => fixedNow,
      });
      expect(requested).toHaveLength(3);
      expect(report.probedAppId).toBeNull();
      expect(report.missingPermissions).toEqual(["Read"]);
      expect(report.checks.map((check) => [check.id, check.status])).toEqual([
        ["listApps", "missing-permission"],
        ["getApp", "skipped"],
        ["getCharts", "skipped"],
        ["getSummary", "skipped"],
        ["listDnsZones", "ok"],
        ["listPullZones", "ok"],
      ]);
    },
  );
});

test("a manager key with empty resources can still be too broad, and 401 is inconclusive", async () => {
  await withBunny(
    (url) => {
      if (url.pathname === "/dnszone") return new Response("private response");
      if (url.pathname === "/pullzone")
        return new Response(null, { status: 401 });
      return Response.json(
        { errorKey: "scopedApiKey.forbidden" },
        { status: 403 },
      );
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

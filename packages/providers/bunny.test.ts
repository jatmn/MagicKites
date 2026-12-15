import { expect, test } from "bun:test";
import { BunnyClient } from "./bunny.ts";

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
      if (request.method !== "GET" || request.headers.get("AccessKey") !== fixtureKey) {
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

test("lists all app pages, forwarding the opaque response cursor as a query parameter", async () => {
  const cursor = "a+/==";
  await withBunny((url) => {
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
  }, async (client, requested) => {
    expect(await client.listApps()).toEqual([
      { id: "one", name: "runner", status: "active" },
      { id: "two", name: "unmanaged", status: "inactive" },
    ]);
    expect(requested.map((url) => url.origin + url.pathname)).toEqual([
      "https://api.bunny.net/mc/apps",
      "https://api.bunny.net/mc/apps",
    ]);
  });
});

test("rejects a repeated app cursor instead of returning partial capacity data", async () => {
  await withBunny((url) => Response.json({
    items: [{
      id: url.searchParams.has("nextCursor") ? "two" : "one",
      name: "runner",
      status: "active",
    }],
    cursor: "repeated",
  }), async (client, requested) => {
    await expect(client.listApps()).rejects.toMatchObject({ kind: "invalid-response" });
    expect(requested).toHaveLength(2);
  });
});

test("rejects an inventory page whose reported total indicates missing apps", async () => {
  await withBunny(() => Response.json({
    items: [{ id: "one", name: "runner", status: "active" }],
    meta: { totalItems: 2 },
    cursor: null,
  }), async (client) => {
    await expect(client.listApps()).rejects.toMatchObject({ kind: "invalid-response" });
  });
});

test("rejects a terminal app page when an earlier total shows apps are missing", async () => {
  await withBunny((url) => Response.json(url.searchParams.has("nextCursor") ? {
    items: [{ id: "two", name: "unmanaged", status: "inactive" }],
    cursor: null,
  } : {
    items: [{ id: "one", name: "runner", status: "active" }],
    meta: { totalItems: 3 },
    cursor: "more",
  }), async (client, requested) => {
    await expect(client.listApps()).rejects.toMatchObject({ kind: "invalid-response" });
    expect(requested).toHaveLength(2);
  });
});

test("requires a matching total when the app cursor is omitted", async () => {
  const app = { id: "one", name: "runner", status: "active" };
  let meta: { totalItems: number } | undefined;
  await withBunny(() => Response.json({ items: [app], meta }), async (client) => {
    await expect(client.listApps()).rejects.toMatchObject({ kind: "invalid-response" });
    meta = { totalItems: 1 };
    expect(await client.listApps()).toEqual([app]);
  });
});

test("rejects a missing Bunny access key during construction", () => {
  expect(() => new BunnyClient({ accessKey: undefined! })).toThrow("Provider read failed (invalid-request)");
});

test("projects app identity and image without retaining provider environment or addresses", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  await withBunny((url) => {
    expect(url.pathname).toBe("/mc/apps/runner-a");
    return Response.json({
      id: "runner-a",
      name: "ci-linux-01",
      status: "active",
      containerTemplates: [{
        id: "template-a",
        name: "agent",
        image: "ghcr.io/example/runner:0.1.0",
        imageDigest: digest,
        environmentVariables: [{ name: "BUILDKITE_AGENT_TOKEN", value: "fixture-secret" }],
      }],
      containerInstances: [{ podId: "pod-a", nodeIpAddress: "192.0.2.10" }],
    });
  }, async (client) => {
    expect(await client.getApp("runner-a")).toEqual({
      id: "runner-a",
      name: "ci-linux-01",
      status: "active",
      containers: [{
        id: "template-a",
        name: "agent",
        image: "ghcr.io/example/runner:0.1.0",
        imageDigest: digest,
      }],
    });
  });
});

test("rejects an app identity mismatch and invalid path segment", async () => {
  await withBunny(() => Response.json({
    id: "another-app", name: "other", status: "active", containerTemplates: [],
  }), async (client, requested) => {
    await expect(client.getApp("runner-a")).rejects.toMatchObject({ kind: "invalid-response" });
    await expect(client.getOverview("..")).rejects.toMatchObject({ kind: "invalid-request" });
    expect(requested).toHaveLength(1);
  });
});

test("reads overview indicators and keeps missing pod measurements distinct from zero", async () => {
  await withBunny((url) => {
    expect(url.pathname).toBe("/mc/apps/runner-a/overview");
    return Response.json({
      status: "active",
      activeInstances: { indicator: 1 },
      desiredInstances: 1,
      limits: { cpuCores: 8, ramBytes: 512_000_000 },
      regions: [{
        region: "DE",
        pods: [{
          name: "pod-a",
          status: "ready",
          lastHeartBeat: bucket,
          cpuUsageCores: 0,
          ramUsageBytes: null,
          ephemeralStorageUsageBytes: 10,
          containers: [{ id: "container-a", name: "agent", status: "ready", numberOfRestarts: 0 }],
        }],
      }],
    });
  }, async (client) => {
    expect(await client.getOverview("runner-a")).toMatchObject({
      activeInstances: 1,
      desiredInstances: 1,
      limits: { cpuCores: 8 },
      regions: [{
        region: "DE",
        pods: [{
          name: "pod-a",
          lastHeartbeat: bucket,
          cpuCores: 0,
          ramBytes: null,
          ephemeralStorageBytes: 10,
          containers: [{ name: "agent", restarts: 0, exitCode: null }],
        }],
      }],
    });
  });
});

test("keeps provider chart buckets by pod and exposes a summary without interpreting cost", async () => {
  await withBunny((url) => {
    if (url.pathname === "/mc/apps/runner-a/summary") {
      return Response.json({ monthlyCost: 1.02, latencyChart: { [bucket]: 0.1 } });
    }
    expect(url.pathname).toBe("/mc/apps/runner-a/statistics/charts");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      fromDate: range.from.toISOString(),
      toDate: range.to.toISOString(),
      granularity: "Minute",
    });
    return Response.json({
      instancesChart: { [bucket]: 1 },
      cpuUsageSplitChart: { "pod-a": { region: "DE", chart: { [bucket]: 25 } } },
      ramUsageSplitChart: { "pod-b": { region: "DE", chart: { [bucket]: null } } },
    });
  }, async (client) => {
    expect(await client.getCharts("runner-a", { ...range, granularity: "Minute" })).toMatchObject({
      instances: [{ at: bucket, value: 1 }],
      cpuPercent: [{ pod: "pod-a", region: "DE", buckets: [{ at: bucket, value: 25 }] }],
      ramBytes: [{ pod: "pod-b", region: "DE", buckets: [{ at: bucket, value: null }] }],
    });
    expect(await client.getSummary("runner-a")).toEqual({ monthlyCost: 1.02 });
  });
});

test("serializes bounded log queries and projects the transient log page", async () => {
  await withBunny((url) => {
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
      items: [{
        logId: "log-a",
        timestamp: bucket,
        message: "Starting agent",
        labels: { pod: "pod-a", container: "agent", region: "DE" },
      }],
      meta: { nextOffset: 3 },
    });
  }, async (client, requested) => {
    expect(await client.getLogs("runner-a", {
      ...range, pod: "pod-a", container: "agent", search: "test + check", limit: 10, offset: 2,
    })).toEqual({
      items: [{
        id: "log-a", timestamp: bucket, message: "Starting agent", pod: "pod-a", container: "agent",
      }],
      nextOffset: 3,
    });
    await expect(client.getLogs("runner-a", { ...range, limit: 1_001 })).rejects.toMatchObject({
      kind: "invalid-request",
    });
    expect(requested).toHaveLength(1);
  });
});

test("reports scoped permission errors without returning response text", async () => {
  await withBunny(() => Response.json({
    errorKey: "scopedApiKey.forbidden", detail: "fixture-secret",
  }, { status: 403 }), async (client, requested) => {
    await expect(client.getApp("runner-a")).rejects.toMatchObject({
      kind: "forbidden", status: 403, message: "Provider read failed (forbidden)",
    });
    await expect(client.listApps()).rejects.toMatchObject({
      kind: "forbidden", status: 403, providerCode: "scopedApiKey.forbidden", message: "Provider read failed (forbidden)",
    });
    expect(requested).toHaveLength(2);
  });
  await withBunny(() => Response.json({ errorKey: "fixture-secret" }, { status: 403 }), async (client) => {
    await expect(client.listApps()).rejects.toMatchObject({ kind: "forbidden", status: 403, providerCode: undefined });
  });
});

test("reads the account's per-pod ceilings from Bunny limits", async () => {
  await withBunny((url) => {
    expect(url.pathname).toBe("/mc/limits");
    return Response.json({ maxCpuMilliCoresPerPod: 1_000, maxMemoryBytesPerPod: 4 * 2 ** 30 });
  }, async (client) => {
    expect(await client.getPodLimits()).toEqual({ cpuMillis: 1_000, memoryBytes: 4 * 2 ** 30 });
  });
});

test("handles null overview limits, null log labels, volume series and release charts", async () => {
  await withBunny((url) => {
    if (url.pathname === "/mc/apps/runner-a/overview") {
      return Response.json({
        status: "active",
        activeInstances: { indicator: 0 },
        desiredInstances: 0,
        limits: null,
        regions: [],
      });
    }
    if (url.pathname === "/mc/apps/runner-a/logs") {
      return Response.json({
        items: [{ logId: "log-null", timestamp: bucket, message: { code: 2 }, labels: null }],
        meta: null,
      });
    }
    return Response.json({
      volumesSplitCapacityChart: { "vol-a": { region: "DE", chart: { [bucket]: 64 } } },
      releases: [{
        time: bucket,
        region: "DE",
        rolledBack: false,
        images: [{ container: "runner", image: "repo/runner", tag: "1.0.0", digest: null }],
      }],
    });
  }, async (client) => {
    expect(await client.getOverview("runner-a")).toEqual({
      status: "active",
      activeInstances: 0,
      desiredInstances: 0,
      limits: { cpuCores: null, ramBytes: null, outboundBytesPerSecond: null },
      regions: [],
    });
    expect(await client.getLogs("runner-a", range)).toEqual({
      items: [{ id: "log-null", timestamp: bucket, pod: null, container: null, message: '{"code":2}' }],
      nextOffset: null,
    });
    expect(await client.getCharts("runner-a", { ...range, granularity: "Hourly" })).toMatchObject({
      volumeCapacity: [{ volume: "vol-a", region: "DE", buckets: [{ at: bucket, value: 64 }] }],
      releases: [{
        at: bucket,
        region: "DE",
        rolledBack: false,
        images: [{ container: "runner", image: "repo/runner", tag: "1.0.0", digest: null }],
      }],
    });
  });
});

test("deduplicates and bounds image tags while rejecting malformed tag entries", async () => {
  let payload: unknown = {
    items: [
      { name: "1.0.0" },
      { name: "_invalid" },
      { name: "1.0.0" },
      ...Array.from({ length: 105 }, (_, i) => ({ name: `v${i}` })),
    ],
  };
  const client = new BunnyClient({
    accessKey: fixtureKey,
    async fetch(url, init) {
      expect(url.pathname).toBe("/mc/registries/tags/paged");
      expect(init.method).toBe("POST");
      expect(new Headers(init.headers).get("AccessKey")).toBe(fixtureKey);
      return Response.json(payload);
    },
  });
  const tags = await client.listImageTags("4821", { namespace: "org", name: "runner" });
  expect(tags[0]).toBe("1.0.0");
  expect(tags).not.toContain("_invalid");
  expect(tags).not.toContain("v97");
  expect(tags).toHaveLength(98);

  payload = { items: [null] };
  await expect(client.listImageTags("4821", { namespace: "org", name: "runner" })).rejects.toMatchObject({
    kind: "invalid-response",
  });
});

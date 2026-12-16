import { expect, test } from "bun:test";
import { brotliDecompressSync } from "node:zlib";
import { createManagerApp, RateLimiter } from "./app.ts";

function app() {
  const seen: string[] = [];
  const handler = async (request: Request) => {
    seen.push(request.url);
    return Response.json(
      {},
      { headers: { "Cache-Control": "public, max-age=60" } },
    );
  };
  const fetch = createManagerApp({
    publicUrl: "https://ci-admin.example.test",
    auth: handler,
    fleet: handler,
    operations: handler,
    policies: handler,
    metrics: handler,
    usage: handler,
    budgets: handler,
    telemetry: handler,
    activity: handler,
    stream: handler,
    releases: handler,
    assets: new Map(),
    ready: () => true,
    limits: {
      login: new RateLimiter(30, 60_000),
      denied: new RateLimiter(120, 60_000),
    },
  });
  const send = (target: string) =>
    fetch(
      new Request(target, { headers: { Host: "ci-admin.example.test" } }),
      "peer",
    );
  return { seen, send };
}

test("hands every handler a URL on PUBLIC_URL, whatever the request line says", async () => {
  const { seen, send } = app();
  await send("http://10.0.0.5:3000/v1/session?view=1");
  await send("http://10.0.0.5:3000/v1/pools/pool-a");
  expect(seen).toEqual([
    "https://ci-admin.example.test/v1/session?view=1",
    "https://ci-admin.example.test/v1/pools/pool-a",
  ]);
  for (const target of [
    "http://10.0.0.5:3000//evil.example/v1/session",
    "http://10.0.0.5:3000/\\evil.example/v1/fleet",
  ]) {
    const response = await send(target);
    expect(response.status).toBe(404);
  }
  expect(
    seen.every((url) => url.startsWith("https://ci-admin.example.test/")),
  ).toBe(true);
});

test("replaces a handler's cache policy with private no-store", async () => {
  const response = await app().send("http://10.0.0.5:3000/v1/fleet");
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
});

test("compresses static assets and large JSON responses when Accept-Encoding includes gzip", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { loadAssets } = await import("./app.ts");
  const dir = mkdtempSync(join(tmpdir(), "app-gzip-"));
  try {
    const html = `<!doctype html><html><body>${"hello magickites ".repeat(80)}</body></html>`;
    const js = `console.log(${JSON.stringify("magickites ".repeat(120))});`;
    writeFileSync(join(dir, "index.html"), html);
    writeFileSync(join(dir, "main-abcd1234.js"), js);
    const assets = await loadAssets(dir);
    const largePayload = {
      items: Array.from({ length: 80 }, (_, i) => ({
        id: `pool-${i}`,
        note: "runner capacity snapshot",
      })),
    };
    const jsonHandler = async () => Response.json(largePayload);
    const fetch = createManagerApp({
      publicUrl: "https://ci-admin.example.test",
      auth: jsonHandler,
      fleet: jsonHandler,
      operations: jsonHandler,
      policies: jsonHandler,
      metrics: jsonHandler,
      usage: jsonHandler,
      budgets: jsonHandler,
      telemetry: jsonHandler,
      activity: jsonHandler,
      stream: jsonHandler,
      releases: jsonHandler,
      assets,
      ready: () => true,
      limits: {
        login: new RateLimiter(30, 60_000),
        denied: new RateLimiter(120, 60_000),
      },
    });
    const send = (path: string, encoding?: string) =>
      fetch(
        new Request(`http://10.0.0.5:3000${path}`, {
          headers: {
            Host: "ci-admin.example.test",
            ...(encoding ? { "Accept-Encoding": encoding } : {}),
          },
        }),
        "peer",
      );

    const plainAsset = await send("/main-abcd1234.js");
    expect(plainAsset.headers.get("Content-Encoding")).toBeNull();
    expect(await plainAsset.text()).toBe(js);

    const brAsset = await send("/main-abcd1234.js", "gzip, br");
    expect(brAsset.headers.get("Content-Encoding")).toBe("br");
    expect(brAsset.headers.get("Vary")).toContain("Accept-Encoding");
    expect(
      new TextDecoder().decode(
        brotliDecompressSync(new Uint8Array(await brAsset.arrayBuffer())),
      ),
    ).toBe(js);

    const gzipAsset = await send("/main-abcd1234.js", "gzip");
    expect(gzipAsset.headers.get("Content-Encoding")).toBe("gzip");
    expect(gzipAsset.headers.get("Vary")).toContain("Accept-Encoding");
    expect(
      new TextDecoder().decode(
        Bun.gunzipSync(new Uint8Array(await gzipAsset.arrayBuffer())),
      ),
    ).toBe(js);

    const qPreferredGzip = await send(
      "/main-abcd1234.js",
      "gzip;q=1.0, br;q=0.1",
    );
    expect(qPreferredGzip.headers.get("Content-Encoding")).toBe("gzip");

    const rejectedBr = await send("/main-abcd1234.js", "br;q=0, gzip");
    expect(rejectedBr.headers.get("Content-Encoding")).toBe("gzip");

    const gzipApi = await send("/v1/fleet", "gzip");
    expect(gzipApi.headers.get("Content-Encoding")).toBe("gzip");
    expect(gzipApi.headers.get("Cache-Control")).toBe("private, no-store");
    expect(
      JSON.parse(
        new TextDecoder().decode(
          Bun.gunzipSync(new Uint8Array(await gzipApi.arrayBuffer())),
        ),
      ),
    ).toEqual(largePayload);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the rate limiter forgets expired windows and bounds tracked keys", () => {
  let now = 0;
  const limiter = new RateLimiter(2, 1_000, () => now, 2);
  limiter.hit("a");
  limiter.hit("a");
  expect(limiter.blockedFor("a")).toBe(1);
  limiter.hit("b");
  limiter.hit("c");
  // "a" was the oldest key, so the bounded map dropped it.
  expect(limiter.blockedFor("a")).toBe(0);
  now = 1_000;
  expect(limiter.blockedFor("b")).toBe(0);
});

test("stopping the control loop waits for a stuck pass only as long as it is told", async () => {
  const { ControlLoop } = await import("./loop.ts");
  const reading = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<never>();
  const unexpected = async () => {
    throw new Error("unexpected call during stalled read");
  };
  const loop = new ControlLoop({
    loop: {
      store: {
        runBatch: () => {
          reading.resolve();
          return stalled.promise;
        },
        submitOperation: unexpected,
      },
      lease: () => ({ holderId: "leader", fence: 1 }),
      buildkite: { listAgents: unexpected, getAgentStatus: unexpected },
      writesEnabled: false,
      verified: new Set(),
      now: Date.now,
    },
    holdsLease: () => true,
    onSubmitted: () => {},
  });
  loop.start();
  await reading.promise;
  try {
    const started = performance.now();
    await loop.stop(50);
    expect(performance.now() - started).toBeLessThan(500);
  } finally {
    stalled.reject(new Error("store unavailable"));
    await loop.stop();
  }
});

test("createFleetReader caps concurrent Bunny getOverview calls at 6 across overlapping batches", async () => {
  const { createFleetReader } = await import("./observe.ts");
  let active = 0;
  let peak = 0;
  let completed = 0;
  let triggeredSecondWave = false;
  const makeRunners = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      runnerId: `${prefix}-runner-${i}`,
      slot: i + 1,
      plannedName: `${prefix}-${i}`,
      appId: `${prefix}-app-${i}`,
      releaseDigest: "sha256:fixture",
      state: "ready",
    }));
  const poolA = {
    poolId: "pool-a",
    revision: 1,
    queueId: "q-1",
    queueKey: "ci-a",
    region: "DE",
    namePattern: "a-%d",
    desiredVersion: "0.2.0",
    runners: makeRunners("a", 12),
  };
  const poolB = {
    poolId: "pool-b",
    revision: 1,
    queueId: "q-2",
    queueKey: "ci-b",
    region: "DE",
    namePattern: "b-%d",
    desiredVersion: "0.2.0",
    runners: makeRunners("b", 12),
  };
  let secondWave: Promise<Awaited<ReturnType<typeof readPools>>> | undefined;
  const readPools = createFleetReader({
    store: {
      runBatch: async () => {
        throw new Error("unexpected supervisor read");
      },
      listPools: (selection) =>
        selection === "*"
          ? [poolA, poolB]
          : [poolA, poolB].filter(({ poolId }) => selection.includes(poolId)),
    },
    bunny: {
      getOverview: async () => {
        peak = Math.max(peak, ++active);
        await Bun.sleep(2);
        active--;
        completed++;
        // Trigger a second pool refresh right as tasks complete to exercise slot handoff races.
        if (!triggeredSecondWave && completed === 1) {
          triggeredSecondWave = true;
          secondWave = readPools({ poolIds: ["pool-b"] });
        }
        return {
          status: "active",
          activeInstances: 1,
          desiredInstances: 1,
          limits: { cpuCores: 2, ramBytes: 1024, outboundBytesPerSecond: null },
          regions: [],
        };
      },
    },
    buildkite: {
      listAgents: async () => [],
      getAgent: async () => {
        throw new Error("unused");
      },
      getAgentStatus: async () => {
        throw new Error("unused");
      },
    },
  });
  const [a] = await readPools({ poolIds: ["pool-a"] });
  expect(secondWave).toBeDefined();
  const [b] = await secondWave!;
  expect(a?.current?.runners).toHaveLength(12);
  expect(b?.current?.runners).toHaveLength(12);
  expect(peak).toBe(6);
});

test("startup readiness serves 503 starting for API calls and auto-retrying HTML for browsers, and recovers via backoff", async () => {
  const {
    BootstrapExhaustedError,
    bootstrapWithBackoff,
    createStartingHandler,
  } = await import("./app.ts");
  let failed = false;
  const starting = createStartingHandler(
    "https://ci-admin.example.test",
    () => failed,
    ["old.example.org"],
  );
  const alias = (path: string) =>
    starting(
      new Request("http://manager" + path, {
        headers: { Host: "old.example.org" },
      }),
    );
  expect((await alias("/auth/github/start")).headers.get("Location")).toBe(
    "https://ci-admin.example.test/auth/github/start",
  );
  expect((await alias("/v1/telemetry")).status).toBe(503);
  failed = true;
  expect(await (await alias("/readyz")).json()).toMatchObject({
    reason: "startup-database-failed",
  });
  failed = false;

  // Rejects foreign Host even while booting.
  const wrongHost = await starting(
    new Request("http://10.0.0.5:3000/", { headers: { Host: "evil.example" } }),
  );
  expect(wrongHost.status).toBe(421);

  // Browser navigation gets an auto-retrying HTML Starting page.
  const htmlRes = await starting(
    new Request("http://10.0.0.5:3000/", {
      headers: { Host: "ci-admin.example.test", Accept: "text/html" },
    }),
  );
  expect(htmlRes.status).toBe(503);
  expect(htmlRes.headers.get("Retry-After")).toBe("5");
  expect(htmlRes.headers.get("Content-Type")).toContain("text/html");
  const html = await htmlRes.text();
  expect(html).toContain("Starting…");
  expect(html).toContain('http-equiv="refresh"');

  const blocked = createStartingHandler(
    "https://ci-admin.example.test",
    () => true,
  );
  const headers = { Host: "ci-admin.example.test" };
  expect(
    await (
      await blocked(new Request("http://10.0.0.5:3000/", { headers }))
    ).text(),
  ).toContain("could not connect to its database");
  expect(
    await (
      await blocked(new Request("http://10.0.0.5:3000/v1/session", { headers }))
    ).json(),
  ).toEqual({ error: "starting", reason: "startup-database-failed" });

  // API calls and /readyz get structured 503 starting JSON.
  const fleetRes = await starting(
    new Request("http://10.0.0.5:3000/v1/fleet", {
      headers: { Host: "ci-admin.example.test" },
    }),
  );
  expect(fleetRes.status).toBe(503);
  expect(fleetRes.headers.get("Retry-After")).toBe("5");
  expect(await fleetRes.json()).toEqual({
    error: "fleet-unavailable",
    reason: "starting",
  });

  for (const path of ["/v1/session", "/readyz"]) {
    const res = await starting(
      new Request(`http://10.0.0.5:3000${path}`, {
        headers: { Host: "ci-admin.example.test" },
      }),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "starting", reason: "starting" });
  }

  // bootstrapWithBackoff retries initial failures with backoff and returns once DB opens.
  let attempts = 0;
  const retries: Array<{ attempt: number; delayMs: number }> = [];
  const opened = await bootstrapWithBackoff(
    async () => {
      attempts++;
      if (attempts < 3) throw new Error("db unreachable");
      return { ready: true };
    },
    {
      initialDelayMs: 10,
      maxDelayMs: 40,
      onRetry: (attempt, delayMs) => retries.push({ attempt, delayMs }),
    },
  );
  expect(opened).toEqual({ ready: true });
  expect(attempts).toBe(3);
  expect(retries).toEqual([
    { attempt: 1, delayMs: 10 },
    { attempt: 2, delayMs: 20 },
  ]);

  // Permanent failure hits the bounded cap instead of looping forever.
  let boundedAttempts = 0;
  await expect(
    bootstrapWithBackoff(
      async () => {
        boundedAttempts++;
        throw new Error("permanent database misconfiguration");
      },
      {
        initialDelayMs: 5,
        maxDelayMs: 10,
        maxAttempts: 3,
      },
    ),
  ).rejects.toBeInstanceOf(BootstrapExhaustedError);
  expect(boundedAttempts).toBe(3);

  // Elapsed wait cap also stops retries cleanly.
  let clock = 0;
  await expect(
    bootstrapWithBackoff(
      async () => {
        clock += 60;
        throw new Error("still down");
      },
      {
        initialDelayMs: 5,
        maxWaitMs: 50,
        now: () => clock,
      },
    ),
  ).rejects.toBeInstanceOf(BootstrapExhaustedError);

  // Aborting stops bootstrap retries cleanly.
  const abort = new AbortController();
  const pending = bootstrapWithBackoff(
    async () => {
      throw new Error("still down");
    },
    {
      signal: abort.signal,
      initialDelayMs: 5_000,
      onRetry: () => abort.abort(),
    },
  );
  expect(await pending).toBeNull();
});

test("createFleetReader settles promptly even when provider reads reject asynchronously", async () => {
  const { createFleetReader } = await import("./observe.ts");
  const pool = {
    poolId: "pool-reject",
    revision: 1,
    queueId: "q-1",
    queueKey: "ci-a",
    region: "DE",
    namePattern: "a-%d",
    desiredVersion: "0.2.0",
    runners: [
      {
        runnerId: "r-1",
        slot: 1,
        plannedName: "a-1",
        appId: "app-1",
        releaseDigest: "sha256:fixture",
        state: "ready",
      },
    ],
  };
  const readPools = createFleetReader({
    store: {
      listPools: () => [pool],
      runBatch: async () => {
        throw new Error("unexpected supervisor read");
      },
    },
    bunny: {
      getOverview: async () => {
        throw new Error("unexpected bunny crash");
      },
    },
    buildkite: {
      listAgents: async () => {
        throw new Error("unexpected buildkite crash");
      },
      getAgent: async () => {
        throw new Error("unexpected");
      },
      getAgentStatus: async () => {
        throw new Error("unexpected");
      },
    },
    responseBudgetMs: 2_000,
  });
  const t0 = performance.now();
  const [snapshot] = await readPools({ allPools: true });
  expect(performance.now() - t0).toBeLessThan(200);
  expect(snapshot?.id).toBe("pool-reject");
  expect(snapshot?.current).toBeNull();
});

test("in-flight reservations count immediately and a late refund cannot affect a new window", () => {
  let now = 0;
  const limiter = new RateLimiter(2, 1_000, () => now);
  const pending = limiter.reserve("peer");
  const success = limiter.reserve("peer");
  if (typeof pending !== "function" || typeof success !== "function")
    throw new Error("expected two slots");
  expect(limiter.reserve("peer")).toBe(1);
  success();
  success();
  expect(limiter.blockedFor("peer")).toBe(0);
  limiter.hit("peer");
  expect(limiter.blockedFor("peer")).toBe(1);
  now = 1_000;
  limiter.hit("peer");
  limiter.hit("peer");
  pending();
  expect(limiter.blockedFor("peer")).toBe(1);
});

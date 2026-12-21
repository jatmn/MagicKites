import { createApiUsage } from "../../../packages/control/store/api-usage.ts";
import { createHmac, generateKeyPairSync, verify } from "node:crypto";
import { Database } from "bun:sqlite";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubGrants } from "../auth/grants.ts";
import { poolOverview } from "../../web/fleet-model.ts";
import { runnerSetDigest } from "../fleet/maintenance-preview.ts";
import { SecretBox } from "../../../packages/control/engine/secrets.ts";
import { collectAnalyticsJobs } from "../../../packages/control/loop/analytics.ts";
import { minimumPodResourceCeiling } from "../../../packages/control/store/runner-resources.ts";
import {
  releaseOrder,
  syncBuildkiteJobs,
} from "../../../packages/control/store/work-orders.ts";
import { githubRegistration } from "../../../packages/control/store/github-routes.ts";
import { migrations } from "../../../packages/control/store/contracts.ts";
import { SqliteControlStore } from "../../../packages/control/store/sqlite.ts";
import {
  authenticateRunner,
  issueRunnerCredential,
  mintRunnerToken,
} from "../../../packages/control/store/runner-credentials.ts";
import {
  BuildkiteReadClient,
  BuildkiteWriteClient,
  type BuildkiteAgentStatus,
  type BuildkiteRegistration,
} from "../../../packages/providers/buildkite.ts";
import { BunnyClient } from "../../../packages/providers/bunny.ts";
import {
  ProviderError,
  type ProviderFetch,
} from "../../../packages/providers/http.ts";
import { ReleaseCheckError } from "../../../packages/providers/releases.ts";
import { readAlertFacts } from "../../../packages/control/store/activity.ts";
import { computeAlerts } from "./activity.ts";
import { loadAssets } from "./app.ts";
import {
  buildkiteProviders,
  createManager,
  type ManagerParts,
} from "./manager.ts";
import {
  pilotGates,
  type PilotGate,
} from "../../../packages/control/engine/engine.ts";

const publicUrl = "https://ci-admin.example.test";
const queueId = "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b";
const otherQueueId = "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5c";
const agentId = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const jobId = "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f";
const cleanup: Array<() => unknown> = [];

/** Answer the live jobs GraphQL reads with these scheduled command jobs. */
function scheduledJobsResponse(
  init: RequestInit,
  jobs: {
    id: string;
    rules: string[];
    priority: number;
    runnableAt: string;
  }[],
) {
  const { query } = JSON.parse(String(init.body)) as { query: string };
  if (query.includes("LiveJobQueues")) {
    const edges = [queueId, otherQueueId].map((uuid) => ({
      node: { id: "ClusterQueue---" + uuid, uuid },
    }));
    return Response.json({
      data: { organization: { cluster: { queues: { edges } } } },
    });
  }
  const nodes = query.includes("SCHEDULED")
    ? jobs.map((job) => ({
        uuid: job.id,
        state: "SCHEDULED",
        agentQueryRules: job.rules,
        clusterQueue: job.rules.includes("queue=other")
          ? { key: "other", uuid: otherQueueId }
          : { key: "ci-linux", uuid: queueId },
        priority: { number: job.priority },
        runnableAt: job.runnableAt,
        build: { uuid: agentId, number: 1 },
        pipeline: { slug: "ci" },
      }))
    : [];
  return Response.json({
    data: {
      organization: {
        jobs: {
          pageInfo: { hasNextPage: false, endCursor: null },
          edges: nodes.map((node) => ({ node })),
        },
      },
    },
  });
}

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function overview(podName = "pod-1") {
  return {
    status: "Running",
    activeInstances: 1,
    desiredInstances: 1,
    limits: { cpuCores: 2, ramBytes: 4_096, outboundBytesPerSecond: null },
    regions: [
      {
        region: "DE",
        pods: [
          {
            name: podName,
            status: "Running",
            lastHeartbeat: null,
            cpuCores: 0.5,
            ramBytes: 0,
            ephemeralStorageBytes: 10,
            ephemeralStorageLimitBytes: 100,
            outboundBytesPerSecond: null,
            containers: [
              {
                id: "container-1",
                name: "runner",
                status: "Running",
                restarts: 0,
                exitCode: null,
              },
            ],
          },
        ],
      },
    ],
  };
}

function registration(overrides: Record<string, unknown> = {}) {
  return {
    id: agentId,
    graphqlId: "QWdlbnQ=",
    name: "ci-01",
    queue: "ci-linux",
    connectionState: "connected" as const,
    bunnyAppId: "app-a",
    bunnyPodId: "pod-1",
    bunnyRegion: "DE",
    runnerRelease: "0.1.0",
    jobId: null,
    lastJobFinishedAt: null,
    ...overrides,
  };
}

async function fixture(
  options: {
    githubOnly?: boolean | undefined;
    grants?: string | undefined;
    identity?: { id: number; login: string } | undefined;
    extraHosts?: string[] | undefined;
    runnerHttpsProxyIps?: string[] | undefined;
    runnerHttpsProxySecret?: string | undefined;
    bunnyCnameTarget?: string | undefined;
    writes?: boolean | undefined;
    verified?: PilotGate[] | undefined;
    poolArchiveEnabled?: boolean | undefined;
    streamIntervalMs?: number | undefined;
    poolSaveBudgetMs?: number | undefined;
    log?: ManagerParts["log"] | undefined;
    githubAppFetch?: ManagerParts["githubFetch"] | undefined;
    webhookSecret?: string | undefined;
    setupFetch?: ProviderFetch | undefined;
    preflightFetch?: ProviderFetch | undefined;
    analyticsJobs?: ManagerParts["buildkite"]["getAgentJobs"] | undefined;
    maxReplicasPerAppPerRegion?: number | undefined;
    warmObservations?: boolean | undefined;
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "manager-server-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(
    join(directory, "index.html"),
    "<!doctype html><title>Fleet</title>",
  );
  writeFileSync(join(directory, "index-abcd1234.js"), "console.log(1)");
  writeFileSync(join(directory, "notes.txt"), "not served");
  const filename = join(directory, "store.sqlite");
  let now = 1_800_000_000_000;
  const store = new SqliteControlStore(filename, () => now, {
    synchronous: "OFF",
    journalMode: "MEMORY",
  });
  const observe = new Database(filename);
  observe.run("PRAGMA synchronous = OFF");
  cleanup.push(
    () => observe.close(),
    () => store.close(),
  );

  const calls = { overview: 0, agents: 0, status: 0, direct: 0 };
  const created: Array<{ id: string; name: string; status: string }> = [];
  const createdRequests: Array<
    Parameters<ManagerParts["bunnyWrite"]["createRunnerApp"]>[0]
  > = [];
  const providers = {
    overview: async (_appId: string): Promise<ReturnType<typeof overview>> =>
      overview(),
    agents: async (_queue: string) => [registration()],
    agent: async (_id: string): Promise<ReturnType<typeof registration>> => {
      throw new ProviderError("not-found");
    },
    status: async (
      _registration?: BuildkiteRegistration,
    ): Promise<BuildkiteAgentStatus> => ({
      connectionState: "connected",
      activity: { kind: "busy", jobId },
      paused: false,
      pausedAt: null,
      pausedNote: "private note",
      pausedTimeoutInMinutes: null,
    }),
    sessionFailure: false,
    smokePipelineUnavailable: false,
    charts: () =>
      Promise.resolve({
        instances: [],
        cpuPercent: [],
        ramBytes: [],
        trafficBytes: [],
        ephemeralStorageBytes: [],
        ephemeralStorageLimitBytes: [],
        volumeCapacity: [],
        releases: [],
      }) as ReturnType<
        import("../../../packages/providers/bunny.ts").BunnyClient["getCharts"]
      >,
    release: async (): Promise<
      import("../../../packages/providers/releases.ts").PublishedRelease
    > => {
      throw new ReleaseCheckError("no-release");
    },
    /** Runs on each session lookup, for example to move the clock. */
    slowSession: () => {},
    logs: async (
      _appId: string,
      _query: import("../../../packages/providers/bunny.ts").BunnyLogsQuery,
    ) => ({
      items: [
        {
          id: "log-1",
          timestamp: "2027-01-15T07:59:00.000Z",
          pod: "pod-1",
          container: "runner",
          message: "agent started",
        },
      ],
      nextOffset: null as number | null,
    }),
  };
  const bunnySetup =
    options.setupFetch &&
    new BunnyClient({
      accessKey: "fixture-bunny-key",
      fetch: options.setupFetch,
    });
  const buildkiteOptions = {
    organization: "example-org",
    token: "fixture-buildkite-api-token",
    ...(options.setupFetch !== undefined ? { fetch: options.setupFetch } : {}),
  };
  const buildkiteSetup =
    options.setupFetch && new BuildkiteReadClient(buildkiteOptions);
  const buildkitePreflight =
    options.preflightFetch &&
    new BuildkiteReadClient({
      ...buildkiteOptions,
      fetch: options.preflightFetch,
    });
  const buildkiteSetupWrite =
    options.setupFetch && new BuildkiteWriteClient(buildkiteOptions);
  const parts: ManagerParts = {
    ...(options.streamIntervalMs !== undefined
      ? { streamIntervalMs: options.streamIntervalMs }
      : {}),
    ...(options.poolSaveBudgetMs !== undefined
      ? { poolSaveBudgetMs: options.poolSaveBudgetMs }
      : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
    warmObservations: options.warmObservations ?? false,
    config: {
      ...(options.maxReplicasPerAppPerRegion !== undefined
        ? { maxReplicasPerAppPerRegion: options.maxReplicasPerAppPerRegion }
        : {}),
      publicUrl,
      ...(options.extraHosts !== undefined
        ? { extraHosts: options.extraHosts }
        : {}),
      ...(options.runnerHttpsProxyIps !== undefined
        ? { runnerHttpsProxyIps: options.runnerHttpsProxyIps }
        : {}),
      ...(options.runnerHttpsProxySecret
        ? { runnerHttpsProxySecret: options.runnerHttpsProxySecret }
        : {}),
      ...(options.bunnyCnameTarget !== undefined
        ? { bunnyCnameTarget: options.bunnyCnameTarget }
        : {}),
      githubClientId: "fixture-client",
      ...(options.webhookSecret !== undefined
        ? { webhookSecret: options.webhookSecret }
        : {}),
      githubClientSecret: "fixture-secret",
      sessionKey: Buffer.alloc(32, 7).toString("base64url"),
      secretsKey: Buffer.alloc(32, 8).toString("base64url"),
      grants: new GitHubGrants(options.grants ?? "1234:read-only:pool-a"),
      writesEnabled: options.writes ?? false,
      poolArchiveEnabled: options.poolArchiveEnabled ?? false,
      buildkiteOrg: "example-org",
      verified: new Set(options.verified ?? []),
      // The seeded pools pull through this registry.
      releaseRegistryId: "registry",
    },
    store: {
      claimLease: (holderId, ttlMs) => store.claimLease(holderId, ttlMs),
      renewLease: (lease, ttlMs) => store.renewLease(lease, ttlMs),
      releaseLease: (lease) => store.releaseLease(lease),
      applyMigrations: (lease) => store.applyMigrations(lease),
      listPools: (selection) => store.listPools(selection),
      runBatch: (statements) => store.runBatch(statements),
      submitOperation: (command) => store.submitOperation(command),
      create: (record) => store.create(record),
      touch: (tokenHash, expiresAt) => store.touch(tokenHash, expiresAt),
      revoke: (tokenHash, revokedAt) => store.revoke(tokenHash, revokedAt),
      find: (tokenHash) => {
        providers.slowSession();
        return providers.sessionFailure
          ? Promise.reject(
              Object.assign(new Error("store unavailable"), {
                name: "ControlStoreBusyError",
              }),
            )
          : store.find(tokenHash);
      },
    },
    bunny: {
      getOverview: async (appId) => (
        calls.overview++,
        providers.overview(appId)
      ),
      checkKeyScopes: async () => [],
      listApps: async () => created.map((app) => ({ ...app })),
      getApp: async () => {
        throw new ProviderError("not-found");
      },
      getCharts: async () => providers.charts(),
      getSummary: async () => ({ monthlyCost: 1.25 }),
      getLogs: async (appId, query) => providers.logs(appId, query),
      ...(bunnySetup
        ? {
            getPodLimits: bunnySetup.getPodLimits.bind(bunnySetup),
            listRegistries: bunnySetup.listRegistries.bind(bunnySetup),
            listRegions: bunnySetup.listRegions.bind(bunnySetup),
            listImageRepositories:
              bunnySetup.listImageRepositories.bind(bunnySetup),
            listImageTags: bunnySetup.listImageTags.bind(bunnySetup),
            resolveImageDigest: bunnySetup.resolveImageDigest.bind(bunnySetup),
          }
        : {}),
    },
    bunnyWrite: {
      createRunnerApp: async (request) => {
        createdRequests.push(request);
        const app = {
          id: `app-${created.length + 1}`,
          name: request.name,
          status: "active",
        };
        created.push(app);
        return { id: app.id };
      },
      deleteApp: async () => {},
    },
    buildkiteWrite: {
      pauseAgent: async () => {},
      resumeAgent: async () => {},
      ...(buildkiteSetupWrite
        ? {
            createQueueAgentToken:
              buildkiteSetupWrite.createQueueAgentToken.bind(
                buildkiteSetupWrite,
              ),
          }
        : {}),
    },
    upgradeSmoke: {
      matchesCluster: async () => {
        if (providers.smokePipelineUnavailable)
          throw new Error("smoke pipeline unavailable");
        return true;
      },
      start: async () => {},
      read: async () => "pending",
    },
    buildkite: {
      preflightAgentToken:
        buildkitePreflight?.preflightAgentToken.bind(buildkitePreflight) ??
        (async () => ({ status: "verified", warnings: [] })),
      getQueueKey:
        buildkiteSetup?.getQueueKey.bind(buildkiteSetup) ??
        (async () => "changed"),
      ...(buildkiteSetup
        ? {
            listClusters: buildkiteSetup.listClusters.bind(buildkiteSetup),
            listQueues: buildkiteSetup.listQueues.bind(buildkiteSetup),
          }
        : {}),
      ...(options.analyticsJobs !== undefined
        ? { getAgentJobs: options.analyticsJobs }
        : {}),
      listAgents: async (queue) => (calls.agents++, providers.agents(queue)),
      getAgent: async (id) => (calls.direct++, providers.agent(id)),
      getAgentStatus: async (registration) => (
        calls.status++,
        providers.status(registration)
      ),
    },
    assets: await loadAssets(directory),
    // Never GitHub: no release is published in a test unless the test says so.
    releases: { latest: async () => providers.release() },
    holderId: "manager-a",
    fleetResponseBudgetMs: 100,
    now: () => now,
    githubFetch: async (url, init) => {
      if (
        options.githubAppFetch &&
        /^https:\/\/api\.github\.com\/(app|installation|repos)\//.test(url)
      ) {
        return options.githubAppFetch(url, init);
      }
      if (url.includes("access_token")) {
        const code = (init.body as URLSearchParams).get("code");
        return Response.json({
          access_token: code,
          token_type: "bearer",
          scope: "",
        });
      }
      if (url.endsWith("/users/pending"))
        return Response.json({ type: "User", id: 5678, login: "pending" });
      const id = Number(
        new Headers(init.headers).get("Authorization")?.split(" ")[1],
      );
      return Response.json(
        id
          ? { id, login: `account-${id}` }
          : (options.identity ?? { id: 1234, login: "octo" }),
      );
    },
  };
  if (options.githubOnly) {
    parts.config.buildkiteOrg = "";
    Object.assign(
      parts,
      buildkiteProviders(
        { buildkiteOrg: "", buildkiteApiToken: "" },
        createApiUsage(store).client("Buildkite"),
      ),
    );
  }
  const manager = createManager(parts);
  cleanup.push(
    () => manager.lease.stop(),
    () => manager.loop.stop(),
  );
  // The CDN connects over HTTP and forwards the public Host header.
  const send = (
    path: string,
    init: RequestInit & {
      host?: string | undefined;
      peer?: string | undefined;
    } = {},
  ) => {
    const headers = new Headers(init.headers);
    headers.set("Host", init.host ?? "ci-admin.example.test");
    return manager.app(
      new Request(`http://10.0.0.5:3000${path}`, { ...init, headers }),
      init.peer ?? "203.0.113.1",
    );
  };
  return {
    ...manager,
    parts,
    store,
    observe,
    calls,
    providers,
    send,
    directory,
    created,
    createdRequests,
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

function seed(observe: Database) {
  for (const pool of ["pool-a", "pool-b"]) {
    observe
      .query(
        `
      INSERT INTO pools (pool_id, org_slug, cluster_id, queue_id, queue_key, region, registry_id,
        name_pattern, encrypted_agent_token, desired_version)
      VALUES (?, 'org', 'cluster', ?, 'ci-linux', 'DE', 'registry', 'ci-%02d', x'CAFE', '0.1.0')
    `,
      )
      .run(pool, queueId);
  }
  observe
    .query(
      `
    INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state,
      create_request_key, created_at)
    VALUES ('runner-a', 'pool-a', 1, 'ci-01', 'app-a', 'sha256:fixture', 'ready', 'request-a', 1)
  `,
    )
    .run();
}

async function signIn(
  send: Awaited<ReturnType<typeof fixture>>["send"],
): Promise<string> {
  const start = await send("/auth/github/start");
  expect(start.status).toBe(302);
  const transaction = start.headers.get("Set-Cookie")!.split(";")[0]!;
  const state = new URL(start.headers.get("Location")!).searchParams.get(
    "state",
  )!;
  const callback = await send(
    `/auth/github/callback?code=fixture-code&state=${state}`,
    {
      headers: { Cookie: transaction },
    },
  );
  expect(callback.status).toBe(302);
  expect(callback.headers.get("Location")).toBe("/");
  return callback.headers.get("Set-Cookie")!.split(";")[0]!;
}

async function accessFixture(writes = false) {
  const identity = { id: 1234, login: "octo" };
  const f = await fixture({
    grants: "1234:admin:*",
    identity,
    writes,
    streamIntervalMs: 10,
  });
  await f.lease.step();
  const admin = await sessionWithCsrf(f.send);
  const directory = async () =>
    (await f.send("/v1/access", { headers: admin({}).headers })).json();
  const edit = async (change: Record<string, unknown>, status = 200) => {
    const response = await f.send(
      "/v1/access",
      admin({ revision: (await directory()).revision, ...change }),
    );
    expect(response.status).toBe(status);
    return response.json();
  };
  const callback = async (id: number, link?: string) => {
    identity.id = id;
    identity.login = `account-${id}`;
    const start = await f.send(
      "/auth/github/start",
      link
        ? {
            method: "POST",
            headers: { Origin: publicUrl, "Content-Type": "text/plain" },
            body: link,
          }
        : {},
    );
    expect(start.status).toBe(link ? 200 : 302);
    const location = link
      ? (await start.json()).location
      : start.headers.get("Location")!;
    if (link) expect(location).not.toContain(link);
    const state = new URL(location).searchParams.get("state");
    return f.send(`/auth/github/callback?code=${id}&state=${state}`, {
      headers: {
        Cookie: start.headers.get("Set-Cookie")!.split(";")[0]!,
        Accept: "text/html",
      },
    });
  };
  return { ...f, admin, directory, edit, callback, identity };
}

test("access requests, named grants, scoped teams and immediate revocation use the real session and fleet paths", async () => {
  const { send, edit, directory, callback, observe, admin } =
    await accessFixture();
  seed(observe);
  const denied = await callback(321);
  expect(denied.status).toBe(403);
  expect(await denied.text()).toContain("No access");
  expect(denied.headers.get("Set-Cookie")).toBeNull();
  expect(
    observe.query("SELECT * FROM web_sessions WHERE github_user_id=321").all(),
  ).toEqual([]);
  expect((await directory()).requests).toMatchObject([
    { id: 321, login: "account-321" },
  ]);
  await edit({ action: "ignore", id: 321 });
  expect((await directory()).requests).toHaveLength(0);
  await callback(321);
  await edit({
    action: "permission",
    name: "Observer",
    capabilities: ["view-status", "view-policy", "create-pool", "manage-users"],
  });
  await edit({
    action: "approve",
    id: 321,
    grants: [{ role: "Observer", pool: "pool-a" }],
  });
  const cookie = await signIn(send);
  const get = (path: string) => send(path, { headers: { Cookie: cookie } });
  const beforeRead = (await directory()).events;
  expect((await get("/v1/access")).status).toBe(403);
  expect((await directory()).events).toEqual(beforeRead);
  const deniedEdit = await sessionWithCsrf(send);
  expect(
    (await send("/v1/access", deniedEdit({ action: "suspend", id: 1234 })))
      .status,
  ).toBe(403);
  expect((await directory()).events).toContainEqual(
    expect.objectContaining({ actor: 321, action: "Denied access management" }),
  );
  expect(
    (
      await send("/v1/access", {
        method: "POST",
        headers: { Cookie: admin({}).headers.Cookie },
      })
    ).status,
  ).toBe(401);
  expect((await get("/v1/session")).status).toBe(200);
  expect((await get("/v1/usage")).status).toBe(403);
  expect((await get("/v1/pools/pool-b")).status).toBe(404);
  await edit({
    action: "team",
    name: "Operators",
    members: [321],
    grants: [{ role: "manager", pool: "pool-b" }],
  });
  const current = await (await get("/v1/session")).json();
  expect(current.capabilities.installation).toEqual([]);
  expect(current.scopes.scale).toEqual(["pool-b"]);
  expect(
    (await (await get("/v1/budgets")).json()).budgets.map(
      (b: { scope: { poolId: string } }) => b.scope.poolId,
    ),
  ).toEqual(["pool-b"]);
  expect((await get("/v1/usage?pool=pool-a")).status).toBe(404);
  expect((await get("/v1/usage?pool=pool-b")).status).toBe(200);
  expect((await get("/v1/pools/pool-b")).status).toBe(200);
  expect((await get("/v1/runners/runner-a/logs")).status).toBe(403);
  expect((await get("/v1/analytics?metric=cost&pool=pool-a")).status).toBe(404);
  expect(
    (await get("/v1/analytics?metrics=cost,passed&group=pool")).status,
  ).toBe(200);
  await edit({ action: "delete-team", name: "Operators" });
  expect((await get("/v1/pools/pool-b")).status).toBe(404);
  const stream = await get("/v1/stream?skipInitial=1");
  const reader = stream.body!.getReader();
  await edit({ action: "suspend", id: 321 });
  expect((await get("/v1/session")).status).toBe(401);
  expect((await get("/v1/fleet")).status).toBe(401);
  let events = "";
  for (let i = 0; i < 5; i++) {
    const chunk = await reader.read();
    if (chunk.done) break;
    events += new TextDecoder().decode(chunk.value);
  }
  await reader.cancel();
  expect(events).toContain("event: end");
  await edit({ action: "resume", id: 321 });
  expect((await get("/v1/session")).status).toBe(401);
  const again = await signIn(send);
  await edit({ action: "remove", id: 321 });
  expect(
    (await send("/v1/session", { headers: { Cookie: again } })).status,
  ).toBe(401);
  await edit({ action: "suspend", id: 1234 }, 400);
  await edit({ action: "remove", id: 1234 }, 400);
  expect(
    (await send("/v1/access", admin({ action: "update", revision: 0 }))).status,
  ).toBe(409);
  expect((await directory()).events).toContainEqual(
    expect.objectContaining({ actor: 321, action: "Denied sign-in" }),
  );
  expect((await directory()).events).toContainEqual(
    expect.objectContaining({ actor: 1234, action: "suspend" }),
  );
});

test("access history and first-time requests stay bounded while retaining signed-in profiles", async () => {
  const { observe, callback, edit } = await accessFixture();
  observe.exec(`
    WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1000)
    INSERT INTO access_identities (account_id, login, requested_at) SELECT n, 'pending', n FROM seq;
    WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 9999)
    INSERT INTO access_events (at, actor, action, detail) SELECT n, 321, 'Denied sign-in', 'pending' FROM seq;
  `);
  expect((await callback(2001)).status).toBe(403);
  expect(
    observe.query("SELECT count(*) AS n FROM access_events").get(),
  ).toEqual({ n: 10000 });
  expect(
    observe
      .query("SELECT action, actor FROM access_events ORDER BY id DESC LIMIT 1")
      .get(),
  ).toEqual({ action: "Denied sign-in", actor: 2001 });
  expect(
    observe
      .query(
        "SELECT count(*) AS n FROM access_identities WHERE requested_at IS NOT NULL",
      )
      .get(),
  ).toEqual({ n: 1000 });
  expect(
    observe
      .query("SELECT account_id FROM access_identities WHERE account_id = 1")
      .get(),
  ).toBeNull();
  await edit({ action: "ignore", id: 2001 });
  expect(
    observe
      .query("SELECT account_id FROM access_identities WHERE account_id = 2001")
      .get(),
  ).toBeNull();
  expect(
    observe
      .query("SELECT login FROM access_identities WHERE account_id = 1234")
      .get(),
  ).toEqual({ login: "octo" });
});

test("a queued scale operation rechecks the initiating team's current grants before dispatch", async () => {
  const f = await accessFixture(true);
  cleanup.push(() => f.pump.stop());
  await f.loop.stop();
  // Hold the scheduled pass until after the team has been edited.
  f.pump.kick = () => {};
  expect((await f.send("/v1/pools", f.admin(newPool))).status).toBe(201);
  await f.send(
    "/v1/policies/fleet",
    f.admin({ applicationQuota: 10, fleetCeiling: 4, revision: 0 }, "PUT"),
  );
  await f.edit({
    action: "add",
    login: "pending",
    grants: [{ role: "read-only", pool: "pool-c" }],
  });
  await f.edit({
    action: "team",
    name: "Operators",
    members: [5678],
    grants: [{ role: "manager", pool: "pool-c" }],
  });
  f.identity.id = 5678;
  const write = await sessionWithCsrf(f.send);
  const response = await f.send(
    "/v1/pools/pool-c/operations",
    write({ action: "scale", runners: 1, revision: 1 }, "POST", {
      "Idempotency-Key": "team-scale",
    }),
  );
  expect(response.status).toBe(202);
  await f.edit({ action: "delete-team", name: "Operators" });
  await f.pump.pass();
  expect(
    f.observe
      .query("SELECT phase, error_code FROM operations WHERE kind='scale'")
      .get(),
  ).toEqual({ phase: "deferred", error_code: "authorization-revoked" });
  expect(f.created).toHaveLength(0);
  await f.edit({ action: "update", id: 5678, grants: [] });
  await f.edit({
    action: "update",
    id: 5678,
    grants: [{ role: "manager", pool: "pool-c" }],
  });
  expect(
    (await f.send("/v1/session", { headers: write({}).headers })).status,
  ).toBe(401);
});

test("links are single-use and expire, login invites follow numeric IDs through renames", async () => {
  const { edit, directory, callback, advance } = await accessFixture();
  const invite = {
    action: "invite",
    grants: [{ role: "read-only", pool: "pool-a" }],
    hours: 1,
  };
  const { link } = await edit(invite);
  expect(JSON.stringify(await directory())).not.toContain(link);
  const redeemed = await Promise.all([callback(32, link), callback(33, link)]);
  expect(redeemed.map((r) => r.status).sort()).toEqual([302, 403]);
  expect((await directory()).invites).toHaveLength(0);
  const { link: expired } = await edit(invite);
  advance(3_600_000);
  expect((await callback(34, expired)).status).toBe(403);
  await edit({ ...invite, login: "pending" });
  await edit({
    ...invite,
    login: "pending",
    grants: [{ role: "manager", pool: "pool-b" }],
  });
  expect((await callback(35)).status).toBe(403);
  expect((await callback(5678)).status).toBe(302);
  expect((await directory()).users).toContainEqual(
    expect.objectContaining({
      id: 5678,
      login: "account-5678",
      active: true,
      direct: [
        { role: "read-only", pool: "pool-a" },
        { role: "manager", pool: "pool-b" },
      ],
    }),
  );
});

test("an invite remains pending while its permission set grants nothing in the invited pool", async () => {
  const { edit, directory, callback } = await accessFixture();
  const permission = {
    action: "permission",
    name: "Observer",
    capabilities: ["view-status"],
  };
  await edit(permission);
  const { link } = await edit({
    action: "invite",
    grants: [{ role: "Observer", pool: "pool-a" }],
    hours: 1,
  });
  await edit({ ...permission, capabilities: ["create-pool"] });
  expect((await callback(32, link)).status).toBe(403);
  const pending = await directory();
  expect(pending.invites).toHaveLength(1);
  expect(pending.events).not.toContainEqual(
    expect.objectContaining({ action: "Accepted invite" }),
  );
  await edit(permission);
  expect((await callback(33, link)).status).toBe(302);
  expect((await directory()).invites).toHaveLength(0);
  expect((await callback(32)).status).toBe(403);
});

test("an installation Admin added by login cannot remove the final Admin after bootstrap changes", async () => {
  const { parts, edit, identity, send, lease, callback } =
    await accessFixture();
  await edit({
    action: "add",
    login: "pending",
    grants: [{ role: "admin", pool: "*" }],
  });
  await edit({
    action: "permission",
    name: "Delegates",
    capabilities: ["manage-users"],
  });
  expect((await callback(321)).status).toBe(403);
  await edit({
    action: "approve",
    id: 321,
    grants: [{ role: "Delegates", pool: "*" }],
  });
  identity.id = 5678;
  identity.login = "renamed";
  const write = await sessionWithCsrf(send);
  await lease.stop();
  const manager = createManager({
    ...parts,
    config: { ...parts.config, grants: new GitHubGrants("") },
  });
  cleanup.push(
    () => manager.lease.stop(),
    () => manager.loop.stop(),
  );
  await manager.lease.step();
  const init = write({ revision: 3, action: "update", id: 5678, grants: [] });
  const response = await manager.app(
    new Request(publicUrl + "/v1/access", {
      ...init,
      headers: { ...init.headers, Host: new URL(publicUrl).host },
    }),
    "127.0.0.1",
  );
  expect(response.status).toBe(409);
  expect(await response.text()).toContain(
    "Keep at least one installation Admin",
  );
});

function isPrivate(response: Response) {
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
}

test("serves the UI before the schema is ready and holds sign-in and fleet routes until then", async () => {
  const { send, lease } = await fixture();
  const index = await send("/");
  expect(index.status).toBe(200);
  isPrivate(index);
  expect(index.headers.get("Content-Security-Policy")).toContain(
    "frame-ancestors 'none'",
  );
  const asset = await send("/index-abcd1234.js");
  expect(asset.headers.get("Cache-Control")).toBe(
    "public, max-age=31536000, immutable",
  );
  expect(await asset.text()).toBe("console.log(1)");
  for (const path of ["/notes.txt", "/index.html", "/v1/policies/pool-a"]) {
    const response = await send(path);
    expect(response.status).toBe(404);
    isPrivate(response);
  }
  expect((await send("/", { method: "POST" })).status).toBe(405);

  for (const path of [
    "/v1/session",
    "/auth/github/start",
    "/v1/fleet",
    "/v1/policies/fleet",
  ]) {
    const response = await send(path);
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("5");
  }
  await lease.step();
  expect(lease.schemaReady).toBe(true);
  for (const path of ["/v1/session", "/v1/fleet"]) {
    const response = await send(path);
    expect(response.status).toBe(401);
    isPrivate(response);
  }
  const redirect = await send("/auth/github/start");
  expect(redirect.status).toBe(302);
  isPrivate(redirect);
});

test("rejects every other Host, including the provider's default hostname", async () => {
  const { send, lease } = await fixture();
  await lease.step();
  for (const host of [
    "ci-admin.example.test.b-cdn.net",
    "mc-1234.bunny.run",
    "evil.example",
  ]) {
    for (const path of [
      "/",
      "/index-abcd1234.js",
      "/v1/fleet",
      "/auth/github/start",
    ]) {
      const response = await send(path, { host });
      expect(response.status).toBe(421);
      isPrivate(response);
    }
  }
});

test("signs in through the forwarded origin and shows only granted pools with provider observations", async () => {
  const { send, lease, observe, calls, advance } = await fixture();
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  expect(session.startsWith("__Host-bk-bunny-session=")).toBe(true);

  const response = await send("/v1/fleet", { headers: { Cookie: session } });
  expect(response.status).toBe(200);
  isPrivate(response);
  const fleet = await response.json();
  expect(fleet.access).toEqual({ githubUserId: 1234, pools: ["pool-a"] });
  expect(fleet.pools).toHaveLength(1);
  expect(fleet.pools[0]).toMatchObject({
    id: "pool-a",
    queue: "ci-linux",
    region: "DE",
    desired: null,
    inFlight: 1,
    status: "observed",
    observed: 1,
    lastObservedAt: 1_800_000_000_000,
  });
  const [runner] = fleet.pools[0].runners;
  expect(runner).toMatchObject({
    id: "runner-a",
    name: "ci-01",
    state: "ready",
    release: "0.1.0",
    digest: "sha256:fixture",
  });
  expect(runner.pods[0]).toMatchObject({
    id: "pod-1",
    region: "DE",
    status: "Running",
    cpuCores: 0.5,
    cpuLimitCores: 2,
    ramBytes: 0,
    containers: [
      {
        id: "container-1",
        name: "runner",
        ready: true,
        restarts: 0,
        exitCode: null,
      },
    ],
    agent: {
      id: agentId,
      name: "ci-01",
      connection: "connected",
      activity: "busy",
      paused: false,
      job: { id: jobId, label: jobId, startedAt: null, webUrl: null },
    },
  });
  expect(fleet.totals).toMatchObject({
    busyAgents: 1,
    connectedAgents: 1,
    readyPods: 1,
  });
  expect(JSON.stringify(fleet)).not.toContain("private note");

  // Viewers share one observation per pool for ten seconds.
  await send("/v1/pools/pool-a", { headers: { Cookie: session } });
  expect(calls).toEqual({ overview: 1, agents: 1, status: 1, direct: 0 });
  advance(10_000);
  expect(
    (await send("/v1/pools/pool-a", { headers: { Cookie: session } })).status,
  ).toBe(200);
  expect(calls).toEqual({ overview: 2, agents: 2, status: 2, direct: 0 });

  // The pool outside the grant never reaches a provider.
  expect(
    (await send("/v1/pools/pool-b", { headers: { Cookie: session } })).status,
  ).toBe(404);
  expect(calls.overview).toBe(2);
});

test("fleet container readiness follows Bunny status even when the agent and metrics are available", async () => {
  const { send, lease, observe, providers, advance } = await fixture();
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const headers = { Cookie: session };
  for (const [status, ready] of [
    ["rEaDy", true],
    ["ACTIVE", true],
    ["Running", true],
    ["Pending", false],
    ["Unknown", false],
    ["Failed", false],
  ] as const) {
    providers.overview = async () => {
      const result = overview();
      const pod = result.regions[0]!.pods[0]!;
      if (ready || status === "Failed") pod.status = status;
      const container = pod.containers[0]!;
      container.status = status;
      container.restarts = 1;
      return result;
    };
    advance(10_000);
    const response = await send("/v1/fleet", { headers });
    expect(response.status).toBe(200);
    const fleet = await response.json();
    const [pod] = fleet.pools[0].runners[0].pods;
    expect(pod.containers[0].ready).toBe(ready);
    expect(pod).toMatchObject({
      status: ready || status === "Failed" ? status : "Running",
      cpuCores: 0.5,
      ramBytes: 0,
      agent: { connection: "connected" },
      containers: [{ status, ready }],
    });
    expect(fleet.totals.readyPods).toBe(ready ? 1 : 0);
    if (ready || status === "Failed") {
      const alertsResponse = await send("/v1/alerts", { headers });
      expect(alertsResponse.status).toBe(200);
      const { alerts } = (await alertsResponse.json()) as {
        alerts: Array<{ kind: string }>;
      };
      const kinds = alerts.map(({ kind }) => kind);
      expect(kinds.includes("pod-failing")).toBe(!ready);
      expect(kinds.includes("container-restarts")).toBe(!ready);
    }
  }
});

test("shows hand-deployed agents on the pool queue when provider writes are off", async () => {
  const { send, lease, observe, providers, calls } = await fixture();
  await lease.step();
  seed(observe);
  observe.run("DELETE FROM runners");
  const secondId = "1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  providers.agents = async () => [
    registration({ name: "manual-runner" }),
    registration({
      id: secondId,
      name: "another-runner",
      bunnyAppId: null,
      bunnyPodId: null,
      bunnyRegion: null,
    }),
    registration({
      id: "3a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      name: "out-of-scope",
      queue: "other-queue",
    }),
  ];
  const session = await signIn(send);
  const response = await send("/v1/fleet", { headers: { Cookie: session } });
  expect(response.status).toBe(200);
  const data = await response.text();
  const fleet = JSON.parse(data);
  expect(fleet.runnerActions.writesEnabled).toBe(false);
  expect(fleet.totals).toMatchObject({
    connectedAgents: 2,
    busyAgents: 2,
    observedRunners: 0,
  });
  expect(fleet.pools).toMatchObject([
    {
      runners: [],
      queueAgents: [
        {
          name: "manual-runner",
          connection: "connected",
          activity: "busy",
          job: { id: jobId },
          managed: false,
          podId: "pod-1",
          region: "DE",
        },
        {
          name: "another-runner",
          connection: "connected",
          managed: false,
          podId: null,
          region: null,
        },
      ],
    },
  ]);
  expect(data).not.toContain("out-of-scope");
  expect(data).not.toContain("private note");
  expect(calls.overview).toBe(0);
});

test("powered-off Jobs distinguishes external capacity, empty queues and a failed refresh", async () => {
  const f = await fixture();
  await f.lease.step();
  seed(f.observe);
  f.observe.run("DELETE FROM pools WHERE pool_id='pool-b'");
  f.observe.run(`UPDATE runners SET previous_queue_json = (
    SELECT json_object('clusterId',cluster_id,'queueId',queue_id,'queueKey',queue_key) FROM pools)`);
  f.observe.run("UPDATE pools SET queue_id=?, queue_key='other', power_off=1", [
    otherQueueId,
  ]);
  f.providers.agents = async (id) =>
    id === queueId
      ? [registration({ bunnyAppId: null, bunnyPodId: null })]
      : [];
  const runnableAt = new Date(f.now()).toISOString();
  const client = new BuildkiteReadClient({
    organization: "org",
    token: "fixture",
    fetch: async (_, init) =>
      scheduledJobsResponse(init, [
        { id: jobId, rules: ["queue=ci-linux"], priority: 1, runnableAt },
        { id: agentId, rules: ["queue=other"], priority: 0, runnableAt },
      ]),
  });
  f.parts.buildkite.listLiveJobs = client.listLiveJobs.bind(client);
  const headers = { Cookie: await signIn(f.send) };
  const waiting = async () =>
    (await (await f.send("/v1/jobs", { headers })).json()).waiting;
  expect(await waiting()).toMatchObject([
    { queue: "ci-linux", waitingReason: "Waiting in Buildkite" },
    { queue: "other", waitingReason: "Pool intake paused" },
  ]);

  f.advance(16_000);
  f.providers.agents = async () => [];
  expect(await waiting()).toMatchObject([
    { queue: "ci-linux", waitingReason: "Pool intake paused" },
    { queue: "other", waitingReason: "Pool intake paused" },
  ]);

  f.advance(16_000);
  f.providers.agents = async () => {
    throw new ProviderError("unavailable");
  };
  expect(await waiting()).toMatchObject([
    { waitingReason: "Waiting in Buildkite" },
    { waitingReason: "Waiting in Buildkite" },
  ]);
});

test("keeps provider gaps distinct from confirmed absence", async () => {
  const { send, lease, observe, providers, advance, calls } = await fixture();
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const pool = async () =>
    (
      await (
        await send("/v1/pools/pool-a", { headers: { Cookie: session } })
      ).json()
    ).pool;

  providers.agents = async () => {
    throw new ProviderError("unavailable");
  };
  expect(await pool()).toMatchObject({
    queueAgents: null,
    runners: [{ pods: [{ agent: "unknown" }] }],
  });

  // The queue list's silence alone confirms nothing.
  advance(10_000);
  providers.agents = async () => [registration({ bunnyPodId: "pod-other" })];
  expect((await pool()).runners[0].pods[0].agent).toBe("unknown");

  advance(10_000);
  providers.agents = async () => [
    registration(),
    registration({ id: "1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d" }),
  ];
  expect((await pool()).runners[0].pods[0].agent).toBe("unknown");

  advance(10_000);
  providers.agents = async () => [registration({ queue: "other-queue" })];
  expect((await pool()).runners[0].pods[0].agent).toBe("unknown");

  // Once matched, a registration that leaves the list is read directly.
  advance(10_000);
  providers.agents = async () => [registration()];
  expect((await pool()).runners[0].pods[0].agent).toMatchObject({
    id: agentId,
    connection: "connected",
  });
  advance(10_000);
  providers.agents = async () => [
    registration(),
    registration({ id: "1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d" }),
  ];
  expect((await pool()).runners[0].pods[0].agent).toBe("unknown");
  advance(10_000);
  providers.agents = async () => [];
  providers.agent = async () =>
    registration({ connectionState: "disconnected" });
  expect((await pool()).runners[0].pods[0].agent).toMatchObject({
    id: agentId,
    connection: "offline",
    activity: "unknown",
  });
  advance(10_000);
  providers.agent = async () =>
    registration({ bunnyPodId: "pod-other", connectionState: "disconnected" });
  expect((await pool()).runners[0].pods[0].agent).toBe("unknown");
  // A 404 shows only that one registration is gone, not that the pod has none.
  advance(10_000);
  providers.agent = async () => {
    throw new ProviderError("not-found");
  };
  expect((await pool()).runners[0].pods[0].agent).toBe("unknown");
  advance(10_000);
  const directReads = calls.direct;
  expect((await pool()).runners[0].pods[0].agent).toBe("unknown");
  expect(calls.direct).toBe(directReads);

  // A pod that leaves the overview drops its remembered registration.
  advance(10_000);
  providers.agents = async () => [registration()];
  await pool();
  advance(10_000);
  providers.overview = async () => overview("pod-2");
  providers.agents = async () => [];
  await pool();
  advance(10_000);
  providers.overview = async () => overview();
  const beforeReturn = calls.direct;
  expect((await pool()).runners[0].pods[0].agent).toBe("unknown");
  expect(calls.direct).toBe(beforeReturn);

  // A runner whose app is already gone has no pods; the rest of the pool stays observed.
  advance(10_000);
  providers.agents = async () => [registration()];
  providers.overview = async () => {
    throw new ProviderError("not-found");
  };
  expect(await pool()).toMatchObject({
    status: "observed",
    observed: 1,
    runners: [{ id: "runner-a", pods: [] }],
  });

  providers.overview = async () => overview();
  advance(10_000);
  const observedAt = (await pool()).lastObservedAt;
  advance(10_000);
  providers.overview = async () => {
    throw new ProviderError("unauthorized");
  };
  expect(await pool()).toMatchObject({
    status: "unknown",
    lastObservedAt: observedAt,
    observed: null,
    runners: null,
    queueAgents: [{ name: "ci-01", connection: "connected", managed: true }],
  });
});

test("rate-limits sign-in starts and repeated denials per client address", async () => {
  const { send, lease } = await fixture();
  await lease.step();
  for (let attempt = 0; attempt < 30; attempt++) {
    expect(
      (await send("/auth/github/start", { peer: "198.51.100.7" })).status,
    ).not.toBe(429);
  }
  const limited = await send("/auth/github/start", { peer: "198.51.100.7" });
  expect(limited.status).toBe(429);
  expect(
    (
      await send("/auth/github/start", {
        peer: "198.51.100.7",
        method: "POST",
        headers: { Origin: publicUrl, "Content-Type": "text/plain" },
        body: "a".repeat(43),
      })
    ).status,
  ).toBe(429);
  expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
  expect(
    (await send("/auth/github/start", { peer: "198.51.100.8" })).status,
  ).toBe(302);

  // Signed-out page loads carry no credentials and never use up the budget.
  for (let attempt = 0; attempt < 200; attempt++) {
    expect((await send("/v1/session", { peer: "198.51.100.9" })).status).toBe(
      401,
    );
  }
  const junk = { Cookie: `__Host-bk-bunny-session=${"A".repeat(43)}` };
  // Logout rejects these requests before reading the session.
  for (let attempt = 0; attempt < 120; attempt++) {
    expect(
      (
        await send("/auth/logout", {
          method: "POST",
          peer: "198.51.100.9",
          headers: junk,
        })
      ).status,
    ).toBe(403);
  }
  for (let attempt = 0; attempt < 120; attempt++) {
    expect(
      (await send("/v1/fleet", { peer: "198.51.100.9", headers: junk })).status,
    ).toBe(401);
  }
  expect(
    (await send("/v1/fleet", { peer: "198.51.100.9", headers: junk })).status,
  ).toBe(429);
  expect(
    (await send("/v1/policies/fleet", { peer: "198.51.100.9", headers: junk }))
      .status,
  ).toBe(429);
  expect(
    (await send("/v1/policies/fleet", { peer: "198.51.100.9" })).status,
  ).toBe(401);
  expect(
    (
      await send("/v1/pools/pool-a/settings", {
        peer: "198.51.100.9",
        headers: junk,
      })
    ).status,
  ).toBe(429);
  expect(
    (await send("/v1/pools/pool-a/settings", { peer: "198.51.100.9" })).status,
  ).toBe(401);
  expect(
    (await send("/v1/metrics", { peer: "198.51.100.9", headers: junk })).status,
  ).toBe(429);
  expect(
    (await send("/v1/stream", { peer: "198.51.100.9", headers: junk })).status,
  ).toBe(429);
  expect(
    (await send("/v1/usage", { peer: "198.51.100.9", headers: junk })).status,
  ).toBe(429);
  expect(
    (await send("/v1/budgets", { peer: "198.51.100.9", headers: junk })).status,
  ).toBe(429);
  expect(
    (
      await send("/v1/telemetry", {
        method: "POST",
        peer: "198.51.100.9",
        headers: junk,
      })
    ).status,
  ).toBe(400);
  expect(
    (await send("/v1/activity", { peer: "198.51.100.9", headers: junk }))
      .status,
  ).toBe(429);
  expect(
    (await send("/v1/releases", { peer: "198.51.100.9", headers: junk }))
      .status,
  ).toBe(429);
  expect(
    (await send("/v1/session", { peer: "198.51.100.9", headers: junk })).status,
  ).toBe(429);
  expect((await send("/v1/session", { peer: "198.51.100.9" })).status).toBe(
    401,
  );
  expect(
    (await send("/auth/github/start", { peer: "198.51.100.9" })).status,
  ).toBe(302);
  expect(
    (
      await send("/auth/logout", {
        method: "POST",
        peer: "198.51.100.9",
        headers: junk,
      })
    ).status,
  ).toBe(403);
  expect(
    (await send("/v1/fleet", { peer: "198.51.100.10", headers: junk })).status,
  ).toBe(401);
});

test("bounds logout session lookups independently of login and API requests", async () => {
  const { send, lease, providers, advance } = await fixture();
  await lease.step();
  let lookups = 0;
  providers.slowSession = () => {
    lookups++;
  };
  const logout = {
    method: "POST",
    headers: {
      Cookie: `__Host-bk-bunny-session=${"A".repeat(43)}`,
      Origin: publicUrl,
      "X-CSRF-Token": "B".repeat(43),
    },
  };

  for (let attempt = 0; attempt < 120; attempt++) {
    expect((await send("/auth/logout", logout)).status).toBe(401);
  }
  const limited = await send("/auth/logout", logout);
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("60");
  expect(
    (
      await send("/auth/logout", {
        ...logout,
        headers: { Cookie: logout.headers.Cookie },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await send("/auth/logout", {
        ...logout,
        headers: { ...logout.headers, Cookie: "other=value" },
      })
    ).status,
  ).toBe(401);
  expect(lookups).toBe(120);

  expect((await send("/auth/github/start")).status).toBe(302);
  expect(
    (await send("/v1/session", { headers: { Cookie: logout.headers.Cookie } }))
      .status,
  ).toBe(401);
  expect(
    (await send("/auth/logout", { ...logout, peer: "198.51.100.9" })).status,
  ).toBe(401);
  advance(60_000);
  expect((await send("/auth/logout", logout)).status).toBe(401);
});

test("a second manager waits for the lease and applies nothing until the first releases it", async () => {
  const first = await fixture();
  await first.lease.step();
  const second = createManager({ ...first.parts, holderId: "manager-b" });
  await second.lease.step();
  expect(second.lease.schemaReady).toBe(false);
  expect(second.lease.lease).toBeNull();
  await first.lease.stop();
  await second.lease.step();
  expect(second.lease.schemaReady).toBe(true);
  expect(second.lease.lease?.fence).toBe(2);
  await second.lease.stop();
});

test("a manager that loses its lease stops claiming to hold it and keeps the applied schema", async () => {
  const first = await fixture();
  await first.lease.step();
  first.advance(30_000);
  const second = createManager({ ...first.parts, holderId: "manager-b" });
  await second.lease.step();
  expect(second.lease.lease?.fence).toBe(2);
  await first.lease.step();
  expect(first.lease.lease).toBeNull();
  expect(first.lease.schemaReady).toBe(true);
  await second.lease.stop();
});

test("readiness identifies the failed startup stage without returning database errors and clears on recovery", async () => {
  const failure = Promise.withResolvers<void>();
  const { lease, parts, send, advance } = await fixture({
    log(event) {
      if (event === "lease-error") failure.resolve();
    },
  });
  const original = parts.store.applyMigrations;
  parts.store.applyMigrations = () => {
    throw new Error("private SQL");
  };
  lease.start(() => {});
  await failure.promise;
  for (const path of ["/v1/session", "/v1/fleet"]) {
    const response = await send(path);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: path === "/v1/fleet" ? "fleet-unavailable" : "starting",
      reason: "startup-migration-failed",
    });
  }
  const claim = parts.store.claimLease;
  parts.store.claimLease = () => null;
  await lease.step();
  expect((await (await send("/v1/session")).json()).reason).toBe(
    "startup-waiting-for-lease",
  );
  parts.store.claimLease = claim;
  parts.store.applyMigrations = async (identity) => {
    expect((await (await send("/v1/session")).json()).reason).toBe(
      "startup-migrating",
    );
    return original(identity);
  };
  advance(30_000);
  await lease.step();
  expect((await send("/v1/session")).status).toBe(401);
});

test("the startup loop reports incompatible migration history and releases the lease", async () => {
  const { lease, observe, store } = await fixture();
  observe.run(
    "INSERT INTO schema_migrations (version, applied_at) VALUES (2, 1)",
  );
  const failure = Promise.withResolvers<boolean>();
  lease.start(() => failure.resolve(true));
  expect(
    await Promise.race([failure.promise, Bun.sleep(250).then(() => false)]),
  ).toBe(true);
  expect(lease.schemaReady).toBe(false);
  expect(store.claimLease("replacement", 30_000)?.fence).toBe(2);
});

test.each(["github", "shared"])(
  "fleet shows supervised %s agents per pool and only binds a single pod",
  async (backend) => {
    const f = await fixture({ grants: "1234:admin:*" });
    await f.lease.step();
    seed(f.observe);
    f.observe.run(
      backend === "github"
        ? `UPDATE pools SET routing_backend = 'github', org_slug = NULL, cluster_id = NULL, queue_id = NULL,
      queue_key = NULL, encrypted_agent_token = NULL`
        : "UPDATE pools SET routing_backend = 'shared'",
    );
    f.observe
      .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state,
    create_request_key, created_at) VALUES ('runner-b', 'pool-b', 1, 'ci-02', 'app-b', 'sha256:b', 'ready', 'request-b', 1)`);
    f.observe.run(
      "UPDATE runners SET supervised = 1, release_version = '0.2.0'",
    );
    await f.store.runBatch(
      ["runner-a", "runner-b"].map((id) =>
        issueRunnerCredential(id, mintRunnerToken().hash),
      ),
    );
    const session = await signIn(f.send);
    const fleet = async () =>
      (await f.send("/v1/fleet", { headers: { Cookie: session } })).json();
    expect((await fleet()).totals.connectedAgents).toBe(0);
    f.observe.run("UPDATE runner_credentials SET token_hash = randomblob(32)");
    f.observe.run(
      "UPDATE runners SET supervisor_paused_at = ?, supervisor_pause_minutes = 5 WHERE runner_id = 'runner-b'",
      [f.parts.now!()],
    );
    f.observe.run(
      "INSERT INTO queue_receipts(buildkite_id, pool_id) VALUES ('active-job', 'pool-a')",
    );
    f.observe.run(
      `INSERT INTO runner_claims(claim_id, runner_id, pool_id, job_id, claimed_at, expires_at)
    VALUES ('order-a', 'runner-a', 'pool-a', 1, ?, ?)`,
      [f.parts.now!(), f.parts.now!() + 60_000],
    );
    f.advance(10_001);
    const data = await fleet();
    expect(data.totals.connectedAgents).toBe(2);
    for (const [index, id] of ["a", "b"].entries()) {
      const expected = {
        id: "supervisor-runner-" + id,
        activity: index ? "idle" : "busy",
        paused: index === 1,
      };
      expect(data.pools[index].queueAgents).toMatchObject([
        { ...expected, podId: "pod-1", managed: true },
      ]);
      expect(data.pools[index].runners[0].pods[0].agent).toMatchObject(
        expected,
      );
    }
    f.providers.overview = async () => {
      const app = overview();
      app.regions[0]!.pods.push(overview("pod-2").regions[0]!.pods[0]!);
      return app;
    };
    f.observe.run(
      "UPDATE runner_credentials SET revoked_at = 1 WHERE runner_id = 'runner-b'",
    );
    f.advance(10_001);
    const ambiguous = await fleet();
    expect(ambiguous.pools[0].queueAgents[0].podId).toBeNull();
    expect(
      ambiguous.pools[0].runners[0].pods.map(
        (pod: { agent: unknown }) => pod.agent,
      ),
    ).toEqual(["unknown", "unknown"]);
    expect(ambiguous.pools[1].queueAgents).toEqual([]);
    f.advance(900_000);
    expect((await fleet()).totals.connectedAgents).toBe(0);
    expect(f.calls).toMatchObject({ agents: 0, direct: 0, status: 0 });
  },
);

test("uses detailed agent status and keeps the matched container identity during a status outage", async () => {
  const { send, lease, observe, providers, advance } = await fixture();
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const fleet = async () =>
    (await send("/v1/fleet", { headers: { Cookie: session } })).json();
  const alertKinds = async () => {
    const response = await send("/v1/alerts", { headers: { Cookie: session } });
    expect(response.status).toBe(200);
    const { alerts } = (await response.json()) as {
      alerts: Array<{ kind: string }>;
    };
    return alerts.map(({ kind }) => kind);
  };

  const status = await providers.status();
  providers.status = async () => ({
    ...status,
    connectionState: "disconnected",
    activity: { kind: "offline" },
  });
  const disconnected = await fleet();
  expect(disconnected.pools[0].runners[0].pods[0].agent).toMatchObject({
    connection: "offline",
  });
  expect(disconnected.totals.connectedAgents).toBe(0);
  expect(await alertKinds()).toContain("agent-disconnected");

  advance(10_000);
  providers.status = async () => {
    throw new ProviderError("unavailable");
  };
  const unavailable = await fleet();
  const [pod] = unavailable.pools[0].runners[0].pods;
  expect(pod).toMatchObject({
    agentStatusUnavailable: true,
    agent: {
      id: agentId,
      connection: "connected",
      activity: "unknown",
      paused: null,
      job: null,
    },
  });
  expect(poolOverview(unavailable.pools[0]).agentsWithoutContainer).toEqual([]);
  expect(unavailable.totals).toMatchObject({
    connectedAgents: 1,
    busyAgents: null,
    idleAgents: null,
    pausedAgents: null,
  });
  expect(unavailable.pools[0].queueAgents).toMatchObject([
    { connection: "connected", activity: "unknown" },
  ]);
  expect(await alertKinds()).not.toContain("unregistered-pod");
});

test("preserves last-known agent and runner snapshots across brief Buildkite and Bunny outages without hiding alerts", async () => {
  const { send, lease, observe, providers, advance } = await fixture();
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const fleet = async () =>
    (await send("/v1/fleet", { headers: { Cookie: session } })).json();
  const alertKinds = async () => {
    const response = await send("/v1/alerts", { headers: { Cookie: session } });
    expect(response.status).toBe(200);
    const { alerts } = (await response.json()) as {
      alerts: Array<{ kind: string }>;
    };
    return alerts.map(({ kind }) => kind);
  };

  // 1. Healthy baseline: agent is confirmed idle.
  const healthyStatus = {
    connectionState: "connected" as const,
    activity: { kind: "idle" as const },
    paused: false,
    pausedAt: null,
    pausedNote: null,
    pausedTimeoutInMinutes: null,
  };
  providers.status = async () => healthyStatus;
  const baseline = await fleet();
  const baselineAt = baseline.pools[0].lastObservedAt;
  expect(baseline.pools[0].runners[0].pods[0]).toMatchObject({
    agent: {
      id: agentId,
      connection: "connected",
      activity: "idle",
      paused: false,
    },
  });
  expect(baseline.pools[0].runners[0].pods[0].lastKnownAgent).toBeUndefined();

  // 2. Buildkite list fails 40s later: agentsReadable is false and agents-unknown alert fires,
  //    while lastKnownAgent preserves the idle observation and its timestamp.
  advance(40_000);
  providers.agents = async () => {
    throw new ProviderError("unavailable");
  };
  const bkDown = await fleet();
  expect(bkDown.pools[0]).toMatchObject({
    status: "observed",
    agentsReadable: false,
    queueAgents: null,
    runners: [
      {
        pods: [
          {
            agent: "unknown",
            lastKnownAgent: {
              observedAt: baselineAt,
              agent: {
                id: agentId,
                connection: "connected",
                activity: "idle",
                paused: false,
              },
            },
          },
        ],
      },
    ],
  });
  expect(await alertKinds()).toContain("agents-unknown");

  // 3. Buildkite list returns, but GraphQL status fails: lastKnownAgent still retains the last confirmed idle state.
  advance(10_000);
  providers.agents = async () => [registration()];
  providers.status = async () => {
    throw new ProviderError("unavailable");
  };
  const statusDown = await fleet();
  expect(statusDown.pools[0].runners[0].pods[0]).toMatchObject({
    agentStatusUnavailable: true,
    agent: {
      id: agentId,
      connection: "connected",
      activity: "unknown",
      paused: null,
    },
    lastKnownAgent: {
      observedAt: baselineAt,
      agent: {
        id: agentId,
        connection: "connected",
        activity: "idle",
        paused: false,
      },
    },
  });

  // 4. Bunny fails while Buildkite recovers: pool status is unknown and provider-stale fires,
  //    while lastKnownRunners keeps the pod visible with fresh Buildkite state and lastObservedAt.
  const lastBunnyAt = statusDown.pools[0].lastObservedAt;
  advance(20_000);
  providers.status = async () => healthyStatus;
  providers.overview = async () => {
    throw new ProviderError("unavailable");
  };
  const bunnyDown = await fleet();
  expect(bunnyDown.pools[0]).toMatchObject({
    status: "unknown",
    observed: null,
    runners: null,
    lastObservedAt: lastBunnyAt,
    lastKnownRunners: [
      {
        id: "runner-a",
        pods: [
          {
            id: "pod-1",
            agent: {
              id: agentId,
              connection: "connected",
              activity: "idle",
              paused: false,
            },
          },
        ],
      },
    ],
  });
  expect(await alertKinds()).toContain("provider-stale");

  // 5. Recovery clears lastKnownRunners and lastKnownAgent.
  advance(10_000);
  providers.overview = async () => overview();
  const recovered = await fleet();
  expect(recovered.pools[0].status).toBe("observed");
  expect(recovered.pools[0].lastKnownRunners).toBeUndefined();
  expect(recovered.pools[0].runners[0].pods[0].lastKnownAgent).toBeUndefined();
});

test("counts a missing list registration confirmed connected by a direct lookup", async () => {
  const { send, lease, observe, providers, calls, advance } = await fixture();
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const fleet = async () =>
    (await send("/v1/fleet", { headers: { Cookie: session } })).json();
  expect((await fleet()).totals.connectedAgents).toBe(1);

  advance(10_000);
  providers.agents = async () => [];
  providers.agent = async (id) => registration({ id });
  const recovered = await fleet();
  expect(calls.direct).toBe(1);
  expect(recovered.totals.connectedAgents).toBe(1);
  expect(recovered.pools[0]).toMatchObject({
    queueAgents: [{ id: agentId, managed: true }],
    runners: [{ pods: [{ agent: { id: agentId, connection: "connected" } }] }],
  });

  observe.run(
    "UPDATE runners SET state = 'draining' WHERE runner_id = 'runner-a'",
  );
  providers.agent = async (id) =>
    registration({ id, connectionState: "disconnected" });
  const disconnected = await fleet();
  expect(calls.direct).toBe(2);
  expect(disconnected.totals.connectedAgents).toBe(0);
  expect(disconnected.pools[0]).toMatchObject({
    queueAgents: [],
    runners: [{ pods: [{ agent: { id: agentId, connection: "offline" } }] }],
  });
});

test("a rolling queue observes only the right registration for each app and keeps failures unknown", async () => {
  const { send, lease, observe, providers, calls, advance } = await fixture();
  await lease.step();
  seed(observe);
  observe.run(
    `UPDATE runners SET previous_queue_json = (SELECT json_object('clusterId',cluster_id,'queueId',queue_id,'queueKey',queue_key) FROM pools WHERE pool_id='pool-a')`,
  );
  observe.run(
    "UPDATE pools SET queue_id='next', queue_key='next-key' WHERE pool_id='pool-a'",
  );
  observe.run(`INSERT INTO runners (runner_id,pool_id,slot,planned_name,app_id,release_digest,state,create_request_key,created_at)
    VALUES ('new','pool-a',2,'ci-02','app-new','digest','ready','next',2)`);
  const successor = registration({
    id: "agent-new",
    bunnyAppId: "app-new",
    queue: "next-key",
  });
  const old = registration();
  providers.agents = async (id) =>
    id === "next"
      ? [successor]
      : [old, registration({ id: "unmanaged", bunnyAppId: "elsewhere" })];
  const session = await signIn(send);
  const pool = async () =>
    (
      await (
        await send("/v1/pools/pool-a", { headers: { Cookie: session } })
      ).json()
    ).pool;
  const observed = await pool();
  expect(observed).toMatchObject({
    queue: "next-key",
    previousQueue: "ci-linux",
    agentsReadable: true,
    runners: [
      { previousQueue: "ci-linux", pods: [{ agent: { id: agentId } }] },
      { pods: [{ agent: { id: "agent-new" } }] },
    ],
  });
  expect(observed.queueAgents).toMatchObject([
    { id: "agent-new", managed: true, runnerId: "new", queue: "next-key" },
    { id: agentId, managed: true, runnerId: "runner-a", queue: "ci-linux" },
    { id: "unmanaged", managed: false, queue: "ci-linux" },
  ]);
  expect(calls.agents).toBe(2);
  advance(10_001);
  providers.agents = async (id) => {
    if (id === "next") throw new ProviderError("forbidden");
    return [old];
  };
  const partial = await pool();
  expect(partial).toMatchObject({
    queueAgents: null,
    agentsReadable: false,
    providerAuthErrors: [{ provider: "buildkite", status: 403 }],
  });
  expect(partial).not.toHaveProperty("intakeCandidates");
  const bothFail = async (
    destination: boolean,
    kind: "forbidden" | "unauthorized",
  ) => {
    advance(10_001);
    providers.agents = async (id) => {
      if ((id === "next") !== destination)
        throw new ProviderError("unavailable");
      await Promise.resolve();
      throw new ProviderError(kind);
    };
    expect(await pool()).toMatchObject({
      queueAgents: null,
      agentsReadable: false,
      providerAuthErrors: [
        { provider: "buildkite", status: kind === "forbidden" ? 403 : 401 },
      ],
    });
  };
  await bothFail(false, "forbidden");
  await bothFail(true, "unauthorized");
  advance(10_001);
  providers.agents = async (id) => (id === "next" ? [successor] : []);
  providers.agent = async () => old;
  const recovered = await pool();
  expect(recovered).not.toHaveProperty("providerAuthErrors");
  expect(recovered.runners[0].pods[0].agent.id).toBe(agentId);
  advance(10_001);
  providers.agents = async (id) =>
    id === "next" ? [successor] : [registration({ id: successor.id })];
  expect(await pool()).toMatchObject({
    queueAgents: null,
    agentsReadable: false,
  });
  observe.run(
    "UPDATE runners SET state='deleted',deleted_at=3 WHERE runner_id='runner-a'",
  );
  expect(await pool()).toMatchObject({
    queue: "next-key",
    queueAgents: [{ id: "agent-new" }],
  });
});

test("shares queue and status reads across visible pools with separate ownership", async () => {
  const { send, lease, observe, providers, calls } = await fixture({
    grants: "1234:read-only:*",
  });
  await lease.step();
  seed(observe);
  providers.agents = async () => {
    if (calls.agents > 1) throw new ProviderError("unavailable");
    return [registration()];
  };
  const session = await signIn(send);
  const data = await (
    await send("/v1/fleet", { headers: { Cookie: session } })
  ).json();
  expect(data.totals.connectedAgents).toBe(1);
  expect(
    data.pools.map(
      ({ queueAgents }: { queueAgents: Array<{ managed: boolean }> | null }) =>
        queueAgents?.map(({ managed }) => managed),
    ),
  ).toEqual([[true], [false]]);
  expect(calls).toMatchObject({ agents: 1, status: 1 });
});

test("pool details use fresh shared queue data with cached Bunny observations", async () => {
  const { send, lease, observe, providers, calls, advance } = await fixture({
    grants: "1234:read-only:*",
  });
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const get = async (url: string) =>
    (await send(url, { headers: { Cookie: session } })).json();

  expect((await get("/v1/pools/pool-a")).pool.queueAgents).toHaveLength(1);
  advance(9_000);
  expect((await get("/v1/pools/pool-b")).pool.queueAgents).toHaveLength(1);
  expect(calls.agents).toBe(1);

  advance(1_000);
  providers.agents = async () => [];
  const details = await get("/v1/pools/pool-b");
  expect(details.pool).toMatchObject({
    queueAgents: [],
    lastObservedAt: 1_800_000_009_000,
  });
  const fleet = await get("/v1/fleet");
  expect(fleet.totals.connectedAgents).toBe(0);
  expect(
    fleet.pools.every(
      ({ queueAgents }: { queueAgents: unknown[] }) => queueAgents.length === 0,
    ),
  ).toBe(true);
  expect(calls.agents).toBe(2);
});

test("refreshes managed pod status and job from the queue without rereading Bunny", async () => {
  const { send, lease, observe, providers, calls, advance } = await fixture({
    grants: "1234:read-only:*",
  });
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const get = async (url: string) =>
    (await send(url, { headers: { Cookie: session } })).json();
  const healthy = await providers.status();
  providers.status = async () => ({
    ...healthy,
    connectionState: "disconnected",
    activity: { kind: "offline" },
  });
  expect((await get("/v1/pools/pool-b")).pool.queueAgents).toEqual([]);

  advance(9_000);
  const offline = (await get("/v1/pools/pool-a")).pool;
  expect(offline.runners[0].pods[0].agent.connection).toBe("offline");

  advance(1_000);
  providers.status = async () => healthy;
  const fresh = (await get("/v1/pools/pool-a")).pool;
  expect(fresh).toMatchObject({
    lastObservedAt: 1_800_000_009_000,
    queueAgents: [{ id: agentId, activity: "busy", job: { id: jobId } }],
    runners: [
      {
        pods: [
          {
            cpuCores: 0.5,
            agent: {
              id: agentId,
              connection: "connected",
              activity: "busy",
              job: { id: jobId },
            },
          },
        ],
      },
    ],
  });
  expect(poolOverview(fresh).agentsWithoutContainer).toEqual([]);
  expect(calls).toMatchObject({ overview: 1, agents: 2, status: 2 });

  const { alerts } = await get("/v1/alerts");
  expect(alerts).not.toContainEqual(
    expect.objectContaining({ kind: "agent-disconnected", poolId: "pool-a" }),
  );
});

test("reconciles a missing known registration while Bunny is still cached", async () => {
  const { send, lease, observe, providers, calls, advance } = await fixture({
    grants: "1234:read-only:*",
  });
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const get = async (url: string) =>
    (await send(url, { headers: { Cookie: session } })).json();
  await get("/v1/pools/pool-b");

  advance(9_000);
  expect((await get("/v1/pools/pool-a")).pool.queueAgents).toHaveLength(1);
  advance(1_000);
  providers.agents = async () => [];
  const direct = Promise.withResolvers<ReturnType<typeof registration>>();
  cleanup.push(() => direct.resolve(registration()));
  providers.agent = () => direct.promise;
  const pending = (await get("/v1/pools/pool-a")).pool;
  expect(pending.runners[0].pods[0]).toMatchObject({
    agent: "unknown",
    agentStatusUnavailable: true,
  });
  const whilePending = (await get("/v1/alerts")).alerts;
  expect(whilePending).not.toContainEqual(
    expect.objectContaining({ kind: "unregistered-pod", poolId: "pool-a" }),
  );

  direct.resolve(registration());
  const { pool } = await get("/v1/pools/pool-a");
  expect(pool).toMatchObject({
    queueAgents: [{ id: agentId, connection: "connected" }],
    runners: [{ pods: [{ agent: { id: agentId, connection: "connected" } }] }],
  });
  const { alerts } = await get("/v1/alerts");
  expect(alerts).not.toContainEqual(
    expect.objectContaining({ kind: "unregistered-pod", poolId: "pool-a" }),
  );
  expect(calls).toMatchObject({ overview: 1, agents: 2, direct: 1 });
});

test("remembers a new cached match even while a different direct lookup stalls", async () => {
  const { send, lease, observe, providers, calls, advance } = await fixture({
    grants: "1234:read-only:*",
  });
  await lease.step();
  seed(observe);
  const secondId = "1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const first = registration();
  const second = registration({ id: secondId, bunnyPodId: "pod-2" });
  const hardware = overview();
  hardware.regions[0]!.pods.push(overview("pod-2").regions[0]!.pods[0]!);
  providers.overview = async () => hardware;
  const session = await signIn(send);
  const get = async (url: string) =>
    (await send(url, { headers: { Cookie: session } })).json();
  await get("/v1/pools/pool-b");

  advance(9_000);
  expect((await get("/v1/pools/pool-a")).pool.queueAgents).toMatchObject([
    { id: agentId },
  ]);
  advance(1_000);
  const slow = Promise.withResolvers<ReturnType<typeof registration>>();
  cleanup.push(() => slow.resolve(first));
  providers.agents = async () => [second];
  providers.agent = () => slow.promise;
  const cached = (await get("/v1/pools/pool-a")).pool;
  expect(cached.runners[0].pods[1].agent.id).toBe(secondId);
  expect(calls).toMatchObject({ overview: 1, direct: 1 });

  advance(10_000);
  providers.agents = async () => [];
  providers.agent = async (id) => (id === secondId ? second : first);
  expect(
    (await get("/v1/pools/pool-a")).pool.queueAgents
      .map(({ id }: { id: string }) => id)
      .sort(),
  ).toEqual([agentId, secondId].sort());
  expect(calls).toMatchObject({ overview: 2, direct: 3 });
});

test.each([true, false])(
  "isolates a direct lookup after its queue snapshot is replaced (connected: %s)",
  async (connected) => {
    const { send, lease, observe, providers, calls, advance } = await fixture({
      grants: "1234:read-only:*",
    });
    await lease.step();
    seed(observe);
    const session = await signIn(send);
    const get = async (url: string) =>
      (await send(url, { headers: { Cookie: session } })).json();
    expect((await get("/v1/pools/pool-a")).pool.queueAgents).toHaveLength(1);

    advance(10_000);
    providers.agents = async () => [];
    expect((await get("/v1/pools/pool-b")).pool.queueAgents).toEqual([]);
    advance(9_999);
    const direct = Promise.withResolvers<ReturnType<typeof registration>>();
    const started = Promise.withResolvers<void>();
    cleanup.push(() => direct.resolve(registration()));
    providers.agent = () => {
      started.resolve();
      return direct.promise;
    };
    const older = get("/v1/pools/pool-a");
    await started.promise;
    advance(1);
    expect((await get("/v1/pools/pool-b")).pool.queueAgents).toEqual([]);
    expect(calls.agents).toBe(3);
    if (connected) direct.resolve(registration());
    else direct.reject(new ProviderError("not-found"));
    const oldPool = (await older).pool;
    expect(oldPool.queueAgents.map(({ id }: { id: string }) => id)).toEqual(
      connected ? [agentId] : [],
    );
    expect(oldPool.runners[0].pods[0].agent).toEqual(
      connected
        ? expect.objectContaining({ id: agentId, connection: "connected" })
        : "unknown",
    );
    expect((await get("/v1/pools/pool-b")).pool.queueAgents).toEqual([]);

    // Neither a positive nor a missing result for the old queue generation
    // may populate the replacement or erase the ID it still needs to verify.
    providers.agent = async (id) => registration({ id });
    expect((await get("/v1/pools/pool-a")).pool.queueAgents).toMatchObject([
      { id: agentId },
    ]);
    expect(calls.direct).toBe(2);
  },
);

test.each([false, true])(
  "remembers the latest list match after Bunny and queue refreshes overlap (known ID: %s)",
  async (hasKnownId) => {
    const { send, lease, observe, providers, calls, advance } = await fixture({
      grants: "1234:read-only:*",
    });
    await lease.step();
    seed(observe);
    const session = await signIn(send);
    const get = async (url: string) =>
      (await send(url, { headers: { Cookie: session } })).json();
    const latestId = hasKnownId
      ? "1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
      : agentId;
    if (hasKnownId) {
      expect((await get("/v1/pools/pool-a")).pool.queueAgents).toMatchObject([
        { id: agentId },
      ]);
      advance(10_000);
      providers.agents = async () => [registration({ id: latestId })];
    }
    const hardware = Promise.withResolvers<ReturnType<typeof overview>>();
    const started = Promise.withResolvers<void>();
    cleanup.push(() => hardware.resolve(overview()));
    providers.overview = () => {
      started.resolve();
      return hardware.promise;
    };
    const oldPool = get("/v1/pools/pool-a");
    await started.promise;
    await Bun.sleep(0);
    advance(10_000);
    providers.agents = async () => [];
    expect((await get("/v1/pools/pool-b")).pool.queueAgents).toEqual([]);
    hardware.resolve(overview());
    expect((await oldPool).pool.queueAgents).toMatchObject([{ id: latestId }]);

    const queried: string[] = [];
    providers.agent = async (id) => {
      queried.push(id);
      return registration({
        id,
        connectionState: id === latestId ? "connected" : "disconnected",
      });
    };
    const updated = (await get("/v1/pools/pool-a")).pool;
    expect(queried).toEqual([latestId]);
    expect(updated).toMatchObject({
      queueAgents: [{ id: latestId, connection: "connected" }],
      runners: [
        { pods: [{ agent: { id: latestId, connection: "connected" } }] },
      ],
    });
    expect(calls).toMatchObject({
      overview: hasKnownId ? 2 : 1,
      agents: hasKnownId ? 3 : 2,
      direct: 1,
    });
  },
);

test.each(["disconnected", "not-found", "unavailable"])(
  "orders overlapping direct evidence when the newer lookup is %s",
  async (newerOutcome) => {
    const { send, lease, observe, providers, calls, advance } = await fixture({
      grants: "1234:read-only:*",
    });
    await lease.step();
    seed(observe);
    const secondId = "1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const second = registration({ id: secondId, bunnyPodId: "pod-2" });
    const hardware = overview();
    hardware.regions[0]!.pods.push(overview("pod-2").regions[0]!.pods[0]!);
    providers.overview = async () => hardware;
    providers.agents = async () => [registration(), second];
    const session = await signIn(send);
    const get = async (url: string) =>
      (await send(url, { headers: { Cookie: session } })).json();
    await get("/v1/pools/pool-b");
    advance(1_000);
    await get("/v1/pools/pool-a");

    advance(9_000);
    const connected = Promise.withResolvers<ReturnType<typeof registration>>();
    const olderStarted = Promise.withResolvers<void>();
    const newerStarted = Promise.withResolvers<void>();
    const status = Promise.withResolvers<BuildkiteAgentStatus>();
    const healthy = await providers.status();
    cleanup.push(
      () => connected.resolve(registration()),
      () => status.resolve(healthy),
    );
    providers.agents = async () => [second];
    providers.status = () => status.promise;
    providers.agent = async (id) => {
      if (calls.direct === 1) {
        olderStarted.resolve();
        return connected.promise;
      }
      newerStarted.resolve();
      if (newerOutcome === "disconnected")
        return registration({ id, connectionState: "disconnected" });
      throw new ProviderError(newerOutcome as "not-found" | "unavailable");
    };
    const older = get("/v1/pools/pool-a");
    await olderStarted.promise;
    advance(1_000);
    const newer = get("/v1/pools/pool-a");
    await newerStarted.promise;
    // Settle the older read after the newer direct evidence while Bunny is still waiting on pod 2.
    await Bun.sleep(0);
    connected.resolve(registration());
    await Bun.sleep(0);
    status.resolve(healthy);

    for (const read of [older, newer, get("/v1/pools/pool-a")]) {
      const { pool } = await read;
      const ids = pool.queueAgents.map(({ id }: { id: string }) => id).sort();
      expect(ids).toEqual(
        newerOutcome === "unavailable"
          ? [agentId, secondId].sort()
          : [secondId],
      );
      expect(pool.runners[0].pods[0].agent).toEqual(
        newerOutcome === "not-found"
          ? "unknown"
          : expect.objectContaining({
              id: agentId,
              connection:
                newerOutcome === "disconnected" ? "offline" : "connected",
            }),
      );
    }
    const { alerts } = await get("/v1/alerts");
    expect(
      alerts.some(
        ({ kind, poolId }: { kind: string; poolId?: string }) =>
          kind === "agent-disconnected" && poolId === "pool-a",
      ),
    ).toBe(newerOutcome === "disconnected");
    expect(calls.direct).toBe(2);
  },
);

test("applies settled queue status while a later lookup is pending", async () => {
  const { send, lease, observe, providers } = await fixture();
  await lease.step();
  seed(observe);
  const registrations = [
    registration(),
    ...Array.from({ length: 8 }, (_, index) =>
      registration({
        id: `extra-${index}`,
        bunnyAppId: null,
        bunnyPodId: null,
      }),
    ),
  ];
  providers.agents = async () => registrations;
  const healthy = await providers.status();
  const slow = Promise.withResolvers<BuildkiteAgentStatus>();
  cleanup.push(() => slow.resolve(healthy));
  providers.status = async (agent) => {
    if (agent?.id === "extra-7") return slow.promise;
    if (agent?.id === agentId)
      return {
        ...healthy,
        connectionState: "disconnected",
        activity: { kind: "offline" },
      };
    return healthy;
  };
  const session = await signIn(send);
  const data = await (
    await send("/v1/fleet", { headers: { Cookie: session } })
  ).json();
  expect(data.pools[0].runners[0].pods[0].agent.connection).toBe("offline");
  expect(data.totals.connectedAgents).toBe(8);
  expect(data.pools[0].queueAgents).toHaveLength(8);
});

test("Fleet retains the recorded release during a manager read failure and timestamps observed restart changes", async () => {
  const { send, lease, observe, providers, advance } = await fixture();
  await lease.step();
  seed(observe);
  observe.run(
    "UPDATE runners SET release_version = '0.1.0-pilot.4', state = 'starting'",
  );
  observe.run("UPDATE pools SET desired_version = '0.2.0'");
  providers.agents = async () => {
    throw new ProviderError("invalid-response");
  };
  const session = await signIn(send);
  const fleet = async () =>
    (await send("/v1/fleet", { headers: { Cookie: session } })).json();
  const first = await fleet();
  expect(first.totals).toMatchObject({
    activeRunners: 0,
    startingRunners: 1,
    readyPods: 1,
    busyAgents: null,
  });
  expect(first.pools[0]).toMatchObject({
    agentsReadable: false,
    runners: [
      {
        recordedRelease: "0.1.0-pilot.4",
        release: "",
        pods: [{ agent: "unknown" }],
      },
    ],
  });
  advance(10_000);
  providers.overview = async () => {
    const data = overview();
    Object.assign(data.regions[0]!.pods[0]!.containers[0]!, {
      restarts: 2,
      reason: "OOMKilled",
      exitCode: 137,
    });
    return data;
  };
  const changed = (await fleet()).pools[0];
  const container = (pool: typeof changed) =>
    pool.runners[0].pods[0].containers[0];
  expect(container(changed)).toMatchObject({
    restarts: 2,
    restartObservedAt: changed.lastObservedAt,
    reason: "OOMKilled",
  });
  advance(10_000);
  expect(container((await fleet()).pools[0]).restartObservedAt).toBe(
    changed.lastObservedAt,
  );
  advance(10_000);
  providers.overview = async () => overview();
  expect(container((await fleet()).pools[0]).restartObservedAt).toBeUndefined();
});

test("Fleet keeps the first observation time of each live pod", async () => {
  const { send, lease, observe, advance } = await fixture();
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const fleet = async () =>
    (await send("/v1/fleet", { headers: { Cookie: session } })).json();
  const first = (await fleet()).pools[0];
  const firstSeen = first.runners[0].pods[0].firstSeenAt;
  expect(firstSeen).toBe(first.lastObservedAt);
  advance(30_000);
  const later = (await fleet()).pools[0];
  expect(later.lastObservedAt).toBeGreaterThan(firstSeen);
  expect(later.runners[0].pods[0].firstSeenAt).toBe(firstSeen);
});

test("reports a runner's release from its registrations, not the pool's target", async () => {
  const { send, lease, observe, providers, advance } = await fixture();
  await lease.step();
  seed(observe);
  observe.run("UPDATE pools SET desired_version = '0.2.0'");
  const session = await signIn(send);
  const pool = async () =>
    (
      await (
        await send("/v1/pools/pool-a", { headers: { Cookie: session } })
      ).json()
    ).pool;
  expect((await pool()).runners[0].release).toBe("0.1.0");
  advance(10_000);
  providers.agents = async () => [registration({ bunnyPodId: "pod-other" })];
  expect((await pool()).runners[0].release).toBe("");
});

test("answers within its budget and reuses a late observation with its completion time", async () => {
  const { send, lease, observe, providers, calls, advance } = await fixture();
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const slow = Promise.withResolvers<ReturnType<typeof overview>>();
  providers.overview = () => slow.promise;
  const started = performance.now();
  const response = await send("/v1/pools/pool-a", {
    headers: { Cookie: session },
  });
  expect(performance.now() - started).toBeLessThan(2_000);
  expect((await response.json()).pool).toMatchObject({
    status: "unknown",
    lastObservedAt: null,
    queueAgents: [{ name: "ci-01", connection: "connected" }],
  });

  advance(12_000);
  slow.resolve(overview());
  await Bun.sleep(0);
  const late = (
    await (
      await send("/v1/pools/pool-a", { headers: { Cookie: session } })
    ).json()
  ).pool;
  expect(late).toMatchObject({
    status: "observed",
    observed: 1,
    lastObservedAt: 1_800_000_012_000,
  });
  expect(calls.overview).toBe(1);
});

test("replaces a stalled observation and ignores its late registration updates", async () => {
  const { send, lease, observe, providers, advance } = await fixture();
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const pool = async () =>
    (
      await (
        await send("/v1/pools/pool-a", { headers: { Cookie: session } })
      ).json()
    ).pool;

  const oldStatus = Promise.withResolvers<BuildkiteAgentStatus>();
  const healthyStatus = await providers.status();
  providers.status = () => oldStatus.promise;
  expect((await pool()).status).toBe("unknown");

  advance(60_000);
  const newId = "1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  providers.agents = async () => [registration({ id: newId })];
  providers.status = async () => healthyStatus;
  expect(await pool()).toMatchObject({
    queueAgents: [{ id: newId }],
    runners: [{ pods: [{ agent: { id: newId } }] }],
  });

  oldStatus.resolve(healthyStatus);
  await Bun.sleep(0);
  advance(10_000);
  providers.agents = async () => [];
  providers.agent = async (id) =>
    registration({ id, connectionState: "disconnected" });
  expect(await pool()).toMatchObject({
    queueAgents: [],
    runners: [{ pods: [{ agent: { id: newId, connection: "offline" } }] }],
  });
});

test("publishes repeated slow refreshes while their replacements are pending", async () => {
  const { send, lease, observe, providers, advance, calls } = await fixture();
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const pool = async () =>
    (
      await (
        await send("/v1/pools/pool-a", { headers: { Cookie: session } })
      ).json()
    ).pool;

  const first = Promise.withResolvers<ReturnType<typeof overview>>();
  const second = Promise.withResolvers<ReturnType<typeof overview>>();
  providers.overview = () => first.promise;
  expect((await pool()).status).toBe("unknown");

  advance(60_000);
  providers.overview = () => second.promise;
  expect((await pool()).status).toBe("unknown");
  expect(calls.overview).toBe(2);
  advance(5_000);
  first.resolve(overview());
  await Bun.sleep(0);
  expect(await pool()).toMatchObject({
    status: "observed",
    lastObservedAt: 1_800_000_065_000,
  });

  advance(55_000);
  providers.overview = () => new Promise(() => {});
  expect(await pool()).toMatchObject({
    status: "observed",
    lastObservedAt: 1_800_000_065_000,
    observationStale: {
      observedAt: 1_800_000_065_000,
      ageMs: 55_000,
      refreshing: true,
    },
  });
  expect(calls.overview).toBe(3);
  advance(5_000);
  second.resolve(overview());
  await Bun.sleep(0);
  expect(await pool()).toMatchObject({
    status: "observed",
    lastObservedAt: 1_800_000_125_000,
  });
  expect(calls.overview).toBe(3);
});

test("a late refresh cannot publish a runner removed by the store", async () => {
  const { send, lease, observe, providers, advance, calls } = await fixture();
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const pool = async () =>
    (
      await (
        await send("/v1/pools/pool-a", { headers: { Cookie: session } })
      ).json()
    ).pool;

  const oldOverview = Promise.withResolvers<ReturnType<typeof overview>>();
  providers.overview = () => oldOverview.promise;
  expect(await pool()).toMatchObject({
    desired: null,
    inFlight: 1,
    status: "unknown",
  });

  advance(60_000);
  observe.run(
    "UPDATE runners SET state = 'deleted', deleted_at = 2 WHERE runner_id = 'runner-a'",
  );
  const replacement =
    Promise.withResolvers<Awaited<ReturnType<typeof providers.agents>>>();
  providers.agents = () => replacement.promise;
  expect(await pool()).toMatchObject({
    desired: null,
    inFlight: 0,
    status: "unknown",
  });
  expect(calls.agents).toBe(2);

  oldOverview.resolve(overview());
  await Bun.sleep(0);
  expect(await pool()).toMatchObject({
    desired: null,
    inFlight: 0,
    status: "unknown",
    observed: null,
    runners: null,
    lastObservedAt: null,
  });

  replacement.resolve([]);
  await Bun.sleep(0);
  expect(await pool()).toMatchObject({
    desired: null,
    inFlight: 0,
    status: "observed",
    observed: 0,
    runners: [],
  });
  expect(calls.overview).toBe(1);
});

test("a delayed store snapshot cannot replace a newer pool observation", async () => {
  const { send, lease, observe, parts, calls } = await fixture();
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const pool = async () =>
    (
      await (
        await send("/v1/pools/pool-a", { headers: { Cookie: session } })
      ).json()
    ).pool;

  const { started, release } = delayNextPoolRead(parts);
  const older = pool();
  await started;

  observe.run(
    "UPDATE runners SET state = 'deleted', deleted_at = 2 WHERE runner_id = 'runner-a'",
  );
  const empty = {
    desired: null,
    inFlight: 0,
    status: "observed",
    observed: 0,
    runners: [],
  };
  expect(await pool()).toMatchObject(empty);
  release();
  expect(await older).toMatchObject(empty);
  expect(await pool()).toMatchObject(empty);
  expect(calls.agents).toBe(1);
  expect(calls.overview).toBe(0);
});

function delayNextPoolRead(parts: ManagerParts) {
  const readStarted = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  const runBatch = parts.store.runBatch;
  parts.store.runBatch = (statements) => {
    const snapshot = runBatch(statements);
    parts.store.runBatch = runBatch;
    readStarted.resolve();
    return releaseRead.promise.then(() => snapshot);
  };
  return { started: readStarted.promise, release: releaseRead.resolve };
}

test("a delayed detail read cannot restore a pool removed by a newer full listing", async () => {
  const { send, lease, observe, parts, calls } = await fixture({
    grants: "1234:read-only:*",
  });
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const get = (path: string) => send(path, { headers: { Cookie: session } });
  expect((await get("/v1/pools/pool-b")).status).toBe(200);

  const { started, release } = delayNextPoolRead(parts);
  const older = get("/v1/pools/pool-b");
  await started;
  observe.run("DELETE FROM pools WHERE pool_id = 'pool-b'");
  const { pools } = await (await get("/v1/fleet")).json();
  expect(pools.map(({ id }: { id: string }) => id)).toEqual(["pool-a"]);

  release();
  expect((await older).status).toBe(404);
  // The remaining pool reuses the same queue observation.
  expect(calls.agents).toBe(1);
});

test("a delayed detail read cannot restore a pool omitted by a newer detail read", async () => {
  const { send, lease, observe, parts, calls } = await fixture({
    grants: "1234:read-only:*",
  });
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  const get = () => send("/v1/pools/pool-b", { headers: { Cookie: session } });
  observe.run(
    "CREATE TEMP TABLE saved_pool AS SELECT * FROM pools WHERE pool_id = 'pool-b'",
  );

  const { started, release } = delayNextPoolRead(parts);
  const older = get();
  await started;
  observe.run("DELETE FROM pools WHERE pool_id = 'pool-b'");
  expect((await get()).status).toBe(404);
  release();
  expect((await older).status).toBe(404);
  expect(calls.agents).toBe(0);

  observe.run("INSERT INTO pools SELECT * FROM saved_pool");
  expect((await get()).status).toBe(200);
  expect(calls.agents).toBe(1);
});

test("a slow session lookup shrinks the provider wait so the fleet request still answers", async () => {
  const { send, lease, observe, providers, advance } = await fixture();
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  providers.overview = () => new Promise(() => {});
  providers.slowSession = () => advance(6_950);
  const started = performance.now();
  const response = await send("/v1/fleet", { headers: { Cookie: session } });
  expect(response.status).toBe(200);
  expect(performance.now() - started).toBeLessThan(250);
  expect((await response.json()).pools[0]).toMatchObject({ status: "unknown" });
});

test("slow session and pool reads end in a 503 within the request budget", async () => {
  const f = await fixture();
  await f.lease.step();
  seed(f.observe);
  const session = await signIn(f.send);
  const logged: Array<{
    event: string;
    detail?: Record<string, string | number> | undefined;
  }> = [];
  const slow = createManager({
    ...f.parts,
    fleetBudgetMs: 100,
    log: (event, detail) => logged.push({ event, detail }),
    store: {
      ...f.parts.store,
      find: (tokenHash: string) =>
        Bun.sleep(60).then(() => f.store.find(tokenHash)),
      runBatch: (statements: Parameters<typeof f.store.runBatch>[0]) =>
        Bun.sleep(60).then(() => f.store.runBatch(statements)),
    },
  });
  await f.lease.stop();
  await slow.lease.step();
  expect(slow.lease.schemaReady).toBe(true);
  const started = performance.now();
  const response = await slow.app(
    new Request("http://10.0.0.5:3000/v1/fleet", {
      headers: { Host: "ci-admin.example.test", Cookie: session },
    }),
    "203.0.113.1",
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    error: "fleet-unavailable",
    reason: "budget",
  });
  expect(response.headers.get("Retry-After")).toBe("5");
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(performance.now() - started).toBeLessThan(250);
  expect(logged).toContainEqual({
    event: "fleet-unavailable",
    detail: {
      level: "warn",
      path: "/v1/fleet",
      reason: "budget",
      budgetMs: 100,
    },
  });
  await slow.lease.stop();
});

test("database reads that finish in time still leave room for a partial response", async () => {
  const f = await fixture();
  await f.lease.step();
  seed(f.observe);
  // A second pool whose provider never answers, beside the healthy one.
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state,
    create_request_key, created_at) VALUES ('runner-b', 'pool-b', 1, 'ci-02', 'app-slow', 'sha256:fixture', 'ready', 'request-b', 1)`);
  const session = await signIn(f.send);
  const slow = createManager({
    ...f.parts,
    config: { ...f.parts.config, grants: new GitHubGrants("1234:read-only:*") },
    // Real time here: the hard timer and the provider wait must not race.
    now: Date.now,
    fleetBudgetMs: 300,
    fleetResponseBudgetMs: 1_200,
    bunny: {
      ...f.parts.bunny,
      getOverview: (appId: string) =>
        appId === "app-slow"
          ? new Promise(() => {})
          : f.parts.bunny.getOverview(appId),
    },
    store: {
      ...f.parts.store,
      find: (tokenHash: string) =>
        Bun.sleep(40).then(() => f.store.find(tokenHash)),
      runBatch: (statements: Parameters<typeof f.store.runBatch>[0]) =>
        Bun.sleep(40).then(() => f.store.runBatch(statements)),
    },
  });
  await f.lease.stop();
  await slow.lease.step();
  const response = await slow.app(
    new Request("http://10.0.0.5:3000/v1/fleet", {
      headers: { Host: "ci-admin.example.test", Cookie: session },
    }),
    "203.0.113.1",
  );
  expect(response.status).toBe(200);
  const { pools } = await response.json();
  expect(
    pools.map(({ id, status }: { id: string; status: string }) => [id, status]),
  ).toEqual([
    ["pool-a", "observed"],
    ["pool-b", "unknown"],
  ]);
  await slow.lease.stop();
});

test("a session store failure answers 503 and leaves the viewer signed in", async () => {
  const logged: Array<{
    event: string;
    detail?: Record<string, string | number> | undefined;
  }> = [];
  const { send, lease, observe, providers } = await fixture({
    log: (event, detail) => logged.push({ event, detail }),
  });
  await lease.step();
  seed(observe);
  const session = await signIn(send);
  providers.sessionFailure = true;
  expect(
    (await send("/v1/fleet", { headers: { Cookie: session } })).status,
  ).toBe(503);
  expect(
    (await send("/v1/stream?skipInitial=1", { headers: { Cookie: session } }))
      .status,
  ).toBe(503);
  expect(
    (await send("/v1/session", { headers: { Cookie: session } })).status,
  ).toBe(503);
  expect(logged).toContainEqual({
    event: "fleet-unavailable",
    detail: {
      level: "warn",
      path: "/v1/fleet",
      stage: "authorize",
      reason: "store-unavailable",
      error: "ControlStoreBusyError",
    },
  });
  expect(logged).toContainEqual({
    event: "fleet-unavailable",
    detail: {
      level: "warn",
      path: "/v1/stream",
      stage: "authorize",
      reason: "store-unavailable",
      error: "ControlStoreBusyError",
    },
  });
  providers.sessionFailure = false;
  expect(
    (await send("/v1/fleet", { headers: { Cookie: session } })).status,
  ).toBe(200);
});

async function sessionWithCsrf(
  send: Awaited<ReturnType<typeof fixture>>["send"],
) {
  const cookie = await signIn(send);
  const { csrfToken } = await (
    await send("/v1/session", { headers: { Cookie: cookie } })
  ).json();
  return (
    body: unknown,
    method = "POST",
    extra: Record<string, string> = {},
  ) => ({
    method,
    headers: {
      Cookie: cookie,
      "X-CSRF-Token": csrfToken,
      Origin: publicUrl,
      "Content-Type": "application/json",
      ...extra,
    },
    body: JSON.stringify(body),
  });
}

const newPool = {
  id: "pool-c",
  clusterId: "1f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b",
  queueId,
  queueKey: "ci-linux",
  region: "DE",
  registryId: "4821",
  namePattern: "ci-linux-%02d",
  agentToken: "fixture-private-agent-token",
  adminCeiling: 3,
  image: {
    namespace: "jatmn",
    name: "runner",
    tag: "0.2.0",
    digest: `sha256:${"c".repeat(64)}`,
  },
};

test("pool placement validates the complete region list on create and partial updates", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const create = (additionalRegions: unknown) =>
    f.send(
      "/v1/pools",
      write({ ...newPool, region: " DE ", additionalRegions }),
    );
  await Promise.all(
    [
      null,
      "UK",
      ["de"],
      ["UK", " uk "],
      [42],
      ["x/y"],
      [""],
      ["x".repeat(33)],
      Array.from({ length: 16 }, (_, i) => String(i)),
    ].map(async (invalid) => {
      const response = await create(invalid);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: "invalid-field",
        field: "additionalRegions",
      });
    }),
  );
  expect((await create([" UK ", "SG"])).status).toBe(201);
  const path = "/v1/pools/pool-c/configuration";
  const edit = (body: object) => f.send(path, write(body, "PUT"));
  expect((await edit({ revision: 0, region: "sg" })).status).toBe(400);
  expect((await edit({ revision: 0, additionalRegions: ["DE"] })).status).toBe(
    400,
  );
  expect(
    await (await edit({ revision: 0, region: " FR " })).json(),
  ).toMatchObject({
    configuration: {
      revision: 1,
      region: "FR",
      additionalRegions: ["UK", "SG"],
    },
  });
  expect(
    await (await edit({ revision: 1, additionalRegions: ["NY"] })).json(),
  ).toMatchObject({
    configuration: { revision: 2, additionalRegions: ["NY"] },
  });
  const headers = write(null).headers;
  expect(await (await f.send("/v1/fleet", { headers })).json()).toMatchObject({
    pools: [{ id: newPool.id, region: "FR", additionalRegions: ["NY"] }],
  });
  expect((await edit({ revision: 2, additionalRegions: [] })).status).toBe(200);
  expect(
    (await (await f.send(path, { headers })).json()).configuration,
  ).not.toHaveProperty("additionalRegions");
  expect(
    f.observe
      .query("SELECT config_revision FROM pools WHERE pool_id='pool-c'")
      .get(),
  ).toEqual({ config_revision: 3 });
});

test("GitHub-only setup skips Buildkite checks, persists across reads and never dispatches to Buildkite", async () => {
  const preflight = mock(async () => Response.json({}));
  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    preflightFetch: preflight,
    poolArchiveEnabled: true,
  });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const { clusterId, queueId, queueKey, agentToken, ...pool } = newPool;
  const create = (body: object) => f.send("/v1/pools", write(body));
  for (const routingBackend of [undefined, "buildkite", "shared"]) {
    expect(
      await (
        await create({ ...newPool, routingBackend, agentToken: undefined })
      ).json(),
    ).toMatchObject({ error: "invalid-field", field: "agentToken" });
  }
  expect(
    await (await create({ ...newPool, routingBackend: "other" })).json(),
  ).toMatchObject({ field: "routingBackend" });
  const github = { ...pool, routingBackend: "github" };
  for (const fields of [
    { clusterId },
    { queueId },
    { queueKey },
    { agentToken },
    { generateAgentToken: true },
  ]) {
    expect((await create({ ...github, ...fields })).status).toBe(400);
  }
  const created = await create(github);
  expect(created.status).toBe(201);
  expect(await created.json()).not.toHaveProperty("agentTokenPreflight");
  const path = "/v1/pools/pool-c/configuration";
  const headers = write(null).headers;
  const configuration = await (await f.send(path, { headers })).json();
  expect(configuration.configuration).toMatchObject({
    routingBackend: "github",
    clusterId: null,
    queueId: null,
    queueKey: null,
  });
  expect(
    (
      await f.send(
        path,
        write({ revision: 0, agentToken, confirmedQueueToken: true }, "PUT"),
      )
    ).status,
  ).toBe(400);
  expect(await (await f.send("/v1/fleet", { headers })).json()).toMatchObject({
    pools: [{ id: pool.id, routingBackend: "github", queueAgents: [] }],
  });
  const scale = await f.send(
    "/v1/pools/pool-c/operations",
    write({ action: "scale", runners: 1, revision: 0 }, "POST", {
      "Idempotency-Key": "scale-github-1",
    }),
  );
  expect(scale.status).toBe(202);
  expect(f.store.listPools("*")).toMatchObject([
    { routingBackend: "github", queueId: null },
  ]);
  await f.loop.pass();
  expect(f.calls.agents).toBe(0);
  expect(preflight).not.toHaveBeenCalled();
  f.observe.run(
    "UPDATE operations SET finished_at = 1, phase = 'done' WHERE pool_id = 'pool-c'",
  );
  expect(
    (await f.send("/v1/pools/pool-c", write({ revision: 1 }, "DELETE"))).status,
  ).toBe(204);
  expect(
    f.observe
      .query("SELECT encrypted_agent_token FROM pools WHERE pool_id = 'pool-c'")
      .get(),
  ).toEqual({ encrypted_agent_token: null });
});

test("route edits are fenced by live runners and revision, and remove or restore all queue credentials together", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.lease.step();
  seed(f.observe);
  const write = await sessionWithCsrf(f.send);
  const edit = async (pool: string, body: object) =>
    (
      await f.send(`/v1/pools/${pool}/configuration`, write(body, "PUT"))
    ).json();
  const move = { revision: 0, routingBackend: "github" };
  expect(await edit("pool-a", move)).toEqual({ error: "pool-not-empty" });
  expect(await edit("pool-b", move)).toMatchObject({
    configuration: { revision: 1, routingBackend: "github" },
  });
  const binding = () =>
    f.observe
      .query(
        `SELECT org_slug, cluster_id, queue_id, queue_key,
    encrypted_agent_token IS NOT NULL AS hasToken FROM pools WHERE pool_id = 'pool-b'`,
      )
      .get();
  expect(binding()).toEqual({
    org_slug: null,
    cluster_id: null,
    queue_id: null,
    queue_key: null,
    hasToken: 0,
  });
  expect(await edit("pool-b", move)).toEqual({ error: "revision-conflict" });
  const shared = { revision: 1, routingBackend: "shared" };
  const { clusterId, queueId, queueKey, agentToken } = newPool;
  const queue = { clusterId, queueId, queueKey };
  expect(await edit("pool-b", shared)).toMatchObject({
    error: "invalid-field",
    field: "queue",
  });
  expect(
    await edit("pool-b", { ...shared, queue, confirmedQueueToken: true }),
  ).toMatchObject({ field: "agentToken" });
  expect(
    await edit("pool-b", {
      ...shared,
      queue,
      confirmedQueueToken: true,
      agentToken,
    }),
  ).toMatchObject({
    configuration: { ...queue, revision: 2, routingBackend: "shared" },
    agentTokenPreflight: { status: "verified" },
  });
  expect(binding()).toEqual({
    org_slug: f.parts.config.buildkiteOrg,
    cluster_id: clusterId,
    queue_id: queueId,
    queue_key: queueKey,
    hasToken: 1,
  });
  expect(
    await edit("pool-b", { revision: 2, routingBackend: "buildkite" }),
  ).toMatchObject({
    configuration: { ...queue, revision: 3, routingBackend: "buildkite" },
  });
  const events = f.observe
    .query(
      "SELECT target_json FROM operations WHERE kind = 'pool-configuration' ORDER BY rowid",
    )
    .all();
  expect(JSON.stringify(events)).not.toContain(agentToken);
  expect(events).toHaveLength(3);
});

test.each([401, 403])(
  "pool creation cannot save an agent token rejected with HTTP %i",
  async (status) => {
    const log = mock(() => {});
    const f = await fixture({
      grants: "1234:admin:*",
      log,
      preflightFetch: async (url) => {
        if (url.pathname === "/v3/token")
          return Response.json({ error: newPool.agentToken }, { status });
        if (url.pathname.endsWith(`/queues/${queueId}`))
          return Response.json({
            id: queueId,
            key: newPool.queueKey,
            hosted: false,
          });
        throw new Error("Unexpected request");
      },
    });
    await f.lease.step();
    const write = await sessionWithCsrf(f.send);
    const rejected = await f.send("/v1/pools", write(newPool));
    expect(rejected.status).toBe(422);
    const body = await rejected.text();
    expect(body).not.toContain(newPool.agentToken);
    expect(JSON.parse(body)).toMatchObject({
      error: `agent-token-auth-${status}`,
      field: "agentToken",
      message: expect.stringContaining("IP allow list"),
    });
    expect(log).toHaveBeenCalledWith("agent-token-preflight", {
      status: "rejected",
      message: expect.stringContaining(`HTTP ${status}`),
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain(newPool.agentToken);
    expect(f.created).toHaveLength(0);
    expect(
      f.observe
        .query("SELECT pool_id FROM pools WHERE pool_id = ?")
        .get(newPool.id),
    ).toBeNull();
  },
);

test("the manager preflights both initial saves and token-only rotations against the saved queue", async () => {
  const log = mock(() => {});
  const scopedTokenId = crypto.randomUUID();
  const replacement = "fake-rotation-value";
  const requests: string[] = [];
  const queuePath = `/v2/organizations/example-org/clusters/${newPool.clusterId}/queues/${queueId}`;
  let presentedToken = newPool.agentToken;
  let identityQueueId = queueId;
  let identityStatus = 200;
  let scopeForbidden = false;
  const f = await fixture({
    grants: "1234:admin:*",
    log,
    preflightFetch: async (url, init) => {
      requests.push(url.pathname);
      if (url.pathname === "/v3/token") {
        expect(new Headers(init.headers).get("Authorization")).toBe(
          `Token ${presentedToken}`,
        );
        return Response.json(
          {
            uuid: scopedTokenId,
            organization_slug: "example-org",
            cluster_uuid: newPool.clusterId,
            token_type: "cluster",
            organization_queue_uuid: identityQueueId,
            cluster_name: newPool.agentToken,
          },
          { status: identityStatus },
        );
      }
      if (url.pathname === queuePath)
        return Response.json({
          id: queueId,
          key: newPool.queueKey,
          hosted: false,
        });
      if (url.pathname.endsWith(`/tokens/${scopedTokenId}`)) {
        if (scopeForbidden) return new Response(null, { status: 403 });
        return Response.json({
          id: scopedTokenId,
          allow_all_queues: false,
          allowed_queue_ids: [queueId],
          permissions: ["run_jobs"],
        });
      }
      throw new Error("Unexpected request");
    },
  });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const created = await f.send("/v1/pools", write(newPool));
  expect(created.status).toBe(201);
  const createdBody = await created.text();
  expect(JSON.parse(createdBody).agentTokenPreflight).toEqual({
    status: "verified",
    warnings: [],
  });
  expect(createdBody).not.toContain(newPool.agentToken);
  const stored = () =>
    f.observe
      .query(
        "SELECT revision, encrypted_agent_token AS sealed FROM pools WHERE pool_id = ?",
      )
      .get(newPool.id);
  const before = stored();
  const rotate = () =>
    f.send(
      `/v1/pools/${newPool.id}/configuration`,
      write(
        {
          revision: 0,
          agentToken: replacement,
          confirmedQueueToken: true,
        },
        "PUT",
      ),
    );
  presentedToken = replacement;
  identityQueueId = crypto.randomUUID();
  scopeForbidden = true;
  const mismatch = await rotate();
  expect(mismatch.status).toBe(422);
  expect(await mismatch.json()).toMatchObject({
    error: "agent-token-queue-mismatch",
    field: "agentToken",
  });
  expect(stored()).toEqual(before);

  identityStatus = 403;
  expect((await rotate()).status).toBe(422);
  expect(stored()).toEqual(before);
  requests.length = 0;
  identityStatus = 503;
  const rotated = await rotate();
  expect(rotated.status).toBe(200);
  const rotatedBody = await rotated.text();
  expect(JSON.parse(rotatedBody).agentTokenPreflight).toMatchObject({
    status: "unverified",
    warnings: expect.arrayContaining([
      expect.stringContaining("before scaling out"),
    ]),
  });
  expect(rotatedBody).not.toContain(replacement);
  expect(requests).toContain(queuePath);
  expect(stored()).toMatchObject({ revision: 1 });
  expect(stored()).not.toEqual(before);
  const logs = JSON.stringify(log.mock.calls);
  for (const value of [
    newPool.agentToken,
    replacement,
    scopedTokenId,
    newPool.clusterId,
    queueId,
    identityQueueId,
  ]) {
    expect(logs).not.toContain(value);
  }
});

test("pool setup discovers authorized provider choices and a pinned image without exposing credentials", async () => {
  const secondCluster = "5f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b";
  const clusterPath = "/v2/organizations/example-org/clusters";
  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    setupFetch: async (url, init) => {
      const headers = new Headers(init.headers);
      if (url.host === "api.buildkite.com") {
        expect(headers.get("Authorization")).toBe(
          "Bearer fixture-buildkite-api-token",
        );
        if (
          url.pathname === clusterPath &&
          url.searchParams.get("page") === "1"
        ) {
          return Response.json(
            [
              {
                id: newPool.clusterId,
                name: "CI cluster",
                description: "private note",
              },
            ],
            {
              headers: {
                Link: `<https://api.buildkite.com${clusterPath}?page=2&per_page=100>; rel="next"`,
              },
            },
          );
        }
        if (url.pathname === clusterPath)
          return Response.json([{ id: secondCluster, name: "Second cluster" }]);
        if (url.pathname === `${clusterPath}/${newPool.clusterId}/queues`)
          return Response.json([
            { id: queueId, key: "ci-linux" },
            { id: secondCluster, key: "hosted", hosted: true },
          ]);
      } else if (url.host === "api.bunny.net") {
        expect(headers.get("AccessKey")).toBe("fixture-bunny-key");
        if (url.pathname === "/mc/limits")
          return new Response(null, { status: 404 });
        if (url.pathname === "/mc/registries")
          return Response.json({
            items: [
              {
                id: 4821,
                displayName: "Runner images",
                firstPasswordSymbols: "private",
                userName: "registry-user",
              },
            ],
          });
        if (url.pathname === "/mc/regions") {
          if (!url.searchParams.has("nextCursor"))
            return Response.json({
              items: [{ id: "DE", name: "Frankfurt", hasCapacity: true }],
              cursor: "eu-next",
              meta: { totalItems: 2 },
            });
          expect(url.searchParams.get("nextCursor")).toBe("eu-next");
          return Response.json({
            items: [{ id: "NY", name: "New York", hasCapacity: false }],
            cursor: null,
            meta: { totalItems: 2 },
          });
        }
        if (url.pathname.startsWith("/mc/registries/")) {
          expect(init.method).toBe("POST");
          expect(init.redirect).toBe("error");
          const request = JSON.parse(String(init.body));
          if (url.pathname === "/mc/registries/images") {
            expect(request).toEqual({ registryId: "4821" });
            return Response.json([
              { namespace: "jatmn", id: "runner" },
              { namespace: "jatmn", id: "jatmn/runner" },
              { namespace: "example", id: "other" },
            ]);
          }
          if (url.pathname === "/mc/registries/public-images/search") {
            expect(request).toEqual({
              registryId: "github",
              prefix: "jatmn",
              size: 25,
            });
            return Response.json([{ namespace: "jatmn", id: "runner" }]);
          }
          if (url.pathname === "/mc/registries/tags/paged") {
            expect(request).toEqual({
              registryId: "4821",
              imageNamespace: "jatmn",
              imageName: "runner",
              limit: 100,
            });
            return Response.json({
              items: [
                { name: "0.2.0" },
                { name: "0.1.0" },
                { name: "0.2.0" },
                { name: "invalid:tag" },
              ],
              cursor: "ignored-first-page-cursor",
            });
          }
          expect(url.pathname).toBe("/mc/registries/config-suggestions");
          expect(request.registryId).toBe("4821");
          expect(request.imageNamespace).toBe("jatmn");
          expect(request.imageName).toBe("runner");
          expect(["0.2.0", "arm-only"]).toContain(request.tag);
          return Response.json({
            digest: request.tag === "0.2.0" ? newPool.image.digest : null,
            documentationPending: true,
            registryUrl: "https://credential-hint.invalid",
          });
        }
      }
      throw new Error("unexpected fixture route");
    },
  });
  await f.lease.step();
  const path = "/v1/setup/pool-options";
  expect((await f.send(path)).status).toBe(401);
  const headers = { Cookie: await signIn(f.send) };
  const response = await f.send(path, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await response.json()).toEqual({
    clusters: [
      { id: newPool.clusterId, name: "CI cluster" },
      { id: secondCluster, name: "Second cluster" },
    ],
    registries: [{ id: "4821", name: "Runner images" }],
    regions: [
      { id: "DE", name: "Frankfurt", hasCapacity: true },
      { id: "NY", name: "New York", hasCapacity: false },
    ],
    releaseRegistryId: "registry",
    canGenerateAgentToken: true,
    podCeiling: minimumPodResourceCeiling,
    maxReplicasPerAppPerRegion: 10,
  });
  const queues = await f.send(
    `/v1/setup/queues?clusterId=${newPool.clusterId}`,
    { headers },
  );
  expect(await queues.json()).toEqual({
    queues: [{ id: queueId, key: "ci-linux" }],
  });
  for (const registryId of ["4821", "github"]) {
    const repositories = await f.send(
      `/v1/setup/image-repositories?registryId=${registryId}&prefix=jatmn`,
      { headers },
    );
    expect(await repositories.json()).toEqual({
      repositories: [{ namespace: "jatmn", name: "runner" }],
    });
  }
  const imageQuery = "registryId=4821&namespace=jatmn&name=runner";
  const tags = await f.send(`/v1/setup/image-tags?${imageQuery}`, { headers });
  expect(await tags.json()).toEqual({ tags: ["0.2.0", "0.1.0"] });
  const digest = await f.send(
    `/v1/setup/image-digest?${imageQuery}&tag=0.2.0`,
    { headers },
  );
  expect(await digest.json()).toEqual({
    digest: newPool.image.digest,
    platform: "linux/amd64",
  });
  const missing = await f.send(
    `/v1/setup/image-digest?${imageQuery}&tag=arm-only`,
    { headers },
  );
  expect(missing.status).toBe(503);
  expect(await missing.json()).toEqual({ error: "image-digest-unavailable" });
  const write = await sessionWithCsrf(f.send);
  seed(f.observe);
  const save = (additionalRegions: string[]) =>
    f.send(
      "/v1/pools/pool-a/configuration",
      write({ revision: 0, additionalRegions }, "PUT"),
    );
  expect(await (await save(["ZZ"])).json()).toMatchObject({
    error: "invalid-field",
    field: "additionalRegions",
  });
  expect(
    await (
      await f.send(
        "/v1/pools",
        write({ ...newPool, additionalRegions: ["ZZ"] }),
      )
    ).json(),
  ).toMatchObject({ error: "invalid-field", field: "additionalRegions" });
  // A listed region can be temporarily full. Accept its ID from page two.
  expect((await save(["ny"])).status).toBe(200);
  const rejected = await f.send(
    "/v1/setup/image-digest?registryId=https%3A%2F%2Flocalhost&namespace=jatmn&name=runner&tag=0.2.0",
    { headers },
  );
  expect(await rejected.json()).toEqual({
    error: "invalid-field",
    field: "registryId",
  });

  const scoped = await fixture({
    grants: "1234:admin:pool-a",
    setupFetch: async () => {
      throw new Error("must not read providers");
    },
  });
  await scoped.lease.step();
  const scopedHeaders = { Cookie: await signIn(scoped.send) };
  for (const denied of [
    path,
    "/v1/setup/image-repositories",
    "/v1/setup/image-tags",
    "/v1/setup/image-digest",
  ]) {
    expect((await scoped.send(denied, { headers: scopedHeaders })).status).toBe(
      403,
    );
  }
});

test("only explicit authorized pool creation generates a verified queue token and encrypts it", async () => {
  const cluster = `/v2/organizations/example-org/clusters/${newPool.clusterId}`;
  let attempts = 0;
  const token = "fixture-private-generated-token";
  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    setupFetch: async (url, init) => {
      if (url.pathname === `${cluster}/queues/${queueId}`)
        return Response.json({ id: queueId, key: "ci-linux" });
      expect(url.pathname).toBe(`${cluster}/tokens`);
      expect(init.method).toBe("POST");
      expect(init.keepalive).toBe(false);
      expect(JSON.parse(String(init.body))).toEqual({
        description: "MagicKites pool pool-c",
        allow_all_queues: false,
        allowed_queue_ids: [queueId],
      });
      attempts++;
      return Response.json(
        { token, allow_all_queues: false, allowed_queue_ids: [queueId] },
        { status: 201 },
      );
    },
  });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const generate = {
    ...newPool,
    agentToken: undefined,
    generateAgentToken: true,
  };
  expect(
    (
      await f.send(
        "/v1/pools",
        write(generate, "POST", { Origin: "https://foreign.example" }),
      )
    ).status,
  ).toBe(401);
  const mismatched = await f.send(
    "/v1/pools",
    write({ ...generate, queueKey: "other" }),
  );
  expect(await mismatched.json()).toEqual({
    error: "queue-key-mismatch",
    field: "queueKey",
  });
  expect(attempts).toBe(0);
  const created = await f.send("/v1/pools", write(generate));
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual({
    poolId: "pool-c",
    revision: 0,
    scalingPolicy: "missing",
  });
  const saved = f.store.listPools("*")[0]!;
  expect(saved.queueId).toBe(queueId);
  const { sealed } = f.observe
    .query<{ sealed: Uint8Array }, []>(
      "SELECT encrypted_agent_token AS sealed FROM pools WHERE pool_id = 'pool-c'",
    )
    .get()!;
  expect(
    await new SecretBox(f.parts.config.secretsKey).open("pool-c", sealed),
  ).toBe(token);
  expect((await f.send("/v1/pools", write(generate))).status).toBe(409);
  expect(attempts).toBe(1);
});

test("shared pool creation claims prevent concurrent token creation and conflicting names", async () => {
  const mintStarted = Promise.withResolvers<void>();
  const finishMint = Promise.withResolvers<void>();
  let attempts = 0;
  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    setupFetch: async (url) => {
      if (url.pathname.endsWith(`/queues/${queueId}`))
        return Response.json({ id: queueId, key: "ci-linux" });
      expect(url.pathname.endsWith("/tokens")).toBe(true);
      if (++attempts === 1) {
        mintStarted.resolve();
        await finishMint.promise;
      }
      return Response.json(
        {
          token: "fixture-private-generated-token",
          allow_all_queues: false,
          allowed_queue_ids: [queueId],
        },
        { status: 201 },
      );
    },
  });
  await f.lease.step();
  const otherStore = new SqliteControlStore(
    join(f.directory, "store.sqlite"),
    f.parts.now!,
    { synchronous: "OFF", journalMode: "MEMORY" },
  );
  const other = createManager({
    ...f.parts,
    holderId: "manager-b",
    store: {
      ...f.parts.store,
      runBatch: (batch) => otherStore.runBatch(batch),
    },
  });
  cleanup.push(
    () => otherStore.close(),
    () => other.lease.stop(),
    () => other.loop.stop(),
  );
  await f.lease.stop();
  await other.lease.step();
  const write = await sessionWithCsrf(f.send);
  const sendOther = (path: string, body: object, method = "POST") =>
    other.app(
      new Request(
        `http://10.0.0.5:3000${path}`,
        write(body, method, { Host: "ci-admin.example.test" }),
      ),
      "203.0.113.1",
    );
  const generate = {
    ...newPool,
    agentToken: undefined,
    generateAgentToken: true,
  };
  expect(
    (
      await f.send(
        "/v1/pools",
        write({ ...newPool, id: "rename-me", namePattern: "unrelated-%02d" }),
      )
    ).status,
  ).toBe(201);
  f.observe.run(
    "INSERT INTO pool_creation_claims VALUES (?, 'ci-linux-', 'expired-owner', ?)",
    [newPool.id, f.parts.now!()],
  );
  const first = f.send("/v1/pools", write(generate));
  await Promise.race([
    mintStarted.promise,
    first.then(() => {
      throw new Error("first request did not mint");
    }),
  ]);
  try {
    const duplicate = await sendOther("/v1/pools", {
      ...generate,
      namePattern: "other-%02d",
    });
    expect(await duplicate.json()).toEqual({
      error: "pool-creation-in-progress",
    });
    expect(duplicate.status).toBe(409);
    const overlapping = await sendOther("/v1/pools", {
      ...generate,
      id: "other-pool",
      namePattern: "ci-linux-child-%02d",
    });
    expect(await overlapping.json()).toEqual({
      error: "pool-creation-in-progress",
    });
    expect(overlapping.status).toBe(409);
    expect((await sendOther("/v1/pools", newPool)).status).toBe(409);
    expect(
      (
        await sendOther(
          "/v1/pools/rename-me/configuration",
          { revision: 0, namePattern: newPool.namePattern },
          "PUT",
        )
      ).status,
    ).toBe(409);
  } finally {
    finishMint.resolve();
    await first;
  }
  expect((await first).status).toBe(201);
  expect(attempts).toBe(1);
  expect(
    f.observe.query("SELECT pool_id FROM pool_creation_claims").all(),
  ).toEqual([]);
  expect(
    f.store
      .listPools("*")
      .map(({ poolId }) => poolId)
      .sort(),
  ).toEqual(["pool-c", "rename-me"]);
});

test.each(["provider response lost", "pool save failed"] as const)(
  "a competing save cannot mint after %s",
  async (failure) => {
    const firstInventory = Promise.withResolvers<void>();
    const proceedToMint = Promise.withResolvers<void>();
    const mintStarted = Promise.withResolvers<void>();
    const loseReply = Promise.withResolvers<void>();
    const competingInventory = Promise.withResolvers<void>();
    const finishInventory = Promise.withResolvers<void>();
    let attempts = 0;
    let inventories = 0;
    const f = await fixture({
      grants: "1234:admin:*",
      writes: true,
      setupFetch: async (url) => {
        if (url.pathname.endsWith(`/queues/${queueId}`))
          return Response.json({ id: queueId, key: "ci-linux" });
        expect(url.pathname.endsWith("/tokens")).toBe(true);
        if (++attempts === 1) {
          mintStarted.resolve();
          await loseReply.promise;
          if (failure === "provider response lost")
            throw new Error("fixture provider response lost");
        }
        return Response.json(
          {
            token: "fixture-extra-token",
            allow_all_queues: false,
            allowed_queue_ids: [queueId],
          },
          { status: 201 },
        );
      },
    });
    f.parts.bunny.listApps = async () => {
      if (++inventories === 1) {
        firstInventory.resolve();
        await proceedToMint.promise;
      } else {
        competingInventory.resolve();
        await finishInventory.promise;
      }
      return [];
    };
    await f.lease.step();
    if (failure === "pool save failed") {
      const runBatch = f.parts.store.runBatch;
      f.parts.store.runBatch = async (statements) => {
        if (
          attempts === 1 &&
          statements.some(({ sql }) => sql.includes("INSERT INTO pools ("))
        ) {
          throw new Error("fixture failed pool save");
        }
        return await runBatch(statements);
      };
    }
    const write = await sessionWithCsrf(f.send);
    const generate = {
      ...newPool,
      agentToken: undefined,
      generateAgentToken: true,
    };
    const first = f.send("/v1/pools", write(generate));
    // Let both requests pass the initial checks before the first claim is taken.
    await Promise.race([
      firstInventory.promise,
      first.then(() => {
        throw new Error("first request skipped inventory");
      }),
    ]);
    const second = f.send("/v1/pools", write(generate));
    try {
      await Promise.race([
        competingInventory.promise,
        second.then(() => {
          throw new Error("second request skipped inventory");
        }),
      ]);
      proceedToMint.resolve();
      await Promise.race([
        mintStarted.promise,
        first.then(() => {
          throw new Error("first request did not mint");
        }),
      ]);
      loseReply.resolve();
      const unconfirmed = await first;
      expect(unconfirmed.status).toBe(503);
      expect(await unconfirmed.json()).toEqual({
        error: "agent-token-creation-unconfirmed",
      });
      finishInventory.resolve();
      const blocked = await second;
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toEqual({
        error: "pool-creation-in-progress",
      });
      expect(attempts).toBe(1);
      expect(f.store.listPools("*")).toEqual([]);
    } finally {
      proceedToMint.resolve();
      loseReply.resolve();
      finishInventory.resolve();
      await Promise.all([first, second]);
    }
  },
);

test("a rejected scope or uncertain provider response leaves the pool unsaved and does not retry token creation", async () => {
  let status = 422;
  let attempts = 0;
  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    setupFetch: async (url) => {
      if (url.pathname.endsWith(`/queues/${queueId}`))
        return Response.json({ id: queueId, key: "ci-linux" });
      expect(url.pathname.endsWith("/tokens")).toBe(true);
      attempts++;
      return Response.json(
        { token: "private-provider-value", allow_all_queues: true },
        { status },
      );
    },
  });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const generate = {
    ...newPool,
    agentToken: undefined,
    generateAgentToken: true,
  };
  const refused = await f.send("/v1/pools", write(generate));
  expect(refused.status).toBe(422);
  expect(await refused.json()).toEqual({
    error: "agent-token-creation-refused",
  });
  status = 201;
  const unconfirmed = await f.send("/v1/pools", write(generate));
  expect(unconfirmed.status).toBe(503);
  expect(await unconfirmed.json()).toEqual({
    error: "agent-token-creation-unconfirmed",
  });
  expect(attempts).toBe(2);
  expect(f.store.listPools("*")).toEqual([]);
  expect((await f.send("/v1/pools", write(newPool))).status).toBe(409);
  f.advance(30_000);
  expect((await f.send("/v1/pools", write(newPool))).status).toBe(201);
  expect(attempts).toBe(2);
});

test("pool creation refuses a pattern that would allocate an existing Bunny app name", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  f.parts.bunny.listApps = async () => [
    { id: "manual-app", name: "ci-linux-01", status: "active" },
  ];
  const response = await f.send("/v1/pools", write(newPool));
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "name-pattern-app-conflict",
    field: "namePattern",
  });
  expect(
    f.observe.query("SELECT pool_id FROM pools WHERE pool_id = 'pool-c'").get(),
  ).toBeNull();

  f.parts.bunny.listApps = async () => {
    throw new ProviderError("unavailable");
  };
  const unavailable = await f.send("/v1/pools", write(newPool));
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({
    error: "app-inventory-unavailable",
    field: "namePattern",
  });
  expect(
    f.observe.query("SELECT pool_id FROM pools WHERE pool_id = 'pool-c'").get(),
  ).toBeNull();

  f.parts.bunny.listApps = async () => [
    { id: "unrelated-1", name: "ci-linux-1", status: "active" },
    { id: "unrelated-2", name: "ci-linux-001", status: "active" },
    { id: "unrelated-3", name: "ci-linux-00", status: "active" },
  ];
  expect((await f.send("/v1/pools", write(newPool))).status).toBe(201);
  f.parts.bunny.listApps = async () => {
    throw new ProviderError("unavailable");
  };
  const duplicate = await f.send("/v1/pools", write(newPool));
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toEqual({ error: "pool-exists" });
});

test("pool configuration validates only changed patterns against Bunny app names", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  expect((await f.send("/v1/pools", write(newPool))).status).toBe(201);
  const edit = (body: object) =>
    f.send("/v1/pools/pool-c/configuration", write(body, "PUT"));
  const revised = { revision: 0, namePattern: "worker-%02d-test" };
  const persisted = () =>
    f.observe
      .query(
        "SELECT name_pattern AS pattern, revision FROM pools WHERE pool_id = 'pool-c'",
      )
      .get();
  f.parts.bunny.listApps = async () => [
    { id: "other-app", name: "worker-105-test", status: "stopped" },
  ];
  const collision = await edit(revised);
  expect(collision.status).toBe(409);
  expect(await collision.json()).toEqual({
    error: "name-pattern-app-conflict",
    field: "namePattern",
  });
  expect(persisted()).toEqual({ pattern: newPool.namePattern, revision: 0 });

  f.parts.bunny.listApps = async () => {
    throw new ProviderError("unavailable");
  };
  const unavailable = await edit(revised);
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({
    error: "app-inventory-unavailable",
    field: "namePattern",
  });
  expect(persisted()).toEqual({ pattern: newPool.namePattern, revision: 0 });
  expect(
    (
      await edit({
        revision: 0,
        region: "UK",
        namePattern: newPool.namePattern,
      })
    ).status,
  ).toBe(200);

  f.parts.bunny.listApps = async () => [
    { id: "other-app", name: "worker-05-other", status: "active" },
  ];
  expect((await edit({ ...revised, revision: 1 })).status).toBe(200);
  expect(persisted()).toEqual({ pattern: revised.namePattern, revision: 2 });

  const reading = Promise.withResolvers<void>();
  const inventory = Promise.withResolvers<[]>();
  f.parts.bunny.listApps = () => {
    reading.resolve();
    return inventory.promise;
  };
  const pending = edit({ revision: 2, namePattern: "another-%d" });
  try {
    await reading.promise;
    expect((await edit({ revision: 2, region: "DE" })).status).toBe(200);
  } finally {
    inventory.resolve([]);
  }
  const stale = await pending;
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ error: "revision-conflict" });
  expect(persisted()).toEqual({ pattern: revised.namePattern, revision: 3 });
});

test.each(["create", "rename"] as const)(
  "a late inventory response cannot commit an expired pool %s",
  async (action) => {
    const f = await fixture({ grants: "1234:admin:*", poolSaveBudgetMs: 30 });
    await f.lease.step();
    const write = await sessionWithCsrf(f.send);
    if (action === "rename")
      expect((await f.send("/v1/pools", write(newPool))).status).toBe(201);
    const inventoryStarted = Promise.withResolvers<void>();
    const inventory = Promise.withResolvers<[]>();
    f.parts.bunny.listApps = () => {
      inventoryStarted.resolve();
      return inventory.promise;
    };
    const request =
      action === "create"
        ? f.send("/v1/pools", write(newPool))
        : f.send(
            "/v1/pools/pool-c/configuration",
            write({ revision: 0, namePattern: "worker-%d" }, "PUT"),
          );
    await inventoryStarted.promise;
    const first = await Promise.race([
      request,
      Bun.sleep(150).then(() => null),
    ]);
    inventory.resolve([]);
    const response = await request;
    expect(response.status).toBe(503);
    expect(first).toBe(response);
    expect(await response.json()).toEqual({
      error: "app-inventory-unavailable",
      field: "namePattern",
    });
    expect(
      f.observe
        .query(
          "SELECT name_pattern AS pattern, revision FROM pools WHERE pool_id = 'pool-c'",
        )
        .get(),
    ).toEqual(
      action === "create"
        ? null
        : { pattern: newPool.namePattern, revision: 0 },
    );
  },
);

test("an expired pool save cancels Bunny inventory retries", async () => {
  const f = await fixture({ grants: "1234:admin:*", poolSaveBudgetMs: 30 });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  // Use the production pagination and retry client. Only the provider transport is faked.
  const attempts: AbortSignal[] = [];
  const listAppsSettled = Promise.withResolvers<void>();
  const bunny = new BunnyClient({
    accessKey: "fixture-only",
    async fetch(_url, init) {
      attempts.push(init.signal!);
      if (attempts.length === 1)
        return new Response(null, {
          status: 429,
          headers: { "Retry-After": "1" },
        });
      return Response.json({
        items: [],
        cursor: null,
        meta: { totalItems: 0 },
      });
    },
  });
  f.parts.bunny.listApps = async (signal) => {
    try {
      return await bunny.listApps(signal);
    } finally {
      listAppsSettled.resolve();
    }
  };
  const response = await f.send("/v1/pools", write(newPool));
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    error: "app-inventory-unavailable",
    field: "namePattern",
  });
  await listAppsSettled.promise;
  expect(attempts).toHaveLength(1);
  expect(attempts[0]!.aborted).toBe(true);
  expect(
    f.observe.query("SELECT pool_id FROM pools WHERE pool_id = 'pool-c'").get(),
  ).toBeNull();
});

test("cancelling a pool rename aborts the active inventory fetch", async () => {
  const f = await fixture({ grants: "1234:admin:*", poolSaveBudgetMs: 150 });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  expect((await f.send("/v1/pools", write(newPool))).status).toBe(201);
  const started = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<Response>();
  const bunny = new BunnyClient({
    accessKey: "fixture-only",
    fetch(_url, init) {
      const signal = init.signal!;
      started.resolve(signal);
      return new Promise<Response>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
        void finish.promise.then(resolve);
      });
    },
  });
  f.parts.bunny.listApps = bunny.listApps.bind(bunny);
  const client = new AbortController();
  const pending = f.send("/v1/pools/pool-c/configuration", {
    ...write({ revision: 0, namePattern: "worker-%d" }, "PUT"),
    signal: client.signal,
  });
  const fetching = await started.promise;
  client.abort();
  const response = await pending;
  finish.resolve(
    Response.json({ items: [], cursor: null, meta: { totalItems: 0 } }),
  );
  expect(response.status).toBe(503);
  expect(fetching.aborted).toBe(true);
  expect(
    f.observe
      .query(
        "SELECT name_pattern AS pattern, revision FROM pools WHERE pool_id = 'pool-c'",
      )
      .get(),
  ).toEqual({ pattern: newPool.namePattern, revision: 0 });
});

test("an ineligible pool rename reports its store conflict before requesting Bunny inventory", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.lease.step();
  seed(f.observe);
  const write = await sessionWithCsrf(f.send);
  let reads = 0;
  f.parts.bunny.listApps = async () => {
    reads++;
    throw new ProviderError("unavailable");
  };
  const edit = (poolId: string, namePattern: string, revision = 0) =>
    f.send(
      `/v1/pools/${poolId}/configuration`,
      write({ revision, namePattern }, "PUT"),
    );
  const overlap = await edit("pool-b", "ci-other-%d");
  expect(overlap.status).toBe(409);
  expect(await overlap.json()).toEqual({ error: "prefix-overlap" });
  const stale = await edit("pool-b", "worker-%d", 1);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ error: "revision-conflict" });
  expect(reads).toBe(0);
  // Live runners and active operations no longer hold a rename, which goes on to the inventory check.
  f.observe
    .run(`INSERT INTO operations (id, pool_id, request_key, request_hash, expected_revision, kind,
    affects_capacity, target_json, initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline)
    VALUES ('pending-rename', 'pool-a', 'pending-rename', 'h', 0, 'scale', 1, '{}',
      'github', '1234', 'manual', 0, 'apply', 1, 2)`);
  const live = await edit("pool-a", "worker-%d");
  expect(live.status).toBe(503);
  expect(await live.json()).toMatchObject({
    error: "app-inventory-unavailable",
  });
  expect(reads).toBe(1);
});

test("a fleet-capacity save kicks the control loop with the committed limits", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.lease.step();
  seed(f.observe);
  const write = await sessionWithCsrf(f.send);
  const kick = spyOn(f.loop, "kick");
  cleanup.push(() => kick.mockRestore());

  const observed = Promise.withResolvers<unknown>();
  f.providers.agents = async () => {
    observed.resolve(
      f.observe
        .query(
          `
      SELECT revision, application_quota AS applicationQuota, admin_ceiling AS fleetCeiling
      FROM capacity_policy WHERE scope_kind = 'fleet' ORDER BY revision DESC LIMIT 1
    `,
        )
        .get(),
    );
    return [];
  };
  expect(
    (await f.send("/v1/policies/fleet", { headers: write(null).headers }))
      .status,
  ).toBe(200);
  expect(kick).not.toHaveBeenCalled();

  const saved = await f.send(
    "/v1/policies/fleet",
    write({ applicationQuota: 10, fleetCeiling: 4, revision: 0 }, "PUT"),
  );
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({ revision: 1 });
  expect(kick).toHaveBeenCalledTimes(1);
  expect(await observed.promise).toEqual({
    revision: 1,
    applicationQuota: 10,
    fleetCeiling: 4,
  });

  const stale = await f.send(
    "/v1/policies/fleet",
    write({ applicationQuota: 9, fleetCeiling: 2, revision: 0 }, "PUT"),
  );
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    error: "revision-conflict",
    revision: 1,
    applicationQuota: 10,
    fleetCeiling: 4,
  });
  const invalid = await f.send(
    "/v1/policies/fleet",
    write({ applicationQuota: -1, fleetCeiling: 4, revision: 1 }, "PUT"),
  );
  expect(invalid.status).toBe(400);
  expect(kick).toHaveBeenCalledTimes(1);
});

test("an Admin creates a pool, sets the fleet capacity and scales it through the engine", async () => {
  const f = await fixture({ grants: "1234:admin:*", writes: true });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);

  const created = await f.send("/v1/pools", write(newPool));
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual({
    poolId: "pool-c",
    revision: 0,
    scalingPolicy: "missing",
    agentTokenPreflight: { status: "verified", warnings: [] },
  });
  expect((await f.send("/v1/pools", write(newPool))).status).toBe(409);
  const stored = f.observe
    .query(
      "SELECT encrypted_agent_token AS token FROM pools WHERE pool_id = 'pool-c'",
    )
    .get() as { token: Uint8Array };
  expect(Buffer.from(stored.token).toString()).not.toContain(
    "fixture-private-agent-token",
  );

  expect(
    await (
      await f.send("/v1/policies/fleet", { headers: write(null).headers })
    ).json(),
  ).toMatchObject({ revision: 0 });
  const policy = await f.send(
    "/v1/policies/fleet",
    write({ applicationQuota: 10, fleetCeiling: 4, revision: 0 }, "PUT"),
  );
  expect(await policy.json()).toEqual({ revision: 1 });
  expect(
    (
      await f.send(
        "/v1/policies/fleet",
        write({ applicationQuota: 10, fleetCeiling: 4, revision: 0 }, "PUT"),
      )
    ).status,
  ).toBe(409);

  const scale = () =>
    f.send(
      "/v1/pools/pool-c/operations",
      write({ action: "scale", runners: 1, revision: 1 }, "POST", {
        "Idempotency-Key": "scale-request-1",
      }),
    );
  const accepted = await scale();
  expect(accepted.status).toBe(202);
  const { operationId } = await accepted.json();
  // The same key and payload return the original operation, even after the revision moved.
  expect(await (await scale()).json()).toEqual({ operationId, replayed: true });
  const stale = await f.send(
    "/v1/pools/pool-c/operations",
    write({ action: "scale", runners: 2, revision: 1 }, "POST", {
      "Idempotency-Key": "scale-request-2",
    }),
  );
  expect(stale.status).toBe(409);

  // Above the pool's operating maximum is refused, not clamped.
  const tooMany = await f.send(
    "/v1/pools/pool-c/operations",
    write({ action: "scale", runners: 4, revision: 2 }, "POST", {
      "Idempotency-Key": "scale-request-3",
    }),
  );
  expect(tooMany.status).toBe(422);
  expect(await tooMany.json()).toEqual({
    error: "exceeds-operating-maximum",
    field: "runners",
  });
  // A pool whose name prefix overlaps another's could plan the same app name.
  const overlapping = await f.send(
    "/v1/pools",
    write({ ...newPool, id: "pool-d", namePattern: "ci-linux-1%d" }),
  );
  expect(overlapping.status).toBe(409);
  expect(await overlapping.json()).toEqual({
    error: "name-pattern-overlaps",
    field: "namePattern",
  });

  await f.pump.pass();
  expect(f.created).toEqual([
    { id: "app-1", name: "ci-linux-01", status: "active" },
  ]);
  const fleet = await (
    await f.send("/v1/fleet", { headers: write(null).headers })
  ).json();
  expect(fleet.limits.account).toMatchObject({
    inventory: { count: 1 },
    pendingCreates: 0,
    occupiedRunners: 1,
  });
  // Retirement deletes apps, so it waits until the operator records every pilot check.
  const fewer = await f.send(
    "/v1/pools/pool-c/operations",
    write({ action: "scale", runners: 0, revision: 2 }, "POST", {
      "Idempotency-Key": "scale-request-4",
    }),
  );
  expect(fewer.status).toBe(409);
  expect(await fewer.json()).toEqual({
    error: "retirement-not-verified",
    missing: [
      "registration-mapping",
      "per-agent-pause-barrier",
      "pause-note-and-expiry",
      "resume",
      "scoped-delete",
    ],
  });
  const runnerId = (
    f.observe.query("SELECT runner_id AS id FROM runners").get() as {
      id: string;
    }
  ).id;
  for (const action of ["retire-runner", "replace-runner"]) {
    const refused = await f.send(
      "/v1/pools/pool-c/operations",
      write({ action, runnerId, revision: 2 }, "POST", {
        "Idempotency-Key": `${action}-request`,
      }),
    );
    expect(refused.status).toBe(409);
  }
  const status = await (
    await f.send(`/v1/operations/${operationId}`, {
      headers: { Cookie: write(null).headers.Cookie },
    })
  ).json();
  expect(status.operation).toMatchObject({
    id: operationId,
    poolId: "pool-c",
    kind: "scale",
    phase: "verify",
    finishedAt: null,
  });
  await f.pump.stop();
});

test("operation routes enforce role, pool grant, CSRF and staged writes before the store", async () => {
  const readOnly = await fixture({
    grants: "1234:read-only:pool-a",
    writes: true,
  });
  await readOnly.lease.step();
  seed(readOnly.observe);
  let write = await sessionWithCsrf(readOnly.send);
  const scale = (body: object, init = write) =>
    readOnly.send(
      "/v1/pools/pool-a/operations",
      init({ action: "scale", runners: 1, revision: 0, ...body }, "POST", {
        "Idempotency-Key": "scale-request-1",
      }),
    );
  expect((await scale({})).status).toBe(403);
  expect((await readOnly.send("/v1/pools", write(newPool))).status).toBe(403);
  await readOnly.pump.stop();

  const manager = await fixture({
    grants: "1234:manager:pool-a",
    writes: false,
  });
  await manager.lease.step();
  seed(manager.observe);
  write = await sessionWithCsrf(manager.send);
  const fleet = await manager.send("/v1/fleet", {
    headers: { Cookie: write(null).headers.Cookie },
  });
  expect(await fleet.json()).toMatchObject({
    runnerActions: {
      writesEnabled: false,
      missingRetirementChecks: [
        "registration-mapping",
        "per-agent-pause-barrier",
        "pause-note-and-expiry",
        "resume",
        "scoped-delete",
      ],
    },
    pools: [{ id: "pool-a", revision: 0 }],
  });
  const managerScale = (
    path: string,
    init = write({ action: "scale", runners: 1, revision: 0 }, "POST", {
      "Idempotency-Key": "scale-request-1",
    }),
  ) => manager.send(path, init);
  expect(
    await (await managerScale("/v1/pools/pool-a/operations")).json(),
  ).toEqual({ error: "writes-disabled" });
  expect((await managerScale("/v1/pools/pool-b/operations")).status).toBe(403);
  const withoutCsrf = write(
    { action: "scale", runners: 1, revision: 0 },
    "POST",
    { "Idempotency-Key": "scale-request-1" },
  );
  delete (withoutCsrf.headers as Record<string, string>)["X-CSRF-Token"];
  expect(
    (await managerScale("/v1/pools/pool-a/operations", withoutCsrf)).status,
  ).toBe(401);
  expect(
    (
      await managerScale(
        "/v1/pools/pool-a/operations",
        write({ action: "scale", runners: 1, revision: 0 }, "POST"),
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await manager.send(
        "/v1/pools/pool-a/operations",
        write({ action: "delete-everything", revision: 0 }, "POST", {
          "Idempotency-Key": "scale-request-1",
        }),
      )
    ).status,
  ).toBe(400);
  expect(
    manager.observe.query("SELECT count(*) AS n FROM operations").get(),
  ).toEqual({ n: 0 });

  // An operation in a pool outside the grant is reported as missing.
  const other = manager.store.submitOperation({
    poolId: "pool-b",
    requestKey: "k",
    requestHash: "h",
    expectedRevision: 0,
    kind: "scale",
    affectsCapacity: true,
    targetJson: "{}",
    initiatorType: "github",
    initiatorId: "1",
    reason: "test",
    policyRevision: 0,
    deadline: 1,
  });
  expect(other.status).toBe("accepted");
  const hidden = await manager.send(
    `/v1/operations/${(other as { operationId: string }).operationId}`,
    { headers: { Cookie: write(null).headers.Cookie } },
  );
  expect(hidden.status).toBe(404);
  const hiddenRetry = await manager.send(
    `/v1/operations/${(other as { operationId: string }).operationId}/retry-smoke`,
    write({}),
  );
  expect(hiddenRetry.status).toBe(404);
  await manager.pump.stop();
});

test("Force update is a replace-runner the operation routes authorize, gate and record with its initiator", async () => {
  const force = (
    f: Awaited<ReturnType<typeof fixture>>,
    write: Awaited<ReturnType<typeof sessionWithCsrf>>,
    body: object,
    key = "force-request-1",
  ) =>
    f.send(
      "/v1/pools/pool-a/operations",
      write(
        {
          action: "replace-runner",
          runnerId: "runner-a",
          revision: 0,
          ...body,
        },
        "POST",
        { "Idempotency-Key": key },
      ),
    );
  const manager = "1234:manager:pool-a";
  async function denied(options: Parameters<typeof fixture>[0]) {
    const f = await fixture(options);
    await f.lease.step();
    seed(f.observe);
    try {
      return await force(f, await sessionWithCsrf(f.send), { force: true });
    } finally {
      await f.pump.stop();
    }
  }
  const readOnly = await denied({
    grants: "1234:read-only:pool-a",
    writes: true,
    verified: [...pilotGates],
  });
  expect(readOnly.status).toBe(403);
  const staged = await denied({ grants: manager, writes: false });
  expect(await staged.json()).toEqual({ error: "writes-disabled" });
  const unverified = await denied({ grants: manager, writes: true });
  expect(unverified.status).toBe(409);

  const f = await fixture({
    grants: manager,
    writes: true,
    verified: [...pilotGates],
  });
  await f.lease.step();
  seed(f.observe);
  await f.loop.stop();
  await f.pump.stop();
  const write = await sessionWithCsrf(f.send);
  // Only replace-runner takes force, and only as a boolean.
  expect((await force(f, write, { force: "yes" })).status).toBe(400);
  expect(
    (
      await f.send(
        "/v1/pools/pool-a/operations",
        write(
          {
            action: "retire-runner",
            runnerId: "runner-a",
            revision: 0,
            force: true,
          },
          "POST",
          { "Idempotency-Key": "force-request-2" },
        ),
      )
    ).status,
  ).toBe(400);
  // Without CSRF the session is not used.
  const withoutCsrf = write(
    {
      action: "replace-runner",
      runnerId: "runner-a",
      revision: 0,
      force: true,
    },
    "POST",
    { "Idempotency-Key": "force-request-3" },
  );
  delete (withoutCsrf.headers as Record<string, string>)["X-CSRF-Token"];
  expect(
    (await f.send("/v1/pools/pool-a/operations", withoutCsrf)).status,
  ).toBe(401);
  expect(f.observe.query("SELECT count(*) AS n FROM operations").get()).toEqual(
    { n: 0 },
  );

  const cleanupRequest = {
    action: "retire-runner",
    removeFailedQueueSuccessor: true,
  };
  expect(
    (await force(f, write, { removeFailedQueueSuccessor: true })).status,
  ).toBe(400);
  expect((await force(f, write, cleanupRequest)).status).toBe(409);
  const accepted = await force(f, write, { force: true });
  expect(accepted.status).toBe(202);
  const { operationId } = (await accepted.json()) as { operationId: string };
  expect(
    f.observe
      .query(
        "SELECT id, kind, runner_id, target_json, initiator_type, initiator_id, reason FROM operations",
      )
      .all(),
  ).toEqual([
    {
      id: operationId,
      kind: "replace-runner",
      runner_id: "runner-a",
      target_json: '{"runnerId":"runner-a","force":true}',
      initiator_type: "github",
      initiator_id: "1234",
      reason: "api",
    },
  ]);
  // The same key replays the same forced request; a different body under it conflicts.
  expect(await (await force(f, write, { force: true })).json()).toEqual({
    operationId,
    replayed: true,
  });
  expect((await force(f, write, {})).status).toBe(409);

  // A confirmed retry of a release change can retire first but must still test the successor.
  f.observe.run("UPDATE operations SET phase = 'done', finished_at = 1");
  f.observe.run(
    "UPDATE pools SET image_digest = ?, image_namespace = 'example', image_name = 'runner' WHERE pool_id = 'pool-a'",
    [`sha256:${"b".repeat(64)}`],
  );
  const retry = await force(f, write, { revision: 1 }, "release-retry");
  expect(retry.status).toBe(202);
  expect(
    f.observe
      .query(
        "SELECT json_extract(target_json, '$.upgrade') AS upgrade, json_extract(target_json, '$.retireFirst') AS retireFirst FROM operations WHERE request_key='release-retry'",
      )
      .get(),
  ).toEqual({ upgrade: 1, retireFirst: 1 });

  f.observe.run(
    "UPDATE operations SET phase='needs_attention', finished_at=2, error_code='registration-timeout' WHERE request_key='release-retry'",
  );
  f.observe.run(
    "UPDATE runners SET previous_queue_json=json_object('queueKey','old')",
  );
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
    SELECT 'failed', pool_id, 2, 'ci-02', 'app-new', 'sha256:fixture', 'starting', id || ':2', 2
    FROM operations WHERE request_key='release-retry'`);
  const remove = () =>
    force(
      f,
      write,
      { ...cleanupRequest, runnerId: "failed", revision: 2 },
      "cleanup-1",
    );
  expect((await remove()).status).toBe(202);
  expect(
    f.observe
      .query(
        "SELECT kind, target_json FROM operations WHERE request_key='cleanup-1'",
      )
      .get(),
  ).toEqual({
    kind: "retire-runner",
    target_json: '{"runnerId":"failed","removeFailedQueueSuccessor":true}',
  });
  f.observe.run("UPDATE runners SET state='ready' WHERE runner_id='failed'");
  expect(await (await remove()).json()).toMatchObject({ replayed: true });

  // Only a failed smoke check runs again, once, under a new Buildkite request ID.
  const smokeRetry = (id: string) =>
    f.send(`/v1/operations/${id}/retry-smoke`, write({}));
  const upgrade = f.observe
    .query("SELECT id FROM operations WHERE request_key='release-retry'")
    .get() as { id: string };
  expect((await smokeRetry(upgrade.id)).status).toBe(409);
  f.observe.run(
    "UPDATE operations SET phase='done', finished_at=3 WHERE request_key='cleanup-1'",
  );
  f.observe.run(
    `UPDATE operations SET error_code='upgrade-smoke-failed', provider_effect_uncertain=1,
      progress_json=json_object('step','smoke','runnerId','failed','target',json_object('requestId',id))
    WHERE id=?`,
    [upgrade.id],
  );
  expect((await smokeRetry("missing-operation")).status).toBe(404);
  // The engine would withhold the build for an initiator who lost the pool, so the route refuses it.
  const initiator = (id: string) =>
    f.observe.run("UPDATE operations SET initiator_id=? WHERE id=?", [
      id,
      upgrade.id,
    ]);
  initiator("999");
  expect(await (await smokeRetry(upgrade.id)).json()).toEqual({
    error: "smoke-retry-initiator-unauthorized",
  });
  initiator("1234");
  expect(await (await smokeRetry(upgrade.id)).json()).toEqual({
    operationId: upgrade.id,
  });
  expect((await smokeRetry(upgrade.id)).status).toBe(409);
  const progress = f.observe
    .query(
      "SELECT json_extract(progress_json, '$.target.requestId') AS requestId, json_extract(progress_json, '$.triggerPending') AS pending FROM operations WHERE id=?",
    )
    .get(upgrade.id) as { requestId: string; pending: number };
  expect(progress).toEqual({
    requestId: expect.stringMatching(`^${upgrade.id}-retry-`),
    pending: 1,
  });
});

test("fleet pauses require an installation grant and a current full preview", async () => {
  const scoped = await fixture({ grants: "1234:manager:pool-a", writes: true });
  await scoped.lease.step();
  seed(scoped.observe);
  const restricted = await sessionWithCsrf(scoped.send);
  const empty = await runnerSetDigest([]);
  const preview = [
    {
      id: "pool-a",
      revision: 0,
      runnerDigest: await runnerSetDigest(["runner-a"]),
    },
    { id: "pool-b", revision: 0, runnerDigest: empty },
  ];
  const path = "/v1/fleet/operations";
  expect(
    (await scoped.send(path, restricted({ action: "pause", pools: preview })))
      .status,
  ).toBe(403);

  const f = await fixture({ grants: "1234:manager:*", writes: true });
  await f.lease.step();
  seed(f.observe);
  const write = await sessionWithCsrf(f.send);
  const post = (action: string, pools = preview) =>
    f.send(path, write({ action, pools }));
  expect((await post("stop")).status).toBe(403);
  expect((await post("pause", preview.slice(0, 1))).status).toBe(409);
  expect(
    (
      await post("pause", [
        {
          ...preview[0]!,
          runnerDigest: await runnerSetDigest(["replaced-runner"]),
        },
        preview[1]!,
      ])
    ).status,
  ).toBe(409);
  expect((await post("pause")).status).toBe(202);
  expect((await post("pause")).status).toBe(409);
  expect(
    f.observe
      .query("SELECT pool_id, runner_id, kind, reason FROM operations")
      .all(),
  ).toEqual([
    {
      pool_id: "pool-a",
      runner_id: "runner-a",
      kind: "pause-agent",
      reason: "fleet-pause",
    },
  ]);
  await f.pump.stop();
});

test("fleet stop skips archived pools and drains an active pool with no scaling policy", async () => {
  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    verified: [...pilotGates],
    poolArchiveEnabled: true,
  });
  await f.lease.step();
  seed(f.observe);
  const write = await sessionWithCsrf(f.send);
  expect(
    (await f.send("/v1/pools", write({ ...newPool, namePattern: "aux-%02d" })))
      .status,
  ).toBe(201);
  expect(
    (await f.send("/v1/pools/pool-c", write({ revision: 0 }, "DELETE"))).status,
  ).toBe(204);
  expect(
    (
      await f.send(
        "/v1/fleet/operations",
        write({
          action: "stop",
          pools: [
            {
              id: "pool-a",
              revision: 0,
              runnerDigest: await runnerSetDigest(["runner-a"]),
            },
            {
              id: "pool-b",
              revision: 0,
              runnerDigest: await runnerSetDigest([]),
            },
          ],
        }),
      )
    ).status,
  ).toBe(202);
  expect(
    f.observe
      .query("SELECT override_kind, override_until FROM pools ORDER BY pool_id")
      .all(),
  ).toEqual([
    { override_kind: "stop", override_until: null },
    { override_kind: "stop", override_until: null },
    { override_kind: null, override_until: null },
  ]);
  await f.loop.stop();
  await f.loop.pass();
  expect(
    f.observe.query("SELECT pool_id, kind, target_json FROM operations").all(),
  ).toEqual([
    {
      pool_id: "pool-a",
      kind: "scale",
      target_json: '{"runners":0,"fleetStop":true}',
    },
  ]);
  await f.pump.stop();
});

/** Each pool's stop override and why it was set. */
const poolStops = (observe: Database) =>
  observe
    .query(
      "SELECT pool_id, override_kind, override_until, stop_reason FROM pools ORDER BY pool_id",
    )
    .all();

test("force stop needs an installation Admin, a CSRF token and the retirement checks, and is recorded", async () => {
  const preview = [
    {
      id: "pool-a",
      revision: 0,
      runnerDigest: await runnerSetDigest(["runner-a"]),
    },
    { id: "pool-b", revision: 0, runnerDigest: await runnerSetDigest([]) },
  ];
  const path = "/v1/fleet/operations";
  const untouched = [
    {
      pool_id: "pool-a",
      override_kind: null,
      override_until: null,
      stop_reason: null,
    },
    {
      pool_id: "pool-b",
      override_kind: null,
      override_until: null,
      stop_reason: null,
    },
  ];

  // An installation Manager may pause the fleet but not force stop it.
  const manager = await fixture({
    grants: "1234:manager:*",
    writes: true,
    verified: [...pilotGates],
  });
  await manager.lease.step();
  seed(manager.observe);
  const managerWrite = await sessionWithCsrf(manager.send);
  const refused = await manager.send(
    path,
    managerWrite({ action: "force-stop", pools: preview }),
  );
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ error: "forbidden" });
  expect(poolStops(manager.observe)).toEqual(untouched);
  await manager.pump.stop();

  const unverified = await fixture({ grants: "1234:admin:*", writes: true });
  await unverified.lease.step();
  seed(unverified.observe);
  const unverifiedWrite = await sessionWithCsrf(unverified.send);
  const missingChecks = await unverified.send(
    path,
    unverifiedWrite({ action: "force-stop", pools: preview }),
  );
  expect(missingChecks.status).toBe(409);
  expect(await missingChecks.json()).toMatchObject({
    error: "retirement-not-verified",
  });
  await unverified.pump.stop();

  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    verified: [...pilotGates],
  });
  await f.lease.step();
  seed(f.observe);
  const write = await sessionWithCsrf(f.send);
  const withoutCsrf = write({ action: "force-stop", pools: preview });
  delete (withoutCsrf.headers as Record<string, string>)["X-CSRF-Token"];
  expect((await f.send(path, withoutCsrf)).status).toBe(401);
  const wrongCsrf = write({ action: "force-stop", pools: preview });
  (wrongCsrf.headers as Record<string, string>)["X-CSRF-Token"] = "A".repeat(
    43,
  );
  expect((await f.send(path, wrongCsrf)).status).toBe(401);
  expect(poolStops(f.observe)).toEqual(untouched);

  const saved = await f.send(
    path,
    write({ action: "force-stop", pools: preview }),
  );
  expect(saved.status).toBe(202);
  expect(await saved.json()).toEqual({ action: "force-stop", pools: 2 });
  // Every pool stays stopped, with no expiry, and its drain removes runners at once.
  expect(poolStops(f.observe)).toEqual([
    {
      pool_id: "pool-a",
      override_kind: "stop",
      override_until: null,
      stop_reason: "fleet-force-stop",
    },
    {
      pool_id: "pool-b",
      override_kind: "stop",
      override_until: null,
      stop_reason: "fleet-force-stop",
    },
  ]);
  await f.loop.stop();
  await f.loop.pass();
  expect(
    f.observe.query("SELECT pool_id, kind, target_json FROM operations").all(),
  ).toEqual([
    {
      pool_id: "pool-a",
      kind: "scale",
      target_json: '{"runners":0,"fleetStop":true}',
    },
  ]);

  const headers = { Cookie: write(null).headers.Cookie };
  const activity = await (await f.send("/v1/activity", { headers })).json();
  expect(
    activity.activity
      .filter(({ kind }: { kind: string }) => kind === "settings")
      .toSorted((a: { poolId: string }, b: { poolId: string }) =>
        a.poolId.localeCompare(b.poolId),
      ),
  ).toMatchObject([
    {
      poolId: "pool-a",
      actor: "github:1234",
      action: "override",
      detail: { override: { kind: "stop", until: null }, force: true },
    },
    {
      poolId: "pool-b",
      actor: "github:1234",
      action: "override",
      detail: { override: { kind: "stop", until: null }, force: true },
    },
  ]);
  await f.pump.stop();
});

test("pool power is scoped and revision-checked, including for a pool without a policy", async () => {
  const f = await fixture({ grants: "1234:manager:pool-a", writes: false });
  await f.lease.step();
  seed(f.observe);
  await f.loop.stop();
  await f.pump.stop();
  const write = await sessionWithCsrf(f.send);
  const power = (off: boolean, revision: number, poolId = "pool-a") =>
    f.send(`/v1/pools/${poolId}/power`, write({ off, revision }, "PUT"));
  expect((await power(true, 0, "pool-b")).status).toBe(404);
  const missingCsrf = write({ off: true, revision: 0 }, "PUT");
  delete (missingCsrf.headers as Record<string, string>)["X-CSRF-Token"];
  expect((await f.send("/v1/pools/pool-a/power", missingCsrf)).status).toBe(
    401,
  );
  expect((await power(true, 1)).status).toBe(409);
  expect((await power(true, 0)).status).toBe(202);

  const headers = { Cookie: write(null).headers.Cookie };
  const fleet = await (await f.send("/v1/fleet", { headers })).json();
  expect(fleet.pools).toMatchObject([
    {
      id: "pool-a",
      revision: 1,
      desired: 0,
      power: { off: true, remaining: 1 },
    },
  ]);
  expect((await power(false, 0)).status).toBe(409);
  const on = await power(false, 1);
  expect(on.status).toBe(202);
  expect(await on.json()).toEqual({ off: false, scalingPolicy: "missing" });
  expect(
    f.observe
      .query(
        "SELECT pool_id, power_off, schedule_json, override_kind FROM pools ORDER BY pool_id",
      )
      .all(),
  ).toEqual([
    {
      pool_id: "pool-a",
      power_off: 0,
      schedule_json: null,
      override_kind: null,
    },
    {
      pool_id: "pool-b",
      power_off: 0,
      schedule_json: null,
      override_kind: null,
    },
  ]);
  const activity = await (await f.send("/v1/activity", { headers })).json();
  expect(
    activity.activity.filter(({ action }: { action: string }) =>
      action.startsWith("power-"),
    ),
  ).toMatchObject([
    { action: "power-on", poolId: "pool-a", actor: "github:1234" },
    { action: "power-off", poolId: "pool-a", actor: "github:1234" },
  ]);

  const reader = await fixture();
  await reader.lease.step();
  seed(reader.observe);
  const readOnly = await sessionWithCsrf(reader.send);
  expect(
    (
      await reader.send(
        "/v1/pools/pool-a/power",
        readOnly({ off: true, revision: 0 }, "PUT"),
      )
    ).status,
  ).toBe(403);
  await reader.pump.stop();
});

test("fleet stop confirms a large fleet within the manager body limit", async () => {
  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    verified: [...pilotGates],
  });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const inventories = Array.from({ length: 17 }, (_, pool) => ({
    id: `fleet-${pool}`,
    revision: 0,
    runnerIds: Array.from({ length: 100 }, () => crypto.randomUUID()),
  }));
  const insertPool = f.observe
    .query(`INSERT INTO pools (pool_id, org_slug, cluster_id, queue_id, queue_key, region,
    registry_id, name_pattern, encrypted_agent_token, desired_version)
    VALUES (?, 'org', 'cluster', ?, 'ci-linux', 'DE', 'registry', 'ci-%02d', x'CAFE', '0.1.0')`);
  const insertRunner = f.observe.query(`INSERT INTO runners
    (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
    VALUES (?, ?, ?, ?, ?, 'sha256:fixture', 'starting', ?, 1)`);
  f.observe.transaction(() => {
    for (const { id, runnerIds } of inventories) {
      insertPool.run(id, queueId);
      runnerIds.forEach((runnerId, index) =>
        insertRunner.run(
          runnerId,
          id,
          index + 1,
          `${id}-${index}`,
          runnerId,
          runnerId,
        ),
      );
    }
  })();
  const pools = await Promise.all(
    inventories.map(async ({ id, revision, runnerIds }) => ({
      id,
      revision,
      runnerDigest: await runnerSetDigest([...runnerIds].reverse()),
    })),
  );
  expect(
    JSON.stringify({ action: "stop", pools: inventories }).length,
  ).toBeGreaterThan(64 * 1024);
  expect(JSON.stringify({ action: "stop", pools }).length).toBeLessThan(
    64 * 1024,
  );
  expect(
    (await f.send("/v1/fleet/operations", write({ action: "stop", pools })))
      .status,
  ).toBe(202);
  expect(
    f.observe
      .query(
        "SELECT count(*) AS n FROM pools WHERE override_kind = 'stop' AND override_until IS NULL",
      )
      .get(),
  ).toEqual({ n: 17 });
  await f.pump.stop();
});

test("a live Buildkite queue move verifies both queues and keeps token repair scoped to the destination", async () => {
  const { clusterId, queueKey } = newPool;
  const queue = { clusterId, queueId: crypto.randomUUID(), queueKey: "next" };
  const tokenId = crypto.randomUUID();
  let sourceKey = queueKey;
  let paused = false;
  let allowed = [queueId];
  const provider: ProviderFetch = async (url) => {
    if (url.pathname === "/v3/token")
      return Response.json({
        uuid: tokenId,
        token_type: "cluster",
        organization_slug: "example-org",
        cluster_uuid: clusterId,
      });
    if (url.pathname.endsWith("/tokens/" + tokenId))
      return Response.json({
        id: tokenId,
        allow_all_queues: false,
        allowed_queue_ids: allowed,
        permissions: ["run_jobs"],
      });
    if (url.pathname.endsWith("/queues/" + queueId))
      return Response.json({
        id: queueId,
        key: sourceKey,
        dispatch_paused: false,
      });
    if (url.pathname.endsWith("/queues/" + queue.queueId))
      return Response.json({
        id: queue.queueId,
        key: queue.queueKey,
        dispatch_paused: paused,
      });
    return new Response(null, { status: 404 });
  };
  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    verified: [...pilotGates],
    setupFetch: provider,
    preflightFetch: provider,
  });
  await f.loop.stop();
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  await f.send(
    "/v1/policies/fleet",
    write({ applicationQuota: 10, fleetCeiling: 4, revision: 0 }, "PUT"),
  );
  expect(
    (
      await f.send(
        "/v1/pools",
        write({ ...newPool, scalingPolicy: fixedPolicy.policy }),
      )
    ).status,
  ).toBe(201);
  f.observe
    .run(`INSERT INTO runners (runner_id,pool_id,slot,planned_name,app_id,release_digest,state,create_request_key,created_at)
    SELECT 'runner-a',pool_id,1,'ci-linux-01','app-a',image_digest,'starting','request-a',1 FROM pools WHERE pool_id='pool-c'`);
  const edit = (changes: object) =>
    f.send(
      "/v1/pools/pool-c/configuration",
      write(
        {
          revision: 0,
          agentToken: "fixture-rotated",
          confirmedQueueToken: true,
          ...changes,
        },
        "PUT",
      ),
    );
  const move = { queue, rollQueue: true };
  allowed = [queue.queueId];
  await Promise.all(
    [
      { rollQueue: true },
      { ...move, rollQueue: "true" },
      { ...move, agentToken: undefined },
      { ...move, routingBackend: "shared" },
      { ...move, queue: { ...queue, clusterId: crypto.randomUUID() } },
      { ...move, queue: { ...queue, queueId: queueId.toUpperCase() } },
      { ...move, queue: { ...queue, queueKey: queueKey.toUpperCase() } },
    ].map(async (bad) => {
      expect((await edit(bad)).status).toBe(400);
    }),
  );
  expect((await edit({ ...move, confirmedQueueToken: false })).status).toBe(
    400,
  );
  expect(await (await edit({ ...move, revision: 1 })).json()).toEqual({
    error: "revision-conflict",
  });
  sourceKey = "renamed";
  expect(await (await edit(move)).json()).toMatchObject({
    error: "queue-key-mismatch",
  });
  sourceKey = queueKey;
  expect(await (await edit(move)).json()).toMatchObject({
    error: "pool-not-empty",
    message: expect.stringContaining("ready"),
  });
  f.observe.run("UPDATE runners SET state='ready'");
  expect(await (await edit({ queue })).json()).toEqual({
    error: "pool-not-empty",
  });
  allowed = [queueId, queue.queueId];
  expect((await edit(move)).status).toBe(422);
  allowed = [queue.queueId];
  paused = true;
  expect(await (await edit(move)).json()).toMatchObject({
    error: "agent-token-queue-dispatch",
  });
  paused = false;
  f.observe.run(
    "UPDATE capacity_policy SET operating_maximum=1 WHERE scope_id='pool-c'",
  );
  const full = await edit(move);
  expect(full.status).toBe(409);
  expect(await full.json()).toMatchObject({ error: "queue-change-capacity" });
  f.observe.run(
    "UPDATE capacity_policy SET operating_maximum=2 WHERE scope_id='pool-c'",
  );
  const previousQueue = { clusterId, queueId, queueKey, runners: 1 };
  expect(await (await edit(move)).json()).toMatchObject({
    configuration: { ...queue, revision: 1, previousQueue },
  });
  expect((await edit({ ...move, revision: 1 })).status).toBe(409);
  paused = true;
  allowed = [queueId, queue.queueId];
  expect(await (await edit({ revision: 1 })).json()).toMatchObject({
    error: "agent-token-queue-scope-required",
  });
  allowed = [queue.queueId];
  expect(await (await edit({ revision: 1 })).json()).toMatchObject({
    configuration: { ...queue, revision: 2, previousQueue },
    agentTokenPreflight: {
      status: "verified",
      warningDetails: [{ code: "queue-dispatch-paused" }],
    },
  });
});

test("an empty pool can be reconfigured with scoped roles and a fresh queue token", async () => {
  const queue = {
    clusterId: newPool.clusterId,
    queueId: crypto.randomUUID(),
    queueKey: "changed",
  };
  const f = await fixture({
    grants: "1234:admin:*",
    preflightFetch: async (url) => {
      if (url.pathname === "/v3/token") return Response.json({});
      if (url.pathname.endsWith(`/queues/${newPool.queueId}`)) {
        return Response.json({
          id: newPool.queueId,
          key: newPool.queueKey,
          hosted: false,
        });
      }
      if (url.pathname.endsWith(`/queues/${queue.queueId}`)) {
        return Response.json({
          id: queue.queueId,
          key: queue.queueKey,
          hosted: false,
        });
      }
      throw new Error("Unexpected request");
    },
  });
  await f.lease.step();
  seed(f.observe);
  const write = await sessionWithCsrf(f.send);
  expect(
    (await f.send("/v1/pools", write({ ...newPool, namePattern: "aux-%02d" })))
      .status,
  ).toBe(201);
  const edit = (pool: string, body: object) =>
    f.send(`/v1/pools/${pool}/configuration`, write(body, "PUT"));
  const path = "/v1/pools/pool-c/configuration";
  const token = "rotated-private-queue-token";
  expect(
    (await edit("pool-c", { revision: 0, queue, agentToken: token })).status,
  ).toBe(400);
  expect(
    await (
      await edit("pool-c", {
        revision: 0,
        queue: { ...queue, queueKey: "different" },
        agentToken: token,
        confirmedQueueToken: true,
      })
    ).json(),
  ).toMatchObject({
    error: "agent-token-queue-key-mismatch",
    field: "queueKey",
  });
  // Live runners still hold a queue switch, but no longer any other runner setup change.
  expect(
    await (
      await edit("pool-a", {
        revision: 0,
        queue,
        agentToken: token,
        confirmedQueueToken: true,
      })
    ).json(),
  ).toEqual({ error: "pool-not-empty" });
  expect(
    await (await edit("pool-a", { revision: 0, region: "UK" })).json(),
  ).toMatchObject({
    configuration: { revision: 1, region: "UK" },
    rollout: { runners: 1, outdated: 1 },
  });
  const updated = await edit("pool-c", {
    revision: 0,
    region: "UK",
    namePattern: "worker-%02d",
    queue,
    agentToken: token,
    confirmedQueueToken: true,
  });
  expect(updated.status).toBe(200);
  expect(await updated.json()).toMatchObject({
    configuration: {
      ...queue,
      revision: 1,
      region: "UK",
      namePattern: "worker-%02d",
    },
    podCeiling: minimumPodResourceCeiling,
    agentTokenPreflight: { status: "unverified" },
  });
  expect(
    await (await edit("pool-c", { revision: 0, region: "DE" })).json(),
  ).toEqual({ error: "revision-conflict" });
  const cookie = write(null).headers.Cookie;
  const result = await f.send(path, { headers: { Cookie: cookie } });
  expect(await result.text()).not.toContain(token);
  async function expectConfigurationActivity(response: Response) {
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).not.toContain(token);
    expect(JSON.parse(body).activity).toContainEqual(
      expect.objectContaining({
        at: 1_800_000_000_000,
        kind: "operation",
        poolId: "pool-c",
        actor: "github:1234",
        action: "pool-configuration",
        operation: expect.objectContaining({
          phase: "done",
          target: {
            namePattern: "worker-%02d",
            queue,
            region: "UK",
            tokenRotated: true,
          },
        }),
      }),
    );
  }
  await expectConfigurationActivity(
    await f.send("/v1/activity", { headers: { Cookie: cookie } }),
  );
  await f.lease.stop();
  const scoped = createManager({
    ...f.parts,
    config: {
      ...f.parts.config,
      grants: new GitHubGrants("1234:read-only:pool-c"),
    },
  });
  try {
    await scoped.lease.step();
    await expectConfigurationActivity(
      await scoped.app(
        new Request("http://10.0.0.5:3000/v1/activity", {
          headers: { Host: "ci-admin.example.test", Cookie: cookie },
        }),
        "203.0.113.1",
      ),
    );
  } finally {
    await scoped.lease.stop();
  }

  const manager = await fixture({ grants: "1234:manager:pool-a" });
  await manager.lease.step();
  seed(manager.observe);
  const managerWrite = await sessionWithCsrf(manager.send);
  expect(
    (
      await manager.send(
        "/v1/pools/pool-a/configuration",
        managerWrite({ revision: 0, region: "UK" }, "PUT"),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await manager.send(
        "/v1/pools/pool-a/configuration",
        managerWrite({ revision: 0, additionalRegions: ["UK"] }, "PUT"),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await manager.send(
        "/v1/pools/pool-a/configuration",
        managerWrite({ revision: 0, queue, rollQueue: true }, "PUT"),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await manager.send(path, {
        headers: { Cookie: managerWrite(null).headers.Cookie },
      })
    ).status,
  ).toBe(404);
});

test("staging an archive-aware manager leaves existing pools untouched", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.lease.step();
  seed(f.observe);
  const write = await sessionWithCsrf(f.send);
  const attempt = await f.send(
    "/v1/pools/pool-b",
    write({ revision: 0 }, "DELETE"),
  );
  expect(attempt.status).toBe(403);
  expect(await attempt.json()).toEqual({ error: "pool-archive-disabled" });
  const fleet = await f.send("/v1/fleet", {
    headers: { Cookie: write(null).headers.Cookie },
  });
  expect(await fleet.json()).toMatchObject({
    poolArchiveEnabled: false,
    archivedPools: [],
    pools: [{ id: "pool-a" }, { id: "pool-b" }],
  });
});

test("an Admin can delete an empty pool and an archive-aware rollback keeps it archived", async () => {
  const f = await fixture({ grants: "1234:admin:*", poolArchiveEnabled: true });
  await f.lease.step();
  seed(f.observe);
  const write = await sessionWithCsrf(f.send);
  expect(
    (await f.send("/v1/pools", write({ ...newPool, namePattern: "aux-%02d" })))
      .status,
  ).toBe(201);
  const remove = (pool: string, revision: number) =>
    f.send(`/v1/pools/${pool}`, write({ revision }, "DELETE"));
  expect(await (await remove("pool-c", 1)).json()).toEqual({
    error: "revision-conflict",
  });
  const operation = f.store.submitOperation({
    poolId: "pool-c",
    requestKey: "delete-test",
    requestHash: "delete-test",
    expectedRevision: 0,
    kind: "scale",
    affectsCapacity: true,
    targetJson: '{"runners":0}',
    initiatorType: "github",
    initiatorId: "1234",
    reason: "test",
    policyRevision: 0,
    deadline: 1_800_000_060_000,
  });
  expect(operation.status).toBe("accepted");
  // Unfinished work holds the archive: the pool turns off and waits for it.
  const waiting = await remove("pool-c", 1);
  expect(waiting.status).toBe(202);
  expect(await waiting.json()).toEqual({ deleting: true });
  expect(f.store.listPools("*").map(({ poolId }) => poolId)).toEqual([
    "pool-a",
    "pool-b",
    "pool-c",
  ]);
  f.observe
    .query(
      "UPDATE operations SET phase = 'done', finished_at = ? WHERE pool_id = 'pool-c'",
    )
    .run(1_800_000_000_000);
  expect((await remove("pool-c", 2)).status).toBe(204);
  expect((await remove("pool-c", 3)).status).toBe(404);
  const configuration = (poolId: string) => `/v1/pools/${poolId}/configuration`;
  expect(
    (
      await f.send(configuration("pool-c"), {
        headers: { Cookie: write(null).headers.Cookie },
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await f.send(
        configuration("pool-c"),
        write({ revision: 3, region: "UK" }, "PUT"),
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await f.send(
        configuration("pool-b"),
        write({ revision: 0, namePattern: "aux-%02d" }, "PUT"),
      )
    ).status,
  ).toBe(200);
  expect(f.store.listPools("*").map(({ poolId }) => poolId)).toEqual([
    "pool-a",
    "pool-b",
  ]);
  expect(
    f.observe
      .query(
        "SELECT archived_by AS actor, hex(encrypted_agent_token) AS token FROM pools WHERE pool_id = 'pool-c'",
      )
      .get(),
  ).toEqual({ actor: "1234", token: "00" });
  expect(
    f.observe
      .query("SELECT phase FROM operations WHERE pool_id = 'pool-c'")
      .get(),
  ).toEqual({ phase: "done" });
  const fleet = await f.send("/v1/fleet", {
    headers: { Cookie: write(null).headers.Cookie },
  });
  expect(await fleet.json()).toMatchObject({
    poolArchiveEnabled: true,
    archivedPools: ["pool-c"],
  });
  const replayOldManager = () =>
    f.observe
      .run(`INSERT INTO operations (id, pool_id, request_key, request_hash,
    expected_revision, kind, affects_capacity, target_json, initiator_type, initiator_id, reason, policy_revision,
    phase, next_at, deadline)
    VALUES ('old-manager', 'pool-c', 'old-manager', 'old-manager', 3, 'scale', 1, '{}', 'system',
      'control-loop', 'test', 0, 'inspect', 0, 0)`);
  expect(replayOldManager).toThrow("pool is archived");
  expect((await f.send("/v1/pools", write(newPool))).status).toBe(409);

  await f.lease.stop();
  const rollback = createManager({
    ...f.parts,
    holderId: "rollback",
    config: { ...f.parts.config, poolArchiveEnabled: false },
  });
  cleanup.push(() => rollback.lease.stop());
  await rollback.lease.step();
  expect(rollback.lease.schemaReady).toBe(true);
  const request = new Request(`${publicUrl}/v1/fleet`, {
    headers: {
      Host: "ci-admin.example.test",
      Cookie: write(null).headers.Cookie,
    },
  });
  const response = await rollback.app(request, "203.0.113.1");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    poolArchiveEnabled: false,
    archivedPools: ["pool-c"],
    pools: [{ id: "pool-a" }, { id: "pool-b" }],
  });
});

test("deleting a pool with runners drains them through the Off path, then archives it and keeps its history", async () => {
  const manager = await fixture({
    grants: "1234:manager:*",
    poolArchiveEnabled: true,
  });
  await manager.lease.step();
  seed(manager.observe);
  const managerWrite = await sessionWithCsrf(manager.send);
  expect(
    (
      await manager.send(
        "/v1/pools/pool-a",
        managerWrite({ revision: 0 }, "DELETE"),
      )
    ).status,
  ).toBe(403);
  await manager.pump.stop();

  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    verified: [...pilotGates, "usage-estimate"],
    poolArchiveEnabled: true,
  });
  await f.lease.step();
  seedUsage(f.observe);
  await f.loop.stop();
  const write = await sessionWithCsrf(f.send);
  const headers = { Cookie: write(null).headers.Cookie };
  const missingCsrf = write({ revision: 0 }, "DELETE");
  delete (missingCsrf.headers as Record<string, string>)["X-CSRF-Token"];
  expect((await f.send("/v1/pools/pool-a", missingCsrf)).status).toBe(401);
  expect(f.observe.query("SELECT power_off FROM pools").all()).toEqual([
    { power_off: 0 },
    { power_off: 0 },
  ]);

  const deleting = await f.send(
    "/v1/pools/pool-a",
    write({ revision: 0 }, "DELETE"),
  );
  expect(deleting.status).toBe(202);
  expect(await deleting.json()).toEqual({ deleting: true });
  // The pool stays listed, off and marked as deleting, and can't be turned back on.
  const listed = await (await f.send("/v1/fleet", { headers })).json();
  expect(listed.pools).toMatchObject([
    { id: "pool-a", deleting: true, power: { off: true, remaining: 1 } },
    { id: "pool-b", power: { off: false } },
  ]);
  expect(listed.pools[1].deleting).toBeUndefined();
  const turnOn = await f.send(
    "/v1/pools/pool-a/power",
    write({ off: false, revision: 1 }, "PUT"),
  );
  expect(turnOn.status).toBe(409);
  expect(await turnOn.json()).toEqual({ error: "pool-deleting" });
  const activity = await (await f.send("/v1/activity", { headers })).json();
  expect(
    activity.activity.filter(({ action }: { action: string }) =>
      action.startsWith("power-"),
    ),
  ).toMatchObject([
    { action: "power-off", poolId: "pool-a", actor: "github:1234" },
  ]);

  // The control loop drains its runner as it does for any pool turned off.
  await f.loop.pass();
  expect(
    f.observe
      .query(
        "SELECT pool_id, kind, json_extract(target_json, '$.shutdown') AS shutdown FROM operations",
      )
      .all(),
  ).toEqual([{ pool_id: "pool-a", kind: "scale", shutdown: 1 }]);
  expect(f.store.listPools("*").map(({ poolId }) => poolId)).toEqual([
    "pool-a",
    "pool-b",
  ]);
  // Once the drain has deleted the runner's app, the next pass archives the pool.
  await f.pump.stop();
  f.observe.run(
    "UPDATE operations SET phase = 'done', finished_at = 1800000000000",
  );
  f.observe.run(
    "UPDATE runners SET state = 'deleted', deleted_at = 1800000000000 WHERE runner_id = 'runner-a'",
  );
  await f.loop.pass();
  expect(
    f.observe
      .query(
        "SELECT pool_id, archived_at IS NOT NULL AS archived, archived_by FROM pools ORDER BY pool_id",
      )
      .all(),
  ).toEqual([
    { pool_id: "pool-a", archived: 1, archived_by: "1234" },
    { pool_id: "pool-b", archived: 0, archived_by: null },
  ]);
  const fleet = await (await f.send("/v1/fleet", { headers })).json();
  expect(fleet).toMatchObject({
    archivedPools: ["pool-a"],
    pools: [{ id: "pool-b" }],
  });
  expect(fleet.pools).toHaveLength(1);

  // History stays: its runner, pods, metrics and costs remain, and Costs still counts it.
  expect(
    f.observe
      .query(
        `SELECT (SELECT count(*) FROM runners WHERE pool_id = 'pool-a') AS runners,
          (SELECT count(*) FROM pods WHERE runner_id = 'runner-a') AS pods,
          (SELECT count(*) FROM metric_buckets WHERE scope_id = 'pod-a') AS buckets,
          (SELECT count(*) FROM cost_snapshots WHERE pool_id = 'pool-a') AS costs`,
      )
      .get(),
  ).toEqual({ runners: 1, pods: 1, buckets: 3, costs: 2 });
  const usage = await (await f.send("/v1/usage", { headers })).json();
  expect(
    usage.estimate.pools.map(({ poolId }: { poolId: string }) => poolId),
  ).toEqual(["pool-a", "pool-b"]);
  expect((await f.send("/v1/usage?pool=pool-a", { headers })).status).toBe(200);
});

test("an authorized replay returns its operation even after the pool has grown", async () => {
  const f = await fixture({ grants: "1234:admin:*", writes: true });
  cleanup.push(() => f.pump.stop());
  // Saving fleet limits kicks a budget evaluation that can defer the scale-up.
  await f.loop.stop();
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  await f.send("/v1/pools", write(newPool));
  await f.send(
    "/v1/policies/fleet",
    write({ applicationQuota: 10, fleetCeiling: 4, revision: 0 }, "PUT"),
  );
  const toZero = () =>
    f.send(
      "/v1/pools/pool-c/operations",
      write({ action: "scale", runners: 0, revision: 1 }, "POST", {
        "Idempotency-Key": "scale-to-zero",
      }),
    );
  const first = await toZero();
  expect(first.status).toBe(202);
  const { operationId } = await first.json();
  await f.pump.pass();
  expect(
    (
      await f.send(
        "/v1/pools/pool-c/operations",
        write({ action: "scale", runners: 1, revision: 2 }, "POST", {
          "Idempotency-Key": "scale-to-one",
        }),
      )
    ).status,
  ).toBe(202);
  await f.pump.pass();
  expect(f.created).toHaveLength(1);
  // The pool now has a runner, so a new scale-to-zero would be refused, but this is the same request.
  expect(await (await toZero()).json()).toEqual({
    operationId,
    replayed: true,
  });
  const changed = await f.send(
    "/v1/pools/pool-c/operations",
    write({ action: "scale", runners: 2, revision: 3 }, "POST", {
      "Idempotency-Key": "scale-to-zero",
    }),
  );
  expect(changed.status).toBe(409);
  expect(await changed.json()).toMatchObject({ error: "conflict-request_key" });
});

test("with every pilot check recorded, a Manager can scale down, retire and replace runners", async () => {
  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    verified: [...pilotGates],
  });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  expect((await f.send("/v1/pools", write(newPool))).status).toBe(201);
  await f.send(
    "/v1/policies/fleet",
    write({ applicationQuota: 10, fleetCeiling: 4, revision: 0 }, "PUT"),
  );
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
    VALUES ('runner-1', 'pool-c', 1, 'ci-linux-01', 'app-9', 'd', 'ready', 'k', 1)`);
  const down = await f.send(
    "/v1/pools/pool-c/operations",
    write({ action: "scale", runners: 0, revision: 1 }, "POST", {
      "Idempotency-Key": "scale-down-1",
    }),
  );
  expect(down.status).toBe(202);
  // The capacity fence lets one capacity operation run at a time.
  const retire = await f.send(
    "/v1/pools/pool-c/operations",
    write(
      { action: "retire-runner", runnerId: "runner-1", revision: 2 },
      "POST",
      { "Idempotency-Key": "retire-1" },
    ),
  );
  expect(retire.status).toBe(409);
  expect(await retire.json()).toMatchObject({
    error: "conflict-active_operation",
  });
  // Once the pool is free, retire and replace are accepted.
  f.observe.run("UPDATE operations SET phase = 'deferred', finished_at = 1");
  for (const [action, key, revision] of [
    ["retire-runner", "retire-2", 2],
    ["replace-runner", "replace-1", 3],
  ] as const) {
    const accepted = await f.send(
      "/v1/pools/pool-c/operations",
      write({ action, runnerId: "runner-1", revision }, "POST", {
        "Idempotency-Key": key,
      }),
    );
    expect(accepted.status).toBe(202);
    f.observe.run("UPDATE operations SET phase = 'deferred', finished_at = 1");
  }
  // A queue key the drain can't bind to is refused when the pool is created.
  const dotted = await f.send(
    "/v1/pools",
    write({
      ...newPool,
      id: "pool-dot",
      namePattern: "dot-%02d",
      queueKey: "ci.linux",
    }),
  );
  expect(await dotted.json()).toEqual({
    error: "invalid-field",
    field: "queueKey",
  });
  await f.pump.stop();
});

test("the control loop turns a stored scaling policy into a system operation the engine runs", async () => {
  const f = await fixture({ grants: "1234:admin:*", writes: true });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  await f.send("/v1/pools", write(newPool));
  await f.send(
    "/v1/policies/fleet",
    write({ applicationQuota: 10, fleetCeiling: 4, revision: 0 }, "PUT"),
  );
  // The policy editors land in the next step; store a Fixed policy directly.
  f.observe
    .run(`INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, operating_maximum, scaling_json,
    actor_type, actor_id, changed_at) VALUES ('pool', 'pool-c', 2, 3, 3,
    '{"mode":"fixed","fixedCount":1,"shutdownQuietMinutes":10,"runnerRefreshMinutes":null}', 'github', '1234', 1)`);
  await f.loop.pass();
  expect(
    f.observe
      .query("SELECT kind, initiator_type AS initiator FROM operations")
      .all(),
  ).toEqual([{ kind: "scale", initiator: "system" }]);
  await f.pump.pass();
  expect(f.created).toEqual([
    { id: "app-1", name: "ci-linux-01", status: "active" },
  ]);
  expect(
    f.observe.query("SELECT last_heartbeat_at AS at FROM manager_lease").get(),
  ).toEqual({ at: 1_800_000_000_000 });
  await f.loop.stop();
  await f.pump.stop();
});

const queueScaling = {
  mode: "queue",
  busyTarget: 2,
  poolIdleMinutes: 5,
  shutdownQuietMinutes: 0,
  runnerRefreshMinutes: null,
};

test("GitHub routing and Queue scaling work together on creation, policy saves and route changes", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.loop.stop();
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const { clusterId, queueId, queueKey, agentToken, ...pool } = newPool;
  const github = { ...pool, routingBackend: "github" };
  const create = (body: object) => f.send("/v1/pools", write(body));
  const settings = async () =>
    (
      await (
        await f.send("/v1/pools/pool-c/settings", {
          headers: write(null).headers,
        })
      ).json()
    ).settings;
  const route = (revision: number) =>
    f.send(
      "/v1/pools/pool-c/configuration",
      write({ routingBackend: "github", revision }, "PUT"),
    );
  const save = (revision: number, policy: object) =>
    f.send(
      "/v1/pools/pool-c/scaling-policy",
      write({ revision, policy }, "PUT"),
    );
  expect(
    (await create({ ...github, scalingPolicy: queueScaling })).status,
  ).toBe(201);
  expect(await settings()).toMatchObject({
    routingBackend: "github",
    scaling: { mode: "queue" },
  });
  expect(
    (
      await save(1, {
        mode: "fixed",
        fixedCount: 1,
        shutdownQuietMinutes: 0,
        runnerRefreshMinutes: null,
      })
    ).status,
  ).toBe(200);
  expect((await save(2, queueScaling)).status).toBe(200);
  expect((await route(2)).status).toBe(200);
  expect(await settings()).toMatchObject({
    routingBackend: "github",
    policyRevision: 3,
    scaling: { mode: "queue" },
  });
});

test("Queue scaling reserves its Buildkite queue across creation, policy edits and queue moves", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.loop.stop();
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const other = {
    ...newPool,
    id: "pool-d",
    namePattern: "other-%02d",
    queueId: queueId.toUpperCase(),
  };
  const create = (pool: object) => f.send("/v1/pools", write(pool));
  const save = (revision: number, policy: object) =>
    f.send(
      "/v1/pools/pool-c/scaling-policy",
      write({ revision, policy }, "PUT"),
    );
  const move = (revision: number, id: string) =>
    f.send(
      "/v1/pools/pool-d/configuration",
      write(
        {
          revision,
          queue: {
            clusterId: newPool.clusterId,
            queueId: id,
            queueKey: newPool.queueKey,
          },
          agentToken: other.agentToken,
          confirmedQueueToken: true,
        },
        "PUT",
      ),
    );
  expect((await create(newPool)).status).toBe(201);
  expect(
    await (await create({ ...other, scalingPolicy: queueScaling })).json(),
  ).toMatchObject({ error: "queue-in-use" });
  expect((await create(other)).status).toBe(201);
  expect(await (await save(1, queueScaling)).json()).toMatchObject({
    error: "queue-in-use",
    field: "mode",
  });
  expect((await move(0, crypto.randomUUID())).status).toBe(200);
  expect((await save(1, queueScaling)).status).toBe(200);
  const refused = await move(1, queueId);
  expect(refused.status).toBe(422);
  expect(await refused.json()).toMatchObject({
    error: "queue-in-use",
    field: "queueId",
  });
  expect(
    await (
      await create({ ...newPool, id: "pool-e", namePattern: "third-%02d" })
    ).json(),
  ).toMatchObject({ error: "queue-in-use" });
  expect(
    (
      await save(2, {
        mode: "fixed",
        fixedCount: 1,
        shutdownQuietMinutes: 0,
        runnerRefreshMinutes: null,
      })
    ).status,
  ).toBe(200);
  expect((await move(1, queueId)).status).toBe(200);
});

test("Activity reports the agent warning when both agent status and queue metrics fail", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.loop.stop();
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  expect(
    (
      await f.send(
        "/v1/pools",
        write({ ...newPool, scalingPolicy: queueScaling }),
      )
    ).status,
  ).toBe(201);
  await f.send(
    "/v1/policies/fleet",
    write({ applicationQuota: 10, fleetCeiling: 4, revision: 0 }, "PUT"),
  );
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
    VALUES ('runner-a', 'pool-c', 1, 'ci-linux-01', 'app-a', 'sha256:fixture', 'ready', 'request-a', 1)`);
  const unavailable = () => {
    throw new ProviderError("unavailable");
  };
  f.providers.status = async () => unavailable();
  const getQueueDemand = mock(async () => unavailable());
  Object.assign(f.parts.buildkite, { getQueueDemand });
  await f.loop.pass();
  expect(getQueueDemand).toHaveBeenCalled();
  const response = await f.send("/v1/alerts", {
    headers: { Cookie: write(null).headers.Cookie },
  });
  expect((await response.json()).alerts).toContainEqual(
    expect.objectContaining({
      kind: "loop-buildkite-unavailable",
      poolId: "pool-c",
      severity: "warning",
      message: expect.stringContaining("Buildkite job activity"),
    }),
  );
});

test("Create pool can save an initial scaling policy, checked against the ceiling", async () => {
  const f = await fixture({ grants: "1234:admin:*", writes: true });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const policy = {
    mode: "fixed",
    fixedCount: 4,
    shutdownQuietMinutes: 10,
    runnerRefreshMinutes: null,
  };
  const refused = await f.send(
    "/v1/pools",
    write({ ...newPool, scalingPolicy: policy }),
  );
  expect(refused.status).toBe(400);
  expect(await refused.json()).toEqual({
    error: "invalid-field",
    field: "scalingPolicy.fixedCount",
    message: "Enter a whole number between 1 and 3.",
  });
  expect(
    f.observe
      .query("SELECT pool_id FROM pools WHERE pool_id = ?")
      .get(newPool.id),
  ).toBeNull();

  const created = await f.send(
    "/v1/pools",
    write({ ...newPool, scalingPolicy: { ...policy, fixedCount: 1 } }),
  );
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({
    poolId: "pool-c",
    scalingPolicy: "saved",
  });
  const settings = await f.send("/v1/pools/pool-c/settings", {
    headers: { Cookie: write(null).headers.Cookie },
  });
  expect((await settings.json()).settings).toMatchObject({
    policyRevision: 1,
    scaling: { mode: "fixed", fixedCount: 1 },
  });
  await f.send(
    "/v1/policies/fleet",
    write({ applicationQuota: 10, fleetCeiling: 4, revision: 0 }, "PUT"),
  );
  await f.loop.pass();
  expect(
    f.observe
      .query("SELECT kind, initiator_type AS initiator FROM operations")
      .all(),
  ).toEqual([{ kind: "scale", initiator: "system" }]);
  await f.loop.stop();
  await f.pump.stop();
});

test("the fleet says when the operating maximum holds a pool below its scaling policy", async () => {
  const f = await fixture({ grants: "1234:admin:*", writes: true });
  await f.loop.stop();
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const headers = { Cookie: write(null).headers.Cookie };
  const policy = {
    mode: "fixed",
    fixedCount: 3,
    shutdownQuietMinutes: 10,
    runnerRefreshMinutes: null,
  };
  try {
    expect(
      (await f.send("/v1/pools", write({ ...newPool, scalingPolicy: policy })))
        .status,
    ).toBe(201);
    expect(
      (
        await f.send(
          "/v1/policies/fleet",
          write({ applicationQuota: 10, fleetCeiling: 4, revision: 0 }, "PUT"),
        )
      ).status,
    ).toBe(200);
    await f.loop.pass();
    expect(
      (await (await f.send("/v1/fleet", { headers })).json()).pools[0],
    ).not.toHaveProperty("capped");

    expect(
      (
        await f.send(
          "/v1/pools/pool-c/operating-limit",
          write({ revision: 1, operatingMaximum: 2 }, "PUT"),
        )
      ).status,
    ).toBe(200);
    await f.loop.pass();
    expect(
      (await (await f.send("/v1/fleet", { headers })).json()).pools[0],
    ).toMatchObject({
      desired: 2,
      limitingPolicy: "operatingMaximum",
      capped: { requested: 3, maximum: 2 },
    });
  } finally {
    await f.pump.stop();
  }
});

test("turning a pool on reports its saved scaling policy, not the controller's last observation", async () => {
  const f = await fixture({ grants: "1234:admin:*", writes: true });
  await f.loop.stop();
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const headers = { Cookie: write(null).headers.Cookie };
  const power = (off: boolean, revision: number) =>
    f.send("/v1/pools/pool-c/power", write({ off, revision }, "PUT"));
  try {
    expect((await f.send("/v1/pools", write(newPool))).status).toBe(201);
    await f.loop.pass();
    expect((await power(true, 0)).status).toBe(202);
    expect(
      (
        await f.send(
          "/v1/pools/pool-c/scaling-policy",
          write(
            {
              revision: 1,
              policy: {
                mode: "fixed",
                fixedCount: 1,
                shutdownQuietMinutes: 10,
                runnerRefreshMinutes: null,
              },
            },
            "PUT",
          ),
        )
      ).status,
    ).toBe(200);
    const [pool] = (await (await f.send("/v1/fleet", { headers })).json())
      .pools;
    expect(pool.control.policyNotice.issues).toContain(
      "missing-scaling-policy",
    );
    const on = await power(false, pool.revision);
    expect(on.status).toBe(202);
    expect(await on.json()).toEqual({ off: false, scalingPolicy: "saved" });
  } finally {
    await f.pump.stop();
  }
});

test("fleet desired follows saved policy while an admitted runner is still starting", async () => {
  const f = await fixture({ grants: "1234:admin:*", writes: true });
  // Drive the actual passes directly so each request sees a known point in the loop.
  await f.loop.stop();
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const get = async (path: string) => {
    const response = await f.send(path, {
      headers: { Cookie: write(null).headers.Cookie },
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const saveFixed = async (fixedCount: number, revision: number) => {
    const response = await f.send(
      "/v1/pools/pool-c/scaling-policy",
      write(
        {
          revision,
          policy: {
            mode: "fixed",
            fixedCount,
            shutdownQuietMinutes: 10,
            runnerRefreshMinutes: null,
          },
        },
        "PUT",
      ),
    );
    expect(response.status).toBe(200);
  };
  try {
    expect((await f.send("/v1/pools", write(newPool))).status).toBe(201);
    expect(
      (
        await f.send(
          "/v1/policies/fleet",
          write({ applicationQuota: 10, fleetCeiling: 2, revision: 0 }, "PUT"),
        )
      ).status,
    ).toBe(200);
    await saveFixed(1, 1);
    await f.loop.pass();
    const submitted = await get("/v1/pools/pool-c");
    await f.pump.pass();
    expect(f.created).toHaveLength(1);

    await saveFixed(3, 2);
    const savedBeforePass = await get("/v1/pools/pool-c");
    await f.loop.pass();
    const fleet = await get("/v1/fleet");
    expect(fleet.pools).toMatchObject([
      { id: "pool-c", desired: 2, inFlight: 1 },
    ]);
    expect(fleet.totals).toMatchObject({
      desiredRunners: 2,
      inFlightRunners: 1,
    });
    expect(submitted.pool).toMatchObject({ desired: 1, inFlight: 0 });
    expect(savedBeforePass.pool).toMatchObject({ desired: null, inFlight: 1 });
    expect((await get("/v1/pools/pool-c")).pool).toMatchObject({
      desired: 2,
      inFlight: 1,
    });

    const { settings } = await get("/v1/pools/pool-c/settings");
    expect(
      (
        await f.send(
          "/v1/pools/pool-c/override",
          write(
            {
              override: { kind: "stop" },
              settingsVersion: settings.settingsVersion,
            },
            "PUT",
          ),
        )
      ).status,
    ).toBe(200);
    await f.loop.pass();
    expect((await get("/v1/fleet")).totals).toMatchObject({
      desiredRunners: 0,
      inFlightRunners: 1,
    });

    f.advance(3 * 60_000 + 1);
    expect((await get("/v1/pools/pool-c")).pool).toMatchObject({
      desired: null,
      inFlight: 1,
    });
    expect((await get("/v1/fleet")).totals).toMatchObject({
      desiredRunners: null,
      inFlightRunners: 1,
    });
  } finally {
    await f.pump.stop();
  }
});

test("fleet desired counts shared capacity only once", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.loop.stop();
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  for (const [id, namePattern] of [
    ["pool-c", "ci-linux-%02d"],
    ["pool-d", "ci-other-%02d"],
  ] as const) {
    expect(
      (await f.send("/v1/pools", write({ ...newPool, id, namePattern })))
        .status,
    ).toBe(201);
  }
  expect(
    (
      await f.send(
        "/v1/policies/fleet",
        write({ applicationQuota: 10, fleetCeiling: 2, revision: 0 }, "PUT"),
      )
    ).status,
  ).toBe(200);
  for (const id of ["pool-c", "pool-d"]) {
    expect(
      (
        await f.send(
          `/v1/pools/${id}/scaling-policy`,
          write(
            {
              revision: 1,
              policy: {
                mode: "fixed",
                fixedCount: 2,
                shutdownQuietMinutes: 10,
                runnerRefreshMinutes: null,
              },
            },
            "PUT",
          ),
        )
      ).status,
    ).toBe(200);
  }
  await f.loop.pass();
  const response = await f.send("/v1/fleet", {
    headers: { Cookie: write(null).headers.Cookie },
  });
  expect(response.status).toBe(200);
  const fleet = await response.json();
  expect(fleet.pools).toMatchObject([
    { id: "pool-c", desired: 2, inFlight: 0 },
    { id: "pool-d", desired: 2, inFlight: 0 },
  ]);
  expect(fleet.totals).toMatchObject({ desiredRunners: 2, inFlightRunners: 0 });
});

test.each(["fleet", "pool"] as const)(
  "a budget edit and hold release invalidate the old scaling target (%s)",
  async (scopeKind) => {
    const f = await fixture({ grants: "1234:admin:*" });
    await f.loop.stop();
    await f.lease.step();
    const write = await sessionWithCsrf(f.send);
    expect((await f.send("/v1/pools", write(newPool))).status).toBe(201);
    expect(
      (
        await f.send(
          "/v1/policies/fleet",
          write({ applicationQuota: 10, fleetCeiling: 4, revision: 0 }, "PUT"),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await f.send(
          "/v1/pools/pool-c/scaling-policy",
          write(
            {
              revision: 1,
              policy: {
                mode: "fixed",
                fixedCount: 2,
                shutdownQuietMinutes: 10,
                runnerRefreshMinutes: null,
              },
            },
            "PUT",
          ),
        )
      ).status,
    ).toBe(200);
    const target = async () => {
      const response = await f.send("/v1/pools/pool-c", {
        headers: { Cookie: write(null).headers.Cookie },
      });
      expect(response.status).toBe(200);
      return (await response.json()).pool.desired;
    };
    await f.loop.pass();
    expect(await target()).toBe(2);

    const [scopeId, path] =
      scopeKind === "fleet"
        ? ["*", "/v1/budgets/fleet"]
        : ["pool-c", "/v1/budgets/pools/pool-c"];
    const saved = await f.send(
      path,
      write(
        {
          revision: 0,
          mode: "shutdown",
          limitMicrodollars: 1_000_000,
          reserveMicrodollars: 0,
          warningMicrodollars: null,
          runnerAllowanceMicrodollars: 0,
        },
        "PUT",
      ),
    );
    expect(saved.status).toBe(200);
    const targetAfterEdit = await target();
    const now = 1_800_000_000_000;
    const periodStartMs = Date.UTC(2027, 0, 1);
    const hold = JSON.stringify({
      mode: "shutdown",
      latchedAtMs: now,
      periodStartMs,
      policyRevision: 1,
      reason: "exhausted",
      spendMicrodollars: 2_000_000,
      coveredThroughMs: now - 60_000,
    });
    f.observe.run(
      `UPDATE budget_state SET hold_json = ?, hold_generation = 1, version = version + 1
    WHERE scope_kind = ? AND scope_id = ?`,
      [hold, scopeKind, scopeId],
    );
    await f.loop.pass();
    expect(await target()).toBe(0);

    const readingAgents = Promise.withResolvers<void>();
    const agentsReady = Promise.withResolvers<void>();
    const listAgents = f.providers.agents;
    f.providers.agents = async (queue) => {
      readingAgents.resolve();
      await agentsReady.promise;
      return listAgents(queue);
    };
    const stalePass = f.loop.pass();
    await readingAgents.promise;
    f.providers.agents = listAgents;
    const usage = JSON.stringify({
      periodStartMs,
      coveredThroughMs: now - 30_000,
      spendMicrodollars: 1,
      complete: true,
      source: "validated-estimate",
    });
    try {
      f.observe.run(
        "UPDATE budget_state SET usage_json = ? WHERE scope_kind = ? AND scope_id = ?",
        [usage, scopeKind, scopeId],
      );
      const released = await f.send(
        `${path}/release-hold`,
        write({ confirmed: true, policyRevision: 1, holdGeneration: 1 }),
      );
      expect(released.status).toBe(200);
      expect(await target()).toBeNull();
    } finally {
      agentsReady.resolve();
      await stalePass;
    }
    expect(await target()).toBeNull();
    expect(targetAfterEdit).toBeNull();
    await f.loop.pass();
    expect(await target()).toEqual(expect.any(Number));
  },
);

const fixedPolicy = {
  policy: {
    mode: "fixed",
    fixedCount: 1,
    shutdownQuietMinutes: 10,
    runnerRefreshMinutes: null,
  },
  revision: 1,
};

async function poolSettingsSession(
  send: Awaited<ReturnType<typeof fixture>>["send"],
) {
  const write = await sessionWithCsrf(send);
  const settings = async () => {
    const response = await send("/v1/pools/pool-c/settings", {
      headers: { Cookie: write(null).headers.Cookie },
    });
    return (await response.json()).settings;
  };
  const put = (setting: string, body: unknown) =>
    send(`/v1/pools/pool-c/${setting}`, write(body, "PUT"));
  const editAvailability = async (
    setting: "schedule" | "override",
    value: unknown,
  ) =>
    put(setting, {
      [setting]: value,
      settingsVersion: (await settings()).settingsVersion,
    });
  return { write, settings, put, editAvailability };
}

async function poolSettingsFixture(
  options: Parameters<typeof fixture>[0] = {},
) {
  const f = await fixture({ grants: "1234:admin:*", ...options });
  await f.lease.step();
  const session = await poolSettingsSession(f.send);
  await f.send("/v1/pools", session.write(newPool));
  return { f, ...session };
}

test("pool settings editors check role, revision and limits, and a lower ceiling clamps saved targets", async () => {
  const {
    f: admin,
    settings,
    put,
    editAvailability,
  } = await poolSettingsFixture();
  const first = await settings();
  expect(first).toMatchObject({
    policyRevision: 1,
    adminCeiling: 3,
    operatingMaximum: 3,
    schedule: null,
    history: [],
  });

  // Weekdays 08:00-18:00 in Berlin, opening with two runners.
  const schedule = {
    timeZone: "Europe/Berlin",
    weekdays: [1, 2, 3, 4, 5],
    startMinute: 480,
    endMinute: 1080,
    openingTarget: 2,
  };
  const stale = first.settingsVersion;
  // Schedules and manual starts act through the scaling policy, so they wait for one.
  expect(
    await (await put("schedule", { schedule, settingsVersion: stale })).json(),
  ).toEqual({ error: "scaling-policy-required" });
  expect(
    (
      await put("override", {
        override: { kind: "stop" },
        settingsVersion: stale,
      })
    ).status,
  ).toBe(422);
  const poolRevision = () =>
    (
      admin.observe
        .query("SELECT revision FROM pools WHERE pool_id = 'pool-c'")
        .get() as { revision: number }
    ).revision;
  const before = poolRevision();
  expect(
    (await (await put("scaling-policy", fixedPolicy)).json()).settings,
  ).toMatchObject({ policyRevision: 2 });
  // A capacity change also advances the pool revision, so an operation computed from the old policy is refused.
  expect(poolRevision()).toBe(before + 1);
  const saved = await put("schedule", { schedule, settingsVersion: stale });
  expect(saved.status).toBe(200);
  expect((await saved.json()).settings).toMatchObject({
    schedule,
    nextTransition: { kind: expect.any(String) },
    history: [{ kind: "schedule", actor: "github:1234" }],
  });
  // An editor that read the settings before that change gets a conflict, not a silent overwrite.
  expect(
    (await put("schedule", { schedule, settingsVersion: stale })).status,
  ).toBe(409);
  expect(
    await (
      await editAvailability("schedule", { ...schedule, endMinute: 480 })
    ).json(),
  ).toMatchObject({ error: "invalid-field", field: "endMinute" });
  expect(
    (await editAvailability("schedule", { ...schedule, openingTarget: 4 }))
      .status,
  ).toBe(422);

  const opened = await (
    await editAvailability("override", { kind: "open", count: 1 })
  ).json();
  expect(opened.settings.override).toEqual({
    kind: "open",
    count: 1,
    until: opened.settings.nextTransition.at,
  });
  expect(
    (await editAvailability("override", { kind: "open", count: 9 })).status,
  ).toBe(400);

  // Operations advance the pool revision; they don't make a settings edit conflict.
  admin.observe.run(
    "UPDATE pools SET revision = revision + 5 WHERE pool_id = 'pool-c'",
  );
  expect((await editAvailability("override", null)).status).toBe(200);

  expect(
    (await put("operating-limit", { operatingMaximum: 4, revision: 2 })).status,
  ).toBe(400);
  expect(
    (
      await (
        await put("operating-limit", { operatingMaximum: 2, revision: 2 })
      ).json()
    ).settings,
  ).toMatchObject({ policyRevision: 3, operatingMaximum: 2 });
  // A stale capacity revision is a conflict.
  expect(
    (await put("operating-limit", { operatingMaximum: 1, revision: 2 })).status,
  ).toBe(409);
  const busy = {
    mode: "activity",
    idleMin: 1,
    busyTarget: 3,
    poolIdleMinutes: 60,
    shutdownQuietMinutes: 10,
    runnerRefreshMinutes: null,
  };
  expect(
    await (await put("scaling-policy", { policy: busy, revision: 3 })).json(),
  ).toMatchObject({ field: "busyTarget" });
  expect(
    (
      await (
        await put("scaling-policy", {
          policy: { ...busy, busyTarget: 2 },
          revision: 3,
        })
      ).json()
    ).settings,
  ).toMatchObject({
    policyRevision: 4,
    scaling: { busyTarget: 2 },
    changedBy: "github:1234",
  });

  // An Admin may lower the ceiling below saved values; they are kept and shown clamped.
  const lowered = (
    await (await put("ceiling", { adminCeiling: 1, revision: 4 })).json()
  ).settings;
  expect(lowered).toMatchObject({
    policyRevision: 5,
    adminCeiling: 1,
    operatingMaximum: 1,
    scaling: { busyTarget: 2 },
    effectiveScaling: { busyTarget: 1 },
  });
  expect(
    admin.observe
      .query(
        "SELECT count(*) AS n FROM capacity_policy WHERE scope_id = 'pool-c'",
      )
      .get(),
  ).toEqual({ n: 5 });

  // Turning the schedule off keeps the pool open or stopped as it is now.
  const off = (await (await editAvailability("schedule", null)).json())
    .settings;
  expect(off.schedule).toBeNull();
  expect(off.override).toMatchObject({ until: null });
  expect(off.override.kind).toBe(off.availability.open ? "open" : "stop");
  await admin.pump.stop();

  const manager = await fixture({
    grants: "1234:manager:pool-a",
    writes: false,
  });
  await manager.lease.step();
  seed(manager.observe);
  const write = await sessionWithCsrf(manager.send);
  expect(
    (
      await manager.send(
        "/v1/pools/pool-a/ceiling",
        write({ adminCeiling: 5, revision: 0 }, "PUT"),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await manager.send(
        "/v1/pools/pool-b/schedule",
        write({ schedule: null, settingsVersion: "x" }, "PUT"),
      )
    ).status,
  ).toBe(404);
  await manager.pump.stop();
});

test("the manager surfaces an invalid scaling policy in the fleet, alerts and Activity while allowing it to be replaced", async () => {
  const events: Array<{
    event: string;
    detail?: Record<string, string | number> | undefined;
  }> = [];
  const f = await fixture({
    grants: "1234:admin:*",
    log: (event, detail) => events.push({ event, detail }),
  });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const headers = { Cookie: write(null).headers.Cookie };
  const read = async (path: string) => {
    const response = await f.send(path, { headers });
    expect(response.status).toBe(200);
    return response.json();
  };
  expect((await f.send("/v1/pools", write(newPool))).status).toBe(201);
  await f.loop.pass();
  expect((await read("/v1/fleet")).pools).toMatchObject([
    {
      control: {
        policyNotice: {
          issues: ["missing-scaling-policy", "missing-fleet-ceiling"],
        },
      },
    },
  ]);

  const invalid = '{"mode":"unrecognized"}';
  expect(
    f.observe
      .query(
        "UPDATE capacity_policy SET scaling_json = ? WHERE scope_kind = 'pool' AND scope_id = 'pool-c'",
      )
      .run(invalid).changes,
  ).toBe(1);
  f.advance(1_000);
  await f.loop.pass();
  expect((await read("/v1/fleet")).pools).toMatchObject([
    {
      control: {
        policyNotice: {
          issues: ["invalid-scaling-policy", "missing-fleet-ceiling"],
        },
      },
    },
  ]);
  expect((await read("/v1/activity")).activity).toContainEqual(
    expect.objectContaining({
      poolId: "pool-c",
      kind: "control-loop",
      action: "scaling-paused",
      detail: ["invalid-scaling-policy", "missing-fleet-ceiling"],
    }),
  );
  expect((await read("/v1/alerts")).alerts).toContainEqual(
    expect.objectContaining({ poolId: "pool-c", kind: "scaling-paused" }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      event: "loop-pool",
      detail: expect.objectContaining({
        pool: "pool-c",
        outcome: "invalid-scaling-policy",
        level: "error",
      }),
    }),
  );

  const editable = (await read("/v1/pools/pool-c/settings")).settings;
  expect(editable).toMatchObject({ scalingInvalid: true, scaling: null });
  const saved = await f.send(
    "/v1/pools/pool-c/scaling-policy",
    write(
      {
        policy: {
          mode: "fixed",
          fixedCount: 1,
          shutdownQuietMinutes: 0,
          runnerRefreshMinutes: null,
        },
        revision: editable.policyRevision,
      },
      "PUT",
    ),
  );
  expect(saved.status).toBe(200);
  expect((await saved.json()).settings).toMatchObject({
    policyRevision: editable.policyRevision + 1,
    scaling: { fixedCount: 1 },
  });
  await f.loop.pass();
  expect((await read("/v1/fleet")).pools).toMatchObject([
    {
      control: {
        policyNotice: { issues: ["missing-fleet-ceiling"] },
      },
    },
  ]);
  await f.loop.stop();
});

test("a failed Bunny startup inventory check is logged and visible to installation-wide viewers before any operation", async () => {
  for (const grants of ["1234:admin:*", "1234:read-only:pool-a"]) {
    const events: Array<{
      event: string;
      detail?: Record<string, string | number> | undefined;
    }> = [];
    const f = await fixture({
      grants,
      log: (event, detail) => events.push({ event, detail }),
    });
    f.parts.bunny.listApps = async () => {
      throw new ProviderError(
        "forbidden",
        403,
        undefined,
        "scopedApiKey.forbidden",
      );
    };
    await f.checkInventoryAtStartup();
    expect(events).toContainEqual({
      event: "inventory-startup-failed",
      detail: {
        level: "error",
        kind: "forbidden",
        status: 403,
        providerCode: "scopedApiKey.forbidden",
        message: expect.stringContaining("wildcard app resource"),
      },
    });
    await f.lease.step();
    const cookie = await signIn(f.send);
    const response = await f.send("/v1/alerts", {
      headers: { Cookie: cookie },
    });
    expect(response.status).toBe(200);
    const { alerts } = await response.json();
    const startup = alerts.find(
      ({ kind }: { kind: string }) => kind === "inventory-startup-failed",
    );
    if (grants.endsWith("*")) {
      expect(startup).toMatchObject({
        message: expect.stringContaining(
          "MagicKites couldn't list your Bunny apps: Bunny rejected the API key. Check that its Bunny key has Read access for all apps.",
        ),
        technicalDetail: "forbidden · HTTP 403 · scopedApiKey.forbidden",
      });
    } else expect(startup).toBeUndefined();
    expect(f.observe.query("SELECT id FROM operations").all()).toEqual([]);
  }
});

test.each([false, true])(
  "a successful operation inventory read clears the startup warning (late failure: %s)",
  async (lateFailure) => {
    const events: Array<{
      event: string;
      detail?: Record<string, string | number> | undefined;
    }> = [];
    const f = await fixture({
      grants: "1234:admin:*",
      writes: true,
      log: (event, detail) => events.push({ event, detail }),
    });
    await f.lease.step();
    const write = await sessionWithCsrf(f.send);
    expect((await f.send("/v1/pools", write(newPool))).status).toBe(201);
    expect(
      (
        await f.send(
          "/v1/policies/fleet",
          write({ applicationQuota: 10, fleetCeiling: 4, revision: 0 }, "PUT"),
        )
      ).status,
    ).toBe(200);

    const inventory = f.parts.bunny.listApps;
    const started = Promise.withResolvers<void>();
    const failed =
      Promise.withResolvers<Awaited<ReturnType<typeof inventory>>>();
    f.parts.bunny.listApps = () => {
      started.resolve();
      return failed.promise;
    };
    const probe = f.checkInventoryAtStartup();
    await started.promise;
    const alertKinds = async (): Promise<string[]> => {
      const response = await f.send("/v1/alerts", {
        headers: { Cookie: write(null).headers.Cookie },
      });
      expect(response.status).toBe(200);
      return (await response.json()).alerts.map(
        ({ kind }: { kind: string }) => kind,
      );
    };
    const failProbe = () => failed.reject(new ProviderError("unavailable"));
    try {
      if (!lateFailure) {
        failProbe();
        await probe;
        expect(await alertKinds()).toContain("inventory-startup-failed");
      }
      f.parts.bunny.listApps = inventory;
      const accepted = await f.send(
        "/v1/pools/pool-c/operations",
        write({ action: "scale", runners: 1, revision: 1 }, "POST", {
          "Idempotency-Key": "recovered-inventory",
        }),
      );
      expect(accepted.status).toBe(202);
      await f.pump.pass();
      expect(f.created).toHaveLength(1);
      if (lateFailure) {
        failProbe();
        await probe;
      }
      expect(await alertKinds()).not.toContain("inventory-startup-failed");
      expect(events).toContainEqual(
        expect.objectContaining({ event: "inventory-startup-failed" }),
      );
    } finally {
      failProbe();
      await probe;
      await f.pump.stop();
    }
  },
);

const dailySchedule = {
  timeZone: "UTC",
  weekdays: [1, 2, 3, 4, 5, 6, 7],
  startMinute: 0,
  endMinute: 1439,
  openingTarget: 1,
};

test("an expired manual stop isn't revived when the schedule is saved", async () => {
  const { f, put, editAvailability } = await poolSettingsFixture();
  await put("scaling-policy", fixedPolicy);
  await editAvailability("schedule", dailySchedule);
  const stopped = (
    await (await editAvailability("override", { kind: "stop" })).json()
  ).settings;
  // Past the override's end, the schedule decides again.
  f.advance(stopped.override.until - 1_800_000_000_000 + 60_000);
  // Sessions last an hour, so sign in again after the jump.
  const renewed = await poolSettingsSession(f.send);
  expect(await renewed.settings()).toMatchObject({
    override: null,
    availability: { open: true, source: "schedule" },
  });
  const resaved = await renewed.editAvailability("schedule", {
    ...dailySchedule,
    openingTarget: 2,
  });
  expect((await resaved.json()).settings).toMatchObject({
    override: null,
    availability: { open: true, source: "schedule" },
  });
  await f.pump.stop();
});

test("saving a schedule preserves a fleet stop until an operator clears it", async () => {
  const { f, write, put, editAvailability } = await poolSettingsFixture({
    writes: true,
    verified: [...pilotGates],
  });
  await put("scaling-policy", fixedPolicy);
  const pool = (await f.store.listPools("*"))[0]!;
  expect(
    (
      await f.send(
        "/v1/fleet/operations",
        write({
          action: "stop",
          pools: [
            {
              id: pool.poolId,
              revision: pool.revision,
              runnerDigest: await runnerSetDigest([]),
            },
          ],
        }),
      )
    ).status,
  ).toBe(202);
  const saved = await editAvailability("schedule", dailySchedule);
  expect(saved.status).toBe(200);
  expect((await saved.json()).settings).toMatchObject({
    override: { kind: "stop", until: null },
    availability: { open: false },
  });
  await f.loop.stop();
  await f.loop.pass();
  expect(
    f.observe
      .query("SELECT kind FROM operations WHERE affects_capacity = 1")
      .all(),
  ).toEqual([]);
  expect((await editAvailability("override", null)).status).toBe(200);
  expect(
    f.observe
      .query(
        "SELECT stop_reason, stop_intent_at FROM pools WHERE pool_id = 'pool-c'",
      )
      .get(),
  ).toEqual({ stop_reason: null, stop_intent_at: null });
  await f.pump.stop();
});

test("an ordinary stop expires at the first opening when an operator enables scheduling", async () => {
  const { f, settings, put, editAvailability } = await poolSettingsFixture();
  await put("scaling-policy", fixedPolicy);
  const stopped = await editAvailability("override", { kind: "stop" });
  expect(stopped.status).toBe(200);
  expect((await stopped.json()).settings.override).toEqual({
    kind: "stop",
    count: null,
    until: null,
  });
  // The fixture clock is 08:00 UTC.
  const saved = await editAvailability("schedule", {
    ...dailySchedule,
    startMinute: 481,
    endMinute: 540,
  });
  expect(saved.status).toBe(200);
  expect((await saved.json()).settings).toMatchObject({
    override: { kind: "stop", until: 1_800_000_060_000 },
    availability: { open: false },
  });
  f.advance(60_001);
  expect(await settings()).toMatchObject({
    override: null,
    availability: { open: true, source: "schedule" },
  });
  await f.pump.stop();
});

test("metric history is scoped to the caller's pools before anything is aggregated", async () => {
  const f = await fixture({ grants: "1234:read-only:pool-a" });
  await f.lease.step();
  seed(f.observe);
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
    VALUES ('runner-b', 'pool-b', 1, 'ci-02', 'app-b', 'sha256:fixture', 'ready', 'request-b', 1)`);
  const now = 1_800_000_000_000;
  const start = Math.floor(now / 60_000) * 60_000 - 30 * 60_000;
  for (const [pod, runner, pool, cores] of [
    ["pod-a", "runner-a", "pool-a", 1],
    ["pod-b", "runner-b", "pool-b", 5],
  ] as const) {
    f.observe
      .run(`INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at)
      VALUES ('${pod}', '${runner}', 'app', 'DE', ${start}, ${start + 29 * 60_000})`);
    for (let n = 0; n < 30; n++) {
      f.observe
        .run(`INSERT INTO pod_minutes (pod_id, pool_id, metric, minute_start, value, partial, source, fetched_at)
        VALUES ('${pod}', '${pool}', 'cpuCores', ${start + n * 60_000}, ${cores}, 0, 'bunny-minute', ${start + (n + 1) * 60_000})`);
    }
  }
  const session = await signIn(f.send);
  const get = (query: string) =>
    f.send(`/v1/metrics?${query}`, { headers: { Cookie: session } });
  const pool = await get("metric=cpuCores&scope=pool&id=pool-a&preset=1h");
  expect(pool.status).toBe(200);
  const body = await pool.json();
  expect(body).toMatchObject({
    metric: "cpuCores",
    unit: "cores",
    bucketMilliseconds: 60_000,
  });
  const measured = body.points.filter(
    ({ average }: { average: number | null }) => average !== null,
  );
  expect(measured.length).toBeGreaterThan(20);
  expect(
    measured.every(({ average }: { average: number }) => average === 1),
  ).toBe(true);
  // A gap before the pod existed stays missing, not zero.
  expect(body.points[0].average).toBeNull();
  // The fleet view for this caller contains only pool-a.
  const fleet = (
    await (await get("metric=cpuCores&scope=fleet&preset=1h")).json()
  ).points.filter(
    ({ average }: { average: number | null }) => average !== null,
  );
  expect(fleet.every(({ average }: { average: number }) => average === 1)).toBe(
    true,
  );
  expect(
    (await get("metric=cpuCores&scope=pool&id=pool-b&preset=1h")).status,
  ).toBe(404);
  expect(
    (await get("metric=cpuCores&scope=pod&id=pod-b&preset=1h")).status,
  ).toBe(404);
  expect((await get("metric=secrets&preset=1h")).status).toBe(400);
  expect((await f.send("/v1/metrics?metric=cpuCores&preset=1h")).status).toBe(
    401,
  );
});

test("the stream sends scoped fleet snapshots and operation progress as server-sent events", async () => {
  const f = await fixture({ streamIntervalMs: 100 });
  await f.lease.step();
  seed(f.observe);
  for (const poolId of ["pool-a", "pool-b"]) {
    const submission = f.store.submitOperation({
      poolId,
      requestKey: "stream-key",
      requestHash: "stream-hash",
      expectedRevision: 0,
      kind: "scale",
      affectsCapacity: true,
      targetJson: '{"runners":1}',
      initiatorType: "github",
      initiatorId: "1234",
      reason: "test",
      policyRevision: 0,
      deadline: 1_800_000_060_000,
    });
    expect(submission.status).toBe("accepted");
  }
  const session = await signIn(f.send);
  expect((await f.send("/v1/stream")).status).toBe(401);
  expect((await f.send("/v1/stream?dedupe=1&skipInitial=1")).status).toBe(401);
  const response = await f.send("/v1/stream", { headers: { Cookie: session } });
  expect(response.headers.get("Content-Type")).toBe(
    "text/event-stream; charset=utf-8",
  );
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  const reader = response.body!.getReader();
  const decode = new TextDecoder();
  const nextFrame = async () => {
    const raw = decode.decode((await reader.read()).value);
    const [, event, payload] =
      /^event: ([^\n]+)\ndata: ([^\n]+)\n\n$/.exec(raw) ?? [];
    return { event, data: payload ? JSON.parse(payload) : null };
  };
  try {
    const first = await nextFrame();
    expect(first.event).toBe("fleet");
    expect(first.data.access).toEqual({
      githubUserId: 1234,
      pools: ["pool-a"],
    });
    expect(first.data.pools.map(({ id }: { id: string }) => id)).toEqual([
      "pool-a",
    ]);
    const initial = new Map<string, any>();
    for (let i = 0; i < 2; i++) {
      const frame = await nextFrame();
      initial.set(frame.event!, frame.data);
    }
    expect(initial.get("activity")).toMatchObject({
      access: first.data.access,
      activity: [
        {
          poolId: "pool-a",
          kind: "operation",
          operation: { phase: "inspect" },
        },
      ],
    });
    expect(initial.get("alerts")).toMatchObject({
      access: first.data.access,
      alerts: expect.any(Array),
    });
    f.observe.run(
      "UPDATE operations SET phase = 'apply' WHERE pool_id = 'pool-a'",
    );
    f.advance(5_001);
    let updatedFleet = false;
    let updatedActivity: any = null;
    for (let i = 0; i < 4 && (!updatedFleet || !updatedActivity); i++) {
      const frame = await nextFrame();
      if (frame.event === "fleet") updatedFleet = true;
      if (frame.event === "activity") updatedActivity = frame.data;
    }
    expect(updatedFleet).toBe(true);
    expect(updatedActivity.activity).toMatchObject([
      { poolId: "pool-a", operation: { phase: "apply" } },
    ]);
  } finally {
    await reader.cancel();
  }
});

test("failed Activity reads send a scoped stream warning while fleet updates continue", async () => {
  const logs: unknown[] = [];
  const f = await fixture({
    streamIntervalMs: 25,
    log: (event, detail) => logs.push([event, detail]),
  });
  await f.lease.step();
  seed(f.observe);
  const session = await signIn(f.send);
  const runBatch = f.store.runBatch.bind(f.store);
  let failActivity = true;
  f.store.runBatch = async (statements) => {
    if (
      failActivity &&
      statements.some(({ sql }) => sql.includes("WITH candidates (id)"))
    )
      throw new Error("private diagnostic");
    return runBatch(statements);
  };
  const response = await f.send("/v1/stream", { headers: { Cookie: session } });
  const reader = response.body!.getReader();
  const next = async () =>
    new TextDecoder().decode((await reader.read()).value);
  try {
    expect(await next()).toStartWith("event: fleet\n");
    const firstSecondary = [await next(), await next()];
    expect(firstSecondary).toContain(
      "event: activity-unavailable\ndata: {}\n\n",
    );
    expect(
      firstSecondary.some((frame) => frame.startsWith("event: alerts\n")),
    ).toBe(true);
    expect(logs).toContainEqual([
      "activity-stream-unavailable",
      { status: 503 },
    ]);
    failActivity = false;
    let sawFleet = false;
    let sawActivity = false;
    for (let i = 0; i < 6 && (!sawFleet || !sawActivity); i++) {
      const frame = await next();
      if (frame.startsWith("event: fleet\n")) sawFleet = true;
      if (frame.startsWith("event: activity\n")) sawActivity = true;
    }
    expect(sawFleet).toBe(true);
    expect(sawActivity).toBe(true);
  } finally {
    await reader.cancel();
  }
});

test("stored history for a restricted caller sums only their pools, and calendar ranges have one point per bucket", async () => {
  const f = await fixture({ grants: "1234:read-only:pool-a" });
  await f.lease.step();
  seed(f.observe);
  const now = 1_800_000_000_000;
  const start = Math.floor(now / 300_000) * 300_000 - 6 * 3_600_000;
  for (let at = start; at < now - 600_000; at += 300_000) {
    for (const [kind, id, value] of [
      ["fleet", "*", 6],
      ["pool", "pool-a", 1],
      ["pool", "pool-b", 5],
    ] as const) {
      f.observe
        .run(`INSERT INTO metric_buckets (tier, scope_kind, scope_id, metric, bucket_start, average, peak, total,
          expected_minutes, complete_minutes, fetched_at)
        VALUES ('five-minute', '${kind}', '${id}', 'cpuCores', ${at}, ${value}, ${value}, NULL, 5, 5, ${at + 420_000})`);
    }
  }
  // Live minutes for the last hour, read at a time between buckets.
  f.observe
    .run(`INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at)
    VALUES ('pod-a', 'runner-a', 'app-a', 'DE', ${now - 3_600_000}, ${now + 360_000})`);
  for (let at = now - 3_600_000; at < now + 420_000; at += 60_000) {
    f.observe
      .run(`INSERT INTO pod_minutes (pod_id, pool_id, metric, minute_start, value, partial, source, fetched_at)
      VALUES ('pod-a', 'pool-a', 'cpuCores', ${at}, 1, 0, 'bunny-minute', ${at + 60_000})`);
  }
  f.advance(450_000);
  const session = await signIn(f.send);
  const get = async (query: string) =>
    (
      await (
        await f.send(`/v1/metrics?metric=cpuCores&${query}`, {
          headers: { Cookie: session },
        })
      ).json()
    ).points as Array<{ bucketStart: number; average: number | null }>;
  const measured = (await get("scope=fleet&preset=24h")).filter(
    ({ average }) => average !== null,
  );
  expect(measured.length).toBeGreaterThan(50);
  expect(measured.every(({ average }) => average === 1)).toBe(true);
  for (const preset of ["today", "this-week", "this-month"]) {
    const points = await get(`scope=fleet&preset=${preset}&timeZone=UTC`);
    const starts = points.map(({ bucketStart }) => bucketStart);
    expect(new Set(starts).size).toBe(starts.length);
  }
  // Today's newest bucket is shared by the minute span and the unmeasured rest; its measured minutes survive the merge.
  const today = await get("scope=fleet&preset=today&timeZone=UTC");
  expect(today.at(-1)).toMatchObject({
    bucketStart: now + 300_000,
    average: 1,
  });
});

test("a restricted caller's stored fleet history is unknown where its pools weren't all fully measured", async () => {
  const f = await fixture({
    grants: "1234:read-only:pool-a,1234:read-only:pool-b",
  });
  await f.lease.step();
  seed(f.observe);
  const now = 1_800_000_000_000;
  const start = Math.floor(now / 300_000) * 300_000 - 6 * 3_600_000;
  for (let at = start; at < now - 600_000; at += 300_000) {
    // Each pool measured four of five minutes; which ones isn't stored, so the joint coverage is unknown.
    for (const pool of ["pool-a", "pool-b"]) {
      f.observe
        .run(`INSERT INTO metric_buckets (tier, scope_kind, scope_id, metric, bucket_start, average, peak, total,
          expected_minutes, complete_minutes, fetched_at) VALUES ('five-minute', 'pool', '${pool}', 'cpuCores', ${at}, 1, 1, NULL, 5, 4, ${at + 420_000})`);
    }
  }
  const session = await signIn(f.send);
  const points = (
    await (
      await f.send("/v1/metrics?metric=cpuCores&scope=fleet&preset=24h", {
        headers: { Cookie: session },
      })
    ).json()
  ).points as Array<{ average: number | null; completeMinutes: number }>;
  expect(points.length).toBeGreaterThan(50);
  expect(
    points.every(
      ({ average, completeMinutes }) =>
        average === null && completeMinutes === 0,
    ),
  ).toBe(true);
});

test("a caller with one pool sees that pool's stored history as it is, and memory has no chart total", async () => {
  const f = await fixture({ grants: "1234:read-only:pool-a" });
  await f.lease.step();
  seed(f.observe);
  const now = 1_800_000_000_000;
  const start = Math.floor(now / 300_000) * 300_000 - 6 * 3_600_000;
  for (let at = start; at < now - 600_000; at += 300_000) {
    f.observe
      .run(`INSERT INTO metric_buckets (tier, scope_kind, scope_id, metric, bucket_start, average, peak, total,
        expected_minutes, complete_minutes, fetched_at) VALUES ('five-minute', 'pool', 'pool-a', 'cpuCores', ${at}, 1, 1, NULL, 5, 4, ${at + 420_000})`);
    f.observe
      .run(`INSERT INTO metric_buckets (tier, scope_kind, scope_id, metric, bucket_start, average, peak, total,
        expected_minutes, complete_minutes, fetched_at) VALUES ('five-minute', 'pod', 'pod-a', 'ramBytes', ${at}, 1, 1, 7, 5, 5, ${at + 420_000})`);
  }
  f.observe.run(
    `INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-a', 'runner-a', 'app-a', 'DE', ${start}, ${start})`,
  );
  const session = await signIn(f.send);
  const get = async (query: string) =>
    (
      await (
        await f.send(`/v1/metrics?${query}`, { headers: { Cookie: session } })
      ).json()
    ).points as Array<{
      average: number | null;
      completeMinutes: number;
      total: number | null;
    }>;
  const fleet = (await get("metric=cpuCores&scope=fleet&preset=24h")).filter(
    ({ average }) => average !== null,
  );
  expect(fleet.length).toBeGreaterThan(50);
  expect(
    fleet.every(
      ({ average, completeMinutes }) => average === 1 && completeMinutes === 4,
    ),
  ).toBe(true);
  const memory = await get("metric=ramBytes&scope=pod&id=pod-a&preset=24h");
  expect(memory.some(({ average }) => average !== null)).toBe(true);
  expect(memory.every(({ total }) => total === null)).toBe(true);
});

/** Two pods in two pools, one hour of hourly buckets each, and both roll-ups past them. */
function seedUsage(observe: Database) {
  seed(observe);
  observe.run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
    VALUES ('runner-b', 'pool-b', 1, 'ci-02', 'app-b', 'sha256:fixture', 'ready', 'request-b', 1)`);
  const monthStart = Date.UTC(2027, 0, 1);
  for (const [pod, runner, cores] of [
    ["pod-a", "runner-a", 1],
    ["pod-b", "runner-b", 5],
  ] as const) {
    observe.run(`INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at)
      VALUES ('${pod}', '${runner}', 'app', 'DE', ${monthStart}, ${monthStart + 3_540_000})`);
    for (const [metric, value] of [
      ["cpuCores", cores],
      ["ramBytes", 64 * 1024 * 1024],
      ["outboundBytes", 0],
    ] as const) {
      observe.run(`INSERT INTO metric_buckets (tier, scope_kind, scope_id, metric, bucket_start, average, peak, total,
          expected_minutes, complete_minutes, fetched_at)
        VALUES ('hourly', 'pod', '${pod}', '${metric}', ${monthStart}, ${value}, ${value}, NULL, 60, 60, ${monthStart + 3_700_000})`);
    }
  }
  for (const [name, position] of [
    ["rollup:five-minute", 1_800_000_000_000 - 300_000],
    ["rollup:hourly", 1_800_000_000_000 - 3_600_000],
  ] as const) {
    observe.run(
      `INSERT INTO metric_watermarks (name, position) VALUES ('${name}', ${position})`,
    );
  }
  for (const [app, pool, cost] of [
    ["app-a", "pool-a", 1.5],
    ["app-b", "pool-b", 9],
  ] as const) {
    observe.run(
      `INSERT INTO cost_snapshots (app_id, pool_id, observed_at, monthly_cost) VALUES ('${app}', '${pool}', ${monthStart + 1_000}, 0.5)`,
    );
    observe.run(
      `INSERT INTO cost_snapshots (app_id, pool_id, observed_at, monthly_cost) VALUES ('${app}', '${pool}', ${monthStart + 2_000}, ${cost})`,
    );
  }
}

test("regional transfer costs use measured pods even when runner placement and pool settings differ", async () => {
  const f = await fixture({ grants: "1234:read-only:pool-a" });
  await f.lease.step();
  seedUsage(f.observe);
  f.observe.run(
    "UPDATE runners SET planned_region = 'BR' WHERE runner_id = 'runner-a'",
  );
  f.observe.run("UPDATE pods SET region = 'SG' WHERE pod_id = 'pod-a'");
  f.observe.run(
    "UPDATE metric_buckets SET average = 1e9 / 60 WHERE metric = 'outboundBytes' AND scope_id = 'pod-a'",
  );
  const headers = { Cookie: await signIn(f.send) };
  const usage = await (await f.send("/v1/usage", { headers })).json();
  expect(usage.estimate.regions).toMatchObject([
    { region: "SG", egressGb: 1, cost: { egress: 30_000 } },
  ]);
});

test("usage is estimated only from the caller's pools, beside Bunny's newest monthlyCost per app", async () => {
  const f = await fixture({ grants: "1234:read-only:pool-a" });
  await f.lease.step();
  seedUsage(f.observe);
  f.observe
    .run(`INSERT INTO rate_cards (effective_from, cpu_core_hour, ram_block_hour, egress_gb, actor_id, changed_at)
    VALUES (0, 20000, 1000, 10000, '1', 0)`);
  const session = await signIn(f.send);
  const response = await f.send("/v1/usage", { headers: { Cookie: session } });
  isPrivate(response);
  const body = await response.json();
  expect(body.period).toEqual({
    start: Date.UTC(2027, 0, 1),
    end: Date.UTC(2027, 1, 1),
    current: true,
  });
  expect(body.estimate).toMatchObject({
    source: "unverified",
    measured: true,
    through: 1_800_000_000_000 - 300_000,
    totals: {
      coreHours: 1,
      ramBlockHours: 1,
      cost: { cpu: 20_000, ram: 1_000, egress: 0, total: 21_000 },
    },
  });
  expect(
    body.estimate.pools.map(({ poolId }: { poolId: string }) => poolId),
  ).toEqual(["pool-a"]);
  // The provider figure is each app's newest sample, never a sum over samples.
  expect(body.provider).toMatchObject({ monthlyCost: 1.5, apps: 1 });
  expect(
    (await f.send("/v1/usage?pool=pool-b", { headers: { Cookie: session } }))
      .status,
  ).toBe(404);
  for (const month of ["2027-02", "2025-12", "2027-13", "january"]) {
    expect(
      (
        await f.send(`/v1/usage?month=${month}`, {
          headers: { Cookie: session },
        })
      ).status,
    ).toBe(400);
  }
  expect(
    (await f.send("/v1/usage?month=2026-12", { headers: { Cookie: session } }))
      .status,
  ).toBe(200);
  expect((await f.send("/v1/usage")).status).toBe(401);
});

test("fresh install prices usage with built-in Bunny default rates, and Admins can add, replace, and retire custom rate cards with full audit history", async () => {
  const card = {
    cpuCoreHour: 20_000,
    ramBlockHour: 1_000,
    egressGb: 10_000,
    effectiveFrom: 0,
  };
  const readOnly = await fixture({ grants: "1234:manager:*" });
  await readOnly.lease.step();
  const managerWrite = await sessionWithCsrf(readOnly.send);
  expect(
    (await readOnly.send("/v1/rate-card", managerWrite(card, "PUT"))).status,
  ).toBe(403);
  expect(
    (
      await readOnly.send(
        "/v1/rate-card/retire",
        managerWrite({ effectiveFrom: 0 }, "POST"),
      )
    ).status,
  ).toBe(403);

  const f = await fixture({
    grants: "1234:admin:*",
    verified: ["usage-estimate"],
  });
  await f.lease.step();
  seedUsage(f.observe);
  const write = await sessionWithCsrf(f.send);
  const session = write({}).headers.Cookie;

  // Fresh install (zero custom cards): immediately priced using built-in Bunny default rates.
  // Both pools: 6 core-hours * 20_000 + 2 RAM block-hours * 313 = 120_626 microdollars.
  const initial = await (
    await f.send("/v1/usage", { headers: { Cookie: session } })
  ).json();
  expect(initial.defaultRateCard).toMatchObject({
    id: "bunny-default",
    name: "Bunny default",
    effectiveFrom: 0,
    cpuCoreHour: 20_000,
    ramBlockHour: 313,
    egressGb: 10_000,
    source: "https://bunny.net/docs/magic-containers/pricing",
  });
  expect(initial.rateCards).toEqual([]);
  expect(initial.rateCardHistory).toEqual([]);
  expect(initial.estimate).toMatchObject({
    source: "validated-estimate",
    pricingSource: "default",
    totals: {
      unpricedPodMinutes: 0,
      cost: { cpu: 120_000, ram: 626, egress: 0, total: 120_626 },
    },
  });

  // Validation and method checks.
  expect(
    (await f.send("/v1/rate-card", write({ ...card, cpuCoreHour: -1 }, "PUT")))
      .status,
  ).toBe(400);
  expect((await f.send("/v1/rate-card", write(card, "POST"))).status).toBe(405);
  expect(
    (await f.send("/v1/rate-card/retire", write({ effectiveFrom: 0 }, "PUT")))
      .status,
  ).toBe(405);
  expect(
    (await f.send("/v1/rate-card/retire", write({ effectiveFrom: 0 }, "POST")))
      .status,
  ).toBe(404);

  // Adding a custom card overrides built-in defaults.
  const added = await f.send("/v1/rate-card", write(card, "PUT"));
  expect(added.status).toBe(200);
  expect(await added.json()).toMatchObject({
    action: "added",
    rateCards: [
      expect.objectContaining({
        effectiveFrom: 0,
        cpuCoreHour: 20_000,
        ramBlockHour: 1_000,
      }),
    ],
    rateCardHistory: [],
  });
  const afterAdd = await (
    await f.send("/v1/usage", { headers: { Cookie: session } })
  ).json();
  expect(afterAdd.estimate).toMatchObject({
    source: "validated-estimate",
    pricingSource: "custom",
    totals: { cost: { cpu: 120_000, ram: 2_000, total: 122_000 } },
  });
  expect(afterAdd.provider.monthlyCost).toBe(10.5);

  // Plain PUT at an existing effectiveFrom returns 409 instead of silently replacing.
  const duplicate = await f.send(
    "/v1/rate-card",
    write({ ...card, cpuCoreHour: 30_000 }, "PUT"),
  );
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toEqual({ error: "rate-card-exists" });

  // Explicit replace at the same effectiveFrom succeeds, archives the previous card, and updates pricing.
  const replaced = await f.send(
    "/v1/rate-card",
    write({ ...card, cpuCoreHour: 30_000, replaceEffectiveFrom: 0 }, "PUT"),
  );
  expect(replaced.status).toBe(200);
  const replacedBody = await replaced.json();
  expect(replacedBody).toMatchObject({
    action: "replaced",
    rateCards: [
      expect.objectContaining({ effectiveFrom: 0, cpuCoreHour: 30_000 }),
    ],
    rateCardHistory: [
      expect.objectContaining({
        effectiveFrom: 0,
        cpuCoreHour: 20_000,
        status: "replaced",
      }),
    ],
  });
  const afterReplace = await (
    await f.send("/v1/usage", { headers: { Cookie: session } })
  ).json();
  expect(afterReplace.estimate).toMatchObject({
    pricingSource: "custom",
    totals: { cost: { cpu: 180_000, ram: 2_000, total: 182_000 } },
  });

  // Retiring the custom card archives it in history and reverts usage pricing back to Bunny default.
  const retired = await f.send(
    "/v1/rate-card/retire",
    write({ effectiveFrom: 0 }, "POST"),
  );
  expect(retired.status).toBe(200);
  const retiredBody = await retired.json();
  expect(retiredBody.rateCards).toEqual([]);
  expect(retiredBody.rateCardHistory).toMatchObject([
    { effectiveFrom: 0, cpuCoreHour: 30_000, status: "retired" },
    { effectiveFrom: 0, cpuCoreHour: 20_000, status: "replaced" },
  ]);
  const afterRetire = await (
    await f.send("/v1/usage", { headers: { Cookie: session } })
  ).json();
  expect(afterRetire.estimate).toMatchObject({
    pricingSource: "default",
    totals: { cost: { cpu: 120_000, ram: 626, total: 120_626 } },
  });

  // Activity feed includes the full rate-card audit trail.
  const activity = await (
    await f.send("/v1/activity", { headers: { Cookie: session } })
  ).json();
  const rateActions = activity.activity
    .filter((entry: { kind: string }) => entry.kind === "budget")
    .map((entry: { action: string }) => entry.action);
  expect(rateActions).toEqual([
    "rate-card-retired",
    "rate-card-replaced",
    "rate-card-added",
  ]);
});

test("startup records one audit event when the built-in Bunny default rate card changes and stays quiet otherwise", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.lease.step();
  const session = await signIn(f.send);
  // First boot initialized builtin_rate_card_state without recording a spurious update event.
  const before = await (
    await f.send("/v1/activity", { headers: { Cookie: session } })
  ).json();
  expect(
    before.activity.filter(
      (e: { action: string }) => e.action === "default-rate-card-updated",
    ),
  ).toEqual([]);

  // Simulate an older persisted built-in version and run a fresh manager boot against the same DB.
  f.observe.run(
    "UPDATE builtin_rate_card_state SET cpu_core_hour = 18000, updated_at = '2026-01-01' WHERE id = 'bunny-default'",
  );
  const { syncBuiltinRateCard } =
    await import("../../../packages/control/store/usage.ts");
  const { bunnyDefaultRateCard } =
    await import("../../../packages/control/budget/usage.ts");
  expect(
    (
      await syncBuiltinRateCard(
        f.store,
        bunnyDefaultRateCard,
        1_800_000_000_000,
      )
    ).status,
  ).toBe("updated");
  expect(
    (
      await syncBuiltinRateCard(
        f.store,
        bunnyDefaultRateCard,
        1_800_000_060_000,
      )
    ).status,
  ).toBe("unchanged");
  const events = f.observe
    .query(
      "SELECT kind, actor_type AS actorType, actor_id AS actorId FROM rate_card_events WHERE kind = 'default-rate-card-updated'",
    )
    .all();
  expect(events).toEqual([
    {
      kind: "default-rate-card-updated",
      actorType: "system",
      actorId: "manager",
    },
  ]);
});

test("usage counts the hour being measured from five-minute buckets even when the hourly roll-up is ahead", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.lease.step();
  seed(f.observe);
  const now = 1_800_000_000_000;
  const hourStart = Math.floor(now / 3_600_000) * 3_600_000 - 3_600_000;
  f.observe
    .run(`INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at)
    VALUES ('pod-a', 'runner-a', 'app-a', 'DE', ${hourStart}, ${hourStart + 34 * 60_000})`);
  // Seven five-minute buckets of one core; the five-minute roll-up is at 35 minutes, the hourly one past the hour.
  for (let n = 0; n < 7; n++) {
    for (const [metric, value] of [
      ["cpuCores", 1],
      ["ramBytes", 0],
      ["outboundBytes", 0],
    ] as const) {
      f.observe
        .run(`INSERT INTO metric_buckets (tier, scope_kind, scope_id, metric, bucket_start, average, peak, total,
          expected_minutes, complete_minutes, fetched_at)
        VALUES ('five-minute', 'pod', 'pod-a', '${metric}', ${hourStart + n * 300_000}, ${value}, ${value}, NULL, 5, 5, ${now})`);
    }
  }
  for (const [name, position] of [
    ["rollup:five-minute", hourStart + 35 * 60_000],
    ["rollup:hourly", now],
    ["collected:app-a", now - 20_000],
  ] as const) {
    f.observe.run(
      `INSERT INTO metric_watermarks (name, position) VALUES ('${name}', ${position})`,
    );
  }
  const write = await sessionWithCsrf(f.send);
  const body = await (
    await f.send("/v1/usage", { headers: { Cookie: write({}).headers.Cookie } })
  ).json();
  expect(body.estimate).toMatchObject({
    through: hourStart + 35 * 60_000,
    lastCollectedAt: now - 20_000,
    totals: {
      expectedPodMinutes: 35,
      completePodMinutes: 35,
      unpricedPodMinutes: 0,
    },
    complete: true,
    pricingSource: "default",
  });
  expect(body.estimate.totals.coreHours).toBeCloseTo(35 / 60);
  // Rate cards start on the hour.
  const card = { cpuCoreHour: 1, ramBlockHour: 1, egressGb: 1 };
  expect(
    (
      await f.send(
        "/v1/rate-card",
        write({ ...card, effectiveFrom: hourStart + 60_000 }, "PUT"),
      )
    ).status,
  ).toBe(400);
  const added = await (
    await f.send("/v1/rate-card", write(card, "PUT"))
  ).json();
  expect(added.rateCards[0].effectiveFrom).toBe(
    Math.floor(now / 3_600_000) * 3_600_000,
  );
});

test("a live runner's pod unseen since last month still counts as missing this month", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.lease.step();
  seed(f.observe);
  // The manager was down across the month boundary and app-a's reads have failed since.
  const lastMonth = Date.UTC(2026, 11, 31, 23, 0);
  f.observe
    .run(`INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at)
    VALUES ('pod-a', 'runner-a', 'app-a', 'DE', ${lastMonth - 3_600_000}, ${lastMonth})`);
  f.observe
    .run(`INSERT INTO metric_watermarks (name, position) VALUES ('rollup:five-minute', ${1_800_000_000_000 - 300_000}),
    ('collected:app-a', ${lastMonth + 60_000})`);
  const session = await signIn(f.send);
  const { estimate } = await (
    await f.send("/v1/usage", { headers: { Cookie: session } })
  ).json();
  expect(estimate.totals.expectedPodMinutes).toBeGreaterThan(14 * 24 * 60);
  expect(estimate.totals.completePodMinutes).toBe(0);
  expect(estimate.complete).toBe(false);
});

test("budgets: Admins edit them, only all-pool callers see the fleet's, and a hold is released only with fresh usage", async () => {
  const viewer = await fixture({ grants: "1234:read-only:pool-a" });
  await viewer.lease.step();
  seed(viewer.observe);
  const viewerWrite = await sessionWithCsrf(viewer.send);
  const listed = await (
    await viewer.send("/v1/budgets", {
      headers: { Cookie: viewerWrite({}).headers.Cookie },
    })
  ).json();
  expect(listed.budgets.map(({ scope }: { scope: object }) => scope)).toEqual([
    { kind: "pool", poolId: "pool-a" },
  ]);
  const body = {
    revision: 0,
    mode: "block",
    limitMicrodollars: 1_000_000,
    reserveMicrodollars: 0,
    warningMicrodollars: null,
  };
  expect(
    (await viewer.send("/v1/budgets/pools/pool-a", viewerWrite(body, "PUT")))
      .status,
  ).toBe(403);
  expect(
    (await viewer.send("/v1/budgets/pools/pool-b", viewerWrite(body, "PUT")))
      .status,
  ).toBe(404);

  const f = await fixture({ grants: "1234:admin:*" });
  await f.lease.step();
  seed(f.observe);
  const write = await sessionWithCsrf(f.send);
  const put = (path: string, value: unknown) =>
    f.send(path, write(value, "PUT"));
  expect(
    (
      await put("/v1/budgets/fleet", {
        ...body,
        runnerAllowanceMicrodollars: -1,
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await put("/v1/budgets/pools/pool-a", {
        ...body,
        runnerAllowanceMicrodollars: 5,
      })
    ).status,
  ).toBe(400);
  const saved = await (
    await put("/v1/budgets/fleet", {
      ...body,
      runnerAllowanceMicrodollars: 100_000,
    })
  ).json();
  expect(saved.budget).toMatchObject({
    scope: { kind: "fleet" },
    policy: {
      revision: 1,
      mode: "block",
      limitMicrodollars: 1_000_000,
      runnerAllowanceMicrodollars: 100_000,
    },
    usageStatus: "missing",
    history: [{ kind: "policy-changed", actor: "github:1234" }],
  });
  expect(
    (
      await put("/v1/budgets/fleet", {
        ...body,
        runnerAllowanceMicrodollars: 0,
      })
    ).status,
  ).toBe(409);

  // A latched hold, judged on usage the control loop measured a minute ago. Stop the loop the saves kicked,
  // so it doesn't re-measure the empty test store over this state.
  await f.loop.stop();
  const now = 1_800_000_000_000;
  const usage = (spend: number, at = now - 60_000) =>
    JSON.stringify({
      periodStartMs: Date.UTC(2027, 0, 1),
      coveredThroughMs: at,
      spendMicrodollars: spend,
      complete: true,
      source: "validated-estimate",
    });
  const hold = JSON.stringify({
    mode: "block",
    latchedAtMs: now - 3_600_000,
    periodStartMs: Date.UTC(2027, 0, 1),
    policyRevision: 1,
    reason: "exhausted",
    spendMicrodollars: 1_200_000,
    coveredThroughMs: now - 3_600_000,
  });
  f.observe.run(
    `INSERT INTO budget_state (scope_kind, scope_id, hold_json, hold_generation, usage_json, evaluated_at, version)
    VALUES ('fleet', '*', ?, 3, ?, ?, 7) ON CONFLICT (scope_kind, scope_id) DO UPDATE SET hold_json = excluded.hold_json,
      hold_generation = excluded.hold_generation, usage_json = excluded.usage_json, version = excluded.version`,
    [hold, usage(1_200_000), now],
  );
  const release = (value: unknown) =>
    f.send("/v1/budgets/fleet/release-hold", write(value, "POST"));
  const ack = { confirmed: true, policyRevision: 1, holdGeneration: 3 };
  expect((await release({ ...ack, confirmed: false })).status).toBe(400);
  expect(
    await (await release({ ...ack, holdGeneration: 2 })).json(),
  ).toMatchObject({ error: "conflict" });
  // Still over the limit: the hold stays.
  expect(await (await release(ack)).json()).toMatchObject({
    error: "still-exhausted",
  });
  // Raising the limit doesn't release it either; the release then needs the new revision.
  await put("/v1/budgets/fleet", {
    ...body,
    revision: 1,
    limitMicrodollars: 5_000_000,
    runnerAllowanceMicrodollars: 0,
  });
  expect(await (await release(ack)).json()).toMatchObject({
    error: "conflict",
  });
  // Stale usage can't release a hold.
  f.observe.run("UPDATE budget_state SET usage_json = ?", [
    usage(1_200_000, now - 30 * 60_000),
  ]);
  expect(
    await (await release({ ...ack, policyRevision: 2 })).json(),
  ).toMatchObject({ error: "usage-unavailable" });
  f.observe.run("UPDATE budget_state SET usage_json = ?", [usage(1_200_000)]);
  const released = await (await release({ ...ack, policyRevision: 2 })).json();
  expect(released.budget).toMatchObject({
    hold: null,
    holdGeneration: 3,
    history: [
      { kind: "hold-released", actor: "github:1234" },
      expect.anything(),
      expect.anything(),
    ],
  });
  expect((await release({ ...ack, policyRevision: 2 })).status).toBe(409);

  const manager = await fixture({ grants: "1234:manager:*" });
  await manager.lease.step();
  const managerWrite = await sessionWithCsrf(manager.send);
  expect(
    (
      await manager.send(
        "/v1/budgets/fleet",
        managerWrite({ ...body, runnerAllowanceMicrodollars: 0 }, "PUT"),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await manager.send(
        "/v1/budgets/fleet/release-hold",
        managerWrite(ack, "POST"),
      )
    ).status,
  ).toBe(403);
});

test("telemetry takes only a live runner's own token, for its own pod, and shows as reported by the runner", async () => {
  const f = await fixture({
    grants: "1234:read-only:*",
    extraHosts: ["old.example.org"],
  });
  await f.lease.step();
  seed(f.observe);
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
    VALUES ('runner-b', 'pool-b', 1, 'ci-02', 'app-b', 'sha256:fixture', 'ready', 'request-b', 1)`);
  const token = "a".repeat(43);
  const other = "b".repeat(43);
  const hash = (value: string) =>
    new Uint8Array(new Bun.CryptoHasher("sha256").update(value).digest());
  f.observe
    .query(
      "UPDATE runners SET telemetry_token_hash = ? WHERE runner_id = 'runner-a'",
    )
    .run(hash(token));
  f.observe
    .query(
      "UPDATE runners SET telemetry_token_hash = ? WHERE runner_id = 'runner-b'",
    )
    .run(hash(other));
  for (const [pod, runner, app] of [
    ["pod-1", "runner-a", "app-a"],
    ["pod-b", "runner-b", "app-b"],
  ]) {
    f.observe.run(
      `INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('${pod}', '${runner}', '${app}', 'DE', 1, 1)`,
    );
  }
  const job = "0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f";
  const report = (
    body: unknown,
    headers: Record<string, string> = {},
    bearer = token,
    host?: string,
  ) =>
    f.send("/v1/telemetry", {
      host,
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const sample = {
    pod: "pod-1",
    sample: {
      memoryBytes: 512,
      memoryPressure: 1.5,
      oomKills: 0,
      throttledSeconds: 2,
      buildsBytes: 4096,
      leftovers: ["node"],
      limitEnforcement: "supervisor",
    },
    job: { id: job, peakMemoryBytes: 900, cpuSeconds: 12 },
    finished: [
      {
        id: job,
        startedAt: 100,
        finishedAt: 160,
        peakMemoryBytes: 900,
        cpuSeconds: 12,
        diskGrowthBytes: -5,
        oomKills: 0,
      },
    ],
  };
  expect((await report(sample, {}, "")).status).toBe(401);
  expect((await report(sample, {}, "c".repeat(43))).status).toBe(401);
  expect((await report(sample, { Cookie: "session=1" })).status).toBe(400);
  // Another runner's pod, or a pod the manager hasn't seen, is refused.
  expect((await report({ ...sample, pod: "pod-b" })).status).toBe(403);
  expect(
    (await report({ ...sample, pod: "pod-unknown" }, {}, other)).status,
  ).toBe(403);
  expect((await report("x".repeat(5000))).status).toBe(413);
  expect(
    (
      await report(
        {
          ...sample,
          pod: "pod-b",
          sample: { leftovers: ["/usr/bin/env FOO=bar"] },
        },
        {},
        other,
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await report(
        { ...sample, pod: "pod-b", sample: { limitEnforcement: "bogus" } },
        {},
        other,
      )
    ).status,
  ).toBe(400);

  f.advance(20_000);
  expect((await report(sample, {}, token, "old.example.org")).status).toBe(204);
  // A runner resending a finished job doesn't record it twice.
  f.advance(20_000);
  expect((await report(sample)).status).toBe(204);
  expect(
    f.observe
      .query(
        "SELECT job_id, pod_id, peak_memory_bytes, disk_growth_bytes FROM job_resources",
      )
      .all(),
  ).toEqual([
    {
      job_id: job,
      pod_id: "pod-1",
      peak_memory_bytes: 900,
      disk_growth_bytes: -5,
    },
  ]);

  const session = await signIn(f.send);
  const fleet = await (
    await f.send("/v1/fleet", { headers: { Cookie: session } })
  ).json();
  const pod = fleet.pools
    .flatMap((pool: { runners: Array<{ pods: unknown[] }> }) =>
      pool.runners.flatMap(({ pods }) => pods),
    )
    .find(({ id }: { id: string }) => id === "pod-1");
  expect(pod.reported).toMatchObject({
    memoryBytes: 512,
    oomKills: 0,
    buildsBytes: 4096,
    leftovers: ["node"],
    limitEnforcement: "supervisor",
    job: { id: job, peakMemoryBytes: 900 },
  });

  // Another runner claiming the same job ID gets its own row and can't displace this one.
  expect(
    (
      await report(
        {
          ...sample,
          pod: "pod-b",
          job: null,
          finished: [{ ...sample.finished[0], peakMemoryBytes: 1 }],
        },
        {},
        other,
      )
    ).status,
  ).toBe(204);
  expect(
    f.observe
      .query(
        "SELECT runner_id, peak_memory_bytes FROM job_resources ORDER BY runner_id",
      )
      .all(),
  ).toEqual([
    { runner_id: "runner-a", peak_memory_bytes: 900 },
    { runner_id: "runner-b", peak_memory_bytes: 1 },
  ]);
  // A bad finished record is skipped, not refused, so the rest of the report still lands.
  f.advance(20_000);
  const second = "1f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f";
  expect(
    (
      await report({
        ...sample,
        finished: [
          { id: second, startedAt: 5, finishedAt: 1 },
          { id: second, startedAt: 1, finishedAt: 5 },
        ],
      })
    ).status,
  ).toBe(204);
  expect(
    f.observe
      .query("SELECT count(*) AS n FROM job_resources WHERE job_id = ?")
      .get(second),
  ).toEqual({ n: 1 });

  // A pod Bunny lists for the runner's app, before the history collector has stored it, is taken.
  f.providers.overview = async () => overview("pod-new");
  f.advance(60_000);
  expect(
    (await report({ ...sample, pod: "pod-new", job: null, finished: [] }))
      .status,
  ).toBe(204);
  // One that Bunny doesn't list for that app is still refused.
  f.advance(20_000);
  expect(
    (await report({ ...sample, pod: "pod-elsewhere", job: null, finished: [] }))
      .status,
  ).toBe(403);

  // A flood is rate-limited per runner.
  const statuses = [];
  for (let n = 0; n < 4; n++) statuses.push((await report(sample)).status);
  expect(statuses).toContain(429);
  // A deleted runner's token stops working.
  f.observe.run(
    "UPDATE runners SET state = 'deleted', deleted_at = 2 WHERE runner_id = 'runner-a'",
  );
  f.advance(60_000);
  expect((await report(sample)).status).toBe(401);
});

test("a runner can retry a failed pod ownership lookup without waiting for a cached absence", async () => {
  const logs: unknown[] = [];
  const f = await fixture({
    log: (event, detail) => logs.push([event, detail]),
  });
  await f.lease.step();
  seed(f.observe);
  const token = "a".repeat(43);
  f.observe
    .query(
      "UPDATE runners SET telemetry_token_hash = ? WHERE runner_id = 'runner-a'",
    )
    .run(new Uint8Array(new Bun.CryptoHasher("sha256").update(token).digest()));
  let fail = true;
  f.providers.overview = async () => {
    if (fail) throw new ProviderError("unavailable");
    return overview("new-pod");
  };
  const report = () =>
    f.send("/v1/telemetry", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ pod: "new-pod" }),
    });
  const unavailable = await report();
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ error: "live-pods-unavailable" });
  expect(logs).toContainEqual([
    "telemetry-live-pods-error",
    { app: "app-a", error: "unavailable" },
  ]);
  fail = false;
  expect((await report()).status).toBe(204);
  expect(f.calls.overview).toBe(2);
});

test("a flood of made-up telemetry tokens is limited before it loads the database", async () => {
  const f = await fixture({ grants: "1234:read-only:*" });
  await f.lease.step();
  seed(f.observe);
  const statuses = new Set<number>();
  for (let n = 0; n < 150; n++) {
    const response = await f.send("/v1/telemetry", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${String(n).padStart(43, "x")}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    statuses.add(response.status);
  }
  expect([...statuses].sort()).toEqual([401, 429]);
});

test("logs need the pool's view-logs grant, are bounded, and are passed through uncached", async () => {
  const readOnly = await fixture({ grants: "1234:read-only:pool-a" });
  await readOnly.lease.step();
  seed(readOnly.observe);
  const viewer = await signIn(readOnly.send);
  expect(
    (
      await readOnly.send("/v1/runners/runner-a/logs", {
        headers: { Cookie: viewer },
      })
    ).status,
  ).toBe(403);

  const f = await fixture({ grants: "1234:manager:pool-a" });
  await f.lease.step();
  seed(f.observe);
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
    VALUES ('runner-b', 'pool-b', 1, 'ci-02', 'app-b', 'sha256:fixture', 'ready', 'request-b', 1)`);
  const queries: unknown[] = [];
  const logs = f.providers.logs;
  f.providers.logs = async (appId, query) => (
    queries.push({ appId, ...query }),
    logs(appId, query)
  );
  const session = await signIn(f.send);
  const get = (query: string) =>
    f.send(`/v1/runners/runner-a/logs${query}`, {
      headers: { Cookie: session },
    });
  const response = await get("?pod=pod-1&search=error&limit=50");
  isPrivate(response);
  expect(await response.json()).toEqual({
    items: [expect.objectContaining({ message: "agent started" })],
    nextOffset: null,
  });
  expect(queries).toEqual([
    expect.objectContaining({
      appId: "app-a",
      pod: "pod-1",
      search: "error",
      limit: 50,
      offset: 0,
    }),
  ]);
  expect((await get("?limit=1001")).status).toBe(400);
  // Filters Bunny would refuse are refused here, never passed on.
  for (const bad of [
    "?pod=a,b",
    "?container=%20",
    "?offset=3000000000",
    "?limit=1e3",
    "?from=0x10",
    `?search=${"x".repeat(300)}`,
  ]) {
    expect((await get(bad)).status).toBe(400);
  }
  expect(queries).toHaveLength(1);
  expect((await get(`?from=0&to=${2 * 86_400_000}`)).status).toBe(400);
  expect(
    (
      await f.send("/v1/runners/runner-b/logs", {
        headers: { Cookie: session },
      })
    ).status,
  ).toBe(404);
  expect((await f.send("/v1/runners/runner-a/logs")).status).toBe(401);
});

test("activity and alerts show only the caller's pools, and the fleet budget only to callers with every pool", async () => {
  const f = await fixture({ grants: "1234:read-only:pool-a" });
  await f.lease.step();
  seed(f.observe);
  await f.loop.stop();
  const now = 1_800_000_000_000;
  for (const pool of ["pool-a", "pool-b"]) {
    f.observe
      .run(`INSERT INTO operations (id, pool_id, request_key, request_hash, expected_revision, kind, affects_capacity, target_json,
        initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline)
      VALUES ('op-${pool}', '${pool}', 'k-${pool}', 'h', 0, 'scale', 1, '{"runners":1}', 'github', '1234', 'manual', 0, 'apply', ${now}, ${now - 30 * 60_000})`);
  }
  f.observe
    .run(`INSERT INTO budget_events (scope_kind, scope_id, occurred_at, actor_type, actor_id, kind, detail_json)
    VALUES ('fleet', '*', ${now}, 'system', 'control-loop', 'hold-latched', '{}')`);
  f.observe
    .run(`INSERT INTO budget_state (scope_kind, scope_id, hold_json, hold_generation, usage_json, evaluated_at, version)
    VALUES ('fleet', '*', '{"mode":"block","latchedAtMs":1,"periodStartMs":1,"policyRevision":1,"reason":"exhausted","spendMicrodollars":1,"coveredThroughMs":1}', 1, NULL, ${now}, 1)`);
  const session = await signIn(f.send);
  for (const [kind, id] of [
    ["pool", "pool-a"],
    ["pool", "pool-b"],
    ["fleet", "*"],
  ]) {
    f.observe
      .run(`INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, actor_type, actor_id, changed_at)
      VALUES ('${kind}', '${id}', 1, 3, 'github', '1234', ${now - 1})`);
  }
  const activity = (
    await (
      await f.send("/v1/activity", { headers: { Cookie: session } })
    ).json()
  ).activity;
  expect(
    activity.map(({ kind, poolId }: { kind: string; poolId: string }) => [
      kind,
      poolId,
    ]),
  ).toEqual([
    ["operation", "pool-a"],
    ["capacity", "pool-a"],
  ]);
  expect(activity[0]).toMatchObject({
    actor: "github:1234",
    action: "scale",
    operation: { id: "op-pool-a", phase: "apply", finished: false },
  });
  const alerts = (
    await (await f.send("/v1/alerts", { headers: { Cookie: session } })).json()
  ).alerts as Array<{ kind: string; poolId?: string }>;
  expect(
    alerts.some(
      ({ kind, poolId }) => kind === "operation-overdue" && poolId === "pool-a",
    ),
  ).toBe(true);
  expect(alerts.some(({ poolId }) => poolId === "pool-b")).toBe(false);
  expect(alerts.some(({ kind }) => kind === "budget-hold")).toBe(false);
  // Over five hundred newer submissions don't crowd out an older operation that just finished.
  f.observe
    .run(`WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 509)
    INSERT INTO operations (id, pool_id, request_key, request_hash, expected_revision, kind, affects_capacity, target_json,
      initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline, finished_at)
    SELECT 'op-old-' || i, 'pool-a', 'k-old-' || i, 'h', 0, 'pause-agent', 0, '{}', 'github', '1234', 'manual', 0, 'done', 1, 1, 1 FROM n`);
  f.observe
    .run(`INSERT INTO operation_events (operation_id, sequence, occurred_at, initiator_type, initiator_id, from_phase, to_phase, outcome_code)
    VALUES ('op-pool-a', 1, ${now + 5}, 'github', '1234', 'apply', 'drain', 'retirement-started')`);
  // As the engine records it: the step's time is the operation's latest activity.
  f.observe.run(
    `UPDATE operations SET phase = 'done', finished_at = ${now + 5}, activity_at = ${now + 5} WHERE id = 'op-pool-a'`,
  );
  // Steps in a pool the caller can't see don't take its place either.
  f.observe
    .run(`WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2001)
    INSERT INTO operation_events (operation_id, sequence, occurred_at, initiator_type, initiator_id, from_phase, to_phase, outcome_code)
    SELECT 'op-pool-b', i, ${now}, 'github', '1234', 'apply', 'apply', 'readback-pending' FROM n`);
  // Nor do over five thousand newer submissions in a pool the caller can't see.
  f.observe
    .run(`WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
    INSERT INTO operations (id, pool_id, request_key, request_hash, expected_revision, kind, affects_capacity, target_json,
      initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline, finished_at)
    SELECT 'op-b-' || i, 'pool-b', 'k-b-' || i, 'h', 0, 'pause-agent', 0, '{}', 'github', '1234', 'manual', 0, 'done', 1, 1, ${now + 10} FROM n`);
  // And over twenty thousand newer steps there.
  f.observe
    .run(`WITH RECURSIVE n (i) AS (SELECT 2002 UNION ALL SELECT i + 1 FROM n WHERE i < 22100)
    INSERT INTO operation_events (operation_id, sequence, occurred_at, initiator_type, initiator_id, from_phase, to_phase, outcome_code)
    SELECT 'op-pool-b', i, ${now}, 'github', '1234', 'apply', 'apply', 'readback-pending' FROM n`);
  const crowded = (
    await (
      await f.send("/v1/activity", { headers: { Cookie: session } })
    ).json()
  ).activity;
  expect(crowded[0]).toMatchObject({
    kind: "operation",
    operation: { id: "op-pool-a" },
  });
});

test("alerts retain scoped budget read failures and unrelated alerts during a budget outage", async () => {
  const f = await fixture({ grants: "1234:read-only:pool-a" });
  await f.lease.step();
  seed(f.observe);
  const now = 1_800_000_000_000;
  for (const poolId of ["pool-a", "pool-b"]) {
    f.observe.run(
      `INSERT INTO pool_activity (pool_id, generation, state, observed_at, snapshot_json)
      VALUES (?, 1, 'unknown', ?, '{"budgetFailure":"budget-unavailable"}')`,
      [poolId, now],
    );
  }
  f.providers.overview = async () => overview("unknown-pod");
  const cookie = await signIn(f.send);
  const runBatch = f.store.runBatch.bind(f.store);
  let budgetUnavailable = true;
  f.store.runBatch = async (statements) => {
    if (
      budgetUnavailable &&
      statements.some(({ sql }) =>
        sql.includes("FROM s LEFT JOIN budget_state"),
      )
    ) {
      throw new Error("private budget diagnostic");
    }
    return runBatch(statements);
  };
  const readAlerts = () =>
    f.send("/v1/alerts", { headers: { Cookie: cookie } });
  const response = await readAlerts();
  expect(response.status).toBe(200);
  isPrivate(response);
  const { alerts } = await response.json();
  expect(alerts).toContainEqual(
    expect.objectContaining({ kind: "budget-unavailable", poolId: "pool-a" }),
  );
  expect(alerts).toContainEqual(
    expect.objectContaining({ kind: "budget-details-unavailable" }),
  );
  expect(alerts).toContainEqual(
    expect.objectContaining({ kind: "unregistered-pod", poolId: "pool-a" }),
  );
  expect(JSON.stringify(alerts)).not.toMatch(
    /pool-b|private budget diagnostic/,
  );

  budgetUnavailable = false;
  expect((await (await readAlerts()).json()).alerts).not.toContainEqual(
    expect.objectContaining({ kind: "budget-details-unavailable" }),
  );
});

test("a pod two registrations claim raises an ambiguous-agent alert rather than an unregistered one", async () => {
  const f = await fixture({ grants: "1234:read-only:pool-a" });
  await f.lease.step();
  seed(f.observe);
  f.providers.agents = async () => [
    registration(),
    registration({ id: "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d", name: "ci-99" }),
  ];
  const session = await signIn(f.send);
  const alerts = (
    await (await f.send("/v1/alerts", { headers: { Cookie: session } })).json()
  ).alerts as Array<{ kind: string }>;
  expect(alerts.map(({ kind }) => kind)).toContain("agent-ambiguous");
  expect(alerts.map(({ kind }) => kind)).not.toContain("unregistered-pod");
});

const releaseDigest = (c: string) => "sha256:" + c.repeat(64);

test("Releases discovers exact pilot pins from the granted pool's saved registry without a published release", async () => {
  const calls: unknown[] = [];
  const f = await fixture({
    grants: "1234:manager:pool-a",
    setupFetch: async (url, init) => {
      const body = JSON.parse(String(init.body));
      calls.push([
        url.pathname,
        body,
        new Headers(init.headers).get("AccessKey"),
      ]);
      return Response.json(
        body.tag
          ? {
              digest: body.tag.endsWith(".10")
                ? releaseDigest("b")
                : releaseDigest("c"),
              private: "hidden",
            }
          : {
              items: [
                "latest",
                "0.2.0-pilot.2",
                "0.2.0-pilot.10",
                "0.2.0-pilot.2",
                "v0.2.0",
              ].map((name) => ({ name })),
            },
      );
    },
  });
  await f.lease.step();
  seed(f.observe);
  f.observe.run(
    "UPDATE pools SET registry_id='github', image_namespace='example', image_name='ci/runner', image_digest=? WHERE pool_id='pool-a'",
    [releaseDigest("a")],
  );
  const session = await sessionWithCsrf(f.send);
  const headers = { Cookie: session({}).headers.Cookie };
  await f.send("/v1/releases", { headers });
  expect(calls).toEqual([]);
  const response = await f.send("/v1/releases?discover=1", { headers });
  expect(response.headers.get("cache-control")).toContain("no-store");
  const view = await response.json();
  expect(view).toMatchObject({
    latest: null,
    pools: [
      {
        poolId: "pool-a",
        powerOff: false,
        upgradeAvailable: true,
        smokeError: null,
        discoveryError: null,
        versions: [
          { version: "0.2.0-pilot.10", digest: releaseDigest("b") },
          { version: "0.2.0-pilot.2", digest: releaseDigest("c") },
        ],
      },
    ],
  });
  const repository = {
    registryId: "github",
    imageNamespace: "example",
    imageName: "ci/runner",
  };
  expect(calls).toEqual([
    [
      "/mc/registries/tags/paged",
      { ...repository, limit: 100 },
      "fixture-bunny-key",
    ],
    ...["0.2.0-pilot.10", "0.2.0-pilot.2"].map((tag) => [
      "/mc/registries/config-suggestions",
      { ...repository, tag },
      "fixture-bunny-key",
    ]),
  ]);
  expect(JSON.stringify(view)).not.toMatch(
    /fixture-bunny-key|hidden|ci\/runner/,
  );
});

test("releases: everyone sees the latest release and their pools; only an Admin moves a pool, and going back is a rollback", async () => {
  const digest = (c: string) => `sha256:${c.repeat(64)}`;
  const published = {
    tag: "v0.2.0",
    prerelease: false,
    publishedAt: "2027-01-10T00:00:00Z",
    url: "https://github.com/jatmn/MagicKites/releases/tag/v0.2.0",
    notes: "<b>Faster</b> starts",
    manifest: {
      schemaVersion: 1,
      version: "0.2.0",
      repository: "ghcr.io/jatmn/runner",
      platform: "linux/amd64",
      digest: digest("b"),
      agentVersion: "3.90.0",
      sourceCommit: "a".repeat(40),
      templateAsset: "runner.json",
      managerDigest: digest("d"),
      managerTemplateAsset: "manager.json",
    },
  } satisfies import("../../../packages/providers/releases.ts").PublishedRelease;

  const viewer = await fixture({ grants: "1234:manager:pool-a" });
  await viewer.lease.step();
  seed(viewer.observe);
  // Pool A runs the project's runner image; pool B another, which a project release can't replace.
  viewer.observe.run(
    "UPDATE pools SET image_namespace = 'jatmn', image_name = 'runner', image_digest = ? WHERE pool_id = 'pool-a'",
    [digest("a")],
  );
  viewer.providers.release = async () => published;
  await viewer.releaseWatcher.check();
  const viewerWrite = await sessionWithCsrf(viewer.send);
  const listed = await (
    await viewer.send("/v1/releases", {
      headers: { Cookie: viewerWrite({}).headers.Cookie },
    })
  ).json();
  expect(listed).toMatchObject({
    latest: {
      version: "0.2.0",
      notes: "<b>Faster</b> starts",
      digest: digest("b"),
    },
    checkedAt: 1_800_000_000_000,
    error: null,
    manager: { version: "dev", updateAvailable: false },
    pools: [
      {
        poolId: "pool-a",
        version: "0.1.0",
        digest: digest("a"),
        runners: 1,
        outdated: 1,
        upgradeAvailable: true,
        previous: null,
      },
    ],
  });
  const change = { revision: 0, version: "0.2.0", digest: digest("b") };
  expect(
    (await viewer.send("/v1/pools/pool-a/release", viewerWrite(change, "PUT")))
      .status,
  ).toBe(403);
  expect(
    (await viewer.send("/v1/pools/pool-b/release", viewerWrite(change, "PUT")))
      .status,
  ).toBe(404);

  const f = await fixture({ grants: "1234:admin:*" });
  // Version 2 originally allowed an image path without a digest.
  const completePinConstraint =
    /\nCONSTRAINT pools_image_pin_complete CHECK \(\n[^\n]+\n\)/;
  f.observe.exec(migrations[0]!.sql);
  f.observe.exec(migrations[1]!.sql.replace(completePinConstraint, ""));
  f.observe.run(
    "INSERT INTO schema_migrations (version, applied_at) VALUES (1, 1), (2, 1)",
  );
  seed(f.observe);
  f.observe.run(
    "UPDATE pools SET image_namespace = 'jatmn', image_name = 'runner' WHERE pool_id = 'pool-b'",
  );
  await f.lease.step();
  expect(
    f.observe
      .query(
        "SELECT image_namespace, image_name, image_digest FROM pools WHERE pool_id = 'pool-b'",
      )
      .get(),
  ).toEqual({
    image_namespace: "jatmn",
    image_name: "runner",
    image_digest: null,
  });
  expect(() =>
    f.observe.run(
      "UPDATE pools SET image_name = 'other' WHERE pool_id = 'pool-b'",
    ),
  ).toThrow("pools_image_pin_complete");
  // Pool A was created with a tag that isn't SemVer.
  f.observe.run(
    `UPDATE pools SET desired_version = 'v0.1.0', image_namespace = 'jatmn', image_name = 'runner',
    image_digest = ? WHERE pool_id = 'pool-a'`,
    [digest("a")],
  );
  await f.loop.stop();
  const write = await sessionWithCsrf(f.send);
  const put = (value: unknown, headers?: Record<string, string>) =>
    f.send("/v1/pools/pool-a/release", {
      ...write(value, "PUT"),
      ...(headers
        ? { headers: { ...write(value, "PUT").headers, ...headers } }
        : {}),
    });
  // A failed check is reported, with no release to offer.
  await f.releaseWatcher.check();
  const failed = await (
    await f.send("/v1/releases", {
      headers: { Cookie: write({}).headers.Cookie },
    })
  ).json();
  expect(failed).toMatchObject({ latest: null, error: "no-release" });
  expect(failed.pools.map(({ poolId }: { poolId: string }) => poolId)).toEqual([
    "pool-a",
    "pool-b",
  ]);

  f.providers.release = async () => published;
  await f.releaseWatcher.check();
  const withLegacyPool = await (
    await f.send("/v1/releases", {
      headers: { Cookie: write({}).headers.Cookie },
    })
  ).json();
  const refusedLegacy = await f.send(
    "/v1/pools/pool-b/release",
    write(change, "PUT"),
  );
  expect({
    pool: withLegacyPool.pools[1],
    status: refusedLegacy.status,
    result: await refusedLegacy.json(),
  }).toMatchObject({
    pool: { poolId: "pool-b", digest: null, upgradeAvailable: false },
    status: 409,
    result: { error: "release-not-pullable" },
  });
  const unpinned = await f.send(
    "/v1/pools/pool-b/release",
    write({ ...change, digest: digest("c") }, "PUT"),
  );
  expect(unpinned.status).toBe(409);
  expect(await unpinned.json()).toMatchObject({
    error: "release-not-pullable",
  });
  expect(
    f.observe
      .query("SELECT count(*) AS n FROM pool_releases WHERE pool_id = 'pool-b'")
      .get(),
  ).toEqual({ n: 0 });
  expect(
    f.observe
      .query(
        "SELECT desired_version, image_digest, revision FROM pools WHERE pool_id = 'pool-b'",
      )
      .get(),
  ).toEqual({ desired_version: "0.1.0", image_digest: null, revision: 0 });

  // Pool B has the same repository path but pulls through another registry.
  f.observe.run(
    `UPDATE pools SET image_namespace = 'jatmn', image_name = 'runner', image_digest = ?,
    registry_id = 'private' WHERE pool_id = 'pool-b'`,
    [digest("a")],
  );

  const offered = await (
    await f.send("/v1/releases", {
      headers: { Cookie: write({}).headers.Cookie },
    })
  ).json();
  expect(
    offered.pools.map(
      ({
        poolId,
        upgradeAvailable,
      }: {
        poolId: string;
        upgradeAvailable: boolean;
      }) => [poolId, upgradeAvailable],
    ),
  ).toEqual([
    ["pool-a", true],
    ["pool-b", false],
  ]);

  // Pool B pulls through another registry, so the published digest is refused there.
  expect(
    await (
      await f.send("/v1/pools/pool-b/release", write(change, "PUT"))
    ).json(),
  ).toMatchObject({ error: "release-not-pullable" });

  for (const [field, value] of [
    ["version", "v0.2.0"],
    ["version", "0.2.0+build.1"],
    ["digest", "sha256:B"],
    ["revision", -1],
    ["reducedCapacity", "yes"],
  ] as const) {
    const refused = await put({ ...change, [field]: value });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "invalid-field", field });
  }
  expect((await put(change, { "X-CSRF-Token": "wrong" })).status).toBe(401);
  const upgraded = await (
    await put({ ...change, reducedCapacity: true })
  ).json();
  expect(upgraded.pool).toMatchObject({
    revision: 1,
    version: "0.2.0",
    digest: digest("b"),
    previous: { version: "v0.1.0", digest: digest("a") },
    reducedCapacity: true,
    changedBy: "github:1234",
    outdated: 1,
  });
  // The recorded tag isn't SemVer, but rolling back to it exactly is allowed; a new release must be SemVer.
  expect(
    (await put({ revision: 1, version: "v0.4.0", digest: digest("c") })).status,
  ).toBe(400);
  expect(
    (await put({ revision: 1, version: "v0.1.0", digest: digest("c") })).status,
  ).toBe(400);
  const rolled = await (
    await put({ revision: 1, version: "v0.1.0", digest: digest("a") })
  ).json();
  expect(rolled.pool).toMatchObject({
    revision: 2,
    version: "v0.1.0",
    digest: digest("a"),
    previous: { version: "0.2.0", digest: digest("b") },
  });
  expect((await put({ ...change, revision: 2 })).status).toBe(200);
  expect(
    f.observe
      .query(
        "SELECT desired_version AS v, image_digest AS d, revision FROM pools WHERE pool_id = 'pool-a'",
      )
      .get(),
  ).toEqual({ v: "0.2.0", d: digest("b"), revision: 3 });
  // The revision moved, so the same request now conflicts; the same release again is refused as unchanged.
  expect(await (await put(change)).json()).toMatchObject({
    error: "unchanged",
  });
  expect(
    await (
      await put({ ...change, version: "0.3.0", digest: digest("c") })
    ).json(),
  ).toMatchObject({ error: "revision-conflict" });
  const third = await (
    await put({ revision: 3, version: "0.3.0", digest: digest("c") })
  ).json();
  expect(third.pool).toMatchObject({
    version: "0.3.0",
    previous: { version: "0.2.0", digest: digest("b") },
    reducedCapacity: false,
  });

  // Going back to the replaced release takes the rollback capability; an Admin has it, and the history keeps both moves.
  const back = await (
    await put({ revision: 4, version: "0.2.0", digest: digest("b") })
  ).json();
  expect(back.pool).toMatchObject({
    version: "0.2.0",
    previous: { version: "0.3.0", digest: digest("c") },
  });
  expect(
    f.observe
      .query("SELECT count(*) AS n FROM pool_releases WHERE pool_id = 'pool-a'")
      .get(),
  ).toEqual({ n: 5 });
  const activity = (
    await (
      await f.send("/v1/activity", {
        headers: { Cookie: write({}).headers.Cookie },
      })
    ).json()
  ).activity;
  expect(
    activity
      .filter(({ kind }: { kind: string }) => kind === "release")
      .map(({ detail }: { detail: { version: string } }) => detail.version),
  ).toEqual(["0.2.0", "0.3.0", "0.2.0", "v0.1.0", "0.2.0"]);
});

test("a pin-only rollback saves during a smoke pipeline outage", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.lease.step();
  seed(f.observe);
  const before = `sha256:${"a".repeat(64)}`;
  const after = `sha256:${"b".repeat(64)}`;
  f.observe.run(
    "UPDATE pools SET image_namespace = 'jatmn', image_name = 'runner', image_digest = ? WHERE pool_id = 'pool-a'",
    [before],
  );
  f.observe.run(
    "UPDATE runners SET release_digest = ? WHERE pool_id = 'pool-a'",
    [before],
  );
  const write = await sessionWithCsrf(f.send);
  const put = (revision: number, version: string, digest: string) =>
    f.send(
      "/v1/pools/pool-a/release",
      write({ revision, version, digest }, "PUT"),
    );
  expect((await put(0, "0.2.0", after)).status).toBe(200);
  f.providers.smokePipelineUnavailable = true;
  expect((await put(1, "0.3.0", `sha256:${"c".repeat(64)}`)).status).toBe(503);
  const rollback = await put(1, "0.1.0", before);
  expect(rollback.status).toBe(200);
  expect((await rollback.json()).pool).toMatchObject({
    digest: before,
    version: "0.1.0",
    revision: 2,
    outdated: 0,
  });
  await f.pump.stop();
});

test("the release check keeps the last release it found when a later check fails, and flags a newer manager release", async () => {
  const { ReleaseWatcher, compareVersions } = await import("./releases.ts");
  let answer: () =>
    Promise<never> | Promise<{ manifest: { version: string } }> = async () => ({
    manifest: { version: "1.2.0" },
  });
  let now = 1;
  const watcher = new ReleaseWatcher({
    source: { latest: () => answer() as never },
    channel: "stable",
    now: () => now,
  });
  await watcher.check();
  expect(watcher.state).toMatchObject({
    release: { manifest: { version: "1.2.0" } },
    checkedAt: 1,
    error: null,
  });
  answer = async () => {
    throw new ReleaseCheckError("unavailable");
  };
  now = 2;
  await watcher.check();
  expect(watcher.state).toMatchObject({
    release: { manifest: { version: "1.2.0" } },
    checkedAt: 2,
    error: "unavailable",
  });
  expect(
    [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
      "1.0.1",
      "1.10.0",
    ].every(
      (version, index, all) =>
        index === 0 || compareVersions(all[index - 1]!, version) < 0,
    ),
  ).toBe(true);
  expect(compareVersions("1.0.0+build.1", "1.0.0")).toBe(0);
});

test("analytics scopes every dimension, estimate, comparison and historic Activity link", async () => {
  const f = await fixture({ grants: "1234:read-only:pool-a" });
  await f.lease.step();
  seed(f.observe);
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at, release_version)
    VALUES ('runner-b', 'pool-b', 1, 'other-company-ci', 'app-b', 'sha256:fixture-b', 'ready', 'request-b', 1, 'secret-release')`);
  f.observe.run(
    "UPDATE runners SET release_version = '1.2.3' WHERE runner_id = 'runner-a'",
  );
  const now = 1_800_000_000_000;
  const start = now - 3_600_000;
  const priorStart = start - 3_600_000;
  f.observe.run(
    `INSERT INTO metric_watermarks (name, position) VALUES ('rollup:hourly', ?), ('rollup:five-minute', ?)`,
    [now, now],
  );
  f.observe.run("INSERT INTO rate_cards VALUES (?, 1000000, 0, 0, '1234', ?)", [
    priorStart,
    priorStart,
  ]);
  for (const [suffix, region, cpu] of [
    ["a", "DE", 2],
    ["b", "SECRET", 7],
  ] as const) {
    f.observe.run(
      "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
      [
        `pod-${suffix}`,
        `runner-${suffix}`,
        `app-${suffix}`,
        region,
        priorStart,
        now - 60_000,
      ],
    );
    for (const at of [start, priorStart]) {
      for (const [metric, average, total] of [
        ["cpuCores", cpu, null],
        ["ramBytes", 64, 60],
        ["outboundBytes", 1000, 60_000],
      ] as const) {
        f.observe.run(
          `INSERT INTO metric_buckets VALUES ('hourly', 'pod', ?, ?, ?, ?, ?, ?, 60, 60, ?)`,
          [`pod-${suffix}`, metric, at, average, average, total, now],
        );
      }
      f.observe.run(
        "INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json) VALUES (?, ?, ?, ?, ?)",
        [
          `pool-${suffix}`,
          at,
          at + 1,
          region,
          JSON.stringify([
            {
              runnerId: `runner-${suffix}`,
              activity: suffix === "a" ? "idle" : "busy",
            },
          ]),
        ],
      );
    }
    f.observe.run(
      "INSERT INTO pod_minutes VALUES (?, ?, 'cpuCores', ?, ?, 0, 'bunny-minute', ?)",
      [`pod-${suffix}`, `pool-${suffix}`, start, cpu, start + 60_000],
    );
    f.observe.run(
      "INSERT INTO analytics_jobs (job_id, runner_id, pool_id, region, runnable_at, started_at, finished_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [
        `job-${suffix}`,
        `runner-${suffix}`,
        `pool-${suffix}`,
        region,
        start + 60_000,
        start + 120_000,
        start + 240_000,
        suffix === "a" ? "passed" : "timed-out",
      ],
    );
    f.observe.run(
      "INSERT INTO analytics_registrations VALUES (?, ?, ?, ?, 15000)",
      [`runner-${suffix}`, `pool-${suffix}`, region, start + 60_000],
    );
    f.observe.run("INSERT INTO pool_power_events VALUES (?, ?, '1234', 1)", [
      `pool-${suffix}`,
      start + 120_000,
    ]);
    f.observe.run(
      `INSERT INTO operations (id, pool_id, runner_id, request_key, request_hash, expected_revision, kind,
       affects_capacity, target_json, initiator_type, initiator_id, reason, policy_revision, phase,
       next_at, deadline, finished_at, error_code)
       VALUES (?, ?, ?, ?, 'hash', 0, 'scale', 1, '{}', 'system', 'test', 'test', 0, 'needs_attention', ?, ?, ?, 'registration-timeout')`,
      [
        `operation-${suffix}`,
        `pool-${suffix}`,
        `runner-${suffix}`,
        `test-${suffix}`,
        start,
        start + 90_000,
        start + 90_000,
      ],
    );
    f.observe.run(
      "INSERT INTO operation_events VALUES (?, 1, ?, 'system', 'test', 'verify', 'needs_attention', 'registration-timeout')",
      [`operation-${suffix}`, start + 90_000],
    );
  }
  const session = await signIn(f.send);
  const get = (query: string) =>
    f.send(`/v1/analytics?${query}`, { headers: { Cookie: session } });
  const report = async (query: string) => {
    const response = await get(query);
    isPrivate(response);
    const data = await response.json();
    if (response.status !== 200)
      throw new Error(JSON.stringify({ query, status: response.status, data }));
    return data;
  };
  expect((await f.send("/v1/analytics")).status).toBe(401);
  expect((await get("pool=pool-b")).status).toBe(404);
  const choices = await report(`options=1&from=${start}&to=${now}`);
  expect(choices).toEqual({
    pool: [{ id: "pool-a", label: "pool-a" }],
    region: [{ id: "DE", label: "DE" }],
    release: [{ id: "1.2.3", label: "1.2.3" }],
    runner: [{ id: "runner-a", label: "ci-01 · pool-a" }],
    size: [{ id: "Unknown", label: "Unknown" }],
  });
  const values = async (metric: string, options = "") => {
    const data = await report(
      `metric=${metric}&from=${start}&to=${now}&${options}`,
    );
    return data.current.flatMap(
      ({ points }: { points: Array<{ value: number | null }> }) =>
        points.flatMap(({ value }) => (value === null ? [] : [value])),
    );
  };
  expect(await values("runners")).toEqual([1]);
  expect(await values("busy")).toEqual([0]);
  expect(await values("idle", "group=region&release=1.2.3")).toEqual([1]);
  expect(
    await values("cpuCores", "group=runner&region=DE&release=1.2.3"),
  ).toEqual([2]);
  expect(await values("cpuCores", "runner=runner-b")).toEqual([]);
  expect(await values("queueWait")).toEqual([60]);
  expect(await values("duration")).toEqual([120]);
  expect(await values("passed", "group=release")).toEqual([1]);
  expect(await values("timedOutJobs")).toEqual([]);
  expect(await values("registration", "group=runner")).toEqual([15]);
  for (const metric of ["scale", "errors", "timeouts"])
    expect(await values(metric, "group=pool")).toEqual([1]);
  f.observe.run(
    "INSERT INTO cost_snapshots VALUES ('app-a', 'pool-a', ?, 6), ('app-a', 'pool-a', ?, 8), ('app-b', 'pool-b', ?, 99)",
    [start + 1, start + 2, start + 2],
  );
  expect(await values("providerCost", "group=region")).toEqual([8]);
  expect(await values("cost", "group=pool&region=DE")).toEqual([2]);
  expect(await values("idleCost", "region=DE")).toEqual([2]);
  expect(await values("perJob")).toEqual([2]);
  expect(await values("perBuildMinute")).toEqual([1]);
  const comparison = await report(
    `metric=cost&from=${start}&to=${now}&compare=1`,
  );
  expect(comparison.previous).toMatchObject({
    from: priorStart,
    to: start,
    series: [{ points: [{ at: priorStart, value: 2 }] }],
  });
  expect(comparison.events).toEqual([
    {
      id: "power:1",
      at: start + 120_000,
      poolId: "pool-a",
      kind: "drain",
      action: "Pool turned off",
      outcome: null,
    },
    {
      id: "op:operation-a:1",
      at: start + 90_000,
      poolId: "pool-a",
      kind: "error",
      action: "scale",
      outcome: "registration-timeout",
    },
  ]);
  expect(
    await report(`event=op:operation-a:1&at=${start + 90_000}`),
  ).toMatchObject({ event: comparison.events[1] });
  expect(
    (await get(`event=op:operation-b:1&at=${start + 90_000}`)).status,
  ).toBe(404);
  // A second visible pod was alive but had no measurements at all. Its gap
  // must affect both the fleet and grouped totals, even if the first pod is priced.
  f.observe.run(
    "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('missing', 'runner-a', 'app-a', 'DE', ?, ?)",
    [start, start + 60_000],
  );
  expect(await values("cpuCores", "group=runner")).toEqual([]);
  expect(await values("cost", "group=pool")).toEqual([]);
});

test("the loop samples only managed registrations and collects their job facts outside the scaling pass", async () => {
  const now = 1_800_000_000_000;
  const foreignAgent = "1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const lookedUp: string[] = [];
  const f = await fixture({
    analyticsJobs: async ({ id, graphqlId }) => {
      lookedUp.push(id);
      expect(graphqlId).toBe("QWdlbnQ=");
      return {
        connectedAt: now - 5_000,
        complete: true,
        jobs: [
          {
            id: jobId,
            runnableAt: now - 4_000,
            startedAt: now - 3_000,
            finishedAt: now - 1_000,
            outcome: "passed",
          },
        ],
      };
    },
  });
  await f.lease.step();
  seed(f.observe);
  f.observe.run(
    "UPDATE runners SET created_at = ? WHERE runner_id = 'runner-a'",
    [now - 30_000],
  );
  f.providers.agents = async () => [
    registration(),
    registration({
      id: foreignAgent,
      bunnyAppId: "unknown-app",
      bunnyRegion: "hidden-region",
      runnerRelease: "another-release",
    }),
  ];
  await f.loop.pass();
  await f.loop.stop();
  expect(lookedUp).toEqual([agentId]);
  expect(
    f.observe
      .query(
        "SELECT pool_id, region, runners_json FROM analytics_samples ORDER BY pool_id",
      )
      .all(),
  ).toEqual([
    {
      pool_id: "pool-a",
      region: "DE",
      runners_json: JSON.stringify([
        {
          runnerId: "runner-a",
          activity: "busy",
          region: "DE",
          agentId,
          state: "ready",
        },
      ]),
    },
    { pool_id: "pool-b", region: "DE", runners_json: "[]" },
  ]);
  expect(
    f.observe
      .query("SELECT runner_id, pool_id, outcome FROM analytics_jobs")
      .all(),
  ).toEqual([{ runner_id: "runner-a", pool_id: "pool-a", outcome: "passed" }]);
  expect(
    f.observe
      .query("SELECT runner_id, duration_ms FROM analytics_registrations")
      .all(),
  ).toEqual([{ runner_id: "runner-a", duration_ms: 25_000 }]);
  expect(
    f.observe.query("SELECT runner_id, slot FROM analytics_job_reads").all(),
  ).toEqual([]);
});

test("a job read only establishes coverage for a completed sample with the same registration", async () => {
  const now = 1_800_000_000_000;
  const interval = 300_000;
  const f = await fixture({
    analyticsJobs: async () => ({
      connectedAt: now - 30_000,
      jobs: [],
      complete: true,
    }),
  });
  await f.lease.step();
  seed(f.observe);
  await f.loop.pass();
  await f.loop.stop();
  const covered = () =>
    f.observe
      .query("SELECT runner_id, slot FROM analytics_job_reads ORDER BY slot")
      .all();
  expect(covered()).toEqual([]);

  const collect = async (
    getAgentJobs: NonNullable<ManagerParts["buildkite"]["getAgentJobs"]>,
  ) => {
    await f.lease.step();
    await f.loop.pass();
    await collectAnalyticsJobs({
      store: f.store,
      lease: () => f.lease.lease,
      now: f.parts.now!,
      buildkite: { getAgentJobs },
    });
  };
  f.advance(interval);
  await collect(async () => {
    throw new ProviderError("unavailable");
  });
  expect(covered()).toEqual([]);

  f.advance(interval);
  await collect(async () => ({
    connectedAt: now - 30_000,
    jobs: [],
    complete: true,
  }));
  expect(covered()).toEqual([
    { runner_id: "runner-a", slot: now },
    { runner_id: "runner-a", slot: now + interval },
  ]);
});

test("job coverage leaves slots with potentially expired Buildkite history unknown", async () => {
  const now = 1_800_000_000_000;
  const day = 86_400_000;
  const interval = 300_000;
  const expired = now - 31 * day;
  const older = now - day - interval;
  const boundary = now - day;
  const recent = now - interval;
  const connectedAt = expired - interval;
  const f = await fixture();
  await f.lease.step();
  seed(f.observe);
  f.observe.run(
    "UPDATE runners SET created_at = ? WHERE runner_id = 'runner-a'",
    [connectedAt - 1],
  );
  const agent = { id: "fixture-agent", graphqlId: "fixture-graphql" };
  f.observe.run(
    `INSERT INTO pool_activity (pool_id, generation, state, observed_at, snapshot_json)
    VALUES ('pool-a', 1, 'idle', ?, ?)`,
    [
      now,
      JSON.stringify({
        analyticsAgents: [{ runnerId: "runner-a", region: "DE", agent }],
      }),
    ],
  );
  for (const slot of [expired, older, boundary, recent]) {
    f.observe.run(
      "INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json) VALUES ('pool-a', ?, ?, 'DE', ?)",
      [
        slot,
        slot,
        JSON.stringify([{ runnerId: "runner-a", agentId: agent.id }]),
      ],
    );
  }
  await collectAnalyticsJobs({
    store: f.store,
    lease: () => f.lease.lease,
    now: f.parts.now!,
    buildkite: {
      getAgentJobs: async () => ({ connectedAt, jobs: [], complete: true }),
    },
  });
  const session = await signIn(f.send);
  const counts = async (slot: number) => {
    const response = await f.send(
      `/v1/analytics?metric=jobs&pool=pool-a&from=${slot}&to=${slot + interval}`,
      { headers: { Cookie: session } },
    );
    expect(response.status).toBe(200);
    return (await response.json()).current.flatMap(
      ({ points }: { points: Array<{ value: number | null }> }) =>
        points.map(({ value }) => value),
    );
  };
  expect(await counts(recent)).toEqual([0]);
  expect(await counts(boundary)).toEqual([0]);
  expect(await counts(older)).toEqual([]);
  expect(await counts(expired)).toEqual([]);
});

test("the analytics collector caps each slot and rotates through matched registrations", async () => {
  const now = 1_800_000_000_000;
  const f = await fixture();
  await f.lease.step();
  seed(f.observe);
  const agents = Array.from({ length: 9 }, (_, index) => ({
    runnerId: `runner-${String(index).padStart(2, "0")}`,
    region: "DE",
    agent: {
      id: `fixture-agent-${index}`,
      graphqlId: `fixture-graphql-${index}`,
    },
  }));
  for (const [index, { runnerId }] of agents.entries()) {
    f.observe.run(
      `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state,
      create_request_key, created_at) VALUES (?, 'pool-a', ?, ?, ?, 'sha256:fixture', 'ready', ?, ?)`,
      [
        runnerId,
        index + 2,
        `ci-${index + 2}`,
        `app-${index + 2}`,
        `request-${index + 2}`,
        now - 300_000,
      ],
    );
  }
  f.observe.run(
    `INSERT INTO pool_activity (pool_id, generation, state, observed_at, snapshot_json)
    VALUES ('pool-a', 1, 'idle', ?, ?)`,
    [now, JSON.stringify({ analyticsAgents: agents })],
  );
  f.observe.run(
    "INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json) VALUES ('pool-a', ?, ?, 'DE', ?)",
    [
      now,
      now,
      JSON.stringify(
        agents.map(({ runnerId, agent }) => ({ runnerId, agentId: agent.id })),
      ),
    ],
  );
  const session = await signIn(f.send);
  const counts = async (metric = "jobs") => {
    const response = await f.send(
      `/v1/analytics?metric=${metric}&pool=pool-a&from=${now}&to=${now + 300_000}`,
      { headers: { Cookie: session } },
    );
    expect(response.status).toBe(200);
    return (await response.json()).current.flatMap(
      ({ points }: { points: Array<{ value: number | null }> }) =>
        points.map(({ value }) => value),
    );
  };
  const requested: string[] = [];
  const collect = () =>
    collectAnalyticsJobs({
      store: f.store,
      lease: () => f.lease.lease,
      now: f.parts.now!,
      buildkite: {
        getAgentJobs: async ({ id }) => {
          requested.push(id);
          return { connectedAt: now - 300_000, jobs: [], complete: true };
        },
      },
    });
  f.advance(300_000);
  await f.lease.step();
  await collect();
  expect(requested).toHaveLength(8);
  expect(await counts()).toEqual([]);
  await collect();
  expect(requested).toHaveLength(8);
  f.advance(300_000);
  await f.lease.step();
  await collect();
  expect(requested).toHaveLength(16);
  expect(new Set(requested)).toEqual(
    new Set(agents.map(({ agent }) => agent.id)),
  );
  expect(
    f.observe
      .query(
        "SELECT runner_id, slot FROM analytics_job_reads ORDER BY runner_id",
      )
      .all(),
  ).toEqual(agents.map(({ runnerId }) => ({ runner_id: runnerId, slot: now })));
  expect(await counts()).toEqual([0]);
  expect(await counts("runners")).toEqual([9]);
});

test("pool create and configuration validate runner resources against Bunny's account ceiling", async () => {
  let reads = 0;
  const f = await fixture({
    grants: "1234:admin:*",
    setupFetch: async (url, init) => {
      expect(init.method).toBe("GET");
      if (url.pathname === "/mc/regions")
        return Response.json({
          items: [{ id: "DE", name: "Frankfurt", hasCapacity: true }],
        });
      expect(url.pathname).toBe("/mc/limits");
      reads++;
      return Response.json({
        maxCpuMilliCoresPerPod: 1_000,
        maxMemoryBytesPerPod: 4 * 2 ** 30,
      });
    },
  });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const create = (runnerResources: unknown) =>
    f.send("/v1/pools", write({ ...newPool, runnerResources }));
  const poolPath = `/v1/pools/${newPool.id}`;
  const configPath = `${poolPath}/configuration`;
  const headers = { Cookie: write(null).headers.Cookie };

  for (const cpuMillis of [0, -1, 0.5, 1_001, "500", null]) {
    const response = await create({ limits: { cpuMillis }, overrides: [] });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "invalid-field",
      field: "runnerResources.limits.cpuMillis",
    });
  }
  for (const memoryMiB of [0, 0.5, 4_097]) {
    expect(
      (await create({ limits: {}, overrides: [{ slot: 1, memoryMiB }] }))
        .status,
    ).toBe(400);
  }
  const initial = {
    limits: { cpuMillis: 1_000, memoryMiB: 4_096 },
    overrides: [{ slot: 2, cpuMillis: 750 }],
  };
  expect((await create(initial)).status).toBe(201);
  const configuration = await f.send(configPath, { headers });
  expect(await configuration.json()).toMatchObject({
    configuration: { runnerResources: initial },
    podCeiling: { cpuMillis: 1_000, memoryBytes: 4 * 2 ** 30 },
  });

  const edit = (runnerResources: unknown, revision = 0) =>
    f.send(configPath, write({ runnerResources, revision }, "PUT"));
  expect(
    (
      await edit({
        limits: {},
        overrides: [
          { slot: 1, cpuMillis: 500 },
          { slot: 1, memoryMiB: 512 },
        ],
      })
    ).status,
  ).toBe(400);
  expect(
    (await edit({ limits: { memoryMiB: 4_097 }, overrides: [] })).status,
  ).toBe(400);
  const next = {
    limits: { cpuMillis: 750 },
    overrides: [{ slot: 1, memoryMiB: 512 }],
  };
  expect(await (await edit(next)).json()).toMatchObject({
    configuration: { revision: 1, runnerResources: next },
  });

  const fleet = await f.send("/v1/fleet", { headers });
  expect(await fleet.json()).toMatchObject({
    pools: [
      {
        resourceLimits: next.limits,
        podCeiling: { cpuMillis: 1_000, memoryBytes: 4 * 2 ** 30 },
      },
    ],
  });
  expect((await edit({ limits: {}, overrides: [] })).status).toBe(409);
  expect((await edit({ limits: {}, overrides: [] }, 1)).status).toBe(200);
  expect(await (await f.send(configPath, { headers })).json()).toMatchObject({
    configuration: { runnerResources: { limits: {}, overrides: [] } },
  });
  // The configuration update stays local; the only provider HTTP was the account-ceiling GET.
  expect(reads).toBe(1);
});

test("validation retains a verified app allocation when the Bunny account ceiling is unavailable", async () => {
  const f = await fixture({
    grants: "1234:admin:*",
    setupFetch: async (url) => {
      expect(url.pathname).toBe("/mc/limits");
      return Response.json({}, { status: 403 });
    },
  });
  f.providers.overview = async () => ({
    ...overview(),
    limits: {
      cpuCores: 1,
      ramBytes: 4 * 2 ** 30,
      outboundBytesPerSecond: null,
    },
  });
  await f.lease.step();
  seed(f.observe);
  const write = await sessionWithCsrf(f.send);
  const headers = { Cookie: write(null).headers.Cookie };
  expect((await f.send("/v1/fleet", { headers })).status).toBe(200);
  f.advance(31_000);
  const setup = await f.send("/v1/pools/pool-a/configuration", { headers });
  expect(await setup.json()).toMatchObject({
    podCeiling: { cpuMillis: 1_000, memoryBytes: 4 * 2 ** 30 },
  });

  const invalid = await f.send(
    "/v1/pools",
    write({
      ...newPool,
      runnerResources: { limits: { cpuMillis: 1_001 }, overrides: [] },
    }),
  );
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({
    error: "invalid-field",
    field: "runnerResources.limits.cpuMillis",
  });
});

test("uses trial bounds until a Bunny ceiling is verified and retains verified bounds when the read fails", async () => {
  let available = false;
  const f = await fixture({
    grants: "1234:admin:*",
    setupFetch: async (url) => {
      expect(url.pathname).toBe("/mc/limits");
      return available
        ? Response.json({
            maxCpuMilliCoresPerPod: 8_000,
            maxMemoryBytesPerPod: 32 * 2 ** 30,
          })
        : Response.json({}, { status: 403 });
    },
  });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const headers = { Cookie: write(null).headers.Cookie };
  const create = (limits: object) =>
    f.send(
      "/v1/pools",
      write({ ...newPool, runnerResources: { limits, overrides: [] } }),
    );
  const request = {
    limits: {},
    overrides: [{ slot: 1, cpuMillis: 2_000, memoryMiB: 8_192 }],
  };
  const edit = (revision: number) =>
    f.send(
      `/v1/pools/${newPool.id}/configuration`,
      write({ runnerResources: request, revision }, "PUT"),
    );

  expect((await create({ cpuMillis: 1_001 })).status).toBe(400);
  expect((await create({ memoryMiB: 4_097 })).status).toBe(400);
  expect((await create({ cpuMillis: 1_000, memoryMiB: 4_096 })).status).toBe(
    201,
  );
  expect((await edit(0)).status).toBe(400);

  available = true;
  f.advance(31_000);
  const config = `/v1/pools/${newPool.id}/configuration`;
  expect(await (await f.send(config, { headers })).json()).toMatchObject({
    podCeiling: { cpuMillis: 8_000, memoryBytes: 32 * 2 ** 30 },
  });
  available = false;
  f.advance(31_000);
  expect(await (await edit(0)).json()).toMatchObject({
    configuration: { revision: 1, runnerResources: request },
  });
});

test.each(["denied", "partial"])(
  "cached Bunny limits stay visible but cannot authorize a packed replacement after a %s refresh",
  async (failure) => {
    let fresh = true;
    const f = await fixture({
      grants: "1234:admin:*",
      writes: true,
      verified: [...pilotGates],
      setupFetch: async () =>
        !fresh && failure === "denied"
          ? Response.json({}, { status: 403 })
          : Response.json({
              maxCpuMilliCoresPerPod: 8000,
              maxMemoryBytesPerPod: fresh ? 32 * 2 ** 30 : null,
            }),
    });
    await f.lease.step();
    seed(f.observe);
    f.observe.run(
      `UPDATE runners SET resource_limits_json='{"containersPerPod":1,"replicas":1,"packingRole":"remainder"}'`,
    );
    f.observe
      .run(`INSERT INTO capacity_policy (scope_kind, scope_id, revision, application_quota, admin_ceiling, actor_type, actor_id, changed_at)
      VALUES ('fleet','*',1,1,1,'github','1234',1000),('pool','pool-a',1,NULL,1,'github','1234',1000)`);
    const app = { id: "app-a", name: "ci-01", status: "active" };
    f.created.push(app);
    f.parts.bunny.getApp = async () => ({ ...app, containers: [] });
    const remove = spyOn(f.parts.bunnyWrite, "deleteApp");
    const write = await sessionWithCsrf(f.send);
    const ceiling = async () =>
      (
        await (
          await f.send("/v1/pools/pool-a/configuration", {
            headers: { Cookie: write(null).headers.Cookie },
          })
        ).json()
      ).podCeiling;
    const previous = await ceiling();
    expect(previous).toEqual({ cpuMillis: 8000, memoryBytes: 32 * 2 ** 30 });
    fresh = false;
    // A partial refresh blocks preflight. A denial within the cache lifetime must still block the forced delete.
    if (failure === "partial") {
      f.advance(31_000);
      await f.lease.step();
      expect(await ceiling()).toEqual(previous);
    }
    const response = await f.send(
      "/v1/pools/pool-a/operations",
      write(
        {
          action: "replace-runner",
          runnerId: "runner-a",
          revision: 0,
          force: true,
        },
        "POST",
        { "Idempotency-Key": "stale-limits-request" },
      ),
    );
    expect(response.status).toBe(202);
    await f.pump.pass();
    await f.pump.stop();
    expect(
      f.observe.query("SELECT phase, error_code FROM operations").get(),
    ).toEqual({ phase: "deferred", error_code: "replacement-packing-unknown" });
    expect(remove).not.toHaveBeenCalled();
    expect(await ceiling()).toEqual(previous);
  },
);

test("verified account ceilings take precedence over later app allocations, per resource", async () => {
  let account = {
    maxCpuMilliCoresPerPod: 1_000,
    maxMemoryBytesPerPod: null as number | null,
  };
  let available = true;
  const f = await fixture({
    grants: "1234:admin:*",
    setupFetch: async (url) => {
      expect(url.pathname).toBe("/mc/limits");
      return available
        ? Response.json(account)
        : Response.json({}, { status: 403 });
    },
  });
  f.providers.overview = async () => ({
    ...overview(),
    limits: {
      cpuCores: 8,
      ramBytes: 32 * 2 ** 30,
      outboundBytesPerSecond: null,
    },
  });
  await f.lease.step();
  seed(f.observe);
  const write = await sessionWithCsrf(f.send);
  const headers = { Cookie: write(null).headers.Cookie };
  const config = "/v1/pools/pool-b/configuration";
  const ceiling = async () =>
    (await (await f.send(config, { headers })).json()).podCeiling;
  const fleet = () => f.send("/v1/fleet", { headers });
  const edit = (limits: object) =>
    f.send(
      config,
      write({ revision: 0, runnerResources: { limits, overrides: [] } }, "PUT"),
    );

  expect(await ceiling()).toEqual(minimumPodResourceCeiling);
  expect((await fleet()).status).toBe(200);
  expect(await ceiling()).toEqual({
    cpuMillis: 1_000,
    memoryBytes: 32 * 2 ** 30,
  });
  expect(await (await edit({ cpuMillis: 2_000 })).json()).toEqual({
    error: "invalid-field",
    field: "runnerResources.limits.cpuMillis",
  });

  account = { ...account, maxMemoryBytesPerPod: 4 * 2 ** 30 };
  f.advance(31_000);
  expect(await ceiling()).toEqual(minimumPodResourceCeiling);
  available = false;
  f.advance(31_000);
  expect((await fleet()).status).toBe(200);
  expect(await ceiling()).toEqual(minimumPodResourceCeiling);
  expect(await (await edit({ memoryMiB: 8_192 })).json()).toEqual({
    error: "invalid-field",
    field: "runnerResources.limits.memoryMiB",
  });
});

test("resource edits close the grandfather gap and reject over-limit saved limits until lowered within the active pod maximum", async () => {
  const f = await fixture({
    grants: "1234:admin:*",
    setupFetch: async () => Response.json({}, { status: 403 }),
  });
  await f.lease.step();
  seed(f.observe);
  const saved = {
    limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
    overrides: [{ slot: 1, cpuMillis: 3_000, memoryMiB: 6_144 }],
  };
  f.observe.run(
    "UPDATE pools SET runner_resources_json = ? WHERE pool_id = ?",
    [JSON.stringify(saved), "pool-b"],
  );
  const write = await sessionWithCsrf(f.send);
  const config = "/v1/pools/pool-b/configuration";
  const edit = (runnerResources: object, revision = 0) =>
    f.send(config, write({ revision, runnerResources }, "PUT"));

  // Under trial pod maximum (1 vCPU / 4 GiB), keeping over-limit saved values is rejected (no grandfather bypass).
  const keepOverLimit = {
    limits: { cpuMillis: 2_000, memoryMiB: 4_096 },
    overrides: [{ slot: 1, cpuMillis: 3_000 }],
  };
  const rejected = await edit(keepOverLimit);
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toEqual({
    error: "invalid-field",
    field: "runnerResources.limits.cpuMillis",
  });

  // Lowering both pool default and slot override within the active pod maximum (1 vCPU / 4 GiB) succeeds.
  const withinLimit = {
    limits: { cpuMillis: 1_000, memoryMiB: 4_096 },
    overrides: [{ slot: 1, cpuMillis: 500, memoryMiB: 2_048 }],
  };
  const response = await edit(withinLimit);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    configuration: { revision: 1, runnerResources: withinLimit },
    podCeiling: minimumPodResourceCeiling,
  });

  const overOverride = {
    ...withinLimit,
    overrides: [{ slot: 2, cpuMillis: 1_001 }],
  };
  expect(await (await edit(overOverride, 1)).json()).toEqual({
    error: "invalid-field",
    field: "runnerResources.overrides.cpuMillis",
  });
  const overDefault = {
    ...withinLimit,
    limits: { ...withinLimit.limits, cpuMillis: 1_001 },
  };
  expect(await (await edit(overDefault, 1)).json()).toEqual({
    error: "invalid-field",
    field: "runnerResources.limits.cpuMillis",
  });
  expect(await (await edit(saved)).json()).toEqual({
    error: "revision-conflict",
  });
  expect(await (await edit(saved, 1)).json()).toEqual({
    error: "invalid-field",
    field: "runnerResources.limits.cpuMillis",
  });
});

test("pool configuration API validates and persists extra containers and persistent volumes against active pod maximum", async () => {
  const f = await fixture({
    grants: "1234:admin:*",
    setupFetch: async (url) => {
      if (url.pathname.endsWith("/mc/limits")) {
        return Response.json({
          maxCpuMilliCoresPerPod: 8_000,
          maxMemoryBytesPerPod: 32 * 2 ** 30,
        });
      }
      return Response.json({}, { status: 404 });
    },
  });
  await f.lease.step();
  seed(f.observe);
  const write = await sessionWithCsrf(f.send);
  const config = "/v1/pools/pool-b/configuration";
  const pgDigest = `sha256:${"f".repeat(64)}`;

  // Over summed CPU maximum (7 + 2 = 9 > 8 cores) is rejected with exact message.
  const overSum = await f.send(
    config,
    write(
      {
        revision: 0,
        runnerResources: {
          limits: { cpuMillis: 7_000, memoryMiB: 16_384 },
          overrides: [],
        },
        extraContainers: [
          {
            name: "postgres",
            registryId: "dockerhub",
            image: {
              namespace: "library",
              name: "postgres",
              tag: "16-alpine",
              digest: pgDigest,
            },
            cpuMillis: 2_000,
            memoryMiB: 4_096,
            readinessProbe: { type: "tcp", port: 5432 },
          },
        ],
      },
      "PUT",
    ),
  );
  expect(overSum.status).toBe(400);
  expect(await overSum.json()).toMatchObject({
    error: "invalid-field",
    field: "extraContainers",
  });

  // Over volume cap (>2 volumes) is rejected.
  const overVols = await f.send(
    config,
    write(
      {
        revision: 0,
        volumes: [
          { name: "v1", sizeGb: 10 },
          { name: "v2", sizeGb: 10 },
          { name: "v3", sizeGb: 10 },
        ],
      },
      "PUT",
    ),
  );
  expect(overVols.status).toBe(400);
  expect(await overVols.json()).toMatchObject({
    error: "invalid-field",
    field: "volumes",
  });

  // Valid multi-container + volume layout persists encrypted at rest, never returns plaintext secrets, and preserves secrets across edits.
  const secretPassword = "pg-super-secret-value-98765";
  const savedRes = await f.send(
    config,
    write(
      {
        revision: 0,
        runnerResources: {
          limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
          overrides: [],
        },
        extraContainers: [
          {
            name: "postgres",
            registryId: "dockerhub",
            image: {
              namespace: "library",
              name: "postgres",
              tag: "16-alpine",
              digest: pgDigest,
            },
            environment: {
              POSTGRES_USER: "ci",
              POSTGRES_PASSWORD: secretPassword,
            },
            cpuMillis: 1_000,
            memoryMiB: 2_048,
            readinessProbe: { type: "tcp", port: 5432 },
            volumeMounts: [
              { volumeName: "pgdata", mountPath: "/var/lib/postgresql/data" },
            ],
          },
        ],
        volumes: [{ name: "pgdata", sizeGb: 20 }],
      },
      "PUT",
    ),
  );
  expect(savedRes.status).toBe(200);
  const savedBodyText = await savedRes.text();
  expect(savedBodyText).not.toContain(secretPassword);
  expect(JSON.parse(savedBodyText)).toMatchObject({
    configuration: {
      revision: 1,
      extraContainers: [
        expect.objectContaining({
          name: "postgres",
          cpuMillis: 1_000,
          memoryMiB: 2_048,
          environmentKeys: ["POSTGRES_PASSWORD", "POSTGRES_USER"],
        }),
      ],
      volumes: [{ name: "pgdata", sizeGb: 20 }],
    },
  });

  // Raw SQLite row and audit operation row MUST NOT contain plaintext secret values.
  const rawRow = f.observe
    .query(
      "SELECT extra_containers_json AS json FROM pools WHERE pool_id = 'pool-b'",
    )
    .get() as { json: string };
  expect(rawRow.json).not.toContain(secretPassword);
  const storedContainers = JSON.parse(rawRow.json) as Array<{
    sealedEnvironment?: string;
    environment?: unknown;
  }>;
  expect(storedContainers[0]!.environment).toBeUndefined();
  expect(storedContainers[0]!.sealedEnvironment).toMatch(/^v1:/);
  const auditRows = f.observe
    .query(
      "SELECT target_json AS json FROM operations WHERE pool_id = 'pool-b' AND kind = 'pool-configuration'",
    )
    .all() as Array<{ json: string }>;
  for (const row of auditRows) {
    expect(row.json).not.toContain(secretPassword);
    expect(row.json).not.toContain("v1:");
  }

  // GET configuration and GET /v1/fleet never return plaintext sidecar secrets or ciphertexts.
  const headers = { Cookie: write(null).headers.Cookie };
  const getConfigText = await (await f.send(config, { headers })).text();
  expect(getConfigText).not.toContain(secretPassword);
  expect(getConfigText).not.toContain("v1:");
  const fleetText = await (await f.send("/v1/fleet", { headers })).text();
  expect(fleetText).not.toContain(secretPassword);
  expect(fleetText).not.toContain("v1:");

  // Editing container CPU/memory with keepEnvironmentKeys preserves the encrypted secret value without re-entering it.
  const editRes = await f.send(
    config,
    write(
      {
        revision: 1,
        extraContainers: [
          {
            name: "postgres",
            registryId: "dockerhub",
            image: {
              namespace: "library",
              name: "postgres",
              tag: "16-alpine",
              digest: pgDigest,
            },
            keepEnvironmentKeys: ["POSTGRES_PASSWORD"],
            environment: { POSTGRES_USER: "ci_rotated" },
            cpuMillis: 1_500,
            memoryMiB: 2_048,
            readinessProbe: { type: "tcp", port: 5432 },
            volumeMounts: [
              { volumeName: "pgdata", mountPath: "/var/lib/postgresql/data" },
            ],
          },
        ],
      },
      "PUT",
    ),
  );
  expect(editRes.status).toBe(200);
  expect(await editRes.text()).not.toContain(secretPassword);
  const updatedRow = f.observe
    .query(
      "SELECT extra_containers_json AS json FROM pools WHERE pool_id = 'pool-b'",
    )
    .get() as { json: string };
  expect(updatedRow.json).not.toContain(secretPassword);
  const updatedStored = JSON.parse(updatedRow.json) as Array<{
    sealedEnvironment: string;
  }>;
  const decrypted = await new SecretBox(
    f.parts.config.secretsKey,
  ).openContainerEnv("pool-b", "postgres", updatedStored[0]!.sealedEnvironment);
  expect(decrypted).toEqual({
    POSTGRES_PASSWORD: secretPassword,
    POSTGRES_USER: "ci_rotated",
  });
});

test("pool create and configuration routes reject multi-agent spawn > 1 while staying backward-compatible with legacy DB rows", async () => {
  const f = await fixture({ grants: "1234:admin:*", writes: true });
  await f.lease.step();
  seed(f.observe);
  // Simulate a legacy DB row that stored spawn > 1 in runner_resources_json.
  f.observe.run(
    "UPDATE pools SET runner_resources_json = ? WHERE pool_id = 'pool-b'",
    [
      JSON.stringify({
        spawn: 4,
        limits: { cpuMillis: 500, memoryMiB: 1_024, spawn: 4 },
        overrides: [],
      }),
    ],
  );
  const write = await sessionWithCsrf(f.send);
  const headers = { Cookie: write(null).headers.Cookie };

  // Existing legacy row still reads cleanly with spawn stripped.
  const cfgRes = await f.send("/v1/pools/pool-b/configuration", { headers });
  expect(cfgRes.status).toBe(200);
  const cfgBody = await cfgRes.json();
  expect(cfgBody.configuration.runnerResources).toEqual({
    limits: { cpuMillis: 500, memoryMiB: 1_024 },
    overrides: [],
  });

  // PUT rejects top-level spawn > 1, runnerResources.limits.spawn > 1, and extra container BUILDKITE_AGENT_SPAWN="2".
  const rejectTop = await f.send(
    "/v1/pools/pool-b/configuration",
    write(
      {
        revision: 0,
        spawn: 2,
        runnerResources: {
          limits: { cpuMillis: 500, memoryMiB: 1_024 },
          overrides: [],
        },
      },
      "PUT",
    ),
  );
  expect(rejectTop.status).toBe(400);
  expect(await rejectTop.json()).toMatchObject({
    error: "invalid-field",
    field: "spawn",
  });

  const rejectNested = await f.send(
    "/v1/pools/pool-b/configuration",
    write(
      {
        revision: 0,
        runnerResources: {
          limits: { cpuMillis: 500, memoryMiB: 1_024, agentSpawn: 3 },
          overrides: [],
        },
      },
      "PUT",
    ),
  );
  expect(rejectNested.status).toBe(400);
  expect(await rejectNested.json()).toMatchObject({
    error: "invalid-field",
    field: "runnerResources.limits.agentSpawn",
  });

  const rejectExtraEnv = await f.send(
    "/v1/pools/pool-b/configuration",
    write(
      {
        revision: 0,
        extraContainers: [
          {
            name: "sidecar",
            registryId: "dockerhub",
            image: {
              namespace: "library",
              name: "postgres",
              tag: "16-alpine",
              digest: `sha256:${"c".repeat(64)}`,
            },
            environment: { BUILDKITE_AGENT_SPAWN: "2" },
            cpuMillis: 500,
            memoryMiB: 1_024,
          },
        ],
      },
      "PUT",
    ),
  );
  expect(rejectExtraEnv.status).toBe(400);
  expect(await rejectExtraEnv.json()).toMatchObject({
    error: "invalid-field",
    field: "extraContainers[0].environment",
  });

  // POST /v1/pools rejects spawnCount > 1 with HTTP 400.
  const rejectCreate = await f.send(
    "/v1/pools",
    write({
      id: "pool-multi-spawn",
      spawnCount: 2,
      namePattern: "multi-%02d",
      clusterId: "11111111-1111-4111-8111-111111111111",
      queueId: "22222222-2222-4222-8222-222222222222",
      queueKey: "ci-multi",
      region: "DE",
      registryId: "1",
      agentToken: "bkua_fixture_token",
      image: {
        namespace: "jatmn",
        name: "runner",
        tag: "0.2.0",
        digest: `sha256:${"a".repeat(64)}`,
      },
      adminCeiling: 2,
    }),
  );
  expect(rejectCreate.status).toBe(400);
  expect(await rejectCreate.json()).toMatchObject({
    error: "invalid-field",
    field: "spawnCount",
  });
});

test("unknown Bunny account limits use the same trial ceiling fallback across Fleet, Alerts, Save, and Engine", async () => {
  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    setupFetch: async () => Response.json({}, { status: 403 }),
  });
  await f.lease.step();
  seed(f.observe);
  // Seed pool-b with 2 vCPU / 8 GiB (no active runners, so no app overview has been observed yet).
  f.observe.run(
    "UPDATE pools SET runner_resources_json = ? WHERE pool_id = 'pool-b'",
    [
      JSON.stringify({
        limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        overrides: [],
      }),
    ],
  );
  const write = await sessionWithCsrf(f.send);
  const headers = { Cookie: write(null).headers.Cookie };

  // Configuration, Fleet, and Alerts all agree on minimumPodResourceCeiling (1 vCPU / 4 GiB) and immediately flag pool-b BEFORE any scale-up.
  const cfg = await (
    await f.send("/v1/pools/pool-b/configuration", { headers })
  ).json();
  expect(cfg.podCeiling).toEqual(minimumPodResourceCeiling);

  const fleetRes = await (await f.send("/v1/pools/pool-b", { headers })).json();
  expect(fleetRes.pool.podCeiling).toEqual(minimumPodResourceCeiling);
  expect(fleetRes.pool.podLimitsExceeded?.length).toBeGreaterThan(0);

  const alertsRes = await (
    await f.send("/v1/alerts?pool=pool-b", { headers })
  ).json();
  expect(alertsRes.alerts).toContainEqual(
    expect.objectContaining({
      kind: "pod-limits-exceeded",
      poolId: "pool-b",
      severity: "critical",
    }),
  );
});

test("alert acknowledge and dismiss routes enforce CSRF, origin, and admin role end-to-end", async () => {
  const f = await fixture({ grants: "1234:admin:*,5678:manager:*" });
  await f.lease.step();
  seed(f.observe);
  f.providers.overview = async () => overview("unknown-pod");
  const adminWrite = await sessionWithCsrf(f.send);
  const cookie = adminWrite(null).headers.Cookie;

  // Trigger an open alert through GET /v1/alerts.
  const first = await (
    await f.send("/v1/alerts", { headers: { Cookie: cookie } })
  ).json();
  const unregistered = first.alerts.find(
    (a: { kind: string }) => a.kind === "unregistered-pod",
  );
  expect(unregistered).toMatchObject({ status: "open", poolId: "pool-a" });
  expect(first.openCount).toBeGreaterThanOrEqual(1);

  // Missing CSRF token or wrong Origin is rejected with 401.
  const noCsrf = await f.send("/v1/alerts/acknowledge", {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: "https://ci-admin.example.test",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ keys: [unregistered.key] }),
  });
  expect(noCsrf.status).toBe(401);

  const wrongOrigin = await f.send("/v1/alerts/acknowledge", {
    method: "POST",
    headers: {
      ...adminWrite({ keys: [unregistered.key] }, "POST").headers,
      Origin: "https://evil.example.test",
    },
    body: JSON.stringify({ keys: [unregistered.key] }),
  });
  expect(wrongOrigin.status).toBe(401);

  // Valid CSRF + admin session acknowledges and updates openCount immediately.
  const ackRes = await f.send(
    "/v1/alerts/acknowledge",
    adminWrite({ keys: [unregistered.key] }, "POST"),
  );
  expect(ackRes.status).toBe(200);
  const acked = await ackRes.json();
  expect(
    acked.alerts.find((a: { key: string }) => a.key === unregistered.key),
  ).toMatchObject({
    status: "acknowledged",
    acknowledgedBy: "octo",
  });
  expect(acked.openCount).toBe(first.openCount - 1);

  // Valid CSRF + admin session dismisses the alert, removing it from subsequent GET /v1/alerts.
  const dismissRes = await f.send(
    "/v1/alerts/dismiss",
    adminWrite({ keys: [unregistered.key] }, "POST"),
  );
  expect(dismissRes.status).toBe(200);
  const afterDismiss = await (
    await f.send("/v1/alerts", { headers: { Cookie: cookie } })
  ).json();
  expect(
    afterDismiss.alerts.some(
      (a: { key: string }) => a.key === unregistered.key,
    ),
  ).toBe(false);
});

test("fleet limits with global policy access and scoped status omit account totals", async () => {
  const { send, edit, callback, observe } = await accessFixture();
  seed(observe);
  await callback(321);
  await edit({
    action: "permission",
    name: "Policy",
    capabilities: ["view-policy"],
  });
  await edit({
    action: "permission",
    name: "Status",
    capabilities: ["view-status"],
  });
  await edit({
    action: "approve",
    id: 321,
    grants: [
      { role: "Policy", pool: "*" },
      { role: "Status", pool: "pool-a" },
    ],
  });
  const headers = { Cookie: await signIn(send) };
  const session = await (await send("/v1/session", { headers })).json();
  expect(session.capabilities.installation).toContain("view-policy");
  const fleet = await (await send("/v1/fleet", { headers })).json();
  expect(fleet.access.pools).toEqual(["pool-a"]);
  expect(fleet.limits.account).toBeUndefined();
});

test("fleet limits reuse inventory, count packed runners and scope account usage", async () => {
  for (const grants of ["1234:read-only:*", "1234:read-only:pool-a"]) {
    const f = await fixture({ grants, maxReplicasPerAppPerRegion: 5 });
    await f.lease.step();
    seed(f.observe);
    f.observe.run(
      `UPDATE runners SET planned_region = 'SG', resource_limits_json = '{"containersPerPod":2,"replicas":4}'`,
    );
    f.observe
      .run(`INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, application_quota,
      actor_type, actor_id, changed_at) VALUES ('fleet', '*', 1, 10, 2, 'github', '1234', 1)`);
    f.providers.overview = async (appId) => {
      if (appId === "app-a") return { ...overview(), activeInstances: 4 };
      const de = overview("pod-2").regions[0]!;
      return {
        ...overview(),
        activeInstances: 2,
        regions: [de, { ...overview("pod-3").regions[0]!, region: "NY" }],
      };
    };
    f.observe
      .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
      VALUES ('runner-b', 'pool-a', 2, 'ci-02', 'app-b', 'sha256:fixture', 'ready', 'request-b', 1)`);
    f.observe
      .run(`INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling,
      actor_type, actor_id, changed_at) VALUES ('pool', 'pool-a', 1, 8, 'github', '1234', 1)`);
    f.created.push(
      { id: "app-a", name: "ci-01", status: "active" },
      { id: "app-b", name: "ci-02", status: "active" },
      { id: "other", name: "private-app", status: "active" },
    );
    const list = spyOn(f.parts.bunny, "listApps");
    await f.checkInventoryAtStartup();
    const headers = { Cookie: await signIn(f.send) };
    const fleet = await (await f.send("/v1/fleet", { headers })).json();
    expect(list).toHaveBeenCalledTimes(1);
    expect(f.calls.overview).toBe(2);
    expect(fleet.limits.maxReplicasPerAppPerRegion).toBe(5);
    expect(fleet.pools[0]).toMatchObject({
      occupiedRunners: 9,
      limitingPolicy: "adminCeiling",
      runners: [
        { plannedRegion: "SG", replicasByRegion: [{ region: "DE", count: 4 }] },
        {
          replicasByRegion: [
            { region: "DE", count: 1 },
            { region: "NY", count: 1 },
          ],
        },
      ],
    });
    expect(JSON.stringify(fleet)).not.toContain("private-app");
    if (grants.endsWith("*")) {
      expect(fleet.limits.account).toMatchObject({
        fleetCeiling: 10,
        applicationQuota: 2,
        inventory: { count: 3 },
      });
      f.parts.bunny.listApps = async () => {
        throw new ProviderError("forbidden", 403);
      };
      await f.checkInventoryAtStartup();
      const failed = await (await f.send("/v1/fleet", { headers })).json();
      expect(failed.limits.account.inventory).toBeNull();
    } else expect(fleet.limits.account).toBeUndefined();
  }
});

test("GET /v1/fleet includes each pool's scalingMode and effectiveOperatingMaximum from capacity_policy", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.lease.step();
  seed(f.observe);
  f.observe.run(
    `INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, operating_maximum, scaling_json,
      actor_type, actor_id, changed_at) VALUES
      ('pool', 'pool-a', 1, 5, 3, ?, 'github', '1234', 1),
      ('pool', 'pool-b', 1, 4, 0, NULL, 'github', '1234', 1)`,
    [
      JSON.stringify({
        mode: "queue",
        busyTarget: 3,
        poolIdleMinutes: 2,
        shutdownQuietMinutes: 10,
        runnerRefreshMinutes: null,
      }),
    ],
  );
  const write = await sessionWithCsrf(f.send);
  const cookie = write(null).headers.Cookie;
  const fleet = await (
    await f.send("/v1/fleet", { headers: { Cookie: cookie } })
  ).json();
  expect(fleet.pools).toContainEqual(
    expect.objectContaining({
      id: "pool-a",
      scalingMode: "queue",
      effectiveOperatingMaximum: 3,
    }),
  );
  expect(fleet.pools).toContainEqual(
    expect.objectContaining({
      id: "pool-b",
      scalingMode: null,
      effectiveOperatingMaximum: 0,
    }),
  );
});

test("Bunny scope checks isolate keys and refresh every time, but warn only on changes or recurrence", async () => {
  const events: Array<{
    event: string;
    detail?: Record<string, string | number> | undefined;
  }> = [];
  const f = await fixture({
    grants: "1234:admin:*",
    log: (event, detail) => events.push({ event, detail }),
  });
  f.parts.config.bunnyZones = {
    dns: { accessKey: "fixture-dns", zoneId: "1" },
    pull: { accessKey: "fixture-pull", zoneId: "2" },
  };
  const calls: string[] = [];
  let scoped = false;
  let pullDenied = false;
  const client = new BunnyClient({
    accessKey: "fixture-manager",
    fetch: async (url, init) => {
      const key = new Headers(init.headers).get("AccessKey");
      calls.push(`${init.method} ${key} ${url.pathname}`);
      const allowed =
        (!pullDenied && url.pathname === "/pullzone/2") ||
        (scoped
          ? url.pathname === "/dnszone/1"
          : url.pathname === "/pullzone" ||
            (key === "fixture-dns" && url.pathname === "/mc/apps"));
      return Response.json(
        { body: "fixture-private" },
        { status: allowed ? 200 : 403 },
      );
    },
  });
  f.parts.bunny.checkKeyScopes = client.checkKeyScopes.bind(client);
  await f.checkInventoryAtStartup();
  expect(calls.sort()).toEqual([
    "GET fixture-dns /dnszone/1",
    "GET fixture-dns /mc/apps",
    "GET fixture-manager /dnszone",
    "GET fixture-manager /pullzone",
    "GET fixture-pull /mc/apps",
    "GET fixture-pull /pullzone/2",
  ]);
  expect(events).toContainEqual(
    expect.objectContaining({
      event: "bunny-permissions-over-broad",
      detail: expect.objectContaining({
        checks: "listPullZones,dnsApps",
        message: expect.stringContaining("BUNNY_API_KEY, BUNNY_DNS_API_KEY"),
      }),
    }),
  );
  await f.lease.step();
  const headers = { Cookie: await signIn(f.send) };
  const policy = async (refresh = "") =>
    (await (await f.send("/v1/policies/fleet" + refresh, { headers })).json())
      .bunnyPermissions;
  const initial = await policy();
  expect(initial.missingPermissions).toEqual(["DnsZone.Read"]);
  expect(initial.checks.slice(4)).toMatchObject([
    { id: "listDnsZones", status: "ok" },
    { id: "listPullZones", status: "over-broad" },
    { id: "getDnsZone", status: "missing-permission" },
    { id: "dnsApps", status: "over-broad" },
    { id: "getPullZone", status: "ok" },
    { id: "pullApps", status: "ok" },
  ]);
  expect(JSON.stringify([initial, events])).not.toContain("fixture-");
  const breadthWarnings = () =>
    events.filter((e) => e.event === "bunny-permissions-over-broad");
  await policy("?checkPermissions=1");
  expect(breadthWarnings()).toHaveLength(1);
  const zoneGuide = "docs/bunny-api-key.md#optional-custom-domain-keys";
  expect(events).toContainEqual({
    event: "bunny-permissions-missing",
    detail: {
      level: "warn",
      missing: "DnsZone.Read",
      runbook: zoneGuide,
      message: expect.stringContaining("BUNNY_DNS_API_KEY"),
    },
  });
  scoped = true;
  const fixed = await policy("?checkPermissions=1");
  expect(fixed.missingPermissions).toEqual([]);
  expect(
    fixed.checks.slice(4).map((c: { status: string }) => c.status),
  ).toEqual(Array(6).fill("ok"));
  pullDenied = true;
  expect((await policy("?checkPermissions=1")).missingPermissions).toEqual([
    "PullZone.Read",
  ]);
  expect(events).toContainEqual({
    event: "bunny-permissions-missing",
    detail: {
      level: "warn",
      missing: "PullZone.Read",
      runbook: zoneGuide,
      message: expect.stringContaining("BUNNY_PULLZONE_API_KEY"),
    },
  });
  pullDenied = false;
  scoped = false;
  expect((await policy("?checkPermissions=1")).missingPermissions).toEqual([
    "DnsZone.Read",
  ]);
  expect(breadthWarnings()).toHaveLength(2);
  const global = new BunnyClient({
    accessKey: "fixture-manager",
    fetch: async () => new Response(null, { status: 200 }),
  });
  f.parts.bunny.checkKeyScopes = global.checkKeyScopes.bind(global);
  const all = await policy("?checkPermissions=1");
  expect(breadthWarnings()).toHaveLength(3);
  expect(breadthWarnings().at(-1)?.detail?.message).toContain(
    "BUNNY_API_KEY, BUNNY_DNS_API_KEY, BUNNY_PULLZONE_API_KEY",
  );
  expect(JSON.stringify([all, events])).not.toContain("fixture-");
});

test("startup Bunny permission probe logs missing Statistics with runbook, exposes Settings health check, alerts installation viewers, and clears after re-check", async () => {
  const events: Array<{
    event: string;
    detail?: Record<string, string | number> | undefined;
  }> = [];
  const f = await fixture({
    grants: "1234:admin:*",
    log: (event, detail) => events.push({ event, detail }),
  });
  let statsForbidden = true;
  f.parts.bunny.listApps = async () => [
    { id: "app-1", name: "ci-01", status: "active" },
  ];
  f.parts.bunny.getApp = async (appId) => ({
    id: appId,
    name: "ci-01",
    status: "active",
    containers: [],
  });
  f.parts.bunny.getCharts = async () => {
    if (statsForbidden)
      throw new ProviderError(
        "forbidden",
        403,
        undefined,
        "scopedApiKey.forbidden",
      );
    return {
      instances: [],
      cpuPercent: [],
      ramBytes: [],
      trafficBytes: [],
      ephemeralStorageBytes: [],
      ephemeralStorageLimitBytes: [],
      volumeCapacity: [],
      releases: [],
    };
  };
  f.parts.bunny.getSummary = async () => {
    if (statsForbidden)
      throw new ProviderError(
        "forbidden",
        403,
        undefined,
        "scopedApiKey.forbidden",
      );
    return { monthlyCost: 1.25 };
  };

  await f.checkInventoryAtStartup();
  expect(events).toContainEqual({
    event: "bunny-permissions-missing",
    detail: {
      level: "warn",
      missing: "Statistics",
      runbook: "docs/managed-deployment.md#rotating-a-bunny-scoped-api-key",
      message: expect.stringContaining(
        "docs/managed-deployment.md#rotating-a-bunny-scoped-api-key",
      ),
    },
  });

  await f.lease.step();
  const adminCookie = await signIn(f.send);
  const policyRes = await f.send("/v1/policies/fleet", {
    headers: { Cookie: adminCookie },
  });
  expect(policyRes.status).toBe(200);
  expect((await policyRes.json()).bunnyPermissions).toMatchObject({
    probedAppId: "app-1",
    missingPermissions: ["Statistics"],
    checks: [
      { id: "listApps", permission: "Read", status: "ok" },
      { id: "getApp", permission: "Read", status: "ok" },
      {
        id: "getCharts",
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
        permission: "Statistics",
        status: "missing-permission",
        failure: {
          kind: "forbidden",
          status: 403,
          providerCode: "scopedApiKey.forbidden",
        },
      },
    ],
  });

  const alertsRes = await f.send("/v1/alerts", {
    headers: { Cookie: adminCookie },
  });
  expect(alertsRes.status).toBe(200);
  expect((await alertsRes.json()).alerts).toContainEqual(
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

  // Single-pool viewer does not see fleet-only permission alerts and gets 403 on installation fleet policy.
  const poolViewer = await fixture({ grants: "1234:read-only:pool-a" });
  poolViewer.parts.bunny.listApps = async () => [
    { id: "app-1", name: "ci-01", status: "active" },
  ];
  poolViewer.parts.bunny.getApp = async (appId) => ({
    id: appId,
    name: "ci-01",
    status: "active",
    containers: [],
  });
  poolViewer.parts.bunny.getCharts = async () => {
    throw new ProviderError(
      "forbidden",
      403,
      undefined,
      "scopedApiKey.forbidden",
    );
  };
  poolViewer.parts.bunny.getSummary = async () => {
    throw new ProviderError(
      "forbidden",
      403,
      undefined,
      "scopedApiKey.forbidden",
    );
  };
  await poolViewer.checkInventoryAtStartup();
  await poolViewer.lease.step();
  const poolCookie = await signIn(poolViewer.send);
  const poolAlerts = await (
    await poolViewer.send("/v1/alerts", { headers: { Cookie: poolCookie } })
  ).json();
  expect(
    poolAlerts.alerts.some(
      (a: { kind: string }) => a.kind === "bunny-statistics-permission-missing",
    ),
  ).toBe(false);
  expect(
    (
      await poolViewer.send("/v1/policies/fleet", {
        headers: { Cookie: poolCookie },
      })
    ).status,
  ).toBe(403);

  // After rotating the Bunny key, clicking Re-check permissions updates Settings health and resolves the alert.
  statsForbidden = false;
  const recheckRes = await f.send("/v1/policies/fleet?checkPermissions=1", {
    headers: { Cookie: adminCookie },
  });
  expect(recheckRes.status).toBe(200);
  expect((await recheckRes.json()).bunnyPermissions).toMatchObject({
    probedAppId: "app-1",
    missingPermissions: [],
    checks: [
      { id: "listApps", status: "ok" },
      { id: "getApp", status: "ok" },
      { id: "getCharts", status: "ok" },
      { id: "getSummary", status: "ok" },
    ],
  });
  const afterRecheck = await (
    await f.send("/v1/alerts", { headers: { Cookie: adminCookie } })
  ).json();
  expect(
    afterRecheck.alerts.some(
      (a: { kind: string }) => a.kind === "bunny-statistics-permission-missing",
    ),
  ).toBe(false);
  expect(afterRecheck.resolved).toContainEqual(
    expect.objectContaining({
      kind: "bunny-statistics-permission-missing",
      status: "resolved",
    }),
  );
});

test("zero-app startup skips per-app probes, live 403 collection raises the specific Statistics alert (keeping transient errors), and live 200 clears it", async () => {
  const events: Array<{
    event: string;
    detail?: Record<string, string | number> | undefined;
  }> = [];
  const f = await fixture({
    grants: "1234:admin:*",
    log: (event, detail) => events.push({ event, detail }),
  });
  f.parts.bunny.listApps = async () => [];
  await f.checkInventoryAtStartup();
  await f.lease.step();
  const cookie = await signIn(f.send);

  // Zero-app account: no false alarm at startup.
  const initialPolicy = await (
    await f.send("/v1/policies/fleet", { headers: { Cookie: cookie } })
  ).json();
  expect(initialPolicy.bunnyPermissions).toMatchObject({
    probedAppId: null,
    missingPermissions: [],
    checks: [
      { id: "listApps", status: "ok" },
      { id: "getApp", status: "skipped" },
      { id: "getCharts", status: "skipped" },
      { id: "getSummary", status: "skipped" },
    ],
  });
  const initialAlerts = await (
    await f.send("/v1/alerts", { headers: { Cookie: cookie } })
  ).json();
  expect(
    initialAlerts.alerts.some(
      (a: { kind: string }) => a.kind === "bunny-statistics-permission-missing",
    ),
  ).toBe(false);

  // Seed two pools: pool-a hits 403 forbidden on charts/summary, pool-b hits 503 unavailable on charts.
  seed(f.observe);
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
    VALUES ('runner-b', 'pool-b', 1, 'ci-02', 'app-b', 'sha256:fixture', 'ready', 'req-b', 1)`);

  let forbiddenA = true;
  f.parts.bunny.getCharts = async (appId) => {
    if (appId === "app-a" && forbiddenA)
      throw new ProviderError(
        "forbidden",
        403,
        undefined,
        "scopedApiKey.forbidden",
      );
    if (appId === "app-b" && forbiddenA)
      throw new ProviderError("unavailable", 503);
    return {
      instances: [],
      cpuPercent: [],
      ramBytes: [],
      trafficBytes: [],
      ephemeralStorageBytes: [],
      ephemeralStorageLimitBytes: [],
      volumeCapacity: [],
      releases: [],
    };
  };
  f.parts.bunny.getSummary = async (appId) => {
    if (appId === "app-a" && forbiddenA)
      throw new ProviderError(
        "forbidden",
        403,
        undefined,
        "scopedApiKey.forbidden",
      );
    return { monthlyCost: 1.0 };
  };

  await f.loop.pass();
  await f.loop.stop();

  const duringForbidden = await (
    await f.send("/v1/alerts", { headers: { Cookie: cookie } })
  ).json();
  expect(duringForbidden.alerts).toContainEqual(
    expect.objectContaining({
      kind: "bunny-statistics-permission-missing",
      severity: "warning",
      link: "#/settings",
    }),
  );
  // pool-a's generic collection warnings are suppressed; pool-b's transient 503 metrics warning still appears.
  expect(
    duringForbidden.alerts.some(
      (a: { kind: string; poolId?: string }) =>
        (a.kind === "metrics-collection-unavailable" ||
          a.kind === "cost-collection-unavailable") &&
        a.poolId === "pool-a",
    ),
  ).toBe(false);
  expect(duringForbidden.alerts).toContainEqual(
    expect.objectContaining({
      kind: "metrics-collection-unavailable",
      poolId: "pool-b",
    }),
  );
  const policyDuringForbidden = await (
    await f.send("/v1/policies/fleet", { headers: { Cookie: cookie } })
  ).json();
  expect(policyDuringForbidden.bunnyPermissions.missingPermissions).toEqual([
    "Statistics",
  ]);
  expect(events).toContainEqual(
    expect.objectContaining({ event: "bunny-permissions-missing" }),
  );

  // Live 200 metrics recovery clears the stale missing-permission flag and resolves the alert.
  forbiddenA = false;
  const f2 = await fixture({ grants: "1234:admin:*" });
  await f2.lease.step();
  seed(f2.observe);
  let statsBlocked = true;
  f2.parts.bunny.getCharts = async () => {
    if (statsBlocked)
      throw new ProviderError(
        "forbidden",
        403,
        undefined,
        "scopedApiKey.forbidden",
      );
    return {
      instances: [],
      cpuPercent: [],
      ramBytes: [],
      trafficBytes: [],
      ephemeralStorageBytes: [],
      ephemeralStorageLimitBytes: [],
      volumeCapacity: [],
      releases: [],
    };
  };
  f2.parts.bunny.getSummary = async () => {
    if (statsBlocked)
      throw new ProviderError(
        "forbidden",
        403,
        undefined,
        "scopedApiKey.forbidden",
      );
    return { monthlyCost: 1.0 };
  };
  const cookie2 = await signIn(f2.send);
  await f2.loop.pass();
  // Wait for background metrics/cost jobs to settle without permanently stopping the loop.
  await Bun.sleep(20);
  expect(
    (
      await (
        await f2.send("/v1/policies/fleet", { headers: { Cookie: cookie2 } })
      ).json()
    ).bunnyPermissions.missingPermissions,
  ).toEqual(["Statistics"]);
  statsBlocked = false;
  await f2.loop.pass();
  await f2.loop.stop();
  expect(
    (
      await (
        await f2.send("/v1/policies/fleet", { headers: { Cookie: cookie2 } })
      ).json()
    ).bunnyPermissions.missingPermissions,
  ).toEqual([]);
  const recoveredAlerts = await (
    await f2.send("/v1/alerts", { headers: { Cookie: cookie2 } })
  ).json();
  expect(
    recoveredAlerts.alerts.some(
      (a: { kind: string }) => a.kind === "bunny-statistics-permission-missing",
    ),
  ).toBe(false);
});

test("manager wires sliding session timeouts and rejects invalid session env vars with exit 64", async () => {
  const f = await fixture();
  const custom = createManager({
    ...f.parts,
    config: {
      ...f.parts.config,
      sessionIdleTimeoutSeconds: 7_200,
      sessionMaxLifetimeSeconds: 14_400,
    },
  });
  await custom.lease.step();
  seed(f.observe);
  const send = (path: string, init: RequestInit = {}) =>
    custom.app(
      new Request(`http://10.0.0.5:3000${path}`, {
        ...init,
        headers: {
          Host: "ci-admin.example.test",
          ...(init.headers as Record<string, string> | undefined),
        },
      }),
      "203.0.113.1",
    );
  const session = await signIn(send);

  // Advance 5400s (> 1h throttle, < 7200s idle): /v1/fleet slides the DB session, then /v1/session refreshes the cookie.
  f.advance(5_400_000);
  expect(
    (await send("/v1/fleet", { headers: { Cookie: session } })).status,
  ).toBe(200);
  const refreshed = await send("/v1/session", { headers: { Cookie: session } });
  expect(refreshed.status).toBe(200);
  expect(refreshed.headers.get("Cache-Control")).toBe("private, no-store");
  expect(
    refreshed.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-bk-bunny-session=")),
  ).toContain("Max-Age=7200");

  // Past the initial 7200s idle window (now at 9000s, right at the 1h throttle boundary), the slid session is still valid.
  f.advance(3_600_000);
  const atThrottle = await send("/v1/session", {
    headers: { Cookie: session },
  });
  expect(atThrottle.status).toBe(200);
  expect(
    atThrottle.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-bk-bunny-session=")),
  ).toContain("Max-Age=3600");

  // One second past the 1h throttle boundary (now at 9001s), the session slides up to the 14400s absolute cap.
  f.advance(1_000);
  const pastInitialIdle = await send("/v1/session", {
    headers: { Cookie: session },
  });
  expect(pastInitialIdle.status).toBe(200);
  expect(
    pastInitialIdle.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-bk-bunny-session=")),
  ).toContain("Max-Age=5399");

  // At the 14400s absolute lifetime cap, the session expires even with activity.
  f.advance(5_399_000);
  expect(
    (await send("/v1/session", { headers: { Cookie: session } })).status,
  ).toBe(401);
  await custom.lease.stop();

  const baseEnv: Record<string, string> = {
    PUBLIC_URL: "https://ci-admin.example.test",
    GITHUB_CLIENT_ID: "fixture-client",
    GITHUB_CLIENT_SECRET: "fixture-secret",
    SESSION_KEY: Buffer.alloc(32, 1).toString("base64url"),
    SECRETS_KEY: Buffer.alloc(32, 2).toString("base64url"),
    BK_BUNNY_GRANTS: "1234:admin:*",
    BUNNY_API_KEY: "fixture-bunny-key",
    BUILDKITE_API_TOKEN: "fixture-buildkite-token",
    BUILDKITE_ORG: "example-org",
    BUNNY_DATABASE_URL: "libsql://example.test",
    BUNNY_DATABASE_AUTH_TOKEN: "fixture-db-token",
    BK_BUNNY_WRITES: "off",
  };
  for (const [name, badValue] of [
    ["SESSION_IDLE_TIMEOUT_SECONDS", "60"],
    ["SESSION_MAX_LIFETIME_SECONDS", "60"],
  ] as const) {
    const result = Bun.spawnSync({
      cmd: [
        process.execPath,
        "run",
        new URL("./main.ts", import.meta.url).pathname,
      ],
      env: { ...baseEnv, [name]: badValue },
      stderr: "pipe",
      stdout: "pipe",
    });
    expect(result.exitCode).toBe(64);
    expect(result.stderr.toString()).toContain(name);
    expect(result.stderr.toString()).not.toContain(badValue);
  }
});

test("GET /v1/fleet combines pools, control facts, capacity, and archived pools into one runBatch round trip and emits Server-Timing + fleet-request log", async () => {
  const logged: Array<{
    event: string;
    detail?: Record<string, string | number> | undefined;
  }> = [];
  const f = await fixture({
    grants: "1234:admin:*",
    log: (event, detail) => logged.push({ event, detail }),
  });
  await f.lease.step();
  seed(f.observe);
  const session = await signIn(f.send);

  let batchCalls = 0;
  let listPoolsCalls = 0;
  const origRunBatch = f.parts.store.runBatch;
  const origListPools = f.parts.store.listPools;
  f.parts.store.runBatch = (statements) => {
    batchCalls++;
    return origRunBatch(statements);
  };
  f.parts.store.listPools = (selection) => {
    listPoolsCalls++;
    return origListPools(selection);
  };

  const response = await f.send("/v1/fleet", { headers: { Cookie: session } });
  expect(response.status).toBe(200);
  expect(batchCalls).toBe(1);
  expect(listPoolsCalls).toBe(0);
  const serverTiming = response.headers.get("Server-Timing") ?? "";
  expect(serverTiming).toContain("auth;dur=");
  expect(serverTiming).toContain("store;dur=");
  expect(serverTiming).toContain("total;dur=");
  expect(logged).toContainEqual(
    expect.objectContaining({
      event: "fleet-request",
      detail: expect.objectContaining({
        path: "/v1/fleet",
        status: 200,
        outcome: "ok",
        durationMs: expect.any(Number),
        eventLoopLagMs: expect.any(Number),
      }),
    }),
  );
});

test("stalled Buildkite or Bunny reads serve last-good stale snapshot with age and deduplicate background refresh per queue", async () => {
  const f = await fixture({ grants: "1234:read-only:*" });
  await f.lease.step();
  seed(f.observe);
  const session = await signIn(f.send);
  const getFleet = () => f.send("/v1/fleet", { headers: { Cookie: session } });

  // 1. First read populates the last-good observation per pool and queue.
  const first = await getFleet();
  expect(first.status).toBe(200);
  const firstBody = await first.json();
  expect(firstBody.pools[0].status).toBe("observed");
  expect(firstBody.pools[0].observationStale).toBeUndefined();
  const initialObservedAt = firstBody.pools[0].lastObservedAt;
  expect(f.calls.agents).toBe(1);

  // 2. Advance past maxAgeMs and stall both Bunny and Buildkite:
  //    must answer promptly with last-good stale snapshot (marked stale + age) and deduplicate ONE refresh per queue.
  f.advance(25_000);
  const stalledAgents =
    Promise.withResolvers<ReturnType<typeof registration>[]>();
  const stalledOverview = Promise.withResolvers<ReturnType<typeof overview>>();
  f.providers.agents = () => stalledAgents.promise;
  f.providers.overview = () => stalledOverview.promise;

  const t0 = performance.now();
  const [staleA, staleB] = await Promise.all([getFleet(), getFleet()]);
  expect(performance.now() - t0).toBeLessThan(1_000);
  expect(staleA.status).toBe(200);
  expect(staleB.status).toBe(200);
  const staleBody = await staleA.json();
  expect(staleBody.pools[0].status).toBe("observed");
  expect(staleBody.pools[0].observationStale).toEqual({
    observedAt: initialObservedAt,
    ageMs: 25_000,
    refreshing: true,
  });
  expect(staleBody.pools[0].queueAgents).toHaveLength(1);
  // Two concurrent requests share ONE in-flight background queue refresh (1 initial + 1 refresh = 2).
  expect(f.calls.agents).toBe(2);

  // Release stalled promises cleanly.
  stalledAgents.resolve([registration()]);
  stalledOverview.resolve(overview());
});

test("sign-in callback warms the observation cache so the first Fleet load after login hits warm cache", async () => {
  const f = await fixture({
    warmObservations: true,
    grants: "1234:read-only:pool-a",
  });
  await f.lease.step();
  seed(f.observe);

  // Sign-in triggers background observation warmup for granted pools.
  const session = await signIn(f.send);
  await Bun.sleep(15);
  expect(f.calls.agents).toBe(1);
  expect(f.calls.overview).toBe(1);

  // First /v1/fleet after sign-in hits the warm cache without extra provider calls.
  const res = await f.send("/v1/fleet", { headers: { Cookie: session } });
  expect(res.status).toBe(200);
  expect((await res.json()).pools[0].status).toBe("observed");
  expect(f.calls.agents).toBe(1);
  expect(f.calls.overview).toBe(1);
});

test("surfaces pool-level providerAuthErrors on Bunny and Buildkite 401/403 without leaking secrets", async () => {
  const f = await fixture({ grants: "1234:read-only:pool-a" });
  await f.lease.step();
  seed(f.observe);
  const session = await signIn(f.send);

  f.providers.overview = async () => {
    throw new ProviderError("unauthorized", 401);
  };
  f.providers.agents = async () => {
    throw new ProviderError("forbidden", 403);
  };
  const res = await f.send("/v1/fleet", { headers: { Cookie: session } });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.pools[0].providerAuthErrors).toEqual([
    { provider: "bunny", status: 401 },
    { provider: "buildkite", status: 403 },
  ]);

  // Recovery clears providerAuthErrors.
  f.advance(10_000);
  f.providers.overview = async () => overview();
  f.providers.agents = async () => [registration()];
  const recovered = await (
    await f.send("/v1/fleet", { headers: { Cookie: session } })
  ).json();
  expect(recovered.pools[0].providerAuthErrors).toBeUndefined();
});

test("isolates period job count query failures so GET /v1/fleet still succeeds with jobsRun null", async () => {
  const logged: Array<{
    event: string;
    detail?: Record<string, string | number> | undefined;
  }> = [];
  const f = await fixture({
    grants: "1234:admin:*",
    log: (event, detail) => logged.push({ event, detail }),
  });
  await f.lease.step();
  seed(f.observe);
  const session = await signIn(f.send);

  const origRunBatch = f.parts.store.runBatch;
  f.parts.store.runBatch = (statements) => {
    if (statements.some((s) => s.sql.includes("FROM analytics_jobs"))) {
      return Promise.reject(new Error("analytics_jobs corrupted"));
    }
    return origRunBatch(statements);
  };

  const res = await f.send("/v1/fleet?period=24h", {
    headers: { Cookie: session },
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.pools.length).toBeGreaterThan(0);
  expect(body.totals.jobsRun).toBeNull();
  expect(body.pools[0].jobs.jobsRun).toBeNull();
  expect(logged).toContainEqual(
    expect.objectContaining({
      event: "fleet-period-jobs-unavailable",
    }),
  );
});

test("remote builder validates endpoints and credential keys, seals at rest, preserves on edit, clears cleanly, and injects env into createRunnerApp", async () => {
  const logged: Array<{
    event: string;
    detail?: Record<string, string | number> | undefined;
  }> = [];
  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    log: (event, detail) => logged.push({ event, detail }),
    setupFetch: async (url) => {
      if (url.pathname.endsWith("/mc/limits")) {
        return Response.json({
          maxCpuMilliCoresPerPod: 8_000,
          maxMemoryBytesPerPod: 32 * 2 ** 30,
        });
      }
      return Response.json({}, { status: 404 });
    },
  });
  const capturedCreateRequests: Array<
    Parameters<typeof f.parts.bunnyWrite.createRunnerApp>[0]
  > = [];
  const origCreate = f.parts.bunnyWrite.createRunnerApp;
  f.parts.bunnyWrite.createRunnerApp = async (request) => {
    capturedCreateRequests.push(request);
    return origCreate(request);
  };

  await f.lease.step();
  seed(f.observe);
  // Seed valid encrypted agent token, pinned image, non-overlapping name pattern, and capacity policies so pool-b can scale up via pump.
  const box = new SecretBox(f.parts.config.secretsKey);
  const sealedToken = await box.seal("pool-b", "bk-agent-secret-token");
  f.observe.run(
    `UPDATE pools
       SET encrypted_agent_token = ?, name_pattern = 'bk-%02d',
           image_namespace = 'jatmn', image_name = 'runner', image_digest = ?
     WHERE pool_id = 'pool-b'`,
    [sealedToken, `sha256:${"a".repeat(64)}`],
  );
  f.observe.run(
    `INSERT INTO capacity_policy (scope_kind, scope_id, revision, application_quota, admin_ceiling, actor_type, actor_id, changed_at)
     VALUES ('fleet', '*', 1, 10, 10, 'github', '1234', 1000)`,
  );
  f.observe.run(
    `INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, operating_maximum, actor_type, actor_id, changed_at)
     VALUES ('pool', 'pool-b', 1, 2, 2, 'github', '1234', 1000)`,
  );

  const write = await sessionWithCsrf(f.send);
  const headers = { Cookie: write(null).headers.Cookie };
  const config = "/v1/pools/pool-b/configuration";

  // Reject malformed endpoints, embedded credentials, control chars, shell metachars, and disallowed env keys with 400 invalid-remote-builder.
  for (const badPayload of [
    { buildkitHost: "tcp://user:pass@buildkit.internal:1234" },
    { dockerHost: "   " },
    { buildkitHost: "unix:///var/run/docker.sock" },
    { buildkitHost: "tls://buildkit.internal:1234\nFOO=bar" },
    { buildkitHost: "tls://buildkit.internal:1234;whoami" },
    {
      buildkitHost: "tls://buildkit.internal:1234",
      credentials: { BUILDKITE_AGENT_TOKEN: "override" },
    },
    {
      buildkitHost: "tls://buildkit.internal:1234",
      credentials: { PATH: "/tmp/evil" },
    },
    {
      buildkitHost: "tls://buildkit.internal:1234",
      credentials: { LD_PRELOAD: "/tmp/evil.so" },
    },
    {
      buildkitHost: "tls://buildkit.internal:1234",
      credentials: { DOCKER_HOST: "tcp://evil:2375" },
    },
    { credentials: { BUILDKIT_AUTH_TOKEN: "no-endpoint" } },
  ]) {
    const res = await f.send(
      config,
      write({ revision: 0, remoteBuilder: badPayload }, "PUT"),
    );
    expect(res.status, `should reject ${JSON.stringify(badPayload)}`).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid-remote-builder" });
  }

  // Save valid remote builder with write-only credentials.
  const secretKey =
    "-----BEGIN PRIVATE KEY-----\nTOP-SECRET-BUILDKIT-KEY-42\n-----END PRIVATE KEY-----";
  const secretCert =
    "-----BEGIN CERTIFICATE-----\nBUILDKIT-CLIENT-CERT-42\n-----END CERTIFICATE-----";
  const saveRes = await f.send(
    config,
    write(
      {
        revision: 0,
        remoteBuilder: {
          dockerHost: "tcp://docker-builder.internal:2376",
          buildkitHost: "tls://buildkit.internal:1234",
          credentials: {
            BUILDKIT_TLS_KEY: secretKey,
            BUILDKIT_TLS_CERT: secretCert,
            DOCKER_TLS_VERIFY: "1",
          },
        },
      },
      "PUT",
    ),
  );
  expect(saveRes.status).toBe(200);
  const saveText = await saveRes.text();
  expect(saveText).not.toContain("TOP-SECRET-BUILDKIT-KEY-42");
  expect(saveText).not.toContain("BUILDKIT-CLIENT-CERT-42");
  expect(saveText).not.toContain("v1:");
  expect(JSON.parse(saveText)).toMatchObject({
    configuration: {
      revision: 1,
      remoteBuilder: {
        dockerHost: "tcp://docker-builder.internal:2376",
        buildkitHost: "tls://buildkit.internal:1234",
        credentialsConfigured: true,
        credentialKeys: [
          "BUILDKIT_TLS_CERT",
          "BUILDKIT_TLS_KEY",
          "DOCKER_TLS_VERIFY",
        ],
      },
    },
  });

  // Raw DB column remote_builder_json stores sealed ciphertext and NEVER plaintext credentials.
  const rawRow = f.observe
    .query(
      "SELECT remote_builder_json AS json FROM pools WHERE pool_id = 'pool-b'",
    )
    .get() as { json: string };
  expect(rawRow.json).not.toContain("TOP-SECRET-BUILDKIT-KEY-42");
  expect(rawRow.json).not.toContain("BUILDKIT-CLIENT-CERT-42");
  const storedBuilder = JSON.parse(rawRow.json) as {
    sealedCredentials?: string;
    credentials?: unknown;
  };
  expect(storedBuilder.credentials).toBeUndefined();
  expect(storedBuilder.sealedCredentials).toMatch(/^v1:/);

  // Audit operations.target_json, GET configuration, GET /v1/fleet, and logs NEVER leak plaintext or ciphertext.
  const auditRows = f.observe
    .query(
      "SELECT target_json AS json FROM operations WHERE pool_id = 'pool-b' AND kind = 'pool-configuration'",
    )
    .all() as Array<{ json: string }>;
  for (const row of auditRows) {
    expect(row.json).not.toContain("TOP-SECRET-BUILDKIT-KEY-42");
    expect(row.json).not.toContain("v1:");
  }
  const getConfigText = await (await f.send(config, { headers })).text();
  expect(getConfigText).not.toContain("TOP-SECRET-BUILDKIT-KEY-42");
  expect(getConfigText).not.toContain("v1:");
  const fleetText = await (await f.send("/v1/fleet", { headers })).text();
  expect(fleetText).not.toContain("TOP-SECRET-BUILDKIT-KEY-42");
  expect(fleetText).not.toContain("v1:");
  expect(
    JSON.parse(fleetText).pools.find((p: { id: string }) => p.id === "pool-b")
      .remoteBuilder,
  ).toEqual({
    dockerHost: "tcp://docker-builder.internal:2376",
    buildkitHost: "tls://buildkit.internal:1234",
    credentialsConfigured: true,
    credentialKeys: [
      "BUILDKIT_TLS_CERT",
      "BUILDKIT_TLS_KEY",
      "DOCKER_TLS_VERIFY",
    ],
  });

  // Unrelated pool edit (region only) preserves existing remote_builder_json untouched.
  const regionRes = await f.send(
    config,
    write({ revision: 1, region: "NY" }, "PUT"),
  );
  expect(regionRes.status).toBe(200);
  const afterRegion = f.observe
    .query(
      "SELECT remote_builder_json AS json FROM pools WHERE pool_id = 'pool-b'",
    )
    .get() as { json: string };
  expect(afterRegion.json).toBe(rawRow.json);

  // Editing remoteBuilder with keepCredentialKeys preserves existing encrypted key while rotating cert and updating endpoint.
  const rotatedCert =
    "-----BEGIN CERTIFICATE-----\nBUILDKIT-CLIENT-CERT-ROTATED\n-----END CERTIFICATE-----";
  const editRes = await f.send(
    config,
    write(
      {
        revision: 2,
        remoteBuilder: {
          dockerHost: "tcp://docker-builder-v2.internal:2376",
          buildkitHost: "tls://buildkit-v2.internal:1234",
          keepCredentialKeys: ["BUILDKIT_TLS_KEY", "DOCKER_TLS_VERIFY"],
          credentials: { BUILDKIT_TLS_CERT: rotatedCert },
        },
      },
      "PUT",
    ),
  );
  expect(editRes.status).toBe(200);
  const editText = await editRes.text();
  expect(editText).not.toContain("TOP-SECRET-BUILDKIT-KEY-42");
  expect(editText).not.toContain("BUILDKIT-CLIENT-CERT-ROTATED");

  // Scale pool-b to 1 runner via manager API + pump and confirm createRunnerApp receives DOCKER_HOST, BUILDKIT_HOST, and decrypted credentials.
  const scaleRes = await f.send("/v1/pools/pool-b/operations", {
    ...write({ action: "scale", runners: 1, revision: 3 }, "POST"),
    headers: {
      ...write({ action: "scale", runners: 1, revision: 3 }, "POST").headers,
      "Idempotency-Key": "remote-builder-scale-0001",
    },
  });
  expect(scaleRes.status).toBe(202);
  await f.pump.pass();
  f.pump.stop();
  expect(capturedCreateRequests).toHaveLength(1);
  expect(capturedCreateRequests[0]!.environment).toMatchObject({
    DOCKER_HOST: "tcp://docker-builder-v2.internal:2376",
    BUILDKIT_HOST: "tls://buildkit-v2.internal:1234",
    BUILDKIT_TLS_KEY: secretKey,
    BUILDKIT_TLS_CERT: rotatedCert,
    DOCKER_TLS_VERIFY: "1",
    BUILDKITE_AGENT_TOKEN: "bk-agent-secret-token",
    BUILDKITE_AGENT_QUEUE: "ci-linux",
  });

  // Logs never contain plaintext builder credentials.
  const logText = JSON.stringify(logged);
  expect(logText).not.toContain("TOP-SECRET-BUILDKIT-KEY-42");
  expect(logText).not.toContain("BUILDKIT-CLIENT-CERT-ROTATED");

  // Clear remote builder cleanly on an empty pool (after removing test runner & operation).
  f.observe.run("DELETE FROM runners WHERE pool_id = 'pool-b'");
  f.observe.run(
    "UPDATE operations SET phase = 'done', finished_at = 2000, provider_effect_uncertain = 0 WHERE pool_id = 'pool-b'",
  );
  const currentRev = (
    f.observe
      .query("SELECT revision FROM pools WHERE pool_id = 'pool-b'")
      .get() as { revision: number }
  ).revision;
  const clearRes = await f.send(
    config,
    write({ revision: currentRev, remoteBuilder: null }, "PUT"),
  );
  expect(clearRes.status).toBe(200);
  const clearedCfg = await clearRes.json();
  expect(clearedCfg.configuration.remoteBuilder).toBeUndefined();
  const clearedRow = f.observe
    .query(
      "SELECT remote_builder_json AS json FROM pools WHERE pool_id = 'pool-b'",
    )
    .get() as { json: string | null };
  expect(clearedRow.json).toBeNull();
});

test("POST /v1/pools/plan computes packing plans from live provider limits and pool configuration persists maxRunnersPerPod", async () => {
  const f = await fixture({
    grants: "1234:admin:*",
    setupFetch: async () =>
      Response.json({
        maxCpuMilliCoresPerPod: 8_000,
        maxMemoryBytesPerPod: 32 * 2 ** 30,
      }),
  });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const headers = { Cookie: write(null).headers.Cookie };

  // Unauthenticated request gets 401.
  expect(
    (
      await f.send("/v1/pools/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runnerCount: 10, presetId: "standard" }),
      })
    ).status,
  ).toBe(401);

  // 10 Standard runners (2 vCPU / 8 GiB) on 8 vCPU / 32 GiB -> 3×3 primary + 1×1 remainder.
  const planRes = await f.send(
    "/v1/pools/plan",
    write({ runnerCount: 10, presetId: "standard", region: "DE" }),
  );
  expect(planRes.status).toBe(200);
  expect(await planRes.json()).toMatchObject({
    podCeiling: { cpuMillis: 8_000, memoryBytes: 32 * 2 ** 30 },
    plan: {
      ok: true,
      region: "DE",
      totalApps: 2,
      totalPods: 4,
      totalRunners: 10,
      runnersPerPod: 3,
      remainderRunners: 1,
      apps: [
        {
          index: 1,
          role: "primary",
          containersPerPod: 3,
          replicas: 3,
          runners: 9,
          scaleStep: 3,
        },
        {
          index: 2,
          role: "remainder",
          containersPerPod: 1,
          replicas: 1,
          runners: 1,
          scaleStep: 1,
        },
      ],
    },
  });

  const supervised = await Promise.all(
    ["github", "shared"].map(async (routingBackend) => {
      const response = await f.send(
        "/v1/pools/plan",
        write({
          runnerCount: 10,
          presetId: "standard",
          routingBackend,
          maxRunnersPerPod: 3,
        }),
      );
      return response.json();
    }),
  );
  for (const result of supervised) {
    expect(result).toMatchObject({
      plan: {
        totalApps: 10,
        totalPods: 10,
        totalRunners: 10,
        runnersPerPod: 1,
      },
    });
  }

  // Sidecar + maxRunnersPerPod respected.
  const sidecarPlanRes = await f.send(
    "/v1/pools/plan",
    write({
      runnerCount: 5,
      presetId: "standard",
      maxRunnersPerPod: 2,
      extraContainers: [
        { name: "postgres", cpuMillis: 1_000, memoryMiB: 2_048 },
      ],
    }),
  );
  expect(sidecarPlanRes.status).toBe(200);
  expect(await sidecarPlanRes.json()).toMatchObject({
    plan: {
      ok: true,
      effectiveMaxRunnersPerPod: 2,
      totalApps: 2,
      totalPods: 3,
      totalRunners: 5,
      apps: [
        {
          role: "primary",
          containersPerPod: 2,
          sidecarContainersPerPod: 1,
          replicas: 2,
          runners: 4,
        },
        {
          role: "remainder",
          containersPerPod: 1,
          sidecarContainersPerPod: 1,
          replicas: 1,
          runners: 1,
        },
      ],
    },
  });

  // Size exceeding live pod limit returns 422 size-exceeds-pod-limit.
  const tooLargeRes = await f.send(
    "/v1/pools/plan",
    write({
      runnerCount: 2,
      cpuCores: 10,
      memoryMiB: 8_192,
    }),
  );
  expect(tooLargeRes.status).toBe(422);
  expect(await tooLargeRes.json()).toMatchObject({
    error: "size-exceeds-pod-limit",
  });

  // Creating a pool persists runnerResources.maxRunnersPerPod without any new SQLite migration, and PUT updates/clears it.
  const createRes = await f.send(
    "/v1/pools",
    write({
      ...newPool,
      runnerResources: {
        limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        overrides: [],
        maxRunnersPerPod: 2,
      },
    }),
  );
  expect(createRes.status).toBe(201);
  const cfgGet = await f.send(`/v1/pools/${newPool.id}/configuration`, {
    headers,
  });
  expect(cfgGet.status).toBe(200);
  expect(await cfgGet.json()).toMatchObject({
    configuration: {
      runnerResources: {
        limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        overrides: [],
        maxRunnersPerPod: 2,
      },
    },
    maxReplicasPerAppPerRegion: 10,
  });

  // Rejects invalid maxRunnersPerPod (0).
  const invalidPut = await f.send(
    `/v1/pools/${newPool.id}/configuration`,
    write(
      {
        revision: 0,
        runnerResources: {
          limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
          overrides: [],
          maxRunnersPerPod: 0,
        },
      },
      "PUT",
    ),
  );
  expect(invalidPut.status).toBe(400);
  expect(await invalidPut.json()).toMatchObject({
    error: "invalid-field",
    field: "runnerResources.maxRunnersPerPod",
  });

  // Updating maxRunnersPerPod persists cleanly.
  const validPut = await f.send(
    `/v1/pools/${newPool.id}/configuration`,
    write(
      {
        revision: 0,
        runnerResources: {
          limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
          overrides: [],
          maxRunnersPerPod: 1,
        },
      },
      "PUT",
    ),
  );
  expect(validPut.status).toBe(200);
  expect(await validPut.json()).toMatchObject({
    configuration: {
      revision: 1,
      runnerResources: {
        limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        overrides: [],
        maxRunnersPerPod: 1,
      },
    },
    maxReplicasPerAppPerRegion: 10,
  });

  // Memory-only POST /v1/pools/plan (no CPU or preset) derives proportional CPU (4 GiB/vCPU) -> 3/pod × 3 + 1/pod × 1.
  const memoryOnlyRes = await f.send(
    "/v1/pools/plan",
    write({ runnerCount: 10, memoryMiB: 8_192 }),
  );
  expect(memoryOnlyRes.status).toBe(200);
  expect(await memoryOnlyRes.json()).toMatchObject({
    plan: {
      ok: true,
      runnerCpuMillis: 2_000,
      runnersPerPod: 3,
      remainderRunners: 1,
      totalApps: 2,
      totalPods: 4,
      totalRunners: 10,
      apps: [
        { role: "primary", containersPerPod: 3, replicas: 3, runners: 9 },
        { role: "remainder", containersPerPod: 1, replicas: 1, runners: 1 },
      ],
    },
  });
});

test("createManager wires live readPodPackingLimits into ControlLoop and OperationPump for end-to-end packed provisioning", async () => {
  const createdRequests: Array<
    Parameters<
      import("../../../packages/providers/bunny.ts").BunnyWriteClient["createRunnerApp"]
    >[0]
  > = [];
  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    setupFetch: async () =>
      Response.json({
        maxCpuMilliCoresPerPod: 8_000,
        maxMemoryBytesPerPod: 32 * 2 ** 30,
      }),
  });
  const origCreate = f.parts.bunnyWrite.createRunnerApp;
  f.parts.bunnyWrite.createRunnerApp = async (request) => {
    createdRequests.push(request);
    return origCreate(request);
  };
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);

  // Fleet allows 20 runners across 10 apps; pool requests 10 Standard runners (2 vCPU / 8 GiB) with Fixed=10.
  expect(
    (
      await f.send(
        "/v1/policies/fleet",
        write({ applicationQuota: 10, fleetCeiling: 20, revision: 0 }, "PUT"),
      )
    ).status,
  ).toBe(200);
  const createPoolRes = await f.send(
    "/v1/pools",
    write({
      ...newPool,
      id: "pool-packed",
      namePattern: "packed-%02d",
      adminCeiling: 10,
      runnerResources: {
        limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        overrides: [],
      },
      scalingPolicy: {
        mode: "fixed",
        fixedCount: 10,
        shutdownQuietMinutes: 0,
        runnerRefreshMinutes: null,
      },
    }),
  );
  expect(createPoolRes.status).toBe(201);

  // Control loop runs with live readPodPackingLimits wired from manager -> submits scale op with packed app plan!
  await f.loop.pass();
  await f.loop.stop();
  const submittedOp = f.observe
    .query(
      "SELECT target_json AS target FROM operations WHERE pool_id = 'pool-packed'",
    )
    .get() as { target: string } | null;
  expect(submittedOp).not.toBeNull();
  expect(JSON.parse(submittedOp!.target)).toMatchObject({
    runners: 10,
    packing: [
      { appIndex: 1, role: "primary", containersPerPod: 3, replicas: 3 },
      { appIndex: 2, role: "remainder", containersPerPod: 1, replicas: 1 },
    ],
  });

  // Operation pump executes the first packed create -> sends runnerContainers: 3, replicas: 3 to Bunny!
  await f.pump.pass();
  await f.pump.stop();
  expect(createdRequests).toHaveLength(1);
  expect(createdRequests[0]).toMatchObject({
    name: "packed-01",
    runnerContainers: 3,
    replicas: 3,
  });
});

test("a pool created with a legacy imageVariant runs the shared runner image and stores no variant", async () => {
  const f = await fixture({
    grants: "1234:admin:*",
    writes: true,
    verified: [...pilotGates],
  });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const cookie = write(null).headers.Cookie;

  // An older dashboard may still send imageVariant; the manager ignores it.
  expect(
    (
      await f.send(
        "/v1/pools",
        write({
          ...newPool,
          id: "pool-rust",
          registryId: "registry",
          namePattern: "rust-%02d",
          imageVariant: "rust",
        }),
      )
    ).status,
  ).toBe(201);
  const configuration = await (
    await f.send("/v1/pools/pool-rust/configuration", {
      headers: { Cookie: cookie },
    })
  ).json();
  expect(configuration.configuration).not.toHaveProperty("imageVariant");
  const fleet = await (
    await f.send("/v1/fleet", { headers: { Cookie: cookie } })
  ).json();
  expect(
    fleet.pools.find((p: { id: string }) => p.id === "pool-rust"),
  ).not.toHaveProperty("imageVariant");

  expect(
    (
      await f.send(
        "/v1/policies/fleet",
        write({ revision: 0, applicationQuota: 10, fleetCeiling: 5 }, "PUT"),
      )
    ).status,
  ).toBe(200);
  const scale = await f.send("/v1/pools/pool-rust/operations", {
    ...write({ action: "scale", runners: 1, revision: 1 }),
    headers: {
      ...write({ action: "scale", runners: 1, revision: 1 }).headers,
      "Idempotency-Key": "scale-shared-image-1",
    },
  });
  expect(scale.status).toBe(202);
  cleanup.push(() => f.pump.stop());
  await f.pump.pass();
  expect(f.createdRequests).toHaveLength(1);
  // The pool's own pinned release of the shared image, with no `-rust` tag.
  expect(f.createdRequests[0]?.image).toEqual({
    namespace: newPool.image.namespace,
    name: newPool.image.name,
    tag: newPool.image.tag,
    digest: newPool.image.digest,
  });
});

test("aliases redirect the UI and auth to the configured origin and serve authorized API calls directly", async () => {
  const host = "OLD.example.org";
  const { send, lease } = await fixture({
    grants: "1234:admin:*",
    extraHosts: ["old.example.org"],
    bunnyCnameTarget: "zone.example.org",
  });
  await lease.step();
  for (const path of [
    "/?pool=a",
    "//unexpected.example.org/",
    "/auth/github/start",
    "/auth/github/callback?state=a&code=b",
    "/auth/logout",
  ]) {
    const response = await send(path, { host });
    expect(response.status).toBe(307);
    expect(response.headers.get("Location")).toBe(publicUrl + path);
    isPrivate(response);
  }
  const oauth = new URL(
    (await send("/auth/github/start")).headers.get("Location")!,
  );
  expect(oauth.searchParams.get("redirect_uri")).toBe(
    publicUrl + "/auth/github/callback",
  );
  const headers = { Cookie: await signIn(send) };
  const policy = await send("/v1/policies/fleet", { host, headers });
  expect(policy.status).toBe(200);
  expect((await policy.json()).domains).toEqual({
    publicUrl,
    extraHosts: ["old.example.org"],
    cnameTarget: "zone.example.org",
    callbackUrl: oauth.searchParams.get("redirect_uri"),
  });
  expect((await send("/v1/session", { host })).status).toBe(401);
  const viewer = await fixture({ grants: "1234:read-only:*" });
  await viewer.lease.step();
  const read = await viewer.send("/v1/policies/fleet", {
    headers: { Cookie: await signIn(viewer.send) },
  });
  expect(read.status).toBe(200);
  expect(await read.json()).not.toHaveProperty("domains");
});

test("an installation Admin added in Users sees the domain checklist", async () => {
  const { edit, identity, send } = await accessFixture();
  await edit({
    action: "add",
    login: "pending",
    grants: [{ role: "admin", pool: "*" }],
  });
  identity.id = 5678;
  identity.login = "pending";
  const policy = await send("/v1/policies/fleet", {
    headers: { Cookie: await signIn(send) },
  });
  expect(policy.status).toBe(200);
  expect((await policy.json()).domains).toMatchObject({
    publicUrl,
    callbackUrl: publicUrl + "/auth/github/callback",
  });
});

test("supervisor requests bind the live runner, app, scope and canonical HTTPS origin across rotation", async () => {
  const logs: unknown[] = [];
  const f = await fixture({
    extraHosts: ["old.example.org"],
    runnerHttpsProxyIps: ["203.0.113.1"],
    log: (event, detail) => logs.push([event, detail]),
  });
  await f.lease.step();
  seed(f.observe);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  const first = mintRunnerToken();
  const proof = { hash: first.hash, runnerId: "runner-a", appId: "app-a" };
  await f.store.runBatch([issueRunnerCredential(proof.runnerId, first.hash)]);
  const post = (
    path: string,
    token: string,
    headers: Record<string, string> = {},
    host?: string,
    peer?: string,
  ) =>
    f.send("/v1/runner/" + path, {
      method: "POST",
      host,
      peer,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        "X-Forwarded-Proto": "https",
        "X-MagicKites-Runner-Id": proof.runnerId,
        "X-MagicKites-App-Id": proof.appId,
        ...headers,
      },
      body: JSON.stringify({ pod: "pod-1" }),
    });
  expect((await post("renew", first.token, {}, "old.example.org")).status).toBe(
    421,
  );
  expect(
    (await post("telemetry", first.token, {}, "unknown.example.org")).status,
  ).toBe(421);
  expect(
    (await post("renew", first.token, { "X-Forwarded-Proto": "http" })).status,
  ).toBe(400);
  expect(
    (await post("renew", first.token, {}, undefined, "198.51.100.1")).status,
  ).toBe(400);
  expect(
    (await post("renew", first.token, { Cookie: "browser=1" })).status,
  ).toBe(400);
  expect(
    (await post("renew", first.token, { "X-MagicKites-App-Id": "app-b" }))
      .status,
  ).toBe(401);
  expect(
    (
      await post("telemetry", first.token, {
        "X-MagicKites-Runner-Id": "runner-b",
      })
    ).status,
  ).toBe(401);
  expect(
    await authenticateRunner(f.store, proof, "work-order:claim"),
  ).toMatchObject({ runnerId: proof.runnerId });
  f.observe.run(
    "UPDATE runner_credentials SET scopes = json_array('telemetry:write')",
  );
  expect(
    await authenticateRunner(f.store, proof, "work-order:report"),
  ).toBeNull();
  expect((await post("telemetry", first.token)).status).toBe(204);
  const race = await Promise.all([
    post("renew", first.token),
    post("renew", first.token),
  ]);
  expect(race.map((response) => response.status).sort()).toEqual([200, 401]);
  const renewed = race.find((response) => response.ok)!;
  expect(renewed.headers.get("Cache-Control")).toContain("no-store");
  const next = await renewed.text();
  expect(next).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(next).not.toBe(first.token);
  expect(
    f.observe
      .query(
        "SELECT scopes, hex(rotated_from) AS previous FROM runner_credentials",
      )
      .get(),
  ).toEqual({
    scopes: '["telemetry:write"]',
    previous: Buffer.from(first.hash).toString("hex").toUpperCase(),
  });
  expect((await post("renew", first.token)).status).toBe(401);
  expect((await post("telemetry", first.token)).status).toBe(401);
  f.advance(15_000);
  for (let i = 0; i < 3; i++)
    expect((await post("telemetry", next)).status).toBe(204);
  expect((await post("telemetry", next)).status).toBe(429);
  f.advance(885_000);
  expect((await post("telemetry", next)).status).toBe(401);
  expect((await post("renew", next)).status).toBe(401);
  expect(logs).toContainEqual(["runner-request-failed", { status: 401 }]);
  expect(JSON.stringify(logs)).not.toContain(first.token);
  expect(JSON.stringify(logs)).not.toContain(next);
});

test("GitHub runner authorization does not survive pool archive or app reassignment", async () => {
  for (const change of [
    "UPDATE pools SET archived_at = 2, archived_by = 'owner'",
    "UPDATE runners SET app_id = 'another'",
  ]) {
    const f = await fixture();
    await f.lease.step();
    seed(f.observe);
    f.observe
      .run(`UPDATE pools SET routing_backend = 'github', org_slug = NULL, cluster_id = NULL,
      queue_id = NULL, queue_key = NULL, encrypted_agent_token = NULL`);
    const { hash } = mintRunnerToken();
    const proof = { runnerId: "runner-a", appId: "app-a", hash };
    await f.store.runBatch([issueRunnerCredential(proof.runnerId, hash)]);
    expect(
      await authenticateRunner(f.store, proof, "work-order:report"),
    ).toMatchObject({ poolId: "pool-a" });
    f.observe.run(change);
    expect(
      f.observe
        .query(
          "SELECT revoked_at FROM runner_credentials WHERE revoked_at IS NULL",
        )
        .all(),
    ).toEqual([]);
    expect(
      await authenticateRunner(f.store, proof, "work-order:report"),
    ).toBeNull();
    expect(
      await authenticateRunner(
        f.store,
        { ...proof, appId: "another" },
        "work-order:claim",
      ),
    ).toBeNull();
  }
});

test("repeated rejected supervisor requests at a shared proxy do not consume a different runner's renewal", async () => {
  const f = await fixture({ runnerHttpsProxyIps: ["203.0.113.1"] });
  await f.lease.step();
  seed(f.observe);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  const first = mintRunnerToken();
  await f.store.runBatch([issueRunnerCredential("runner-a", first.hash)]);
  const renew = (token: string) =>
    f.send("/v1/runner/renew", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "X-Forwarded-Proto": "https",
        "X-MagicKites-Runner-Id": "runner-a",
        "X-MagicKites-App-Id": "app-a",
      },
    });
  const unknown = mintRunnerToken();
  for (let n = 0; n < 30; n++)
    expect((await renew(unknown.token)).status).toBe(401);
  expect((await renew(unknown.token)).status).toBe(429);
  expect((await renew(first.token)).status).toBe(200);
});

test("supervisor lookup failures share a peer budget while known runners still renew and revalidate", async () => {
  const peers = ["203.0.113.1", "203.0.113.2"];
  const f = await fixture({ runnerHttpsProxyIps: peers });
  await f.lease.step();
  seed(f.observe);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  const first = mintRunnerToken();
  await f.store.runBatch([issueRunnerCredential("runner-a", first.hash)]);
  const renew = (token: string, peer = peers[0]!) =>
    f.send("/v1/runner/renew", {
      method: "POST",
      peer,
      headers: {
        Authorization: "Bearer " + token,
        "X-Forwarded-Proto": "https",
        "X-MagicKites-Runner-Id": "runner-a",
        "X-MagicKites-App-Id": "app-a",
      },
    });
  const current = await renew(first.token);
  expect(current.status).toBe(200);
  const unknown = [mintRunnerToken(), mintRunnerToken()];
  for (const fixture of unknown) {
    for (let n = 0; n < 30; n++)
      expect((await renew(fixture.token)).status).toBe(401);
  }
  const other = mintRunnerToken();
  const limited = await renew(other.token);
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("60");
  expect((await renew(other.token, peers[1])).status).toBe(401);
  const second = await renew(await current.text());
  expect(second.status).toBe(200);
  const third = await renew(await second.text());
  expect(third.status).toBe(200);
  const active = await third.text();
  // All rotations still use the same authenticated runner allowance.
  expect((await renew(active)).status).toBe(429);
  f.advance(5_000);
  f.observe.run("UPDATE runner_credentials SET revoked_at = 1");
  expect((await renew(active)).status).toBe(401);
  f.advance(55_000);
  expect((await renew(other.token)).status).toBe(401);
});

const appSettings = "/v1/settings/github-app";

test("an unconfigured manager leaves GitHub webhooks off and requires an installation Admin and CSRF for setup", async () => {
  for (const grants of ["1234:admin:pool-a", "1234:manager:*"]) {
    const f = await fixture({ grants });
    await f.lease.step();
    const editor = await sessionWithCsrf(f.send);
    expect((await f.send("/github/events", { method: "POST" })).status).toBe(
      404,
    );
    expect((await f.send(appSettings)).status).toBe(401);
    expect(
      (await f.send(appSettings, { headers: editor({}).headers })).status,
    ).toBe(403);
    expect(
      (
        await f.send(appSettings + "?unrouted=1", {
          headers: editor({}).headers,
        })
      ).status,
    ).toBe(403);
    expect((await f.send(appSettings, editor({}))).status).toBe(403);
    expect(
      (await f.send(appSettings, editor({}, "POST", { "X-CSRF-Token": "" })))
        .status,
    ).toBe(401);
  }
});

test("GitHub App settings discover selected repositories, isolate token permissions and revoke on signed events", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const config = {
    appId: "456",
    privateKey: privateKey.export({ format: "pem", type: "pkcs1" }).toString(),
    webhookSecret: "fixture-webhook-secret",
  };
  const installations = [
    { id: 10, account: { login: "sam", type: "User" }, suspended_at: null },
    {
      id: 20,
      account: { login: "team", type: "Organization" },
      suspended_at: null,
    },
  ];
  const requests: object[] = [];
  const logs: unknown[] = [];
  let failInventory = false;
  let samRepositories = [{ id: 1, full_name: "sam/app", private: false }];
  let removed = [{ id: 2 }];
  let duringDiscovery: (() => Promise<void>) | undefined;
  let mutateDuringRequest: (() => Promise<void>) | undefined;
  const f = await fixture({
    grants: "1234:admin:*",
    extraHosts: ["old.example.test"],
    log: (...row) => logs.push(row),
    githubAppFetch: async (url, init) => {
      const { pathname, searchParams } = new URL(url);
      const bearer = new Headers(init.headers).get("Authorization")!.slice(7);
      expect(init.redirect).toBe("error");
      if (pathname === "/installation/repositories") {
        if (failInventory)
          return new Response("private-provider-detail", { status: 403 });
        if (bearer === "metadata-10")
          return Response.json({ repositories: samRepositories });
        expect(bearer).toBe("metadata-20");
        return searchParams.get("page") === "1"
          ? Response.json(
              {
                repositories: [{ id: 2, full_name: "team/app", private: true }],
              },
              {
                headers: {
                  Link: '<https://api.github.com/installation/repositories?per_page=100&page=2>; rel="next"',
                },
              },
            )
          : Response.json({
              repositories: [{ id: 3, full_name: "team/lib", private: false }],
            });
      }
      const [header, payload, signature] = bearer.split(".");
      expect(
        verify(
          "RSA-SHA256",
          Buffer.from(header + "." + payload),
          publicKey,
          Buffer.from(signature!, "base64url"),
        ),
      ).toBe(true);
      const claims = JSON.parse(Buffer.from(payload!, "base64url").toString());
      expect(claims.iss).toBe(config.appId);
      expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
      if (pathname === "/app/installations")
        return Response.json(installations);
      if (pathname === "/app/installations/20") {
        await duringDiscovery?.();
        return Response.json(installations[1]);
      }
      expect(pathname).toMatch(
        /^\/app\/installations\/(10|20)\/access_tokens$/,
      );
      const body = JSON.parse(String(init.body));
      const expires_at = new Date(f.parts.now!() + 3_600_000).toISOString();
      if (body.permissions.metadata && !body.repository_ids) {
        expect(body).toEqual({ permissions: { metadata: "read" } });
        return Response.json({
          token: "metadata-" + pathname.split("/")[3],
          expires_at,
        });
      }
      requests.push(body);
      await mutateDuringRequest?.();
      return Response.json({
        token: "fixture-installation-" + requests.length,
        expires_at,
      });
    },
  });
  await f.lease.step();
  const editor = await sessionWithCsrf(f.send);
  const read = async () =>
    (await f.send(appSettings, { headers: editor({}).headers })).json();
  const change = async (body: object, status = 200) => {
    const response = await f.send(
      appSettings,
      editor({ revision: (await read()).revision, ...body }),
    );
    expect(response.status).toBe(status);
    const data = await response.json();
    expect(JSON.stringify(data)).not.toMatch(
      /PRIVATE KEY|fixture-webhook|fixture-installation|private-provider-detail|metadata-10|456/,
    );
    return data;
  };
  const event = async (
    action: string,
    name = "installation",
    secret = config.webhookSecret,
    host?: string,
  ) => {
    const body = JSON.stringify({
      action,
      installation: { id: 20, app_id: 456 },
      repositories_removed: removed,
    });
    const response = await f.send("/github/events", {
      method: "POST",
      host,
      body,
      headers: {
        "X-GitHub-Event": name,
        "X-GitHub-Delivery": crypto.randomUUID(),
        "X-Hub-Signature-256":
          "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
      },
    });
    await f.githubApp.processPending();
    return response;
  };
  expect(await read()).toMatchObject({
    revision: 0,
    configured: false,
    repositories: [],
  });
  const inventory = await change({ action: "configure", ...config });
  expect(
    inventory.installations.map((row: { type: string }) => row.type),
  ).toEqual(["User", "Organization"]);
  expect(
    inventory.repositories.map((row: { enabled: number }) => row.enabled),
  ).toEqual([0, 0, 0]);
  const blob = f.observe
    .query<{ encrypted_config: Uint8Array }, []>(
      "SELECT encrypted_config FROM github_app_config",
    )
    .get()!;
  expect(Buffer.from(blob.encrypted_config).toString()).not.toContain(
    config.webhookSecret,
  );
  const box = new SecretBox(f.parts.config.secretsKey);
  expect(JSON.parse(await box.openGitHubApp(blob.encrypted_config))).toEqual(
    config,
  );
  await expect(
    box.open("github-app-config", blob.encrypted_config),
  ).rejects.toThrow();

  const token = f.githubApp.repositoryToken;
  const enable = (id: number) =>
    change({ action: "repository", id, enabled: true });
  await expect(token(1, "jobs")).rejects.toThrow();
  await enable(1);
  await change(
    { action: "repository", id: 2, enabled: true, revision: 1 },
    409,
  );
  await enable(2);
  await expect(token(1, "org-jit")).rejects.toThrow();
  expect(await Promise.all([token(1, "jobs"), token(1, "jobs")])).toEqual([
    "fixture-installation-1",
    "fixture-installation-1",
  ]);
  expect(await token(1, "jobs")).toBe("fixture-installation-1");
  await token(1, "repo-jit");
  await token(2, "org-jit");
  expect(requests).toEqual([
    { repository_ids: [1], permissions: { actions: "read", metadata: "read" } },
    { repository_ids: [1], permissions: { administration: "write" } },
    {
      repository_ids: [2],
      permissions: { organization_self_hosted_runners: "write" },
    },
  ]);
  f.advance(3_550_000);
  expect(await token(1, "jobs")).toBe("fixture-installation-4");
  failInventory = true;
  await change({ action: "refresh" }, 503);
  expect((await read()).repositories[1].enabled).toBe(1);
  expect((await event("suspend", "installation", "other")).status).toBe(401);
  expect(
    (
      await event(
        "suspend",
        "installation",
        config.webhookSecret,
        "old.example.test",
      )
    ).status,
  ).toBe(421);
  expect((await event("suspend")).status).toBe(204);
  expect((await read()).repositories[1].enabled).toBe(0);
  await expect(token(2, "org-jit")).rejects.toThrow();
  await change({ action: "repository", id: 2, enabled: true }, 409);
  failInventory = false;
  expect((await event("unsuspend")).status).toBe(204);
  expect((await read()).repositories[1].enabled).toBe(0);
  await enable(2);
  expect((await event("removed", "installation_repositories")).status).toBe(
    204,
  );
  expect(
    (await read()).repositories.map((row: { id: number }) => row.id),
  ).toEqual([1, 3]);
  expect((await event("added", "installation_repositories")).status).toBe(204);
  expect((await read()).repositories[1].enabled).toBe(0);
  await enable(2);
  expect((await change({ action: "refresh" })).repositories[1].enabled).toBe(1);
  removed = [];
  failInventory = true;
  expect((await event("removed", "installation_repositories")).status).toBe(
    204,
  );
  await expect(token(2, "jobs")).rejects.toThrow();
  expect((await read()).repositories).toHaveLength(1);
  // A specific removal cannot cancel the pending discovery of other selected repositories.
  removed = [{ id: 4 }];
  expect((await event("removed", "installation_repositories")).status).toBe(
    204,
  );
  removed = [];
  failInventory = false;
  f.advance(60_000);
  await createManager(f.parts).githubApp.processPending();
  expect(
    (await read()).repositories.map((row: { enabled: number }) => row.enabled),
  ).toEqual([1, 0, 0]);
  // An administrator updates another installation after signature verification but before revocation.
  const runBatch = f.store.runBatch.bind(f.store);
  f.store.runBatch = async (statements) => {
    if (
      statements.some((s) => s.sql.includes("DELETE FROM github_repositories"))
    ) {
      f.store.runBatch = runBatch;
      await change({ action: "repository", id: 1, enabled: false });
    }
    return runBatch(statements);
  };
  expect((await event("removed", "installation_repositories")).status).toBe(
    204,
  );
  expect(
    (await read()).repositories.map((row: { enabled: number }) => row.enabled),
  ).toEqual([0, 0, 0]);

  // Selection changes commute with inventory updates, even on the installation being refreshed.
  let discoveries = 0;
  duringDiscovery = async () => {
    if (++discoveries <= 2) {
      await enable(1);
      await enable(3);
    }
  };
  expect((await event("added", "installation_repositories")).status).toBe(204);
  expect(discoveries).toBe(1);
  expect(
    (await read()).repositories.map((row: { enabled: number }) => row.enabled),
  ).toEqual([1, 0, 1]);

  // Actual membership writes invalidate the snapshot, including a second change during rediscovery.
  discoveries = 0;
  duringDiscovery = async () => {
    if (++discoveries <= 2) await change({ action: "refresh" });
  };
  expect((await event("removed", "installation_repositories")).status).toBe(
    204,
  );
  expect(discoveries).toBe(3);
  expect(
    (await read()).repositories.map((row: { enabled: number }) => row.enabled),
  ).toEqual([1, 0, 0]);
  duringDiscovery = undefined;
  await enable(2);
  mutateDuringRequest = async () => {
    expect((await event("deleted")).status).toBe(204);
  };
  await expect(token(2, "jobs")).rejects.toThrow();
  expect((await read()).repositories).toEqual([
    expect.objectContaining({ id: 1, enabled: 1 }),
  ]);
  await expect(token(2, "jobs")).rejects.toThrow();
  // A replacement App invalidates the original delivery even when its ID is the same.
  discoveries = 0;
  duringDiscovery = async () => {
    discoveries++;
    expect(
      (await change({ action: "configure", ...config })).repositories[0]
        .enabled,
    ).toBe(0);
  };
  expect((await event("created")).status).toBe(204);
  expect(
    f.observe
      .query(
        "SELECT delivery_id FROM github_webhook_deliveries WHERE refresh_at IS NOT NULL",
      )
      .all(),
  ).toEqual([]);
  expect(discoveries).toBe(1);
  await expect(token(1, "jobs")).rejects.toThrow();
  // Sync repositories drops entries an installation no longer grants.
  const listed = async (body?: object) =>
    (body ? await change(body) : await read()).repositories.map(
      (row: { fullName: string }) => row.fullName,
    );
  expect(await listed()).toContain("sam/app");
  samRepositories = [];
  expect(await listed({ action: "refresh" })).toEqual(["team/app", "team/lib"]);
  expect(JSON.stringify(logs)).not.toMatch(
    /PRIVATE KEY|fixture-webhook|fixture-installation|private-provider-detail/,
  );
});

const proxySecret = Buffer.alloc(32, 42).toString("base64url");

async function webhookFixture(
  fetch?: ManagerParts["githubFetch"],
  log?: ManagerParts["log"],
  grants?: string,
  dispatch = false,
  githubOnly = false,
  verified?: PilotGate[],
) {
  const f = await fixture({
    grants,
    log,
    githubOnly,
    writes: dispatch,
    verified,
    runnerHttpsProxyIps: dispatch && !githubOnly ? ["203.0.113.1"] : [],
    runnerHttpsProxySecret: dispatch && githubOnly ? proxySecret : undefined,
    webhookSecret: githubOnly ? undefined : "buildkite-fixture",
    githubAppFetch: fetch,
    extraHosts: ["alias.example.test"],
  });
  await f.lease.step();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const config = {
    appId: "456",
    webhookSecret: "github-fixture",
    privateKey: privateKey.export({ format: "pem", type: "pkcs1" }).toString(),
  };
  const sealed = await new SecretBox(f.parts.config.secretsKey).sealGitHubApp(
    JSON.stringify(config),
  );
  f.observe.run("UPDATE github_app_config SET encrypted_config = ?", [sealed]);
  f.observe.run(
    "INSERT INTO github_installations VALUES (20, 'team', 'Organization', NULL)",
  );
  f.observe.run(
    "INSERT INTO github_repositories (repository_id, installation_id, full_name, private, enabled, fork_policy_override) VALUES (2, 20, 'team/app', 1, 1, NULL)",
  );
  const post = (
    event: string,
    payload: object,
    delivery = String(crypto.randomUUID()),
    peer?: string,
    host?: string,
  ) => {
    const body = JSON.stringify(payload);
    return f.send("/github/events", {
      method: "POST",
      body,
      peer,
      host,
      headers: {
        "X-GitHub-Event": event,
        "X-GitHub-Delivery": delivery,
        "X-Hub-Signature-256":
          "sha256=" +
          createHmac("sha256", config.webhookSecret).update(body).digest("hex"),
      },
    });
  };
  return { ...f, post };
}

test("a GitHub-only manager refuses existing Buildkite and shared pools before serving work", async () => {
  const f = await fixture({ githubOnly: true, writes: true });
  const lease = f.store.claimLease("setup", 30_000)!;
  f.store.applyMigrations(lease);
  seed(f.observe);
  f.store.releaseLease(lease);
  for (const route of ["buildkite", "shared"]) {
    f.observe.run("UPDATE pools SET routing_backend = ?", [route]);
    await f.lease.step();
    expect(f.lease.lease).toBeNull();
    for (const path of ["/v1/session", "/v1/fleet"]) {
      const response = await f.send(path);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        reason: "buildkite-configuration-required",
      });
    }
  }
  f.observe.run("UPDATE pools SET archived_at = 1");
  await f.lease.step();
  expect(f.lease.schemaReady).toBe(true);
  expect((await f.send("/v1/fleet")).status).toBe(401);
});

test("a GitHub-only manager gives up its lease when a Buildkite route appears before renewal", async () => {
  const f = await fixture({ githubOnly: true });
  await f.lease.step();
  const fence = f.lease.lease!.fence;
  await f.lease.step();
  expect(f.lease.lease?.fence).toBe(fence);
  expect(f.lease.schemaReady).toBe(true);

  // Another manager can change the same store after this one has started.
  seed(f.observe);
  f.observe.run("UPDATE pools SET routing_backend = 'shared'");
  await f.lease.step();
  expect(f.lease.lease).toBeNull();
  expect(f.lease.schemaReady).toBe(false);
  expect(await (await f.send("/v1/session")).json()).toMatchObject({
    reason: "buildkite-configuration-required",
  });
  const takeover = f.store.claimLease("configured", 30_000)!;
  expect(takeover.fence).toBeGreaterThan(fence);
  f.store.releaseLease(takeover);
  f.observe.run("UPDATE pools SET archived_at = 1");
  await f.lease.step();
  expect(f.lease.schemaReady).toBe(true);
});

test("a GitHub-only manager rejects token and queue edits on a stored Buildkite route before renewal", async () => {
  const f = await fixture({
    githubOnly: true,
    grants: "1234:admin:*",
    writes: true,
  });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  seed(f.observe);
  const { clusterId, queueId, queueKey, agentToken } = newPool;
  for (const queue of [undefined, { clusterId, queueId, queueKey }]) {
    const response = await f.send(
      "/v1/pools/pool-b/configuration",
      write(
        { revision: 0, agentToken, queue, confirmedQueueToken: true },
        "PUT",
      ),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "buildkite-not-configured",
      field: "routingBackend",
    });
  }
});

test("a GitHub-only manager scales from zero and dispatches jobs for two repositories including a private user repo", async () => {
  const registrations: string[] = [];
  const f = await webhookFixture(
    async (url, init) => {
      if (url.endsWith("/access_tokens")) return pollToken();
      if (url.endsWith("/runs/456/attempts/2"))
        return Response.json({
          id: 456,
          run_attempt: 2,
          event: "push",
          actor: { login: "dev" },
        });
      if (url.endsWith("/collaborators/dev"))
        return new Response(null, { status: 204 });
      if (url.endsWith("/generate-jitconfig")) {
        registrations.push(new URL(url).pathname);
        return Response.json(
          {
            runner: {
              id: registrations.length,
              name: JSON.parse(String(init.body)).name,
            },
            encoded_jit_config: "YWJj",
          },
          { status: 201 },
        );
      }
      throw new Error("Unexpected GitHub request");
    },
    undefined,
    "1234:admin:*",
    true,
    true,
    [...pilotGates],
  );
  cleanup.push(() => f.pump.stop());
  await f.loop.stop();
  f.observe.run(
    "INSERT INTO github_installations VALUES (10, 'dev', 'User', NULL)",
  );
  f.observe.run(
    "INSERT INTO github_repositories (repository_id, installation_id, full_name, private, enabled) VALUES (1, 10, 'dev/private', 1, 1)",
  );
  const write = await sessionWithCsrf(f.send);
  const read = async (path: string) =>
    (await f.send(path, { headers: write({}).headers })).json();
  expect(
    (
      await f.send(
        "/v1/policies/fleet",
        write({ applicationQuota: 10, fleetCeiling: 4, revision: 0 }, "PUT"),
      )
    ).status,
  ).toBe(200);
  expect(await read("/v1/setup/pool-options")).toMatchObject({
    buildkiteConfigured: false,
    clusters: null,
    canGenerateAgentToken: false,
  });
  for (const routingBackend of [undefined, "shared"]) {
    const result = await f.send(
      "/v1/pools",
      write({ ...newPool, routingBackend }),
    );
    expect(await result.json()).toMatchObject({
      error: "buildkite-not-configured",
    });
  }
  const { clusterId, queueId, queueKey, agentToken, ...pool } = newPool;
  expect(
    (
      await f.send(
        "/v1/pools",
        write({
          ...pool,
          routingBackend: "github",
          scalingPolicy: { ...queueScaling, busyTarget: 1 },
        }),
      )
    ).status,
  ).toBe(201);
  const change = await f.send(
    "/v1/pools/pool-c/configuration",
    write(
      {
        revision: 0,
        routingBackend: "shared",
        queue: { clusterId, queueId, queueKey },
        agentToken,
        confirmedQueueToken: true,
      },
      "PUT",
    ),
  );
  expect(await change.json()).toMatchObject({
    error: "buildkite-not-configured",
  });
  const post = async (id: number, action = "queued", fields = {}) => {
    const payload = jobPayload(action, {
      id,
      labels: ["self-hosted", "Linux", "x64", "MagicKites"],
      created_at: new Date(f.parts.now!()).toISOString(),
      ...fields,
    });
    if (id === 124)
      Object.assign(payload, {
        installation: { id: 10 },
        repository: { id: 1, full_name: "dev/private" },
      });
    expect((await f.post("workflow_job", payload)).status).toBe(204);
    await f.githubApp.processPending();
  };
  await post(123);
  await post(124);
  expect((await read("/v1/jobs")).waiting).toMatchObject([
    { repository: "team/app" },
    { repository: "dev/private" },
  ]);
  await f.loop.pass();
  await f.pump.pass();
  const { environment } = f.createdRequests[0]!;
  expect(environment).toMatchObject({
    RUNNER_MODE: "supervised",
    MAGICKITES_MANAGER_URL: publicUrl,
  });
  expect(environment).not.toHaveProperty("BUILDKITE_AGENT_TOKEN");
  expect(environment).not.toHaveProperty("BUILDKITE_AGENT_QUEUE");
  const headers = {
    Authorization: "Bearer " + environment.MAGICKITES_RUNNER_TOKEN,
    "X-Forwarded-Proto": "https",
    "Content-Type": "application/json",
    "X-MagicKites-Runner-Id": environment.MAGICKITES_RUNNER_ID!,
    "X-MagicKites-App-Id": "app-1",
  };
  const untrusted = [
    { Via: "BunnyCDN", "CDN-PullZoneId": "123" },
    { "X-MagicKites-Proxy-Secret": Buffer.alloc(32, 43).toString("base64url") },
    { "X-MagicKites-Proxy-Secret": proxySecret, "X-Forwarded-Proto": "http" },
  ];
  await Promise.all(
    untrusted.map(async (extra) => {
      const rejected = await f.send("/v1/runner/renew", {
        method: "POST",
        headers: { ...headers, ...extra },
      });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toEqual({ error: "https-required" });
    }),
  );
  const runner = (path: string, body = {}) =>
    f.send("/v1/runner/" + path, {
      peer: path === "renew" ? "203.0.113.2" : "2001:db8::1",
      headers: { ...headers, "X-MagicKites-Proxy-Secret": proxySecret },
      method: "POST",
      body: JSON.stringify(body),
    });
  const renewed = await runner("renew");
  expect(renewed.status).toBe(200);
  headers.Authorization = "Bearer " + (await renewed.text());
  expect((await runner("telemetry", { pod: "pod-1" })).status).toBe(204);
  f.advance(10_000);
  await f.pump.pass();
  for (const id of [123, 124]) {
    const result = await runner("claim", { waitSeconds: 0 });
    expect(result.status).toBe(200);
    const order = await result.json();
    expect(order).toMatchObject({ source: "github", jitConfig: "YWJj" });
    await post(id, "in_progress", { runner_name: order.runnerName });
    expect((await read("/v1/jobs")).running).toMatchObject([
      { id: String(id), source: "github" },
    ]);
    await post(id, "completed", {
      runner_name: order.runnerName,
      conclusion: "success",
    });
    expect(
      (
        await runner("report", {
          claimId: order.claimId,
          event: "finished",
          cleanupOk: true,
          exitStatus: 0,
          cancelled: false,
        })
      ).status,
    ).toBe(204);
  }
  expect(registrations).toEqual([
    "/repos/team/app/actions/runners/generate-jitconfig",
    "/repos/dev/private/actions/runners/generate-jitconfig",
  ]);

  // A replay must never authenticate or replace a supervisor that still checks in.
  const bootstrap = "Bearer " + environment.MAGICKITES_RUNNER_TOKEN;
  const current = headers.Authorization;
  headers.Authorization = bootstrap;
  expect((await runner("renew")).status).toBe(401);
  headers.Authorization = current;
  const advanceMinutes = async (minutes: number) => {
    f.advance(minutes * 60_000);
    await f.lease.step();
    await f.pump.pass();
    await f.loop.pass();
  };
  const replacements = () =>
    f.observe
      .query("SELECT reason FROM operations WHERE kind = 'replace-runner'")
      .all();
  // Recover while the loop reads the provider, after it saw the stale proof.
  let recovered: number | undefined;
  f.providers.overview = async () => {
    recovered = (await runner("claim", { waitSeconds: 0 })).status;
    return overview();
  };
  await advanceMinutes(1);
  f.providers.overview = async () => overview();
  expect(recovered).toBe(204);
  expect(replacements()).toEqual([]);

  // A restart restores the original environment even after multiple rotations.
  const rotated = await runner("renew");
  expect(rotated.status).toBe(200);
  const active = "Bearer " + (await rotated.text());
  headers.Authorization = active;
  await post(125);
  const order = await (await runner("claim", { waitSeconds: 0 })).json();
  expect(
    (await runner("report", { claimId: order.claimId, event: "started" }))
      .status,
  ).toBe(204);
  await post(125, "in_progress", { runner_name: order.runnerName });
  // Timely proof clears the first replay. A second rejection gets a fresh minute.
  headers.Authorization = bootstrap;
  expect((await runner("renew")).status).toBe(401);
  await advanceMinutes(0.5);
  headers.Authorization = active;
  expect((await runner("telemetry", { pod: "pod-1" })).status).toBe(204);
  headers.Authorization = bootstrap;
  expect((await runner("renew")).status).toBe(401);
  await advanceMinutes(0.5);
  expect(replacements()).toEqual([]);
  expect(
    f.observe
      .query("SELECT released FROM runner_claims WHERE claim_id = ?")
      .get(order.claimId),
  ).toEqual({ released: 0 });

  // A late renewal during provider observation must not undo recovery
  // after the manager has released the still-matched claim.
  headers.Authorization = active;
  let lateRenewal: number | undefined;
  f.providers.overview = async () => {
    lateRenewal = (await runner("renew")).status;
    return overview();
  };
  await advanceMinutes(0.5);
  f.providers.overview = async () => overview();
  expect(lateRenewal).toBe(401);
  expect((await runner("claim", { waitSeconds: 0 })).status).toBe(401);
  expect((await read("/v1/jobs")).running).toMatchObject([{ id: "125" }]);
  expect(replacements()).toEqual([{ reason: "supervisor-restarted" }]);
  await f.pump.pass();
  await f.pump.pass();
  const successor = f.createdRequests[1]?.environment;
  if (!successor?.MAGICKITES_RUNNER_ID) throw new Error("Missing successor");
  headers["X-MagicKites-Runner-Id"] = successor.MAGICKITES_RUNNER_ID;
  headers["X-MagicKites-App-Id"] = "app-2";
  headers.Authorization = "Bearer " + successor.MAGICKITES_RUNNER_TOKEN;
  expect((await runner("renew")).status).toBe(200);
  await advanceMinutes(1);
  await advanceMinutes(1);
  expect((await read("/v1/jobs")).running).toEqual([]);
  // Keep observations fresh through the five-minute cooldown, then finish the drain.
  await advanceMinutes(3);
  await advanceMinutes(2);
  await f.pump.pass();
  await f.pump.pass();
  expect(
    f.observe
      .query("SELECT app_id FROM runners WHERE deleted_at IS NULL")
      .all(),
  ).toEqual([]);
});

test("GitHub webhook admission enforces the event list, size, delivery ID and separate signature budgets", async () => {
  const f = await webhookFixture();
  expect((await f.post("push", {})).status).toBe(400);
  expect((await f.post("ping", {}, "")).status).toBe(400);
  expect((await f.post("ping", { message: "x".repeat(65536) })).status).toBe(
    413,
  );
  expect(
    (await f.post("ping", {}, "alias", "peer", "alias.example.test")).status,
  ).toBe(421);
  expect((await f.post("workflow_job", { action: "queued" })).status).toBe(400);
  const body = "{}";
  const github =
    "sha256=" +
    createHmac("sha256", "github-fixture").update(body).digest("hex");
  const buildkite =
    "timestamp=1800000000,signature=" +
    createHmac("sha256", "buildkite-fixture")
      .update("1800000000." + body)
      .digest("hex");
  expect(
    (
      await f.send("/v1/buildkite/events", {
        method: "POST",
        body,
        headers: { "X-Hub-Signature-256": github },
      })
    ).status,
  ).toBe(401);
  for (let i = 0; i < 30; i++) {
    expect(
      (
        await f.send("/github/events", {
          method: "POST",
          body,
          peer: "bad",
          headers: { "X-Buildkite-Signature": buildkite },
        })
      ).status,
    ).toBe(401);
  }
  expect((await f.post("ping", {}, "test", "bad")).status).toBe(429);
  expect((await f.post("ping", {}, "test")).status).toBe(204);
  f.advance(60_000);
  expect((await f.post("ping", {}, "test", "bad")).status).toBe(204);
  expect(
    f.observe
      .query("SELECT delivery_id, event FROM github_webhook_deliveries")
      .all(),
  ).toEqual([{ delivery_id: "test", event: "ping" }]);
  f.advance(7 * 86_400_000);
  await f.post("ping", {}, "new");
  expect(
    f.observe.query("SELECT delivery_id FROM github_webhook_deliveries").all(),
  ).toEqual([{ delivery_id: "new" }]);
});

const jobPayload = (action: string, fields: object = {}) => ({
  action,
  installation: { id: 20 },
  repository: { id: 2, full_name: "team/app" },
  sender: { login: "unrelated" },
  workflow_job: {
    id: 123,
    run_id: 456,
    run_attempt: 2,
    labels: ["self-hosted", "linux"],
    created_at: "2026-08-20T12:03:00Z",
    status: action,
    conclusion: null,
    runner_name: null,
    ...fields,
  },
});

test("GitHub webhook acknowledges a durable job before run discovery, dedupes and preserves newer states", async () => {
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  const f = await webhookFixture(async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === "/app/installations/20/access_tokens") {
      expect(JSON.parse(String(init.body))).toEqual({
        permissions: { actions: "read", metadata: "read" },
        repository_ids: [2],
      });
      return Response.json({
        token: "read-jobs",
        expires_at: "2030-01-01T00:00:00Z",
      });
    }
    expect(new Headers(init.headers).get("Authorization")).toBe(
      "Bearer read-jobs",
    );
    await release.promise;
    return Response.json({
      id: 456,
      run_attempt: 2,
      event: "issue_comment",
      actor: { login: "author" },
      triggering_actor: { login: "rerunner" },
    });
  });
  const rows = () => f.observe.query("SELECT * FROM github_jobs").all();
  const send = (action: string, delivery: string, fields?: object) =>
    f.post("workflow_job", jobPayload(action, fields), delivery);
  try {
    const replies = await Promise.all([
      send("waiting", "first"),
      send("waiting", "first"),
    ]);
    expect(replies.map((r) => r.status)).toEqual([204, 204]);
    expect(rows()).toEqual([
      expect.objectContaining({
        job_id: 123,
        run_id: 456,
        run_attempt: 2,
        repository_id: 2,
        installation_id: 20,
        labels: '["self-hosted","linux"]',
        created_at: Date.parse("2026-08-20T12:03:00Z"),
        status: "waiting",
        event: null,
        actor: null,
      }),
    ]);
    expect((await send("completed", "first")).status).toBe(204);
    expect(rows()[0]).toMatchObject({ status: "waiting" });
    await send("queued", "second");
    expect(rows()[0]).toMatchObject({ status: "queued" });
    await send("in_progress", "third", { runner_name: "mk-1" });
    await send("queued", "late");
    expect(rows()[0]).toMatchObject({
      status: "in_progress",
      runner_name: "mk-1",
    });
    await send("completed", "done", { conclusion: "success" });
    await send("in_progress", "late-start");
  } finally {
    release.resolve();
    await f.githubApp.processPending();
  }
  expect(calls).toEqual([
    "/app/installations/20/access_tokens",
    "/repos/team/app/actions/runs/456/attempts/2",
  ]);
  expect(rows()).toEqual([
    expect.objectContaining({
      status: "completed",
      conclusion: "success",
      runner_name: "mk-1",
      event: "issue_comment",
      actor: "author",
      triggering_actor: "rerunner",
      lookup_at: null,
    }),
  ]);
  expect(
    f.observe
      .query("SELECT COUNT(*) AS n FROM github_webhook_deliveries")
      .get(),
  ).toEqual({ n: 6 });
  // Another job for this exact attempt can reuse run metadata without another GitHub call.
  expect((await send("queued", "sibling", { id: 124 })).status).toBe(204);
  await f.githubApp.processPending();
  expect(calls).toHaveLength(2);
  expect(rows()).toContainEqual(
    expect.objectContaining({
      job_id: 124,
      event: "issue_comment",
      actor: "author",
    }),
  );
});

test("GitHub webhook ignores unavailable repositories and recovers missing attempts after a manager restart", async () => {
  const calls: string[] = [];
  let offline = true;
  const f = await webhookFixture(async (url) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (offline) return new Response(null, { status: 503 });
    if (path === "/app/installations/20/access_tokens")
      return Response.json({
        token: "fixture",
        expires_at: "2030-01-01T00:00:00Z",
      });
    if (path === "/repos/team/app/actions/jobs/123") {
      return Response.json({
        id: 123,
        run_id: 456,
        run_attempt: 3,
        created_at: "2026-12-01T00:00:00Z",
      });
    }
    return Response.json({
      id: 456,
      run_attempt: 3,
      event: "pull_request_review",
      actor: { login: "author" },
    });
  });
  const payload = jobPayload("queued", {
    run_attempt: undefined,
    created_at: undefined,
  });
  const rows = () => f.observe.query("SELECT * FROM github_jobs").all();
  f.observe.run("UPDATE github_repositories SET enabled = 0");
  await f.post("workflow_job", payload, "off");
  f.observe.run("UPDATE github_repositories SET enabled = 1");
  await f.post("workflow_job", payload, "off");
  await f.post("workflow_job", { ...payload, installation: { id: 22 } });
  f.observe.run("UPDATE github_installations SET suspended_at = 1");
  await f.post("workflow_job", payload);
  f.observe.run("UPDATE github_installations SET suspended_at = NULL");
  expect(rows()).toEqual([]);
  expect(calls).toEqual([]);
  expect((await f.post("workflow_job", payload, "accepted")).status).toBe(204);
  await f.githubApp.processPending();
  expect(rows()[0]).toMatchObject({
    job_id: 123,
    status: "queued",
    run_attempt: null,
    event: null,
  });
  offline = false;
  f.advance(60_000);
  const replacement = createManager(f.parts);
  await replacement.githubApp.processPending();
  expect(calls.slice(-2)).toEqual([
    "/repos/team/app/actions/jobs/123",
    "/repos/team/app/actions/runs/456/attempts/3",
  ]);
  expect(rows()).toEqual([
    expect.objectContaining({
      job_id: 123,
      created_at: Date.parse("2026-12-01T00:00:00Z"),
      run_attempt: 3,
      event: "pull_request_review",
      actor: "author",
    }),
  ]);
});

test("GitHub webhook backs off both queues, protects pending receipts and stops after eight attempts", async () => {
  const calls: string[] = [];
  const logs: string[] = [];
  const f = await webhookFixture(
    async (url) => {
      calls.push(new URL(url).pathname);
      return new Response(null, { status: 403 });
    },
    (event) => logs.push(event),
  );
  const install = { action: "created", installation: { id: 20, app_id: 456 } };
  await f.post("installation", install, "pending");
  await f.post("workflow_job", jobPayload("queued"), "job");
  await f.githubApp.processPending();
  expect(calls).toHaveLength(2);
  f.advance(60_000);
  await f.githubApp.processPending();
  expect(calls).toHaveLength(4);
  f.advance(60_000);
  const runBatch = f.store.runBatch.bind(f.store);
  let batches = 0;
  f.store.runBatch = (statements) => {
    batches++;
    return runBatch(statements);
  };
  f.githubApp.resumePending();
  expect(batches).toBe(0);
  f.store.runBatch = runBatch;
  await f.githubApp.processPending();
  expect(calls).toHaveLength(4);
  f.advance(8 * 86_400_000);
  await f.post("ping", {}, "prune");
  expect(
    f.observe
      .query(
        "SELECT delivery_id FROM github_webhook_deliveries ORDER BY delivery_id",
      )
      .all(),
  ).toEqual([{ delivery_id: "pending" }, { delivery_id: "prune" }]);
  const replacement = createManager(f.parts);
  for (let attempt = 3; attempt <= 8; attempt++) {
    await replacement.githubApp.processPending();
    expect(calls).toHaveLength(2 * attempt);
    f.advance(64 * 60_000);
  }
  // Even losing the worker after the last reservation cannot start a ninth provider request.
  await createManager(f.parts).githubApp.processPending();
  expect(calls).toHaveLength(16);
  expect(
    f.observe
      .query(
        "SELECT refresh_at, refresh_attempts, refresh_failed_at FROM github_webhook_deliveries WHERE delivery_id = 'pending'",
      )
      .get(),
  ).toEqual({
    refresh_at: null,
    refresh_attempts: 8,
    refresh_failed_at: expect.any(Number),
  });
  expect(
    f.observe
      .query(
        "SELECT lookup_at, lookup_attempts, lookup_failed_at FROM github_jobs",
      )
      .get(),
  ).toEqual({
    lookup_at: null,
    lookup_attempts: 8,
    lookup_failed_at: expect.any(Number),
  });
  expect(logs).toContain("github-inventory-exhausted");
  expect(logs).toContain("github-job-exhausted");
  f.advance(401 * 86_400_000);
  await f.post("ping", {}, "prune-again");
  expect(f.observe.query("SELECT job_id FROM github_jobs").all()).toEqual([]);
});

test("GitHub webhook preserves a forwarded revocation on redelivery and reports cancelled refreshes separately", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const logs: string[] = [];
  const f = await webhookFixture(
    async () => {
      entered.resolve();
      await release.promise;
      return Response.json({
        id: 20,
        account: { login: "team", type: "Organization" },
        suspended_at: "2026-12-01T00:00:00Z",
      });
    },
    (event) => logs.push(event),
  );
  const installation = { id: 20, app_id: 456 };
  const revoke = (delivery: string) =>
    f.post("installation", { action: "suspend", installation }, delivery);
  try {
    await f.post(
      "installation",
      { action: "created", installation },
      "discovery",
    );
    await entered.promise;
    expect((await revoke("")).status).toBe(400);
    expect(
      f.observe.query("SELECT enabled FROM github_repositories").get(),
    ).toEqual({ enabled: 1 });
    expect((await revoke("preserved")).status).toBe(204);
    const revision = f.observe
      .query("SELECT revision FROM github_app_config")
      .get();
    expect((await revoke("preserved")).status).toBe(204);
    expect(
      f.observe.query("SELECT revision FROM github_app_config").get(),
    ).toEqual(revision);
    expect(
      f.observe.query("SELECT enabled FROM github_repositories").get(),
    ).toEqual({ enabled: 0 });
  } finally {
    release.resolve();
    await f.githubApp.processPending();
  }
  expect(logs).toContain("github-inventory-superseded");
  expect(logs).not.toContain("github-inventory-retry");
});

const pollToken = () =>
  Response.json({ token: "read-jobs", expires_at: "2030-01-01T00:00:00Z" });
const pollRun = {
  id: 456,
  run_attempt: 2,
  event: "push",
  actor: { login: "octo" },
};
const arrival = new Date(1_800_000_000_000 - 120_000).toISOString();
const pollJob = jobPayload("queued", { created_at: arrival }).workflow_job;

async function renewFor(
  f: Awaited<ReturnType<typeof webhookFixture>>,
  seconds: number,
) {
  for (let elapsed = 0; elapsed < seconds; elapsed += 10) {
    f.advance(10_000);
    await f.lease.step();
    await f.githubApp.reconcile(f.lease.lease!, false);
  }
}

test("GitHub poll repairs dropped deliveries and revisits jobs behind unchanged run listings", async () => {
  const urls: string[] = [];
  const tags: (string | null)[] = [];
  let cycle = 0;
  const f = await webhookFixture(async (url, init) => {
    const path = new URL(url);
    urls.push(path.pathname);
    if (path.pathname.endsWith("/access_tokens")) return pollToken();
    const tag = new Headers(init.headers).get("If-None-Match");
    tags.push(tag);
    if (path.pathname.endsWith("/runs")) {
      const status = path.searchParams.get("status")!;
      if (cycle === 1) return new Response(null, { status: 304 });
      return Response.json(
        { workflow_runs: !cycle && status === "in_progress" ? [pollRun] : [] },
        { headers: { ETag: status } },
      );
    }
    if (path.pathname.endsWith("/jobs/123")) {
      return Response.json({
        ...pollJob,
        status: "completed",
        conclusion: "cancelled",
        completed_at: "2027-01-15T08:01:00Z",
      });
    }
    const rows =
      cycle === 0
        ? [pollJob]
        : [
            {
              ...pollJob,
              status: "in_progress",
              runner_name: "new",
              started_at: "2027-01-15T08:00:00Z",
            },
            {
              ...pollJob,
              id: 124,
              created_at: new Date(
                1_800_000_000_000 - 86_400_001,
              ).toISOString(),
            },
          ];
    return Response.json({ jobs: rows });
  });
  const rows = () =>
    f.observe.query("SELECT * FROM github_jobs ORDER BY job_id").all();
  await renewFor(f, 60);
  expect(rows()).toEqual([
    expect.objectContaining({
      job_id: 123,
      event: "push",
      actor: "octo",
      lookup_at: null,
      run_attempt: 2,
      status: "queued",
      created_at: Date.parse(arrival),
    }),
  ]);
  expect(urls).toEqual([
    "/app/installations/20/access_tokens",
    "/repos/team/app/actions/runs",
    "/repos/team/app/actions/runs",
    "/repos/team/app/actions/runs/456/attempts/2/jobs",
  ]);
  await f.post("workflow_job", jobPayload("queued", { created_at: arrival }));
  cycle++;
  await renewFor(f, 60);
  expect(tags).toEqual([null, null, null, "queued", "in_progress", null]);
  // The two conditional 304s cost a quarter each. Reading jobs still costs one.
  expect(
    f.observe.query("SELECT next_at FROM github_poll_budget").get(),
  ).toEqual({ next_at: f.parts.now!() - 60_000 + 1500 });
  await f.post(
    "workflow_job",
    jobPayload("in_progress", {
      started_at: "2027-01-15T07:59:00Z",
      runner_name: "stale",
    }),
  );
  await f.post(
    "workflow_job",
    jobPayload("completed", { run_attempt: 1, conclusion: "failure" }),
  );
  expect(rows()).toEqual([
    expect.objectContaining({
      job_id: 123,
      status: "in_progress",
      runner_name: "new",
    }),
    expect.objectContaining({
      job_id: 124,
      status: "completed",
      conclusion: "expired",
    }),
  ]);
  cycle++;
  await renewFor(f, 60);
  expect(urls.at(-1)).toBe("/repos/team/app/actions/jobs/123");
  await f.post(
    "workflow_job",
    jobPayload("completed", {
      completed_at: "2027-01-15T08:00:44Z",
      conclusion: "failure",
    }),
  );
  await f.post("workflow_job", jobPayload("queued", { created_at: arrival }));
  expect(rows()[0]).toMatchObject({
    job_id: 123,
    status: "completed",
    conclusion: "cancelled",
  });
});

test("GitHub poll runs on claim, honors idle cadence and skips disabled and suspended repositories", async () => {
  let requests = 0;
  const f = await webhookFixture(async (url) => {
    requests++;
    if (url.endsWith("/access_tokens")) return pollToken();
    return Response.json({ workflow_runs: [] });
  });
  f.observe.run("UPDATE github_repositories SET enabled = 0");
  await renewFor(f, 60);
  f.observe.run("UPDATE github_repositories SET enabled = 1");
  f.observe.run("UPDATE github_installations SET suspended_at = 1");
  await renewFor(f, 60);
  expect(requests).toBe(0);
  f.observe.run("UPDATE github_installations SET suspended_at = NULL");
  await renewFor(f, 60);
  expect(requests).toBe(3);
  await renewFor(f, 240);
  expect(requests).toBe(3);
  await renewFor(f, 60);
  expect(requests).toBe(5);
  await f.lease.stop();
  const replacement = createManager({ ...f.parts, holderId: "takeover" });
  cleanup.push(() => replacement.lease.stop());
  await replacement.lease.step();
  await replacement.githubApp.reconcile(replacement.lease.lease!, false);
  expect(requests).toBe(8);
  f.advance(31_000);
  await replacement.lease.step();
  await replacement.githubApp.reconcile(replacement.lease.lease!, false);
  expect(requests).toBe(10);
});

test("GitHub poll respects installation-wide secondary and primary limits through takeover and alerts on stale repair", async () => {
  const errors: string[] = [];
  let requests = 0;
  let mode = "secondary";
  const f = await webhookFixture(
    async (url) => {
      requests++;
      if (mode === "secondary")
        return new Response(null, {
          status: 429,
          headers: { "Retry-After": "120" },
        });
      if (url.endsWith("/access_tokens")) return pollToken();
      if (mode === "primary")
        return Response.json(
          { workflow_runs: [] },
          {
            headers: {
              "X-RateLimit-Remaining": "0",
              "X-RateLimit-Reset": "1800001200",
            },
          },
        );
      return Response.json({ workflow_runs: [] });
    },
    (event) => {
      if (event.includes("error")) errors.push(event);
    },
  );
  f.observe.run(
    "INSERT INTO github_repositories (repository_id,installation_id,full_name,private,enabled) VALUES (3,20,'team/other',1,1)",
  );
  await renewFor(f, 60);
  const state = () =>
    f.observe
      .query(
        "SELECT last_reconciled_at,rate_limited_until FROM github_repositories",
      )
      .all();
  expect(state()).toEqual(
    Array(2).fill({
      last_reconciled_at: null,
      rate_limited_until: 1_800_000_180_000,
    }),
  );
  mode = "primary";
  f.advance(60_000);
  await f.lease.step();
  await f.githubApp.reconcile(f.lease.lease!, false);
  expect(requests).toBe(1);
  await renewFor(f, 60);
  expect(requests).toBe(3);
  expect(state()).toEqual(
    Array(2).fill({
      last_reconciled_at: null,
      rate_limited_until: 1_800_001_200_000,
    }),
  );
  f.advance(900_000);
  const facts = await readAlertFacts(f.store, "*", f.parts.now!());
  expect(facts.githubStale).toBe(2);
  expect(
    computeAlerts({ pools: [], budgets: null, now: f.parts.now!(), facts }).map(
      (a) => a.kind,
    ),
  ).toContain("github-reconcile-stale");
  expect(
    (await readAlertFacts(f.store, ["pool-a"], f.parts.now!())).githubStale,
  ).toBe(0);
  mode = "ok";
  f.advance(120_000);
  await f.lease.step();
  await f.githubApp.reconcile(f.lease.lease!, false);
  expect(state()).toEqual(
    Array(2).fill({
      last_reconciled_at: 1_800_001_200_000,
      rate_limited_until: null,
    }),
  );
  expect((await readAlertFacts(f.store, "*", f.parts.now!())).githubStale).toBe(
    0,
  );
  expect(errors).toEqual([]);
});

test("GitHub poll follows local pagination and drops in-flight results after a lease loss", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const urls: string[] = [];
  const next = {
    Link: '<https://example.test/other>; rel="next"',
    ETag: "first",
  };
  const f = await webhookFixture(async (url) => {
    urls.push(url);
    if (url.endsWith("/access_tokens")) return pollToken();
    if (url.includes("status=queued")) {
      return url.endsWith("page=1")
        ? Response.json({ workflow_runs: [] }, { headers: next })
        : Response.json({ workflow_runs: [pollRun] });
    }
    if (url.endsWith("page=1"))
      return Response.json({ jobs: [pollJob] }, { headers: next });
    started.resolve();
    await finish.promise;
    return Response.json({ jobs: [{ ...pollJob, id: 124 }] });
  });
  const task = f.githubApp.reconcile(f.lease.lease!, true);
  try {
    await started.promise;
    expect(urls).toHaveLength(5);
    expect(urls.every((url) => url.startsWith("https://api.github.com/"))).toBe(
      true,
    );
    await f.lease.stop();
  } finally {
    finish.resolve();
    await task;
  }
  expect(f.observe.query("SELECT job_id FROM github_jobs").all()).toEqual([
    { job_id: 123 },
  ]);
  expect(
    f.observe.query("SELECT last_reconciled_at FROM github_repositories").get(),
  ).toEqual({ last_reconciled_at: null });
});

test("GitHub poll distinguishes a missing job from a repository permission failure", async () => {
  let first = true;
  let lookups = 0;
  const f = await webhookFixture(async (url) => {
    if (url.endsWith("/access_tokens")) return pollToken();
    if (url.includes("/team/other/"))
      return Response.json(
        { message: "Resource not accessible by integration" },
        { status: 403 },
      );
    if (url.includes("/runs?"))
      return Response.json({
        workflow_runs: first && url.includes("status=queued") ? [pollRun] : [],
      });
    if (url.endsWith("/jobs/123")) {
      if (++lookups === 1) return new Response(null, { status: 404 });
      return Response.json({
        ...pollJob,
        status: "completed",
        conclusion: "success",
      });
    }
    if (url.endsWith("/jobs/124"))
      return Response.json({
        ...pollJob,
        id: 124,
        status: "completed",
        conclusion: "success",
      });
    return Response.json({
      jobs: [
        { ...pollJob, status: "in_progress", started_at: arrival },
        { ...pollJob, id: 124 },
      ],
    });
  });
  f.observe.run(
    "INSERT INTO github_repositories (repository_id,installation_id,full_name,private,enabled) VALUES (1,20,'team/other',1,1)",
  );
  await renewFor(f, 60);
  const firstScan = f.parts.now!();
  await renewFor(f, 60);
  expect(
    f.observe.query("SELECT DISTINCT received_at FROM github_jobs").all(),
  ).toEqual([{ received_at: firstScan }]);
  first = false;
  await renewFor(f, 60);
  expect(
    f.observe.query("SELECT status FROM github_jobs ORDER BY job_id").all(),
  ).toEqual([{ status: "in_progress" }, { status: "completed" }]);
  expect(
    f.observe
      .query(
        "SELECT last_reconciled_at FROM github_repositories ORDER BY repository_id",
      )
      .all(),
  ).toEqual([
    { last_reconciled_at: null },
    { last_reconciled_at: firstScan + 120_000 },
  ]);
  await renewFor(f, 14 * 60);
  expect(lookups).toBe(1);
  await renewFor(f, 60);
  expect(lookups).toBe(2);
  expect(
    f.observe
      .query("SELECT conclusion FROM github_jobs WHERE job_id = 123")
      .get(),
  ).toEqual({ conclusion: "success" });
});

test("GitHub poll checks overdue jobs before expiry and accepts delayed starts only for local expirations", async () => {
  const created_at = new Date(
    1_800_000_000_000 - 86_400_000 + 90_000,
  ).toISOString();
  const started_at = new Date(1_800_000_000_000 + 80_000).toISOString();
  let queued = true;
  const f = await webhookFixture(async (url) => {
    if (url.endsWith("/access_tokens")) return pollToken();
    if (url.includes("/runs?"))
      return Response.json({
        workflow_runs: queued && url.includes("status=queued") ? [pollRun] : [],
      });
    if (url.endsWith("/jobs/123"))
      return Response.json({
        ...pollJob,
        created_at,
        status: "completed",
        conclusion: "cancelled",
        completed_at: started_at,
      });
    if (url.endsWith("/jobs/124"))
      return Response.json({ ...pollJob, id: 124, created_at });
    return Response.json({
      jobs: [
        { ...pollJob, created_at },
        { ...pollJob, id: 124, created_at },
      ],
    });
  });
  await renewFor(f, 60);
  queued = false;
  await renewFor(f, 60);
  const rows = () =>
    f.observe
      .query("SELECT status, conclusion FROM github_jobs ORDER BY job_id")
      .all();
  expect(rows()).toEqual([
    { status: "completed", conclusion: "cancelled" },
    { status: "completed", conclusion: "expired" },
  ]);
  await f.post("workflow_job", jobPayload("queued", { id: 124, created_at }));
  expect(rows()[1]).toEqual({ status: "completed", conclusion: "expired" });
  for (const id of [123, 124])
    await f.post(
      "workflow_job",
      jobPayload("in_progress", { id, created_at, started_at }),
    );
  expect(rows()).toEqual([
    { status: "completed", conclusion: "cancelled" },
    { status: "in_progress", conclusion: null },
  ]);
});

test("GitHub poll keeps approval waits on idle cadence and wakes for a queued delivery", async () => {
  let lists = 0;
  let direct = 0;
  const waiting = {
    ...pollJob,
    status: "waiting",
    created_at: new Date(1_800_000_000_000 - 2 * 86_400_000).toISOString(),
  };
  const f = await webhookFixture(async (url) => {
    if (url.endsWith("/access_tokens")) return pollToken();
    if (url.includes("/runs?")) {
      lists++;
      return Response.json({ workflow_runs: lists === 1 ? [pollRun] : [] });
    }
    if (url.endsWith("/jobs/123")) {
      direct++;
      return Response.json(waiting);
    }
    return Response.json({ jobs: [waiting] });
  });
  await renewFor(f, 120);
  expect(lists).toBe(4);
  expect(direct).toBe(1);
  // Even a takeover scan during the delay skips the direct lookup.
  await renewFor(f, 60);
  await f.githubApp.reconcile(f.lease.lease!, true);
  expect(lists).toBe(6);
  expect(direct).toBe(1);
  await renewFor(f, 240);
  expect(lists).toBe(6);
  expect(direct).toBe(1);
  expect(f.observe.query("SELECT status FROM github_jobs").get()).toEqual({
    status: "waiting",
  });
  await renewFor(f, 60);
  expect(direct).toBe(2);
  await f.post("workflow_job", jobPayload("queued", { created_at: arrival }));
  await renewFor(f, 60);
  expect(direct).toBe(3);
});

test("a throttled scan still expires an overdue queue entry", async () => {
  const f = await webhookFixture(async (url) => {
    if (url.endsWith("/access_tokens")) return pollToken();
    if (url.includes("/runs?"))
      return Response.json({ workflow_runs: [pollRun] });
    return Response.json({
      jobs: [
        {
          ...pollJob,
          created_at: new Date(
            1_800_000_000_000 - 86_400_000 + 90_000,
          ).toISOString(),
        },
      ],
    });
  });
  await renewFor(f, 60);
  f.observe.run("UPDATE github_repositories SET rate_limited_until = ?", [
    f.parts.now!() + 120_000,
  ]);
  await renewFor(f, 60);
  expect(f.observe.query("SELECT conclusion FROM github_jobs").get()).toEqual({
    conclusion: "expired",
  });
});

test("GitHub label routes use live pool priority, repository selection and a scoped unrouted list", async () => {
  const f = await webhookFixture(
    async (url) =>
      url.endsWith("/access_tokens")
        ? Response.json({
            token: "fixture",
            expires_at: "2030-01-01T00:00:00Z",
          })
        : Response.json({ id: 456, run_attempt: 2, event: "push" }),
    undefined,
    "1234:admin:*",
  );
  seed(f.observe);
  const editor = await sessionWithCsrf(f.send);
  const read = async (suffix = "") =>
    (
      await f.send(appSettings + suffix, { headers: editor({}).headers })
    ).json();
  expect((await read()).routes).toEqual([]);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  f.observe
    .run(`INSERT INTO pools (pool_id, routing_backend, region, registry_id, name_pattern, desired_version)
    VALUES ('light', 'github', 'DE', 'registry', 'light-%d', '0.1.0')`);
  f.observe.run(
    "INSERT INTO github_repositories (repository_id, installation_id, full_name, private, enabled) VALUES (3, 20, 'team/lib', 0, 1)",
  );
  expect((await read()).routes).toHaveLength(2);
  const set = async (
    poolId: string,
    position: number,
    labelSets: string[][],
    repositories: number[] = [],
    status = 200,
  ) => {
    const revision = (await read()).revision;
    const data = {
      action: "routing",
      revision,
      poolId,
      poolRevision: 0,
      position,
      labelSets,
      repositories,
    };
    const response = await f.send(appSettings, editor(data));
    expect(response.status).toBe(status);
    if (status === 200)
      expect((await f.send(appSettings, editor(data))).status).toBe(409);
  };
  await set("pool-b", 1, [["linux"]], [], 409);
  await set("light", 1, [["linux", "LINUX"]], [], 400);
  await set("light", 1, [["magickites-job-123"]], [], 400);
  await set("light", 1, [["ubuntu-latest"]], [], 400);
  await set("light", 1, [], [], 400);
  await set("light", 1, [["linux"]], [404], 400);
  await set("light", 1, [
    ["self-hosted", "linux"],
    ["LÉGER", "français"],
  ]);
  const heavy = ["self-hosted", "Linux", "Heavy"];
  await set("pool-a", 2, [heavy], [2]);
  const queue = async (id: number, labels: string[], repository = 2) => {
    const payload = jobPayload("queued", { id, labels });
    payload.repository.id = repository;
    expect((await f.post("workflow_job", payload)).status).toBe(204);
    await f.githubApp.processPending();
  };
  await queue(100, ["léger", "FRANÇAIS"]);
  await queue(101, ["HEAVY", "Self-Hosted", "linux", "magickites-job-101"]);
  await queue(102, heavy, 3);
  await queue(103, ["linux"]);
  await queue(108, ["self-hosted", "linux", "gpu"]);
  await queue(109, ["ubuntu-latest"]);
  await queue(110, ["self-hosted", "linux", "LINUX"]);
  for (const [i, image] of [
    "ubuntu-24.04-arm",
    "Windows-Latest",
    "macOS-15",
    "xcode-27",
  ].entries()) {
    await queue(104 + i, [image, "self-hosted", "linux"]);
  }
  const matches = () =>
    f.observe
      .query(
        "SELECT job_id, pool_id FROM github_job_routes WHERE routing = 'routed' ORDER BY job_id",
      )
      .all();
  expect(matches()).toEqual([
    { job_id: 100, pool_id: "light" },
    { job_id: 101, pool_id: "pool-a" },
    { job_id: 110, pool_id: "light" },
  ]);
  expect(
    (await read("?unrouted=1")).jobs.map((job: { id: number }) => job.id),
  ).toEqual([108, 107, 106, 105, 104, 103, 102]);
  expect((await read("?unrouted=1&includeHosted=1")).jobs[0].id).toBe(109);
  expect(await githubRegistration(f.store, "light", 102)).toBeNull();
  expect(await githubRegistration(f.store, "light", 108)).toBeNull();
  expect(await githubRegistration(f.store, "light", 110)).toMatchObject({
    labels: ["self-hosted", "linux"],
  });
  expect((await read("?unrouted=1&before=104")).jobs).toEqual([
    { id: 103, runId: 456, repository: "team/app", labels: ["linux"] },
    { id: 102, runId: 456, repository: "team/lib", labels: heavy },
  ]);
  expect(await githubRegistration(f.store, "light", 100)).toMatchObject({
    labels: ["LÉGER", "français"],
  });
  const jit = await githubRegistration(f.store, "pool-a", 101);
  expect(jit).toMatchObject({
    repositoryId: 2,
    labels: heavy,
    name: expect.stringMatching(/^mk-/),
  });
  expect((await githubRegistration(f.store, "pool-a", 101))?.name).not.toBe(
    jit?.name,
  );
  expect(await githubRegistration(f.store, "pool-a", 102)).toBeNull();
  expect(await githubRegistration(f.store, "light", 103)).toBeNull();
  f.observe.run("UPDATE github_installations SET suspended_at = 1");
  expect(await githubRegistration(f.store, "pool-a", 101)).toBeNull();
  expect((await read("?unrouted=1")).jobs).toEqual([]);
  f.observe.run("UPDATE github_installations SET suspended_at = NULL");
  await set("light", 1, [heavy]);
  expect(matches()).toEqual([
    { job_id: 101, pool_id: "light" },
    { job_id: 102, pool_id: "light" },
  ]);
  await set("light", 3, [heavy]);
  expect(matches()).toEqual([
    { job_id: 101, pool_id: "pool-a" },
    { job_id: 102, pool_id: "light" },
  ]);
  f.observe.run("UPDATE pools SET archived_at = 1 WHERE pool_id = 'light'");
  expect(matches()).toEqual([{ job_id: 101, pool_id: "pool-a" }]);
  f.observe.run("DELETE FROM github_repositories WHERE repository_id = 2");
  expect(matches()).toEqual([]);
  expect((await read()).routes[0].repositories).toEqual([2]);
  expect((await read("?unrouted=1")).jobs).toEqual([
    expect.objectContaining({ id: 102 }),
  ]);
  f.observe.run("UPDATE github_repositories SET enabled = 0");
  expect((await read("?unrouted=1")).jobs).toEqual([]);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'buildkite' WHERE pool_id = 'pool-a'",
  );
  expect(
    f.observe
      .query("SELECT * FROM pool_label_routes WHERE pool_id = 'pool-a'")
      .all(),
  ).toEqual([]);
  expect((await read()).routes).toEqual([]);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  expect((await read()).routes).toMatchObject([
    { poolId: "pool-a", position: 2, labelSets: [heavy], repositories: [2] },
  ]);
  expect(f.createdRequests).toEqual([]);
});

test("an unchanged poll restores missing Unicode routing keys once after migration", async () => {
  const f = await webhookFixture(async (url) => {
    if (url.endsWith("/access_tokens")) return pollToken();
    if (url.includes("/runs?"))
      return Response.json({
        workflow_runs: url.includes("status=queued") ? [pollRun] : [],
      });
    return Response.json({ jobs: [{ ...pollJob, labels: ["LÉGER"] }] });
  });
  seed(f.observe);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  f.observe.run(
    `UPDATE pool_label_route_settings SET labels_json = '["léger"]', label_keys = '["léger"]' WHERE pool_id = 'pool-a'`,
  );
  await renewFor(f, 60);
  f.observe.run("UPDATE github_jobs SET label_keys = NULL WHERE job_id = 123");
  const route = () =>
    f.observe
      .query(
        "SELECT pool_id, received_at FROM github_job_routes WHERE job_id = 123",
      )
      .get();
  expect(route()).toMatchObject({ pool_id: null });
  await renewFor(f, 60);
  const restored = route();
  expect(restored).toEqual({ pool_id: "pool-a", received_at: f.parts.now!() });
  await renewFor(f, 60);
  expect(route()).toEqual(restored);
});

async function dispatchFixture(
  onJit?: () => void,
  remove?: (url: string) => Response,
  log?: ManagerParts["log"],
  lookup?: (url: string) => Response | undefined,
) {
  const deletions: string[] = [];
  const registrations: {
    name: string;
    labels: string[];
    work_folder: string;
  }[] = [];
  const f = await webhookFixture(
    async (url, init) => {
      if (url.endsWith("/access_tokens")) return pollToken();
      const reply = lookup?.(url);
      if (reply) return reply;
      if (url.endsWith("/runs/457/attempts/2"))
        return Response.json({
          id: 457,
          run_attempt: 2,
          event: "pull_request",
        });
      if (url.endsWith("/runs/456/attempts/2"))
        return Response.json({
          id: 456,
          run_attempt: 2,
          event: "push",
          actor: { login: "dev" },
        });
      if (url.endsWith("/collaborators/dev"))
        return new Response(null, { status: 204 });
      if (init.method === "DELETE") {
        deletions.push(url);
        return remove?.(url) ?? new Response(null, { status: 204 });
      }
      if (
        url ===
        "https://api.github.com/repos/team/app/actions/runners/generate-jitconfig"
      ) {
        const data = JSON.parse(String(init.body));
        registrations.push(data);
        onJit?.();
        return Response.json(
          {
            runner: { id: registrations.length, name: data.name },
            encoded_jit_config: "YWJj",
          },
          { status: 201 },
        );
      }
      throw new Error("Unexpected GitHub request");
    },
    log,
    "1234:admin:*",
    true,
  );
  seed(f.observe);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared', cluster_id = ? WHERE pool_id = 'pool-a'",
    [newPool.clusterId],
  );
  f.observe.run(
    "UPDATE pools SET queue_key = 'other', queue_id = ? WHERE pool_id = 'pool-b'",
    [otherQueueId],
  );
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state,
      create_request_key, created_at) VALUES ('runner-b', 'pool-a', 2, 'ci-02', 'app-b', 'digest', 'ready', 'request-b', 1)`);
  const runner = async (id: string) => {
    const credential = mintRunnerToken();
    await f.store.runBatch([
      issueRunnerCredential("runner-" + id, credential.hash),
    ]);
    return (body?: object) =>
      f.send("/v1/runner/" + (body ? "report" : "claim"), {
        method: "POST",
        body: JSON.stringify(body ?? { waitSeconds: 0, podId: "pod-1" }),
        headers: {
          Authorization: "Bearer " + credential.token,
          "X-Forwarded-Proto": "https",
          "Content-Type": "application/json",
          "X-MagicKites-Runner-Id": "runner-" + id,
          "X-MagicKites-App-Id": "app-" + id,
        },
      });
  };
  const labels = ["self-hosted", "Linux", "x64", "MagicKites"];
  const postJob = async (
    id: number,
    action = "queued",
    fields: object = {},
  ) => {
    const result = await f.post(
      "workflow_job",
      jobPayload(action, {
        id,
        labels,
        created_at: new Date(f.parts.now!() - 5000 + id).toISOString(),
        ...fields,
      }),
    );
    expect(result.status).toBe(204);
    await f.githubApp.processPending();
  };
  f.parts.buildkite.listLiveJobs = async () => ({
    waiting: [],
    running: [],
    recentFailed: [],
  });
  return {
    ...f,
    a: await runner("a"),
    b: await runner("b"),
    registrations,
    deletions,
    labels,
    postJob,
  };
}

test("pool priority orders GitHub and Buildkite together in Jobs and supervisor claims", async () => {
  const f = await dispatchFixture();
  const edit = await sessionWithCsrf(f.send);
  const read = async (path: string) =>
    (await f.send(path, { headers: edit({}).headers })).json();
  const settings = async (fields: object) => {
    const { routes, revision } = await read(appSettings);
    return (
      await f.send(
        appSettings,
        edit({ ...routes[0], action: "routing", revision, ...fields }),
      )
    ).status;
  };
  expect((await read(appSettings)).routes[0]).toMatchObject({
    priorityEnabled: false,
    honorBuildkitePriority: false,
    priorityAgingMinutes: null,
  });
  expect(await settings({ priorityAgingMinutes: -1 })).toBe(400);
  expect(
    await settings({ labelSets: [["self-hosted", "magickites-priority-low"]] }),
  ).toBe(400);
  const created_at = new Date(f.parts.now!() - 8000).toISOString();
  await f.postJob(130, "queued", {
    created_at,
    labels: [...f.labels, "magickites-priority-low"],
  });
  await f.postJob(126, "queued", { created_at });
  await f.postJob(140, "queued", {
    labels: [...f.labels, "MagicKites-priority-high"],
  });
  const client = new BuildkiteReadClient({
    organization: "org",
    token: "fixture",
    fetch: async (_url, init) =>
      scheduledJobsResponse(init, [
        {
          id: jobId,

          rules: ["queue=ci-linux"],
          priority: 7,
          runnableAt: created_at,
        },
      ]),
  });
  f.parts.buildkite.listLiveJobs = client.listLiveJobs.bind(client);
  f.parts.buildkiteWrite.createQueueAgentToken = async () => "fixture";
  const providerWrite = mock(async () => {
    throw new Error("Unexpected provider priority write");
  });
  f.parts.buildkiteWrite.reprioritizeJob = providerWrite;
  f.advance(16_000);
  const queue = async () => (await read("/v1/jobs?pool=pool-a")).waiting;
  const ids = async () => (await queue()).map((job: { id: string }) => job.id);
  const move = async (
    receiptId: number,
    direction: string,
    poolId = "pool-a",
  ) => f.send("/v1/jobs/reorder", edit({ receiptId, direction, poolId }));
  expect(await ids()).toEqual(["130", "126", jobId, "140"]);
  const low = (await queue())[0].receiptId;
  expect((await move(low, "down")).status).toBe(409);
  expect(await settings({ priorityEnabled: true })).toBe(200);
  expect(await ids()).toEqual(["140", "126", jobId, "130"]);
  expect(await settings({ honorBuildkitePriority: true })).toBe(200);
  expect(await ids()).toEqual([jobId, "140", "126", "130"]);
  const bk = (await queue())[0].receiptId;
  expect(
    (
      await f.send(
        "/v1/jobs/reorder",
        edit({ jobId, pipelineSlug: "ci", buildNumber: 1, direction: "down" }),
      )
    ).status,
  ).toBe(409);
  expect((await move(low, "top", "pool-b")).status).toBe(409);
  expect((await move(bk, "down")).status).toBe(200);
  expect(await ids()).toEqual(["140", jobId, "126", "130"]);
  expect((await move(low, "up")).status).toBe(200);
  expect(await ids()).toEqual(["140", jobId, "130", "126"]);
  expect((await move(low, "top")).status).toBe(200);
  f.advance(6000);
  expect(await ids()).toEqual(["130", "140", jobId, "126"]);
  expect(
    f.observe
      .query(
        "SELECT priority_source, priority_set_by FROM routed_jobs WHERE id = ?",
      )
      .get(low),
  ).toEqual({ priority_source: "manual", priority_set_by: 1234 });
  expect((await f.a()).status).toBe(200);
  expect(f.registrations[0]?.labels).toContain("magickites-priority-low");
  expect((await move(low, "down")).status).toBe(409);
  expect(providerWrite).not.toHaveBeenCalled();
});

test("moving one receipt in a FIFO tie preserves ordinary priority for later GitHub arrivals", async () => {
  const f = await dispatchFixture();
  f.observe.run(
    "UPDATE pools SET priority_enabled = 1 WHERE pool_id = 'pool-a'",
  );
  const edit = await sessionWithCsrf(f.send);
  const queue = async () =>
    (
      await (
        await f.send("/v1/jobs?pool=pool-a", { headers: edit({}).headers })
      ).json()
    ).waiting;
  const ids = async () =>
    (await queue()).map((row: { id: string }) => Number(row.id));
  for (const id of [101, 102, 103, 104, 105, 106]) await f.postJob(id);
  const receiptId = (await queue())[5].receiptId;
  const move = await f.send(
    "/v1/jobs/reorder",
    edit({ poolId: "pool-a", receiptId, direction: "up" }),
  );
  expect(move.status).toBe(200);
  expect(await ids()).toEqual([101, 102, 103, 104, 106, 105]);
  expect(
    f.observe
      .query(
        "SELECT github_id FROM queue_receipts WHERE priority_set_by IS NOT NULL",
      )
      .all(),
  ).toEqual([{ github_id: 106 }]);
  await f.postJob(107, "queued", {
    labels: [...f.labels, "magickites-priority-high"],
  });
  expect(await ids()).toEqual([107, 101, 102, 103, 104, 106, 105]);
  expect((await f.a()).status).toBe(200);
  expect(f.registrations[0]?.labels).toContain("magickites-priority-high");
  f.observe.run(
    "UPDATE pools SET priority_enabled = 0 WHERE pool_id = 'pool-a'",
  );
  expect(await ids()).toEqual([101, 102, 103, 104, 105, 106]);
});

test("shared Jobs scopes receipts by pool and keeps tagged Buildkite work visible outside dispatch", async () => {
  const f = await dispatchFixture();
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-b'",
  );
  const edit = await sessionWithCsrf(f.send);
  const client = new BuildkiteReadClient({
    organization: "org",
    token: "fixture",
    fetch: async (_url, init) =>
      scheduledJobsResponse(init, [
        {
          id: jobId,

          rules: ["queue=other"],
          priority: 0,
          runnableAt: new Date(f.parts.now!()).toISOString(),
        },
        {
          id: queueId,

          rules: ["queue=ci-linux", "gpu=true"],
          priority: 9,
          runnableAt: new Date(f.parts.now!()).toISOString(),
        },
      ]),
  });
  f.parts.buildkite.listLiveJobs = client.listLiveJobs.bind(client);
  await f.postJob(123);
  f.advance(16_000);
  const queue = async (path: string) =>
    (
      await (
        await f.send("/v1/jobs" + path, { headers: edit({}).headers })
      ).json()
    ).waiting;
  const all = await queue("");
  expect(all).toContainEqual(
    expect.objectContaining({
      id: jobId,
      poolId: "pool-b",
      receiptId: expect.any(Number),
    }),
  );
  const scoped = await queue("?pool=pool-a");
  expect(scoped.map((row: { id: string }) => row.id)).toEqual(["123", queueId]);
  expect(scoped[1]).toMatchObject({
    source: "buildkite",
    providerOnly: true,
    waitingReason: "Waiting in Buildkite",
  });
  expect(scoped[1].receiptId).toBeUndefined();
  expect(
    f.observe
      .query("SELECT id FROM queue_receipts WHERE buildkite_id = ?")
      .get(queueId),
  ).toBeNull();
  expect(
    (await queue("?pool=pool-b")).map((row: { id: string }) => row.id),
  ).toEqual([jobId]);
});

for (const targetAge of [59_000, 61_000]) {
  test(`GitHub manual priority stays beside a target aged ${targetAge}ms across both aging thresholds`, async () => {
    const f = await dispatchFixture();
    f.observe.run(
      "UPDATE pools SET priority_enabled = 1, priority_aging_minutes = 1 WHERE pool_id = 'pool-a'",
    );
    const edit = await sessionWithCsrf(f.send);
    const queue = async () =>
      (
        await (
          await f.send("/v1/jobs?pool=pool-a", { headers: edit({}).headers })
        ).json()
      ).waiting;
    const now = f.parts.now!();
    const movedAt = now - 57_000;
    await f.postJob(110, "queued", {
      created_at: new Date(now - targetAge).toISOString(),
    });
    await f.postJob(111, "queued", {
      created_at: new Date(movedAt).toISOString(),
      labels: [...f.labels, "magickites-priority-low"],
    });
    const receiptId = (await queue())[1].receiptId;
    const move = await f.send(
      "/v1/jobs/reorder",
      edit({ poolId: "pool-a", receiptId, direction: "up" }),
    );
    expect(move.status).toBe(200);
    const check = async (priority: number) => {
      expect(await queue()).toMatchObject([
        { id: "111", priority, prioritySource: "manual", queuedAt: movedAt },
        {
          id: "110",
          priority,
          prioritySource: "default",
          queuedAt: now - targetAge,
        },
      ]);
    };
    await check(targetAge > 60_000 ? 1 : 0);
    f.advance(1500);
    await check(1);
    f.advance(2000);
    await check(1);
    expect((await f.a()).status).toBe(200);
    expect(f.registrations[0]?.labels).toContain("magickites-priority-low");
  });
}

test("GitHub priority ages once, keeps ordinary jobs eligible, and preserves JIT labels", async () => {
  const f = await dispatchFixture();
  f.observe.run(
    "UPDATE pools SET priority_enabled = 1, priority_aging_minutes = 1 WHERE pool_id = 'pool-a'",
  );
  await f.postJob(121, "queued", {
    labels: [...f.labels, "magickites-priority-low"],
    created_at: new Date(f.parts.now!() - 180_000).toISOString(),
  });
  await f.postJob(122);
  await f.postJob(123, "queued", {
    labels: [...f.labels, "magickites-priority-high"],
  });
  expect((await f.a()).status).toBe(200);
  expect(f.registrations[0]?.labels).toContain("magickites-priority-high");
  expect((await f.b()).status).toBe(200);
  expect(f.registrations[1]?.labels).toContain("magickites-priority-low");
});

test("GitHub priority cannot promote a held job or bypass an overlapping hold", async () => {
  const f = await dispatchFixture();
  const edit = await sessionWithCsrf(f.send);
  const read = async (path: string) =>
    (await f.send(path, { headers: edit({}).headers })).json();
  const { routes, revision } = await read(appSettings);
  const updated = await f.send(
    appSettings,
    edit({
      ...routes[0],
      revision,
      action: "routing",
      priorityEnabled: true,
      forkPolicy: "require-approval",
    }),
  );
  expect((await updated.json()).routes[0]).toMatchObject({
    priorityEnabled: true,
    forkPolicy: "require-approval",
  });
  const labels = [...f.labels, "magickites-priority-high"];
  const fields = { run_id: 457, labels };
  await f.postJob(120, "waiting", fields);
  const held = async () =>
    (await read(heldPath)).jobs.find((row: { id: number }) => row.id === 120);
  expect(await held()).toMatchObject({ reason: "github-waiting" });
  const state = () =>
    f.observe
      .query(
        "SELECT state, priority, priority_source, policy_result, approved_by FROM routed_jobs WHERE external_id = '120'",
      )
      .get();
  expect(state()).toMatchObject({
    state: "github-waiting",
    priority: 1,
    priority_source: "label",
  });
  await f.postJob(120, "queued", fields);
  const pending = await held();
  expect(pending.reason).toBe("needs-approval");
  expect(state()).toMatchObject({
    state: "approval",
    policy_result: "needs-approval",
  });
  await f.postJob(121, "queued", { labels });
  expect(
    (
      await f.send(
        "/v1/jobs/reorder",
        edit({
          poolId: "pool-a",
          receiptId: pending.receipt,
          direction: "top",
        }),
      )
    ).status,
  ).toBe(409);
  expect((await f.a()).status).toBe(204);
  expect(
    (await f.send(heldPath, edit({ ...pending, action: "approve" }))).status,
  ).toBe(200);
  expect(state()).toEqual({
    state: "waiting",
    priority: 1,
    priority_source: "label",
    policy_result: "allowed",
    approved_by: 1234,
  });
  expect((await f.a()).status).toBe(200);
  expect(f.registrations[0]?.labels).toContain("magickites-priority-high");
});

test("priority labels preserve strict GitHub matching, subset holds and the 100-label limit", async () => {
  const f = await dispatchFixture();
  f.observe
    .run(`UPDATE pools SET routing_backend = 'github', org_slug = NULL, cluster_id = NULL, queue_id = NULL,
      queue_key = NULL, encrypted_agent_token = NULL, strict_fifo = 1, priority_enabled = 1 WHERE pool_id = 'pool-a'`);
  const labels = Array.from({ length: 98 }, (_, i) => `label-${i}`);
  f.observe.run(
    "UPDATE pool_label_route_settings SET labels_json = ? WHERE pool_id = 'pool-a'",
    [JSON.stringify(labels)],
  );
  const high = "magickites-priority-high";
  const unique = "magickites-job-123";
  await f.postJob(123, "queued", { labels: [...labels, high, unique] });
  await f.postJob(124, "queued", { labels: [labels[0], high] });
  expect((await f.a()).status).toBe(204);
  await f.postJob(124, "completed", {
    conclusion: "cancelled",
    completed_at: new Date(f.parts.now!()).toISOString(),
  });
  expect((await f.a()).status).toBe(200);
  expect(f.registrations[0]?.labels).toEqual([...labels, high, unique]);
  labels.push("one-too-many");
  f.observe.run(
    "UPDATE pool_label_route_settings SET labels_json = ? WHERE pool_id = 'pool-a'",
    [JSON.stringify(labels)],
  );
  await f.postJob(125, "queued", {
    labels: [...labels, high, "magickites-job-125"],
  });
  expect((await f.b()).status).toBe(204);
  expect(f.registrations).toHaveLength(1);
});

test("supervisor FIFO claims the earlier shared job, fences both runners and reconciles the actual GitHub start", async () => {
  const f = await dispatchFixture();
  f.observe.run(
    "UPDATE runners SET supervised = 1 WHERE runner_id = 'runner-a'",
  );
  const tokens: Record<string, unknown>[] = [];
  const purposes: string[] = [];
  const options = {
    organization: "example-org",
    token: "fixture",
    meter: (purpose: string) => () => {
      purposes.push(purpose);
    },
    fetch: async (url: URL, init: RequestInit) => {
      if (url.pathname.endsWith("/tokens")) {
        const body = JSON.parse(String(init.body));
        tokens.push(body);
        // Buildkite evaluates whole seconds against its clock at creation.
        const expiry = Math.floor(Date.parse(body.expires_at) / 1000) * 1000;
        const createdAt = f.now() + 10_000;
        if (!(expiry - createdAt >= 600_000)) {
          return Response.json(
            { message: "Validation failed: expires_at is too soon" },
            { status: 422 },
          );
        }
        return Response.json(
          { ...body, token: "order-token" },
          { status: 201 },
        );
      }
      return scheduledJobsResponse(init, [
        {
          id: jobId,

          rules: ["queue=ci-linux"],
          priority: -2,
          runnableAt: new Date(f.parts.now!() - 8000).toISOString(),
        },
        {
          id: queueId,

          rules: ["queue=ci-linux", "gpu=true"],
          priority: 9,
          runnableAt: new Date(f.parts.now!() - 9000).toISOString(),
        },
      ]);
    },
  };
  const read = new BuildkiteReadClient(options);
  const write = new BuildkiteWriteClient(options);
  f.parts.buildkite.listLiveJobs = read.listLiveJobs.bind(read);
  f.parts.buildkiteWrite.createQueueAgentToken =
    write.createQueueAgentToken.bind(write);
  await f.postJob(123);
  await f.postJob(124);
  f.advance(999);
  const first = await f.a();
  expect(first.status).toBe(200);
  const order = await first.json();
  expect(order).toMatchObject({
    action: "run",
    jobId,
    source: "buildkite",
    agentToken: "order-token",
  });
  expect(tokens[0]).toMatchObject({
    allow_all_queues: false,
    allowed_queue_ids: [queueId],
  });
  expect(purposes.at(-1)).toBe("jobs");
  expect(Date.parse(String(tokens[0]!.expires_at)) - f.parts.now!()).toBe(
    660_000 - 999,
  );
  expect((await f.a()).status).toBe(204);
  const next = await (await f.b()).json();
  expect(next).toMatchObject({
    action: "run",
    source: "github",
    jitConfig: "YWJj",
  });
  expect(f.registrations[0]).toMatchObject({
    name: next.runnerName,
    labels: ["self-hosted", "linux", "x64", "magickites"],
    work_folder: "/var/lib/buildkite-agent/builds",
  });
  expect((await f.a({ event: "started", claimId: next.claimId })).status).toBe(
    409,
  );
  expect((await f.b({ event: "started", claimId: next.claimId })).status).toBe(
    204,
  );
  const started_at = new Date(f.parts.now!()).toISOString();
  await f.postJob(124, "in_progress", {
    runner_name: next.runnerName,
    started_at,
  });
  const finish = {
    event: "finished",
    claimId: order.claimId,
    exitStatus: 0,
    cancelled: false,
    cleanupOk: true,
  };
  expect((await f.a({ event: "started", claimId: order.claimId })).status).toBe(
    204,
  );
  expect((await f.a(finish)).status).toBe(204);
  expect((await f.a(finish)).status).toBe(204);
  const displaced = await (await f.a()).json();
  expect(displaced.source).toBe("github");
  expect(displaced.runnerName).not.toBe(next.runnerName);
  expect(
    f.observe
      .query(
        "SELECT state, runner_id FROM routed_jobs WHERE source = 'github' ORDER BY external_id",
      )
      .all(),
  ).toEqual([
    { state: "claimed", runner_id: "runner-a" },
    { state: "running", runner_id: "runner-b" },
  ]);
  await f.postJob(124, "completed", {
    runner_name: next.runnerName,
    conclusion: "success",
    started_at,
    completed_at: new Date(f.parts.now!() + 1000).toISOString(),
    workflow_name: "CI",
    head_branch: "main",
    name: "tests",
  });
  expect(
    f.observe
      .query(
        "SELECT runner_id, source, outcome, pipeline_name, branch, label, repository FROM analytics_jobs",
      )
      .get(),
  ).toEqual({
    runner_id: "runner-b",
    source: "github",
    outcome: "passed",
    pipeline_name: "CI",
    branch: "main",
    label: "tests",
    repository: "team/app",
  });

  // The acquisition wrapper exited zero, but only Buildkite knows which agent won and how the job ended.
  let app = "app-b";
  const provider = new BuildkiteReadClient({
    organization: "org",
    token: "fixture",
    fetch: async (_url, init) => {
      const { variables } = JSON.parse(String(init.body));
      expect(variables).toEqual({ s0: "org/" + jobId });
      return Response.json({
        data: {
          j0: {
            uuid: jobId,
            startedAt: started_at,
            finishedAt: started_at,
            state: "FINISHED",
            passed: false,
            softFailed: false,
            exitStatus: "7",
            agent: {
              uuid: agentId,
              clusterQueue: { uuid: queueId },
              metaData: [
                "bunny-app-id=" + app,
                "bunny-pod-id=pod",
                "bunny-region=DE",
              ],
            },
          },
        },
      });
    },
  });
  const { headers } = (await sessionWithCsrf(f.send))({});
  // A long job can finish after its last queue sighting is already a day old.
  f.observe.run(
    "UPDATE queue_receipts SET observed_at = 0 WHERE buildkite_id = ?",
    [jobId],
  );
  const refresh = async () => {
    await f.lease.step();
    const lease = f.lease.lease;
    if (!lease) throw new Error("Lease missing");
    await syncBuildkiteJobs(f.store, lease, {
      running: [],
      waiting: [],
      recentFailed: [],
    });
  };
  const receipt = () =>
    f.observe
      .query("SELECT id FROM queue_receipts WHERE buildkite_id = ?")
      .get(jobId);
  const history = async () => {
    await refresh();
    await collectAnalyticsJobs({
      store: f.store,
      lease: () => f.lease.lease,
      now: f.now,
      buildkite: provider,
    });
    return (
      await (
        await f.send(
          "/v1/jobs/history?pool=pool-a&source=buildkite&state=unsuccessful",
          { headers },
        )
      ).json()
    ).jobs;
  };
  expect(await history()).toEqual([]);
  expect(receipt()).not.toBeNull();
  app = "app-a";
  f.observe.run("UPDATE pools SET region = 'UK' WHERE pool_id = 'pool-a'");
  f.advance(300_000);
  expect(await history()).toMatchObject([
    { id: jobId, runnerId: "runner-a", outcome: "failed", exitStatus: 7 },
  ]);
  expect(f.observe.query("SELECT * FROM analytics_job_reads").all()).toEqual(
    [],
  );
  f.advance(86_400_000 - 300_000);
  await refresh();
  expect(receipt()).not.toBeNull();
  f.advance(1);
  await refresh();
  expect(receipt()).toBeNull();
  expect(
    f.observe
      .query("SELECT region FROM analytics_jobs WHERE job_id = ?")
      .get(jobId),
  ).toEqual({ region: "DE" });
});

test.each([422, 502])(
  "shared Buildkite dispatch logs safe diagnostics for HTTP %i",
  async (status) => {
    const logs: Parameters<NonNullable<ManagerParts["log"]>>[] = [];
    const f = await dispatchFixture(undefined, undefined, (...entry) =>
      logs.push(entry),
    );
    const apiToken = "fixture-api-credential";
    const orderToken = "fixture-agent-credential";
    const urlSecret = "fixture-query-credential";
    const urlPassword = "fixture-url-password";
    const message =
      `Validation failed: Expires at is too soon. Bearer ${apiToken}, ${orderToken}, ` +
      `https://user:${urlPassword}@example.org/?key=${urlSecret}`;
    const read = new BuildkiteReadClient({
      organization: "example-org",
      token: apiToken,
      fetch: async (_url, init) =>
        scheduledJobsResponse(init, [
          {
            id: jobId,
            rules: ["queue=ci-linux"],
            priority: 0,
            runnableAt: new Date(f.now() - 8000).toISOString(),
          },
        ]),
    });
    const reject = mock(async () =>
      status === 422
        ? Response.json({ message, token: orderToken }, { status })
        : new Response(message, { status }),
    );
    const write = new BuildkiteWriteClient({
      organization: "example-org",
      token: apiToken,
      fetch: reject,
    });
    f.parts.buildkite.listLiveJobs = read.listLiveJobs.bind(read);
    f.parts.buildkiteWrite.createQueueAgentToken =
      write.createQueueAgentToken.bind(write);

    expect((await f.a()).status).toBe(503);
    expect(reject).toHaveBeenCalledTimes(1);
    expect(logs).toContainEqual([
      "work-order-provider-write-failed",
      {
        provider: "buildkite",
        api: "REST",
        purpose: "jobs",
        status,
        kind: status === 422 ? "invalid-request" : "unavailable",
        ...(status === 422
          ? { message: "Validation failed", fields: "expires_at" }
          : {}),
      },
    ]);
    const logged = JSON.stringify(logs);
    for (const secret of [apiToken, orderToken, urlSecret, urlPassword]) {
      expect(logged).not.toContain(secret);
    }
    expect(logged).not.toContain("https://");
    expect(logged).not.toContain("Bearer");
  },
);

test("supervisor FIFO races, expiry, stale observations and policy holds never duplicate a claim", async () => {
  const f = await dispatchFixture();
  await f.postJob(121, "waiting");
  await f.postJob(122, "queued", { labels: ["unrelated"] });
  await f.postJob(123);
  f.observe.run("UPDATE github_jobs SET direct_after = 1 WHERE job_id = 122");
  const results = await Promise.all([f.a(), f.b()]);
  expect(results.map((response) => response.status).sort()).toEqual([200, 204]);
  expect(f.registrations).toHaveLength(1);
  f.advance(60_001);
  expect((await f.b()).status).toBe(503);
  await f.lease.step();
  await f.lease.step();
  expect((await f.b()).status).toBe(200);
  expect(f.registrations).toHaveLength(2);
  f.observe.run(
    "UPDATE github_jobs SET direct_after = NULL, event = 'pull_request', labels = (SELECT labels FROM github_jobs WHERE job_id = 123) WHERE job_id = 122",
  );
  expect((await f.a()).status).toBe(204);
  f.observe.run("UPDATE github_jobs SET event = 'push' WHERE job_id = 122");
  f.observe.run("UPDATE github_repositories SET enabled = 0");
  expect((await f.a()).status).toBe(204);
});

test("supervisor FIFO defaults to best effort and accepts only unique per-job labels in strict mode", async () => {
  const f = await dispatchFixture();
  const editor = await sessionWithCsrf(f.send);
  const read = async () =>
    (await f.send(appSettings, { headers: editor({}).headers })).json();
  const directory = await read();
  expect(directory.routes[0].strictFifo).toBe(false);
  const update = await f.send(
    appSettings,
    editor({
      ...directory.routes[0],
      strictFifo: true,
      action: "routing",
      revision: directory.revision,
    }),
  );
  expect(update.status).toBe(200);
  expect((await read()).routes[0].strictFifo).toBe(true);
  const labels = [...f.labels, "magickites-job-456-test"];
  await f.postJob(120);
  await f.postJob(121, "queued", { labels });
  await f.postJob(122, "queued", { labels });
  expect((await f.a()).status).toBe(204);
  await f.postJob(122, "completed", {
    labels,
    conclusion: "cancelled",
    completed_at: new Date(f.parts.now!()).toISOString(),
  });
  expect((await f.a()).status).toBe(204);
  await f.postJob(120, "completed", {
    conclusion: "cancelled",
    completed_at: new Date(f.parts.now!()).toISOString(),
  });
  expect((await f.a()).status).toBe(200);
  expect(f.registrations[0]?.labels.at(-1)).toBe("magickites-job-456-test");
});

test("supervisor FIFO preserves receipt order on ties and holds the reservation across a delayed completion", async () => {
  const f = await dispatchFixture();
  f.observe
    .run(`UPDATE pools SET routing_backend = 'github', org_slug = NULL, cluster_id = NULL, queue_id = NULL,
      queue_key = NULL, encrypted_agent_token = NULL WHERE pool_id = 'pool-a'`);
  f.parts.buildkite.listLiveJobs = async () => {
    throw new Error("GitHub-only runner contacted Buildkite");
  };
  const created_at = new Date(f.parts.now!() - 2000).toISOString();
  await f.postJob(140, "queued", { created_at });
  await f.postJob(125, "queued", { created_at });
  const first = await (await f.a()).json();
  expect(
    (
      await f.a({
        claimId: first.claimId,
        event: "finished",
        exitStatus: 0,
        cleanupOk: true,
        cancelled: false,
      })
    ).status,
  ).toBe(204);
  expect((await f.b()).status).toBe(200);
  expect(
    f.observe
      .query("SELECT external_id FROM routed_jobs WHERE runner_id = 'runner-b'")
      .get(),
  ).toEqual({ external_id: "125" });
  expect((await f.a()).status).toBe(204);
  await f.postJob(140, "completed", {
    runner_name: first.runnerName,
    started_at: created_at,
    completed_at: new Date(f.parts.now!()).toISOString(),
    conclusion: "failure",
    steps: [
      { name: "Set up job", status: "completed", conclusion: "success" },
      { name: "Run tests", status: "completed", conclusion: "failure" },
      { name: "Upload logs", status: "completed", conclusion: "skipped" },
    ],
  });
  expect(
    f.observe
      .query(
        "SELECT runner_id, outcome, conclusion, failed_step, web_url, ending_recorded FROM analytics_jobs",
      )
      .get(),
  ).toEqual({
    runner_id: "runner-a",
    outcome: "failed",
    conclusion: "failure",
    failed_step: "Run tests",
    ending_recorded: 1,
    web_url: expect.stringMatching(
      /^https:\/\/github\.com\/team\/app\/actions\/runs\/\d+\/job\/140$/,
    ),
  });
});

test("supervisor FIFO checks the current grant and job again after JIT provisioning", async () => {
  const f = await dispatchFixture(() =>
    f.observe.run("UPDATE github_repositories SET enabled = 0"),
  );
  await f.postJob(120);
  f.observe.run(
    "UPDATE runner_credentials SET scopes = json_array('telemetry:write') WHERE runner_id = 'runner-b'",
  );
  expect((await f.b()).status).toBe(401);
  expect(f.registrations).toHaveLength(0);
  const revoked = await f.a();
  expect(revoked.status).toBe(204);
  expect(await revoked.text()).toBe("");
  expect(f.registrations).toHaveLength(1);
  expect(
    f.observe
      .query("SELECT * FROM runner_claims WHERE finished_at IS NULL")
      .get(),
  ).toBeNull();
  expect(
    f.observe
      .query("SELECT jit_runner_id FROM runner_claims WHERE released = 1")
      .get(),
  ).toEqual({ jit_runner_id: 1 });
});

test("supervisor FIFO withholds a JIT registration that could pick up an unrouted subset", async () => {
  const f = await dispatchFixture();
  await f.postJob(121);
  await f.postJob(122, "queued", { labels: ["self-hosted"] });
  expect((await f.a()).status).toBe(204);
  expect(f.registrations).toHaveLength(0);
});

test("supervisor FIFO holds only matching registrations until the pull request job leaves the queue", async () => {
  const f = await dispatchFixture();
  f.observe
    .run(`INSERT INTO pool_label_route_settings (pool_id, position, ordinal, labels_json)
    VALUES ('pool-a', 100, 1, '["self-hosted","linux","arm64"]')`);
  await f.postJob(120, "queued", { run_id: 457 });
  await f.postJob(121);
  await f.postJob(122, "queued", { labels: ["self-hosted", "linux", "arm64"] });
  expect((await f.a()).status).toBe(200);
  expect(f.registrations[0]?.labels).toContain("arm64");
  expect((await f.b()).status).toBe(204);
  await f.postJob(120, "completed", {
    run_id: 457,
    conclusion: "cancelled",
    completed_at: new Date(f.parts.now!()).toISOString(),
  });
  expect((await f.b()).status).toBe(200);
  expect(f.registrations[1]?.labels).toContain("x64");
});

test("supervisor FIFO holds reserved labels on a best-effort pool", async () => {
  const f = await dispatchFixture();
  await f.postJob(120, "queued", {
    labels: [...f.labels, "magickites-job-test"],
  });
  expect((await f.a()).status).toBe(204);
  expect(f.registrations).toHaveLength(0);
});

test("supervisor FIFO skips a refused order briefly and retries it in original order", async () => {
  let refuse = true;
  const f = await dispatchFixture(() => {
    if (refuse) throw new Error("registration unavailable");
  });
  await f.postJob(120);
  await f.postJob(121);
  await f.postJob(122);
  expect((await f.a()).status).toBe(503);
  refuse = false;
  expect((await f.b()).status).toBe(200);
  const claimed = () =>
    f.observe
      .query(
        "SELECT external_id FROM routed_jobs WHERE state = 'claimed' ORDER BY id",
      )
      .all();
  expect(claimed()).toEqual([{ external_id: "121" }]);
  for (let i = 0; i < 3; i++) {
    f.advance(10_000);
    await f.lease.step();
  }
  expect((await f.a()).status).toBe(200);
  expect(claimed()).toEqual([{ external_id: "120" }, { external_id: "121" }]);
});

test("supervisor FIFO grants one bounded grace period for the actual GitHub start", async () => {
  const f = await dispatchFixture();
  await f.postJob(120);
  const { claimId, runnerName } = await (await f.a()).json();
  const report = async (event: string) =>
    (await f.a({ claimId, event })).status;
  const expiry = () =>
    f.observe
      .query("SELECT expires_at FROM runner_claims WHERE claim_id = ?")
      .get(claimId);
  expect(await report("started")).toBe(204);
  const deadline = expiry();
  expect(deadline).toEqual({ expires_at: f.parts.now!() + 120_000 });
  for (let i = 0; i < 7; i++) {
    f.advance(10_000);
    await f.lease.step();
  }
  expect(await report("heartbeat")).toBe(204);
  expect(await report("started")).toBe(204);
  expect(expiry()).toEqual(deadline);
  expect((await f.b()).status).toBe(204);
  await f.postJob(120, "in_progress", {
    runner_name: runnerName,
    started_at: new Date(f.parts.now!()).toISOString(),
  });
  expect(await report("heartbeat")).toBe(204);
  expect(expiry()).toEqual({ expires_at: f.parts.now!() + 60_000 });
});

test("runner size settings save through the manager with a session and CSRF token", async () => {
  const { send, admin } = await accessFixture();
  const path = "/v1/settings/runner-sizes";
  const small = { name: "Small", cpuMillis: 1_000, memoryMiB: 3_072 };
  expect((await send(path)).status).toBe(401);
  const body = { revision: 0, namedSizes: [small], hiddenPresets: ["xl"] };
  const unsigned = admin(body, "PUT");
  delete (unsigned.headers as Record<string, string>)["X-CSRF-Token"];
  expect((await send(path, unsigned)).status).toBe(401);
  const saved = await send(path, admin(body, "PUT"));
  expect(saved.status).toBe(200);
  const read = await send(path, { headers: admin({}).headers });
  expect(await read.json()).toMatchObject({
    revision: 1,
    namedSizes: [small],
    hiddenPresets: ["xl"],
  });
});

test("API usage reports only safe quota numbers and counts to installation admins without requesting provider data", async () => {
  const { send, store, parts, admin, calls } = await accessFixture();
  const path = "/v1/settings/api-usage";
  const headers = admin({}).headers;
  const usage = createApiUsage(store, parts.now);
  let attempts = 0;
  const buildkite = new BuildkiteReadClient({
    meter: usage.client("Buildkite"),
    organization: "fixture",
    token: "fixture-secret",
    fetch: async () => {
      attempts++;
      return Response.json(
        { errors: [{ message: "fixture-secret" }] },
        {
          status: 429,
          headers: {
            "RateLimit-Limit": "20000",
            "RateLimit-Remaining": "2000",
            "RateLimit-Reset": "40",
            "RateLimit-User-Limit": "5000",
            "RateLimit-User-Remaining": "0",
            "RateLimit-User-Reset": "120",
            "RateLimit-Complexity-Actual": "87",
            "Set-Cookie": "fixture-secret",
          },
        },
      );
    },
  });
  const bunny = new BunnyClient({
    meter: usage.client("Bunny"),
    accessKey: "fixture-secret",
    fetch: async () => {
      attempts++;
      return Response.json(
        { monthlyCost: 1.23 },
        {
          headers: {
            "RateLimit-Limit": "fixture-secret",
            "RateLimit-Remaining": "-1",
          },
        },
      );
    },
  });
  for (let i = 0; i < 2; i++) {
    await expect(
      buildkite.getAgentJobs({ id: agentId, graphqlId: "fixture-secret" }),
    ).rejects.toMatchObject({ kind: "rate-limited" });
  }
  await bunny.getSummary("fixture-secret");
  await usage.flush();
  const before = { ...calls };
  expect((await send(path)).status).toBe(401);
  expect((await send(path + "?range=all", { headers })).status).toBe(400);
  const response = await send(path + "?range=1h", { headers });
  expect(response.status).toBe(200);
  const report = await response.json();
  expect(JSON.stringify(report)).not.toContain("fixture-secret");
  expect(report.buckets).toMatchObject([
    {
      provider: "Buildkite",
      purpose: "analytics",
      api: "GraphQL",
      requests: 1,
      limited: 1,
    },
    {
      provider: "Bunny",
      purpose: "analytics",
      api: "REST",
      requests: 1,
      limited: 0,
    },
  ]);
  expect(report.quotas).toMatchObject([
    {
      scope: "organization",
      limit: 20000,
      remaining: 2000,
      resetAt: parts.now!() + 40_000,
    },
    { scope: "query", complexity: 87 },
    {
      scope: "user",
      limit: 5000,
      remaining: 0,
      resetAt: parts.now!() + 120_000,
    },
  ]);
  expect(attempts).toBe(2);
  expect(calls).toEqual(before);
  const restricted = await fixture({ grants: "1234:admin:pool-a,200:admin:*" });
  await restricted.lease.step();
  const cookie = await signIn(restricted.send);
  expect(
    (await restricted.send(path, { headers: { Cookie: cookie } })).status,
  ).toBe(403);
});

test("a Buildkite token without GraphQL access raises one alert at startup, stops polling Buildkite and shows the cause in API usage", async () => {
  const f = await accessFixture();
  const headers = f.admin({}).headers;
  const usage = createApiUsage(f.store, f.parts.now);
  const requests: string[] = [];
  const client = new BuildkiteReadClient({
    meter: usage.client("Buildkite"),
    organization: "example-org",
    token: "fixture-secret",
    fetch: async (url) => {
      requests.push(url.origin + url.pathname);
      return Response.json({ message: "fixture-secret" }, { status: 403 });
    },
  });
  f.parts.buildkite.listLiveJobs = client.listLiveJobs.bind(client);
  f.observe
    .query(
      `INSERT INTO pools (pool_id, org_slug, cluster_id, queue_id, queue_key, region, registry_id,
        name_pattern, encrypted_agent_token, desired_version)
      VALUES ('pool-a', 'org', 'cluster', ?, 'ci-linux', 'DE', 'registry', 'ci-%02d', x'CAFE', '0.1.0')`,
    )
    .run(queueId);
  await f.checkJobsAtStartup();
  // The pool's cluster queue lookup is refused before any jobs are read.
  expect(requests).toEqual(["https://graphql.buildkite.com/v1"]);
  const message =
    "Couldn't read Buildkite jobs: the manager's API token doesn't have GraphQL access. Enable GraphQL API access on the token.";
  const jobs = await f.send("/v1/jobs", { headers });
  expect(jobs.status).toBe(503);
  expect(await jobs.json()).toEqual({ error: "jobs-unavailable", message });
  const readAlerts = async () =>
    (await (await f.send("/v1/alerts", { headers })).json()).alerts.filter(
      ({ kind }: { kind: string }) => kind === "buildkite-jobs-unavailable",
    );
  expect(await readAlerts()).toEqual([
    expect.objectContaining({
      message,
      link: "#/settings/api-usage",
      technicalDetail: "forbidden · HTTP 403",
    }),
  ]);
  // Polls during the backoff send nothing more to Buildkite.
  f.advance(60_000);
  expect((await f.send("/v1/jobs", { headers })).status).toBe(503);
  expect(await readAlerts()).toHaveLength(1);
  expect(requests).toHaveLength(1);
  await usage.flush();
  const report = await (
    await f.send("/v1/settings/api-usage?range=1h", { headers })
  ).json();
  expect(JSON.stringify(report)).not.toContain("fixture-secret");
  expect(report.buckets).toMatchObject([
    { purpose: "jobs", api: "GraphQL", requests: 1, errors: 1 },
  ]);
  expect(report.errorCauses).toMatchObject([
    { purpose: "jobs", api: "GraphQL", cause: "HTTP 403" },
  ]);
});

test("supervisor cleanup retires only a missing app's own JIT registration, tolerating an earlier removal", async () => {
  const f = await dispatchFixture(
    undefined,
    () => new Response(null, { status: 404 }),
  );
  await f.postJob(121);
  await f.postJob(122);
  const first = await (await f.a()).json();
  await f.b();
  await f.postJob(121, "in_progress", {
    runner_name: first.runnerName,
    started_at: new Date(f.parts.now!()).toISOString(),
  });
  const cleanup = () => f.githubApp.cleanupJit(f.lease.lease!);
  await cleanup();
  expect(f.deletions).toEqual([]);
  f.observe.run(
    "UPDATE runners SET app_missing = 1 WHERE runner_id = 'runner-a'",
  );
  expect(
    f.observe
      .query("SELECT state FROM routed_jobs WHERE external_id = '121'")
      .get(),
  ).toEqual({ state: "completed" });
  expect(
    f.observe
      .query("SELECT released FROM runner_claims WHERE runner_id = 'runner-a'")
      .get(),
  ).toEqual({ released: 1 });
  await expect(
    f.githubApp.cleanupJit({ ...f.lease.lease!, fence: 100 }),
  ).rejects.toThrow();
  await cleanup();
  await cleanup();
  expect(f.deletions).toEqual([
    "https://api.github.com/repos/team/app/actions/runners/1",
  ]);
  expect(
    f.observe
      .query(
        "SELECT jit_runner_id, released FROM runner_claims WHERE runner_id = 'runner-b'",
      )
      .get(),
  ).toEqual({ jit_runner_id: 2, released: 0 });
});

test("supervisor cleanup retries an undeliverable JIT registration after the drain wins the handoff", async () => {
  let errors = 1;
  const f = await dispatchFixture(
    () =>
      f.observe.run(
        "UPDATE runners SET state = 'draining' WHERE runner_id = 'runner-a'",
      ),
    () => new Response(null, { status: errors-- ? 503 : 204 }),
  );
  await f.postJob(121);
  expect((await f.a()).status).toBe(204);
  expect((await f.a()).status).toBe(204);
  expect(f.registrations).toHaveLength(1);
  const cleanup = () => f.githubApp.cleanupJit(f.lease.lease!);
  await expect(cleanup()).rejects.toThrow();
  await cleanup();
  expect(f.deletions).toHaveLength(1);
  f.observe.run("UPDATE runner_claims SET jit_cleanup_after = 0");
  await cleanup();
  expect(f.deletions).toEqual(
    Array(2).fill("https://api.github.com/repos/team/app/actions/runners/1"),
  );
  expect(f.observe.query("SELECT state FROM dispatch_queue").get()).toEqual({
    state: "waiting",
  });
});

test("supervisor webhooks wake shared demand and refresh Buildkite jobs even at zero", async () => {
  const f = await dispatchFixture();
  f.observe.run("UPDATE runners SET state = 'deleted', deleted_at = 10");
  const wake = mock(() => {});
  f.loop.wake = wake;
  await f.postJob(120);
  expect(wake).toHaveBeenCalled();
  await f.loop.pass();
  expect(f.observe.query("SELECT source FROM dispatch_queue").all()).toEqual([
    { source: "github" },
  ]);
  const client = new BuildkiteReadClient({
    organization: "example-org",
    token: "fixture",
    fetch: async (_url, init) =>
      scheduledJobsResponse(init, [
        {
          id: jobId,

          rules: ["queue=ci-linux"],
          priority: 0,
          runnableAt: new Date(f.parts.now!() - 8000).toISOString(),
        },
      ]),
  });
  f.parts.buildkite.listLiveJobs = client.listLiveJobs.bind(client);
  const timestamp = Math.floor(f.parts.now!() / 1000);
  const body = JSON.stringify({ event: "job.scheduled" });
  const signature = createHmac("sha256", "buildkite-fixture")
    .update(timestamp + "." + body)
    .digest("hex");
  wake.mockClear();
  const response = await f.send("/v1/buildkite/events", {
    method: "POST",
    body,
    headers: {
      "x-buildkite-signature":
        "timestamp=" + timestamp + ", signature=" + signature,
    },
  });
  expect(response.status).toBe(202);
  expect(wake).toHaveBeenCalledTimes(1);
  await f.loop.pass();
  expect(
    f.observe.query("SELECT source FROM dispatch_queue ORDER BY source").all(),
  ).toEqual([{ source: "buildkite" }, { source: "github" }]);
});

test("a JIT response crossing a lease change leaves cleanup evidence but cannot release or dispatch", async () => {
  const f = await dispatchFixture(() => f.advance(60_001));
  const previous = f.lease.lease!;
  await f.postJob(125);
  expect((await f.a()).status).toBe(503);
  const row = f.observe
    .query<{ claim_id: string }, []>("SELECT claim_id FROM runner_claims")
    .get()!;
  await expect(
    releaseOrder(f.store, previous, row.claim_id, 2, false),
  ).rejects.toMatchObject({ guard: "lease" });
  expect(
    f.observe
      .query("SELECT jit_runner_id, dispatched_at, released FROM runner_claims")
      .get(),
  ).toEqual({ jit_runner_id: 1, dispatched_at: null, released: 0 });
  expect(f.deletions).toEqual([]);
  await f.lease.step();
  await f.lease.step();
  const cleanup = f.githubApp.cleanupJit;
  let pending: Promise<void> | undefined;
  f.githubApp.cleanupJit = (lease) => (pending = cleanup(lease));
  await f.loop.pass();
  await pending;
  expect(f.observe.query("SELECT released FROM runner_claims").get()).toEqual({
    released: 1,
  });
  expect(f.deletions).toEqual([
    "https://api.github.com/repos/team/app/actions/runners/1",
  ]);
  await expect(
    releaseOrder(f.store, previous, row.claim_id, 1, false),
  ).rejects.toMatchObject({ guard: "lease" });
  expect(
    f.observe.query("SELECT jit_runner_id FROM runner_claims").get(),
  ).toEqual({ jit_runner_id: null });
});

const heldPath = "/v1/jobs/github-policy";

test("GitHub policy applies repository defaults, pool settings, admin overrides and final JIT rechecks", async () => {
  const f = await dispatchFixture(() =>
    f.observe.run(
      "UPDATE github_repositories SET fork_policy_override = 'contributors-only'",
    ),
  );
  const editor = await sessionWithCsrf(f.send);
  const read = async () =>
    (await f.send(appSettings, { headers: editor({}).headers })).json();
  const change = async (body: object) =>
    f.send(appSettings, editor({ revision: (await read()).revision, ...body }));
  const state = () =>
    f.observe
      .query(
        "SELECT state, policy_result, trigger_event FROM routed_jobs WHERE external_id = '120'",
      )
      .get();
  await f.postJob(120, "queued", { run_id: 457 });
  expect(state()).toEqual({
    state: "approval",
    policy_result: "blocked-actor",
    trigger_event: "pull_request",
  });
  expect((await f.a()).status).toBe(204);
  f.observe.run("UPDATE github_repositories SET private = 0");
  expect(state()).toMatchObject({ policy_result: "blocked-fork" });
  const route = (await read()).routes[0];
  expect(
    (await change({ action: "routing", ...route, forkPolicy: "unsafe" }))
      .status,
  ).toBe(400);
  expect(
    (
      await change({
        action: "routing",
        ...route,
        forkPolicy: "require-approval",
      })
    ).status,
  ).toBe(200);
  expect(state()).toMatchObject({
    state: "approval",
    policy_result: "needs-approval",
  });
  const override = (value: string | null) =>
    change({
      action: "repository",
      id: 2,
      enabled: true,
      forkPolicyOverride: value,
    });
  expect((await override("unknown")).status).toBe(400);
  expect((await override("allow-all")).status).toBe(200);
  expect(state()).toMatchObject({ state: "waiting", policy_result: "allowed" });
  expect((await f.a()).status).toBe(204);
  expect(f.registrations).toHaveLength(1);
  expect(state()).toMatchObject({
    state: "approval",
    policy_result: "blocked-actor",
  });
  expect((await override(null)).status).toBe(200);
  expect(state()).toMatchObject({ policy_result: "needs-approval" });
});

const commentDispatchCases: [string, number | null, number | null][] = [
  ["a linked base PR", 2, 0],
  ["a linked fork PR", 3, 1],
  ["no linked PR", null, null],
];

test.each(commentDispatchCases)(
  "GitHub dispatch applies block-forks to same-label comment and manual jobs with %s",
  async (_name, linkedHead, expectedFork) => {
    const runs = [
      {
        id: 456,
        event: "issue_comment",
        actor: { login: "owner" },
        pull_requests:
          linkedHead === null
            ? []
            : [
                {
                  number: 4,
                  head: { repo: { id: linkedHead } },
                  base: { repo: { id: 2 } },
                },
              ],
      },
      {
        id: 457,
        event: "workflow_dispatch",
        actor: { login: "automation[bot]" },
      },
    ];
    const f = await webhookFixture(async (url) => {
      if (url.endsWith("/access_tokens")) return pollToken();
      if (url.endsWith("/collaborators/owner"))
        return new Response(null, { status: 204 });
      if (url.includes("/collaborators/"))
        return new Response(null, { status: 404 });
      const run = runs.find(({ id }) => url.endsWith(`/runs/${id}/attempts/2`));
      if (!run) throw new Error("Unexpected GitHub request");
      return Response.json({
        run_attempt: 2,
        repository: { id: 2 },
        head_repository: { id: 2 },
        pull_requests: [],
        ...run,
      });
    });
    seed(f.observe);
    f.observe.run(
      "UPDATE github_repositories SET private = 0 WHERE repository_id = 2",
    );
    f.observe.run(
      "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
    );
    const labels = ["self-hosted", "linux", "x64", "magickites"];
    const replies = await Promise.all(
      runs.map(({ id }) =>
        f.post(
          "workflow_job",
          jobPayload("queued", { id: id + 100, run_id: id, labels }),
        ),
      ),
    );
    expect(replies.map(({ status }) => status)).toEqual([204, 204]);
    await f.githubApp.processPending();

    const allowed = expectedFork === 0 ? 1 : 0;
    expect(
      f.observe
        .query(
          `
      SELECT p.job_id, p.policy, p.evidence_event, p.is_fork, p.policy_result, d.allowed
      FROM github_policy p JOIN github_dispatch d USING (job_id)
      ORDER BY p.job_id
    `,
        )
        .all(),
    ).toEqual([
      {
        job_id: 556,
        policy: "block-forks",
        evidence_event: "issue_comment",
        is_fork: expectedFork,
        policy_result: allowed ? "allowed" : "blocked-fork",
        allowed,
      },
      {
        job_id: 557,
        policy: "block-forks",
        evidence_event: "workflow_dispatch",
        is_fork: 0,
        policy_result: "allowed",
        allowed,
      },
    ]);
  },
);

test("GitHub run lookups keep the linked pull request and head repository for job links", async () => {
  const pull = {
    number: 7,
    head: { repo: { id: 3 } },
    base: { repo: { id: 2 } },
  };
  const runs = [
    {
      id: 456,
      event: "pull_request",
      actor: { login: "contributor" },
      head_repository: { id: 3, full_name: "contributor/app" },
      pull_requests: [pull],
    },
    {
      id: 457,
      event: "push",
      actor: { login: "owner" },
      head_repository: { id: 2, full_name: "team/app" },
      // A pull request in another repository is not this job's.
      pull_requests: [
        { number: 9, head: { repo: { id: 2 } }, base: { repo: { id: 4 } } },
      ],
    },
  ];
  const f = await webhookFixture(async (url) => {
    if (url.endsWith("/access_tokens")) return pollToken();
    if (url.endsWith("/pulls/7"))
      return Response.json({
        ...pull,
        user: { login: "contributor" },
        author_association: "NONE",
      });
    if (url.includes("/collaborators/"))
      return new Response(null, { status: 204 });
    const run = runs.find(({ id }) => url.endsWith(`/runs/${id}/attempts/2`));
    if (!run) throw new Error("Unexpected GitHub request");
    return Response.json({ run_attempt: 2, repository: { id: 2 }, ...run });
  });
  seed(f.observe);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  const labels = ["self-hosted", "linux", "x64", "magickites"];
  const replies = await Promise.all(
    runs.map(({ id }) =>
      f.post(
        "workflow_job",
        jobPayload("queued", { id: id + 100, run_id: id, labels }),
      ),
    ),
  );
  expect(replies.map(({ status }) => status)).toEqual([204, 204]);
  await f.githubApp.processPending();
  expect(
    f.observe
      .query(
        "SELECT job_id, pull_number, head_repository, is_fork FROM github_jobs ORDER BY job_id",
      )
      .all(),
  ).toEqual([
    {
      job_id: 556,
      pull_number: 7,
      head_repository: "contributor/app",
      is_fork: 1,
    },
    { job_id: 557, pull_number: null, head_repository: "team/app", is_fork: 0 },
  ]);
});

const issueLabelCases: [
  string,
  string,
  string[],
  number | null,
  number | null,
  string,
][] = [
  [
    "a base-repository PR",
    "issue_comment",
    ["magickites-issue-4"],
    2,
    0,
    "allowed",
  ],
  ["a fork PR", "issue_comment", ["magickites-issue-4"], 3, 1, "blocked-fork"],
  [
    "a deleted fork",
    "issue_comment",
    ["magickites-issue-4"],
    null,
    1,
    "blocked-fork",
  ],
  [
    "a plain issue",
    "issue_comment",
    ["magickites-issue-4"],
    404,
    null,
    "blocked-fork",
  ],
  [
    "a failed lookup",
    "issue_comment",
    ["magickites-issue-4"],
    503,
    null,
    "checking",
  ],
  [
    "conflicting labels",
    "issue_comment",
    ["magickites-issue-4", "MagicKites-Issue-5"],
    2,
    null,
    "blocked-fork",
  ],
  [
    "an invalid label",
    "issue_comment",
    ["magickites-issue-04"],
    2,
    null,
    "blocked-fork",
  ],
  [
    "a review run",
    "pull_request_review",
    ["magickites-issue-4"],
    2,
    null,
    "blocked-fork",
  ],
];

test.each(issueLabelCases)(
  "GitHub dispatch verifies a reserved issue label on %s without holding a base-label manual job",
  async (name, event, issueLabels, head, expectedFork, policyResult) => {
    const lookups: string[] = [];
    const runs = [
      { id: 456, event, actor: { login: "owner" } },
      {
        id: 457,
        event: "workflow_dispatch",
        actor: { login: "automation[bot]" },
      },
    ];
    const f = await webhookFixture(async (url) => {
      if (url.endsWith("/access_tokens")) return pollToken();
      if (url.includes("/collaborators/"))
        return new Response(null, { status: 404 });
      if (url.includes("/pulls/")) {
        lookups.push(new URL(url).pathname);
        if (head === 404 || head === 503)
          return new Response(null, { status: head });
        return Response.json({
          number: 4,
          base: { repo: { id: 2 } },
          head: { repo: head === null ? null : { id: head } },
        });
      }
      const run = runs.find(({ id }) => url.endsWith(`/runs/${id}/attempts/2`));
      if (!run) throw new Error("Unexpected GitHub request");
      return Response.json({
        run_attempt: 2,
        repository: { id: 2 },
        head_repository: { id: 2 },
        pull_requests: [],
        ...run,
      });
    });
    seed(f.observe);
    f.observe.run(
      "UPDATE github_repositories SET private = 0 WHERE repository_id = 2",
    );
    f.observe.run(
      "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
    );
    const labels = ["self-hosted", "linux", "x64", "magickites"];
    const replies = await Promise.all(
      [
        [456, issueLabels],
        [457, []],
      ].map(([id, extra]) =>
        f.post(
          "workflow_job",
          jobPayload("queued", {
            id: Number(id) + 100,
            run_id: id,
            labels: [...labels, ...(extra as string[])],
          }),
        ),
      ),
    );
    expect(replies.map(({ status }) => status)).toEqual([204, 204]);
    await f.githubApp.processPending();

    expect(lookups).toEqual(
      event === "issue_comment" &&
        name !== "conflicting labels" &&
        name !== "an invalid label"
        ? ["/repos/team/app/pulls/4"]
        : [],
    );
    expect(
      f.observe
        .query(
          `
      SELECT p.job_id, p.evidence_event, p.is_fork, j.pull_number, p.policy_result, d.allowed, d.matched_labels
      FROM github_policy p JOIN github_dispatch d USING (job_id) JOIN github_jobs j USING (job_id)
      ORDER BY p.job_id
    `,
        )
        .all(),
    ).toEqual([
      {
        job_id: 556,
        evidence_event: policyResult === "checking" ? null : event,
        is_fork: expectedFork,
        // The dashboard links the pull request the label lookup verified.
        pull_number: lookups.length && head !== 404 && head !== 503 ? 4 : null,
        policy_result: policyResult,
        allowed: policyResult === "allowed" ? 1 : 0,
        matched_labels: JSON.stringify([
          ...labels,
          ...issueLabels.map((label) => label.toLowerCase()),
        ]),
      },
      {
        job_id: 557,
        evidence_event: "workflow_dispatch",
        is_fork: 0,
        pull_number: null,
        policy_result: "allowed",
        allowed: 1,
        matched_labels: JSON.stringify(labels),
      },
    ]);
  },
);

test("a reserved issue label travels with the runner registration for comment and other events", async () => {
  const f = await dispatchFixture(undefined, undefined, undefined, (url) => {
    if (url.endsWith("/runs/458/attempts/2"))
      return Response.json({
        id: 458,
        run_attempt: 2,
        event: "issue_comment",
        actor: { login: "dev" },
        repository: { id: 2 },
        head_repository: { id: 2 },
        pull_requests: [],
      });
    if (url.endsWith("/pulls/4"))
      return Response.json({
        number: 4,
        base: { repo: { id: 2 } },
        head: { repo: { id: 2 } },
      });
  });
  f.observe.run("UPDATE github_repositories SET private = 0");
  const route = ["self-hosted", "linux", "x64", "magickites"];
  // A push run never consults the label. Its own head decides.
  await f.postJob(131, "queued", {
    labels: [...f.labels, "MagicKites-Issue-9"],
  });
  await f.postJob(130, "queued", {
    run_id: 458,
    labels: [...f.labels, "magickites-issue-4"],
  });
  expect(
    f.observe
      .query(
        "SELECT external_id, state FROM routed_jobs WHERE external_id IN ('130', '131') ORDER BY external_id",
      )
      .all(),
  ).toEqual([
    { external_id: "130", state: "waiting" },
    { external_id: "131", state: "waiting" },
  ]);
  expect((await f.a()).status).toBe(200);
  expect((await f.b()).status).toBe(200);
  expect(f.registrations.map(({ labels }) => labels)).toEqual([
    [...route, "magickites-issue-4"],
    [...route, "magickites-issue-9"],
  ]);
});

test("GitHub policy uses the comment or review author and the pull author, never the rerun initiator", async () => {
  const linked = {
    number: 11,
    head: { repo: { id: 99 } },
    base: { repo: { id: 2 } },
  };
  const records = [
    {
      event: "issue_comment",
      actor: { login: "owner" },
      triggering_actor: { login: "rerun" },
    },
    {
      event: "issue_comment",
      actor: { login: "guest" },
      triggering_actor: { login: "owner" },
    },
    {
      event: "pull_request_review",
      review: { user: { login: "reviewer" }, author_association: "MEMBER" },
    },
    {
      event: "pull_request_review_comment",
      comment: { user: { login: "other" }, author_association: "NONE" },
    },
    { event: "pull_request", actor: { login: "owner" } },
    { event: "push", actor: { login: "owner" }, head_repository: { id: 2 } },
    { event: "schedule", actor: { login: "owner" } },
    { event: "workflow_dispatch", actor: { login: "guest" } },
    { event: "pull_request", actor: { login: "owner" }, pull_requests: [] },
    {
      event: "issue_comment",
      comment: { user: { login: "owner" }, author_association: "OWNER" },
    },
  ];
  const checked: string[] = [];
  const f = await webhookFixture(async (url, init) => {
    if (url.endsWith("/access_tokens")) {
      if (JSON.parse(String(init.body)).permissions.pull_requests) {
        expect(JSON.parse(String(init.body))).toEqual({
          permissions: { pull_requests: "read" },
          repository_ids: [2],
        });
        return Response.json({
          token: "read-pulls",
          expires_at: "2030-01-01T00:00:00Z",
        });
      }
      return pollToken();
    }
    if (url.endsWith("/pulls/11")) {
      expect(new Headers(init.headers).get("Authorization")).toBe(
        "Bearer read-pulls",
      );
      return Response.json({
        ...linked,
        user: { login: "guest" },
        author_association: "CONTRIBUTOR",
      });
    }
    if (url.includes("/collaborators/")) {
      checked.push(url.split("/").at(-1)!);
      return new Response(null, { status: url.endsWith("/owner") ? 204 : 404 });
    }
    const id = Number(url.split("/").at(-3));
    return Response.json({
      id,
      run_attempt: 2,
      repository: { id: 2 },
      pull_requests: [linked],
      ...records[id - 100],
    });
  });
  seed(f.observe);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  for (let i = 0; i < records.length; i++) {
    const fields = {
      id: 200 + i,
      run_id: 100 + i,
      labels: ["self-hosted", "linux", "x64", "magickites"],
    };
    expect(
      (await f.post("workflow_job", jobPayload("queued", fields))).status,
    ).toBe(204);
  }
  await f.githubApp.processPending();
  const results = f.observe
    .query(
      "SELECT trigger_actor, trigger_association, is_fork, policy_result FROM github_policy ORDER BY job_id",
    )
    .all();
  expect(results).toEqual([
    {
      trigger_actor: "owner",
      trigger_association: "COLLABORATOR",
      is_fork: 1,
      policy_result: "allowed",
    },
    {
      trigger_actor: "guest",
      trigger_association: null,
      is_fork: 1,
      policy_result: "blocked-actor",
    },
    {
      trigger_actor: "reviewer",
      trigger_association: "MEMBER",
      is_fork: 1,
      policy_result: "allowed",
    },
    {
      trigger_actor: "other",
      trigger_association: "NONE",
      is_fork: 1,
      policy_result: "blocked-actor",
    },
    {
      trigger_actor: "guest",
      trigger_association: "CONTRIBUTOR",
      is_fork: 1,
      policy_result: "blocked-actor",
    },
    ...["push", "schedule"].map(() => ({
      trigger_actor: "owner",
      trigger_association: "COLLABORATOR",
      is_fork: 0,
      policy_result: "allowed",
    })),
    {
      trigger_actor: "guest",
      trigger_association: null,
      is_fork: 0,
      policy_result: "blocked-actor",
    },
    {
      trigger_actor: null,
      trigger_association: null,
      is_fork: null,
      policy_result: "blocked-actor",
    },
    {
      trigger_actor: "owner",
      trigger_association: "OWNER",
      is_fork: 1,
      policy_result: "allowed",
    },
  ]);
  expect(checked.sort()).toEqual(["guest", "guest", "owner", "owner", "owner"]);
  f.observe.run(
    "UPDATE pools SET fork_policy = 'block-forks' WHERE pool_id = 'pool-a'",
  );
  expect(
    f.observe
      .query(
        "SELECT job_id FROM github_policy WHERE policy_result = 'allowed' ORDER BY job_id",
      )
      .all(),
  ).toEqual([{ job_id: 205 }, { job_id: 206 }, { job_id: 207 }]);
  f.observe.run(
    "UPDATE pools SET fork_policy = 'require-approval' WHERE pool_id = 'pool-a'",
  );
  expect(
    f.observe
      .query(
        "SELECT job_id FROM github_policy WHERE policy_result = 'allowed' ORDER BY job_id",
      )
      .all(),
  ).toEqual([{ job_id: 205 }, { job_id: 206 }]);
});

test("GitHub policy distinguishes GitHub waiting, approval and terminal rejection with exact pool grants", async () => {
  const f = await dispatchFixture();
  const editor = await sessionWithCsrf(f.send);
  const read = async () =>
    (await f.send(heldPath, { headers: editor({}).headers })).json();
  const decision = (row: object, action: string) =>
    f.send(heldPath, editor({ ...row, action }));
  f.observe.run(
    "UPDATE pools SET fork_policy = 'require-approval' WHERE pool_id = 'pool-a'",
  );
  await f.postJob(120, "waiting", { run_id: 457 });
  const waiting = (await read()).jobs[0];
  expect(waiting).toMatchObject({ reason: "github-waiting", id: 120 });
  expect(f.observe.query("SELECT state FROM dispatch_queue").all()).toEqual([]);
  expect((await decision(waiting, "approve")).status).toBe(409);
  await f.postJob(120, "queued", { run_id: 457 });
  const pending = (await read()).jobs[0];
  expect(pending).toMatchObject({ reason: "needs-approval", poolId: "pool-a" });
  const wake = mock(() => {});
  f.loop.wake = wake;
  expect(f.observe.query("SELECT state FROM dispatch_queue").all()).toEqual([
    { state: "approval" },
  ]);
  expect(
    (await decision({ ...pending, poolId: "pool-b" }, "approve")).status,
  ).toBe(409);
  expect(
    (await decision({ ...pending, revision: pending.revision + 1 }, "approve"))
      .status,
  ).toBe(409);
  expect(wake).not.toHaveBeenCalled();
  expect((await decision(pending, "approve")).status).toBe(200);
  expect((await decision(pending, "reject")).status).toBe(409);
  expect(wake).toHaveBeenCalledTimes(1);
  expect(
    f.observe
      .query("SELECT approved_by, approved_at, state FROM routed_jobs")
      .get(),
  ).toEqual({
    approved_by: 1234,
    approved_at: f.parts.now!(),
    state: "waiting",
  });
  await f.postJob(121, "queued", { run_id: 457 });
  const second = (await read()).jobs.find(
    (job: { id: number }) => job.id === 121,
  );
  expect((await decision(second, "reject")).status).toBe(200);
  f.observe.run(
    "UPDATE pools SET fork_policy = 'allow-all' WHERE pool_id = 'pool-a'",
  );
  expect((await decision(second, "approve")).status).toBe(409);
  expect((await read()).jobs).toMatchObject([
    {
      id: 121,
      rejectedBy: 1234,
      rejectedAt: f.parts.now!(),
      reason: "rejected",
    },
    { id: 120, reason: "overlap" },
  ]);
  expect(
    f.observe
      .query("SELECT * FROM dispatch_queue WHERE state = 'waiting'")
      .all(),
  ).toEqual([]);
  expect((await f.a()).status).toBe(204);
  await f.postJob(121, "completed", {
    run_id: 457,
    conclusion: "cancelled",
    completed_at: new Date(f.parts.now!()).toISOString(),
  });
  expect((await f.a()).status).toBe(200);
});

test("GitHub policy checks per-pool permission before approving, listing or rejecting", async () => {
  for (const [grant, visible, status] of [
    ["read-only:pool-a", true, 403],
    ["manager:pool-b", false, 403],
    ["manager:pool-a", true, 200],
  ] as const) {
    const f = await webhookFixture(
      async (url) =>
        url.endsWith("/access_tokens")
          ? pollToken()
          : Response.json({ id: 456, run_attempt: 2, event: "pull_request" }),
      undefined,
      "1234:" + grant,
      true,
    );
    seed(f.observe);
    f.observe.run(
      "UPDATE pools SET routing_backend = 'shared', fork_policy = 'require-approval' WHERE pool_id = 'pool-a'",
    );
    await f.post(
      "workflow_job",
      jobPayload("queued", {
        labels: ["self-hosted", "linux", "x64", "magickites"],
      }),
    );
    await f.githubApp.processPending();
    const editor = await sessionWithCsrf(f.send);
    const headers = editor({}).headers;
    const list = await (await f.send(heldPath, { headers })).json();
    expect(list.jobs).toHaveLength(visible ? 1 : 0);
    expect((await f.send(heldPath + "?pool=pool-a", { headers })).status).toBe(
      visible ? 200 : 403,
    );
    const body = {
      action: "approve",
      id: 123,
      receipt: 1,
      revision: 0,
      poolId: "pool-a",
    };
    expect(
      (await f.send(heldPath, editor(body, "POST", { "X-CSRF-Token": "" })))
        .status,
    ).toBe(401);
    expect((await f.send(heldPath, editor(body))).status).toBe(status);
  }
});

test("GitHub policy enriches a polled attempt once and reuses the evidence for sibling jobs", async () => {
  let checks = 0;
  const f = await webhookFixture(async (url) => {
    if (url.endsWith("/access_tokens")) return pollToken();
    if (url.endsWith("/collaborators/octo")) {
      checks++;
      return new Response(null, { status: 204 });
    }
    if (url.endsWith("/attempts/2")) return Response.json(pollRun);
    if (url.includes("/runs?"))
      return Response.json({
        workflow_runs: url.includes("status=queued") ? [pollRun] : [],
      });
    const job = {
      ...pollJob,
      labels: ["self-hosted", "linux", "x64", "magickites"],
    };
    return Response.json({ jobs: [job, { ...job, id: 124 }] });
  });
  seed(f.observe);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  await renewFor(f, 60);
  await f.githubApp.processPending();
  expect(f.observe.query("SELECT state FROM dispatch_queue").all()).toEqual([
    { state: "waiting" },
    { state: "waiting" },
  ]);
  await renewFor(f, 60);
  await f.githubApp.processPending();
  expect(checks).toBe(1);
});

test("GitHub policy verifies the exact fork PR when the run omits links and rejects inconsistent heads", async () => {
  const sha = "a".repeat(40);
  const pull = {
    number: 11,
    head: { repo: { id: 99 }, sha, ref: "feature" },
    base: { repo: { id: 2 } },
    user: { login: "author" },
    author_association: "MEMBER",
  };
  const wrongHead = { ...pull, head: { ...pull.head, repo: { id: 2 } } };
  const answers = [
    [pull],
    [pull, { ...pull, number: 12 }],
    [wrongHead],
    [{ ...pull, head: { ...pull.head, sha: "b".repeat(40) } }],
    [{ ...pull, base: { repo: { id: 3 } } }],
    [{ ...pull, head: { ...pull.head, ref: "other" } }],
  ];
  const lookups: string[] = [];
  const f = await webhookFixture(async (url, init) => {
    if (url.endsWith("/access_tokens"))
      return JSON.parse(String(init.body)).permissions.pull_requests
        ? Response.json({
            token: "read-pulls",
            expires_at: "2030-01-01T00:00:00Z",
          })
        : pollToken();
    if (url.includes("/commits/")) {
      lookups.push(url + " " + new Headers(init.headers).get("Authorization"));
      return Response.json(answers[lookups.length - 1]);
    }
    if (url.endsWith("/pulls/11")) return Response.json(wrongHead);
    const id = Number(url.split("/").at(-3));
    return Response.json({
      id,
      run_attempt: 2,
      repository: { id: 2 },
      event: "pull_request",
      actor: { login: "rerunner" },
      head_repository: { id: 99 },
      head_sha: sha,
      head_branch: "feature",
      pull_requests:
        id === 110
          ? [wrongHead]
          : id === 111
            ? [{ number: 11, head: pull.head, base: pull.base }]
            : [],
    });
  });
  seed(f.observe);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  const post = async (run: number) => {
    const fields = {
      id: run + 100,
      run_id: run,
      labels: ["self-hosted", "linux", "x64", "magickites"],
    };
    await f.post("workflow_job", jobPayload("queued", fields));
    await f.githubApp.processPending();
  };
  await post(100);
  const state = () =>
    f.observe
      .query(
        "SELECT trigger_actor, is_fork, policy_result FROM github_policy ORDER BY job_id",
      )
      .all();
  const allowed = {
    trigger_actor: "author",
    is_fork: 1,
    policy_result: "allowed",
  };
  expect(state()).toEqual([allowed]);
  expect(f.observe.query("SELECT state FROM dispatch_queue").get()).toEqual({
    state: "waiting",
  });
  f.observe.run("UPDATE pools SET fork_policy = 'require-approval'");
  expect(state()).toEqual([{ ...allowed, policy_result: "needs-approval" }]);
  f.observe.run("UPDATE pools SET fork_policy = NULL");
  for (const run of [101, 102, 103, 104, 105, 110, 111]) await post(run);
  expect(lookups).toEqual(
    answers.map(
      () =>
        "https://api.github.com/repos/team/app/commits/" +
        sha +
        "/pulls?per_page=2 Bearer read-pulls",
    ),
  );
  expect(state()).toEqual([
    allowed,
    ...Array(7).fill({
      trigger_actor: null,
      is_fork: 1,
      policy_result: "blocked-actor",
    }),
  ]);
});

test("GitHub policy retries temporary collaborator failures and caches only definitive answers", async () => {
  const requested: unknown[] = [];
  const checks: string[] = [];
  const f = await webhookFixture(async (url, init) => {
    if (url.endsWith("/access_tokens")) {
      requested.push(JSON.parse(String(init.body)));
      return pollToken();
    }
    if (url.endsWith("/collaborators/dev")) {
      checks.push(new Headers(init.headers).get("Authorization")!);
      if (checks.length === 3) throw new Error("temporary network outage");
      return new Response(null, {
        status: [503, 429, 0, 403, 204][checks.length - 1] ?? 500,
      });
    }
    return Response.json({
      id: 456,
      run_attempt: 2,
      event: "push",
      actor: { login: "dev" },
    });
  });
  seed(f.observe);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  await f.post(
    "workflow_job",
    jobPayload("queued", {
      labels: ["self-hosted", "linux", "x64", "magickites"],
    }),
  );
  await f.githubApp.processPending();
  const result = () =>
    f.observe
      .query("SELECT policy_result, evidence_event FROM github_policy")
      .get();
  for (const minutes of [1, 2, 4, 8]) {
    expect(result()).toEqual({
      policy_result: "checking",
      evidence_event: null,
    });
    await f.githubApp.processPending();
    f.advance(minutes * 60_000);
    await f.githubApp.processPending();
  }
  expect(result()).toEqual({
    policy_result: "allowed",
    evidence_event: "push",
  });
  expect(checks).toEqual(Array(5).fill("Bearer read-jobs"));
  expect(requested).toEqual([
    { permissions: { actions: "read", metadata: "read" }, repository_ids: [2] },
  ]);
});

test("GitHub policy retries a temporary fork lookup outage without persisting an unknown author", async () => {
  const sha = "c".repeat(40);
  let tokens = 0,
    reads = 0;
  const f = await webhookFixture(async (url, init) => {
    if (url.endsWith("/access_tokens")) {
      if (
        JSON.parse(String(init.body)).permissions.pull_requests &&
        ++tokens === 1
      )
        return new Response(null, { status: 503 });
      return pollToken();
    }
    if (url.includes("/commits/")) {
      if (++reads === 1)
        return new Response(null, {
          status: 403,
          headers: { "Retry-After": "60" },
        });
      return Response.json([
        {
          number: 8,
          base: { repo: { id: 2 } },
          head: { repo: { id: 99 }, sha },
          user: { login: "member" },
          author_association: "MEMBER",
        },
      ]);
    }
    return Response.json({
      id: 456,
      run_attempt: 2,
      event: "pull_request",
      head_repository: { id: 99 },
      head_sha: sha,
      pull_requests: [],
    });
  });
  seed(f.observe);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  await f.post(
    "workflow_job",
    jobPayload("queued", {
      labels: ["self-hosted", "linux", "x64", "magickites"],
    }),
  );
  await f.githubApp.processPending();
  const result = () =>
    f.observe
      .query("SELECT policy_result, trigger_actor FROM github_policy")
      .get();
  for (const minutes of [1, 2]) {
    expect(result()).toEqual({
      policy_result: "checking",
      trigger_actor: null,
    });
    f.advance(minutes * 60_000);
    await f.githubApp.processPending();
  }
  expect(result()).toEqual({
    policy_result: "allowed",
    trigger_actor: "member",
  });
  expect([tokens, reads]).toEqual([2, 2]);
});

test("GitHub policy resolves an unlinked fork by owner and branch only with one exact head commit", async () => {
  const sha = "d".repeat(40);
  const branch = "fix/queue+urgent";
  const pull = {
    number: 19,
    base: { repo: { id: 2 } },
    head: { repo: { id: 99 }, ref: branch, sha },
    user: { login: "member" },
    author_association: "MEMBER",
  };
  const newer = {
    ...pull,
    number: 20,
    head: { ...pull.head, sha: "e".repeat(40) },
    user: { login: "other" },
  };
  const results = [
    { pulls: [pull] },
    { pulls: [newer] },
    { pulls: [pull, { ...pull, number: 20 }] },
    { pulls: [newer, pull] },
    {
      pulls: [newer, pull],
      link: '<https://api.github.com/repos/team/app/pulls?page=2>; rel="next"',
    },
  ];
  const paths: string[] = [];
  const f = await webhookFixture(async (url, init) => {
    if (url.endsWith("/access_tokens"))
      return JSON.parse(String(init.body)).permissions.pull_requests
        ? Response.json({
            token: "read-pulls",
            expires_at: "2030-01-01T00:00:00Z",
          })
        : pollToken();
    if (url.includes("/attempts/"))
      return Response.json({
        id: Number(url.split("/").at(-3)),
        run_attempt: 2,
        event: "pull_request",
        head_repository: { id: 99, owner: { login: "fork-owner" } },
        head_sha: sha,
        head_branch: branch,
        pull_requests: [],
      });
    paths.push(url + " " + new Headers(init.headers).get("Authorization"));
    const { pulls, link } = results[paths.length - 1]!;
    return Response.json(
      url.includes("/commits/") ? [] : pulls,
      link ? { headers: { Link: link } } : undefined,
    );
  });
  seed(f.observe);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  for (let i = 0; i < results.length; i++) {
    const fields = {
      id: 200 + i,
      run_id: 100 + i,
      labels: ["self-hosted", "linux", "x64", "magickites"],
    };
    await f.post("workflow_job", jobPayload("queued", fields));
    await f.githubApp.processPending();
  }
  expect(
    f.observe
      .query(
        "SELECT trigger_actor, policy_result FROM github_policy ORDER BY job_id",
      )
      .all(),
  ).toEqual([
    { trigger_actor: "member", policy_result: "allowed" },
    { trigger_actor: null, policy_result: "blocked-actor" },
    { trigger_actor: null, policy_result: "blocked-actor" },
    { trigger_actor: "member", policy_result: "allowed" },
    { trigger_actor: null, policy_result: "blocked-actor" },
  ]);
  expect(paths).toEqual(
    results.map(
      () =>
        "https://api.github.com/repos/team/app/pulls?head=fork-owner%3Afix%2Fqueue%2Burgent&state=all&per_page=2 Bearer read-pulls",
    ),
  );
});

test("GitHub pool creation commits the selected route atomically with the App revision", async () => {
  const f = await fixture({ grants: "1234:admin:*" });
  await f.lease.step();
  const write = await sessionWithCsrf(f.send);
  const { clusterId, queueId, queueKey, agentToken, ...pool } = newPool;
  const settings = {
    revision: 0,
    labelSets: [["self-hosted", "linux"]],
    position: 4,
    strictFifo: true,
    priorityEnabled: true,
    priorityAgingMinutes: 5,
    forkPolicy: "require-approval",
    repositories: [7],
  };
  const create = (githubRouting: object) =>
    f.send(
      "/v1/pools",
      write({ ...pool, routingBackend: "github", githubRouting }),
    );
  expect((await create(settings)).status).toBe(400);
  expect(f.store.listPools("*")).toHaveLength(0);
  f.observe.run(
    "INSERT INTO github_installations VALUES (1, 'org', 'Organization', NULL)",
  );
  f.observe.run(
    "INSERT INTO github_repositories (repository_id, installation_id, full_name, private) VALUES (7, 1, 'org/app', 1)",
  );
  const staleApp = await create({ ...settings, revision: 1 });
  expect(staleApp.status).toBe(409);
  expect(await staleApp.json()).toMatchObject({
    error: "revision-conflict",
    field: "githubRouting",
    message: "GitHub settings changed. Reopen New pool and try again.",
  });

  // Change access after preflight, just before committing the pool and route.
  const runBatch = f.parts.store.runBatch;
  f.parts.store.runBatch = (statements) => {
    if (statements.some(({ sql }) => sql.includes("INSERT INTO pools ("))) {
      f.parts.store.runBatch = runBatch;
      f.observe.run(
        "UPDATE access_policy SET revision = revision + 1 WHERE id = 1",
      );
    }
    return runBatch(statements);
  };
  const staleAccess = await create(settings);
  expect(staleAccess.status).toBe(409);
  expect(await staleAccess.json()).toEqual({
    error: "revision-conflict",
    message: "Access changed. Refresh and try again.",
  });
  expect(f.store.listPools("*")).toHaveLength(0);
  expect((await create(settings)).status).toBe(201);
  const { revision, ...expected } = settings;
  expect(
    await (await f.send(appSettings, { headers: write(null).headers })).json(),
  ).toMatchObject({
    revision: 1,
    routes: [{ ...expected, poolId: pool.id, poolRevision: 0 }],
  });
});

test("Fleet separates supervisor reservations from the actual GitHub job in Jobs", async () => {
  const f = await dispatchFixture();
  f.observe.run(
    "UPDATE runners SET supervised = 1, supervisor_seen_at = ? WHERE pool_id = 'pool-a'",
    [f.parts.now!()],
  );
  const { headers } = (await sessionWithCsrf(f.send))({});
  const read = async (path: string) => (await f.send(path, { headers })).json();
  await f.postJob(120);
  await f.postJob(121);
  const claim = await (await f.a()).json();
  expect(claim.source).toBe("github");
  expect((await f.a({ event: "started", claimId: claim.claimId })).status).toBe(
    204,
  );
  const fleet = await read("/v1/fleet");
  expect(fleet.pools[0].queueAgents).toContainEqual(
    expect.objectContaining({
      supervisor: "reserved",
      activity: "busy",
      job: null,
    }),
  );
  expect(fleet.pools[0].counts).toMatchObject({ busy: 1, jobsRunningNow: 0 });
  await f.postJob(121, "in_progress", {
    runner_name: claim.runnerName,
    started_at: new Date(f.parts.now!()).toISOString(),
  });
  const running = async () => (await read("/v1/jobs?pool=pool-a")).running;
  // The cached observation still describes a reservation, not a running job.
  expect(await running()).toMatchObject([{ id: "121", runnerUsage: null }]);
  f.advance(10_001);
  const active = await read("/v1/fleet");
  expect(active.pools[0].counts.jobsRunningNow).toBe(1);
  expect(active.pools[0].queueAgents).toContainEqual(
    expect.objectContaining({ supervisor: "running" }),
  );
  expect(JSON.stringify(active)).not.toContain(claim.claimId);
  expect(await running()).toMatchObject([
    {
      id: "121",
      source: "github",
      runnerId: "runner-a",
      runnerUsage: {
        memoryBytes: 0,
        podMemoryLimitBytes: 4096,
        diskBytes: 10,
        diskLimitBytes: 100,
        buildsBytes: null,
      },
    },
  ]);
  // The overview starts before the provider job, but the pool refresh ends later.
  f.observe.run("UPDATE github_jobs SET started_at = ? WHERE job_id = '121'", [
    f.now() + 10_002,
  ]);
  f.providers.overview = async () => {
    f.advance(2);
    return overview();
  };
  f.advance(10_001);
  expect(await running()).toMatchObject([{ id: "121", runnerUsage: null }]);
  await f.lease.step();
  f.providers.overview = async () => overview("pod-2");
  f.advance(10_001);
  expect(await running()).toMatchObject([{ id: "121", runnerUsage: null }]);
  // A replacement pod or an expired claim must not lend its readings to the old job.
  f.providers.overview = async () => {
    const app = overview();
    app.regions[0]?.pods.push(...(overview("pod-2").regions[0]?.pods ?? []));
    return app;
  };
  f.advance(10_001);
  expect(await running()).toMatchObject([{ id: "121", runnerUsage: null }]);
  await f.lease.step();
  f.providers.overview = async () => overview();
  f.advance(10_001);
  expect((await running())[0].runnerUsage.diskBytes).toBe(10);
  f.observe.run("UPDATE runner_claims SET expires_at = 0 WHERE claim_id = ?", [
    claim.claimId,
  ]);
  expect(await running()).toMatchObject([{ id: "121", runnerUsage: null }]);
});

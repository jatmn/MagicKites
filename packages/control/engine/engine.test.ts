import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteControlStore } from "../store/sqlite.ts";
import {
  commitOperationStep,
  createPool,
  listDueOperations,
  markRunnerAppMissing,
  readConfigurationRollout,
  readFleetCapacity,
  readOperationView,
  retryUpgradeSmoke,
  setPoolConfiguration,
  setFleetCapacity,
} from "../store/operations.ts";
import { setPoolRelease, readPoolReleaseRollouts } from "../store/releases.ts";
import { supersedeOperation } from "../store/loop.ts";
import {
  readActivity,
  readAlertFacts,
  readPoolControlFacts,
} from "../store/activity.ts";
import { GuardFailedError } from "../store/batch.ts";
import { setBudgetPolicy } from "../store/budget.ts";
import { readVolumeEstimate } from "../store/usage.ts";
import { applyFleetMaintenance } from "../store/fleet-maintenance.ts";
import { setPoolPower } from "../store/policy.ts";
import { utcBudgetPeriod } from "../budget/budget.ts";
import { runPass } from "../loop/loop.ts";
import { rotateRunnerCredential } from "../store/runner-credentials.ts";
import { collectAnalyticsJobs } from "../loop/analytics.ts";
import type {
  UpgradeSmoke,
  UpgradeSmokeTarget,
} from "../../providers/upgrade-smoke.ts";
import type { BuildkiteRegistration } from "../../providers/buildkite.ts";
import {
  BunnyWriteClient,
  runnerContainerNames,
  type RunnerAppRequest,
} from "../../providers/bunny.ts";
import { ProviderError, ProviderWriteError } from "../../providers/http.ts";
import {
  advance,
  pilotGates,
  runnerResourceWeight,
  type EngineDependencies,
} from "./engine.ts";
import {
  defaultPodResourceCeiling,
  podPackingLimitsFromCeiling,
} from "../store/runner-resources.ts";
import { namePrefix, runnerName, validNamePattern } from "./names.ts";
import { SecretBox } from "./secrets.ts";

const queueId = "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b";
const digest = `sha256:${"b".repeat(64)}`;
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

interface App {
  id: string;
  name: string;
  status: string;
}

async function fixture(
  options: {
    quota?: number;
    fleetCeiling?: number;
    poolCeiling?: number;
    fleetPolicy?: boolean;
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "engine-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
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
  let lease: { holderId: string; fence: number } = store.claimLease(
    "engine-test",
    86_400_000,
  )!;
  store.applyMigrations(lease);
  const secrets = new SecretBox(Buffer.alloc(32, 9).toString("base64url"));

  for (const poolId of ["pool-a", "pool-b"]) {
    await createPool(store, {
      poolId,
      orgSlug: "org",
      clusterId: "cluster",
      queueId,
      queueKey: `queue-${poolId}`,
      region: "DE",
      registryId: "4821",
      namePattern: `${poolId}-%02d`,
      encryptedAgentToken: await secrets.seal(poolId, `agent-token-${poolId}`),
      desiredVersion: "0.2.0",
      image: { namespace: "jatmn", name: "runner", digest },
      adminCeiling: options.poolCeiling ?? 3,
      actorId: "1234",
      now,
      namePrefix: `${poolId}-`,
    });
  }
  if (options.fleetPolicy !== false) {
    await setFleetCapacity(store, {
      applicationQuota: options.quota ?? 10,
      fleetCeiling: options.fleetCeiling ?? 5,
      expectedRevision: 0,
      actorId: "1234",
      now,
    });
  }

  const apps: App[] = [{ id: "unmanaged", name: "website", status: "active" }];
  let appIds = 0;
  const registrations: BuildkiteRegistration[] = [];
  const calls: {
    create: RunnerAppRequest[];
    pause: unknown[];
    resume: string[];
    remove: string[];
    cancel: unknown[];
  } = {
    create: [],
    pause: [],
    resume: [],
    remove: [],
    cancel: [],
  };
  // Agent state by registration ID: pause, its note and expiry, and whether a job runs.
  const agents = new Map<
    string,
    {
      paused: boolean;
      note: string | null;
      pausedAt: string | null;
      timeout: number | null;
      busy: boolean;
    }
  >();
  const agentState = (id: string) => {
    let state = agents.get(id);
    if (!state)
      agents.set(
        id,
        (state = {
          paused: false,
          note: null,
          pausedAt: null,
          timeout: null,
          busy: false,
        }),
      );
    return state;
  };
  const behaviour = {
    create: (request: RunnerAppRequest): Promise<{ id: string }> => {
      // Bunny never reuses an app ID.
      const app = {
        id: `app-${++appIds}`,
        name: request.name,
        status: "active",
      };
      apps.push(app);
      return Promise.resolve({ id: app.id });
    },
    pause: (
      id: string,
      request: { note: string; timeoutInMinutes?: number },
    ): Promise<void> => {
      Object.assign(agentState(id), {
        paused: true,
        note: request.note,
        pausedAt: new Date(now).toISOString(),
        timeout: request.timeoutInMinutes ?? null,
      });
      return Promise.resolve();
    },
    remove: (appId: string): Promise<void> => {
      const index = apps.findIndex(({ id }) => id === appId);
      if (index === -1)
        return Promise.reject(
          new ProviderWriteError("not-found", 404, { uncertain: false }),
        );
      apps.splice(index, 1);
      // Deleting the app ends its agent.
      for (const registration of registrations) {
        if (registration.bunnyAppId === appId)
          registration.connectionState = "disconnected";
      }
      return Promise.resolve();
    },
  };
  const missing = () => {
    throw new ProviderError("not-found", 404);
  };
  let ids = 0;
  const deps: EngineDependencies = {
    store,
    lease: () => lease,
    bunny: {
      listApps: async () =>
        apps.map(({ id, name, status }) => ({ id, name, status })),
      getApp: async (appId) => {
        const app = apps.find(({ id }) => id === appId) ?? missing();
        const request = calls.create.findLast(({ name }) => name === app.name);
        const count = request?.runnerContainers ?? 1;
        return {
          id: app.id,
          name: app.name,
          status: app.status,
          containers: Array.from({ length: count }, (_, i) => ({
            id: count === 1 ? "container" : `container-${i + 1}`,
            name: count === 1 ? "runner" : `runner-${i + 1}`,
            image: "registry.example.test/jatmn/runner:0.2.0",
            imageDigest: request?.image.digest ?? digest,
          })),
        };
      },
      getOverview: async (appId) => {
        const app = apps.find(({ id }) => id === appId) ?? missing();
        const request = calls.create.findLast(({ name }) => name === app.name);
        const replicas = request?.replicas ?? 1;
        const names = runnerContainerNames(request?.runnerContainers ?? 1);
        return {
          status: "active",
          activeInstances: replicas,
          desiredInstances: replicas,
          limits: { cpuCores: 1, ramBytes: 1, outboundBytesPerSecond: null },
          regions: [
            {
              region: "DE",
              pods: Array.from({ length: replicas }, (_, i) => ({
                name: replicas === 1 ? `pod-${appId}` : `pod-${appId}-${i + 1}`,
                status: "running",
                lastHeartbeat: null,
                cpuCores: 0,
                ramBytes: 0,
                ephemeralStorageBytes: 0,
                ephemeralStorageLimitBytes: 0,
                outboundBytesPerSecond: 0,
                containers: names.map((name) => ({
                  id: name,
                  name,
                  status: "ready",
                  restarts: 0,
                  exitCode: null,
                })),
              })),
            },
          ],
        };
      },
    },
    bunnyWrite: {
      createRunnerApp: (request) => (
        calls.create.push(request),
        behaviour.create(request)
      ),
      deleteApp: (appId) => (calls.remove.push(appId), behaviour.remove(appId)),
    },
    buildkite: {
      // The queue list holds connected agents only.
      listAgents: async () =>
        registrations
          .filter(({ connectionState }) => connectionState === "connected")
          .map((registration) => ({ ...registration })),
      getAgent: async (id) => ({
        ...(registrations.find((registration) => registration.id === id) ??
          missing()),
      }),
      getAgentStatus: async (registration) => {
        const state = agentState(registration.id);
        return {
          connectionState: "connected",
          activity: state.busy
            ? { kind: "busy", jobId: null }
            : { kind: "idle" },
          paused: state.paused,
          pausedAt: state.pausedAt,
          pausedNote: state.note,
          pausedTimeoutInMinutes: state.timeout,
        };
      },
    },
    buildkiteWrite: {
      pauseAgent: async (id, request) => (
        calls.pause.push({ id, ...request }),
        behaviour.pause(id, request)
      ),
      resumeAgent: async (id) => {
        calls.resume.push(id);
        Object.assign(agentState(id), {
          paused: false,
          note: null,
          pausedAt: null,
          timeout: null,
        });
      },
      cancelJob: async (ref) => {
        calls.cancel.push(ref);
      },
    },
    openAgentToken: (poolId, sealed) => secrets.open(poolId, sealed),
    writesEnabled: true,
    authorized: () => true,
    verified: new Set(pilotGates),
    terminationGracePeriodSeconds: 60,
    now: () => now,
    newId: () => `runner-${++ids}`,
  };

  let keys = 0;
  async function submit(
    poolId: string,
    kind: string,
    target: unknown,
    runnerId?: string,
  ) {
    const revision = (
      observe
        .query("SELECT revision FROM pools WHERE pool_id = ?")
        .get(poolId) as { revision: number }
    ).revision;
    const result = store.submitOperation({
      poolId,
      ...(runnerId !== undefined ? { runnerId } : {}),
      requestKey: `key-${++keys}`,
      requestHash: `hash-${keys}`,
      expectedRevision: revision,
      kind,
      affectsCapacity:
        kind === "scale" ||
        kind === "retire-runner" ||
        kind === "replace-runner",
      targetJson: JSON.stringify(target),
      initiatorType:
        kind === "scale" &&
        (target as { shutdown?: boolean })?.shutdown === true
          ? "system"
          : "github",
      initiatorId: "1234",
      reason: "test",
      policyRevision: 1,
      deadline: now + 3_600_000,
    });
    if (result.status !== "accepted")
      throw new Error(`submission ${result.status}`);
    return result.operationId;
  }

  function register(
    appId: string,
    overrides: Partial<BuildkiteRegistration> = {},
  ) {
    const runner = observe
      .query(
        "SELECT planned_name AS name, pool_id AS pool FROM runners WHERE app_id = ?",
      )
      .get(appId) as { name: string; pool: string };
    registrations.push({
      id: crypto.randomUUID(),
      graphqlId: "QWdlbnQ=",
      name: runner.name,
      queue: `queue-${runner.pool}`,
      connectionState: "connected",
      bunnyAppId: appId,
      bunnyPodId: `pod-${appId}`,
      bunnyRegion: "DE",
      runnerRelease: "0.2.0",
      jobId: null,
      lastJobFinishedAt: null,
      ...overrides,
    });
  }

  const runners = (poolId = "pool-a") =>
    observe
      .query(
        "SELECT runner_id AS id, slot, planned_name AS name, app_id AS appId, state FROM runners WHERE pool_id = ? ORDER BY created_at, slot",
      )
      .all(poolId) as Array<{
      id: string;
      slot: number;
      name: string;
      appId: string | null;
      state: string;
    }>;
  const view = (id: string) => readOperationView(store, id);
  return {
    store,
    observe,
    deps,
    apps,
    registrations,
    calls,
    behaviour,
    submit,
    register,
    runners,
    view,
    agentState,
    restart() {
      const reopened = new SqliteControlStore(filename, () => now, {
        synchronous: "OFF",
        journalMode: "MEMORY",
      });
      cleanup.push(() => reopened.close());
      deps.store = reopened;
    },
    advanceTime(ms: number) {
      now += ms;
    },
    takeLease() {
      now += 86_400_001;
      lease = store.claimLease("other-manager", 86_400_000)!;
      return lease;
    },
    useStaleLease(stale: typeof lease) {
      lease = stale;
    },
    get now() {
      return now;
    },
  };
}

/** Advance until the operation finishes, registering each new app when asked. */
async function run(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
  registerNew = true,
  maxSteps = 20,
  until?: string,
) {
  const outcomes: string[] = [];
  for (let step = 0; step < maxSteps; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    if (result.nextAt === null) return outcomes;
    if (registerNew) {
      for (const runner of f.runners()) {
        if (
          runner.appId &&
          !f.registrations.some(
            (registration) => registration.bunnyAppId === runner.appId,
          )
        ) {
          if (
            f.calls.create.some(
              (call) => call.environment.MAGICKITES_RUNNER_ID === runner.id,
            )
          ) {
            f.observe.run(
              "UPDATE runners SET supervisor_seen_at = ? WHERE runner_id = ? AND supervisor_seen_at IS NULL",
              [f.now, runner.id],
            );
          } else f.register(runner.appId);
        }
      }
    }
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
    if (result.outcome === until) return outcomes;
  }
  throw new Error(`operation did not finish: ${outcomes.join(", ")}`);
}

test("names runners from the pool pattern", () => {
  expect(runnerName("ci-linux-%02d", 3)).toBe("ci-linux-03");
  expect(runnerName("ci-%d-de", 12)).toBe("ci-12-de");
  expect(namePrefix("ci-linux-%02d")).toBe("ci-linux-");
  for (const valid of ["ci-linux-%02d", "ci-%d"])
    expect(validNamePattern(valid)).toBe(true);
  for (const invalid of [
    "%d",
    "ci-linux",
    "ci-%d-%d",
    "CI-%d",
    "ci_%d",
    `${"a".repeat(62)}-%d`,
  ]) {
    expect(validNamePattern(invalid)).toBe(false);
  }
});

test("Buildkite routing preserves the exact Bunny create payload", async () => {
  const f = await fixture();
  let body = "";
  const bunny = new BunnyWriteClient({
    accessKey: "fixture",
    fetch: async (_url, init) => {
      body = String(init.body);
      return Response.json({ id: "app-1" }, { status: 201 });
    },
  });
  f.deps.bunnyWrite.createRunnerApp = bunny.createRunnerApp.bind(bunny);
  const scale = await f.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(f.deps, scale)).outcome).toBe("created");
  expect(body).toBe(
    readFileSync(
      new URL("./fixtures/buildkite-create.json", import.meta.url),
      "utf8",
    ),
  );
});

test("Buildkite routing preserves operator pause, resume and drain order and notes", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  const writes: string[] = [];
  const { pauseAgent, resumeAgent } = f.deps.buildkiteWrite;
  const { deleteApp } = f.deps.bunnyWrite;
  f.deps.buildkiteWrite.pauseAgent = (id, request) => {
    writes.push("pause " + request.note);
    return pauseAgent(id, request);
  };
  f.deps.buildkiteWrite.resumeAgent = (id) => {
    writes.push("resume " + id);
    return resumeAgent(id);
  };
  f.deps.bunnyWrite.deleteApp = (id) => {
    writes.push("delete " + id);
    return deleteApp(id);
  };
  const target = { runnerId: "runner-1" };
  const pause = await f.submit(
    "pool-a",
    "pause-agent",
    target,
    target.runnerId,
  );
  await run(f, pause);
  await run(
    f,
    await f.submit("pool-a", "resume-agent", target, target.runnerId),
  );
  const drain = await f.submit("pool-a", "scale", { runners: 0 });
  await run(f, drain, false, 60);
  expect(writes).toEqual([
    `pause buildkite-magic-containers/operator/${pause}`,
    "resume " + f.registrations[0]!.id,
    `pause buildkite-magic-containers/drain/${drain}`,
    "delete app-1",
  ]);
});

test("scales a pool up one runner at a time and verifies each registration", async () => {
  const f = await fixture();
  const id = await f.submit("pool-a", "scale", { runners: 2 });
  const outcomes = await run(f, id);
  expect(outcomes).toEqual([
    "created",
    "registered",
    "created",
    "registered",
    "done",
  ]);
  expect(await f.view(id)).toMatchObject({
    phase: "done",
    errorCode: null,
    uncertain: false,
  });
  expect(f.runners()).toEqual([
    {
      id: "runner-1",
      slot: 1,
      name: "pool-a-01",
      appId: "app-1",
      state: "ready",
    },
    {
      id: "runner-2",
      slot: 2,
      name: "pool-a-02",
      appId: "app-2",
      state: "ready",
    },
  ]);
  expect(f.calls.create[0]).toEqual({
    name: "pool-a-01",
    region: "DE",
    registryId: "4821",
    image: { namespace: "jatmn", name: "runner", tag: "0.2.0", digest },
    environment: {
      RUNNER_MODE: "buildkite",
      BUILDKITE_AGENT_TOKEN: "agent-token-pool-a",
      BUILDKITE_AGENT_QUEUE: "queue-pool-a",
      BUILDKITE_AGENT_NAME: "pool-a-01",
    },
    terminationGracePeriodSeconds: 60,
  });
  const events = f.observe
    .query(
      "SELECT sequence, to_phase AS phase, outcome_code AS outcome FROM operation_events WHERE operation_id = ? ORDER BY sequence",
    )
    .all(id);
  expect(events.length).toBeGreaterThan(5);
  expect(JSON.stringify(events)).not.toContain("agent-token");
});

test("reads back a lost create response instead of sending it again", async () => {
  const f = await fixture();
  f.behaviour.create = (request) => {
    f.apps.push({ id: "app-lost", name: request.name, status: "active" });
    return Promise.reject(
      new ProviderWriteError("unavailable", undefined, { uncertain: true }),
    );
  };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(f.deps, id)).outcome).toBe(
    "create-uncertain-unavailable",
  );
  expect(await f.view(id)).toMatchObject({ phase: "apply", uncertain: true });
  // Before the readback delay nothing happens.
  expect((await advance(f.deps, id)).outcome).toBe("readback-pending");
  const outcomes = await run(f, id);
  expect(outcomes).toEqual([
    "readback-pending",
    "app-found",
    "registered",
    "done",
  ]);
  expect(f.calls.create).toHaveLength(1);
  expect(f.runners()).toEqual([
    {
      id: "runner-1",
      slot: 1,
      name: "pool-a-01",
      appId: "app-lost",
      state: "ready",
    },
  ]);
});

test("a stale inventory keeps a lost create fenced across lease takeover until the app appears", async () => {
  const f = await fixture({ quota: 2 });
  const listApps = f.deps.bunny.listApps;
  f.deps.bunny.listApps = async () =>
    (await listApps()).filter(({ id }) => id !== "app-lost");
  f.behaviour.create = async (request) => {
    f.apps.push({ id: "app-lost", name: request.name, status: "active" });
    throw new ProviderWriteError("unavailable", 504, { uncertain: true });
  };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(f.deps, id)).outcome).toBe(
    "create-uncertain-unavailable",
  );
  f.takeLease();
  expect((await advance(f.deps, id)).outcome).toBe("create-unconfirmed");
  f.advanceTime(60_000);
  expect((await advance(f.deps, id)).outcome).toBe("readback-pending");
  expect(await f.view(id)).toMatchObject({
    phase: "needs_attention",
    errorCode: "create-unconfirmed",
    uncertain: true,
  });
  expect(f.runners()).toEqual([
    {
      id: "runner-1",
      slot: 1,
      name: "pool-a-01",
      appId: null,
      state: "creating",
    },
  ]);
  await expect(f.submit("pool-a", "scale", { runners: 2 })).rejects.toThrow(
    "submission conflict",
  );
  const other = await f.submit("pool-b", "scale", { runners: 1 });
  expect((await advance(f.deps, other)).outcome).toBe("application-quota");
  expect(f.calls.create).toHaveLength(1);

  f.deps.bunny.listApps = listApps;
  f.advanceTime(60_000);
  expect((await advance(f.deps, id)).outcome).toBe("app-found");
  f.advanceTime(60_000);
  expect((await advance(f.deps, id)).outcome).toBe("resolved");
  const next = await f.submit("pool-a", "scale", { runners: 1 });
  expect(await run(f, next)).toEqual(["verify-existing", "registered", "done"]);
  expect(f.calls.create).toHaveLength(1);
});

test("fleet stop blocks growth and a cleared fleet stop cannot start a drain", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  const stop = await f.submit("pool-a", "scale", {
    runners: 0,
    fleetStop: true,
  });
  expect((await advance(f.deps, stop)).outcome).toBe("fleet-stop-cleared");
  expect(f.calls.pause).toHaveLength(0);
  const growth = await f.submit("pool-a", "scale", { runners: 2 });
  f.observe.run(
    "UPDATE pools SET override_kind = 'stop', stop_reason = 'fleet-stop', stop_intent_at = ? WHERE pool_id = 'pool-a'",
    [f.now],
  );
  expect((await advance(f.deps, growth)).outcome).toBe("fleet-stopped");
  expect(f.calls.create).toHaveLength(1);
});

test("a provider quota refusal releases the slot and defers the operation", async () => {
  const f = await fixture();
  f.behaviour.create = () =>
    Promise.reject(new ProviderWriteError("quota", 409, { uncertain: false }));
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect(await run(f, id)).toEqual(["application-quota"]);
  expect(await f.view(id)).toMatchObject({
    phase: "deferred",
    errorCode: "application-quota",
    uncertain: false,
  });
  expect(f.runners()).toEqual([
    {
      id: "runner-1",
      slot: 1,
      name: "pool-a-01",
      appId: null,
      state: "deleted",
    },
  ]);
});

test("admission stops at the quota, ceilings and missing policy before any create", async () => {
  const cases: Array<[Parameters<typeof fixture>[0], number, string, number]> =
    [
      [{ fleetPolicy: false }, 1, "capacity-policy-missing", 0],
      [{ quota: 2 }, 3, "application-quota", 1],
      [{ poolCeiling: 1 }, 3, "pool-ceiling", 1],
      [{ fleetCeiling: 2 }, 3, "fleet-ceiling", 2],
    ];
  for (const [options, target, code, created] of cases) {
    const f = await fixture(options);
    const id = await f.submit("pool-a", "scale", { runners: target });
    const outcomes = await run(f, id);
    expect(outcomes.at(-1)).toBe(code);
    expect(await f.view(id)).toMatchObject({
      phase: "deferred",
      errorCode: code,
    });
    expect(f.calls.create).toHaveLength(created);
  }
});

test("pools share the fleet ceiling", async () => {
  const f = await fixture({ fleetCeiling: 1 });
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  const second = await f.submit("pool-b", "scale", { runners: 1 });
  expect(await run(f, second)).toEqual(["fleet-ceiling"]);
  expect(f.calls.create).toHaveLength(1);
});

test("a Bunny inventory failure remains visible across retries and clears when capacity can be admitted again", async () => {
  const f = await fixture();
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  const list = f.deps.bunny.listApps;
  f.deps.bunny.listApps = async () => {
    throw new ProviderError(
      "forbidden",
      403,
      undefined,
      "scopedApiKey.forbidden",
    );
  };
  for (let retries = 1; retries <= 3; retries++) {
    const failed = await advance(f.deps, id);
    const failure = {
      kind: "forbidden" as const,
      status: 403,
      providerCode: "scopedApiKey.forbidden",
      retries,
    };
    expect(failed).toMatchObject({
      outcome: "inventory-forbidden",
      inventoryFailure: failure,
    });
    expect(
      (await readActivity(f.store, ["pool-a"])).find(
        (entry) => entry.operation?.id === id,
      )?.operation,
    ).toMatchObject({
      lastOutcome: "inventory-forbidden",
      inventoryFailure: failure,
      finished: false,
    });
    expect(
      (await readPoolControlFacts(f.store, ["pool-a"])).get("pool-a"),
    ).toEqual({ inventoryFailure: failure });
    expect(f.calls.create).toEqual([]);
    f.advanceTime(failed.nextAt! - f.now);
  }
  f.deps.bunny.listApps = list;
  expect((await run(f, id)).at(-1)).toBe("done");
  expect(f.calls.create).toHaveLength(1);
  expect(
    (await readPoolControlFacts(f.store, ["pool-a"])).get("pool-a"),
  ).toBeUndefined();
});

test("a successful replacement inventory read clears failures while retirement identity is pending", async () => {
  const f = await fixture({ poolCeiling: 1 });
  const [runner] = await poolOf(f, 1);
  const replacement = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  const list = f.deps.bunny.listApps;
  const failedList = async () => {
    throw new ProviderError("unavailable");
  };
  f.deps.bunny.listApps = failedList;
  for (const retries of [1, 2]) {
    const failed = await advance(f.deps, replacement);
    expect(failed.inventoryFailure).toMatchObject({ retries });
    f.advanceTime(failed.nextAt! - f.now);
  }

  f.deps.bunny.listApps = list;
  f.deps.bunny.getApp = async () => {
    throw new ProviderError("unavailable");
  };
  const identityWait = await advance(f.deps, replacement);
  expect(identityWait.outcome).toBe("retirement-identity-unknown");
  expect(
    (await readPoolControlFacts(f.store, ["pool-a"])).get("pool-a"),
  ).toBeUndefined();
  expect(
    (await readActivity(f.store, ["pool-a"])).find(
      (entry) => entry.operation?.id === replacement,
    )?.operation,
  ).toMatchObject({ lastOutcome: "retirement-identity-unknown" });
  f.advanceTime(identityWait.nextAt! - f.now);

  f.deps.bunny.listApps = failedList;
  expect((await advance(f.deps, replacement)).inventoryFailure).toMatchObject({
    retries: 1,
  });
  expect(f.calls.remove).toEqual([]);
});

test("a manager that lost its lease sends nothing", async () => {
  const f = await fixture();
  const stale = f.deps.lease()!;
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  f.takeLease();
  f.useStaleLease(stale);
  expect((await advance(f.deps, id)).outcome).toBe("guard-lease");
  expect(f.calls.create).toHaveLength(0);
  expect(f.runners()).toEqual([]);
});

test("an unregistered runner reaches needs-attention at the registration deadline", async () => {
  const f = await fixture();
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  await advance(f.deps, id);
  f.advanceTime(15 * 60_000);
  expect((await advance(f.deps, id)).outcome).toBe("registration-timeout");
  expect(await f.view(id)).toMatchObject({
    phase: "needs_attention",
    errorCode: "registration-timeout",
  });
  expect(f.calls.create).toHaveLength(1);
});

test("a registration on another release or queue does not verify the runner", async () => {
  const f = await fixture();
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  await advance(f.deps, id);
  f.register("app-1", { runnerRelease: "0.1.0" });
  f.register("app-1", { queue: "queue-pool-b" });
  f.advanceTime(10_000);
  expect((await advance(f.deps, id)).outcome).toBe("registration-pending");
});

test("a runner is verified against the release it was created with, even after the pool's release changes", async () => {
  const f = await fixture();
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  await advance(f.deps, id);
  // An Admin moves the pool to another release while the new runner is starting.
  f.observe.run("UPDATE pools SET desired_version = '0.3.0'");
  const outcomes = await run(f, id);
  expect(outcomes.at(-1)).toBe("done");
  expect(f.runners().map(({ state }) => state)).toEqual(["ready"]);
  expect(
    f.observe.query("SELECT release_version AS version FROM runners").get(),
  ).toEqual({ version: "0.2.0" });
});

test("an app the database doesn't know blocks reuse of its name", async () => {
  const f = await fixture();
  f.apps.push({ id: "hand-made", name: "pool-a-01", status: "active" });
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect(await run(f, id)).toEqual(["runner-name-taken"]);
  expect(f.calls.create).toHaveLength(0);
});

test("writes off finishes a scale-up without a provider call", async () => {
  const f = await fixture();
  f.deps.writesEnabled = false;
  expect(
    await run(f, await f.submit("pool-a", "scale", { runners: 2 })),
  ).toEqual(["writes-disabled"]);
  expect(f.calls.create).toHaveLength(0);
});
test("an operator pause carries the operation's note and reads back an uncertain send", async () => {
  const f = await fixture();
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  const pause = await f.submit(
    "pool-a",
    "pause-agent",
    { runnerId: "runner-1", timeoutMinutes: 120 },
    "runner-1",
  );
  expect(await run(f, pause)).toEqual(["done"]);
  expect(f.calls.pause).toEqual([
    {
      id: f.registrations[0]!.id,
      note: `buildkite-magic-containers/operator/${pause}`,
      timeoutInMinutes: 120,
    },
  ]);

  const again = await f.submit(
    "pool-a",
    "pause-agent",
    { runnerId: "runner-1" },
    "runner-1",
  );
  const pauseFor = f.behaviour.pause;
  f.behaviour.pause = (agent, request) =>
    pauseFor(agent, request).then(() =>
      Promise.reject(
        new ProviderWriteError("unavailable", undefined, { uncertain: true }),
      ),
    );
  expect(await run(f, again)).toEqual(["pause-uncertain", "done"]);

  f.behaviour.pause = () =>
    Promise.reject(
      new ProviderWriteError("conflict", 422, { uncertain: false }),
    );
  expect(
    await run(
      f,
      await f.submit(
        "pool-a",
        "pause-agent",
        { runnerId: "runner-1" },
        "runner-1",
      ),
    ),
  ).toEqual(["already-paused"]);

  const resume = await f.submit(
    "pool-a",
    "resume-agent",
    { runnerId: "runner-1" },
    "runner-1",
  );
  expect(await run(f, resume)).toEqual(["done"]);
  expect(f.calls.resume).toEqual([f.registrations[0]!.id]);
});

test("turning writes off still lets an uncertain create finish its readback", async () => {
  const f = await fixture();
  f.behaviour.create = (request) => {
    f.apps.push({ id: "app-late", name: request.name, status: "active" });
    return Promise.reject(
      new ProviderWriteError("unavailable", undefined, { uncertain: true }),
    );
  };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  await advance(f.deps, id);
  f.deps.writesEnabled = false;
  expect(await run(f, id)).toEqual([
    "readback-pending",
    "app-found",
    "registered",
    "done",
  ]);
  expect(f.runners()).toEqual([
    {
      id: "runner-1",
      slot: 1,
      name: "pool-a-01",
      appId: "app-late",
      state: "ready",
    },
  ]);
});

test("a finished operation with an unresolved create keeps the pool fenced until a readback resolves it", async () => {
  const f = await fixture();
  f.behaviour.create = (request) => {
    // Two apps answer to the planned name, so the engine can't attribute either.
    f.apps.push(
      { id: "dup-1", name: request.name, status: "active" },
      { id: "dup-2", name: request.name, status: "active" },
    );
    return Promise.reject(
      new ProviderWriteError("unavailable", undefined, { uncertain: true }),
    );
  };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  await advance(f.deps, id);
  f.advanceTime(15_000);
  const finished = await advance(f.deps, id);
  expect(finished.outcome).toBe("duplicate-runner-apps");
  expect(finished.nextAt).not.toBeNull();
  expect(await f.view(id)).toMatchObject({
    phase: "needs_attention",
    errorCode: "duplicate-runner-apps",
    uncertain: true,
  });
  // The fence still blocks another capacity operation in this pool.
  await expect(f.submit("pool-a", "scale", { runners: 2 })).rejects.toThrow(
    "submission conflict",
  );

  f.advanceTime(60_000);
  expect((await advance(f.deps, id)).outcome).toBe("duplicate-runner-apps");
  f.apps.splice(
    f.apps.findIndex(({ id: appId }) => appId === "dup-2"),
    1,
  );
  f.advanceTime(60_000);
  expect((await advance(f.deps, id)).outcome).toBe("app-found");
  f.advanceTime(60_000);
  expect((await advance(f.deps, id)).outcome).toBe("resolved");
  expect(await f.view(id)).toMatchObject({
    phase: "needs_attention",
    errorCode: "duplicate-runner-apps",
    uncertain: false,
  });
  expect(f.runners()).toEqual([
    {
      id: "runner-1",
      slot: 1,
      name: "pool-a-01",
      appId: "dup-1",
      state: "starting",
    },
  ]);

  // The next operation verifies the recovered runner rather than creating another.
  const next = await f.submit("pool-a", "scale", { runners: 1 });
  expect(await run(f, next)).toEqual(["verify-existing", "registered", "done"]);
  expect(f.calls.create).toHaveLength(1);
});

test("an unconfirmed pause is read back and released from the fence once its window passes", async () => {
  const f = await fixture();
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  f.behaviour.pause = () =>
    Promise.reject(
      new ProviderWriteError("unavailable", undefined, { uncertain: true }),
    );
  const pause = await f.submit(
    "pool-a",
    "pause-agent",
    { runnerId: "runner-1" },
    "runner-1",
  );
  const outcomes = await run(f, pause, false, 40);
  expect(outcomes[0]).toBe("pause-uncertain");
  expect(outcomes).toContain("pause-unconfirmed");
  expect(outcomes.at(-1)).toBe("effect-absent");
  expect(await f.view(pause)).toMatchObject({
    phase: "needs_attention",
    errorCode: "pause-unconfirmed",
    uncertain: false,
  });
});

test("a step that waits persists its next time, so the pump doesn't retry it every pass", async () => {
  const f = await fixture();
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  await advance(f.deps, id);
  f.advanceTime(10_000);
  expect((await advance(f.deps, id)).outcome).toBe("registration-pending");
  const { next_at } = f.observe
    .query("SELECT next_at FROM operations WHERE id = ?")
    .get(id) as { next_at: number };
  expect(next_at).toBe(f.now + 10_000);
});

test("registration records Buildkite read errors and retains the timed-out runner's capacity", async () => {
  const f = await fixture({ fleetCeiling: 2 });
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  const createdAt = f.now;
  const first = await advance(f.deps, id);
  f.advanceTime(first.nextAt! - f.now);
  const listAgents = f.deps.buildkite.listAgents;
  f.deps.buildkite.listAgents = async () => {
    throw new ProviderError("forbidden", 403);
  };
  const retry = await advance(f.deps, id);
  expect(retry.outcome).toBe("registration-unknown-forbidden");
  expect(await readActivity(f.store, ["pool-a"])).toContainEqual(
    expect.objectContaining({
      operation: expect.objectContaining({
        id,
        finished: false,
        lastOutcome: "registration-unknown-forbidden",
      }),
    }),
  );
  expect(
    (await readAlertFacts(f.store, ["pool-a"], f.now)).registration,
  ).toEqual([
    {
      poolId: "pool-a",
      runnerId: "runner-1",
      runnerName: "pool-a-01",
      outcome: "registration-unknown-forbidden",
    },
  ]);
  expect(
    (await readAlertFacts(f.store, ["pool-b"], f.now)).registration,
  ).toEqual([]);

  f.advanceTime(createdAt + 15 * 60_000 - f.now);
  expect((await advance(f.deps, id)).outcome).toBe("registration-timeout");
  expect(
    (await readAlertFacts(f.store, ["pool-a"], f.now)).registration,
  ).toEqual([
    {
      poolId: "pool-a",
      runnerId: "runner-1",
      runnerName: "pool-a-01",
      outcome: "registration-timeout",
    },
  ]);

  // A follow-up scale can admit a second slot without putting the first back in its wait window.
  const next = await f.submit("pool-a", "scale", { runners: 2 });
  expect((await advance(f.deps, next)).outcome).toBe("created");
  expect(f.calls.create.map(({ name }) => name)).toEqual([
    "pool-a-01",
    "pool-a-02",
  ]);
  expect(f.calls.remove).toEqual([]);
  expect(f.runners().map(({ appId }) => appId)).toEqual(["app-1", "app-2"]);

  f.deps.buildkite.listAgents = listAgents;
  f.register("app-2");
  expect(await run(f, next, false)).toEqual([
    "registered",
    "registration-timeout",
  ]);
  const reduce = await f.submit("pool-a", "scale", { runners: 1 });
  expect(await run(f, reduce, false)).toEqual(["registration-timeout"]);
  expect(f.calls.remove).toEqual([]);

  f.observe
    .query(
      "UPDATE capacity_policy SET scaling_json = ? WHERE scope_id = 'pool-a'",
    )
    .run(
      JSON.stringify({
        mode: "fixed",
        fixedCount: 1,
        shutdownQuietMinutes: 10,
        runnerRefreshMinutes: null,
      }),
    );
  const loop = { ...f.deps, store: f.store };
  expect((await runPass(loop))[0]).toMatchObject({
    outcome: "registration-timeout",
    target: 1,
  });
  f.advanceTime(60_000);
  expect((await runPass(loop))[0]).toMatchObject({
    outcome: "registration-timeout",
    target: 1,
  });
  expect(f.calls.remove).toEqual([]);

  f.register("app-1");
  await runPass(loop);
  expect(f.runners().map(({ state }) => state)).toEqual(["ready", "ready"]);
  expect(
    (await readAlertFacts(f.store, ["pool-a"], f.now)).registration,
  ).toEqual([]);
});

test("a scale at the existing ceiling does not extend a previously timed-out verification", async () => {
  const f = await fixture({ fleetCeiling: 1 });
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  await advance(f.deps, id);
  f.advanceTime(15 * 60_000);
  expect((await advance(f.deps, id)).outcome).toBe("registration-timeout");
  const next = await f.submit("pool-a", "scale", { runners: 1 });
  expect(await run(f, next, false)).toEqual(["registration-timeout"]);
  expect(f.calls.create).toHaveLength(1);

  // An older manager may already have started a fresh window on the same runner.
  const active = await f.submit("pool-a", "scale", { runners: 1 });
  f.observe
    .query(
      "UPDATE operations SET phase = 'verify', progress_json = ? WHERE id = ?",
    )
    .run(
      JSON.stringify({ step: "verify", runnerId: "runner-1", since: f.now }),
      active,
    );
  expect(await run(f, active, false)).toEqual([
    "registration-already-timed-out",
    "registration-timeout",
  ]);

  f.observe
    .query(
      "UPDATE capacity_policy SET scaling_json = ? WHERE scope_id = 'pool-a'",
    )
    .run(
      JSON.stringify({
        mode: "fixed",
        fixedCount: 1,
        shutdownQuietMinutes: 10,
        runnerRefreshMinutes: null,
      }),
    );
  f.register("app-1", { runnerRelease: "0.1.0" });
  const deps = { ...f.deps, store: f.store };
  await runPass(deps);
  expect(f.runners()[0]!.state).toBe("starting");
  f.registrations.pop();
  f.register("app-1", { connectionState: "stopping" });
  f.register("app-1");
  deps.buildkite.listAgents = async () => f.registrations;
  expect((await runPass(deps))[0]).toMatchObject({
    outcome: "steady",
    target: 1,
  });
  expect(f.runners()[0]!.state).toBe("ready");
  expect(f.calls.create).toHaveLength(1);
});

test("an agent token that can't be decrypted needs attention before any intent is recorded", async () => {
  const f = await fixture();
  f.deps.openAgentToken = async () => {
    throw new Error("rotated key");
  };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect(await run(f, id)).toEqual(["agent-token-unreadable"]);
  expect(await f.view(id)).toMatchObject({
    phase: "needs_attention",
    uncertain: false,
  });
  expect(f.runners()).toEqual([]);
  expect(f.calls.create).toHaveLength(0);
});

test("Bunny's quota refusal stops admission until an Admin enters the quota again", async () => {
  const f = await fixture();
  const create = f.behaviour.create;
  f.behaviour.create = () =>
    Promise.reject(new ProviderWriteError("quota", 409, { uncertain: false }));
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  expect(await readFleetCapacity(f.store)).toMatchObject({
    revision: 2,
    applicationQuota: 0,
    fleetCeiling: 5,
    actorId: "bunny-quota-error",
  });
  f.behaviour.create = create;
  // Fewer apps in the account doesn't reopen admission; only an Admin does.
  f.apps.splice(0, f.apps.length);
  expect(
    await run(f, await f.submit("pool-a", "scale", { runners: 1 })),
  ).toEqual(["application-quota"]);
  expect(f.calls.create).toHaveLength(1);
  await setFleetCapacity(f.store, {
    applicationQuota: 10,
    fleetCeiling: 5,
    expectedRevision: 2,
    actorId: "1234",
    now: f.now,
  });
  expect(
    (await run(f, await f.submit("pool-a", "scale", { runners: 1 }))).at(-1),
  ).toBe("done");
});

test("a ceiling lowered while the step reads the account applies to the insert", async () => {
  const f = await fixture();
  const listApps = f.deps.bunny.listApps;
  f.deps.bunny.listApps = async () => {
    f.observe
      .run(`INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, operating_maximum,
      actor_type, actor_id, changed_at) VALUES ('pool', 'pool-a', 2, 0, 0, 'github', '1234', 1)`);
    return listApps();
  };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect(await run(f, id)).toEqual(["capacity-limit"]);
  expect(f.runners()).toEqual([]);
  expect(f.calls.create).toHaveLength(0);
});

test("admission counts other pools' pending creates against the account quota", async () => {
  const f = await fixture({ quota: 2 });
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, release_digest, state, create_request_key, created_at)
    VALUES ('pending', 'pool-b', 1, 'pool-b-01', 'd', 'creating', 'k', 1)`);
  expect(
    await run(f, await f.submit("pool-a", "scale", { runners: 1 })),
  ).toEqual(["application-quota"]);
  expect(f.calls.create).toHaveLength(0);
});

test("an orphaned runner keeps its slot", async () => {
  const f = await fixture();
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, release_digest, state, create_request_key, created_at)
    VALUES ('orphan', 'pool-a', 1, 'pool-a-01', 'd', 'orphaned', 'k', 1)`);
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  expect(f.calls.create.map(({ name }) => name)).toEqual(["pool-a-02"]);
});

test("writes off or a revoked grant stops new mutations before anything is sent", async () => {
  const f = await fixture();
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  f.deps.writesEnabled = false;
  expect(
    await run(
      f,
      await f.submit(
        "pool-a",
        "pause-agent",
        { runnerId: "runner-1" },
        "runner-1",
      ),
    ),
  ).toEqual(["writes-disabled"]);
  f.deps.writesEnabled = true;
  f.deps.authorized = () => false;
  expect(
    await run(
      f,
      await f.submit(
        "pool-a",
        "pause-agent",
        { runnerId: "runner-1" },
        "runner-1",
      ),
    ),
  ).toEqual(["authorization-revoked"]);
  expect(
    await run(f, await f.submit("pool-a", "scale", { runners: 2 })),
  ).toEqual(["authorization-revoked"]);
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.create).toHaveLength(1);
});

test("a readback never adopts an app another runner already holds", async () => {
  const f = await fixture();
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
    VALUES ('holder', 'pool-b', 1, 'pool-b-01', 'app-held', 'd', 'ready', 'k', 1)`);
  f.behaviour.create = (request) => {
    f.apps.push({ id: "app-held", name: request.name, status: "active" });
    return Promise.reject(
      new ProviderWriteError("unavailable", undefined, { uncertain: true }),
    );
  };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  await advance(f.deps, id);
  f.advanceTime(15_000);
  expect((await advance(f.deps, id)).outcome).toBe("app-claimed-elsewhere");
  expect(await f.view(id)).toMatchObject({
    phase: "needs_attention",
    uncertain: true,
  });
  expect(f.runners()).toEqual([
    {
      id: "runner-1",
      slot: 1,
      name: "pool-a-01",
      appId: null,
      state: "creating",
    },
  ]);
});

test("the commit guards reject a fleet overrun and a runner from another pool", async () => {
  const f = await fixture({ fleetCeiling: 1 });
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
    VALUES ('other', 'pool-b', 1, 'pool-b-01', 'app-b', 'd', 'ready', 'k', 1)`);
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  const lease = f.deps.lease()!;
  const base = {
    operationId: id,
    expectedGeneration: 0,
    fromPhase: "inspect" as const,
    phase: "apply" as const,
    nextAt: 1,
    progress: {},
    now: 1,
  };
  await expect(
    commitOperationStep(f.store, lease, {
      ...base,
      insertRunner: {
        runnerId: "r",
        poolId: "pool-a",
        slot: 1,
        plannedName: "pool-a-01",
        releaseDigest: "d",
        releaseVersion: "0.1.0",
        createRequestKey: "k2",
        createdAt: 1,
        target: 1,
        accountApps: 0,
      },
    }),
  ).rejects.toMatchObject({ guard: "capacity" });
  await expect(
    commitOperationStep(f.store, lease, {
      ...base,
      updateRunner: { runnerId: "other", state: "deleting" },
    }),
  ).rejects.toBeInstanceOf(GuardFailedError);
  expect(
    f.observe
      .query("SELECT state FROM runners WHERE runner_id = 'other'")
      .get(),
  ).toEqual({ state: "ready" });
});

test("an intent is never sent after the lease moved, its region changed or the dispatch window passed", async () => {
  // The manager stalls between committing the create intent and sending it.
  const stall = async (
    f: Awaited<ReturnType<typeof fixture>>,
    during: () => void,
  ) => {
    const runBatch = f.store.runBatch.bind(f.store);
    f.deps.store = {
      runBatch: async (statements) => {
        const result = await runBatch(statements);
        if (statements.some(({ sql }) => sql.includes("INSERT INTO runners")))
          during();
        return result;
      },
    };
  };

  const late = await fixture();
  await stall(late, () => late.advanceTime(10_000));
  const lateId = await late.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(late.deps, lateId)).outcome).toBe("dispatch-late");
  expect(late.calls.create).toHaveLength(0);
  expect(late.runners()).toEqual([
    {
      id: "runner-1",
      slot: 1,
      name: "pool-a-01",
      appId: null,
      state: "deleted",
    },
  ]);
  expect(await late.view(lateId)).toMatchObject({
    phase: "inspect",
    uncertain: false,
  });

  const edited = await fixture();
  // A placement edit lands during the last provider read, after the intent.
  edited.deps.readPodCeiling = async () => {
    if (edited.runners().length === 1)
      edited.observe.run(
        "UPDATE pools SET region = 'SG', config_revision = 1 WHERE pool_id = 'pool-a'",
      );
    return defaultPodResourceCeiling;
  };
  const editedId = await edited.submit("pool-a", "scale", { runners: 1 });
  expect(await run(edited, editedId)).toEqual([
    "runner-configuration-changed",
    "created",
    "registered",
    "done",
  ]);
  expect(edited.calls.create.map(({ region }) => region)).toEqual(["SG"]);

  const moved = await fixture();
  await stall(moved, () => moved.takeLease());
  const stale = moved.deps.lease()!;
  const currentLease = moved.deps.lease;
  moved.deps.lease = () => stale;
  const movedId = await moved.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(moved.deps, movedId)).outcome).toBe(
    "lease-lost-before-dispatch",
  );
  expect(moved.calls.create).toHaveLength(0);
  moved.deps.lease = currentLease;
  expect((await advance(moved.deps, movedId)).outcome).toBe("create-unsent");
  expect(moved.runners()[0]!.state).toBe("deleted");
  expect((await advance(moved.deps, movedId)).outcome).toBe("deadline");
  expect(moved.calls.create).toHaveLength(0);
});

test("an unsent pause past its deadline is deferred even while Buildkite is down", async () => {
  const f = await fixture();
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  const runner = f.runners()[0];
  const id = await f.submit(
    "pool-a",
    "pause-agent",
    { runnerId: runner!.id },
    runner!.id,
  );
  f.deps.buildkite.listAgents = async () => {
    throw new Error("unavailable");
  };
  expect((await advance(f.deps, id)).outcome).toBe("registration-unknown");
  f.advanceTime(3_600_000);
  expect(await run(f, id)).toEqual(["deadline"]);
  expect(f.calls.pause).toEqual([]);
});

test("slow provider reads before the intent don't use up its dispatch window", async () => {
  const f = await fixture();
  const listApps = f.deps.bunny.listApps;
  // A six-second inventory read.
  f.deps.bunny.listApps = async () => {
    f.advanceTime(6_000);
    return listApps();
  };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(f.deps, id)).outcome).toBe("created");
  expect(f.calls.create).toHaveLength(1);
});

test("a pause whose deadline passes during the registration lookup is never sent", async () => {
  const f = await fixture();
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  const runner = f.runners()[0]!;
  const id = await f.submit(
    "pool-a",
    "pause-agent",
    { runnerId: runner.id },
    runner.id,
  );
  const deadline = (
    f.observe.query("SELECT deadline FROM operations WHERE id = ?").get(id) as {
      deadline: number;
    }
  ).deadline;
  f.advanceTime(deadline - f.now - 1_000);
  const listAgents = f.deps.buildkite.listAgents;
  f.deps.buildkite.listAgents = async (queue) => {
    f.advanceTime(2_000);
    return listAgents(queue);
  };
  expect(await run(f, id)).toEqual(["deadline"]);
  expect(f.calls.pause).toEqual([]);
  expect(await f.view(id)).toMatchObject({
    phase: "deferred",
    uncertain: false,
  });
});

test("a scale whose deadline passes during its reads sends no create", async () => {
  const f = await fixture();
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  const deadline = (
    f.observe.query("SELECT deadline FROM operations WHERE id = ?").get(id) as {
      deadline: number;
    }
  ).deadline;
  f.advanceTime(deadline - f.now - 1_000);
  const listApps = f.deps.bunny.listApps;
  // A six-second inventory read crosses the deadline.
  f.deps.bunny.listApps = async () => {
    f.advanceTime(6_000);
    return listApps();
  };
  expect(await run(f, id)).toEqual(["deadline"]);
  expect(f.calls.create).toHaveLength(0);
  expect(f.runners()).toEqual([]);
});

async function poolOf(f: Awaited<ReturnType<typeof fixture>>, runners: number) {
  await run(f, await f.submit("pool-a", "scale", { runners }));
  return f.runners().filter(({ state }) => state === "ready");
}

test("scaling down drains an idle runner, collects final usage and deletes only its app", async () => {
  const f = await fixture();
  const ready = await poolOf(f, 2);
  const agentOf = (appId: string) =>
    f.registrations.find(({ bunnyAppId }) => bunnyAppId === appId)!.id;
  // The second runner is busy, so only the first may be chosen.
  f.agentState(agentOf(ready[1]!.appId!)).busy = true;
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  const outcomes = await run(f, id, false, 60);
  expect(outcomes.at(-1)).toBe("done");
  expect(outcomes).toEqual(
    expect.arrayContaining([
      "retirement-started",
      "pause-agent-sent",
      "drain-drain",
      "final-usage-collected",
      "delete-app-sent",
      "drain-done",
      "retired",
    ]),
  );
  expect(f.calls.pause).toEqual([
    {
      id: agentOf(ready[0]!.appId!),
      note: `buildkite-magic-containers/drain/${id}`,
      timeoutInMinutes: expect.any(Number),
    },
  ]);
  expect(f.calls.remove).toEqual([ready[0]!.appId!]);
  expect(f.apps.map(({ id: appId }) => appId)).toEqual([
    "unmanaged",
    ready[1]!.appId!,
  ]);
  expect(
    f.runners().map(({ id: runnerId, state }) => [runnerId, state]),
  ).toEqual([
    [ready[0]!.id, "deleted"],
    [ready[1]!.id, "ready"],
  ]);
  expect(await f.view(id)).toMatchObject({ phase: "done", uncertain: false });
});

test("a busy pool waits for an idle runner and defers at its deadline", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  f.agentState(
    f.registrations.find(({ bunnyAppId }) => bunnyAppId === runner!.appId)!.id,
  ).busy = true;
  const id = await f.submit("pool-a", "scale", { runners: 0 });
  const outcomes: string[] = [];
  for (let step = 0; step < 10; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    if (result.nextAt === null) break;
    f.advanceTime(20 * 60_000);
  }
  expect(outcomes.slice(0, 3)).toEqual([
    "no-idle-runner",
    "no-idle-runner",
    "no-idle-runner",
  ]);
  expect(outcomes.at(-1)).toBe("deadline");
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.remove).toEqual([]);
});

test("retirement waits for every pilot check the operator records", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  f.deps.verified = new Set(
    pilotGates.filter((gate) => gate !== "scoped-delete"),
  );
  expect(
    await run(f, await f.submit("pool-a", "scale", { runners: 0 })),
  ).toEqual(["retirement-not-verified"]);
  expect(f.calls.pause).toEqual([]);
  expect(f.runners()[0]!.state).toBe("ready");
});

test("a job arriving during the drain releases the drain's pause and keeps the runner", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const agentId = f.registrations.find(
    ({ bunnyAppId }) => bunnyAppId === runner!.appId,
  )!.id;
  const id = await f.submit("pool-a", "scale", { runners: 0 });
  const outcomes: string[] = [];
  for (let step = 0; step < 40; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    if (result.outcome === "drain-drain") f.agentState(agentId).busy = true;
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(outcomes.at(-1)).toBe("retirement-activity-changed");
  expect(f.calls.resume).toEqual([agentId]);
  expect(f.calls.remove).toEqual([]);
  expect(f.agentState(agentId).paused).toBe(false);
  expect(f.runners()[0]!.state).toBe("ready");
  expect(await f.view(id)).toMatchObject({
    phase: "deferred",
    uncertain: false,
  });
});

test("an operator's pause stops a retirement and stays in place", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const agentId = f.registrations.find(
    ({ bunnyAppId }) => bunnyAppId === runner!.appId,
  )!.id;
  await run(
    f,
    await f.submit(
      "pool-a",
      "pause-agent",
      { runnerId: runner!.id },
      runner!.id,
    ),
  );
  // The scale-down sees only paused runners, so it waits rather than choose one.
  const scaleDown = await f.submit("pool-a", "scale", { runners: 0 });
  expect((await advance(f.deps, scaleDown)).outcome).toBe("no-idle-runner");
  // Retiring that runner directly finds the operator's pause and leaves it.
  f.observe.run(
    "UPDATE operations SET finished_at = 1, phase = 'deferred' WHERE id = ?",
    [scaleDown],
  );
  const retire = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  const outcomes = await run(f, retire, false, 20);
  expect(outcomes.at(-1)).toBe("retirement-pre-existing-pause");
  expect(f.agentState(agentId).paused).toBe(true);
  expect(f.calls.resume).toEqual([]);
  expect(f.calls.remove).toEqual([]);
});

test("retire-runner deletes the named runner and replace-runner restores the pool size", async () => {
  const f = await fixture();
  const ready = await poolOf(f, 2);
  const retire = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: ready[1]!.id },
    ready[1]!.id,
  );
  expect((await run(f, retire, false, 60)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([ready[1]!.appId!]);

  const replace = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: ready[0]!.id },
    ready[0]!.id,
  );
  const outcomes = await run(f, replace, true, 80);
  expect(outcomes.at(-1)).toBe("done");
  // With headroom the successor comes first, so capacity never dips.
  expect(outcomes.slice(0, 4)).toEqual([
    "replacement-first",
    "created",
    "registered",
    "retirement-started",
  ]);
  const live = f.runners().filter(({ state }) => state === "ready");
  expect(live).toHaveLength(1);
  expect(live[0]!.id).not.toBe(ready[0]!.id);
  expect(f.calls.remove).toEqual([ready[1]!.appId!, ready[0]!.appId!]);
});

function poolRevision(f: Awaited<ReturnType<typeof fixture>>) {
  return (
    f.observe
      .query("SELECT revision FROM pools WHERE pool_id = 'pool-a'")
      .get() as { revision: number }
  ).revision;
}

test("replacement balances occupied runner capacity after the original leaves and retains its placement across edits", async () => {
  const f = await fixture({ poolCeiling: 5 });
  const save = (region: string) =>
    setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision: poolRevision(f),
      actor: "fixture-actor",
      now: f.now,
      region,
      additionalRegions: ["UK"],
    });
  expect(await save("DE")).toBe("saved");
  const [first] = await poolOf(f, 3);
  if (!first) throw new Error("missing original");
  expect(f.calls.create.map(({ region }) => region)).toEqual([
    "DE",
    "UK",
    "DE",
  ]);
  const replace = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: first.id, steady: 3 },
    first.id,
  );
  expect((await run(f, replace, true, 80)).at(-1)).toBe("done");
  expect(f.calls.create.at(-1)?.region).toBe("DE");
  expect(await save("SG")).toBe("saved");
  expect(
    f.store.listPools(["pool-a"])[0]?.runners.map((r) => r.plannedRegion),
  ).toEqual(["UK", "DE", "DE"]);
  await poolOf(f, 4);
  expect(f.calls.create.at(-1)?.region).toBe("SG");
});

test("a replacement after a live runner setup save launches the saved setup and retires the original by its old name", async () => {
  const f = await fixture();
  const [original] = await poolOf(f, 1);
  if (!original?.appId) throw new Error("The pool has no runner app");
  const configRevisions = () =>
    f.observe
      .query(
        "SELECT runner_id AS id, state, config_revision AS revision FROM runners ORDER BY created_at, slot",
      )
      .all();
  expect(configRevisions()).toEqual([
    { id: original.id, state: "ready", revision: 0 },
  ]);
  const volumes = [{ name: "cache", sizeGb: 5, runnerMountPath: "/cache" }];
  const sidecar = {
    name: "cache-proxy",
    registryId: "4821",
    image: {
      namespace: "library",
      name: "redis",
      tag: "7",
      digest: `sha256:${"d".repeat(64)}`,
    },
    cpuMillis: 250,
    memoryMiB: 256,
  };
  // Bunny reports the saved sidecar as deployed and ready on the successor's app.
  const { getApp, getOverview } = f.deps.bunny;
  f.deps.bunny.getApp = async (appId) => {
    const app = await getApp(appId);
    if (appId === original.appId) return app;
    return {
      ...app,
      containers: [
        ...app.containers,
        {
          id: "sidecar",
          name: sidecar.name,
          image: "library/redis:7",
          imageDigest: sidecar.image.digest,
        },
      ],
    };
  };
  f.deps.bunny.getOverview = async (appId) => {
    const overview = await getOverview(appId);
    if (appId === original.appId) return overview;
    for (const pod of overview.regions.flatMap(({ pods }) => pods))
      pod.containers = ["runner", sidecar.name].map((name) => ({
        id: name,
        name,
        status: "Running",
        ready: true,
        restarts: 0,
        exitCode: null,
      }));
    return overview;
  };
  expect(
    await setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision: poolRevision(f),
      actor: "fixture-actor",
      now: f.now,
      name: { pattern: "pool-a-live-%02d", prefix: "pool-a-live-" },
      region: "UK",
      runnerResources: {
        limits: { cpuMillis: 2_000, memoryMiB: 4_096 },
        overrides: [],
      },
      extraContainers: [sidecar],
      volumes,
      remoteBuilder: { dockerHost: "tcp://builder.example.org:2376" },
    }),
  ).toBe("saved");
  const replace = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: original.id, steady: 1, configRevision: 1, retireFirst: true },
    original.id,
  );
  const outcomes = await run(f, replace, true, 80);
  expect(outcomes.slice(0, 2)).toEqual(["replacement-first", "created"]);
  expect(outcomes.at(-1)).toBe("done");
  expect(f.calls.create).toHaveLength(2);
  expect(f.calls.create[1]).toMatchObject({
    name: "pool-a-live-02",
    region: "UK",
    extraContainers: [expect.objectContaining({ name: sidecar.name })],
    volumes: [expect.objectContaining({ name: "cache" })],
    environment: expect.objectContaining({
      BK_BUNNY_JOB_CPU_MILLIS: "2000",
      BK_BUNNY_JOB_MEMORY_MIB: "4096",
      DOCKER_HOST: "tcp://builder.example.org:2376",
    }),
  });
  // The original kept the name it was created with and is still retired by it.
  expect(f.calls.remove).toEqual([original.appId]);
  expect(configRevisions()).toEqual([
    { id: original.id, state: "deleted", revision: 0 },
    { id: expect.any(String), state: "ready", revision: 1 },
  ]);
});

test("a lost delete response is read back from Bunny and Buildkite instead of resent", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const remove = f.behaviour.remove;
  f.behaviour.remove = (appId) =>
    remove(appId).then(() =>
      Promise.reject(
        new ProviderWriteError("unavailable", undefined, { uncertain: true }),
      ),
    );
  const id = await f.submit("pool-a", "scale", { runners: 0 });
  expect((await run(f, id, false, 60)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([runner!.appId!]);
  expect(f.runners()[0]!.state).toBe("deleted");
});

/** A clock that moves forward on every read, as Date.now does in production. */
function ticking(f: Awaited<ReturnType<typeof fixture>>) {
  f.deps.now = () => {
    f.advanceTime(1);
    return f.now;
  };
}

test("retirement completes on a clock that moves between reads", async () => {
  const f = await fixture();
  const ready = await poolOf(f, 2);
  ticking(f);
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect((await run(f, id, false, 60)).at(-1)).toBe("done");
  expect(f.calls.remove).toHaveLength(1);
  expect(f.runners().filter(({ state }) => state === "ready")).toHaveLength(1);
  void ready;
});

test("a pause Buildkite refuses outright ends the retirement without fencing the pool", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  f.behaviour.pause = () =>
    Promise.reject(
      new ProviderWriteError("conflict", 422, { uncertain: false }),
    );
  const id = await f.submit("pool-a", "scale", { runners: 0 });
  const outcomes = await run(f, id, false, 30);
  expect(outcomes).toContain("pause-agent-refused");
  expect(outcomes.at(-1)).toBe("retirement-dispatch-skipped");
  expect(await f.view(id)).toMatchObject({
    phase: "deferred",
    uncertain: false,
  });
  expect(f.runners()[0]!.state).toBe("ready");
  await f.submit("pool-a", "scale", { runners: 0 });
});

test("a retirement that can never be confirmed lifts its fence once its pause has expired", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const id = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  const outcomes: string[] = [];
  for (let step = 0; step < 400; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    // The agent restarts under a new registration once the drain's pause lands.
    if (result.outcome === "drain-drain") {
      const old = f.registrations.find(
        ({ bunnyAppId }) => bunnyAppId === runner!.appId,
      )!;
      old.connectionState = "disconnected";
      f.register(runner!.appId!);
    }
    if (result.nextAt === null) break;
    f.advanceTime(Math.max(result.nextAt - f.now, 60_000));
  }
  expect(outcomes).toContain("retirement-needs-attention");
  expect(outcomes.at(-1)).toBe("retirement-expired");
  expect(await f.view(id)).toMatchObject({
    phase: "needs_attention",
    uncertain: false,
  });
  expect(f.runners()[0]!.state).toBe("ready");
  expect(f.calls.remove).toEqual([]);
});

test("a fresh read just before sending stops a delete when work has arrived", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const agentId = f.registrations.find(
    ({ bunnyAppId }) => bunnyAppId === runner!.appId,
  )!.id;
  const runBatch = f.store.runBatch.bind(f.store);
  let proposed = false;
  f.deps.store = {
    runBatch: async (statements) => {
      const result = await runBatch(statements);
      // A job starts right after the delete proposal is committed.
      if (
        !proposed &&
        statements.some(
          ({ args }) =>
            typeof args?.$progress === "string" &&
            args.$progress.includes("delete-readback"),
        )
      ) {
        proposed = true;
        f.agentState(agentId).busy = true;
      }
      return result;
    },
  };
  const id = await f.submit("pool-a", "scale", { runners: 0 });
  const outcomes = await run(f, id, false, 40);
  expect(outcomes).toContain("dispatch-rechecked");
  expect(f.calls.remove).toEqual([]);
  expect(f.apps.some(({ id: appId }) => appId === runner!.appId)).toBe(true);
});

test("the drain's proposal is committed before its command is sent", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  const pause = f.behaviour.pause;
  let committed = "";
  f.behaviour.pause = (agent, request) => {
    committed = (
      f.observe
        .query(
          "SELECT progress_json AS p FROM operations ORDER BY rowid DESC LIMIT 1",
        )
        .get() as { p: string }
    ).p;
    return pause(agent, request);
  };
  await run(f, await f.submit("pool-a", "scale", { runners: 0 }), false, 40);
  expect(JSON.parse(committed).retirement.phase.kind).toBe("pause-readback");
});

test("Bunny errors other than 404 never read as an app being gone", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const id = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  // Let the drain reach its delete readback, then make the app unreadable and its agent vanish.
  for (let step = 0; step < 30; step++) {
    const result = await advance(f.deps, id);
    if (
      result.outcome === "delete-app-proposed" ||
      result.outcome === "delete-app-sent"
    )
      break;
    if (result.nextAt && result.nextAt > f.now)
      f.advanceTime(result.nextAt - f.now);
  }
  f.deps.bunny.getApp = async () => {
    throw new ProviderError("unavailable", 503);
  };
  f.advanceTime(20_000);
  const outcome = (await advance(f.deps, id)).outcome;
  expect(outcome).not.toBe("drain-done");
  expect(f.runners()[0]!.state).not.toBe("deleted");
});

test("an operator can't pause a runner the drain is retiring, and a job between polls stops the drain", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const id = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  await advance(f.deps, id);
  expect(f.runners()[0]!.state).toBe("draining");
  f.observe.run("UPDATE operations SET runner_id = NULL WHERE id = ?", [id]);
  const pause = await f.submit(
    "pool-a",
    "pause-agent",
    { runnerId: runner!.id },
    runner!.id,
  );
  expect(await run(f, pause)).toEqual(["runner-retiring"]);
  // The control loop records a job that started and finished between the drain's reads.
  f.observe.run(
    `INSERT INTO runner_activity (runner_id, generation, observed_at) VALUES (?, 1, 1)
    ON CONFLICT (runner_id) DO UPDATE SET generation = 1`,
    [runner!.id],
  );
  expect((await run(f, id, false, 30)).at(-1)).toBe(
    "retirement-activity-changed",
  );
  expect(f.runners()[0]!.state).toBe("ready");
});

test("a retirement with a confirmed missing app records deletion without sending a write", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  f.deps.bunny.getApp = async () => {
    throw new ProviderError("not-found", 404);
  };
  const id = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  const result = await advance(f.deps, id);
  expect(result).toEqual({ nextAt: null, outcome: "done" });
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.remove).toEqual([]);
  expect(f.runners()[0]!.state).toBe("deleted");
  expect(await f.view(id)).toMatchObject({ phase: "done", uncertain: false });
});

test("a retirement succeeds when a collector records the same missing app first", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const id = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  const removedAt = f.now;
  f.deps.bunny.getApp = async (appId) => {
    await markRunnerAppMissing(
      f.store,
      f.deps.lease()!,
      runner!.id,
      appId,
      removedAt,
    );
    throw new ProviderError("not-found", 404);
  };

  expect((await advance(f.deps, id)).outcome).toBe("guard-runner");
  f.advanceTime(1000);
  expect(await advance(f.deps, id)).toEqual({ nextAt: null, outcome: "done" });
  expect(f.calls.remove).toEqual([]);
  expect(
    (await readActivity(f.store, ["pool-a"])).filter(
      ({ action }) => action === "runner-app-missing",
    ),
  ).toEqual([expect.objectContaining({ at: removedAt })]);
});

test("retire-runner gives up at its deadline when the runner can't be read", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  f.deps.bunny.getApp = async () => {
    throw new ProviderError("unavailable", 503);
  };
  const id = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  const outcomes: string[] = [];
  for (let step = 0; step < 10; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    if (result.nextAt === null) break;
    f.advanceTime(20 * 60_000);
  }
  expect(outcomes[0]).toBe("retirement-identity-unknown");
  expect(outcomes.at(-1)).toBe("deadline");
  expect(await f.view(id)).toMatchObject({
    phase: "deferred",
    uncertain: false,
  });
});

test("a runner whose registration has no release tag is never chosen", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  f.registrations[0]!.runnerRelease = null;
  const id = await f.submit("pool-a", "scale", { runners: 0 });
  expect((await advance(f.deps, id)).outcome).toBe("no-idle-runner");
});

test("a finished retirement stays fenced while it still holds the drain's pause", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const id = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  const listAgents = f.deps.buildkite.listAgents;
  for (let step = 0; step < 20; step++) {
    const result = await advance(f.deps, id);
    // Buildkite becomes unreadable right after the pause goes out.
    if (result.outcome === "pause-agent-sent")
      f.deps.buildkite.listAgents = async () => {
        throw new Error("unavailable");
      };
    if (result.outcome === "retirement-needs-attention") break;
    if (result.nextAt && result.nextAt > f.now)
      f.advanceTime(result.nextAt - f.now);
  }
  expect(await f.view(id)).toMatchObject({
    phase: "needs_attention",
    uncertain: true,
  });
  // Buildkite recovers and the readback confirms the pause: the drain resumes, still fenced.
  f.deps.buildkite.listAgents = listAgents;
  f.advanceTime(60_000);
  expect((await advance(f.deps, id)).outcome).toBe("drain-drain");
  expect(await f.view(id)).toMatchObject({
    phase: "needs_attention",
    uncertain: true,
  });
  expect(f.runners()[0]!.state).toBe("draining");
  await expect(f.submit("pool-a", "scale", { runners: 0 })).rejects.toThrow(
    "submission conflict",
  );
});

test("without headroom a replacement retires first and then restores the pool", async () => {
  const f = await fixture({ poolCeiling: 1 });
  const [runner] = await poolOf(f, 1);
  const replace = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  const outcomes = await run(f, replace, true, 80);
  expect(outcomes[0]).toBe("retirement-started");
  expect(outcomes).toEqual(
    expect.arrayContaining(["retired", "created", "registered"]),
  );
  expect(outcomes.at(-1)).toBe("done");
  const live = f.runners().filter(({ state }) => state === "ready");
  expect(live).toHaveLength(1);
  expect(live[0]!.id).not.toBe(runner!.id);
});

test("a runner whose Bunny image changed outside MagicKites reports the drift, or retires and keeps analytics when it runs the pool's release", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  if (!runner?.appId) throw new Error("no runner");
  const live = `sha256:${"c".repeat(64)}`;
  const getApp = f.deps.bunny.getApp;
  f.deps.bunny.getApp = async (appId) => {
    const app = await getApp(appId);
    for (const container of app.containers) container.imageDigest = live;
    return app;
  };
  const drift = async (id: string) => {
    expect((await advance(f.deps, id)).outcome).toBe("retirement-image-drift");
    expect(
      (await readActivity(f.store, ["pool-a"])).find(
        (entry) => entry.operation?.id === id,
      )?.operation,
    ).toMatchObject({ imageDrift: { recorded: digest, live } });
  };
  // A create-first replacement stops before creating a successor.
  const replace = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner.id },
    runner.id,
  );
  await drift(replace);
  expect(await f.view(replace)).toMatchObject({ phase: "deferred" });
  expect(f.calls.create).toHaveLength(1);
  const scale = await f.submit("pool-a", "scale", { runners: 0 });
  await drift(scale);
  // Unchanged drift adds no event, and the deadline keeps the digests.
  const events = () =>
    f.observe
      .query("SELECT count(*) FROM operation_events WHERE operation_id = ?")
      .values(scale);
  const seen = events();
  f.advanceTime(10_000);
  await drift(scale);
  expect(events()).toEqual(seen);
  const toDeadline = (id: string) => {
    const { deadline } = f.observe
      .query("SELECT deadline FROM operations WHERE id = ?")
      .get(id) as { deadline: number };
    f.advanceTime(deadline - f.now);
  };
  toDeadline(scale);
  await drift(scale);
  expect(await f.view(scale)).toMatchObject({ phase: "deferred" });
  // A later blocker replaces the drift, so the deadline doesn't report it.
  const busy = await f.submit("pool-a", "scale", { runners: 0 });
  await drift(busy);
  for (const { id } of f.registrations) f.agentState(id).busy = true;
  expect((await advance(f.deps, busy)).outcome).toBe("no-idle-runner");
  toDeadline(busy);
  expect((await advance(f.deps, busy)).outcome).toBe("deadline");
  for (const { id } of f.registrations) f.agentState(id).busy = false;

  // The row is stale, but the app and its agent both run the pool's release.
  f.deps.bunny.getApp = getApp;
  f.observe.run(
    "UPDATE runners SET release_digest = ?, release_version = '0.1.0'",
    [live],
  );
  const [upgrade] = await runPass({ ...f.deps, store: f.store });
  expect(
    f.observe
      .query(
        "SELECT value ->> '$.agentId' FROM analytics_samples, json_each(runners_json) WHERE pool_id = 'pool-a'",
      )
      .values(),
  ).toEqual(f.registrations.map(({ id }) => [id]));
  // The pass's own upgrade stops at once: the fixture has no smoke test.
  if (!upgrade?.operationId) throw new Error("no upgrade");
  await run(f, upgrade.operationId);
  const outcomes = await run(
    f,
    await f.submit(
      "pool-a",
      "replace-runner",
      { runnerId: runner.id },
      runner.id,
    ),
    true,
    80,
  );
  expect(outcomes).toContain("retirement-started");
  expect(outcomes.at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([runner.appId]);
});

test.each([0, 6])(
  "a late delete confirmation preserves retire-first rollout progress after %i extra hours",
  async (hours) => {
    const f = await fixture({ poolCeiling: 1 });
    const [runner] = await poolOf(f, 1);
    if (!runner) throw new Error("no original");
    const id = await f.submit(
      "pool-a",
      "replace-runner",
      { runnerId: runner.id },
      runner.id,
    );
    f.observe.run(
      "UPDATE pools SET config_revision = config_revision + 1 WHERE pool_id = 'pool-a'",
    );
    f.observe.run("UPDATE operations SET reason = 'api' WHERE id = ?", [id]);
    const getApp = f.deps.bunny.getApp;
    await run(f, id, false, 40, "delete-app-sent");
    f.deps.bunny.getApp = async () => {
      throw new ProviderError("unavailable");
    };
    await run(f, id, false, 100, "retirement-needs-attention");
    expect(await f.view(id)).toMatchObject({
      phase: "needs_attention",
      uncertain: true,
    });
    f.advanceTime(hours * 3_600_000);
    f.deps.bunny.getApp = getApp;
    expect((await run(f, id, false)).at(-1)).toBe("retired");
    expect(await readConfigurationRollout(f.store, "pool-a")).toEqual({
      runners: 1,
      outdated: 1,
    });
  },
);

test("a replacement keeps its operator's pause and creates nothing for a paused original", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  f.agentState(f.registrations[0]!.id).paused = true;
  const id = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  expect(await run(f, id)).toEqual(["retirement-pre-existing-pause"]);
  expect(f.calls.create).toHaveLength(1);
});

const runningJob = {
  pipelineSlug: "example-pipeline",
  buildNumber: 42,
  jobId: "00000000-0000-4000-8000-0000000000aa",
};

/** One ready runner whose only registration runs a Buildkite job, or is paused by someone else. */
async function blockingRunner(
  options: { poolCeiling?: number; quota?: number; paused?: boolean } = {},
) {
  const f = await fixture(options);
  const [runner] = await poolOf(f, 1);
  const [registration] = f.registrations;
  if (!runner?.appId || !registration) throw new Error("no ready runner");
  if (options.paused)
    Object.assign(f.agentState(registration.id), {
      paused: true,
      note: "operator pause",
    });
  else {
    registration.job = runningJob;
    f.agentState(registration.id).busy = true;
  }
  const replace = (force?: boolean) =>
    f.submit(
      "pool-a",
      "replace-runner",
      { runnerId: runner.id, ...(force === undefined ? {} : { force }) },
      runner.id,
    );
  const successor = () =>
    f.runners().find(({ state, id }) => state === "ready" && id !== runner.id);
  return { f, runner, appId: runner.appId, registration, replace, successor };
}

test("a forced replacement cancels a busy runner's Buildkite job and replaces the runner at once", async () => {
  const { f, appId, replace, successor } = await blockingRunner();
  f.observe.run("UPDATE runners SET volume_gb = 10");
  // Bunny accepts the request while the app is still present.
  f.behaviour.remove = async () => {};
  const from = f.now;
  f.advanceTime(3_600_000);
  const outcomes = await run(f, await replace(true), true, 80);
  expect(outcomes.slice(0, 3)).toEqual([
    "replacement-first",
    "created",
    "registered",
  ]);
  expect(outcomes.at(-1)).toBe("done");
  // The job is canceled through Buildkite before the runner's app goes, with no drain.
  expect(f.calls.cancel).toEqual([runningJob]);
  expect(f.calls.remove).toEqual([appId]);
  expect(outcomes).not.toContain("retirement-started");
  expect(f.runners().filter(({ state }) => state === "ready")).toHaveLength(1);
  const volumes = (to: number) =>
    readVolumeEstimate(f.store, {
      poolIds: ["pool-a"],
      from,
      to,
      monthMs: 30 * 86_400_000,
    });
  expect(await volumes(from + 3_600_000)).toMatchObject({
    gbHours: 10,
    unknownApps: 0,
  });
  expect(await volumes(f.now + 1)).toMatchObject({ unknownApps: 1 });
  expect(successor()).toBeDefined();
});

test("a forced replacement without headroom removes the busy runner first and then restores the pool", async () => {
  const { f, replace, successor } = await blockingRunner({ poolCeiling: 1 });
  // No saved packing requires verification. Normal create can still
  // validate a singleton using the minimum account limits.
  f.deps.readPodCeiling = async (mode) => {
    if (mode) throw new Error("limits unavailable");
    return { cpuMillis: 1_000, memoryBytes: 4 * 1024 ** 3 };
  };
  const outcomes = await run(f, await replace(true), true, 80);
  expect(outcomes[0]).toBe("forced-retirement");
  expect(outcomes).toEqual(expect.arrayContaining(["created", "registered"]));
  expect(outcomes.at(-1)).toBe("done");
  expect(f.calls.cancel).toEqual([runningJob]);
  expect(f.runners().filter(({ state }) => state === "ready")).toHaveLength(1);
  expect(successor()).toBeDefined();
});

test("a forced replacement takes a paused runner, while an unforced one still keeps the pause", async () => {
  const { f, appId, replace, successor } = await blockingRunner({
    paused: true,
  });
  expect(await run(f, await replace())).toEqual([
    "retirement-pre-existing-pause",
  ]);
  expect((await run(f, await replace(true), true, 80)).at(-1)).toBe("done");
  // Nothing ran, so nothing was canceled, and the operator's pause was left as it was.
  expect(f.calls.cancel).toEqual([]);
  expect(f.calls.resume).toEqual([]);
  expect(f.calls.remove).toEqual([appId]);
  expect(successor()).toBeDefined();
});

test("an unforced replacement never cancels a busy runner's job or removes it while the job runs", async () => {
  const { f, runner, replace } = await blockingRunner({ poolCeiling: 1 });
  const outcomes = await run(f, await replace(false), true, 80);
  // The drain gives up when it finds the job, as before.
  expect(outcomes.at(-1)).toBe("retirement-activity-changed");
  expect(f.calls.cancel).toEqual([]);
  expect(f.calls.remove).toEqual([]);
  expect(f.runners().find(({ id }) => id === runner.id)?.state).toBe("ready");
});

test("a forced replacement rechecks its initiator's grant before removing anything", async () => {
  const { f, replace } = await blockingRunner({ poolCeiling: 1 });
  f.deps.authorized = () => false;
  expect((await run(f, await replace(true))).at(-1)).toBe(
    "authorization-revoked",
  );
  expect(f.calls.remove).toEqual([]);
  expect(f.calls.cancel).toEqual([]);
});

/** Three ready runners: one runs a Buildkite job, one has an operator's pause and one is idle. */
async function mixedPool() {
  const f = await fixture();
  const ready = await poolOf(f, 3);
  const [busy, paused] = f.registrations;
  if (!busy || !paused) throw new Error("no registrations");
  busy.job = runningJob;
  f.agentState(busy.id).busy = true;
  Object.assign(f.agentState(paused.id), {
    paused: true,
    note: "operator pause",
  });
  // Step an operation until it finishes or for the steps left.
  const step = async (id: string, left: number): Promise<string[]> => {
    const result = await advance(f.deps, id);
    if (result.nextAt === null || left <= 1) return [result.outcome];
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
    return [result.outcome, ...(await step(id, left - 1))];
  };
  // The control loop's drain for the stop.
  const drain = async () => {
    const pass = await runPass({ ...f.deps, store: f.store });
    const stop = pass.find(({ poolId }) => poolId === "pool-a");
    expect(stop?.outcome).toBe("submitted");
    return step(stop?.operationId ?? "", 20);
  };
  return {
    f,
    appIds: ready.flatMap(({ appId }) => (appId ? [appId] : [])),
    drain,
  };
}

test("Force stop all runners removes busy, paused and idle runners at once and keeps the pool stopped", async () => {
  const { f, appIds, drain } = await mixedPool();
  expect(
    await applyFleetMaintenance(
      f.store,
      "force-stop",
      f.store.listPools("*"),
      "1234",
      f.now,
    ),
  ).toBe("saved");
  const outcomes = await drain();
  expect(outcomes.filter((outcome) => outcome === "forced-retirement")).toEqual(
    ["forced-retirement", "forced-retirement", "forced-retirement"],
  );
  expect(outcomes.at(-1)).toBe("done");
  expect(outcomes).not.toContain("retirement-started");
  // The running job is canceled through Buildkite and every app is deleted without a drain.
  expect(f.calls.cancel).toEqual([runningJob]);
  expect(f.calls.remove.toSorted()).toEqual(appIds.toSorted());
  expect(f.runners().map(({ state }) => state)).toEqual([
    "deleted",
    "deleted",
    "deleted",
  ]);

  // The stop stays, with no expiry, so nothing starts again until an Admin clears it.
  expect(
    f.observe
      .query(
        "SELECT override_kind, override_until, stop_reason FROM pools ORDER BY pool_id",
      )
      .all(),
  ).toEqual([
    {
      override_kind: "stop",
      override_until: null,
      stop_reason: "fleet-force-stop",
    },
    {
      override_kind: "stop",
      override_until: null,
      stop_reason: "fleet-force-stop",
    },
  ]);
  // Past the one hour a Pause all runners lasts.
  f.advanceTime(2 * 3_600_000);
  const growth = await f.submit("pool-a", "scale", { runners: 2 });
  expect((await advance(f.deps, growth)).outcome).toBe("fleet-stopped");
  expect(f.calls.create).toHaveLength(3);
});

function sourceRegistrations(
  f: Awaited<ReturnType<typeof fixture>>,
  count: number,
) {
  for (const registration of f.registrations.slice(0, count))
    registration.queue = "old";
  const list = f.deps.buildkite.listAgents;
  f.deps.buildkite.listAgents = async (id) =>
    (await list(id)).filter(
      ({ queue }) => queue === (id === "source" ? "old" : "queue-pool-a"),
    );
}

async function forceStopDuringMove() {
  const f = await fixture();
  const [first, second, destination] = await poolOf(f, 3);
  const busy = f.registrations[2];
  if (!first?.appId || !second?.appId || !destination?.appId || !busy)
    throw new Error("missing queue move fixture");
  f.observe.run(
    "UPDATE runners SET previous_queue_json=json_object('clusterId','cluster','queueId','source','queueKey','old') WHERE slot < ?",
    [destination.slot],
  );
  sourceRegistrations(f, 2);
  busy.job = runningJob;
  f.agentState(busy.id).busy = true;
  const remove = f.behaviour.remove;
  f.behaviour.remove = async (id) => {
    if (id === destination.appId) await remove(id);
  };
  await applyFleetMaintenance(
    f.store,
    "force-stop",
    f.store.listPools("*"),
    "1234",
    f.now,
  );
  const pass = await runPass({ ...f.deps, store: f.store });
  const operation = pass.find(({ poolId }) => poolId === "pool-a")?.operationId;
  if (!operation) throw new Error("missing force stop");
  const poll = async () => {
    const result = await advance(f.deps, operation);
    if (result.nextAt !== null) f.advanceTime(result.nextAt - f.now);
    return result.outcome;
  };
  expect(await poll()).toBe("forced-delete-accepted");
  f.restart();
  expect(await poll()).toBe("forced-delete-accepted");
  return {
    f,
    operation,
    poll,
    remove,
    first: first.appId,
    second: second.appId,
    destination: destination.appId,
  };
}

test("Force stop continues past pending queue sources and confirms them independently after restart", async () => {
  const { f, operation, poll, remove, first, second, destination } =
    await forceStopDuringMove();
  f.restart();
  expect(await poll()).toBe("forced-retirement");
  expect(f.calls.cancel).toEqual([runningJob]);
  const live = () =>
    f
      .runners()
      .filter((r) => r.state === "ready")
      .map((r) => r.appId);
  expect(live()).toEqual([first, second]);
  f.restart();
  expect(await poll()).toBe("forced-delete-unconfirmed");
  await remove(second);
  await run(f, operation, false, 2, "forced-retirement");
  expect(live()).toEqual([first]);
  f.restart();
  expect(await poll()).toBe("forced-delete-unconfirmed");
  await remove(first);
  expect((await run(f, operation, false)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([first, second, destination]);
  expect(live()).toEqual([]);
});

test("Force stop releases queue sources while the destination read keeps failing", async () => {
  const { f, operation, poll, remove, first, second, destination } =
    await forceStopDuringMove();
  const getApp = f.deps.bunny.getApp;
  f.deps.bunny.getApp = async (id) => {
    if (id === destination) throw new ProviderError("unavailable", 503);
    return getApp(id);
  };
  const retry = async (readback: string) => {
    expect(await poll()).toBe("retirement-identity-unknown");
    f.restart();
    expect(await poll()).toBe(readback);
  };
  await retry("forced-delete-unconfirmed");
  await remove(first);
  await remove(second);
  await retry("forced-retirement");
  await retry("forced-retirement");
  expect(f.runners().map(({ state }) => state)).toEqual([
    "deleted",
    "deleted",
    "ready",
  ]);
  expect((await f.view(operation))?.uncertain).toBe(false);
  expect(f.calls.cancel).toEqual([]);
  f.deps.bunny.getApp = getApp;
  expect((await run(f, operation, false)).at(-1)).toBe("done");
  expect(f.calls.cancel).toEqual([runningJob]);
  expect(f.calls.remove).toEqual([first, second, destination]);
});

test("Force stop expiry keeps independent source readbacks without dispatching another delete", async () => {
  const { f, operation, poll, remove, first, second } =
    await forceStopDuringMove();
  f.observe.run("UPDATE operations SET deadline=? WHERE id=?", [
    f.now,
    operation,
  ]);
  const finishedAt = f.now;
  expect(await poll()).toBe("forced-delete-unconfirmed");
  const confirm = async (app: string, uncertain: boolean) => {
    f.restart();
    await remove(app);
    expect(await poll()).toBe("forced-retirement");
    expect(await f.view(operation)).toMatchObject({
      finishedAt,
      uncertain,
    });
  };
  await confirm(second, true);
  await confirm(first, false);
  expect(f.calls.remove).toEqual([first, second]);
  expect(f.calls.cancel).toEqual([]);
});

test("Force stop all runners also removes a turned-off pool's busy runner at once", async () => {
  const { f, appIds, drain } = await mixedPool();
  const [pool] = f.store.listPools("*");
  expect(
    await setPoolPower(
      f.store,
      "pool-a",
      pool?.revision ?? 0,
      true,
      "1234",
      f.now,
    ),
  ).toMatchObject({ outcome: "saved" });
  await applyFleetMaintenance(
    f.store,
    "force-stop",
    f.store.listPools("*"),
    "1234",
    f.now,
  );
  const outcomes = await drain();
  expect(outcomes.at(-1)).toBe("done");
  expect(outcomes).not.toContain("retirement-started");
  expect(f.calls.cancel).toEqual([runningJob]);
  expect(f.calls.remove.toSorted()).toEqual(appIds.toSorted());
});

test("an ordinary fleet stop still waits for the busy and paused runners", async () => {
  const { f, appIds, drain } = await mixedPool();
  await applyFleetMaintenance(
    f.store,
    "stop",
    f.store.listPools("*"),
    "1234",
    f.now,
  );
  const outcomes = await drain();
  expect(outcomes).not.toContain("forced-retirement");
  expect(outcomes.at(-1)).toBe("no-idle-runner");
  expect(f.calls.cancel).toEqual([]);
  expect(f.calls.remove).toEqual(appIds.slice(2));
});

test("a full account sends a person's replacement retire-first and defers an automatic one", async () => {
  const f = await fixture({ quota: 2 });
  const [runner] = await poolOf(f, 1);
  // The account holds the unmanaged app and the runner: no slot for a successor.
  const human = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  const outcomes = await run(f, human, true, 80);
  expect(outcomes[0]).toBe("retirement-started");
  expect(outcomes.at(-1)).toBe("done");
  const [current] = f.runners().filter(({ state }) => state === "ready");
  const automatic = store_submit_system(f, current!.id);
  expect(await run(f, await automatic)).toEqual(["replacement-headroom"]);
});

test("an automatic upgrade that accepted reduced capacity retires first on a full account", async () => {
  // The unmanaged app and two runners fill the account.
  const f = await fixture({ quota: 3 });
  const [runner] = await poolOf(f, 2);
  const outcomes = await run(
    f,
    await store_submit_system(f, runner!.id, { retireFirst: true }),
    true,
    80,
  );
  expect(outcomes[0]).toBe("retirement-started");
  expect(outcomes.at(-1)).toBe("done");
  expect(f.runners().filter(({ state }) => state === "ready")).toHaveLength(2);
});

/** A fake smoke pipeline whose passing job ran on the agent seen at dispatch. */
function smokeProbe(
  read: (
    target: UpgradeSmokeTarget,
  ) => Promise<"pending" | "passed" | "failed">,
  start: UpgradeSmoke["start"] = async () => {},
): UpgradeSmoke {
  return {
    matchesCluster: async () => true,
    start,
    read: async (target) => {
      const state = await read(target);
      return state === "passed" ? { agentId: target.agentId } : state;
    },
  };
}

test.each(["passed", "failed"] as const)(
  "an approved single-runner release update waits for idle and verifies the new digest (smoke %s)",
  async (smoke) => {
    const {
      f,
      appId: original,
      registration,
    } = await blockingRunner({ poolCeiling: 1, quota: 2 });
    const before = await f.deps.bunny.listApps();
    const next = `sha256:${"c".repeat(64)}`;
    const pin = (image: string) =>
      setPoolRelease(f.store, {
        poolId: "pool-a",
        expectedRevision: poolRevision(f),
        actorId: "1234",
        version: image === next ? "0.3.0" : "0.2.0",
        digest: image,
        reducedCapacity: true,
        now: f.now,
      });
    expect(await pin(next)).toBe("saved");
    const loop = { ...f.deps, store: f.store };
    expect((await runPass(loop))[0]?.outcome).toBe("upgrade-waiting-for-idle");
    f.agentState(registration.id).busy = false;
    delete registration.job;
    const [pass] = await runPass(loop);
    expect(pass?.outcome).toBe("submitted");
    const id = pass?.operationId;
    if (!id) throw new Error("No release operation");
    const checks: string[] = [];
    f.deps.upgradeSmoke = smokeProbe(
      async () => (checks.length === 1 ? smoke : "passed"),
      async ({ requestId }) => {
        checks.push(requestId);
      },
    );
    const outcomes = await runUntil(f, id, f.now + 90_000, (outcome) => {
      if (outcome === "retired" && smoke === "passed") {
        // The provider still counts the deleted app for one poll.
        const list = f.deps.bunny.listApps;
        f.deps.bunny.listApps = async () => {
          f.deps.bunny.listApps = list;
          return before;
        };
      }
      const created = f.apps.at(-1);
      if (outcome === "created" && created)
        f.register(created.id, { runnerRelease: "0.3.0" });
    });
    expect(outcomes[0]).toBe("retirement-started");
    if (smoke === "passed") expect(outcomes).toContain("application-quota");
    expect(outcomes).toContain(`upgrade-smoke-${smoke}`);
    expect(f.calls.remove).toEqual([original]);
    if (smoke === "failed") {
      expect(await f.view(id)).toMatchObject({
        phase: "needs_attention",
        uncertain: true,
      });
      expect(f.runners().at(-1)?.state).toBe("starting");
      expect(
        (await readPoolReleaseRollouts(f.store, ["pool-a"])).pools[0]?.outdated,
      ).toBe(1);
      const getApp = f.deps.bunny.getApp;
      f.deps.bunny.getApp = async (appId) => {
        const app = await getApp(appId);
        for (const container of app.containers) container.imageDigest = next;
        return app;
      };
      expect(await pin(digest)).toBe("saved");
      expect((await run(f, id, true, 80)).at(-1)).toBe("done");
      expect(new Set(checks).size).toBe(2);
    }
    expect(
      f.observe
        .query(
          "SELECT release_digest AS digest FROM runners WHERE state = 'ready'",
        )
        .all(),
    ).toEqual([{ digest: smoke === "passed" ? next : digest }]);
  },
);

test("a create-first upgrade waits for the successor smoke job before starting retirement", async () => {
  const f = await fixture();
  const [original] = await poolOf(f, 1);
  let status: "pending" | "passed" = "pending";
  let readUnavailable = false;
  const attempts: UpgradeSmokeTarget[] = [];
  f.deps.upgradeSmoke = smokeProbe(
    async (target) => {
      expect(target).toEqual(attempts[0]!);
      if (readUnavailable) throw new ProviderError("forbidden");
      return status;
    },
    async (target) => {
      attempts.push(target);
      throw new Error("write was accepted but the response was lost");
    },
  );
  const id = await store_submit_system(f, original!.id, { upgrade: true });
  expect((await advance(f.deps, id)).outcome).toBe("replacement-first");
  expect((await advance(f.deps, id)).outcome).toBe("created");
  const successor = f.runners().find(({ id }) => id !== original!.id)!;
  f.register(successor.appId!);
  expect((await advance(f.deps, id)).outcome).toBe("upgrade-smoke-intent");
  f.advanceTime(10_000);
  expect((await advance(f.deps, id)).outcome).toBe("upgrade-smoke-pending");
  expect(attempts).toEqual([
    expect.objectContaining({
      requestId: id,
      appId: successor.appId,
      podId: `pod-${successor.appId}`,
      queue: "queue-pool-a",
      agentId: f.registrations[1]!.id,
    }),
  ]);
  expect(f.calls.pause).toHaveLength(0);
  expect(f.calls.remove).toHaveLength(0);

  readUnavailable = true;
  f.advanceTime(10_000);
  expect((await advance(f.deps, id)).outcome).toBe(
    "upgrade-smoke-read-forbidden",
  );
  const activity = async () =>
    (await readActivity(f.store, ["pool-a"])).find(
      ({ operation }) => operation?.id === id,
    )?.operation;
  expect(await activity()).toMatchObject({
    phase: "verify",
    finished: false,
    uncertain: true,
    lastOutcome: "upgrade-smoke-read-forbidden",
  });
  const events = () =>
    f.observe
      .query(
        "SELECT count(*) AS count FROM operation_events WHERE operation_id = ?",
      )
      .get(id);
  const count = events();
  f.advanceTime(10_000);
  expect((await advance(f.deps, id)).outcome).toBe(
    "upgrade-smoke-read-forbidden",
  );
  expect(events()).toEqual(count);

  readUnavailable = false;
  status = "passed";
  const getAgent = f.deps.buildkite.getAgent;
  f.deps.buildkite.getAgent = async () => {
    throw new ProviderError("unavailable");
  };
  f.advanceTime(10_000);
  expect((await advance(f.deps, id)).outcome).toBe(
    "upgrade-smoke-agent-read-unavailable",
  );
  expect(await activity()).toMatchObject({
    lastOutcome: "upgrade-smoke-agent-read-unavailable",
  });
  expect(f.calls.remove).toEqual([]);

  f.deps.buildkite.getAgent = getAgent;
  f.advanceTime(10_000);
  expect((await advance(f.deps, id)).outcome).toBe("upgrade-smoke-passed");
  expect((await advance(f.deps, id)).outcome).toBe("retirement-started");
  expect((await run(f, id, true, 80)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([original!.appId!]);
  expect(attempts).toHaveLength(1);
});

test("a retried smoke check sends a new build for the same packed successor and finishes the upgrade", async () => {
  const { f, oldRunner, oldAppId } = await packedPool();
  const attempts: string[] = [];
  // Any agent the job's queue, app and pod tags select may run it.
  let jobAgent = "old-agent-1";
  f.deps.upgradeSmoke = {
    matchesCluster: async () => true,
    start: async ({ requestId }) => {
      attempts.push(requestId);
    },
    // Buildkite keeps the failed first build, so only a new request ID can pass.
    read: async ({ requestId }) =>
      requestId === attempts[0] ? "failed" : { agentId: jobAgent },
  };
  const id = await store_submit_system(f, oldRunner.id, { upgrade: true });
  expect(await retryUpgradeSmoke(f.store, id, "1234", f.now)).toBe(false);
  await advance(f.deps, id);
  await advance(f.deps, id);
  const successor = f.runners().find((runner) => runner.id !== oldRunner.id);
  for (let i = 1; i <= 3; i++)
    f.register(String(successor?.appId), {
      id: `new-agent-${i}`,
      name: `${successor?.name}-c${i}`,
    });
  f.advanceTime(15_000);
  expect((await advance(f.deps, id)).outcome).toBe("upgrade-smoke-intent");
  expect((await advance(f.deps, id)).outcome).toBe("upgrade-smoke-failed");
  expect(await f.view(id)).toMatchObject({
    phase: "needs_attention",
    errorCode: "upgrade-smoke-failed",
    uncertain: true,
  });

  const retriedAt = f.now;
  expect(await retryUpgradeSmoke(f.store, id, "1234", retriedAt)).toBe(true);
  expect(await retryUpgradeSmoke(f.store, id, "1234", retriedAt)).toBe(false);
  expect((await advance(f.deps, id)).outcome).toBe("upgrade-smoke-intent");
  expect(attempts).toEqual([id, expect.stringMatching(`^${id}-retry-`)]);
  expect(await f.view(id)).toMatchObject({ phase: "verify", finishedAt: null });
  // A job outside the successor's pod proves nothing; a sibling of the dispatched agent does.
  expect((await advance(f.deps, id)).outcome).toBe("upgrade-smoke-pending");
  jobAgent = "new-agent-3";
  expect((await advance(f.deps, id)).outcome).toBe("upgrade-smoke-passed");
  expect(f.runners().find((runner) => runner.id === successor?.id)?.state).toBe(
    "ready",
  );
  expect((await run(f, id, false, 80)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([oldAppId]);
  // Activity keeps the upgrade's initiator and names who ran the check again.
  expect(
    (await readActivity(f.store, ["pool-a"])).find(
      ({ operation }) => operation?.id === id,
    ),
  ).toMatchObject({
    actor: "system:control-loop",
    operation: { smokeRetry: { actor: "github:1234", at: retriedAt } },
  });
});

test("a registration after an upgrade timeout does not replace its missing smoke proof", async () => {
  const f = await fixture({ poolCeiling: 2 });
  const [original] = await poolOf(f, 1);
  let smokeStarts = 0;
  f.deps.upgradeSmoke = smokeProbe(
    async () => "passed",
    async () => {
      smokeStarts++;
    },
  );
  const upgrade = await store_submit_system(f, original!.id, { upgrade: true });
  expect((await advance(f.deps, upgrade)).outcome).toBe("replacement-first");
  expect((await advance(f.deps, upgrade)).outcome).toBe("created");
  f.advanceTime(15 * 60_000);
  expect((await advance(f.deps, upgrade)).outcome).toBe("registration-timeout");

  const successor = f.runners().find(({ id }) => id !== original!.id)!;
  f.register(successor.appId!);
  await runPass({ ...f.deps, store: f.store });
  const scale = await f.submit("pool-a", "scale", { runners: 2 });
  expect(await run(f, scale, false)).toEqual(["registration-timeout"]);
  expect(f.runners().map(({ state }) => state)).toEqual(["ready", "starting"]);
  expect(f.calls.remove).toEqual([]);
  expect(smokeStarts).toBe(0);

  expect(f.store.listPools(["pool-a"])[0]!.runners).toContainEqual(
    expect.objectContaining({
      runnerId: successor.id,
      upgradeRegistrationTimedOut: true,
    }),
  );
  const retire = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: successor.id },
    successor.id,
  );
  expect((await run(f, retire, false, 60)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([successor.appId!]);
  expect(f.runners().map(({ state }) => state)).toEqual(["ready", "deleted"]);
  expect(smokeStarts).toBe(0);
});

test("an unbound timed-out upgrade retirement leaves spare capacity available immediately", async () => {
  const f = await fixture({ poolCeiling: 3 });
  const [original] = await poolOf(f, 1);
  f.deps.upgradeSmoke = smokeProbe(async () => "passed");
  const upgrade = await store_submit_system(f, original!.id, { upgrade: true });
  expect((await advance(f.deps, upgrade)).outcome).toBe("replacement-first");
  expect((await advance(f.deps, upgrade)).outcome).toBe("created");
  f.advanceTime(15 * 60_000);
  expect((await advance(f.deps, upgrade)).outcome).toBe("registration-timeout");

  const successor = f.runners().find(({ id }) => id !== original!.id)!;
  f.register(successor.appId!, { runnerRelease: null });
  const retire = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: successor.id },
    successor.id,
  );
  expect(await advance(f.deps, retire)).toEqual({
    nextAt: null,
    outcome: "retirement-identity-unknown",
  });
  expect(await f.view(retire)).toMatchObject({
    phase: "deferred",
    uncertain: false,
  });
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.remove).toEqual([]);

  const growth = await f.submit("pool-a", "scale", { runners: 3 });
  expect((await advance(f.deps, growth)).outcome).toBe("created");
  expect(f.calls.create).toHaveLength(3);
});

test("rolling back a create-first upgrade retires the extra runner in a full manual pool", async () => {
  for (const smoke of ["pending", "failed", "passed"] as const) {
    const f = await fixture({ poolCeiling: 2 });
    const [original] = await poolOf(f, 1);
    const upgradeDigest = `sha256:${"c".repeat(64)}`;
    f.observe.run(
      "UPDATE pools SET image_digest = ? WHERE pool_id = 'pool-a'",
      [upgradeDigest],
    );
    f.deps.upgradeSmoke = smokeProbe(async () => smoke);
    const upgrade = await store_submit_system(f, original!.id, {
      upgrade: true,
      digest: upgradeDigest,
      steady: 1,
    });
    await advance(f.deps, upgrade);
    await advance(f.deps, upgrade);
    const extra = f.runners().find(({ id }) => id !== original!.id)!;
    f.register(extra.appId!);
    const getApp = f.deps.bunny.getApp;
    f.deps.bunny.getApp = async (appId) => {
      const app = await getApp(appId);
      return appId === extra.appId
        ? {
            ...app,
            containers: app.containers.map((container) => ({
              ...container,
              imageDigest: upgradeDigest,
            })),
          }
        : app;
    };
    expect((await advance(f.deps, upgrade)).outcome).toBe(
      "upgrade-smoke-intent",
    );
    if (smoke !== "pending")
      expect((await advance(f.deps, upgrade)).outcome).toBe(
        `upgrade-smoke-${smoke}`,
      );

    f.observe.run(
      "UPDATE pools SET image_digest = ? WHERE pool_id = 'pool-a'",
      [digest],
    );
    await supersedeOperation(f.store, f.deps.lease()!, upgrade, f.now);
    expect((await advance(f.deps, upgrade)).outcome).toBe("retirement-started");
    expect((await run(f, upgrade, true, 80)).at(-1)).toBe("done");
    expect(f.calls.create).toHaveLength(2);
    expect(f.calls.remove).toEqual([extra.appId!]);
    expect(
      f
        .runners()
        .filter(({ state }) => state === "ready")
        .map(({ id }) => id),
    ).toEqual([original!.id]);
  }
});

test("lifting a shutdown hold lets a verified replacement finish in a full manual pool", async () => {
  const f = await fixture({ poolCeiling: 2 });
  const [original] = await poolOf(f, 1);
  const upgraded = `sha256:${"c".repeat(64)}`;
  f.observe.run("UPDATE pools SET image_digest = ? WHERE pool_id = 'pool-a'", [
    upgraded,
  ]);
  let status: "pending" | "passed" = "pending";
  f.deps.upgradeSmoke = smokeProbe(async () => status);
  const upgrade = await store_submit_system(f, original!.id, { upgrade: true });
  await advance(f.deps, upgrade);
  await advance(f.deps, upgrade);
  const successor = f.runners().find(({ id }) => id !== original!.id)!;
  f.register(successor.appId!);
  expect((await advance(f.deps, upgrade)).outcome).toBe("upgrade-smoke-intent");
  await triggerBudgetShutdown(f);
  const parked = await advance(f.deps, upgrade);
  expect(parked.outcome).toBe("upgrade-smoke-budget-shutdown");
  expect(parked.nextAt).toBe(f.now + 60_000);
  expect(await f.view(upgrade)).toMatchObject({
    phase: "deferred",
    uncertain: false,
  });
  expect(f.runners().find(({ id }) => id === successor.id)?.state).toBe(
    "starting",
  );
  await expect(f.submit("pool-a", "scale", { runners: 1 })).rejects.toThrow(
    "submission conflict",
  );
  const shutdown = await f.submit("pool-a", "scale", {
    runners: 0,
    shutdown: true,
  });
  f.observe.run(
    "UPDATE budget_state SET hold_json = NULL WHERE scope_kind = 'fleet'",
  );
  status = "passed";
  f.advanceTime(parked.nextAt! - f.now);
  expect(await listDueOperations(f.store, f.now, 20)).toContain(upgrade);
  const blocked = await advance(f.deps, upgrade);
  expect(blocked.outcome).toBe("guard-resume-upgrade");
  expect(f.runners().find(({ id }) => id === successor.id)?.state).toBe(
    "starting",
  );
  expect((await advance(f.deps, shutdown)).outcome).toBe(
    "budget-shutdown-released",
  );
  f.advanceTime(blocked.nextAt! - f.now);
  expect(await listDueOperations(f.store, f.now, 20)).toContain(upgrade);
  expect((await advance(f.deps, upgrade)).outcome).toBe("upgrade-smoke-passed");
  expect(f.runners().find(({ id }) => id === successor.id)?.state).toBe(
    "ready",
  );
  expect((await run(f, upgrade, true, 80)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([original!.appId!]);
  expect(f.calls.create).toHaveLength(2);
});

test.each(["pending", "passed"] as const)(
  "a fleet stop drains the pool after shutdown parks an upgrade with smoke %s",
  async (smoke) => {
    const f = await fixture({ poolCeiling: 2 });
    const [original] = await poolOf(f, 1);
    const upgraded = `sha256:${"c".repeat(64)}`;
    f.observe.run(
      "UPDATE pools SET image_digest = ? WHERE pool_id = 'pool-a'",
      [upgraded],
    );
    f.deps.upgradeSmoke = smokeProbe(async () => smoke);
    const upgrade = await store_submit_system(f, original!.id, {
      upgrade: true,
      digest: upgraded,
      steady: 1,
    });
    expect((await advance(f.deps, upgrade)).outcome).toBe("replacement-first");
    expect((await advance(f.deps, upgrade)).outcome).toBe("created");
    const successor = f.runners().find(({ id }) => id !== original!.id)!;
    f.register(successor.appId!);
    const getApp = f.deps.bunny.getApp;
    f.deps.bunny.getApp = async (appId) => {
      const app = await getApp(appId);
      return appId === successor.appId
        ? {
            ...app,
            containers: app.containers.map((container) => ({
              ...container,
              imageDigest: upgraded,
            })),
          }
        : app;
    };
    expect((await advance(f.deps, upgrade)).outcome).toBe(
      "upgrade-smoke-intent",
    );
    await triggerBudgetShutdown(f);
    const parked = await advance(f.deps, upgrade);
    expect(parked.outcome).toBe("upgrade-smoke-budget-shutdown");
    expect(
      await applyFleetMaintenance(
        f.store,
        "stop",
        f.store.listPools("*"),
        "1234",
        f.now,
      ),
    ).toBe("saved");
    f.observe.run(
      "UPDATE budget_state SET hold_json = NULL WHERE scope_kind = 'fleet'",
    );
    f.advanceTime(5 * 60_000); // Let the control loop's backoff for the parked attempt expire.

    expect((await advance(f.deps, upgrade)).outcome).toBe(
      smoke === "pending" ? "upgrade-smoke-pending" : "guard-resume-upgrade",
    );
    const [stop] = await runPass({ ...f.deps, store: f.store });
    expect(stop?.outcome).toBe("submitted");
    // The pump reads the persisted due time. In a one-slot batch, an older upgrade can hide the drain.
    const [due] = await listDueOperations(f.store, f.now, 1);
    expect(due).toBe(stop!.operationId!);
    const outcomes = await run(f, due!, false, 80);
    expect(outcomes.at(-1)).toBe("done");
    expect(outcomes).not.toContain("registered");
    expect(f.calls.remove).toEqual([original!.appId!, successor.appId!]);
    expect(f.calls.create).toHaveLength(2);
    expect((await advance(f.deps, upgrade)).outcome).toBe(
      "upgrade-smoke-superseded",
    );
  },
);

test.each(["before dispatch", "during rollback retirement"] as const)(
  "reselecting an upgrade pin %s preserves smoke verification",
  async (scenario) => {
    const f = await fixture({ poolCeiling: 2 });
    const [original] = await poolOf(f, 1);
    const upgraded = `sha256:${"c".repeat(64)}`;
    const pin = (selection: string) =>
      f.observe.run(
        "UPDATE pools SET image_digest = ? WHERE pool_id = 'pool-a'",
        [selection],
      );
    pin(upgraded);
    const triggered: string[] = [];
    let status: "pending" | "passed" = "pending";
    f.deps.upgradeSmoke = smokeProbe(
      async (target) => {
        expect(triggered).toEqual([target.requestId]);
        return status;
      },
      async (target) => {
        triggered.push(target.requestId);
      },
    );
    const upgrade = await store_submit_system(f, original!.id, {
      upgrade: true,
      digest: upgraded,
      steady: 1,
    });
    await advance(f.deps, upgrade);
    await advance(f.deps, upgrade);
    const successor = f.runners().find(({ id }) => id !== original!.id)!;
    f.register(successor.appId!);
    const getApp = f.deps.bunny.getApp;
    f.deps.bunny.getApp = async (appId) => {
      const app = await getApp(appId);
      return appId === successor.appId
        ? {
            ...app,
            containers: app.containers.map((container) => ({
              ...container,
              imageDigest: upgraded,
            })),
          }
        : app;
    };
    if (scenario === "before dispatch") {
      pin(digest);
      await supersedeOperation(f.store, f.deps.lease()!, upgrade, f.now);
      expect((await advance(f.deps, upgrade)).outcome).toBe(
        "upgrade-smoke-pin-changed",
      );
      expect(triggered).toEqual([]);
      expect(await f.view(upgrade)).toMatchObject({ uncertain: false });
      pin(upgraded);
      expect((await advance(f.deps, upgrade)).outcome).toBe(
        "upgrade-smoke-intent",
      );
    } else {
      expect((await advance(f.deps, upgrade)).outcome).toBe(
        "upgrade-smoke-intent",
      );
      pin(digest);
      expect((await advance(f.deps, upgrade)).outcome).toBe(
        "retirement-started",
      );
      pin(upgraded);
      f.advanceTime(10_000);
      expect((await advance(f.deps, upgrade)).outcome).toBe("drain-deferred");
      expect(f.runners().find(({ id }) => id === successor.id)?.state).toBe(
        "starting",
      );
      expect((await advance(f.deps, upgrade)).outcome).toBe(
        "retirement-released",
      );
      await expect(f.submit("pool-a", "scale", { runners: 1 })).rejects.toThrow(
        "submission conflict",
      );
    }
    expect((await advance(f.deps, upgrade)).outcome).toBe(
      "upgrade-smoke-pending",
    );
    expect(f.runners().find(({ id }) => id === successor.id)?.state).toBe(
      "starting",
    );
    expect(f.calls.pause).toEqual([]);

    status = "passed";
    expect((await advance(f.deps, upgrade)).outcome).toBe(
      "upgrade-smoke-passed",
    );
    expect((await run(f, upgrade, true, 80)).at(-1)).toBe("done");
    expect(triggered).toEqual([upgrade]);
    expect(f.calls.remove).toEqual([original!.appId!]);
    expect(f.calls.create).toHaveLength(2);
  },
);

test.each(["reselected", "superseded"] as const)(
  "a Fixed pool recovers an unverified successor when its pin is %s after losing the original",
  async (selection) => {
    const f = await fixture({ poolCeiling: 2 });
    const [original] = await poolOf(f, 1);
    const upgraded = `sha256:${"c".repeat(64)}`;
    const pin = (value: string) =>
      f.observe.run(
        "UPDATE pools SET image_digest = ? WHERE pool_id = 'pool-a'",
        [value],
      );
    pin(upgraded);
    f.observe
      .query(
        "UPDATE capacity_policy SET scaling_json = ? WHERE scope_id = 'pool-a'",
      )
      .run(
        JSON.stringify({
          mode: "fixed",
          fixedCount: 1,
          shutdownQuietMinutes: 0,
          runnerRefreshMinutes: null,
        }),
      );
    const smokeCalls: string[] = [];
    let smokeJobAgentId: string;
    f.deps.upgradeSmoke = smokeProbe(
      async (target) =>
        target.agentId === smokeJobAgentId ? "passed" : "failed",
      async (target) => {
        smokeCalls.push(target.agentId);
      },
    );
    const upgrade = await store_submit_system(f, original!.id, {
      upgrade: true,
      digest: upgraded,
      steady: 1,
    });
    await advance(f.deps, upgrade);
    await advance(f.deps, upgrade);
    const successor = f.runners().find(({ id }) => id !== original!.id)!;
    const getApp = f.deps.bunny.getApp;
    f.deps.bunny.getApp = async (appId) => {
      const app = await getApp(appId);
      return appId === successor.appId
        ? {
            ...app,
            containers: app.containers.map((container) => ({
              ...container,
              imageDigest: upgraded,
            })),
          }
        : app;
    };
    f.register(successor.appId!);
    f.apps.splice(
      f.apps.findIndex(({ id }) => id === original!.appId),
      1,
    );
    await markRunnerAppMissing(
      f.store,
      f.deps.lease()!,
      original!.id,
      original!.appId!,
      f.now,
    );
    pin(digest);
    expect((await advance(f.deps, upgrade)).outcome).toBe(
      "upgrade-smoke-pin-changed",
    );
    expect((await advance(f.deps, upgrade)).outcome).toBe(
      "upgrade-smoke-superseded",
    );
    expect(await f.view(upgrade)).toMatchObject({
      phase: "deferred",
      uncertain: false,
    });
    expect(smokeCalls).toEqual([]);
    expect(f.runners().find(({ id }) => id === successor.id)?.state).toBe(
      "starting",
    );

    f.advanceTime(61_000);
    expect(await listDueOperations(f.store, f.now, 10)).toContain(upgrade);
    if (selection === "reselected") {
      const scale = await f.submit("pool-a", "scale", { runners: 1 });
      pin(upgraded);
      expect((await advance(f.deps, upgrade)).outcome).toBe(
        "guard-resume-upgrade",
      );
      expect(smokeCalls).toEqual([]);
      expect((await advance(f.deps, scale)).outcome).toBe(
        "registration-timeout",
      );
      const oldRegistration = f.registrations.find(
        ({ bunnyAppId }) => bunnyAppId === successor.appId,
      )!;
      f.register(successor.appId!);
      smokeJobAgentId = f.registrations.at(-1)!.id;
      expect((await advance(f.deps, upgrade)).outcome).toBe(
        "upgrade-smoke-pod-unknown",
      );
      expect(smokeCalls).toEqual([]);
      expect(await f.view(upgrade)).toMatchObject({
        phase: "deferred",
        uncertain: false,
      });
      oldRegistration.connectionState = "disconnected";
      expect(await run(f, upgrade)).toEqual([
        "upgrade-smoke-intent",
        "upgrade-smoke-passed",
        "done",
      ]);
      expect(smokeCalls).toEqual([smokeJobAgentId]);
      expect(f.calls.remove).toEqual([]);
      expect(f.runners().find(({ id }) => id === successor.id)?.state).toBe(
        "ready",
      );
    } else {
      expect((await run(f, upgrade, false, 60)).at(-1)).toBe("done");
      expect(smokeCalls).toEqual([]);
      expect(f.calls.remove).toEqual([successor.appId!]);
      const [replacement] = await runPass({ ...f.deps, store: f.store });
      expect(replacement).toMatchObject({ outcome: "submitted", target: 1 });
      expect((await run(f, replacement!.operationId!)).at(-1)).toBe("done");
      expect(
        f.observe
          .query(
            "SELECT release_digest AS digest FROM runners WHERE state = 'ready'",
          )
          .all(),
      ).toEqual([{ digest }]);
    }
    expect((await runPass({ ...f.deps, store: f.store }))[0]).toMatchObject({
      outcome: "steady",
      target: 1,
    });
  },
);

test("a third pin cleans up an unverified successor while retaining the original runner", async () => {
  const f = await fixture({ poolCeiling: 2 });
  const [original] = await poolOf(f, 1);
  const upgraded = `sha256:${"c".repeat(64)}`;
  const third = `sha256:${"d".repeat(64)}`;
  f.observe.run("UPDATE pools SET image_digest = ? WHERE pool_id = 'pool-a'", [
    upgraded,
  ]);
  const smokeCalls: string[] = [];
  f.deps.upgradeSmoke = {
    matchesCluster: async () => true,
    start: async () => {
      smokeCalls.push("start");
    },
    read: async () => {
      smokeCalls.push("read");
      return "pending";
    },
  };
  const upgrade = await store_submit_system(f, original!.id, {
    upgrade: true,
    digest: upgraded,
    steady: 1,
  });
  await advance(f.deps, upgrade);
  await advance(f.deps, upgrade);
  const successor = f.runners().find(({ id }) => id !== original!.id)!;
  f.register(successor.appId!);
  const getApp = f.deps.bunny.getApp;
  f.deps.bunny.getApp = async (appId) => {
    const app = await getApp(appId);
    return appId === successor.appId
      ? {
          ...app,
          containers: app.containers.map((container) => ({
            ...container,
            imageDigest: upgraded,
          })),
        }
      : app;
  };
  f.observe.run("UPDATE pools SET image_digest = ? WHERE pool_id = 'pool-a'", [
    third,
  ]);
  expect((await advance(f.deps, upgrade)).outcome).toBe(
    "upgrade-smoke-pin-changed",
  );
  expect((await run(f, upgrade, true, 80)).at(-1)).toBe("done");
  expect(smokeCalls).toEqual([]);
  expect(f.calls.remove).toEqual([successor.appId!]);
  expect(
    f
      .runners()
      .filter(({ state }) => state === "ready")
      .map(({ id }) => id),
  ).toEqual([original!.id]);
  const scale = await f.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(f.deps, scale)).outcome).toBe("done");
});

test.each([
  "complete",
  "interrupted",
  "interrupted with a missing app",
  "interrupted with a renewed hold",
  "interrupted with a ready runner",
  "interrupted with a stranded delete",
] as const)(
  "a rejected smoke trigger can recover when a budget shutdown is %s",
  async (shutdown) => {
    const f = await fixture();
    const keepSpare =
      shutdown === "interrupted with a ready runner" ||
      shutdown === "interrupted with a stranded delete";
    const [original, spare] = await poolOf(f, keepSpare ? 2 : 1);
    const spareAgent = f.registrations.find(
      ({ bunnyAppId }) => bunnyAppId === spare?.appId,
    );
    if (spareAgent) f.agentState(spareAgent.id).busy = true;
    f.deps.upgradeSmoke = {
      matchesCluster: async () => true,
      start: async () => {
        throw new ProviderWriteError("forbidden", 403, { uncertain: false });
      },
      read: async () => "pending",
    };
    const upgrade = await store_submit_system(f, original!.id, {
      upgrade: true,
    });
    await advance(f.deps, upgrade);
    await advance(f.deps, upgrade);
    const successor = f
      .runners()
      .find(({ id }) => id !== original!.id && id !== spare?.id)!;
    f.register(successor.appId!);
    const successorRegistration = f.registrations.find(
      ({ bunnyAppId }) => bunnyAppId === successor.appId,
    )!;
    expect((await advance(f.deps, upgrade)).outcome).toBe(
      "upgrade-smoke-forbidden",
    );
    expect(await f.view(upgrade)).toMatchObject({
      phase: "needs_attention",
      uncertain: true,
      errorCode: "upgrade-smoke-forbidden",
    });
    expect(f.calls.remove).toHaveLength(0);
    await triggerBudgetShutdown(f);
    expect((await advance(f.deps, upgrade)).outcome).toBe(
      "upgrade-smoke-budget-shutdown",
    );
    expect(await f.view(upgrade)).toMatchObject({
      phase: "needs_attention",
      uncertain: false,
    });
    await expect(f.submit("pool-a", "scale", { runners: 0 })).rejects.toThrow(
      "submission conflict",
    );
    const stop = await f.submit("pool-a", "scale", {
      runners: 0,
      shutdown: true,
    });
    if (shutdown === "complete") {
      const outcomes = await run(f, stop, true, 100);
      expect(outcomes.at(-1)).toBe("done");
      expect(outcomes).not.toContain("registered");
    } else {
      let stopStep = await advance(f.deps, stop);
      for (
        let step = 0;
        step < 40 && stopStep.outcome !== "retired" && stopStep.nextAt !== null;
        step++
      ) {
        f.advanceTime(Math.max(0, stopStep.nextAt - f.now));
        stopStep = await advance(f.deps, stop);
      }
      expect(stopStep.outcome).toBe("retired");
      expect(f.calls.remove).toEqual([original!.appId!]);
      f.observe.run(
        "UPDATE budget_state SET hold_json = NULL WHERE scope_kind = 'fleet'",
      );
      expect((await advance(f.deps, stop)).outcome).toBe(
        "budget-shutdown-released",
      );
      f.advanceTime(3_600_001);
      expect((await advance(f.deps, upgrade)).outcome).toBe(
        "upgrade-smoke-pending",
      );
      expect(f.runners().find(({ id }) => id === successor.id)?.state).toBe(
        "starting",
      );
      await expect(f.submit("pool-a", "scale", { runners: 2 })).rejects.toThrow(
        "submission conflict",
      );

      const setHold = (active: boolean) =>
        f.observe.run(
          "UPDATE budget_state SET hold_json = ? WHERE scope_kind = 'fleet'",
          [active ? JSON.stringify(shutdownHold(f.now)) : null],
        );
      if (
        shutdown === "interrupted with a renewed hold" ||
        shutdown === "interrupted with a ready runner"
      ) {
        setHold(true);
        await expect(
          f.submit("pool-a", "scale", { runners: 0 }),
        ).rejects.toThrow("submission conflict");
        setHold(false);
        if (spareAgent) f.agentState(spareAgent.id).busy = false;
        const manual = await f.submit("pool-a", "scale", { runners: 0 });
        expect((await advance(f.deps, manual)).outcome).toBe(
          "retirement-started",
        );
        const overview = f.deps.bunny.getOverview;
        if (spare) {
          expect(f.runners().find(({ id }) => id === spare.id)?.state).toBe(
            "draining",
          );
          f.deps.bunny.getOverview = async (id) => {
            if (id === spare.appId) throw new ProviderError("unavailable");
            return overview(id);
          };
        }
        setHold(true);
        f.advanceTime(10_000);
        expect((await run(f, manual)).at(-1)).toBe("retirement-deadline");
        expect(f.calls.pause).toHaveLength(1);
        const agent = f.agentState(successorRegistration.id);
        agent.busy = true;
        const [resumedStop] = await runPass({ ...f.deps, store: f.store });
        expect(resumedStop?.outcome).toBe("submitted");
        expect((await advance(f.deps, resumedStop!.operationId!)).outcome).toBe(
          "retirement-started",
        );
        expect((await advance(f.deps, resumedStop!.operationId!)).outcome).toBe(
          "pause-agent-sent",
        );
        expect(agent.paused).toBe(true);
        agent.busy = false;
        f.deps.bunny.getOverview = overview;
        expect(
          (await run(f, resumedStop!.operationId!, true, 100)).at(-1),
        ).toBe("done");
        setHold(false);
      } else if (shutdown === "interrupted with a stranded delete") {
        const cleanup = await f.submit("pool-a", "scale", { runners: 0 });
        const remove = f.behaviour.remove;
        f.behaviour.remove = async (appId) => {
          if (appId !== successor.appId) return remove(appId);
          f.behaviour.remove = remove;
          successorRegistration.connectionState = "disconnected";
          setHold(true);
          throw new ProviderWriteError("unavailable", undefined, {
            uncertain: true,
          });
        };
        const outcomes = await runUntil(f, cleanup, f.now + 6 * 3_600_000);
        expect(outcomes).toContain("delete-resent");
        expect(await f.view(cleanup)).toMatchObject({ uncertain: false });
        const [resumedStop] = await runPass({ ...f.deps, store: f.store });
        expect(resumedStop?.outcome).toBe("submitted");
        expect((await advance(f.deps, resumedStop!.operationId!)).outcome).toBe(
          "retirement-started",
        );
        expect((await advance(f.deps, resumedStop!.operationId!)).outcome).toBe(
          "pause-agent-sent",
        );
        const agent = f.agentState(spareAgent!.id);
        expect(agent.paused).toBe(true);
        agent.busy = false;
        expect(
          (await run(f, resumedStop!.operationId!, true, 100)).at(-1),
        ).toBe("done");
        setHold(false);
      } else {
        const cleanup = await f.submit("pool-a", "scale", { runners: 0 });
        if (shutdown === "interrupted with a missing app") {
          successorRegistration.connectionState = "disconnected";
          expect((await advance(f.deps, cleanup)).outcome).toBe(
            "no-idle-runner",
          );
          expect(f.runners().find(({ id }) => id === successor.id)?.state).toBe(
            "starting",
          );
          f.apps.splice(
            f.apps.findIndex(({ id }) => id === successor.appId),
            1,
          );
          expect((await advance(f.deps, cleanup)).outcome).toBe(
            "starting-app-absent",
          );
        }
        const outcomes = await run(f, cleanup, true, 80);
        expect(outcomes.at(-1)).toBe("done");
        expect(outcomes).not.toContain("registered");
      }
      expect((await advance(f.deps, upgrade)).outcome).toBe(
        "upgrade-smoke-superseded",
      );
      await expect(
        f.submit("pool-a", "scale", { runners: 2 }),
      ).resolves.toEqual(expect.any(String));
    }
    const removed = [original!.appId!];
    if (shutdown !== "interrupted with a missing app")
      removed.push(successor.appId!);
    if (shutdown === "interrupted with a stranded delete")
      removed.push(successor.appId!);
    if (spare) removed.push(spare.appId!);
    expect(f.calls.remove).toEqual(removed);
  },
);

test("an automatic retire-first upgrade keeps the original if no other runner takes jobs when it would delete it", async () => {
  const f = await fixture({ quota: 3 });
  const [runner, other] = await poolOf(f, 2);
  const id = await store_submit_system(f, runner!.id, { retireFirst: true });
  const outcomes: string[] = [];
  for (let step = 0; step < 60; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    // The other runner drops off Buildkite once the original is paused.
    if (result.outcome === "pause-agent-sent")
      f.registrations.find(
        ({ bunnyAppId }) => bunnyAppId === other!.appId,
      )!.connectionState = "disconnected";
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(outcomes).toContain("no-other-runner");
  expect(f.calls.remove).toEqual([]);
  expect(f.calls.resume).toHaveLength(1);
});

test("an automatic runner setup rollout retires a full one-runner pool's idle runner first and recreates it on the saved setup", async () => {
  const f = await fixture({ poolCeiling: 1 });
  const [runner] = await poolOf(f, 1);
  if (!runner?.appId) throw new Error("The pool has no runner app");
  expect(
    await setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision: poolRevision(f),
      actor: "fixture-actor",
      now: f.now,
      region: "UK",
    }),
  ).toBe("saved");
  const id = await store_submit_system(f, runner.id, {
    steady: 1,
    configRevision: 1,
    retireFirst: true,
  });
  const outcomes = await run(f, id, true, 80);
  expect(outcomes[0]).toBe("retirement-started");
  expect(outcomes).not.toContain("no-other-runner");
  expect(outcomes.at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([runner.appId]);
  expect(f.calls.create.at(-1)).toMatchObject({ region: "UK" });
  expect(
    f.observe
      .query(
        "SELECT config_revision AS revision FROM runners WHERE state = 'ready'",
      )
      .all(),
  ).toEqual([{ revision: 1 }]);
});

test("an automatic retire-first upgrade keeps the original if a hold lands while it reads the spare runner, or budgets can't be read", async () => {
  for (const trouble of ["hold", "unreadable"] as const) {
    const f = await fixture({ quota: 3 });
    const [runner, other] = await poolOf(f, 2);
    const id = await store_submit_system(f, runner!.id, { retireFirst: true });
    let armed = false;
    const getAgentStatus = f.deps.buildkite.getAgentStatus;
    f.deps.buildkite.getAgentStatus = async (registration) => {
      // While the engine reads the spare runner just before the delete, a hold latches or the database stops answering.
      if (
        armed &&
        registration.bunnyAppId === other!.appId &&
        lastOutcome(f, id) === "delete-app-proposed"
      ) {
        armed = false;
        if (trouble === "hold") {
          await blockFleetGrowth(f);
        } else {
          const runBatch = f.deps.store.runBatch.bind(f.deps.store);
          let failures = 1;
          f.deps.store = Object.assign(Object.create(null), f.deps.store, {
            runBatch: async (statements: Parameters<typeof runBatch>[0]) => {
              if (
                failures > 0 &&
                statements.some(({ sql }) => sql.includes("FROM budget_policy"))
              ) {
                failures--;
                throw new Error("database unavailable");
              }
              return runBatch(statements);
            },
          });
        }
      }
      return getAgentStatus(registration);
    };
    const outcomes: string[] = [];
    for (let step = 0; step < 60; step++) {
      const result = await advance(f.deps, id);
      outcomes.push(result.outcome);
      if (result.outcome === "final-usage-collected") armed = true;
      if (result.nextAt === null) break;
      if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
    }
    expect(outcomes).toContain(
      trouble === "hold" ? "budget-hold" : "budget-unknown",
    );
    expect(f.calls.remove).toEqual([]);
    // The original's pause is released rather than left in place.
    expect(f.calls.resume).toHaveLength(1);
  }
});

test("an automatic retire-first upgrade keeps the original if a budget hold lands during its drain", async () => {
  const f = await fixture({ quota: 3 });
  const [runner] = await poolOf(f, 2);
  const id = await store_submit_system(f, runner!.id, { retireFirst: true });
  const outcomes: string[] = [];
  for (let step = 0; step < 60; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    if (result.outcome === "pause-agent-sent") {
      await blockFleetGrowth(f);
    }
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(outcomes).toContain("budget-hold");
  expect(f.calls.remove).toEqual([]);
});

test.each(["lower quota", "unlisted app"] as const)(
  "a release retry keeps the only runner when admission changes during drain (%s)",
  async (change) => {
    const f = await fixture({ poolCeiling: 1, quota: 2 });
    const [runner] = await poolOf(f, 1);
    f.deps.upgradeSmoke = smokeProbe(async () => "passed");
    if (!runner) throw new Error("No ready runner");
    const id = await f.submit(
      "pool-a",
      "replace-runner",
      { runnerId: runner.id, upgrade: true, retireFirst: true },
      runner.id,
    );
    expect((await advance(f.deps, id)).outcome).toBe("retirement-started");
    const list = f.deps.bunny.listApps;
    f.deps.bunny.listApps = async () => {
      f.deps.bunny.listApps = list;
      const apps = await list();
      if (change === "lower quota")
        await setFleetCapacity(f.store, {
          applicationQuota: 1,
          fleetCeiling: 5,
          expectedRevision: 1,
          actorId: "1234",
          now: f.now,
        });
      else
        f.observe
          .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id,
          release_digest, state, create_request_key, created_at)
        VALUES ('other', 'pool-b', 1, 'pool-b-01', 'other', 'd', 'ready', 'other', 1)`);
      return apps;
    };
    expect((await run(f, id, false, 60)).at(-1)).toBe("application-quota");
    expect(f.calls.remove).toEqual([]);
    expect(f.runners()[0]?.state).toBe("ready");
  },
);

test("an automatic retire-first upgrade keeps the original when the budget would refuse its successor", async () => {
  const f = await fixture({ quota: 2 });
  const [runner] = await poolOf(f, 1);
  await blockFleetGrowth(f);
  expect(
    await run(
      f,
      await store_submit_system(f, runner!.id, { retireFirst: true }),
    ),
  ).toEqual(["budget-hold"]);
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.remove).toEqual([]);
});

async function store_submit_system(
  f: Awaited<ReturnType<typeof fixture>>,
  runnerId: string,
  extra: object = {},
) {
  const result = f.store.submitOperation({
    poolId: "pool-a",
    runnerId,
    requestKey: `system-${runnerId}`,
    requestHash: "h",
    expectedRevision: poolRevision(f),
    kind: "replace-runner",
    affectsCapacity: true,
    targetJson: JSON.stringify({ runnerId, ...extra }),
    initiatorType: "system",
    initiatorId: "control-loop",
    reason: "idle-refresh",
    policyRevision: 1,
    deadline: f.now + 3_600_000,
  });
  if (result.status !== "accepted") throw new Error(result.status);
  return result.operationId;
}

test("a create-first replacement restores its steady size if the original app disappears", async () => {
  const f = await fixture();
  const [original] = await poolOf(f, 1);
  const operation = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: original!.id },
    original!.id,
  );
  expect((await advance(f.deps, operation)).outcome).toBe("replacement-first");

  const appId = original!.appId!;
  f.apps.splice(
    f.apps.findIndex(({ id }) => id === appId),
    1,
  );
  await markRunnerAppMissing(
    f.deps.store,
    f.deps.lease()!,
    original!.id,
    appId,
    f.now,
  );
  const before = f.calls.create.length;
  expect((await run(f, operation)).at(-1)).toBe("done");
  expect(f.calls.create).toHaveLength(before + 1);
  expect(f.runners().filter(({ state }) => state === "ready")).toHaveLength(1);
});

test("a create-first replacement keeps the original if its successor disconnects", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const id = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  const outcomes: string[] = [];
  for (let step = 0; step < 60; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    for (const r of f.runners())
      if (
        r.appId &&
        !f.registrations.some(({ bunnyAppId }) => bunnyAppId === r.appId)
      )
        f.register(r.appId);
    if (result.outcome === "retirement-started") {
      // The successor drops off the queue right after the drain starts.
      const successor = f
        .runners()
        .find(
          ({ id: runnerId, state }) =>
            runnerId !== runner!.id && state === "ready",
        )!;
      f.registrations.find(
        ({ bunnyAppId }) => bunnyAppId === successor.appId,
      )!.connectionState = "disconnected";
    }
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(outcomes).toContain("successor-unhealthy");
  expect(f.calls.remove).toEqual([]);
  expect(f.apps.some(({ id: appId }) => appId === runner!.appId)).toBe(true);
});

test("a successor status read failure withholds deletion and records the provider kind", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const readStatus = f.deps.buildkite.getAgentStatus;
  f.deps.buildkite.getAgentStatus = async (registration) => {
    if (registration.bunnyAppId !== runner!.appId)
      throw new ProviderError("forbidden");
    return readStatus(registration);
  };
  const id = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  expect(await run(f, id, true, 80)).toContain(
    "successor-health-read-forbidden",
  );
  expect(f.calls.remove).toEqual([]);
  expect(f.runners().find(({ id }) => id === runner!.id)?.state).toBe("ready");
});

test("a scale-down tries the next idle runner when the best one can't be bound", async () => {
  const f = await fixture();
  const ready = await poolOf(f, 2);
  // Both are idle; the first ranked, on an older image, has no readable Bunny app.
  const getApp = f.deps.bunny.getApp;
  f.observe.run("UPDATE runners SET release_digest = ? WHERE runner_id = ?", [
    `sha256:${"0".repeat(64)}`,
    ready[0]!.id,
  ]);
  f.deps.bunny.getApp = async (appId) =>
    appId === ready[0]!.appId
      ? Promise.reject(new ProviderError("unavailable", 503))
      : getApp(appId);
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(f.deps, id)).outcome).toBe("retirement-started");
  expect(
    f.runners().find(({ id: runnerId }) => runnerId === ready[1]!.id)!.state,
  ).toBe("draining");
  expect(
    f.runners().find(({ id: runnerId }) => runnerId === ready[0]!.id)!.state,
  ).toBe("ready");
});

test("a scale-down retires a runner on an older image before a current one", async () => {
  const f = await fixture();
  const ready = await poolOf(f, 2);
  const older = `sha256:${"0".repeat(64)}`;
  // The lower slot, which would otherwise go last, runs an older image.
  f.observe.run("UPDATE runners SET release_digest = ? WHERE runner_id = ?", [
    older,
    ready[0]!.id,
  ]);
  const getApp = f.deps.bunny.getApp;
  f.deps.bunny.getApp = async (appId) => {
    const app = await getApp(appId);
    return appId === ready[0]!.appId
      ? {
          ...app,
          containers: app.containers.map((container) => ({
            ...container,
            imageDigest: older,
          })),
        }
      : app;
  };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(f.deps, id)).outcome).toBe("retirement-started");
  expect(
    f.runners().find(({ id: runnerId }) => runnerId === ready[0]!.id)!.state,
  ).toBe("draining");
});

test("a superseded retirement sends no new pause or delete", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const id = await f.submit("pool-a", "scale", { runners: 0 });
  expect((await advance(f.deps, id)).outcome).toBe("retirement-started");
  // The control loop supersedes it before the first pause.
  f.observe.run("UPDATE operations SET deadline = ? WHERE id = ?", [f.now, id]);
  const outcomes = await run(f, id, false, 30);
  // The drain takes the operation's new deadline and gives up before pausing anything.
  expect(outcomes).toContain("retirement-deadline");
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.remove).toEqual([]);
  expect(f.runners()[0]!.state).toBe("ready");
  void runner;
});

test("a replacement that hits Bunny's rate limit keeps its restore target", async () => {
  const f = await fixture({ poolCeiling: 1 });
  const [runner] = await poolOf(f, 1);
  let limited = false;
  const create = f.behaviour.create;
  f.behaviour.create = (request) => {
    if (!limited) {
      limited = true;
      return Promise.reject(
        new ProviderWriteError(
          "rate-limited",
          429,
          { uncertain: false },
          30_000,
        ),
      );
    }
    return create(request);
  };
  const id = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  const outcomes = await run(f, id, true, 80);
  expect(outcomes).toContain("rate-limited");
  expect(outcomes.at(-1)).toBe("done");
  expect(f.runners().filter(({ state }) => state === "ready")).toHaveLength(1);
});

test("a latched quota defers a person's replacement before the original is touched", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const fleet = await readFleetCapacity(f.store);
  await setFleetCapacity(f.store, {
    applicationQuota: 0,
    fleetCeiling: 5,
    expectedRevision: fleet!.revision,
    actorId: "bunny-quota-error",
    now: f.now,
  });
  const id = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  expect(await run(f, id)).toEqual(["application-quota"]);
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.remove).toEqual([]);
  expect(f.runners()[0]!.state).toBe("ready");
});

test("a replacement waits while the original's pause state can't be read and creates nothing", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const status = f.deps.buildkite.getAgentStatus;
  f.deps.buildkite.getAgentStatus = () =>
    Promise.reject(new ProviderError("unavailable", 503));
  const id = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  expect((await advance(f.deps, id)).outcome).toBe(
    "replacement-preflight-unknown",
  );
  expect(f.calls.create).toHaveLength(1);
  // Once readable, an operator's pause still stops it.
  f.deps.buildkite.getAgentStatus = status;
  f.agentState(f.registrations[0]!.id).paused = true;
  f.advanceTime(60_000);
  expect((await advance(f.deps, id)).outcome).toBe(
    "retirement-pre-existing-pause",
  );
});

test("a create-first replacement keeps the original while its successor is paused", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const id = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  const outcomes: string[] = [];
  for (let step = 0; step < 60; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    for (const r of f.runners())
      if (
        r.appId &&
        !f.registrations.some(({ bunnyAppId }) => bunnyAppId === r.appId)
      )
        f.register(r.appId);
    if (result.outcome === "retirement-started") {
      // An operator pauses the successor during the drain.
      const successor = f
        .runners()
        .find(
          ({ id: runnerId, state }) =>
            runnerId !== runner!.id && state === "ready",
        )!;
      f.agentState(
        f.registrations.find(
          ({ bunnyAppId }) => bunnyAppId === successor.appId,
        )!.id,
      ).paused = true;
    }
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(outcomes).toContain("successor-unhealthy");
  expect(f.calls.remove).toEqual([]);
  expect(f.apps.some(({ id: appId }) => appId === runner!.appId)).toBe(true);
});

test("a delete still unsettled past its window, with no agent left, is sent again once per window", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  // Bunny accepts the delete uncertainly but keeps the app; the agent is gone.
  let keep = true;
  const remove = f.behaviour.remove;
  f.behaviour.remove = (appId) => {
    if (!keep) return remove(appId);
    for (const registration of f.registrations)
      if (registration.bunnyAppId === appId)
        registration.connectionState = "disconnected";
    return Promise.reject(
      new ProviderWriteError("unavailable", undefined, { uncertain: true }),
    );
  };
  const id = await f.submit("pool-a", "scale", { runners: 0 });
  const outcomes: string[] = [];
  for (let step = 0; step < 1000; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    if (result.outcome === "delete-app-sent") keep = false;
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(
    outcomes.filter((outcome) => outcome === "delete-resent"),
  ).toHaveLength(1);
  expect(outcomes.at(-1)).toBe("retired");
  expect(f.calls.remove).toEqual([runner!.appId!, runner!.appId!]);
  expect(f.runners()[0]!.state).toBe("deleted");
  // The pool is no longer fenced.
  await f.submit("pool-a", "scale", { runners: 1 });
});

test("a ceiling lowered below the pool's size defers a person's replacement instead of shrinking the pool", async () => {
  const f = await fixture();
  const ready = await poolOf(f, 3);
  const fleet = await readFleetCapacity(f.store);
  await setFleetCapacity(f.store, {
    applicationQuota: 10,
    fleetCeiling: 1,
    expectedRevision: fleet!.revision,
    actorId: "1234",
    now: f.now,
  });
  const id = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: ready[0]!.id },
    ready[0]!.id,
  );
  expect(await run(f, id)).toEqual(["fleet-ceiling"]);
  expect(f.calls.pause).toEqual([]);
  expect(f.runners().filter(({ state }) => state === "ready")).toHaveLength(3);
});

test("a create-first replacement superseded once its successor is ready keeps both runners", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const id = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  const outcomes: string[] = [];
  for (let step = 0; step < 40; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    for (const r of f.runners())
      if (
        r.appId &&
        !f.registrations.some(({ bunnyAppId }) => bunnyAppId === r.appId)
      )
        f.register(r.appId);
    // The control loop supersedes it as soon as the successor registers.
    if (result.outcome === "registered")
      f.observe.run("UPDATE operations SET deadline = ? WHERE id = ?", [
        f.now,
        id,
      ]);
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(outcomes.at(-1)).toBe("deadline");
  expect(await f.view(id)).toMatchObject({ phase: "deferred" });
  expect(f.calls.pause).toEqual([]);
  expect(f.runners().filter(({ state }) => state === "ready")).toHaveLength(2);
});

/** A scale-down whose delete Bunny accepts uncertainly but never carries out; the agent is gone. */
async function strandedDelete(f: Awaited<ReturnType<typeof fixture>>) {
  const [runner] = await poolOf(f, 1);
  f.behaviour.remove = (appId) => {
    for (const registration of f.registrations)
      if (registration.bunnyAppId === appId)
        registration.connectionState = "disconnected";
    return Promise.reject(
      new ProviderWriteError("unavailable", undefined, { uncertain: true }),
    );
  };
  const id = await f.submit("pool-a", "scale", { runners: 0 });
  return { runner: runner!, id };
}

async function runUntil(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
  until: number,
  each: (outcome: string) => void = () => {},
) {
  const outcomes: string[] = [];
  for (let step = 0; step < 1000 && f.now < until; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    each(result.outcome);
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  return outcomes;
}

test("a stranded replacement waits for its successor to recover before resending the delete", async () => {
  const f = await fixture();
  const [original] = await poolOf(f, 1);
  if (!original?.appId) throw new Error("no original");
  const op = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: original.id },
    original.id,
  );
  await run(f, op, true, 10, "registered");
  const successor = f.registrations.find(
    (r) => r.bunnyAppId !== original.appId,
  );
  if (!successor) throw new Error("no successor");
  const remove = f.behaviour.remove;
  f.behaviour.remove = async () => {
    f.behaviour.remove = remove;
    for (const r of f.registrations)
      if (r.bunnyAppId === original.appId) r.connectionState = "disconnected";
    f.agentState(successor.id).paused = true;
    throw new ProviderWriteError("unavailable", undefined, { uncertain: true });
  };
  await runUntil(f, op, f.now + 6 * 3_600_000);
  expect(f.calls.remove).toEqual([original.appId]);
  f.agentState(successor.id).paused = false;
  expireSuccessorAtLease(f, op, "delete-resend-proposed", successor.id);
  expect((await advance(f.deps, op)).outcome).toBe("delete-resend-withheld");
  expect(f.calls.remove).toEqual([original.appId]);
  // A withheld resend must not start another two-hour settlement window.
  f.agentState(successor.id).paused = false;
  expect(await runUntil(f, op, f.now + 120_000)).toContain("delete-resent");
});

test("a stranded delete isn't resent to an app that no longer matches its binding, or without the initiator's grant", async () => {
  const renamed = await fixture();
  const one = await strandedDelete(renamed);
  const outcomes = await runUntil(
    renamed,
    one.id,
    renamed.now + 6 * 3_600_000,
    (outcome) => {
      if (outcome === "delete-app-sent")
        renamed.apps.find(({ id }) => id === one.runner.appId)!.name =
          "someone-elses-app";
    },
  );
  expect(outcomes).not.toContain("delete-resent");
  expect(renamed.calls.remove).toEqual([one.runner.appId!]);

  // Bunny replaced the pod but kept the app's ID, name and image.
  const repodded = await fixture();
  const pod = await strandedDelete(repodded);
  const getOverview = repodded.deps.bunny.getOverview;
  let replaced = false;
  repodded.deps.bunny.getOverview = async (appId) => {
    const overview = await getOverview(appId);
    return replaced
      ? {
          ...overview,
          regions: [
            {
              region: "DE",
              pods: [{ ...overview.regions[0]!.pods[0]!, name: "pod-new" }],
            },
          ],
        }
      : overview;
  };
  expect(
    await runUntil(
      repodded,
      pod.id,
      repodded.now + 6 * 3_600_000,
      (outcome) => {
        if (outcome === "delete-app-sent") replaced = true;
      },
    ),
  ).not.toContain("delete-resent");
  expect(repodded.calls.remove).toEqual([pod.runner.appId!]);

  // A half-done delete left the app with no pods and no running instance: still the bound app, so it is resent.
  const podless = await fixture();
  const bare = await strandedDelete(podless);
  const overview = podless.deps.bunny.getOverview;
  let emptied = false;
  podless.deps.bunny.getOverview = async (appId) => {
    const value = await overview(appId);
    return emptied
      ? { ...value, activeInstances: 0, regions: [{ region: "DE", pods: [] }] }
      : value;
  };
  expect(
    await runUntil(podless, bare.id, podless.now + 6 * 3_600_000, (outcome) => {
      if (outcome === "delete-app-sent") emptied = true;
    }),
  ).toContain("delete-resent");

  // No pod listed but an instance counted: it could be a replacement not yet listed, so nothing is resent.
  const counted = await fixture();
  const unlisted = await strandedDelete(counted);
  const countedOverview = counted.deps.bunny.getOverview;
  let listedNone = false;
  counted.deps.bunny.getOverview = async (appId) => {
    const value = await countedOverview(appId);
    return listedNone
      ? { ...value, activeInstances: 1, regions: [{ region: "DE", pods: [] }] }
      : value;
  };
  expect(
    await runUntil(
      counted,
      unlisted.id,
      counted.now + 6 * 3_600_000,
      (outcome) => {
        if (outcome === "delete-app-sent") listedNone = true;
      },
    ),
  ).not.toContain("delete-resent");
  expect(counted.calls.remove).toEqual([unlisted.runner.appId!]);

  const revoked = await fixture();
  const two = await strandedDelete(revoked);
  // The initiator loses the pool once the first delete has gone out.
  expect(
    await runUntil(revoked, two.id, revoked.now + 6 * 3_600_000, (outcome) => {
      if (outcome === "delete-app-sent") revoked.deps.authorized = () => false;
    }),
  ).not.toContain("delete-resent");
  expect(revoked.calls.remove).toEqual([two.runner.appId!]);
});

const cacheSidecar = {
  name: "cache-proxy",
  registryId: "4821",
  image: {
    namespace: "library",
    name: "redis",
    tag: "7",
    digest: `sha256:${"d".repeat(64)}`,
  },
  cpuMillis: 250,
  memoryMiB: 256,
};

/**
 * Save a sidecar for pool-a and have Bunny report each app with the named containers, all deployed and
 * ready. Runner containers copy the app's image and the cache uses its own pin.
 */
async function sidecarPool(
  f: Awaited<ReturnType<typeof fixture>>,
  names: () => string[] = () => ["runner", cacheSidecar.name],
) {
  expect(
    await setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision: poolRevision(f),
      actor: "fixture-actor",
      now: f.now,
      extraContainers: [cacheSidecar],
    }),
  ).toBe("saved");
  const { getApp, getOverview } = f.deps.bunny;
  f.deps.bunny.getApp = async (appId) => {
    const app = await getApp(appId);
    const [runner] = app.containers;
    return {
      ...app,
      containers: names().map((name, index) =>
        name !== cacheSidecar.name && runner
          ? {
              id: `container-${index}`,
              name,
              image: runner.image,
              imageDigest: runner.imageDigest,
            }
          : {
              id: `container-${index}`,
              name,
              image: "library/redis:7",
              imageDigest: cacheSidecar.image.digest,
            },
      ),
    };
  };
  f.deps.bunny.getOverview = async (appId) => {
    const overview = await getOverview(appId);
    for (const pod of overview.regions.flatMap(({ pods }) => pods))
      pod.containers = names().map((name) => ({
        id: name,
        name,
        status: "Running",
        ready: true,
        restarts: 0,
        exitCode: null,
      }));
    return overview;
  };
}

test.each(["startup", "late scale"] as const)(
  "%s verifies packed runner slots, every replica and the sidecar pins",
  async (mode) => {
    const f = await fixture({ poolCeiling: 4 });
    await sidecarPool(f, () => ["runner-1", "runner-2", cacheSidecar.name]);
    const id = await f.submit("pool-a", "scale", {
      runners: 4,
      packing: [
        { appIndex: 1, role: "primary", containersPerPod: 2, replicas: 2 },
      ],
    });
    expect((await advance(f.deps, id)).outcome).toBe("created");
    const appId = f.runners()[0]?.appId;
    if (!appId) throw new Error("missing packed app");
    const overview = await f.deps.bunny.getOverview(appId);
    const pods = overview.regions[0]?.pods;
    const first = pods?.[0];
    const second = pods?.[1];
    if (!first || !second || !pods) throw new Error("missing replicas");
    f.deps.bunny.getOverview = async () => overview;
    for (const pod of pods)
      for (const slot of [1, 2])
        f.register(appId, { bunnyPodId: pod.name, name: `pool-a-01-c${slot}` });
    if (mode === "late scale") {
      f.advanceTime(15 * 60_000);
      expect((await advance(f.deps, id)).outcome).toBe("registration-timeout");
    }
    const verify = async () => {
      f.advanceTime(15_000);
      if (mode === "startup") await advance(f.deps, id);
      else await runPass({ ...f.deps, store: f.store });
      return f.runners()[0]?.state;
    };
    const last = f.registrations.at(-1);
    const cache = second.containers.at(-1);
    if (!last || !cache) throw new Error("missing replica");
    pods.pop();
    expect(await verify()).toBe("starting");
    pods.push(second);
    last.bunnyPodId = first.name;
    expect(await verify()).toBe("starting");
    last.bunnyPodId = second.name;
    last.name = "pool-a-01-c1";
    expect(await verify()).toBe("starting");
    last.name = "pool-a-01-c2";
    const agentId = last.id;
    last.id = f.registrations[0]?.id ?? "";
    expect(await verify()).toBe("starting");
    last.id = agentId;
    cache.ready = false;
    expect(await verify()).toBe("starting");
    cache.ready = true;
    if (mode === "late scale") {
      const app = await f.deps.bunny.getApp(appId);
      const sidecar = app.containers.at(-1);
      if (!sidecar) throw new Error("missing app template");
      f.deps.bunny.getApp = async () => {
        throw new ProviderError("unavailable");
      };
      expect(await verify()).toBe("starting");
      f.deps.bunny.getApp = async () => ({ ...app, name: "another-app" });
      expect(await verify()).toBe("starting");
      // A valid single-runner template is still the wrong shape for these packed pods.
      f.deps.bunny.getApp = async () => ({
        ...app,
        containers: [
          { ...sidecar, name: "runner", imageDigest: digest },
          sidecar,
        ],
      });
      expect(await verify()).toBe("starting");
      f.deps.bunny.getApp = async () => app;
      sidecar.imageDigest = digest;
      expect(await verify()).toBe("starting");
      sidecar.imageDigest = cacheSidecar.image.digest;
      expect(
        await setPoolConfiguration(f.store, {
          poolId: "pool-a",
          revision: poolRevision(f),
          actor: "fixture-actor",
          now: f.now,
          extraContainers: [
            { ...cacheSidecar, image: { ...cacheSidecar.image, digest } },
          ],
        }),
      ).toBe("saved");
    }
    expect(await verify()).toBe("ready");
  },
);

async function rollsOutSidecarRunner(poolCeiling: number) {
  const f = await fixture({ poolCeiling });
  await sidecarPool(f);
  const [original] = await poolOf(f, 1);
  if (!original?.appId) throw new Error("The pool has no runner app");
  expect(
    await setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision: poolRevision(f),
      actor: "fixture-actor",
      now: f.now,
      region: "UK",
    }),
  ).toBe("saved");
  const id = await store_submit_system(f, original.id, {
    steady: 1,
    configRevision: 2,
    retireFirst: true,
  });
  const outcomes = await run(f, id, true, 80);
  expect(outcomes[0]).toBe(
    poolCeiling > 1 ? "replacement-first" : "retirement-started",
  );
  expect(outcomes).not.toContain("retirement-identity-invalid");
  expect(outcomes.at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([original.appId]);
  expect(
    f.observe
      .query(
        "SELECT config_revision AS revision FROM runners WHERE state = 'ready'",
      )
      .all(),
  ).toEqual([{ revision: 2 }]);
}

test("a config rollout retires a single-runner app with a sidecar, creating first with room or retiring first at the ceiling", async () => {
  await rollsOutSidecarRunner(3);
  await rollsOutSidecarRunner(1);
});

test("scaling down retires a single-runner app with a sidecar", async () => {
  const f = await fixture();
  await sidecarPool(f);
  const ready = await poolOf(f, 2);
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  const outcomes = await run(f, id, false, 60);
  expect(outcomes).toContain("retired");
  expect(outcomes.at(-1)).toBe("done");
  expect(f.calls.remove).toHaveLength(1);
  expect(ready.map(({ appId }) => appId)).toContain(f.calls.remove[0] ?? "");
});

test("a stranded delete of a single-runner app with a sidecar is read back and resent only while its runner container still matches", async () => {
  const kept = await fixture();
  await sidecarPool(kept);
  const one = await strandedDelete(kept);
  expect(await runUntil(kept, one.id, kept.now + 6 * 3_600_000)).toContain(
    "delete-resent",
  );
  expect(kept.calls.remove.length).toBeGreaterThan(1);
  expect([...new Set(kept.calls.remove)]).toEqual([one.runner.appId ?? ""]);

  // A second runner container appears once the first delete is out: the app no longer matches its binding.
  const names = ["runner", cacheSidecar.name];
  const changed = await fixture();
  await sidecarPool(changed, () => names);
  const two = await strandedDelete(changed);
  expect(
    await runUntil(changed, two.id, changed.now + 6 * 3_600_000, (outcome) => {
      if (outcome === "delete-app-sent") names.push("runner");
    }),
  ).not.toContain("delete-resent");
  expect(changed.calls.remove).toEqual([two.runner.appId ?? ""]);
});

async function refusesRunnerContainers(shape: string[]) {
  const f = await fixture({ poolCeiling: 1 });
  let names = ["runner", cacheSidecar.name];
  await sidecarPool(f, () => names);
  const [runner] = await poolOf(f, 1);
  if (!runner) throw new Error("The pool has no runner");
  names = shape;
  const id = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner.id },
    runner.id,
  );
  expect(await run(f, id, true, 20)).toEqual(["retirement-identity-invalid"]);
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.remove).toEqual([]);
}

test("retirement still refuses an app without exactly one runner container", async () => {
  await refusesRunnerContainers(["runner", "runner", cacheSidecar.name]);
  await refusesRunnerContainers(["runner", "runner-2"]);
  await refusesRunnerContainers([cacheSidecar.name, "metrics"]);
});

test("after a resend the app gets a fresh settle window before a reconnected agent counts as kept", async () => {
  const f = await fixture();
  const { runner, id } = await strandedDelete(f);
  let resentAt = 0;
  const outcomes = await runUntil(f, id, f.now + 4 * 3_600_000, (outcome) => {
    if (outcome !== "delete-resent") return;
    resentAt = f.now;
    // Bunny accepted the resend asynchronously; the agent reconnects a minute later.
    f.registrations.find(
      ({ bunnyAppId }) => bunnyAppId === runner.appId,
    )!.connectionState = "connected";
  });
  expect(outcomes).toContain("delete-resent");
  const kept = outcomes.indexOf("retirement-expired");
  // Not kept until the window from the resend has passed.
  expect(kept === -1 || f.now >= resentAt + 2 * 3_600_000).toBe(true);
  expect(f.runners()[0]!.state).not.toBe("ready");
});

test("a stranded delete is not resent after the stored runner no longer owns the planned name", async () => {
  const f = await fixture();
  const { runner, id } = await strandedDelete(f);
  const outcomes = await runUntil(f, id, f.now + 6 * 3_600_000, (outcome) => {
    if (outcome === "delete-app-sent") {
      expect(
        f.observe
          .query(
            "UPDATE runners SET planned_name = 'different-name' WHERE runner_id = ?",
          )
          .run(runner.id).changes,
      ).toBe(1);
    }
  });
  expect(outcomes).toContain("delete-ownership-unconfirmed");
  expect(f.calls.remove).toEqual([runner.appId!]);
});

/** Store a fleet budget and the usage the control loop last evaluated it with. */
function blockFleetGrowth(f: Awaited<ReturnType<typeof fixture>>) {
  return fleetBudget(f, {
    limit: 1_000_000,
    spend: 2_000_000,
    allowance: 0,
    hold: {
      mode: "block",
      latchedAtMs: f.now,
      periodStartMs: utcBudgetPeriod(f.now).startMs,
      policyRevision: 1,
      reason: "exhausted",
      spendMicrodollars: 2_000_000,
      coveredThroughMs: f.now,
    },
  });
}

const shutdownHold = (now: number) => ({
  mode: "shutdown",
  latchedAtMs: now,
  periodStartMs: utcBudgetPeriod(now).startMs,
  policyRevision: 1,
  reason: "exhausted",
  spendMicrodollars: 1,
  coveredThroughMs: now,
});

function triggerBudgetShutdown(f: Awaited<ReturnType<typeof fixture>>) {
  return fleetBudget(f, {
    limit: 1,
    spend: 2,
    allowance: 0,
    hold: shutdownHold(f.now),
  });
}

async function fleetBudget(
  f: Awaited<ReturnType<typeof fixture>>,
  options: { limit: number; spend: number; allowance: number; hold?: object },
) {
  await setBudgetPolicy(f.store, {
    scope: { kind: "fleet", id: "*" },
    expectedRevision: 0,
    mode: "block",
    limitMicrodollars: options.limit,
    reserveMicrodollars: 0,
    warningMicrodollars: null,
    runnerAllowanceMicrodollars: options.allowance,
    actorId: "1234",
    now: f.now,
  });
  const usage = {
    periodStartMs: utcBudgetPeriod(f.now).startMs,
    coveredThroughMs: f.now,
    spendMicrodollars: options.spend,
    complete: true,
    source: "validated-estimate",
  };
  f.observe.run(
    `INSERT INTO budget_state (scope_kind, scope_id, hold_json, hold_generation, usage_json, evaluated_at, version)
    VALUES ('fleet', '*', ?, ?, ?, ?, 1) ON CONFLICT (scope_kind, scope_id) DO UPDATE SET hold_json = excluded.hold_json,
      hold_generation = excluded.hold_generation, usage_json = excluded.usage_json, version = version + 1`,
    [
      options.hold ? JSON.stringify(options.hold) : null,
      options.hold ? 1 : 0,
      JSON.stringify(usage),
      f.now,
    ],
  );
}

test("a budget hold defers a scale-up before anything is created", async () => {
  const f = await fixture();
  await blockFleetGrowth(f);
  expect(
    await run(f, await f.submit("pool-a", "scale", { runners: 1 })),
  ).toEqual(["budget-hold"]);
  expect(f.calls.create).toEqual([]);
});

test("each new runner reserves its allowance, and the next one waits when the headroom is spent", async () => {
  const f = await fixture();
  // $1 limit, $0.50 spent, $0.30 per runner: room for one runner, not two.
  await fleetBudget(f, {
    limit: 1_000_000,
    spend: 500_000,
    allowance: 300_000,
  });
  const outcomes = await run(
    f,
    await f.submit("pool-a", "scale", { runners: 2 }),
  );
  expect(f.calls.create).toHaveLength(1);
  expect(outcomes.at(-1)).toBe("budget-insufficient-headroom");
  expect(
    f.observe
      .query(
        "SELECT scope_kind AS kind, allowance_microdollars AS allowance FROM capacity_reservations ORDER BY scope_kind",
      )
      .all(),
  ).toEqual([
    { kind: "fleet", allowance: 300_000 },
    { kind: "pool", allowance: 300_000 },
  ]);
});

test("stale usage under an enforcing budget defers a scale-up", async () => {
  const f = await fixture();
  await fleetBudget(f, { limit: 10_000_000, spend: 0, allowance: 0 });
  f.advanceTime(21 * 60_000);
  expect(
    await run(f, await f.submit("pool-a", "scale", { runners: 1 })),
  ).toEqual(["budget-usage-unavailable"]);
});

test("a budget evaluation that lands between the read and the intent re-admits at once instead of waiting a poll", async () => {
  const f = await fixture();
  await fleetBudget(f, { limit: 100_000_000, spend: 0, allowance: 300_000 });
  const runBatch = f.store.runBatch.bind(f.store);
  let bumps = 1;
  f.deps.store = {
    runBatch: async (statements) => {
      // The control loop records an evaluation right after the engine read the budgets.
      const rows = await runBatch(statements);
      if (
        bumps > 0 &&
        statements.some(({ sql }) => sql.includes("FROM budget_policy"))
      ) {
        bumps--;
        f.observe.run("UPDATE budget_state SET version = version + 1");
      }
      return rows;
    },
  };
  const operation = await f.submit("pool-a", "scale", { runners: 1 });
  const first = await advance(f.deps, operation);
  expect(first.outcome).not.toBe("budget-changed");
  expect(f.runners()).toHaveLength(1);
  expect(
    f.observe
      .query(
        "SELECT scope_kind AS kind, instances FROM capacity_reservations ORDER BY scope_kind",
      )
      .all(),
  ).toEqual([
    { kind: "fleet", instances: 1 },
    { kind: "pool", instances: 1 },
  ]);
});

test("a create retried after a refusal reserves one allowance, not one per attempt", async () => {
  const f = await fixture();
  await fleetBudget(f, { limit: 100_000_000, spend: 0, allowance: 300_000 });
  const create = f.behaviour.create;
  let refusals = 2;
  f.behaviour.create = (request) =>
    refusals-- > 0
      ? Promise.reject(
          new ProviderWriteError("rate-limited", 429, { uncertain: false }),
        )
      : create(request);
  expect(
    (
      await run(f, await f.submit("pool-a", "scale", { runners: 1 }), true, 40)
    ).at(-1),
  ).toBe("done");
  expect(
    f.observe
      .query(
        "SELECT scope_kind AS kind, instances, allowance_microdollars AS allowance FROM capacity_reservations ORDER BY scope_kind",
      )
      .all(),
  ).toEqual([
    { kind: "fleet", instances: 1, allowance: 300_000 },
    { kind: "pool", instances: 1, allowance: 300_000 },
  ]);
});

test("a hold latched after the create intent withholds the call and frees the slot", async () => {
  const f = await fixture();
  await fleetBudget(f, { limit: 100_000_000, spend: 0, allowance: 0 });
  const runBatch = f.deps.store.runBatch.bind(f.deps.store);
  f.deps.store = Object.assign(Object.create(null), f.deps.store, {
    runBatch: async (statements: Parameters<typeof runBatch>[0]) => {
      const rows = await runBatch(statements);
      // The control loop latches a shutdown hold right after the intent commits.
      if (statements.some(({ sql }) => sql.includes("INSERT INTO runners"))) {
        f.observe.run(
          `UPDATE budget_state SET version = version + 1, hold_generation = 1, hold_json = ?`,
          [
            JSON.stringify({
              mode: "shutdown",
              latchedAtMs: f.now,
              periodStartMs: utcBudgetPeriod(f.now).startMs,
              policyRevision: 1,
              reason: "exhausted",
              spendMicrodollars: 1,
              coveredThroughMs: f.now,
            }),
          ],
        );
      }
      return rows;
    },
  });
  expect(
    await run(f, await f.submit("pool-a", "scale", { runners: 1 })),
  ).toEqual(["budget-hold"]);
  expect(f.calls.create).toEqual([]);
  expect(f.runners().map(({ state }) => state)).toEqual(["deleted"]);
});

test("a fleet stop saved during create dispatch withholds the call and releases its reservation", async () => {
  const f = await fixture();
  await fleetBudget(f, { limit: 100_000_000, spend: 0, allowance: 300_000 });
  const runBatch = f.store.runBatch.bind(f.store);
  f.deps.store = {
    runBatch: async (statements) => {
      const rows = await runBatch(statements);
      if (statements.some(({ args }) => args?.$outcome === "create-dispatch")) {
        expect(
          await applyFleetMaintenance(
            f.store,
            "stop",
            f.store.listPools("*"),
            "1234",
            f.now,
          ),
        ).toBe("saved");
      }
      return rows;
    },
  };
  const create = await f.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(f.deps, create)).outcome).toBe("fleet-stopped");
  expect(f.calls.create).toEqual([]);
  expect(f.runners().map(({ state }) => state)).toEqual(["deleted"]);
  expect(
    f.observe.query("SELECT operation_id FROM capacity_reservations").all(),
  ).toEqual([]);
});

test("a budget shutdown drains a known runner while a lost create is still fenced", async () => {
  const f = await fixture();
  const [known] = await poolOf(f, 1);
  const listApps = f.deps.bunny.listApps;
  f.deps.bunny.listApps = async () =>
    (await listApps()).filter(({ id }) => id !== "app-late");
  f.behaviour.create = async ({ name }) => {
    f.apps.push({ id: "app-late", name, status: "active" });
    throw new ProviderWriteError("unavailable", undefined, { uncertain: true });
  };
  const create = await f.submit("pool-a", "scale", { runners: 2 });
  expect((await advance(f.deps, create)).outcome).toBe(
    "create-uncertain-unavailable",
  );
  f.advanceTime(120_000);
  expect((await advance(f.deps, create)).outcome).toBe("create-unconfirmed");
  await triggerBudgetShutdown(f);

  const [recovery] = await runPass({ ...f.deps, store: f.store });
  expect(recovery).toMatchObject({ poolId: "pool-a", outcome: "submitted" });
  expect((await run(f, recovery!.operationId!, true, 80)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([known!.appId!]);
  expect(await f.view(create)).toMatchObject({
    phase: "needs_attention",
    uncertain: true,
  });

  f.deps.bunny.listApps = listApps;
  expect((await advance(f.deps, create)).outcome).toBe("app-found");
  f.advanceTime(60_000);
  expect((await advance(f.deps, create)).outcome).toBe("resolved");
  f.register("app-late");
  const [shutdown] = await runPass({ ...f.deps, store: f.store });
  expect(shutdown?.outcome).toBe("submitted");
  expect((await run(f, shutdown!.operationId!, true, 80)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([known!.appId!, "app-late"]);
  expect(f.calls.create).toHaveLength(2);
});

test.each(["active", "cleared before dispatch"] as const)(
  "fleet-stop recovery keeps a lost create fenced with the stop %s",
  async (stop) => {
    const f = await fixture();
    const [idle, busy] = await poolOf(f, 2);
    f.agentState(f.registrations[1]!.id).busy = true;
    f.behaviour.create = async () => {
      throw new ProviderWriteError("unavailable", undefined, {
        uncertain: true,
      });
    };
    const create = await f.submit("pool-a", "scale", { runners: 3 });
    expect((await advance(f.deps, create)).outcome).toBe(
      "create-uncertain-unavailable",
    );
    f.advanceTime(120_000);
    expect((await advance(f.deps, create)).outcome).toBe("create-unconfirmed");
    expect(
      await applyFleetMaintenance(
        f.store,
        "stop",
        f.store.listPools("*"),
        "1234",
        f.now,
      ),
    ).toBe("saved");

    const [recovery] = await runPass({ ...f.deps, store: f.store });
    expect(recovery?.outcome).toBe("submitted");
    expect(
      f.observe
        .query(
          "SELECT runner_id, reason, affects_capacity FROM operations WHERE id = ?",
        )
        .get(recovery!.operationId!),
    ).toEqual({
      runner_id: idle!.id,
      reason: "fleet-stop-recovery",
      affects_capacity: 0,
    });
    if (stop === "cleared before dispatch") {
      const runBatch = f.store.runBatch.bind(f.store);
      f.deps.store = {
        runBatch: async (statements) => {
          const rows = await runBatch(statements);
          if (
            statements.some(
              ({ args }) => args?.$outcome === "pause-agent-proposed",
            )
          ) {
            f.observe.run(
              "UPDATE pools SET override_kind = NULL, stop_reason = NULL, stop_intent_at = NULL WHERE pool_id = 'pool-a'",
            );
          }
          return rows;
        },
      };
    }
    const outcomes = await run(f, recovery!.operationId!, true, 80);
    if (stop === "active") {
      expect(outcomes.at(-1)).toBe("done");
      expect(f.calls.remove).toEqual([idle!.appId!]);
      expect((await runPass({ ...f.deps, store: f.store }))[0]?.outcome).toBe(
        "operation-active",
      );
    } else {
      expect(outcomes).toContain("superseded");
      expect(f.calls.pause).toEqual([]);
      expect(f.calls.remove).toEqual([]);
    }
    expect(f.runners().find(({ id }) => id === busy!.id)?.state).toBe("ready");
    expect(f.agentState(f.registrations[1]!.id).paused).toBe(false);
    expect(await f.view(create)).toMatchObject({
      phase: "needs_attention",
      uncertain: true,
    });
  },
);

test.each(["dedicated", "previously shared"] as const)(
  "budget shutdown ignores a fleet stop's %s retry history",
  async (history) => {
    const f = await fixture();
    const [runner] = await poolOf(f, 1);
    f.behaviour.create = async () => {
      throw new ProviderWriteError("unavailable", undefined, {
        uncertain: true,
      });
    };
    const create = await f.submit("pool-a", "scale", { runners: 2 });
    expect((await advance(f.deps, create)).outcome).toBe(
      "create-uncertain-unavailable",
    );
    f.advanceTime(120_000);
    expect((await advance(f.deps, create)).outcome).toBe("create-unconfirmed");
    expect(
      await applyFleetMaintenance(
        f.store,
        "stop",
        f.store.listPools("*"),
        "1234",
        f.now,
      ),
    ).toBe("saved");

    const [fleetStop] = await runPass({ ...f.deps, store: f.store });
    expect(fleetStop?.outcome).toBe("submitted");
    const agent = f.agentState(f.registrations[0]!.id);
    agent.busy = true;
    expect((await run(f, fleetStop!.operationId!)).at(-1)).toBe(
      "retirement-activity-changed",
    );
    expect(agent.paused).toBe(false);
    if (history === "previously shared") {
      const oldIntent = `shutdown-recovery:${runner!.id}`;
      const oldKey = `loop:${oldIntent}:1`;
      f.observe.run(
        "UPDATE operations SET intent_id = ?, request_key = ?, request_hash = ? WHERE id = ?",
        [oldIntent, oldKey, oldKey, fleetStop!.operationId!],
      );
    }

    await triggerBudgetShutdown(f);
    const [shutdown] = await runPass({ ...f.deps, store: f.store });
    expect(shutdown?.outcome).toBe("submitted");
    expect(
      f.observe
        .query("SELECT runner_id, intent_id FROM operations WHERE id = ?")
        .get(shutdown!.operationId!),
    ).toEqual({
      runner_id: runner!.id,
      intent_id: `shutdown-recovery:${runner!.id}`,
    });
    expect((await advance(f.deps, shutdown!.operationId!)).outcome).toBe(
      "retirement-started",
    );
    expect((await advance(f.deps, shutdown!.operationId!)).outcome).toBe(
      "pause-agent-sent",
    );
    expect(agent.paused).toBe(true);
    expect(await f.view(create)).toMatchObject({
      phase: "needs_attention",
      uncertain: true,
    });
  },
);

test.each([
  "untried idle",
  "recovered idle",
  "busy fallback",
  "busy amid idle retries",
  "recovered idle amid busy drain",
] as const)(
  "ambiguous-create shutdown selects the %s runner without dropping the create fence",
  async (scenario) => {
    const atCutoff =
      scenario === "busy amid idle retries" ||
      scenario === "recovered idle amid busy drain";
    const idleCount = atCutoff ? 65 : 5;
    const ceiling = idleCount + 2;
    const f = await fixture({
      poolCeiling: ceiling,
      fleetCeiling: ceiling,
      quota: ceiling + 1,
    });
    const fill = await f.submit("pool-a", "scale", { runners: ceiling - 1 });
    expect((await run(f, fill, true, ceiling * 5)).at(-1)).toBe("done");
    const ready = f.runners();
    const unavailable = new Set(
      ready.slice(0, idleCount).map(({ appId }) => appId),
    );
    const healthy = ready[idleCount]!;
    if (scenario !== "untried idle")
      f.agentState(f.registrations[idleCount]!.id).busy = true;
    f.behaviour.create = async () => {
      throw new ProviderWriteError("unavailable", undefined, {
        uncertain: true,
      });
    };
    const create = await f.submit("pool-a", "scale", { runners: ceiling });
    await advance(f.deps, create);
    f.advanceTime(120_000);
    expect((await advance(f.deps, create)).outcome).toBe("create-unconfirmed");
    await triggerBudgetShutdown(f);
    const overview = f.deps.bunny.getOverview;
    f.deps.bunny.getOverview = async (appId) => {
      if (unavailable.has(appId)) throw new ProviderError("unavailable");
      return overview(appId);
    };
    for (let pass = 0; pass < unavailable.size; pass++) {
      const [recovery] = await runPass({ ...f.deps, store: f.store });
      expect(await run(f, recovery!.operationId!)).toEqual([
        "retirement-identity-unknown",
      ]);
      if (scenario !== "busy fallback" || pass < unavailable.size - 1)
        f.advanceTime(60_000);
    }
    const recovered = ready[0]!;
    if (scenario === "recovered idle") unavailable.delete(recovered.appId);
    if (atCutoff) {
      for (let retry = 0; retry < 6; retry++) {
        const [failed] = await runPass({ ...f.deps, store: f.store });
        expect(await run(f, failed!.operationId!)).toEqual([
          "retirement-identity-unknown",
        ]);
        f.advanceTime(60_000);
      }
    }
    const recoveredAtCutoff = ready[6];
    if (scenario === "recovered idle amid busy drain")
      unavailable.delete(recoveredAtCutoff!.appId);
    const [recovery] = await runPass({ ...f.deps, store: f.store });
    if (scenario === "busy fallback" || atCutoff) {
      expect((await advance(f.deps, recovery!.operationId!)).outcome).toBe(
        "retirement-started",
      );
      expect((await advance(f.deps, recovery!.operationId!)).outcome).toBe(
        "pause-agent-sent",
      );
      expect(f.calls.remove).toEqual([]);
      if (scenario === "recovered idle amid busy drain") {
        f.advanceTime(15_000);
        let busyDrain = await advance(f.deps, recovery!.operationId!);
        for (
          let step = 0;
          step < 8 &&
          busyDrain.outcome !== "drain-job-running" &&
          busyDrain.nextAt !== null;
          step++
        ) {
          f.advanceTime(Math.max(0, busyDrain.nextAt - f.now));
          busyDrain = await advance(f.deps, recovery!.operationId!);
        }
        expect(busyDrain.outcome).toBe("drain-job-running");
        const [idle] = await runPass({ ...f.deps, store: f.store });
        expect(idle?.outcome).toBe("submitted");
        expect((await run(f, idle!.operationId!, true, 80)).at(-1)).toBe(
          "done",
        );
        expect(f.calls.remove).toEqual([recoveredAtCutoff!.appId!]);
        expect(f.agentState(f.registrations[idleCount]!.id)).toMatchObject({
          busy: true,
          paused: true,
        });
      }
    } else {
      expect((await run(f, recovery!.operationId!, true, 80)).at(-1)).toBe(
        "done",
      );
      expect(f.calls.remove).toEqual([
        scenario === "recovered idle" ? recovered.appId! : healthy.appId!,
      ]);
    }
    expect(await f.view(create)).toMatchObject({ uncertain: true });
  },
);

test("a budget shutdown retires nothing once its hold is gone, and pauses a busy runner while its hold stands", async () => {
  const released = await fixture();
  await poolOf(released, 1);
  expect(
    await run(
      released,
      await released.submit("pool-a", "scale", { runners: 0, shutdown: true }),
    ),
  ).toEqual(["budget-shutdown-released"]);
  expect(released.calls.pause).toEqual([]);

  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  await triggerBudgetShutdown(f);
  // The only runner is busy: a shutdown pauses it so it takes no new job, and waits for its job.
  f.agentState(f.registrations[0]!.id).busy = true;
  const id = await f.submit("pool-a", "scale", { runners: 0, shutdown: true });
  const outcomes: string[] = [];
  for (let step = 0; step < 60; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    if (
      outcomes.filter((outcome) => outcome === "drain-job-running").length === 2
    )
      f.agentState(f.registrations[0]!.id).busy = false;
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(f.calls.pause).toHaveLength(1);
  expect(outcomes).toContain("drain-job-running");
  expect(outcomes.at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([runner!.appId!]);
});

test("a policy-less pool turned off drains its running job and reaches zero", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  const agent = f.agentState(f.registrations[0]!.id);
  agent.busy = true;
  expect(
    await setPoolPower(
      f.store,
      "pool-a",
      f.store.listPools("*")[0]!.revision,
      true,
      "1234",
      f.now,
    ),
  ).toMatchObject({ outcome: "saved" });
  const [drain] = await runPass({ ...f.deps, store: f.store });
  expect(drain).toMatchObject({
    poolId: "pool-a",
    outcome: "submitted",
    target: 0,
  });
  let waitedForJob = false;
  for (let step = 0; step < 40; step++) {
    const result = await advance(f.deps, drain!.operationId!);
    if (result.outcome === "drain-job-running") {
      waitedForJob = true;
      expect(agent.paused).toBe(true);
      expect(f.calls.remove).toEqual([]);
      agent.busy = false;
    }
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(waitedForJob).toBe(true);
  expect(f.calls.remove).toEqual([runner!.appId!]);
  expect(f.store.listPools("*")[0]).toMatchObject({
    powerOff: true,
    runners: [],
  });
  expect(f.apps.map(({ id }) => id)).toEqual(["unmanaged"]);
});

test.each([true, false])(
  "turning a pool off at create dispatch fences an unsent create (leave off: %s)",
  async (leaveOff) => {
    const f = await fixture();
    const runBatch = f.store.runBatch.bind(f.store);
    f.deps.store = {
      runBatch: async (statements) => {
        const rows = await runBatch(statements);
        if (
          statements.some(({ args }) => args?.$outcome === "create-dispatch")
        ) {
          const revision = f.store.listPools("*")[0]!.revision;
          expect(
            await setPoolPower(
              f.store,
              "pool-a",
              revision,
              true,
              "1234",
              f.now,
            ),
          ).toMatchObject({ outcome: "saved" });
          if (!leaveOff)
            expect(
              await setPoolPower(
                f.store,
                "pool-a",
                revision + 1,
                false,
                "1234",
                f.now,
              ),
            ).toMatchObject({ outcome: "saved" });
        }
        return rows;
      },
    };
    const create = await f.submit("pool-a", "scale", { runners: 1 });
    expect((await advance(f.deps, create)).outcome).toBe(
      leaveOff ? "pool-off" : "deadline",
    );
    expect(f.calls.create).toEqual([]);
    expect(f.store.listPools("*")[0]!.runners).toEqual([]);
  },
);

test("turning a pool off drains known runners while an already-dispatched create is reconciled", async () => {
  const f = await fixture();
  const [known] = await poolOf(f, 1);
  const listApps = f.deps.bunny.listApps;
  f.deps.bunny.listApps = async () =>
    (await listApps()).filter(({ id }) => id !== "app-late");
  f.behaviour.create = async ({ name }) => {
    f.apps.push({ id: "app-late", name, status: "active" });
    throw new ProviderWriteError("unavailable", undefined, { uncertain: true });
  };
  const create = await f.submit("pool-a", "scale", { runners: 2 });
  expect((await advance(f.deps, create)).outcome).toBe(
    "create-uncertain-unavailable",
  );
  expect(
    await setPoolPower(
      f.store,
      "pool-a",
      f.store.listPools("*")[0]!.revision,
      true,
      "1234",
      f.now,
    ),
  ).toMatchObject({ outcome: "saved" });
  f.advanceTime(120_000);
  expect((await advance(f.deps, create)).outcome).toBe("create-unconfirmed");
  const [firstDrain] = await runPass({ ...f.deps, store: f.store });
  expect((await run(f, firstDrain!.operationId!, true, 80)).at(-1)).toBe(
    "done",
  );
  expect(await f.view(create)).toMatchObject({ uncertain: true });
  expect(f.calls.remove).toEqual([known!.appId!]);

  f.deps.bunny.listApps = listApps;
  expect((await advance(f.deps, create)).outcome).toBe("app-found");
  f.advanceTime(60_000);
  expect((await advance(f.deps, create)).outcome).toBe("resolved");
  f.register("app-late");
  const [lastDrain] = await runPass({ ...f.deps, store: f.store });
  expect((await run(f, lastDrain!.operationId!, true, 80)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([known!.appId!, "app-late"]);
  expect(f.calls.create).toHaveLength(2);
  expect(f.store.listPools("*")[0]!.runners).toEqual([]);
});

test("a policy-less pool keeps verifying a recorded create across Off and On", async () => {
  const f = await fixture();
  const operation = await f.submit("pool-a", "scale", { runners: 2 });
  expect((await advance(f.deps, operation)).outcome).toBe("created");
  const [runner] = f.runners();
  expect(runner).toMatchObject({ appId: "app-1", state: "starting" });
  const power = (off: boolean) =>
    setPoolPower(
      f.store,
      "pool-a",
      f.store.listPools("*")[0]!.revision,
      off,
      "1234",
      f.now,
    );
  expect(await power(true)).toMatchObject({ outcome: "saved" });
  await advance(f.deps, operation);
  expect(await power(false)).toMatchObject({ outcome: "saved" });
  f.register(runner!.appId!);
  await run(f, operation, false);
  await runPass({ ...f.deps, store: f.store });
  expect(f.runners()[0]!.state).toBe("ready");
  expect(f.calls.create).toHaveLength(1);
  expect(f.calls.remove).toEqual([]);
});

test("a powered-off pool drains other runners while an app is registering", async () => {
  const f = await fixture();
  const [ready] = await poolOf(f, 1);
  const operation = await f.submit("pool-a", "scale", { runners: 2 });
  expect((await advance(f.deps, operation)).outcome).toBe("created");
  expect(
    await setPoolPower(
      f.store,
      "pool-a",
      f.store.listPools("*")[0]!.revision,
      true,
      "1234",
      f.now,
    ),
  ).toMatchObject({ outcome: "saved" });
  expect((await advance(f.deps, operation)).outcome).toBe(
    "registration-pending",
  );
  const [drain] = await runPass({ ...f.deps, store: f.store });
  expect(drain).toMatchObject({ outcome: "submitted" });
  expect(drain!.operationId).not.toBe(operation);
  expect((await run(f, drain!.operationId!, false, 80)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([ready!.appId!]);
  expect(f.runners().find(({ appId }) => appId === "app-2")?.state).toBe(
    "starting",
  );
  expect(await f.view(operation)).toMatchObject({ phase: "verify" });
});

test("an off pool drains a newly ready idle runner while the busy recovery waits", async () => {
  const f = await fixture();
  const [busyRunner] = await poolOf(f, 1);
  const busyAgent = f.agentState(f.registrations[0]!.id);
  busyAgent.busy = true;
  const operation = await f.submit("pool-a", "scale", { runners: 2 });
  expect((await advance(f.deps, operation)).outcome).toBe("created");
  expect(
    await setPoolPower(
      f.store,
      "pool-a",
      f.store.listPools("*")[0]!.revision,
      true,
      "1234",
      f.now,
    ),
  ).toMatchObject({ outcome: "saved" });
  const [busyDrain] = await runPass({ ...f.deps, store: f.store });
  expect(busyDrain).toMatchObject({ outcome: "submitted" });
  const busyId = busyDrain!.operationId!;
  const lane = f.observe.query(
    "SELECT json_extract(target_json, '$.recoveryLane') AS lane FROM operations WHERE id = ?",
  );
  expect(lane.get(busyId)).toEqual({ lane: "busy" });
  let result = await advance(f.deps, busyId);
  for (
    let step = 0;
    step < 20 &&
    result.nextAt !== null &&
    result.outcome !== "drain-job-running";
    step++
  ) {
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
    result = await advance(f.deps, busyId);
  }
  expect(result.outcome).toBe("drain-job-running");
  expect(busyAgent.paused).toBe(true);

  f.register("app-2");
  expect((await advance(f.deps, operation)).outcome).toBe("pool-off");
  expect(f.runners().find(({ appId }) => appId === "app-2")?.state).toBe(
    "ready",
  );
  const [idleDrain] = await runPass({ ...f.deps, store: f.store });
  expect(idleDrain).toMatchObject({ outcome: "submitted" });
  const idleId = idleDrain!.operationId!;
  expect(idleId).not.toBe(busyId);
  expect(lane.get(idleId)).toEqual({ lane: "idle" });
  expect((await runPass({ ...f.deps, store: f.store }))[0]).toMatchObject({
    outcome: "operation-active",
    operationId: idleId,
  });
  expect((await run(f, idleId, false, 80)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual(["app-2"]);
  expect(
    f.runners().find(({ appId }) => appId === busyRunner!.appId)?.state,
  ).toBe("draining");
  expect(busyAgent).toMatchObject({ busy: true, paused: true });
});

test("turning a pool on during a busy drain releases the pause without deleting the runner", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  const registration = f.registrations[0]!;
  const agent = f.agentState(registration.id);
  agent.busy = true;
  const power = (off: boolean) =>
    setPoolPower(
      f.store,
      "pool-a",
      f.store.listPools("*")[0]!.revision,
      off,
      "1234",
      f.now,
    );
  expect(await power(true)).toMatchObject({ outcome: "saved" });
  const [drain] = await runPass({ ...f.deps, store: f.store });
  const id = drain!.operationId!;
  let paused = false;
  for (let step = 0; step < 20; step++) {
    const result = await advance(f.deps, id);
    if (result.outcome === "drain-job-running") {
      paused = agent.paused;
      break;
    }
    expect(result.nextAt).not.toBeNull();
    if (result.nextAt! > f.now) f.advanceTime(result.nextAt! - f.now);
  }
  expect(paused).toBe(true);
  expect(await power(false)).toMatchObject({ outcome: "saved" });
  await run(f, id, false);
  expect(agent).toMatchObject({ busy: true, paused: false });
  expect(f.calls.resume).toEqual([registration.id]);
  expect(f.calls.remove).toEqual([]);
});

test("an off drain cools down a refused runner and removes another idle runner", async () => {
  const f = await fixture();
  const [healthy, refused] = await poolOf(f, 2);
  const healthyAgent = f.registrations.find(
    ({ bunnyAppId }) => bunnyAppId === healthy!.appId,
  )!;
  const refusedAgent = f.registrations.find(
    ({ bunnyAppId }) => bunnyAppId === refused!.appId,
  )!;
  const pause = f.behaviour.pause;
  f.behaviour.pause = async (id, request) => {
    if (id === refusedAgent.id)
      throw new ProviderWriteError("forbidden", 403, { uncertain: false });
    return pause(id, request);
  };
  expect(
    await setPoolPower(
      f.store,
      "pool-a",
      f.store.listPools("*")[0]!.revision,
      true,
      "1234",
      f.now,
    ),
  ).toMatchObject({ outcome: "saved" });
  const [drain] = await runPass({ ...f.deps, store: f.store });
  expect(await run(f, drain!.operationId!, false)).toContain(
    "pause-agent-refused-forbidden-http-403",
  );
  expect(await f.view(drain!.operationId!)).toMatchObject({
    phase: "deferred",
    errorCode: "pause-agent-refused-forbidden-http-403",
  });
  expect(
    (await readActivity(f.store, ["pool-a"])).find(
      ({ kind }) => kind === "operation",
    )?.operation,
  ).toMatchObject({
    errorCode: "pause-agent-refused-forbidden-http-403",
    refusedRunner: refused!.name,
  });
  const [nextDrain] = await runPass({ ...f.deps, store: f.store });
  let result = await advance(f.deps, nextDrain!.operationId!);
  for (
    let step = 0;
    step < 25 &&
    result.nextAt !== null &&
    result.outcome !== "pool-power-drain-backoff";
    step++
  ) {
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
    result = await advance(f.deps, nextDrain!.operationId!);
  }
  expect(result.outcome).toBe("pool-power-drain-backoff");
  expect(f.calls.remove).toEqual([healthy!.appId!]);
  expect(f.runners().find(({ appId }) => appId === healthy!.appId)?.state).toBe(
    "deleted",
  );
  expect(f.calls.pause).toMatchObject([
    { id: refusedAgent.id },
    { id: healthyAgent.id },
  ]);
  expect(f.runners().find(({ appId }) => appId === refused!.appId)?.state).toBe(
    "ready",
  );
  f.advanceTime(5 * 60_000);
  f.behaviour.pause = pause;
  expect((await run(f, nextDrain!.operationId!, false, 25)).at(-1)).toBe(
    "done",
  );
  expect(f.store.listPools("*")[0]!.runners).toEqual([]);
});

test("a create refused outright gives back its reservation, so the retry still fits", async () => {
  const f = await fixture();
  // $1 limit, $0.50 spent, $0.30 per runner: room for one.
  await fleetBudget(f, {
    limit: 1_000_000,
    spend: 500_000,
    allowance: 300_000,
  });
  const create = f.behaviour.create;
  let refusals = 1;
  f.behaviour.create = (request) =>
    refusals-- > 0
      ? Promise.reject(
          new ProviderWriteError("rate-limited", 429, { uncertain: false }),
        )
      : create(request);
  expect(
    (
      await run(f, await f.submit("pool-a", "scale", { runners: 1 }), true, 40)
    ).at(-1),
  ).toBe("done");
  expect(f.calls.create).toHaveLength(2);
});

test("a final budget read that outlasts the dispatch window sends no create", async () => {
  const f = await fixture();
  await fleetBudget(f, { limit: 100_000_000, spend: 0, allowance: 0 });
  const runBatch = f.deps.store.runBatch.bind(f.deps.store);
  let budgetReads = 0;
  f.deps.store = Object.assign(Object.create(null), f.deps.store, {
    runBatch: async (statements: Parameters<typeof runBatch>[0]) => {
      const rows = await runBatch(statements);
      if (
        statements.some(({ sql }) => sql.includes("FROM budget_policy")) &&
        ++budgetReads === 2
      )
        f.advanceTime(6_000);
      return rows;
    },
  });
  expect(
    (await advance(f.deps, await f.submit("pool-a", "scale", { runners: 1 })))
      .outcome,
  ).toBe("dispatch-late");
  expect(f.calls.create).toEqual([]);
});

test("a shutdown superseded while it waits on a busy runner releases the pause at once", async () => {
  const f = await fixture();
  const deadlines: number[] = [];
  await poolOf(f, 1);
  await triggerBudgetShutdown(f);
  f.agentState(f.registrations[0]!.id).busy = true;
  const id = await f.submit("pool-a", "scale", { runners: 0, shutdown: true });
  const outcomes: string[] = [];
  for (let step = 0; step < 40; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    // The control loop supersedes it once the drain is waiting on the job.
    if (result.outcome === "drain-job-running")
      f.observe.run("UPDATE operations SET deadline = ? WHERE id = ?", [
        f.now,
        id,
      ]);
    if (
      result.outcome === "retirement-started" ||
      result.outcome === "resume-agent-sent"
    ) {
      deadlines.push(
        (
          f.observe
            .query(
              "SELECT json_extract(progress_json, '$.retirement.plan.deadline') AS deadline FROM operations WHERE id = ?",
            )
            .get(id) as { deadline: number }
        ).deadline,
      );
    }
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(
    outcomes.filter((outcome) => outcome === "drain-job-running"),
  ).toHaveLength(1);
  expect(f.calls.resume).toHaveLength(1);
  expect(f.calls.remove).toEqual([]);
  // The shortened deadline stopped new mutations, but the resume's stored plan kept the pause's own lifetime,
  // so a resume left unconfirmed isn't read back as an expired pause.
  expect(deadlines).toHaveLength(2);
  expect(deadlines[1]).toBe(deadlines[0]);
});

test("a hold released during a shutdown's final provider reads stops the delete", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  await triggerBudgetShutdown(f);
  const id = await f.submit("pool-a", "scale", { runners: 0, shutdown: true });
  const getApp = f.deps.bunny.getApp;
  f.deps.bunny.getApp = async (appId) => {
    // The delete is proposed and recorded, then the providers are read once more just before sending:
    // the Admin releases the hold during that last read.
    const last = f.observe
      .query(
        "SELECT outcome_code AS outcome FROM operation_events WHERE operation_id = ? ORDER BY sequence DESC LIMIT 1",
      )
      .get(id) as { outcome: string } | null;
    if (last?.outcome === "delete-app-proposed")
      f.observe.run(
        "UPDATE budget_state SET hold_json = NULL, version = version + 1",
      );
    return getApp(appId);
  };
  const outcomes: string[] = [];
  for (let step = 0; step < 40; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(outcomes).toContain("superseded");
  expect(f.calls.remove).toEqual([]);
});

test("a finished shutdown reading back a busy runner's pause releases it once its hold is released", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  await triggerBudgetShutdown(f);
  f.agentState(f.registrations[0]!.id).busy = true;
  const id = await f.submit("pool-a", "scale", { runners: 0, shutdown: true });
  const listAgents = f.deps.buildkite.listAgents;
  for (let step = 0; step < 20; step++) {
    const result = await advance(f.deps, id);
    if (result.outcome === "pause-agent-sent")
      f.deps.buildkite.listAgents = async () => {
        throw new Error("unavailable");
      };
    if (result.outcome === "retirement-needs-attention") break;
    if (result.nextAt && result.nextAt > f.now)
      f.advanceTime(result.nextAt - f.now);
  }
  expect(await f.view(id)).toMatchObject({
    phase: "needs_attention",
    uncertain: true,
  });
  // The hold is released while the runner is still busy; Buildkite recovers.
  f.observe.run(
    "UPDATE budget_state SET hold_json = NULL, version = version + 1",
  );
  f.deps.buildkite.listAgents = listAgents;
  for (let step = 0; step < 40; step++) {
    const result = await advance(f.deps, id);
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(f.calls.resume).toHaveLength(1);
  expect(f.calls.remove).toEqual([]);
});

test("a finished shutdown still reading back its pause deletes nothing once its hold is released", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  await triggerBudgetShutdown(f);
  const id = await f.submit("pool-a", "scale", { runners: 0, shutdown: true });
  const listAgents = f.deps.buildkite.listAgents;
  for (let step = 0; step < 20; step++) {
    const result = await advance(f.deps, id);
    // Buildkite becomes unreadable right after the pause goes out, so the operation finishes needing attention.
    if (result.outcome === "pause-agent-sent")
      f.deps.buildkite.listAgents = async () => {
        throw new Error("unavailable");
      };
    if (result.outcome === "retirement-needs-attention") break;
    if (result.nextAt && result.nextAt > f.now)
      f.advanceTime(result.nextAt - f.now);
  }
  expect(await f.view(id)).toMatchObject({
    phase: "needs_attention",
    uncertain: true,
  });
  // The Admin releases the hold; Buildkite recovers and shows the pause.
  f.observe.run(
    "UPDATE budget_state SET hold_json = NULL, version = version + 1",
  );
  f.deps.buildkite.listAgents = listAgents;
  for (let step = 0; step < 40; step++) {
    const result = await advance(f.deps, id);
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(f.calls.remove).toEqual([]);
});

/** Run a hook after each store batch, so a test can change the world between an engine's reads and its send. */
function afterBatch(
  f: Awaited<ReturnType<typeof fixture>>,
  hook: (
    statements: Array<{ sql: string; args?: Record<string, unknown> }>,
  ) => void,
) {
  const runBatch = f.deps.store.runBatch.bind(f.deps.store);
  f.deps.store = Object.assign(Object.create(null), f.deps.store, {
    runBatch: async (statements: Parameters<typeof runBatch>[0]) => {
      const rows = await runBatch(statements);
      hook(
        statements as Array<{ sql: string; args?: Record<string, unknown> }>,
      );
      return rows;
    },
  });
}

const lastOutcome = (f: Awaited<ReturnType<typeof fixture>>, id: string) =>
  (
    f.observe
      .query(
        "SELECT outcome_code AS outcome FROM operation_events WHERE operation_id = ? ORDER BY sequence DESC LIMIT 1",
      )
      .get(id) as { outcome: string } | null
  )?.outcome;

function expireSuccessorAtLease(
  f: Awaited<ReturnType<typeof fixture>>,
  op: string,
  proposal: "forced-delete-intent" | "delete-resend-proposed",
  agentId: string,
) {
  let delayed = false;
  afterBatch(f, (statements) => {
    if (
      !delayed &&
      statements.some(({ sql }) =>
        sql.includes("SELECT 1 AS held FROM manager_lease"),
      ) &&
      lastOutcome(f, op) === proposal
    ) {
      delayed = true;
      f.agentState(agentId).paused = true;
      f.advanceTime(5_000);
    }
  });
}

test("a shutdown's pause isn't sent if the lease moves during the reads before it", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  await triggerBudgetShutdown(f);
  const id = await f.submit("pool-a", "scale", { runners: 0, shutdown: true });
  const held = f.deps.lease()!;
  f.deps.lease = () => held;
  const runBatch = f.deps.store.runBatch.bind(f.deps.store);
  f.deps.store = Object.assign(Object.create(null), f.deps.store, {
    runBatch: async (statements: Parameters<typeof runBatch>[0]) => {
      // Another manager takes the lease just before the final check before the pause would go out.
      if (
        statements.some(({ sql }) => sql.includes("FROM manager_lease")) &&
        lastOutcome(f, id) === "pause-agent-proposed"
      )
        f.takeLease();
      return runBatch(statements);
    },
  });
  const outcomes: string[] = [];
  for (let step = 0; step < 6; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(outcomes).toEqual([
    "retirement-started",
    "lease-lost-before-dispatch",
  ]);
  expect(f.calls.pause).toEqual([]);
});

test("a stranded shutdown delete isn't resent once the hold is released while its resend is being saved", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  await triggerBudgetShutdown(f);
  f.behaviour.remove = (appId) => {
    for (const registration of f.registrations)
      if (registration.bunnyAppId === appId)
        registration.connectionState = "disconnected";
    return Promise.reject(
      new ProviderWriteError("unavailable", undefined, { uncertain: true }),
    );
  };
  const id = await f.submit("pool-a", "scale", { runners: 0, shutdown: true });
  afterBatch(f, (statements) => {
    if (
      statements.some(
        ({ args }) =>
          args && Object.values(args).includes("delete-resend-proposed"),
      )
    ) {
      f.observe.run(
        "UPDATE budget_state SET hold_json = NULL, version = version + 1",
      );
    }
  });
  const outcomes = await runUntil(f, id, f.now + 6 * 3_600_000);
  expect(outcomes).toContain("delete-resend-withheld");
  expect(outcomes).not.toContain("delete-resent");
  expect(f.calls.remove).toHaveLength(1);
  // The withheld resend didn't restart the settle window for a delete that never went out.
  const progress = JSON.parse(
    (
      f.observe
        .query("SELECT progress_json AS p FROM operations WHERE id = ?")
        .get(id) as { p: string }
    ).p,
  );
  expect(progress.deleteResentAt).toBeUndefined();
});

test("a shutdown's delete readback carries on while budgets can't be read", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  await triggerBudgetShutdown(f);
  const id = await f.submit("pool-a", "scale", { runners: 0, shutdown: true });
  let failing = false;
  const runBatch = f.deps.store.runBatch.bind(f.deps.store);
  f.deps.store = Object.assign(Object.create(null), f.deps.store, {
    runBatch: async (statements: Parameters<typeof runBatch>[0]) => {
      if (
        failing &&
        statements.some(({ sql }) => sql.includes("FROM budget_policy"))
      )
        throw new Error("database unavailable");
      return runBatch(statements);
    },
  });
  const outcomes: string[] = [];
  for (let step = 0; step < 40; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    // Budgets become unreadable once the delete has gone out.
    if (result.outcome === "delete-app-sent") failing = true;
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(outcomes).toContain("delete-app-sent");
  expect(outcomes).toContain("drain-done");
});

test("a shutdown whose hold is released while it waits on a busy runner releases the pause and deletes nothing", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  await triggerBudgetShutdown(f);
  f.agentState(f.registrations[0]!.id).busy = true;
  const id = await f.submit("pool-a", "scale", { runners: 0, shutdown: true });
  const outcomes: string[] = [];
  for (let step = 0; step < 40; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    if (result.outcome === "drain-job-running") {
      // An Admin releases the hold; the job then finishes.
      f.observe.run(
        "UPDATE budget_state SET hold_json = NULL, version = version + 1",
      );
      f.agentState(f.registrations[0]!.id).busy = false;
    }
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(f.calls.pause).toHaveLength(1);
  expect(f.calls.resume).toHaveLength(1);
  expect(f.calls.remove).toEqual([]);
});

test("each created runner gets its own telemetry token, and only the token's hash is stored", async () => {
  const f = await fixture();
  f.deps.telemetryUrl = "https://ci-admin.example.test/v1/telemetry";
  await poolOf(f, 2);
  const environments = f.calls.create.map(({ environment }) => environment);
  expect(
    environments.map(({ BK_BUNNY_TELEMETRY_URL }) => BK_BUNNY_TELEMETRY_URL),
  ).toEqual([f.deps.telemetryUrl, f.deps.telemetryUrl]);
  const tokens = environments.map(
    ({ BK_BUNNY_TELEMETRY_TOKEN }) => BK_BUNNY_TELEMETRY_TOKEN!,
  );
  expect(new Set(tokens).size).toBe(2);
  const hashes = (
    f.observe
      .query("SELECT telemetry_token_hash AS hash FROM runners ORDER BY slot")
      .all() as Array<{ hash: Uint8Array }>
  ).map(({ hash }) => Buffer.from(hash).toString("hex"));
  expect(hashes).toEqual(
    tokens.map((token) =>
      new Bun.CryptoHasher("sha256").update(token).digest("hex"),
    ),
  );
  // Without a telemetry URL, runners report nothing.
  const plain = await fixture();
  await poolOf(plain, 1);
  expect(plain.calls.create[0]!.environment).not.toHaveProperty(
    "BK_BUNNY_TELEMETRY_TOKEN",
  );
});

test("launch captures effective resource limits for each runner slot", async () => {
  const f = await fixture();
  expect(
    await setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision: f.store.listPools(["pool-a"])[0]!.revision,
      actor: "fixture-actor",
      now: f.now,
      runnerResources: {
        limits: { cpuMillis: 3_000, memoryMiB: 2_048 },
        overrides: [
          { slot: 2, memoryMiB: 1_024 },
          { slot: 3, cpuMillis: 500 },
        ],
      },
    }),
  ).toBe("saved");
  await run(f, await f.submit("pool-a", "scale", { runners: 3 }));
  expect(
    f.calls.create.map(({ environment }) => [
      environment.BK_BUNNY_JOB_CPU_MILLIS,
      environment.BK_BUNNY_JOB_MEMORY_MIB,
    ]),
  ).toEqual([
    ["3000", "2048"],
    ["3000", "1024"],
    ["500", "2048"],
  ]);
  expect(
    f.store
      .listPools(["pool-a"])[0]
      ?.runners.map(({ resourceLimits }) => resourceLimits),
  ).toEqual([
    { cpuMillis: 3_000, memoryMiB: 2_048 },
    { cpuMillis: 3_000, memoryMiB: 1_024 },
    { cpuMillis: 500, memoryMiB: 2_048 },
  ]);
});

test("startups overlap only up to the configured window and still verify each app", async () => {
  const f = await fixture();
  f.deps.parallelStarts = 2;
  const id = await f.submit("pool-a", "scale", { runners: 3 });
  expect(await advance(f.deps, id)).toMatchObject({
    outcome: "created",
    nextAt: f.now,
  });
  expect((await advance(f.deps, id)).outcome).toBe("created");
  f.advanceTime(10_000);
  expect((await advance(f.deps, id)).outcome).toBe("registration-pending");
  expect(f.calls.create).toHaveLength(2);
  f.register("app-1");
  f.advanceTime(10_000);
  await run(f, id);
  expect(f.calls.create).toHaveLength(3);
  expect(f.runners().map((r) => r.state)).toEqual(["ready", "ready", "ready"]);
});

test("each overlapping startup gets a full registration window after acknowledgement", async () => {
  const f = await fixture();
  f.deps.parallelStarts = 2;
  const list = f.deps.bunny.listApps;
  f.deps.bunny.listApps = () => {
    f.advanceTime(60_000);
    return list();
  };
  const id = await f.submit("pool-a", "scale", { runners: 2 });
  expect((await advance(f.deps, id)).outcome).toBe("created");
  const firstAck = f.now;
  expect((await advance(f.deps, id)).outcome).toBe("created");
  f.advanceTime(firstAck + 15 * 60_000 - 1 - f.now);
  expect((await advance(f.deps, id)).outcome).toBe("registration-pending");
  f.advanceTime(1);
  expect((await advance(f.deps, id)).outcome).toBe("registration-timeout");
  const loop = { ...f.deps, store: f.store };
  await runPass(loop);
  const timeouts = () =>
    f.observe
      .query("SELECT registration_timeout AS reason FROM runners ORDER BY slot")
      .all();
  expect(timeouts()).toEqual([{ reason: "scale" }, { reason: null }]);
  f.advanceTime(60_000);
  await runPass(loop);
  expect(timeouts()).toEqual([{ reason: "scale" }, { reason: "scale" }]);
  f.register("app-2");
  await runPass(loop);
  expect(f.runners().map((r) => r.state)).toEqual(["starting", "ready"]);
});

test("an uncertain second create blocks a third dispatch while the first is starting", async () => {
  const f = await fixture();
  f.deps.parallelStarts = 3;
  const id = await f.submit("pool-a", "scale", { runners: 3 });
  await advance(f.deps, id);
  f.behaviour.create = async () => {
    throw new ProviderWriteError("unavailable", 504, { uncertain: true });
  };
  expect((await advance(f.deps, id)).outcome).toBe(
    "create-uncertain-unavailable",
  );
  f.advanceTime(15_000);
  expect((await advance(f.deps, id)).outcome).toBe("readback-pending");
  expect(f.calls.create).toHaveLength(2);
  expect(f.runners().map((r) => r.state)).toEqual(["starting", "creating"]);
});

test("a listing missing an acknowledged app cannot free its quota slot", async () => {
  const f = await fixture({ quota: 2 });
  f.deps.parallelStarts = 2;
  const id = await f.submit("pool-a", "scale", { runners: 2 });
  expect((await advance(f.deps, id)).outcome).toBe("created");
  f.deps.bunny.listApps = async () => [f.apps[0]!];
  expect((await advance(f.deps, id)).outcome).toBe("capacity-limit");
  expect(f.calls.create).toHaveLength(1);
});

async function submittedTrim() {
  const f = await fixture();
  await poolOf(f, 2);
  f.observe.run("UPDATE pools SET queue_id = 'other' WHERE pool_id = 'pool-b'");
  f.observe
    .query(
      "UPDATE capacity_policy SET scaling_json = ? WHERE scope_id = 'pool-a'",
    )
    .run(
      JSON.stringify({
        mode: "queue",
        busyTarget: 3,
        poolIdleMinutes: 2,
        shutdownQuietMinutes: 0,
        runnerRefreshMinutes: null,
      }),
    );
  f.agentState(f.registrations[0]!.id).busy = true;
  const idle = f.registrations[1]!;
  const loop = {
    ...f.deps,
    store: f.store,
    trimIdleRunners: true,
    buildkite: {
      ...f.deps.buildkite,
      getQueueDemand: async () => ({ at: f.now, jobs: 1 }),
    },
  };
  await runPass(loop);
  f.advanceTime(120_000);
  const [result] = await runPass(loop);
  expect(result).toMatchObject({ target: 1, outcome: "submitted" });
  return { f, id: result!.operationId!, idle };
}

test("the spare drain completes inside the observation window and never touches its busy peer", async () => {
  const { f, id, idle } = await submittedTrim();
  const at = f.now;
  expect((await run(f, id, false, 60)).at(-1)).toBe("done");
  expect(f.now - at).toBeLessThan(180_000);
  expect(f.calls.remove).toEqual([idle.bunnyAppId!]);
  expect(f.runners().map((r) => r.state)).toEqual(["ready", "deleted"]);
});

test("a spare pause at the 90-second floor survives a slow readback but respects the delete cutoff", async () => {
  for (const delayAfterUsage of [1_000, 19_000]) {
    const { f, id, idle } = await submittedTrim();
    f.advanceTime(90_000);
    expect((await advance(f.deps, id)).outcome).toBe("retirement-started");
    expect((await advance(f.deps, id)).outcome).toBe("pause-agent-sent");
    f.advanceTime(60_000);
    expect((await advance(f.deps, id)).outcome).toBe("drain-drain");
    f.advanceTime(1_000);
    expect((await advance(f.deps, id)).outcome).toBe("final-usage-collected");
    f.advanceTime(delayAfterUsage);
    // The fresh observation leaves either 28 seconds to delete or exactly the 10-second timeout.
    const outcomes = await run(f, id, false, 40);
    expect(f.calls.pause).toHaveLength(1);
    if (delayAfterUsage === 1_000) {
      expect(outcomes[0]).toBe("delete-app-sent");
      expect(outcomes.at(-1)).toBe("done");
      expect(f.calls.remove).toEqual([idle.bunnyAppId!]);
      expect(f.calls.resume).toEqual([]);
    } else {
      expect(outcomes.at(-1)).toBe("retirement-deadline");
      expect(f.calls.remove).toEqual([]);
      expect(f.calls.resume).toEqual([idle.id]);
      expect(f.runners().map((r) => r.state)).toEqual(["ready", "ready"]);
    }
  }
});

test("a spare pause is withheld if the reserve shrinks during the final reads", async () => {
  for (const change of ["clock", "deadline"]) {
    const { f, id } = await submittedTrim();
    f.advanceTime(90_000);
    expect((await advance(f.deps, id)).outcome).toBe("retirement-started");
    const getStatus = f.deps.buildkite.getAgentStatus;
    let reads = 0;
    f.deps.buildkite.getAgentStatus = async (registration) => {
      if (++reads === 2) {
        if (change === "clock") f.advanceTime(1);
        else
          f.observe.run(
            "UPDATE operations SET deadline = deadline - 1 WHERE id = ?",
            [id],
          );
      }
      return getStatus(registration);
    };
    expect((await advance(f.deps, id)).outcome).toBe("stale-surplus");
    expect(reads).toBe(2);
    expect((await run(f, id, false)).at(-1)).toBe(
      "retirement-dispatch-skipped",
    );
    expect(f.calls).toMatchObject({ pause: [], resume: [], remove: [] });
  }
});

test("a spare with too little time remaining never starts a pause", async () => {
  const { f, id } = await submittedTrim();
  f.advanceTime(91_000);
  expect((await advance(f.deps, id)).outcome).toBe("stale-surplus");
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.remove).toEqual([]);
});

test("expiry after the drain pause releases the agent without deleting its app", async () => {
  const { f, id, idle } = await submittedTrim();
  await advance(f.deps, id);
  expect((await advance(f.deps, id)).outcome).toBe("pause-agent-sent");
  f.advanceTime(181_000);
  expect((await run(f, id, false, 40)).at(-1)).toBe("retirement-deadline");
  expect(f.calls.resume).toEqual([idle.id]);
  expect(f.calls.remove).toEqual([]);
  expect(f.runners().map((r) => r.state)).toEqual(["ready", "ready"]);
});

test("a pause after submission keeps the spare and never releases the operator's pause", async () => {
  const { f, id, idle } = await submittedTrim();
  f.agentState(idle.id).paused = true;
  expect(await advance(f.deps, id)).toEqual({
    outcome: "stale-surplus",
    nextAt: null,
  });
  expect(f.agentState(idle.id).paused).toBe(true);
  expect(f.calls).toMatchObject({ pause: [], resume: [], remove: [] });
});

test("a changed generation invalidates an idle selection even with the same finish timestamp", async () => {
  const { f, id } = await submittedTrim();
  f.observe.run("UPDATE runner_activity SET generation = generation + 1");
  expect((await advance(f.deps, id)).outcome).toBe("stale-surplus");
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.remove).toEqual([]);
});

test("a finish during a spare drain releases the owned pause and keeps the runner", async () => {
  const { f, id, idle } = await submittedTrim();
  expect((await advance(f.deps, id)).outcome).toBe("retirement-started");
  expect((await advance(f.deps, id)).outcome).toBe("pause-agent-sent");
  idle.lastJobFinishedAt = new Date(f.now).toISOString();
  f.advanceTime(60_000);
  expect((await run(f, id, false, 40)).at(-1)).toBe(
    "retirement-activity-changed",
  );
  expect(f.calls.resume).toEqual([idle.id]);
  expect(f.calls.remove).toEqual([]);
});

test("scale-down retires higher-cost idle envelopes first while preserving outdated-release priority and equal-cost tie-breaking", async () => {
  expect(runnerResourceWeight(undefined)).toBeGreaterThan(
    runnerResourceWeight({ cpuMillis: 4_000, memoryMiB: 8_192 }),
  );
  expect(
    runnerResourceWeight({ cpuMillis: 4_000, memoryMiB: 8_192 }),
  ).toBeGreaterThan(
    runnerResourceWeight({ cpuMillis: 1_000, memoryMiB: 2_048 }),
  );

  const f = await fixture();
  expect(
    await setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision: f.store.listPools(["pool-a"])[0]!.revision,
      actor: "fixture-actor",
      now: f.now,
      runnerResources: {
        limits: { cpuMillis: 1_000, memoryMiB: 2_048 },
        overrides: [{ slot: 2, cpuMillis: 4_000, memoryMiB: 8_192 }],
      },
    }),
  ).toBe("saved");
  const ready = await poolOf(f, 3);
  const regOf = (appId: string) =>
    f.registrations.find(({ bunnyAppId }) => bunnyAppId === appId)!;
  // Slot 1 idled longest, slot 3 is highest slot, slot 2 is most recently active but has the largest envelope.
  regOf(ready[0]!.appId!).lastJobFinishedAt = new Date(
    f.now - 20 * 60_000,
  ).toISOString();
  regOf(ready[1]!.appId!).lastJobFinishedAt = new Date(
    f.now - 5 * 60_000,
  ).toISOString();
  regOf(ready[2]!.appId!).lastJobFinishedAt = new Date(
    f.now - 10 * 60_000,
  ).toISOString();

  // First scale-down sheds the expensive slot 2 runner before cheaper slots.
  const first = await f.submit("pool-a", "scale", { runners: 2 });
  expect((await run(f, first, false, 60)).at(-1)).toBe("done");
  expect(f.runners().map(({ slot, state }) => [slot, state])).toEqual([
    [1, "ready"],
    [2, "deleted"],
    [3, "ready"],
  ]);

  // Equal-cost remaining slots still break ties by longest idle (slot 1 before slot 3).
  const second = await f.submit("pool-a", "scale", { runners: 1 });
  expect((await run(f, second, false, 60)).at(-1)).toBe("done");
  expect(f.runners().map(({ slot, state }) => [slot, state])).toEqual([
    [1, "deleted"],
    [2, "deleted"],
    [3, "ready"],
  ]);

  // Outdated release still takes priority over a larger resource envelope.
  const f2 = await fixture();
  expect(
    await setPoolConfiguration(f2.store, {
      poolId: "pool-a",
      revision: f2.store.listPools(["pool-a"])[0]!.revision,
      actor: "fixture-actor",
      now: f2.now,
      runnerResources: {
        limits: { cpuMillis: 1_000, memoryMiB: 2_048 },
        overrides: [{ slot: 2, cpuMillis: 4_000, memoryMiB: 8_192 }],
      },
    }),
  ).toBe("saved");
  const r2 = await poolOf(f2, 2);
  const older = `sha256:${"0".repeat(64)}`;
  f2.observe.run("UPDATE runners SET release_digest = ? WHERE runner_id = ?", [
    older,
    r2[0]!.id,
  ]);
  const getApp = f2.deps.bunny.getApp;
  f2.deps.bunny.getApp = async (appId) => {
    const app = await getApp(appId);
    return appId === r2[0]!.appId
      ? {
          ...app,
          containers: app.containers.map((container) => ({
            ...container,
            imageDigest: older,
          })),
        }
      : app;
  };
  expect(
    (await advance(f2.deps, await f2.submit("pool-a", "scale", { runners: 1 })))
      .outcome,
  ).toBe("retirement-started");
  expect(f2.runners().map(({ slot, state }) => [slot, state])).toEqual([
    [1, "draining"],
    [2, "ready"],
  ]);
});

test("deleting a runner keeps uncovered reservations open and stamps released_at once usage covers them", async () => {
  const f = await fixture();
  await fleetBudget(f, { limit: 10_000_000, spend: 0, allowance: 300_000 });
  const ready = await poolOf(f, 2);
  const openCount = () =>
    (
      f.observe
        .query(
          "SELECT count(*) AS n FROM capacity_reservations WHERE released_at IS NULL",
        )
        .get() as { n: number }
    ).n;
  expect(openCount()).toBe(2);

  // Deleting before coveredThroughMs reaches covered_until keeps the reservation open against double-spend.
  const retire1 = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: ready[0]!.id },
    ready[0]!.id,
  );
  expect((await run(f, retire1, false, 60)).at(-1)).toBe("done");
  expect(openCount()).toBe(2);

  // Advance usage coverage and the five-minute roll-up watermark past covered_until, then delete the second runner.
  f.advanceTime(20 * 60_000);
  const coveredUsage = JSON.stringify({
    periodStartMs: utcBudgetPeriod(f.now).startMs,
    coveredThroughMs: f.now,
    spendMicrodollars: 600_000,
    complete: true,
    source: "validated-estimate",
  });
  for (const [kind, id] of [
    ["fleet", "*"],
    ["pool", "pool-a"],
  ] as const) {
    f.observe.run(
      `INSERT INTO budget_state (scope_kind, scope_id, hold_json, hold_generation, usage_json, evaluated_at, version)
      VALUES (?, ?, NULL, 0, ?, ?, 1) ON CONFLICT (scope_kind, scope_id) DO UPDATE SET usage_json = excluded.usage_json,
      evaluated_at = excluded.evaluated_at, version = version + 1`,
      [kind, id, coveredUsage, f.now],
    );
  }
  f.observe.run(
    `INSERT INTO metric_watermarks (name, position) VALUES ('rollup:five-minute', ?)
    ON CONFLICT (name) DO UPDATE SET position = excluded.position`,
    [f.now],
  );
  const retire2 = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: ready[1]!.id },
    ready[1]!.id,
  );
  expect((await run(f, retire2, false, 60)).at(-1)).toBe("done");
  expect(openCount()).toBe(0);
  const released = f.observe
    .query("SELECT reserved_at, released_at FROM capacity_reservations")
    .all() as Array<{ reserved_at: number; released_at: number | null }>;
  expect(released).toHaveLength(2);
  for (const row of released) {
    expect(row.released_at).not.toBeNull();
    expect(row.released_at!).toBeGreaterThanOrEqual(row.reserved_at);
  }
});

test("a missing-app metric rewind does not release reservations whose covered_until falls in or after the rewound range", async () => {
  const f = await fixture();
  await fleetBudget(f, { limit: 10_000_000, spend: 0, allowance: 300_000 });
  const ready = await poolOf(f, 2);
  const openCount = () =>
    (
      f.observe
        .query(
          "SELECT count(*) AS n FROM capacity_reservations WHERE released_at IS NULL",
        )
        .get() as { n: number }
    ).n;
  const maxCoveredUntil = (
    f.observe
      .query("SELECT max(covered_until) AS until FROM capacity_reservations")
      .get() as { until: number }
  ).until;
  expect(openCount()).toBe(2);

  // Record a pod for runner 1 whose last closed minute sits before covered_until so missing-app
  // reconciliation rewinds rollup:five-minute back below covered_until.
  const podLastSeen = maxCoveredUntil - 10 * 60_000;
  f.observe.run(
    "INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at) VALUES ('pod-missing', ?, ?, 'DE', ?, ?)",
    [ready[0]!.id, ready[0]!.appId!, podLastSeen - 60_000, podLastSeen],
  );

  // Simulate both budget_state.coveredThroughMs and rollup:five-minute having previously advanced past covered_until.
  f.advanceTime(20 * 60_000);
  const ahead = maxCoveredUntil + 10 * 60_000;
  const staleCoveredUsage = JSON.stringify({
    periodStartMs: utcBudgetPeriod(f.now).startMs,
    coveredThroughMs: ahead,
    spendMicrodollars: 600_000,
    complete: true,
    source: "validated-estimate",
  });
  for (const [kind, id] of [
    ["fleet", "*"],
    ["pool", "pool-a"],
  ] as const) {
    f.observe.run(
      `INSERT INTO budget_state (scope_kind, scope_id, hold_json, hold_generation, usage_json, evaluated_at, version)
      VALUES (?, ?, NULL, 0, ?, ?, 1) ON CONFLICT (scope_kind, scope_id) DO UPDATE SET usage_json = excluded.usage_json,
      evaluated_at = excluded.evaluated_at, version = version + 1`,
      [kind, id, staleCoveredUsage, f.now],
    );
  }
  f.observe.run(
    `INSERT INTO metric_watermarks (name, position) VALUES ('rollup:five-minute', ?)
    ON CONFLICT (name) DO UPDATE SET position = excluded.position`,
    [ahead],
  );

  // Reconciling the missing app rewinds rollup:five-minute below covered_until and must NOT stamp reservations released.
  await markRunnerAppMissing(
    f.store,
    f.deps.lease()!,
    ready[0]!.id,
    ready[0]!.appId!,
    f.now,
  );
  const rewoundMark = (
    f.observe
      .query(
        "SELECT position FROM metric_watermarks WHERE name = 'rollup:five-minute'",
      )
      .get() as { position: number }
  ).position;
  expect(rewoundMark).toBeLessThan(maxCoveredUntil);
  expect(openCount()).toBe(2);

  // Even a subsequent runner deletion before the next budget pass lowers coveredThroughMs must
  // respect the rewound rollup:five-minute watermark and keep reservations open.
  const retire = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: ready[1]!.id },
    ready[1]!.id,
  );
  expect((await run(f, retire, false, 60)).at(-1)).toBe("done");
  expect(openCount()).toBe(2);
});

test("retirement skips redundant readback polls and reuses the step overview during final-usage collection", async () => {
  const f = await fixture();
  const [runner] = await poolOf(f, 1);
  let overviewsDuringFinalUsage = 0;
  let phaseAtCall = "";
  const getOverview = f.deps.bunny.getOverview;
  f.deps.bunny.getOverview = async (appId) => {
    if (phaseAtCall === "drain") overviewsDuringFinalUsage++;
    return getOverview(appId);
  };
  const id = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: runner!.id },
    runner!.id,
  );
  const outcomes: string[] = [];
  for (let step = 0; step < 20; step++) {
    const row = f.observe
      .query("SELECT progress_json FROM operations WHERE id = ?")
      .get(id) as { progress_json: string };
    const progress = JSON.parse(row.progress_json) as {
      retirement?: { phase?: { kind?: string } };
      usage?: unknown;
    };
    phaseAtCall =
      progress.retirement?.phase?.kind === "drain" && !progress.usage
        ? "drain"
        : "";
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    if (result.nextAt === null) break;
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  expect(outcomes).toEqual([
    "retirement-started",
    "pause-agent-sent",
    "drain-drain",
    "final-usage-collected",
    "delete-app-sent",
    "drain-done",
    "done",
  ]);
  // Only observeDrain called getOverview during the final-usage step — no second duplicate overview request.
  expect(overviewsDuringFinalUsage).toBe(1);
});

test("analytics collection skips incomplete agent records and batches all writes into one store round-trip", async () => {
  const f = await fixture({ poolCeiling: 5, fleetCeiling: 5 });
  const ready = await poolOf(f, 3);
  const slot = Math.floor(f.now / 300_000) * 300_000;
  f.observe.run("UPDATE runners SET created_at = ?", [slot - 600_000]);
  const analyticsAgents = [
    ...ready.map((runner, i) => ({
      runnerId: runner.id,
      region: "DE",
      agent: { id: `agent-${i + 1}`, graphqlId: `gql-${i + 1}` },
    })),
    // Missing graphqlId should be filtered out before calling Buildkite.
    {
      runnerId: ready[0]!.id,
      region: "DE",
      agent: { id: "agent-bad", graphqlId: "" },
    },
  ];
  f.observe.run(
    `INSERT INTO pool_activity (pool_id, generation, state, observed_at, snapshot_json)
    VALUES ('pool-a', 1, 'idle', ?, ?)`,
    [slot, JSON.stringify({ analyticsAgents })],
  );
  f.observe.run(
    "INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json) VALUES ('pool-a', ?, ?, 'DE', ?)",
    [
      slot - 300_000,
      slot - 300_000,
      JSON.stringify(
        ready.map((runner, i) => ({
          runnerId: runner.id,
          agentId: `agent-${i + 1}`,
        })),
      ),
    ],
  );

  let batches = 0;
  const runBatch = f.store.runBatch.bind(f.store);
  const countedStore = {
    runBatch: async (statements: Parameters<typeof runBatch>[0]) => {
      batches++;
      return runBatch(statements);
    },
  };
  const fetched: string[] = [];
  await collectAnalyticsJobs({
    store: countedStore,
    lease: () => f.deps.lease(),
    now: () => slot,
    buildkite: {
      getAgentJobs: async (agent) => {
        fetched.push(agent.id);
        return {
          connectedAt: slot - 500_000,
          complete: true,
          jobs:
            agent.id === "agent-1"
              ? [
                  {
                    id: "job-1",
                    runnableAt: slot - 400_000,
                    startedAt: slot - 390_000,
                    finishedAt: slot - 350_000,
                    outcome: "passed",
                  },
                ]
              : [],
        };
      },
    },
  });
  expect(fetched).toEqual(["agent-1", "agent-2", "agent-3"]);
  // 1 slot claim + 1 prune-and-read + 1 single batched write for all 3 agents.
  expect(batches).toBe(3);
  expect(
    f.observe
      .query("SELECT job_id, runner_id, outcome FROM analytics_jobs")
      .all(),
  ).toEqual([{ job_id: "job-1", runner_id: ready[0]!.id, outcome: "passed" }]);
  expect(
    f.observe
      .query("SELECT runner_id FROM analytics_registrations ORDER BY runner_id")
      .all(),
  ).toEqual(ready.map(({ id }) => ({ runner_id: id })));
  expect(
    f.observe
      .query(
        "SELECT runner_id, slot FROM analytics_job_reads ORDER BY runner_id",
      )
      .all(),
  ).toEqual(ready.map(({ id }) => ({ runner_id: id, slot: slot - 300_000 })));

  // A repeat call in the same slot takes only 1 DB batch and makes 0 provider calls.
  batches = 0;
  fetched.length = 0;
  await collectAnalyticsJobs({
    store: countedStore,
    lease: () => f.deps.lease(),
    now: () => slot + 60_000,
    buildkite: {
      getAgentJobs: async () => {
        fetched.push("unexpected");
        return { connectedAt: null, complete: false, jobs: [] };
      },
    },
  });
  expect(batches).toBe(1);
  expect(fetched).toEqual([]);
});

test("analytics collection flushes already-fetched agent job reads when a mid-pass failure aborts the loop", async () => {
  const f = await fixture({ poolCeiling: 5, fleetCeiling: 5 });
  const ready = await poolOf(f, 3);
  const slot = Math.floor(f.now / 300_000) * 300_000;
  f.observe.run("UPDATE runners SET created_at = ?", [slot - 600_000]);
  const analyticsAgents = ready.map((runner, i) => ({
    runnerId: runner.id,
    region: "DE",
    agent: { id: `agent-${i + 1}`, graphqlId: `gql-${i + 1}` },
  }));
  f.observe.run(
    `INSERT INTO pool_activity (pool_id, generation, state, observed_at, snapshot_json)
    VALUES ('pool-a', 1, 'idle', ?, ?)`,
    [slot, JSON.stringify({ analyticsAgents })],
  );

  // Agent #3 hits a mid-pass fatal error (thrown outside getAgentJobs catch, e.g. from log after a Buildkite error).
  // Agents #1 and #2 must still be flushed in a single batch before the error propagates.
  await expect(
    collectAnalyticsJobs({
      store: f.store,
      lease: () => f.deps.lease(),
      now: () => slot,
      buildkite: {
        getAgentJobs: async (agent) => {
          if (agent.id === "agent-3")
            throw new ProviderError("unavailable", 503);
          return {
            connectedAt: slot - 500_000,
            complete: true,
            jobs: [
              {
                id: `job-${agent.id}`,
                runnableAt: slot - 400_000,
                startedAt: slot - 390_000,
                finishedAt: slot - 350_000,
                outcome: "passed",
              },
            ],
          };
        },
      },
      log: () => {
        throw new Error("logger-sink-failed");
      },
    }),
  ).rejects.toThrow("logger-sink-failed");

  expect(
    f.observe.query("SELECT job_id FROM analytics_jobs ORDER BY job_id").all(),
  ).toEqual([{ job_id: "job-agent-1" }, { job_id: "job-agent-2" }]);
});

test("closed grandfather gap blocks creating new runners on an over-limit saved pool before createRunnerApp", async () => {
  const f = await fixture();
  // Simulate a grandfathered saved pool whose runner limits exceed the active trial pod maximum (1 vCPU / 4 GiB).
  f.observe.run(
    "UPDATE pools SET runner_resources_json = ? WHERE pool_id = 'pool-a'",
    [
      JSON.stringify({
        limits: { cpuMillis: 4_000, memoryMiB: 16_384 },
        overrides: [],
      }),
    ],
  );
  f.deps.readPodCeiling = async () => ({
    cpuMillis: 1_000,
    memoryBytes: 4 * 2 ** 30,
  });
  const op = await f.submit("pool-a", "scale", { runners: 1 });
  const result = await advance(f.deps, op);
  expect(result).toEqual({
    nextAt: null,
    outcome: "pod-resource-limit-exceeded",
  });
  expect(f.calls.create).toEqual([]);
  expect(f.runners()).toEqual([]);
});

test("multi-container pool unseals sidecar env for createRunnerApp, gates on explicit container readiness + digests, and promotes once all match", async () => {
  const f = await fixture();
  const secrets = new SecretBox(Buffer.alloc(32, 7).toString("base64url"));
  f.deps.openContainerEnv = (poolId, containerName, sealed) =>
    secrets.openContainerEnv(poolId, containerName, sealed);

  const pgDigest = `sha256:${"e".repeat(64)}`;
  const wrongPgDigest = `sha256:${"9".repeat(64)}`;
  const sealedEnv = await secrets.sealContainerEnv("pool-a", "postgres", {
    POSTGRES_PASSWORD: "top-secret-db-password",
  });
  const storedExtraContainers = [
    {
      name: "postgres",
      registryId: "dockerhub",
      image: {
        namespace: "library",
        name: "postgres",
        tag: "16-alpine",
        digest: pgDigest,
      },
      sealedEnvironment: sealedEnv,
      environmentKeys: ["POSTGRES_PASSWORD"],
      cpuMillis: 1_000,
      memoryMiB: 2_048,
      readinessProbe: { type: "tcp" as const, port: 5432 },
      volumeMounts: [
        { volumeName: "pgdata", mountPath: "/var/lib/postgresql/data" },
      ],
    },
  ];
  const volumes = [{ name: "pgdata", sizeGb: 10 }];
  expect(
    await setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision: f.store.listPools(["pool-a"])[0]!.revision,
      actor: "fixture-actor",
      now: f.now,
      runnerResources: {
        limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        overrides: [],
      },
      extraContainers: storedExtraContainers,
      volumes,
    }),
  ).toBe("saved");

  // While postgres has ready: false (even with status: Running), Buildkite registration alone cannot mark the runner ready.
  let postgresReady: boolean | undefined = false;
  let deployedPgDigest = pgDigest;
  f.deps.bunny.getOverview = async () => ({
    status: "Running",
    activeInstances: 1,
    desiredInstances: 1,
    limits: {
      cpuCores: 8,
      ramBytes: 32 * 2 ** 30,
      outboundBytesPerSecond: null,
    },
    regions: [
      {
        region: "DE",
        pods: [
          {
            name: "pod-1",
            status: "Running",
            lastHeartbeat: null,
            cpuCores: 0.2,
            ramBytes: 256 * 2 ** 20,
            ephemeralStorageBytes: 0,
            ephemeralStorageLimitBytes: 10 * 2 ** 30,
            outboundBytesPerSecond: 0,
            containers: [
              {
                id: "c-runner",
                name: "runner",
                status: "Running",
                ready: true,
                restarts: 0,
                exitCode: null,
              },
              {
                id: "c-pg",
                name: "postgres",
                status: "Running",
                ...(postgresReady === undefined
                  ? {}
                  : { ready: postgresReady }),
                restarts: 0,
                exitCode: null,
              },
            ],
          },
        ],
      },
    ],
  });
  f.deps.bunny.getApp = async (appId) => ({
    id: appId,
    name: f.apps.find((app) => app.id === appId)?.name ?? "",
    status: "Running",
    containers: [
      {
        id: "t-runner",
        name: "runner",
        image: "jatmn/runner:0.2.0",
        imageDigest: digest,
      },
      {
        id: "t-pg",
        name: "postgres",
        image: "library/postgres:16-alpine",
        imageDigest: deployedPgDigest,
      },
    ],
  });

  const op = await f.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(f.deps, op)).outcome).toBe("created");
  expect(f.calls.create).toHaveLength(1);
  // Decrypted secret env is passed to Bunny createRunnerApp, with no sealedEnvironment field leaked.
  expect(f.calls.create[0]).toMatchObject({
    volumes,
    extraContainers: [
      expect.objectContaining({
        name: "postgres",
        environment: { POSTGRES_PASSWORD: "top-secret-db-password" },
      }),
    ],
  });
  expect(f.calls.create[0]!.extraContainers![0]).not.toHaveProperty(
    "sealedEnvironment",
  );

  // Register the Buildkite agent, but postgres reports ready: false even though status is Running.
  const createdAppId = f.runners()[0]!.appId!;
  f.registrations.push({
    id: "agent-multi-1",
    graphqlId: "gql-multi-1",
    name: "pool-a-01",
    queue: "queue-pool-a",
    connectionState: "connected",
    jobId: null,
    lastJobFinishedAt: null,
    bunnyAppId: createdAppId,
    bunnyPodId: "pod-1",
    bunnyRegion: "DE",
    runnerRelease: "0.2.0",
  });
  f.advanceTime(15_000);
  expect((await advance(f.deps, op)).outcome).toBe("containers-not-ready");
  expect(f.runners()[0]!.state).toBe("starting");

  // Once postgres is ready: true AND all container digests match, the runner promotes to ready and completes.
  postgresReady = true;
  f.advanceTime(15_000);
  expect((await advance(f.deps, op)).outcome).toBe("registered");
  expect((await advance(f.deps, op)).outcome).toBe("done");
  expect(f.runners()[0]!.state).toBe("ready");

  // If a second runner's deployed sidecar digest does not match the pin, verification flags container-digest-mismatch.
  deployedPgDigest = wrongPgDigest;
  const op2 = await f.submit("pool-a", "scale", { runners: 2 });
  expect((await advance(f.deps, op2)).outcome).toBe("created");
  const secondAppId = f.runners()[1]!.appId!;
  f.registrations.push({
    id: "agent-multi-2",
    graphqlId: "gql-multi-2",
    name: "pool-a-02",
    queue: "queue-pool-a",
    connectionState: "connected",
    jobId: null,
    lastJobFinishedAt: null,
    bunnyAppId: secondAppId,
    bunnyPodId: "pod-1",
    bunnyRegion: "DE",
    runnerRelease: "0.2.0",
  });
  f.advanceTime(15_000);
  expect((await advance(f.deps, op2)).outcome).toBe(
    "container-digest-mismatch",
  );
});

test("remote builder pool unseals credentials bound to pool ID and injects DOCKER_HOST, BUILDKIT_HOST, and credentials into createRunnerApp", async () => {
  const f = await fixture();
  const secrets = new SecretBox(Buffer.alloc(32, 9).toString("base64url"));
  f.deps.openRemoteBuilderCredentials = (poolId, sealed) =>
    secrets.openRemoteBuilderCredentials(poolId, sealed);

  const tlsKey =
    "-----BEGIN PRIVATE KEY-----\nSECRET-KEY-BODY\n-----END PRIVATE KEY-----";
  const tlsCert =
    "-----BEGIN CERTIFICATE-----\nCERT-BODY\n-----END CERTIFICATE-----";
  const sealedCredentials = await secrets.sealRemoteBuilderCredentials(
    "pool-a",
    {
      BUILDKIT_TLS_CERT: tlsCert,
      BUILDKIT_TLS_KEY: tlsKey,
      DOCKER_TLS_VERIFY: "1",
    },
  );
  // Ciphertext is bound to pool-a via AAD and cannot be opened for another pool.
  await expect(
    secrets.openRemoteBuilderCredentials("pool-b", sealedCredentials),
  ).rejects.toThrow();

  expect(
    await setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision: f.store.listPools(["pool-a"])[0]!.revision,
      actor: "fixture-actor",
      now: f.now,
      remoteBuilder: {
        dockerHost: "tcp://docker-builder.internal:2376",
        buildkitHost: "tls://buildkit.internal:1234",
        sealedCredentials,
        credentialKeys: [
          "BUILDKIT_TLS_CERT",
          "BUILDKIT_TLS_KEY",
          "DOCKER_TLS_VERIFY",
        ],
      },
    }),
  ).toBe("saved");

  // listPools exposes redacted remote builder only (never ciphertext or plaintext secrets).
  const listed = f.store.listPools(["pool-a"])[0]!;
  expect(listed.remoteBuilder).toEqual({
    dockerHost: "tcp://docker-builder.internal:2376",
    buildkitHost: "tls://buildkit.internal:1234",
    credentialsConfigured: true,
    credentialKeys: [
      "BUILDKIT_TLS_CERT",
      "BUILDKIT_TLS_KEY",
      "DOCKER_TLS_VERIFY",
    ],
  });
  expect(JSON.stringify(listed)).not.toContain("SECRET-KEY-BODY");
  expect(JSON.stringify(listed)).not.toContain("v1:");

  const op = await f.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(f.deps, op)).outcome).toBe("created");
  expect(f.calls.create).toHaveLength(1);
  expect(f.calls.create[0]!.environment).toMatchObject({
    DOCKER_HOST: "tcp://docker-builder.internal:2376",
    BUILDKIT_HOST: "tls://buildkit.internal:1234",
    BUILDKIT_TLS_CERT: tlsCert,
    BUILDKIT_TLS_KEY: tlsKey,
    DOCKER_TLS_VERIFY: "1",
    BUILDKITE_AGENT_QUEUE: "queue-pool-a",
    BUILDKITE_AGENT_NAME: "pool-a-01",
  });
});

test("remote builder blocks createRunnerApp when credentials are unreadable or contain disallowed keys", async () => {
  const f = await fixture();
  const secrets = new SecretBox(Buffer.alloc(32, 11).toString("base64url"));
  f.deps.openRemoteBuilderCredentials = (poolId, sealed) =>
    secrets.openRemoteBuilderCredentials(poolId, sealed);

  // Ciphertext sealed for a different pool fails AAD verification before any Bunny call.
  const wrongPoolSealed = await secrets.sealRemoteBuilderCredentials(
    "other-pool",
    { BUILDKIT_AUTH_TOKEN: "tok" },
  );
  expect(
    await setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision: f.store.listPools(["pool-a"])[0]!.revision,
      actor: "fixture-actor",
      now: f.now,
      remoteBuilder: {
        buildkitHost: "tls://buildkit.internal:1234",
        sealedCredentials: wrongPoolSealed,
        credentialKeys: ["BUILDKIT_AUTH_TOKEN"],
      },
    }),
  ).toBe("saved");

  const op1 = await f.submit("pool-a", "scale", { runners: 1 });
  expect(await advance(f.deps, op1)).toEqual({
    nextAt: null,
    outcome: "remote-builder-credentials-unreadable",
  });
  expect(f.calls.create).toEqual([]);

  // Even if a tampered DB row sealed a reserved var like BUILDKITE_AGENT_TOKEN or PATH, engine refuses to dispatch.
  const tamperedSealed = await secrets.sealRemoteBuilderCredentials("pool-a", {
    PATH: "/evil",
  });
  f.observe.run(
    "UPDATE pools SET remote_builder_json = ? WHERE pool_id = 'pool-a'",
    [
      JSON.stringify({
        buildkitHost: "tls://buildkit.internal:1234",
        sealedCredentials: tamperedSealed,
        credentialKeys: ["BUILDKIT_AUTH_TOKEN"],
      }),
    ],
  );
  const op2 = await f.submit("pool-a", "scale", { runners: 1 });
  expect(await advance(f.deps, op2)).toEqual({
    nextAt: null,
    outcome: "invalid-remote-builder",
  });
  expect(f.calls.create).toEqual([]);
});

async function packingFixture(poolCeiling = 10) {
  const f = await fixture({ quota: 10, fleetCeiling: 20, poolCeiling });
  expect(
    await setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision: f.store.listPools(["pool-a"])[0]!.revision,
      actor: "fixture-actor",
      now: f.now,
      additionalRegions: ["UK"],
      volumes: [{ name: "cache", sizeGb: 5, runnerMountPath: "/cache" }],
      runnerResources: {
        limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        overrides: [],
      },
    }),
  ).toBe("saved");
  f.deps.readPodCeiling = async () => defaultPodResourceCeiling;
  f.deps.readPodPackingLimits = async () =>
    podPackingLimitsFromCeiling(defaultPodResourceCeiling, 10);
  return f;
}

test("engine provisions packed multi-container runner apps with replicas, enforces busy-sibling spin-down safety, and retires primary before remainder", async () => {
  const f = await packingFixture();
  // 1. Scale from 0 -> 10 Standard runners: provisions ONLY 2 Bunny apps (App 1: 3 containers × 3 replicas = 9; App 2: 1 container × 1 replica = 1).
  const opUp = await f.submit("pool-a", "scale", { runners: 10 });
  expect((await advance(f.deps, opUp)).outcome).toBe("created");
  expect(f.calls.create).toHaveLength(1);
  expect(f.calls.create[0]).toMatchObject({ runnerContainers: 3, replicas: 3 });

  const primaryAppId = f.runners()[0]!.appId!;
  const registerPrimary = (i: number) =>
    f.register(primaryAppId, {
      id: `pri-agent-${i}`,
      graphqlId: `gql-pri-${i}`,
      name: `pool-a-01-c${((i - 1) % 3) + 1}`,
      bunnyPodId: `pod-${primaryAppId}-${Math.ceil(i / 3)}`,
    });
  // Wait for all nine agents across the three replicas.
  registerPrimary(1);
  registerPrimary(2);
  f.advanceTime(15_000);
  expect((await advance(f.deps, opUp)).outcome).toBe("registration-pending");
  for (let i = 3; i <= 9; i++) registerPrimary(i);
  const { getOverview } = f.deps.bunny;
  const partial = await getOverview(primaryAppId);
  partial.regions[0]?.pods.splice(1);
  f.deps.bunny.getOverview = async () => partial;
  f.advanceTime(15_000);
  expect((await advance(f.deps, opUp)).outcome).toBe("containers-not-ready");
  f.deps.bunny.getOverview = getOverview;
  f.advanceTime(15_000);
  expect((await advance(f.deps, opUp)).outcome).toBe("registered");

  // Next step creates the 1-runner remainder app (no runnerContainers/replicas > 1, exact single-runner shape).
  expect((await advance(f.deps, opUp)).outcome).toBe("created");
  expect(f.calls.create).toHaveLength(2);
  expect(f.calls.create[1]!.runnerContainers).toBeUndefined();
  expect(f.calls.create[1]!.replicas).toBeUndefined();
  expect(f.calls.create.map(({ region }) => region)).toEqual(["DE", "UK"]);
  // Each replica gets its own volume, shared across its runner containers.
  expect(
    f.observe.query("SELECT volume_gb FROM runners ORDER BY slot").values(),
  ).toEqual([[15], [5]]);
  const remainderAppId = f.runners()[1]!.appId!;
  f.register(remainderAppId, { id: "rem-agent-1", graphqlId: "gql-rem-1" });
  f.advanceTime(15_000);
  expect((await advance(f.deps, opUp)).outcome).toBe("registered");
  expect((await advance(f.deps, opUp)).outcome).toBe("done");
  expect(f.runners().filter((r) => r.state === "ready")).toHaveLength(2);

  // 2. Busy-sibling spin-down safety: 1 of 9 agents in the packed primary app is busy; remainder is idle.
  // Asking to retire ONLY the packed primary app refuses while any sibling is busy!
  const primaryRunnerId = f.runners()[0]!.id;
  const remainderRunnerId = f.runners()[1]!.id;
  f.agentState("pri-agent-4").busy = true;
  const opBlocked = await f.submit("pool-a", "scale", {
    runners: 1,
    retireRunnerIds: [primaryRunnerId],
  });
  expect((await advance(f.deps, opBlocked)).outcome).toBe("no-idle-runner");
  expect(f.calls.remove).toEqual([]);

  // 3. Once ALL siblings in the packed primary app become idle, primary app retires cleanly while remainder stays ready!
  f.agentState("pri-agent-4").busy = false;
  f.advanceTime(15_000);
  let statuses = 0;
  const readStatus = f.deps.buildkite.getAgentStatus;
  f.deps.buildkite.getAgentStatus = (registration) => {
    statuses++;
    return readStatus(registration);
  };
  const outcomes = await run(f, opBlocked, false, 40);
  // Selection, initial roster, per-agent mutations and final delete checks.
  expect(statuses).toBeLessThanOrEqual(9 * f.calls.pause.length);
  expect(outcomes).toContain("final-usage-collected");
  expect(outcomes.at(-1)).toBe("done");
  expect(f.calls.pause).toHaveLength(9);
  expect(f.calls.remove).toEqual([primaryAppId]);
  expect(f.runners().map((r) => ({ id: r.id, state: r.state }))).toEqual([
    { id: primaryRunnerId, state: "deleted" },
    { id: remainderRunnerId, state: "ready" },
  ]);
});

test("the control loop promotes a packed app that registers every agent after its registration timeout", async () => {
  const f = await fixture({ quota: 10, fleetCeiling: 20, poolCeiling: 10 });
  const [pool] = f.store.listPools(["pool-a"]);
  if (!pool) throw new Error("pool-a is missing");
  expect(
    await setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision: pool.revision,
      actor: "fixture-actor",
      now: f.now,
      runnerResources: {
        limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        overrides: [],
      },
    }),
  ).toBe("saved");
  f.deps.readPodCeiling = async () => defaultPodResourceCeiling;
  f.deps.readPodPackingLimits = async () =>
    podPackingLimitsFromCeiling(defaultPodResourceCeiling, 10);
  const id = await f.submit("pool-a", "scale", {
    runners: 3,
    packing: [
      { appIndex: 1, role: "primary", containersPerPod: 3, replicas: 1 },
    ],
  });
  expect((await advance(f.deps, id)).outcome).toBe("created");
  const appId = f.runners()[0]?.appId;
  if (!appId) throw new Error("the packed app was not recorded");
  const register = (i: number) =>
    f.registrations.push({
      id: `agent-${i}`,
      graphqlId: `gql-${i}`,
      name: `pool-a-01-c${i}`,
      queue: "queue-pool-a",
      connectionState: "connected",
      jobId: null,
      lastJobFinishedAt: null,
      bunnyAppId: appId,
      bunnyPodId: `pod-${appId}`,
      bunnyRegion: "DE",
      runnerRelease: "0.2.0",
    });
  register(1);
  f.advanceTime(15 * 60_000);
  expect((await advance(f.deps, id)).outcome).toBe("registration-timeout");

  const loop = { ...f.deps, store: f.store };
  register(2);
  await runPass(loop);
  expect(f.runners().map(({ state }) => state)).toEqual(["starting"]);

  register(3);
  const app = await f.deps.bunny.getApp(appId);
  const overview = await f.deps.bunny.getOverview(appId);
  f.deps.bunny.getOverview = async () => overview;
  f.deps.bunny.getApp = async () => app;
  const last = f.registrations.at(-1);
  if (!last) throw new Error("missing registration");
  last.name = "pool-a-01-c2";
  await runPass(loop);
  expect(f.runners().map(({ state }) => state)).toEqual(["starting"]);
  last.name = "pool-a-01-c3";
  overview.status = "progressing";
  await runPass(loop);
  expect(f.runners().map(({ state }) => state)).toEqual(["starting"]);
  overview.status = "active";
  app.status = "progressing";
  await runPass(loop);
  expect(f.runners().map(({ state }) => state)).toEqual(["starting"]);
  app.status = "active";
  const region = overview.regions[0];
  if (!region) throw new Error("missing region");
  region.status = "progressing";
  await runPass(loop);
  expect(f.runners().map(({ state }) => state)).toEqual(["starting"]);
  region.status = "active";
  await runPass(loop);
  expect(f.runners().map(({ state }) => state)).toEqual(["ready"]);
});

async function packedPool(poolCeiling = 10) {
  const f = await packingFixture(poolCeiling);
  // Seed one ready packed 3x1 primary app (3 containers in 1 pod).
  const opUp = await f.submit("pool-a", "scale", {
    runners: 3,
    packing: [
      { appIndex: 1, role: "primary", containersPerPod: 3, replicas: 1 },
    ],
  });
  expect((await advance(f.deps, opUp)).outcome).toBe("created");
  const oldRunner = f.runners()[0]!;
  const oldAppId = oldRunner.appId!;
  for (let i = 1; i <= 3; i++)
    f.register(oldAppId, {
      id: `old-agent-${i}`,
      graphqlId: `gql-old-${i}`,
      name: `pool-a-01-c${i}`,
    });
  f.advanceTime(15_000);
  expect((await advance(f.deps, opUp)).outcome).toBe("registered");
  expect((await advance(f.deps, opUp)).outcome).toBe("done");

  return { f, oldRunner, oldAppId };
}

test("a packed shutdown keeps its pauses across steps, then reconciles a lost delete response for all siblings", async () => {
  const { f, oldAppId } = await packedPool();
  f.agentState("old-agent-1").busy = true;
  await triggerBudgetShutdown(f);
  const op = await f.submit("pool-a", "scale", { runners: 0, shutdown: true });
  expect((await run(f, op, false, 15, "drain-job-running")).at(-1)).toBe(
    "drain-job-running",
  );
  expect(f.calls.pause).toHaveLength(3);
  expect(f.calls.remove).toEqual([]);
  expect(f.runners()[0]?.state).toBe("draining");
  f.restart();
  f.agentState("old-agent-1").busy = false;
  const remove = f.behaviour.remove;
  f.behaviour.remove = async (id) => {
    await remove(id);
    throw new ProviderWriteError("unavailable", undefined, { uncertain: true });
  };
  const getAgent = f.deps.buildkite.getAgent;
  f.deps.buildkite.getAgent = async (id) => {
    const read = await getAgent(id);
    return id === "old-agent-1"
      ? { ...read, connectionState: "connected" }
      : read;
  };
  await run(f, op, false, 10, "drain-mutation-readback");
  expect(f.runners()[0]?.state).toBe("deleting");
  f.deps.buildkite.getAgent = getAgent;
  expect((await run(f, op, false)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([oldAppId]);
  expect(f.calls.pause).toHaveLength(3);
});

test.each(["operator", "expiry", "extra", "hold"])(
  "packed retirement preserves external pauses and rechecks the whole app before deletion (%s)",
  async (change) => {
    const { f, oldAppId } = await packedPool();
    await triggerBudgetShutdown(f);
    const op = await f.submit("pool-a", "scale", {
      runners: 0,
      shutdown: true,
    });
    await run(f, op, false, 15, "final-usage-collected");
    const changedPause = change === "operator" || change === "expiry";
    if (change === "operator") f.agentState("old-agent-1").note = "maintenance";
    if (change === "expiry") f.agentState("old-agent-1").timeout = 120;
    if (change === "extra") {
      f.register(oldAppId, { id: "unexpected" });
      expect((await advance(f.deps, op)).outcome).toBe("drain-observation");
    }
    if (!changedPause)
      f.observe.run(
        "UPDATE budget_state SET hold_json = NULL, version = version + 1",
      );
    await run(f, op, false);
    expect(f.calls.remove).toEqual([]);
    expect(f.calls.resume.toSorted()).toEqual(
      changedPause
        ? ["old-agent-2", "old-agent-3"]
        : ["old-agent-1", "old-agent-2", "old-agent-3"],
    );
    expect(f.agentState("old-agent-1").paused).toBe(changedPause);
    expect(f.runners()[0]?.state).toBe("ready");
  },
);

test("a stopped registration cannot block cancellation of other packed pauses", async () => {
  const { f } = await packedPool();
  await triggerBudgetShutdown(f);
  const op = await f.submit("pool-a", "scale", { runners: 0, shutdown: true });
  await run(f, op, false, 15, "final-usage-collected");
  const stopped = f.registrations.find((r) => r.id === "old-agent-3");
  if (!stopped) throw new Error("missing sibling");
  stopped.connectionState = "stopped";
  f.observe.run(
    "UPDATE budget_state SET hold_json = NULL, version = version + 1",
  );
  await run(f, op, false, 10, "resume-agent-sent");
  await run(f, op, false, 10, "resume-agent-sent");
  expect(f.calls.resume.toSorted()).toEqual(["old-agent-1", "old-agent-2"]);
  expect(f.runners()[0]?.state).toBe("draining");
  f.restart();
  stopped.connectionState = "connected";
  // Sibling readbacks outlast the stopped target's original cleanup window.
  f.advanceTime(60_000);
  expect(await run(f, op, false)).not.toContain("retirement-needs-attention");
  expect(f.calls.resume.at(-1)).toBe("old-agent-3");
  expect(f.calls.remove).toEqual([]);
});

test("a rejected sibling pause releases only the confirmed pauses", async () => {
  const { f, oldRunner } = await packedPool();
  const pause = f.behaviour.pause;
  f.behaviour.pause = async (id, request) => {
    if (id === "old-agent-2")
      throw new ProviderWriteError("conflict", 422, { uncertain: false });
    await pause(id, request);
  };
  const op = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: oldRunner.id },
    oldRunner.id,
  );
  expect((await run(f, op, false)).at(-1)).toBe("retirement-dispatch-skipped");
  expect(f.calls.remove).toEqual([]);
  expect(f.calls.resume).toEqual(["old-agent-1"]);
});

test("replace-runner completes cleanly on a packed multi-container app without stalling on replacement-preflight-unknown", async () => {
  const { f, oldRunner, oldAppId } = await packedPool();
  // A live save changes each runner's limits: the replacement keeps the app's 3x1 geometry, and so its capacity.
  expect(
    await setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision: poolRevision(f),
      actor: "fixture-actor",
      now: f.now,
      runnerResources: {
        limits: { cpuMillis: 1_000, memoryMiB: 4_096 },
        overrides: [],
      },
    }),
  ).toBe("saved");
  // Replace the packed 3x1 app (create-first since 3 + 3 = 6 <= poolCeiling 10).
  f.agentState("old-agent-2").busy = true;
  const opReplace = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: oldRunner.id },
    oldRunner.id,
  );
  expect((await advance(f.deps, opReplace)).outcome).toBe("replacement-first");
  expect((await advance(f.deps, opReplace)).outcome).toBe("created");
  expect(f.calls.create).toHaveLength(2);
  expect(f.calls.create[1]).toMatchObject({
    runnerContainers: 3,
    environment: expect.objectContaining({
      BK_BUNNY_JOB_CPU_MILLIS: "1000",
      BK_BUNNY_JOB_MEMORY_MIB: "4096",
    }),
  });

  const newRunner = f.runners().find((r) => r.id !== oldRunner.id)!;
  const newAppId = newRunner.appId!;
  for (let i = 1; i <= 3; i++)
    f.register(newAppId, {
      id: `new-agent-${i}`,
      graphqlId: `gql-new-${i}`,
      name: `pool-a-02-c${i}`,
    });
  f.advanceTime(15_000);
  expect((await advance(f.deps, opReplace)).outcome).toBe("registered");
  expect((await run(f, opReplace, false, 10, "drain-job-running")).at(-1)).toBe(
    "drain-job-running",
  );
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.remove).toEqual([]);
  const sibling = f.registrations.find((r) => r.id === "old-agent-3");
  if (!sibling) throw new Error("missing sibling");
  sibling.id = "renewed-agent";
  sibling.bunnyPodId = "unrelated-pod";
  expect((await advance(f.deps, opReplace)).outcome).toBe("drain-observation");
  sibling.bunnyPodId = `pod-${oldAppId}`;
  f.agentState("old-agent-2").busy = false;
  f.observe.run(
    "INSERT INTO runner_activity (runner_id, generation, observed_at) VALUES (?, 1, ?)",
    [oldRunner.id, f.now],
  );
  // After the first pause a different registration cannot take its place.
  await run(f, opReplace, false, 10, "pause-agent-sent");
  sibling.id = "late-agent";
  await run(f, opReplace, false, 5, "drain-observation");
  expect(f.calls.pause).toHaveLength(1);
  sibling.id = "renewed-agent";
  // Retiring the old packed app deletes oldAppId and finishes cleanly to done.
  expect((await run(f, opReplace, false)).at(-1)).toBe("done");
  expect(f.calls.pause).toMatchObject([
    { id: "old-agent-1" },
    { id: "old-agent-2" },
    { id: "renewed-agent" },
  ]);
  expect(f.calls.remove).toEqual([oldAppId]);
  expect(f.runners().map((r) => ({ id: r.id, state: r.state }))).toEqual([
    { id: oldRunner.id, state: "deleted" },
    { id: newRunner.id, state: "ready" },
  ]);
  const storedLimits = f.observe
    .query("SELECT resource_limits_json FROM runners WHERE runner_id = ?")
    .get(newRunner.id) as {
    resource_limits_json: string;
  };
  expect(JSON.parse(storedLimits.resource_limits_json)).toMatchObject({
    containersPerPod: 3,
    replicas: 1,
    packingAppIndex: 1,
    packingRole: "primary",
  });
});

test.each([
  "larger",
  "cap",
  "infeasible",
  "override",
  "limit changed",
  "refresh failed",
  "unknown",
])(
  "a saved packed setup keeps three agents in one app or retains the original (%s)",
  async (change) => {
    const createFirst = change === "cap";
    const { f, oldAppId, oldRunner } = await packedPool(createFirst ? 10 : 3);
    expect(
      await setPoolConfiguration(f.store, {
        poolId: "pool-a",
        revision: poolRevision(f),
        actor: "fixture-actor",
        now: f.now,
        runnerResources: {
          limits:
            change === "larger"
              ? { cpuMillis: 3000, memoryMiB: 12288 }
              : { cpuMillis: 2000, memoryMiB: 8192 },
          ...(change !== "larger" ? { maxRunnersPerPod: 1 } : {}),
          overrides:
            change === "override" ? [{ slot: 1, cpuMillis: 1000 }] : [],
        },
      }),
    ).toBe("saved");
    const [decision] = await runPass({ ...f.deps, store: f.store });
    expect(decision?.outcome).toBe("submitted");
    const op = decision?.operationId;
    if (!op) throw new Error("no setup rollout");
    expect(
      f.observe.query("SELECT reason FROM operations WHERE id = ?").get(op),
    ).toEqual({ reason: "config-rollout" });
    const draining = change === "limit changed" || change === "refresh failed";
    if (draining) await run(f, op, false, 20, "final-usage-collected");
    if (change === "refresh failed")
      f.deps.readPodCeiling = async (mode) => {
        if (mode === "refresh") throw new Error("Bunny limits unavailable");
        return defaultPodResourceCeiling;
      };
    if (change === "infeasible" || change === "limit changed")
      f.deps.readPodPackingLimits = async () =>
        podPackingLimitsFromCeiling(defaultPodResourceCeiling, 2);
    if (change === "unknown")
      f.deps.readPodPackingLimits = async () => {
        throw new Error("provider limits unavailable");
      };
    if (!createFirst && change !== "larger") {
      expect((await run(f, op, false, 20)).at(-1)).toBe(
        change === "unknown" || change === "refresh failed"
          ? "replacement-packing-unknown"
          : "replacement-packing-infeasible",
      );
      expect(f.calls.remove).toEqual([]);
      expect(f.calls.create).toHaveLength(1);
      expect(f.runners()[0]?.state).toBe("ready");
      expect(f.calls.pause).toHaveLength(draining ? 3 : 0);
      expect(f.calls.resume).toHaveLength(f.calls.pause.length);
      return;
    }
    const path = await run(f, op, false, 20, "created");
    expect(path[0]).toBe(
      createFirst ? "replacement-first" : "retirement-started",
    );
    expect(f.calls.remove).toEqual(createFirst ? [] : [oldAppId]);
    expect(f.calls.create[1]?.runnerContainers).toBeUndefined();
    expect(f.calls.create[1]?.replicas).toBe(3);
    const app = f.runners().find((r) => r.id !== oldRunner.id)?.appId;
    if (!app) throw new Error("missing successor");
    for (let i = 1; i <= 3; i++)
      f.register(app, { bunnyPodId: `pod-${app}-${i}` });
    expect((await run(f, op, false)).at(-1)).toBe("done");
    expect(f.calls.remove).toEqual([oldAppId]);
    expect(f.calls.create).toHaveLength(2);
    expect(
      f.observe
        .query(
          "SELECT json_extract(resource_limits_json, '$.containersPerPod'), json_extract(resource_limits_json, '$.replicas') FROM runners WHERE state = 'ready'",
        )
        .values(),
    ).toEqual([[1, 3]]);
  },
);

test.each(["source", "lease", "retry"])(
  "a forced replacement withholds an expired successor proof during %s",
  async (delay) => {
    const { f, oldRunner, oldAppId } = await packedPool();
    const op = await f.submit(
      "pool-a",
      "replace-runner",
      { runnerId: oldRunner.id, force: true },
      oldRunner.id,
    );
    await run(f, op, false, 4, "created");
    const next = f.runners().at(-1);
    if (!next?.appId) throw new Error("missing successor");
    for (let i = 1; i <= 3; i++)
      f.register(next.appId, {
        id: `next-${i}`,
        graphqlId: `gql-next-${i}`,
        name: `${next.name}-c${i}`,
      });
    await run(f, op, false, 4, "registered");
    // Preserve an earlier hold even when it carries the same note.
    Object.assign(f.agentState("old-agent-2"), {
      paused: true,
      note: `MagicKites forced replacement (${op})`,
    });
    Object.assign(f.agentState("old-agent-3"), {
      paused: true,
      note: "operator",
    });
    const prior = delay === "retry";
    if (prior) {
      f.behaviour.remove = async () => {
        throw new ProviderWriteError("unavailable", 503, { uncertain: true });
      };
      const first = await advance(f.deps, op);
      expect(first.outcome).toBe("forced-delete-unavailable");
      f.restart();
      f.advanceTime((first.nextAt ?? f.now) - f.now);
      f.agentState("old-agent-1").paused = false;
    }
    if (delay === "lease") {
      expireSuccessorAtLease(f, op, "forced-delete-intent", "next-3");
    } else {
      const busy = f.registrations.find((reg) => reg.id === "old-agent-1");
      if (!busy) throw new Error("missing original agent");
      busy.job = runningJob;
      f.agentState(busy.id).busy = true;
      const pause = f.behaviour.pause;
      f.behaviour.pause = async (id, request) => {
        await pause(id, request);
        f.agentState("next-3").paused = true;
        f.advanceTime(5_000);
        // The hold took effect even if its acknowledgement was lost.
        if (!prior)
          throw new ProviderWriteError("unavailable", 503, { uncertain: true });
      };
    }
    expect((await advance(f.deps, op)).outcome).toBe(
      "successor-health-read-unavailable",
    );
    expect(f.calls.cancel).toEqual([]);
    expect(f.calls.remove).toEqual(prior ? [oldAppId] : []);
    expect(f.calls.resume).toEqual(prior ? [] : ["old-agent-1"]);
    expect(f.agentState("old-agent-2").paused).toBe(true);
    expect(f.agentState("old-agent-3").paused).toBe(true);
    expect(await f.view(op)).toMatchObject({ uncertain: prior });
    expect(
      f.observe
        .query(
          "SELECT json_extract(progress_json, '$.forcedDeleteApp') AS app FROM operations WHERE id = ?",
        )
        .get(op),
    ).toEqual({ app: prior ? oldAppId : null });
  },
);

test("a rejected forced retry keeps holds while an earlier delete might still complete", async () => {
  const { f, oldRunner } = await packedPool(3);
  const op = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: oldRunner.id, force: true },
    oldRunner.id,
  );
  f.behaviour.remove = async () => {
    throw new ProviderWriteError("unavailable", 503, { uncertain: true });
  };
  const first = await advance(f.deps, op);
  expect(first.outcome).toBe("forced-delete-unavailable");
  f.restart();
  f.advanceTime((first.nextAt ?? f.now) - f.now);
  f.behaviour.remove = async () => {
    throw new ProviderWriteError("rate-limited", 429, { uncertain: false });
  };
  expect((await advance(f.deps, op)).outcome).toBe(
    "forced-delete-rate-limited",
  );
  expect(f.calls.pause).toHaveLength(3);
  expect(f.calls.resume).toEqual([]);
});

test.each([false, true])(
  "forced replacement recovers after app removal and a limits outage (expired %s)",
  async (expired) => {
    const { f, oldRunner, oldAppId } = await packedPool(3);
    const op = await f.submit(
      "pool-a",
      "replace-runner",
      { runnerId: oldRunner.id, force: true },
      oldRunner.id,
    );
    const remove = f.behaviour.remove;
    f.behaviour.remove = async () => {
      throw new ProviderWriteError("unavailable", 503, { uncertain: true });
    };
    const first = await advance(f.deps, op);
    expect(first.outcome).toBe("forced-delete-unavailable");
    f.restart();
    f.advanceTime((first.nextAt ?? f.now) - f.now);
    const ceiling = f.deps.readPodCeiling;
    f.deps.readPodCeiling = async () => {
      throw new Error("unavailable");
    };
    const retry = await advance(f.deps, op);
    expect(retry.outcome).toBe("replacement-packing-unknown");
    expect(retry.nextAt).not.toBeNull();
    if (expired) {
      f.advanceTime(3_600_000);
      expect((await advance(f.deps, op)).outcome).toBe(
        "forced-delete-unconfirmed",
      );
    }
    await remove(oldAppId);
    f.registrations.length = 0;
    f.restart();
    f.advanceTime(expired ? 120_000 : (retry.nextAt ?? f.now) - f.now);
    expect((await advance(f.deps, op)).outcome).toBe("forced-retirement");
    f.deps.readPodCeiling = async (mode) => {
      if (mode) throw new Error("unavailable");
      return { cpuMillis: 1000, memoryBytes: 4 * 1024 ** 3 };
    };
    const hold = await advance(f.deps, op);
    expect(hold.outcome).toBe("replacement-packing-unknown");
    expect(hold.nextAt).not.toBeNull();
    f.restart();
    f.advanceTime((hold.nextAt ?? f.now) - f.now);
    if (ceiling) f.deps.readPodCeiling = ceiling;
    else delete f.deps.readPodCeiling;
    expect((await advance(f.deps, op)).outcome).toBe("created");
    expect(f.calls.create[1]?.runnerContainers).toBe(3);
    expect(f.calls.remove).toEqual([oldAppId]);
  },
);

test("an expired forced delete releases capacity only after the original is still serving past settlement", async () => {
  const { f, registration, replace } = await blockingRunner({ poolCeiling: 1 });
  f.behaviour.remove = async () => {
    throw new ProviderWriteError("unavailable", 503, { uncertain: true });
  };
  const id = await replace(true);
  expect((await advance(f.deps, id)).outcome).toBe("forced-delete-unavailable");
  f.advanceTime(3_600_000);
  expect((await advance(f.deps, id)).outcome).toBe("forced-delete-unconfirmed");
  f.restart();
  f.advanceTime(3_600_000);
  expect((await advance(f.deps, id)).nextAt).not.toBeNull();
  f.advanceTime(4_000_000);
  registration.connectionState = "disconnected";
  expect((await advance(f.deps, id)).nextAt).not.toBeNull();
  registration.connectionState = "connected";
  f.advanceTime(120_000);
  expect((await advance(f.deps, id)).nextAt).toBeNull();
  expect(f.calls.remove).toHaveLength(1);
  await f.submit("pool-a", "scale", { runners: 1 });
});

test("a definitive forced delete refusal releases a new supervisor hold", async () => {
  const f = await fixture({ poolCeiling: 1 });
  f.observe.run(
    "UPDATE pools SET routing_backend='shared' WHERE pool_id='pool-a'",
  );
  f.deps.telemetryUrl = "https://ci.example.org/v1/telemetry";
  const [runner] = await poolOf(f, 1);
  if (!runner) throw new Error("missing runner");
  const op = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner.id, force: true },
    runner.id,
  );
  f.behaviour.remove = async () => {
    throw new ProviderWriteError("rate-limited", 429, { uncertain: false });
  };
  expect((await advance(f.deps, op)).outcome).toBe(
    "forced-delete-rate-limited",
  );
  expect(
    f.observe.query("SELECT supervisor_pause_note FROM runners").get(),
  ).toEqual({ supervisor_pause_note: null });
});

test("a refused forced delete releases its own packed pauses before a limits outage stops retry", async () => {
  const { f, oldRunner } = await packedPool(3);
  const op = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: oldRunner.id, force: true },
    oldRunner.id,
  );
  f.behaviour.remove = async () => {
    // Another operator replaces a pause after the send.
    f.agentState("old-agent-2").note = "operator";
    throw new ProviderWriteError("rate-limited", 429, { uncertain: false });
  };
  const first = await advance(f.deps, op);
  expect(first.outcome).toBe("forced-delete-rate-limited");
  f.advanceTime((first.nextAt ?? f.now) - f.now);
  f.restart();
  f.deps.readPodCeiling = async () => {
    throw new Error("unavailable");
  };
  expect((await advance(f.deps, op)).outcome).toBe(
    "replacement-packing-unknown",
  );
  expect(f.calls.resume.toSorted()).toEqual(["old-agent-1", "old-agent-3"]);
  expect(f.agentState("old-agent-2").paused).toBe(true);
  expect(f.calls.remove).toHaveLength(1);
});

test("a saved sidecar named runner-1 cannot displace a packed runner", async () => {
  const { f, oldRunner } = await packedPool(3);
  expect(
    await setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision: poolRevision(f),
      actor: "fixture-actor",
      now: f.now,
      extraContainers: [{ ...cacheSidecar, name: "runner-1" }],
    }),
  ).toBe("saved");
  const op = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: oldRunner.id },
    oldRunner.id,
  );
  expect((await advance(f.deps, op)).outcome).toBe(
    "replacement-packing-infeasible",
  );
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.remove).toEqual([]);
});

async function packedRemainder(poolCeiling: number) {
  const f = await packingFixture(poolCeiling);
  // Provision 10 runners as 3x3 primary (1 row, 9 agents) + 1x1 remainder (1 row, 1 agent).
  const opUp = await f.submit("pool-a", "scale", {
    runners: 10,
    packing: [
      { appIndex: 1, role: "primary", containersPerPod: 3, replicas: 3 },
      { appIndex: 2, role: "remainder", containersPerPod: 1, replicas: 1 },
    ],
  });
  expect((await advance(f.deps, opUp)).outcome).toBe("created");
  const primaryRunner = f.runners()[0]!;
  if (!primaryRunner.appId) throw new Error("missing primary app");
  for (let i = 1; i <= 9; i++) {
    f.registrations.push({
      id: `pri-${i}`,
      graphqlId: `gql-pri-${i}`,
      name: `pool-a-01-c${((i - 1) % 3) + 1}`,
      queue: "queue-pool-a",
      connectionState: "connected",
      jobId: null,
      lastJobFinishedAt: null,
      bunnyAppId: primaryRunner.appId!,
      bunnyPodId: `pod-${primaryRunner.appId}-${Math.ceil(i / 3)}`,
      bunnyRegion: "DE",
      runnerRelease: "0.2.0",
    });
  }
  f.advanceTime(15_000);
  expect((await advance(f.deps, opUp)).outcome).toBe("registered");

  expect((await advance(f.deps, opUp)).outcome).toBe("created");
  const remainderRunner = f.runners()[1]!;
  f.register(remainderRunner.appId!);
  f.advanceTime(15_000);
  expect((await advance(f.deps, opUp)).outcome).toBe("registered");
  expect((await advance(f.deps, opUp)).outcome).toBe("done");

  return { f, primaryRunner, remainderRunner };
}

test.each([
  "disconnected",
  "paused",
  "release",
  "queue",
  "pod",
  "duplicate",
  "partial",
  "slow",
  "forced",
])(
  "a packed successor must still cover every slot before removal (%s)",
  async (change) => {
    const { f, primaryRunner } = await packedRemainder(20);
    const forced = change === "forced";
    const op = await f.submit(
      "pool-a",
      "replace-runner",
      { runnerId: primaryRunner.id, force: forced },
      primaryRunner.id,
    );
    expect((await run(f, op, false, 4, "created")).at(-1)).toBe("created");
    const next = f.runners().at(-1);
    if (!next?.appId) throw new Error("missing successor");
    for (let i = 0; i < 9; i++)
      f.register(next.appId, {
        id: `next-${i}`,
        graphqlId: `gql-next-${i}`,
        name: `${next.name}-c${(i % 3) + 1}`,
        bunnyPodId: `pod-${next.appId}-${Math.floor(i / 3) + 1}`,
      });
    const checkpoint = forced ? "registered" : "final-usage-collected";
    expect((await run(f, op, false, 50, checkpoint)).at(-1)).toBe(checkpoint);
    const last = f.registrations.find((r) => r.id === "next-8");
    if (!last) throw new Error("missing last sibling");
    if (change === "disconnected") last.connectionState = "disconnected";
    if (change === "paused" || forced) f.agentState(last.id).paused = true;
    if (change === "release") last.runnerRelease = "0.1.0";
    if (change === "queue") last.queue = "other-queue";
    if (change === "pod") last.bunnyPodId = "unrelated";
    if (change === "duplicate") last.id = "next-0";
    const sizes: number[] = [];
    if (change === "partial" || change === "slow")
      f.deps.buildkite.getAgentStatuses = async (regs) => {
        sizes.push(regs.length);
        if (change === "slow") f.advanceTime(5_000);
        return Promise.all(
          regs.map((r) =>
            r.id === last.id ? null : f.deps.buildkite.getAgentStatus(r),
          ),
        );
      };
    const outcomes = await run(f, op, false, 50);
    expect(outcomes).toContain(
      change === "partial"
        ? "successor-health-read-invalid-response"
        : change === "slow"
          ? "successor-health-read-unavailable"
          : "successor-unhealthy",
    );
    if (change === "partial") expect(sizes).toEqual([8, 1]);
    if (change === "slow") expect(sizes).toEqual([8]);
    expect(f.calls.remove).toEqual([]);
    expect(f.calls.pause).toHaveLength(forced ? 0 : 9);
    expect(f.calls.resume).toHaveLength(f.calls.pause.length);
    expect(f.runners().find((r) => r.id === primaryRunner.id)?.state).toBe(
      "ready",
    );
  },
);

test.each(["preflight", "draining", "new slot"])(
  "packed remainder checks its successor slot before removal (%s)",
  async (stage) => {
    const { f, remainderRunner } = await packedRemainder(
      stage === "new slot" ? 12 : 10,
    );
    if (stage === "new slot")
      expect(
        await setPoolConfiguration(f.store, {
          poolId: "pool-a",
          revision: poolRevision(f),
          actor: "fixture-actor",
          now: f.now,
          runnerResources: {
            limits: { cpuMillis: 1000 },
            overrides: [{ slot: 3, cpuMillis: 2000 }],
          },
        }),
      ).toBe("saved");
    const op = await f.submit(
      "pool-a",
      "replace-runner",
      { runnerId: remainderRunner.id, steady: 10 },
      remainderRunner.id,
    );
    if (stage === "draining")
      await run(f, op, false, 20, "final-usage-collected");
    f.deps.readPodCeiling = async () => ({
      ...defaultPodResourceCeiling,
      cpuMillis: 1000,
    });
    expect((await run(f, op, false, 20)).at(-1)).toBe(
      "replacement-packing-infeasible",
    );
    expect(f.calls.remove).toEqual([]);
    expect(f.calls.create).toHaveLength(2);
    expect(f.calls.pause).toHaveLength(stage === "draining" ? 1 : 0);
    expect(f.calls.resume).toHaveLength(f.calls.pause.length);
    expect(f.runners().map((r) => r.state)).toEqual(["ready", "ready"]);
  },
);

test("replace-runner refreshing a 1x1 remainder in a 10-runner packed pool (3x3 + 1x1) uses total agent capacity for restoreTo and never shrinks the 3x3 app", async () => {
  const { f, primaryRunner, remainderRunner } = await packedRemainder(12);
  // Refresh the 1x1 remainder app: occupied must be 10 (not 2 rows!), so restoreTo must be 11 (not 3!).
  const opRefresh = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: remainderRunner.id, steady: 10 },
    remainderRunner.id,
  );
  expect((await advance(f.deps, opRefresh)).outcome).toBe("replacement-first");
  const opRow = f.observe
    .query("SELECT progress_json FROM operations WHERE id = ?")
    .get(opRefresh) as { progress_json: string };
  expect(JSON.parse(opRow.progress_json)).toMatchObject({
    restoreTo: 11,
    thenRetire: remainderRunner.id,
    replacePacking: {
      appIndex: 2,
      role: "remainder",
      containersPerPod: 1,
      replicas: 1,
    },
  });

  // Next step creates the replacement 1x1 remainder (never retiring or touching the 3x3 primary app!).
  expect((await advance(f.deps, opRefresh)).outcome).toBe("created");
  const newRemainder = f
    .runners()
    .find((r) => r.id !== primaryRunner.id && r.id !== remainderRunner.id)!;
  f.register(newRemainder.appId!);
  f.advanceTime(15_000);
  expect((await advance(f.deps, opRefresh)).outcome).toBe("registered");
  expect((await run(f, opRefresh, false, 40)).at(-1)).toBe("done");

  // Only the old 1x1 remainder was deleted; the 3x3 primary app stayed untouched and ready (total 10 runners preserved!).
  expect(f.calls.remove).toEqual([remainderRunner.appId!]);
  expect(f.runners().map((r) => ({ id: r.id, state: r.state }))).toEqual([
    { id: primaryRunner.id, state: "ready" },
    { id: remainderRunner.id, state: "deleted" },
    { id: newRemainder.id, state: "ready" },
  ]);
});

test("a domain move rolls an idle runner onto the new telemetry URL without changing the image", async () => {
  const f = await fixture();
  const previous = "https://old.example.org/v1/telemetry";
  f.deps.telemetryUrl = previous;
  await poolOf(f, 1);
  f.deps.telemetryUrl = "https://ci.example.org/v1/telemetry";
  const old = f.registrations[0]!;
  const agent = f.agentState(old.id);
  agent.busy = true;
  // No environment readback from the provider is available.
  const loop = { ...f.deps, store: f.store, refreshLegacyTelemetry: true };
  expect((await runPass(loop))[0]?.outcome).toBe("upgrade-waiting-for-idle");
  expect(f.calls.remove).toEqual([]);
  agent.busy = false;
  f.advanceTime(60_000);
  const [move] = await runPass(loop);
  expect(move?.outcome).toBe("submitted");
  await run(f, move!.operationId!);
  expect(f.calls.remove).toEqual([old.bunnyAppId!]);
  expect(
    f.calls.create.map(({ environment }) => environment.BK_BUNNY_TELEMETRY_URL),
  ).toEqual([previous, f.deps.telemetryUrl]);
  expect((await runPass(loop))[0]?.outcome).toBe("no-policy");
  expect(
    f.observe
      .query("SELECT telemetry_url FROM runners WHERE state = 'ready'")
      .get(),
  ).toEqual({ telemetry_url: f.deps.telemetryUrl });
});

test("legacy reporting runners refresh once with aliases and a usable base image", async () => {
  const f = await fixture();
  f.deps.telemetryUrl = "https://ci.example.org/v1/telemetry";
  await poolOf(f, 1);
  const loop = { ...f.deps, store: f.store, refreshLegacyTelemetry: true };
  f.observe.run("UPDATE runners SET telemetry_url = NULL");
  expect(
    (await runPass({ ...loop, refreshLegacyTelemetry: false }))[0]?.outcome,
  ).toBe("no-policy");
  const [move] = await runPass(loop);
  expect(move?.outcome).toBe("submitted");
  await run(f, move!.operationId!);
  expect((await runPass({ ...loop }))[0]?.outcome).toBe("no-policy");
  expect(f.calls.create).toHaveLength(2);
  expect(f.calls.remove).toHaveLength(1);
});

test("domain moves skip runners without telemetry or pools without a configured base image", async () => {
  const f = await fixture();
  await poolOf(f, 1);
  const loop = {
    ...f.deps,
    store: f.store,
    telemetryUrl: "https://ci.example.org/v1/telemetry",
    refreshLegacyTelemetry: true,
  };
  expect((await runPass(loop))[0]?.outcome).toBe("no-policy");
  f.observe.run(
    "UPDATE runners SET telemetry_url = 'https://old.example.org/v1/telemetry', telemetry_token_hash = zeroblob(32)",
  );
  f.observe.run(
    "UPDATE pools SET image_digest = NULL, image_namespace = NULL, image_name = NULL",
  );
  expect((await runPass(loop))[0]?.outcome).toBe("no-policy");
  expect(f.calls.remove).toEqual([]);
  expect(f.calls.create).toHaveLength(1);
});

test("shared runners get distinct supervisor credentials and retire them with the app", async () => {
  const f = await fixture();
  f.observe.run(
    `UPDATE pools SET routing_backend = 'shared', additional_regions_json = '["SG"]' WHERE pool_id = 'pool-a'`,
  );
  f.deps.telemetryUrl = "https://ci-admin.example.test/v1/telemetry";
  await run(
    f,
    await f.submit("pool-a", "scale", {
      runners: 2,
      packing: [
        { appIndex: 1, role: "primary", containersPerPod: 2, replicas: 1 },
      ],
    }),
  );
  const ready = f.runners().filter((runner) => runner.state === "ready");
  expect(ready).toHaveLength(2);
  expect(f.calls.create.map(({ region }) => region)).toEqual(["DE", "SG"]);
  f.observe
    .run(`INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at)
    SELECT 'observed', runner_id, app_id, 'UK', 1, 1 FROM runners WHERE slot = 1`);
  await runPass({ ...f.deps, store: f.store });
  expect(
    f.observe
      .query(
        "SELECT value ->> '$.region' FROM analytics_samples, json_each(runners_json) WHERE pool_id = 'pool-a' ORDER BY value ->> '$.runnerId'",
      )
      .values(),
  ).toEqual([["UK"], ["SG"]]);
  const tokens = new Set<string>();
  for (const [index, runner] of ready.entries()) {
    const { environment } = f.calls.create[index]!;
    expect(environment.MAGICKITES_RUNNER_ID).toBe(runner.id);
    expect(environment.MAGICKITES_MANAGER_URL).toBe(
      "https://ci-admin.example.test",
    );
    expect(environment).not.toHaveProperty("BUILDKITE_AGENT_TOKEN");
    expect(environment.RUNNER_MODE).toBe("supervised");
    expect(environment.BUILDKITE_AGENT_QUEUE).toBe("queue-pool-a");
    expect(environment).not.toHaveProperty("BK_BUNNY_TELEMETRY_TOKEN");
    const token = environment.MAGICKITES_RUNNER_TOKEN!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    tokens.add(token);
    const row = f.observe
      .query(
        `SELECT hex(token_hash) AS digest, scopes, expires_at - issued_at AS ttl,
      revoked_at, telemetry_token_hash FROM runner_credentials JOIN runners USING(runner_id) WHERE runner_id = ?`,
      )
      .get(runner.id);
    expect(row).toEqual({
      digest: new Bun.CryptoHasher("sha256")
        .update(token)
        .digest("hex")
        .toUpperCase(),
      scopes: JSON.stringify([
        "work-order:claim",
        "work-order:report",
        "telemetry:write",
      ]),
      ttl: 900_000,
      revoked_at: null,
      telemetry_token_hash: null,
    });
  }
  expect(tokens.size).toBe(2);
  await poolOf(f, 1);
  const remaining = f.runners().find((runner) => runner.state === "ready")!;
  expect(
    f.observe
      .query(
        "SELECT runner_id FROM runner_credentials WHERE revoked_at IS NULL",
      )
      .all(),
  ).toEqual([{ runner_id: remaining.id }]);
  await markRunnerAppMissing(
    f.store,
    f.deps.lease()!,
    remaining.id,
    remaining.appId!,
    f.now,
  );
  expect(
    f.observe
      .query(
        "SELECT runner_id FROM runner_credentials WHERE revoked_at IS NULL",
      )
      .all(),
  ).toEqual([]);
});

test("a shared runner that loses its rotated credential is replaced only after expiry and idle", async () => {
  const f = await fixture();
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  f.deps.telemetryUrl = "https://ci.example.org/v1/telemetry";
  await poolOf(f, 1);
  const loop = { ...f.deps, store: f.store };
  const old = f.calls.create[0]!.environment;
  const proof = {
    runnerId: old.MAGICKITES_RUNNER_ID!,
    appId: f.runners()[0]!.appId!,
    hash: new Uint8Array(
      new Bun.CryptoHasher("sha256")
        .update(old.MAGICKITES_RUNNER_TOKEN!)
        .digest(),
    ),
  };
  // Simulate the response being lost or a restart restoring only the initial environment.
  expect(await rotateRunnerCredential(f.store, proof)).toBeTruthy();
  expect(await rotateRunnerCredential(f.store, proof)).toBeNull();
  f.advanceTime(15 * 60_000 - 1);
  expect((await runPass(loop))[0]?.outcome).toBe("no-policy");
  f.advanceTime(1);
  f.observe.run(
    "INSERT INTO queue_receipts(buildkite_id, pool_id) VALUES ('test-job', 'pool-a')",
  );
  f.observe.run(
    `INSERT INTO runner_claims(claim_id, runner_id, pool_id, job_id, claimed_at, expires_at)
    VALUES ('claim', ?, 'pool-a', 1, ?, ?)`,
    [proof.runnerId, f.now, f.now + 60_000],
  );
  expect((await runPass(loop))[0]?.outcome).toBe("upgrade-waiting-for-idle");
  expect(f.calls.remove).toEqual([]);
  f.advanceTime(60_000);
  const [replacement] = await runPass(loop);
  expect(replacement?.outcome).toBe("submitted");
  expect(
    f.observe
      .query("SELECT reason FROM operations WHERE id = ?")
      .get(replacement!.operationId!),
  ).toEqual({ reason: "supervisor-credential-expired" });
  await run(f, replacement!.operationId!);
  expect(f.calls.remove).toEqual([proof.appId]);
  expect(f.calls.create[1]!.environment.MAGICKITES_RUNNER_TOKEN).toMatch(
    /^[A-Za-z0-9_-]{43}$/,
  );
  expect(f.calls.create[1]!.environment.MAGICKITES_RUNNER_TOKEN).not.toBe(
    old.MAGICKITES_RUNNER_TOKEN,
  );
  expect((await runPass(loop))[0]?.outcome).toBe("no-policy");
});

test("a shared runner moves to the new canonical host before credential expiry", async () => {
  const f = await fixture();
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  f.deps.telemetryUrl = "https://old.example.org/v1/telemetry";
  await poolOf(f, 1);
  f.deps.telemetryUrl = "https://ci.example.org/v1/telemetry";
  const loop = { ...f.deps, store: f.store };
  const [move] = await runPass(loop);
  expect(move?.outcome).toBe("submitted");
  await run(f, move!.operationId!);
  expect(
    f.calls.create.map((c) => c.environment.MAGICKITES_MANAGER_URL),
  ).toEqual(["https://old.example.org", "https://ci.example.org"]);
  expect((await runPass(loop))[0]?.outcome).toBe("no-policy");
});

test("GitHub-only readiness needs authenticated renewal and drains without Buildkite", async () => {
  const f = await fixture();
  // A supervisor can verify its one pod and sidecar without a Buildkite pod tag.
  await sidecarPool(f);
  f.observe
    .run(`UPDATE pools SET routing_backend = 'github', org_slug = NULL, cluster_id = NULL, queue_id = NULL,
    queue_key = NULL, encrypted_agent_token = NULL, image_name = 'github-actions-runner' WHERE pool_id = 'pool-a'`);
  f.deps.telemetryUrl = "https://ci.example.org/v1/telemetry";
  f.deps.openAgentToken = async () => {
    throw new Error("unexpected decryption");
  };
  f.deps.buildkite.listAgents = async () => {
    throw new Error("unexpected Buildkite request");
  };
  const op = await f.submit("pool-a", "scale", { runners: 1 });
  await advance(f.deps, op);
  const { environment, image } = f.calls.create[0]!;
  expect(image).toMatchObject({ name: "github-actions-runner", digest });
  expect(environment.RUNNER_MODE).toBe("supervised");
  expect(environment).not.toHaveProperty("BUILDKITE_AGENT_TOKEN");
  expect(environment).not.toHaveProperty("BUILDKITE_AGENT_QUEUE");
  f.advanceTime(10_000);
  expect((await advance(f.deps, op)).outcome).toBe("registration-pending");
  const runner = f.runners()[0]!;
  const proof = {
    runnerId: runner.id,
    appId: runner.appId!,
    hash: new Uint8Array(
      new Bun.CryptoHasher("sha256")
        .update(environment.MAGICKITES_RUNNER_TOKEN!)
        .digest(),
    ),
  };
  expect(
    await rotateRunnerCredential(f.store, { ...proof, appId: "wrong" }),
  ).toBeNull();
  expect(
    f.observe.query("SELECT supervisor_seen_at FROM runners").get(),
  ).toEqual({ supervisor_seen_at: null });
  expect(await rotateRunnerCredential(f.store, proof)).toBeTruthy();
  expect(
    f.observe.query("SELECT supervisor_seen_at FROM runners").get(),
  ).toEqual({ supervisor_seen_at: f.now });
  expect((await run(f, op, false)).at(-1)).toBe("done");
  expect(f.runners()[0]!.state).toBe("ready");
  await poolOf(f, 0);
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.remove).toEqual([runner.appId!]);
});

test("existing shared Buildkite agents migrate after idle behind a checked-in successor", async () => {
  const f = await fixture();
  const [old] = await poolOf(f, 1);
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
  );
  f.deps.telemetryUrl = "https://ci.example.org/v1/telemetry";
  const agent = f.agentState(f.registrations[0]!.id);
  agent.busy = true;
  const loop = { ...f.deps, store: f.store };
  expect((await runPass(loop))[0]?.outcome).toBe("upgrade-waiting-for-idle");
  agent.busy = false;
  const [migration] = await runPass(loop);
  expect(migration?.outcome).toBe("submitted");
  expect((await run(f, migration!.operationId!)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([old!.appId!]);
  expect(f.calls.pause).toHaveLength(1);
  expect(f.calls.create[1]?.environment.RUNNER_MODE).toBe("supervised");
  expect((await runPass(loop))[0]?.outcome).toBe("no-policy");
});

test.each([false, true])(
  "supervised shutdown waits for active work and honors hold cancellation (cancel=%s)",
  async (cancel) => {
    const f = await fixture();
    f.observe.run(
      "UPDATE pools SET routing_backend = 'shared' WHERE pool_id = 'pool-a'",
    );
    f.deps.telemetryUrl = "https://ci.example.org/v1/telemetry";
    const [runner] = await poolOf(f, 1);
    await triggerBudgetShutdown(f);
    f.observe.run(
      "INSERT INTO queue_receipts(buildkite_id, pool_id) VALUES ('test-job', 'pool-a')",
    );
    f.observe.run(
      `INSERT INTO runner_claims(claim_id, runner_id, pool_id, job_id, claimed_at, expires_at, dispatched_at)
    VALUES ('claim', ?, 'pool-a', 1, ?, ?, ?)`,
      [runner!.id, f.now, f.now + 600_000, f.now],
    );
    const op = await f.submit("pool-a", "scale", {
      runners: 0,
      shutdown: true,
    });
    let waited = false;
    for (let i = 0; i < 40; i++) {
      const result = await advance(f.deps, op);
      if (result.outcome === "drain-job-running") {
        expect(f.calls.remove).toEqual([]);
        expect(f.runners()[0]!.state).toBe("draining");
        waited = true;
        if (cancel)
          f.observe.run(
            "UPDATE budget_state SET hold_json = NULL, version = version + 1",
          );
        f.observe.run(
          "UPDATE runner_claims SET finished_at = ?, released = 1",
          [f.now],
        );
      }
      if (result.nextAt === null) break;
      if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
    }
    expect(waited).toBe(true);
    expect(f.calls.pause).toEqual([]);
    expect(f.calls.remove).toEqual(cancel ? [] : [runner!.appId!]);
    if (cancel) {
      expect(f.runners()[0]!.state).toBe("ready");
      expect(
        f.observe.query("SELECT supervisor_paused_at FROM runners").get(),
      ).toEqual({ supervisor_paused_at: null });
    }
  },
);

async function movingPool(
  ceiling: number,
  { force = false, sidecar = false, originals = 1 } = {},
) {
  const f = await fixture({ poolCeiling: ceiling });
  if (sidecar) await sidecarPool(f);
  const [runner] = await poolOf(f, originals);
  if (!runner?.appId || !f.registrations[0]) throw new Error("missing fixture");
  f.observe.run(
    "UPDATE runners SET previous_queue_json = json_object('clusterId','cluster','queueId','source','queueKey','old')",
  );
  f.observe.run("UPDATE pools SET config_revision=1 WHERE pool_id='pool-a'");
  sourceRegistrations(f, originals);
  const operation = await f.submit(
    "pool-a",
    "replace-runner",
    { runnerId: runner.id, retireFirst: true, force },
    runner.id,
  );
  return { f, operation, originalApp: runner.appId };
}
test("a live queue move never retires the source first, including a manual retry", async () => {
  const { f, operation } = await movingPool(1);
  expect((await advance(f.deps, operation)).outcome).toBe(
    "replacement-headroom",
  );
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.remove).toEqual([]);
});

async function rediscoveredReplacement(
  inventory: "stale" | "duplicate" | "missing source",
) {
  const { f, operation, originalApp } = await movingPool(2);
  const create = f.behaviour.create;
  f.behaviour.create = async (request) => {
    await create(request);
    throw new ProviderWriteError("unavailable", 504, { uncertain: true });
  };
  const list = f.deps.bunny.listApps;
  const stale = await list();
  const next = async () => (await advance(f.deps, operation)).outcome;
  expect(await next()).toBe("replacement-first");
  expect(await next()).toBe("create-uncertain-unavailable");
  f.takeLease();
  if (inventory === "duplicate") {
    const apps = await list();
    const successor = apps.find((app) => app.id === "app-2");
    if (!successor) throw new Error("missing successor");
    f.deps.bunny.listApps = async () => [
      ...apps,
      { ...successor, id: "other" },
    ];
    expect(await next()).toBe("duplicate-runner-apps");
    expect(f.runners()[1]?.appId).toBeNull();
  } else {
    f.deps.bunny.listApps = async () => stale;
    expect(await next()).toBe("create-unconfirmed");
  }
  if (inventory === "missing source") {
    const lease = f.deps.lease();
    const [source] = f.runners();
    if (!lease || !source) throw new Error("missing source fixture");
    await f.behaviour.remove(originalApp);
    await markRunnerAppMissing(f.store, lease, source.id, originalApp, f.now);
  }
  f.deps.bunny.listApps = list;
  f.advanceTime(60_000);
  expect(await next()).toBe("app-found");
  f.restart();
  f.advanceTime(60_000);
  expect(await next()).toBe("app-recorded");
  expect(await next()).toBe("registration-pending");
  return { f, next };
}

test.each(["stale", "duplicate"] as const)(
  "a lost queue replacement resumes verification after takeover without renewing the drain deadline (%s)",
  async (inventory) => {
    const { f, next } = await rediscoveredReplacement(inventory);
    f.register("app-2", { queue: "old" });
    expect(await next()).toBe("registration-unknown-invalid-response");
    f.registrations.pop();
    f.register("app-2");
    expect(await next()).toBe("registered");
    expect(await next()).toBe("deadline");
    expect(f.runners().map((r) => r.state)).toEqual(["ready", "ready"]);
    expect(f.calls.create).toHaveLength(2);
    expect(f.calls.pause).toEqual([]);
    expect(f.calls.remove).toEqual([]);
  },
);

test("a lost queue replacement can still register late when the source disappears during readback", async () => {
  const { f, next } = await rediscoveredReplacement("missing source");
  f.advanceTime(14 * 60_000);
  expect(await next()).toBe("registration-timeout");
  f.register("app-2");
  await runPass({ ...f.deps, store: f.store });
  expect(f.runners().map((r) => r.state)).toEqual(["deleted", "ready"]);
  expect(f.calls.create).toHaveLength(2);
  expect(f.calls.remove).toEqual([]);
});

test("a live queue move verifies the successor on the destination and resumes the old queue drain after restart", async () => {
  const { f, operation, originalApp } = await movingPool(2);
  expect((await advance(f.deps, operation)).outcome).toBe("replacement-first");
  expect((await run(f, operation, true, 40, "retirement-started")).at(-1)).toBe(
    "retirement-started",
  );
  expect(f.calls.create.at(-1)?.environment.BUILDKITE_AGENT_QUEUE).toBe(
    "queue-pool-a",
  );
  f.restart();
  expect((await run(f, operation, false, 40)).at(-1)).toBe("done");
  expect(f.calls.remove).toEqual([originalApp]);
  expect(f.runners().filter(({ state }) => state === "ready")).toHaveLength(1);
});

test("a resumed queue move uses its own ready successor after a drain is superseded", async () => {
  const { f, operation } = await movingPool(5, { originals: 2 });
  const original = f.runners()[1];
  if (!original?.appId) throw new Error("Missing second source");
  const originalApp = original.appId;
  const interrupt = async (id: string) => {
    await run(f, id, true, 20, "registered");
    f.observe.run("UPDATE operations SET deadline=? WHERE id=?", [f.now, id]);
    expect((await advance(f.deps, id)).outcome).toBe("deadline");
  };
  await interrupt(operation);
  const replace = (extra = {}) =>
    f.submit(
      "pool-a",
      "replace-runner",
      { runnerId: original.id, ...extra },
      original.id,
    );
  await interrupt(await replace());
  // The counted target absorbed the first spare before another interrupted attempt.
  await interrupt(await replace({ steady: 4 }));
  f.restart();
  const unrelated = f.runners()[2];
  const older = f.registrations[3];
  if (!unrelated || !older) throw new Error("Missing spare runners");
  const wrong = await replace({ queueSuccessor: unrelated.id });
  expect((await advance(f.deps, wrong)).outcome).toBe("successor-unhealthy");
  f.agentState(older.id).paused = true;
  const retry = await replace();
  expect((await advance(f.deps, retry)).outcome).toBe("retirement-started");
  const agent = f.registrations.find((r) => r.bunnyAppId === originalApp);
  if (!agent) throw new Error("Missing source agent");
  f.agentState(agent.id).busy = true;
  expect((await run(f, retry, false, 10, "drain-job-running")).at(-1)).toBe(
    "drain-job-running",
  );
  expect(f.calls.remove).toEqual([]);
  f.agentState(agent.id).busy = false;
  expect((await run(f, retry, false, 40)).at(-1)).toBe("done");
  expect(f.calls.create).toHaveLength(5);
  expect(f.calls.remove).toEqual([originalApp]);
});

test("a forced move reserves the source queue until Bunny confirms removal, even across restart", async () => {
  const { f, operation, originalApp } = await movingPool(2, { force: true });
  const remove = f.behaviour.remove;
  f.behaviour.remove = async () => {};
  await run(f, operation, true, 30, "registered");
  const sent = await advance(f.deps, operation);
  expect(sent.outcome).toBe("forced-delete-accepted");
  f.restart();
  f.advanceTime((sent.nextAt ?? f.now) - f.now);
  const pending = await advance(f.deps, operation);
  expect(pending.outcome).toBe("forced-delete-unconfirmed");
  expect(f.runners().filter((r) => r.state === "ready")).toHaveLength(2);
  await remove(originalApp);
  f.advanceTime((pending.nextAt ?? f.now) - f.now);
  expect((await advance(f.deps, operation)).outcome).toBe("done");
  expect(f.calls.remove).toEqual([originalApp]);
  expect(f.runners().filter((r) => r.state === "ready")).toHaveLength(1);
});

test("a wrong-queue successor fails readiness but permits confirmed cleanup after both rosters agree", async () => {
  const { f, operation } = await movingPool(2);
  await run(f, operation, false, 3, "created");
  const successor = f.runners()[1];
  if (!successor?.appId) throw new Error("missing queue successor");
  f.register(successor.appId, {
    id: "misrouted",
    queue: "old",
    job: runningJob,
  });
  f.agentState("misrouted").busy = true;
  expect((await advance(f.deps, operation)).outcome).toBe(
    "registration-unknown-invalid-response",
  );
  f.advanceTime(15 * 60_000);
  expect((await advance(f.deps, operation)).outcome).toBe(
    "registration-timeout",
  );
  const removal = await f.submit(
    "pool-a",
    "retire-runner",
    { runnerId: successor.id, removeFailedQueueSuccessor: true },
    successor.id,
  );
  const list = f.deps.buildkite.listAgents;
  f.deps.buildkite.listAgents = async (id) => {
    if (id !== "source") throw new ProviderError("unavailable", 503);
    return list(id);
  };
  const blocked = async () => {
    const result = await advance(f.deps, removal);
    expect(result.outcome).toBe("retirement-identity-unknown");
    f.advanceTime((result.nextAt ?? f.now) - f.now);
  };
  await blocked();
  f.deps.buildkite.listAgents = list;
  f.register(successor.appId);
  await blocked();
  f.registrations.pop();
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.cancel).toEqual([]);
  expect(f.calls.remove).toEqual([]);
  expect((await run(f, removal, false, 4)).at(-1)).toBe("done");
  expect(f.calls.pause).toEqual([expect.objectContaining({ id: "misrouted" })]);
  expect(f.calls.cancel).toEqual([runningJob]);
  expect(f.calls.remove).toEqual([successor.appId]);
  expect(f.runners().map(({ state }) => state)).toEqual(["ready", "deleted"]);
});

test.each(["registration-timeout", "container-digest-mismatch"])(
  "a failed queue successor allows confirmed removal after %s, leaving the source available for retry",
  async (failure) => {
    const timeout = failure === "registration-timeout";
    const { f, operation, originalApp } = await movingPool(2, {
      sidecar: !timeout,
    });
    await run(f, operation, false, 3, "created");
    const [original, successor] = f.runners();
    if (!original || !successor?.appId) throw new Error("missing queue pair");
    const getApp = f.deps.bunny.getApp;
    if (timeout) f.advanceTime(15 * 60_000);
    else {
      f.register(successor.appId, { id: "destination", job: runningJob });
      f.agentState("destination").busy = true;
      f.deps.bunny.getApp = async (id) => {
        const app = await getApp(id);
        for (const container of app.containers)
          if (container.name === cacheSidecar.name)
            container.imageDigest = digest;
        return app;
      };
    }
    expect((await advance(f.deps, operation)).outcome).toBe(failure);
    expect(f.store.listPools(["pool-a"])[0]?.runners[1]).toMatchObject({
      state: "starting",
      failedQueueSuccessor: true,
    });
    const retire = (runnerId: string, confirm = true) =>
      f.submit(
        "pool-a",
        "retire-runner",
        { runnerId, ...(confirm ? { removeFailedQueueSuccessor: true } : {}) },
        runnerId,
      );
    expect(await run(f, await retire(successor.id, false), false)).toEqual([
      "runner-not-ready",
    ]);
    expect(await run(f, await retire(original.id), false)).toEqual([
      "runner-not-ready",
    ]);
    expect(f.calls.remove).toEqual([]);
    if (timeout) {
      f.deps.bunny.getApp = async (id) => ({
        ...(await getApp(id)),
        id: originalApp,
      });
      expect(await run(f, await retire(successor.id), false)).toEqual([
        "retirement-identity-invalid",
      ]);
      f.deps.bunny.getApp = getApp;
    }
    const removal = await retire(successor.id);
    if (timeout) {
      const remove = f.behaviour.remove;
      f.behaviour.remove = async () => {
        throw new ProviderWriteError("unavailable", 503, { uncertain: true });
      };
      expect((await advance(f.deps, removal)).outcome).toBe(
        "forced-delete-unavailable",
      );
      f.advanceTime(3_600_000);
      expect((await advance(f.deps, removal)).outcome).toBe(
        "forced-delete-unconfirmed",
      );
      f.register(successor.appId);
      await runPass({ ...f.deps, store: f.store });
      expect(f.runners()[1]?.state).toBe("starting");
      await remove(successor.appId);
      f.behaviour.remove = remove;
    }
    f.restart();
    if (timeout) f.advanceTime(120_000);
    expect((await run(f, removal, false)).at(-1)).toBe(
      timeout ? "forced-retirement" : "done",
    );
    expect(f.calls.remove).toEqual([successor.appId]);
    expect(f.calls.cancel).toEqual(timeout ? [] : [runningJob]);
    expect(f.runners().map((r) => r.state)).toEqual(["ready", "deleted"]);
    expect(f.calls.create).toHaveLength(2);
    f.deps.bunny.getApp = getApp;
    const retry = await f.submit(
      "pool-a",
      "replace-runner",
      { runnerId: original.id },
      original.id,
    );
    expect((await run(f, retry, true, 50)).at(-1)).toBe("done");
    expect(f.calls.remove).toEqual([successor.appId, originalApp]);
  },
);

test.each(["status", "pause", "accepted"])(
  "failed replacement removal remains fenced across %s",
  async (boundary) => {
    const { f, operation } = await movingPool(2);
    await run(f, operation, false, 3, "created");
    const next = f.runners()[1];
    if (!next?.appId) throw new Error("missing replacement");
    f.advanceTime(15 * 60_000);
    expect((await advance(f.deps, operation)).outcome).toBe(
      "registration-timeout",
    );
    const id = await f.submit(
      "pool-a",
      "retire-runner",
      { runnerId: next.id, removeFailedQueueSuccessor: true },
      next.id,
    );
    const tick = async () => (await advance(f.deps, id)).outcome;
    if (boundary === "accepted") {
      const remove = f.behaviour.remove;
      f.behaviour.remove = async () => {};
      expect(await tick()).toBe("forced-delete-accepted");
      f.advanceTime(3 * 3_600_000);
      expect(await tick()).toBe("forced-delete-unconfirmed");
      f.restart();
      f.register(next.appId);
      expect(await tick()).toBe("forced-delete-unconfirmed");
      await runPass({ ...f.deps, store: f.store });
      expect(f.runners()[1]?.state).toBe("starting");
      expect((await f.view(id))?.uncertain).toBe(true);
      await remove(next.appId);
      expect(await tick()).toBe("forced-retirement");
      expect(f.calls.remove).toEqual([next.appId]);
      return;
    }
    f.register(next.appId, { id: "late", job: runningJob });
    f.agentState("late").busy = true;
    const status = f.deps.buildkite.getAgentStatus;
    f.deps.buildkite.getAgentStatus = async (registration) => {
      if (boundary === "status") f.takeLease();
      return status(registration);
    };
    f.behaviour.pause = async () => {
      f.takeLease();
    };
    expect(await tick()).toBe("lease-lost-before-dispatch");
    expect(f.calls.pause).toHaveLength(boundary === "status" ? 0 : 1);
    expect(f.calls.cancel).toEqual([]);
    expect(f.calls.remove).toEqual([]);
  },
);

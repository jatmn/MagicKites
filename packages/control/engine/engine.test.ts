import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteControlStore } from "../store/sqlite.ts";
import { commitOperationStep, createPool, readFleetCapacity, readOperationView, setFleetCapacity } from "../store/operations.ts";
import { GuardFailedError } from "../store/batch.ts";
import type { BuildkiteRegistration } from "../../providers/buildkite.ts";
import type { RunnerAppRequest } from "../../providers/bunny.ts";
import { ProviderWriteError } from "../../providers/http.ts";
import { advance, type EngineDependencies } from "./engine.ts";
import { namePrefix, runnerName, validNamePattern } from "./names.ts";
import { SecretBox } from "./secrets.ts";

const queueId = "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b";
const digest = `sha256:${"b".repeat(64)}`;
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

interface App { id: string; name: string; status: string }

async function fixture(options: { quota?: number; fleetCeiling?: number; poolCeiling?: number; fleetPolicy?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "engine-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, "store.sqlite");
  let now = 1_800_000_000_000;
  const store = new SqliteControlStore(filename, () => now);
  const observe = new Database(filename);
  cleanup.push(() => observe.close(), () => store.close());
  let lease: { holderId: string; fence: number } = store.claimLease("engine-test", 86_400_000)!;
  store.applyMigrations(lease);
  const secrets = new SecretBox(Buffer.alloc(32, 9).toString("base64url"));

  for (const poolId of ["pool-a", "pool-b"]) {
    await createPool(store, {
      poolId, orgSlug: "org", clusterId: "cluster", queueId, queueKey: `queue-${poolId}`, region: "DE",
      registryId: "4821", namePattern: `${poolId}-%02d`,
      encryptedAgentToken: await secrets.seal(poolId, `agent-token-${poolId}`),
      desiredVersion: "0.2.0", image: { namespace: "jatmn", name: "runner", digest },
      adminCeiling: options.poolCeiling ?? 3, actorId: "1234", now, namePrefix: `${poolId}-`,
    });
  }
  if (options.fleetPolicy !== false) {
    await setFleetCapacity(store, {
      applicationQuota: options.quota ?? 10, fleetCeiling: options.fleetCeiling ?? 5,
      expectedRevision: 0, actorId: "1234", now,
    });
  }

  const apps: App[] = [{ id: "unmanaged", name: "website", status: "active" }];
  const registrations: BuildkiteRegistration[] = [];
  const calls: { create: RunnerAppRequest[]; pause: unknown[]; resume: string[] } = { create: [], pause: [], resume: [] };
  const behaviour = {
    create: (request: RunnerAppRequest): Promise<{ id: string }> => {
      const app = { id: `app-${apps.length}`, name: request.name, status: "active" };
      apps.push(app);
      return Promise.resolve({ id: app.id });
    },
    pause: (): Promise<void> => Promise.resolve(),
    status: { paused: false, pausedNote: null as string | null },
  };
  let ids = 0;
  const deps: EngineDependencies = {
    store,
    lease: () => lease,
    bunny: { listApps: async () => apps.map((app) => ({ ...app })) },
    bunnyWrite: { createRunnerApp: (request) => (calls.create.push(request), behaviour.create(request)) },
    buildkite: {
      listAgents: async () => registrations.map((registration) => ({ ...registration })),
      getAgentStatus: async () => ({
        connectionState: "connected", activity: { kind: "idle" }, paused: behaviour.status.paused,
        pausedAt: null, pausedNote: behaviour.status.pausedNote, pausedTimeoutInMinutes: behaviour.status.paused ? 60 : null,
      }),
    },
    buildkiteWrite: {
      pauseAgent: async (id, request) => (calls.pause.push({ id, ...request }), behaviour.pause()),
      resumeAgent: async (id) => { calls.resume.push(id); },
    },
    openAgentToken: (poolId, sealed) => secrets.open(poolId, sealed),
    writesEnabled: true,
    authorized: () => true,
    terminationGracePeriodSeconds: 60,
    now: () => now,
    newId: () => `runner-${++ids}`,
  };

  let keys = 0;
  async function submit(poolId: string, kind: string, target: unknown, runnerId?: string) {
    const revision = (observe.query("SELECT revision FROM pools WHERE pool_id = ?").get(poolId) as { revision: number }).revision;
    const result = store.submitOperation({
      poolId, runnerId, requestKey: `key-${++keys}`, requestHash: `hash-${keys}`, expectedRevision: revision, kind,
      affectsCapacity: kind === "scale", targetJson: JSON.stringify(target), initiatorType: "github",
      initiatorId: "1234", reason: "test", policyRevision: 1, deadline: now + 3_600_000,
    });
    if (result.status !== "accepted") throw new Error(`submission ${result.status}`);
    return result.operationId;
  }

  function register(appId: string, overrides: Partial<BuildkiteRegistration> = {}) {
    const runner = observe.query("SELECT planned_name AS name, pool_id AS pool FROM runners WHERE app_id = ?").get(appId) as { name: string; pool: string };
    registrations.push({
      id: crypto.randomUUID(), graphqlId: "QWdlbnQ=", name: runner.name, queue: `queue-${runner.pool}`,
      connectionState: "connected", bunnyAppId: appId, bunnyPodId: "pod", bunnyRegion: "DE",
      runnerRelease: "0.2.0", jobId: null, lastJobFinishedAt: null, ...overrides,
    });
  }

  const runners = (poolId = "pool-a") => observe.query(
    "SELECT runner_id AS id, slot, planned_name AS name, app_id AS appId, state FROM runners WHERE pool_id = ? ORDER BY created_at, slot",
  ).all(poolId) as Array<{ id: string; slot: number; name: string; appId: string | null; state: string }>;
  const view = (id: string) => readOperationView(store, id);
  return {
    store, observe, deps, apps, registrations, calls, behaviour, submit, register, runners, view,
    advanceTime(ms: number) { now += ms; },
    takeLease() {
      now += 86_400_001;
      lease = store.claimLease("other-manager", 86_400_000)!;
      return lease;
    },
    useStaleLease(stale: typeof lease) { lease = stale; },
    get now() { return now; },
  };
}

/** Advance until the operation finishes, registering each new app when asked. */
async function run(f: Awaited<ReturnType<typeof fixture>>, id: string, registerNew = true, maxSteps = 20) {
  const outcomes: string[] = [];
  for (let step = 0; step < maxSteps; step++) {
    const result = await advance(f.deps, id);
    outcomes.push(result.outcome);
    if (result.nextAt === null) return outcomes;
    if (registerNew) {
      for (const runner of f.runners()) {
        if (runner.appId && !f.registrations.some((registration) => registration.bunnyAppId === runner.appId)) f.register(runner.appId);
      }
    }
    if (result.nextAt > f.now) f.advanceTime(result.nextAt - f.now);
  }
  throw new Error(`operation did not finish: ${outcomes.join(", ")}`);
}

test("names runners from the pool pattern", () => {
  expect(runnerName("ci-linux-%02d", 3)).toBe("ci-linux-03");
  expect(runnerName("ci-%d-de", 12)).toBe("ci-12-de");
  expect(namePrefix("ci-linux-%02d")).toBe("ci-linux-");
  for (const valid of ["ci-linux-%02d", "ci-%d"]) expect(validNamePattern(valid)).toBe(true);
  for (const invalid of ["%d", "ci-linux", "ci-%d-%d", "CI-%d", "ci_%d", `${"a".repeat(62)}-%d`]) {
    expect(validNamePattern(invalid)).toBe(false);
  }
});

test("scales a pool up one runner at a time and verifies each registration", async () => {
  const f = await fixture();
  const id = await f.submit("pool-a", "scale", { runners: 2 });
  const outcomes = await run(f, id);
  expect(outcomes).toEqual(["created", "registered", "created", "registered", "done"]);
  expect(await f.view(id)).toMatchObject({ phase: "done", errorCode: null, uncertain: false });
  expect(f.runners()).toEqual([
    { id: "runner-1", slot: 1, name: "pool-a-01", appId: "app-1", state: "ready" },
    { id: "runner-2", slot: 2, name: "pool-a-02", appId: "app-2", state: "ready" },
  ]);
  expect(f.calls.create[0]).toEqual({
    name: "pool-a-01", region: "DE", registryId: "4821",
    image: { namespace: "jatmn", name: "runner", tag: "0.2.0", digest },
    environment: {
      BUILDKITE_AGENT_TOKEN: "agent-token-pool-a", BUILDKITE_AGENT_QUEUE: "queue-pool-a", BUILDKITE_AGENT_NAME: "pool-a-01",
    },
    terminationGracePeriodSeconds: 60,
  });
  const events = f.observe.query("SELECT sequence, to_phase AS phase, outcome_code AS outcome FROM operation_events WHERE operation_id = ? ORDER BY sequence").all(id);
  expect(events.length).toBeGreaterThan(5);
  expect(JSON.stringify(events)).not.toContain("agent-token");
});

test("reads back a lost create response instead of sending it again", async () => {
  const f = await fixture();
  f.behaviour.create = (request) => {
    f.apps.push({ id: "app-lost", name: request.name, status: "active" });
    return Promise.reject(new ProviderWriteError("unavailable", undefined, { uncertain: true }));
  };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(f.deps, id)).outcome).toBe("create-uncertain-unavailable");
  expect(await f.view(id)).toMatchObject({ phase: "apply", uncertain: true });
  // Before the readback delay nothing happens.
  expect((await advance(f.deps, id)).outcome).toBe("readback-pending");
  const outcomes = await run(f, id);
  expect(outcomes).toEqual(["readback-pending", "app-found", "registered", "done"]);
  expect(f.calls.create).toHaveLength(1);
  expect(f.runners()).toEqual([{ id: "runner-1", slot: 1, name: "pool-a-01", appId: "app-lost", state: "ready" }]);
});

test("a create that never landed frees its slot after the readback window and is retried", async () => {
  const f = await fixture();
  let attempts = 0;
  const create = f.behaviour.create;
  f.behaviour.create = (request) => ++attempts === 1
    ? Promise.reject(new ProviderWriteError("unavailable", 504, { uncertain: true }))
    : create(request);
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  const outcomes = await run(f, id);
  expect(outcomes[0]).toBe("create-uncertain-unavailable");
  expect(outcomes).toContain("create-absent");
  expect(outcomes.slice(-3)).toEqual(["created", "registered", "done"]);
  expect(f.calls.create.map(({ name }) => name)).toEqual(["pool-a-01", "pool-a-01"]);
  expect(f.runners().map(({ state }) => state)).toEqual(["deleted", "ready"]);
});

test("a provider quota refusal releases the slot and defers the operation", async () => {
  const f = await fixture();
  f.behaviour.create = () => Promise.reject(new ProviderWriteError("quota", 409, { uncertain: false }));
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect(await run(f, id)).toEqual(["application-quota"]);
  expect(await f.view(id)).toMatchObject({ phase: "deferred", errorCode: "application-quota", uncertain: false });
  expect(f.runners()).toEqual([{ id: "runner-1", slot: 1, name: "pool-a-01", appId: null, state: "deleted" }]);
});

test("admission stops at the quota, ceilings and missing policy before any create", async () => {
  const cases: Array<[Parameters<typeof fixture>[0], number, string, number]> = [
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
    expect(await f.view(id)).toMatchObject({ phase: "deferred", errorCode: code });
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
  const outcomes = await run(f, id, false, 200);
  expect(outcomes.at(-1)).toBe("registration-timeout");
  expect(await f.view(id)).toMatchObject({ phase: "needs_attention", errorCode: "registration-timeout" });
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

test("an app the database doesn't know blocks reuse of its name", async () => {
  const f = await fixture();
  f.apps.push({ id: "hand-made", name: "pool-a-01", status: "active" });
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect(await run(f, id)).toEqual(["runner-name-taken"]);
  expect(f.calls.create).toHaveLength(0);
});

test("scaling down waits for runner retirement, and writes off finishes without a provider call", async () => {
  const f = await fixture();
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  expect(await run(f, await f.submit("pool-a", "scale", { runners: 0 }))).toEqual(["retirement-unavailable"]);
  f.deps.writesEnabled = false;
  const id = await f.submit("pool-a", "scale", { runners: 2 });
  expect(await run(f, id)).toEqual(["writes-disabled"]);
  expect(f.calls.create).toHaveLength(1);
});

test("an operator pause carries the operation's note and reads back an uncertain send", async () => {
  const f = await fixture();
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  const pause = await f.submit("pool-a", "pause-agent", { runnerId: "runner-1", timeoutMinutes: 120 }, "runner-1");
  expect(await run(f, pause)).toEqual(["done"]);
  expect(f.calls.pause).toEqual([{
    id: f.registrations[0]!.id, note: `buildkite-magic-containers/operator/${pause}`, timeoutInMinutes: 120,
  }]);

  const again = await f.submit("pool-a", "pause-agent", { runnerId: "runner-1" }, "runner-1");
  f.behaviour.pause = () => {
    f.behaviour.status = { paused: true, pausedNote: `buildkite-magic-containers/operator/${again}` };
    return Promise.reject(new ProviderWriteError("unavailable", undefined, { uncertain: true }));
  };
  expect(await run(f, again)).toEqual(["pause-uncertain", "done"]);

  f.behaviour.pause = () => Promise.reject(new ProviderWriteError("conflict", 422, { uncertain: false }));
  expect(await run(f, await f.submit("pool-a", "pause-agent", { runnerId: "runner-1" }, "runner-1"))).toEqual(["already-paused"]);

  const resume = await f.submit("pool-a", "resume-agent", { runnerId: "runner-1" }, "runner-1");
  expect(await run(f, resume)).toEqual(["done"]);
  expect(f.calls.resume).toEqual([f.registrations[0]!.id]);
});

test("turning writes off still lets an uncertain create finish its readback", async () => {
  const f = await fixture();
  f.behaviour.create = (request) => {
    f.apps.push({ id: "app-late", name: request.name, status: "active" });
    return Promise.reject(new ProviderWriteError("unavailable", undefined, { uncertain: true }));
  };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  await advance(f.deps, id);
  f.deps.writesEnabled = false;
  expect(await run(f, id)).toEqual(["readback-pending", "app-found", "registered", "done"]);
  expect(f.runners()).toEqual([{ id: "runner-1", slot: 1, name: "pool-a-01", appId: "app-late", state: "ready" }]);
});

test("a finished operation with an unresolved create keeps the pool fenced until a readback resolves it", async () => {
  const f = await fixture();
  f.behaviour.create = (request) => {
    // Two apps answer to the planned name, so the engine can't attribute either.
    f.apps.push({ id: "dup-1", name: request.name, status: "active" }, { id: "dup-2", name: request.name, status: "active" });
    return Promise.reject(new ProviderWriteError("unavailable", undefined, { uncertain: true }));
  };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  await advance(f.deps, id);
  f.advanceTime(15_000);
  const finished = await advance(f.deps, id);
  expect(finished.outcome).toBe("duplicate-runner-apps");
  expect(finished.nextAt).not.toBeNull();
  expect(await f.view(id)).toMatchObject({ phase: "needs_attention", errorCode: "duplicate-runner-apps", uncertain: true });
  // The fence still blocks another capacity operation in this pool.
  await expect(f.submit("pool-a", "scale", { runners: 2 })).rejects.toThrow("submission conflict");

  f.advanceTime(60_000);
  expect((await advance(f.deps, id)).outcome).toBe("duplicate-runner-apps");
  f.apps.splice(f.apps.findIndex(({ id: appId }) => appId === "dup-2"), 1);
  f.advanceTime(60_000);
  expect((await advance(f.deps, id)).outcome).toBe("app-found");
  f.advanceTime(60_000);
  expect((await advance(f.deps, id)).outcome).toBe("resolved");
  expect(await f.view(id)).toMatchObject({ phase: "needs_attention", errorCode: "duplicate-runner-apps", uncertain: false });
  expect(f.runners()).toEqual([{ id: "runner-1", slot: 1, name: "pool-a-01", appId: "dup-1", state: "starting" }]);

  // The next operation verifies the recovered runner rather than creating another.
  const next = await f.submit("pool-a", "scale", { runners: 1 });
  expect(await run(f, next)).toEqual(["verify-existing", "registered", "done"]);
  expect(f.calls.create).toHaveLength(1);
});

test("an unconfirmed pause is read back and released from the fence once its window passes", async () => {
  const f = await fixture();
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  f.behaviour.pause = () => Promise.reject(new ProviderWriteError("unavailable", undefined, { uncertain: true }));
  const pause = await f.submit("pool-a", "pause-agent", { runnerId: "runner-1" }, "runner-1");
  const outcomes = await run(f, pause, false, 40);
  expect(outcomes[0]).toBe("pause-uncertain");
  expect(outcomes).toContain("pause-unconfirmed");
  expect(outcomes.at(-1)).toBe("effect-absent");
  expect(await f.view(pause)).toMatchObject({ phase: "needs_attention", errorCode: "pause-unconfirmed", uncertain: false });
});

test("a step that waits persists its next time, so the pump doesn't retry it every pass", async () => {
  const f = await fixture();
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  await advance(f.deps, id);
  f.advanceTime(10_000);
  expect((await advance(f.deps, id)).outcome).toBe("registration-pending");
  const { next_at } = f.observe.query("SELECT next_at FROM operations WHERE id = ?").get(id) as { next_at: number };
  expect(next_at).toBe(f.now + 10_000);
});

test("verification times out even while Buildkite can't be read", async () => {
  const f = await fixture();
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  await advance(f.deps, id);
  f.deps.buildkite.listAgents = async () => { throw new Error("unavailable"); };
  const outcomes = await run(f, id, false, 200);
  expect(outcomes.at(-1)).toBe("registration-timeout");
  expect(outcomes).toContain("registration-unknown");
});

test("an agent token that can't be decrypted needs attention before any intent is recorded", async () => {
  const f = await fixture();
  f.deps.openAgentToken = async () => { throw new Error("rotated key"); };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect(await run(f, id)).toEqual(["agent-token-unreadable"]);
  expect(await f.view(id)).toMatchObject({ phase: "needs_attention", uncertain: false });
  expect(f.runners()).toEqual([]);
  expect(f.calls.create).toHaveLength(0);
});

test("Bunny's quota refusal stops admission until an Admin enters the quota again", async () => {
  const f = await fixture();
  const create = f.behaviour.create;
  f.behaviour.create = () => Promise.reject(new ProviderWriteError("quota", 409, { uncertain: false }));
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  expect(await readFleetCapacity(f.store)).toMatchObject({ revision: 2, applicationQuota: 0, fleetCeiling: 5, actorId: "bunny-quota-error" });
  f.behaviour.create = create;
  // Fewer apps in the account doesn't reopen admission; only an Admin does.
  f.apps.splice(0, f.apps.length);
  expect(await run(f, await f.submit("pool-a", "scale", { runners: 1 }))).toEqual(["application-quota"]);
  expect(f.calls.create).toHaveLength(1);
  await setFleetCapacity(f.store, { applicationQuota: 10, fleetCeiling: 5, expectedRevision: 2, actorId: "1234", now: f.now });
  expect((await run(f, await f.submit("pool-a", "scale", { runners: 1 }))).at(-1)).toBe("done");
});

test("a ceiling lowered while the step reads the account applies to the insert", async () => {
  const f = await fixture();
  const listApps = f.deps.bunny.listApps;
  f.deps.bunny.listApps = async () => {
    f.observe.run(`INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, operating_maximum,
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
  f.observe.run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, release_digest, state, create_request_key, created_at)
    VALUES ('pending', 'pool-b', 1, 'pool-b-01', 'd', 'creating', 'k', 1)`);
  expect(await run(f, await f.submit("pool-a", "scale", { runners: 1 }))).toEqual(["application-quota"]);
  expect(f.calls.create).toHaveLength(0);
});

test("an orphaned runner keeps its slot", async () => {
  const f = await fixture();
  f.observe.run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, release_digest, state, create_request_key, created_at)
    VALUES ('orphan', 'pool-a', 1, 'pool-a-01', 'd', 'orphaned', 'k', 1)`);
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  expect(f.calls.create.map(({ name }) => name)).toEqual(["pool-a-02"]);
});

test("writes off or a revoked grant stops new mutations before anything is sent", async () => {
  const f = await fixture();
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  f.deps.writesEnabled = false;
  expect(await run(f, await f.submit("pool-a", "pause-agent", { runnerId: "runner-1" }, "runner-1"))).toEqual(["writes-disabled"]);
  f.deps.writesEnabled = true;
  f.deps.authorized = () => false;
  expect(await run(f, await f.submit("pool-a", "pause-agent", { runnerId: "runner-1" }, "runner-1"))).toEqual(["authorization-revoked"]);
  expect(await run(f, await f.submit("pool-a", "scale", { runners: 2 }))).toEqual(["authorization-revoked"]);
  expect(f.calls.pause).toEqual([]);
  expect(f.calls.create).toHaveLength(1);
});

test("a readback never adopts an app another runner already holds", async () => {
  const f = await fixture();
  f.observe.run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
    VALUES ('holder', 'pool-b', 1, 'pool-b-01', 'app-held', 'd', 'ready', 'k', 1)`);
  f.behaviour.create = (request) => {
    f.apps.push({ id: "app-held", name: request.name, status: "active" });
    return Promise.reject(new ProviderWriteError("unavailable", undefined, { uncertain: true }));
  };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  await advance(f.deps, id);
  f.advanceTime(15_000);
  expect((await advance(f.deps, id)).outcome).toBe("app-claimed-elsewhere");
  expect(await f.view(id)).toMatchObject({ phase: "needs_attention", uncertain: true });
  expect(f.runners()).toEqual([{ id: "runner-1", slot: 1, name: "pool-a-01", appId: null, state: "creating" }]);
});

test("the commit guards reject a fleet overrun and a runner from another pool", async () => {
  const f = await fixture({ fleetCeiling: 1 });
  f.observe.run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
    VALUES ('other', 'pool-b', 1, 'pool-b-01', 'app-b', 'd', 'ready', 'k', 1)`);
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  const lease = f.deps.lease()!;
  const base = { operationId: id, expectedGeneration: 0, fromPhase: "inspect" as const, phase: "apply" as const, nextAt: 1, progress: {}, now: 1 };
  await expect(commitOperationStep(f.store, lease, {
    ...base,
    insertRunner: { runnerId: "r", poolId: "pool-a", slot: 1, plannedName: "pool-a-01", releaseDigest: "d", createRequestKey: "k2", createdAt: 1, target: 1, accountApps: 0 },
  })).rejects.toMatchObject({ guard: "capacity" });
  await expect(commitOperationStep(f.store, lease, { ...base, updateRunner: { runnerId: "other", state: "deleting" } }))
    .rejects.toBeInstanceOf(GuardFailedError);
  expect(f.observe.query("SELECT state FROM runners WHERE runner_id = 'other'").get()).toEqual({ state: "ready" });
});

test("an intent is never sent after the lease moved or the dispatch window passed", async () => {
  // The manager stalls between committing the create intent and sending it.
  const stall = async (f: Awaited<ReturnType<typeof fixture>>, during: () => void) => {
    const runBatch = f.store.runBatch.bind(f.store);
    f.deps.store = {
      runBatch: async (statements) => {
        const result = await runBatch(statements);
        if (statements.some(({ sql }) => sql.includes("INSERT INTO runners"))) during();
        return result;
      },
    };
  };

  const late = await fixture();
  await stall(late, () => late.advanceTime(10_000));
  const lateId = await late.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(late.deps, lateId)).outcome).toBe("dispatch-late");
  expect(late.calls.create).toHaveLength(0);
  expect(late.runners()).toEqual([{ id: "runner-1", slot: 1, name: "pool-a-01", appId: null, state: "deleted" }]);
  expect(await late.view(lateId)).toMatchObject({ phase: "inspect", uncertain: false });

  const moved = await fixture();
  await stall(moved, () => moved.takeLease());
  const stale = moved.deps.lease()!;
  moved.deps.lease = () => stale;
  const movedId = await moved.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(moved.deps, movedId)).outcome).toBe("lease-lost-before-dispatch");
  expect(moved.calls.create).toHaveLength(0);
});

test("an unsent pause past its deadline is deferred even while Buildkite is down", async () => {
  const f = await fixture();
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  const runner = f.runners()[0];
  const id = await f.submit("pool-a", "pause-agent", { runnerId: runner!.id }, runner!.id);
  f.deps.buildkite.listAgents = async () => { throw new Error("unavailable"); };
  expect((await advance(f.deps, id)).outcome).toBe("registration-unknown");
  f.advanceTime(3_600_000);
  expect(await run(f, id)).toEqual(["deadline"]);
  expect(f.calls.pause).toEqual([]);
});

test("slow provider reads before the intent don't use up its dispatch window", async () => {
  const f = await fixture();
  const listApps = f.deps.bunny.listApps;
  // A six-second inventory read.
  f.deps.bunny.listApps = async () => { f.advanceTime(6_000); return listApps(); };
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  expect((await advance(f.deps, id)).outcome).toBe("created");
  expect(f.calls.create).toHaveLength(1);
});

test("a pause whose deadline passes during the registration lookup is never sent", async () => {
  const f = await fixture();
  await run(f, await f.submit("pool-a", "scale", { runners: 1 }));
  const runner = f.runners()[0]!;
  const id = await f.submit("pool-a", "pause-agent", { runnerId: runner.id }, runner.id);
  const deadline = (f.observe.query("SELECT deadline FROM operations WHERE id = ?").get(id) as { deadline: number }).deadline;
  f.advanceTime(deadline - f.now - 1_000);
  const listAgents = f.deps.buildkite.listAgents;
  f.deps.buildkite.listAgents = async (queue) => { f.advanceTime(2_000); return listAgents(queue); };
  expect(await run(f, id)).toEqual(["deadline"]);
  expect(f.calls.pause).toEqual([]);
  expect(await f.view(id)).toMatchObject({ phase: "deferred", uncertain: false });
});

test("a scale whose deadline passes during its reads sends no create", async () => {
  const f = await fixture();
  const id = await f.submit("pool-a", "scale", { runners: 1 });
  const deadline = (f.observe.query("SELECT deadline FROM operations WHERE id = ?").get(id) as { deadline: number }).deadline;
  f.advanceTime(deadline - f.now - 1_000);
  const listApps = f.deps.bunny.listApps;
  // A six-second inventory read crosses the deadline.
  f.deps.bunny.listApps = async () => { f.advanceTime(6_000); return listApps(); };
  expect(await run(f, id)).toEqual(["deadline"]);
  expect(f.calls.create).toHaveLength(0);
  expect(f.runners()).toEqual([]);
});

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  issueRunnerCredential,
  mintRunnerToken,
} from "../store/runner-credentials.ts";
import { setPoolCapacity, setPoolPower } from "../store/policy.ts";
import { setBudgetPolicy } from "../store/budget.ts";
import { retireRateCard, saveRateCard } from "../store/usage.ts";
import {
  readPoolReleaseRollouts,
  readPoolReleases,
  setPoolRelease,
} from "../store/releases.ts";
import { SqliteControlStore } from "../store/sqlite.ts";
import { readAnalyticsEvents } from "../store/analytics-events.ts";
import {
  createPool,
  setFleetCapacity,
  setPoolConfiguration,
} from "../store/operations.ts";
import { BunnyClient } from "../../providers/bunny.ts";
import type { BuildkiteRegistration } from "../../providers/buildkite.ts";
import { ProviderError } from "../../providers/http.ts";
import { readActivity, readAlertFacts } from "../store/activity.ts";
import { loadLoopState } from "../store/loop.ts";
import { collectMetrics } from "./metrics.ts";
import { collectCostSnapshots } from "./usage.ts";
import { runPass, type LoopDependencies } from "./loop.ts";
import {
  defaultPodResourceCeiling,
  podPackingLimitsFromCeiling,
} from "../store/runner-resources.ts";
import { pilotGates } from "../engine/engine.ts";

const queueId = "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b";
const digest = `sha256:${"b".repeat(64)}`;
const minute = 60_000;
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

async function fixture(
  scaling: object | null,
  options: { schedule?: object; ceiling?: number } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "loop-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, "store.sqlite");
  // Monday 2026-11-30 10:00 UTC.
  let now = Date.parse("2026-11-30T10:00:00Z");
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
  let lease: { holderId: string; fence: number } | null = store.claimLease(
    "loop-test",
    86_400_000,
  )!;
  store.applyMigrations(lease);
  await createPool(store, {
    poolId: "pool-a",
    orgSlug: "org",
    clusterId: "cluster",
    queueId,
    queueKey: "ci-linux",
    region: "DE",
    registryId: "1",
    namePattern: "ci-%02d",
    encryptedAgentToken: new Uint8Array([1]),
    desiredVersion: "0.2.0",
    image: { namespace: "jatmn", name: "runner", digest },
    adminCeiling: options.ceiling ?? 3,
    actorId: "1234",
    now,
    namePrefix: "ci-",
  });
  await setFleetCapacity(store, {
    applicationQuota: 20,
    fleetCeiling: 10,
    expectedRevision: 0,
    actorId: "1234",
    now,
  });
  if (scaling) {
    observe
      .query(
        `INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, operating_maximum,
      scaling_json, actor_type, actor_id, changed_at) VALUES ('pool', 'pool-a', 2, ?, ?, ?, 'github', '1234', 1)`,
      )
      .run(options.ceiling ?? 3, options.ceiling ?? 3, JSON.stringify(scaling));
  }
  if (options.schedule)
    observe
      .query("UPDATE pools SET schedule_json = ?")
      .run(JSON.stringify(options.schedule));

  const registrations: BuildkiteRegistration[] = [];
  const status = new Map<string, { busy: string | null; paused: boolean }>();
  const deps: LoopDependencies = {
    store,
    lease: () => lease,
    buildkite: {
      listAgents: async () =>
        registrations.map((registration) => ({ ...registration })),
      getAgentStatus: async (registration) => {
        const state = status.get(registration.id) ?? {
          busy: null,
          paused: false,
        };
        return {
          connectionState: "connected",
          activity: state.busy
            ? { kind: "busy", jobId: state.busy }
            : { kind: "idle" },
          paused: state.paused,
          pausedAt: null,
          pausedNote: null,
          pausedTimeoutInMinutes: null,
        };
      },
    },
    writesEnabled: true,
    verified: new Set(pilotGates),
    now: () => now,
  };

  let slots = 0;
  function addRunner(lastFinishedAt: number | null = null) {
    const slot = ++slots;
    const appId = `app-${slot}`;
    observe
      .query(
        `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state,
      create_request_key, created_at) VALUES (?, 'pool-a', ?, ?, ?, ?, 'ready', ?, 1)`,
      )
      .run(`runner-${slot}`, slot, `ci-${slot}`, appId, digest, `k-${slot}`);
    const id = crypto.randomUUID();
    registrations.push({
      id,
      graphqlId: "QWdlbnQ=",
      name: `ci-${slot}`,
      queue: "ci-linux",
      connectionState: "connected",
      bunnyAppId: appId,
      bunnyPodId: `pod-${slot}`,
      bunnyRegion: "DE",
      runnerRelease: "0.2.0",
      jobId: null,
      lastJobFinishedAt:
        lastFinishedAt === null ? null : new Date(lastFinishedAt).toISOString(),
    });
    return { runnerId: `runner-${slot}`, agentId: id };
  }
  const operations = () =>
    observe
      .query(
        "SELECT kind, target_json AS target, initiator_type AS initiator, intent_id AS intent, request_key AS key, runner_id AS runner FROM operations ORDER BY rowid",
      )
      .all() as Array<{
      kind: string;
      target: string;
      initiator: string;
      intent: string;
      key: string;
      runner: string | null;
    }>;
  const finishAll = (phase = "done") =>
    observe
      .query(
        "UPDATE operations SET phase = ?, finished_at = ? WHERE finished_at IS NULL",
      )
      .run(phase, now);
  return {
    store,
    observe,
    deps,
    registrations,
    status,
    addRunner,
    operations,
    finishAll,
    advance(ms: number) {
      now += ms;
    },
    dropLease() {
      lease = null;
    },
    get now() {
      return now;
    },
  };
}

test("paired reads may finish out of order but writes and submissions stay in pool order", async () => {
  const f = await fixture(fixed(1));
  for (const id of ["b", "c"]) {
    await createPool(f.store, {
      poolId: "pool-" + id,
      orgSlug: "org",
      clusterId: "cluster",
      queueId: "queue-" + id,
      queueKey: id,
      region: "DE",
      registryId: "1",
      namePattern: id + "-%02d",
      encryptedAgentToken: new Uint8Array([1]),
      desiredVersion: "0.2.0",
      image: { namespace: "jatmn", name: "runner", digest },
      adminCeiling: 3,
      actorId: "1234",
      now: f.now,
      namePrefix: id + "-",
      scalingJson: JSON.stringify(fixed(1)),
    });
  }
  const events: string[] = [];
  f.deps.buildkite.listAgents = async (queue) => {
    const id = queue === queueId ? "a" : queue.slice(-1);
    events.push("start-" + id);
    if (id === "a") await Promise.resolve();
    events.push("finish-" + id);
    return [];
  };
  const results = await runPass(f.deps);
  expect(events).toEqual([
    "start-a",
    "start-b",
    "finish-b",
    "finish-a",
    "start-c",
    "finish-c",
  ]);
  expect(results.map((r) => r.poolId)).toEqual(["pool-a", "pool-b", "pool-c"]);
  expect(
    f.observe.query("SELECT pool_id FROM operations ORDER BY rowid").all(),
  ).toEqual([
    { pool_id: "pool-a" },
    { pool_id: "pool-b" },
    { pool_id: "pool-c" },
  ]);
});

test("a pool overlaps bounded status reads and persists other runners when one read fails", async () => {
  const f = await fixture(null, { ceiling: 10 });
  const runners = Array.from({ length: 10 }, () => f.addRunner());
  const read = f.deps.buildkite.getAgentStatus;
  let active = 0;
  let peak = 0;
  f.deps.buildkite.getAgentStatus = async (registration) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    if (registration.id === runners[1]!.agentId)
      throw new ProviderError("rate-limited");
    return read(registration);
  };

  await runPass(f.deps);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(8);
  expect(f.observe.query("SELECT state FROM pool_activity").get()).toEqual({
    state: "unknown",
  });
  expect(
    f.observe
      .query("SELECT runner_id FROM runner_activity ORDER BY runner_id")
      .all(),
  ).toEqual(
    runners
      .filter((_, i) => i !== 1)
      .map(({ runnerId }) => runnerId)
      .sort()
      .map((runner_id) => ({ runner_id })),
  );
});

test("a missing Bunny app is removed once across both collectors and frees a Fixed pool slot", async () => {
  const f = await fixture(fixed(1), { ceiling: 1 });
  const { runnerId } = f.addRunner();
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 1,
  });

  const calls: string[] = [];
  const bunny = new BunnyClient({
    accessKey: "fixture-key",
    fetch: async (url) => {
      calls.push(new URL(String(url)).pathname);
      return new Response(null, { status: 404 });
    },
  });
  const deps = { ...f.deps, bunny, writesEnabled: false };
  const [metrics, costs] = await Promise.all([
    collectMetrics(deps),
    collectCostSnapshots(deps),
  ]);
  expect(metrics).toMatchObject({ apps: 0, failed: 0 });
  expect(costs).toMatchObject({ apps: 0, failed: 0 });
  expect(calls.filter((path) => path.endsWith("/app-1"))).toHaveLength(2);
  expect(await loadLoopState(f.store)).toMatchObject({
    fleetOccupied: 0,
    pools: [{ runners: [] }],
  });
  expect(
    f.observe.query("SELECT state, deleted_at AS deletedAt FROM runners").get(),
  ).toEqual({
    state: "deleted",
    deletedAt: f.now,
  });

  const activity = (await readActivity(f.store, ["pool-a"])).filter(
    ({ action }) => action === "runner-app-missing",
  );
  expect(activity).toEqual([
    expect.objectContaining({
      kind: "control-loop",
      poolId: "pool-a",
      detail: { runnerId, runnerName: "ci-1", appId: "app-1" },
    }),
  ]);
  expect(await readActivity(f.store, ["ungranted"])).toEqual([]);

  f.advance(5 * minute);
  calls.length = 0;
  await collectMetrics(deps);
  await collectCostSnapshots(deps);
  expect(calls).toEqual([]);
  expect((await runPass(deps))[0]).toMatchObject({
    outcome: "writes-disabled",
    target: 1,
  });
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 1,
  });
  expect(f.operations()).toEqual([
    expect.objectContaining({ kind: "scale", target: '{"runners":1}' }),
  ]);
});

test("telemetry 404s stay retryable while the Bunny app still exists", async () => {
  const f = await fixture(null);
  f.addRunner();
  const bunny = new BunnyClient({
    accessKey: "fixture-key",
    fetch: async (url) =>
      new URL(String(url)).pathname.endsWith("/app-1")
        ? Response.json({
            id: "app-1",
            name: "ci-1",
            status: "active",
            containerTemplates: [],
          })
        : new Response(null, { status: 404 }),
  });
  const deps = { ...f.deps, bunny };
  expect(await collectMetrics(deps)).toMatchObject({
    apps: 0,
    failed: 1,
    failedPools: ["pool-a"],
  });
  expect(await collectCostSnapshots(deps)).toMatchObject({
    apps: 0,
    failed: 1,
    failedPools: ["pool-a"],
  });
  expect(await loadLoopState(f.store)).toMatchObject({
    fleetOccupied: 1,
    pools: [{ runners: [{ state: "ready" }] }],
  });
  expect(
    (await readActivity(f.store, "*")).some(
      ({ action }) => action === "runner-app-missing",
    ),
  ).toBe(false);
});

test("without a scaling policy a pass observes and records its heartbeat but submits nothing", async () => {
  const f = await fixture(null);
  f.addRunner();
  expect(await runPass(f.deps)).toEqual([
    {
      poolId: "pool-a",
      outcome: "no-policy",
      policyIssues: ["missing-scaling-policy"],
    },
  ]);
  expect(f.operations()).toEqual([]);
  expect(
    f.observe.query("SELECT state, generation FROM pool_activity").get(),
  ).toEqual({ state: "idle", generation: 0 });
  expect(
    f.observe.query("SELECT last_heartbeat_at AS at FROM manager_lease").get(),
  ).toEqual({ at: f.now });
});

test("turning a pool off holds its target at zero and turning it on reuses its saved policy", async () => {
  const policy = {
    mode: "fixed",
    fixedCount: 2,
    shutdownQuietMinutes: 5,
    runnerRefreshMinutes: null,
  };
  const f = await fixture(policy);
  const before = await runPass(f.deps);
  expect(before[0]).toMatchObject({ target: 2, outcome: "submitted" });
  const revision = f.store.listPools("*")[0]!.revision;
  expect(
    await setPoolPower(f.store, "pool-a", revision, true, "1234", f.now),
  ).toMatchObject({ outcome: "saved" });
  expect(
    f.observe.query("SELECT deadline, reason FROM operations").get(),
  ).toEqual({ deadline: f.now, reason: "superseded" });
  f.finishAll("deferred");
  expect((await runPass(f.deps))[0]).toMatchObject({
    target: 0,
    outcome: "steady",
  });
  expect(
    await setPoolPower(f.store, "pool-a", revision + 1, false, "1234", f.now),
  ).toMatchObject({ outcome: "saved" });
  expect((await runPass(f.deps))[0]).toMatchObject({
    target: 2,
    outcome: "submitted",
  });
  expect(
    f.observe
      .query(
        "SELECT operating_maximum, scaling_json FROM capacity_policy WHERE scope_id = 'pool-a' AND revision = 2",
      )
      .get(),
  ).toEqual({ operating_maximum: 3, scaling_json: JSON.stringify(policy) });
});

test("an existing scaling policy still needs a pool ceiling", async () => {
  const f = await fixture({
    mode: "fixed",
    fixedCount: 2,
    shutdownQuietMinutes: 10,
    runnerRefreshMinutes: null,
  });
  f.observe.run(
    "UPDATE capacity_policy SET admin_ceiling = NULL WHERE scope_kind = 'pool' AND scope_id = 'pool-a'",
  );
  expect(await runPass(f.deps)).toEqual([
    {
      poolId: "pool-a",
      outcome: "no-policy",
      policyIssues: ["missing-pool-ceiling"],
    },
  ]);
  expect(f.operations()).toEqual([]);
});

test("a Fixed pool below its count gets one system scale operation, not one per pass", async () => {
  const f = await fixture({
    mode: "fixed",
    fixedCount: 2,
    shutdownQuietMinutes: 10,
    runnerRefreshMinutes: null,
  });
  const [first] = await runPass(f.deps);
  expect(first).toMatchObject({
    outcome: "submitted",
    target: 2,
    demand: { reason: "fixed" },
  });
  expect(f.operations()).toEqual([
    expect.objectContaining({
      kind: "scale",
      target: '{"runners":2}',
      initiator: "system",
      runner: null,
    }),
  ]);
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "operation-active",
  });
  expect(f.operations()).toHaveLength(1);
});

test("failed Buildkite reads are logged and marked separately from incomplete activity", async () => {
  const f = await fixture(null);
  f.addRunner();
  const logs: unknown[] = [];
  f.deps.log = (event, detail) => logs.push([event, detail]);
  const listAgents = f.deps.buildkite.listAgents;
  const getAgentStatus = f.deps.buildkite.getAgentStatus;
  f.deps.buildkite.listAgents = async () => {
    throw new ProviderError("forbidden");
  };
  await runPass(f.deps);
  const warnings = async () =>
    (await readAlertFacts(f.store, ["pool-a"], f.now)).controlFailures;
  expect(await warnings()).toEqual([
    { poolId: "pool-a", observation: "agent-list", budget: null },
  ]);
  expect(
    (await readAlertFacts(f.store, ["pool-b"], f.now)).controlFailures,
  ).toEqual([]);
  f.deps.buildkite.listAgents = listAgents;
  f.deps.buildkite.getAgentStatus = async () => {
    throw new ProviderError("rate-limited");
  };
  f.advance(minute);
  await runPass(f.deps);
  expect(await warnings()).toEqual([
    { poolId: "pool-a", observation: "agent-status", budget: null },
  ]);
  expect(logs).toContainEqual([
    "loop-buildkite-agent-list-error",
    { pool: "pool-a", error: "forbidden" },
  ]);
  expect(logs).toContainEqual([
    "loop-buildkite-agent-status-error",
    { pool: "pool-a", error: "rate-limited" },
  ]);
  f.deps.buildkite.getAgentStatus = getAgentStatus;
  f.advance(minute);
  await runPass(f.deps);
  expect(await warnings()).toEqual([]);
});

test("an observed job raises an Activity pool to its busy target, clamped by the ceiling", async () => {
  const f = await fixture({
    mode: "activity",
    idleMin: 1,
    busyTarget: 5,
    poolIdleMinutes: 60,
    shutdownQuietMinutes: 10,
    runnerRefreshMinutes: null,
  });
  const { agentId } = f.addRunner();
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 1,
  });
  f.status.set(agentId, {
    busy: "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f",
    paused: false,
  });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 3,
    demand: { reason: "busy", count: 5 },
  });
  expect(
    f.observe.query("SELECT state, generation FROM pool_activity").get(),
  ).toEqual({ state: "active", generation: 1 });
});

test("closing time asks for zero runners and a deferred attempt waits before retrying", async () => {
  const f = await fixture(
    {
      mode: "fixed",
      fixedCount: 1,
      shutdownQuietMinutes: 0,
      runnerRefreshMinutes: null,
    },
    {
      schedule: {
        timeZone: "UTC",
        weekdays: [1],
        startMinute: 6 * 60,
        endMinute: 9 * 60,
        openingTarget: 1,
      },
    },
  );
  f.addRunner();
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 0,
    demand: { reason: "closed" },
  });
  f.finishAll("deferred");
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "attempt-backoff",
  });
  f.advance(5 * minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
  expect(f.operations().map(({ key }) => key.split(":").at(-1))).toEqual([
    "1",
    "2",
  ]);
});

test("an idle runner past its own timer is refreshed once per idle spell, and a busy one never", async () => {
  const f = await fixture({
    mode: "fixed",
    fixedCount: 2,
    shutdownQuietMinutes: 10,
    runnerRefreshMinutes: 120,
  });
  const idle = f.addRunner(f.now - 3 * 60 * minute);
  const busy = f.addRunner(f.now - 5 * 60 * minute);
  f.status.set(busy.agentId, {
    busy: "1f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f",
    paused: false,
  });
  const [result] = await runPass(f.deps);
  expect(result).toMatchObject({
    outcome: "submitted",
    refreshRunnerId: idle.runnerId,
  });
  expect(f.operations()).toEqual([
    expect.objectContaining({
      kind: "replace-runner",
      runner: idle.runnerId,
      initiator: "system",
    }),
  ]);
  f.finishAll();
  f.advance(10 * minute);
  // The same idle spell has had its refresh.
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "steady" });
  expect(f.operations()).toHaveLength(1);
});

test("a manager without the lease runs no pass", async () => {
  const f = await fixture({
    mode: "fixed",
    fixedCount: 2,
    shutdownQuietMinutes: 10,
    runnerRefreshMinutes: null,
  });
  f.dropLease();
  expect(await runPass(f.deps)).toEqual([]);
  expect(f.operations()).toEqual([]);
});

test("missing registrations leave the evidence incomplete and keep an Activity pool's runners", async () => {
  const f = await fixture({
    mode: "activity",
    idleMin: 1,
    busyTarget: 3,
    poolIdleMinutes: 1,
    shutdownQuietMinutes: 10,
    runnerRefreshMinutes: null,
  });
  f.addRunner();
  f.addRunner();
  f.registrations.pop();
  f.advance(10 * minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 2,
    demand: { reason: "unknown" },
  });
  expect(f.observe.query("SELECT state FROM pool_activity").get()).toEqual({
    state: "unknown",
  });
});

const fixed = (count: number, extra: object = {}) => ({
  mode: "fixed",
  fixedCount: count,
  shutdownQuietMinutes: 10,
  runnerRefreshMinutes: null,
  ...extra,
});
const activity = (extra: object = {}) => ({
  mode: "activity",
  idleMin: 1,
  busyTarget: 3,
  poolIdleMinutes: 60,
  shutdownQuietMinutes: 10,
  runnerRefreshMinutes: null,
  ...extra,
});
/** Run a pass each minute for `minutes` minutes, as the manager does, and return the last result. */
async function passEvery(
  f: Awaited<ReturnType<typeof fixture>>,
  minutes: number,
) {
  let last;
  for (let n = 0; n < minutes; n++) {
    f.advance(minute);
    last = (await runPass(f.deps))[0];
  }
  return last!;
}

test("a job finishing during the registration poll is recorded for its pool and runner", async () => {
  const f = await fixture(activity());
  const finishedAt = f.now + 1_000;
  f.addRunner(finishedAt);
  f.addRunner(f.now + 3_000);
  const listAgents = f.deps.buildkite.listAgents;
  f.deps.buildkite.listAgents = async (queue) => {
    f.advance(2_000);
    return listAgents(queue);
  };

  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 2,
    demand: { reason: "cooldown" },
  });
  expect(
    f.observe
      .query(
        "SELECT observed_at, json_extract(snapshot_json, '$.latestFinish') AS finish FROM pool_activity",
      )
      .get(),
  ).toEqual({ observed_at: f.now, finish: finishedAt });
  expect(
    f.observe
      .query(
        "SELECT observed_at, last_finished_at FROM runner_activity ORDER BY runner_id",
      )
      .all(),
  ).toEqual([
    { observed_at: f.now, last_finished_at: finishedAt },
    { observed_at: f.now, last_finished_at: null },
  ]);
});

test("a cooldown waits for completion evidence through the deadline", async () => {
  const f = await fixture(activity({ poolIdleMinutes: 1 }));
  f.addRunner(f.now);
  f.addRunner();
  await runPass(f.deps);
  f.advance(minute - 1_000);
  const getAgentStatus = f.deps.buildkite.getAgentStatus;
  f.deps.buildkite.getAgentStatus = async (registration) => {
    if (registration.id === f.registrations[0]!.id) {
      f.advance(2_000);
      f.registrations[0]!.lastJobFinishedAt = new Date(f.now).toISOString();
    }
    return getAgentStatus(registration);
  };

  // The job finished after the list result but before the status response.
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 2,
    demand: { reason: "cooldown" },
  });
  expect(f.operations()).toEqual([]);

  f.deps.buildkite.getAgentStatus = getAgentStatus;
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 2,
    demand: { reason: "cooldown", nextAt: f.now + minute },
  });
  expect(await passEvery(f, 1)).toMatchObject({
    outcome: "submitted",
    target: 1,
  });
});

test("a scheduled stop waits for a registration sample through the quiet deadline", async () => {
  const schedule = {
    timeZone: "UTC",
    weekdays: [1],
    startMinute: 360,
    endMinute: 601,
    openingTarget: 1,
  };
  const f = await fixture(fixed(1, { shutdownQuietMinutes: 1 }), { schedule });
  f.addRunner();
  await runPass(f.deps);
  f.advance(2 * minute - 1_000);
  const getAgentStatus = f.deps.buildkite.getAgentStatus;
  f.deps.buildkite.getAgentStatus = async (registration) => {
    f.advance(2_000);
    return getAgentStatus(registration);
  };

  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "stop-pending",
    target: 1,
  });
  expect(f.operations()).toEqual([]);

  f.deps.buildkite.getAgentStatus = getAgentStatus;
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 0,
  });
});

test("an idle refresh needs a fresh registration sample through its deadline", async () => {
  const f = await fixture(fixed(1, { runnerRefreshMinutes: 1 }));
  f.addRunner(f.now - minute + 1_000);
  const getAgentStatus = f.deps.buildkite.getAgentStatus;
  f.deps.buildkite.getAgentStatus = async (registration) => {
    f.advance(2_000);
    return getAgentStatus(registration);
  };

  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "steady" });
  expect(f.operations()).toEqual([]);

  f.deps.buildkite.getAgentStatus = async (registration) => {
    f.advance(4 * minute);
    return getAgentStatus(registration);
  };
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "steady" });
  expect(f.operations()).toEqual([]);

  f.deps.buildkite.getAgentStatus = getAgentStatus;
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    refreshRunnerId: "runner-1",
  });
});

const job = (n: number) =>
  `9f8e7d6c-5b4a-4c3d-8e2f-${String(n).padStart(12, "0")}`;

test("a scheduled close waits for the quiet time, and a late job restarts it", async () => {
  // Open 06:00-09:00 UTC on Mondays; the fixture's clock is Monday 10:00.
  const schedule = {
    timeZone: "UTC",
    weekdays: [1],
    startMinute: 360,
    endMinute: 540,
    openingTarget: 1,
  };
  const f = await fixture(fixed(1, { shutdownQuietMinutes: 120 }), {
    schedule,
  });
  const { agentId } = f.addRunner();
  // Closed at 09:00; the first idle observation is now, so the quiet time ends at 12:00.
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "stop-pending",
    target: 1,
    demand: { reason: "closed" },
  });
  expect(await passEvery(f, 60)).toMatchObject({ outcome: "stop-pending" });
  // A late job at 11:00 restarts the two-hour quiet time from when it finishes.
  f.status.set(agentId, { busy: job(1), paused: false });
  expect(await passEvery(f, 1)).toMatchObject({ outcome: "stop-pending" });
  f.status.set(agentId, { busy: null, paused: false });
  // The quiet time counts from the first idle observation after the job.
  expect(await passEvery(f, 120)).toMatchObject({ outcome: "stop-pending" });
  expect(await passEvery(f, 1)).toMatchObject({
    outcome: "submitted",
    target: 0,
  });
}, 30_000);

test("a manual stop applies at once, without the quiet time", async () => {
  const f = await fixture(fixed(1, { shutdownQuietMinutes: 120 }));
  f.addRunner();
  f.observe.run("UPDATE pools SET override_kind = 'stop'");
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 0,
    demand: { reason: "closed" },
  });
});

test("a window opening starts an Activity pool at its warm minimum", async () => {
  const schedule = {
    timeZone: "UTC",
    weekdays: [1],
    startMinute: 9 * 60 + 59,
    endMinute: 18 * 60,
    openingTarget: 2,
  };
  const f = await fixture(activity({ idleMin: 2 }), { schedule });
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 2,
    demand: { reason: "warm" },
  });
});

test("the 2-5-2 timeline: burst on a job, hold through the cooldown, return after it", async () => {
  const f = await fixture(
    activity({ idleMin: 2, busyTarget: 5, poolIdleMinutes: 60 }),
    { ceiling: 5 },
  );
  const first = f.addRunner();
  f.addRunner();
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 2,
  });
  f.advance(5 * minute);
  f.status.set(first.agentId, { busy: job(2), paused: false });
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 5,
    demand: { reason: "busy" },
  });
  f.finishAll();
  for (let n = 0; n < 3; n++) f.addRunner();
  f.status.set(first.agentId, { busy: null, paused: false });
  f.registrations[0]!.lastJobFinishedAt = new Date(
    f.now + minute,
  ).toISOString();
  expect(await passEvery(f, 1)).toMatchObject({
    outcome: "steady",
    target: 5,
    demand: { reason: "cooldown" },
  });
  expect(await passEvery(f, 59)).toMatchObject({
    outcome: "steady",
    target: 5,
    demand: { reason: "cooldown" },
  });
  expect(await passEvery(f, 1)).toMatchObject({
    outcome: "submitted",
    target: 2,
    demand: { reason: "warm" },
  });
}, 30_000);

test("a pending control-loop scale-down winds down when work arrives", async () => {
  const f = await fixture(
    activity({ idleMin: 1, busyTarget: 3, poolIdleMinutes: 1 }),
  );
  const first = f.addRunner();
  f.addRunner();
  await runPass(f.deps);
  expect(await passEvery(f, 1)).toMatchObject({
    outcome: "submitted",
    target: 1,
  });
  f.status.set(first.agentId, { busy: job(3), paused: false });
  expect(await passEvery(f, 1)).toMatchObject({
    outcome: "superseded",
    target: 3,
  });
  const { deadline } = f.observe
    .query("SELECT deadline FROM operations")
    .get() as { deadline: number };
  expect(deadline).toBe(f.now);
});

test("with writes off or pilot checks missing the loop observes without submitting", async () => {
  const f = await fixture(fixed(2));
  f.addRunner();
  f.deps.writesEnabled = false;
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "writes-disabled",
    target: 2,
  });
  f.deps.writesEnabled = true;
  f.observe
    .query(
      "UPDATE capacity_policy SET scaling_json = ? WHERE scope_id = 'pool-a'",
    )
    .run(JSON.stringify(fixed(0 + 1)));
  f.addRunner();
  f.deps.verified = new Set();
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "retirement-not-verified",
    target: 1,
  });
  expect(f.operations()).toEqual([]);
});

test("deferrals in a row back off exponentially whatever their intent", async () => {
  const f = await fixture(fixed(2));
  for (const wait of [5, 10, 20]) {
    expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
    f.finishAll("deferred");
    f.advance((wait - 1) * minute);
    expect((await runPass(f.deps))[0]).toMatchObject({
      outcome: "attempt-backoff",
    });
    f.advance(minute);
  }
});

test("targets are clamped by the operating maximum and the fleet ceiling left for the pool", async () => {
  const f = await fixture(fixed(3), { ceiling: 3 });
  f.observe
    .run(`INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, operating_maximum, scaling_json,
    actor_type, actor_id, changed_at) SELECT 'pool', 'pool-a', 3, 3, 2, scaling_json, 'github', '1', 1
    FROM capacity_policy WHERE scope_id = 'pool-a' AND revision = 2`);
  expect((await runPass(f.deps))[0]).toMatchObject({ target: 2 });
  f.finishAll("deferred");
  f.observe
    .run(`INSERT INTO capacity_policy (scope_kind, scope_id, revision, application_quota, admin_ceiling,
    actor_type, actor_id, changed_at) VALUES ('fleet', '*', 2, 20, 1, 'github', '1', 1)`);
  f.advance(10 * minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ target: 1 });
});

test("refresh needs complete evidence, an unpaused idle runner, its own timer and a new idle spell", async () => {
  const f = await fixture(fixed(2, { runnerRefreshMinutes: 60 }));
  const due = f.addRunner(f.now - 61 * minute);
  const paused = f.addRunner(f.now - 90 * minute);
  f.status.set(paused.agentId, { busy: null, paused: true });
  // The paused runner is never chosen; the other one is due.
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    refreshRunnerId: due.runnerId,
  });
  f.finishAll();
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "steady" });
  // A new job and a later finish start a new idle spell, which may be refreshed again after its timer.
  f.status.set(due.agentId, { busy: job(4), paused: false });
  f.advance(minute);
  await runPass(f.deps);
  f.status.set(due.agentId, { busy: null, paused: false });
  f.registrations[0]!.lastJobFinishedAt = new Date(f.now).toISOString();
  f.advance(30 * minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "steady" });
  f.advance(31 * minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    refreshRunnerId: due.runnerId,
  });
  // Incomplete evidence holds refresh off.
  f.finishAll();
  f.registrations.pop();
  f.registrations[0]!.lastJobFinishedAt = new Date(
    f.now - 2 * 60 * minute,
  ).toISOString();
  f.advance(10 * minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "steady" });
});

test("a hidden job keeps a pool active", async () => {
  const f = await fixture(activity({ idleMin: 1, busyTarget: 2 }));
  const { agentId } = f.addRunner();
  f.status.set(agentId, { busy: null, paused: false });
  f.deps.buildkite.getAgentStatus = async () => ({
    connectionState: "connected",
    activity: { kind: "busy", jobId: null },
    paused: false,
    pausedAt: null,
    pausedNote: null,
    pausedTimeoutInMinutes: null,
  });
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 2,
    demand: { reason: "busy" },
  });
  void agentId;
});

test("a job that starts and finishes between polls postpones the scale-down", async () => {
  const f = await fixture(
    activity({ idleMin: 1, busyTarget: 2, poolIdleMinutes: 60 }),
  );
  f.addRunner();
  f.addRunner();
  expect((await runPass(f.deps))[0]).toMatchObject({
    demand: { reason: "cooldown" },
  });
  expect(await passEvery(f, 29)).toMatchObject({
    outcome: "steady",
    demand: { reason: "cooldown" },
  });
  // Discovered only through its finish time, 30 seconds before this pass.
  f.registrations[1]!.lastJobFinishedAt = new Date(
    f.now + 30_000,
  ).toISOString();
  expect(await passEvery(f, 1)).toMatchObject({ outcome: "steady" });
  // Without it the cooldown would have ended at 60 minutes.
  expect(await passEvery(f, 31)).toMatchObject({
    outcome: "steady",
    demand: { reason: "cooldown" },
  });
  expect(await passEvery(f, 29)).toMatchObject({
    outcome: "submitted",
    target: 1,
  });
}, 30_000);

test("a pass that lost its lease mid-observation submits nothing", async () => {
  const f = await fixture(fixed(2));
  const listAgents = f.deps.buildkite.listAgents;
  f.deps.buildkite.listAgents = async (queue) => {
    // A successor takes the lease while this pass reads Buildkite.
    f.advance(86_400_001);
    f.store.claimLease("successor", 86_400_000);
    return listAgents(queue);
  };
  const results = await runPass(f.deps);
  expect(results.some(({ outcome }) => outcome === "submitted")).toBe(false);
  expect(f.operations()).toEqual([]);
});

test("a refresh's create-first overlap doesn't supersede it, and a full pool defers refresh", async () => {
  const f = await fixture(fixed(1, { runnerRefreshMinutes: 60 }), {
    ceiling: 2,
  });
  f.addRunner(f.now - 61 * minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
  // The successor exists while the original is still there.
  f.addRunner();
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "operation-active",
  });
  expect(f.observe.query("SELECT reason FROM operations").get()).toEqual({
    reason: "idle-refresh",
  });

  const full = await fixture(fixed(1, { runnerRefreshMinutes: 60 }), {
    ceiling: 1,
  });
  full.addRunner(full.now - 61 * minute);
  expect((await runPass(full.deps))[0]).toMatchObject({ outcome: "steady" });
  expect(full.operations()).toEqual([]);
});

test("a superseded attempt doesn't hold back the response to new work", async () => {
  const f = await fixture(
    activity({ idleMin: 1, busyTarget: 3, poolIdleMinutes: 1 }),
  );
  const first = f.addRunner();
  f.addRunner();
  await runPass(f.deps);
  expect(await passEvery(f, 1)).toMatchObject({
    outcome: "submitted",
    target: 1,
  });
  f.status.set(first.agentId, { busy: job(5), paused: false });
  expect(await passEvery(f, 1)).toMatchObject({ outcome: "superseded" });
  // The engine winds the superseded scale-down up as deferred at its deadline.
  f.finishAll("deferred");
  expect(await passEvery(f, 1)).toMatchObject({
    outcome: "submitted",
    target: 3,
  });
});

/** Save a new scaling policy for pool-a, as the settings editor would. */
function savePolicy(
  f: Awaited<ReturnType<typeof fixture>>,
  scaling: object,
  ceiling = 2,
) {
  const { revision } = f.observe
    .query(
      "SELECT max(revision) AS revision FROM capacity_policy WHERE scope_kind = 'pool'",
    )
    .get() as { revision: number };
  f.observe
    .query(
      `INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, operating_maximum,
    scaling_json, actor_type, actor_id, changed_at) VALUES ('pool', 'pool-a', ?, ?, ?, ?, 'github', '1234', 1)`,
    )
    .run(revision + 1, ceiling, ceiling, JSON.stringify(scaling));
}

test("a refresh is superseded when demand moves off the size it keeps, before or after its successor exists", async () => {
  const before = await fixture(fixed(1, { runnerRefreshMinutes: 60 }), {
    ceiling: 2,
  });
  before.addRunner(before.now - 61 * minute);
  expect((await runPass(before.deps))[0]).toMatchObject({
    outcome: "submitted",
  });
  expect(JSON.parse(before.operations()[0]!.target)).toMatchObject({
    steady: 1,
  });
  // Stopped by hand before the successor is created.
  before.observe.run("UPDATE pools SET override_kind = 'stop'");
  expect(await passEvery(before, 1)).toMatchObject({
    outcome: "superseded",
    target: 0,
  });

  const after = await fixture(fixed(1, { runnerRefreshMinutes: 60 }), {
    ceiling: 3,
  });
  after.addRunner(after.now - 61 * minute);
  await runPass(after.deps);
  after.addRunner();
  expect(await passEvery(after, 1)).toMatchObject({
    outcome: "operation-active",
  });
  // Raised to two once the successor exists: the refresh would retire a runner the pool now wants.
  savePolicy(after, fixed(2, { runnerRefreshMinutes: 60 }), 3);
  expect(await passEvery(after, 1)).toMatchObject({
    outcome: "superseded",
    target: 2,
  });
});

test("superseded operations don't take places in the deferral streak", async () => {
  const f = await fixture(fixed(1));
  // Five deferrals with four supersessions between them, newest last.
  for (let n = 0; n < 9; n++) {
    const { revision } = f.observe
      .query("SELECT revision FROM pools")
      .get() as { revision: number };
    const result = f.store.submitOperation({
      poolId: "pool-a",
      requestKey: `old-${n}`,
      requestHash: `old-${n}`,
      expectedRevision: revision,
      kind: "scale",
      affectsCapacity: true,
      targetJson: '{"runners":1}',
      initiatorType: "system",
      initiatorId: "control-loop",
      reason: "policy",
      policyRevision: 2,
      deadline: f.now + 3_600_000,
    });
    if (result.status !== "accepted") throw new Error(result.status);
    f.observe
      .query(
        "UPDATE operations SET phase = 'deferred', finished_at = ?, reason = ? WHERE id = ?",
      )
      .run(f.now, n % 2 ? "superseded" : "policy", result.operationId);
  }
  // Five deferrals in a row wait the full hour.
  f.advance(59 * minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "attempt-backoff",
  });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
});

test("an Activity pool's refresh survives its own overlap while the successor has no registration yet", async () => {
  const f = await fixture(
    activity({ idleMin: 1, poolIdleMinutes: 1, runnerRefreshMinutes: 60 }),
    { ceiling: 3 },
  );
  f.addRunner(f.now - 61 * minute);
  // Pass each minute until the pool's cooldown ends and the refresh is submitted.
  let submitted;
  for (let n = 0; n < 5 && submitted?.outcome !== "submitted"; n++)
    submitted = await passEvery(f, 1);
  expect(submitted).toMatchObject({
    outcome: "submitted",
    demand: { reason: "warm" },
  });
  // The successor exists but hasn't registered, so the evidence is incomplete and demand holds the count.
  f.observe
    .query(
      `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state,
    create_request_key, created_at) VALUES ('runner-new', 'pool-a', 9, 'ci-9', 'app-new', ?, 'starting', 'k-new', 1)`,
    )
    .run(digest);
  expect(await passEvery(f, 1)).toMatchObject({ outcome: "operation-active" });
});

test("a job on the successor supersedes the refresh when the Activity policy wants both runners", async () => {
  const f = await fixture(
    activity({
      idleMin: 1,
      busyTarget: 2,
      poolIdleMinutes: 1,
      runnerRefreshMinutes: 60,
    }),
    { ceiling: 3 },
  );
  f.addRunner(f.now - 61 * minute);
  let submitted;
  for (let n = 0; n < 5 && submitted?.outcome !== "submitted"; n++)
    submitted = await passEvery(f, 1);
  expect(submitted).toMatchObject({ outcome: "submitted" });
  // The successor registers and takes a job: at the steady size of one, the busy target asks for two.
  const successor = f.addRunner();
  f.status.set(successor.agentId, { busy: job(7), paused: false });
  expect(await passEvery(f, 1)).toMatchObject({
    outcome: "superseded",
    target: 2,
  });
});

test("a scaling policy saved while a pass waits on Buildkite makes that pass's operation stale", async () => {
  const f = await fixture(fixed(1), { ceiling: 3 });
  f.addRunner();
  f.addRunner();
  const listAgents = f.deps.buildkite.listAgents;
  f.deps.buildkite.listAgents = async (queue) => {
    // Fixed 2 is saved after the pass read Fixed 1.
    await setPoolCapacity(f.store, {
      poolId: "pool-a",
      expectedRevision: 2,
      scalingJson: JSON.stringify(fixed(2)),
      actorId: "1234",
      now: f.now,
    });
    f.deps.buildkite.listAgents = listAgents;
    return listAgents(queue);
  };
  const [result] = await runPass(f.deps);
  expect(result!.outcome).not.toBe("submitted");
  expect(f.operations()).toEqual([]);
  // The next pass reads Fixed 2 and keeps both runners.
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 2,
  });
});

test("a fleet ceiling saved while a pass waits on Buildkite makes that pass's operation stale", async () => {
  const f = await fixture(fixed(2), { ceiling: 3 });
  f.addRunner();
  f.addRunner();
  await setFleetCapacity(f.store, {
    applicationQuota: 20,
    fleetCeiling: 1,
    expectedRevision: 1,
    actorId: "1234",
    now: f.now,
  });
  const listAgents = f.deps.buildkite.listAgents;
  f.deps.buildkite.listAgents = async (queue) => {
    // The ceiling is raised after the pass read 1.
    await setFleetCapacity(f.store, {
      applicationQuota: 20,
      fleetCeiling: 10,
      expectedRevision: 2,
      actorId: "1234",
      now: f.now,
    });
    f.deps.buildkite.listAgents = listAgents;
    return listAgents(queue);
  };
  expect((await runPass(f.deps))[0]!.outcome).not.toBe("submitted");
  expect(f.operations()).toEqual([]);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 2,
  });
});

/**
 * One core for the hour before now on runner-1's pod, priced at $1 per
 * core-hour, so the month's spend is exactly $1, measured through now.
 */
function seedSpend(
  f: Awaited<ReturnType<typeof fixture>>,
  coveredThrough = f.now,
) {
  const start = f.now - 60 * minute;
  f.observe
    .run(`INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at)
    VALUES ('pod-u', 'runner-1', 'app-1', 'DE', ${start}, ${f.now - minute})`);
  for (let at = start; at < f.now; at += 5 * minute) {
    for (const [metric, value] of [
      ["cpuCores", 1],
      ["ramBytes", 0],
      ["outboundBytes", 0],
    ] as const) {
      f.observe
        .run(`INSERT INTO metric_buckets (tier, scope_kind, scope_id, metric, bucket_start, average, peak, total,
          expected_minutes, complete_minutes, fetched_at) VALUES ('five-minute', 'pod', 'pod-u', '${metric}', ${at}, ${value}, ${value}, NULL, 5, 5, ${f.now})`);
    }
  }
  f.observe.run(
    `INSERT INTO metric_watermarks (name, position) VALUES ('rollup:five-minute', ${coveredThrough})`,
  );
  // Every runner's app has been collected, as the metrics job would have done.
  f.observe.run(
    `INSERT INTO metric_watermarks (name, position) SELECT 'collected:' || app_id, ${coveredThrough} FROM runners WHERE app_id IS NOT NULL`,
  );
  f.observe
    .run(`INSERT INTO rate_cards (effective_from, cpu_core_hour, ram_block_hour, egress_gb, actor_id, changed_at)
    VALUES (0, 1000000, 0, 0, '1', 0)`);
}

async function budget(
  f: Awaited<ReturnType<typeof fixture>>,
  scope: { kind: "fleet"; id: "*" } | { kind: "pool"; id: string },
  mode: "warn" | "block" | "shutdown",
  limit: number | null,
  expectedRevision = 0,
) {
  const saved = await setBudgetPolicy(f.store, {
    scope,
    expectedRevision,
    mode,
    limitMicrodollars: limit,
    reserveMicrodollars: 0,
    warningMicrodollars: null,
    runnerAllowanceMicrodollars: 0,
    actorId: "1234",
    now: f.now,
  });
  if (saved === null) throw new Error("budget conflict");
}

const fleetScope = { kind: "fleet", id: "*" } as const;

test("a budget measurement error blocks growth with a visible scoped reason and logs a failed heartbeat", async () => {
  const f = await fixture(fixed(2));
  f.addRunner();
  await budget(f, fleetScope, "block", 10_000_000);
  const runBatch = f.store.runBatch.bind(f.store);
  f.store.runBatch = async (statements) => {
    if (
      statements.some(
        ({ sql }) =>
          sql.includes("metric_watermarks") ||
          sql.includes("SET last_heartbeat_at"),
      )
    ) {
      throw new Error("private diagnostic");
    }
    return runBatch(statements);
  };
  const logs: unknown[] = [];
  f.deps.log = (event, detail) => logs.push([event, detail]);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 1,
    budget: "budget-usage-unavailable",
  });
  expect(f.operations()).toEqual([]);
  expect(
    (await readAlertFacts(f.store, ["pool-a"], f.now)).controlFailures,
  ).toEqual([
    { poolId: "pool-a", observation: null, budget: "budget-usage-unavailable" },
  ]);
  expect(logs).toContainEqual([
    "budget-usage-measurement-error",
    { error: "unexpected" },
  ]);
  expect(logs).toContainEqual([
    "loop-heartbeat-error",
    { error: "unexpected" },
  ]);
});

test("a warn budget past its limit warns but never stops growth", async () => {
  const f = await fixture(fixed(2));
  f.addRunner();
  seedSpend(f);
  await budget(f, fleetScope, "warn", 500_000);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 2,
  });
  expect(
    f.observe
      .query(
        "SELECT hold_json AS hold, json_extract(usage_json, '$.spendMicrodollars') AS spend FROM budget_state WHERE scope_kind = 'fleet'",
      )
      .get(),
  ).toEqual({ hold: null, spend: 1_000_000 });
});

test("an exhausted block budget latches a hold that stops growth, keeps running runners and outlasts a raised limit", async () => {
  const f = await fixture(fixed(2));
  f.addRunner();
  seedSpend(f);
  await budget(f, fleetScope, "block", 500_000);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 1,
    budget: "budget-hold",
  });
  expect(f.operations()).toEqual([]);
  const latched = f.observe
    .query(
      "SELECT kind, actor_id AS actor FROM budget_events WHERE kind = 'hold-latched'",
    )
    .all();
  expect(latched).toEqual([{ kind: "hold-latched", actor: "control-loop" }]);
  // Raising the limit doesn't release a latched hold; only an Admin does.
  await budget(f, fleetScope, "block", 10_000_000, 1);
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ budget: "budget-hold" });
  expect(
    f.observe
      .query(
        "SELECT count(*) AS n FROM budget_events WHERE kind = 'hold-latched'",
      )
      .get(),
  ).toEqual({ n: 1 });
});

test("an ordinary drain to zero is superseded when a shutdown hold latches, so the shutdown can pause busy runners", async () => {
  const f = await fixture(fixed(1));
  f.addRunner();
  seedSpend(f);
  await budget(f, { kind: "pool", id: "pool-a" }, "shutdown", 500_000);
  // A control-loop drain to zero already running, without the shutdown's busy-runner barrier.
  f.observe.run(
    `INSERT INTO operations (id, pool_id, request_key, request_hash, expected_revision, kind, affects_capacity, target_json,
      initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline)
    VALUES ('op-stop', 'pool-a', 'k-stop', 'h', 0, 'scale', 1, '{"runners":0}', 'system', 'control-loop', 'policy', 2, 'drain', ?, ?)`,
    [f.now, f.now + 3_600_000],
  );
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "superseded",
    target: 0,
    demand: { reason: "shutdown-hold" },
  });
});

test("a shutdown budget drains its pool to zero with one operation across passes", async () => {
  const f = await fixture(fixed(1));
  f.addRunner();
  seedSpend(f);
  await budget(f, { kind: "pool", id: "pool-a" }, "shutdown", 500_000);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 0,
    demand: { reason: "shutdown-hold" },
  });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "operation-active",
  });
  expect(f.operations()).toHaveLength(1);
});

test("an enforcing budget stops growth on unverified or stale usage but still allows reductions", async () => {
  const unverified = await fixture(fixed(2));
  unverified.addRunner();
  seedSpend(unverified);
  unverified.deps.verified = new Set(
    pilotGates.filter((gate) => gate !== "usage-estimate"),
  );
  await budget(unverified, fleetScope, "block", 10_000_000);
  expect((await runPass(unverified.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 1,
    budget: "budget-usage-unavailable",
  });

  const stale = await fixture(fixed(1));
  stale.addRunner();
  stale.addRunner();
  seedSpend(stale, stale.now - 60 * minute);
  await budget(stale, fleetScope, "block", 10_000_000);
  // Too old to admit growth, but the reduction to one runner goes ahead.
  expect((await runPass(stale.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 1,
    budget: "budget-usage-unavailable",
  });
});

test("a pass that can't read budgets changes nothing, so a shutdown drain isn't superseded", async () => {
  const f = await fixture(fixed(1));
  f.addRunner();
  seedSpend(f);
  await budget(f, fleetScope, "shutdown", 500_000);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 0,
  });
  const runBatch = f.store.runBatch.bind(f.store);
  f.deps.store = Object.assign(Object.create(null), f.deps.store, {
    runBatch: (statements: Parameters<typeof runBatch>[0]) =>
      statements.some(({ sql }) => sql.includes("FROM budget_policy"))
        ? Promise.reject(new Error("unavailable"))
        : runBatch(statements),
    submitOperation: f.store.submitOperation.bind(f.store),
  });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "budget-unavailable",
  });
  expect(f.observe.query("SELECT reason FROM operations").get()).toEqual({
    reason: "policy",
  });
});

test("a shutdown whose hold can't be saved is not acted on this pass", async () => {
  const f = await fixture(fixed(1));
  f.addRunner();
  seedSpend(f);
  await budget(f, fleetScope, "shutdown", 500_000);
  // An Admin edits the budget while the pass measures usage, so its hold write is refused.
  const runBatch = f.store.runBatch.bind(f.store);
  let edited = false;
  f.deps.store = Object.assign(Object.create(null), f.deps.store, {
    runBatch: async (statements: Parameters<typeof runBatch>[0]) => {
      if (
        !edited &&
        statements.some(({ sql }) => sql.includes("FROM metric_buckets"))
      ) {
        edited = true;
        await budget(f, fleetScope, "shutdown", 500_000, 1);
      }
      return runBatch(statements);
    },
    submitOperation: f.store.submitOperation.bind(f.store),
  });
  expect((await runPass(f.deps))[0]!.outcome).not.toBe("submitted");
  expect(f.operations()).toEqual([]);
  expect(
    f.observe
      .query(
        "SELECT hold_json AS hold FROM budget_state WHERE scope_kind = 'fleet'",
      )
      .get(),
  ).toEqual({ hold: null });
});

test("a shutdown hold drains a pool that has no scaling policy", async () => {
  const f = await fixture(null);
  f.addRunner();
  seedSpend(f);
  await budget(f, fleetScope, "shutdown", 500_000);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 0,
  });
  expect(JSON.parse(f.operations()[0]!.target)).toEqual({
    runners: 0,
    shutdown: true,
  });
});

test("an empty, measured fleet admits its first runner, and an app never collected stops growth", async () => {
  const empty = await fixture(fixed(1));
  empty.observe.run(
    `INSERT INTO metric_watermarks (name, position) VALUES ('rollup:five-minute', ${empty.now})`,
  );
  await budget(empty, fleetScope, "block", 10_000_000);
  expect((await runPass(empty.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 1,
  });

  const unmeasured = await fixture(fixed(2));
  unmeasured.addRunner();
  unmeasured.observe.run(
    `INSERT INTO metric_watermarks (name, position) VALUES ('rollup:five-minute', ${unmeasured.now})`,
  );
  await budget(unmeasured, fleetScope, "block", 10_000_000);
  expect((await runPass(unmeasured.deps))[0]).toMatchObject({
    outcome: "steady",
    budget: "budget-usage-unavailable",
  });
});

test("a shutdown retries without backoff, and a policy-less pool's drain winds down once its hold is gone", async () => {
  const f = await fixture(null);
  f.addRunner();
  seedSpend(f);
  await budget(f, fleetScope, "shutdown", 500_000);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 0,
  });
  expect(
    f.observe.query("SELECT deadline - ? AS window FROM operations").get(f.now),
  ).toEqual({ window: 6 * 60 * minute });
  // The drain ran out of time on a long job: the next pass tries again at once.
  f.finishAll("deferred");
  expect(await passEvery(f, 1)).toMatchObject({
    outcome: "submitted",
    target: 0,
  });
  // An Admin releases the hold: the drain is superseded, not left to finish.
  f.observe.run(
    "UPDATE budget_state SET hold_json = NULL, version = version + 1",
  );
  f.observe.run("UPDATE budget_policy SET mode = 'warn'");
  expect(await passEvery(f, 1)).toMatchObject({ outcome: "superseded" });
  expect(
    f.observe
      .query("SELECT reason FROM operations ORDER BY rowid DESC LIMIT 1")
      .get(),
  ).toEqual({ reason: "superseded" });
});

test("a runner created moments ago isn't counted as never measured", async () => {
  const f = await fixture(fixed(2));
  f.addRunner();
  f.observe.run("UPDATE runners SET created_at = ?", [f.now - 60_000]);
  f.observe.run(
    `INSERT INTO metric_watermarks (name, position) VALUES ('rollup:five-minute', ${f.now})`,
  );
  await budget(f, fleetScope, "block", 10_000_000);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 2,
  });
});

const nextDigest = `sha256:${"c".repeat(64)}`;

async function release(
  f: Awaited<ReturnType<typeof fixture>>,
  reducedCapacity = false,
  pin = { version: "0.3.0", digest: nextDigest },
) {
  const { revision } = f.observe
    .query("SELECT revision FROM pools WHERE pool_id = 'pool-a'")
    .get() as { revision: number };
  expect(
    await setPoolRelease(f.store, {
      poolId: "pool-a",
      expectedRevision: revision,
      ...pin,
      reducedCapacity,
      actorId: "1234",
      now: f.now,
    }),
  ).toBe("saved");
}

test("a new release replaces one idle runner at a time, creating its successor first", async () => {
  const f = await fixture(fixed(2));
  const first = f.addRunner();
  f.addRunner();
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "steady" });
  await release(f);
  // The busy runner keeps its job; the idle one is replaced.
  f.status.set(first.agentId, { busy: job(1), paused: false });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 2,
  });
  expect(f.operations()).toEqual([
    expect.objectContaining({
      kind: "replace-runner",
      runner: "runner-2",
      intent: `upgrade:runner-2:${nextDigest}`,
      target: JSON.stringify({
        runnerId: "runner-2",
        steady: 2,
        upgrade: true,
        digest: nextDigest,
      }),
    }),
  ]);
  expect(f.observe.query("SELECT reason FROM operations").get()).toEqual({
    reason: "upgrade",
  });
  // One replacement holds the pool at a time.
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "operation-active",
  });
  // Once both are on the new release, nothing more is replaced.
  f.finishAll();
  f.observe.run("UPDATE runners SET release_digest = ?", [nextDigest]);
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "steady" });
  expect(f.operations()).toHaveLength(1);
});

test("an upgrade with no room waits, unless the release change accepted reduced capacity", async () => {
  const f = await fixture(fixed(2), { ceiling: 2 });
  f.addRunner();
  f.addRunner();
  await release(f);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "upgrade-waiting-for-room",
  });
  expect(f.operations()).toEqual([]);
  await release(f, true);
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
  expect(JSON.parse(f.operations()[0]!.target)).toEqual({
    runnerId: "runner-1",
    steady: 2,
    upgrade: true,
    digest: nextDigest,
    retireFirst: true,
  });
});

test("an approved reduced-capacity upgrade tells the engine it may retire first even with room under the ceilings", async () => {
  // A full account quota can leave no room to create first, which only the engine sees.
  const f = await fixture(fixed(2), { ceiling: 3 });
  f.addRunner();
  f.addRunner();
  await release(f, true);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
  expect(JSON.parse(f.operations()[0]!.target)).toMatchObject({
    retireFirst: true,
  });
});

test("a single runner waits for room without reduced capacity approval", async () => {
  const f = await fixture(fixed(1), { ceiling: 1 });
  f.addRunner();
  await release(f);
  expect((await runPass(f.deps))[0]?.outcome).toBe("upgrade-waiting-for-room");
  expect(f.operations()).toEqual([]);
  expect(
    (await readPoolReleaseRollouts(f.store, "*")).rollouts.get("pool-a")
      ?.waitReason,
  ).toBe("replacement-headroom");
});

test("a release change supersedes an upgrade in a pool with a policy, and lets one finish in a pool without", async () => {
  for (const scaling of [fixed(2), null]) {
    const f = await fixture(scaling);
    f.addRunner();
    f.addRunner();
    await release(f);
    expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
    // The Admin rolls back while the replacement is in flight.
    await release(f, false, { version: "0.2.0", digest });
    f.advance(minute);
    const [result] = await runPass(f.deps);
    if (scaling) {
      // The policy then scales back to its size, retiring the runner on the release left first.
      expect(result).toMatchObject({ outcome: "superseded" });
      expect(f.observe.query("SELECT deadline FROM operations").get()).toEqual({
        deadline: f.now,
      });
    } else {
      // Nothing would restore a hand-sized pool after a superseded replacement, so it finishes and is replaced later.
      expect(result).toMatchObject({ outcome: "no-policy" });
      expect(
        (
          f.observe.query("SELECT deadline FROM operations").get() as {
            deadline: number;
          }
        ).deadline,
      ).toBeGreaterThan(f.now);
    }
  }
});

test("retire-first needs another runner that takes jobs: a paused one doesn't count", async () => {
  const f = await fixture(fixed(2), { ceiling: 2 });
  f.addRunner();
  const other = f.addRunner();
  await release(f, true);
  f.status.set(other.agentId, { busy: null, paused: true });
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "upgrade-waiting-for-room",
  });
  f.status.set(other.agentId, { busy: null, paused: false });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
});

test("a budget that stops growth stops an upgrade, even one that may retire first", async () => {
  const f = await fixture(fixed(1), { ceiling: 1 });
  f.addRunner();
  seedSpend(f);
  await budget(f, fleetScope, "block", 500_000);
  await release(f, true);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "upgrade-waiting-for-budget",
    budget: "budget-hold",
  });
  expect(f.operations()).toEqual([]);
  expect(
    (await readPoolReleaseRollouts(f.store, "*")).rollouts.get("pool-a")
      ?.waitReason,
  ).toBe("budget-hold");
});

test("a pool without a scaling policy upgrades too, but only idle runners and only with writes and pilot checks", async () => {
  const f = await fixture(null);
  const only = f.addRunner();
  await release(f);
  f.status.set(only.agentId, { busy: job(2), paused: false });
  const policyIssues = ["missing-scaling-policy"] as const;
  expect(await runPass(f.deps)).toEqual([
    { poolId: "pool-a", outcome: "upgrade-waiting-for-idle", policyIssues },
  ]);
  f.status.set(only.agentId, { busy: null, paused: false });
  f.advance(minute);
  expect(await runPass({ ...f.deps, writesEnabled: false })).toEqual([
    { poolId: "pool-a", outcome: "no-policy", policyIssues },
  ]);
  expect(await runPass({ ...f.deps, verified: new Set() })).toEqual([
    { poolId: "pool-a", outcome: "no-policy", policyIssues },
  ]);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
  expect(JSON.parse(f.operations()[0]!.target)).toEqual({
    runnerId: "runner-1",
    steady: 1,
    upgrade: true,
    digest: nextDigest,
  });
});

async function saveSetup(
  f: Awaited<ReturnType<typeof fixture>>,
  change: Omit<
    Parameters<typeof setPoolConfiguration>[1],
    "poolId" | "revision" | "actor" | "now"
  >,
) {
  const { revision } = f.observe
    .query("SELECT revision FROM pools WHERE pool_id = 'pool-a'")
    .get() as { revision: number };
  expect(
    await setPoolConfiguration(f.store, {
      poolId: "pool-a",
      revision,
      actor: "1234",
      now: f.now,
      ...change,
    }),
  ).toBe("saved");
}

const rollouts = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.operations().filter(({ kind }) => kind !== "pool-configuration");

test("a runner setup saved on a live pool replaces idle runners one at a time and leaves busy ones until idle", async () => {
  const f = await fixture(fixed(2));
  const first = f.addRunner();
  f.addRunner();
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "steady" });
  await saveSetup(f, {
    region: "UK",
    runnerResources: { limits: { cpuMillis: 2_000 }, overrides: [] },
  });
  f.status.set(first.agentId, { busy: job(1), paused: false });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 2,
  });
  expect(rollouts(f)).toEqual([
    expect.objectContaining({
      kind: "replace-runner",
      runner: "runner-2",
      initiator: "system",
      intent: "config-rollout:runner-2:1",
      target: JSON.stringify({
        runnerId: "runner-2",
        steady: 2,
        configRevision: 1,
        retireFirst: true,
      }),
    }),
  ]);
  expect(
    f.observe
      .query("SELECT reason FROM operations WHERE kind = 'replace-runner'")
      .get(),
  ).toEqual({
    reason: "config-rollout",
  });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "operation-active",
  });
  // The replacement finished on the saved setup. The busy runner keeps its job.
  f.finishAll();
  f.observe.run(
    "UPDATE runners SET config_revision = 1 WHERE runner_id = 'runner-2'",
  );
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "upgrade-waiting-for-idle",
  });
  expect(rollouts(f)).toHaveLength(1);
  f.status.set(first.agentId, { busy: null, paused: false });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
  expect(rollouts(f)[1]).toMatchObject({
    runner: "runner-1",
    intent: "config-rollout:runner-1:1",
  });
  f.finishAll();
  f.observe.run("UPDATE runners SET config_revision = 1");
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "steady" });
  expect(rollouts(f)).toHaveLength(2);
});

test("a full pool keeps an eligible runner through region edits, but replaces it when excluded", async () => {
  const f = await fixture(fixed(1), { ceiling: 1 });
  f.addRunner();
  await saveSetup(f, { region: "DE", volumes: [] });
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "steady" });
  expect(rollouts(f)).toEqual([]);
  await saveSetup(f, { additionalRegions: ["UK"] });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "steady" });
  await saveSetup(f, { region: "UK", additionalRegions: ["de"], volumes: [] });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "steady" });
  expect(rollouts(f)).toEqual([]);
  await saveSetup(f, { additionalRegions: [] });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
  expect(rollouts(f)[0]).toMatchObject({
    kind: "replace-runner",
    runner: "runner-1",
  });
});

async function rollsOverWhenIdle(scaling: object | null) {
  const f = await fixture(scaling, { ceiling: 1 });
  const only = f.addRunner();
  await saveSetup(f, { name: { pattern: "ci-new-%02d", prefix: "ci-new-" } });
  f.status.set(only.agentId, { busy: job(3), paused: false });
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "upgrade-waiting-for-idle",
  });
  f.status.set(only.agentId, { busy: null, paused: false });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
  expect(rollouts(f)).toEqual([
    expect.objectContaining({
      target: JSON.stringify({
        runnerId: "runner-1",
        steady: 1,
        configRevision: 1,
        retireFirst: true,
      }),
    }),
  ]);
}

test("a one-runner pool at its ceiling rolls a saved runner setup over once idle instead of waiting for room", async () => {
  await rollsOverWhenIdle(fixed(1));
  await rollsOverWhenIdle(null);
});

test("a runner setup rollout that needs attention waits for the next save instead of resubmitting every pass", async () => {
  const f = await fixture(fixed(1), { ceiling: 1 });
  f.addRunner();
  await saveSetup(f, { region: "UK" });
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
  f.finishAll("needs_attention");
  const stuck = async () => {
    f.advance(minute);
    expect((await runPass(f.deps))[0]).toMatchObject({
      outcome: "config-rollout-needs-attention",
    });
  };
  await stuck();
  await stuck();
  await stuck();
  expect(rollouts(f)).toHaveLength(1);
  await saveSetup(f, { region: "FR" });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
  expect(rollouts(f)).toEqual([
    expect.objectContaining({ intent: "config-rollout:runner-1:1" }),
    expect.objectContaining({ intent: "config-rollout:runner-1:2" }),
  ]);
});

test("saving again during a rollout supersedes it, and the next pass rolls out the latest setup", async () => {
  const f = await fixture(fixed(2));
  f.addRunner();
  f.addRunner();
  await saveSetup(f, { region: "UK" });
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
  await saveSetup(f, { region: "FR" });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "superseded" });
  expect(
    f.observe
      .query("SELECT deadline FROM operations WHERE kind = 'replace-runner'")
      .get(),
  ).toEqual({
    deadline: f.now,
  });
  f.finishAll("deferred");
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
  expect(rollouts(f)[1]).toMatchObject({
    intent: "config-rollout:runner-1:2",
    target: JSON.stringify({
      runnerId: "runner-1",
      steady: 2,
      configRevision: 2,
      retireFirst: true,
    }),
  });
});

const queuePolicy = {
  mode: "queue",
  busyTarget: 3,
  poolIdleMinutes: 2,
  shutdownQuietMinutes: 0,
  runnerRefreshMinutes: null,
};

test("queue demand wakes from zero, counts only required slots and respects the pool limit", async () => {
  const f = await fixture(queuePolicy, { ceiling: 2 });
  let jobs = 0;
  f.deps.buildkite.getQueueDemand = async ({
    clusterId,
    queueId: id,
    queueKey,
  }) => {
    expect([clusterId, id, queueKey]).toEqual(["cluster", queueId, "ci-linux"]);
    return { at: f.now, jobs };
  };
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 0,
  });
  jobs = 1;
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 1,
  });
  expect(f.operations()[0]?.target).toBe('{"runners":1}');
  f.finishAll();
  f.addRunner();
  jobs = 8;
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 2,
    demand: { count: 3 },
  });
});

test("an unavailable queue does not hide a simultaneous agent read failure", async () => {
  const f = await fixture(queuePolicy);
  f.addRunner();
  f.deps.buildkite.getAgentStatus = async () => {
    throw new Error("unavailable");
  };
  f.deps.buildkite.getQueueDemand = async () => {
    throw new Error("unavailable");
  };
  expect((await runPass(f.deps))[0]?.target).toBe(1);
  expect(
    (await readAlertFacts(f.store, "*", f.now)).controlFailures,
  ).toContainEqual(expect.objectContaining({ observation: "agent-status" }));
});

test("preexisting pools sharing a queue hold demand until only one remains", async () => {
  const f = await fixture(queuePolicy);
  f.observe
    .run(`INSERT INTO pools (pool_id, org_slug, cluster_id, queue_id, queue_key, region, registry_id,
    name_pattern, encrypted_agent_token, desired_version)
    SELECT 'pool-b', org_slug, upper(cluster_id), upper(queue_id), queue_key, region, registry_id,
      'other-%02d', encrypted_agent_token, desired_version FROM pools WHERE pool_id = 'pool-a'`);
  f.observe.run(
    `INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, operating_maximum,
    scaling_json, actor_type, actor_id, changed_at) VALUES ('pool', 'pool-b', 1, 3, 3, ?, 'github', '1234', 1)`,
    [JSON.stringify(queuePolicy)],
  );
  f.deps.buildkite.getQueueDemand = async () => ({ at: f.now, jobs: 1 });
  expect((await runPass(f.deps)).map(({ target }) => target)).toEqual([0, 0]);
  expect(f.operations()).toEqual([]);
  expect(
    (await readAlertFacts(f.store, "*", f.now)).controlFailures?.map(
      ({ observation }) => observation,
    ),
  ).toEqual(["shared-queue", "shared-queue"]);
  f.observe.run("UPDATE pools SET archived_at = 1 WHERE pool_id = 'pool-b'");
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 1,
  });
});

test("queue scale-in needs continuous fresh empty buckets and confirmed agent idleness", async () => {
  const f = await fixture(queuePolicy);
  const { agentId } = f.addRunner();
  let at = f.now;
  f.deps.buildkite.getQueueDemand = async () => ({ at, jobs: 0 });
  const pass = async () => (await runPass(f.deps))[0]!;
  expect((await pass()).target).toBe(1);
  f.advance(2 * minute);
  expect((await pass()).target).toBe(1); // same bucket
  f.advance(2 * minute);
  expect((await pass()).target).toBe(1); // stale
  expect(
    (await readAlertFacts(f.store, "*", f.now)).controlFailures,
  ).toContainEqual(expect.objectContaining({ observation: "queue-metrics" }));
  at = f.now;
  expect((await pass()).target).toBe(1);
  f.advance(2 * minute);
  at = f.now;
  f.status.set(agentId, { busy: "job", paused: false });
  expect((await pass()).target).toBe(1);
  f.status.clear();
  f.advance(minute);
  at = f.now;
  expect((await pass()).target).toBe(1);
  f.advance(2 * minute);
  at = f.now;
  expect(await pass()).toMatchObject({ outcome: "submitted", target: 0 });
  expect(f.operations().map(({ target }) => target)).toEqual(['{"runners":0}']);
});

test("a schedule close during a queue read prevents a late start", async () => {
  const schedule = {
    timeZone: "UTC",
    weekdays: [1],
    startMinute: 360,
    endMinute: 601,
    openingTarget: 1,
  };
  const f = await fixture(queuePolicy, { schedule });
  f.advance(59_000);
  f.deps.buildkite.getQueueDemand = async () => {
    f.advance(2_000);
    return { at: f.now, jobs: 1 };
  };
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 0,
    demand: { reason: "closed" },
  });
  expect(f.operations()).toEqual([]);
});

test("partial Queue retirement tracks one continuously idle registration beside a long job", async () => {
  const f = await fixture(queuePolicy);
  f.deps.trimIdleRunners = true;
  const busy = f.addRunner();
  const idle = f.addRunner();
  f.status.set(busy.agentId, { busy: "job", paused: false });
  f.deps.buildkite.getQueueDemand = async () => ({ at: f.now, jobs: 1 });
  const pass = async () => (await runPass(f.deps))[0]!;
  expect((await pass()).target).toBe(2);
  f.advance(minute);
  f.status.set(idle.agentId, { busy: null, paused: true });
  expect((await pass()).target).toBe(2);
  f.status.delete(idle.agentId);
  f.advance(minute);
  expect((await pass()).target).toBe(2);
  f.advance(2 * minute - 1);
  expect((await pass()).target).toBe(2);
  expect(f.operations()).toEqual([]);
  f.advance(1);
  expect(await pass()).toMatchObject({ target: 1, outcome: "submitted" });
  expect(JSON.parse(f.operations()[0]!.target).spare).toMatchObject(idle);
  f.observe
    .query("UPDATE runners SET state = 'draining' WHERE runner_id = ?")
    .run(idle.runnerId);
  f.status.set(idle.agentId, { busy: null, paused: true });
  f.advance(minute);
  expect(await pass()).toMatchObject({
    target: 1,
    outcome: "operation-active",
  });
  f.deps.buildkite.getQueueDemand = async () => ({ at: f.now, jobs: 2 });
  expect(await pass()).toMatchObject({ target: 2, outcome: "superseded" });
});

test("a new job with the same finish time resets spare evidence and explicit targets win", async () => {
  const f = await fixture(queuePolicy);
  f.deps.trimIdleRunners = true;
  const busy = f.addRunner();
  const idle = f.addRunner(f.now - minute);
  f.status.set(busy.agentId, { busy: "long", paused: false });
  f.deps.buildkite.getQueueDemand = async () => ({ at: f.now, jobs: 1 });
  const pass = async () => (await runPass(f.deps))[0]!;
  await pass();
  f.advance(minute);
  f.status.set(idle.agentId, { busy: "new", paused: false });
  await pass();
  f.status.delete(idle.agentId);
  f.advance(minute);
  expect((await pass()).target).toBe(2);
  f.advance(minute);
  expect((await pass()).target).toBe(2);
  f.observe.run("UPDATE pools SET override_kind = 'open', override_count = 2");
  f.advance(minute);
  expect(await pass()).toMatchObject({
    target: 2,
    demand: { reason: "manual" },
  });
  expect(f.operations()).toEqual([]);
});

test("a missing finish starts a fresh interval and a future finish cannot prove idle time", async () => {
  const f = await fixture(queuePolicy);
  f.deps.trimIdleRunners = true;
  const busy = f.addRunner();
  f.addRunner(f.now - minute);
  f.status.set(busy.agentId, { busy: "long", paused: false });
  f.deps.buildkite.getQueueDemand = async () => ({ at: f.now, jobs: 1 });
  const pass = async () => (await runPass(f.deps))[0]!;
  await pass();
  f.advance(2 * minute);
  f.registrations[1]!.lastJobFinishedAt = new Date(
    f.now + minute,
  ).toISOString();
  expect((await pass()).target).toBe(2);
  f.registrations[1]!.lastJobFinishedAt = null;
  f.advance(minute);
  expect((await pass()).target).toBe(2);
  f.advance(2 * minute);
  expect(await pass()).toMatchObject({ outcome: "submitted", target: 1 });
  expect(JSON.parse(f.operations()[0]!.target).spare.finished).toBeNull();
});

test("queue idle reclamation anchors queueIdleSince to latestFinish only when latestFinish > previous.observedAt", async () => {
  const f = await fixture(queuePolicy);
  f.addRunner();
  let jobs = 1;
  f.deps.buildkite.getQueueDemand = async () => ({ at: f.now, jobs });
  const pass = async () => (await runPass(f.deps))[0]!;

  // Pass 1 at t=0: queue has 1 job, runner observed idle -> previous.observedAt = t0.
  const t0 = f.now;
  expect((await pass()).target).toBe(1);

  // Job completes at t0 + 10s, pass 2 runs at t0 + 60s with queue empty.
  const finishedAt = t0 + 10_000;
  f.registrations[0]!.lastJobFinishedAt = new Date(finishedAt).toISOString();
  jobs = 0;
  f.advance(minute);
  expect((await pass()).target).toBe(1);
  const readIdleSince = () =>
    (
      JSON.parse(
        (
          f.observe
            .query(
              "SELECT snapshot_json AS json FROM pool_activity WHERE pool_id = 'pool-a'",
            )
            .get() as { json: string }
        ).json,
      ) as { queueIdleSince?: number }
    ).queueIdleSince;
  expect(readIdleSince()).toBe(finishedAt);

  // poolIdleMinutes is 2 -> reclaims at finishedAt + 2m (50s earlier than t0 + 1m + 2m).
  f.advance(minute + 10_000);
  expect(await pass()).toMatchObject({ outcome: "submitted", target: 0 });
  expect(f.operations().map(({ target }) => target)).toEqual(['{"runners":0}']);

  // An older latestFinish <= previous.observedAt must NOT backdate queueIdleSince to previous.observedAt.
  const stale = await fixture(queuePolicy);
  stale.addRunner(stale.now - 30_000);
  let staleJobs = 1;
  stale.deps.buildkite.getQueueDemand = async () => ({
    at: stale.now,
    jobs: staleJobs,
  });
  expect((await runPass(stale.deps))[0]!.target).toBe(1);
  staleJobs = 0;
  stale.advance(minute);
  const transitionNow = stale.now;
  expect((await runPass(stale.deps))[0]!.target).toBe(1);
  const staleIdleSince = (
    JSON.parse(
      (
        stale.observe
          .query(
            "SELECT snapshot_json AS json FROM pool_activity WHERE pool_id = 'pool-a'",
          )
          .get() as { json: string }
      ).json,
    ) as { queueIdleSince?: number }
  ).queueIdleSince;
  expect(staleIdleSince).toBe(transitionNow);
});

test("evaluateBudgets records usage for scopes without limits, skips repeat scans when inputs are unchanged, and invalidates on state changes", async () => {
  const f = await fixture(fixed(2));
  f.addRunner();
  seedSpend(f);

  let bucketScans = 0;
  const realRunBatch = f.store.runBatch.bind(f.store);
  f.store.runBatch = async (statements) => {
    if (statements.some(({ sql }) => sql.includes("FROM metric_buckets AS b")))
      bucketScans++;
    return realRunBatch(statements);
  };

  // Without any budget limit, first pass still records budget_state usage and evaluated_at.
  await runPass(f.deps);
  expect(bucketScans).toBe(1);
  expect(
    f.observe
      .query(
        "SELECT evaluated_at AS evaluatedAt, json_extract(usage_json, '$.spendMicrodollars') AS spend FROM budget_state WHERE scope_kind = 'fleet'",
      )
      .get(),
  ).toEqual({ evaluatedAt: f.now, spend: 1_000_000 });

  // Repeat pass without limits and with unchanged inputs hits cache and skips full-month scan.
  f.advance(minute);
  await runPass(f.deps);
  expect(bucketScans).toBe(1);

  // Configure a limit -> policy revision/version change invalidates cache and scans once.
  await budget(f, fleetScope, "block", 10_000_000);
  f.advance(minute);
  await runPass(f.deps);
  expect(bucketScans).toBe(2);

  // Next pass with unchanged watermarks/rate-cards/policy/pods -> cache hit, zero extra bucket scans.
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "operation-active",
  });
  expect(bucketScans).toBe(2);

  // Advancing rollup:five-minute watermark invalidates the cache and triggers a fresh scan.
  f.advance(minute);
  f.observe.run(
    "UPDATE metric_watermarks SET position = ? WHERE name = 'rollup:five-minute'",
    [f.now],
  );
  await runPass(f.deps);
  expect(bucketScans).toBe(3);

  // Moving a runner to deleted changes active pod/runner state and invalidates the cache.
  f.advance(minute);
  f.observe.run(
    "UPDATE runners SET state = 'deleted', deleted_at = ? WHERE runner_id = 'runner-1'",
    [f.now],
  );
  await runPass(f.deps);
  expect(bucketScans).toBe(4);

  // Shifting unmeasured runner ownership from pool-a to pool-b (same global count = 1) invalidates the cache.
  await createPool(f.store, {
    poolId: "pool-b",
    orgSlug: "org",
    clusterId: "cluster",
    queueId: "5f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b",
    queueKey: "ci-b",
    region: "DE",
    registryId: "1",
    namePattern: "b-%02d",
    encryptedAgentToken: new Uint8Array([1]),
    desiredVersion: "0.2.0",
    image: { namespace: "jatmn", name: "runner", digest },
    adminCeiling: 3,
    actorId: "1234",
    now: f.now,
    namePrefix: "b-",
    scalingJson: JSON.stringify(fixed(1)),
  });
  f.observe
    .run(`INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
    VALUES ('runner-a2', 'pool-a', 2, 'ci-2', 'app-a2', '${digest}', 'ready', 'ka2', 1),
           ('runner-b1', 'pool-b', 1, 'b-1', 'app-b1', '${digest}', 'ready', 'kb1', 1)`);
  f.observe.run(
    "INSERT INTO metric_watermarks (name, position) VALUES ('collected:app-b1', ?)",
    [f.now],
  );
  f.advance(minute);
  await runPass(f.deps);
  const scansBeforeShift = bucketScans;
  // Swap which pool holds the single unmeasured app (global count stays 1, per-pool map flips).
  f.observe.run(
    "UPDATE metric_watermarks SET name = 'collected:app-a2' WHERE name = 'collected:app-b1'",
  );
  f.advance(minute);
  await runPass(f.deps);
  expect(bucketScans).toBe(scansBeforeShift + 1);

  // Letting stored usage age past 20 minutes still blocks growth even on a cache hit.
  f.advance(25 * minute);
  f.finishAll();
  const scansBeforeStale = bucketScans;
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "steady",
    target: 1,
    budget: "budget-usage-unavailable",
  });
  expect(bucketScans).toBe(scansBeforeStale);
});

test("budgets evaluate immediately with the built-in Bunny default rate card and recompute on custom card replace/retire", async () => {
  const f = await fixture(fixed(2));
  f.addRunner();
  const start = f.now - 60 * minute;
  const perMinute1Gb = 1e9 / 60;
  f.observe
    .run(`INSERT INTO pods (pod_id, runner_id, app_id, region, first_seen_at, last_seen_at)
    VALUES ('pod-def', 'runner-1', 'app-1', 'SG', ${start}, ${f.now - minute})`);
  for (let at = start; at < f.now; at += 5 * minute) {
    for (const [metric, value] of [
      ["cpuCores", 1],
      ["ramBytes", 0],
      ["outboundBytes", perMinute1Gb],
    ] as const) {
      f.observe
        .run(`INSERT INTO metric_buckets (tier, scope_kind, scope_id, metric, bucket_start, average, peak, total,
          expected_minutes, complete_minutes, fetched_at) VALUES ('five-minute', 'pod', 'pod-def', '${metric}', ${at}, ${value}, ${value}, NULL, 5, 5, ${f.now})`);
    }
  }
  f.observe.run(
    `INSERT INTO metric_watermarks (name, position) VALUES ('rollup:five-minute', ${f.now}), ('collected:app-1', ${f.now})`,
  );
  // Zero custom rate cards: 1 core-hour ($0.02 = 20_000) + 1 GB SG egress ($0.03 = 30_000) = 50_000 microdollars.
  await budget(f, fleetScope, "warn", 100_000);
  await runPass(f.deps);
  const readSpend = () =>
    (
      f.observe
        .query(
          "SELECT json_extract(usage_json, '$.spendMicrodollars') AS spend FROM budget_state WHERE scope_kind = 'fleet'",
        )
        .get() as { spend: number }
    ).spend;
  expect(readSpend()).toBe(50_000);

  // Adding a custom card overrides budget spend immediately on the next pass (even at the same clock tick).
  await saveRateCard(f.store, {
    effectiveFrom: 0,
    cpuCoreHour: 50_000,
    ramBlockHour: 5_000,
    egressGb: 0,
    actorId: "1234",
    changedAt: f.now,
  });
  await runPass(f.deps);
  expect(readSpend()).toBe(50_000);

  // Replacing at the same timestamp with canceling field deltas (+5_000 CPU, -5_000 RAM) still invalidates the cache via rateSig.
  await saveRateCard(
    f.store,
    {
      effectiveFrom: 0,
      cpuCoreHour: 55_000,
      ramBlockHour: 0,
      egressGb: 0,
      actorId: "1234",
      changedAt: f.now,
    },
    { replaceEffectiveFrom: 0 },
  );
  await runPass(f.deps);
  expect(readSpend()).toBe(55_000);

  // Retiring the custom card reverts evaluated budget spend back to built-in Bunny default (regional SG = 50_000).
  await retireRateCard(f.store, {
    effectiveFrom: 0,
    actorId: "1234",
    now: f.now,
  });
  await runPass(f.deps);
  expect(readSpend()).toBe(50_000);
});

test("control loop records pod eviction in Activity and Analytics and replaces runners near the 90% ephemeral disk cap", async () => {
  const f = await fixture(fixed(1));
  f.addRunner();
  f.deps.bunny = {
    getOverview: async () => ({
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
              name: "pod-near-cap",
              status: "Evicted",
              lastHeartbeat: null,
              cpuCores: 0.2,
              ramBytes: 256 * 2 ** 20,
              ephemeralStorageBytes: Math.round(9.5 * 2 ** 30),
              ephemeralStorageLimitBytes: 10 * 2 ** 30,
              outboundBytesPerSecond: 0,
              containers: [
                {
                  id: "c1",
                  name: "runner",
                  status: "Evicted",
                  restarts: 0,
                  exitCode: 137,
                },
              ],
            },
          ],
        },
      ],
    }),
  };

  const [result] = await runPass(f.deps);
  expect(result).toMatchObject({ poolId: "pool-a", outcome: "submitted" });

  // Submitted operation is a replace-runner with reason ephemeral-storage-high.
  const op = f.observe
    .query("SELECT kind, reason FROM operations WHERE id = ?")
    .get(result!.operationId!) as { kind: string; reason: string };
  expect(op).toEqual({
    kind: "replace-runner",
    reason: "ephemeral-storage-high",
  });

  // Distinct pod eviction is recorded in Activity and Analytics.
  const activity = await readActivity(f.store, "*", 20);
  expect(activity).toContainEqual(
    expect.objectContaining({
      kind: "control-loop",
      action: "pod-evicted",
      poolId: "pool-a",
      detail: expect.objectContaining({
        podId: "pod-near-cap",
        reason: "ephemeral-storage-evicted",
      }),
    }),
  );
  const events = await readAnalyticsEvents(
    f.store,
    { pools: "*", filters: {}, group: "fleet" },
    f.now - minute,
    f.now + minute,
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      id: "eviction:pod-near-cap",
      kind: "error",
      action: "pod-evicted",
      outcome: "ephemeral-storage-evicted",
    }),
  );
});

test("control loop replaces runners with failing extra containers, rate-limits replacement churn, detects sidecar digest drift, and logs eviction DB errors", async () => {
  const f = await fixture(fixed(1));
  const pgDigest = `sha256:${"e".repeat(64)}`;
  const oldPgDigest = `sha256:${"1".repeat(64)}`;
  f.observe.run(
    "UPDATE pools SET extra_containers_json = ? WHERE pool_id = 'pool-a'",
    [
      JSON.stringify([
        {
          name: "postgres",
          registryId: "dockerhub",
          image: {
            namespace: "library",
            name: "postgres",
            tag: "16-alpine",
            digest: pgDigest,
          },
          cpuMillis: 1_000,
          memoryMiB: 2_048,
        },
      ]),
    ],
  );
  const { runnerId } = f.addRunner();
  const logs: Array<{
    event: string;
    detail?: Record<string, string | number>;
  }> = [];
  f.deps.log = (event, detail) => {
    logs.push(detail === undefined ? { event } : { event, detail });
  };

  // 1. Failing sidecar triggers replace-runner with reason container-unhealthy.
  let pgStatus = "CrashLoopBackOff";
  let pgReady = false;
  let pgRestarts = 4;
  let deployedPgDigest = pgDigest;
  f.deps.bunny = {
    getOverview: async () => ({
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
              name: "pod-sidecar-1",
              status: "Running",
              lastHeartbeat: null,
              cpuCores: 0.2,
              ramBytes: 256 * 2 ** 20,
              ephemeralStorageBytes: 0,
              ephemeralStorageLimitBytes: 10 * 2 ** 30,
              outboundBytesPerSecond: 0,
              containers: [
                {
                  id: "c1",
                  name: "runner",
                  status: "Running",
                  ready: true,
                  restarts: 0,
                  exitCode: null,
                },
                {
                  id: "c2",
                  name: "postgres",
                  status: pgStatus,
                  ready: pgReady,
                  restarts: pgRestarts,
                  exitCode: 1,
                },
              ],
            },
          ],
        },
      ],
    }),
    getApp: async (appId) => ({
      id: appId,
      name: "pool-a-01",
      status: "Running",
      containers: [
        {
          id: "t1",
          name: "runner",
          image: "jatmn/runner:0.2.0",
          imageDigest: digest,
        },
        {
          id: "t2",
          name: "postgres",
          image: "library/postgres:16-alpine",
          imageDigest: deployedPgDigest,
        },
      ],
    }),
  };

  const [first] = await runPass(f.deps);
  expect(first).toMatchObject({ poolId: "pool-a", outcome: "submitted" });
  const firstOp = f.observe
    .query("SELECT kind, reason FROM operations WHERE id = ?")
    .get(first!.operationId!) as { kind: string; reason: string };
  expect(firstOp).toEqual({
    kind: "replace-runner",
    reason: "container-unhealthy",
  });

  // 2. After 3 container-unhealthy replacements in 30 minutes, rate-limit kicks in: no 4th replace-runner; pauses agent instead.
  f.observe.run(
    "UPDATE operations SET phase = 'done', finished_at = ? WHERE id = ?",
    [f.now - 60_000, first!.operationId!],
  );
  for (let i = 2; i <= 3; i++) {
    f.observe.run(
      `INSERT INTO operations (id, pool_id, runner_id, request_key, request_hash, expected_revision, kind,
      affects_capacity, target_json, initiator_type, initiator_id, reason, intent_id, policy_revision, phase, next_at, deadline, finished_at)
      VALUES (?, 'pool-a', ?, ?, ?, 0, 'replace-runner', 1, '{}', 'system', 'control-loop', 'container-unhealthy', ?, 1, 'done', ?, ?, ?)`,
      [
        `op-churn-${i}`,
        runnerId,
        `req-churn-${i}`,
        `req-churn-${i}`,
        `sidecar-replace:r${i}:pod`,
        f.now - 30_000,
        f.now + 60 * minute,
        f.now - 30_000,
      ],
    );
  }
  const [rateLimited] = await runPass(f.deps);
  expect(rateLimited).toMatchObject({ poolId: "pool-a", outcome: "submitted" });
  const pausedOp = f.observe
    .query("SELECT kind, reason FROM operations WHERE id = ?")
    .get(rateLimited!.operationId!) as { kind: string; reason: string };
  expect(pausedOp).toEqual({
    kind: "pause-agent",
    reason: "container-unhealthy-rate-limited",
  });
  expect(logs).toContainEqual(
    expect.objectContaining({ event: "loop-sidecar-replacement-rate-limited" }),
  );

  // 3. When sidecar is healthy but its live digest drifted from the pool pin, allContainersMatchDigests triggers an upgrade replacement.
  f.observe.run(
    "UPDATE operations SET phase = 'done', finished_at = ? WHERE id = ?",
    [f.now - 10_000, rateLimited!.operationId!],
  );
  pgStatus = "Running";
  pgReady = true;
  pgRestarts = 0;
  deployedPgDigest = oldPgDigest;
  const [drift] = await runPass(f.deps);
  expect(drift).toMatchObject({ poolId: "pool-a", outcome: "submitted" });
  const driftOp = f.observe
    .query("SELECT kind, reason FROM operations WHERE id = ?")
    .get(drift!.operationId!) as { kind: string; reason: string };
  expect(driftOp).toEqual({ kind: "replace-runner", reason: "upgrade" });

  // 4. Eviction DB write errors are logged rather than silently swallowed.
  f.observe.run(
    "UPDATE operations SET phase = 'done', finished_at = ? WHERE id = ?",
    [f.now - 5_000, drift!.operationId!],
  );
  deployedPgDigest = pgDigest;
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
            name: "pod-evict-err",
            status: "Evicted",
            lastHeartbeat: null,
            cpuCores: 0.1,
            ramBytes: 128 * 2 ** 20,
            ephemeralStorageBytes: 1024,
            ephemeralStorageLimitBytes: 10 * 2 ** 30,
            outboundBytesPerSecond: 0,
            containers: [
              {
                id: "c1",
                name: "runner",
                status: "Evicted",
                restarts: 0,
                exitCode: 137,
              },
            ],
          },
        ],
      },
    ],
  });
  const origRunBatch = f.deps.store.runBatch.bind(f.deps.store);
  f.deps.store = Object.assign(Object.create(f.deps.store), {
    runBatch: async (statements: Parameters<typeof origRunBatch>[0]) => {
      if (statements.some((stmt) => stmt.sql.includes("pod_evictions"))) {
        throw new Error("disk-io-error");
      }
      return origRunBatch(statements);
    },
    submitOperation: f.deps.store.submitOperation.bind(f.deps.store),
  });
  await runPass(f.deps);
  expect(logs).toContainEqual(
    expect.objectContaining({
      event: "loop-pod-eviction-record-error",
      detail: expect.objectContaining({
        error: "disk-io-error",
        pod: "pod-evict-err",
      }),
    }),
  );
});

test("pod-level scaling never removes a pod with a busy sibling and scales remainder first-up / last-down through scale-to-zero", async () => {
  // Pool ceiling = 10 Standard runners (2 cores / 8 GB) on 8 cores / 32 GB (3/pod primary × 3 + 1/pod remainder × 1).
  const f = await fixture(
    {
      mode: "queue",
      busyTarget: 10,
      poolIdleMinutes: 2,
      shutdownQuietMinutes: 0,
      runnerRefreshMinutes: null,
    },
    { ceiling: 10 },
  );
  f.observe.run(
    "UPDATE pools SET runner_resources_json = ? WHERE pool_id = 'pool-a'",
    [
      JSON.stringify({
        limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        overrides: [],
      }),
    ],
  );
  f.deps.podPackingLimits = podPackingLimitsFromCeiling(
    defaultPodResourceCeiling,
    10,
  );
  f.deps.trimIdleRunners = true;

  let queuedJobs = 1;
  f.deps.buildkite.getQueueDemand = async () => ({
    jobs: queuedJobs,
    at: f.now,
  });

  // 1. Scale up from 0 with 1 queued job -> picks remainder pod FIRST (target = 1, not 3!).
  const [upOne] = await runPass(f.deps);
  expect(upOne).toMatchObject({
    poolId: "pool-a",
    outcome: "submitted",
    target: 1,
    podScaling: {
      direction: "up",
      targetRunners: 1,
      scaleUp: [
        { appIndex: 2, role: "remainder", addReplicas: 1, runnersAdded: 1 },
      ],
    },
  });
  f.finishAll();

  // Helper to attach multi-container runners sharing a Bunny pod ID.
  let slotSeq = 0;
  function addPod(
    appPrefix: string,
    podId: string,
    count: number,
    lastFinishedAt: number | null,
  ) {
    const created: Array<{ runnerId: string; agentId: string }> = [];
    for (let i = 0; i < count; i++) {
      const slot = ++slotSeq;
      const runnerId = `pod-runner-${slot}`;
      const name = `ci-${String(slot).padStart(2, "0")}`;
      const appId = `${appPrefix}-${slot}`;
      f.observe
        .query(
          `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state,
        create_request_key, created_at) VALUES (?, 'pool-a', ?, ?, ?, ?, 'ready', ?, 1)`,
        )
        .run(runnerId, slot, name, appId, digest, `pk-${slot}`);
      const agentId = crypto.randomUUID();
      f.registrations.push({
        id: agentId,
        graphqlId: "QWdlbnQ=",
        name,
        queue: "ci-linux",
        connectionState: "connected",
        bunnyAppId: appId,
        bunnyPodId: podId,
        bunnyRegion: "DE",
        runnerRelease: "0.2.0",
        jobId: null,
        lastJobFinishedAt:
          lastFinishedAt === null
            ? null
            : new Date(lastFinishedAt).toISOString(),
      });
      created.push({ runnerId, agentId });
    }
    return created;
  }

  // 2. Remainder pod (1 runner) is running and busy; queue spikes to 4 -> adds 1 primary pod (+3 -> target 4).
  const remPod = addPod("app-rem", "pod-rem-1", 1, f.now - 5 * minute);
  f.status.set(remPod[0]!.agentId, { busy: "job-1", paused: false });
  queuedJobs = 4;
  const [upFour] = await runPass(f.deps);
  expect(upFour).toMatchObject({
    poolId: "pool-a",
    outcome: "submitted",
    target: 4,
    podScaling: {
      direction: "up",
      targetRunners: 4,
      scaleUp: [
        { appIndex: 1, role: "primary", addReplicas: 1, runnersAdded: 3 },
      ],
    },
  });
  f.finishAll();

  // 3. Spin-down safety: primary pod (3 runners) has 1 busy sibling + 2 idle siblings; remainder pod is idle.
  // Queue drops to 1 (the single running job in primary pod). Idle siblings in the busy primary pod must NEVER be trimmed!
  const priPod = addPod("app-pri", "pod-pri-1", 3, f.now - 10 * minute);
  f.status.set(remPod[0]!.agentId, { busy: null, paused: false });
  f.status.set(priPod[0]!.agentId, { busy: "job-long", paused: false });
  f.status.set(priPod[1]!.agentId, { busy: null, paused: false });
  f.status.set(priPod[2]!.agentId, { busy: null, paused: false });
  queuedJobs = 1;
  // Pass 1 records spare baseline; advance past poolIdleMinutes (2m).
  await runPass(f.deps);
  f.advance(2 * minute + 1_000);
  // Only the idle remainder pod can be trimmed, leaving the 3-runner busy pod intact (target = 3, NOT 2 or 1!).
  const [busySiblingProtected] = await runPass(f.deps);
  expect(busySiblingProtected).toMatchObject({
    poolId: "pool-a",
    outcome: "submitted",
    target: 3,
    podScaling: {
      direction: "down",
      targetRunners: 3,
      scaleDown: [
        {
          podId: "pod-rem-1",
          appIndex: 2,
          role: "remainder",
          runnersRemoved: 1,
        },
      ],
    },
  });
  f.finishAll();

  // 4. With ONLY the busy 3-runner pod left (1 busy + 2 idle), even after idle timeout with 1 job,
  // trimIdleRunners skips the idle siblings because their pod has a busy sibling (stays steady at 3).
  f.observe.run("DELETE FROM runners WHERE runner_id = ?", [
    remPod[0]!.runnerId,
  ]);
  f.registrations.splice(
    f.registrations.findIndex((r) => r.id === remPod[0]!.agentId),
    1,
  );
  f.advance(3 * minute);
  const [stillProtected] = await runPass(f.deps);
  expect(stillProtected).toMatchObject({
    poolId: "pool-a",
    outcome: "steady",
    target: 3,
    podScaling: {
      direction: "steady",
      targetRunners: 3,
      scaleDown: [],
    },
  });

  // 4b. Even when a manual stop override asks for 0 runners, the busy sibling blocks spinning down the 3-runner pod!
  f.observe.run(
    "UPDATE pools SET override_kind = 'stop' WHERE pool_id = 'pool-a'",
  );
  const [stopBlockedByBusy] = await runPass(f.deps);
  expect(stopBlockedByBusy).toMatchObject({
    poolId: "pool-a",
    outcome: "steady",
    target: 3,
    podScaling: {
      direction: "steady",
      desiredRunners: 0,
      targetRunners: 3,
      scaleDown: [],
      blockedByBusySibling: 1,
    },
  });
  f.observe.run(
    "UPDATE pools SET override_kind = NULL WHERE pool_id = 'pool-a'",
  );

  // 5. Remainder-last-down & scale-to-zero: both primary pod (3, all idle) and remainder pod (1, all idle) are idle.
  // Queue drops to 0 and idle timeout elapses -> primary pod removed BEFORE remainder pod to reach 0!
  const remPod2 = addPod("app-rem", "pod-rem-2", 1, f.now - 5 * minute);
  f.status.set(priPod[0]!.agentId, { busy: null, paused: false });
  f.status.set(remPod2[0]!.agentId, { busy: null, paused: false });
  queuedJobs = 0;
  await runPass(f.deps);
  f.advance(2 * minute + 1_000);
  const [scaleToZero] = await runPass(f.deps);
  expect(scaleToZero).toMatchObject({
    poolId: "pool-a",
    outcome: "submitted",
    target: 0,
    podScaling: {
      direction: "down",
      targetRunners: 0,
      scaleDown: [
        { podId: "pod-pri-1", appIndex: 1, role: "primary", runnersRemoved: 3 },
        {
          podId: "pod-rem-2",
          appIndex: 2,
          role: "remainder",
          runnersRemoved: 1,
        },
      ],
      blockedByBusySibling: 0,
    },
  });
});

test("control loop reads live readPodPackingLimits, groups packed apps accurately without skewing replica counts, and dispatches packing actions", async () => {
  const f = await fixture(
    {
      mode: "queue",
      busyTarget: 10,
      poolIdleMinutes: 2,
      shutdownQuietMinutes: 0,
      runnerRefreshMinutes: null,
    },
    { ceiling: 10 },
  );
  f.observe.run(
    "UPDATE pools SET runner_resources_json = ? WHERE pool_id = 'pool-a'",
    [
      JSON.stringify({
        limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        overrides: [],
      }),
    ],
  );
  // Production wiring: async readPodPackingLimits (not static podPackingLimits).
  f.deps.readPodPackingLimits = async () =>
    podPackingLimitsFromCeiling(defaultPodResourceCeiling, 10);

  // Add a legacy/mismatched 2-container pod (does NOT match planned 3/pod primary or 1/pod remainder)
  // to verify Non-blocking #2: it must NOT steal App 1 or App 2 replica slots in selectPodsToScaleUp!
  f.observe
    .query(
      `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state,
    create_request_key, created_at, resource_limits_json) VALUES ('legacy-packed', 'pool-a', 1, 'ci-01', 'app-legacy', ?, 'ready', 'k-leg', 1, ?)`,
    )
    .run(
      digest,
      JSON.stringify({
        cpuMillis: 2_000,
        memoryMiB: 8_192,
        containersPerPod: 2,
        replicas: 1,
      }),
    );
  for (let i = 1; i <= 2; i++) {
    const id = crypto.randomUUID();
    f.registrations.push({
      id,
      graphqlId: "QWdlbnQ=",
      name: `ci-01-c${i}`,
      queue: "ci-linux",
      connectionState: "connected",
      bunnyAppId: "app-legacy",
      bunnyPodId: "pod-legacy-1",
      bunnyRegion: "DE",
      runnerRelease: "0.2.0",
      jobId: null,
      lastJobFinishedAt: new Date(f.now - 5 * minute).toISOString(),
    });
    f.status.set(id, { busy: `job-leg-${i}`, paused: false });
  }

  // Queue wants 3 runners (deficit = 1 over the 2 running legacy runners) -> picks remainder App 2 (1/pod) because legacy pod did NOT consume App 2's slot!
  f.deps.buildkite.getQueueDemand = async () => ({ jobs: 3, at: f.now });
  const [res] = await runPass(f.deps);
  expect(res).toMatchObject({
    poolId: "pool-a",
    outcome: "submitted",
    target: 3,
    podScaling: {
      direction: "up",
      targetRunners: 3,
      scaleUp: [
        { appIndex: 2, role: "remainder", addReplicas: 1, runnersAdded: 1 },
      ],
    },
  });
  const op = f.operations().at(-1)!;
  expect(JSON.parse(op.target)).toMatchObject({
    runners: 3,
    packing: [
      { appIndex: 2, role: "remainder", containersPerPod: 1, replicas: 1 },
    ],
  });
  f.finishAll();

  // Also test scale-down dispatch includes ordered retireRunnerIds (primary packed app first, remainder last).
  f.observe.run("DELETE FROM runners WHERE runner_id = 'legacy-packed'");
  f.registrations.length = 0;
  f.observe
    .query(
      `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state,
    create_request_key, created_at, resource_limits_json) VALUES ('packed-pri', 'pool-a', 2, 'ci-02', 'app-pri', ?, 'ready', 'k-pri', 1, ?)`,
    )
    .run(
      digest,
      JSON.stringify({
        cpuMillis: 2_000,
        memoryMiB: 8_192,
        containersPerPod: 3,
        replicas: 1,
        packingAppIndex: 1,
        packingRole: "primary",
      }),
    );
  f.observe
    .query(
      `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state,
    create_request_key, created_at, resource_limits_json) VALUES ('packed-rem', 'pool-a', 3, 'ci-03', 'app-rem', ?, 'ready', 'k-rem', 1, ?)`,
    )
    .run(
      digest,
      JSON.stringify({
        cpuMillis: 2_000,
        memoryMiB: 8_192,
        containersPerPod: 1,
        replicas: 1,
        packingAppIndex: 2,
        packingRole: "remainder",
      }),
    );
  for (let i = 1; i <= 3; i++) {
    const id = crypto.randomUUID();
    f.registrations.push({
      id,
      graphqlId: "QWdlbnQ=",
      name: `ci-02-c${i}`,
      queue: "ci-linux",
      connectionState: "connected",
      bunnyAppId: "app-pri",
      bunnyPodId: "pod-pri-1",
      bunnyRegion: "DE",
      runnerRelease: "0.2.0",
      jobId: null,
      lastJobFinishedAt: new Date(f.now - 5 * minute).toISOString(),
    });
    f.status.set(id, { busy: null, paused: false });
  }
  const remAgentId = crypto.randomUUID();
  f.registrations.push({
    id: remAgentId,
    graphqlId: "QWdlbnQ=",
    name: "ci-03",
    queue: "ci-linux",
    connectionState: "connected",
    bunnyAppId: "app-rem",
    bunnyPodId: "pod-rem-1",
    bunnyRegion: "DE",
    runnerRelease: "0.2.0",
    jobId: null,
    lastJobFinishedAt: new Date(f.now - 5 * minute).toISOString(),
  });
  f.status.set(remAgentId, { busy: null, paused: false });

  f.deps.buildkite.getQueueDemand = async () => ({ jobs: 0, at: f.now });
  await runPass(f.deps);
  f.advance(2 * minute + 1_000);
  const [downRes] = await runPass(f.deps);
  expect(downRes).toMatchObject({
    poolId: "pool-a",
    outcome: "submitted",
    target: 0,
  });
  const downOp = f.operations().at(-1)!;
  expect(JSON.parse(downOp.target)).toMatchObject({
    runners: 0,
    retireRunnerIds: ["packed-pri", "packed-rem"],
  });
});

test("multi-replica scale-down never deletes a 3x3 packed app for a partial replica reduction, and retires it only when all 3 replicas are selected", async () => {
  const f = await fixture(fixed(7), { ceiling: 10 });
  f.observe.run(
    "UPDATE pools SET runner_resources_json = ? WHERE pool_id = 'pool-a'",
    [
      JSON.stringify({
        limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        overrides: [],
      }),
    ],
  );
  f.deps.readPodPackingLimits = async () =>
    podPackingLimitsFromCeiling(defaultPodResourceCeiling, 10);

  // Seed a 10-runner pool packed as 3x3 primary (1 app, 3 replicas x 3 containers = 9) + 1x1 remainder (1 app, 1 runner).
  f.observe
    .query(
      `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state,
    create_request_key, created_at, resource_limits_json) VALUES ('packed-pri', 'pool-a', 1, 'ci-01', 'app-pri', ?, 'ready', 'k-pri', 1, ?)`,
    )
    .run(
      digest,
      JSON.stringify({
        cpuMillis: 2_000,
        memoryMiB: 8_192,
        containersPerPod: 3,
        replicas: 3,
        packingAppIndex: 1,
        packingRole: "primary",
      }),
    );
  f.observe
    .query(
      `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state,
    create_request_key, created_at, resource_limits_json) VALUES ('packed-rem', 'pool-a', 2, 'ci-02', 'app-rem', ?, 'ready', 'k-rem', 1, ?)`,
    )
    .run(
      digest,
      JSON.stringify({
        cpuMillis: 2_000,
        memoryMiB: 8_192,
        containersPerPod: 1,
        replicas: 1,
        packingAppIndex: 2,
        packingRole: "remainder",
      }),
    );

  for (let rep = 1; rep <= 3; rep++) {
    for (let c = 1; c <= 3; c++) {
      const id = `pri-r${rep}-c${c}`;
      f.registrations.push({
        id,
        graphqlId: "QWdlbnQ=",
        name: `ci-01-r${rep}-c${c}`,
        queue: "ci-linux",
        connectionState: "connected",
        bunnyAppId: "app-pri",
        bunnyPodId: `pod-pri-${rep}`,
        bunnyRegion: "DE",
        runnerRelease: "0.2.0",
        jobId: null,
        lastJobFinishedAt: new Date(f.now - 5 * minute).toISOString(),
      });
      f.status.set(id, { busy: null, paused: false });
    }
  }
  f.registrations.push({
    id: "rem-1",
    graphqlId: "QWdlbnQ=",
    name: "ci-02",
    queue: "ci-linux",
    connectionState: "connected",
    bunnyAppId: "app-rem",
    bunnyPodId: "pod-rem-1",
    bunnyRegion: "DE",
    runnerRelease: "0.2.0",
    jobId: null,
    lastJobFinishedAt: new Date(f.now - 5 * minute).toISOString(),
  });
  f.status.set("rem-1", { busy: null, paused: false });

  // 1. Target 7 (only 1 of 3 primary replicas selected in planPodScaling): must NOT delete the 3x3 app (would drop 10 -> 1 and rebuild!).
  const [partial] = await runPass(f.deps);
  expect(partial).toMatchObject({
    poolId: "pool-a",
    outcome: "steady",
    target: 10,
    podScaling: {
      direction: "steady",
      targetRunners: 10,
      scaleDown: [],
    },
  });
  expect(f.operations()).toHaveLength(0);

  // 2. Target 1 (all 3 replicas of 3x3 primary selected, remainder stays): retires packed-pri cleanly while keeping packed-rem!
  f.observe
    .query(
      "UPDATE capacity_policy SET scaling_json = ? WHERE scope_id = 'pool-a'",
    )
    .run(JSON.stringify(fixed(1)));
  const [dropPrimary] = await runPass(f.deps);
  expect(dropPrimary).toMatchObject({
    poolId: "pool-a",
    outcome: "submitted",
    target: 1,
  });
  expect(JSON.parse(f.operations().at(-1)!.target)).toMatchObject({
    runners: 1,
    retireRunnerIds: ["packed-pri"],
  });
  f.finishAll();

  // 3. Target 0 (manual stop override; all 3 primary replicas + 1x1 remainder all idle & selected): retires primary first, remainder last -> 0!
  f.observe.run(
    "UPDATE pools SET override_kind = 'stop' WHERE pool_id = 'pool-a'",
  );
  const [toZero] = await runPass(f.deps);
  expect(toZero).toMatchObject({
    poolId: "pool-a",
    outcome: "submitted",
    target: 0,
  });
  expect(JSON.parse(f.operations().at(-1)!.target)).toMatchObject({
    runners: 0,
    retireRunnerIds: ["packed-pri", "packed-rem"],
  });

  // A new cap during a queue move cannot retire a fraction of the source app.
  f.finishAll();
  f.observe.run("UPDATE pools SET override_kind=NULL");
  f.observe.run(
    "UPDATE capacity_policy SET admin_ceiling=19, operating_maximum=19 WHERE scope_kind='pool'; UPDATE capacity_policy SET admin_ceiling=19 WHERE scope_kind='fleet'",
  );
  await saveSetup(f, {
    queue: {
      clusterId: "cluster",
      queueId: crypto.randomUUID(),
      queueKey: "next",
    },
    token: new Uint8Array([2]),
    rollQueue: true,
  });
  f.observe.run(
    "UPDATE capacity_policy SET operating_maximum=7 WHERE scope_kind='pool'",
  );
  const list = f.deps.buildkite.listAgents;
  f.deps.buildkite.listAgents = async (id) => (id === queueId ? list(id) : []);
  f.advance(minute);
  const count = f.operations().length;
  expect((await runPass(f.deps))[0]).toMatchObject({
    target: 10,
    outcome: "upgrade-waiting-for-room",
  });
  expect(f.operations()).toHaveLength(count);
});

test("a runner left on a removed toolchain variant tag is outdated and upgrades to the pool's shared image", async () => {
  const f = await fixture({
    mode: "fixed",
    fixedCount: 1,
    shutdownQuietMinutes: 10,
    runnerRefreshMinutes: null,
  });
  f.addRunner();
  f.observe.run(
    "UPDATE runners SET release_digest = 'tag:0.2.0-rust' WHERE pool_id = 'pool-a'",
  );
  const [pool] = await readPoolReleases(f.store, ["pool-a"]);
  expect(pool).toMatchObject({ runners: 1, outdated: 1 });
  const sharedDigest = pool?.digest ?? "";
  expect(sharedDigest).toMatch(/^sha256:/);

  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 1,
  });
  expect(f.operations()).toEqual([
    expect.objectContaining({
      kind: "replace-runner",
      runner: "runner-1",
      intent: `upgrade:runner-1:${sharedDigest}`,
      target: JSON.stringify({
        runnerId: "runner-1",
        steady: 1,
        upgrade: true,
        digest: sharedDigest,
      }),
    }),
  ]);
});

test("a shared pool scales by supervisor instead of rounding one queued job to a packed pod", async () => {
  const f = await fixture(
    {
      mode: "queue",
      busyTarget: 3,
      poolIdleMinutes: 2,
      shutdownQuietMinutes: 0,
      runnerRefreshMinutes: null,
    },
    { ceiling: 3 },
  );
  f.observe.run(
    "UPDATE pools SET routing_backend = 'shared', runner_resources_json = ? WHERE pool_id = 'pool-a'",
    [
      JSON.stringify({
        limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        overrides: [],
      }),
    ],
  );
  f.deps.podPackingLimits = podPackingLimitsFromCeiling(
    defaultPodResourceCeiling,
    10,
  );
  f.deps.refreshSharedJobs = async () => {
    f.observe
      .run(`INSERT INTO queue_receipts(buildkite_id, queue_key, pool_id, state)
      VALUES ('bk-job','ci-linux','pool-a','waiting')`);
  };
  const [up] = await runPass(f.deps);
  expect(up).toMatchObject({
    poolId: "pool-a",
    outcome: "submitted",
    target: 1,
  });
  expect(up?.podScaling).toBeUndefined();
});

test.each(["shared", "github"])(
  "%s ledger wakes from zero and waits for both queue and supervisor idle",
  async (backend) => {
    const f = await fixture(queuePolicy, { ceiling: 2 });
    const shared = backend === "shared";
    f.observe.run(
      shared
        ? "UPDATE pools SET routing_backend = 'shared'"
        : `UPDATE pools SET routing_backend = 'github', org_slug = NULL, cluster_id = NULL, queue_id = NULL,
      queue_key = NULL, encrypted_agent_token = NULL`,
    );
    f.observe.run(
      "INSERT INTO github_installations(installation_id, account_login, account_type) VALUES (1, 'team', 'Organization')",
    );
    f.observe.run(
      "INSERT INTO github_repositories(repository_id, installation_id, full_name, private, enabled) VALUES (1, 1, 'team/repo', 1, 1)",
    );
    const job = (id: number, event: string) =>
      f.observe.run(
        `INSERT INTO github_jobs
    (job_id, repository_id, installation_id, run_id, event, labels, created_at, status, received_at,
      evidence_event, trigger_actor, trigger_association, is_fork)
    VALUES (?, 1, 1, ?, ?, '["self-hosted","linux","x64","magickites"]', 1, 'queued', 2, ?, 'dev', ?, ?)`,
        [
          id,
          id,
          event,
          event,
          event === "pull_request" ? "NONE" : "MEMBER",
          Number(event === "pull_request"),
        ],
      );
    let providerReads = 0;
    f.deps.buildkite.listAgents = f.deps.buildkite.getQueueDemand =
      async () => {
        providerReads++;
        throw new Error("unexpected provider read");
      };
    let refreshes = 0;
    f.deps.refreshSharedJobs = async () => {
      refreshes++;
    };
    const pass = async () => (await runPass(f.deps))[0]!;
    job(1, "pull_request");
    expect(
      f.observe.query("SELECT policy_result FROM github_policy").get(),
    ).toEqual({ policy_result: "blocked-actor" });
    expect((await pass()).target).toBe(0);
    f.observe.run(
      "UPDATE github_jobs SET status = 'completed', conclusion = 'cancelled'",
    );
    job(2, "push");
    expect(await pass()).toMatchObject({ outcome: "submitted", target: 1 });
    f.finishAll();
    const { runnerId } = f.addRunner();
    f.observe.run(
      "UPDATE runners SET supervised = 1, release_version = '0.2.0'",
    );
    await f.store.runBatch([
      issueRunnerCredential(runnerId, mintRunnerToken().hash),
    ]);
    f.observe.run("UPDATE runner_credentials SET token_hash = randomblob(32)");
    if (shared) {
      f.observe
        .run(`INSERT INTO queue_receipts(buildkite_id, queue_key, pool_id, state)
      VALUES ('bk-job', 'ci-linux', 'pool-a', 'running')`);
      job(3, "schedule");
      expect(await pass()).toMatchObject({
        outcome: "submitted",
        target: 2,
        demand: { count: 3 },
      });
      f.finishAll();
      f.observe.run(
        "UPDATE queue_receipts SET state = 'completed' WHERE buildkite_id IS NOT NULL",
      );
    }
    f.observe.run(
      "UPDATE github_jobs SET status = 'completed', conclusion = 'cancelled' WHERE status = 'queued'",
    );
    expect((await pass()).target).toBe(1);
    f.advance(minute);
    job(4, "push");
    expect((await pass()).target).toBe(1);
    f.observe.run(
      `INSERT INTO runner_claims (claim_id, runner_id, pool_id, job_id, claimed_at, expires_at, dispatched_at,
    actual_github_id) SELECT 'live', 'runner-1', 'pool-a', id, 1, ?, 2, 4 FROM queue_receipts WHERE github_id = 4`,
      [f.now + 2 * minute],
    );
    f.observe.run(
      "UPDATE github_jobs SET status = 'in_progress' WHERE job_id = 4",
    );
    f.advance(minute);
    expect((await pass()).demand?.reason).toBe("busy");
    f.observe.run(
      "UPDATE github_jobs SET status = 'completed', conclusion = 'cancelled' WHERE job_id = 4",
    );
    expect((await pass()).target).toBe(1);
    f.advance(minute);
    expect((await pass()).target).toBe(1);
    expect(f.observe.query("SELECT released FROM runner_claims").get()).toEqual(
      { released: 1 },
    );
    f.advance(minute);
    expect((await pass()).target).toBe(1);
    f.advance(minute);
    expect(await pass()).toMatchObject({ target: 0, outcome: "submitted" });
    expect(providerReads).toBe(0);
    expect(refreshes > 0).toBe(shared);
  },
);

test("a live queue move holds capacity through incomplete reads, busy work and a full pool", async () => {
  const f = await fixture(fixed(1), { ceiling: 3 });
  const busy = f.addRunner();
  f.addRunner();
  const next = {
    clusterId: "cluster",
    queueId: crypto.randomUUID(),
    queueKey: "next",
  };
  await saveSetup(f, {
    queue: next,
    token: new Uint8Array([2]),
    rollQueue: true,
  });
  f.observe.run(
    "UPDATE capacity_policy SET operating_maximum=2 WHERE scope_kind='pool'",
  );
  f.status.set(busy.agentId, { busy: job(1), paused: false });
  const list = f.deps.buildkite.listAgents;
  let missing = true;
  f.deps.buildkite.listAgents = async (id) => {
    if (id === queueId) return list(id);
    expect(id).toBe(next.queueId);
    if (missing) throw new Error("unavailable");
    return [];
  };
  expect((await runPass(f.deps))[0]).toMatchObject({ target: 2 });
  expect(rollouts(f)).toHaveLength(0);
  missing = false;
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "upgrade-waiting-for-room",
  });
  expect(rollouts(f)).toHaveLength(0);
  f.observe.run(
    "UPDATE capacity_policy SET admin_ceiling=3, operating_maximum=3 WHERE scope_kind='pool'",
  );
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
  expect(rollouts(f)).toHaveLength(1);
  expect(rollouts(f)[0]).toMatchObject({
    runner: "runner-2",
    kind: "replace-runner",
    target: JSON.stringify({
      runnerId: "runner-2",
      steady: 2,
      configRevision: 1,
    }),
  });
  f.finishAll();
  // The busy source still exists, but operators can add destination capacity.
  f.observe.run("UPDATE pools SET override_kind='open', override_count=4");
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    demand: { reason: "manual", count: 4 },
    outcome: "submitted",
    target: 3,
  });
  f.finishAll();
  f.observe.run("UPDATE pools SET override_kind='stop', override_count=NULL");
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "submitted",
    target: 0,
  });
});

test("a recovered queue successor uses the occupied spare slot to finish its own rollout", async () => {
  const f = await fixture(fixed(2), { ceiling: 4 });
  const original = f.addRunner();
  const second = f.addRunner();
  const queue = {
    clusterId: "cluster",
    queueId: crypto.randomUUID(),
    queueKey: "next",
  };
  await saveSetup(f, { queue, token: new Uint8Array([2]), rollQueue: true });
  f.deps.buildkite.listAgents = async (id) =>
    f.registrations.filter(
      (r) => r.queue === (id === queueId ? "ci-linux" : "next"),
    );
  const interrupted = async () => {
    const [pass] = await runPass(f.deps);
    if (!pass?.operationId) throw new Error("No queue replacement");
    expect(pass.outcome).toBe("submitted");
    f.finishAll();
    return pass.operationId;
  };
  const first = await interrupted();
  f.status.set(original.agentId, { busy: job(1), paused: false });
  f.advance(minute);
  const other = await interrupted();
  for (const id of [first, other]) {
    const next = f.addRunner();
    const dest = f.registrations.at(-1);
    if (!dest) throw new Error("Missing successor");
    dest.queue = "next";
    f.observe.run(
      "UPDATE runners SET config_revision=1,create_request_key=? || ':' || slot WHERE runner_id=?",
      [id, next.runnerId],
    );
  }
  // A target that includes both spares would supersede a drain on the next pass.
  f.status.set(original.agentId, { busy: null, paused: false });
  f.observe.run("UPDATE pools SET override_kind='open', override_count=4");
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "upgrade-waiting-for-room",
    target: 4,
  });
  expect(rollouts(f)).toHaveLength(2);
  // Even with a counted target, keep the verified replacements while both sources are busy.
  f.status.set(original.agentId, { busy: job(1), paused: false });
  f.observe.run("UPDATE pools SET override_count=3");
  f.status.set(second.agentId, { busy: job(2), paused: false });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "upgrade-waiting-for-idle",
    target: 3,
  });
  f.status.set(second.agentId, { busy: null, paused: false });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({ outcome: "submitted" });
  expect(rollouts(f).at(-1)).toMatchObject({
    kind: "replace-runner",
    runner: second.runnerId,
    target: expect.stringContaining('"queueSuccessor":"runner-4"'),
  });
  f.advance(minute);
  expect((await runPass(f.deps))[0]).toMatchObject({
    outcome: "operation-active",
  });
});

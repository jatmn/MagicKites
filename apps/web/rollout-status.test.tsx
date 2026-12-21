import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { queries, resetQueries } from "./queries.ts";
import {
  rolloutStatus,
  type ReleasesView,
  type RolloutView,
} from "./releases-model.ts";
import {
  forceConfirmation,
  forceTarget,
  PoolRolloutAlert,
  PoolRolloutNotice,
  retryConfirmation,
  retryUnavailable,
  smokeRetryTarget,
  submitRolloutRetry,
  submitSmokeRetry,
} from "./rollout-status.tsx";
import { resetActionNotifications } from "./settings.ts";
import { clearToasts } from "./ui/toast.tsx";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  resetQueries();
  resetActionNotifications();
  clearToasts();
});

const since = Date.UTC(2027, 0, 10, 12, 0);
const rollout = (values: Partial<RolloutView>): RolloutView => ({
  state: "waiting",
  reason: null,
  since,
  runners: 2,
  remaining: 1,
  runnerIds: [],
  candidates: [],
  ...values,
});
const session = (capabilities: string[]) => ({
  csrfToken: "synthetic-csrf",
  capabilities: { pool: capabilities, installation: [] },
});

type RolloutCase = [Partial<RolloutView>, string, RegExp];
const waiting = (reason: string, detail: RegExp): RolloutCase => [
  { state: "waiting", reason },
  "Waiting to replace runners",
  detail,
];

test("each rollout state names what it waits for and when it last changed", () => {
  const cases: RolloutCase[] = [
    [
      { state: "replacing", runnerIds: ["runner-01"] },
      "Replacing runners",
      /Replacing runner-01\./,
    ],
    [
      { state: "waiting-for-busy", runnerIds: ["runner-01"] },
      "Waiting for a busy runner",
      /runner-01 is running a job\. Each runner is replaced once its job finishes\./,
    ],
    [
      { state: "waiting-for-paused", runnerIds: ["runner-01", "runner-02"] },
      "Waiting for paused runners",
      /runner-01, runner-02 are paused\. Resume them/,
    ],
    [
      { state: "waiting-for-paused", reason: "pool-off" },
      "Waiting for the pool to run",
      /off or scaled to zero/,
    ],
    [
      { state: "smoke-failed", reason: "upgrade-smoke-cluster-mismatch" },
      "Smoke check can’t run",
      /different Buildkite cluster/,
    ],
    [
      { state: "smoke-failed", reason: "upgrade-smoke-failed" },
      "Smoke check failed",
      /test job on the new runner version failed/,
    ],
    [
      { state: "needs-attention", reason: "replacement-preflight-unknown" },
      "Update needs attention",
      /The last replacement stopped/,
    ],
    [
      { state: "needs-attention", reason: "upgrade-smoke-unconfirmed" },
      "Smoke check unconfirmed",
      /The last replacement stopped/,
    ],
    [
      { state: "needs-attention", reason: "upgrade-smoke-read-unavailable" },
      "Smoke check unconfirmed",
      /The last replacement stopped/,
    ],
    [
      { state: "needs-attention", reason: "upgrade-smoke-trigger-deadline" },
      "Smoke check didn’t start",
      /timed out starting the version test job/,
    ],
    [
      { state: "registry-error", reason: "registry-unavailable" },
      "Registry error",
      /Couldn’t reach the image registry/,
    ],
    waiting("replacement-headroom", /not enough room/),
    waiting("budget-hold", /budget/),
    waiting("application-quota", /Bunny app limit/),
  ];
  for (const [values, label, detail] of cases) {
    const status = rolloutStatus(rollout(values));
    expect(status.label).toBe(label);
    expect(status.detail).toMatch(detail);
    expect(status.detail).toMatch(/Since .*2027/);
  }
  expect(rolloutStatus(rollout({ state: "smoke-failed" })).tone).toBe(
    "attention",
  );
  expect(rolloutStatus(rollout({ state: "waiting-for-busy" })).tone).toBe(
    "active",
  );
});

test("the pool notice shows progress, the blocker in a tip and a retry only for runner managers", () => {
  const busy = rollout({
    state: "waiting-for-busy",
    runnerIds: ["runner-01"],
  });
  const html = renderToStaticMarkup(
    <PoolRolloutAlert
      poolId="linux"
      revision={4}
      rollout={busy}
      session={session(["view-policy", "replace-runner"])}
    />,
  );
  expect(html).toContain('data-slot="alert"');
  expect(html).toContain("Updating · 1 of 2 runners");
  expect(html).toContain("Waiting for a busy runner");
  expect(html).toContain("runner-01 is running a job.");
  // No idle outdated runner: the retry stays visible but disabled with its reason as a tip.
  expect(html).toMatch(
    /data-hint="No outdated runner is idle\. The update continues when one is\."[\s\S]*<button[^>]*aria-label="Retry update for pool linux"[^>]*disabled=""/,
  );
  const readOnly = renderToStaticMarkup(
    <PoolRolloutAlert
      poolId="linux"
      revision={4}
      rollout={busy}
      session={session(["view-policy"])}
    />,
  );
  expect(readOnly).not.toContain("Retry update");
});

test("a retry is offered for an idle outdated runner and confirms that it may remove the runner first", () => {
  const idle = rollout({ candidates: ["runner-02"] });
  expect(retryUnavailable(idle)).toBeUndefined();
  expect(retryUnavailable(rollout({ state: "replacing" }))).toMatch(
    /already being replaced/,
  );
  const html = renderToStaticMarkup(
    <PoolRolloutAlert
      poolId="linux"
      revision={4}
      rollout={idle}
      session={session(["replace-runner"])}
    />,
  );
  expect(html).toMatch(
    /<button[^>]*aria-label="Retry update for pool linux"(?![^>]*disabled)[^>]*>/,
  );
  const confirm = retryConfirmation("linux", "runner-02");
  expect(confirm.title).toBe("Retry the update for pool linux?");
  expect(confirm.description).toContain("Replaces idle runner runner-02 now");
  expect(confirm.description).toContain(
    "runner-02 is removed before its replacement starts",
  );
});

test("a confirmed retry sends one authorized replace-runner operation for the idle runner", async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), init: init ?? {} });
      return Response.json({ operationId: "op-1" }, { status: 202 });
    },
    originalFetch,
  );
  const message = await submitRolloutRetry(
    "linux",
    4,
    "runner-02",
    session(["replace-runner"]),
  );
  expect(message).toBe("Replacing runner-02.");
  expect(sent).toHaveLength(1);
  const [{ url, init }] = sent as [(typeof sent)[number]];
  expect(url).toBe("/v1/pools/linux/operations");
  expect(init.method).toBe("POST");
  const headers = init.headers as Record<string, string>;
  expect(headers["X-CSRF-Token"]).toBe("synthetic-csrf");
  expect(headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
  expect(JSON.parse(String(init.body))).toEqual({
    action: "replace-runner",
    runnerId: "runner-02",
    revision: 4,
  });

  const refusals = {
    "runner-a": [403, "writes-disabled", /Changes to Bunny are turned off/],
    "runner-b": [
      409,
      "conflict-revision",
      /pool changed or another action is running/,
    ],
    "runner-c": [409, "retirement-not-verified", /safety checks/],
  } as const;
  globalThis.fetch = Object.assign(
    async (_url: string | URL | Request, request?: RequestInit) => {
      const { runnerId } = JSON.parse(String(request?.body)) as {
        runnerId: keyof typeof refusals;
      };
      const [status, error] = refusals[runnerId];
      return Response.json({ error }, { status });
    },
    originalFetch,
  );
  const messages = await Promise.all(
    Object.keys(refusals).map((runnerId) =>
      submitRolloutRetry("linux", 4, runnerId, session([])),
    ),
  );
  expect(messages).toHaveLength(3);
  Object.values(refusals).forEach(([, , text], index) =>
    expect(messages[index]).toMatch(text),
  );
});

const renderAlert = (value: RolloutView, capabilities = ["replace-runner"]) =>
  renderToStaticMarkup(
    <PoolRolloutAlert
      poolId="linux"
      revision={4}
      rollout={value}
      session={session(capabilities)}
    />,
  );

test("Force update shows only where a busy or paused runner holds the rollout up, for runner managers", () => {
  const busy = rollout({
    state: "waiting-for-busy",
    runnerIds: ["runner-01"],
    jobs: [{ runnerId: "runner-01", jobId: "job-0001" }],
  });
  const paused = rollout({
    state: "waiting-for-paused",
    runnerIds: ["runner-02"],
  });
  const forceButton = /<button[^>]*aria-label="Force update for pool linux"/;
  expect(renderAlert(busy)).toMatch(forceButton);
  expect(renderAlert(paused)).toMatch(forceButton);
  for (const value of [
    rollout({ state: "waiting-for-paused", reason: "pool-off" }),
    rollout({ state: "replacing", runnerIds: ["runner-01"] }),
    rollout({ state: "waiting", candidates: ["runner-03"] }),
    rollout({ state: "smoke-failed", reason: "upgrade-smoke-failed" }),
    rollout({ state: "registry-error", reason: "registry-unavailable" }),
  ])
    expect(renderAlert(value)).not.toContain("Force update");
  expect(renderAlert(busy, ["view-policy"])).not.toContain("Force update");
  expect(forceTarget(busy)).toBe("runner-01");
  expect(forceTarget(paused)).toBe("runner-02");
});

test("Force update confirmation names the runner and the job it ends", () => {
  const busy = (canceled: boolean) =>
    rollout({
      state: "waiting-for-busy",
      runnerIds: ["runner-01"],
      jobs: [{ runnerId: "runner-01", jobId: "job-0001", canceled }],
    });
  const confirm = forceConfirmation("linux", busy(true), "runner-01");
  expect(confirm.title).toBe("Force the update for pool linux?");
  expect(confirm.description).toContain("busy runner runner-01");
  // Only a job the engine cancels through Buildkite is called canceled.
  expect(confirm.description).toContain("Its running job job-0001 is canceled");
  const interrupted = forceConfirmation("linux", busy(false), "runner-01");
  expect(interrupted.description).toContain(
    "Its running job job-0001 is interrupted",
  );
  expect(interrupted.description).not.toContain("canceled");
  expect(
    forceConfirmation(
      "linux",
      rollout({ state: "waiting-for-busy", runnerIds: ["runner-01"] }),
      "runner-01",
    ).description,
  ).toContain("The job it runs is interrupted");
  expect(
    forceConfirmation(
      "linux",
      rollout({ state: "waiting-for-paused", runnerIds: ["runner-02"] }),
      "runner-02",
    ).description,
  ).toContain("paused runner runner-02 now, ignoring its pause");
});

test("a confirmed Force update sends the same replace-runner operation with force set", async () => {
  const sent: RequestInit[] = [];
  globalThis.fetch = Object.assign(
    async (_url: string | URL | Request, request?: RequestInit) => {
      sent.push(request ?? {});
      return Response.json({ operationId: "op-2" }, { status: 202 });
    },
    originalFetch,
  );
  expect(
    await submitRolloutRetry(
      "linux",
      4,
      "runner-01",
      session(["replace-runner"]),
      true,
    ),
  ).toBe("Replacing runner-01.");
  const [request] = sent;
  expect(JSON.parse(String(request?.body))).toEqual({
    action: "replace-runner",
    runnerId: "runner-01",
    revision: 4,
    force: true,
  });
  const headers = (request?.headers ?? {}) as Record<string, string>;
  expect(headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
});

test("only a failed smoke check offers Retry smoke check, which posts to its operation", async () => {
  const failed = rollout({
    state: "smoke-failed",
    reason: "upgrade-smoke-failed",
    smokeRetry: { operationId: "op-smoke", queued: false },
  });
  const button = /<button[^>]*aria-label="Retry smoke check for pool linux"/;
  expect(renderAlert(failed)).toMatch(
    /<button[^>]*aria-label="Retry smoke check for pool linux"(?![^>]*disabled)[^>]*>/,
  );
  expect(renderAlert(failed, ["view-policy"])).not.toMatch(button);
  // A retry already asked for stays visible but disabled until the engine starts it.
  expect(
    renderAlert({
      ...failed,
      smokeRetry: { operationId: "op-smoke", queued: true },
    }),
  ).toMatch(
    /data-hint="A new smoke check is starting\."[\s\S]*<button[^>]*aria-label="Retry smoke check for pool linux"[^>]*disabled=""/,
  );
  const cantRun = { ...failed, reason: "upgrade-smoke-cluster-mismatch" };
  expect(smokeRetryTarget(cantRun)).toBeUndefined();
  expect(renderAlert(cantRun)).not.toMatch(button);

  const sent: { url: string; init: RequestInit }[] = [];
  let status = 202;
  let error = "smoke-retry-unavailable";
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), init: init ?? {} });
      return status === 202
        ? Response.json({ operationId: "op-smoke" }, { status })
        : Response.json({ error }, { status });
    },
    originalFetch,
  );
  const editor = session(["replace-runner"]);
  expect(await submitSmokeRetry("op-smoke", editor)).toBe(
    "Running the smoke check again.",
  );
  const [{ url, init }] = sent as [(typeof sent)[number]];
  expect(url).toBe("/v1/operations/op-smoke/retry-smoke");
  expect(init.method).toBe("POST");
  expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe(
    "synthetic-csrf",
  );
  status = 409;
  expect(await submitSmokeRetry("op-smoke", editor)).toMatch(
    /no longer waiting for a retry/,
  );
  error = "smoke-retry-initiator-unauthorized";
  expect(await submitSmokeRetry("op-smoke", editor)).toMatch(
    /started this update no longer has access/,
  );
});

test("the pool's runner pages read the rollout from the shared releases query", () => {
  const view: ReleasesView = {
    latest: null,
    checkedAt: null,
    error: null,
    registryConfigured: true,
    manager: { version: "dev", updateAvailable: false },
    pools: [
      {
        poolId: "linux",
        revision: 4,
        version: "1.2.0",
        digest: `sha256:${"a".repeat(64)}`,
        previous: null,
        reducedCapacity: false,
        changedAt: since,
        changedBy: null,
        runners: 2,
        outdated: 1,
        upgradeAvailable: false,
        rollout: rollout({
          state: "waiting-for-paused",
          runnerIds: ["runner-01"],
        }),
      },
    ],
  };
  queries.setQueryData(["manager-releases", "pools"], view);
  const shown = renderToStaticMarkup(
    <PoolRolloutNotice poolId="linux" session={session(["view-policy"])} />,
  );
  expect(shown).toContain("Waiting for paused runners");
  expect(shown).toContain("Updating · 1 of 2 runners");
  expect(
    renderToStaticMarkup(
      <PoolRolloutNotice poolId="linux" session={session(["view-status"])} />,
    ),
  ).toBe("");
  expect(
    renderToStaticMarkup(
      <PoolRolloutNotice poolId="gpu" session={session(["view-policy"])} />,
    ),
  ).toBe("");
});

import { settingsPages } from "./dashboard-navigation.ts";
import {
  expectSettingsTemplate,
  renderLoadedSettings,
} from "./tests/settings-template.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";
import type { AlertsPayload } from "./activity-model.ts";
import { describeFleetLoadError, type FleetResponse } from "./fleet-model.ts";
import { CapacityLimits } from "./limits.tsx";
import {
  SettingsContent,
  SettingsTrailingContent,
} from "./installation-settings.tsx";
import { DashboardPageSlots } from "./dashboard-pages.tsx";
import { startDashboard } from "./main.tsx";
import { queries, resetQueries } from "./queries.ts";
import { findReactElement } from "./tests/find-react-element.ts";

interface FakeElement {
  id: string;
  hidden: boolean;
  disabled: boolean;
  textContent: string;
  dataset: Record<string, string>;
  attributes: Map<string, string>;
  open: boolean;
  ownerDocument: unknown;
  focusCalls: number;
  showModalCalls: number;
  closeCalls: number;
  listeners: Map<string, Set<EventListener>>;
  replaceChildren(...nodes: unknown[]): void;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
  querySelector(selector: string): unknown;
  querySelectorAll(selector: string): unknown[];
  contains(node: unknown): boolean;
  focus(): void;
  showModal(): void;
  close(): void;
  cloneNode(deep?: boolean): FakeElement;
  replaceWith(next: FakeElement): void;
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

async function waitFor(
  condition: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline)
      throw new Error("Timed out waiting for dashboard condition");
    await Bun.sleep(5);
  }
}

function createDashboardHarness(initialHash = "") {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const originalEventSource = globalThis.EventSource;

  const elements = new Map<string, FakeElement>();
  const rendered = new Map<string, ReactNode>();
  const openDialogs = new Set<FakeElement>();
  const sectionSlots: FakeElement[] = [];
  const docListeners = new Map<string, Set<EventListener>>();
  const winListeners = new Map<string, Set<EventListener>>();
  const sessionStorageMap = new Map<string, string>();
  const liveDialogsById = new Map<string, FakeElement>();

  const fakeDocument = {
    hidden: false,
    title: "Fleet · MagicKites",
    body: { tagName: "BODY" },
    documentElement: { tagName: "HTML", style: {} },
    activeElement: null as unknown,
    getElementById(id: string) {
      return elements.get(id) ?? null;
    },
    querySelectorAll(selector: string) {
      if (selector === "[data-dashboard-section]") return sectionSlots;
      return [];
    },
    querySelector(selector: string) {
      if (selector === "dialog[open]") {
        for (const dialog of openDialogs) return dialog;
        return null;
      }
      return null;
    },
    addEventListener(type: string, listener: EventListener) {
      const set = docListeners.get(type) ?? new Set<EventListener>();
      set.add(listener);
      docListeners.set(type, set);
    },
    removeEventListener(type: string, listener: EventListener) {
      docListeners.get(type)?.delete(listener);
    },
  };

  function makeElement(
    id: string,
    opts: { hidden?: boolean; section?: string } = {},
  ): FakeElement {
    const el: FakeElement = {
      id,
      hidden: opts.hidden ?? false,
      disabled: false,
      textContent: "",
      dataset: opts.section ? { dashboardSection: opts.section } : {},
      attributes: new Map(),
      open: false,
      ownerDocument: fakeDocument,
      focusCalls: 0,
      showModalCalls: 0,
      closeCalls: 0,
      listeners: new Map(),
      replaceChildren(...nodes: unknown[]) {
        el.textContent = nodes.map(String).join("");
      },
      setAttribute(name: string, value: string) {
        el.attributes.set(name, value);
      },
      getAttribute(name: string) {
        return el.attributes.get(name) ?? null;
      },
      removeAttribute(name: string) {
        el.attributes.delete(name);
      },
      addEventListener(type: string, listener: EventListener) {
        const set = el.listeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        el.listeners.set(type, set);
      },
      removeEventListener(type: string, listener: EventListener) {
        el.listeners.get(type)?.delete(listener);
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      contains(node: unknown) {
        return node === el;
      },
      focus() {
        el.focusCalls += 1;
      },
      showModal() {
        el.open = true;
        el.showModalCalls += 1;
        openDialogs.add(el);
      },
      close() {
        el.open = false;
        el.closeCalls += 1;
        openDialogs.delete(el);
      },
      cloneNode() {
        return makeElement(el.id, { hidden: el.hidden });
      },
      replaceWith(next: FakeElement) {
        if (el.id) liveDialogsById.set(el.id, next);
      },
    };
    return el;
  }

  for (const [id, hidden] of [
    ["identity", true],
    ["account-name", false],
    ["account-role", false],
    ["sign-out", false],
    ["fleet-update", true],
    ["notice", false],
    ["sign-in", true],
    ["fleet", true],
    ["totals", false],
    ["pools-panel", false],
    ["runner-table", false],
    ["dashboard-navigation", true],
    ["dashboard-page-intro", true],
    ["dashboard-page-heading", false],
    ["alerts", true],
    ["activity", true],
    ["refresh", true],
    ["details", false],
    ["detail-content", false],
    ["settings", false],
    ["fleet-maintenance-dialog", false],
    ["settings-heading", false],
    ["settings-menu", false],
    ["settings-content", true],
    ["fleet-capacity", true],
    ["settings-trailing", true],
    ["fleet-maintenance", true],
    ["history", true],
    ["usage", true],
    ["releases", true],
    ["runner-actions", true],
  ] as const) {
    const el = makeElement(id, { hidden });
    elements.set(id, el);
    if (id === "settings") liveDialogsById.set(id, el);
  }

  for (const section of [
    "fleet",
    "pools",
    "history",
    "usage",
    "activity",
    "releases",
    "settings",
  ]) {
    sectionSlots.push(
      makeElement(`slot-${section}`, { hidden: true, section }),
    );
  }

  const fakeWindow = {
    location: { hash: initialHash },
    history: {
      state: null,
      pushState(_state: unknown, _title: string, url?: string | URL | null) {
        if (typeof url === "string") fakeWindow.location.hash = url;
      },
      replaceState(_state: unknown, _title: string, url?: string | URL | null) {
        if (typeof url === "string") fakeWindow.location.hash = url;
      },
    },
    sessionStorage: {
      getItem: (key: string) => sessionStorageMap.get(key) ?? null,
      setItem: (key: string, value: string) => {
        sessionStorageMap.set(key, value);
      },
      removeItem: (key: string) => {
        sessionStorageMap.delete(key);
      },
    },
    addEventListener(type: string, listener: EventListener) {
      const set = winListeners.get(type) ?? new Set<EventListener>();
      set.add(listener);
      winListeners.set(type, set);
    },
    removeEventListener(type: string, listener: EventListener) {
      winListeners.get(type)?.delete(listener);
    },
  };

  globalThis.window = fakeWindow as unknown as Window & typeof globalThis;
  globalThis.document = fakeDocument as unknown as Document;
  globalThis.EventSource = undefined as unknown as typeof EventSource;

  cleanup.push(() => {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.fetch = originalFetch;
    globalThis.EventSource = originalEventSource;
    resetQueries();
  });

  const createContainerRoot = (container: HTMLElement) => {
    const key = container.id || "anonymous";
    return {
      render(node: ReactNode) {
        rendered.set(key, node);
      },
      unmount() {
        rendered.delete(key);
      },
    };
  };

  function navigate(hash: string) {
    fakeWindow.location.hash = hash;
    for (const listener of [...(winListeners.get("hashchange") ?? [])]) {
      listener(new Event("hashchange"));
    }
  }

  return {
    elements,
    rendered,
    liveDialogsById,
    sectionSlot: (name: string) =>
      sectionSlots.find((slot) => slot.dataset.dashboardSection === name)!,
    html: (id: string) => {
      const node = rendered.get(id);
      return node === null || node === undefined
        ? ""
        : renderToStaticMarkup(node);
    },
    navigate,
    createContainerRoot,
    setFetch(
      handler: (
        url: string,
        init?: RequestInit,
      ) => Promise<Response> | Response,
    ) {
      globalThis.fetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        return await handler(url, init);
      }) as unknown as typeof fetch;
    },
  };
}

const adminSession = {
  githubUserId: 1234,
  pools: "*" as const,
  login: "alice",
  role: "admin" as const,
  csrfToken: "csrf-token",
  capabilities: {
    installation: [
      "create-pool",
      "set-application-quota",
      "pause-fleet",
      "stop-fleet",
      "view-usage",
    ],
    pool: ["view-status", "view-policy", "edit-scaling-policy", "view-usage"],
  },
};

const settingsLimits = {
  maxReplicasPerAppPerRegion: 5,
  podCeiling: { cpuMillis: 4_000, memoryBytes: 16 * 2 ** 30 },
};

const healthyFleet: FleetResponse = {
  access: { githubUserId: 1234, pools: "*" },
  totals: {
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
    ramBytes: 512 * 1024 * 1024,
    ramLimitBytes: 1024 * 1024 * 1024,
    ramUtilizationRatio: 0.5,
    egressBytesPerSecond: 100,
  },
  pools: [
    {
      id: "pool-a",
      revision: 1,
      name: "Linux AMD64",
      queue: "ci-linux",
      region: "DE",
      podCeiling: { cpuMillis: 2_000, memoryBytes: 2 * 1024 ** 3 },
      desired: 2,
      inFlight: 1,
      observed: 1,
      status: "observed",
      lastObservedAt: 1_800_000_000_000,
      agentsReadable: true,
      queueAgents: [],
      runners: [
        {
          id: "runner-1",
          name: "ci-01",
          state: "ready",
          release: "0.2.0",
          digest: `sha256:${"a".repeat(64)}`,
          pods: [
            {
              id: "pod-1",
              region: "DE",
              firstSeenAt: 1_799_999_000_000,
              status: "Running",
              containers: [
                {
                  id: "c-1",
                  name: "runner",
                  ready: true,
                  restarts: 0,
                  exitCode: null,
                },
              ],
              agent: {
                id: "agent-1",
                name: "ci-01",
                connection: "connected",
                activity: "busy",
                paused: false,
                job: {
                  id: "job-1",
                  label: "Build",
                  startedAt: 1_799_999_500_000,
                  webUrl: null,
                },
              },
              cpuCores: 1,
              cpuLimitCores: 2,
              ramBytes: 512 * 1024 * 1024,
              ramLimitBytes: 1024 * 1024 * 1024,
              ephemeralBytes: null,
              ephemeralLimitBytes: null,
              egressBytesPerSecond: 100,
              reported: null,
            },
          ],
        },
      ],
    },
  ],
  runnerActions: { writesEnabled: true, missingRetirementChecks: [] },
};

test("runner links select the correct pod and container and gate logs and actions", async () => {
  const harness = createDashboardHarness("#/runners");
  const pool = healthyFleet.pools[0];
  const runner = pool?.runners?.[0];
  const pod = runner?.pods[0];
  const container = pod?.containers[0];
  if (!pool || !runner || !pod || !container)
    throw new Error("Missing runner fixture");
  const packed = {
    ...runner,
    pods: [
      pod,
      {
        ...pod,
        id: "second",
        cpuCores: 2,
        containers: [
          container,
          { ...container, id: "sidecar", name: "database" },
        ],
      },
    ],
  };
  const failed = {
    ...runner,
    id: "failed",
    state: "starting",
    failedQueueSuccessor: true,
    pods: [],
  };
  harness.setFetch((url) => {
    if (url === "/v1/session")
      return Response.json({
        ...adminSession,
        capabilities: {
          ...adminSession.capabilities,
          pool: ["view-logs", "pause-agent", "retire-runner"],
        },
      });
    if (url === "/v1/fleet")
      return Response.json({
        ...healthyFleet,
        pools: [{ ...pool, runners: [packed, failed] }],
      });
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  await waitFor(() => harness.html("runner-table").includes("database"));
  expect(harness.html("runner-table")).toContain(
    'href="#/runners/runner-1?pod=second&amp;container=database"',
  );
  const historyKey = [
    "manager-history",
    "/v1/analytics?pool=pool-a&runner=runner-1&range=1h&metrics=cpuCores%2CcpuPeak",
  ];
  queries.setQueryData(historyKey, {
    reports: { cpuCores: { current: [], previous: null, width: 60_000 } },
    events: [
      {
        id: "op:pause:1",
        at: 60_000,
        kind: "pause",
        action: "pause-agent",
        poolId: pool.id,
      },
    ],
    seriesLimited: [],
    moreEvents: false,
  });
  harness.navigate("#/runners/runner-1?pod=second&container=database");
  await waitFor(() => harness.html("detail-content").includes("2 cores"));
  const detail = harness.html("detail-content");
  expect(detail).toContain(
    'href="#/jobs/history?pool=pool-a&amp;runner=runner-1"',
  );
  expect(detail).toContain('href="#/runners/runner-1/history"');
  expect(detail).not.toContain("Runner history range");
  expect(harness.html("detail-content")).toContain(">Logs<");
  expect(harness.html("detail-content")).not.toContain("Show recent logs");
  expect(harness.html("runner-actions")).toContain(">Pause runner<");
  harness.navigate("#/runners/runner-1/history");
  const history = harness.html("detail-content");
  expect(history).toContain("Each point = 1 min");
  expect(history).toContain("Activity markers (1)");
  expect(history).toContain("Last 5 minutes");
  expect(history).not.toContain(">Logs<");
  expect(harness.html("runner-actions")).toBe("");
  harness.navigate("#/runners/runner-1?pod=gone&container=database");
  expect(harness.html("detail-content")).toContain("Runner no longer listed");
  expect(harness.html("runner-actions")).toBe("");
  harness.navigate("#/runners/failed");
  const actions = harness.html("runner-actions");
  expect(actions).toContain("Remove failed replacement");
  expect(actions).toContain("can trigger an automatic retry");
  expect(actions).not.toContain(" disabled=");
  expect(actions).not.toContain("must be connected");
});

test("Pools shows a first-load Buildkite failure once above all affected pools", async () => {
  const harness = createDashboardHarness("#/pools");
  const panel = harness.elements.get("pools-panel");
  if (!panel) throw new Error("Missing pools host");
  harness.elements.set("jobs", { ...panel, id: "jobs" });
  let readable = false;
  harness.setFetch((url) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet")
      return Response.json({
        ...healthyFleet,
        pools: [
          ...healthyFleet.pools,
          { ...healthyFleet.pools[0], id: "pool-b", name: "Linux ARM" },
        ],
      });
    if (url === "/v1/jobs" && readable)
      return Response.json({
        access: healthyFleet.access,
        pools: [
          {
            poolId: "pool-a",
            poolName: "Linux AMD64",
            queueDepth: 4,
            oldestWaitSeconds: 420,
            oldestWaitAlertThresholdSeconds: 300,
            currentJobs: [],
          },
        ],
        running: [],
        waiting: [],
        recentFailed: [],
      });
    if (url === "/v1/jobs")
      return Response.json(
        {
          error: "jobs-unavailable",
          message:
            "Couldn't read Buildkite jobs: the manager's API token doesn't have GraphQL access. Enable GraphQL API access on the token.",
        },
        { status: 503 },
      );
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    return new Response("not found", { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  const directory = () => harness.html("dashboard-page-intro");
  await waitFor(() => directory().includes("GraphQL"));
  const html = directory();
  expect(html.match(/GraphQL/g)).toHaveLength(1);
  expect(html.indexOf("GraphQL")).toBeLessThan(html.indexOf("<table"));
  expect(html).toContain("Linux ARM");
  expect(html).not.toContain("Job details unavailable");
  expect(html).not.toContain("Settings for");

  const refresh = () => {
    for (const listener of harness.elements
      .get("refresh")
      ?.listeners.get("click") ?? [])
      listener(new Event("click"));
  };
  readable = true;
  refresh();
  await waitFor(() => directory().includes("oldest 7 min"));
  expect(directory()).not.toContain("GraphQL");
  const detail = () => harness.html("pools-panel");
  harness.navigate("#/pools/pool-b/jobs");
  expect(detail()).toContain("No job data for this queue.");
  expect(detail()).not.toContain("Start runner");
  harness.navigate("#/pools/pool-a/jobs");
  await waitFor(() => detail().includes("Start runner"));
  expect(detail()).not.toContain('id="jobs-filter"');
  expect(detail()).toContain('href="#/jobs/failed?pool=pool-a"');
  expect(detail()).toContain('href="#/jobs/history?pool=pool-a"');
  readable = false;
  refresh();
  await waitFor(() => detail().includes("GraphQL"));
  expect(detail().match(/GraphQL/g)).toHaveLength(1);
  expect(detail()).not.toContain("Start runner");
  expect(detail()).toContain('href="#/jobs?pool=pool-a"');
  harness.navigate("#/pools/pool-a");
  expect(detail().match(/GraphQL/g)).toHaveLength(1);
  expect(detail()).not.toContain("Oldest 7 min");
  harness.navigate("#/pools");
  await waitFor(() => directory().includes("GraphQL"));
  expect(directory()).not.toContain("oldest 7 min");
});

test("Pools rows turn a pool off through the shared power flow only after confirmation", async () => {
  const harness = createDashboardHarness("#/pools");
  const changes: { method: string | undefined; body: string }[] = [];
  const pool = {
    ...healthyFleet.pools[0],
    power: { off: false, remaining: 0 },
  };
  harness.setFetch((url, init) => {
    if (url === "/v1/session")
      return Response.json({
        ...adminSession,
        capabilities: {
          ...adminSession.capabilities,
          pool: [...adminSession.capabilities.pool, "stop-pool", "start-pool"],
        },
      });
    if (url === "/v1/fleet")
      return Response.json({ ...healthyFleet, pools: [pool] });
    if (url === "/v1/pools/pool-a/power") {
      changes.push({ method: init?.method, body: String(init?.body) });
      return Response.json({}, { status: 202 });
    }
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  const intro = "dashboard-page-intro";
  await waitFor(() => harness.html(intro).includes('role="switch"'));
  const row = harness.html(intro);
  expect(row).toMatch(
    /<button[^>]*role="switch" aria-checked="true" data-state="on"[^>]*aria-label="Pool Linux AMD64 power"/,
  );
  expect(row).not.toContain('data-readonly="true"');
  // Each tag explains itself on hover, including the provider tag.
  expect(row).toContain(
    'data-hint="Runs Buildkite jobs from this pool&#x27;s queue."',
  );
  expect(row).toMatch(
    /data-hint="Runners are ready and waiting for jobs\."[^>]*><span[^>]*><span[^>]*><\/span>Idle<\/span>/,
  );

  // The row switch is wired to the dashboard's own power flow.
  const directory = harness.rendered.get(intro) as ReactElement<{
    power: { change: (pool: unknown, off: boolean, revision: number) => void };
  }>;
  const prompts: string[] = [];
  let accept = false;
  window.confirm = (question) => {
    prompts.push(String(question));
    return accept;
  };
  directory.props.power.change(pool, false, 1);
  await Bun.sleep(10);
  expect(prompts).toEqual([
    "Turn pool Linux AMD64 off? MagicKites will let running jobs finish, then shut down the runners.",
  ]);
  expect(changes).toEqual([]);
  accept = true;
  directory.props.power.change(pool, false, 1);
  await waitFor(() => changes.length === 1);
  expect(changes).toEqual([
    { method: "PUT", body: JSON.stringify({ off: true, revision: 1 }) },
  ]);
  await waitFor(() =>
    harness
      .html(intro)
      .includes("Pool turned off. Follow shutdown progress here."),
  );
});

test("pool pages expose only the selected content and enforce pool-specific grants on direct links", async () => {
  const harness = createDashboardHarness("#/pools/pool-a");
  const first = healthyFleet.pools[0];
  if (!first) throw new Error("Missing pool fixture");
  const second = {
    ...first,
    id: "pool-b",
    name: "Other pool",
    runners: [],
  };
  harness.setFetch((url) => {
    if (url === "/v1/session")
      return Response.json({
        ...adminSession,
        capabilities: {
          ...adminSession.capabilities,
          pool: ["view-policy", "set-runner-name-pattern"],
        },
        scopes: {
          "view-policy": ["pool-a"],
          "set-runner-name-pattern": ["pool-b"],
        },
      });
    if (url === "/v1/fleet")
      return Response.json({
        ...healthyFleet,
        pools: [...healthyFleet.pools, second],
      });
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  const html = () => harness.html("pools-panel");
  await waitFor(() => html().includes("ci-linux"));
  expect(html().match(/data-slot="stat-card"/g)).toHaveLength(6);
  expect(html()).not.toContain('aria-label="Pool pages"');
  const nav = harness.html("dashboard-navigation");
  expect(nav).toContain('href="#/pools/pool-a/settings/scaling"');
  expect(nav).not.toContain('href="#/pools/pool-a/runner-setup"');
  expect(harness.html("runner-table")).toBe("");
  harness.navigate("#/pools/pool-a/runners");
  expect(html()).not.toContain('data-slot="stat-card"');
  expect(html()).toContain('href="#/runners/runner-1"');
  harness.navigate("#/pools/pool-a/settings/scaling");
  const heading = harness.elements.get("dashboard-page-heading");
  if (!heading) throw new Error("Missing dashboard heading");
  const before = heading.focusCalls;
  harness.navigate("#/pools/pool-a/settings/schedule");
  expect(heading.focusCalls).toBe(before);
  harness.navigate("#/pools/pool-b/settings/schedule");
  expect(heading.focusCalls).toBeGreaterThan(before);
  harness.navigate("#/pools/pool-a/runner-setup");
  expect(html()).toContain("Ask a pool administrator for access");
  harness.navigate("#/pools/pool-b/settings/scaling");
  expect(html()).toContain("Ask a pool administrator for access");
  expect(harness.html("dashboard-navigation")).toContain(
    'href="#/pools/pool-b/runner-setup"',
  );
  expect(html()).not.toContain("ci-01");
  harness.navigate("#/pools/missing/settings/scaling");
  expect(html()).toBe("");
  expect(harness.html("dashboard-page-intro")).toContain(
    "This account can’t access this pool.",
  );
  expect(harness.html("dashboard-page-intro")).toContain('href="#/pools"');
});

test("the Settings header follows pool power from on through draining to off without leaving the route", async () => {
  const route = "#/pools/pool-a/settings/capacity";
  const harness = createDashboardHarness(route);
  let power = { off: false, remaining: 0 };
  harness.setFetch((url) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet")
      return Response.json({
        ...healthyFleet,
        pools: healthyFleet.pools.map((pool) => ({ ...pool, power })),
      });
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  const html = () => harness.html("pools-panel");
  const refresh = () => {
    for (const listener of harness.elements
      .get("refresh")
      ?.listeners.get("click") ?? [])
      listener(new Event("click"));
  };
  await waitFor(() => html().includes('aria-checked="true"'));
  expect(html()).toContain("</span>Busy</span>");
  power = { off: true, remaining: 1 };
  refresh();
  await waitFor(() => html().includes("Shutting down 1 runner"));
  expect(html()).toContain("</span>Shutting down</span>");
  expect(html()).toContain('aria-checked="false"');
  power = { off: true, remaining: 0 };
  refresh();
  await waitFor(() => html().includes("</span>Off</span>"));
  expect(html()).not.toContain("Shutting down");
  expect(html().match(/role="switch"/g)).toHaveLength(1);
  expect(window.location.hash).toBe(route);
});

test("a capped pool links to its own runner limit alongside app, region and pod headroom", async () => {
  const harness = createDashboardHarness("#/pools/pool-a");
  const pool = healthyFleet.pools[0]!;
  const runner = pool.runners![0]!;
  const fleet: FleetResponse = {
    ...healthyFleet,
    totals: { ...healthyFleet.totals, observedRunners: 3 },
    limits: {
      ...settingsLimits,
      account: {
        fleetCeiling: 20,
        applicationQuota: 3,
        occupiedRunners: 16,
        pendingCreates: 1,
        inventory: { count: 2, at: 1_800_000_000_000 },
      },
    },
    pools: [
      {
        ...pool,
        occupiedRunners: 16,
        limitingPolicy: "operatingMaximum",
        capped: { requested: 18, maximum: 16 },
        resourceLimits: { cpuMillis: 1_000, memoryMiB: 4_096 },
        maxRunnersPerPod: 2,
        runners: [
          {
            ...runner,
            replicasByRegion: [
              { region: "DE", count: 4 },
              { region: "NY", count: null },
            ],
            resourceLimits: { containersPerPod: 2 },
            pods: runner.pods.flatMap((pod) => [
              {
                ...pod,
                ephemeralBytes: 9 * 2 ** 30,
                ephemeralLimitBytes: 10 * 2 ** 30,
              },
              {
                ...pod,
                id: "reported-zero",
                reported: {
                  receivedAt: 1,
                  memoryBytes: null,
                  memoryPressure: null,
                  oomKills: null,
                  throttledSeconds: null,
                  buildsBytes: null,
                  leftovers: [],
                  ephemeralUsedBytes: 0,
                  job: null,
                },
              },
            ]),
          },
          {
            ...runner,
            id: "r2",
            name: "ci-02",
            pods: [],
            replicasByRegion: [
              { region: "DE", count: 5 },
              { region: "NY", count: 1 },
            ],
          },
        ],
      },
    ],
  };
  harness.setFetch((url) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet") return Response.json(fleet);
    if (url === "/v1/policies/fleet")
      return Response.json({
        revision: 1,
        applicationQuota: 3,
        fleetCeiling: 20,
      });
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    return new Response("not found", { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  // The capped notice opens the pool's Capacity settings, where its runner limits are changed.
  await waitFor(() =>
    harness
      .html("pools-panel")
      .includes('href="#/pools/pool-a/settings/capacity"'),
  );
  expect(harness.html("pools-panel")).toMatch(
    /href="#\/pools\/pool-a\/settings\/capacity"[^>]*>Scaling requested/,
  );
  harness.navigate("#/settings/limits?pool=pool-a");
  const html = harness.html("settings-content");
  expect(html).toContain('aria-label="Limits"');
  const readings = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  expect(readings).toContain("16 of 20 4 slots remaining");
  expect(readings).toContain("3 of 3 0 slots remaining");
  expect(readings).toContain(
    "16 of 16 5 of 5 2 of 2 2 cores of 4 cores 10 GB of 16 GB 9 GB of 10 GB",
  );
  expect(readings).toContain("Replicas by app and region");
  expect(readings).toContain("Regional replica limit reached");
  expect(readings).toContain("Disk use at 90% or higher");
  expect(html).toContain('href="#/pools/pool-a/settings/capacity"');
  expect(html).not.toContain("Unavailable");
  expect(html.match(/data-slot="table-row"/g)).toHaveLength(2);
  await waitFor(() =>
    harness.html("fleet-capacity").includes("Save fleet capacity"),
  );
  expect(harness.html("fleet-capacity")).toContain(
    "1 starting or running · 3 reported by Bunny",
  );
});

test("Limits counts packed runner reservations, sidecars and planner headroom even on idle pods", () => {
  const pool = healthyFleet.pools[0]!;
  const runner = pool.runners![0]!;
  const data: FleetResponse = {
    ...healthyFleet,
    limits: settingsLimits,
  };
  const readings = (routingBackend: "buildkite" | "github") =>
    renderToStaticMarkup(
      <CapacityLimits
        data={data}
        pools={[
          {
            ...pool,
            routingBackend,
            resourceLimits: { cpuMillis: 750, memoryMiB: 2048 },
            extraContainers: [
              {
                name: "cache",
                registryId: "r",
                cpuMillis: 1000,
                memoryMiB: 2048,
                image: {
                  namespace: "example",
                  name: "cache",
                  tag: "1",
                  digest: "sha256:fixture",
                },
              },
            ],
            runners: [
              {
                ...runner,
                resourceLimits: {
                  containersPerPod: routingBackend === "github" ? 1 : 2,
                  replicas: 3,
                  cpuMillis: 1500,
                  memoryMiB: 6144,
                },
                pods: runner.pods.map((pod) => ({
                  ...pod,
                  cpuCores: 0,
                  ramBytes: 0,
                })),
              },
            ],
          },
        ]}
        editable={false}
      />,
    )
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ");
  const packed = readings("buildkite");
  expect(packed).toContain("4 cores of 4 cores");
  expect(packed).toContain("16 GB of 16 GB");
  const single = readings("github");
  expect(single).toContain("1 of 1");
  expect(single).toContain("8 GB of 16 GB");
});

test("Limits explains incomplete provider readings without treating them as zero usage", () => {
  const pool = healthyFleet.pools[0]!;
  const data: FleetResponse = {
    ...healthyFleet,
    limits: {
      maxReplicasPerAppPerRegion: 4,
      podCeiling: { memoryBytes: 8 * 2 ** 30 },
      account: {
        applicationQuota: 5,
        fleetCeiling: null,
        inventory: null,
        pendingCreates: 0,
        occupiedRunners: 1,
      },
    },
  };
  const html = renderToStaticMarkup(
    <CapacityLimits
      data={data}
      pools={[
        {
          ...pool,
          status: "unknown",
          runners: null,
          providerAuthErrors: [{ provider: "bunny", status: 403 }],
        },
      ]}
      editable={false}
    />,
  );
  expect(html.match(/Bunny denied app access/g)).toHaveLength(1);
  expect(html).toContain("Maximum 5 · usage missing");
  expect(html).not.toContain("Unavailable");
  expect(html).toContain("No current Bunny inventory");
  expect(html).toContain("Maximum not set");
  expect(html).not.toContain("0 of 5");
  expect(html).not.toContain("Room available");
});

for (const { destination, pool, scopes } of [
  {
    destination: "#/pools/pool-a/settings/scaling",
    pool: ["view-status", "view-policy", "edit-scaling-policy"],
  },
  {
    destination: "#/pools/pool-a/settings/scaling",
    pool: ["view-status", "view-policy", "edit-scaling-policy"],
    scopes: {
      "view-status": "*",
      "view-policy": "*",
      "edit-scaling-policy": ["pool-b"],
    },
  },
  { destination: "#/pools/pool-a", pool: ["view-status"] },
  {
    destination: "#/pools",
    pool: ["view-status", "view-policy", "edit-scaling-policy"],
    scopes: {
      "view-status": ["pool-b"],
      "view-policy": "*",
      "edit-scaling-policy": "*",
    },
  },
]) {
  test(`New pool opens ${destination} with ${scopes ? "scoped" : "global"} grants`, async () => {
    const harness = createDashboardHarness("#/pools/new");
    harness.setFetch((url) => {
      if (url === "/v1/session")
        return Response.json({
          ...adminSession,
          capabilities: { ...adminSession.capabilities, pool },
          scopes,
        });
      if (url === "/v1/fleet")
        return Response.json(
          destination === "#/pools"
            ? { ...healthyFleet, pools: [] }
            : healthyFleet,
        );
      if (url === "/v1/alerts") return Response.json({ alerts: [] });
      return new Response(null, { status: 404 });
    });
    const dashboard = startDashboard({
      createContainerRoot: harness.createContainerRoot,
    });
    cleanup.push(() => dashboard.stop());
    const intro = "dashboard-page-intro";
    await waitFor(() => !!harness.rendered.get(intro));
    const page = harness.rendered.get(intro);
    if (
      !isValidElement<{ children: ReactNode }>(page) ||
      !isValidElement<{
        onCreated: (id: string, warnings: { message: string }[]) => void;
      }>(page.props.children)
    )
      throw new Error("No creation page");
    const { onCreated } = page.props.children.props;
    const warnings = [{ message: "Queue dispatch is paused" }];
    onCreated("pool-a", warnings);
    expect(window.location.hash).toBe(destination);
    if (destination === "#/pools") return;
    const viewPolicy = pool.includes("view-policy");
    harness.navigate(destination);
    await waitFor(() => !!harness.rendered.get("pools-panel"));
    const line = "Runners start after you save scaling settings.";
    const canSave = !scopes && pool.includes("edit-scaling-policy");
    expect(harness.html("pools-panel").includes(line)).toBe(canSave);
    expect(harness.html(intro).includes("Queue dispatch is paused")).toBe(
      viewPolicy,
    );
    if (canSave) {
      const panel = harness.rendered.get("pools-panel");
      if (
        !isValidElement<{ children: ReactNode }>(panel) ||
        !isValidElement<{ children: ReactNode }>(panel.props.children) ||
        !isValidElement<{ page: string; onSaved: () => void }>(
          panel.props.children.props.children,
        )
      )
        throw new Error("No settings page");
      const settings = panel.props.children.props.children.props;
      expect(settings.page).toBe("scaling");
      settings.onSaved();
      expect(window.location.hash).toBe(destination);
      expect(harness.html("pools-panel")).not.toContain(line);
      expect(harness.html(intro)).not.toContain("Queue dispatch is paused");
    }
    harness.navigate("#/pools");
    onCreated("pool-a", warnings);
    expect(window.location.hash).toBe("#/pools");
    harness.navigate(destination);
    expect(harness.html("pools-panel")).not.toContain(line);
    expect(harness.html(intro)).not.toContain("Queue dispatch is paused");
  });
}

test("leaving New pool protects unsaved changes and pending requests", async () => {
  const harness = createDashboardHarness("#/pools/new");
  harness.setFetch((url) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet") return Response.json(healthyFleet);
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  const intro = "dashboard-page-intro";
  await waitFor(() => !!harness.rendered.get(intro));
  const page = harness.rendered.get(intro);
  const host = harness.elements.get(intro);
  if (!host) throw new Error("Missing creation page");
  const dataset = { dirty: "true", busy: "false" };
  host.querySelector = (selector) => (selector === "form" ? { dataset } : null);
  const prompts: string[] = [];
  let discard = false;
  window.confirm = (question) => {
    prompts.push(String(question));
    return discard;
  };
  harness.navigate("#/pools");
  expect(window.location.hash).toBe("#/pools/new");
  expect(harness.rendered.get(intro)).toBe(page);
  dataset.busy = "true";
  harness.navigate("#/fleet");
  expect(window.location.hash).toBe("#/pools/new");
  expect(harness.rendered.get(intro)).toBe(page);
  expect(prompts).toEqual([
    "Discard the unsaved pool?",
    "Creation may still finish. Leave without seeing the result?",
  ]);
  discard = true;
  harness.navigate("#/pools");
  expect(window.location.hash).toBe("#/pools");
  expect(harness.rendered.get(intro)).not.toBe(page);
  expect(prompts).toHaveLength(3);
});

test("New pool scopes pending responses and saved warnings to one sign-in, even for the same account", async () => {
  const harness = createDashboardHarness("#/pools/new");
  const intro = "dashboard-page-intro";
  let csrfToken = "first";
  let fleet: "empty" | "failed" | "ready" = "empty";
  harness.setFetch((url) => {
    if (url === "/v1/session")
      return Response.json({ ...adminSession, csrfToken });
    if (url === "/v1/fleet") {
      if (fleet === "failed") return new Response(null, { status: 503 });
      return Response.json(
        fleet === "ready" ? healthyFleet : { ...healthyFleet, pools: [] },
      );
    }
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  const idle = () =>
    !harness.elements.get("refresh")?.attributes.has("aria-busy");
  const refresh = async () => {
    for (const listener of harness.elements
      .get("refresh")
      ?.listeners.get("click") ?? [])
      listener(new Event("click"));
    await waitFor(idle);
  };
  const form = () => {
    const page = findReactElement(
      harness.rendered.get(intro),
      (el) => typeof el.props.onCreated === "function",
    );
    if (!page) throw new Error("No creation form");
    return {
      key: page.key,
      complete: page.props.onCreated as (
        id: string,
        warnings: { message: string }[],
      ) => void,
    };
  };
  const warning = "Queue dispatch is paused";
  await waitFor(() => !!harness.rendered.get(intro) && idle());
  const first = form();
  await refresh();
  expect(form().key).toBe(first.key);
  csrfToken = "second";
  await refresh();
  const second = form();
  expect(second.key).not.toBe(first.key);
  first.complete("pool-a", [{ message: warning }]);
  expect(window.location.hash).toBe("#/pools/new");
  fleet = "failed";
  second.complete("pool-a", [{ message: warning }]);
  expect(window.location.hash).toBe("#/pools/pool-a/settings/scaling");
  harness.navigate(window.location.hash);
  await waitFor(idle);
  expect(harness.html(intro)).toContain(
    "Pool created. Use Refresh to load scaling settings.",
  );
  expect(harness.html(intro)).toContain(warning);
  expect(harness.html(intro)).not.toContain("access");
  fleet = "ready";
  await refresh();
  expect(harness.html(intro)).not.toContain("Pool created.");
  expect(harness.html(intro)).toContain(warning);
  expect(harness.html("pools-panel")).toContain("Runners start after you save");
  csrfToken = "third";
  await refresh();
  expect(harness.html(intro)).not.toContain(warning);
  expect(harness.html("pools-panel")).not.toContain(
    "Runners start after you save",
  );
});

test("New pool requires installation permission even by direct link", async () => {
  const harness = createDashboardHarness("#/pools/new");
  harness.setFetch((url) => {
    if (url === "/v1/session")
      return Response.json({
        ...adminSession,
        capabilities: { installation: [], pool: ["view-policy"] },
      });
    if (url === "/v1/fleet") return Response.json(healthyFleet);
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  await waitFor(() => !!harness.rendered.get("dashboard-page-intro"));
  expect(harness.html("dashboard-page-intro")).toContain(
    "Ask an installation admin",
  );
});

test("signed-in admin keeps navigation, identity, Settings, and Setup usable while /v1/fleet returns 503 and recovers automatically", async () => {
  const harness = createDashboardHarness();
  let fleetAvailable = false;
  let fleetRequests = 0;

  harness.setFetch((url) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet") {
      fleetRequests++;
      if (!fleetAvailable)
        return Response.json({ error: "fleet-unavailable" }, { status: 503 });
      return Response.json(healthyFleet);
    }
    if (url === "/v1/policies/fleet") {
      return Response.json({
        revision: 3,
        applicationQuota: 20,
        fleetCeiling: 10,
        actorId: null,
      });
    }
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    if (url === "/v1/pools/setup") {
      return Response.json({
        clusters: [],
        registries: [],
        regions: [],
        repositories: [],
        podCeiling: { cpuMillis: 2_000, memoryBytes: 2 * 1024 ** 3 },
      });
    }
    return new Response("not found", { status: 404 });
  });

  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
    retryDelayMs: 25,
  });
  cleanup.push(() => dashboard.stop());

  // Initial /v1/fleet fails with 503: sidebar and account identity must still be visible.
  await waitFor(() =>
    harness.elements
      .get("notice")!
      .textContent.includes("Runner status is still loading. Retrying…"),
  );
  expect(harness.elements.get("dashboard-navigation")!.hidden).toBe(false);
  const navHtml = harness.html("dashboard-navigation");
  expect(navHtml).toContain('href="#/pools"');
  expect(navHtml).toContain('href="#/runners"');
  expect(navHtml).toContain('href="#/settings"');
  expect(navHtml).not.toContain('href="#/setup"');
  expect(navHtml).not.toContain('href="#/pools/new"');
  expect(harness.elements.get("identity")!.hidden).toBe(false);
  expect(harness.elements.get("account-name")!.textContent).toBe("alice");
  expect(harness.elements.get("account-role")!.textContent).toBe("Admin");
  expect(harness.elements.get("fleet-update")!.hidden).toBe(true);
  expect(harness.elements.get("fleet")!.hidden).toBe(true);
  expect(harness.html("totals")).toBe("");

  // Admin can open Settings while /v1/fleet is returning 503 and load Fleet capacity.
  harness.navigate("#/settings");
  expect(harness.elements.get("dashboard-page-heading")!.textContent).toBe(
    "Settings",
  );
  expect(harness.sectionSlot("settings").hidden).toBe(false);
  expect(harness.html("settings-heading")).toContain("General");
  expect(harness.html("settings-content")).toContain("Installation name");
  expect(harness.html("settings-content")).toContain("Manager version");
  expect(
    harness.html("settings-menu").match(/href="#\/settings/g),
  ).toHaveLength(9);
  expect(harness.html("fleet-capacity")).toBe("");
  harness.navigate("#/settings/limits");
  await waitFor(() =>
    harness.html("fleet-capacity").includes("Save fleet capacity"),
  );
  expect(harness.elements.get("fleet-capacity")!.hidden).toBe(false);
  expect(harness.html("settings-menu")).toContain("API usage");
  expect(harness.html("dashboard-page-intro")).not.toContain("Linux AMD64");
  expect(harness.elements.get("fleet-maintenance")!.hidden).toBe(true);

  // Admin can open legacy #/setup while /v1/fleet is returning 503: it redirects to #/pools/new and retries must keep the form mounted.
  harness.navigate("#/setup");
  expect(window.location.hash).toBe("#/pools/new");
  expect(harness.elements.get("dashboard-page-heading")!.textContent).toBe(
    "New pool",
  );
  expect(harness.liveDialogsById.has("pool-create")).toBe(false);
  const form = harness.rendered.get("dashboard-page-intro");
  expect(isValidElement(form)).toBe(true);
  const requestsBeforeRetry = fleetRequests;
  await waitFor(() => fleetRequests >= requestsBeforeRetry + 2);
  expect(harness.liveDialogsById.has("pool-create")).toBe(false);
  expect(harness.html("dashboard-page-intro")).toMatch(
    /Loading pool form|Name and region/,
  );
  expect(harness.elements.get("dashboard-navigation")!.hidden).toBe(false);
  expect(harness.elements.get("identity")!.hidden).toBe(false);

  // Navigate back to Fleet and allow /v1/fleet to succeed: the page recovers on its own.
  harness.navigate("#/fleet");
  fleetAvailable = true;
  await waitFor(
    () =>
      harness.elements.get("notice")!.textContent === "" &&
      harness.html("totals").includes("Active runners"),
  );
  expect(harness.elements.get("fleet-update")!.hidden).toBe(false);
  expect(harness.elements.get("fleet")!.hidden).toBe(true);
  expect(harness.html("runner-table")).toBe("");
  expect(harness.html("totals").match(/data-slot="stat-card"/g)).toHaveLength(
    4,
  );
  expect(harness.elements.get("identity")!.hidden).toBe(false);

  // Navigating to #/runners shows the runner table with the Runners heading.
  harness.navigate("#/runners");
  expect(harness.elements.get("dashboard-page-heading")?.textContent).toBe(
    "Runners",
  );
  expect(harness.elements.get("fleet")?.hidden).toBe(false);
  expect(harness.html("runner-table")).toContain("ci-01");

  expect(harness.html("runner-table")).toContain('href="#/runners/runner-1"');
  harness.navigate("#/runners/runner-1");
  await waitFor(() =>
    harness.html("detail-content").includes("Technical details"),
  );
  expect(harness.html("runner-table")).toBe("");
  expect(harness.html("detail-content")).toContain("ci-01");
  expect(harness.html("detail-content")).not.toContain("Runner ID");
  expect(harness.html("detail-content")).not.toContain(">Logs<");
  expect(harness.html("runner-actions")).toBe("");
  harness.navigate("#/runners/gone");
  expect(harness.html("detail-content")).toContain("Runner no longer listed");
  harness.navigate("#/runners");
  expect(harness.html("detail-content")).toBe("");
  expect(harness.html("runner-table")).toContain("ci-01");

  // Legacy #/history/:tab redirects to #/analytics/:tab cleanly.
  harness.navigate("#/history/jobs");
  expect(window.location.hash).toBe("#/analytics/jobs");
});

test("Settings recovers fleet-dependent panels on its own when /v1/fleet comes back, while unauthenticated or failed sessions hide nav", async () => {
  // 1. Signed-out session hides nav and identity.
  const signedOutHarness = createDashboardHarness();
  signedOutHarness.setFetch((url) => {
    if (url === "/v1/session")
      return Response.json(
        { error: "authentication-required" },
        { status: 401 },
      );
    return Response.json({ error: "authentication-required" }, { status: 401 });
  });
  const signedOutDash = startDashboard({
    createContainerRoot: signedOutHarness.createContainerRoot,
    retryDelayMs: 25,
  });
  await waitFor(() => !signedOutHarness.elements.get("sign-in")!.hidden);
  expect(signedOutHarness.elements.get("dashboard-navigation")!.hidden).toBe(
    true,
  );
  expect(signedOutHarness.elements.get("identity")!.hidden).toBe(true);
  signedOutDash.stop();
  for (const step of cleanup.splice(0).reverse()) step();

  // 2. Cold boot with /v1/session failing hides nav and identity.
  const noSessionHarness = createDashboardHarness();
  noSessionHarness.setFetch(() =>
    Response.json({ error: "session-unavailable" }, { status: 503 }),
  );
  const noSessionDash = startDashboard({
    createContainerRoot: noSessionHarness.createContainerRoot,
    retryDelayMs: 1_000,
  });
  await waitFor(() =>
    noSessionHarness.elements
      .get("notice")!
      .textContent.includes("sign-in couldn't be checked"),
  );
  expect(noSessionHarness.elements.get("dashboard-navigation")!.hidden).toBe(
    true,
  );
  expect(noSessionHarness.elements.get("identity")!.hidden).toBe(true);
  noSessionDash.stop();
  for (const step of cleanup.splice(0).reverse()) step();

  // 3. Limits keeps its editor during a fleet outage. Maintenance recovers separately.
  const settingsHarness = createDashboardHarness("#/settings/limits");
  let fleetAvailable = false;
  settingsHarness.setFetch((url) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet") {
      return fleetAvailable
        ? Response.json(healthyFleet)
        : Response.json({ error: "fleet-unavailable" }, { status: 503 });
    }
    if (url === "/v1/policies/fleet") {
      return Response.json({
        revision: 3,
        applicationQuota: 20,
        fleetCeiling: 10,
        actorId: null,
      });
    }
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    return new Response("not found", { status: 404 });
  });
  const settingsDash = startDashboard({
    createContainerRoot: settingsHarness.createContainerRoot,
    retryDelayMs: 25,
  });
  cleanup.push(() => settingsDash.stop());

  await waitFor(
    () =>
      settingsHarness.elements
        .get("notice")!
        .textContent.includes("Runner status is still loading. Retrying…") &&
      settingsHarness.html("fleet-capacity").includes("Save fleet capacity"),
  );
  expect(settingsHarness.elements.get("dashboard-navigation")!.hidden).toBe(
    false,
  );
  expect(settingsHarness.elements.get("identity")!.hidden).toBe(false);
  expect(settingsHarness.html("settings-menu")).toContain("API usage");
  expect(settingsHarness.html("dashboard-page-intro")).not.toContain(
    "Linux AMD64",
  );
  expect(settingsHarness.elements.get("fleet-maintenance")!.hidden).toBe(true);

  fleetAvailable = true;
  await waitFor(
    () =>
      settingsHarness.elements.get("notice")!.textContent === "" &&
      settingsHarness
        .html("settings-content")
        .includes("Fleet limits weren’t reported"),
  );
  expect(settingsHarness.html("fleet-maintenance")).toBe("");
  settingsHarness.navigate("#/settings/maintenance");
  await waitFor(() =>
    settingsHarness.html("fleet-maintenance").includes("Fleet maintenance"),
  );
  expect(settingsHarness.html("fleet-capacity")).toBe("");
  expect(settingsHarness.elements.get("fleet-maintenance")!.hidden).toBe(false);
});

function usageBudget(limitMicrodollars: number, poolId?: string) {
  return {
    scope: poolId ? { kind: "pool", poolId } : { kind: "fleet" },
    policy: {
      revision: 1,
      mode: poolId ? "block" : "warn",
      limitMicrodollars,
      reserveMicrodollars: 0,
      warningMicrodollars: null,
      runnerAllowanceMicrodollars: 0,
    },
    hold: null,
    effectiveAllowanceMicrodollars: 0,
    holdGeneration: 0,
    usage: null,
    usageStatus: "missing",
    warning: false,
    headroomMicrodollars: null,
    exhausted: false,
  };
}

test("cold Costs History retries a timeout and offers Retry when the network stays down", async () => {
  const harness = createDashboardHarness("#/usage/history");
  let reads = 0;
  let offline = false;
  harness.setFetch((url) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet") return Response.json(healthyFleet);
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    if (url === "/v1/usage?history=1") {
      if (++reads === 1) throw new DOMException("", "TimeoutError");
      if (offline) throw new TypeError("private network details");
      return Response.json({ months: [], series: [] });
    }
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  const page = () => harness.html("usage");
  const ready = () => page().includes("No usage recorded");
  await waitFor(ready);
  expect(reads).toBe(2);

  harness.navigate("#/costs/budgets");
  await waitFor(() => page().includes("Budgets failed to refresh."));
  expect(page()).toContain("HTTP 404");

  offline = true;
  queries.removeQueries({ queryKey: ["manager-usage", "history"] });
  harness.navigate("#/usage/history");
  await waitFor(() => page().includes("Cost history failed to refresh."));
  expect(reads).toBe(4);
  expect(page()).toContain("Network error");
  expect(page()).not.toContain("private network details");
  const retry = findReactElement(
    harness.rendered.get("usage"),
    (el) => el.props.actionLabel === "Retry",
  )?.props.onAction;
  if (typeof retry !== "function") throw new Error("Missing Retry action");
  offline = false;
  retry();
  await waitFor(() => ready() && !page().includes("failed to refresh"));
  expect(reads).toBe(5);
});

test("Usage tabs persist in the URL across reloads, share Month/Pool filters and exports, and keep focus on tab switches", async () => {
  const start = Date.UTC(2026, 11, 1);
  const end = Date.UTC(2027, 0, 1);
  const through = start + 5 * 86_400_000;
  const baseTotals = {
    coreHours: 4,
    ramBlockHours: 64,
    ramGbHours: 4,
    egressGb: 1.2,
    runnerHours: 2,
    expectedPodMinutes: 120,
    completePodMinutes: 120,
    unpricedPodMinutes: 120,
    pricedMinutes: { any: 0, cpu: 0, ram: 0, egress: 0 },
    cost: { cpu: 0, ram: 0, egress: 0, total: 0 },
  };
  const multiPoolFleet: FleetResponse = {
    ...healthyFleet,
    pools: [
      healthyFleet.pools[0]!,
      {
        ...healthyFleet.pools[0]!,
        id: "pool-b",
        name: "Linux ARM64",
        queue: "ci-arm",
        region: "SG",
      },
    ],
  };

  const usageRequests: string[] = [];
  const fetchUsage = (url: string) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet") return Response.json(multiPoolFleet);
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    if (url.startsWith("/v1/usage?")) {
      usageRequests.push(url);
      const params = new URLSearchParams(url.slice("/v1/usage?".length));
      const poolFilter = params.get("pool");
      if (params.get("history") === "1" && !params.has("month")) {
        const prior = {
          month: "2026-11",
          runnerHours: 17,
          jobMinutes: 14,
          jobs: 2,
          peak: 3,
          peakAt: start - 86_400_000,
          cost: null,
          idleCost: null,
          busyCost: null,
          partial: true,
        };
        return Response.json({
          source: "unverified",
          series: [{ at: prior.peakAt, count: prior.peak }],
          months: [{ ...prior, pools: [{ ...prior, poolId: poolFilter }] }],
        });
      }
      const pools = poolFilter
        ? [{ poolId: poolFilter, ...baseTotals }]
        : [
            { poolId: "pool-a", ...baseTotals },
            { poolId: "pool-b", ...baseTotals },
          ];
      const regions =
        poolFilter === "pool-a"
          ? [{ region: "DE", ...baseTotals }]
          : [
              { region: "DE", ...baseTotals },
              { region: "SG", ...baseTotals },
            ];
      return Response.json({
        period: { start, end, current: true },
        estimate: {
          through,
          totals: baseTotals,
          pools,
          regions,
          days: [{ dayStart: start, ...baseTotals }],
          complete: true,
          forecast: null,
          forecastUnavailable: "unpriced",
          source: "unverified",
          measured: true,
          lastCollectedAt: through,
        },
        rateCards: [],
        provider: {
          monthlyCost: null,
          apps: 0,
          observedAt: null,
          note: "Provider note",
        },
        assumptions: ["Measured from Bunny metrics."],
      });
    }
    if (url === "/v1/budgets") {
      return Response.json({
        period: { start, end },
        budgets: [
          usageBudget(100_000_000),
          usageBudget(50_000_000, "pool-a"),
          usageBudget(30_000_000, "pool-b"),
        ],
      });
    }
    return new Response("not found", { status: 404 });
  };

  // Legacy bookmarks open the standalone editor without fetching monthly costs.
  const harness = createDashboardHarness("#/usage/budgets");
  harness.setFetch(fetchUsage);
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
    retryDelayMs: 1_000,
  });
  cleanup.push(() => dashboard.stop());

  await waitFor(() => harness.html("usage").includes("Fleet (every pool)"));
  const budgetsHtml = harness.html("usage");
  expect(window.location.hash).toBe("#/costs/budgets");
  expect(budgetsHtml).toContain("Monthly budgets");
  expect(budgetsHtml).toContain("Pool pool-a");
  expect(budgetsHtml).toContain("Pool pool-b");
  expect(budgetsHtml).not.toContain("Month (UTC)");
  expect(budgetsHtml).not.toContain("Export");
  expect(budgetsHtml).not.toContain('role="tablist"');
  expect(usageRequests).toHaveLength(0);
  harness.navigate("#/usage/overview");
  await waitFor(() => harness.html("usage").includes("Projected month"));
  expect(harness.html("usage")).toContain('href="#/costs/budgets"');
  expect(harness.html("usage")).toContain("Month (UTC)");
  const headingFocusBefore = harness.elements.get(
    "dashboard-page-heading",
  )!.focusCalls;
  const fetchesBeforeTabSwitch = usageRequests.length;
  harness.navigate("#/usage/by-pool");
  expect(harness.elements.get("dashboard-page-heading")!.focusCalls).toBe(
    headingFocusBefore,
  );
  expect(usageRequests.length).toBe(fetchesBeforeTabSwitch);
  const byPoolHtml = harness.html("usage");
  expect(byPoolHtml).toContain('href="#/usage/by-pool" aria-selected="true"');
  expect(byPoolHtml).not.toContain("Monthly budgets");
  expect(byPoolHtml).toContain("pool-a");
  expect(byPoolHtml).toContain("pool-b");

  // 3. Changing the shared Pool filter on By pool applies across By region and Budgets tabs.
  const poolSelect = findReactElement(harness.rendered.get("usage"), (el) => {
    return el.props.id === "usage-pool";
  });
  expect(poolSelect).not.toBeNull();
  (
    poolSelect!.props.onChange as (event: { target: { value: string } }) => void
  )({ target: { value: "pool-a" } });

  await waitFor(
    () =>
      usageRequests.some((url) => url.includes("pool=pool-a")) &&
      harness.html("usage").includes(">pool-a</td>"),
  );
  expect(harness.html("usage")).not.toContain(">pool-b</td>");

  harness.navigate("#/usage/by-region");
  const filteredRegionsHtml = harness.html("usage");
  expect(filteredRegionsHtml).toMatch(
    /id="usage-tab-by-region" role="tab"[^>]*href="#\/usage\/by-region" aria-selected="true"/,
  );
  expect(filteredRegionsHtml).toContain(
    'id="usage-panel-by-region" aria-labelledby="usage-tab-by-region">',
  );
  expect(filteredRegionsHtml).toContain(">DE</td>");
  expect(filteredRegionsHtml).not.toContain(">SG</td>");

  harness.navigate("#/usage/budgets");
  await waitFor(() => harness.html("usage").includes("Fleet (every pool)"));
  const filteredBudgetsHtml = harness.html("usage");
  expect(filteredBudgetsHtml).toContain("Fleet (every pool)");
  expect(filteredBudgetsHtml).toContain("Pool pool-a");
  expect(filteredBudgetsHtml).not.toContain("Pool pool-b");

  // Returning from prices must not expose stale budgets or export a prior total.
  const beforePrices = usageRequests.length;
  const filteredMonth = usageRequests.at(-1);
  if (!filteredMonth) throw new Error("Expected a filtered monthly request");
  harness.navigate("#/settings/bunny");
  const pricesSaved = findReactElement(
    harness.rendered.get("settings-content"),
    (el) => el.type === SettingsContent,
  )?.props.onPricesSaved;
  if (typeof pricesSaved !== "function")
    throw new Error("Missing price completion callback");
  harness.navigate("#/usage/budgets");
  expect(harness.html("usage")).not.toContain("Fleet (every pool)");
  pricesSaved();
  await waitFor(() => harness.html("usage").includes("Fleet (every pool)"));
  expect(harness.html("usage")).not.toContain("Pool pool-b");
  expect(usageRequests.slice(beforePrices)).toEqual([]);
  harness.navigate("#/usage/overview");
  const exportButton = () =>
    findReactElement(
      harness.rendered.get("usage"),
      (el) => el.props.label === "Export costs as JSON",
    );
  expect(exportButton()?.props.disabled).toBe(true);
  expect(usageRequests.slice(beforePrices)).toEqual([filteredMonth]);
  pricesSaved();
  await waitFor(() => exportButton()?.props.disabled === false);
  expect(usageRequests.slice(beforePrices)).toEqual([
    filteredMonth,
    filteredMonth,
  ]);

  // Leaving Costs cancels the first read. On return, another consumer can
  // cancel the shared query while History still needs it.
  harness.navigate("#/usage/history");
  harness.navigate("#/fleet");
  harness.navigate("#/usage/history");
  await queries.cancelQueries({ queryKey: ["manager-usage", "history"] });
  await waitFor(() => harness.html("usage").includes("Peak 3"));
  expect(harness.html("usage")).not.toContain("failed to refresh");
  expect(usageRequests.at(-1)).toBe("/v1/usage?history=1&pool=pool-a");
  expect(harness.html("usage")).toContain("Export usage history as CSV");
  expect(harness.html("usage")).not.toContain("Month (UTC)<select");
  const historyPanel = () =>
    findReactElement(
      harness.rendered.get("usage"),
      (el) => typeof el.props.open === "function" && !!el.props.data,
    );
  const panel = historyPanel();
  expect(panel).not.toBeNull();
  (panel!.props.open as (month: string) => void)("2026-11");
  await waitFor(
    () => usageRequests.at(-1) === "/v1/usage?month=2026-11&pool=pool-a",
  );
  expect(window.location.hash).toBe("#/usage/overview");

  // Refreshing Overview must also invalidate the recent History query.
  await waitFor(() => exportButton()?.props.disabled === false);
  const beforeRefresh = usageRequests.length;
  for (const listener of harness.elements
    .get("refresh")!
    .listeners.get("click") ?? [])
    listener(new Event("click"));
  await waitFor(() => usageRequests.length > beforeRefresh);
  harness.navigate("#/usage/history");
  await waitFor(() => harness.html("usage").includes("Peak 3"));
  expect(
    usageRequests.filter((url) => url === "/v1/usage?history=1&pool=pool-a"),
  ).toHaveLength(4);
  const older = historyPanel();
  const tail = new Date(Date.now() - 400 * 86_400_000)
    .toISOString()
    .slice(0, 7);
  (older!.props.open as (month: string) => void)(tail);
  await waitFor(
    () =>
      usageRequests.at(-1) === `/v1/usage?month=${tail}&history=1&pool=pool-a`,
  );
  expect(harness.html("usage")).toContain(tail + " · History");

  // Navigating away from Usage (and between non-Usage hashes) still focuses the page heading.
  const headingFocusBeforeActivity = harness.elements.get(
    "dashboard-page-heading",
  )!.focusCalls;
  harness.navigate("#/activity");
  expect(harness.elements.get("dashboard-page-heading")!.focusCalls).toBe(
    headingFocusBeforeActivity + 1,
  );
  harness.navigate("#/activity/evt-1");
  expect(harness.elements.get("dashboard-page-heading")!.focusCalls).toBe(
    headingFocusBeforeActivity + 2,
  );

  // 4. Reloading on #/usage/by-region restores the selected tab from the URL.
  harness.navigate("#/usage/by-region");
  const persistedHash = window.location.hash;
  expect(persistedHash).toBe("#/usage/by-region");
  dashboard.stop();
  for (const step of cleanup.splice(0).reverse()) step();

  const reloaded = createDashboardHarness(persistedHash);
  reloaded.setFetch(fetchUsage);
  const reloadedDash = startDashboard({
    createContainerRoot: reloaded.createContainerRoot,
    retryDelayMs: 1_000,
  });
  cleanup.push(() => reloadedDash.stop());

  await waitFor(() =>
    reloaded
      .html("usage")
      .includes(
        'id="usage-panel-by-region" aria-labelledby="usage-tab-by-region">',
      ),
  );
  expect(reloaded.html("usage")).toMatch(
    /id="usage-tab-by-region" role="tab"[^>]*href="#\/usage\/by-region" aria-selected="true"/,
  );
  expect(reloaded.html("usage")).toContain("Export CSV");
  expect(reloaded.html("usage")).toContain("Export JSON");
});

test("Alerts stays live while Activity log alone shows events and exports", async () => {
  const harness = createDashboardHarness("#/alerts");
  let reads = 0;
  let openCount = 1;
  harness.setFetch((url) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet") return Response.json(healthyFleet);
    if (url === "/v1/alerts") return Response.json({ alerts: [], openCount });
    if (url === "/v1/activity") {
      reads++;
      return Response.json({
        activity: [
          {
            kind: "settings",
            actor: "github:123",
            action: "power-on",
            poolId: "new",
            at: 0,
          },
          {
            kind: "settings",
            actor: "github:456",
            action: "schedule",
            poolId: null,
            at: null,
          },
        ],
      });
    }
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  await waitFor(() => harness.html("alerts").includes("No open alerts"));
  expect(reads).toBe(0);
  expect(harness.html("dashboard-page-intro")).toContain(
    'href="#/activity/log"',
  );
  harness.navigate("#/activity/log");
  await waitFor(() =>
    harness.html("activity").includes("Export activity as CSV"),
  );
  const log = harness.html("activity");
  expect(harness.elements.get("alerts")?.hidden).toBe(true);
  expect(harness.html("alerts")).toBe("");
  expect(log).toContain("Export activity as JSON");
  expect(log).toContain('href="#/pools/%6Eew"');
  expect(log).toContain("View details");
  expect(log).toContain("omitted some event times");
  expect(log.match(/<time /g)).toHaveLength(1);
  for (const title of ["Time", "Event", "Pool", "Details"])
    expect(log).toContain(`>${title}</th>`);
  openCount = 2;
  for (const listener of harness.elements
    .get("refresh")
    ?.listeners.get("click") ?? [])
    listener(new Event("click"));
  await waitFor(() => harness.html("fleet-update").includes("2 open alerts"));
  expect(harness.elements.get("alerts")?.hidden).toBe(true);
  harness.navigate("#/activity");
  expect(harness.html("activity")).toBe("");
  expect(harness.elements.get("alerts")?.hidden).toBe(false);
});

test("header and nav alert badges count only open unacknowledged non-info alerts and update after acknowledge and dismiss", async () => {
  const harness = createDashboardHarness("#/activity");
  const sentMutations: Array<{
    url: string;
    method: string;
    csrf: string | null;
    body: unknown;
  }> = [];
  let alertsState: AlertsPayload & { access: FleetResponse["access"] } = {
    access: { githubUserId: 1234, pools: "*" as const },
    alerts: [
      {
        key: "pod-failing:pool-a:pod-1",
        kind: "pod-failing",
        severity: "critical" as const,
        status: "open" as const,
        message: "ci-01's pod is failed.",
        count: 2,
        firstSeenAt: 1_800_000_000_000,
        lastSeenAt: 1_800_000_060_000,
        acknowledgedBy: null,
        acknowledgedAt: null,
        resolvedAt: null,
        poolId: "pool-a",
        poolName: "Linux AMD64",
        runnerName: "ci-01",
        link: "#/pools/pool-a",
      },
      {
        key: "scaling-paused:pool-off",
        kind: "scaling-paused",
        severity: "info" as const,
        status: "open" as const,
        message:
          "Automatic scaling for Stopped Pool is paused because no scaling policy is saved.",
        count: 1,
        firstSeenAt: 1_800_000_000_000,
        lastSeenAt: 1_800_000_000_000,
        acknowledgedBy: null,
        acknowledgedAt: null,
        resolvedAt: null,
        poolId: "pool-off",
        poolName: "Stopped Pool",
        link: "#/pools/pool-off",
      },
      {
        key: "budget-warning:fleet",
        kind: "budget-warning",
        severity: "warning" as const,
        status: "acknowledged" as const,
        message: "The fleet budget has passed its warning level.",
        count: 1,
        firstSeenAt: 1_800_000_000_000,
        lastSeenAt: 1_800_000_000_000,
        acknowledgedBy: "alice",
        acknowledgedAt: 1_800_000_030_000,
        resolvedAt: null,
        link: "#/usage/budgets",
      },
    ],
    resolved: [
      {
        key: "provider-stale:pool-a",
        kind: "provider-stale",
        severity: "warning" as const,
        status: "resolved" as const,
        message: "Pool Linux AMD64's observations are out of date.",
        count: 1,
        firstSeenAt: 1_799_999_000_000,
        lastSeenAt: 1_799_999_000_000,
        acknowledgedBy: null,
        acknowledgedAt: null,
        resolvedAt: 1_799_999_600_000,
        poolId: "pool-a",
        poolName: "Linux AMD64",
        link: "#/pools/pool-a",
      },
    ],
    openCount: 1,
    criticalOpenCount: 1,
    counts: { open: 1, acknowledged: 1, resolved: 1, info: 1 },
  };

  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = init?.method ?? "GET";
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet") return Response.json(healthyFleet);
    if (url === "/v1/activity")
      return Response.json({ access: healthyFleet.access, activity: [] });
    if (url === "/v1/alerts") return Response.json(alertsState);
    if (url === "/v1/alerts/acknowledge" && method === "POST") {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as { keys: string[] };
      sentMutations.push({
        url,
        method,
        csrf: headers.get("X-CSRF-Token"),
        body,
      });
      alertsState = {
        ...alertsState,
        alerts: alertsState.alerts.map((alert) =>
          alert.key && body.keys.includes(alert.key)
            ? {
                ...alert,
                status: "acknowledged" as const,
                acknowledgedBy: "alice",
                acknowledgedAt: 1_800_000_120_000,
              }
            : alert,
        ),
        openCount: 0,
        criticalOpenCount: 0,
        counts: { open: 0, acknowledged: 2, resolved: 1, info: 1 },
      };
      return Response.json(alertsState);
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
    retryDelayMs: 1_000,
  });
  cleanup.push(() => dashboard.stop());

  // Only the 1 open critical alert counts in the nav and header (info, acknowledged, and resolved excluded).
  await waitFor(
    () =>
      harness.html("alerts").includes("ci-01&#x27;s pod is failed.") &&
      harness.html("dashboard-navigation").includes("1 open alert") &&
      harness.html("fleet-update").includes("1 open alert"),
  );
  const header = harness.html("fleet-update");
  expect(header.match(/href="#\/activity"/g)).toHaveLength(2);
  expect(header.match(/data-tone="critical"/g)).toHaveLength(2);
  expect(header).toContain("Critical");
  expect(header).toContain('aria-label="1 open alert (1 critical)"');
  expect(header).toContain(">1 open alert</span>");
  expect(header).not.toContain("Runners working");
  expect(harness.html("alerts")).toContain("Open 1 · 1 info");
  expect(harness.html("alerts")).toContain("×2");

  // Acknowledge the open alert via the panel's onUpdated callback (after sendAlertMutation) -> the count and fleet health change immediately.
  const panelEl = findReactElement(
    harness.rendered.get("alerts"),
    (el) => typeof el.props.onUpdated === "function",
  );
  expect(panelEl).not.toBeNull();
  const ackRes = await globalThis.fetch("/v1/alerts/acknowledge", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": adminSession.csrfToken,
    },
    body: JSON.stringify({ keys: ["pod-failing:pool-a:pod-1"] }),
  });
  expect(ackRes.status).toBe(200);
  (panelEl!.props.onUpdated as (next: unknown) => void)(await ackRes.json());

  await waitFor(
    () =>
      sentMutations.length === 1 &&
      harness.html("fleet-update").includes("0 open alerts") &&
      !harness
        .html("dashboard-navigation")
        .includes('data-slot="status-badge"'),
  );
  expect(harness.html("fleet-update")).toContain("Healthy");
  expect(harness.html("fleet-update")).not.toContain("1 critical");
  expect(harness.html("alerts")).toContain("Open 0 · 1 info");
  expect(harness.html("alerts")).toContain("Acknowledged 2");
  expect(sentMutations[0]).toEqual({
    url: "/v1/alerts/acknowledge",
    method: "POST",
    csrf: "csrf-token",
    body: { keys: ["pod-failing:pool-a:pod-1"] },
  });
});

test("fleet heartbeats cannot clear a failed alert stream until its snapshot returns", async () => {
  const harness = createDashboardHarness("#/fleet");
  const stream = new EventTarget();
  globalThis.EventSource = class {
    addEventListener = stream.addEventListener.bind(stream);
    close() {}
  } as unknown as typeof EventSource;
  const alerts = Promise.withResolvers<Response>();
  harness.setFetch((url) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet") return Response.json(healthyFleet);
    if (url === "/v1/alerts") return alerts.promise;
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  const header = () => harness.html("fleet-update");
  await waitFor(() => header().includes("Checking alerts"));
  expect(header()).not.toContain("Healthy");
  expect(header()).not.toContain("Attention");
  expect(header()).toContain('aria-label="Fleet health Checking');
  expect(header().match(/data-tone="inactive"/g)).toHaveLength(2);
  alerts.resolve(new Response(null, { status: 503 }));
  await waitFor(() => header().includes("Alerts failed to load"));
  expect(header()).toContain("Attention");
  const snapshot = JSON.stringify({ access: healthyFleet.access, alerts: [] });
  stream.dispatchEvent(new MessageEvent("alerts", { data: snapshot }));
  expect(header()).toContain("Healthy");
  stream.dispatchEvent(new Event("alerts-unavailable"));
  stream.dispatchEvent(new Event("heartbeat"));
  expect(header()).toContain("Attention");
  expect(header()).toContain("0 open alerts at last check");
  expect(harness.html("dashboard-page-intro")).toMatch(
    /href="#\/activity"[^>]*>Couldn’t refresh alerts\. Check Alerts\.<\/a>/,
  );
  stream.dispatchEvent(new MessageEvent("alerts", { data: snapshot }));
  expect(header()).toContain("Healthy");
  expect(header()).not.toContain("at last check");
  expect(harness.html("dashboard-page-intro")).not.toContain(
    "Couldn’t refresh alerts",
  );
});

test("a delayed alert mutation cannot overwrite counts after pool access changes", async () => {
  const harness = createDashboardHarness("#/activity");
  let access = healthyFleet.access;
  harness.setFetch((url) => {
    if (url === "/v1/session")
      return Response.json({ ...adminSession, ...access });
    if (url === "/v1/fleet") return Response.json({ ...healthyFleet, access });
    if (url === "/v1/activity") return Response.json({ access, activity: [] });
    if (url === "/v1/alerts")
      return Response.json({
        access,
        alerts: [],
        openCount: access.pools === "*" ? 2 : 0,
      });
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  await waitFor(() => harness.html("fleet-update").includes("2 open alerts"));
  const panel = findReactElement(
    harness.rendered.get("alerts"),
    (el) => typeof el.props.onUpdated === "function",
  );
  if (!panel) throw new Error("Missing alerts panel");
  access = { ...access, pools: ["pool-a"] };
  for (const listener of harness.elements
    .get("refresh")
    ?.listeners.get("click") ?? [])
    listener(new Event("click"));
  await waitFor(
    () =>
      harness.html("fleet-update").includes("0 open alerts") &&
      !harness.elements.get("refresh")?.attributes.has("aria-busy"),
  );
  (panel.props.onUpdated as (data: AlertsPayload) => void)({
    alerts: [],
    openCount: 1,
  });
  expect(harness.html("fleet-update")).toContain("0 open alerts");
});

test("the global Refresh reloads Users, Jobs history, build jobs and unrouted GitHub jobs now that they have no page refresh buttons", async () => {
  const harness = createDashboardHarness("#/users");
  const access = healthyFleet.access;
  harness.setFetch((url) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet") return Response.json(healthyFleet);
    if (url === "/v1/activity") return Response.json({ access, activity: [] });
    if (url === "/v1/alerts") return Response.json({ access, alerts: [] });
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  await waitFor(() => harness.elements.get("refresh")?.hidden === false);
  const invalidate = spyOn(queries, "invalidateQueries");
  cleanup.push(() => invalidate.mockRestore());
  const refreshed = () =>
    invalidate.mock.calls.map(([filters]) => filters?.queryKey);
  const clickRefresh = () => {
    for (const listener of harness.elements
      .get("refresh")
      ?.listeners.get("click") ?? [])
      listener(new Event("click"));
  };
  clickRefresh();
  expect(refreshed()).toContainEqual(["access"]);
  expect(refreshed()).not.toContainEqual(["job-history"]);
  expect(refreshed()).not.toContainEqual(["build-jobs"]);
  expect(refreshed()).not.toContainEqual(["github-unrouted"]);
  harness.navigate("#/jobs/history");
  clickRefresh();
  expect(refreshed()).toContainEqual(["job-history"]);
  expect(refreshed()).toContainEqual(["build-jobs"]);
  expect(refreshed()).toContainEqual(["github-unrouted"]);
  harness.navigate("#/runners/runner-1");
  clickRefresh();
  expect(refreshed()).not.toContainEqual(["manager-history"]);
  harness.navigate("#/runners/runner-1/history");
  clickRefresh();
  expect(refreshed()).toContainEqual(["manager-history"]);
});

test("Analytics tabs persist in the URL across reloads, keep focus on tab switches, collapse Filters by default, and place Job health and Custom metric inside Resources", async () => {
  const harness = createDashboardHarness("#/analytics/resources");
  const from = Date.UTC(2026, 11, 14, 0, 0);
  const to = Date.UTC(2026, 11, 15, 0, 0);
  const sampleSeries = {
    from,
    to,
    width: 300_000,
    source: "stored",
    current: [
      {
        id: "*",
        label: "Visible fleet",
        points: [
          { at: from + 300_000, to: from + 600_000, value: 1, samples: 1 },
        ],
      },
    ],
    previous: null,
    events: [],
    moreEvents: false,
    rateCardMissing: false,
  };
  const makeFetch = () => (url: string) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet") return Response.json(healthyFleet);
    if (url === "/v1/alerts")
      return Response.json({
        alerts: [
          {
            key: "queue-wait-high:pool-a",
            kind: "queue-wait-high",
            severity: "warning",
            status: "open",
            message: "Linux AMD64 has 3 waiting jobs.",
            poolId: "pool-a",
            poolName: "Linux AMD64",
          },
        ],
      });
    if (url.startsWith("/v1/analytics?")) {
      const params = new URLSearchParams(url.slice("/v1/analytics?".length));
      if (params.get("options") === "1") {
        return Response.json({
          pool: [{ id: "pool-a", label: "Linux AMD64" }],
          runner: [],
          region: [{ id: "DE", label: "DE" }],
          release: [],
        });
      }
      if (params.get("summary") === "1") {
        return Response.json({
          containers: 1,
          todayCost: 0.5,
          todayCostIncomplete: false,
          monthCost: 5.0,
          monthCostIncomplete: false,
          totalJobs: 2,
          passedJobs: 2,
          failedJobs: 0,
          timedOutJobs: 0,
          canceledJobs: 0,
          successRate: 100,
          averageJobSeconds: 30,
          durationP50Seconds: 25,
          durationP95Seconds: 35,
          queueWaitP50Seconds: 2,
          queueWaitP95Seconds: 4,
          registrationP50Seconds: 5,
          registrationP95Seconds: 8,
          idleShare: 0.2,
          oomKills: 0,
          throttledSeconds: 0,
        });
      }
      if (params.get("containers") === "1") {
        return Response.json({
          observedRunnerHours: 3,
          lifetimeCounts: [1, 0, 0, 0, 0],
          containersList: [],
          moreContainers: false,
        });
      }
      if (params.has("metric")) return Response.json(sampleSeries);
      const metrics = (params.get("metrics") ?? "").split(",").filter(Boolean);
      const reports = Object.fromEntries(metrics.map((m) => [m, sampleSeries]));
      return Response.json({
        reports,
        seriesLimited: [],
        events: [],
        moreEvents: false,
      });
    }
    return new Response("not found", { status: 404 });
  };
  harness.setFetch(makeFetch());
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
    retryDelayMs: 1_000,
  });
  cleanup.push(() => dashboard.stop());

  // 1. Direct load on #/analytics/resources activates Resources tab with Job health + Custom metric sections and collapsed Filters.
  await waitFor(() =>
    harness.html("history").includes('id="analytics-tab-resources"'),
  );
  const resourcesHtml = harness.html("history");
  expect(resourcesHtml).toContain('role="tablist"');
  expect(resourcesHtml).toMatch(
    /id="analytics-tab-resources" role="tab"[^>]*href="#\/analytics\/resources" aria-selected="true"/,
  );
  expect(resourcesHtml).toContain('id="analytics-panel-resources"');
  expect(resourcesHtml).toContain("<h3>Custom metric</h3>");
  expect(resourcesHtml).toContain('aria-expanded="false"');
  expect(resourcesHtml).not.toContain('class="analytics-filter-bar ');
  expect(resourcesHtml).toContain("Full range");
  // Chart options and exports open the shared DropdownMenu, not a raw <details> box.
  expect(resourcesHtml).toMatch(
    /<button(?=[^>]*aria-haspopup="menu")[^>]*title="Chart options and exports"/,
  );
  expect(resourcesHtml).not.toContain("<details");

  // 2. Intra-Analytics tab switching to Overview does not yank focus to #dashboard-page-heading.
  const headingFocusBefore = harness.elements.get(
    "dashboard-page-heading",
  )!.focusCalls;
  harness.navigate("#/analytics/overview");
  expect(harness.elements.get("dashboard-page-heading")!.focusCalls).toBe(
    headingFocusBefore,
  );
  const overviewHtml = harness.html("history");
  expect(overviewHtml).toMatch(
    /id="analytics-tab-overview" role="tab"[^>]*href="#\/analytics\/overview" aria-selected="true"/,
  );
  expect(overviewHtml).toContain("Fleet health");
  // Needs attention is the shared list, directly under the KPI cards and above the trends.
  const kpis = overviewHtml.indexOf('aria-label="Status overview"');
  const attention = overviewHtml.indexOf('data-slot="attention-list"');
  expect(kpis).toBeGreaterThan(-1);
  expect(attention).toBeGreaterThan(kpis);
  expect(overviewHtml.slice(kpis, attention)).not.toContain("analytics-spark");
  expect(attention).toBeLessThan(
    overviewHtml.indexOf('class="analytics-spark-tile '),
  );
  expect(overviewHtml).toContain("Linux AMD64 has 3 waiting jobs.");
  expect(overviewHtml).toContain('class="analytics-spark-tile ');
  expect(overviewHtml).toContain("Queue wait");
  expect(overviewHtml).not.toContain("Unknown");

  // 2b. Regions tab links to the regional transfer comparison in Costs.
  harness.navigate("#/analytics/regions");
  const regionsHtml = harness.html("history");
  expect(regionsHtml).toContain('id="analytics-panel-regions"');
  expect(regionsHtml).toContain(
    '<a href="#/usage/by-region">Compare regional prices in Costs →</a>',
  );

  // 3. Reloading on #/analytics/jobs restores the Jobs tab from the URL hash.
  harness.navigate("#/analytics/jobs");
  const persistedHash = window.location.hash;
  expect(persistedHash).toBe("#/analytics/jobs");
  dashboard.stop();
  for (const step of cleanup.splice(0).reverse()) step();

  const reloaded = createDashboardHarness(persistedHash);
  reloaded.setFetch(makeFetch());
  const reloadedDash = startDashboard({
    createContainerRoot: reloaded.createContainerRoot,
    retryDelayMs: 1_000,
  });
  cleanup.push(() => reloadedDash.stop());

  await waitFor(() =>
    reloaded.html("history").includes('id="analytics-panel-jobs"'),
  );
  expect(reloaded.html("history")).toMatch(
    /id="analytics-tab-jobs" role="tab"[^>]*href="#\/analytics\/jobs" aria-selected="true"/,
  );
});

test("describeFleetLoadError maps every structured 503 reason, timeout, network, and parse/render error to plain-language banners", () => {
  expect(
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "store-timeout",
      hasExistingFleet: false,
    }),
  ).toEqual({
    message: "MagicKites' database didn't answer in time. Retrying…",
    tone: "warning",
    retry: true,
  });
  expect(
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "store-unavailable",
      hasExistingFleet: false,
    }),
  ).toEqual({
    message: "MagicKites' database is temporarily unavailable. Retrying…",
    tone: "warning",
    retry: true,
  });
  expect(
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "provider-auth",
      hasExistingFleet: false,
    }),
  ).toEqual({
    message:
      "A Bunny or Buildkite API token was rejected. Check MagicKites' configured credentials.",
    tone: "error",
    retry: true,
  });
  expect(
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "rate-limited",
      hasExistingFleet: false,
    }),
  ).toEqual({
    message:
      "A Bunny or Buildkite API rate limit was reached. Retrying shortly…",
    tone: "warning",
    retry: true,
  });
  for (const target of ["session", "fleet"] as const) {
    expect(
      describeFleetLoadError({
        kind: "http",
        target,
        status: 503,
        reason: "buildkite-configuration-required",
        hasExistingFleet: false,
      }),
    ).toMatchObject({
      message: expect.stringContaining("BUILDKITE_ORG and BUILDKITE_API_TOKEN"),
      tone: "error",
      retry: true,
    });
  }
  expect(
    describeFleetLoadError({
      kind: "http",
      target: "session",
      status: 503,
      reason: "startup-migration-failed",
      hasExistingFleet: false,
    }),
  ).toMatchObject({
    message: expect.stringContaining("database migration failed"),
    tone: "error",
    retry: true,
  });
  expect(
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "starting",
      hasExistingFleet: false,
    }),
  ).toEqual({
    message: "MagicKites is starting up. Retrying…",
    tone: "loading",
    retry: true,
  });
  expect(
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "budget",
      hasExistingFleet: false,
    }),
  ).toEqual({
    message: "Runner status is still loading. Retrying…",
    tone: "loading",
    retry: true,
  });
  expect(
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "internal",
      hasExistingFleet: false,
    }),
  ).toEqual({
    message:
      "Runner status couldn't load because MagicKites hit an unexpected error. Use Refresh to try again.",
    tone: "error",
    retry: true,
  });
  expect(
    describeFleetLoadError({
      kind: "http",
      target: "fleet",
      status: 503,
      reason: "internal",
      hasExistingFleet: true,
    }),
  ).toEqual({
    message:
      "Live refresh failed because MagicKites hit an unexpected error. Showing last known runner status.",
    tone: "error",
    retry: true,
  });
  expect(
    describeFleetLoadError({
      kind: "timeout",
      target: "fleet",
      hasExistingFleet: false,
    }),
  ).toEqual({
    message: "MagicKites didn't respond in time. Retrying…",
    tone: "warning",
    retry: true,
  });
  expect(
    describeFleetLoadError({
      kind: "network",
      target: "fleet",
      hasExistingFleet: false,
    }),
  ).toEqual({
    message: "MagicKites didn't respond. Retrying…",
    tone: "warning",
    retry: true,
  });
  expect(
    describeFleetLoadError({
      kind: "parse",
      target: "fleet",
      hasExistingFleet: false,
    }),
  ).toMatchObject({ tone: "error", retry: false });
  expect(
    describeFleetLoadError({
      kind: "render",
      target: "fleet",
      hasExistingFleet: true,
    }),
  ).toMatchObject({ tone: "error", retry: false });
});

test("clicking Refresh aborts an in-flight stalled Fleet request and restarts immediately", async () => {
  const harness = createDashboardHarness();
  let fleetAttempts = 0;
  let firstAborted = false;
  const firstStarted = Promise.withResolvers<void>();

  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    if (url === "/v1/fleet") {
      fleetAttempts++;
      if (fleetAttempts === 1) {
        firstStarted.resolve();
        return await new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              firstAborted = true;
              reject(init.signal?.reason ?? new Error("aborted"));
            },
            { once: true },
          );
        });
      }
      return Response.json(healthyFleet);
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
    retryDelayMs: 5_000,
  });
  cleanup.push(() => dashboard.stop());

  // Wait until session loaded and the first /v1/fleet request is hanging in flight.
  await firstStarted.promise;
  await waitFor(() => !harness.elements.get("refresh")!.hidden);

  // Clicking Refresh must abort the stalled request and immediately start a second one that succeeds.
  for (const listener of harness.elements
    .get("refresh")!
    .listeners.get("click") ?? [])
    listener(new Event("click"));
  await waitFor(() => harness.html("totals").includes("Active runners"));
  expect(firstAborted).toBe(true);
  expect(fleetAttempts).toBe(2);
  expect(harness.elements.get("notice")!.textContent).toBe("");
});

test("malformed /v1/fleet response shows an error banner, logs to console, and does not silently retry", async () => {
  const harness = createDashboardHarness();
  let fleetCalls = 0;
  const errorsLogged: unknown[][] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    errorsLogged.push(args);
  };
  cleanup.push(() => {
    console.error = origConsoleError;
  });

  harness.setFetch((url) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet") {
      fleetCalls++;
      return new Response("{not valid json", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  });

  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
    retryDelayMs: 20,
  });
  cleanup.push(() => dashboard.stop());

  await waitFor(() => harness.elements.get("notice")!.dataset.tone === "error");
  expect(harness.elements.get("notice")!.textContent).toContain(
    "couldn't read MagicKites' response",
  );
  expect(errorsLogged.length).toBeGreaterThan(0);
  // Sidebar remains usable and no silent auto-retry occurs.
  expect(harness.elements.get("dashboard-navigation")!.hidden).toBe(false);
  await Bun.sleep(80);
  expect(fleetCalls).toBe(1);
});

test("fleet-access-changed triggers an immediate re-read, and pool provider auth warnings display visibly", async () => {
  const harness = createDashboardHarness("#/pools");
  let fleetCalls = 0;

  harness.setFetch((url) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    if (url === "/v1/fleet") {
      fleetCalls++;
      if (fleetCalls === 1) {
        // Mismatched access triggers immediate re-read without waiting for retryDelayMs.
        return Response.json({
          ...healthyFleet,
          access: { githubUserId: 1234, pools: ["pool-a"] },
        });
      }
      return Response.json({
        ...healthyFleet,
        pools: [
          {
            ...healthyFleet.pools[0]!,
            providerAuthErrors: [{ provider: "buildkite", status: 401 }],
          },
        ],
      });
    }
    return new Response("not found", { status: 404 });
  });

  // Huge retryDelayMs ensures only an immediate (0ms) re-read can complete quickly.
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
    retryDelayMs: 60_000,
  });
  cleanup.push(() => dashboard.stop());

  await waitFor(
    () =>
      fleetCalls === 2 &&
      harness.elements
        .get("notice")!
        .textContent.includes("Buildkite API token rejected"),
  );
  expect(harness.elements.get("notice")!.dataset.tone).toBe("error");
  expect(harness.html("dashboard-page-intro")).toContain(
    "Buildkite API token rejected",
  );
});

test("structured 503 store-timeout renders plain-language database timeout banner and 401 from /v1/fleet shows sign-in prompt", async () => {
  const harness = createDashboardHarness();
  let mode: "timeout" | "unauth" = "timeout";

  harness.setFetch((url) => {
    if (url === "/v1/session") return Response.json(adminSession);
    if (url === "/v1/fleet") {
      if (mode === "timeout") {
        return Response.json(
          { error: "fleet-unavailable", reason: "store-timeout" },
          { status: 503 },
        );
      }
      return Response.json(
        { error: "authentication-required" },
        { status: 401 },
      );
    }
    return new Response("not found", { status: 404 });
  });

  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
    retryDelayMs: 25,
  });
  cleanup.push(() => dashboard.stop());

  await waitFor(() =>
    harness.elements
      .get("notice")!
      .textContent.includes("database didn't answer in time"),
  );
  expect(harness.elements.get("dashboard-navigation")!.hidden).toBe(false);

  mode = "unauth";
  await waitFor(() => !harness.elements.get("sign-in")!.hidden);
  expect(harness.elements.get("dashboard-navigation")!.hidden).toBe(true);
});

test("Users subpages keep the access editor bound to one session and page", async () => {
  const harness = createDashboardHarness("#/users");
  const intro = "dashboard-page-intro";
  let csrfToken = "first";
  let allowed = true;
  let fleet = healthyFleet;
  harness.setFetch((url) => {
    if (url === "/v1/session")
      return Response.json({
        ...adminSession,
        csrfToken,
        capabilities: {
          ...adminSession.capabilities,
          installation: allowed ? ["manage-users"] : [],
        },
      });
    if (url === "/v1/fleet") return Response.json(fleet);
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  const idle = () =>
    !harness.elements.get("refresh")?.attributes.has("aria-busy");
  const refresh = async () => {
    for (const listener of harness.elements
      .get("refresh")
      ?.listeners.get("click") ?? [])
      listener(new Event("click"));
    await waitFor(idle);
  };
  const users = () =>
    findReactElement(
      harness.rendered.get(intro),
      (el) =>
        typeof el.props.page === "string" &&
        typeof el.props.active === "function",
    );
  await waitFor(() => !!harness.rendered.get(intro) && idle());
  expect(users()?.props.page).toBe("list");
  for (const page of [
    "list",
    "requests",
    "teams",
    "permissions",
    "audit",
    "invites",
  ]) {
    harness.navigate("#/users/" + page);
    expect(users()?.props.page).toBe(page);
  }
  const initial = users();
  const active = initial?.props.active as () => boolean;
  expect(active()).toBe(true);
  expect(users()?.props.pools).toEqual(healthyFleet.pools);
  const [original] = healthyFleet.pools;
  if (!original) throw new Error("Expected the original pool");
  fleet = {
    ...healthyFleet,
    pools: [{ ...original, id: "replacement", name: "Replacement pool" }],
  };
  await refresh();
  expect(users()?.props.pools).toEqual(fleet.pools);
  expect(users()?.key).toBe(initial?.key);
  csrfToken = "next";
  await refresh();
  expect(active()).toBe(false);
  expect(users()?.key).not.toBe(initial?.key);
  const next = users()?.props.active as () => boolean;
  expect(next()).toBe(true);
  allowed = false;
  await refresh();
  expect(next()).toBe(false);
  expect(users()).toBeNull();
  expect(harness.html(intro)).toContain("Ask an installation administrator");
});

const adminSettings = {
  data: healthyFleet,
  selected: undefined,
  jobs: undefined,
  jobsError: undefined,
  session: adminSession,
  refresh: () => {},
};

// Domain and Maintenance use separate manager-owned roots, covered alongside
// their editors in pool-settings.test.tsx.
test("admin settings pages use the shared settings template", async () => {
  const data = { ...healthyFleet, limits: settingsLimits };
  cleanup.push(resetQueries);
  queries.setQueryData(["settings", "runner-sizes"], {
    podCeiling: settingsLimits.podCeiling,
    namedSizes: [],
    hiddenPresets: [],
  });
  queries.setQueryData(["settings", "prices"], { rateCards: [] });
  queries.setQueryData(["api-usage", "24h"], {
    from: 0,
    to: 60_000,
    width: 60_000,
    buckets: [],
    quotas: [],
    errorCauses: [],
  });
  await Promise.all(
    settingsPages.map(async ({ id }) => {
      if (id === "domain" || id === "maintenance") return;
      const page = <SettingsContent {...adminSettings} page={id} data={data} />;
      // Resolve the lazy panel before inspecting its markup.
      const stream = await renderToReadableStream(page);
      await stream.allReady;
      let html = await new Response(stream).text();
      if (id === "github")
        html = renderLoadedSettings(page, { configured: false });
      expectSettingsTemplate(html, id, id === "github" ? 1 : 0);
    }),
  );
});

test("Settings links each page and isolates a mixed viewer’s limits from installation-only controls", async () => {
  const harness = createDashboardHarness("#/settings");
  const panel = harness.elements.get("pools-panel");
  if (!panel) throw new Error("Missing pools host");
  harness.elements.set("jobs", { ...panel, id: "jobs" });
  const paths: string[] = [];
  const session = {
    ...adminSession,
    scopes: { "view-status": "*", "view-policy": ["pool-a"] },
    capabilities: { pool: ["view-status", "view-policy"], installation: [] },
  };
  harness.setFetch((url) => {
    paths.push(url);
    if (url === "/v1/session") return Response.json(session);
    if (url === "/v1/fleet")
      return Response.json({
        ...healthyFleet,
        pools: [
          ...healthyFleet.pools,
          { ...healthyFleet.pools[0], id: "pool-b", name: "Other pool" },
        ],
        limits: settingsLimits,
      });
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    if (url === "/v1/jobs")
      return Response.json(
        { error: "jobs-unavailable", message: "Enable GraphQL access." },
        { status: 503 },
      );
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  const content = () => harness.html("settings-content");
  await waitFor(
    () =>
      content().includes("Installation name") && paths.includes("/v1/alerts"),
  );
  const heading = harness.elements.get("dashboard-page-heading");
  const before = heading?.focusCalls;
  expect(content()).not.toContain("Linux AMD64");
  for (const page of ["github", "domain", "maintenance", "api-usage"]) {
    harness.navigate("#/settings/" + page);
    expect(content()).toContain("Ask an administrator");
    expect(harness.html("settings-menu")).toContain(
      'href="#/settings/' + page + '" aria-current="page"',
    );
  }
  harness.navigate("#/settings/bunny");
  expect(harness.html("settings-trailing")).toContain("Pool regions");
  expect(harness.elements.get("settings-trailing")?.hidden).toBe(false);
  expect(content()).not.toContain("Add custom prices");
  harness.navigate("#/settings/limits");
  expect(content()).toContain("Linux AMD64");
  expect(content()).not.toContain("Other pool");
  expect(content()).not.toContain("Save fleet capacity");
  expect(harness.html("fleet-capacity")).toBe("");
  expect(harness.html("fleet-maintenance")).toBe("");
  expect(heading?.focusCalls).toBe(before);
  harness.navigate("#/settings/buildkite");
  await waitFor(() => content().includes("Enable GraphQL"));
  expect(content()).not.toContain("Queues connected");
  expect(paths).not.toContain("/v1/policies/fleet");
  expect(paths).not.toContain("/v1/setup/pool-options");
});

test("Bunny sign-in renewal resets price edits but keeps Costs fresh for the same account", async () => {
  const harness = createDashboardHarness("#/settings/bunny");
  let csrfToken = "initial-sign-in";
  let historyReads = 0;
  harness.setFetch((url) => {
    if (url === "/v1/usage?history=1") {
      historyReads++;
      return Response.json({ months: [], series: [] });
    }
    if (url === "/v1/session")
      return Response.json({ ...adminSession, csrfToken });
    if (url === "/v1/fleet") return Response.json(healthyFleet);
    if (url === "/v1/alerts") return Response.json({ alerts: [] });
    return new Response(null, { status: 404 });
  });
  const dashboard = startDashboard({
    createContainerRoot: harness.createContainerRoot,
  });
  cleanup.push(() => dashboard.stop());
  const settings = () =>
    findReactElement(
      harness.rendered.get("settings-content"),
      (el) => el.type === SettingsContent,
    );
  const idle = () =>
    !harness.elements.get("refresh")?.attributes.has("aria-busy");
  await waitFor(() => !!settings() && idle());
  const initialKey = settings()?.key;
  const saved = settings()?.props.onPricesSaved;
  if (typeof saved !== "function")
    throw new Error("Missing price completion callback");
  expect(initialKey).not.toContain(csrfToken);
  csrfToken = "replacement-sign-in";
  for (const listener of harness.elements
    .get("refresh")
    ?.listeners.get("click") ?? [])
    listener(new Event("click"));
  await waitFor(idle);
  expect(settings()?.key).not.toBe(initialKey);
  expect(settings()?.key).not.toContain(csrfToken);
  harness.navigate("#/usage/history");
  const historyReady = () =>
    harness.html("usage").includes("No usage recorded");
  await waitFor(historyReady);
  expect(historyReads).toBe(1);
  saved();
  await waitFor(historyReady);
  expect(historyReads).toBe(2);
});

test("Bunny settings read prices, then API key permissions, then collapsed regions", () => {
  const queryKey = ["settings", "setup"];
  cleanup.push(() => queries.removeQueries({ queryKey }));
  queries.setQueryData(queryKey, {
    regions: [
      { id: "DE", name: "Germany", hasCapacity: true },
      { id: "UK", name: "United Kingdom", hasCapacity: false },
    ],
    clusters: null,
  });
  const props = { ...adminSettings, page: "bunny" } as const;
  // Prices render in #settings-content, permissions in #fleet-capacity, and
  // regions in #settings-trailing, which the page lays out in that order.
  const slots = renderToStaticMarkup(<DashboardPageSlots />);
  const at = (id: string) => slots.indexOf('id="' + id + '"');
  expect(at("settings-content")).toBeLessThan(at("fleet-capacity"));
  expect(at("fleet-capacity")).toBeLessThan(at("settings-trailing"));
  expect(renderToStaticMarkup(<SettingsContent {...props} />)).not.toContain(
    "Regions",
  );
  const regions = renderToStaticMarkup(<SettingsTrailingContent {...props} />);
  expect(regions).toContain(">Regions</h2>");
  expect(regions).toMatch(
    /data-state="closed" data-slot="disclosure"[\s\S]*Region capacity \(2\)/,
  );
  expect(regions).not.toContain("Capacity available");
  const data = structuredClone(healthyFleet);
  for (const pool of data.pools)
    Object.assign(pool, { additionalRegions: ["uk", "LA"] });
  expect(
    renderToStaticMarkup(<SettingsTrailingContent {...props} data={data} />),
  ).toContain("Region capacity (3)");
  expect(
    renderToStaticMarkup(<SettingsTrailingContent {...props} page="domain" />),
  ).toBe("");
});

test("Failed Buildkite setup retries keep the current queue diagnosis", async () => {
  const queryKey = ["settings", "setup"];
  const diagnosis = "Enable GraphQL access.";
  cleanup.push(() => queries.removeQueries({ queryKey }));
  const render = () =>
    renderToStaticMarkup(
      <SettingsContent
        {...adminSettings}
        page="buildkite"
        jobsError={diagnosis}
      />,
    );
  queries.setQueryData(queryKey, {
    buildkiteConfigured: false,
    clusters: null,
  });
  expect(render()).toContain("Set BUILDKITE_ORG");
  await queries.prefetchQuery({
    queryKey,
    queryFn: async () => {
      throw new Error("Setup failed");
    },
  });
  const failed = render();
  expect(failed).toContain(diagnosis);
  expect(failed).toContain("Couldn’t check Buildkite clusters.");
  expect(failed).toContain("Retry");
  expect(failed).not.toContain("BUILDKITE_ORG");
});

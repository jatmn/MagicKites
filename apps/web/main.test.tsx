import { settingsPages } from "./dashboard-navigation.ts";
import {
  expectSettingsTemplate,
  renderLoadedSettings,
} from "./tests/settings-template.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";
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

const cleanup: Array<() => void> = [];
function runCleanup() {
  for (const step of cleanup.splice(0).reverse()) step();
}
afterEach(runCleanup);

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

class FakeElement extends EventTarget {
  disabled = false;
  textContent = "";
  attributes = new Map<string, string>();
  focusCalls = 0;
  dataset: Record<string, string> = {};
  constructor(
    readonly id: string,
    public hidden: boolean,
  ) {
    super();
  }
  replaceChildren(...nodes: unknown[]) {
    this.textContent = nodes.map(String).join("");
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  querySelector(_selector: string): unknown {
    return null;
  }
  focus() {
    this.focusCalls += 1;
  }
}

type Route = object | ((url: string, init?: RequestInit) => unknown);

/**
 * Start the dashboard against fake page slots. Each route answers one path (or
 * one exact URL) with JSON, a Response or a function. Other paths return 404.
 */
function openDashboard(
  initialHash: string,
  routes: Record<string, Route | undefined> = {},
  options: { retryDelayMs?: number; stream?: EventTarget } = {},
) {
  const originals = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    EventSource: globalThis.EventSource,
  };
  const answers: typeof routes = {
    "/v1/session": adminSession,
    "/v1/fleet": healthyFleet,
    "/v1/alerts": { alerts: [] },
    ...routes,
  };
  const requests: string[] = [];
  const rendered = new Map<string, ReactNode>();
  const elements = new Map<string, FakeElement>();
  const visible =
    "account-name account-role sign-out notice totals pools-panel runner-table dashboard-page-heading details detail-content settings fleet-maintenance-dialog settings-heading settings-menu";
  const hidden =
    "identity fleet-update sign-in fleet dashboard-navigation dashboard-page-intro alerts activity refresh settings-content fleet-capacity settings-trailing fleet-maintenance history usage releases runner-actions";
  for (const id of visible.split(" "))
    elements.set(id, new FakeElement(id, false));
  for (const id of hidden.split(" "))
    elements.set(id, new FakeElement(id, true));
  // Only pages that read jobs need the Jobs host.
  if (answers["/v1/jobs"]) elements.set("jobs", new FakeElement("jobs", false));
  const sectionSlots = [
    "fleet",
    "pools",
    "history",
    "usage",
    "activity",
    "releases",
    "settings",
  ].map((section) => {
    const slot = new FakeElement(`slot-${section}`, true);
    slot.dataset.dashboardSection = section;
    return slot;
  });

  const setHash = (_state: unknown, _title: string, url?: string | null) => {
    if (typeof url === "string") fakeWindow.location.hash = url;
  };
  const storage = new Map<string, string>();
  const fakeWindow = Object.assign(new EventTarget(), {
    location: { hash: initialHash },
    history: { state: null, pushState: setHash, replaceState: setHash },
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    },
  });
  const fakeDocument = Object.assign(new EventTarget(), {
    hidden: false,
    title: "Fleet · MagicKites",
    body: { tagName: "BODY" },
    documentElement: { tagName: "HTML", style: {} },
    activeElement: null,
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelectorAll: (selector: string) =>
      selector === "[data-dashboard-section]" ? sectionSlots : [],
    querySelector: () => null,
  });
  const { stream = new EventTarget(), ...startOptions } = options;
  Object.assign(globalThis, {
    window: fakeWindow,
    document: fakeDocument,
    EventSource: options.stream
      ? class {
          addEventListener = stream.addEventListener.bind(stream);
          close() {}
        }
      : undefined,
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      requests.push(url);
      const route = answers[url] ?? answers[url.split("?")[0]!];
      const body = typeof route === "function" ? await route(url, init) : route;
      if (body instanceof Response) return body;
      return body === undefined
        ? new Response(null, { status: 404 })
        : Response.json(body);
    },
  });
  cleanup.push(() => {
    Object.assign(globalThis, originals);
    resetQueries();
  });
  const dashboard = startDashboard({
    ...startOptions,
    createContainerRoot: ({ id }) => ({
      render: (node) => void rendered.set(id, node),
      unmount: () => void rendered.delete(id),
    }),
  });
  cleanup.push(() => dashboard.stop());

  const element = (id: string) => {
    const found = elements.get(id);
    if (!found) throw new Error(`Missing ${id}`);
    return found;
  };
  const html = (id: string) => renderToStaticMarkup(rendered.get(id));
  const refresh = () => {
    element("refresh").dispatchEvent(new Event("click"));
  };
  const idle = () => !element("refresh").attributes.has("aria-busy");
  return {
    elements,
    rendered,
    requests,
    element,
    html,
    refresh,
    idle,
    refreshed: () => {
      refresh();
      return waitFor(idle);
    },
    sectionSlot: (name: string) =>
      sectionSlots.find((slot) => slot.dataset.dashboardSection === name)!,
    find: (id: string, match: Parameters<typeof findReactElement>[1]) =>
      findReactElement(rendered.get(id), match),
    /** The first rendered callback with this name. */
    handler: (
      id: string,
      name: string,
      match: Parameters<typeof findReactElement>[1] = () => true,
    ) => {
      const found = findReactElement(
        rendered.get(id),
        (el) => typeof el.props[name] === "function" && match(el),
      )?.props[name];
      if (typeof found !== "function")
        throw new Error(`Missing ${name} in ${id}`);
      return found as (...args: unknown[]) => void;
    },
    notice: (text: string) =>
      waitFor(() => element("notice").textContent.includes(text)),
    shows: (id: string, text: string) => waitFor(() => html(id).includes(text)),
    navigate: (hash: string) => {
      fakeWindow.location.hash = hash;
      fakeWindow.dispatchEvent(new Event("hashchange"));
    },
  };
}

const failure = (status: number, body: object) => () =>
  Response.json(body, { status });
const unauthenticated = failure(401, { error: "authentication-required" });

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

const poolA = healthyFleet.pools[0]!;
const runnerA = poolA.runners![0]!;
const podA = runnerA.pods[0]!;
const fleetOf = (...pools: object[]) => ({ ...healthyFleet, pools });
const granted = (
  capabilities: Partial<Record<"installation" | "pool", string[]>>,
  session: object = {},
) => ({
  ...adminSession,
  ...session,
  capabilities: { ...adminSession.capabilities, ...capabilities },
});
const fleetPolicy = {
  revision: 3,
  applicationQuota: 20,
  fleetCeiling: 10,
  actorId: null,
};
const fleetUnavailable = failure(503, { error: "fleet-unavailable" });

test("runner links select the correct pod and container and gate logs and actions", async () => {
  const packed = {
    ...runnerA,
    pods: [
      podA,
      {
        ...podA,
        id: "second",
        cpuCores: 2,
        containers: [
          ...podA.containers,
          { ...podA.containers[0], id: "sidecar", name: "database" },
        ],
      },
    ],
  };
  const failed = {
    ...runnerA,
    id: "failed",
    state: "starting",
    failedQueueSuccessor: true,
    pods: [],
  };
  const { html, navigate, shows } = openDashboard("#/runners", {
    "/v1/session": granted({
      pool: ["view-logs", "pause-agent", "retire-runner"],
    }),
    "/v1/fleet": fleetOf({ ...poolA, runners: [packed, failed] }),
  });
  await shows("runner-table", "database");
  expect(html("runner-table")).toContain(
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
        poolId: "pool-a",
      },
    ],
    seriesLimited: [],
    moreEvents: false,
  });
  navigate("#/runners/runner-1?pod=second&container=database");
  await shows("detail-content", "2 cores");
  const detail = html("detail-content");
  expect(detail).toContain(
    'href="#/jobs/history?pool=pool-a&amp;runner=runner-1"',
  );
  expect(detail).toContain('href="#/runners/runner-1/history"');
  expect(detail).not.toContain("Runner history range");
  expect(detail).toContain(">Logs<");
  expect(detail).not.toContain("Show recent logs");
  expect(html("runner-actions")).toContain(">Pause runner<");
  navigate("#/runners/runner-1/history");
  const history = html("detail-content");
  expect(history).toContain("Each point = 1 min");
  expect(history).toContain("Activity markers (1)");
  expect(history).toContain("Last 5 minutes");
  expect(history).not.toContain(">Logs<");
  expect(html("runner-actions")).toBe("");
  navigate("#/runners/runner-1?pod=gone&container=database");
  expect(html("detail-content")).toContain("Runner no longer listed");
  expect(html("runner-actions")).toBe("");
  navigate("#/runners/failed");
  const actions = html("runner-actions");
  expect(actions).toContain("Remove failed replacement");
  expect(actions).toContain("can trigger an automatic retry");
  expect(actions).not.toContain(" disabled=");
  expect(actions).not.toContain("must be connected");
});

test("Pools shows a first-load Buildkite failure once above all affected pools", async () => {
  let readable = false;
  const { html, navigate, refresh, shows } = openDashboard("#/pools", {
    "/v1/fleet": fleetOf(poolA, { ...poolA, id: "pool-b", name: "Linux ARM" }),
    "/v1/jobs": () =>
      readable
        ? {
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
          }
        : Response.json(
            {
              error: "jobs-unavailable",
              message:
                "Couldn't read Buildkite jobs: the manager's API token doesn't have GraphQL access. Enable GraphQL API access on the token.",
            },
            { status: 503 },
          ),
  });
  const directory = () => html("dashboard-page-intro");
  await shows("dashboard-page-intro", "GraphQL");
  const first = directory();
  expect(first.match(/GraphQL/g)).toHaveLength(1);
  expect(first.indexOf("GraphQL")).toBeLessThan(first.indexOf("<table"));
  expect(first).toContain("Linux ARM");
  expect(first).not.toContain("Job details unavailable");
  expect(first).not.toContain("Settings for");

  readable = true;
  refresh();
  await shows("dashboard-page-intro", "oldest 7 min");
  expect(directory()).not.toContain("GraphQL");
  const detail = () => html("pools-panel");
  navigate("#/pools/pool-b/jobs");
  expect(detail()).toContain("No job data for this queue.");
  expect(detail()).not.toContain("Start runner");
  navigate("#/pools/pool-a/jobs");
  await shows("pools-panel", "Start runner");
  expect(detail()).not.toContain('id="jobs-filter"');
  expect(detail()).toContain('href="#/jobs/failed?pool=pool-a"');
  expect(detail()).toContain('href="#/jobs/history?pool=pool-a"');
  readable = false;
  refresh();
  await shows("pools-panel", "GraphQL");
  expect(detail().match(/GraphQL/g)).toHaveLength(1);
  expect(detail()).not.toContain("Start runner");
  expect(detail()).toContain('href="#/jobs?pool=pool-a"');
  navigate("#/pools/pool-a");
  expect(detail().match(/GraphQL/g)).toHaveLength(1);
  expect(detail()).not.toContain("Oldest 7 min");
  navigate("#/pools");
  await shows("dashboard-page-intro", "GraphQL");
  expect(directory()).not.toContain("oldest 7 min");
});

test("Pools rows turn a pool off through the shared power flow only after confirmation", async () => {
  const changes: { method: string | undefined; body: string }[] = [];
  const pool = { ...poolA, power: { off: false, remaining: 0 } };
  const { html, rendered, shows } = openDashboard("#/pools", {
    "/v1/session": granted({
      pool: [...adminSession.capabilities.pool, "stop-pool", "start-pool"],
    }),
    "/v1/fleet": fleetOf(pool),
    "/v1/pools/pool-a/power": (_url, init) => {
      changes.push({ method: init?.method, body: String(init?.body) });
      return Response.json({}, { status: 202 });
    },
  });
  const intro = "dashboard-page-intro";
  await shows(intro, 'role="switch"');
  const row = html(intro);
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
  const directory = rendered.get(intro) as ReactElement<{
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
  await shows(intro, "Pool turned off. Follow shutdown progress here.");
});

test("pool pages expose only the selected content and enforce pool-specific grants on direct links", async () => {
  const page = openDashboard("#/pools/pool-a", {
    "/v1/session": granted(
      { pool: ["view-policy", "set-runner-name-pattern"] },
      {
        scopes: {
          "view-policy": ["pool-a"],
          "set-runner-name-pattern": ["pool-b"],
        },
      },
    ),
    "/v1/fleet": fleetOf(poolA, {
      ...poolA,
      id: "pool-b",
      name: "Other pool",
      runners: [],
    }),
  });
  const { element, navigate, shows } = page;
  const html = () => page.html("pools-panel");
  await shows("pools-panel", "ci-linux");
  expect(html().match(/data-slot="stat-card"/g)).toHaveLength(6);
  expect(html()).not.toContain('aria-label="Pool pages"');
  const nav = page.html("dashboard-navigation");
  expect(nav).toContain('href="#/pools/pool-a/settings/scaling"');
  expect(nav).not.toContain('href="#/pools/pool-a/runner-setup"');
  expect(page.html("runner-table")).toBe("");
  navigate("#/pools/pool-a/runners");
  expect(html()).not.toContain('data-slot="stat-card"');
  expect(html()).toContain('href="#/runners/runner-1"');
  navigate("#/pools/pool-a/settings/scaling");
  const heading = element("dashboard-page-heading");
  const before = heading.focusCalls;
  navigate("#/pools/pool-a/settings/schedule");
  expect(heading.focusCalls).toBe(before);
  navigate("#/pools/pool-b/settings/schedule");
  expect(heading.focusCalls).toBeGreaterThan(before);
  navigate("#/pools/pool-a/runner-setup");
  expect(html()).toContain("Ask a pool administrator for access");
  navigate("#/pools/pool-b/settings/scaling");
  expect(html()).toContain("Ask a pool administrator for access");
  expect(page.html("dashboard-navigation")).toContain(
    'href="#/pools/pool-b/runner-setup"',
  );
  expect(html()).not.toContain("ci-01");
  navigate("#/pools/missing/settings/scaling");
  expect(html()).toBe("");
  expect(page.html("dashboard-page-intro")).toContain(
    "This account can’t access this pool.",
  );
  expect(page.html("dashboard-page-intro")).toContain('href="#/pools"');
});

test("the Settings header follows pool power from on through draining to off without leaving the route", async () => {
  const route = "#/pools/pool-a/settings/capacity";
  let power = { off: false, remaining: 0 };
  const page = openDashboard(route, {
    "/v1/fleet": () => fleetOf({ ...poolA, power }),
  });
  const { refresh, shows } = page;
  const html = () => page.html("pools-panel");
  await shows("pools-panel", 'aria-checked="true"');
  expect(html()).toContain("</span>Busy</span>");
  power = { off: true, remaining: 1 };
  refresh();
  await shows("pools-panel", "Shutting down 1 runner");
  expect(html()).toContain("</span>Shutting down</span>");
  expect(html()).toContain('aria-checked="false"');
  power = { off: true, remaining: 0 };
  refresh();
  await shows("pools-panel", "</span>Off</span>");
  expect(html()).not.toContain("Shutting down");
  expect(html().match(/role="switch"/g)).toHaveLength(1);
  expect(window.location.hash).toBe(route);
});

test("a capped pool links to its own runner limit alongside app, region and pod headroom", async () => {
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
        ...poolA,
        occupiedRunners: 16,
        limitingPolicy: "operatingMaximum",
        capped: { requested: 18, maximum: 16 },
        resourceLimits: { cpuMillis: 1_000, memoryMiB: 4_096 },
        maxRunnersPerPod: 2,
        runners: [
          {
            ...runnerA,
            replicasByRegion: [
              { region: "DE", count: 4 },
              { region: "NY", count: null },
            ],
            resourceLimits: { containersPerPod: 2 },
            pods: [
              {
                ...podA,
                ephemeralBytes: 9 * 2 ** 30,
                ephemeralLimitBytes: 10 * 2 ** 30,
              },
              {
                ...podA,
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
            ],
          },
          {
            ...runnerA,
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
  const { html, navigate, shows } = openDashboard("#/pools/pool-a", {
    "/v1/fleet": fleet,
    "/v1/policies/fleet": {
      revision: 1,
      applicationQuota: 3,
      fleetCeiling: 20,
    },
  });
  // The capped notice opens the pool's Capacity settings, where its runner limits are changed.
  await shows("pools-panel", 'href="#/pools/pool-a/settings/capacity"');
  expect(html("pools-panel")).toMatch(
    /href="#\/pools\/pool-a\/settings\/capacity"[^>]*>Scaling requested/,
  );
  navigate("#/settings/limits?pool=pool-a");
  const limits = html("settings-content");
  expect(limits).toContain('aria-label="Limits"');
  const readings = limits.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  expect(readings).toContain("16 of 20 4 slots remaining");
  expect(readings).toContain("3 of 3 0 slots remaining");
  expect(readings).toContain(
    "16 of 16 5 of 5 2 of 2 2 cores of 4 cores 10 GB of 16 GB 9 GB of 10 GB",
  );
  expect(readings).toContain("Replicas by app and region");
  expect(readings).toContain("Regional replica limit reached");
  expect(readings).toContain("Disk use at 90% or higher");
  expect(limits).toContain('href="#/pools/pool-a/settings/capacity"');
  expect(limits).not.toContain("Unavailable");
  expect(limits.match(/data-slot="table-row"/g)).toHaveLength(2);
  await shows("fleet-capacity", "Save fleet capacity");
  expect(html("fleet-capacity")).toContain(
    "1 starting or running · 3 reported by Bunny",
  );
});

test("Limits counts packed runner reservations, sidecars and planner headroom even on idle pods", () => {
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
            ...poolA,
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
                ...runnerA,
                resourceLimits: {
                  containersPerPod: routingBackend === "github" ? 1 : 2,
                  replicas: 3,
                  cpuMillis: 1500,
                  memoryMiB: 6144,
                },
                pods: [{ ...podA, cpuCores: 0, ramBytes: 0 }],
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
          ...poolA,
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
    const { find, handler, html, navigate, rendered } = openDashboard(
      "#/pools/new",
      {
        "/v1/session": granted({ pool }, { scopes }),
        "/v1/fleet": destination === "#/pools" ? fleetOf() : healthyFleet,
      },
    );
    const intro = "dashboard-page-intro";
    await waitFor(() => !!rendered.get(intro));
    const onCreated = handler(intro, "onCreated");
    const warnings = [{ message: "Queue dispatch is paused" }];
    onCreated("pool-a", warnings);
    expect(window.location.hash).toBe(destination);
    if (destination === "#/pools") return;
    const viewPolicy = pool.includes("view-policy");
    navigate(destination);
    await waitFor(() => !!rendered.get("pools-panel"));
    const line = "Runners start after you save scaling settings.";
    const canSave = !scopes && pool.includes("edit-scaling-policy");
    expect(html("pools-panel").includes(line)).toBe(canSave);
    expect(html(intro).includes("Queue dispatch is paused")).toBe(viewPolicy);
    if (canSave) {
      const settings = find("pools-panel", (el) => "onSaved" in el.props);
      expect(settings?.props.page).toBe("scaling");
      handler("pools-panel", "onSaved")();
      expect(window.location.hash).toBe(destination);
      expect(html("pools-panel")).not.toContain(line);
      expect(html(intro)).not.toContain("Queue dispatch is paused");
    }
    navigate("#/pools");
    onCreated("pool-a", warnings);
    expect(window.location.hash).toBe("#/pools");
    navigate(destination);
    expect(html("pools-panel")).not.toContain(line);
    expect(html(intro)).not.toContain("Queue dispatch is paused");
  });
}

test("leaving New pool protects unsaved changes and pending requests", async () => {
  const { element, navigate, rendered } = openDashboard("#/pools/new");
  const intro = "dashboard-page-intro";
  await waitFor(() => !!rendered.get(intro));
  const page = rendered.get(intro);
  const dataset = { dirty: "true", busy: "false" };
  element(intro).querySelector = (selector) =>
    selector === "form" ? { dataset } : null;
  const prompts: string[] = [];
  let discard = false;
  window.confirm = (question) => {
    prompts.push(String(question));
    return discard;
  };
  navigate("#/pools");
  expect(window.location.hash).toBe("#/pools/new");
  expect(rendered.get(intro)).toBe(page);
  dataset.busy = "true";
  navigate("#/fleet");
  expect(window.location.hash).toBe("#/pools/new");
  expect(rendered.get(intro)).toBe(page);
  expect(prompts).toEqual([
    "Discard the unsaved pool?",
    "Creation may still finish. Leave without seeing the result?",
  ]);
  discard = true;
  navigate("#/pools");
  expect(window.location.hash).toBe("#/pools");
  expect(rendered.get(intro)).not.toBe(page);
  expect(prompts).toHaveLength(3);
});

test("New pool scopes pending responses and saved warnings to one sign-in, even for the same account", async () => {
  const intro = "dashboard-page-intro";
  let csrfToken = "first";
  let fleet: object = fleetOf();
  const { find, handler, html, idle, navigate, refreshed, rendered } =
    openDashboard("#/pools/new", {
      "/v1/session": () => ({ ...adminSession, csrfToken }),
      "/v1/fleet": () => (typeof fleet === "function" ? fleet() : fleet),
    });
  const form = () => {
    const page = find(intro, (el) => typeof el.props.onCreated === "function");
    return { key: page?.key, complete: handler(intro, "onCreated") };
  };
  const warning = "Queue dispatch is paused";
  await waitFor(() => !!rendered.get(intro) && idle());
  const first = form();
  await refreshed();
  expect(form().key).toBe(first.key);
  csrfToken = "second";
  await refreshed();
  const second = form();
  expect(second.key).not.toBe(first.key);
  first.complete("pool-a", [{ message: warning }]);
  expect(window.location.hash).toBe("#/pools/new");
  fleet = () => new Response(null, { status: 503 });
  second.complete("pool-a", [{ message: warning }]);
  expect(window.location.hash).toBe("#/pools/pool-a/settings/scaling");
  navigate(window.location.hash);
  await waitFor(idle);
  expect(html(intro)).toContain(
    "Pool created. Use Refresh to load scaling settings.",
  );
  expect(html(intro)).toContain(warning);
  expect(html(intro)).not.toContain("access");
  fleet = healthyFleet;
  await refreshed();
  expect(html(intro)).not.toContain("Pool created.");
  expect(html(intro)).toContain(warning);
  expect(html("pools-panel")).toContain("Runners start after you save");
  csrfToken = "third";
  await refreshed();
  expect(html(intro)).not.toContain(warning);
  expect(html("pools-panel")).not.toContain("Runners start after you save");
});

test("New pool requires installation permission even by direct link", async () => {
  const { shows } = openDashboard("#/pools/new", {
    "/v1/session": granted({ installation: [], pool: ["view-policy"] }),
  });
  await shows("dashboard-page-intro", "Ask an installation admin");
});

test("signed-in admin keeps navigation, identity, Settings, and Setup usable while /v1/fleet returns 503 and recovers automatically", async () => {
  let fleetAvailable = false;
  let fleetRequests = 0;
  const {
    element,
    elements,
    html,
    navigate,
    notice,
    rendered,
    sectionSlot,
    shows,
  } = openDashboard(
    "",
    {
      "/v1/fleet": () => {
        fleetRequests++;
        return fleetAvailable ? healthyFleet : fleetUnavailable();
      },
      "/v1/policies/fleet": fleetPolicy,
      "/v1/pools/setup": {
        clusters: [],
        registries: [],
        regions: [],
        repositories: [],
        podCeiling: { cpuMillis: 2_000, memoryBytes: 2 * 1024 ** 3 },
      },
    },
    { retryDelayMs: 25 },
  );

  // Initial /v1/fleet fails with 503: sidebar and account identity must still be visible.
  await notice("Runner status is still loading. Retrying…");
  expect(element("dashboard-navigation").hidden).toBe(false);
  const navHtml = html("dashboard-navigation");
  expect(navHtml).toContain('href="#/pools"');
  expect(navHtml).toContain('href="#/runners"');
  expect(navHtml).toContain('href="#/settings"');
  expect(navHtml).not.toContain('href="#/setup"');
  expect(navHtml).not.toContain('href="#/pools/new"');
  expect(element("identity").hidden).toBe(false);
  expect(element("account-name").textContent).toBe("alice");
  expect(element("account-role").textContent).toBe("Admin");
  expect(element("fleet-update").hidden).toBe(true);
  expect(element("fleet").hidden).toBe(true);
  expect(html("totals")).toBe("");

  // Admin can open Settings while /v1/fleet is returning 503 and load Fleet capacity.
  navigate("#/settings");
  expect(element("dashboard-page-heading").textContent).toBe("Settings");
  expect(sectionSlot("settings").hidden).toBe(false);
  expect(html("settings-heading")).toContain("General");
  expect(html("settings-content")).toContain("Installation name");
  expect(html("settings-content")).toContain("Manager version");
  expect(html("settings-menu").match(/href="#\/settings/g)).toHaveLength(9);
  expect(html("fleet-capacity")).toBe("");
  navigate("#/settings/limits");
  await shows("fleet-capacity", "Save fleet capacity");
  expect(element("fleet-capacity").hidden).toBe(false);
  expect(html("settings-menu")).toContain("API usage");
  expect(html("dashboard-page-intro")).not.toContain("Linux AMD64");
  expect(element("fleet-maintenance").hidden).toBe(true);

  // Admin can open legacy #/setup while /v1/fleet is returning 503: it redirects to #/pools/new and retries must keep the form mounted.
  navigate("#/setup");
  expect(window.location.hash).toBe("#/pools/new");
  expect(element("dashboard-page-heading").textContent).toBe("New pool");
  expect(elements.has("pool-create")).toBe(false);
  const form = rendered.get("dashboard-page-intro");
  expect(isValidElement(form)).toBe(true);
  const requestsBeforeRetry = fleetRequests;
  await waitFor(() => fleetRequests >= requestsBeforeRetry + 2);
  expect(elements.has("pool-create")).toBe(false);
  expect(html("dashboard-page-intro")).toMatch(
    /Loading pool form|Name and region/,
  );
  expect(element("dashboard-navigation").hidden).toBe(false);
  expect(element("identity").hidden).toBe(false);

  // Navigate back to Fleet and allow /v1/fleet to succeed: the page recovers on its own.
  navigate("#/fleet");
  fleetAvailable = true;
  await waitFor(
    () =>
      element("notice").textContent === "" &&
      html("totals").includes("Active runners"),
  );
  expect(element("fleet-update").hidden).toBe(false);
  expect(element("fleet").hidden).toBe(true);
  expect(html("runner-table")).toBe("");
  expect(html("totals").match(/data-slot="stat-card"/g)).toHaveLength(4);
  expect(element("identity").hidden).toBe(false);

  // Navigating to #/runners shows the runner table with the Runners heading.
  navigate("#/runners");
  expect(element("dashboard-page-heading").textContent).toBe("Runners");
  expect(element("fleet").hidden).toBe(false);
  expect(html("runner-table")).toContain("ci-01");

  expect(html("runner-table")).toContain('href="#/runners/runner-1"');
  navigate("#/runners/runner-1");
  await shows("detail-content", "Technical details");
  expect(html("runner-table")).toBe("");
  expect(html("detail-content")).toContain("ci-01");
  expect(html("detail-content")).not.toContain("Runner ID");
  expect(html("detail-content")).not.toContain(">Logs<");
  expect(html("runner-actions")).toBe("");
  navigate("#/runners/gone");
  expect(html("detail-content")).toContain("Runner no longer listed");
  navigate("#/runners");
  expect(html("detail-content")).toBe("");
  expect(html("runner-table")).toContain("ci-01");

  // Legacy #/history/:tab redirects to #/analytics/:tab cleanly.
  navigate("#/history/jobs");
  expect(window.location.hash).toBe("#/analytics/jobs");
});

test("Settings recovers fleet-dependent panels on its own when /v1/fleet comes back, while unauthenticated or failed sessions hide nav", async () => {
  // 1. Signed-out session hides nav and identity.
  const signedOut = openDashboard(
    "",
    {
      "/v1/session": unauthenticated,
      "/v1/fleet": unauthenticated,
      "/v1/alerts": unauthenticated,
    },
    { retryDelayMs: 25 },
  );
  await waitFor(() => !signedOut.element("sign-in").hidden);
  expect(signedOut.element("dashboard-navigation").hidden).toBe(true);
  expect(signedOut.element("identity").hidden).toBe(true);
  runCleanup();

  // 2. Cold boot with /v1/session failing hides nav and identity.
  const unavailable = failure(503, { error: "session-unavailable" });
  const noSession = openDashboard(
    "",
    {
      "/v1/session": unavailable,
      "/v1/fleet": unavailable,
      "/v1/alerts": unavailable,
    },
    { retryDelayMs: 1_000 },
  );
  await noSession.notice("sign-in couldn't be checked");
  expect(noSession.element("dashboard-navigation").hidden).toBe(true);
  expect(noSession.element("identity").hidden).toBe(true);
  runCleanup();

  // 3. Limits keeps its editor during a fleet outage. Maintenance recovers separately.
  let fleetAvailable = false;
  const { element, html, navigate, shows } = openDashboard(
    "#/settings/limits",
    {
      "/v1/fleet": () => (fleetAvailable ? healthyFleet : fleetUnavailable()),
      "/v1/policies/fleet": fleetPolicy,
    },
    { retryDelayMs: 25 },
  );

  await waitFor(
    () =>
      element("notice").textContent.includes(
        "Runner status is still loading. Retrying…",
      ) && html("fleet-capacity").includes("Save fleet capacity"),
  );
  expect(element("dashboard-navigation").hidden).toBe(false);
  expect(element("identity").hidden).toBe(false);
  expect(html("settings-menu")).toContain("API usage");
  expect(html("dashboard-page-intro")).not.toContain("Linux AMD64");
  expect(element("fleet-maintenance").hidden).toBe(true);

  fleetAvailable = true;
  await waitFor(
    () =>
      element("notice").textContent === "" &&
      html("settings-content").includes("Fleet limits weren’t reported"),
  );
  expect(html("fleet-maintenance")).toBe("");
  navigate("#/settings/maintenance");
  await shows("fleet-maintenance", "Fleet maintenance");
  expect(html("fleet-capacity")).toBe("");
  expect(element("fleet-maintenance").hidden).toBe(false);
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
  let reads = 0;
  let offline = false;
  const { handler, html, navigate, shows } = openDashboard("#/usage/history", {
    "/v1/usage?history=1": () => {
      if (++reads === 1) throw new DOMException("", "TimeoutError");
      if (offline) throw new TypeError("private network details");
      return { months: [], series: [] };
    },
  });
  const page = () => html("usage");
  const ready = () => page().includes("No usage recorded");
  await waitFor(ready);
  expect(reads).toBe(2);

  navigate("#/costs/budgets");
  await shows("usage", "Budgets failed to refresh.");
  expect(page()).toContain("HTTP 404");

  offline = true;
  queries.removeQueries({ queryKey: ["manager-usage", "history"] });
  navigate("#/usage/history");
  await shows("usage", "Cost history failed to refresh.");
  expect(reads).toBe(4);
  expect(page()).toContain("Network error");
  expect(page()).not.toContain("private network details");
  const retry = handler(
    "usage",
    "onAction",
    (el) => el.props.actionLabel === "Retry",
  );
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
  const usageRequests: string[] = [];
  const readUsage = (url: string) => {
    usageRequests.push(url);
    const params = new URLSearchParams(url.split("?")[1]);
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
      return {
        source: "unverified",
        series: [{ at: prior.peakAt, count: prior.peak }],
        months: [{ ...prior, pools: [{ ...prior, poolId: poolFilter }] }],
      };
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
    return {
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
    };
  };
  const routes = {
    "/v1/fleet": fleetOf(poolA, {
      ...poolA,
      id: "pool-b",
      name: "Linux ARM64",
      queue: "ci-arm",
      region: "SG",
    }),
    "/v1/usage": readUsage,
    "/v1/budgets": {
      period: { start, end },
      budgets: [
        usageBudget(100_000_000),
        usageBudget(50_000_000, "pool-a"),
        usageBudget(30_000_000, "pool-b"),
      ],
    },
  };

  // Legacy bookmarks open the standalone editor without fetching monthly costs.
  const { element, find, handler, html, navigate, refresh, shows } =
    openDashboard("#/usage/budgets", routes, { retryDelayMs: 1_000 });

  await shows("usage", "Fleet (every pool)");
  const budgetsHtml = html("usage");
  expect(window.location.hash).toBe("#/costs/budgets");
  expect(budgetsHtml).toContain("Monthly budgets");
  expect(budgetsHtml).toContain("Pool pool-a");
  expect(budgetsHtml).toContain("Pool pool-b");
  expect(budgetsHtml).not.toContain("Month (UTC)");
  expect(budgetsHtml).not.toContain("Export");
  expect(budgetsHtml).not.toContain('role="tablist"');
  expect(usageRequests).toHaveLength(0);
  navigate("#/usage/overview");
  await shows("usage", "Projected month");
  expect(html("usage")).toContain('href="#/costs/budgets"');
  expect(html("usage")).toContain("Month (UTC)");
  const headingFocusBefore = element("dashboard-page-heading").focusCalls;
  const fetchesBeforeTabSwitch = usageRequests.length;
  navigate("#/usage/by-pool");
  expect(element("dashboard-page-heading").focusCalls).toBe(headingFocusBefore);
  expect(usageRequests.length).toBe(fetchesBeforeTabSwitch);
  const byPoolHtml = html("usage");
  expect(byPoolHtml).toContain('href="#/usage/by-pool" aria-selected="true"');
  expect(byPoolHtml).not.toContain("Monthly budgets");
  expect(byPoolHtml).toContain("pool-a");
  expect(byPoolHtml).toContain("pool-b");

  // 3. Changing the shared Pool filter on By pool applies across By region and Budgets tabs.
  const selectPool = handler(
    "usage",
    "onChange",
    (el) => el.props.id === "usage-pool",
  );
  selectPool({ target: { value: "pool-a" } });

  await waitFor(
    () =>
      usageRequests.some((url) => url.includes("pool=pool-a")) &&
      html("usage").includes(">pool-a</td>"),
  );
  expect(html("usage")).not.toContain(">pool-b</td>");

  navigate("#/usage/by-region");
  const filteredRegionsHtml = html("usage");
  expect(filteredRegionsHtml).toMatch(
    /id="usage-tab-by-region" role="tab"[^>]*href="#\/usage\/by-region" aria-selected="true"/,
  );
  expect(filteredRegionsHtml).toContain(
    'id="usage-panel-by-region" aria-labelledby="usage-tab-by-region">',
  );
  expect(filteredRegionsHtml).toContain(">DE</td>");
  expect(filteredRegionsHtml).not.toContain(">SG</td>");

  navigate("#/usage/budgets");
  await shows("usage", "Fleet (every pool)");
  const filteredBudgetsHtml = html("usage");
  expect(filteredBudgetsHtml).toContain("Fleet (every pool)");
  expect(filteredBudgetsHtml).toContain("Pool pool-a");
  expect(filteredBudgetsHtml).not.toContain("Pool pool-b");

  // Returning from prices must not expose stale budgets or export a prior total.
  const beforePrices = usageRequests.length;
  const filteredMonth = usageRequests.at(-1);
  if (!filteredMonth) throw new Error("Expected a filtered monthly request");
  navigate("#/settings/bunny");
  const pricesSaved = handler("settings-content", "onPricesSaved");
  navigate("#/usage/budgets");
  expect(html("usage")).not.toContain("Fleet (every pool)");
  pricesSaved();
  await shows("usage", "Fleet (every pool)");
  expect(html("usage")).not.toContain("Pool pool-b");
  expect(usageRequests.slice(beforePrices)).toEqual([]);
  navigate("#/usage/overview");
  const exportButton = () =>
    find("usage", (el) => el.props.label === "Export costs as JSON");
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
  navigate("#/usage/history");
  navigate("#/fleet");
  navigate("#/usage/history");
  await queries.cancelQueries({ queryKey: ["manager-usage", "history"] });
  await shows("usage", "Peak 3");
  expect(html("usage")).not.toContain("failed to refresh");
  expect(usageRequests.at(-1)).toBe("/v1/usage?history=1&pool=pool-a");
  expect(html("usage")).toContain("Export usage history as CSV");
  expect(html("usage")).not.toContain("Month (UTC)<select");
  const openMonth = (month: string) =>
    handler("usage", "open", (el) => !!el.props.data)(month);
  openMonth("2026-11");
  await waitFor(
    () => usageRequests.at(-1) === "/v1/usage?month=2026-11&pool=pool-a",
  );
  expect(window.location.hash).toBe("#/usage/overview");

  // Refreshing Overview must also invalidate the recent History query.
  await waitFor(() => exportButton()?.props.disabled === false);
  const beforeRefresh = usageRequests.length;
  refresh();
  await waitFor(() => usageRequests.length > beforeRefresh);
  navigate("#/usage/history");
  await shows("usage", "Peak 3");
  expect(
    usageRequests.filter((url) => url === "/v1/usage?history=1&pool=pool-a"),
  ).toHaveLength(4);
  const tail = new Date(Date.now() - 400 * 86_400_000)
    .toISOString()
    .slice(0, 7);
  openMonth(tail);
  await waitFor(
    () =>
      usageRequests.at(-1) === `/v1/usage?month=${tail}&history=1&pool=pool-a`,
  );
  expect(html("usage")).toContain(tail + " · History");

  // Navigating away from Usage (and between non-Usage hashes) still focuses the page heading.
  const heading = element("dashboard-page-heading");
  const headingFocusBeforeActivity = heading.focusCalls;
  navigate("#/activity");
  expect(heading.focusCalls).toBe(headingFocusBeforeActivity + 1);
  navigate("#/activity/evt-1");
  expect(heading.focusCalls).toBe(headingFocusBeforeActivity + 2);

  // 4. Reloading on #/usage/by-region restores the selected tab from the URL.
  navigate("#/usage/by-region");
  const persistedHash = window.location.hash;
  expect(persistedHash).toBe("#/usage/by-region");
  runCleanup();

  const reloaded = openDashboard(persistedHash, routes, {
    retryDelayMs: 1_000,
  });

  await reloaded.shows(
    "usage",
    'id="usage-panel-by-region" aria-labelledby="usage-tab-by-region">',
  );
  expect(reloaded.html("usage")).toMatch(
    /id="usage-tab-by-region" role="tab"[^>]*href="#\/usage\/by-region" aria-selected="true"/,
  );
  expect(reloaded.html("usage")).toContain("Export CSV");
  expect(reloaded.html("usage")).toContain("Export JSON");
});

test("Alerts stays live while Activity log alone shows events and exports", async () => {
  let reads = 0;
  let openCount = 1;
  const { element, html, navigate, refresh, shows } = openDashboard(
    "#/alerts",
    {
      "/v1/alerts": () => ({ alerts: [], openCount }),
      "/v1/activity": () => {
        reads++;
        const event = { kind: "settings", poolId: null, at: null };
        return {
          activity: [
            {
              ...event,
              actor: "github:123",
              action: "power-on",
              poolId: "new",
              at: 0,
            },
            { ...event, actor: "github:456", action: "schedule" },
          ],
        };
      },
    },
  );
  await shows("alerts", "No open alerts");
  expect(reads).toBe(0);
  expect(html("dashboard-page-intro")).toContain('href="#/activity/log"');
  navigate("#/activity/log");
  await shows("activity", "Export activity as CSV");
  const log = html("activity");
  expect(element("alerts").hidden).toBe(true);
  expect(html("alerts")).toBe("");
  expect(log).toContain("Export activity as JSON");
  expect(log).toContain('href="#/pools/%6Eew"');
  expect(log).toContain("View details");
  expect(log).toContain("omitted some event times");
  expect(log.match(/<time /g)).toHaveLength(1);
  for (const title of ["Time", "Event", "Pool", "Details"])
    expect(log).toContain(`>${title}</th>`);
  openCount = 2;
  refresh();
  await shows("fleet-update", "2 open alerts");
  expect(element("alerts").hidden).toBe(true);
  navigate("#/activity");
  expect(html("activity")).toBe("");
  expect(element("alerts").hidden).toBe(false);
});

test("header and nav alert badges count only open unacknowledged non-info alerts and update after acknowledge and dismiss", async () => {
  const sentMutations: object[] = [];
  const seenAt = 1_800_000_000_000;
  const poolAlert = (alert: object): object => ({
    severity: "warning",
    status: "open",
    count: 1,
    firstSeenAt: seenAt,
    lastSeenAt: seenAt,
    acknowledgedBy: null,
    acknowledgedAt: null,
    resolvedAt: null,
    ...alert,
  });
  const failing = poolAlert({
    key: "pod-failing:pool-a:pod-1",
    kind: "pod-failing",
    severity: "critical",
    message: "ci-01's pod is failed.",
    count: 2,
    lastSeenAt: seenAt + 60_000,
    poolId: "pool-a",
    poolName: "Linux AMD64",
    runnerName: "ci-01",
    link: "#/pools/pool-a",
  });
  const others = [
    poolAlert({
      key: "scaling-paused:pool-off",
      kind: "scaling-paused",
      severity: "info",
      message:
        "Automatic scaling for Stopped Pool is paused because no scaling policy is saved.",
      poolId: "pool-off",
      poolName: "Stopped Pool",
      link: "#/pools/pool-off",
    }),
    poolAlert({
      key: "budget-warning:fleet",
      kind: "budget-warning",
      status: "acknowledged",
      message: "The fleet budget has passed its warning level.",
      acknowledgedBy: "alice",
      acknowledgedAt: seenAt + 30_000,
      link: "#/usage/budgets",
    }),
  ];
  let alerts = {
    access: healthyFleet.access,
    alerts: [failing, ...others],
    resolved: [
      poolAlert({
        key: "provider-stale:pool-a",
        kind: "provider-stale",
        status: "resolved",
        message: "Pool Linux AMD64's observations are out of date.",
        firstSeenAt: seenAt - 1_000_000,
        lastSeenAt: seenAt - 1_000_000,
        resolvedAt: seenAt - 400_000,
        poolId: "pool-a",
        poolName: "Linux AMD64",
        link: "#/pools/pool-a",
      }),
    ],
    openCount: 1,
    criticalOpenCount: 1,
    counts: { open: 1, acknowledged: 1, resolved: 1, info: 1 },
  };
  const { handler, html } = openDashboard(
    "#/activity",
    {
      "/v1/activity": { access: healthyFleet.access, activity: [] },
      "/v1/alerts": () => alerts,
      "/v1/alerts/acknowledge": (url, init) => {
        sentMutations.push({
          url,
          method: init?.method,
          csrf: new Headers(init?.headers).get("X-CSRF-Token"),
          body: JSON.parse(String(init?.body)),
        });
        const acknowledged = {
          ...failing,
          status: "acknowledged",
          acknowledgedBy: "alice",
          acknowledgedAt: seenAt + 120_000,
        };
        return (alerts = {
          ...alerts,
          alerts: [acknowledged, ...others],
          openCount: 0,
          criticalOpenCount: 0,
          counts: { open: 0, acknowledged: 2, resolved: 1, info: 1 },
        });
      },
    },
    { retryDelayMs: 1_000 },
  );

  // Only the 1 open critical alert counts in the nav and header (info, acknowledged, and resolved excluded).
  await waitFor(
    () =>
      html("alerts").includes("ci-01&#x27;s pod is failed.") &&
      html("dashboard-navigation").includes("1 open alert") &&
      html("fleet-update").includes("1 open alert"),
  );
  const header = html("fleet-update");
  expect(header.match(/href="#\/activity"/g)).toHaveLength(2);
  expect(header.match(/data-tone="critical"/g)).toHaveLength(2);
  expect(header).toContain("Critical");
  expect(header).toContain('aria-label="1 open alert (1 critical)"');
  expect(header).toContain(">1 open alert</span>");
  expect(header).not.toContain("Runners working");
  expect(html("alerts")).toContain("Open 1 · 1 info");
  expect(html("alerts")).toContain("×2");

  // Acknowledge the open alert via the panel's onUpdated callback (after sendAlertMutation) -> the count and fleet health change immediately.
  const onUpdated = handler("alerts", "onUpdated");
  const ackRes = await globalThis.fetch("/v1/alerts/acknowledge", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": adminSession.csrfToken,
    },
    body: JSON.stringify({ keys: ["pod-failing:pool-a:pod-1"] }),
  });
  expect(ackRes.status).toBe(200);
  onUpdated(await ackRes.json());

  await waitFor(
    () =>
      sentMutations.length === 1 &&
      html("fleet-update").includes("0 open alerts") &&
      !html("dashboard-navigation").includes('data-slot="status-badge"'),
  );
  expect(html("fleet-update")).toContain("Healthy");
  expect(html("fleet-update")).not.toContain("1 critical");
  expect(html("alerts")).toContain("Open 0 · 1 info");
  expect(html("alerts")).toContain("Acknowledged 2");
  expect(sentMutations[0]).toEqual({
    url: "/v1/alerts/acknowledge",
    method: "POST",
    csrf: "csrf-token",
    body: { keys: ["pod-failing:pool-a:pod-1"] },
  });
});

test("fleet heartbeats cannot clear a failed alert stream until its snapshot returns", async () => {
  const stream = new EventTarget();
  const alerts = Promise.withResolvers<Response>();
  const { html, shows } = openDashboard(
    "#/fleet",
    { "/v1/alerts": () => alerts.promise },
    { stream },
  );
  const header = () => html("fleet-update");
  await shows("fleet-update", "Checking alerts");
  expect(header()).not.toContain("Healthy");
  expect(header()).not.toContain("Attention");
  expect(header()).toContain('aria-label="Fleet health Checking');
  expect(header().match(/data-tone="inactive"/g)).toHaveLength(2);
  alerts.resolve(new Response(null, { status: 503 }));
  await shows("fleet-update", "Alerts failed to load");
  expect(header()).toContain("Attention");
  const snapshot = JSON.stringify({ access: healthyFleet.access, alerts: [] });
  stream.dispatchEvent(new MessageEvent("alerts", { data: snapshot }));
  expect(header()).toContain("Healthy");
  stream.dispatchEvent(new Event("alerts-unavailable"));
  stream.dispatchEvent(new Event("heartbeat"));
  expect(header()).toContain("Attention");
  expect(header()).toContain("0 open alerts at last check");
  expect(html("dashboard-page-intro")).toMatch(
    /href="#\/activity"[^>]*>Couldn’t refresh alerts\. Check Alerts\.<\/a>/,
  );
  stream.dispatchEvent(new MessageEvent("alerts", { data: snapshot }));
  expect(header()).toContain("Healthy");
  expect(header()).not.toContain("at last check");
  expect(html("dashboard-page-intro")).not.toContain("Couldn’t refresh alerts");
});

test("a delayed alert mutation cannot overwrite counts after pool access changes", async () => {
  let access = healthyFleet.access;
  const { handler, html, idle, refresh, shows } = openDashboard("#/activity", {
    "/v1/session": () => ({ ...adminSession, ...access }),
    "/v1/fleet": () => ({ ...healthyFleet, access }),
    "/v1/activity": () => ({ access, activity: [] }),
    "/v1/alerts": () => ({
      access,
      alerts: [],
      openCount: access.pools === "*" ? 2 : 0,
    }),
  });
  await shows("fleet-update", "2 open alerts");
  const onUpdated = handler("alerts", "onUpdated");
  access = { ...access, pools: ["pool-a"] };
  refresh();
  await waitFor(() => html("fleet-update").includes("0 open alerts") && idle());
  onUpdated({ alerts: [], openCount: 1 });
  expect(html("fleet-update")).toContain("0 open alerts");
});

test("the global Refresh reloads Users, Jobs history, build jobs and unrouted GitHub jobs now that they have no page refresh buttons", async () => {
  const { access } = healthyFleet;
  const { element, navigate, refresh } = openDashboard("#/users", {
    "/v1/activity": { access, activity: [] },
    "/v1/alerts": { access, alerts: [] },
  });
  await waitFor(() => element("refresh").hidden === false);
  const invalidate = spyOn(queries, "invalidateQueries");
  cleanup.push(() => invalidate.mockRestore());
  const refreshed = () =>
    invalidate.mock.calls.map(([filters]) => filters?.queryKey);
  refresh();
  expect(refreshed()).toContainEqual(["access"]);
  expect(refreshed()).not.toContainEqual(["job-history"]);
  expect(refreshed()).not.toContainEqual(["build-jobs"]);
  expect(refreshed()).not.toContainEqual(["github-unrouted"]);
  navigate("#/jobs/history");
  refresh();
  expect(refreshed()).toContainEqual(["job-history"]);
  expect(refreshed()).toContainEqual(["build-jobs"]);
  expect(refreshed()).toContainEqual(["github-unrouted"]);
  navigate("#/runners/runner-1");
  refresh();
  expect(refreshed()).not.toContainEqual(["manager-history"]);
  navigate("#/runners/runner-1/history");
  refresh();
  expect(refreshed()).toContainEqual(["manager-history"]);
});

test("Analytics tabs persist in the URL across reloads, keep focus on tab switches, collapse Filters by default, and place Job health and Custom metric inside Resources", async () => {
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
  const readAnalytics = (url: string) => {
    const params = new URLSearchParams(url.split("?")[1]);
    if (params.get("options") === "1") {
      return {
        pool: [{ id: "pool-a", label: "Linux AMD64" }],
        runner: [],
        region: [{ id: "DE", label: "DE" }],
        release: [],
      };
    }
    if (params.get("summary") === "1") {
      return {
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
      };
    }
    if (params.get("containers") === "1") {
      return {
        observedRunnerHours: 3,
        lifetimeCounts: [1, 0, 0, 0, 0],
        containersList: [],
        moreContainers: false,
      };
    }
    if (params.has("metric")) return sampleSeries;
    const metrics = (params.get("metrics") ?? "").split(",").filter(Boolean);
    const reports = Object.fromEntries(metrics.map((m) => [m, sampleSeries]));
    return { reports, seriesLimited: [], events: [], moreEvents: false };
  };
  const routes = {
    "/v1/alerts": {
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
    },
    "/v1/analytics": readAnalytics,
  };
  const { element, html, navigate, shows } = openDashboard(
    "#/analytics/resources",
    routes,
    { retryDelayMs: 1_000 },
  );

  // 1. Direct load on #/analytics/resources activates Resources tab with Job health + Custom metric sections and collapsed Filters.
  await shows("history", 'id="analytics-tab-resources"');
  const resourcesHtml = html("history");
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
  const headingFocusBefore = element("dashboard-page-heading").focusCalls;
  navigate("#/analytics/overview");
  expect(element("dashboard-page-heading").focusCalls).toBe(headingFocusBefore);
  const overviewHtml = html("history");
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
  navigate("#/analytics/regions");
  const regionsHtml = html("history");
  expect(regionsHtml).toContain('id="analytics-panel-regions"');
  expect(regionsHtml).toContain(
    '<a href="#/usage/by-region">Compare regional prices in Costs →</a>',
  );

  // 3. Reloading on #/analytics/jobs restores the Jobs tab from the URL hash.
  navigate("#/analytics/jobs");
  const persistedHash = window.location.hash;
  expect(persistedHash).toBe("#/analytics/jobs");
  runCleanup();

  const reloaded = openDashboard(persistedHash, routes, {
    retryDelayMs: 1_000,
  });

  await reloaded.shows("history", 'id="analytics-panel-jobs"');
  expect(reloaded.html("history")).toMatch(
    /id="analytics-tab-jobs" role="tab"[^>]*href="#\/analytics\/jobs" aria-selected="true"/,
  );
});

type FleetLoadError = Partial<Parameters<typeof describeFleetLoadError>[0]>;
const configuration = expect.stringContaining(
  "BUILDKITE_ORG and BUILDKITE_API_TOKEN",
);
const loadErrors: [
  FleetLoadError,
  message: string,
  tone: "error" | "loading" | "warning",
  retry?: boolean,
][] = [
  [
    { reason: "store-timeout" },
    "MagicKites' database didn't answer in time. Retrying…",
    "warning",
  ],
  [
    { reason: "store-unavailable" },
    "MagicKites' database is temporarily unavailable. Retrying…",
    "warning",
  ],
  [
    { reason: "provider-auth" },
    "A Bunny or Buildkite API token was rejected. Check MagicKites' configured credentials.",
    "error",
  ],
  [
    { reason: "rate-limited" },
    "A Bunny or Buildkite API rate limit was reached. Retrying shortly…",
    "warning",
  ],
  [{ reason: "buildkite-configuration-required" }, configuration, "error"],
  [
    { reason: "buildkite-configuration-required", target: "session" },
    configuration,
    "error",
  ],
  [
    { reason: "startup-migration-failed", target: "session" },
    expect.stringContaining("database migration failed"),
    "error",
  ],
  [{ reason: "starting" }, "MagicKites is starting up. Retrying…", "loading"],
  [
    { reason: "budget" },
    "Runner status is still loading. Retrying…",
    "loading",
  ],
  [
    { reason: "internal" },
    "Runner status couldn't load because MagicKites hit an unexpected error. Use Refresh to try again.",
    "error",
  ],
  [
    { reason: "internal", hasExistingFleet: true },
    "Live refresh failed because MagicKites hit an unexpected error. Showing last known runner status.",
    "error",
  ],
  [
    { kind: "timeout" },
    "MagicKites didn't respond in time. Retrying…",
    "warning",
  ],
  [{ kind: "network" }, "MagicKites didn't respond. Retrying…", "warning"],
  [{ kind: "parse" }, expect.any(String), "error", false],
  [
    { kind: "render", hasExistingFleet: true },
    expect.any(String),
    "error",
    false,
  ],
];
test.each(loadErrors)(
  "describeFleetLoadError maps %j to a plain-language banner",
  (error, message, tone, retry = true) => {
    const { kind = "http" } = error;
    expect(
      describeFleetLoadError({
        kind,
        target: "fleet",
        hasExistingFleet: false,
        ...(error.reason ? { status: 503 } : {}),
        ...error,
      }),
    ).toEqual({ message, tone, retry });
  },
);

test("clicking Refresh aborts an in-flight stalled Fleet request and restarts immediately", async () => {
  let fleetAttempts = 0;
  let firstAborted = false;
  const firstStarted = Promise.withResolvers<void>();
  const { element, refresh, shows } = openDashboard(
    "",
    {
      "/v1/fleet": (_url, init) => {
        if (++fleetAttempts > 1) return healthyFleet;
        firstStarted.resolve();
        return new Promise((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              firstAborted = true;
              reject(init.signal?.reason ?? new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    },
    { retryDelayMs: 5_000 },
  );

  // Wait until session loaded and the first /v1/fleet request is hanging in flight.
  await firstStarted.promise;
  await waitFor(() => !element("refresh").hidden);

  // Clicking Refresh must abort the stalled request and immediately start a second one that succeeds.
  refresh();
  await shows("totals", "Active runners");
  expect(firstAborted).toBe(true);
  expect(fleetAttempts).toBe(2);
  expect(element("notice").textContent).toBe("");
});

test("malformed /v1/fleet response shows an error banner, logs to console, and does not silently retry", async () => {
  let fleetCalls = 0;
  const logged = spyOn(console, "error").mockImplementation(() => {});
  cleanup.push(() => logged.mockRestore());
  const { element } = openDashboard(
    "",
    {
      "/v1/alerts": undefined,
      "/v1/fleet": () => {
        fleetCalls++;
        return new Response("{not valid json", {
          headers: { "Content-Type": "application/json" },
        });
      },
    },
    { retryDelayMs: 20 },
  );

  await waitFor(() => element("notice").dataset.tone === "error");
  expect(element("notice").textContent).toContain(
    "couldn't read MagicKites' response",
  );
  expect(logged).toHaveBeenCalled();
  // Sidebar remains usable and no silent auto-retry occurs.
  expect(element("dashboard-navigation").hidden).toBe(false);
  await Bun.sleep(80);
  expect(fleetCalls).toBe(1);
});

test("fleet-access-changed triggers an immediate re-read, and pool provider auth warnings display visibly", async () => {
  let fleetCalls = 0;
  const { element, html } = openDashboard(
    "#/pools",
    {
      // Mismatched access triggers immediate re-read without waiting for retryDelayMs.
      "/v1/fleet": () =>
        ++fleetCalls === 1
          ? {
              ...healthyFleet,
              access: { githubUserId: 1234, pools: ["pool-a"] },
            }
          : fleetOf({
              ...poolA,
              providerAuthErrors: [{ provider: "buildkite", status: 401 }],
            }),
    },
    // Huge retryDelayMs ensures only an immediate (0ms) re-read can complete quickly.
    { retryDelayMs: 60_000 },
  );

  await waitFor(
    () =>
      fleetCalls === 2 &&
      element("notice").textContent.includes("Buildkite API token rejected"),
  );
  expect(element("notice").dataset.tone).toBe("error");
  expect(html("dashboard-page-intro")).toContain(
    "Buildkite API token rejected",
  );
});

test("structured 503 store-timeout renders plain-language database timeout banner and 401 from /v1/fleet shows sign-in prompt", async () => {
  let fleet = failure(503, {
    error: "fleet-unavailable",
    reason: "store-timeout",
  });
  const { element, notice } = openDashboard(
    "",
    { "/v1/alerts": undefined, "/v1/fleet": () => fleet() },
    { retryDelayMs: 25 },
  );

  await notice("database didn't answer in time");
  expect(element("dashboard-navigation").hidden).toBe(false);

  fleet = unauthenticated;
  await waitFor(() => !element("sign-in").hidden);
  expect(element("dashboard-navigation").hidden).toBe(true);
});

test("Users subpages keep the access editor bound to one session and page", async () => {
  const intro = "dashboard-page-intro";
  let csrfToken = "first";
  let installation = ["manage-users"];
  let fleet = healthyFleet;
  const { find, html, idle, navigate, refreshed, rendered } = openDashboard(
    "#/users",
    {
      "/v1/session": () => granted({ installation }, { csrfToken }),
      "/v1/fleet": () => fleet,
    },
  );
  const users = () =>
    find(
      intro,
      (el) =>
        typeof el.props.page === "string" &&
        typeof el.props.active === "function",
    );
  await waitFor(() => !!rendered.get(intro) && idle());
  expect(users()?.props.page).toBe("list");
  for (const page of [
    "list",
    "requests",
    "teams",
    "permissions",
    "audit",
    "invites",
  ]) {
    navigate("#/users/" + page);
    expect(users()?.props.page).toBe(page);
  }
  const initial = users();
  const active = initial?.props.active as () => boolean;
  expect(active()).toBe(true);
  expect(users()?.props.pools).toEqual(healthyFleet.pools);
  fleet = {
    ...healthyFleet,
    pools: [{ ...poolA, id: "replacement", name: "Replacement pool" }],
  };
  await refreshed();
  expect(users()?.props.pools).toEqual(fleet.pools);
  expect(users()?.key).toBe(initial?.key);
  csrfToken = "next";
  await refreshed();
  expect(active()).toBe(false);
  expect(users()?.key).not.toBe(initial?.key);
  const next = users()?.props.active as () => boolean;
  expect(next()).toBe(true);
  installation = [];
  await refreshed();
  expect(next()).toBe(false);
  expect(users()).toBeNull();
  expect(html(intro)).toContain("Ask an installation administrator");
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
  const { element, html, navigate, requests, shows } = openDashboard(
    "#/settings",
    {
      "/v1/session": granted(
        { pool: ["view-status", "view-policy"], installation: [] },
        { scopes: { "view-status": "*", "view-policy": ["pool-a"] } },
      ),
      "/v1/fleet": {
        ...fleetOf(poolA, { ...poolA, id: "pool-b", name: "Other pool" }),
        limits: settingsLimits,
      },
      "/v1/jobs": failure(503, {
        error: "jobs-unavailable",
        message: "Enable GraphQL access.",
      }),
    },
  );
  const content = () => html("settings-content");
  await waitFor(
    () =>
      content().includes("Installation name") &&
      requests.includes("/v1/alerts"),
  );
  const heading = element("dashboard-page-heading");
  const before = heading.focusCalls;
  expect(content()).not.toContain("Linux AMD64");
  for (const page of ["github", "domain", "maintenance", "api-usage"]) {
    navigate("#/settings/" + page);
    expect(content()).toContain("Ask an administrator");
    expect(html("settings-menu")).toContain(
      'href="#/settings/' + page + '" aria-current="page"',
    );
  }
  navigate("#/settings/bunny");
  expect(html("settings-trailing")).toContain("Pool regions");
  expect(element("settings-trailing").hidden).toBe(false);
  expect(content()).not.toContain("Add custom prices");
  navigate("#/settings/limits");
  expect(content()).toContain("Linux AMD64");
  expect(content()).not.toContain("Other pool");
  expect(content()).not.toContain("Save fleet capacity");
  expect(html("fleet-capacity")).toBe("");
  expect(html("fleet-maintenance")).toBe("");
  expect(heading.focusCalls).toBe(before);
  navigate("#/settings/buildkite");
  await shows("settings-content", "Enable GraphQL");
  expect(content()).not.toContain("Queues connected");
  expect(requests).not.toContain("/v1/policies/fleet");
  expect(requests).not.toContain("/v1/setup/pool-options");
});

test("Bunny sign-in renewal resets price edits but keeps Costs fresh for the same account", async () => {
  let csrfToken = "initial-sign-in";
  let historyReads = 0;
  const { find, handler, html, idle, navigate, refreshed } = openDashboard(
    "#/settings/bunny",
    {
      "/v1/session": () => ({ ...adminSession, csrfToken }),
      "/v1/usage?history=1": () => {
        historyReads++;
        return { months: [], series: [] };
      },
    },
  );
  const settings = () =>
    find("settings-content", (el) => el.type === SettingsContent);
  await waitFor(() => !!settings() && idle());
  const initialKey = settings()?.key;
  const saved = handler("settings-content", "onPricesSaved");
  expect(initialKey).not.toContain(csrfToken);
  csrfToken = "replacement-sign-in";
  await refreshed();
  expect(settings()?.key).not.toBe(initialKey);
  expect(settings()?.key).not.toContain(csrfToken);
  navigate("#/usage/history");
  const historyReady = () => html("usage").includes("No usage recorded");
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

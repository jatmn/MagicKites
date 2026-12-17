import { afterEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GitHubGrants } from "../manager/auth/grants.ts";
import { createFleetRoutes } from "../manager/fleet/routes.ts";
import { createOperationRoutes } from "../manager/server/operations.ts";
import { createPool } from "../../packages/control/store/operations.ts";
import { SqliteControlStore } from "../../packages/control/store/sqlite.ts";
import { queries } from "./queries.ts";
import { PoolDirectory } from "./dashboard-pages.tsx";
import type { FleetResponse, Pool } from "./fleet-model.ts";
import {
  PoolPowerSwitch,
  PoolsPanel,
  powerChangeMessage,
  type PoolWithPower,
  type PowerControls,
} from "./fleet-view.tsx";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

function findAll(
  node: ReactNode,
  match: (element: ReactElement<Record<string, unknown>>) => boolean,
  found: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, match, found);
    return found;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return found;
  if (match(node)) found.push(node);
  if (typeof node.type === "function") {
    findAll(
      (node.type as (props: unknown) => ReactNode)(node.props),
      match,
      found,
    );
    return found;
  }
  return findAll(node.props.children as ReactNode, match, found);
}

async function samplePools(): Promise<[Pool, Pool, Pool, Pool]> {
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () => [
      {
        id: "pool-on",
        revision: 2,
        name: "Linux On",
        queue: "ci-on",
        region: "DE",
        inFlight: 1,
        desired: 1,
        lastObservedAt: null,
        queueAgents: [],
        current: { runners: [] },
        power: { off: false, remaining: 0 },
      },
      {
        id: "pool-off",
        revision: 4,
        name: "Linux Off",
        queue: "ci-off",
        region: "NY",
        inFlight: 0,
        desired: 0,
        lastObservedAt: null,
        queueAgents: [],
        current: { runners: [] },
        power: { off: true, remaining: 0 },
      },
      {
        id: "pool-draining",
        revision: 5,
        name: "Linux Draining",
        queue: "ci-drain",
        region: "SG",
        inFlight: 2,
        desired: 0,
        lastObservedAt: null,
        queueAgents: [],
        current: { runners: [] },
        power: { off: true, remaining: 2 },
      },
      {
        id: "pool-unpowered",
        revision: 1,
        name: "Legacy Pool",
        queue: "ci-legacy",
        region: "DE",
        inFlight: 0,
        desired: 0,
        lastObservedAt: null,
        queueAgents: [],
        current: { runners: [] },
      },
    ],
  });
  const response = (await (
    await route(new Request("https://example.invalid/v1/fleet"))
  ).json()) as FleetResponse;
  return response.pools as [Pool, Pool, Pool, Pool];
}

function makeControls(overrides: Partial<PowerControls> = {}): PowerControls {
  return {
    changes: new Map(),
    allowed: () => true,
    change: () => {},
    gates: { writesEnabled: true, missingRetirementChecks: [] },
    ...overrides,
  };
}

test("Pools links one compact status row per pool with actions only on the detail page", async () => {
  const pools = await samplePools();
  const key = ["manager-releases", "pools"];
  queries.setQueryData(key, {
    pools: [
      { poolId: "pool-off", version: "0.2.0" },
      { poolId: "pool-on", version: "0.3.0" },
    ],
  });
  cleanup.push(() => queries.removeQueries({ queryKey: key }));
  const html = renderToStaticMarkup(
    <PoolDirectory
      pools={pools}
      canCreate
      canViewSettings={(pool) => pool.id === "pool-off"}
    />,
  );
  expect(html.match(/<table\b/g)).toHaveLength(1);
  expect(html.match(/<tbody\b.*?<\/tbody>/)?.[0]?.match(/<tr\b/g)).toHaveLength(
    4,
  );
  expect(
    [...html.matchAll(/<th\b[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]),
  ).toEqual([
    "Pool",
    "Status",
    "Runners",
    "Waiting",
    "CPU",
    "Memory",
    "Version",
  ]);
  expect(html).toContain('href="#/pools/pool-on"');
  expect(html).toContain('href="#/pools/new"');
  expect(html.match(/button primary/g)).toHaveLength(1);
  expect(html).toContain('aria-label="Search pools"');
  expect(html).toContain('aria-label="Filter pools by status"');
  expect(html).toMatch(/aria-label="Off \/ Shutting down"[^>]*>Off<\/button>/);
  expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
  expect(html.match(/aria-pressed="false"/g)).toHaveLength(3);
  expect(html).toContain(">Idle<");
  expect(html).toContain(">Off</span>");
  expect(html).toContain(">Shutting down</span>");
  expect(html).toContain(">0.2.0<");
  expect(html).not.toContain(">0.3.0<");
  expect(html).not.toContain('role="switch"');
  expect(html).not.toContain("Runners checked");
  expect(html).not.toContain("Settings for");
  expect(html).not.toContain("mini-metric");
  expect(html).not.toContain("ci-on");
  expect(renderToStaticMarkup(<PoolDirectory pools={[]} />)).not.toContain(
    "#/pools/new",
  );
});

test("renders one inline power switch with On, Off and Draining states on Settings and pool detail", async () => {
  const [poolOn, poolOff, poolDraining, poolUnpowered] = await samplePools();
  const controls = makeControls();

  const listHtml = renderToStaticMarkup(
    <PoolDirectory
      settings={() => {}}
      pools={[poolOn, poolOff, poolDraining, poolUnpowered]}
      power={controls}
    />,
  );

  // Settings shows each powered pool's switch inline and skips pools without power state.
  expect(listHtml.match(/role="switch"/g)).toHaveLength(3);
  // Keep empty live status regions mounted so screen readers announce the first power update.
  expect(
    listHtml.match(/class="muted pool-power-status" role="status"><\/p>/g),
  ).toHaveLength(3);
  expect(listHtml).toMatch(
    /role="switch"[^>]*aria-checked="true"[^>]*aria-label="Pool Linux On power"[^>]*data-state="on"[^>]*>.*?>On<\/span><\/button>/,
  );
  expect(listHtml).toMatch(
    /role="switch"[^>]*aria-checked="false"[^>]*aria-label="Pool Linux Off power"[^>]*data-state="off"[^>]*>.*?>Off<\/span><\/button>/,
  );
  expect(listHtml).toMatch(
    /role="switch"[^>]*aria-checked="false"[^>]*aria-label="Pool Linux Draining power \(Shutting down 2 runners\)"[^>]*data-state="draining"[^>]*>.*?>Shutting down<\/span><\/button>/,
  );

  // No separate power status labels or legacy buttons beside the switch.
  expect(listHtml).not.toContain("Turn pool off");
  expect(listHtml).not.toContain("Turn pool on");
  expect(listHtml).not.toContain("Pool on.");
  expect(listHtml).not.toContain("Pool off.");
  expect(listHtml).not.toContain("Powered off");
  expect(listHtml).not.toMatch(
    /<span class="badge[^"]*"[^>]*>(Off|Shutting down)<\/span>/,
  );

  // Detail page uses the same switch component with no separate "Pool on." / "Turn pool off" text.
  for (const [pool, state, checked, label] of [
    [poolOn, "on", "true", "On"],
    [poolOff, "off", "false", "Off"],
    [poolDraining, "draining", "false", "Shutting down"],
  ] as const) {
    const detailHtml = renderToStaticMarkup(
      <PoolsPanel
        pool={pool}
        status=""
        actions={{ deleting: new Set(), power: controls }}
      />,
    );
    expect(detailHtml.match(/role="switch"/g)).toHaveLength(1);
    expect(detailHtml).toMatch(
      new RegExp(
        `role="switch"[^>]*aria-checked="${checked}"[^>]*data-state="${state}"[^>]*>.*?>${label}<\\/span><\\/button>`,
      ),
    );
    expect(detailHtml).not.toContain("Pool on.");
    expect(detailHtml).not.toContain("Pool off.");
    expect(detailHtml).not.toContain("Turn pool off");
    expect(detailHtml).not.toContain("Turn pool on");
    expect(detailHtml).not.toMatch(
      /<span class="badge[^"]*"[^>]*>(Off|Shutting down)<\/span>/,
    );
  }

  const unpoweredDetail = renderToStaticMarkup(
    <PoolsPanel
      pool={poolUnpowered}
      status=""
      actions={{ deleting: new Set(), power: controls }}
    />,
  );
  expect(unpoweredDetail).not.toContain('role="switch"');
});

test("gates power switching by stop-pool / start-pool capabilities, null revision, and pending state", async () => {
  const [poolOn, poolOff, poolDraining] = await samplePools();

  // Read-only viewer: state stays visible in Settings & detail, switch is disabled and non-interactive.
  const viewer = makeControls({ allowed: () => false });
  const viewerList = renderToStaticMarkup(
    <PoolDirectory
      settings={() => {}}
      pools={[poolOn, poolOff, poolDraining]}
      power={viewer}
    />,
  );
  expect(viewerList.match(/data-readonly="true"/g)).toHaveLength(3);
  expect(viewerList.match(/disabled=""/g)).toHaveLength(3);
  expect(viewerList).toContain(">On</span>");
  expect(viewerList).toContain(">Off</span>");
  expect(viewerList).toContain(">Shutting down</span>");

  const viewerSwitch = findAll(
    <PoolPowerSwitch pool={poolOn} controls={viewer} />,
    (el) => el.props.role === "switch",
  )[0]!;
  expect(viewerSwitch.props.disabled).toBe(true);
  expect(viewerSwitch.props.onClick).toBeUndefined();

  // Only stop-pool: can turn On pool off, cannot turn Off or Draining pools on.
  const stopOnly = makeControls({
    allowed: (off) => !off,
    change: mock(() => {}),
  });
  const onSwitch = findAll(
    <PoolPowerSwitch pool={poolOn} controls={stopOnly} />,
    (el) => el.props.role === "switch",
  )[0]!;
  const offSwitch = findAll(
    <PoolPowerSwitch pool={poolOff} controls={stopOnly} />,
    (el) => el.props.role === "switch",
  )[0]!;
  const drainSwitch = findAll(
    <PoolPowerSwitch pool={poolDraining} controls={stopOnly} />,
    (el) => el.props.role === "switch",
  )[0]!;
  expect(onSwitch.props.disabled).toBe(false);
  expect(offSwitch.props.disabled).toBe(true);
  expect(drainSwitch.props.disabled).toBe(true);
  (onSwitch.props.onClick as () => void)();
  expect(stopOnly.change).toHaveBeenCalledWith(poolOn, false, poolOn.revision);

  // Only start-pool: can turn Off or Draining pool on, cannot turn On pool off.
  const startOnly = makeControls({
    allowed: (off) => off,
    change: mock(() => {}),
  });
  const startOnSwitch = findAll(
    <PoolPowerSwitch pool={poolOn} controls={startOnly} />,
    (el) => el.props.role === "switch",
  )[0]!;
  const startDrainSwitch = findAll(
    <PoolPowerSwitch pool={poolDraining} controls={startOnly} />,
    (el) => el.props.role === "switch",
  )[0]!;
  expect(startOnSwitch.props.disabled).toBe(true);
  expect(startDrainSwitch.props.disabled).toBe(false);
  (startDrainSwitch.props.onClick as () => void)();
  expect(startOnly.change).toHaveBeenCalledWith(
    poolDraining,
    true,
    poolDraining.revision,
  );

  // Null revision disables the switch even when capabilities allow it.
  const noRevision: PoolWithPower = { ...poolOn, revision: null };
  const noRevSwitch = findAll(
    <PoolPowerSwitch pool={noRevision} controls={makeControls()} />,
    (el) => el.props.role === "switch",
  )[0]!;
  expect(noRevSwitch.props.disabled).toBe(true);
  expect(noRevSwitch.props.onClick).toBeUndefined();

  // Pending in-flight state disables the switch, marks aria-busy, and renders the status message in both views.
  const pendingControls = makeControls({
    changes: new Map([
      [poolOn.id, { pending: true, message: "Turning pool off…" }],
    ]),
  });
  const pendingSwitch = findAll(
    <PoolPowerSwitch pool={poolOn} controls={pendingControls} />,
    (el) => el.props.role === "switch",
  )[0]!;
  expect(pendingSwitch.props.disabled).toBe(true);
  expect(pendingSwitch.props["aria-busy"]).toBe(true);
  expect(pendingSwitch.props["data-pending"]).toBe("true");
  expect(pendingSwitch.props.onClick).toBeUndefined();

  const pendingListHtml = renderToStaticMarkup(
    <PoolDirectory
      settings={() => {}}
      pools={[poolOn]}
      power={pendingControls}
    />,
  );
  expect(pendingListHtml).toContain('aria-busy="true"');
  expect(pendingListHtml).toContain('role="status">Turning pool off…</p>');

  const pendingDetailHtml = renderToStaticMarkup(
    <PoolsPanel
      pool={poolOn}
      status=""
      actions={{ deleting: new Set(), power: pendingControls }}
    />,
  );
  expect(pendingDetailHtml).toContain('aria-busy="true"');
  expect(pendingDetailHtml).toContain('role="status">Turning pool off…</p>');
});

test("shows the draining blocked note when provider writes are off or retirement checks are missing in both views", async () => {
  const [poolOn, poolOff, poolDraining] = await samplePools();
  const writesOff = makeControls({
    allowed: () => false,
    gates: { writesEnabled: false, missingRetirementChecks: [] },
  });
  const writesOffMsg =
    "Runners will shut down once changes to Bunny are turned on.";

  // Shown for a shutting-down pool in both Settings and pool detail page (even for read-only users).
  const drainingList = renderToStaticMarkup(
    <PoolDirectory
      settings={() => {}}
      pools={[poolOn, poolOff, poolDraining]}
      power={writesOff}
    />,
  );
  expect(drainingList.match(new RegExp(writesOffMsg, "g"))).toHaveLength(1);

  const drainingDetail = renderToStaticMarkup(
    <PoolsPanel
      pool={poolDraining}
      status=""
      actions={{ deleting: new Set(), power: writesOff }}
    />,
  );
  expect(drainingDetail).toContain(`data-tone="warning">${writesOffMsg}</p>`);

  // Not shown when the pool is On or already Off with zero remaining runners.
  expect(
    renderToStaticMarkup(
      <PoolDirectory
        settings={() => {}}
        pools={[poolOn, poolOff]}
        power={writesOff}
      />,
    ),
  ).not.toContain(writesOffMsg);
  expect(
    renderToStaticMarkup(
      <PoolsPanel
        pool={poolOff}
        status=""
        actions={{ deleting: new Set(), power: writesOff }}
      />,
    ),
  ).not.toContain(writesOffMsg);

  // Also shows missing safety checks warning when writes are enabled.
  const unverified = makeControls({
    gates: { writesEnabled: true, missingRetirementChecks: ["pool-draining"] },
  });
  const unverifiedMsg =
    "The safety checks before removing runners need to pass before this pool can shut down.";
  expect(
    renderToStaticMarkup(
      <PoolDirectory
        settings={() => {}}
        pools={[poolDraining]}
        power={unverified}
      />,
    ),
  ).toContain(unverifiedMsg);
  expect(
    renderToStaticMarkup(
      <PoolsPanel
        pool={poolDraining}
        status=""
        actions={{ deleting: new Set(), power: unverified }}
      />,
    ),
  ).toContain(unverifiedMsg);
});

test("toggling the switch sends PUT /v1/pools/{id}/power through the manager operation route", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pool-power-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SqliteControlStore(
    join(directory, "store.sqlite"),
    undefined,
    { synchronous: "OFF" },
  );
  cleanup.push(() => store.close());
  store.applyMigrations(store.claimLease("pool-power-test", 60_000)!);
  await createPool(store, {
    poolId: "pool-a",
    orgSlug: "org",
    clusterId: "cluster",
    queueId: "queue",
    queueKey: "ci-linux",
    region: "DE",
    registryId: "1",
    namePattern: "ci-%02d",
    encryptedAgentToken: new Uint8Array([1]),
    desiredVersion: "0.2.0",
    image: {
      namespace: "jatmn",
      name: "runner",
      digest: `sha256:${"b".repeat(64)}`,
    },
    adminCeiling: 4,
    actorId: "1234",
    now: Date.now(),
    namePrefix: "ci-",
  });

  const admin = { githubUserId: 1234, login: "admin", role: "admin" } as const;
  const grants = new GitHubGrants("1234:admin:*");
  const operations = createOperationRoutes({
    readPrincipal: async () => admin,
    grants,
    store,
    writesEnabled: true,
    verified: new Set(),
    organization: "org",
    secrets: undefined as never,
    listApps: async () => [],
    preflightAgentToken: undefined as never,
    queueKey: undefined as never,
  });

  let pendingResponse: Promise<Response> | null = null;
  const controls = makeControls({
    change: (pool, off, revision) => {
      pendingResponse = operations(
        new Request(
          `https://example.invalid/v1/pools/${encodeURIComponent(pool.id)}/power`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ off: !off, revision }),
          },
        ),
      );
    },
  });

  const [template] = await samplePools();
  const initialPool: PoolWithPower = {
    ...template,
    id: "pool-a",
    name: "Pool A",
    revision: store.listPools("*")[0]!.revision,
    power: { off: false, remaining: 0 },
  };

  // Toggle off from PoolsPanel (detail page) using the shared switch.
  const panelSwitch = findAll(
    <PoolsPanel
      pool={initialPool}
      status=""
      actions={{ deleting: new Set(), power: controls }}
    />,
    (el) => el.props.role === "switch",
  )[0]!;
  (panelSwitch.props.onClick as () => void)();
  const offResponse = await pendingResponse!;
  expect(offResponse.status).toBe(202);
  expect(await powerChangeMessage(offResponse, false)).toBe(
    "Pool turned off. Follow shutdown progress here.",
  );
  expect(store.listPools("*")[0]!.powerOff).toBe(true);

  // Toggle back on from the shared PoolPowerSwitch used in Pools list rows.
  pendingResponse = null;
  const offPool: PoolWithPower = {
    ...initialPool,
    revision: store.listPools("*")[0]!.revision,
    power: { off: true, remaining: 0 },
  };
  const listSwitch = findAll(
    <PoolPowerSwitch pool={offPool} controls={controls} />,
    (el) => el.props.role === "switch",
  )[0]!;
  (listSwitch.props.onClick as () => void)();
  const onResponse = await pendingResponse!;
  expect(onResponse.status).toBe(202);
  expect(await powerChangeMessage(onResponse, true)).toBe(
    "Pool turned on. No scaling settings are saved, so no runners will start.",
  );
  expect(store.listPools("*")[0]!.powerOff).toBeUndefined();
});

import { afterEach, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { queries } from "./queries.ts";
import { PoolDeleteConfirmation } from "./pool-delete.tsx";
import { Button, DataTable } from "./ui/index.ts";
import { PoolDirectory } from "./dashboard-pages.tsx";
import type { Pool } from "./fleet-model.ts";
import {
  PoolPowerSwitch,
  PoolsPanel,
  powerChangeMessage,
  type PoolWithPower,
  type PowerControls,
} from "./fleet-view.tsx";
import { reactElements } from "./tests/find-react-element.ts";
import {
  readFleet,
  snapshotPool,
  snapshotRunner,
} from "./tests/fleet-snapshots.ts";
import { hides, shows } from "./tests/markup.ts";
import {
  createSamplePool,
  jsonRequest,
  openStore,
  operationRoutes,
} from "./tests/pool-store.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

async function samplePools() {
  const { pools } = await readFleet({
    readPools: async () => [
      snapshotPool("pool-on", {
        revision: 2,
        name: "Linux On",
        inFlight: 1,
        desired: 1,
        power: { off: false, remaining: 0 },
      }),
      snapshotPool("pool-off", {
        revision: 4,
        name: "Linux Off",
        region: "NY",
        desired: 0,
        power: { off: true, remaining: 0 },
      }),
      snapshotPool("pool-draining", {
        revision: 5,
        name: "Linux Draining",
        region: "SG",
        inFlight: 2,
        desired: 0,
        power: { off: true, remaining: 2 },
      }),
      snapshotPool("pool-unpowered", {
        revision: 1,
        name: "Legacy Pool",
        desired: 0,
      }),
    ],
  });
  return pools as [Pool, Pool, Pool, Pool];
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

const panelOf = (pool: PoolWithPower, power: PowerControls) => (
  <PoolsPanel
    key={pool.id}
    pool={pool}
    status=""
    actions={{ deleting: new Set(), power }}
  />
);
const renderPanels = (power: PowerControls, ...pools: PoolWithPower[]) =>
  renderToStaticMarkup(<>{pools.map((pool) => panelOf(pool, power))}</>);

type Element = ReactElement<Record<string, unknown>>;
const press = ({ props }: Element) => (props.onClick as () => void)();

/** The power switch a component draws, with its handler. */
function switchIn(node: ReactNode): Element {
  for (const element of reactElements(node, { expand: true }))
    if (element.props.role === "switch") return element;
  throw new Error("No power switch");
}
const powerSwitch = (pool: PoolWithPower, controls: PowerControls) =>
  switchIn(<PoolPowerSwitch pool={pool} controls={controls} />);

test("Pools links one compact status row per pool with a power switch in each powered row", async () => {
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
    "Power",
    "Runners",
    "Waiting",
    "CPU",
    "Memory",
    "Version",
  ]);
  shows(html, 'href="#/pools/pool-on"', 'href="#/pools/new"');
  expect(html.match(/button primary/g)).toHaveLength(1);
  expect(html).toContain('aria-label="Search pools"');
  expect(html).toContain('aria-label="Filter pools by status"');
  expect(html).toMatch(/aria-label="Off \/ Shutting down"[^>]*>Off<\/button>/);
  expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
  expect(html.match(/aria-pressed="false"/g)).toHaveLength(3);
  shows(html, ">Idle<", ">Off</span>", ">Shutting down</span>", ">0.2.0<");
  hides(html, ">0.3.0<");
  // Without power controls the switches show state but stay read-only.
  expect(html.match(/role="switch"/g)).toHaveLength(3);
  expect(html.match(/data-readonly="true"/g)).toHaveLength(3);
  hides(html, "Runners checked", "Settings for", "mini-metric", "ci-pool-on");
  expect(renderToStaticMarkup(<PoolDirectory pools={[]} />)).not.toContain(
    "#/pools/new",
  );
});

test("renders one inline power switch with On, Off and Draining states on pool detail", async () => {
  const [poolOn, poolOff, poolDraining, poolUnpowered] = await samplePools();
  const controls = makeControls();

  const listHtml = renderPanels(
    controls,
    poolOn,
    poolOff,
    poolDraining,
    poolUnpowered,
  );

  // Each powered pool has a switch. Pools without a power state have none.
  expect(listHtml.match(/role="switch"/g)).toHaveLength(3);
  // Keep empty live status regions mounted so screen readers announce the first power update.
  expect(listHtml.match(/<p[^>]* role="status"><\/p>/g)).toHaveLength(3);
  const switches = [
    ...listHtml.matchAll(/<button[^>]*role="switch"[^>]*>.*?<\/button>/g),
  ].map(([html]) => html);
  for (const [index, checked, state, name, label] of [
    [0, true, "on", "Pool Linux On power", "On"],
    [1, false, "off", "Pool Linux Off power", "Off"],
    [
      2,
      false,
      "draining",
      "Pool Linux Draining power (Shutting down 2 runners)",
      "Shutting down",
    ],
  ] as const) {
    const control = switches[index];
    shows(control, `aria-checked="${checked}"`, `data-state="${state}"`);
    shows(control, `aria-label="${name}"`, `>${label}</span></button>`);
  }

  // No separate power status labels or legacy buttons beside the switch.
  hides(listHtml, "Turn pool off", "Turn pool on", "Pool on.", "Pool off.");
  hides(listHtml, "Powered off");
  // A page heading can display the state once. The switch adds no duplicate status badge.
  expect(
    listHtml.match(
      /<span data-slot="status-badge"[^>]*>(?:<span[^>]*><\/span>)?(Off|Shutting down)<\/span>/g,
    ),
  ).toHaveLength(2);

  // Detail page uses the same switch component with no separate "Pool on." / "Turn pool off" text.
  for (const [pool, state, checked, label] of [
    [poolOn, "on", "true", "On"],
    [poolOff, "off", "false", "Off"],
    [poolDraining, "draining", "false", "Shutting down"],
  ] as const) {
    const detailHtml = renderPanels(controls, pool);
    expect(detailHtml.match(/role="switch"/g)).toHaveLength(1);
    expect(detailHtml).toMatch(
      new RegExp(
        `role="switch"[^>]*aria-checked="${checked}"[^>]*data-state="${state}"[^>]*>.*?>${label}<\\/span><\\/button>`,
      ),
    );
    hides(detailHtml, "Pool on.", "Pool off.", "Turn pool off", "Turn pool on");
    expect(
      detailHtml.match(
        /<span data-slot="status-badge"[^>]*>(?:<span[^>]*><\/span>)?(Off|Shutting down)<\/span>/g,
      ) ?? [],
    ).toHaveLength(state === "on" ? 0 : 1);
  }

  hides(renderPanels(controls, poolUnpowered), 'role="switch"');
});

test("gates power switching by stop-pool / start-pool capabilities, null revision, and pending state", async () => {
  const [poolOn, poolOff, poolDraining] = await samplePools();

  // Read-only viewer: state stays visible in pool detail, switch is disabled and non-interactive.
  const viewer = makeControls({ allowed: () => false });
  const viewerList = renderPanels(viewer, poolOn, poolOff, poolDraining);
  expect(viewerList.match(/data-readonly="true"/g)).toHaveLength(3);
  expect(viewerList.match(/<button[^>]* disabled=""/g)).toHaveLength(3);
  shows(viewerList, ">On</span>", ">Off</span>", ">Shutting down</span>");

  const viewerSwitch = powerSwitch(poolOn, viewer);
  expect(viewerSwitch.props.disabled).toBe(true);
  expect(viewerSwitch.props.onClick).toBeUndefined();

  // Only stop-pool: can turn On pool off, cannot turn Off or Draining pools on.
  const stopOnly = makeControls({
    allowed: (off) => !off,
    change: mock(() => {}),
  });
  const onSwitch = powerSwitch(poolOn, stopOnly);
  const offSwitch = powerSwitch(poolOff, stopOnly);
  const drainSwitch = powerSwitch(poolDraining, stopOnly);
  expect(onSwitch.props.disabled).toBe(false);
  expect(offSwitch.props.disabled).toBe(true);
  expect(drainSwitch.props.disabled).toBe(true);
  press(onSwitch);
  expect(stopOnly.change).toHaveBeenCalledWith(poolOn, false, poolOn.revision);

  // Only start-pool: can turn Off or Draining pool on, cannot turn On pool off.
  const startOnly = makeControls({
    allowed: (off) => off,
    change: mock(() => {}),
  });
  const startOnSwitch = powerSwitch(poolOn, startOnly);
  const startDrainSwitch = powerSwitch(poolDraining, startOnly);
  expect(startOnSwitch.props.disabled).toBe(true);
  expect(startDrainSwitch.props.disabled).toBe(false);
  press(startDrainSwitch);
  expect(startOnly.change).toHaveBeenCalledWith(
    poolDraining,
    true,
    poolDraining.revision,
  );

  // Null revision disables the switch even when capabilities allow it.
  const noRevision: PoolWithPower = { ...poolOn, revision: null };
  const noRevSwitch = powerSwitch(noRevision, makeControls());
  expect(noRevSwitch.props.disabled).toBe(true);
  expect(noRevSwitch.props.onClick).toBeUndefined();

  // Pending in-flight state disables the switch, marks aria-busy, and renders the status message.
  const pendingControls = makeControls({
    changes: new Map([
      [poolOn.id, { pending: true, message: "Turning pool off…" }],
    ]),
  });
  const pendingSwitch = powerSwitch(poolOn, pendingControls);
  expect(pendingSwitch.props.disabled).toBe(true);
  expect(pendingSwitch.props["aria-busy"]).toBe(true);
  expect(pendingSwitch.props["data-pending"]).toBe("true");
  expect(pendingSwitch.props.onClick).toBeUndefined();

  const pendingDetailHtml = renderPanels(pendingControls, poolOn);
  expect(pendingDetailHtml).toContain('aria-busy="true"');
  expect(pendingDetailHtml).toContain('role="status">Turning pool off…</p>');
});

test("shows the draining blocked note when provider writes are off or retirement checks are missing", async () => {
  const [poolOn, poolOff, poolDraining] = await samplePools();
  const writesOff = makeControls({
    allowed: () => false,
    gates: { writesEnabled: false, missingRetirementChecks: [] },
  });
  const writesOffMsg =
    "Runners will shut down once changes to Bunny are turned on.";

  shows(
    renderPanels(writesOff, poolDraining),
    `data-tone="warning">${writesOffMsg}</p>`,
  );

  // Not shown when the pool is On or already Off with zero remaining runners.
  hides(renderPanels(writesOff, poolOn, poolOff), writesOffMsg);
  hides(renderPanels(writesOff, poolOff), writesOffMsg);

  // Also shows missing safety checks warning when writes are enabled.
  const unverified = makeControls({
    gates: { writesEnabled: true, missingRetirementChecks: ["pool-draining"] },
  });
  shows(
    renderPanels(unverified, poolDraining),
    "Runner removal safety checks must pass before this pool shuts down.",
  );
});

test("toggling the switch sends PUT /v1/pools/{id}/power through the manager operation route", async () => {
  const { store } = openStore("pool-power-test", cleanup);
  await createSamplePool(store, 4);
  const operations = operationRoutes(store);
  const storedPool = () => store.listPools("*")[0]!;

  let pendingResponse: Promise<Response> | null = null;
  const controls = makeControls({
    change: (pool, off, revision) => {
      pendingResponse = operations(
        jsonRequest("PUT", `/v1/pools/${encodeURIComponent(pool.id)}/power`, {
          off: !off,
          revision,
        }),
      );
    },
  });

  const [template] = await samplePools();
  const initialPool: PoolWithPower = {
    ...template,
    id: "pool-a",
    name: "Pool A",
    revision: storedPool().revision,
    power: { off: false, remaining: 0 },
  };

  // Toggle off from PoolsPanel (detail page) using the shared switch.
  const panelSwitch = switchIn(panelOf(initialPool, controls));
  press(panelSwitch);
  const offResponse = await pendingResponse!;
  expect(offResponse.status).toBe(202);
  expect(await powerChangeMessage(offResponse, false)).toBe(
    "Pool turned off. Follow shutdown progress here.",
  );
  expect(storedPool().powerOff).toBe(true);

  // Toggle back on from the shared PoolPowerSwitch on the pool detail page.
  pendingResponse = null;
  const offPool: PoolWithPower = {
    ...initialPool,
    revision: storedPool().revision,
    power: { off: true, remaining: 0 },
  };
  const listSwitch = powerSwitch(offPool, controls);
  press(listSwitch);
  const onResponse = await pendingResponse!;
  expect(onResponse.status).toBe(202);
  expect(await powerChangeMessage(onResponse, true)).toBe(
    "Pool turned on. No scaling settings are saved, so no runners will start.",
  );
  expect(storedPool().powerOff).toBeUndefined();
});

/** Text in a tree as written, without calling components, so a closed-over dialog can be inspected. */
const textOf = (node: ReactNode): string =>
  [...reactElements(node)]
    .flatMap(({ props }) =>
      typeof props.children === "string" ? [props.children] : [],
    )
    .join(" ");

test("pool settings delete a pool only after a confirmation that names it and its runners", async () => {
  const { store, file } = openStore("pool-delete-test", cleanup);
  await createSamplePool(store, 4);
  const observe = new Database(file);
  cleanup.push(() => observe.close());
  for (const slot of [1, 2])
    observe.run(
      `INSERT INTO runners (runner_id, pool_id, slot, planned_name, app_id, release_digest, state, create_request_key, created_at)
        VALUES ('runner-${slot}', 'pool-a', ${slot}, 'ci-0${slot}', 'app-${slot}', 'sha256:fixture', 'ready', 'request-${slot}', 1)`,
    );
  const storedPool = () => {
    const [stored] = store.listPools("*");
    if (!stored) throw new Error("No stored pool");
    return stored;
  };
  const operations = operationRoutes(store, { poolArchiveEnabled: true });
  const sent: Array<Promise<Response>> = [];
  const remove = (pool: Pool) =>
    sent.push(
      operations(
        jsonRequest("DELETE", `/v1/pools/${encodeURIComponent(pool.id)}`, {
          revision: pool.revision,
        }),
      ),
    );

  const { pools } = await readFleet(
    {
      readPools: async () => [
        snapshotPool("pool-a", {
          revision: storedPool().revision,
          inFlight: 2,
          current: {
            runners: [
              snapshotRunner("runner-1", { name: "ci-01", release: "0.2.0" }),
              snapshotRunner("runner-2", { name: "ci-02", release: "0.2.0" }),
            ],
          },
          power: { off: false, remaining: 2 },
        }),
      ],
    },
    { githubUserId: 1234, pools: "*" },
  );
  const [pool] = pools as [Pool];
  const panel = (
    subpage: "settings" | undefined,
    target: Pool = pool,
    canDelete = true,
  ) =>
    renderToStaticMarkup(
      <PoolsPanel
        pool={target}
        status=""
        subpage={subpage}
        actions={{
          deleting: new Set(),
          power: makeControls(),
          ...(canDelete ? { remove } : {}),
        }}
      />,
    );

  // The danger zone sits on the settings pages of a pool the user may delete, and opens no dialog yet.
  const settings = panel("settings");
  expect(settings).toContain("Danger zone");
  expect(settings).toMatch(
    /<button[^>]*button danger[^>]*>.*?<span>Delete pool<\/span><\/button>/,
  );
  expect(settings).not.toContain("Runners to remove");
  expect(panel(undefined)).not.toContain("Danger zone");
  // Without delete-pool, or with archiving off, main.tsx passes no remove action.
  expect(panel("settings", pool, false)).not.toContain("Danger zone");

  const cancel = mock(() => {});
  const dialog = PoolDeleteConfirmation({
    pool,
    onCancel: cancel,
    onConfirm: () => remove(pool),
  });
  expect(textOf(dialog)).toContain("Delete pool pool-a?");
  expect(textOf(dialog)).toContain(
    "removes its 2 runners and their Bunny apps",
  );
  expect(textOf(dialog)).toContain("history under its name");
  const runnerTable = [...reactElements(dialog)].find(
    ({ type }) => type === DataTable,
  );
  expect(runnerTable?.props.caption).toBe("Runners to remove");
  expect(runnerTable?.props.rows).toEqual(["ci-01", "ci-02"]);
  const button = (label: string) => {
    const found = [...reactElements(dialog)].find(
      ({ type, props }) => type === Button && props.children === label,
    );
    if (!found) throw new Error(`No ${label} button`);
    return found;
  };
  expect(button("Delete pool").props.variant).toBe("destructive");
  press(button("Keep pool"));
  expect(cancel).toHaveBeenCalledTimes(1);
  // Nothing is sent before the user confirms.
  expect(sent).toHaveLength(0);
  expect(storedPool().powerOff).toBeUndefined();

  press(button("Delete pool"));
  expect(sent).toHaveLength(1);
  const [request] = sent;
  if (!request) throw new Error("No DELETE request");
  const response = await request;
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ deleting: true });
  // The pool turns off so its runners drain, and it stays listed until they are gone.
  expect(storedPool()).toMatchObject({
    poolId: "pool-a",
    powerOff: true,
    deleting: true,
  });
  const deleting = { ...pool, deleting: true as const };
  const deletingHtml = panel("settings", deleting);
  expect(deletingHtml).toContain(">Deleting<");
  expect(deletingHtml).toMatch(/<button[^>]*disabled=""[^>]*>.*?Delete pool/);
  shows(deletingHtml, "It leaves the pool list once its runners are gone.");
  expect(renderToStaticMarkup(<PoolDirectory pools={[deleting]} />)).toContain(
    ">Deleting<",
  );
});

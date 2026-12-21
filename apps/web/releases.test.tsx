import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { ComponentProps, ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { resetQueries } from "./queries.ts";
import {
  createReleases,
  ReleaseDetails,
  ReleaseTechnicalDetails,
} from "./releases.tsx";
import type { PoolReleaseView, ReleasesView } from "./releases-model.ts";

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const admin = [
  "view-status",
  "view-policy",
  "change-pool-release",
  "upgrade",
  "rollback",
];
const pool: PoolReleaseView = {
  poolId: "linux",
  revision: 3,
  version: "1.2.0-pilot.2",
  digest: digest("a"),
  previous: { version: "v1.1.0", digest: digest("b") },
  reducedCapacity: false,
  changedAt: null,
  changedBy: null,
  runners: 2,
  outdated: 0,
  upgradeAvailable: true,
  versions: [
    { version: "1.2.0-pilot.10", digest: digest("c") },
    { version: "1.2.0-pilot.2", digest: digest("a") },
  ],
};
const view: ReleasesView = {
  latest: null,
  error: "no-release",
  checkedAt: null,
  registryConfigured: false,
  manager: { version: "dev", updateAvailable: false },
  pools: [pool],
};
const change = () => {};
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  setSystemTime();
  resetQueries();
});

test("Releases is one table with automatic pilot choices even without GitHub releases", () => {
  const html = renderToStaticMarkup(
    <ReleaseDetails
      view={{
        ...view,
        pools: [pool, { ...pool, poolId: "gpu", powerOff: true, outdated: 1 }],
      }}
      capabilities={admin}
      change={change}
    />,
  );
  expect(html.match(/<table\b/g)).toHaveLength(1);
  expect(html.match(/<tr\b/g)).toHaveLength(3);
  expect(html.match(/<th\b/g)).toHaveLength(7);
  for (const label of [
    "Current version",
    "Newest version",
    "Update available",
    "Updating · 1 of 2 runners",
    "Shutting down",
    "Roll back",
    "Search pools or versions",
    "Filter by version status",
  ])
    expect(html).toContain(label);
  // Technical details open with one click: a plain toggle, not a menu.
  expect(html).toMatch(
    /<button[^>]*aria-label="Technical details for pool linux" aria-expanded="false"[^>]*>Technical details<\/button>/,
  );
  expect(html).not.toContain('aria-haspopup="menu"');
  expect(html).not.toContain(">More<");
  expect(html).toMatch(
    /<option[^>]*selected=""[^>]*>1\.2\.0-pilot\.10<\/option><option[^>]*>1\.2\.0-pilot\.2 \(current\)/,
  );
  expect(html).not.toMatch(
    /<form|sha256|digest|None found|latest version unavailable|Installed versions|Chosen image ID|stat-tiles/i,
  );
});

test("an incomplete list shows a verified update but requires an explicit choice", () => {
  const html = renderToStaticMarkup(
    <ReleaseDetails
      view={{ ...view, pools: [{ ...pool, discoveryError: "partial" }] }}
      capabilities={admin}
      change={change}
    />,
  );
  const table = html.slice(html.indexOf("<table"));
  expect(table).toContain("Update available");
  expect(table).toContain("1.2.0-pilot.10");
  expect(table).toMatch(
    /<option[^>]*selected=""[^>]*>Choose version<\/option>/,
  );
  expect(table).not.toContain(">Update<");
  expect(table).toContain("Roll back");
});

test("manual pins and saved drafts live only inside the Technical details row", () => {
  const drafts = new Map([
    [pool.poolId, { version: "1.4.0", digest: digest("e") }],
  ]);
  const details = (upgrade: boolean) =>
    renderToStaticMarkup(
      <ReleaseTechnicalDetails
        row={{
          pool,
          access: { upgrade, rollback: false, overview: false },
          change,
          pending: true,
          reduced: false,
        }}
        drafts={drafts}
        onReduced={() => {}}
      />,
    );
  const html = details(true);
  expect(html).toContain('data-slot="detail-list"');
  // The detail row is not itself a disclosure: its toggle sits in the pool's row.
  expect(html).not.toMatch(/data-slot="(?:disclosure|technical-details)/);
  expect(html).toContain(digest("a"));
  expect(html).toContain('value="1.4.0"');
  expect(html).toContain(`value="${digest("e")}"`);
  expect(html).toContain('pattern="sha256:[0-9a-f]{64}"');
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*Set version/);
  expect(html).not.toMatch(/<input[^>]* disabled=""/);
  expect(details(false)).not.toContain("<form");
});

test("scoped release grants gate each pool and each operation separately", () => {
  const other = { ...pool, poolId: "gpu" };
  const html = renderToStaticMarkup(
    <ReleaseDetails
      view={{ ...view, pools: [pool, other] }}
      session={{
        csrfToken: "synthetic",
        capabilities: { pool: admin, installation: [] },
        scopes: {
          "view-policy": "*",
          "view-status": ["gpu"],
          "change-pool-release": "*",
          upgrade: ["gpu"],
          rollback: ["linux"],
        },
      }}
      capabilities={admin}
      change={change}
    />,
  );
  const [, linux, gpu] = html.split("<tr ").slice(1);
  expect(linux).toContain("Roll back");
  expect(linux).not.toMatch(/<a |Version for pool|>Update</);
  expect(gpu).toContain("Version for pool gpu");
  expect(gpu).toContain(">Update<");
  expect(gpu).not.toContain("Roll back");
  const restricted = renderToStaticMarkup(
    <ReleaseDetails
      view={view}
      capabilities={["upgrade", "rollback"]}
      change={change}
    />,
  );
  expect(restricted).not.toMatch(/Roll back|Version for pool|>Update</);
});

test("one actionable notice precedes blocked changes, with same-image rollback still allowed", () => {
  const active = {
    ...pool,
    liveDigest: digest("b"),
    smokeError: "upgrade-smoke-not-configured",
  } as const;
  const html = renderToStaticMarkup(
    <ReleaseDetails
      capabilities={admin}
      change={change}
      view={{
        ...view,
        pools: [
          active,
          {
            ...pool,
            poolId: "gpu",
            discoveryError: "partial",
            smokeError: "upgrade-smoke-cluster-mismatch",
          },
          {
            ...pool,
            poolId: "offline",
            versions: [],
            discoveryError: "registry-unavailable",
            smokeError: "upgrade-smoke-pipeline-unavailable",
          },
        ],
      }}
    />,
  );
  expect(html.match(/data-slot="alert" data-tone="attention"/g)).toHaveLength(
    1,
  );
  for (const message of [
    "BK_BUNNY_UPGRADE_SMOKE_PIPELINE",
    "pool’s cluster",
    "pipeline access",
    "Incomplete version list",
    "Check registry access",
  ])
    expect(html.slice(0, html.indexOf("<table"))).toContain(message);
  const first = html.split("<tr ")[2]!;
  expect(first.match(/<button[^>]*disabled=""/g)).toHaveLength(1);
  expect(first).toContain("Roll back");
});

test("a custom pin, no image and incomplete discovery never imply up to date", () => {
  const html = renderToStaticMarkup(
    <ReleaseDetails
      capabilities={admin}
      change={change}
      view={{
        ...view,
        pools: [
          { ...pool, version: "2.0.0", upgradeAvailable: false },
          {
            ...pool,
            poolId: "gpu",
            digest: null,
            previous: null,
            versions: [],
          },
          {
            ...pool,
            poolId: "incomplete",
            versions: [],
            discoveryError: "no-versions",
          },
        ],
      }}
    />,
  );
  const table = html.slice(html.indexOf("<table"));
  expect(table).toContain("Pinned");
  expect(table).toContain("Image needed");
  expect(table).not.toMatch(
    /Up to date|Version for pool gpu|Version for pool incomplete/,
  );
  expect(html).toContain("Pin a runner image");
  expect(html).toContain("Publish a version tag");
});

test("filters and pending updates are independent by pool", () => {
  const rolling = { ...pool, poolId: "gpu", outdated: 1 };
  const props = {
    view: { ...view, pools: [pool, rolling] },
    capabilities: admin,
    change,
    pending: new Set(["linux"]),
  };
  const rows = renderToStaticMarkup(<ReleaseDetails {...props} />).split(
    "<tr ",
  );
  expect(rows[2]?.match(/<button[^>]*disabled=""/g)).toHaveLength(2);
  expect(rows[3]).not.toContain('disabled=""');
  const filtered = renderToStaticMarkup(
    <ReleaseDetails {...props} initialFilter="updating" />,
  );
  expect(filtered).not.toContain("linux");
  expect(filtered).toContain("gpu");
  expect(
    renderToStaticMarkup(<ReleaseDetails {...props} initialQuery="linux" />),
  ).not.toContain("gpu");
  expect(
    renderToStaticMarkup(<ReleaseDetails {...props} initialQuery="other" />),
  ).toContain("Reset filters");
});

test("Technical details open as a full-width row directly beneath their pool's row", () => {
  const html = renderToStaticMarkup(
    <ReleaseDetails
      view={{ ...view, pools: [pool, { ...pool, poolId: "gpu" }] }}
      capabilities={admin}
      change={change}
      initialDetails={["linux"]}
    />,
  );
  const table = html.slice(html.indexOf("<table"), html.indexOf("</table>"));
  const [, , linux, details, gpu] = table.split("<tr ");
  expect(linux).toMatch(
    /<button[^>]*aria-label="Technical details for pool linux" aria-expanded="true" aria-controls="release-details-linux"/,
  );
  expect(details).toMatch(/^[^>]*id="release-details-linux"/);
  expect(details).toMatch(/<td[^>]*colSpan="7"/i);
  expect(details).toContain(digest("a"));
  expect(details).toContain("Set version");
  expect(details).not.toMatch(/data-slot="(?:disclosure|technical-details)/);
  expect(gpu).toMatch(
    /<button[^>]*aria-label="Technical details for pool gpu" aria-expanded="false"/,
  );
  expect(gpu).not.toContain("aria-controls");
  // Nothing about the pool's pin is rendered after the table.
  expect(html.slice(html.indexOf("</table>"))).not.toContain(digest("a"));
});

test("the table shows the stored release state while versions are still being discovered", () => {
  const { versions: _versions, ...stored } = pool;
  const html = renderToStaticMarkup(
    <ReleaseDetails
      view={{ ...view, pools: [{ ...stored, upgradeAvailable: false }] }}
      capabilities={admin}
      change={change}
    />,
  );
  expect(html).toContain("<table");
  expect(html).not.toContain("Loading versions");
  expect(html).toContain('aria-label="Checking the registry for versions"');
  // Not yet discovered is not a discovery failure.
  expect(html).not.toMatch(/Couldn’t load versions|data-tone="attention"/);
});

test("an updating pool shows its rollout blocker beside its progress, with a retry for runner managers", () => {
  const rolling: PoolReleaseView = {
    ...pool,
    outdated: 1,
    rollout: {
      state: "waiting-for-busy",
      reason: null,
      since: Date.UTC(2027, 0, 10),
      runners: 2,
      remaining: 1,
      runnerIds: ["linux-01"],
      candidates: [],
    },
  };
  const render = (capabilities: string[]) =>
    renderToStaticMarkup(
      <ReleaseDetails
        view={{ ...view, pools: [rolling] }}
        capabilities={capabilities}
        session={{
          csrfToken: "synthetic",
          capabilities: { pool: capabilities, installation: [] },
        }}
        change={change}
      />,
    );
  const html = render([...admin, "replace-runner"]);
  const row = html.split("<tr ")[2] ?? "";
  expect(row).toContain("Updating · 1 of 2 runners");
  expect(row).toContain("Waiting for a busy runner");
  expect(row).toContain("linux-01 is running a job.");
  expect(row).toMatch(
    /aria-label="Retry update for pool linux"[^>]*disabled=""/,
  );
  expect(render(admin)).not.toContain("Retry update");
  rolling.runners = rolling.outdated = 6;
  Object.assign(rolling.rollout ?? {}, {
    state: "replacing",
    runners: 6,
    remaining: 6,
  });
  expect(render(admin)).toContain("Updating · 0 of 6 runners");
  // A setup-only replacement shares the rollout notice but has no release work.
  rolling.runners = rolling.outdated = 0;
  rolling.upgradeAvailable = false;
  delete rolling.versions;
  const setup = render(admin).split("<tr ")[2] ?? "";
  expect(setup).not.toContain("Updating ·");
  expect(setup).toContain("Pinned");
});

/** The Releases controller with a stubbed manager, recording what it renders. */
function releasesController(
  answer: (url: URL) => Response | Promise<Response>,
) {
  const urls: string[] = [];
  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    const url = new URL(String(input), "https://manager.example.org");
    urls.push(url.pathname + url.search);
    return answer(url);
  }, originalFetch);
  let rendered: ReactElement<ComponentProps<typeof ReleaseDetails>> | null =
    null;
  const container = {
    hidden: true,
    contains: () => false,
    querySelector: () => null,
  } as unknown as HTMLElement;
  const releases = createReleases(container, () => ({
    render(node) {
      rendered = node as typeof rendered;
    },
  }));
  return {
    releases,
    urls,
    props: () => rendered?.props,
    async settle(done: () => boolean, tick = 0): Promise<void> {
      if (done() || tick >= 200) {
        expect(done()).toBe(true);
        return;
      }
      await Bun.sleep(1);
      return this.settle(done, tick + 1);
    },
  };
}

const editor = {
  csrfToken: "synthetic",
  capabilities: { pool: admin, installation: [] },
};

test("per-pool smoke results take precedence over a missing installation pipeline", async () => {
  const c = releasesController(() =>
    Response.json({
      ...view,
      upgradeSmokeConfigured: false,
      pools: [
        { ...pool, smokeError: null },
        { ...pool, poolId: "legacy" },
      ],
    }),
  );
  c.releases.show(editor);
  await c.settle(() => !!c.props()?.view);
  expect(c.props()?.view?.pools.map((p) => p.smokeError)).toEqual([
    null,
    "upgrade-smoke-not-configured",
  ]);
  c.releases.hide();
});

test("a stored read without versions drops the stale list and looks the versions up again", async () => {
  let published = false;
  const discovered = { ...view, pools: [pool] };
  const { versions: _versions, ...undiscovered } = pool;
  const c = releasesController((url) =>
    url.searchParams.get("discover") === "1"
      ? published
        ? new Promise<Response>(() => {})
        : Response.json(discovered)
      : Response.json(
          published ? { ...view, pools: [undiscovered] } : discovered,
        ),
  );
  c.releases.show(editor);
  await c.settle(
    () =>
      c.props()?.view?.pools[0]?.versions?.[0]?.version === "1.2.0-pilot.10",
  );
  // A new release publishes: the manager's stored read leaves the list out until discovery runs again.
  published = true;
  const discoveries = c.urls.filter((url) => url.includes("discover")).length;
  setSystemTime(new Date(Date.now() + 61_000));
  // The minute poll checks for focus inside the page before it reads.
  Object.assign(globalThis, { document: { activeElement: null } });
  c.releases.poll();
  Reflect.deleteProperty(globalThis, "document");
  await c.settle(() => c.props()?.view?.pools[0]?.versions === undefined);
  await c.settle(
    () => c.urls.filter((url) => url.includes("discover")).length > discoveries,
  );
  setSystemTime();
  c.releases.hide();
});

test("a failed discovery shows a retryable error instead of checking forever", async () => {
  const { versions: _versions, ...undiscovered } = pool;
  let registryUp = false;
  const c = releasesController((url) =>
    url.searchParams.get("discover") === "1"
      ? registryUp
        ? Response.json({ ...view, pools: [pool] })
        : Response.json({ error: "releases-unavailable" }, { status: 503 })
      : Response.json({ ...view, pools: [undiscovered] }),
  );
  c.releases.show(editor);
  await c.settle(() => c.props()?.discoveryFailed === true);
  const props = c.props();
  if (!props) throw new Error("nothing rendered");
  const html = renderToStaticMarkup(<ReleaseDetails {...props} />);
  expect(html).toContain("Couldn’t check the registry for new versions");
  expect(html).toMatch(/<button[^>]*>Retry<\/button>/);
  expect(html).toContain(
    'aria-label="Couldn’t check the registry for versions"',
  );
  expect(html).not.toContain("Checking the registry for versions");
  // Retry runs discovery again and clears the error once it answers.
  registryUp = true;
  props.retry?.();
  await c.settle(
    () =>
      c.props()?.discoveryFailed === false &&
      c.props()?.view?.pools[0]?.versions !== undefined,
  );
  c.releases.hide();
});

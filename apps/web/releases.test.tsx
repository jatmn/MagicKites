import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReleaseDetails, ReleaseTechnicalDetails } from "./releases.tsx";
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

test("manual pins and saved drafts live only inside Technical details", () => {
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
        onClose={() => {}}
      />,
    );
  const html = details(true);
  expect(html).toContain('data-slot="technical-details-content"');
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

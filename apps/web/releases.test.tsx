import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReleaseDetails } from "./releases.tsx";
import type { ReleasesView } from "./releases-model.ts";

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const view: ReleasesView = {
  latest: null,
  checkedAt: null,
  error: null,
  manager: { version: "dev", updateAvailable: false },
  registryConfigured: false,
  pools: [
    {
      poolId: "pool-a",
      revision: 3,
      version: "0.1.0-pilot.1",
      digest: digest("a"),
      previous: { version: "0.1.0", digest: digest("b") },
      reducedCapacity: false,
      changedBy: null,
      changedAt: null,
      runners: 1,
      outdated: 0,
      upgradeAvailable: false,
    },
  ],
};

test("an Admin can pin an unpublished release by version and digest, and go back from the same place", () => {
  const admin = renderToStaticMarkup(
    <ReleaseDetails
      view={view}
      change={() => {}}
      capabilities={[
        "view-policy",
        "change-pool-release",
        "upgrade",
        "rollback",
      ]}
    />,
  );
  expect(admin).toContain("Go back to 0.1.0");
  expect(admin).toContain('name="version" value="0.1.0-pilot.1"');
  expect(admin).toContain(
    `pattern="sha256:[0-9a-f]{64}" name="digest" value="${digest("a")}"`,
  );
  expect(admin).toContain("Set version");

  const manager = renderToStaticMarkup(
    <ReleaseDetails
      view={view}
      change={() => {}}
      capabilities={["view-policy", "edit-scaling-policy"]}
    />,
  );
  expect(manager).not.toContain("<form");
  expect(manager).not.toContain("Go back to");
});

test("a reload keeps the typed release, and a pool without a pinned image gets no form", () => {
  const admin = ["view-policy", "change-pool-release", "upgrade", "rollback"];
  const drafts = new Map([
    ["pool-a", { version: "0.1.0-pilot.2", digest: digest("c") }],
  ]);
  const reloaded = renderToStaticMarkup(
    <ReleaseDetails
      view={view}
      change={() => {}}
      capabilities={admin}
      drafts={drafts}
    />,
  );
  expect(reloaded).toContain('name="version" value="0.1.0-pilot.2"');
  expect(reloaded).toContain(`name="digest" value="${digest("c")}"`);

  const unpinned = renderToStaticMarkup(
    <ReleaseDetails
      view={{
        ...view,
        pools: [{ ...view.pools[0]!, digest: null, previous: null }],
      }}
      change={() => {}}
      capabilities={admin}
    />,
  );
  expect(unpinned).not.toContain("<form");
  expect(unpinned).toContain(
    "Pool pool-a needs a chosen runner image before its version can be changed.",
  );
});

test("renders fleet version drift summary, per-pool rollout progress, digest pills, and filters", () => {
  const fleetView: ReleasesView = {
    latest: {
      version: "0.3.0",
      tag: "v0.3.0",
      prerelease: false,
      publishedAt: "2026-01-01T00:00:00Z",
      url: "https://github.com/jatmn/MagicKites/releases/tag/v0.3.0",
      notes: "Notes",
      digest: digest("f"),
      agentVersion: "3",
    },
    checkedAt: 1_700_000_000_000,
    error: null,
    manager: { version: "0.3.0", updateAvailable: false },
    registryConfigured: true,
    pools: [
      {
        poolId: "pool-latest",
        revision: 1,
        version: "0.3.0",
        digest: digest("f"),
        previous: null,
        reducedCapacity: false,
        changedBy: null,
        changedAt: null,
        runners: 2,
        outdated: 0,
        upgradeAvailable: false,
      },
      {
        poolId: "pool-rolling",
        revision: 2,
        version: "0.3.0",
        digest: digest("f"),
        previous: { version: "0.2.0", digest: digest("e") },
        reducedCapacity: false,
        changedBy: null,
        changedAt: null,
        runners: 4,
        outdated: 1,
        upgradeAvailable: false,
      },
      {
        poolId: "pool-stale",
        revision: 3,
        version: "0.2.0",
        digest: digest("a"),
        previous: null,
        reducedCapacity: false,
        changedBy: null,
        changedAt: null,
        runners: 2,
        outdated: 0,
        upgradeAvailable: true,
      },
    ],
  };

  const full = renderToStaticMarkup(
    <ReleaseDetails
      view={fleetView}
      change={() => {}}
      capabilities={["upgrade", "rollback"]}
    />,
  );
  expect(full).toContain("Runner versions");
  expect(full).toContain("63% updated");
  expect(full).toContain("5 of 8 runners on latest");
  expect(full).toContain(
    "2 / 3 pools on latest · 1 outdated · 0 custom · 0 not set",
  );
  expect(full).toContain("Updating · 1 older runner");
  expect(full).toContain("75% on chosen version (3 updated · 1 older)");
  expect(full).toContain(`title="${digest("f")}"`);
  expect(full).toContain("sha256:ffffffffffff");
  expect(full).toContain("Same as latest");
  expect(full).toContain("Going back restores 0.2.0 (sha256:eeeeeeeeeeee)");
  expect(full).toContain("All (3)");
  expect(full).toContain("Outdated (1)");
  expect(full).toContain("Up to date (1)");
  expect(full).toContain("Updating (1)");

  const outdatedOnly = renderToStaticMarkup(
    <ReleaseDetails
      view={fleetView}
      change={() => {}}
      capabilities={[]}
      initialFilter="outdated"
    />,
  );
  expect(outdatedOnly).toContain("Showing 1 of 3 pools");
  expect(outdatedOnly).toContain("pool-stale");
  expect(outdatedOnly).not.toContain("pool-latest");

  const searched = renderToStaticMarkup(
    <ReleaseDetails
      view={fleetView}
      change={() => {}}
      capabilities={[]}
      initialQuery="rolling"
    />,
  );
  expect(searched).toContain("Showing 1 of 3 pools");
  expect(searched).toContain("pool-rolling");
  expect(searched).not.toContain("pool-stale");
});

test("labels custom/unpinned fleets as on pool target rather than rollout complete on latest", () => {
  const customFleet: ReleasesView = {
    latest: {
      version: "0.3.0",
      tag: "v0.3.0",
      prerelease: false,
      publishedAt: "2026-01-01T00:00:00Z",
      url: "https://github.com/jatmn/MagicKites/releases/tag/v0.3.0",
      notes: "",
      digest: digest("f"),
      agentVersion: "3",
    },
    checkedAt: 1_700_000_000_000,
    error: null,
    manager: { version: "0.3.0", updateAvailable: false },
    registryConfigured: true,
    pools: [
      {
        poolId: "pool-pilot",
        revision: 1,
        version: "0.3.0-pilot.1",
        digest: digest("b"),
        previous: null,
        reducedCapacity: false,
        changedBy: null,
        changedAt: null,
        runners: 2,
        outdated: 0,
        upgradeAvailable: false,
      },
      {
        poolId: "pool-unpinned",
        revision: 1,
        version: "dev",
        digest: null,
        previous: null,
        reducedCapacity: false,
        changedBy: null,
        changedAt: null,
        runners: 1,
        outdated: 0,
        upgradeAvailable: false,
      },
    ],
  };

  const html = renderToStaticMarkup(
    <ReleaseDetails view={customFleet} change={() => {}} capabilities={[]} />,
  );
  expect(html).not.toContain("rollout complete");
  expect(html).toContain("badge active");
  expect(html).toContain(
    "100% on pool&#x27;s chosen version · 0 / 2 pools on latest",
  );
  expect(html).toContain("<dt>On the pool&#x27;s chosen version</dt>");
  expect(html).toContain("3 of 3 runners on chosen version · 0 on latest");
  expect(html).toContain(
    "0 / 2 pools on latest · 0 outdated · 1 custom · 1 not set",
  );
  expect(html).toContain(
    "0 on latest · 3 custom or not set · 0 outdated · 0 updating",
  );
});

test("reports latest version unavailable instead of custom version when view.latest is null", () => {
  const html = renderToStaticMarkup(
    <ReleaseDetails view={view} change={() => {}} capabilities={[]} />,
  );
  expect(html).toContain(
    "100% on pool&#x27;s chosen version · latest version unavailable",
  );
  expect(html).toContain(
    "1 of 1 runners on chosen version · latest version unavailable",
  );
  expect(html).toContain(
    "1 version set · 0 not set · latest version unavailable",
  );
  expect(html).toContain(
    "1 on chosen version · 0 updating · latest version unavailable",
  );
  expect(html).not.toContain("Custom version");
  expect(html).not.toContain("0 / 1 pools on latest");
});

test("a pending release disables changes for that pool but leaves drafts editable", () => {
  const [pool] = view.pools;
  if (!pool) throw new Error("Expected a test pool");
  const other = { ...pool, poolId: "pool-b" };
  const markup = renderToStaticMarkup(
    <ReleaseDetails
      view={{ ...view, pools: [...view.pools, other] }}
      change={() => {}}
      capabilities={["upgrade", "rollback", "change-pool-release"]}
      pending={new Set(["pool-a"])}
    />,
  );
  const rows = markup.split('<li class="release-pool">');
  expect(rows[1]?.match(/<button[^>]+disabled=""/g)).toHaveLength(2);
  expect(rows[1]).not.toMatch(/<input[^>]+disabled/);
  expect(rows[2]).not.toMatch(/<button[^>]+disabled=""/);
});

import { expect, test } from "bun:test";
import {
  releaseStatus,
  releaseWarnings,
  replacementBlocked,
  filterPoolReleases,
  managerNotice,
  type PoolReleaseView,
  type ReleasesView,
} from "../../web/releases-model.ts";
import { describeActivity } from "../../web/activity-model.ts";

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const pool: PoolReleaseView = {
  poolId: "pool-a",
  revision: 1,
  version: "0.2.0",
  digest: null,
  previous: null,
  reducedCapacity: false,
  changedBy: null,
  changedAt: null,
  runners: 0,
  outdated: 0,
  upgradeAvailable: true,
};
const view = (overrides: Partial<ReleasesView>): ReleasesView => ({
  latest: {
    version: "0.3.0",
    tag: "v0.3.0",
    prerelease: false,
    publishedAt: null,
    url: "https://github.com/x/y",
    notes: "",
    digest: digest("f"),
    agentVersion: "3",
  },
  checkedAt: 1,
  error: null,
  manager: { version: "0.2.0", updateAvailable: true },
  registryConfigured: true,
  pools: [],
  ...overrides,
});

test("MagicKites's update notice is worded for the reader", () => {
  expect(managerNotice(view({}))).toContain(
    "Version 0.3.0 is available. Update the MagicKites image.",
  );
  expect(
    managerNotice(
      view({ manager: { version: "0.3.0", updateAvailable: false } }),
    ),
  ).toBeNull();
});

test("describes a version change in the activity feed", () => {
  expect(
    describeActivity({
      at: 1,
      kind: "release",
      poolId: "pool-a",
      actor: "github:7",
      action: "release-changed",
      detail: { version: "0.3.0", previousVersion: "0.2.0" },
    }),
  ).toBe(
    "Version for pool pool-a changed from 0.2.0 to 0.3.0 by GitHub user 7.",
  );
});

test("version filters follow the same status for custom, partial, idle and updating pools", () => {
  const current = {
    ...pool,
    digest: digest("a"),
    versions: [{ version: pool.version, digest: digest("a") }],
    upgradeAvailable: false,
  };
  const updating = {
    ...current,
    poolId: "gpu",
    runners: 2,
    outdated: 1,
    upgradeAvailable: true,
  };
  const available = {
    ...current,
    poolId: "fast",
    upgradeAvailable: true,
    versions: [{ version: pool.version, digest: digest("b") }],
  };
  const pools = [pool, current, updating, available];
  expect(pools.map(releaseStatus)).toEqual([
    "unpinned",
    "current",
    "updating",
    "available",
  ]);
  expect(releaseStatus({ ...current, discoveryError: "partial" })).toBe(
    "pinned",
  );
  expect(releaseStatus({ ...current, versions: [] })).toBe("pinned");
  expect(filterPoolReleases(pools, "GPU", "updating")).toEqual([updating]);
  expect(filterPoolReleases(pools, "", "available")).toEqual([available]);
  expect(filterPoolReleases(pools, "aaaaaa", "current")).toEqual([current]);
  expect(filterPoolReleases(pools, "0.2", "all")).toHaveLength(4);
});

test("preflight guards image replacements without blocking a rollback to live runners", () => {
  const active: PoolReleaseView = {
    ...pool,
    digest: digest("b"),
    runners: 2,
    outdated: 2,
    liveDigest: digest("a"),
    smokeError: "upgrade-smoke-not-configured",
    // Discovery ran and found no versions; an undiscovered pool has no list yet.
    versions: [],
  };
  expect(replacementBlocked(active, digest("a"))).toBeFalse();
  expect(replacementBlocked(active, digest("c"))).toBeTrue();
  expect(
    replacementBlocked({ ...active, liveDigest: null }, digest("a")),
  ).toBeTrue();
  expect(
    replacementBlocked({ ...active, runners: 0 }, digest("c")),
  ).toBeFalse();
  const messages = releaseWarnings([active, { ...active, poolId: "pool-b" }]);
  expect(messages).toHaveLength(2);
  expect(messages.join(" ")).toContain("pool-a, pool-b");
  expect(messages.join(" ")).toContain("BK_BUNNY_UPGRADE_SMOKE_PIPELINE");
  // Before discovery finishes only the smoke prerequisite is known.
  const { versions: _versions, ...undiscovered } = active;
  expect(releaseWarnings([undiscovered])).toEqual([
    "pool-a — Set BK_BUNNY_UPGRADE_SMOKE_PIPELINE or scale to zero before replacement.",
  ]);
});

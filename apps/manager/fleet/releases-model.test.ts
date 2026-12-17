import { expect, test } from "bun:test";
import {
  checkProblem,
  describePoolRelease,
  describeRolloutSafety,
  filterPoolReleases,
  managerNotice,
  poolRolloutInfo,
  registryNotice,
  shortDigest,
  summarizeFleetRollout,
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

test("describes each pool's version and how many runners still run an older one", () => {
  expect(describePoolRelease({ ...pool, runners: 3, outdated: 0 })).toBe(
    "Pool pool-a runs 0.2.0 (3 runners).",
  );
  expect(describePoolRelease({ ...pool, runners: 3, outdated: 1 })).toBe(
    "Pool pool-a runs 0.2.0 (3 runners, 1 on an older version).",
  );
  expect(describePoolRelease({ ...pool, runners: 1, outdated: 1 })).toBe(
    "Pool pool-a runs 0.2.0 (1 runner, all on an older version).",
  );
});

test("MagicKites's update notice and a failed check are worded for the reader", () => {
  expect(managerNotice(view({}))).toContain(
    "Version 0.3.0 is available. Update the MagicKites image.",
  );
  expect(
    managerNotice(
      view({ manager: { version: "0.3.0", updateAvailable: false } }),
    ),
  ).toBeNull();
  expect(checkProblem(view({}))).toBeNull();
  expect(checkProblem(view({ error: "unavailable" }))).toBe(
    "Couldn't check for new versions: GitHub couldn't be reached.",
  );
  expect(checkProblem(view({ error: "unexpected-gateway-error" }))).toBe(
    "Couldn't check for new versions: unexpected gateway error.",
  );
  expect(registryNotice(view({}))).toBeNull();
  expect(registryNotice(view({ registryConfigured: false }))).toContain(
    "Bunny image registry",
  );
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

test("summarizes fleet-wide version drift, separating latest-release coverage from pool-target convergence", () => {
  const latestDigest = digest("f");
  const pools: PoolReleaseView[] = [
    {
      ...pool,
      poolId: "on-latest",
      version: "0.3.0",
      digest: latestDigest,
      runners: 4,
      outdated: 0,
      upgradeAvailable: false,
    },
    {
      ...pool,
      poolId: "rolling",
      version: "0.3.0",
      digest: latestDigest,
      runners: 4,
      outdated: 1,
      upgradeAvailable: false,
    },
    {
      ...pool,
      poolId: "needs-upgrade",
      version: "0.2.0",
      digest: digest("a"),
      runners: 2,
      outdated: 0,
      upgradeAvailable: true,
    },
    {
      ...pool,
      poolId: "pilot",
      version: "0.3.0-pilot.1",
      digest: digest("b"),
      runners: 1,
      outdated: 0,
      upgradeAvailable: false,
    },
    {
      ...pool,
      poolId: "unpinned",
      version: "dev",
      digest: null,
      runners: 1,
      outdated: 0,
      upgradeAvailable: false,
    },
  ];

  const summary = summarizeFleetRollout(view({ pools }));
  expect(summary).toEqual({
    latestKnown: true,
    totalPools: 5,
    onLatestPools: 2,
    outdatedPools: 1,
    customPools: 1,
    unpinnedPools: 1,
    unknownPools: 0,
    customOrUnpinnedPools: 2,
    upgradingPools: 1,
    totalRunners: 12,
    onLatestRunners: 7,
    customOrUnpinnedRunners: 2,
    onTargetRunners: 11,
    outdatedRunners: 2,
    upgradingRunners: 1,
    targetConvergedPercent: 92,
    rolloutPercent: 58,
  });

  // When the latest release is unknown, pinned pools are reported as unknown rather than custom.
  const unknownLatest = summarizeFleetRollout(
    view({
      latest: null,
      pools: [
        {
          ...pool,
          poolId: "pinned",
          version: "0.3.0",
          digest: digest("a"),
          runners: 2,
          outdated: 0,
          upgradeAvailable: false,
        },
        {
          ...pool,
          poolId: "unpinned",
          version: "dev",
          digest: null,
          runners: 1,
          outdated: 0,
          upgradeAvailable: false,
        },
      ],
    }),
  );
  expect(unknownLatest).toMatchObject({
    latestKnown: false,
    onLatestPools: 0,
    customPools: 0,
    unpinnedPools: 1,
    unknownPools: 1,
    onTargetRunners: 3,
    targetConvergedPercent: 100,
    rolloutPercent: null,
  });
  expect(
    poolRolloutInfo(
      { ...pool, digest: digest("a"), upgradeAvailable: false },
      null,
    ).drift,
  ).toBe("unknown");

  // A 100% custom/unpinned fleet is 100% converged on pool targets, but 0% on the latest published release.
  const customOnly = summarizeFleetRollout(
    view({
      pools: [
        {
          ...pool,
          poolId: "pilot",
          version: "0.3.0-pilot.1",
          digest: digest("b"),
          runners: 2,
          outdated: 0,
          upgradeAvailable: false,
        },
        {
          ...pool,
          poolId: "unpinned",
          version: "dev",
          digest: null,
          runners: 1,
          outdated: 0,
          upgradeAvailable: false,
        },
      ],
    }),
  );
  expect(customOnly).toMatchObject({
    totalPools: 2,
    onLatestPools: 0,
    customPools: 1,
    unpinnedPools: 1,
    onLatestRunners: 0,
    customOrUnpinnedRunners: 3,
    onTargetRunners: 3,
    targetConvergedPercent: 100,
    rolloutPercent: 0,
  });

  // Scaled-to-zero fleets compute coverage from pool targets instead of dividing by zero.
  const scaledToZero = summarizeFleetRollout(
    view({
      pools: [
        {
          ...pool,
          poolId: "a",
          digest: latestDigest,
          runners: 0,
          outdated: 0,
          upgradeAvailable: false,
        },
        {
          ...pool,
          poolId: "b",
          digest: digest("a"),
          runners: 0,
          outdated: 0,
          upgradeAvailable: true,
        },
      ],
    }),
  );
  expect(scaledToZero.totalRunners).toBe(0);
  expect(scaledToZero.rolloutPercent).toBe(50);
  expect(scaledToZero.targetConvergedPercent).toBe(100);
  expect(poolRolloutInfo(pools[1]!, view({}).latest)).toEqual({
    drift: "latest",
    upgrading: true,
    onTargetRunners: 3,
    staleRunners: 1,
    rolloutPercent: 75,
  });
  expect(
    poolRolloutInfo(
      {
        ...pool,
        runners: 0,
        outdated: 0,
        digest: null,
        upgradeAvailable: false,
      },
      view({}).latest,
    ).rolloutPercent,
  ).toBeNull();
});

test("filters pools by status and search text, formats short digests, and explains rollback safety", () => {
  const pools: PoolReleaseView[] = [
    {
      ...pool,
      poolId: "linux-fast",
      version: "0.3.0",
      digest: digest("f"),
      runners: 3,
      outdated: 0,
      upgradeAvailable: false,
    },
    {
      ...pool,
      poolId: "linux-gpu",
      version: "0.2.0",
      digest: digest("a"),
      runners: 2,
      outdated: 0,
      upgradeAvailable: true,
    },
    {
      ...pool,
      poolId: "mac-arm",
      version: "0.3.0",
      digest: digest("f"),
      runners: 4,
      outdated: 2,
      upgradeAvailable: false,
      previous: { version: "0.2.0", digest: digest("e") },
    },
  ];

  expect(filterPoolReleases(pools, "", "all").map((p) => p.poolId)).toEqual([
    "linux-fast",
    "linux-gpu",
    "mac-arm",
  ]);
  expect(
    filterPoolReleases(pools, "", "outdated").map((p) => p.poolId),
  ).toEqual(["linux-gpu"]);
  expect(
    filterPoolReleases(pools, "", "up-to-date").map((p) => p.poolId),
  ).toEqual(["linux-fast"]);
  expect(
    filterPoolReleases(pools, "", "upgrading").map((p) => p.poolId),
  ).toEqual(["mac-arm"]);
  expect(filterPoolReleases(pools, "GPU", "all").map((p) => p.poolId)).toEqual([
    "linux-gpu",
  ]);
  expect(
    filterPoolReleases(pools, "aaaaaa", "all").map((p) => p.poolId),
  ).toEqual(["linux-gpu"]);

  expect(shortDigest(digest("a"))).toBe("sha256:aaaaaaaaaaaa");
  expect(shortDigest(null)).toBeNull();
  expect(describeRolloutSafety(pools[2]!)).toContain("one at a time");
  expect(describeRolloutSafety(pools[2]!)).toContain(
    "Going back restores 0.2.0 (sha256:eeeeeeeeeeee)",
  );
});

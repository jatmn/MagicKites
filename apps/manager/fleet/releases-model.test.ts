import { expect, test } from "bun:test";
import { checkProblem, describePoolRelease, managerNotice, registryNotice, type ReleasesView } from "../../web/releases-model.ts";
import { describeActivity } from "../../web/activity-model.ts";

const pool = { poolId: "pool-a", revision: 1, version: "0.2.0", digest: null, previous: null, reducedCapacity: false, changedBy: null, changedAt: null, upgradeAvailable: true };
const view = (overrides: Partial<ReleasesView>): ReleasesView => ({
  latest: { version: "0.3.0", tag: "v0.3.0", prerelease: false, publishedAt: null, url: "https://github.com/x/y", notes: "", digest: "d", agentVersion: "3" },
  checkedAt: 1, error: null, manager: { version: "0.2.0", updateAvailable: true }, registryConfigured: true, pools: [], ...overrides,
});

test("describes each pool's release and how many runners still run an older one", () => {
  expect(describePoolRelease({ ...pool, runners: 3, outdated: 0 })).toBe("Pool pool-a runs 0.2.0 (3 runners).");
  expect(describePoolRelease({ ...pool, runners: 3, outdated: 1 })).toBe("Pool pool-a runs 0.2.0 (3 runners, 1 on an older release).");
  expect(describePoolRelease({ ...pool, runners: 1, outdated: 1 })).toBe("Pool pool-a runs 0.2.0 (1 runner, all on an older release).");
});

test("the manager's update notice and a failed check are worded for the reader", () => {
  expect(managerNotice(view({}))).toContain("Release 0.3.0 is out; this manager runs 0.2.0.");
  expect(managerNotice(view({ manager: { version: "0.3.0", updateAvailable: false } }))).toBeNull();
  expect(checkProblem(view({}))).toBeNull();
  expect(checkProblem(view({ error: "unavailable" }))).toBe("The last update check failed: GitHub couldn't be reached.");
  expect(registryNotice(view({}))).toBeNull();
  expect(registryNotice(view({ registryConfigured: false }))).toContain("BK_BUNNY_RELEASE_REGISTRY_ID");
});

test("describes a release change in the activity feed", () => {
  expect(describeActivity({ at: 1, kind: "release", poolId: "pool-a", actor: "github:7", action: "release-changed", detail: { version: "0.3.0", previousVersion: "0.2.0" } }))
    .toBe("Release for pool pool-a changed from 0.2.0 to 0.3.0 by GitHub user 7.");
});

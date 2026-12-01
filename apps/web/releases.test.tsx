import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReleaseDetails } from "./releases.tsx";
import type { ReleasesView } from "./releases-model.ts";

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const view: ReleasesView = {
  latest: null, checkedAt: null, error: null, manager: { version: "dev", updateAvailable: false }, registryConfigured: false,
  pools: [{
    poolId: "pool-a", revision: 3, version: "0.1.0-pilot.1", digest: digest("a"), previous: { version: "0.1.0", digest: digest("b") },
    reducedCapacity: false, changedBy: null, changedAt: null, runners: 1, outdated: 0, upgradeAvailable: false,
  }],
};

test("an Admin can pin an unpublished release by version and digest, and go back from the same place", () => {
  const admin = renderToStaticMarkup(<ReleaseDetails view={view} change={() => {}}
    capabilities={["view-policy", "change-pool-release", "upgrade", "rollback"]} />);
  expect(admin).toContain("Go back to 0.1.0");
  expect(admin).toContain('name="version" value="0.1.0-pilot.1"');
  expect(admin).toContain(`pattern="sha256:[0-9a-f]{64}" name="digest" value="${digest("a")}"`);
  expect(admin).toContain("Set release");

  const manager = renderToStaticMarkup(<ReleaseDetails view={view} change={() => {}}
    capabilities={["view-policy", "edit-scaling-policy"]} />);
  expect(manager).not.toContain("<form");
  expect(manager).not.toContain("Go back to");
});

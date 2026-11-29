/** The Releases view as the manager sends it, and its wording. */

export interface PoolReleaseView {
  poolId: string;
  revision: number;
  version: string;
  digest: string | null;
  previous: { version: string; digest: string } | null;
  reducedCapacity: boolean;
  changedBy: string | null;
  changedAt: number | null;
  runners: number;
  outdated: number;
  upgradeAvailable: boolean;
}

export interface ReleasesView {
  latest: {
    version: string; tag: string; prerelease: boolean; publishedAt: string | null; url: string; notes: string; digest: string; agentVersion: string;
  } | null;
  checkedAt: number | null;
  error: string | null;
  manager: { version: string; updateAvailable: boolean };
  /** Whether the operator named the registry that pulls published images; without it no pool is offered one. */
  registryConfigured: boolean;
  pools: PoolReleaseView[];
}

/** One line for a pool: its release and how far its runners have moved to it. */
export function describePoolRelease(pool: PoolReleaseView): string {
  const runners = pool.runners === 1 ? "1 runner" : `${pool.runners} runners`;
  const moving = pool.outdated === 0 ? "" : pool.outdated === pool.runners ? ", all on an older release" : `, ${pool.outdated} on an older release`;
  return `Pool ${pool.poolId} runs ${pool.version} (${runners}${moving}).`;
}

/** The manager's own update notice, or null when there is nothing to say. */
export function managerNotice(view: ReleasesView): string | null {
  if (!view.latest || !view.manager.updateAvailable) return null;
  return `Release ${view.latest.version} is out; this manager runs ${view.manager.version}. Update the manager container's image to the release's digest.`;
}

/** Why no pool is offered the published release, when that's the operator's to set up. */
export function registryNotice(view: ReleasesView): string | null {
  if (!view.latest || view.registryConfigured) return null;
  return "Pools aren't offered published releases until BK_BUNNY_RELEASE_REGISTRY_ID names the Bunny registry that pulls the project's runner images.";
}

/** Why the last check failed, while a release found earlier may still be shown. */
export function checkProblem(view: ReleasesView): string | null {
  if (!view.error) return null;
  const why: Record<string, string> = {
    "unavailable": "GitHub couldn't be reached",
    "invalid-response": "the release's details didn't check out",
    "no-release": "no release has been published on this channel yet",
  };
  return `The last update check failed: ${why[view.error] ?? view.error}.`;
}

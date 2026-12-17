import { humanizeCode } from "./dashboard-labels.ts";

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
    version: string;
    tag: string;
    prerelease: boolean;
    publishedAt: string | null;
    url: string;
    notes: string;
    digest: string;
    agentVersion: string;
  } | null;
  checkedAt: number | null;
  error: string | null;
  manager: { version: string; updateAvailable: boolean };
  /** Whether the operator named the registry that pulls published images; without it no pool is offered one. */
  registryConfigured: boolean;
  pools: PoolReleaseView[];
}

const releaseReasons: Readonly<Record<string, string>> = {
  "upgrade-smoke-not-configured":
    "To replace active runners, configure BK_BUNNY_UPGRADE_SMOKE_PIPELINE or scale the pool to zero runners first.",
  "upgrade-smoke-cluster-mismatch":
    "The upgrade smoke pipeline belongs to a different Buildkite cluster than this pool.",
  "release-not-pullable":
    "The pool has no matching image pin, or the registry or repository doesn't match this digest.",
  "revision-conflict":
    "Someone else changed these settings. After the pool reloads, review the version and try again.",
  "runner-inventory-changed":
    "The pool's runners changed. After the pool reloads, check its runners and try again.",
  unchanged: "The pool already runs that version and image.",
  "upgrade-smoke-pipeline-unavailable":
    "Buildkite couldn't verify the upgrade smoke pipeline. Check the pipeline and the token's read_pipelines permission.",
  "releases-unavailable":
    "Versions are unavailable. Check the current version and try again.",
};

export function releaseFailure(error?: string, detail?: string) {
  const message =
    error && Object.hasOwn(releaseReasons, error)
      ? releaseReasons[error]
      : error && humanizeCode(error)
        ? `The version couldn't be changed: ${humanizeCode(error)}.`
        : "The version couldn't be changed.";
  return detail?.trim() ? `${message} ${detail.trim()}` : message;
}

/** One line for a pool: its version and how far its runners have moved to it. */
export function describePoolRelease(pool: PoolReleaseView): string {
  const runners = pool.runners === 1 ? "1 runner" : `${pool.runners} runners`;
  const moving =
    pool.outdated === 0
      ? ""
      : pool.outdated === pool.runners
        ? ", all on an older version"
        : `, ${pool.outdated} on an older version`;
  return `Pool ${pool.poolId} runs ${pool.version} (${runners}${moving}).`;
}

/** MagicKites's own update notice, or null when there is nothing to say. */
export function managerNotice(view: ReleasesView): string | null {
  if (!view.latest || !view.manager.updateAvailable) return null;
  return `Version ${view.latest.version} is available. Update the MagicKites image.`;
}

/** Why no pool is offered the published version, when that's the admin's to set up. */
export function registryNotice(view: ReleasesView): string | null {
  if (!view.latest || view.registryConfigured) return null;
  return "To offer published runner versions to pools, ask your admin to set the Bunny image registry in MagicKites's server settings.";
}

/** Why the last check failed, while a version found earlier may still be shown. */
export function checkProblem(view: ReleasesView): string | null {
  if (!view.error) return null;
  const why: Record<string, string> = {
    unavailable: "GitHub couldn't be reached",
    "invalid-response": "the release details didn't check out",
    "no-release": "no release has been published on this channel yet",
  };
  if (why[view.error])
    return `Couldn't check for new versions: ${why[view.error]}.`;
  const detail = humanizeCode(view.error);
  return detail
    ? `Couldn't check for new versions: ${detail}.`
    : "Couldn't check for new versions.";
}

export type PoolDriftKind =
  "latest" | "outdated" | "custom" | "unpinned" | "unknown";
export type PoolReleaseFilter = "all" | "outdated" | "up-to-date" | "upgrading";

export interface PoolRolloutInfo {
  drift: PoolDriftKind;
  upgrading: boolean;
  onTargetRunners: number;
  staleRunners: number;
  /** Percentage of runners already on this pool's target digest, or null when the pool has no runners. */
  rolloutPercent: number | null;
}

export interface FleetRolloutSummary {
  latestKnown: boolean;
  totalPools: number;
  onLatestPools: number;
  outdatedPools: number;
  customPools: number;
  unpinnedPools: number;
  unknownPools: number;
  customOrUnpinnedPools: number;
  upgradingPools: number;
  totalRunners: number;
  /** Runners on target only for pools targeting the latest published release. */
  onLatestRunners: number;
  /** Runners on target for custom-pinned or unpinned pools. */
  customOrUnpinnedRunners: number;
  /** Runners on their pool's configured target (not stale/upgrading). */
  onTargetRunners: number;
  outdatedRunners: number;
  upgradingRunners: number;
  /** Percentage of runners converged on their pool's configured target (0..100). */
  targetConvergedPercent: number;
  /** Fleet-wide latest-release coverage percentage (0..100), or null when the latest release is unknown. */
  rolloutPercent: number | null;
}

/** Short display form of a sha256 digest while keeping the full digest for tooltips. */
export function shortDigest(digest: string | null): string | null {
  if (!digest) return null;
  return digest.startsWith("sha256:")
    ? digest.slice(0, 19)
    : digest.slice(0, 12);
}

/** Classify a pool's release drift and in-flight runner rollout progress. */
export function poolRolloutInfo(
  pool: PoolReleaseView,
  latest: ReleasesView["latest"],
): PoolRolloutInfo {
  const total = Math.max(0, pool.runners);
  const staleRunners = Math.min(total, Math.max(0, pool.outdated));
  const onTargetRunners = total - staleRunners;
  const drift: PoolDriftKind =
    pool.digest === null
      ? "unpinned"
      : latest === null
        ? "unknown"
        : pool.upgradeAvailable
          ? "outdated"
          : pool.digest === latest.digest
            ? "latest"
            : "custom";
  return {
    drift,
    upgrading: staleRunners > 0,
    onTargetRunners,
    staleRunners,
    rolloutPercent:
      total === 0 ? null : Math.round((onTargetRunners / total) * 100),
  };
}

/** Summarize version drift and rollout completion across all visible pools. */
export function summarizeFleetRollout(view: ReleasesView): FleetRolloutSummary {
  const latestKnown = view.latest !== null;
  let onLatestPools = 0;
  let outdatedPools = 0;
  let customPools = 0;
  let unpinnedPools = 0;
  let unknownPools = 0;
  let upgradingPools = 0;
  let totalRunners = 0;
  let onLatestRunners = 0;
  let customOrUnpinnedRunners = 0;
  let onTargetRunners = 0;
  let outdatedRunners = 0;
  let upgradingRunners = 0;

  for (const pool of view.pools) {
    const info = poolRolloutInfo(pool, view.latest);
    if (info.drift === "latest") onLatestPools++;
    else if (info.drift === "outdated") outdatedPools++;
    else if (info.drift === "custom") customPools++;
    else if (info.drift === "unpinned") unpinnedPools++;
    else unknownPools++;
    if (info.upgrading) upgradingPools++;

    const total = info.onTargetRunners + info.staleRunners;
    totalRunners += total;
    onTargetRunners += info.onTargetRunners;
    upgradingRunners += info.staleRunners;
    if (info.drift === "latest") onLatestRunners += info.onTargetRunners;
    else if (info.drift === "outdated") outdatedRunners += info.onTargetRunners;
    else if (info.drift === "custom" || info.drift === "unpinned")
      customOrUnpinnedRunners += info.onTargetRunners;
  }

  const totalPools = view.pools.length;
  const customOrUnpinnedPools = customPools + unpinnedPools;
  const targetConvergedPercent =
    totalRunners > 0
      ? Math.round((onTargetRunners / totalRunners) * 100)
      : totalPools > 0
        ? Math.round(((totalPools - upgradingPools) / totalPools) * 100)
        : 100;
  const rolloutPercent = !latestKnown
    ? null
    : totalRunners > 0
      ? Math.round((onLatestRunners / totalRunners) * 100)
      : totalPools > 0
        ? Math.round((onLatestPools / totalPools) * 100)
        : 100;

  return {
    latestKnown,
    totalPools,
    onLatestPools,
    outdatedPools,
    customPools,
    unpinnedPools,
    unknownPools,
    customOrUnpinnedPools,
    upgradingPools,
    totalRunners,
    onLatestRunners,
    customOrUnpinnedRunners,
    onTargetRunners,
    outdatedRunners,
    upgradingRunners,
    targetConvergedPercent,
    rolloutPercent,
  };
}

/** Filter pools by search text (pool ID, version, or digest) and rollout status. */
export function filterPoolReleases(
  pools: readonly PoolReleaseView[],
  query: string,
  status: PoolReleaseFilter,
): PoolReleaseView[] {
  const needle = query.trim().toLowerCase();
  return pools.filter((pool) => {
    const matchesStatus =
      status === "all" ||
      (status === "outdated" && pool.upgradeAvailable) ||
      (status === "upgrading" && pool.outdated > 0) ||
      (status === "up-to-date" &&
        !pool.upgradeAvailable &&
        pool.outdated === 0);
    if (!matchesStatus) return false;
    if (!needle) return true;
    return (
      pool.poolId.toLowerCase().includes(needle) ||
      pool.version.toLowerCase().includes(needle) ||
      (pool.digest?.toLowerCase().includes(needle) ?? false)
    );
  });
}

/** Concise note explaining one-at-a-time replacement and rollback safety for a pool. */
export function describeRolloutSafety(pool: PoolReleaseView): string {
  const replacement =
    "Runners are replaced one at a time; running jobs finish before an older runner shuts down.";
  if (!pool.previous) return replacement;
  const prevDigest = shortDigest(pool.previous.digest);
  return `${replacement} Going back restores ${pool.previous.version}${prevDigest ? ` (${prevDigest})` : ""} the same way.`;
}

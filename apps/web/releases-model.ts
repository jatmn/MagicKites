import { humanizeCode } from "./dashboard-labels.ts";

/** The Releases view as the manager sends it, and its wording. */

export interface VersionPin {
  version: string;
  digest: string;
}

export interface PoolReleaseView {
  powerOff?: boolean;
  liveDigest?: string | null;
  versions?: VersionPin[];
  discoveryError?: "no-versions" | "partial" | "registry-unavailable" | null;
  smokeError?:
    | "upgrade-smoke-not-configured"
    | "upgrade-smoke-cluster-mismatch"
    | "upgrade-smoke-pipeline-unavailable"
    | null;
  poolId: string;
  revision: number;
  version: string;
  digest: string | null;
  previous: VersionPin | null;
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
  upgradeSmokeConfigured?: boolean;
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
    "Couldn't verify the upgrade smoke pipeline. Retry or check the manager logs.",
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

/** MagicKites's own update notice, or null when there is nothing to say. */
export function managerNotice(view: ReleasesView): string | null {
  if (!view.latest || !view.manager.updateAvailable) return null;
  return `Version ${view.latest.version} is available. Update the MagicKites image.`;
}

export const releaseStatuses = {
  current: { label: "Up to date", tone: "good" },
  available: { label: "Update available", tone: "attention" },
  updating: { label: "Updating", tone: "active" },
  pinned: { label: "Pinned", tone: "inactive" },
  unpinned: { label: "Image needed", tone: "attention" },
} as const;

export type PoolReleaseFilter = "all" | keyof typeof releaseStatuses;

export function samePin(
  a: VersionPin | null | undefined,
  b: Pick<PoolReleaseView, "version" | "digest">,
) {
  return a?.version === b.version && a.digest === b.digest;
}

export function releaseStatus(pool: PoolReleaseView) {
  if (!pool.digest) return "unpinned";
  if (pool.outdated > 0) return "updating";
  if (pool.upgradeAvailable && pool.versions?.length) return "available";
  if (!pool.discoveryError && samePin(pool.versions?.[0], pool))
    return "current";
  return "pinned";
}

export function filterPoolReleases(
  pools: readonly PoolReleaseView[],
  query: string,
  status: PoolReleaseFilter,
) {
  const needle = query.trim().toLowerCase();
  return pools.filter(
    (pool) =>
      (status === "all" || releaseStatus(pool) === status) &&
      [
        pool.poolId,
        pool.version,
        pool.digest,
        pool.versions?.[0]?.version,
      ].some((value) => value?.toLowerCase().includes(needle)),
  );
}

// A rollback may match every live runner even while the chosen version differs.
export function replacementBlocked(pool: PoolReleaseView, digest: string) {
  return (
    pool.runners > 0 &&
    pool.liveDigest !== digest &&
    (pool.smokeError === "upgrade-smoke-not-configured" ||
      pool.smokeError === "upgrade-smoke-cluster-mismatch")
  );
}

export function releaseWarnings(pools: readonly PoolReleaseView[]) {
  const messages = new Map<string, string[]>();
  function add(message: string, poolId: string) {
    const ids = messages.get(message) ?? [];
    ids.push(poolId);
    messages.set(message, ids);
  }
  for (const pool of pools) {
    if (!pool.digest) {
      add("Pin a runner image before changing versions", pool.poolId);
      continue;
    }
    if (pool.discoveryError === "partial")
      add(
        "Incomplete version list. Check registry tags and retry",
        pool.poolId,
      );
    else if (pool.discoveryError === "no-versions")
      add("Publish a version tag for this runner image", pool.poolId);
    else if (pool.discoveryError || !pool.versions?.length)
      add(
        "Couldn’t load versions. Check registry access and retry",
        pool.poolId,
      );
    if (!pool.runners) continue;
    if (pool.smokeError === "upgrade-smoke-not-configured")
      add(
        "Set BK_BUNNY_UPGRADE_SMOKE_PIPELINE or scale to zero before replacement",
        pool.poolId,
      );
    if (pool.smokeError === "upgrade-smoke-cluster-mismatch")
      add(
        "Choose a smoke pipeline in the pool’s cluster or scale to zero",
        pool.poolId,
      );
    if (pool.smokeError === "upgrade-smoke-pipeline-unavailable")
      add("Smoke check failed. Check pipeline access and retry", pool.poolId);
  }
  return Array.from(
    messages,
    ([message, ids]) => `${ids.join(", ")} — ${message}.`,
  );
}

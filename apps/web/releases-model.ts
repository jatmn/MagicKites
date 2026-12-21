import { describeOperationCode } from "./activity-model.ts";
import { humanizeCode } from "./dashboard-labels.ts";
import { dateTime } from "./format.ts";

/** The Releases view as the manager sends it, and its wording. */

export interface VersionPin {
  version: string;
  digest: string;
}

/** What a pool's rollout to its release and runner setup is doing, from the manager's stored state. */
export interface RolloutView {
  state:
    | "replacing"
    | "smoke-failed"
    | "needs-attention"
    | "waiting-for-busy"
    | "waiting-for-paused"
    | "registry-error"
    | "waiting";
  /** A smoke, discovery or operation code that explains the state. */
  reason: string | null;
  /** When the state last changed. */
  since: number | null;
  runners: number;
  /** Runners still on an older release or runner setup. */
  remaining: number;
  /** Runners being replaced or holding the rollout up. */
  runnerIds: string[];
  /** Outdated runners idle now, which a retry can replace. */
  candidates: string[];
  /**
   * Jobs the blocking busy runners run, which a Force update ends: canceled through Buildkite, or
   * interrupted when the runner's app is deleted.
   */
  jobs?: { runnerId: string; jobId: string; canceled?: boolean }[];
  /**
   * The replacement whose smoke check failed, which a pool Manager can run again. `queued` once a retry was
   * asked for and the engine hasn't started it.
   */
  smokeRetry?: { operationId: string; queued: boolean };
}

export interface PoolReleaseView {
  rollout?: RolloutView | null;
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

const rolloutLabels: Record<RolloutView["state"], string> = {
  replacing: "Replacing runners",
  "waiting-for-busy": "Waiting for a busy runner",
  "waiting-for-paused": "Waiting for paused runners",
  "smoke-failed": "Smoke check failed",
  "needs-attention": "Update needs attention",
  "registry-error": "Registry error",
  waiting: "Waiting to replace runners",
};

/** The label for a state whose reason is a smoke check code: only a failed check reads as failed. */
function smokeLabel(state: RolloutView["state"], reason: string | null) {
  if (!reason?.startsWith("upgrade-smoke-")) return undefined;
  if (state === "smoke-failed")
    return reason === "upgrade-smoke-failed"
      ? "Smoke check failed"
      : "Smoke check can’t run";
  if (state !== "needs-attention") return undefined;
  return reason === "upgrade-smoke-unconfirmed" ||
    reason.startsWith("upgrade-smoke-read-") ||
    reason.startsWith("upgrade-smoke-agent-read-")
    ? "Smoke check unconfirmed"
    : "Smoke check didn’t start";
}

function runnerList(ids: readonly string[]) {
  return ids.length > 3
    ? `${ids.slice(0, 3).join(", ")} and ${ids.length - 3} more`
    : ids.join(", ");
}

/** The rollout's state, its badge tone and one sentence on what it waits for, with when it last changed. */
export function rolloutStatus(rollout: RolloutView) {
  const { state, reason, runnerIds } = rollout;
  const reasonText =
    reason === "budget-hold"
      ? "a budget hold is active"
      : describeOperationCode(reason);
  const detail =
    state === "replacing"
      ? runnerIds.length
        ? `Replacing ${runnerList(runnerIds)}.`
        : "Replacing a runner."
      : state === "waiting-for-busy"
        ? `${runnerList(runnerIds)} ${runnerIds.length === 1 ? "is" : "are"} running a job. Each runner is replaced once its job finishes.`
        : state === "waiting-for-paused"
          ? reason === "pool-off"
            ? "The pool is off or scaled to zero. The update continues when it runs again."
            : `${runnerList(runnerIds)} ${runnerIds.length === 1 ? "is" : "are"} paused. Resume ${runnerIds.length === 1 ? "it" : "them"} so the update can replace ${runnerIds.length === 1 ? "it" : "them"}.`
          : state === "smoke-failed"
            ? ((reason && Object.hasOwn(releaseReasons, reason)
                ? releaseReasons[reason]
                : undefined) ??
              `The smoke check failed: ${reasonText ?? "no reason given"}.`)
            : state === "needs-attention"
              ? `The last replacement stopped: ${reasonText ?? "no reason given"}.`
              : state === "registry-error"
                ? "Couldn’t reach the image registry. Check registry access."
                : reasonText
                  ? `The last attempt waited: ${reasonText}.`
                  : "Waiting for the next check of idle runners.";
  return {
    label:
      state === "waiting-for-paused" && reason === "pool-off"
        ? "Waiting for the pool to run"
        : (smokeLabel(state, reason) ?? rolloutLabels[state]),
    tone:
      state === "smoke-failed" ||
      state === "needs-attention" ||
      state === "registry-error"
        ? ("attention" as const)
        : ("active" as const),
    detail:
      rollout.since === null
        ? detail
        : `${detail} Since ${dateTime.format(rollout.since)}.`,
  };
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
    // Versions still being discovered are neither missing nor incomplete yet.
    const discovered = pool.versions !== undefined || !!pool.discoveryError;
    if (discovered && pool.discoveryError === "partial")
      add(
        "Incomplete version list. Check registry tags and retry",
        pool.poolId,
      );
    else if (discovered && pool.discoveryError === "no-versions")
      add("Publish a version tag for this runner image", pool.poolId);
    else if (discovered && (pool.discoveryError || !pool.versions?.length))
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

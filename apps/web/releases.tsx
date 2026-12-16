import { useState } from "react";
import { createRoot } from "react-dom/client";
import { releasesLabels } from "./dashboard-labels.ts";
import { fetchJson, queries } from "./queries.ts";
import {
  failure,
  send,
  poolCapabilities,
  type EditorSession,
} from "./settings.ts";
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
  type PoolReleaseFilter,
  type PoolReleaseView,
  type ReleasesView,
} from "./releases-model.ts";
import { Icon } from "./icons.tsx";
import { CardTitle } from "./ui/card.tsx";
import { ActionButton, IconButton } from "./ui/icon-button.tsx";
import { InfoTip, MissingDash } from "./ui/info-tip.tsx";

const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
const releasesUnavailable = "Versions aren't available right now.";
type Change = (
  pool: PoolReleaseView,
  version: string,
  digest: string,
  reducedCapacity: boolean,
  verb: string,
) => void;
/** Typed version choices by pool, kept across reloads until a change for that pool is accepted. */
type Drafts = Map<string, { version: string; digest: string }>;

const filterLabels: ReadonlyArray<{ id: PoolReleaseFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "outdated", label: "Outdated" },
  { id: "up-to-date", label: "Up to date" },
  { id: "upgrading", label: releasesLabels.updating },
];

function PoolRelease({
  pool,
  latest,
  capabilities,
  change,
  drafts,
}: {
  pool: PoolReleaseView;
  latest: ReleasesView["latest"];
  capabilities: string[];
  change: Change;
  drafts?: Drafts | undefined;
}) {
  const draft = drafts?.get(pool.poolId);
  const [reduced, setReduced] = useState(false);
  const upgrade =
    latest && pool.upgradeAvailable && capabilities.includes("upgrade")
      ? latest
      : null;
  const previous = capabilities.includes("rollback") ? pool.previous : null;
  const info = poolRolloutInfo(pool, latest);
  const targetShort = shortDigest(pool.digest);
  const latestShort = shortDigest(latest?.digest ?? null);
  const previousShort = shortDigest(pool.previous?.digest ?? null);
  const driftBadge =
    info.drift === "latest"
      ? { tone: "good", label: "On latest" }
      : info.drift === "outdated"
        ? { tone: "attention", label: "Outdated" }
        : info.drift === "unpinned"
          ? { tone: "inactive", label: releasesLabels.notSetToVersion }
          : info.drift === "unknown"
            ? { tone: "inactive", label: releasesLabels.versionSet }
            : { tone: "active", label: releasesLabels.customVersion };

  return (
    <li className="release-pool">
      <div className="pool-heading">
        <p>
          <strong>{describePoolRelease(pool)}</strong>
        </p>
        <div className="pool-badges">
          <span className={`badge ${driftBadge.tone}`}>{driftBadge.label}</span>
          {info.upgrading && (
            <span className="badge attention">
              {releasesLabels.updating} · {info.staleRunners} older{" "}
              {info.staleRunners === 1 ? "runner" : "runners"}
            </span>
          )}
          {pool.runners > 0 && !info.upgrading && (
            <span className="badge good">
              {info.onTargetRunners}/{pool.runners} on chosen version
            </span>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        {pool.digest && targetShort ? (
          <span className="badge inactive" title={pool.digest}>
            Chosen image ID <code className="font-mono">{targetShort}</code>
          </span>
        ) : (
          <span className="badge inactive">{releasesLabels.noVersionSet}</span>
        )}
        {latest &&
          pool.digest &&
          (pool.digest === latest.digest ? (
            <span className="badge good" title={latest.digest}>
              {releasesLabels.sameAsLatest}
            </span>
          ) : (
            latestShort && (
              <span className="badge active" title={latest.digest}>
                Latest <code className="font-mono">{latestShort}</code>
              </span>
            )
          ))}
        {pool.previous && previousShort && (
          <span className="badge inactive" title={pool.previous.digest}>
            Previous {pool.previous.version}{" "}
            <code className="font-mono">{previousShort}</code>
          </span>
        )}
      </div>

      {pool.runners > 0 && info.rolloutPercent !== null && (
        <div className="grid gap-1">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="muted">{releasesLabels.updateProgress}</span>
            <span className="font-medium tabular-nums">
              {info.rolloutPercent}% on chosen version ({info.onTargetRunners}{" "}
              updated · {info.staleRunners} older)
            </span>
          </div>
          <meter
            className="metric-track"
            min={0}
            max={pool.runners}
            value={info.onTargetRunners}
            aria-label={`Pool ${pool.poolId} update progress: ${info.onTargetRunners} of ${pool.runners} runners on chosen version`}
          />
        </div>
      )}

      {(upgrade || previous || info.upgrading) && (
        <p className="muted text-xs">{describeRolloutSafety(pool)}</p>
      )}

      {(upgrade || previous) && (
        <div className="settings-actions">
          {upgrade && (
            <>
              <ActionButton
                icon="upgrade"
                variant="default"
                onClick={() =>
                  change(
                    pool,
                    upgrade.version,
                    upgrade.digest,
                    reduced,
                    "Update",
                  )
                }
              >
                Update to {upgrade.version}
              </ActionButton>
              <label className="field-check">
                <input
                  type="checkbox"
                  checked={reduced}
                  onChange={(event) => setReduced(event.target.checked)}
                />
                Allow one fewer runner while replacing, if the pool is full
              </label>
            </>
          )}
          {previous && (
            <ActionButton
              icon="undo"
              variant="outline"
              onClick={() =>
                change(
                  pool,
                  previous.version,
                  previous.digest,
                  pool.reducedCapacity,
                  "Move",
                )
              }
            >
              Go back to {previous.version}
            </ActionButton>
          )}
        </div>
      )}
      {capabilities.includes("change-pool-release") &&
        capabilities.includes("upgrade") &&
        (pool.digest === null ? (
          <p className="muted">
            Pool {pool.poolId} needs a chosen runner image before its version
            can be changed.
          </p>
        ) : (
          <form
            className="settings-form release-pin"
            aria-label={`Set the version for pool ${pool.poolId}`}
            onInput={(event) => {
              const fields = new FormData(event.currentTarget);
              drafts?.set(pool.poolId, {
                version: String(fields.get("version") ?? ""),
                digest: String(fields.get("digest") ?? ""),
              });
            }}
            onSubmit={(event) => {
              event.preventDefault();
              const fields = new FormData(event.currentTarget);
              change(
                pool,
                String(fields.get("version") ?? "").trim(),
                String(fields.get("digest") ?? "").trim(),
                false,
                "Move",
              );
            }}
          >
            <div className="form-grid">
              <label className="field">
                Version
                <input
                  name="version"
                  required
                  maxLength={128}
                  defaultValue={draft?.version ?? pool.version}
                />
              </label>
              <label className="field">
                <span>
                  {releasesLabels.imageIdLabel}{" "}
                  <InfoTip text={releasesLabels.imageIdTooltip} />
                </span>
                <input
                  name="digest"
                  required
                  maxLength={71}
                  pattern="sha256:[0-9a-f]{64}"
                  defaultValue={draft?.digest ?? pool.digest}
                />
              </label>
            </div>
            <div className="form-footer">
              <ActionButton icon="save" type="submit" variant="default">
                Set version
              </ActionButton>
              <span className="muted field-hint">
                {releasesLabels.customVersionHint}
              </span>
            </div>
          </form>
        ))}
    </li>
  );
}

export function ReleaseDetails({
  view,
  capabilities,
  session,
  change,
  drafts,
  initialQuery = "",
  initialFilter = "all",
}: {
  view: ReleasesView;
  capabilities: string[];
  session?: EditorSession | undefined;
  change: Change;
  drafts?: Drafts | undefined;
  initialQuery?: string | undefined;
  initialFilter?: PoolReleaseFilter | undefined;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [filter, setFilter] = useState<PoolReleaseFilter>(initialFilter);
  const notice = managerNotice(view);
  const problem = checkProblem(view);
  const registry = registryNotice(view);
  const { latest } = view;
  const summary = summarizeFleetRollout(view);
  const hasCustomOrUnpinned = summary.customOrUnpinnedPools > 0;
  const showTargetCoverage = !summary.latestKnown || hasCustomOrUnpinned;
  const headerTone =
    summary.outdatedPools > 0 || summary.upgradingPools > 0
      ? "attention"
      : !summary.latestKnown
        ? "inactive"
        : hasCustomOrUnpinned
          ? "active"
          : "good";
  const coveragePercent = showTargetCoverage
    ? summary.targetConvergedPercent
    : (summary.rolloutPercent ?? summary.targetConvergedPercent);
  const visiblePools = filterPoolReleases(view.pools, query, filter);
  const filterCounts: Record<PoolReleaseFilter, number> = {
    all: view.pools.length,
    outdated: view.pools.filter((pool) => pool.upgradeAvailable).length,
    "up-to-date": view.pools.filter(
      (pool) => !pool.upgradeAvailable && pool.outdated === 0,
    ).length,
    upgrading: view.pools.filter((pool) => pool.outdated > 0).length,
  };

  return (
    <>
      {notice && (
        <p className="notice" data-tone="warning">
          {notice}
        </p>
      )}
      <dl className="price-list">
        <div>
          <dt>{releasesLabels.magicKitesVersion}</dt>
          <dd>{view.manager.version}</dd>
        </div>
        <div>
          <dt>Latest published version</dt>
          <dd>
            {latest ? (
              <>
                {latest.version}
                {latest.prerelease ? " (prerelease)" : ""}{" "}
                {latest.url.startsWith("https://github.com/") && (
                  <a
                    className="job-link"
                    href={latest.url}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    <span>Release page</span>
                    <Icon name="external" size={13} />
                  </a>
                )}
              </>
            ) : (
              "None found"
            )}
          </dd>
        </div>
        <div>
          <dt>Published</dt>
          <dd>
            {latest?.publishedAt ? (
              dateTime.format(Date.parse(latest.publishedAt))
            ) : (
              <MissingDash reason="Publish date not reported" />
            )}
          </dd>
        </div>
        <div>
          <dt>Last checked</dt>
          <dd>
            {view.checkedAt ? dateTime.format(view.checkedAt) : "Not yet"}
          </dd>
        </div>
      </dl>
      {problem && <p className="muted">{problem}</p>}
      {registry && <p className="muted">{registry}</p>}
      {latest?.notes && (
        <details>
          <summary>Release notes</summary>
          <pre className="release-notes">{latest.notes}</pre>
        </details>
      )}

      {view.pools.length > 0 && (
        <section
          className="panel-section"
          aria-labelledby="fleet-drift-heading"
        >
          <div className="panel-section-heading">
            <h3 id="fleet-drift-heading">{releasesLabels.runnerVersions}</h3>
            <span className={`badge ${headerTone}`}>
              {!summary.latestKnown
                ? `${summary.targetConvergedPercent}% on pool's chosen version · latest version unavailable`
                : hasCustomOrUnpinned
                  ? `${summary.targetConvergedPercent}% on pool's chosen version · ${summary.onLatestPools} / ${summary.totalPools} pools on latest`
                  : `${coveragePercent}% updated`}
            </span>
          </div>
          <dl className="stat-tiles">
            <div>
              <dt>
                {showTargetCoverage
                  ? releasesLabels.onPoolChosenVersion
                  : releasesLabels.updateProgress}
              </dt>
              <dd>
                {coveragePercent}%
                <meter
                  className="metric-track mt-1.5"
                  min={0}
                  max={100}
                  value={coveragePercent}
                  aria-label={
                    showTargetCoverage
                      ? `On the pool's chosen version: ${coveragePercent}%`
                      : `Update progress: ${coveragePercent}%`
                  }
                />
                <small>
                  {!summary.latestKnown
                    ? summary.totalRunners > 0
                      ? `${summary.onTargetRunners} of ${summary.totalRunners} runners on chosen version · latest version unavailable`
                      : "Latest version unavailable"
                    : hasCustomOrUnpinned
                      ? summary.totalRunners > 0
                        ? `${summary.onTargetRunners} of ${summary.totalRunners} runners on chosen version · ${summary.onLatestRunners} on latest`
                        : `${summary.onLatestPools} / ${summary.totalPools} pools on latest`
                      : summary.totalRunners > 0
                        ? `${summary.onLatestRunners} of ${summary.totalRunners} runners on latest`
                        : `${summary.onLatestPools} of ${summary.totalPools} pools on latest`}
                </small>
              </dd>
            </div>
            <div>
              <dt>Pools by version</dt>
              <dd>
                {summary.latestKnown
                  ? `${summary.onLatestPools} / ${summary.totalPools}`
                  : `${summary.unknownPools} / ${summary.totalPools}`}
                <small>
                  {summary.latestKnown
                    ? `${summary.onLatestPools} / ${summary.totalPools} pools on latest · ${summary.outdatedPools} outdated · ${summary.customPools} custom · ${summary.unpinnedPools} not set`
                    : `${summary.unknownPools} version set · ${summary.unpinnedPools} not set · latest version unavailable`}
                </small>
              </dd>
            </div>
            <div>
              <dt>{releasesLabels.runnersByUpdateStatus}</dt>
              <dd>
                {summary.totalRunners}
                <small>
                  {summary.latestKnown ? (
                    <>
                      {summary.onLatestRunners} on latest
                      {summary.customOrUnpinnedRunners > 0
                        ? ` · ${summary.customOrUnpinnedRunners} custom or not set`
                        : ""}
                      {` · ${summary.outdatedRunners} outdated · ${summary.upgradingRunners} updating`}
                    </>
                  ) : (
                    `${summary.onTargetRunners} on chosen version · ${summary.upgradingRunners} updating · latest version unavailable`
                  )}
                </small>
              </dd>
            </div>
            <div>
              <dt>{releasesLabels.updatesInProgress}</dt>
              <dd>
                {summary.upgradingPools}
                <small>
                  {summary.upgradingPools === 0
                    ? "No pools currently replacing runners"
                    : `${summary.upgradingRunners} ${summary.upgradingRunners === 1 ? "runner" : "runners"} being replaced`}
                </small>
              </dd>
            </div>
          </dl>
        </section>
      )}

      {view.pools.length > 0 ? (
        <section
          className="panel-section"
          aria-labelledby="pool-releases-heading"
        >
          <div className="panel-section-heading">
            <h3 id="pool-releases-heading">Pool versions</h3>
            <p className="muted">
              Showing {visiblePools.length} of {view.pools.length}{" "}
              {view.pools.length === 1 ? "pool" : "pools"}
            </p>
          </div>
          <div className="filters panel-filters">
            <label className="search">
              Search pools
              <input
                type="search"
                value={query}
                placeholder="Pool ID, version, or image ID…"
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <div
              className="quick-filters col-span-full"
              role="group"
              aria-label="Filter pools by version status"
            >
              {filterLabels.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  className="filter-pill"
                  aria-pressed={filter === id}
                  onClick={() => setFilter(id)}
                >
                  {label} ({filterCounts[id]})
                </button>
              ))}
            </div>
          </div>
          {visiblePools.length > 0 ? (
            <ul className="releases">
              {visiblePools.map((pool) => (
                <PoolRelease
                  key={pool.poolId}
                  pool={pool}
                  latest={latest}
                  capabilities={
                    session
                      ? [...poolCapabilities(session, pool.poolId)]
                      : capabilities
                  }
                  change={change}
                  drafts={drafts}
                />
              ))}
            </ul>
          ) : (
            <div className="empty">
              <strong>No pools match this filter.</strong>
              <IconButton
                icon="filter-clear"
                size="card"
                label="Reset filters"
                tooltip="Reset filters"
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                }}
              />
            </div>
          )}
        </section>
      ) : (
        <p className="muted">No pools are available to this account.</p>
      )}
    </>
  );
}

/** Preserve pending writes across display refreshes within the same access lifetime. */
export function createReleases(container: HTMLElement) {
  const root = createRoot(container);
  let session: EditorSession | null = null;
  let accessGeneration = 0;
  let request = 0;
  let loadedAt = 0;
  let renderKey = 0;
  let view: ReleasesView | null = null;
  let changeRequest = 0;
  const releaseOutcomes = new Map<
    string,
    { attempt: number; unconfirmed: boolean }
  >();
  const drafts: Drafts = new Map();
  let changeStatus = "";
  let unchanged: {
    poolId: string;
    version: string;
    digest: string;
    message: string;
  } | null = null;
  let loadFailed = false;

  function render() {
    const messages: string[] = [];
    for (const [id, outcome] of releaseOutcomes) {
      if (outcome.unconfirmed) {
        messages.push(
          `MagicKites didn't confirm the version change for pool ${id}. Check its version before trying again.`,
        );
      }
    }
    if (changeStatus) messages.push(changeStatus);
    if (loadFailed) messages.push(releasesUnavailable);
    root.render(
      <>
        <CardTitle>Installed versions</CardTitle>
        <p className="muted" role="status">
          {messages.join(" ")}
        </p>
        {view && (
          <ReleaseDetails
            key={renderKey}
            session={session ?? undefined}
            view={view}
            capabilities={session?.capabilities.pool ?? []}
            change={(...args) => void change(...args)}
            drafts={drafts}
          />
        )}
      </>,
    );
  }

  async function change(
    pool: PoolReleaseView,
    version: string,
    digest: string,
    reducedCapacity: boolean,
    verb: string,
  ) {
    const editor = session;
    if (
      !editor ||
      !window.confirm(
        `${verb} pool ${pool.poolId} to ${version}? Its runners are replaced one at a time.`,
      )
    )
      return;
    const generation = accessGeneration;
    const attempt = ++changeRequest;
    // Edits typed while this write is pending replace the draft and outlive its success.
    const submitted = drafts.get(pool.poolId);
    const response = await send(
      `/v1/pools/${encodeURIComponent(pool.poolId)}/release`,
      editor,
      "PUT",
      { revision: pool.revision, version, digest, reducedCapacity },
    ).catch(() => null);
    const refusal =
      response?.status === 409
        ? ((await response
            .clone()
            .json()
            .catch(() => null)) as { error?: string } | null)
        : null;
    const message = !response
      ? ""
      : response.ok
        ? `Pool ${pool.poolId} is moving to ${version}.`
        : refusal?.error === "unchanged"
          ? `Pool ${pool.poolId} already runs ${version} with that image ID.`
          : await failure(response);
    if (accessGeneration !== generation) return;
    if (response?.ok && drafts.get(pool.poolId) === submitted)
      drafts.delete(pool.poolId);
    if ((releaseOutcomes.get(pool.poolId)?.attempt ?? 0) < attempt) {
      // A refusal doesn't resolve an earlier write. Keep both successes and timeouts in order.
      if (!response || response.ok)
        releaseOutcomes.set(pool.poolId, { attempt, unconfirmed: !response });
      changeStatus = message;
      unchanged =
        refusal?.error === "unchanged"
          ? { poolId: pool.poolId, version, digest, message }
          : null;
      render();
    }
    await load(true);
  }

  async function load(force = false) {
    const current = ++request;
    loadedAt = Date.now();
    const queryKey = ["manager-releases", accessGeneration] as const;
    try {
      // Readback after a write must start a fresh request if an earlier poll is still pending.
      if (force) {
        await queries.cancelQueries({ queryKey, exact: true });
        queries.removeQueries({ queryKey, exact: true });
      }
      const latest = await queries.fetchQuery({
        queryKey,
        staleTime: force ? 0 : 30_000,
        queryFn: ({ signal }) =>
          fetchJson<ReleasesView>("/v1/releases", signal),
      });
      if (current !== request) return;
      view = latest;
      if (force) renderKey++;
      // An overlapping write may have committed after the manager answered `unchanged`; any later read wins.
      const pin = unchanged;
      const shown =
        pin && changeStatus === pin.message
          ? latest.pools.find(({ poolId }) => poolId === pin.poolId)
          : undefined;
      if (
        pin &&
        shown &&
        (shown.version !== pin.version || shown.digest !== pin.digest)
      )
        changeStatus = "";
      loadFailed = false;
    } catch {
      if (current !== request) return;
      loadFailed = true;
    }
    render();
  }

  return {
    show(next: EditorSession) {
      session = next;
      if (!container.hidden) {
        this.poll();
        return;
      }
      container.hidden = false;
      render();
      void load();
    },
    hide() {
      accessGeneration++;
      request++;
      session = null;
      view = null;
      releaseOutcomes.clear();
      drafts.clear();
      unchanged = null;
      changeStatus = "";
      loadFailed = false;
      container.hidden = true;
      queries.removeQueries({ queryKey: ["manager-releases"] });
      root.render(null);
    },
    refresh: () => {
      if (!container.hidden) void load(true);
    },
    poll: () => {
      const editing =
        container.contains(document.activeElement) ||
        container.querySelector("input:checked") !== null;
      if (!container.hidden && !editing && Date.now() - loadedAt >= 60_000)
        void load();
    },
  };
}

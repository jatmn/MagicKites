import { useState } from "react";
import { createRoot } from "react-dom/client";
import { fetchJson, queries } from "./queries.ts";
import { failure, send, type EditorSession } from "./settings.ts";
import { checkProblem, describePoolRelease, managerNotice, registryNotice, type PoolReleaseView, type ReleasesView } from "./releases-model.ts";
import { Button } from "./ui/button.tsx";
import { CardTitle } from "./ui/card.tsx";

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const releasesUnavailable = "Releases are unavailable right now.";
type Change = (pool: PoolReleaseView, version: string, digest: string, reducedCapacity: boolean, verb: string) => void;
/** Typed release pins by pool, kept across reloads until a change for that pool is accepted. */
type Drafts = Map<string, { version: string; digest: string }>;

function PoolRelease({ pool, latest, capabilities, change, drafts }: {
  pool: PoolReleaseView; latest: ReleasesView["latest"]; capabilities: string[]; change: Change; drafts?: Drafts;
}) {
  const draft = drafts?.get(pool.poolId);
  const [reduced, setReduced] = useState(false);
  const upgrade = latest && pool.upgradeAvailable && capabilities.includes("upgrade") ? latest : null;
  const previous = capabilities.includes("rollback") ? pool.previous : null;
  return <li className="release-pool">
    <p><strong>{describePoolRelease(pool)}</strong></p>
    {(upgrade || previous) && <div className="settings-actions">
      {upgrade && <>
        <Button variant="default" onClick={() => change(pool, upgrade.version, upgrade.digest, reduced, "Upgrade")}>Upgrade to {upgrade.version}</Button>
        <label className="field-check">
          <input type="checkbox" checked={reduced} onChange={(event) => setReduced(event.target.checked)} />
          Allow one fewer runner while replacing, if the pool is full
        </label>
      </>}
      {previous && <Button onClick={() => change(pool, previous.version, previous.digest, pool.reducedCapacity, "Move")}>
        Go back to {previous.version}</Button>}
    </div>}
    {capabilities.includes("change-pool-release") && capabilities.includes("upgrade") && (pool.digest === null
      ? <p className="muted">Pool {pool.poolId} needs a pinned runner image before its release can be changed.</p>
      : <form className="settings-form release-pin" aria-label={`Set the release for pool ${pool.poolId}`} onInput={(event) => {
        const fields = new FormData(event.currentTarget);
        drafts?.set(pool.poolId, { version: String(fields.get("version") ?? ""), digest: String(fields.get("digest") ?? "") });
      }} onSubmit={(event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        change(pool, String(fields.get("version") ?? "").trim(), String(fields.get("digest") ?? "").trim(), false, "Move");
      }}>
        <div className="form-grid">
          <label className="field">Version
            <input name="version" required maxLength={128} defaultValue={draft?.version ?? pool.version} />
          </label>
          <label className="field">Linux AMD64 image digest
            <input name="digest" required maxLength={71} pattern="sha256:[0-9a-f]{64}" defaultValue={draft?.digest ?? pool.digest} />
          </label>
        </div>
        <div className="form-footer">
          <Button type="submit">Set release</Button>
          <span className="muted field-hint">Any version and digest, such as an unpublished pilot build.</span>
        </div>
      </form>)}
  </li>;
}

export function ReleaseDetails({ view, capabilities, change, drafts }: {
  view: ReleasesView; capabilities: string[]; change: Change; drafts?: Drafts;
}) {
  const notice = managerNotice(view);
  const problem = checkProblem(view);
  const registry = registryNotice(view);
  const { latest } = view;
  return <>
    {notice && <p className="notice" data-tone="warning">{notice}</p>}
    <dl className="price-list">
      <div><dt>This manager runs</dt><dd>{view.manager.version}</dd></div>
      <div><dt>Latest published release</dt><dd>{latest ? <>
        {latest.version}{latest.prerelease ? " (prerelease)" : ""}{" "}
        {latest.url.startsWith("https://github.com/") &&
          <a href={latest.url} rel="noopener noreferrer" target="_blank">Release page</a>}
      </> : "None found"}</dd></div>
      <div><dt>Published</dt><dd>{latest?.publishedAt ? dateTime.format(Date.parse(latest.publishedAt)) : "Unknown"}</dd></div>
      <div><dt>Last checked</dt><dd>{view.checkedAt ? dateTime.format(view.checkedAt) : "Not yet"}</dd></div>
    </dl>
    {problem && <p className="muted">{problem}</p>}
    {registry && <p className="muted">{registry}</p>}
    {latest?.notes && <details><summary>Release notes</summary><pre className="release-notes">{latest.notes}</pre></details>}
    {view.pools.length > 0 ? <section className="panel-section" aria-labelledby="pool-releases-heading">
      <h3 id="pool-releases-heading">Pool releases</h3>
      <ul className="releases">
        {view.pools.map((pool) => <PoolRelease key={pool.poolId} pool={pool}
          latest={latest} capabilities={capabilities} change={change} drafts={drafts} />)}
      </ul>
    </section> : <p className="muted">No pools are available to this account.</p>}
  </>;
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
  const releaseOutcomes = new Map<string, { attempt: number; unconfirmed: boolean }>();
  const drafts: Drafts = new Map();
  let changeStatus = "";
  let unchanged: { poolId: string; version: string; digest: string; message: string } | null = null;
  let loadFailed = false;

  function render() {
    const messages: string[] = [];
    for (const [id, outcome] of releaseOutcomes) {
      if (outcome.unconfirmed) {
        messages.push(`The manager didn't confirm the release change for pool ${id}. Check its release before trying again.`);
      }
    }
    if (changeStatus) messages.push(changeStatus);
    if (loadFailed) messages.push(releasesUnavailable);
    root.render(<>
      <CardTitle>Installed versions</CardTitle>
      <p className="muted" role="status">{messages.join(" ")}</p>
      {view && <ReleaseDetails key={renderKey} view={view} capabilities={session?.capabilities.pool ?? []}
        change={(...args) => void change(...args)} drafts={drafts} />}
    </>);
  }

  async function change(pool: PoolReleaseView, version: string, digest: string, reducedCapacity: boolean, verb: string) {
    const editor = session;
    if (!editor || !window.confirm(`${verb} pool ${pool.poolId} to ${version}? Its runners are replaced one at a time.`)) return;
    const generation = accessGeneration;
    const attempt = ++changeRequest;
    // Edits typed while this write is pending replace the draft and outlive its success.
    const submitted = drafts.get(pool.poolId);
    const response = await send(`/v1/pools/${encodeURIComponent(pool.poolId)}/release`, editor, "PUT",
      { revision: pool.revision, version, digest, reducedCapacity }).catch(() => null);
    const refusal = response?.status === 409 ? await response.clone().json().catch(() => null) as { error?: string } | null : null;
    const message = !response ? "" : response.ok ? `Pool ${pool.poolId} is moving to ${version}.`
      : refusal?.error === "unchanged" ? `Pool ${pool.poolId} already runs ${version} with that digest.` : await failure(response);
    if (accessGeneration !== generation) return;
    if (response?.ok && drafts.get(pool.poolId) === submitted) drafts.delete(pool.poolId);
    if ((releaseOutcomes.get(pool.poolId)?.attempt ?? 0) < attempt) {
      // A refusal doesn't resolve an earlier write. Keep both successes and timeouts in order.
      if (!response || response.ok) releaseOutcomes.set(pool.poolId, { attempt, unconfirmed: !response });
      changeStatus = message;
      unchanged = refusal?.error === "unchanged" ? { poolId: pool.poolId, version, digest, message } : null;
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
        queryFn: ({ signal }) => fetchJson<ReleasesView>("/v1/releases", signal),
      });
      if (current !== request) return;
      view = latest;
      if (force) renderKey++;
      // An overlapping write may have committed after the manager answered `unchanged`; any later read wins.
      const pin = unchanged;
      const shown = pin && changeStatus === pin.message ? latest.pools.find(({ poolId }) => poolId === pin.poolId) : undefined;
      if (pin && shown && (shown.version !== pin.version || shown.digest !== pin.digest)) changeStatus = "";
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
    refresh: () => { if (!container.hidden) void load(true); },
    poll: () => {
      const editing = container.contains(document.activeElement) || container.querySelector("input:checked") !== null;
      if (!container.hidden && !editing && Date.now() - loadedAt >= 60_000) void load();
    },
  };
}

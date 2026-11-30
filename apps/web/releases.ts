import { el, failure, send, type EditorSession } from "./settings.ts";
import { checkProblem, describePoolRelease, managerNotice, registryNotice, type PoolReleaseView, type ReleasesView } from "./releases-model.ts";

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const releasesUnavailable = "Releases are unavailable right now.";

/**
 * The latest release and its notes, the manager's update notice and each
 * pool's release. Admins upgrade a pool to the latest release or roll it back
 * to the one it ran before; the control loop then replaces its runners one at
 * a time.
 */
export function createReleases(container: HTMLElement) {
  const heading = el("h2", {}, "Releases");
  const status = el("p", { class: "muted", role: "status" });
  const body = el("div");
  container.replaceChildren(heading, status, body);
  let session: EditorSession | null = null;
  let accessGeneration = 0;
  let request = 0;
  let loadedAt = 0;
  let changeRequest = 0;
  const releaseOutcomes = new Map<string, { attempt: number; unconfirmed: boolean }>();
  let changeStatus = "";
  let loadFailed = false;

  function renderStatus() {
    const messages: string[] = [];
    for (const [id, outcome] of releaseOutcomes) {
      if (outcome.unconfirmed) {
        messages.push(`The manager didn't confirm the release change for pool ${id}. Check its release before trying again.`);
      }
    }
    if (changeStatus) messages.push(changeStatus);
    if (loadFailed) messages.push(releasesUnavailable);
    const message = messages.join(" ");
    if (status.textContent !== message) status.textContent = message;
  }

  async function change(pool: PoolReleaseView, version: string, digest: string, reducedCapacity: boolean, verb: string) {
    const editor = session;
    if (!editor || !window.confirm(`${verb} pool ${pool.poolId} to ${version}? Its runners are replaced one at a time.`)) return;
    const generation = accessGeneration;
    const attempt = ++changeRequest;
    const response = await send(`/v1/pools/${encodeURIComponent(pool.poolId)}/release`, editor, "PUT",
      { revision: pool.revision, version, digest, reducedCapacity }).catch(() => null);
    const message = !response ? "" : response.ok ? `Pool ${pool.poolId} is moving to ${version}.` : await failure(response);
    if (accessGeneration !== generation) return;
    if ((releaseOutcomes.get(pool.poolId)?.attempt ?? 0) < attempt) {
      // A refusal doesn't resolve an earlier write. Keep both successes and timeouts in order.
      if (!response || response.ok) releaseOutcomes.set(pool.poolId, { attempt, unconfirmed: !response });
      changeStatus = message;
      renderStatus();
    }
    await load();
  }

  function render(view: ReleasesView, target: HTMLElement) {
    const notice = managerNotice(view);
    if (notice) target.append(el("p", { class: "notice", "data-tone": "warning" }, notice));
    const problem = checkProblem(view);
    if (problem) target.append(el("p", { class: "muted" }, problem));
    const registry = registryNotice(view);
    if (registry) target.append(el("p", { class: "muted" }, registry));
    const { latest } = view;
    if (latest) {
      const line = el("p");
      line.append(document.createTextNode(`Latest release: ${latest.version}${latest.prerelease ? " (prerelease)" : ""}`));
      if (latest.publishedAt) line.append(document.createTextNode(`, published ${dateTime.format(Date.parse(latest.publishedAt))}`));
      line.append(document.createTextNode(". "));
      // The server only passes GitHub release pages; check again before linking.
      if (latest.url.startsWith("https://github.com/")) {
        line.append(el("a", { href: latest.url, rel: "noopener noreferrer", target: "_blank" }, "Release page"));
      }
      target.append(line);
      if (latest.notes) {
        const notes = el("details");
        notes.append(el("summary", {}, "Release notes"));
        // Notes are shown as text: never parsed as Markdown or HTML.
        notes.append(el("pre", { class: "release-notes" }, latest.notes));
        target.append(notes);
      }
    }
    target.append(el("p", { class: "muted" }, `This manager runs ${view.manager.version}.${view.checkedAt ? ` Checked ${dateTime.format(view.checkedAt)}.` : ""}`));
    const can = (capability: string) => session?.capabilities.pool.includes(capability) ?? false;
    const list = el("ul", { class: "releases" });
    for (const pool of view.pools) {
      const item = el("li");
      item.append(document.createTextNode(describePoolRelease(pool)));
      if (latest && pool.upgradeAvailable && can("upgrade")) {
        const reduced = el("input", { type: "checkbox" });
        const label = el("label", { class: "inline" });
        label.append(reduced, document.createTextNode(" Allow one fewer runner while replacing, if the pool is full"));
        const button = el("button", { class: "button", type: "button" }, `Upgrade to ${latest.version}`);
        button.addEventListener("click", () => void change(pool, latest.version, latest.digest, reduced.checked, "Upgrade"));
        item.append(" ", button, " ", label);
      }
      if (pool.previous && can("rollback")) {
        const { version, digest } = pool.previous;
        // The release the last change replaced: after a rollback, that is the release rolled back from.
        const button = el("button", { class: "button secondary", type: "button" }, `Go back to ${version}`);
        button.addEventListener("click", () => void change(pool, version, digest, pool.reducedCapacity, "Move"));
        item.append(" ", button);
      }
      list.append(item);
    }
    if (view.pools.length) target.append(list);
  }

  async function load() {
    const current = ++request;
    loadedAt = Date.now();
    try {
      const response = await fetch("/v1/releases", { credentials: "same-origin", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(9_000) });
      if (!response.ok) throw new Error("unavailable");
      const view = await response.json() as ReleasesView;
      if (current !== request) return;
      const fresh = el("div");
      render(view, fresh);
      body.replaceChildren(...fresh.childNodes);
      loadFailed = false;
      renderStatus();
    } catch {
      if (current === request) {
        loadFailed = true;
        renderStatus();
      }
    }
  }

  return {
    show(next: EditorSession) {
      // Fleet polling can replace the session within the same access. hide() resets that access.
      session = next;
      container.hidden = false;
      void load();
    },
    hide() {
      accessGeneration++;
      request++;
      session = null;
      releaseOutcomes.clear();
      changeStatus = "";
      loadFailed = false;
      container.hidden = true;
      body.replaceChildren();
      renderStatus();
    },
    refresh: () => { if (!container.hidden) void load(); },
    /** Called on each fleet poll: reload once a minute, so runner counts and a newly found release show up. */
    // Not while someone is choosing an option in the panel, which a reload would reset.
    poll: () => {
      const editing = container.contains(document.activeElement) || container.querySelector("input:checked") !== null;
      if (!container.hidden && !editing && Date.now() - loadedAt >= 60_000) void load();
    },
  };
}

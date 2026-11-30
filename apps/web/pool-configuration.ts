import { el, field, send, type EditorSession } from "./settings.ts";

interface Configuration {
  revision: number;
  namePattern: string;
  region: string;
  clusterId: string;
  queueId: string;
  queueKey: string;
}

export function openPoolConfiguration(dialog: HTMLDialogElement, poolId: string, session: EditorSession, onSaved: () => void) {
  const can = (capability: string) => session.capabilities.pool.includes(capability);
  const path = `/v1/pools/${encodeURIComponent(poolId)}/configuration`;
  const heading = el("h2", { id: "pool-configuration-heading" }, `Runner configuration · ${poolId}`);
  const close = el("button", { type: "button", class: "button secondary" }, "Close");
  close.addEventListener("click", () => dialog.close());
  const head = el("div", { class: "dialog-head" });
  head.append(heading, close);
  const status = el("p", { role: "status", class: "notice" }, "Loading configuration…");
  dialog.setAttribute("aria-labelledby", heading.id);
  dialog.replaceChildren(head, status);
  dialog.showModal();

  async function load() {
    try {
      const response = await send(path, session, "GET");
      if (!response.ok) throw new Error("unavailable");
      const { configuration } = await response.json() as { configuration: Configuration };
      if (!head.isConnected || !dialog.open) return;
      status.textContent = "";
      render(configuration);
    } catch {
      status.textContent = "Runner configuration is unavailable.";
    }
  }

  function render(current: Configuration) {
    const form = el("form", { class: "settings-form" });
    const input = (value: string, disabled: boolean) => {
      const element = el("input", { value, required: "", autocomplete: "off" });
      element.disabled = disabled;
      return element;
    };
    const name = input(current.namePattern, !can("set-runner-name-pattern"));
    const region = input(current.region, !can("set-pool-region"));
    const cluster = input(current.clusterId, !can("change-pool-queue"));
    const queue = input(current.queueId, !can("change-pool-queue"));
    const queueKey = input(current.queueKey, !can("change-pool-queue"));
    const token = el("input", { type: "password", autocomplete: "new-password", maxlength: "512" });
    const confirm = el("input", { type: "checkbox" });
    for (const field of [cluster, queue, queueKey, token]) field.addEventListener("input", () => { confirm.checked = false; });
    const save = el("button", { type: "submit", class: "button primary" }, "Save configuration");
    form.append(
      el("p", { class: "muted" }, "Stop the pool and wait for all runners and operations to finish before saving."),
      field("Runner name pattern", name),
      field("Bunny region code", region),
      field("Buildkite cluster UUID", cluster),
      field("Buildkite queue UUID", queue),
      field("Buildkite queue key", queueKey),
    );
    if (can("change-agent-token")) {
      form.append(field("New queue-scoped agent token", token, "Leave blank to keep the current token. Required when changing the queue."),
        field("I confirmed that the new token can register on this queue.", confirm));
    }
    form.append(save);

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const change: Record<string, unknown> = {};
      if (!name.disabled && name.value.trim() !== current.namePattern) change.namePattern = name.value.trim();
      if (!region.disabled && region.value.trim() !== current.region) change.region = region.value.trim();
      if (!queue.disabled && (cluster.value.trim() !== current.clusterId || queue.value.trim() !== current.queueId ||
        queueKey.value.trim() !== current.queueKey)) {
        change.queue = { clusterId: cluster.value.trim(), queueId: queue.value.trim(), queueKey: queueKey.value.trim() };
      }
      if (can("change-agent-token") && (change.queue || token.value.trim())) {
        if (!token.value.trim() || !confirm.checked) {
          status.textContent = "Enter the new agent token and confirm its queue access.";
          return;
        }
        change.agentToken = token.value.trim();
        change.confirmedQueueToken = true;
      }
      if (!Object.keys(change).length) {
        status.textContent = "There are no changes to save.";
        return;
      }
      save.disabled = true;
      status.textContent = "Saving configuration…";
      try {
        const response = await send(path, session, "PUT", { ...change, revision: current.revision });
        if (!head.isConnected || !dialog.open) return;
        if (response.ok) {
          dialog.close();
          onSaved();
          return;
        }
        const problem = await response.json().catch(() => null) as { error?: string; field?: string } | null;
        status.textContent = problem?.error === "revision-conflict" ? "The pool changed. Reopen this form before trying again."
          : problem?.error === "pool-not-empty" || problem?.error === "operation-active" ? "Wait for the pool to drain and for existing operations to finish."
          : problem?.error === "prefix-overlap" ? "The runner name pattern overlaps another pool."
          : problem?.error === "name-pattern-app-conflict" ? "This runner name pattern matches a Bunny app. Choose a different pattern."
          : problem?.error === "app-inventory-unavailable" ? "Bunny app names could not be checked. Try again."
          : problem?.field ? `Check the ${problem.field} field.` : "The configuration could not be saved.";
      } catch {
        status.textContent = "The manager did not answer. Reopen the configuration to check whether it saved.";
      } finally {
        save.disabled = false;
      }
    });
    dialog.addEventListener("close", () => { token.value = ""; }, { once: true });
    dialog.append(form);
  }

  void load();
}

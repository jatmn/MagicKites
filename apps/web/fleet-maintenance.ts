import { runnerSetDigest } from "../manager/fleet/maintenance-preview.ts";
import { type FleetResponse, type ContainerRow } from "./fleet-model.ts";
import { el, send, type EditorSession } from "./settings.ts";

const actions = {
  pause: { capability: "pause-fleet", label: "Pause all agents", explanation: "Queue a one-hour pause for each managed agent. Running jobs can finish." },
  stop: { capability: "stop-fleet", label: "Drain and stop fleet", explanation: "Keep all pools stopped until their overrides are cleared. The manager retires runners as they become idle." },
} as const;

export function createFleetMaintenance(section: HTMLElement, dialog: HTMLDialogElement, onChanged: () => void) {
  const controls = el("div", { class: "settings-actions" });
  const buttons = new Map<keyof typeof actions, HTMLButtonElement>();
  let snapshot: { session: EditorSession; pools: FleetResponse["pools"]; rows: readonly ContainerRow[] } | null = null;

  for (const action of ["pause", "stop"] as const) {
    const { label, explanation } = actions[action];
    const button = el("button", { type: "button", class: "button secondary" }, label);
    button.addEventListener("click", () => {
      const confirmed = snapshot;
      if (!confirmed || dialog.open) return;
      const heading = el("h2", { id: "fleet-maintenance-heading" }, label);
      const close = el("button", { type: "button", class: "button secondary" }, "Cancel");
      const head = el("div", { class: "dialog-head" });
      close.addEventListener("click", () => dialog.close());
      head.append(heading, close);
      const list = el("ul");
      const byRunner = new Map<string, ContainerRow[]>();
      for (const row of confirmed.rows) {
        const rows = byRunner.get(row.runner.id) ?? [];
        rows.push(row);
        byRunner.set(row.runner.id, rows);
      }
      for (const pool of confirmed.pools) {
        const item = el("li", {}, pool.name);
        const runners = el("ul");
        for (const runner of pool.runners ?? []) {
          const entry = el("li", {}, `${runner.name} · ${runner.state}`);
          const containers = el("ul");
          for (const row of byRunner.get(runner.id) ?? []) {
            const job = row.agent?.job;
            const activity = job ? job.label : row.state === "Busy" ? "Job details unavailable" : row.state;
            containers.append(el("li", {}, `${row.worker} · ${row.container.name} · ${activity}`));
          }
          if (containers.childElementCount) entry.append(containers);
          runners.append(entry);
        }
        if (runners.childElementCount) item.append(runners);
        list.append(item);
      }
      const submit = el("button", { type: "button", class: "button primary" }, label);
      const status = el("p", { role: "status", class: "notice" });
      submit.addEventListener("click", async () => {
        submit.disabled = true;
        status.textContent = "Submitting fleet operation…";
        try {
          const pools = await Promise.all(confirmed.pools.map(async ({ id, revision, runners }) => ({
            id, revision, runnerDigest: await runnerSetDigest((runners ?? []).map(({ id: runnerId }) => runnerId)),
          })));
          if (!head.isConnected || !dialog.open) return;
          const response = await send("/v1/fleet/operations", confirmed.session, "POST", { action, pools });
          if (!head.isConnected || !dialog.open) return;
          if (response.status === 202) {
            status.textContent = action === "pause" ? "Fleet pauses were queued." : "Fleet stop was saved.";
            onChanged();
            return;
          }
          const data = await response.json().catch(() => null) as { error?: string } | null;
          status.textContent = data?.error === "writes-disabled" ? "Provider writes are disabled."
            : data?.error === "retirement-not-verified" ? "Retirement checks are still pending."
            : response.status === 409 ? "The fleet changed or an operation is active. Refresh and review the fleet again."
            : "The fleet operation could not be saved.";
        } catch {
          status.textContent = "The manager did not answer. Refresh and check Activity.";
        }
      });
      dialog.setAttribute("aria-labelledby", heading.id);
      dialog.replaceChildren(head, el("p", {}, explanation), list, status, submit);
      dialog.showModal();
    });
    buttons.set(action, button);
    controls.append(button);
  }
  section.append(el("h2", {}, "Fleet maintenance"), controls);

  return {
    clear() {
      snapshot = null;
      section.hidden = true;
      if (dialog.open) dialog.close();
    },
    update(session: EditorSession, pools: FleetResponse["pools"], rows: readonly ContainerRow[]) {
      snapshot = { session, pools, rows };
      for (const [action, button] of buttons) {
        button.hidden = !session.capabilities.installation.includes(actions[action].capability);
        button.disabled = pools.length === 0 || pools.some(({ revision, status }) => revision === null || status !== "observed");
      }
      section.hidden = [...buttons.values()].every(({ hidden }) => hidden);
      if (section.hidden && dialog.open) dialog.close();
    },
  };
}

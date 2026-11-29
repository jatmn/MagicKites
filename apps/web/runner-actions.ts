import type { RunnerActionGates } from "../manager/fleet/routes.ts";
import type { ContainerRow } from "./fleet-model.ts";
import { el, send, type EditorSession } from "./settings.ts";

const actions = {
  "pause-agent": "Pause agent",
  "resume-agent": "Resume agent",
  "replace-runner": "Replace runner",
  "retire-runner": "Retire runner",
} as const;
type Action = keyof typeof actions;

interface Submission {
  readonly action: Action;
  readonly key: string;
  readonly revision: number;
}

export function createRunnerActions(panel: HTMLElement, onChanged: () => void) {
  const heading = el("h3", {}, "Runner actions");
  const controls = el("div", { class: "settings-actions" });
  const status = el("p", { role: "status", class: "notice" });
  const hint = el("p", { class: "muted" });
  const retry = el("button", { type: "button", class: "button secondary", hidden: "" }, "Retry submission");
  let show: ((row: ContainerRow, session: EditorSession, gates: RunnerActionGates | undefined) => void) | null = null;
  let selected = "";

  function clear() {
    show = null;
    selected = "";
    panel.hidden = true;
    controls.replaceChildren();
    status.textContent = "";
    hint.textContent = "";
    retry.hidden = true;
    retry.onclick = null;
  }

  function create(initial: ContainerRow, initialSession: EditorSession) {
    let row = initial;
    let session = initialSession;
    let pending: Submission | null = null;
    let operationId: string | null = null;
    let submitting = false;
    let gates: RunnerActionGates | undefined;
    const key = selected;
    const buttons = new Map<Action, HTMLButtonElement>();
    const current = () => show === update && selected === key;

    function update(next: ContainerRow, latest: EditorSession, available: RunnerActionGates | undefined) {
      row = next;
      session = latest;
      gates = available;
      render();
    }

    function render() {
      const connected = row.agent?.connection === "connected";
      const retirementChecks = gates?.missingRetirementChecks ?? [];
      for (const [action, button] of buttons) {
        button.hidden = !session.capabilities.pool.includes(action);
        const agentReady = action === "pause-agent" ? row.agent?.paused === false
          : action === "resume-agent" ? row.agent?.paused === true
          : row.agent?.paused === false && row.agent.activity === "idle" && retirementChecks.length === 0;
        button.disabled = submitting || pending !== null || operationId !== null ||
          !gates?.writesEnabled || row.pool.revision === null || row.runner.state !== "ready" || !connected || !agentReady;
      }
      if (!gates?.writesEnabled) hint.textContent = "Provider writes are disabled or unavailable.";
      else if (retirementChecks.length) hint.textContent = "Replacement and retirement require verified provider checks.";
      else if (!connected) hint.textContent = "A connected agent is required.";
      else hint.textContent = "";
      retry.hidden = pending === null || submitting;
    }

    async function readProgress(id: string) {
      if (!current() || operationId !== id) return;
      try {
        const response = await send(`/v1/operations/${encodeURIComponent(id)}`, session, "GET");
        if (!current()) return;
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          status.textContent = "This operation is no longer available here.";
          operationId = null;
          render();
          return;
        }
        if (!response.ok) throw new Error("operation-unavailable");
        const { operation } = await response.json() as { operation: {
          phase: string; finishedAt: number | null; errorCode: string | null; uncertain: boolean;
        } };
        if (!current()) return;
        const phase = operation.phase.replaceAll("_", " ");
        status.textContent = `Operation ${phase}${operation.errorCode ? ` (${operation.errorCode})` : ""}.`;
        if (operation.finishedAt !== null && !operation.uncertain) {
          operationId = null;
          render();
          onChanged();
          return;
        }
      } catch {
        if (current()) status.textContent = "Operation accepted. Waiting for a status update…";
      }
      if (current()) setTimeout(() => { void readProgress(id); }, 3_000);
    }

    async function submit() {
      if (!current() || pending === null || submitting) return;
      const { action, key: requestKey, revision } = pending;
      submitting = true;
      render();
      status.textContent = "Submitting operation…";
      try {
        const response = await send(`/v1/pools/${encodeURIComponent(row.pool.id)}/operations`, session, "POST",
          { action, runnerId: row.runner.id, revision }, { "Idempotency-Key": requestKey });
        if (!current()) return;
        const data = await response.json() as { error?: string; operationId?: string };
        if (!current()) return;
        if (response.status === 202 && data.operationId) {
          operationId = data.operationId;
          pending = null;
          status.textContent = "Operation accepted.";
          onChanged();
          void readProgress(operationId);
        } else if (response.status < 500) {
          pending = null;
          status.textContent = data.error === "writes-disabled" ? "Provider writes are disabled."
            : data.error === "retirement-not-verified" ? "Retirement checks are still pending."
            : response.status === 409 ? "The pool changed or another operation is active. Review the refreshed runner."
            : "The manager refused this operation.";
          onChanged();
        } else throw new Error("submit-unavailable");
      } catch {
        if (current()) status.textContent = "The result is unknown. Retry to check the same request.";
      } finally {
        submitting = false;
        if (current()) render();
      }
    }

    for (const action of Object.keys(actions) as Action[]) {
      const label = actions[action];
      const button = el("button", { type: "button", class: "button secondary" }, label);
      button.addEventListener("click", () => {
        if (!current() || button.disabled || row.pool.revision === null) return;
        const job = row.agent?.job;
        const detail = job ? ` Current job: ${job.label}.` : "";
        if (!window.confirm(`${label} for ${row.runner.name} in ${row.pool.name}?${detail}`)) return;
        pending = { action, key: crypto.randomUUID(), revision: row.pool.revision };
        void submit();
      });
      buttons.set(action, button);
      controls.append(button);
    }
    retry.onclick = () => { void submit(); };
    return update;
  }

  panel.append(heading, hint, controls, retry, status);
  return {
    clear,
    update(row: ContainerRow, session: EditorSession | null, gates: RunnerActionGates | undefined) {
      if (!session || !session.capabilities.pool.some((capability) => Object.hasOwn(actions, capability))) return clear();
      const key = JSON.stringify([row.pool.id, row.runner.id, session.csrfToken]);
      if (selected !== key) {
        clear();
        selected = key;
        show = create(row, session);
      }
      panel.hidden = false;
      show?.(row, session, gates);
    },
  };
}

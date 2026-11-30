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

interface ActionState {
  pending: Submission | null;
  operationId: string | null;
  submitting: boolean;
  reading: boolean;
  message: string;
  timer?: ReturnType<typeof setTimeout>;
}

export function createRunnerActions(panel: HTMLElement, onChanged: () => void) {
  const heading = el("h3", {}, "Runner actions");
  const controls = el("div", { class: "settings-actions" });
  const status = el("p", { role: "status", class: "notice" });
  const hint = el("p", { class: "muted" });
  const retry = el("button", { type: "button", class: "button secondary", hidden: "" }, "Retry submission");
  let show: ((row: ContainerRow, session: EditorSession, gates: RunnerActionGates | undefined) => void) | null = null;
  let renderSelected: (() => void) | null = null;
  let selected = "";
  const states = new Map<string, ActionState>();

  function clear() {
    const state = states.get(selected);
    if (state) {
      clearTimeout(state.timer);
      state.timer = undefined;
      if (state.pending === null && state.operationId === null) states.delete(selected);
    }
    show = null;
    renderSelected = null;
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
    let gates: RunnerActionGates | undefined;
    const key = selected;
    const state: ActionState = states.get(key) ?? { pending: null, operationId: null, submitting: false, reading: false, message: "" };
    states.set(key, state);
    const buttons = new Map<Action, HTMLButtonElement>();
    const current = () => selected === key && states.get(key) === state;
    const redraw = () => { if (current()) renderSelected?.(); };

    function update(next: ContainerRow, latest: EditorSession, available: RunnerActionGates | undefined) {
      row = next;
      session = latest;
      gates = available;
      render();
      if (state.operationId && !state.timer) void readProgress(state.operationId);
    }

    function render() {
      const connected = row.agent?.connection === "connected";
      const retirementChecks = gates?.missingRetirementChecks ?? [];
      const missingRetirementRelease = row.runner.upgradeRegistrationTimedOut === true && !row.runner.release;
      for (const [action, button] of buttons) {
        button.hidden = !session.capabilities.pool.includes(action);
        const agentReady = action === "pause-agent" ? row.agent?.paused === false
          : action === "resume-agent" ? row.agent?.paused === true
          : row.agent?.paused === false && row.agent.activity === "idle" && retirementChecks.length === 0;
        const runnerReady = row.runner.state === "ready" ||
          (action === "retire-runner" && row.runner.upgradeRegistrationTimedOut === true && !missingRetirementRelease);
        button.disabled = state.submitting || state.pending !== null || state.operationId !== null ||
          !gates?.writesEnabled || row.pool.revision === null || !runnerReady || !connected || !agentReady;
      }
      if (!gates?.writesEnabled) hint.textContent = "Provider writes are disabled or unavailable.";
      else if (retirementChecks.length) hint.textContent = "Replacement and retirement require verified provider checks.";
      else if (!connected) hint.textContent = "A connected agent is required.";
      else if (missingRetirementRelease && session.capabilities.pool.includes("retire-runner")) {
        hint.textContent = "Retirement needs a Buildkite registration with a runner release tag.";
      } else hint.textContent = "";
      retry.hidden = state.pending === null || state.submitting;
      if (status.textContent !== state.message) status.textContent = state.message;
    }

    async function readProgress(id: string) {
      if (!current() || state.operationId !== id || state.reading) return;
      state.reading = true;
      try {
        const response = await send(`/v1/operations/${encodeURIComponent(id)}`, session, "GET");
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          state.message = "This operation is no longer available here.";
          state.operationId = null;
          return;
        }
        if (!response.ok) throw new Error("operation-unavailable");
        const { operation } = await response.json() as { operation: {
          phase: string; finishedAt: number | null; errorCode: string | null; uncertain: boolean;
        } };
        const phase = operation.phase.replaceAll("_", " ");
        state.message = `Operation ${phase}${operation.errorCode ? ` (${operation.errorCode})` : ""}.`;
        if (operation.finishedAt !== null && !operation.uncertain) {
          state.operationId = null;
          if (states.get(key) === state) onChanged();
        }
      } catch {
        state.message = "Operation accepted. Waiting for a status update…";
      } finally {
        state.reading = false;
        if (current() && state.operationId === id) {
          state.timer = setTimeout(() => {
            state.timer = undefined;
            void readProgress(id);
          }, 3_000);
        }
        redraw();
      }
    }

    async function submit() {
      if (!current() || state.pending === null || state.submitting) return;
      const { action, key: requestKey, revision } = state.pending;
      state.submitting = true;
      state.message = "Submitting operation…";
      redraw();
      try {
        const response = await send(`/v1/pools/${encodeURIComponent(row.pool.id)}/operations`, session, "POST",
          { action, runnerId: row.runner.id, revision }, { "Idempotency-Key": requestKey });
        if (response.status === 429) {
          state.message = "The manager is rate limiting requests. Retry to check the same request.";
          return;
        }
        const data = await response.json() as { error?: string; operationId?: string };
        if (response.status === 202 && data.operationId) {
          state.operationId = data.operationId;
          state.pending = null;
          state.message = "Operation accepted.";
          if (states.get(key) === state) onChanged();
          void readProgress(state.operationId);
        } else if (response.status < 500) {
          state.pending = null;
          state.message = data.error === "writes-disabled" ? "Provider writes are disabled."
            : data.error === "retirement-not-verified" ? "Retirement checks are still pending."
            : response.status === 409 ? "The pool changed or another operation is active. Review the refreshed runner."
            : "The manager refused this operation.";
          if (states.get(key) === state) onChanged();
        } else throw new Error("submit-unavailable");
      } catch {
        state.message = "The result is unknown. Retry to check the same request.";
      } finally {
        state.submitting = false;
        redraw();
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
        state.pending = { action, key: crypto.randomUUID(), revision: row.pool.revision };
        void submit();
      });
      buttons.set(action, button);
      controls.append(button);
    }
    retry.onclick = () => { void submit(); };
    renderSelected = render;
    return update;
  }

  panel.append(heading, hint, controls, retry, status);
  return {
    clear,
    reset() {
      clear();
      states.clear();
    },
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

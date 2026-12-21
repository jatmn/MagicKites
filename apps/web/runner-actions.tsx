import type { RunnerActionGates } from "../manager/fleet/routes.ts";
import {
  describeOperationCode,
  describeOperationPhase,
} from "./activity-model.ts";
import {
  maintenanceLabels,
  runnerActionLabels,
  shellLabels,
} from "./dashboard-labels.ts";
import type { ContainerRow } from "./fleet-model.ts";
import { createRoot } from "react-dom/client";
import { fetchResponse } from "./queries.ts";
import { send, poolCapabilities, type EditorSession } from "./settings.ts";
import type { IconName } from "./icons.tsx";
import { ActionButton, EmptyState } from "./ui/index.ts";

const actions = {
  "pause-agent": runnerActionLabels["pause-agent"],
  "resume-agent": runnerActionLabels["resume-agent"],
  "replace-runner": runnerActionLabels["replace-runner"],
  "retire-runner": runnerActionLabels["retire-runner"],
} as const;
type Action = keyof typeof actions;

const actionIcons: Record<Action, IconName> = {
  "pause-agent": "pause",
  "resume-agent": "resume",
  "replace-runner": "replace",
  "retire-runner": "stop",
};

interface Submission {
  readonly action: Action;
  readonly removeFailedQueueSuccessor?: true;
  readonly key: string;
  readonly revision: number;
}

interface ActionState {
  pending: Submission | null;
  operationId: string | null;
  submitting: boolean;
  reading: boolean;
  message: string;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

export function createRunnerActions(
  panel: HTMLElement,
  onChanged: () => void,
  makeRoot: (
    element: HTMLElement,
  ) => Pick<ReturnType<typeof createRoot>, "render"> = createRoot,
) {
  const root = makeRoot(panel);
  let show:
    | ((
        row: ContainerRow,
        session: EditorSession,
        gates: RunnerActionGates | undefined,
      ) => void)
    | null = null;
  let renderSelected: (() => void) | null = null;
  let resumePolling: (() => void) | null = null;
  let selected = "";
  const states = new Map<string, ActionState>();
  const onVisibilityChange = () => {
    const state = states.get(selected);
    if (!state) return;
    if (document.hidden) {
      clearTimeout(state.timer);
      state.timer = undefined;
    } else if (state.operationId && !state.reading && !state.timer) {
      resumePolling?.();
    }
  };
  let listeningVisibility = false;
  const setVisibilityListening = (active: boolean) => {
    if (active === listeningVisibility || typeof document === "undefined")
      return;
    listeningVisibility = active;
    if (active)
      document.addEventListener("visibilitychange", onVisibilityChange);
    else document.removeEventListener("visibilitychange", onVisibilityChange);
  };

  function clear() {
    const state = states.get(selected);
    if (state) {
      clearTimeout(state.timer);
      state.timer = undefined;
      if (state.pending === null && state.operationId === null)
        states.delete(selected);
    }
    setVisibilityListening(false);
    show = null;
    renderSelected = null;
    resumePolling = null;
    selected = "";
    panel.hidden = true;
    root.render(null);
  }

  function create(initial: ContainerRow, initialSession: EditorSession) {
    let row = initial;
    let session = initialSession;
    let gates: RunnerActionGates | undefined;
    const key = selected;
    const state: ActionState = states.get(key) ?? {
      pending: null,
      operationId: null,
      submitting: false,
      reading: false,
      message: "",
    };
    states.set(key, state);
    const current = () => selected === key && states.get(key) === state;
    const redraw = () => {
      if (current()) renderSelected?.();
    };

    function update(
      next: ContainerRow,
      latest: EditorSession,
      available: RunnerActionGates | undefined,
    ) {
      row = next;
      session = latest;
      gates = available;
      render();
      if (state.operationId) {
        setVisibilityListening(true);
        if (!state.timer && !document.hidden)
          void readProgress(state.operationId);
      }
    }

    function render() {
      const connected = row.agent?.connection === "connected";
      const retirementChecks = gates?.missingRetirementChecks ?? [];
      const cleanup =
        row.runner.failedQueueSuccessor &&
        row.runner.state === "starting" &&
        poolCapabilities(session, row.pool.id).includes("retire-runner");
      // An accepted request advances the revision. Replay the original key and
      // revision after a lost response so the manager can return its operation.
      if (
        !state.submitting &&
        state.pending?.removeFailedQueueSuccessor &&
        (!row.runner.failedQueueSuccessor || row.runner.state !== "starting")
      ) {
        state.pending = null;
        state.message = "";
      }
      const canRetry =
        !state.pending?.removeFailedQueueSuccessor ||
        (cleanup &&
          row.pool.revision !== null &&
          gates?.writesEnabled &&
          retirementChecks.length === 0);
      const missingRetirementRelease =
        row.runner.upgradeRegistrationTimedOut === true && !row.runner.release;
      const hint = !gates?.writesEnabled
        ? `${shellLabels.writesOff}.`
        : retirementChecks.length
          ? runnerActionLabels.requiresChecks
          : cleanup
            ? "Check the destination queue and token first. Removing this app ends all its jobs and can trigger an automatic retry."
            : !connected
              ? runnerActionLabels.requiresConnected
              : missingRetirementRelease &&
                  poolCapabilities(session, row.pool.id).includes(
                    "retire-runner",
                  )
                ? runnerActionLabels.requiresVersionTag
                : "";
      const choices: Action[] = cleanup
        ? ["retire-runner"]
        : (Object.keys(actions) as Action[]).filter((action) =>
            poolCapabilities(session, row.pool.id).includes(action),
          );
      const enabled = (action: Action) => {
        const agentReady =
          action === "pause-agent"
            ? row.agent?.paused === false
            : action === "resume-agent"
              ? row.agent?.paused === true
              : row.agent?.paused === false &&
                row.agent.activity === "idle" &&
                retirementChecks.length === 0;
        const runnerReady =
          row.runner.state === "ready" ||
          (action === "retire-runner" &&
            row.runner.upgradeRegistrationTimedOut === true &&
            !missingRetirementRelease);
        return (
          !state.submitting &&
          state.pending === null &&
          state.operationId === null &&
          gates?.writesEnabled &&
          row.pool.revision !== null &&
          (cleanup
            ? retirementChecks.length === 0 && !!row.runner.failedQueueSuccessor
            : runnerReady && connected && agentReady)
        );
      };
      root.render(
        <>
          {hint && <EmptyState message={hint} />}
          <div
            className="flex flex-wrap gap-2"
            role="group"
            aria-label="Runner actions"
          >
            {choices.map((action) => (
              <ActionButton
                key={action}
                icon={actionIcons[action]}
                variant={
                  action === "retire-runner" || action === "replace-runner"
                    ? "destructive"
                    : "outline"
                }
                disabled={!enabled(action)}
                onClick={() => {
                  if (
                    !current() ||
                    !enabled(action) ||
                    row.pool.revision === null
                  )
                    return;
                  const job = row.agent?.job;
                  const detail = job ? ` Current job: ${job.label}.` : "";
                  if (
                    !window.confirm(
                      cleanup
                        ? `Remove failed replacement ${row.runner.name} in ${row.pool.name}? This deletes the whole Bunny app and ends all its jobs, including any that aren't visible.${detail}`
                        : `${actions[action]} for ${row.runner.name} in ${row.pool.name}?${detail}`,
                    )
                  )
                    return;
                  state.pending = {
                    action,
                    ...(cleanup ? { removeFailedQueueSuccessor: true } : {}),
                    key: crypto.randomUUID(),
                    revision: row.pool.revision,
                  };
                  void submit();
                }}
              >
                {cleanup ? "Remove failed replacement" : actions[action]}
              </ActionButton>
            ))}
          </div>
          {state.pending && !state.submitting && canRetry && (
            <ActionButton
              icon="retry"
              variant={
                state.pending.removeFailedQueueSuccessor
                  ? "destructive"
                  : "default"
              }
              onClick={() => void submit()}
            >
              {state.pending.removeFailedQueueSuccessor
                ? "Retry removal"
                : "Retry submission"}
            </ActionButton>
          )}
          {state.message && canRetry && <EmptyState message={state.message} />}
        </>,
      );
    }

    async function readProgress(id: string) {
      if (
        !current() ||
        state.operationId !== id ||
        state.reading ||
        document.hidden
      )
        return;
      state.reading = true;
      try {
        const response = await fetchResponse(
          `/v1/operations/${encodeURIComponent(id)}`,
        );
        if (
          response.status === 401 ||
          response.status === 403 ||
          response.status === 404
        ) {
          state.message = "This action is no longer available here.";
          state.operationId = null;
          setVisibilityListening(false);
          return;
        }
        if (!response.ok) throw new Error("operation-unavailable");
        const { operation } = (await response.json()) as {
          operation: {
            phase: string;
            finishedAt: number | null;
            errorCode: string | null;
            uncertain: boolean;
          };
        };
        const statusText = describeOperationPhase(
          operation.phase,
          operation.finishedAt !== null,
        );
        const reason = describeOperationCode(operation.errorCode);
        state.message = reason ? `${statusText}: ${reason}.` : `${statusText}.`;
        if (operation.finishedAt !== null && !operation.uncertain) {
          state.operationId = null;
          setVisibilityListening(false);
          if (states.get(key) === state) onChanged();
        }
      } catch {
        state.message = runnerActionLabels.requestReceived;
      } finally {
        state.reading = false;
        if (current() && state.operationId === id && !document.hidden) {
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
      const { key: requestKey, ...request } = state.pending;
      state.submitting = true;
      state.message = maintenanceLabels.sending;
      redraw();
      try {
        const response = await send(
          `/v1/pools/${encodeURIComponent(row.pool.id)}/operations`,
          session,
          "POST",
          { ...request, runnerId: row.runner.id },
          { "Idempotency-Key": requestKey },
        );
        if (response.status === 429) {
          state.message = runnerActionLabels.rateLimited;
          return;
        }
        const data = (await response.json()) as {
          error?: string;
          operationId?: string;
        };
        if (response.status === 202 && data.operationId) {
          state.operationId = data.operationId;
          state.pending = null;
          state.message = runnerActionLabels.requestReceived;
          if (current()) setVisibilityListening(true);
          if (states.get(key) === state) onChanged();
          void readProgress(state.operationId);
        } else if (response.status < 500) {
          state.pending = null;
          const reason = data.error ? describeOperationCode(data.error) : null;
          state.message =
            data.error === "writes-disabled"
              ? `${shellLabels.writesOff}.`
              : data.error === "retirement-not-verified"
                ? maintenanceLabels.safetyChecksPending
                : response.status === 409
                  ? "The pool changed or another action is running. Review the refreshed runner."
                  : reason
                    ? `${runnerActionLabels.refused} (${reason})`
                    : runnerActionLabels.refused;
          if (states.get(key) === state) onChanged();
        } else throw new Error("submit-unavailable");
      } catch {
        state.message = runnerActionLabels.noResponse;
      } finally {
        state.submitting = false;
        redraw();
      }
    }

    renderSelected = render;
    resumePolling = () => {
      if (state.operationId) void readProgress(state.operationId);
    };
    return update;
  }

  return {
    clear,
    reset() {
      clear();
      states.clear();
    },
    update(
      row: ContainerRow,
      session: EditorSession | null,
      gates: RunnerActionGates | undefined,
    ) {
      if (
        !session ||
        !poolCapabilities(session, row.pool.id).some((capability) =>
          Object.hasOwn(actions, capability),
        )
      )
        return clear();
      const key = JSON.stringify([
        row.pool.id,
        row.runner.id,
        session.csrfToken,
      ]);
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

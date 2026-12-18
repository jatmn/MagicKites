/** Acknowledge and Dismiss for one alert, shared by Alerts and every Needs attention list. */
import { useState } from "react";
import {
  canManageAlert,
  type AlertSession,
  type AlertsPayload,
  type AlertView,
} from "./activity-model.ts";
import { queries } from "./queries.ts";
import { failure, send } from "./settings.ts";
import { Alert } from "./ui/alert.tsx";
import { AttentionList, type AttentionListItem } from "./ui/attention-list.tsx";
import { IconButton } from "./ui/icon-button.tsx";

export const alertsQueryKey = ["manager-panel", "/v1/alerts"] as const;

export type AlertAction = "acknowledge" | "dismiss";

export async function sendAlertMutation(
  action: AlertAction,
  session: AlertSession,
  keys: readonly string[],
): Promise<{ ok: true; data: AlertsPayload } | { ok: false; message: string }> {
  try {
    const response = await send(
      `/v1/alerts/${action}`,
      {
        csrfToken: session.csrfToken,
        capabilities: {
          pool: [...session.capabilities.pool],
          installation: [...session.capabilities.installation],
        },
      },
      "POST",
      { keys },
    );
    if (!response.ok) return { ok: false, message: await failure(response) };
    return { ok: true, data: (await response.json()) as AlertsPayload };
  } catch {
    return {
      ok: false,
      message: "MagicKites didn't respond. Try updating alerts again.",
    };
  }
}

export interface AlertFeedback {
  message: string;
  tone?: "error";
}

/** One request at a time, with a result line the page shows beside its alerts. */
export function useAlertMutation(
  session: AlertSession | null | undefined,
  onUpdated: (next: AlertsPayload) => void,
) {
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<AlertFeedback | null>(null);
  async function mutate(action: AlertAction, keys: readonly string[]) {
    if (!session || !keys.length || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await sendAlertMutation(action, session, keys);
      if (!result.ok) {
        setFeedback({ message: result.message, tone: "error" });
        return;
      }
      onUpdated(result.data);
      const verb = action === "acknowledge" ? "Acknowledged" : "Dismissed";
      setFeedback({
        message: `${verb} ${keys.length} ${keys.length === 1 ? "alert" : "alerts"}.`,
      });
    } finally {
      setBusy(false);
    }
  }
  return { busy, feedback, mutate };
}

/** The alert's key when this viewer may acknowledge or dismiss it in its current state. */
export function alertActionKey(
  alert: AlertView,
  session: AlertSession | null | undefined,
): string | undefined {
  if ((alert.status ?? "open") === "resolved") return undefined;
  return canManageAlert(session ?? null, alert) ? alert.key : undefined;
}

/** Icon-only row actions: ✓ acknowledges an open alert and ✕ dismisses it. */
export function AlertRowActions({
  alert,
  actionKey,
  name = alert.message,
  busy,
  mutate,
}: {
  alert: AlertView;
  actionKey: string;
  /** The row's visible wording, which names the alert to assistive technology. */
  name?: string | undefined;
  busy: boolean;
  mutate: (action: AlertAction, keys: readonly string[]) => Promise<void>;
}) {
  return (
    <>
      {(alert.status ?? "open") === "open" && alert.severity !== "info" && (
        <IconButton
          icon="check"
          size="row"
          label={`Acknowledge alert: ${name}`}
          tooltip="Acknowledge"
          disabled={busy}
          onClick={() => void mutate("acknowledge", [actionKey])}
        />
      )}
      <IconButton
        icon="close"
        size="row"
        label={`Dismiss alert: ${name}`}
        tooltip="Dismiss"
        disabled={busy}
        onClick={() => void mutate("dismiss", [actionKey])}
      />
    </>
  );
}

/** Every page reading alerts sees the manager's answer at once, as Alerts does. */
export function storeAlerts(next: AlertsPayload) {
  void queries.cancelQueries(
    { queryKey: alertsQueryKey, exact: true },
    { silent: true },
  );
  queries.setQueryData(alertsQueryKey, next);
}

export interface AlertAttentionItem extends AttentionListItem {
  /** The open alert behind this item, which adds Acknowledge and Dismiss. */
  readonly alert?: AlertView | undefined;
}

/** A Needs attention list whose alert-backed items can be acknowledged or dismissed in place. */
export function AlertAttentionList({
  items,
  session,
}: {
  items: readonly AlertAttentionItem[];
  session?: AlertSession | null | undefined;
}) {
  const { busy, feedback, mutate } = useAlertMutation(session, storeAlerts);
  const listed = items.map(({ alert, ...item }): AttentionListItem => {
    const actionKey = alert && alertActionKey(alert, session);
    return alert && actionKey
      ? {
          ...item,
          actions: (
            <AlertRowActions
              alert={alert}
              actionKey={actionKey}
              name={item.label}
              busy={busy}
              mutate={mutate}
            />
          ),
        }
      : item;
  });
  return (
    <>
      {feedback && (
        <Alert tone={feedback.tone === "error" ? "critical" : "good"}>
          {feedback.message}
        </Alert>
      )}
      <AttentionList items={listed} />
    </>
  );
}

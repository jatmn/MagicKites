import type { AnalyticsEvent } from "../../packages/metrics/analytics.ts";
import { QueryObserver, useQuery } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  activityCategory,
  activityToCsv,
  activityToJson,
  alertFilterCounts,
  alertKey,
  canManageAlert,
  countOpenAlerts,
  describeActivity,
  describeEventKind,
  describeOperationAction,
  describeOperationCode,
  filterActivityEntries,
  filterAlertsByStatus,
  formatOperationDuration,
  operationDurationMs,
  safeAlertLink,
  type ActivityFilter,
  type ActivityView,
  type AlertSession,
  type AlertStatusFilter,
  type AlertsPayload,
  type AlertView,
} from "./activity-model.ts";
import { activityLabels } from "./dashboard-labels.ts";
import { dashboardHref } from "./dashboard-navigation.ts";
import { downloadTextFile } from "./fleet-model.ts";
import { Badge } from "./fleet-view.tsx";
import { fetchJson, queries } from "./queries.ts";
import { failure, send } from "./settings.ts";
import { CardTitle } from "./ui/card.tsx";
import { IconButton } from "./ui/icon-button.tsx";

const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
const refreshMs = 60_000;

type PanelRoot = { render(node: ReactNode): void };

function panel<T>(
  container: HTMLElement,
  title: string,
  path: string,
  render: (data: T) => {
    body: ReactNode;
    heading?: string;
  },
  renderAbove?: () => ReactNode,
  createContainerRoot?: (container: HTMLElement) => PanelRoot,
) {
  const root = (createContainerRoot ?? createRoot)(container);
  const queryKey = ["manager-panel", path] as const;
  let sseActive = false;
  let visible = false;
  const queryOptions = () => ({
    queryKey,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      fetchJson<T>(path, signal),
    staleTime: 30_000,
    enabled: !sseActive,
    refetchInterval: sseActive ? (false as const) : refreshMs,
  });
  const observer = new QueryObserver<T>(queries, queryOptions());
  let unsubscribe: (() => void) | undefined;
  let last: T | undefined;
  let lastStatus = "";

  function draw() {
    if (!visible) return;
    const view = last === undefined ? undefined : render(last);
    root.render(
      <>
        <CardTitle>{view?.heading ?? title}</CardTitle>
        <p className="muted" role="status">
          {lastStatus}
        </p>
        {renderAbove?.()}
        {view?.body}
      </>,
    );
  }

  function update(data: T | undefined, status = "") {
    if (data !== undefined) last = data;
    lastStatus = status;
    draw();
  }

  function refresh() {
    if (unsubscribe) void observer.refetch();
  }

  function activate() {
    if (unsubscribe) return;
    observer.setOptions(queryOptions());
    unsubscribe = observer.subscribe(({ data, isError }) =>
      update(data, isError ? `${title} are unavailable right now.` : ""),
    );
    const { data, isError } = observer.getCurrentResult();
    update(data, isError ? `${title} are unavailable right now.` : "");
  }

  function setVisible(next: boolean) {
    if (visible === next && container.hidden === !next) return;
    visible = next;
    container.hidden = !next;
    if (next) {
      activate();
      draw();
    } else {
      root.render(null);
    }
  }

  return {
    activate,
    setVisible,
    setSseActive(active: boolean) {
      if (sseActive === active) return;
      sseActive = active;
      observer.setOptions(queryOptions());
      if (
        !active &&
        unsubscribe &&
        (typeof document === "undefined" || !document.hidden)
      )
        void observer.refetch();
    },
    show() {
      const wasActive = Boolean(unsubscribe);
      activate();
      setVisible(true);
      if (wasActive && !sseActive) refresh();
    },
    hide() {
      unsubscribe?.();
      unsubscribe = undefined;
      visible = false;
      container.hidden = true;
      last = undefined;
      lastStatus = "";
      root.render(null);
    },
    refresh,
    renderCurrent() {
      if (unsubscribe && visible) draw();
    },
    unavailable(message: string) {
      if (!unsubscribe) return;
      void queries.cancelQueries({ queryKey, exact: true }, { silent: true });
      observer.getCurrentQuery().invalidate();
      update(undefined, message);
    },
    receive(data: T) {
      if (unsubscribe)
        void queries.cancelQueries({ queryKey, exact: true }, { silent: true });
      queries.setQueryData(queryKey, data);
    },
  };
}

function severityMeta(severity: AlertView["severity"]): {
  label: string;
  tone: string;
} {
  if (severity === "critical") return { label: "Critical", tone: "critical" };
  if (severity === "info") return { label: "Info", tone: "active" };
  return { label: "Warning", tone: "attention" };
}

export async function sendAlertMutation(
  action: "acknowledge" | "dismiss",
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

export function AlertsPanel({
  data,
  session,
  onUpdated,
  initialFilter = "open",
}: {
  data: AlertsPayload;
  session: AlertSession | null;
  onUpdated: (next: AlertsPayload) => void;
  initialFilter?: AlertStatusFilter;
}) {
  const [filter, setFilter] = useState<AlertStatusFilter>(initialFilter);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{
    message: string;
    tone?: "error";
  } | null>(null);
  const counts = useMemo(() => alertFilterCounts(data), [data]);
  const visible = useMemo(
    () => filterAlertsByStatus(data, filter),
    [data, filter],
  );
  const manageableKeys = useMemo(
    () =>
      filter === "resolved"
        ? []
        : visible
            .filter((alert) => canManageAlert(session, alert))
            .map((alert) => alert.key!)
            .filter(Boolean),
    [visible, filter, session],
  );
  const manageableActionableOpenKeys = useMemo(
    () =>
      filter !== "open"
        ? []
        : visible
            .filter(
              (alert) =>
                alert.severity !== "info" && canManageAlert(session, alert),
            )
            .map((alert) => alert.key!)
            .filter(Boolean),
    [visible, filter, session],
  );

  async function mutate(
    action: "acknowledge" | "dismiss",
    keys: readonly string[],
  ) {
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

  const emptyLabel =
    filter === "open"
      ? "No open alerts."
      : filter === "acknowledged"
        ? "No acknowledged alerts."
        : "No resolved alerts.";

  return (
    <>
      <div className="alerts-toolbar">
        <div
          className="quick-filters"
          role="group"
          aria-label="Filter alerts by status"
        >
          {(
            [
              ["open", "Open", counts.open],
              ["acknowledged", "Acknowledged", counts.acknowledged],
              ["resolved", "Resolved", counts.resolved],
            ] as const
          ).map(([id, label, total]) => (
            <button
              key={id}
              type="button"
              className={`filter-pill${id === "open" && total > 0 ? " filter-pill-attention" : ""}`}
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
            >
              {label} <span className="pill-count">{total}</span>
            </button>
          ))}
        </div>
        {manageableKeys.length > 0 && (
          <div className="alerts-bulk-actions icon-group icon-group-toolbar">
            {filter === "open" && manageableActionableOpenKeys.length > 0 && (
              <IconButton
                icon="check-all"
                size="toolbar"
                label="Acknowledge all open alerts"
                tooltip="Acknowledge all"
                disabled={busy}
                onClick={() =>
                  void mutate("acknowledge", manageableActionableOpenKeys)
                }
              />
            )}
            <IconButton
              icon="dismiss-all"
              size="toolbar"
              label="Dismiss all visible alerts"
              tooltip="Dismiss all"
              disabled={busy}
              onClick={() => void mutate("dismiss", manageableKeys)}
            />
          </div>
        )}
      </div>
      {feedback && (
        <p
          className={feedback.tone === "error" ? "notice" : "muted"}
          role={feedback.tone === "error" ? "alert" : "status"}
        >
          {feedback.message}
        </p>
      )}
      {visible.length === 0 ? (
        <p className="muted">{emptyLabel}</p>
      ) : (
        <ul className="alerts">
          {visible.map((alert, index) => {
            const status = alert.status ?? "open";
            const severity = severityMeta(alert.severity);
            const count = alert.count ?? 1;
            const canManage = canManageAlert(session, alert);
            const link = safeAlertLink(alert);
            const rowClass = `alert alert-${alert.severity}${status !== "open" ? ` alert-${status}` : ""}`;
            return (
              <li
                key={alertKey(alert, index)}
                className={rowClass}
                data-alert-key={alert.key}
                data-alert-status={status}
              >
                <div className="alert-row-main">
                  <div className="alert-head">
                    <Badge label={severity.label} tone={severity.tone} />
                    {status === "open" && alert.severity !== "info" && (
                      <Badge
                        label="Open"
                        tone={
                          alert.severity === "critical"
                            ? "critical"
                            : "attention"
                        }
                      />
                    )}
                    {status === "acknowledged" && (
                      <Badge label="Acknowledged" tone="inactive" />
                    )}
                    {status === "resolved" && (
                      <Badge label="Resolved" tone="good" />
                    )}
                    {count > 1 && (
                      <span
                        className="meta-pill alert-count-pill"
                        title={`${count} occurrences`}
                      >
                        ×{count}
                      </span>
                    )}
                    {alert.poolId ? (
                      <a
                        className="meta-pill"
                        href={dashboardHref({
                          section: "pools",
                          poolId: alert.poolId,
                        })}
                      >
                        {alert.poolName ?? alert.poolId}
                      </a>
                    ) : (
                      <span className="meta-pill">Fleet</span>
                    )}
                    {alert.runnerName && (
                      <span className="meta-pill">{alert.runnerName}</span>
                    )}
                  </div>
                  <p className="alert-message">{alert.message}</p>
                  {alert.technicalDetail && (
                    <details className="technical-details">
                      <summary>Technical details</summary>
                      <p className="muted">
                        <code>{alert.technicalDetail}</code>
                      </p>
                    </details>
                  )}
                  <div className="alert-meta muted">
                    {alert.firstSeenAt !== undefined && (
                      <span>
                        {count > 1 ||
                        (alert.lastSeenAt !== undefined &&
                          alert.lastSeenAt !== alert.firstSeenAt) ? (
                          <>
                            First seen{" "}
                            <time
                              dateTime={new Date(
                                alert.firstSeenAt,
                              ).toISOString()}
                            >
                              {dateTime.format(alert.firstSeenAt)}
                            </time>
                            {" · "}Last seen{" "}
                            <time
                              dateTime={new Date(
                                alert.lastSeenAt ?? alert.firstSeenAt,
                              ).toISOString()}
                            >
                              {dateTime.format(
                                alert.lastSeenAt ?? alert.firstSeenAt,
                              )}
                            </time>
                          </>
                        ) : (
                          <>
                            Seen{" "}
                            <time
                              dateTime={new Date(
                                alert.firstSeenAt,
                              ).toISOString()}
                            >
                              {dateTime.format(alert.firstSeenAt)}
                            </time>
                          </>
                        )}
                      </span>
                    )}
                    {status === "acknowledged" && alert.acknowledgedAt && (
                      <span>
                        Acknowledged
                        {alert.acknowledgedBy
                          ? ` by ${alert.acknowledgedBy}`
                          : ""}{" "}
                        ·{" "}
                        <time
                          dateTime={new Date(
                            alert.acknowledgedAt,
                          ).toISOString()}
                        >
                          {dateTime.format(alert.acknowledgedAt)}
                        </time>
                      </span>
                    )}
                    {status === "resolved" && alert.resolvedAt && (
                      <span>
                        Resolved{" "}
                        <time
                          dateTime={new Date(alert.resolvedAt).toISOString()}
                        >
                          {dateTime.format(alert.resolvedAt)}
                        </time>
                      </span>
                    )}
                    {link && (
                      <a className="alert-link" href={link.href}>
                        {link.label}
                      </a>
                    )}
                  </div>
                </div>
                {canManage && status !== "resolved" && (
                  <div className="alert-actions icon-group icon-group-row">
                    {status === "open" && alert.severity !== "info" && (
                      <IconButton
                        icon="check"
                        size="row"
                        disabled={busy}
                        label={`Acknowledge alert: ${alert.message}`}
                        tooltip="Acknowledge alert"
                        onClick={() => void mutate("acknowledge", [alert.key!])}
                      />
                    )}
                    <IconButton
                      icon="close"
                      size="row"
                      disabled={busy}
                      label={`Dismiss alert: ${alert.message}`}
                      tooltip="Dismiss alert"
                      onClick={() => void mutate("dismiss", [alert.key!])}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

/** Alerts for the pools the session can see. */
export function createAlerts(
  container: HTMLElement,
  options?: { createContainerRoot?: (container: HTMLElement) => PanelRoot },
) {
  let currentSession: AlertSession | null = null;
  let generation = 0;
  const alertsPanel = panel<AlertsPayload>(
    container,
    "Alerts",
    "/v1/alerts",
    (data) => {
      const { open } = countOpenAlerts(data);
      const scope = generation;
      return {
        heading: open > 0 ? `Alerts (${open} open)` : "Alerts",
        body: (
          <AlertsPanel
            data={data}
            session={currentSession}
            onUpdated={(next) => {
              if (scope === generation) alertsPanel.receive(next);
            }}
          />
        ),
      };
    },
    undefined,
    options?.createContainerRoot,
  );
  return {
    ...alertsPanel,
    hide() {
      generation++;
      alertsPanel.hide();
    },
    setSession(session: AlertSession | null) {
      currentSession = session;
      alertsPanel.renderCurrent();
    },
  };
}

function ActivityTable({ entries }: { entries: ActivityView[] }) {
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [search, setSearch] = useState("");
  const [poolFilter, setPoolFilter] = useState("");
  const poolOptions = useMemo(() => {
    const ids = new Set<string>();
    let hasFleet = false;
    for (const entry of entries) {
      if (entry.poolId) ids.add(entry.poolId);
      else hasFleet = true;
    }
    return { hasFleet, ids: [...ids].sort() };
  }, [entries]);
  const activePoolFilter =
    poolFilter === "__fleet__"
      ? poolOptions.hasFleet
        ? "__fleet__"
        : ""
      : poolFilter && poolOptions.ids.includes(poolFilter)
        ? poolFilter
        : "";
  const filtered = useMemo(
    () => filterActivityEntries(entries, filter, search, activePoolFilter),
    [entries, filter, search, activePoolFilter],
  );
  if (!entries.length)
    return <p className="muted">Nothing has happened yet.</p>;
  return (
    <>
      <div className="activity-toolbar">
        <div
          className="quick-filters"
          role="group"
          aria-label="Filter activity"
        >
          {(
            [
              ["all", activityLabels.filterAll],
              ["operation", activityLabels.filterActions],
              ["settings", activityLabels.filterSettings],
              ["budget", activityLabels.filterBudgets],
              ["attention", activityLabels.filterAttention],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className="filter-pill"
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
        {filtered.length > 0 && (
          <div className="export-actions icon-group icon-group-toolbar">
            <IconButton
              icon="export-csv"
              size="toolbar"
              label="Export activity as CSV"
              tooltip="Export CSV"
              onClick={() =>
                downloadTextFile(
                  "magickites-activity.csv",
                  activityToCsv(filtered),
                  "text/csv;charset=utf-8",
                )
              }
            />
            <IconButton
              icon="export-json"
              size="toolbar"
              label="Export activity as JSON"
              tooltip="Export JSON"
              onClick={() =>
                downloadTextFile(
                  "magickites-activity.json",
                  activityToJson(filtered),
                  "application/json;charset=utf-8",
                )
              }
            />
          </div>
        )}
      </div>
      <div className="filters panel-filters activity-filters">
        <label className="search">
          {activityLabels.searchPlaceholder}
          <input
            id="activity-search"
            type="search"
            value={search}
            placeholder={activityLabels.searchPlaceholder}
            autoComplete="off"
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        {(poolOptions.ids.length > 1 ||
          (poolOptions.ids.length === 1 && poolOptions.hasFleet)) && (
          <label>
            Pool
            <select
              value={activePoolFilter}
              onChange={(event) => setPoolFilter(event.target.value)}
            >
              <option value="">All pools</option>
              {poolOptions.hasFleet && (
                <option value="__fleet__">Fleet-wide</option>
              )}
              {poolOptions.ids.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <p className="muted activity-count" role="status">
        Showing {filtered.length} of {entries.length} events
      </p>
      {filtered.length ? (
        <div
          className="table-wrap"
          tabIndex={0}
          role="region"
          aria-label="Recent activity"
        >
          <table className="activity-table">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Details</th>
                <th scope="col">Event</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((entry, index) => {
                const category = activityCategory(entry);
                const duration = operationDurationMs(entry);
                return (
                  <tr
                    key={`${entry.kind}:${entry.at}:${entry.poolId ?? ""}:${entry.action}:${index}`}
                  >
                    <td>
                      <time dateTime={new Date(entry.at).toISOString()}>
                        {dateTime.format(entry.at)}
                      </time>
                    </td>
                    <td>
                      <div className="activity-badges">
                        <Badge label={category.label} tone={category.tone} />
                        {entry.poolId ? (
                          <a
                            className="meta-pill"
                            href={dashboardHref({
                              section: "pools",
                              poolId: entry.poolId,
                            })}
                          >
                            {entry.poolId}
                          </a>
                        ) : (
                          <span className="meta-pill">Fleet</span>
                        )}
                        {duration !== null && (
                          <span
                            className="meta-pill meta-duration"
                            title="Action duration"
                          >
                            {formatOperationDuration(duration)}
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <span>{describeActivity(entry)}</span>
                      {entry.operation &&
                        (entry.operation.errorCode ||
                          entry.operation.lastOutcome ||
                          entry.operation.inventoryFailure) && (
                          <details className="technical-details">
                            <summary>Technical details</summary>
                            <p className="muted">
                              {[
                                `action: ${entry.action}`,
                                `phase: ${entry.operation.phase}`,
                                entry.operation.errorCode
                                  ? `code: ${entry.operation.errorCode}`
                                  : null,
                                entry.operation.lastOutcome
                                  ? `outcome: ${entry.operation.lastOutcome}`
                                  : null,
                                entry.operation.inventoryFailure
                                  ? `bunny: ${[entry.operation.inventoryFailure.kind, entry.operation.inventoryFailure.status ? `HTTP ${entry.operation.inventoryFailure.status}` : null, entry.operation.inventoryFailure.providerCode ?? null].filter(Boolean).join(" · ")}`
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </p>
                          </details>
                        )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted">No matching activity entries.</p>
      )}
    </>
  );
}

type ActivityTarget = Pick<AnalyticsEvent, "id" | "at">;

function SelectedActivity({ target }: { target: ActivityTarget }) {
  const path = `/v1/analytics?${new URLSearchParams({ event: target.id, at: String(target.at) })}`;
  const { data, isPending, isError } = useQuery(
    {
      queryKey: ["manager-activity-event", path],
      queryFn: ({ signal }) =>
        fetchJson<{ event: AnalyticsEvent }>(path, signal),
    },
    queries,
  );
  return (
    <section className="analytics-detail" aria-label="Selected Activity event">
      <h3>Selected event</h3>
      {isPending ? (
        <p role="status">Loading event…</p>
      ) : isError || !data ? (
        <p role="status">This event is unavailable.</p>
      ) : (
        <>
          <p>
            <time dateTime={new Date(data.event.at).toISOString()}>
              {dateTime.format(data.event.at)}
            </time>
            {" · "}
            {data.event.poolId}
            {" · "}
            {describeEventKind(data.event.kind)}
            {" · "}
            {describeOperationAction(data.event.action)}
            {data.event.outcome
              ? ` · ${describeOperationCode(data.event.outcome)}`
              : ""}
          </p>
          <details className="technical-details">
            <summary>Technical details</summary>
            <p className="muted">
              {[
                `id: ${data.event.id}`,
                `kind: ${data.event.kind}`,
                `action: ${data.event.action}`,
                data.event.outcome ? `outcome: ${data.event.outcome}` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </details>
        </>
      )}
      <a href="#/activity">Clear selected event</a>
    </section>
  );
}

export function createActivity(
  container: HTMLElement,
  options?: { createContainerRoot?: (container: HTMLElement) => PanelRoot },
) {
  let selected: ActivityTarget | undefined;
  const activity = panel<{ activity: ActivityView[] }>(
    container,
    "Activity",
    "/v1/activity",
    ({ activity }) => ({
      body: <ActivityTable entries={activity} />,
    }),
    () =>
      selected && (
        <SelectedActivity
          key={`${selected.id}:${selected.at}`}
          target={selected}
        />
      ),
    options?.createContainerRoot,
  );
  return {
    ...activity,
    setEvent(next: ActivityTarget | undefined) {
      if (selected?.id === next?.id && selected?.at === next?.at) return;
      selected = next;
      activity.renderCurrent();
    },
    hide() {
      if (container.hidden && !selected) return;
      selected = undefined;
      queries.removeQueries({ queryKey: ["manager-activity-event"] });
      activity.hide();
    },
  };
}

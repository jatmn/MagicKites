import type { AnalyticsEvent } from "../../packages/metrics/analytics.ts";
import { QueryObserver, useQuery } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  activityCategory, activityToCsv, activityToJson, describeActivity, filterActivityEntries,
  formatOperationDuration, operationDurationMs, type ActivityFilter, type ActivityView, type AlertView,
} from "./activity-model.ts";
import { dashboardHref } from "./dashboard-navigation.ts";
import { downloadTextFile } from "./fleet-model.ts";
import { Badge } from "./fleet-view.tsx";
import { fetchJson, queries } from "./queries.ts";
import { Button } from "./ui/button.tsx";
import { CardTitle } from "./ui/card.tsx";

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const refreshMs = 60_000;

type PanelRoot = { render(node: ReactNode): void };

function panel<T>(container: HTMLElement, title: string, path: string, render: (data: T) => {
  body: ReactNode; heading?: string;
}, renderAbove?: () => ReactNode, createContainerRoot?: (container: HTMLElement) => PanelRoot) {
  const root = (createContainerRoot ?? createRoot)(container);
  const queryKey = ["manager-panel", path] as const;
  let sseActive = false;
  let visible = false;
  const queryOptions = () => ({
    queryKey,
    queryFn: ({ signal }: { signal: AbortSignal }) => fetchJson<T>(path, signal),
    staleTime: 30_000,
    enabled: !sseActive,
    refetchInterval: sseActive ? false as const : refreshMs,
  });
  const observer = new QueryObserver<T>(queries, queryOptions());
  let unsubscribe: (() => void) | undefined;
  let last: T | undefined;
  let lastStatus = "";

  function draw() {
    if (!visible) return;
    const view = last === undefined ? undefined : render(last);
    root.render(<>
      <CardTitle>{view?.heading ?? title}</CardTitle>
      <p className="muted" role="status">{lastStatus}</p>
      {renderAbove?.()}
      {view?.body}
    </>);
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
      update(data, isError ? `${title} are unavailable right now.` : ""));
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
      if (!active && unsubscribe && (typeof document === "undefined" || !document.hidden)) void observer.refetch();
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
    renderCurrent() { if (unsubscribe && visible) draw(); },
    unavailable(message: string) {
      if (!unsubscribe) return;
      void queries.cancelQueries({ queryKey, exact: true }, { silent: true });
      update(undefined, message);
    },
    receive(data: T) {
      if (unsubscribe) void queries.cancelQueries({ queryKey, exact: true }, { silent: true });
      queries.setQueryData(queryKey, data);
    },
  };
}

/** Alerts for the pools the session can see. */
export function createAlerts(container: HTMLElement, options?: { createContainerRoot?: (container: HTMLElement) => PanelRoot }) {
  return panel<{ alerts: AlertView[] }>(container, "Alerts", "/v1/alerts", ({ alerts }) => {
    if (!alerts.length) return { body: <p className="muted">No alerts.</p> };
    return {
      heading: `Alerts (${alerts.length} open)`,
      body: <ul className="alerts">{alerts.map((alert, index) =>
        <li key={`${alert.kind}:${alert.poolId ?? ""}:${index}`} className={`alert alert-${alert.severity}`}>
          <strong>{alert.severity === "critical" ? "Critical" : "Warning"}</strong> {alert.message}
        </li>)}</ul>,
    };
  }, undefined, options?.createContainerRoot);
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
  const activePoolFilter = poolFilter === "__fleet__"
    ? (poolOptions.hasFleet ? "__fleet__" : "")
    : (poolFilter && poolOptions.ids.includes(poolFilter) ? poolFilter : "");
  const filtered = useMemo(
    () => filterActivityEntries(entries, filter, search, activePoolFilter),
    [entries, filter, search, activePoolFilter],
  );
  if (!entries.length) return <p className="muted">Nothing has happened yet.</p>;
  return <>
    <div className="activity-toolbar">
      <div className="analytics-actions" role="group" aria-label="Filter activity">
        {([
          ["all", "All"],
          ["operation", "Operations"],
          ["settings", "Settings"],
          ["budget", "Budgets"],
          ["attention", "Needs attention"],
        ] as const).map(([id, label]) =>
          <Button key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>{label}</Button>)}
      </div>
      {filtered.length > 0 && <div className="export-actions">
        <Button type="button" variant="outline" onClick={() => downloadTextFile("magickites-activity.csv", activityToCsv(filtered), "text/csv;charset=utf-8")}>Export CSV</Button>
        <Button type="button" variant="outline" onClick={() => downloadTextFile("magickites-activity.json", activityToJson(filtered), "application/json;charset=utf-8")}>Export JSON</Button>
      </div>}
    </div>
    <div className="filters panel-filters activity-filters">
      <label className="search">Search activity
        <input id="activity-search" type="search" value={search} placeholder="Search events, pool, actor, operation…"
          autoComplete="off" onChange={(event) => setSearch(event.target.value)} />
      </label>
      {(poolOptions.ids.length > 1 || (poolOptions.ids.length === 1 && poolOptions.hasFleet)) && <label>Pool
        <select value={activePoolFilter} onChange={(event) => setPoolFilter(event.target.value)}>
          <option value="">All pools</option>
          {poolOptions.hasFleet && <option value="__fleet__">Fleet-wide</option>}
          {poolOptions.ids.map((id) => <option key={id} value={id}>{id}</option>)}
        </select>
      </label>}
    </div>
    <p className="muted activity-count" role="status">Showing {filtered.length} of {entries.length} events</p>
    {filtered.length ? <div className="table-wrap" tabIndex={0} role="region" aria-label="Recent activity">
      <table className="activity-table">
        <thead><tr>
          <th scope="col">When</th>
          <th scope="col">Details</th>
          <th scope="col">Event</th>
        </tr></thead>
        <tbody>{filtered.map((entry, index) => {
          const category = activityCategory(entry);
          const duration = operationDurationMs(entry);
          return <tr key={`${entry.kind}:${entry.at}:${entry.poolId ?? ""}:${entry.action}:${index}`}>
            <td><time dateTime={new Date(entry.at).toISOString()}>{dateTime.format(entry.at)}</time></td>
            <td>
              <div className="activity-badges">
                <Badge label={category.label} tone={category.tone} />
                {entry.poolId
                  ? <a className="meta-pill" href={dashboardHref({ section: "pools", poolId: entry.poolId })}>{entry.poolId}</a>
                  : <span className="meta-pill">Fleet</span>}
                {duration !== null && <span className="meta-pill meta-duration" title="Operation duration">{formatOperationDuration(duration)}</span>}
              </div>
            </td>
            <td>{describeActivity(entry)}</td>
          </tr>;
        })}</tbody>
      </table>
    </div> : <p className="muted">No matching activity entries.</p>}
  </>;
}

type ActivityTarget = Pick<AnalyticsEvent, "id" | "at">;

function SelectedActivity({ target }: { target: ActivityTarget }) {
  const path = `/v1/analytics?${new URLSearchParams({ event: target.id, at: String(target.at) })}`;
  const { data, isPending, isError } = useQuery({
    queryKey: ["manager-activity-event", path],
    queryFn: ({ signal }) => fetchJson<{ event: AnalyticsEvent }>(path, signal),
  }, queries);
  return <section className="analytics-detail" aria-label="Selected Activity event">
    <h3>Selected event</h3>
    {isPending ? <p role="status">Loading event…</p> : isError || !data ? <p role="status">This event is unavailable.</p> :
      <p><time dateTime={new Date(data.event.at).toISOString()}>{dateTime.format(data.event.at)}</time>
        {" · "}{data.event.poolId}{" · "}{data.event.kind}{" · "}{data.event.action}
        {data.event.outcome && ` · ${data.event.outcome}`}
      </p>}
    <a href="#/activity">Clear selected event</a>
  </section>;
}

export function createActivity(container: HTMLElement, options?: { createContainerRoot?: (container: HTMLElement) => PanelRoot }) {
  let selected: ActivityTarget | undefined;
  const activity = panel<{ activity: ActivityView[] }>(container, "Activity", "/v1/activity", ({ activity }) => ({
    body: <ActivityTable entries={activity} />,
  }), () => selected && <SelectedActivity key={`${selected.id}:${selected.at}`} target={selected} />, options?.createContainerRoot);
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

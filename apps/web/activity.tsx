import type { AnalyticsEvent } from "../../packages/metrics/analytics.ts";
import { QueryObserver, useQuery } from "@tanstack/react-query";
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from "@tanstack/react-table";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describeActivity, type ActivityView, type AlertView } from "./activity-model.ts";
import { fetchJson, queries } from "./queries.ts";
import { CardTitle } from "./ui/card.tsx";

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const refreshMs = 60_000;

function panel<T>(container: HTMLElement, title: string, path: string, render: (data: T) => {
  body: ReactNode; heading?: string;
}, renderAbove?: () => ReactNode) {
  const root = createRoot(container);
  const queryKey = ["manager-panel", path] as const;
  const observer = new QueryObserver<T>(queries, {
    queryKey, queryFn: ({ signal }) => fetchJson<T>(path, signal),
    refetchInterval: refreshMs,
  });
  let unsubscribe: (() => void) | undefined;
  let last: T | undefined;
  let lastStatus = "";

  function update(data: T | undefined, status = "") {
    if (data !== undefined) last = data;
    lastStatus = status;
    const view = last === undefined ? undefined : render(last);
    root.render(<>
      <CardTitle>{view?.heading ?? title}</CardTitle>
      <p className="muted" role="status">{status}</p>
      {renderAbove?.()}
      {view?.body}
    </>);
  }

  function refresh() {
    if (unsubscribe) void observer.refetch();
  }

  return {
    show() {
      container.hidden = false;
      if (unsubscribe) {
        refresh();
        return;
      }
      update(undefined);
      unsubscribe = observer.subscribe(({ data, isError }) =>
        update(data, isError ? `${title} are unavailable right now.` : ""));
    },
    hide() {
      unsubscribe?.();
      unsubscribe = undefined;
      queries.removeQueries({ queryKey, exact: true });
      container.hidden = true;
      last = undefined;
      lastStatus = "";
      root.render(null);
    },
    refresh,
    renderCurrent() { if (unsubscribe) update(undefined, lastStatus); },
    unavailable(message: string) {
      if (!unsubscribe) return;
      void queries.cancelQueries({ queryKey, exact: true }, { silent: true });
      update(undefined, message);
    },
    receive(data: T) {
      if (!unsubscribe) return;
      void queries.cancelQueries({ queryKey, exact: true }, { silent: true });
      queries.setQueryData(queryKey, data);
    },
  };
}

/** Alerts for the pools the session can see. */
export function createAlerts(container: HTMLElement) {
  return panel<{ alerts: AlertView[] }>(container, "Alerts", "/v1/alerts", ({ alerts }) => {
    if (!alerts.length) return { body: <p className="muted">No alerts.</p> };
    return {
      heading: `Alerts (${alerts.length} open)`,
      body: <ul className="alerts">{alerts.map((alert, index) =>
        <li key={`${alert.kind}:${alert.poolId ?? ""}:${index}`} className={`alert alert-${alert.severity}`}>
          <strong>{alert.severity === "critical" ? "Critical" : "Warning"}</strong> {alert.message}
        </li>)}</ul>,
    };
  });
}

const columns: ColumnDef<ActivityView>[] = [
  {
    accessorKey: "at", header: "When",
    cell: ({ row: { original: { at } } }) => <time dateTime={new Date(at).toISOString()}>{dateTime.format(at)}</time>,
  },
  { id: "activity", header: "Event", cell: ({ row }) => describeActivity(row.original) },
];

function ActivityTable({ entries }: { entries: ActivityView[] }) {
  const table = useReactTable({ data: entries, columns, getCoreRowModel: getCoreRowModel() });
  if (!entries.length) return <p className="muted">Nothing has happened yet.</p>;
  return <div className="table-wrap" tabIndex={0} role="region" aria-label="Recent activity">
    <table className="activity-table">
      <thead>{table.getHeaderGroups().map((group) => <tr key={group.id}>
        {group.headers.map((header) => <th scope="col" key={header.id}>
          {flexRender(header.column.columnDef.header, header.getContext())}
        </th>)}
      </tr>)}</thead>
      <tbody>{table.getRowModel().rows.map((row) => <tr key={row.id}>
        {row.getVisibleCells().map((cell) => <td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>)}
      </tr>)}</tbody>
    </table>
  </div>;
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

export function createActivity(container: HTMLElement) {
  let selected: ActivityTarget | undefined;
  const activity = panel<{ activity: ActivityView[] }>(container, "Activity", "/v1/activity", ({ activity }) => ({
    body: <ActivityTable entries={activity} />,
  }), () => selected && <SelectedActivity key={`${selected.id}:${selected.at}`} target={selected} />);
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

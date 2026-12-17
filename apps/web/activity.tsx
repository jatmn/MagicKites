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
  describeActivity,
  describeEventKind,
  describeOperationAction,
  describeOperationCode,
  filterActivityEntries,
  filterAlertsByStatus,
  formatOperationDuration,
  hasActivityTime,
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
import { LocalTime } from "./fleet-view.tsx";
import { fetchJson, queries } from "./queries.ts";
import { failure, send } from "./settings.ts";
import {
  ActionButton,
  Alert,
  AlertActions,
  AlertDescription,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  DataTable,
  type DataTableColumn,
  EmptyState,
  IconButton,
  Input,
  MissingDash,
  NativeSelect,
  PageHeader,
  PageShell,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  SkeletonRows,
  StatusBadge,
  TabBar,
  TechnicalDetails,
  UnavailableState,
} from "./ui/index.ts";

const tabs = [
  { id: "alerts", label: "Alerts" },
  { id: "log", label: "Activity log" },
] as const;
type ActivityTab = (typeof tabs)[number]["id"];
function tabHref(id: ActivityTab) {
  return id === "log" ? "#/activity/log" : "#/activity";
}
export function ActivityHeader({ log }: { log: boolean }) {
  return (
    <PageShell
      header={<PageHeader title={log ? "Activity log" : "Alerts"} as="h2" />}
    >
      <TabBar
        tabs={tabs}
        activeTab={log ? "log" : "alerts"}
        idPrefix="activity"
        ariaLabel="Activity"
        hrefFor={tabHref}
        panelIdFor={(id) => (id === "log" ? "activity" : "alerts")}
        onSelectTab={(id) => {
          window.location.hash = tabHref(id);
        }}
      />
    </PageShell>
  );
}

const refreshMs = 60_000;

type PanelRoot = { render(node: ReactNode): void };

function panel<T>(
  container: HTMLElement,
  tab: ActivityTab,
  path: string,
  render: (data: T) => ReactNode,
  renderAbove?: () => ReactNode,
  createContainerRoot?: (container: HTMLElement) => PanelRoot,
) {
  const root = (createContainerRoot ?? createRoot)(container);
  const title = tab === "alerts" ? "alerts" : "activity log";
  const loadError = `Couldn’t load ${title} from the manager.`;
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
    root.render(
      <div className="grid min-w-0 gap-3">
        {renderAbove?.()}
        {lastStatus && (
          <UnavailableState
            message={lastStatus}
            actionLabel="Retry"
            onAction={refresh}
          />
        )}
        {last === undefined
          ? !lastStatus && <SkeletonRows label={`Loading ${title}`} />
          : render(last)}
      </div>,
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
      update(data, isError ? loadError : ""),
    );
    const { data, isError } = observer.getCurrentResult();
    update(data, isError ? loadError : "");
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
      if ((wasActive && !sseActive) || (sseActive && !last)) refresh();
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
  const manageable =
    filter === "resolved"
      ? []
      : visible.filter((alert) => canManageAlert(session, alert));
  const manageableKeys = manageable.flatMap((alert) => alert.key ?? []);
  const manageableActionableOpenKeys =
    filter === "open"
      ? manageable.flatMap((alert) =>
          alert.severity !== "info" && alert.key ? [alert.key] : [],
        )
      : [];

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

  return (
    <CardContent>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <fieldset
          className="m-0 flex min-w-0 flex-wrap gap-1 border-0 p-0"
          aria-label="Filter alerts by status"
        >
          {(
            [
              ["open", "Open", counts.open],
              [
                "acknowledged",
                activityLabels.acknowledged,
                counts.acknowledged,
              ],
              ["resolved", activityLabels.resolved, counts.resolved],
            ] as const
          ).map(([id, label, total]) => (
            <Button
              key={id}
              variant="filter"
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
            >
              {`${label} ${total}`}
              {id === "open" && counts.info > 0 && ` · ${counts.info} info`}
            </Button>
          ))}
        </fieldset>
        {manageableKeys.length > 0 && (
          <AlertActions>
            {manageableActionableOpenKeys.length > 0 && (
              <ActionButton
                icon="check-all"
                variant="accent-outline"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void mutate("acknowledge", manageableActionableOpenKeys)
                }
              >
                Acknowledge all
              </ActionButton>
            )}
            <ActionButton
              icon="dismiss-all"
              variant="destructive-outline"
              size="sm"
              disabled={busy}
              onClick={() => void mutate("dismiss", manageableKeys)}
            >
              Dismiss all
            </ActionButton>
          </AlertActions>
        )}
      </div>
      {feedback && (
        <Alert tone={feedback.tone === "error" ? "critical" : "good"}>
          {feedback.message}
        </Alert>
      )}
      {visible.length === 0 && <EmptyState message={`No ${filter} alerts`} />}
      {visible.map((alert, index) => {
        const status = alert.status ?? "open";
        const key = canManageAlert(session, alert) ? alert.key : undefined;
        const link = safeAlertLink(alert, session);
        const poolHref = alert.poolId
          ? dashboardHref({ section: "pools", poolId: alert.poolId })
          : undefined;
        const tone =
          status !== "open"
            ? "muted"
            : alert.severity === "critical"
              ? "critical"
              : alert.severity === "warning"
                ? "attention"
                : "neutral";
        return (
          <Alert
            key={alertKey(alert, index)}
            data-alert-key={alert.key}
            data-alert-status={status}
            tone={tone}
            badge={severityLabels[alert.severity]}
            actions={
              key &&
              status !== "resolved" && (
                <>
                  {status === "open" && alert.severity !== "info" && (
                    <ActionButton
                      icon="check"
                      variant="accent-outline"
                      size="sm"
                      disabled={busy}
                      aria-label={`Acknowledge alert: ${alert.message}`}
                      onClick={() => void mutate("acknowledge", [key])}
                    >
                      Acknowledge
                    </ActionButton>
                  )}
                  <ActionButton
                    icon="close"
                    variant="destructive-outline"
                    size="sm"
                    disabled={busy}
                    aria-label={`Dismiss alert: ${alert.message}`}
                    onClick={() => void mutate("dismiss", [key])}
                  >
                    Dismiss
                  </ActionButton>
                </>
              )
            }
          >
            <div className="grid min-w-0 gap-1 wrap-anywhere">
              <div className="font-semibold">{alert.message}</div>
              <AlertDescription>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  {poolHref ? (
                    <a
                      href={poolHref}
                      title={link?.href === poolHref ? link.label : undefined}
                    >
                      {alert.poolName ?? alert.poolId}
                    </a>
                  ) : (
                    activityLabels.fleet
                  )}
                  {alert.runnerName && <span>{alert.runnerName}</span>}
                  {alert.count && alert.count > 1 ? (
                    <span
                      aria-label={`${alert.count} occurrences`}
                    >{`×${alert.count}`}</span>
                  ) : null}
                  <AlertTimes alert={alert} />
                  {link &&
                    link.href !== poolHref &&
                    link.href !== "#/activity" && (
                      <a href={link.href}>{link.label}</a>
                    )}
                </div>
              </AlertDescription>
              {alert.technicalDetail && (
                <TechnicalDetails keepMounted>
                  <code>{alert.technicalDetail}</code>
                </TechnicalDetails>
              )}
            </div>
          </Alert>
        );
      })}
    </CardContent>
  );
}

const severityLabels = {
  critical: "Critical",
  warning: "Warning",
  info: "Info",
};

function AlertTimes({ alert }: { alert: AlertView }) {
  const {
    firstSeenAt,
    lastSeenAt,
    acknowledgedAt,
    acknowledgedBy,
    resolvedAt,
  } = alert;
  const first = hasActivityTime(firstSeenAt);
  const last = hasActivityTime(lastSeenAt);
  const showLast = last && (!first || firstSeenAt !== lastSeenAt);
  const repeated = (alert.count ?? 0) > 1 || showLast;
  return (
    <>
      {!first &&
        !last &&
        !hasActivityTime(acknowledgedAt) &&
        !hasActivityTime(resolvedAt) && (
          <MissingDash reason="Alert time not reported" />
        )}
      {first && (
        <span>
          {repeated ? activityLabels.firstSeen : activityLabels.seen}{" "}
          <LocalTime value={firstSeenAt} />
        </span>
      )}
      {showLast && (
        <span>
          {activityLabels.lastSeen} <LocalTime value={lastSeenAt} />
        </span>
      )}
      {alert.status === "acknowledged" && (
        <span>
          {acknowledgedBy
            ? `Acknowledged by ${acknowledgedBy}`
            : activityLabels.acknowledged}{" "}
          {hasActivityTime(acknowledgedAt) && (
            <LocalTime value={acknowledgedAt} />
          )}
        </span>
      )}
      {alert.status === "resolved" && (
        <span>
          {activityLabels.resolved}{" "}
          {hasActivityTime(resolvedAt) && <LocalTime value={resolvedAt} />}
        </span>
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
    "alerts",
    "/v1/alerts",
    (data) => {
      const scope = generation;
      return (
        <AlertsPanel
          data={data}
          session={currentSession}
          onUpdated={(next) => {
            if (scope === generation) alertsPanel.receive(next);
          }}
        />
      );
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

// The recent feed only assigns IDs to operations. Number identical audit
// records within their own group so unrelated arrivals cannot close a sheet.
function activityRows(entries: ActivityView[]) {
  const occurrences = new Map<string, number>();
  return entries.map((entry) => {
    const identity = entry.operation
      ? JSON.stringify([entry.poolId, entry.operation.id])
      : JSON.stringify(entry);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    return { ...entry, rowKey: `${identity}:${occurrence}` };
  });
}

const activityColumns = [
  {
    id: "time",
    header: "Time",
    cell: (entry) => <EventTime at={entry.at} />,
  },
  {
    id: "event",
    header: "Event",
    cell: (entry) => (
      <StatusBadge tone={activityCategory(entry).tone}>
        {describeOperationAction(entry.action)}
      </StatusBadge>
    ),
  },
  {
    id: "pool",
    header: "Pool",
    cell: (entry) => <PoolLink poolId={entry.poolId} />,
  },
  {
    id: "details",
    header: "Details",
    cell: (entry) => <ActivityDetails entry={entry} />,
  },
] satisfies DataTableColumn<ActivityView>[];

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
    return { hasFleet, ids: [...ids].toSorted() };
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
  if (!entries.length) return <EmptyState message="No activity recorded" />;
  return (
    <CardContent>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <fieldset
          className="m-0 flex min-w-0 flex-wrap gap-1 border-0 p-0"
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
            <Button
              key={id}
              variant="filter"
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
            >
              {label}
            </Button>
          ))}
        </fieldset>
        <div className="min-w-0 flex-[1_1_12rem]">
          <Input
            id="activity-search"
            type="search"
            aria-label={activityLabels.searchPlaceholder}
            value={search}
            placeholder={activityLabels.searchPlaceholder}
            autoComplete="off"
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        {(poolOptions.ids.length > 1 ||
          (poolOptions.ids.length === 1 && poolOptions.hasFleet)) && (
          <div className="max-w-full min-w-0">
            <NativeSelect
              aria-label="Pool"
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
            </NativeSelect>
          </div>
        )}
        <output className="text-[length:var(--text-xs)] text-[var(--muted)]">{`Showing ${filtered.length} of ${entries.length} events`}</output>
        {filtered.length > 0 && (
          <div className="flex items-center gap-1">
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
      <DataTable
        caption="Recent activity"
        rows={activityRows(filtered)}
        rowKey={(entry) => entry.rowKey}
        empty={{
          message: "No matching events",
          actionLabel: "Clear filters",
          onAction: () => {
            setFilter("all");
            setSearch("");
            setPoolFilter("");
          },
        }}
        unavailableNote={
          filtered.some((entry) => !hasActivityTime(entry.at))
            ? { message: "The manager omitted some event times." }
            : undefined
        }
        columns={activityColumns}
      />
    </CardContent>
  );
}

function EventTime({ at }: { at: number }) {
  return (
    <span className="whitespace-nowrap tabular-nums">
      <LocalTime value={hasActivityTime(at) ? at : null} />
    </span>
  );
}

function PoolLink({ poolId }: { poolId: string | null }) {
  return poolId ? (
    <a href={dashboardHref({ section: "pools", poolId })}>{poolId}</a>
  ) : (
    activityLabels.fleet
  );
}

function ActivityDetails({ entry }: { entry: ActivityView }) {
  const duration = operationDurationMs(entry);
  const op = entry.operation;
  const provider = op?.inventoryFailure;
  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button
          size="sm"
          aria-label={`View details for ${describeOperationAction(entry.action)}`}
        >
          View details
        </Button>
      </SheetTrigger>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{activityCategory(entry).label}</SheetTitle>
          <SheetDescription>{describeActivity(entry)}</SheetDescription>
        </SheetHeader>
        <div className="flex flex-wrap items-center gap-3">
          <EventTime at={entry.at} />
          <PoolLink poolId={entry.poolId} />
          {duration !== null && (
            <span>{`Duration ${formatOperationDuration(duration)}`}</span>
          )}
        </div>
        <TechnicalDetails
          items={[
            { label: "Action", value: entry.action },
            { label: "Actor", value: entry.actor },
            ...(op
              ? [
                  { label: "Operation ID", value: op.id },
                  { label: "Phase", value: op.phase },
                ]
              : []),
            ...(op?.errorCode
              ? [{ label: "Error code", value: op.errorCode }]
              : []),
            ...(op?.lastOutcome
              ? [{ label: "Outcome", value: op.lastOutcome }]
              : []),
            ...(provider
              ? [
                  {
                    label: "Bunny",
                    value: [
                      provider.kind,
                      provider.status ? `HTTP ${provider.status}` : null,
                      provider.providerCode,
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  },
                ]
              : []),
          ]}
        />
      </SheetContent>
    </Sheet>
  );
}

type ActivityTarget = Pick<AnalyticsEvent, "id" | "at">;

function SelectedActivity({
  target,
  clearHref,
}: {
  target: ActivityTarget;
  clearHref: string;
}) {
  const path = `/v1/analytics?${new URLSearchParams({ event: target.id, at: String(target.at) })}`;
  const { data, isPending, isError, refetch } = useQuery(
    {
      queryKey: ["manager-activity-event", path],
      queryFn: ({ signal }) =>
        fetchJson<{ event: AnalyticsEvent }>(path, signal),
    },
    queries,
  );
  return (
    <Card aria-label="Selected Activity event">
      <CardHeader>
        <CardTitle>Selected event</CardTitle>
        <Button asChild size="sm">
          <a href={clearHref}>Clear selected event</a>
        </Button>
      </CardHeader>
      {isPending ? (
        <SkeletonRows rows={1} label="Loading event" />
      ) : isError || !data ? (
        <UnavailableState
          message="This event is unavailable."
          reason="Check access or retry."
          actionLabel="Retry"
          onAction={() => void refetch()}
        />
      ) : (
        <CardContent>
          <div className="flex flex-wrap items-center gap-3">
            <EventTime at={data.event.at} />
            <PoolLink poolId={data.event.poolId} />
            <StatusBadge>{describeEventKind(data.event.kind)}</StatusBadge>
            <span>{describeOperationAction(data.event.action)}</span>
            {data.event.outcome && (
              <span>{describeOperationCode(data.event.outcome)}</span>
            )}
          </div>
          <TechnicalDetails
            keepMounted
            items={[
              { label: "Event ID", value: data.event.id },
              { label: "Kind", value: data.event.kind },
              { label: "Action", value: data.event.action },
              ...(data.event.outcome
                ? [{ label: "Outcome", value: data.event.outcome }]
                : []),
            ]}
          />
        </CardContent>
      )}
    </Card>
  );
}

export function createActivity(
  container: HTMLElement,
  options?: { createContainerRoot?: (container: HTMLElement) => PanelRoot },
) {
  let selected: ActivityTarget | undefined;
  let logQuery = "";
  const activity = panel<{ activity: ActivityView[] }>(
    container,
    "log",
    "/v1/activity",
    (data) => <ActivityTable entries={data.activity} />,
    () =>
      selected && (
        <SelectedActivity
          key={`${selected.id}:${selected.at}`}
          target={selected}
          clearHref={dashboardHref({
            section: "activity",
            view: "log",
            logQuery,
          })}
        />
      ),
    options?.createContainerRoot,
  );
  return {
    ...activity,
    setEvent(next: ActivityTarget | undefined, query = "") {
      if (
        selected?.id === next?.id &&
        selected?.at === next?.at &&
        query === logQuery
      )
        return;
      selected = next;
      logQuery = query;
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

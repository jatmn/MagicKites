import { useQuery } from "@tanstack/react-query";
import { useMemo, useState, useSyncExternalStore } from "react";
import type { AnalyticsSummary } from "../../packages/metrics/analytics.ts";
import {
  countOpenAlerts,
  openActionableAlerts,
  safeAlertLink,
  type AlertsPayload,
} from "./activity-model.ts";
import { fleetLabels, shellLabels, streamLabels } from "./dashboard-labels.ts";
import { analyticsNumber, formatDurationSeconds } from "./analytics-model.ts";
import {
  dashboardHref,
  dashboardNavGroups,
  dashboardSections,
  type DashboardRoute,
  type FleetPeriod,
} from "./dashboard-navigation.ts";
import {
  bytes,
  cores,
  count,
  describeProviderAuthIssue,
  poolDetailCounts,
  poolLimitEnforcement,
  poolOverview,
  type FleetResponse,
  type Pool,
} from "./fleet-model.ts";
import {
  PoolPowerFeedback,
  PoolPowerSwitch,
  useSecondClock,
  type PowerControls,
} from "./fleet-view.tsx";
import { formatWaitSeconds, type PoolQueueSummaryView } from "./jobs-model.ts";
import type { ReleasesView } from "./releases-model.ts";
import { Button } from "./ui/button.tsx";
import { UnavailableState } from "./ui/empty-state.tsx";
import { Input } from "./ui/input.tsx";
import { PageHeader, PageShell } from "./ui/page-header.tsx";
import { DataTable, type DataTableColumn } from "./ui/table.tsx";
import { fetchJson, queries } from "./queries.ts";
import { AttentionList, EmptyState } from "./ui/index.ts";
import { StatusBadge } from "./ui/badge.tsx";
import { Card, CardTitle } from "./ui/card.tsx";
import { ActionButton } from "./ui/icon-button.tsx";
import { SidebarNav, type SidebarNavGroup } from "./ui/sidebar-nav.tsx";

const alertsKey = ["manager-panel", "/v1/alerts"] as const;
const subscribeToAlerts = (changed: () => void) =>
  queries.getQueryCache().subscribe((event) => {
    const key = event.query.queryKey;
    if (key[0] === alertsKey[0] && key[1] === alertsKey[1]) changed();
  });
const getAlertState = () => queries.getQueryState<AlertsPayload>(alertsKey);

function NavAlertsBadge() {
  const state = useSyncExternalStore(
    subscribeToAlerts,
    getAlertState,
    getAlertState,
  );
  const { open, critical } = countOpenAlerts(state?.data);
  if (open === 0) return null;
  return (
    <StatusBadge
      tone={critical > 0 ? "critical" : "attention"}
      size="compact"
      dot={false}
      aria-label={`${open} open ${open === 1 ? "alert" : "alerts"}`}
    >
      {open}
    </StatusBadge>
  );
}

const sectionLabels = new Map<string, string>(
  dashboardSections.map(({ id, label }) => [id, label]),
);

export function DashboardNav({
  route,
  canSeeUsage,
  manageUsers,
}: {
  route: DashboardRoute;
  canSeeUsage: boolean;
  manageUsers?: boolean;
}) {
  const groups: SidebarNavGroup[] = dashboardNavGroups.map((group) => ({
    id: group.id,
    label: group.label,
    items: group.sections
      .filter(
        (id) =>
          (id !== "users" || manageUsers) &&
          ((id !== "usage" && id !== "savings") || canSeeUsage),
      )
      .map((id) => {
        const isCurrentSection =
          route.section === id || (id === "pools" && route.section === "setup");
        const current = isCurrentSection
          ? (route.section === "pools" && route.poolId) ||
            (route.section === "runners" && route.runnerId) ||
            route.section === "setup"
            ? ("location" as const)
            : ("page" as const)
          : undefined;
        return {
          id,
          label: sectionLabels.get(id) ?? id,
          href: dashboardHref({ section: id }),
          icon: id,
          current,
          badge: id === "activity" ? <NavAlertsBadge /> : undefined,
        };
      }),
  }));
  return <SidebarNav groups={groups} ariaLabel="Dashboard sections" />;
}

export type StreamMode = "sse" | "polling" | "reconnecting";

const timeShort = new Intl.DateTimeFormat(undefined, { timeStyle: "medium" });
const staleThresholdMs = 30_000;

export function FleetStatusLinks({
  data,
  mode,
  updatedAt,
}: {
  data: FleetResponse;
  mode: StreamMode;
  updatedAt: number;
}) {
  const state = useAlertsSnapshot();
  const alerts = state?.data;
  const { open, critical } = countOpenAlerts(alerts);
  const health = useMemo(
    () => summarizeFleetHealth(data, alerts),
    [data, alerts],
  );
  const stale = useSecondClock() - updatedAt > staleThresholdMs;
  const stream = stale
    ? streamLabels.outOfDate
    : mode === "sse"
      ? streamLabels.live
      : mode === "reconnecting"
        ? streamLabels.reconnecting
        : streamLabels.polling;
  const failed = state?.status === "error" || state?.isInvalidated;
  const { label, tone } =
    health.tone === "good" && (stale || failed)
      ? { label: "Attention", tone: "attention" as const }
      : health.tone === "good" && !alerts
        ? { label: "Checking", tone: "inactive" as const }
        : health;
  const alertLabel = alerts
    ? `${open} open ${open === 1 ? "alert" : "alerts"}${failed ? " at last check" : ""}`
    : failed
      ? "Alerts failed to load"
      : "Checking alerts…";
  const href = dashboardHref({ section: "activity" });
  return (
    <div className="flex flex-wrap items-center gap-2" aria-live="polite">
      <a
        href={href}
        aria-label={`Fleet health ${label}. ${stream}. View alerts`}
        title={`${stream} · Last updated ${timeShort.format(updatedAt)}`}
      >
        <StatusBadge tone={tone} size="compact" stale={stale}>
          {label}
        </StatusBadge>
      </a>
      <a
        href={href}
        aria-label={
          critical ? `${alertLabel} (${critical} critical)` : undefined
        }
      >
        <StatusBadge
          tone={
            critical ? "critical" : open || failed ? "attention" : "inactive"
          }
          size="compact"
          dot={false}
        >
          {alertLabel}
        </StatusBadge>
      </a>
    </div>
  );
}

export function useAlertsSnapshot() {
  return useSyncExternalStore(subscribeToAlerts, getAlertState, getAlertState);
}

export interface FleetHealthSummary {
  label: "Healthy" | "Attention" | "Critical";
  tone: "good" | "attention" | "critical";
  detail: string;
  attentionPools: number;
  unavailablePools: number;
}

export interface AttentionItem {
  id: string;
  severity: "critical" | "attention";
  label: string;
  detail?: string;
  href: string;
}

export function summarizeFleetHealth(
  data: FleetResponse,
  alertData: AlertsPayload | undefined,
): FleetHealthSummary {
  const { totals, pools } = data;
  const unavailablePools = Math.max(
    0,
    totals.totalPools - totals.observedPools,
  );
  const overLimitPools = pools.filter((pool) =>
    Boolean(pool.podLimitsExceeded?.length),
  ).length;
  const warningPools = pools.filter(poolNeedsAttention).length;
  const inventoryFailures = pools.filter((pool) =>
    Boolean(pool.control?.inventoryFailure),
  ).length;
  const attentionPools = Math.max(unavailablePools, warningPools);
  const { open, critical } = countOpenAlerts(alertData);

  if (critical > 0 || inventoryFailures > 0 || overLimitPools > 0) {
    const reasons: string[] = [];
    if (critical > 0)
      reasons.push(
        `${critical} critical ${critical === 1 ? "alert" : "alerts"}`,
      );
    if (overLimitPools > 0)
      reasons.push(
        `${overLimitPools} ${overLimitPools === 1 ? "pool exceeds" : "pools exceed"} active maximum`,
      );
    if (inventoryFailures > 0)
      reasons.push(
        `${inventoryFailures} ${inventoryFailures === 1 ? "pool" : "pools"} failed refresh`,
      );
    return {
      label: "Critical",
      tone: "critical",
      detail: reasons.join(" · "),
      attentionPools,
      unavailablePools,
    };
  }
  if (
    open > 0 ||
    attentionPools > 0 ||
    data.runnerActions?.writesEnabled === false
  ) {
    const reasons: string[] = [];
    if (open > 0)
      reasons.push(`${open} open ${open === 1 ? "alert" : "alerts"}`);
    if (attentionPools > 0)
      reasons.push(
        `${attentionPools} ${attentionPools === 1 ? "pool needs" : "pools need"} attention`,
      );
    if (data.runnerActions?.writesEnabled === false)
      reasons.push("changes to Bunny turned off");
    return {
      label: "Attention",
      tone: "attention",
      detail: reasons.join(" · "),
      attentionPools,
      unavailablePools,
    };
  }
  return {
    label: "Healthy",
    tone: "good",
    detail:
      pools.length === 0
        ? "No pools configured"
        : `All ${pools.length} ${pools.length === 1 ? "pool" : "pools"} healthy`,
    attentionPools,
    unavailablePools,
  };
}

export function collectFleetAttentionItems(
  data: FleetResponse | null | undefined,
  alertData: AlertsPayload | undefined,
  summary?: AnalyticsSummary | null,
): AttentionItem[] {
  const items: AttentionItem[] = [];
  if (alertData) {
    const openAlerts = openActionableAlerts(alertData).sort(
      (a, b) =>
        (a.severity === "critical" ? 0 : 1) -
          (b.severity === "critical" ? 0 : 1) ||
        (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0),
    );
    for (const alert of openAlerts) {
      items.push({
        id: `alert:${alert.key ?? alert.message}`,
        severity: alert.severity === "critical" ? "critical" : "attention",
        label: alert.message,
        detail: alert.poolName ?? "Alert",
        href:
          safeAlertLink(alert)?.href ?? dashboardHref({ section: "activity" }),
      });
    }
  }
  if (data) {
    for (const pool of data.pools) {
      const href = dashboardHref({ section: "pools", poolId: pool.id });
      if (pool.podLimitsExceeded?.length) {
        items.push({
          id: `pool-limits:${pool.id}`,
          severity: "critical",
          label: `${pool.name}: saved limits exceed active maximum — new runners blocked`,
          detail: pool.region,
          href,
        });
      }
      if (pool.control?.inventoryFailure) {
        items.push({
          id: `pool-inv:${pool.id}`,
          severity: "critical",
          label: `${pool.name}: Bunny refresh failed`,
          detail: pool.region,
          href,
        });
      } else if (pool.status !== "observed") {
        items.push({
          id: `pool-status:${pool.id}`,
          severity: "attention",
          label: `${pool.name}: couldn't check runners`,
          detail: pool.region,
          href,
        });
      }
      if (pool.providerAuthErrors?.length || pool.agentsReadable === false) {
        const reason =
          pool.providerAuthErrors?.map(describeProviderAuthIssue).join(", ") ||
          "couldn’t read agent status";
        items.push({
          id: `pool-provider:${pool.id}`,
          severity: "attention",
          label: `${pool.name}: ${reason}`,
          detail: pool.region,
          href,
        });
      }
      if (pool.control?.policyNotice) {
        items.push({
          id: `pool-policy:${pool.id}`,
          severity: "attention",
          label: `${pool.name}: scaling settings need review`,
          detail: pool.region,
          href,
        });
      }
      if (pool.capped) {
        items.push({
          id: `pool-capped:${pool.id}`,
          severity: "attention",
          label: `${pool.name}: limited to ${pool.capped.maximum} of ${pool.capped.requested} runners`,
          detail: pool.region,
          href,
        });
      }
    }
    if (data.runnerActions?.writesEnabled === false) {
      items.push({
        id: "writes-disabled",
        severity: "attention",
        label: shellLabels.writesOff,
        detail: "Settings",
        href: dashboardHref({ section: "settings" }),
      });
    }
    if ((data.totals.drainingRunners ?? 0) > 0) {
      const n = data.totals.drainingRunners!;
      items.push({
        id: "shutting-down",
        severity: "attention",
        label: `${n} ${n === 1 ? "runner is" : "runners are"} shutting down`,
        detail: "Runners",
        href: dashboardHref({ section: "runners" }),
      });
    }
  }
  if (summary) {
    const failedJobs = summary.failedJobs ?? 0;
    const timedOutJobs = summary.timedOutJobs ?? 0;
    if (failedJobs > 0 || timedOutJobs > 0) {
      const label =
        failedJobs > 0
          ? `${analyticsNumber.format(failedJobs)} failed ${failedJobs === 1 ? "job" : "jobs"} in range${timedOutJobs > 0 ? ` (${analyticsNumber.format(timedOutJobs)} timed out)` : ""}`
          : `${analyticsNumber.format(timedOutJobs)} timed-out ${timedOutJobs === 1 ? "job" : "jobs"} in range`;
      items.push({
        id: "analytics:failed-jobs",
        severity: "attention",
        label,
        detail: "Jobs",
        href: dashboardHref({ section: "history", tab: "jobs" }),
      });
    }
    const oomStops = summary.oomKills ?? 0;
    if (oomStops > 0) {
      items.push({
        id: "analytics:memory-limit-hits",
        severity: "critical",
        label: `${analyticsNumber.format(oomStops)} ${oomStops === 1 ? "job" : "jobs"} stopped for running out of memory`,
        detail: "Job health",
        href: dashboardHref({ section: "history", tab: "resources" }),
      });
    }
    const cpuSlowed = summary.throttledSeconds ?? 0;
    if (cpuSlowed > 0) {
      items.push({
        id: "analytics:cpu-limit-hits",
        severity: "attention",
        label: `${formatDurationSeconds(cpuSlowed)} slowed by the CPU limit`,
        detail: "Job health",
        href: dashboardHref({ section: "history", tab: "resources" }),
      });
    }
  }
  return items;
}

export function formatDashCount(value: number | null | undefined): string {
  return value == null ? "—" : count(value);
}

function formatPercent(value: number | null, limit: number | null): string {
  if (
    value === null ||
    limit === null ||
    !Number.isFinite(value) ||
    !Number.isFinite(limit) ||
    value < 0 ||
    limit <= 0
  ) {
    return "—";
  }
  return `${Math.round((value / limit) * 100)}%`;
}

export function FleetAttention({
  data,
  canCreate,
}: {
  data: FleetResponse;
  canCreate: boolean;
}) {
  const state = useAlertsSnapshot();
  const items = collectFleetAttentionItems(data, state?.data);
  if (state?.status === "error" || state?.isInvalidated)
    items.unshift({
      id: "alerts-error",
      severity: "attention",
      label: "Couldn’t refresh alerts. Check Activity.",
      href: "#/activity",
    });
  return (
    <>
      {!data.pools.length && (
        <>
          <PageHeader title="Fleet" as="h2" />
          <EmptyState
            message={
              canCreate
                ? "Create your first pool"
                : "Ask an installation admin for pool access."
            }
            action={
              canCreate ? (
                <ActionButton icon="plus" href="#/pools/new">
                  New pool
                </ActionButton>
              ) : undefined
            }
          />
        </>
      )}
      <AttentionList items={items} />
    </>
  );
}

function poolNeedsAttention(pool: Pool): boolean {
  return (
    pool.status !== "observed" ||
    pool.agentsReadable === false ||
    Boolean(
      pool.control?.policyNotice ||
      pool.control?.inventoryFailure ||
      pool.capped ||
      pool.providerAuthErrors?.length ||
      pool.podLimitsExceeded?.length,
    )
  );
}

const poolFilters = {
  all: "All",
  active: "Active",
  off: "Off",
  attention: "Needs attention",
} as const;

function poolWarning(pool: Pool, queue?: PoolQueueSummaryView) {
  const auth = pool.providerAuthErrors?.[0];
  if (auth) return describeProviderAuthIssue(auth);
  if (pool.podLimitsExceeded?.length) return "Above Bunny limits";
  if (pool.control?.inventoryFailure || pool.status !== "observed")
    return "Couldn't check Bunny";
  if (pool.observationStale) return "Runner data stale";
  if (pool.agentsReadable === false) return "Couldn't check agents";
  if (pool.control?.policyNotice)
    return pool.control.policyNotice.issues.includes("missing-scaling-policy")
      ? "Scaling settings missing"
      : "Check scaling settings";
  if (pool.capped) return "Runner limit reached";
  if (poolLimitEnforcement(pool)?.status === "not-enforced")
    return "Limits not enforced";
  if (queue?.intakePaused) return "Intake paused";
  if (queue?.waitThresholdExceeded) return "Long queue wait";
  return null;
}

interface PoolDirectoryProps {
  pools: readonly Pool[];
  settings?: ((pool: Pool) => void) | undefined;
  canViewSettings?: ((pool: Pool) => boolean) | undefined;
  power?: PowerControls | undefined;
  canCreate?: boolean;
  title?: string;
  queueSummaries?: ReadonlyMap<string, PoolQueueSummaryView> | undefined;
  queueReadable?: boolean | undefined;
  queueError?: string | undefined;
  period?: FleetPeriod;
}

function poolDirectoryRows(
  { pools, queueSummaries, queueReadable, queueError }: PoolDirectoryProps,
  search: string,
  statusFilter: keyof typeof poolFilters,
) {
  const query = search.trim().toLowerCase();
  return pools.flatMap((pool) => {
    if (statusFilter === "active" && pool.power?.off) return [];
    if (statusFilter === "off" && !pool.power?.off) return [];
    if (
      query &&
      ![pool.name, pool.id, pool.queue, pool.region].some((field) =>
        field.toLowerCase().includes(query),
      )
    )
      return [];
    const summary = queueError ? undefined : queueSummaries?.get(pool.id);
    const incomplete =
      summary?.sharedQueueIncomplete ||
      (queueReadable === false && pool.routingBackend !== "github");
    const queue =
      incomplete && pool.routingBackend !== "shared" ? undefined : summary;
    const { busy, connected } = poolDetailCounts(pool);
    const warning =
      poolWarning(pool, queue) ??
      (busy === null && !pool.power?.off && !queue?.runningCount
        ? "Runner activity unknown"
        : null);
    if (statusFilter === "attention" && !warning) return [];
    const online =
      connected ??
      (pool.agentsReadable === false
        ? null
        : (pool.runners
            ?.flatMap((runner) => runner.pods)
            .filter(
              ({ agent }) =>
                agent &&
                agent !== "unknown" &&
                agent.connection === "connected",
            ).length ?? null));
    return [
      {
        pool,
        queue,
        incomplete,
        warning,
        busy,
        online,
        overview: poolOverview(pool),
      },
    ];
  });
}

function poolDirectoryColumns(
  { period = "24h", settings, power, canViewSettings }: PoolDirectoryProps,
  versions: ReadonlyMap<string, string> | undefined,
) {
  const fields: DataTableColumn<
    ReturnType<typeof poolDirectoryRows>[number]
  >[] = [
    {
      id: "pool",
      header: "Pool",
      cell: ({ pool }) => (
        <div className="flex flex-wrap items-center gap-2">
          <a
            href={dashboardHref({
              section: "pools",
              poolId: pool.id,
              period,
            })}
          >
            {pool.name}
          </a>
          {(pool.routingBackend === "shared" ||
            pool.routingBackend === "github") && (
            <StatusBadge size="compact" dot={false}>
              {pool.routingBackend === "shared" ? "Shared" : "GitHub"}
            </StatusBadge>
          )}
        </div>
      ),
    },
    {
      id: "status",
      header: "Status",
      cell: ({ pool, warning, busy, queue }) => {
        if (warning)
          return <StatusBadge tone="attention">{warning}</StatusBadge>;
        if (pool.power?.off)
          return pool.power.remaining > 0 ? (
            <StatusBadge tone="attention">Shutting down</StatusBadge>
          ) : (
            <StatusBadge>Off</StatusBadge>
          );
        if (busy || queue?.runningCount)
          return <StatusBadge tone="active">Busy</StatusBadge>;
        return <StatusBadge tone="good">Idle</StatusBadge>;
      },
    },
    {
      id: "runners",
      header: "Runners",
      align: "right",
      cell: ({ busy, online }) =>
        busy === null || online === null
          ? "—"
          : `${count(busy)} busy of ${count(online)} connected`,
    },
  ];
  if (settings) {
    fields.push(
      {
        id: "power",
        header: "Power",
        cell: ({ pool }) => (
          <>
            <PoolPowerSwitch pool={pool} controls={power} />
            <PoolPowerFeedback pool={pool} controls={power} />
          </>
        ),
      },
      {
        id: "settings",
        header: "Settings",
        cell: ({ pool }) =>
          !canViewSettings || canViewSettings(pool) ? (
            <ActionButton
              variant="outline"
              icon="settings"
              onClick={() => settings(pool)}
              aria-label={`Settings for ${pool.name}`}
            >
              Settings
            </ActionButton>
          ) : null,
      },
    );
  } else {
    fields.push(
      {
        id: "waiting",
        header: "Waiting",
        align: "right",
        cell: ({ queue, incomplete }) => {
          if (!queue || (incomplete && !queue.queueDepth)) return "—";
          return (
            <>
              {incomplete
                ? `≥${count(queue.queueDepth)}`
                : count(queue.queueDepth)}
              {!incomplete &&
                queue.queueDepth > 0 &&
                queue.oldestWaitSeconds !== null && (
                  <span className="ml-2 whitespace-nowrap text-[var(--muted)]">{`oldest ${formatWaitSeconds(queue.oldestWaitSeconds)}`}</span>
                )}
            </>
          );
        },
      },
      {
        id: "cpu",
        header: "CPU",
        align: "right",
        cell: ({ overview }) =>
          overview.cpuLimitCores
            ? formatPercent(overview.cpuCores, overview.cpuLimitCores)
            : cores(overview.cpuCores),
      },
      {
        id: "memory",
        header: "Memory",
        align: "right",
        cell: ({ overview }) =>
          overview.ramLimitBytes
            ? formatPercent(overview.ramBytes, overview.ramLimitBytes)
            : bytes(overview.ramBytes),
      },
      {
        id: "version",
        header: "Version",
        // Releases can refresh under a new session before the displayed grants change.
        cell: ({ pool }) =>
          canViewSettings?.(pool) ? (versions?.get(pool.id) ?? "—") : "—",
      },
    );
  }
  return fields;
}

export function PoolDirectory(props: PoolDirectoryProps) {
  const { pools, settings, canCreate, title, queueError } = props;
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] =
    useState<keyof typeof poolFilters>("all");
  // Releases includes the configured version even when no runners are online.
  const releases = useQuery(
    {
      queryKey: ["manager-releases", "pools"],
      queryFn: ({ signal }) => fetchJson<ReleasesView>("/v1/releases", signal),
      enabled: !settings && pools.length > 0,
      refetchInterval: 30_000,
      select: (data) =>
        new Map(data.pools.map(({ poolId, version }) => [poolId, version])),
    },
    queries,
  );
  const rows = poolDirectoryRows(props, search, statusFilter);
  const notice =
    queueError ??
    (rows.some(({ incomplete }) => incomplete)
      ? "Buildkite disconnected. Check access. Counts include only known jobs."
      : !settings && releases.isError
        ? "Couldn’t load pool versions. Retrying."
        : undefined);
  const columns = poolDirectoryColumns(
    props,
    releases.isError ? undefined : releases.data,
  );
  const pageTitle = title ?? (settings ? "Pool settings" : "Pools");
  return (
    <PageShell
      header={
        <PageHeader
          as="h2"
          title={pageTitle}
          actions={
            <>
              {pools.length > 0 && (
                <>
                  <fieldset
                    aria-label="Filter pools by status"
                    className="m-0 flex min-w-0 flex-wrap gap-1 border-0 p-0"
                  >
                    {(
                      Object.keys(poolFilters) as (keyof typeof poolFilters)[]
                    ).map((id) => (
                      <Button
                        key={id}
                        variant="filter"
                        aria-label={
                          id === "off"
                            ? fleetLabels.offOrShuttingDown
                            : undefined
                        }
                        aria-pressed={statusFilter === id}
                        onClick={() => setStatusFilter(id)}
                      >
                        {poolFilters[id]}
                      </Button>
                    ))}
                  </fieldset>
                  <div className="min-w-0">
                    <Input
                      id="pool-search"
                      type="search"
                      aria-label="Search pools"
                      value={search}
                      placeholder="Search pools"
                      autoComplete="off"
                      onChange={(event) => setSearch(event.target.value)}
                    />
                  </div>
                </>
              )}
              {canCreate && (
                <ActionButton
                  icon="plus"
                  variant="default"
                  href={dashboardHref({ section: "setup" })}
                >
                  New pool
                </ActionButton>
              )}
            </>
          }
        />
      }
    >
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={({ pool }) => pool.id}
        caption={pageTitle}
        empty={{
          message: pools.length
            ? "No matching pools. Change your filters."
            : canCreate
              ? "No pools yet."
              : "No visible pools. Ask an admin for access.",
        }}
        unavailableNote={
          notice ? { message: notice, tone: "unavailable" } : undefined
        }
      />
    </PageShell>
  );
}

export function PoolUnavailable({ status }: { status: string }) {
  return (
    <UnavailableState
      message={status || "This account can’t access this pool."}
      actionLabel="Back to pools"
      actionHref={dashboardHref({ section: "pools" })}
    />
  );
}

export function SetupPage({ create }: { create?: (() => void) | undefined }) {
  return (
    <Card className="setup-page" aria-labelledby="setup-action-heading">
      <CardTitle id="setup-action-heading">Create a pool</CardTitle>
      {create ? (
        <>
          <p className="muted">
            Connect a Buildkite queue to a Linux AMD64 image in your Bunny
            registry. Runners start only after you save a scaling policy.
          </p>
          <div className="dashboard-page-actions">
            <ActionButton icon="plus" variant="default" onClick={create}>
              Create pool
            </ActionButton>
            <a href={dashboardHref({ section: "pools" })}>View pools</a>
          </div>
        </>
      ) : (
        <p>Only an installation admin can create pools.</p>
      )}
    </Card>
  );
}

/** Stable hosts keep the existing panel and editor lifetimes independent of section navigation. */
export function DashboardPageSlots() {
  return (
    <>
      <div className="dashboard-overview">
        <div data-dashboard-section="fleet" hidden>
          <section
            id="totals"
            aria-label="Fleet totals"
            className="grid min-w-0 gap-4"
          ></section>
        </div>
        <div id="dashboard-page-intro" hidden />
      </div>
      <div data-dashboard-section="pools" hidden>
        <div id="pools-panel"></div>
      </div>
      <div data-dashboard-section="jobs" hidden>
        <section
          id="jobs"
          className="panel"
          aria-label="Jobs and queue"
          hidden
        ></section>
      </div>
      <div id="fleet" hidden>
        <div id="runner-table"></div>
      </div>
      <div data-dashboard-section="history" hidden>
        <section
          id="history"
          className="panel"
          aria-label="Analytics"
          hidden
        ></section>
      </div>
      <div data-dashboard-section="usage" hidden>
        <section
          id="usage"
          className="panel"
          aria-label="Costs"
          hidden
        ></section>
      </div>
      <div data-dashboard-section="activity" hidden>
        <section
          id="alerts"
          className="panel"
          aria-label="Alerts"
          hidden
        ></section>
        <section
          id="activity"
          className="panel"
          aria-label="Activity"
          hidden
        ></section>
      </div>
      <div data-dashboard-section="releases" hidden>
        <section
          id="releases"
          className="panel"
          aria-label="Releases"
          hidden
        ></section>
      </div>
      <div data-dashboard-section="settings" hidden>
        <section
          id="fleet-capacity"
          className="panel"
          aria-label="Fleet capacity"
          hidden
        ></section>
        <section
          id="fleet-maintenance"
          className="panel"
          aria-label="Fleet maintenance"
          hidden
        ></section>
      </div>
    </>
  );
}

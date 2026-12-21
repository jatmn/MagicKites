import { poolRegions } from "./bunny-regions.ts";
import { detailNoteClasses } from "./ui/form-section.tsx";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState, useSyncExternalStore } from "react";
import type { AnalyticsSummary } from "../../packages/metrics/analytics.ts";
import {
  alertCondition,
  countOpenAlerts,
  openActionableAlerts,
  policyIssuesHref,
  poolFixHref,
  safeAlertLink,
  settingsPageHref,
  type AlertsPayload,
  type AlertSession,
  type AlertView,
} from "./activity-model.ts";
import {
  fleetLabels,
  poolTagHelp,
  shellLabels,
  streamLabels,
} from "./dashboard-labels.ts";
import {
  dashboardHref,
  dashboardNavGroups,
  dashboardSections,
  poolPageLinks,
  type DashboardRoute,
  type FleetPeriod,
  type PoolPageAccess,
} from "./dashboard-navigation.ts";
import {
  describeProviderAuthIssue,
  poolDetailCounts,
  poolLimitEnforcement,
  poolOverview,
  type FleetResponse,
  type Pool,
} from "./fleet-model.ts";
import {
  PoolPowerSwitch,
  useSecondClock,
  type PowerControls,
} from "./fleet-view.tsx";
import { type PoolQueueSummaryView } from "./jobs-model.ts";
import type { ReleasesView } from "./releases-model.ts";
import { Button } from "./ui/button.tsx";
import { UnavailableState } from "./ui/empty-state.tsx";
import { Input } from "./ui/input.tsx";
import { PageHeader, PageShell } from "./ui/page-header.tsx";
import { DataTable, type DataTableColumn } from "./ui/table.tsx";
import { fetchJson, queries } from "./queries.ts";
import { AlertAttentionList } from "./alert-actions.tsx";
import {
  EmptyState,
  StatusMessage,
  TooltipHint,
  UsageReadout,
} from "./ui/index.ts";
import { StatusBadge, type StatusBadgeProps } from "./ui/badge.tsx";
import { ActionButton } from "./ui/icon-button.tsx";
import {
  SidebarNav,
  type SidebarNavGroup,
  type SidebarNavItem,
} from "./ui/sidebar-nav.tsx";
import {
  sixDecimals,
  formatDurationSeconds,
  bytes,
  cores,
  count,
  formatWaitSeconds,
  timeWithSeconds,
} from "./format.ts";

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
    >
      <span aria-hidden="true">{open}</span>
      <span className="sr-only">{`${open} open ${open === 1 ? "alert" : "alerts"}`}</span>
    </StatusBadge>
  );
}

const sectionLabels = new Map<string, string>(
  dashboardSections.map(({ id, label }) => [id, label]),
);

/** A pool in the sidebar tree, with the optional pages the user may open. */
export interface NavPool extends PoolPageAccess {
  readonly id: string;
  readonly name: string;
}

function poolTree(
  pools: readonly NavPool[],
  route: DashboardRoute,
): SidebarNavItem[] {
  return pools.map((pool) => {
    const here = route.section === "pools" && route.poolId === pool.id;
    const page = here ? (route.subpage ?? "overview") : undefined;
    return {
      id: `pool:${pool.id}`,
      label: pool.name,
      current: here ? ("location" as const) : undefined,
      children: poolPageLinks(
        pool.id,
        pool,
        here ? route.period : undefined,
      ).map((link) => ({
        id: `pool:${pool.id}:${link.id}`,
        label: link.label,
        href: link.href,
        current: link.id === page ? ("page" as const) : undefined,
      })),
    };
  });
}

const noPools: readonly NavPool[] = [];

export function DashboardNav({
  route,
  canSeeUsage,
  manageUsers,
  pools = noPools,
}: {
  route: DashboardRoute;
  canSeeUsage: boolean;
  manageUsers?: boolean;
  /** Pools the signed-in user can see, listed under Pools. */
  pools?: readonly NavPool[] | undefined;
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
            route.section === "setup" ||
            (route.section === "activity" && route.view === "log") ||
            (route.section === "usage" && route.tab === "budgets") ||
            (route.section === "savings" && route.view === "sizing")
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
          children: id === "pools" ? poolTree(pools, route) : undefined,
        };
      }),
  }));
  return (
    <SidebarNav
      groups={groups}
      route={dashboardHref(route)}
      ariaLabel="Dashboard sections"
    />
  );
}

export type StreamMode = "sse" | "polling" | "reconnecting";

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
        className="inline-flex no-underline"
        href={href}
        aria-label={`Fleet health ${label}. ${stream}. View alerts`}
        title={`${stream} · Last updated ${timeWithSeconds.format(updatedAt)}`}
      >
        <StatusBadge tone={tone} size="compact" stale={stale}>
          {label}
        </StatusBadge>
      </a>
      <a
        className="inline-flex no-underline"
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
  /** Why this status matters to jobs and runners. */
  impact: string;
  /** Alerts while alerts are open, otherwise Fleet's Needs attention list. */
  href: string;
  attentionPools: number;
  unavailablePools: number;
}

export interface AttentionItem {
  id: string;
  group?: "Alerts" | "Pool status" | "Fleet status";
  severity: "critical" | "attention";
  label: string;
  detail?: string;
  href: string;
  /** The open alert behind this item, which adds Acknowledge and Dismiss. */
  alert?: AlertView;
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
  const href = dashboardHref({ section: open > 0 ? "activity" : "fleet" });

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
      impact: "New runners or jobs can be blocked until this is fixed.",
      href,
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
      impact: "Jobs can wait longer or scale less until this is reviewed.",
      href,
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
    impact:
      pools.length === 0
        ? "Create a pool to run jobs."
        : "Runners start and scale normally.",
    href,
    attentionPools,
    unavailablePools,
  };
}

export function collectFleetAttentionItems(
  data: FleetResponse | null | undefined,
  alertData: AlertsPayload | undefined,
  summary?: AnalyticsSummary | null,
  session?: AlertSession | null,
): AttentionItem[] {
  const items: AttentionItem[] = [];
  const poolItems: AttentionItem[] = [];
  // A pool's own item and the open alert for the same condition show once.
  const conditions = new Map<string, AttentionItem>();
  const addPoolItem = (item: AttentionItem, kind?: string, poolId?: string) => {
    item.group = "Pool status";
    poolItems.push(item);
    if (kind && poolId) conditions.set(alertCondition({ kind, poolId }), item);
  };
  if (data) {
    for (const pool of data.pools) {
      const href = dashboardHref({ section: "pools", poolId: pool.id });
      const regions = poolRegions(pool).join(", ");
      if (pool.podLimitsExceeded?.length) {
        addPoolItem(
          {
            id: `pool-limits:${pool.id}`,
            severity: "critical",
            label: `${pool.name}: saved limits exceed active maximum — new runners blocked`,
            detail: regions,
            href: poolFixHref(pool.id, "runner-setup", session),
          },
          "pod-limits-exceeded",
          pool.id,
        );
      }
      if (pool.control?.inventoryFailure) {
        addPoolItem(
          {
            id: `pool-inv:${pool.id}`,
            severity: "critical",
            label: `${pool.name}: Bunny refresh failed`,
            detail: regions,
            href,
          },
          "inventory-unavailable",
          pool.id,
        );
      } else if (pool.status !== "observed") {
        addPoolItem(
          {
            id: `pool-status:${pool.id}`,
            severity: "attention",
            label: `${pool.name}: couldn't check runners`,
            detail: regions,
            href,
          },
          "provider-stale",
          pool.id,
        );
      }
      for (const provider of ["bunny", "buildkite"] as const) {
        const issue = pool.providerAuthErrors?.find(
          (entry) => entry.provider === provider,
        );
        if (
          !issue &&
          (provider !== "buildkite" || pool.agentsReadable !== false)
        )
          continue;
        const reason = issue
          ? describeProviderAuthIssue(issue)
          : "couldn’t read agent status";
        addPoolItem(
          {
            id: `pool-${provider}:${pool.id}`,
            severity: "attention",
            label: `${pool.name}: ${reason}`,
            detail: regions,
            href: settingsPageHref(provider, session) ?? href,
          },
          provider === "buildkite" ? "agents-unknown" : undefined,
          pool.id,
        );
      }
      if (pool.control?.policyNotice) {
        addPoolItem(
          {
            id: `pool-policy:${pool.id}`,
            severity: "attention",
            label: `${pool.name}: scaling settings need review`,
            detail: regions,
            href: policyIssuesHref(
              pool.id,
              pool.control.policyNotice.issues,
              session,
            ),
          },
          "scaling-paused",
          pool.id,
        );
      }
      if (pool.capped) {
        addPoolItem({
          id: `pool-capped:${pool.id}`,
          severity: "attention",
          label: `${pool.name}: limited to ${pool.capped.maximum} of ${pool.capped.requested} runners`,
          detail: regions,
          href: poolFixHref(pool.id, "capacity", session),
        });
      }
    }
  }
  if (alertData) {
    const openAlerts = openActionableAlerts(alertData).sort(
      (a, b) =>
        (a.severity === "critical" ? 0 : 1) -
          (b.severity === "critical" ? 0 : 1) ||
        (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0),
    );
    for (const alert of openAlerts) {
      const same = alert.poolId && conditions.get(alertCondition(alert));
      if (same) {
        same.group = "Alerts";
        same.alert ??= alert;
        if (alert.severity === "critical") same.severity = "critical";
        continue;
      }
      items.push({
        id: `alert:${alert.key ?? alert.message}`,
        group: "Alerts",
        severity: alert.severity === "critical" ? "critical" : "attention",
        label: alert.message,
        detail: alert.poolName ?? "Alert",
        href:
          safeAlertLink(alert, session)?.href ??
          dashboardHref({ section: "activity" }),
        alert,
      });
    }
  }
  items.push(...poolItems);
  if (data) {
    if (data.runnerActions?.writesEnabled === false) {
      items.push({
        id: "writes-disabled",
        group: "Fleet status",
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
        group: "Fleet status",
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
          ? `${sixDecimals.format(failedJobs)} failed ${failedJobs === 1 ? "job" : "jobs"} in range${timedOutJobs > 0 ? ` (${sixDecimals.format(timedOutJobs)} timed out)` : ""}`
          : `${sixDecimals.format(timedOutJobs)} timed-out ${timedOutJobs === 1 ? "job" : "jobs"} in range`;
      items.push({
        id: "analytics:failed-jobs",
        group: "Fleet status",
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
        group: "Fleet status",
        severity: "critical",
        label: `${sixDecimals.format(oomStops)} ${oomStops === 1 ? "job" : "jobs"} stopped for running out of memory`,
        detail: "Job health",
        href: dashboardHref({ section: "history", tab: "resources" }),
      });
    }
    const cpuSlowed = summary.throttledSeconds ?? 0;
    if (cpuSlowed > 0) {
      items.push({
        id: "analytics:cpu-limit-hits",
        group: "Fleet status",
        severity: "attention",
        label: `${formatDurationSeconds(cpuSlowed)} slowed by the CPU limit`,
        detail: "Job health",
        href: dashboardHref({ section: "history", tab: "resources" }),
      });
    }
  }
  return items;
}

/** Fleet's Needs attention items, led by a note when alerts couldn't refresh. */
export function useFleetAttentionItems(
  data: FleetResponse | null | undefined,
  summary?: AnalyticsSummary | null,
  session?: AlertSession | null,
): AttentionItem[] {
  const state = useAlertsSnapshot();
  const items = collectFleetAttentionItems(data, state?.data, summary, session);
  if (state?.status === "error" || state?.isInvalidated)
    items.unshift({
      id: "alerts-error",
      severity: "attention",
      label: "Couldn’t refresh alerts. Check Alerts.",
      href: "#/activity",
    });
  return items;
}

export function formatDashCount(value: number | null | undefined): string {
  return value == null ? "—" : count(value);
}

export function FleetAttention({
  data,
  canCreate,
  session,
}: {
  session?: AlertSession | null;
  data: FleetResponse;
  canCreate: boolean;
}) {
  const items = useFleetAttentionItems(data, undefined, session);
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
      <AlertAttentionList items={items} session={session} />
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
  canViewSettings?: ((pool: Pool) => boolean) | undefined;
  canCreate?: boolean;
  queueSummaries?: ReadonlyMap<string, PoolQueueSummaryView> | undefined;
  queueReadable?: boolean | undefined;
  queueError?: string | undefined;
  period?: FleetPeriod;
  /** Turns pools on or off from their row through the shared power flow. */
  power?: PowerControls | undefined;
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
      ![pool.name, pool.id, pool.queue, ...poolRegions(pool)].some((field) =>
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

function providerTag(pool: Pool) {
  return pool.routingBackend === "shared"
    ? "Shared"
    : pool.routingBackend === "github"
      ? "GitHub"
      : "Buildkite";
}

function PoolTag({
  label,
  help,
  ...props
}: Omit<StatusBadgeProps, "children"> & {
  label: string;
  help?: string | undefined;
}) {
  return (
    <TooltipHint text={help ?? poolTagHelp[label]}>
      <StatusBadge {...props}>{label}</StatusBadge>
    </TooltipHint>
  );
}

function PowerChangeStatus({
  pool,
  power,
}: {
  pool: Pool;
  power?: PowerControls | undefined;
}) {
  return (
    <StatusMessage>{power?.changes.get(pool.id)?.message ?? ""}</StatusMessage>
  );
}

function poolDirectoryColumns(
  { period = "24h", canViewSettings, power }: PoolDirectoryProps,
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
          <PoolTag size="compact" dot={false} label={providerTag(pool)} />
          <span className={detailNoteClasses}>
            {poolRegions(pool).join(", ")}
          </span>
        </div>
      ),
    },
    {
      id: "status",
      header: "Status",
      cell: ({ pool, warning, busy, queue }) => {
        if (pool.deleting) return <PoolTag tone="attention" label="Deleting" />;
        if (warning)
          return (
            <PoolTag
              tone="attention"
              label={warning}
              help={
                poolTagHelp[warning] ??
                (pool.providerAuthErrors?.length
                  ? "Check the API token MagicKites uses for this provider."
                  : undefined)
              }
            />
          );
        if (pool.power?.off)
          return pool.power.remaining > 0 ? (
            <PoolTag tone="attention" label="Shutting down" />
          ) : (
            <PoolTag label="Off" />
          );
        if (busy || queue?.runningCount)
          return <PoolTag tone="active" label="Busy" />;
        return <PoolTag tone="good" label="Idle" />;
      },
    },
    {
      id: "power",
      header: "Power",
      cell: ({ pool }) =>
        pool.power ? (
          <div className="grid justify-items-start gap-1">
            <PoolPowerSwitch pool={pool} controls={power} />
            <PowerChangeStatus pool={pool} power={power} />
          </div>
        ) : (
          "—"
        ),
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
      cell: ({ pool, overview }) =>
        overview.cpuLimitCores ? (
          <UsageReadout
            variant="bar"
            label={`${pool.name} CPU use`}
            used={overview.cpuCores}
            limit={overview.cpuLimitCores}
            format={cores}
          />
        ) : (
          cores(overview.cpuCores)
        ),
    },
    {
      id: "memory",
      header: "Memory",
      align: "right",
      cell: ({ pool, overview }) =>
        overview.ramLimitBytes ? (
          <UsageReadout
            variant="bar"
            label={`${pool.name} memory use`}
            used={overview.ramBytes}
            limit={overview.ramLimitBytes}
            format={bytes}
          />
        ) : (
          bytes(overview.ramBytes)
        ),
    },
    {
      id: "version",
      header: "Version",
      // Releases can refresh under a new session before the displayed grants change.
      cell: ({ pool }) =>
        canViewSettings?.(pool) ? (versions?.get(pool.id) ?? "—") : "—",
    },
  );
  return fields;
}

export function PoolDirectory(props: PoolDirectoryProps) {
  const { pools, canCreate, queueError } = props;
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] =
    useState<keyof typeof poolFilters>("all");
  // Releases includes the configured version even when no runners are online.
  const releases = useQuery(
    {
      queryKey: ["manager-releases", "pools"],
      queryFn: ({ signal }) => fetchJson<ReleasesView>("/v1/releases", signal),
      enabled: pools.length > 0,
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
      : releases.isError
        ? "Couldn’t load pool versions. Retrying."
        : undefined);
  const columns = poolDirectoryColumns(
    props,
    releases.isError ? undefined : releases.data,
  );
  return (
    <PageShell
      header={
        <PageHeader
          as="h2"
          title="Pools"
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
        caption="Pools"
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

/** Stable hosts keep the existing panel and editor lifetimes independent of section navigation. */
export function DashboardPageSlots() {
  const section = "grid min-w-0 gap-[var(--gap)]";
  const panel =
    "min-w-0 rounded-[var(--radius)] bg-[var(--paper)] p-[var(--panel-space)]";
  return (
    <>
      <div className="grid min-w-0 gap-[var(--gap)] has-[>:not([hidden])]:mb-[var(--gap)]">
        <div data-dashboard-section="fleet" className={section} hidden>
          <section
            id="totals"
            aria-label="Fleet totals"
            className="grid min-w-0 gap-4"
          ></section>
        </div>
        <div id="dashboard-page-intro" hidden />
      </div>
      <div
        data-dashboard-section="pools"
        className="peer grid min-w-0 gap-[var(--gap)]"
        hidden
      >
        <div id="pools-panel"></div>
      </div>
      <div data-dashboard-section="jobs" className={section} hidden>
        <section
          id="jobs"
          className={panel}
          aria-label="Jobs and queue"
          hidden
        ></section>
      </div>
      <div
        id="fleet"
        className="min-w-0 peer-[:not([hidden])]:mt-[var(--gap)]"
        hidden
      >
        <div id="runner-table"></div>
      </div>
      <div data-dashboard-section="history" className={section} hidden>
        <section
          id="history"
          className={panel}
          aria-label="Analytics"
          hidden
        ></section>
      </div>
      <div data-dashboard-section="usage" className={section} hidden>
        <section id="usage" aria-labelledby="dashboard-page-heading" hidden />
      </div>
      <div data-dashboard-section="activity" className={section} hidden>
        <section
          id="alerts"
          role="tabpanel"
          aria-labelledby="activity-tab-alerts"
          hidden
        />
        <section
          id="activity"
          role="tabpanel"
          aria-labelledby="activity-tab-log"
          hidden
        />
      </div>
      <div data-dashboard-section="releases" className={section} hidden>
        <section id="releases" aria-label="Releases" hidden></section>
      </div>
      <div data-dashboard-section="settings" className={section} hidden>
        <PageShell
          header={<div id="settings-heading" />}
          sideMenu={<div id="settings-menu" />}
        >
          <div id="settings-content" hidden />
          <div id="fleet-capacity" hidden />
          <div id="settings-trailing" hidden />
          <div id="fleet-maintenance" hidden />
        </PageShell>
      </div>
    </>
  );
}

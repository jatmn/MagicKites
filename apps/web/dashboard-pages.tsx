import { useMemo, useState, useSyncExternalStore } from "react";
import type { AnalyticsSummary } from "../../packages/metrics/analytics.ts";
import { countOpenAlerts, type AlertsPayload } from "./activity-model.ts";
import { commandStripLabels } from "./analytics-labels.ts";
import { fleetLabels, shellLabels, streamLabels } from "./dashboard-labels.ts";
import { analyticsNumber, formatDurationSeconds } from "./analytics-model.ts";
import { dashboardHref, dashboardSections, type DashboardRoute, type FleetPeriod } from "./dashboard-navigation.ts";
import {
  bytes, cores, count, formatDuration, poolLimitEnforcement, poolOverview, type FleetResponse, type Pool,
} from "./fleet-model.ts";
import {
  Badge, FleetPeriodPicker, LimitAttentionBadge, MetricTrack, PoolObservation, PoolPowerFeedback,
  PoolPowerSwitch, useSecondClock, type PowerControls,
} from "./fleet-view.tsx";
import { formatWaitSeconds, type PoolQueueSummaryView } from "./jobs-model.ts";
import { queries } from "./queries.ts";
import { Button } from "./ui/button.tsx";
import { Card, CardTitle } from "./ui/card.tsx";
import { InfoTip } from "./ui/info-tip.tsx";

const navIcons = {
  fleet: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  jobs: "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01",
  pools: "m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
  setup: "M12 5v14M5 12h14M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0",
  activity: "M2 12h5l3-9 4 18 3-9h5",
  history: "M3 3v18h18M8 16v-5m5 5V5m5 11V8",
  usage: "M3 6h17v14H3zM3 6l13-4v4m5 5h-6v4h6z",
  savings: "M3 5l7 7 4-4 7 9m-6 0h6v-6M3 21h18",
  releases: "M3 3h10l9 9-10 10-9-9zM8 8h.1",
  settings: "M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zM13 15h4v4h-4z",
};

const alertsKey = ["manager-panel", "/v1/alerts"] as const;
const subscribeToAlerts = (changed: () => void) => queries.getQueryCache().subscribe((event) => {
  const key = event.query.queryKey;
  if (key[0] === alertsKey[0] && key[1] === alertsKey[1]) changed();
});
const getAlertState = () => queries.getQueryState<AlertsPayload>(alertsKey);

function NavAlertsBadge() {
  const state = useSyncExternalStore(subscribeToAlerts, getAlertState, getAlertState);
  const { open, critical } = countOpenAlerts(state?.data);
  if (open === 0) return null;
  return <span className={`nav-badge${critical > 0 ? " critical" : " attention"}`}
    aria-label={`${open} open ${open === 1 ? "alert" : "alerts"}`}>
    {open}
  </span>;
}

export function DashboardNav({ route, canCreate, canSeeUsage }: {
  route: DashboardRoute; canCreate: boolean; canSeeUsage: boolean;
}) {
  return <nav className="dashboard-navigation" aria-label="Dashboard sections">
    {dashboardSections.filter(({ id }) => (id !== "setup" || canCreate) && ((id !== "usage" && id !== "savings") || canSeeUsage)).map(({ id, label }) =>
      <a key={id} href={dashboardHref({ section: id })} data-section={id}
        aria-current={route.section === id ? (route.section === "pools" && route.poolId ? "location" : "page") : undefined}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={navIcons[id]} /></svg>
        <span className="nav-label">{label}</span>
        {id === "activity" && <NavAlertsBadge />}
      </a>)}
  </nav>;
}

export type StreamMode = "sse" | "polling" | "reconnecting";

const timeShort = new Intl.DateTimeFormat(undefined, { timeStyle: "medium" });
const staleThresholdMs = 30_000;

export function StreamStatusPill({ mode, updatedAt }: { mode: StreamMode; updatedAt: number | null }) {
  const now = useSecondClock();
  const elapsed = updatedAt !== null ? Math.max(0, now - updatedAt) : null;
  const stale = elapsed !== null && elapsed > staleThresholdMs;
  const tone = stale ? "stale" : mode;
  const label = stale ? streamLabels.outOfDate
    : mode === "sse" ? streamLabels.live
    : mode === "reconnecting" ? streamLabels.reconnecting
    : streamLabels.polling;
  const modeTooltip = stale ? streamLabels.outOfDateTooltip
    : mode === "sse" ? streamLabels.liveTooltip
    : mode === "polling" ? streamLabels.pollingTooltip
    : undefined;
  const ageText = elapsed === null ? ""
    : elapsed < 2_000 ? "Updated just now"
    : `Updated ${formatDuration(elapsed)} ago`;
  const titleParts = [modeTooltip, updatedAt ? `Last updated at ${timeShort.format(updatedAt)}` : undefined].filter(Boolean);
  return <div className="stream-status-wrap" title={titleParts.length ? titleParts.join(" ") : undefined}>
    <span className={`stream-pill stream-pill-${tone}`} role="status">
      <span className="stream-dot" aria-hidden="true" />
      {label}
    </span>
    {ageText && <span className="stream-age">{ageText}</span>}
  </div>;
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

export function summarizeFleetHealth(data: FleetResponse, alertData: AlertsPayload | undefined): FleetHealthSummary {
  const { totals, pools } = data;
  const unavailablePools = Math.max(0, totals.totalPools - totals.observedPools);
  const overLimitPools = pools.filter((pool) => Boolean(pool.podLimitsExceeded?.length)).length;
  const warningPools = pools.filter((pool) =>
    pool.status !== "observed" || Boolean(pool.control?.policyNotice || pool.control?.inventoryFailure || pool.capped || pool.providerAuthErrors?.length || pool.podLimitsExceeded?.length)).length;
  const inventoryFailures = pools.filter((pool) => Boolean(pool.control?.inventoryFailure)).length;
  const attentionPools = Math.max(unavailablePools, warningPools);
  const { open, critical } = countOpenAlerts(alertData);

  if (critical > 0 || inventoryFailures > 0 || overLimitPools > 0) {
    const reasons: string[] = [];
    if (critical > 0) reasons.push(`${critical} critical ${critical === 1 ? "alert" : "alerts"}`);
    if (overLimitPools > 0) reasons.push(`${overLimitPools} ${overLimitPools === 1 ? "pool exceeds" : "pools exceed"} active maximum`);
    if (inventoryFailures > 0) reasons.push(`${inventoryFailures} ${inventoryFailures === 1 ? "pool" : "pools"} failed refresh`);
    return { label: "Critical", tone: "critical", detail: reasons.join(" · "), attentionPools, unavailablePools };
  }
  if (open > 0 || attentionPools > 0 || data.runnerActions?.writesEnabled === false) {
    const reasons: string[] = [];
    if (open > 0) reasons.push(`${open} open ${open === 1 ? "alert" : "alerts"}`);
    if (attentionPools > 0) reasons.push(`${attentionPools} ${attentionPools === 1 ? "pool needs" : "pools need"} attention`);
    if (data.runnerActions?.writesEnabled === false) reasons.push("changes to Bunny turned off");
    return { label: "Attention", tone: "attention", detail: reasons.join(" · "), attentionPools, unavailablePools };
  }
  return {
    label: "Healthy",
    tone: "good",
    detail: pools.length === 0 ? "No pools configured" : `All ${pools.length} ${pools.length === 1 ? "pool" : "pools"} healthy`,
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
    const openAlerts = alertData.alerts
      .filter((alert) => alert.status === "open" && alert.severity !== "info")
      .sort((a, b) => (a.severity === "critical" ? 0 : 1) - (b.severity === "critical" ? 0 : 1) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))
      .slice(0, 4);
    for (const alert of openAlerts) {
      items.push({
        id: `alert:${alert.key ?? alert.message}`,
        severity: alert.severity === "critical" ? "critical" : "attention",
        label: alert.message,
        detail: alert.poolName ?? alert.poolId ?? "Alert",
        href: alert.link ?? dashboardHref({ section: "activity" }),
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
      } else if (pool.control?.policyNotice) {
        items.push({
          id: `pool-policy:${pool.id}`,
          severity: "attention",
          label: `${pool.name}: scaling settings need review`,
          detail: pool.region,
          href,
        });
      } else if (pool.capped) {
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
        detail: "Fleet",
        href: dashboardHref({ section: "fleet" }),
      });
    }
  }
  if (summary) {
    const failedJobs = summary.failedJobs ?? 0;
    const timedOutJobs = summary.timedOutJobs ?? 0;
    if (failedJobs > 0 || timedOutJobs > 0) {
      const label = failedJobs > 0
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

function CommandStripAlerts() {
  const state = useAlertsSnapshot();
  const data = state?.data;
  const { open, critical } = countOpenAlerts(data);
  const label = data
    ? open === 0 ? "0 alerts"
      : `${open} ${open === 1 ? "alert" : "alerts"}${critical ? ` (${critical} critical)` : ""}`
    : state?.status === "error" ? "Alerts unavailable" : "Alerts…";
  const tone = critical ? "critical" : state?.status === "error" || open > 0 ? "attention" : data ? "good" : undefined;
  return <a href={dashboardHref({ section: "activity" })} className="command-strip-alerts" title="Jump to Activity & Alerts (g a)">
    <Badge tone={tone} label={label} />
  </a>;
}

function formatPercent(value: number | null, limit: number | null): string {
  if (value === null || limit === null || !Number.isFinite(value) || !Number.isFinite(limit) || value < 0 || limit <= 0) {
    return "—";
  }
  return `${Math.round((value / limit) * 100)}%`;
}

export function CommandStrip({ data }: { data: FleetResponse }) {
  const { totals } = data;
  const alertState = useAlertsSnapshot();
  const health = summarizeFleetHealth(data, alertState?.data);
  const runnersAllMissing = totals.busyAgents === null && totals.idleAgents === null && totals.connectedAgents === null;
  const runnersValue = runnersAllMissing
    ? "—"
    : `${formatDashCount(totals.busyAgents)} / ${formatDashCount(totals.idleAgents)} / ${formatDashCount(totals.connectedAgents)}`;
  const runnersTitle = runnersAllMissing
    ? commandStripLabels.unavailableRunnersTooltip
    : commandStripLabels.runnersTooltip;
  const configuredCpu = totals.configuredCpuCores ?? null;
  const configuredRam = totals.configuredRamBytes ?? null;
  const cpuUsed = configuredCpu !== null ? (totals.configuredUsedCpuCores ?? totals.cpuCores) : totals.cpuCores;
  const ramUsed = configuredRam !== null ? (totals.configuredUsedRamBytes ?? totals.ramBytes) : totals.ramBytes;
  const cpuText = formatPercent(cpuUsed, configuredCpu);
  const ramText = formatPercent(ramUsed, configuredRam);
  const formatLimitCoverage = (configuredCount?: number, unconfiguredCount?: number): string | null => {
    if (!configuredCount || !unconfiguredCount || unconfiguredCount <= 0) return null;
    const total = configuredCount + unconfiguredCount;
    return `over ${count(configuredCount)} of ${count(total)} runners (${count(unconfiguredCount)} without limit)`;
  };
  const cpuCoverage = formatLimitCoverage(totals.configuredCpuRunners, totals.unconfiguredCpuRunners);
  const ramCoverage = formatLimitCoverage(totals.configuredRamRunners, totals.unconfiguredRamRunners);
  const shuttingDownValue = formatDashCount(totals.drainingRunners);
  const unreporting = totals.unreportingPools ?? Math.max(0, totals.totalPools - totals.observedPools);

  return <div className="command-strip" role="region" aria-label="Fleet status summary">
    <div className="command-kpi">
      <span className="command-kpi-label">{commandStripLabels.health}</span>
      <Badge tone={health.tone} label={health.label} title={health.detail} />
    </div>
    <div className="command-kpi">
      <span className="command-kpi-label">{commandStripLabels.runners} <InfoTip text={commandStripLabels.runnersTooltip} /></span>
      <strong className={`command-kpi-value${runnersAllMissing ? " command-kpi-empty" : ""}`} title={runnersTitle}>
        {runnersValue}
      </strong>
    </div>
    <div className="command-kpi">
      <span className="command-kpi-label">{commandStripLabels.fleetCpu} <InfoTip text={commandStripLabels.fleetCpuTooltip} /></span>
      <strong className={`command-kpi-value${cpuText === "—" ? " command-kpi-empty" : ""}`}
        title={cpuText === "—" ? commandStripLabels.unavailableCpuTooltip : (cpuCoverage ?? undefined)}>
        {cpuText}
      </strong>
      {cpuCoverage && <small className="muted">{cpuCoverage}</small>}
      <MetricTrack metric="cpu" label="CPU in use against limit" value={cpuUsed} limit={configuredCpu} format={cores} />
    </div>
    <div className="command-kpi">
      <span className="command-kpi-label">{commandStripLabels.fleetRam} <InfoTip text={commandStripLabels.fleetRamTooltip} /></span>
      <strong className={`command-kpi-value${ramText === "—" ? " command-kpi-empty" : ""}`}
        title={ramText === "—" ? commandStripLabels.unavailableRamTooltip : (ramCoverage ?? undefined)}>
        {ramText}
      </strong>
      {ramCoverage && <small className="muted">{ramCoverage}</small>}
      <MetricTrack metric="ram" label="Memory in use against limit" value={ramUsed} limit={configuredRam} format={bytes} />
    </div>
    <div className="command-kpi">
      <span className="command-kpi-label">{commandStripLabels.shuttingDown} <InfoTip text={commandStripLabels.shuttingDownTooltip} /></span>
      <strong className={`command-kpi-value${(totals.drainingRunners ?? 0) > 0 ? " kpi-attention" : shuttingDownValue === "—" ? " command-kpi-empty" : ""}`}
        title={shuttingDownValue === "—" ? commandStripLabels.unavailableShuttingDownTooltip : commandStripLabels.shuttingDownTooltip}>
        {shuttingDownValue}
      </strong>
    </div>
    {unreporting > 0 && <div className="command-kpi">
      <Badge tone="attention" label={`${unreporting} ${unreporting === 1 ? "pool" : "pools"} couldn't be checked`} />
    </div>}
    {health.attentionPools > 0 && <div className="command-kpi">
      <span className="command-kpi-label">{commandStripLabels.poolsNeedingAttention}</span>
      <strong className="command-kpi-value kpi-attention">
        {formatDashCount(health.attentionPools)} {health.attentionPools === 1 ? "pool" : "pools"}
      </strong>
    </div>}
    <CommandStripAlerts />
  </div>;
}

export function FleetAttention({ data, canCreate, canSeeUsage = false }: { data: FleetResponse; canCreate: boolean; canSeeUsage?: boolean }) {
  const state = useSyncExternalStore(subscribeToAlerts, getAlertState, getAlertState);
  const alertData = state?.data;
  const { open, critical } = countOpenAlerts(alertData);
  const alertSummary = alertData
    ? `${open} open ${open === 1 ? "alert" : "alerts"}${critical ? ` · ${critical} critical` : ""}${state?.status === "error" ? " when last checked" : ""}`
    : state?.status === "error" ? "Open alerts are unavailable" : "Checking open alerts…";
  const unavailable = data.totals.totalPools - data.totals.observedPools;
  const overLimitPools = data.pools.filter((pool) => Boolean(pool.podLimitsExceeded?.length));

  const alertTone = critical || overLimitPools.length > 0 ? "critical" : state?.status === "error" || open > 0 ? "attention" : alertData ? "good" : undefined;
  return <Card className="fleet-attention" aria-label="Fleet health">
    <div className="attention-summary">
      <a href={dashboardHref({ section: "activity" })}><Badge tone={alertTone} label={alertSummary} /></a>
      <span className="activity-link">
        <a href="#/activity">View activity →</a>
        {canSeeUsage && <> · <a href="#/savings">Cost savings →</a></>}
      </span>
      {unavailable > 0 && <Badge tone="attention" label={`${unavailable} ${unavailable === 1 ? "pool" : "pools"} couldn't be checked`} />}
      {data.runnerActions?.writesEnabled === false && <Badge tone="attention" label={shellLabels.writesOff} title={shellLabels.writesOffTooltip} />}
      {overLimitPools.length > 0 && <div className="notice policy-notice" data-tone="error" role="alert">
        <p>
          <strong>
            {overLimitPools.length === 1
              ? `Pool ${overLimitPools[0]!.name} is above Bunny's maximum.`
              : `${overLimitPools.length} pools are above Bunny's maximum.`}
          </strong>{" "}
          New runners are blocked until {fleetLabels.runnerSetup} is updated.
        </p>
        <div className="flex flex-wrap gap-2">
          {overLimitPools.map((pool) => (
            <Button key={pool.id} variant="outline" asChild>
              <a href={dashboardHref({ section: "pools", poolId: pool.id })}>Open {pool.name} settings →</a>
            </Button>
          ))}
        </div>
      </div>}
      {!data.pools.length && <div className="first-pool">
        <CardTitle>{canCreate ? "Create your first pool" : "No pools available"}</CardTitle>
        {canCreate ? <><p>Connect a Buildkite queue to your Bunny runner image.</p>
          <Button variant="default" asChild><a href="#/setup">New pool</a></Button></>
          : <p>Ask an installation admin for pool access.</p>}
      </div>}
    </div>
  </Card>;
}

function poolAgentCounts(pool: Pool): { busy: number | null; idle: number | null; connected: number | null } {
  const agents = pool.queueAgents;
  if (agents) {
    const connectedAgents = agents.filter(({ connection }) => connection === "connected");
    const connected = connectedAgents.length;
    const known = connectedAgents.every(({ activity }) => activity !== "unknown");
    return {
      connected,
      busy: known ? connectedAgents.filter(({ activity, paused }) => !paused && activity === "busy").length : null,
      idle: known ? connectedAgents.filter(({ activity, paused }) => !paused && activity === "idle").length : null,
    };
  }
  let busy = 0;
  let idle = 0;
  let connected = 0;
  for (const runner of pool.runners ?? []) {
    for (const pod of runner.pods) {
      if (pod.agent && pod.agent !== "unknown" && pod.agent.connection === "connected") {
        connected++;
        if (!pod.agent.paused) {
          if (pod.agent.activity === "busy") busy++;
          else if (pod.agent.activity === "idle") idle++;
        }
      }
    }
  }
  return { busy, idle, connected };
}

function poolCountSummary(pool: Pool): string {
  const desired = pool.desired === null ? "—" : String(pool.desired);
  const parts = [`${pool.inFlight}/${desired} runners`];
  if (pool.counts) {
    const states: string[] = [];
    if (pool.counts.active > 0) states.push(`${pool.counts.active} active`);
    if (pool.counts.busy !== null && pool.counts.busy > 0) states.push(`${pool.counts.busy} busy`);
    if (pool.counts.idle !== null && pool.counts.idle > 0) states.push(`${pool.counts.idle} idle`);
    if (pool.counts.starting > 0) states.push(`${pool.counts.starting} starting`);
    if (pool.counts.draining > 0) states.push(`${pool.counts.draining} shutting down`);
    if (states.length > 0) parts.push(states.join(", "));
  } else {
    const { busy, idle } = poolAgentCounts(pool);
    if ((busy ?? 0) > 0 || (idle ?? 0) > 0) parts.push(`${busy ?? 0} busy, ${idle ?? 0} idle`);
  }
  return parts.join(" · ");
}

type PoolStatusFilter = "all" | "active" | "off" | "attention";

function poolNeedsAttention(pool: Pool): boolean {
  return pool.status !== "observed" || Boolean(pool.control?.policyNotice || pool.control?.inventoryFailure || pool.capped || pool.providerAuthErrors?.length || pool.podLimitsExceeded?.length);
}

export function PoolDirectory({ pools, settings, power, canCreate = false, title, queueSummaries, period = "24h", onPeriodChange }: {
  pools: readonly Pool[]; settings?: (pool: Pool) => void; power?: PowerControls; canCreate?: boolean; title?: string;
  queueSummaries?: ReadonlyMap<string, PoolQueueSummaryView>;
  period?: FleetPeriod; onPeriodChange?: (period: FleetPeriod) => void;
}) {
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<PoolStatusFilter>("all");
  const counts = useMemo(() => {
    let active = 0;
    let off = 0;
    let attention = 0;
    for (const pool of pools) {
      if (pool.power?.off) off++;
      else active++;
      if (poolNeedsAttention(pool)) attention++;
    }
    return { all: pools.length, active, off, attention };
  }, [pools]);
  const unreporting = useMemo(() => pools.filter((pool) => pool.status !== "observed").length, [pools]);
  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return pools.filter((pool) => {
      if (statusFilter === "active" && pool.power?.off) return false;
      if (statusFilter === "off" && !pool.power?.off) return false;
      if (statusFilter === "attention" && !poolNeedsAttention(pool)) return false;
      if (!query) return true;
      return pool.name.toLowerCase().includes(query) ||
        pool.id.toLowerCase().includes(query) ||
        pool.queue.toLowerCase().includes(query) ||
        pool.region.toLowerCase().includes(query);
    });
  }, [pools, search, statusFilter]);

  return <Card className="pool-directory" aria-labelledby="pool-directory-heading">
    <div className="panel-section-heading">
      <div className="pool-directory-title">
        <CardTitle id="pool-directory-heading">{title ?? (settings ? "Pool settings" : "Runner pools")}</CardTitle>
        {unreporting > 0 && <Badge tone="attention" label={`${unreporting} ${unreporting === 1 ? "pool" : "pools"} couldn't be checked`} />}
      </div>
      <div className="table-heading-actions">
        {onPeriodChange && <FleetPeriodPicker period={period} onChange={onPeriodChange} />}
        {canCreate && <Button variant="default" asChild><a href="#/setup">New pool</a></Button>}
      </div>
    </div>
    {pools.length > 0 && <div className="pool-directory-controls">
      <div className="quick-filters" role="group" aria-label="Filter pools by status">
        {([
          ["all", "All", counts.all],
          ["active", "Active", counts.active],
          ["off", fleetLabels.offOrShuttingDown, counts.off],
          ["attention", fleetLabels.needsAttention, counts.attention],
        ] as const).map(([id, label, total]) =>
          <button key={id} type="button" className={`filter-pill${id === "attention" && total > 0 ? " filter-pill-attention" : ""}`}
            aria-pressed={statusFilter === id} onClick={() => setStatusFilter(id)}>
            {label} <span className="pill-count">{count(total)}</span>
          </button>)}
      </div>
      <label className="pool-search-field">Search pools
        <input id="pool-search" type="search" value={search} placeholder="Filter by name, queue, region…" autoComplete="off"
          onChange={(event) => setSearch(event.target.value)} />
      </label>
    </div>}
    {pools.length > 0 ? (filtered.length > 0 ? <ul className="dashboard-pool-directory">
      {filtered.map((pool) => {
        const overview = poolOverview(pool);
        const agents = poolAgentCounts(pool);
        const enforcement = poolLimitEnforcement(pool);
        const queueSummary = queueSummaries?.get(pool.id);
        const firstRunningJob = queueSummary?.currentJobs[0] ??
          pool.runners?.flatMap((r) => r.pods)
            .map((p) => (p.agent && p.agent !== "unknown" ? p.agent.job : null))
            .find((j) => j !== null) ??
          null;
        const sizeLine = overview.poolSize ? overview.poolSize.label : "No limit set";
        const sizeBreakdown = overview.runnersBySize.counts.length > 0 ? overview.runnersBySize.summary : null;
        const poolTotalSummary = overview.poolDesiredCpuCores !== null && overview.poolDesiredRamBytes !== null
          ? `Pool total ${cores(overview.poolDesiredCpuCores)} / ${bytes(overview.poolDesiredRamBytes)}`
          : null;
        const jobsSummary = pool.jobs?.jobsRun != null
          ? `${count(pool.jobs.jobsRun)} jobs (${pool.jobs.period})${pool.jobs.runningNow != null ? ` · ${count(pool.jobs.runningNow)} running` : ""}`
          : null;
        return <li key={pool.id} className="pool-directory-item">
          <div className="pool-directory-main">
            <div className="pool-directory-title-row">
              <a href={dashboardHref({ section: "pools", poolId: pool.id, period })}>{pool.name}</a>
              <span className="pool-directory-job-pill">
                {firstRunningJob
                  ? <Badge label={`Running: ${firstRunningJob.label}`} tone="active" />
                  : <Badge label="Idle" tone="good" />}
                {queueSummary && queueSummary.queueDepth > 0 && <Badge
                  label={`${count(queueSummary.queueDepth)} waiting${queueSummary.oldestWaitSeconds !== null ? ` · oldest ${formatWaitSeconds(queueSummary.oldestWaitSeconds)}` : ""}`}
                  tone={queueSummary.waitThresholdExceeded ? "critical" : "attention"}
                />}
                {queueSummary?.intakePaused && <Badge label="Intake paused" tone="attention" />}
              </span>
            </div>
            <p className="muted">
              {pool.queue} · {pool.region} · {poolCountSummary(pool)}
              {jobsSummary ? ` · ${jobsSummary}` : ""}
            </p>
            <p className="muted">
              Size: {sizeLine}
              {sizeBreakdown ? ` · ${sizeBreakdown}` : ""}
              {poolTotalSummary ? ` · ${poolTotalSummary}` : ""}
              {pool.effectiveOperatingMaximum !== undefined ? ` · max ${count(pool.effectiveOperatingMaximum)} runners` : ""}
            </p>
            <div className="pool-directory-metrics">
              <div className="mini-metric">
                <span>{fleetLabels.busyConnected} <strong>{agents.busy === null && agents.connected === null ? "—" : `${count(agents.busy)}/${count(agents.connected)}`}</strong></span>
                <MetricTrack metric="jobs" label={`${pool.name} busy runners`} value={agents.busy} limit={agents.connected} format={count} />
              </div>
              <div className="mini-metric">
                <span className="runner-metric-value">
                  CPU: <strong>{formatPercent(overview.cpuCores, overview.cpuLimitCores)}</strong>
                  <LimitAttentionBadge ratio={overview.cpuRatio} metric="cpu" />
                </span>
                <MetricTrack metric="cpu" label={`${pool.name} CPU use against limit`} value={overview.cpuCores} limit={overview.cpuLimitCores} format={cores} />
              </div>
              <div className="mini-metric">
                <span className="runner-metric-value">
                  Memory: <strong>{formatPercent(overview.ramBytes, overview.ramLimitBytes)}</strong>
                  <LimitAttentionBadge ratio={overview.ramRatio} metric="ram" />
                </span>
                <MetricTrack metric="ram" label={`${pool.name} memory use against limit`} value={overview.ramBytes} limit={overview.ramLimitBytes} format={bytes} />
              </div>
            </div>
          </div>
          <div className="directory-actions">
            <PoolObservation pool={pool} includeWarnings />
            {enforcement && <Badge label={enforcement.label} tone={enforcement.tone} title={enforcement.title} />}
            {pool.capped && <Badge tone="attention" label={`Limited to ${count(pool.capped.maximum)} of ${count(pool.capped.requested)} runners`}
              title={`Scaling asked for ${pool.capped.requested} runners but the pool's maximum is ${pool.capped.maximum}.`} />}
            <PoolPowerSwitch pool={pool} controls={power} />
            {settings && <Button aria-haspopup="dialog" aria-label={`Settings for ${pool.name}`}
              onClick={() => settings(pool)}>Settings</Button>}
          </div>
          <PoolPowerFeedback pool={pool} controls={power} />
        </li>;
      })}
    </ul> : <p className="muted">No pools match these filters.</p>) : <p className="muted">No pools are available to this account.{canCreate
      ? <>{" "}<a href={dashboardHref({ section: "setup" })}>Create a pool</a>.</>
      : " Ask an installation Admin to create one or grant you access."}</p>}
  </Card>;
}

export function PoolUnavailable({ status }: { status: string }) {
  return <Card className="pool-directory" aria-label="Pool unavailable">
    {status && <p className="notice" role="status">{status}</p>}
    <p>This pool is unavailable to your account.</p>
    <a href={dashboardHref({ section: "pools" })}>Back to pools</a>
  </Card>;
}

export function SetupPage({ create }: { create?: () => void }) {
  return <Card className="setup-page" aria-labelledby="setup-action-heading">
    <CardTitle id="setup-action-heading">Create a pool</CardTitle>
    {create ? <>
      <p className="muted">Connect a Buildkite queue to a Linux AMD64 image in your Bunny registry.
        Runners start only after you save a scaling policy.</p>
      <div className="dashboard-page-actions">
        <Button variant="default" onClick={create}>Create pool</Button>
        <a href={dashboardHref({ section: "pools" })}>View pools</a>
      </div>
    </> : <p>Only an installation admin can create pools.</p>}
  </Card>;
}

/** Stable hosts keep the existing panel and editor lifetimes independent of section navigation. */
export function DashboardPageSlots() {
  return <>
    <div className="dashboard-overview">
      <div data-dashboard-section="fleet" hidden>
        <section id="totals" aria-label="Fleet totals" className="totals"></section>
      </div>
      <div id="dashboard-page-intro" hidden />
    </div>
    <div data-dashboard-section="pools" hidden>
      <div id="pools-panel"></div>
    </div>
    <div data-dashboard-section="jobs" hidden>
      <section id="jobs" className="panel" aria-label="Jobs and queue" hidden></section>
    </div>
    <div id="fleet" hidden>
      <div id="runner-table"></div>
    </div>
    <div data-dashboard-section="history" hidden>
      <section id="history" className="panel" aria-label="Analytics" hidden></section>
    </div>
    <div data-dashboard-section="usage" hidden>
      <section id="usage" className="panel" aria-label="Costs" hidden></section>
    </div>
    <div data-dashboard-section="activity" hidden>
      <section id="alerts" className="panel" aria-label="Alerts" hidden></section>
      <section id="activity" className="panel" aria-label="Activity" hidden></section>
    </div>
    <div data-dashboard-section="releases" hidden>
      <section id="releases" className="panel" aria-label="Releases" hidden></section>
    </div>
    <div data-dashboard-section="settings" hidden>
      <section id="fleet-capacity" className="panel" aria-label="Fleet capacity" hidden></section>
      <section id="fleet-maintenance" className="panel" aria-label="Fleet maintenance" hidden></section>
    </div>
  </>;
}

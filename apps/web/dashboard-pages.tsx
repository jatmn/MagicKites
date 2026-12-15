import { useMemo, useState, useSyncExternalStore } from "react";
import type { AlertView } from "./activity-model.ts";
import { dashboardHref, dashboardSections, type DashboardRoute } from "./dashboard-navigation.ts";
import {
  bytes, cores, count, formatDuration, metricFraction, poolOverview, type FleetResponse, type Pool,
} from "./fleet-model.ts";
import {
  Badge, MetricTrack, PoolObservation, PoolPowerFeedback, PoolPowerSwitch, useSecondClock, type PowerControls,
} from "./fleet-view.tsx";
import { queries } from "./queries.ts";
import { Button } from "./ui/button.tsx";
import { Card, CardTitle } from "./ui/card.tsx";

const navIcons = {
  fleet: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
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
const getAlertState = () => queries.getQueryState<{ alerts: AlertView[] }>(alertsKey);

function NavAlertsBadge() {
  const state = useSyncExternalStore(subscribeToAlerts, getAlertState, getAlertState);
  const alerts = state?.data?.alerts;
  if (!alerts?.length) return null;
  const critical = alerts.some(({ severity }) => severity === "critical");
  return <span className={`nav-badge${critical ? " critical" : " attention"}`}
    aria-label={`${alerts.length} open ${alerts.length === 1 ? "alert" : "alerts"}`}>
    {alerts.length}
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
  const label = stale ? "Stale"
    : mode === "sse" ? "Live · SSE"
    : mode === "reconnecting" ? "Reconnecting…"
    : "Polling";
  const ageText = elapsed === null ? ""
    : elapsed < 2_000 ? "Updated just now"
    : `Updated ${formatDuration(elapsed)} ago`;
  return <div className="stream-status-wrap" title={updatedAt ? `Last updated at ${timeShort.format(updatedAt)}` : undefined}>
    <span className={`stream-pill stream-pill-${tone}`} role="status">
      <span className="stream-dot" aria-hidden="true" />
      {label}
    </span>
    {ageText && <span className="stream-age">{ageText}</span>}
  </div>;
}

function CommandStripAlerts() {
  const state = useSyncExternalStore(subscribeToAlerts, getAlertState, getAlertState);
  const alerts = state?.data?.alerts;
  const critical = alerts?.filter(({ severity }) => severity === "critical").length ?? 0;
  const label = alerts
    ? alerts.length === 0 ? "0 alerts"
      : `${alerts.length} ${alerts.length === 1 ? "alert" : "alerts"}${critical ? ` (${critical} crit)` : ""}`
    : state?.status === "error" ? "Alerts unavailable" : "Alerts…";
  const tone = critical ? "critical" : state?.status === "error" || alerts?.length ? "attention" : alerts ? "good" : undefined;
  return <a href={dashboardHref({ section: "activity" })} className="command-strip-alerts" title="Jump to Activity & Alerts (g a)">
    <Badge tone={tone} label={label} />
  </a>;
}

function formatPercent(value: number | null, limit: number | null): string {
  const fraction = metricFraction(value, limit);
  return fraction === null ? "—" : `${Math.round(fraction * 100)}%`;
}

export function CommandStrip({ data }: { data: FleetResponse }) {
  const { totals, pools } = data;
  const unavailablePools = totals.totalPools - totals.observedPools;
  const warningPools = pools.filter((pool) =>
    pool.status !== "observed" || Boolean(pool.control?.policyNotice || pool.control?.inventoryFailure || pool.capped)).length;
  const attentionPools = Math.max(unavailablePools, warningPools);
  return <div className="command-strip" role="region" aria-label="Fleet status summary">
    <div className="command-kpi">
      <span className="command-kpi-label">Agents</span>
      <strong className="command-kpi-value" title="Busy / Idle / Connected">
        {count(totals.busyAgents)} / {count(totals.idleAgents)} / {count(totals.connectedAgents)}
      </strong>
    </div>
    <div className="command-kpi">
      <span className="command-kpi-label">Fleet CPU</span>
      <strong className="command-kpi-value">{formatPercent(totals.cpuCores, totals.cpuLimitCores)}</strong>
      <MetricTrack metric="cpu" label="Fleet CPU utilization" value={totals.cpuCores} limit={totals.cpuLimitCores} format={cores} />
    </div>
    <div className="command-kpi">
      <span className="command-kpi-label">Fleet RAM</span>
      <strong className="command-kpi-value">{formatPercent(totals.ramBytes, totals.ramLimitBytes)}</strong>
      <MetricTrack metric="ram" label="Fleet RAM utilization" value={totals.ramBytes} limit={totals.ramLimitBytes} format={bytes} />
    </div>
    <div className="command-kpi">
      <span className="command-kpi-label">Draining</span>
      <strong className={`command-kpi-value${(totals.drainingRunners ?? 0) > 0 ? " kpi-attention" : ""}`}>
        {count(totals.drainingRunners)}
      </strong>
    </div>
    {attentionPools > 0 && <div className="command-kpi">
      <span className="command-kpi-label">Pool attention</span>
      <strong className="command-kpi-value kpi-attention">
        {count(attentionPools)} {attentionPools === 1 ? "pool" : "pools"}
      </strong>
    </div>}
    <CommandStripAlerts />
  </div>;
}

export function FleetAttention({ data, canCreate, canSeeUsage = false }: { data: FleetResponse; canCreate: boolean; canSeeUsage?: boolean }) {
  const state = useSyncExternalStore(subscribeToAlerts, getAlertState, getAlertState);
  const alerts = state?.data?.alerts;
  const critical = alerts?.filter(({ severity }) => severity === "critical").length ?? 0;
  const alertSummary = alerts
    ? `${alerts.length} open ${alerts.length === 1 ? "alert" : "alerts"}${critical ? ` · ${critical} critical` : ""}${state?.status === "error" ? " when last checked" : ""}`
    : state?.status === "error" ? "Open alerts are unavailable" : "Checking open alerts…";
  const unavailable = data.totals.totalPools - data.totals.observedPools;

  const alertTone = critical ? "critical" : state?.status === "error" || alerts?.length ? "attention" : alerts ? "good" : undefined;
  return <Card className="fleet-attention" aria-label="Fleet health">
    <div className="attention-summary">
      <a href={dashboardHref({ section: "activity" })}><Badge tone={alertTone} label={alertSummary} /></a>
      <span className="activity-link">
        <a href="#/activity">View activity →</a>
        {canSeeUsage && <> · <a href="#/savings">Cost savings →</a></>}
      </span>
      {unavailable > 0 && <Badge tone="attention" label={`${unavailable} ${unavailable === 1 ? "pool" : "pools"} with unavailable observations`} />}
      {data.runnerActions?.writesEnabled === false && <Badge tone="attention" label="Provider writes are off" />}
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
  const { busy, idle } = poolAgentCounts(pool);
  if ((busy ?? 0) > 0 || (idle ?? 0) > 0) parts.push(`${busy ?? 0} busy, ${idle ?? 0} idle`);
  return parts.join(" · ");
}

type PoolStatusFilter = "all" | "active" | "off" | "attention";

function poolNeedsAttention(pool: Pool): boolean {
  return pool.status !== "observed" || Boolean(pool.control?.policyNotice || pool.control?.inventoryFailure || pool.capped);
}

export function PoolDirectory({ pools, settings, power, canCreate = false, title }: {
  pools: readonly Pool[]; settings?: (pool: Pool) => void; power?: PowerControls; canCreate?: boolean; title?: string;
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
      <CardTitle id="pool-directory-heading">{title ?? (settings ? "Pool settings" : "Runner pools")}</CardTitle>
      {canCreate && <Button variant="default" asChild><a href="#/setup">New pool</a></Button>}
    </div>
    {pools.length > 0 && <div className="pool-directory-controls">
      <div className="quick-filters" role="group" aria-label="Filter pools by status">
        {([
          ["all", "All", counts.all],
          ["active", "Active", counts.active],
          ["off", "Off / Draining", counts.off],
          ["attention", "Attention", counts.attention],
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
        return <li key={pool.id} className="pool-directory-item">
          <div className="pool-directory-main">
            <a href={dashboardHref({ section: "pools", poolId: pool.id })}>{pool.name}</a>
            <p className="muted">{pool.queue} · {pool.region} · {poolCountSummary(pool)}</p>
            <div className="pool-directory-metrics">
              <div className="mini-metric">
                <span>Busy / Conn: <strong>{count(agents.busy)}/{count(agents.connected)}</strong></span>
                <MetricTrack metric="jobs" label={`${pool.name} busy agents`} value={agents.busy} limit={agents.connected} format={count} />
              </div>
              <div className="mini-metric">
                <span>CPU: <strong>{formatPercent(overview.cpuCores, overview.cpuLimitCores)}</strong></span>
                <MetricTrack metric="cpu" label={`${pool.name} CPU utilization`} value={overview.cpuCores} limit={overview.cpuLimitCores} format={cores} />
              </div>
              <div className="mini-metric">
                <span>RAM: <strong>{formatPercent(overview.ramBytes, overview.ramLimitBytes)}</strong></span>
                <MetricTrack metric="ram" label={`${pool.name} RAM utilization`} value={overview.ramBytes} limit={overview.ramLimitBytes} format={bytes} />
              </div>
            </div>
          </div>
          <div className="directory-actions">
            <PoolObservation pool={pool} includeWarnings />
            {pool.capped && <Badge tone="attention" label={`Capped ${count(pool.capped.maximum)}/${count(pool.capped.requested)}`}
              title={`Scaling asks for ${pool.capped.requested} runners, capped at ${pool.capped.maximum}`} />}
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
    <div id="fleet" hidden>
      <div id="runner-table"></div>
    </div>
    <div data-dashboard-section="history" hidden>
      <section id="history" className="panel" aria-label="Analytics" hidden></section>
    </div>
    <div data-dashboard-section="usage" hidden>
      <section id="usage" className="panel" aria-label="Usage" hidden></section>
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

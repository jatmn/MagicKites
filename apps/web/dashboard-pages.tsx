import { useSyncExternalStore } from "react";
import type { AlertView } from "./activity-model.ts";
import { dashboardHref, dashboardSections, type DashboardRoute } from "./dashboard-navigation.ts";
import type { FleetResponse, Pool } from "./fleet-model.ts";
import { Badge, PoolObservation } from "./fleet-view.tsx";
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

export function DashboardNav({ route, canCreate, canSeeUsage }: {
  route: DashboardRoute; canCreate: boolean; canSeeUsage: boolean;
}) {
  return <nav className="dashboard-navigation" aria-label="Dashboard sections">
    {dashboardSections.filter(({ id }) => (id !== "setup" || canCreate) && ((id !== "usage" && id !== "savings") || canSeeUsage)).map(({ id, label }) =>
      <a key={id} href={dashboardHref({ section: id })} data-section={id}
        aria-current={route.section === id ? (route.section === "pools" && route.poolId ? "location" : "page") : undefined}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={navIcons[id]} /></svg>
        {label}
      </a>)}
  </nav>;
}

const alertsKey = ["manager-panel", "/v1/alerts"] as const;
const subscribeToAlerts = (changed: () => void) => queries.getQueryCache().subscribe((event) => {
  const key = event.query.queryKey;
  if (key[0] === alertsKey[0] && key[1] === alertsKey[1]) changed();
});
const getAlertState = () => queries.getQueryState<{ alerts: AlertView[] }>(alertsKey);

export function FleetAttention({ data, canCreate, canSeeUsage = false }: { data: FleetResponse; canCreate: boolean; canSeeUsage?: boolean }) {
  const state = useSyncExternalStore(subscribeToAlerts, getAlertState);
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

function poolCountSummary(pool: Pool): string {
  const desired = pool.desired === null ? "—" : String(pool.desired);
  const parts = [`${pool.inFlight}/${desired} runners`];
  let busy = 0;
  let idle = 0;
  for (const runner of pool.runners ?? []) {
    for (const pod of runner.pods) {
      if (pod.agent && pod.agent !== "unknown" && pod.agent.connection === "connected" && !pod.agent.paused) {
        if (pod.agent.activity === "busy") busy++;
        else if (pod.agent.activity === "idle") idle++;
      }
    }
  }
  if (busy > 0 || idle > 0) parts.push(`${busy} busy, ${idle} idle`);
  if (pool.power?.off) parts.push("Powered off");
  return parts.join(" · ");
}

export function PoolDirectory({ pools, settings, canCreate = false, title }: {
  pools: readonly Pool[]; settings?: (pool: Pool) => void; canCreate?: boolean; title?: string;
}) {
  return <Card className="pool-directory" aria-labelledby="pool-directory-heading">
    <div className="panel-section-heading">
      <CardTitle id="pool-directory-heading">{title ?? (settings ? "Pool settings" : "Runner pools")}</CardTitle>
      {canCreate && <Button variant="default" asChild><a href="#/setup">New pool</a></Button>}
    </div>
    {pools.length > 0 ? <ul className="dashboard-pool-directory">
      {pools.map((pool) => <li key={pool.id}>
        <div>
          <a href={dashboardHref({ section: "pools", poolId: pool.id })}>{pool.name}</a>
          <p className="muted">{pool.queue} · {pool.region} · {poolCountSummary(pool)}</p>
        </div>
        <div className="directory-actions">
          <PoolObservation pool={pool} includeWarnings />
          {settings && <Button aria-haspopup="dialog" aria-label={`Settings for ${pool.name}`}
            onClick={() => settings(pool)}>Settings</Button>}
        </div>
      </li>)}
    </ul> : <p className="muted">No pools are available to this account.{canCreate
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

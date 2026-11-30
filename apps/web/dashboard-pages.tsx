import { useSyncExternalStore } from "react";
import type { AlertView } from "./activity-model.ts";
import { dashboardHref, dashboardSections, type DashboardRoute } from "./dashboard-navigation.ts";
import type { FleetResponse, Pool } from "./fleet-model.ts";
import { queries } from "./queries.ts";

export function DashboardNav({ route, canCreate }: { route: DashboardRoute; canCreate: boolean }) {
  return <nav className="dashboard-navigation" aria-label="Dashboard sections">
    {dashboardSections.filter(({ id }) => id !== "setup" || canCreate).map(({ id, label }) =>
      <a key={id} href={dashboardHref({ section: id })}
        aria-current={route.section === id ? (route.section === "pools" && route.poolId ? "location" : "page") : undefined}>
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

export function FleetAttention({ data, canCreate }: { data: FleetResponse; canCreate: boolean }) {
  const state = useSyncExternalStore(subscribeToAlerts, getAlertState);
  const alerts = state?.data?.alerts;
  const alertSummary = alerts
    ? `${alerts.length} open ${alerts.length === 1 ? "alert" : "alerts"}${state?.status === "error" ? " when last checked" : ""}`
    : state?.status === "error" ? "Open alerts are unavailable" : "Checking open alerts…";
  const unavailable = data.totals.totalPools - data.totals.observedPools;

  return <section className="panel fleet-attention" aria-labelledby="fleet-attention-heading">
    <h2 id="fleet-attention-heading">Needs attention</h2>
    <a href={dashboardHref({ section: "activity" })}>{alertSummary}</a>
    {unavailable > 0 && <p>{unavailable === 1 ? "One pool has" : `${unavailable} pools have`} unavailable observations.</p>}
    {data.runnerActions?.writesEnabled === false && <p>Provider writes are off.</p>}
    {!data.pools.length && <p>No pools are available to this account.{canCreate && <>
      {" "}<a href={dashboardHref({ section: "setup" })}>Open setup</a>
    </>}</p>}
  </section>;
}

export function PoolDirectory({ pools, settings = false }: { pools: readonly Pool[]; settings?: boolean }) {
  return <section className="panel" aria-labelledby="pool-directory-heading">
    <h2 id="pool-directory-heading">{settings ? "Pool settings" : "Available pools"}</h2>
    {settings && pools.length > 0 && <p className="muted">Open a pool to view its scaling and runner settings.</p>}
    {pools.length > 0 ? <ul className="dashboard-pool-directory">
      {pools.map(({ id, name, queue, region }) => <li key={id}>
        <a href={dashboardHref({ section: "pools", poolId: id })}>{name}</a>
        <span className="muted">{queue} · {region}</span>
      </li>)}
    </ul> : <p className="muted">No pools are available to this account.</p>}
  </section>;
}

export function PoolUnavailable({ status }: { status: string }) {
  return <section className="panel" aria-label="Pool unavailable">
    {status && <p className="notice" role="status">{status}</p>}
    <p>This pool is unavailable to your account.</p>
    <a href={dashboardHref({ section: "pools" })}>Back to pools</a>
  </section>;
}

export function SetupPage({ create }: { create?: () => void }) {
  return <section className="panel" aria-labelledby="setup-action-heading">
    <h2 id="setup-action-heading">Create a pool</h2>
    {create ? <>
      <p>Choose a Buildkite queue for the new pool. Then open its settings to save a scaling policy.</p>
      <div className="dashboard-page-actions">
        <button type="button" className="button primary" onClick={create}>Create pool</button>
        <a href={dashboardHref({ section: "pools" })}>View pools</a>
      </div>
    </> : <p>Only an installation admin can create pools.</p>}
  </section>;
}

/** Stable hosts keep the existing panel and editor lifetimes independent of section navigation. */
export function DashboardPageSlots() {
  return <>
    <div id="dashboard-navigation" hidden />
    <div id="dashboard-page-intro" hidden />
    <div data-dashboard-section="fleet" hidden>
      <section id="totals" aria-label="Fleet totals" className="totals"></section>
    </div>
    <div data-dashboard-section="pools" hidden>
      <div id="pools-panel"></div>
    </div>
    <div id="fleet" hidden>
      <div id="runner-table"></div>
    </div>
    <div data-dashboard-section="history" hidden>
      <section id="history" className="panel" aria-label="History" hidden></section>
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

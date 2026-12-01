import { useSyncExternalStore } from "react";
import type { AlertView } from "./activity-model.ts";
import { dashboardHref, dashboardSections, type DashboardRoute } from "./dashboard-navigation.ts";
import type { FleetResponse, Pool } from "./fleet-model.ts";
import { Badge, PoolObservation } from "./fleet-view.tsx";
import { queries } from "./queries.ts";
import { Button } from "./ui/button.tsx";
import { Card, CardTitle } from "./ui/card.tsx";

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
  const critical = alerts?.filter(({ severity }) => severity === "critical").length ?? 0;
  const alertSummary = alerts
    ? `${alerts.length} open ${alerts.length === 1 ? "alert" : "alerts"}${critical ? ` · ${critical} critical` : ""}${state?.status === "error" ? " when last checked" : ""}`
    : state?.status === "error" ? "Open alerts are unavailable" : "Checking open alerts…";
  const unavailable = data.totals.totalPools - data.totals.observedPools;

  const alertTone = critical ? "critical" : state?.status === "error" || alerts?.length ? "attention" : alerts ? "good" : undefined;
  return <Card className="fleet-attention" aria-labelledby="fleet-attention-heading">
    <CardTitle id="fleet-attention-heading">Fleet health</CardTitle>
    <div className="attention-summary">
      <a href={dashboardHref({ section: "activity" })}><Badge tone={alertTone} label={alertSummary} /></a>
      {unavailable > 0 && <Badge tone="attention" label={`${unavailable} ${unavailable === 1 ? "pool" : "pools"} with unavailable observations`} />}
      {data.runnerActions?.writesEnabled === false && <Badge tone="attention" label="Provider writes are off" />}
      {!data.pools.length && <p>No pools are available to this account.{canCreate && <>
        {" "}<a href={dashboardHref({ section: "setup" })}>Open setup</a>
      </>}</p>}
    </div>
  </Card>;
}

export function PoolDirectory({ pools, settings = false, canCreate = false }: { pools: readonly Pool[]; settings?: boolean; canCreate?: boolean }) {
  return <Card className="pool-directory" aria-labelledby="pool-directory-heading">
    <CardTitle id="pool-directory-heading">{settings ? "Pool settings" : "Available pools"}</CardTitle>
    {settings && pools.length > 0 && <p className="muted">Open a pool to view its scaling and runner settings.</p>}
    {pools.length > 0 ? <ul className="dashboard-pool-directory">
      {pools.map((pool) => <li key={pool.id}>
        <div>
          <a href={dashboardHref({ section: "pools", poolId: pool.id })}>{pool.name}</a>
          <p className="muted">{pool.queue} · {pool.region}</p>
        </div>
        <PoolObservation pool={pool} includeWarnings />
      </li>)}
    </ul> : <p className="muted">No pools are available to this account.{canCreate
      ? <>{" "}<a href={dashboardHref({ section: "setup" })}>Create a pool in Setup</a>.</>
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
      <ol className="setup-steps">
        <li>Choose a Buildkite queue, then provide or generate its agent token.</li>
        <li>Provide the Bunny registry and Linux AMD64 runner image.</li>
        <li>Save a scaling policy with the pool, or later in its settings. No runners start without one.</li>
      </ol>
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
    <div id="dashboard-navigation" hidden />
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

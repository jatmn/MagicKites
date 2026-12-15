import { lazy, Suspense, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  FleetTotals, PoolsPanel, RunnerTable, initialRunnerTableState, powerChangeMessage, type PoolWithPower, type RunnerTableState,
} from "./fleet-view.tsx";
import { createRouteDialogs } from "./dialog-view.tsx";
import { dashboardHref, dashboardSections, parseDashboardRoute, takeDashboardDestination } from "./dashboard-navigation.ts";
import { DashboardNav, FleetAttention, PoolDirectory, PoolUnavailable, SetupPage } from "./dashboard-pages.tsx";
import { queries, read, resetQueries } from "./queries.ts";

import {
  containerRows, type ContainerRow, type FleetResponse, type Pool,
} from "./fleet-model.ts";
import { send } from "./settings.ts";
import { openPoolSettings } from "./pool-settings.tsx";
import { createFleetCapacity } from "./fleet-capacity.tsx";
import { createHistory } from "./history.tsx";
import { createUsage } from "./usage.tsx";
import { createActivity, createAlerts } from "./activity.tsx";
import { createReleases } from "./releases.tsx";
import { openPoolConfiguration } from "./pool-configuration.tsx";
import { createFleetMaintenance } from "./fleet-maintenance.tsx";
import type { ActivityView } from "./activity-model.ts";
import { createRunnerActions } from "./runner-actions.tsx";
import { RunnerDetail } from "./runner-detail.tsx";
import { openPoolCreation } from "./pool-create.tsx";

type FleetAccess = FleetResponse["access"];
type Session = FleetAccess & {
  login: string;
  role: "read-only" | "manager" | "admin";
  csrfToken: string;
  capabilities: { pool: string[]; installation: string[] };
};
const roleLabels: Record<Session["role"], string> = {
  "read-only": "Read-only", manager: "Manager", admin: "Admin",
};
const timeShort = new Intl.DateTimeFormat(undefined, { timeStyle: "medium" });

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing dashboard element ${id}`);
  return element as T;
}

const identity = byId("identity");
const accountName = byId("account-name");
const accountRole = byId("account-role");
const signOutButton = byId<HTMLButtonElement>("sign-out");
const update = byId("fleet-update");
const notice = byId("notice");
const signIn = byId("sign-in");
const fleet = byId("fleet");
const totals = createRoot(byId("totals"));
const pools = createRoot(byId("pools-panel"));
const table = createRoot(byId("runner-table"));
const navigation = byId("dashboard-navigation");
const intro = byId("dashboard-page-intro");
const heading = byId("dashboard-page-heading");
const sectionSlots = document.querySelectorAll<HTMLElement>("[data-dashboard-section]");
const navigationRoot = createRoot(navigation);
const introRoot = createRoot(intro);
const Savings = lazy(() => import("./savings.tsx").catch(() => ({
  default: () => <p role="alert">Couldn’t load Savings. <a href="./#/savings" onClick={() => location.reload()}>Reload</a></p>,
})));
let route = parseDashboardRoute(window.location.hash);
const deletingPools = new Set<string>();
const poolPowerChanges = new Map<string, { pending: boolean; message: string }>();
const poolCreation = createRouteDialogs(byId<HTMLDialogElement>("pool-create"));
const refresh = byId<HTMLButtonElement>("refresh");
const poolActionStatus = new Map<string, string>();
let fleetData: FleetResponse | null = null;
let fleetAccessGeneration = 0;
const runnerTableStates = new Map<string | undefined, RunnerTableState>();
const detail = byId<HTMLDialogElement>("details");
const detailHeading = byId("detail-heading");
const detailContent = createRoot(byId("detail-content"));
const runnerActions = createRunnerActions(byId("runner-actions"), () => { void poll(true); activity.refresh(); });

let completeCoverage = false;
let rows: ContainerRow[] = [];
let detailKey: string | null = null;
let inFlight: AbortController | null = null;
let forceNextPoll = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let signedOut = false;
let displayedAccess: FleetAccess | null = null;
let currentSession: Session | null = null;
let runnerActionGates: FleetResponse["runnerActions"];
let capacityLoading = false;
const poolEditors = createRouteDialogs(byId<HTMLDialogElement>("settings"));
const maintenanceDialog = byId<HTMLDialogElement>("fleet-maintenance-dialog");
const fleetCapacity = createFleetCapacity(byId("fleet-capacity"));
const history = createHistory(byId("history"));
const usage = createUsage(byId("usage"));
const alerts = createAlerts(byId("alerts"));
const activity = createActivity(byId("activity"));
const maintenance = createFleetMaintenance(byId("fleet-maintenance"), maintenanceDialog, () => {
  void poll(true);
  activity.refresh();
});
const releases = createReleases(byId("releases"));
let historyPools = "";
let fleetStream: EventSource | null = null;
let streamTimeout: ReturnType<typeof setTimeout> | undefined;
let nextStreamAttempt = 0;
let streamedFleet: { data: FleetResponse; at: number } | null = null;

function sameAccess(first: FleetAccess | null, second: FleetAccess): boolean {
  if (!first || first.githubUserId !== second.githubUserId) return false;
  if (first.pools === "*" || second.pools === "*") return first.pools === second.pools;
  const firstPools = new Set(first.pools);
  const secondPools = new Set(second.pools);
  return firstPools.size === secondPools.size && [...secondPools].every((id) => firstPools.has(id));
}

function sameCapabilities(first: readonly string[], second: readonly string[]) {
  return first.length === second.length && first.every((capability) => second.includes(capability));
}

function closeFleetStream(retryDelay = 0) {
  clearTimeout(streamTimeout);
  fleetStream?.close();
  fleetStream = null;
  streamedFleet = null;
  nextStreamAttempt = Date.now() + retryDelay;
}

function openFleetStream(session: Session) {
  if (fleetStream || typeof EventSource === "undefined" || Date.now() < nextStreamAttempt) return;
  const source = new EventSource("/v1/stream?dedupe=1");
  fleetStream = source;
  const fallback = () => {
    if (fleetStream !== source) return;
    closeFleetStream(60_000);
    activity.refresh();
    void poll(true);
  };
  const watch = () => {
    clearTimeout(streamTimeout);
    streamTimeout = setTimeout(fallback, 22_000);
  };
  source.addEventListener("fleet", (event: MessageEvent<string>) => {
    if (fleetStream !== source) return;
    try {
      const data = JSON.parse(event.data) as FleetResponse;
      if (!sameAccess(session, data.access) || !sameAccess(currentSession, data.access)) return fallback();
      streamedFleet = { data, at: Date.now() };
      // Render live updates right away instead of waiting for the next 10s poll tick.
      renderFleet(data);
      watch();
    } catch {
      fallback();
    }
  });
  source.addEventListener("heartbeat", () => {
    if (fleetStream !== source) return;
    if (streamedFleet) streamedFleet.at = Date.now();
    watch();
  });
  source.addEventListener("activity", (event: MessageEvent<string>) => {
    if (fleetStream !== source) return;
    try {
      const update = JSON.parse(event.data) as { access: FleetAccess; activity: ActivityView[] };
      if (sameAccess(session, update.access) && sameAccess(currentSession, update.access)) activity.receive(update);
    } catch {
      activity.refresh();
    }
  });
  source.addEventListener("activity-unavailable", () => {
    if (fleetStream === source) activity.unavailable("Live Activity updates are unavailable right now.");
  });
  source.addEventListener("end", fallback);
  source.addEventListener("error", fallback);
  source.addEventListener("rollover", () => {
    if (fleetStream !== source || document.hidden || !sameAccess(currentSession, session)) return;
    closeFleetStream();
    openFleetStream(session);
  });
  watch();
}

function renderNotice(message = "", tone?: "warning" | "loading" | "error") {
  if (notice.textContent !== message) notice.textContent = message;
  if (tone) notice.dataset.tone = tone;
  else delete notice.dataset.tone;
}

function resetRouteViews() {
  fleetAccessGeneration++;
  runnerTableStates.clear();
  poolEditors.clear();
  poolCreation.clear();
}

/** Close the settings and admin views when the account changes or signs out, not on a failed poll. */
function resetAccountViews() {
  currentSession = null;
  maintenance.clear();
  deletingPools.clear();
  poolPowerChanges.clear();
  poolActionStatus.clear();
  resetRouteViews();
  resetQueries();
  closeFleetStream();
  runnerActions.reset();
  fleetCapacity.hide();
  history.hide();
  usage.hide();
  alerts.hide();
  activity.hide();
  releases.hide();
  historyPools = "";
}

/** Clear the fleet display. The account's access is kept, so a failed poll doesn't reset its editors. */
function clearFleet() {
  maintenance.clear();
  identity.hidden = true;
  accountName.replaceChildren();
  accountRole.replaceChildren();
  if (detail.open) detail.close();
  detailKey = null;
  runnerActions.clear();
  detailHeading.textContent = "Runner container";
  detailContent.render(null);
  completeCoverage = false;
  rows = [];
  fleet.hidden = true;
  update.hidden = true;
  fleetData = null;
  totals.render(null);
  renderPage();
  update.replaceChildren();
}

function showSignedOut() {
  resetAccountViews();
  displayedAccess = null;
  signedOut = true;
  clearFleet();
  refresh.hidden = true;
  signIn.hidden = false;
  renderNotice();
}

function renderPools() {
  const session = currentSession;
  const data = fleetData;
  const pool = visiblePool();
  if (!session || !data || !pool) {
    pools.render(null);
    return;
  }
  const caps = session.capabilities;
  pools.render(<PoolsPanel pool={pool} writesEnabled={data.runnerActions?.writesEnabled}
    status={poolActionStatus.get(pool.id) ?? ""} actions={{
    deleting: deletingPools,
    power: {
      changes: poolPowerChanges,
      allowed: (off) => caps.pool.includes(off ? "start-pool" : "stop-pool"),
      change: (pool, off, revision) => void changePower(pool, off, revision, session),
      gates: data.runnerActions,
    },
    settings: caps.pool.includes("view-policy")
      ? (pool) => poolEditors.open(pool.id, (dialog, onDismiss) =>
        openPoolSettings(dialog, pool.id, session, () => { void poll(); }, onDismiss))
      : undefined,
    configure: caps.pool.includes("set-runner-resources") || caps.pool.includes("set-runner-name-pattern")
      ? (pool) => poolEditors.open(pool.id, (dialog, onDismiss) =>
        openPoolConfiguration(dialog, pool.id, session, () => { void poll(true); }, onDismiss))
      : undefined,
    remove: data.poolArchiveEnabled && caps.pool.includes("delete-pool") ? (pool) => void removePool(pool, session) : undefined,
  }} />);
}

function visiblePool(): Pool | undefined {
  if (route.section !== "pools" || route.poolId === undefined) return undefined;
  const id = route.poolId;
  return fleetData?.pools.find((pool) => pool.id === id);
}

async function applyEconomyScaling(pool: Pool, session: Session): Promise<string> {
  if (!sameAccess(currentSession, session)) return "Session changed. Refresh and try again.";
  try {
    const currentRes = await read(`/v1/pools/${encodeURIComponent(pool.id)}/settings`);
    if (!currentRes.ok) return "Could not read current pool settings.";
    const { settings } = await currentRes.json() as {
      settings: {
        policyRevision: number;
        effectiveOperatingMaximum: number;
        scaling: {
          busyTarget?: number;
          fixedCount?: number;
          shutdownQuietMinutes?: number;
          runnerRefreshMinutes?: number | null;
        } | null;
      };
    };
    const ceiling = settings.effectiveOperatingMaximum;
    if (ceiling < 1) return "Set a pool capacity limit of at least 1 in Pool settings first.";
    const busyTarget = Math.min(ceiling, Math.max(1, settings.scaling?.busyTarget ?? settings.scaling?.fixedCount ?? Math.min(ceiling, 2)));
    const res = await send(`/v1/pools/${encodeURIComponent(pool.id)}/scaling-policy`, session, "PUT", {
      revision: settings.policyRevision,
      policy: {
        mode: "queue",
        busyTarget,
        poolIdleMinutes: 2,
        shutdownQuietMinutes: settings.scaling?.shutdownQuietMinutes ?? 10,
        runnerRefreshMinutes: settings.scaling?.runnerRefreshMinutes ?? null,
      },
    });
    if (res.ok) {
      void poll(true);
      void queries.invalidateQueries({ queryKey: ["savings"] });
      return `Saved Economy scale-to-zero (up to ${busyTarget} ${busyTarget === 1 ? "runner" : "runners"}, 2 min idle) for ${pool.name}.`;
    }
    if (res.status === 409) return "Pool settings changed while saving. Try again.";
    const problem = await res.json().catch(() => null) as { message?: string } | null;
    if (problem?.message) return problem.message;
    return "Could not save scaling policy. Open Tune scaling policy to review.";
  } catch {
    return "Could not reach the manager to save scaling policy.";
  }
}

let autoOpenedSetup = false;

function openSettingsDialog(pool: Pool, session: Session, scope: string) {
  poolEditors.open(scope, (dialog, onDismiss) =>
    openPoolSettings(dialog, pool.id, session, () => { void poll(); }, onDismiss));
}

function openConfigurationDialog(pool: Pool, session: Session, scope: string) {
  poolEditors.open(scope, (dialog, onDismiss) =>
    openPoolConfiguration(dialog, pool.id, session, () => { void poll(true); }, onDismiss));
}

function renderPage(focus = false) {
  const session = currentSession;
  const data = fleetData;
  const section = session && (data || sameAccess(displayedAccess, session)) ? route.section : null;
  const pool = visiblePool();
  const poolId = route.section === "pools" ? route.poolId : undefined;
  const canCreate = session?.capabilities.installation.includes("create-pool") ?? false;
  const title = pool?.name ?? (section === "pools" && poolId ? "Pool" : dashboardSections.find(({ id }) => id === section)?.label) ?? "Fleet";
  if (heading.textContent !== title) {
    heading.textContent = title;
    document.title = `${title} · MagicKites`;
  }
  history.setActive(section === "history");
  usage.setActive(section === "usage");
  // Fleet's critical count and the Activity list share one alert subscription.
  if (section === "fleet" || section === "activity") {
    if (data && byId("alerts").hidden) alerts.show();
  } else if (!byId("alerts").hidden) alerts.hide();
  activity.setEvent(route.section === "activity" ? route.event : undefined);
  if (section === "activity" && data && byId("activity").hidden) activity.show();
  else if (section !== "activity") activity.hide();
  if (section === "releases" && session && data) releases.show(session);
  navigation.hidden = !section;
  const canSeeUsage = !!session && (session.capabilities.installation.includes("view-usage") || session.capabilities.pool.includes("view-usage"));
  navigationRoot.render(section ? <DashboardNav route={route} canCreate={canCreate} canSeeUsage={canSeeUsage} /> : null);
  for (const slot of sectionSlots) {
    slot.hidden = !section || slot.dataset.dashboardSection !== section || (section === "pools" && !pool);
  }
  const canViewPolicy = session?.capabilities.pool.includes("view-policy") ?? false;
  const canEditScaling = session?.capabilities.pool.includes("edit-scaling-policy") ?? false;
  const canEditConfig = session ? (session.capabilities.pool.includes("set-runner-resources") || session.capabilities.pool.includes("set-runner-name-pattern")) : false;
  let lead: ReactNode = null;
  if ((section === "usage" || section === "savings") && !canSeeUsage) lead = <p>This account doesn’t have access to usage.</p>;
  else if (section === "savings" && data && session) {
    lead = <Suspense fallback={<p role="status">Loading savings…</p>}><Savings
      pools={data.pools}
      openSettings={canViewPolicy ? (target) => openSettingsDialog(target, session, "savings") : undefined}
      openConfiguration={canEditConfig ? (target) => openConfigurationDialog(target, session, "savings") : undefined}
      applyEconomy={canEditScaling ? (target) => applyEconomyScaling(target, session) : undefined}
    /></Suspense>;
  } else if (section === "fleet" && data) {
    lead = <>
      <FleetAttention data={data} canCreate={canCreate} canSeeUsage={canSeeUsage} />
      {data.pools.length > 0 && rows.length === 0 && <PoolDirectory pools={data.pools} title="Pools (scaled to zero)"
        settings={canViewPolicy && session ? (target) => openSettingsDialog(target, session, "fleet") : undefined} />}
    </>;
  } else if (section === "pools" && data && !pool) {
    lead = poolId ? <PoolUnavailable status={poolActionStatus.get(poolId) ?? ""} /> : <PoolDirectory
      pools={data.pools} title="Runner pools" canCreate={canCreate}
      settings={canViewPolicy && session ? (target) => openSettingsDialog(target, session, "pools") : undefined}
    />;
  } else if (section === "setup" && session) {
    const create = canCreate ? () => poolCreation.open("setup", (dialog, onDismiss) =>
      openPoolCreation(dialog, session, (createdId) => {
        void poll(true).then(() => {
          if (createdId && currentSession) window.location.hash = dashboardHref({ section: "pools", poolId: createdId });
        });
      }, onDismiss)) : undefined;
    lead = <SetupPage create={create} />;
    if (create && !autoOpenedSetup) {
      autoOpenedSetup = true;
      create();
    }
  } else if (section === "settings" && data && session && canViewPolicy) {
    lead = <PoolDirectory pools={data.pools} settings={(target) => openSettingsDialog(target, session, "settings")} />;
  }
  if (section !== "setup") autoOpenedSetup = false;
  intro.hidden = lead === null;
  introRoot.render(lead);
  if (section === "settings" && session) loadFleetCapacity(session);
  renderPools();

  renderRunnerTable();
  if (section !== "settings" && maintenanceDialog.open) maintenanceDialog.close();
  const creationScope = section === "setup" && canCreate ? "setup" : undefined;
  const editorScope = section === "pools" && (pool || !data) ? poolId
    : section === "settings" || section === "savings" || section === "fleet" || section === "pools" ? section
    : undefined;
  poolCreation.suspendOutside(creationScope);
  poolEditors.suspendOutside(editorScope);
  // A restored modal records this page's heading as its return focus.
  if (focus && section && !document.querySelector("dialog[open]")) heading.focus();
  poolCreation.show(creationScope);
  poolEditors.show(editorScope);
}

function renderRunnerTable() {
  const data = fleetData;
  const pool = visiblePool();
  const showRunners = data !== null && data.pools.length > 0 && (route.section === "fleet" || pool !== undefined);
  fleet.hidden = !showRunners;
  if (!showRunners) {
    table.render(null);
    return;
  }
  const poolId = pool?.id;
  const generation = fleetAccessGeneration;
  table.render(<RunnerTable key={JSON.stringify([generation, poolId ?? null])}
    pools={pool ? [pool] : data.pools} rows={pool ? rows.filter((row) => row.pool.id === pool.id) : rows}
    completeCoverage={pool ? pool.status === "observed" : completeCoverage} open={openRunner}
    state={runnerTableStates.get(poolId) ?? initialRunnerTableState} onChange={(state) => {
      if (generation !== fleetAccessGeneration) return;
      runnerTableStates.set(poolId, state);
      renderRunnerTable();
    }} />);
}

function loadFleetCapacity(session: Session) {
  if (capacityLoading) return;
  capacityLoading = true;
  void fleetCapacity.update(session).finally(() => { capacityLoading = false; });
}

async function changePower(pool: PoolWithPower, off: boolean, revision: number, session: Session) {
  if (!sameAccess(currentSession, session) || poolPowerChanges.get(pool.id)?.pending) return;
  if (!off && !window.confirm(`Turn pool ${pool.name} off? The manager will let running jobs finish, then remove the managed runners.`)) return;
  const change = { pending: true, message: `Turning pool ${off ? "on" : "off"}…` };
  poolPowerChanges.set(pool.id, change);
  renderPools();
  try {
    const response = await send(`/v1/pools/${encodeURIComponent(pool.id)}/power`, session, "PUT", { off: !off, revision });
    change.message = await powerChangeMessage(response, off);
  } catch {
    change.message = "The manager did not confirm the power change. Check the current pool state before trying again.";
  } finally {
    if (poolPowerChanges.get(pool.id) === change) {
      change.pending = false;
      renderPools();
      void poll(true);
      activity.refresh();
    }
  }
}

async function removePool(pool: Pool, session: Session) {
  if (!sameAccess(currentSession, session) || deletingPools.has(pool.id) ||
      !window.confirm(`Remove empty pool ${pool.name} from management? Its history is kept.`)) return;
  deletingPools.add(pool.id);
  poolActionStatus.set(pool.id, "Deleting pool…");
  renderPools();
  try {
    const response = await send(`/v1/pools/${encodeURIComponent(pool.id)}`, session, "DELETE", { revision: pool.revision });
    if (!sameAccess(currentSession, session)) return;
    if (response.status === 204) {
      poolActionStatus.set(pool.id, `Pool ${pool.name} was deleted.`);
      renderPools();
      await poll(true);
      return;
    }
    poolActionStatus.set(pool.id, response.status === 409
      ? "The pool changed or still has work in progress. Review it before trying again."
      : "The pool could not be deleted.");
  } catch {
    if (sameAccess(currentSession, session)) poolActionStatus.set(pool.id, "The manager did not answer. Refresh before trying again.");
  } finally {
    if (sameAccess(currentSession, session)) {
      deletingPools.delete(pool.id);
      renderPools();
    }
  }
}

function openRunner(row: ContainerRow) {
  detailKey = row.key;
  renderDetail(row);
  detail.showModal();
}

function restoreRowFocus(key: string) {
  const row = [...document.querySelectorAll<HTMLTableRowElement>("#containers tr[data-row-key]")]
    .find((element) => element.dataset.rowKey === key);
  const control = row?.querySelector<HTMLElement>(".worker-button");
  if (control) control.focus({ preventScroll: true });
  else document.getElementById("worker-search")?.focus({ preventScroll: true });
}

function renderDetail(row: ContainerRow) {
  runnerActions.update(row, currentSession, runnerActionGates);
  detailHeading.textContent = row.worker;
  detailContent.render(<RunnerDetail key={row.key} row={row} viewLogs={currentSession?.capabilities.pool.includes("view-logs") === true} />);
}

function renderFleet(data: FleetResponse) {
  runnerActionGates = data.runnerActions;
  completeCoverage = data.totals.observedPools === data.totals.totalPools;
  rows = containerRows(data.pools);
  if (currentSession) maintenance.update(currentSession, data.pools, rows);
  fleetData = data;
  poolEditors.retain(new Set([...data.pools.map(({ id }) => id), "fleet", "pools", "savings", "settings"]));
  totals.render(data.pools.length ? <FleetTotals values={data.totals} /> : null);
  renderPage();

  if (detail.open && detailKey) {
    const row = rows.find((container) => container.key === detailKey);
    if (row) renderDetail(row);
    else {
      detail.close();
      detailContent.render(null);
      detailHeading.textContent = "Runner container";
    }
  }
  update.textContent = `Fleet updated ${timeShort.format(new Date())}`;
  update.hidden = false;
}

function schedule(delay: number) {
  clearTimeout(timer);
  timer = setTimeout(() => { void poll(); }, delay);
}

async function poll(force = false) {
  if (force) forceNextPoll = true;
  if (document.hidden || inFlight || signedOut) return;
  const forceFleet = forceNextPoll;
  forceNextPoll = false;
  clearTimeout(timer);
  const controller = new AbortController();
  inFlight = controller;
  refresh.setAttribute("aria-disabled", "true");
  let accountLoaded = false;

  try {
    // On cold boot or forced refresh, fetch session and fleet in parallel to cut an entire roundtrip.
    const useStreamed = !forceFleet && streamedFleet && Date.now() - streamedFleet.at < 15_000;
    const fleetPromise = useStreamed ? null : read("/v1/fleet", controller.signal);
    const sessionResponse = await read("/v1/session", controller.signal);
    if (sessionResponse.status === 401 || sessionResponse.status === 403) {
      fleetPromise?.catch(() => {});
      showSignedOut();
      return;
    }
    if (!sessionResponse.ok) {
      fleetPromise?.catch(() => {});
      throw new Error("session-unavailable");
    }
    const session = await sessionResponse.json() as Session;
    if (controller.signal.aborted) return;
    signIn.hidden = true;
    accountLoaded = true;
    const previous = currentSession;
    const scopeChanged = !sameAccess(displayedAccess, session);
    const grantsChanged = previous !== null && (previous.role !== session.role ||
      !sameCapabilities(previous.capabilities.pool, session.capabilities.pool) ||
      !sameCapabilities(previous.capabilities.installation, session.capabilities.installation));
    if (scopeChanged || grantsChanged) {
      resetAccountViews();
      clearFleet();
      renderNotice("Loading fleet observations…", "loading");
    }
    // Set after any reset, so the first render's pool cards offer Settings.
    currentSession = session;

    let data: FleetResponse;
    if (useStreamed && streamedFleet) {
      data = streamedFleet.data;
    } else {
      const response = await (fleetPromise ?? read("/v1/fleet", controller.signal));
      if (response.status === 401 || response.status === 403) {
        showSignedOut();
        return;
      }
      if (!response.ok) throw new Error("fleet-unavailable");
      data = await response.json() as FleetResponse;
      // The direct response supersedes any stream snapshot received while this request ran.
      streamedFleet = null;
    }
    if (controller.signal.aborted) return;
    if (!sameAccess(session, data.access)) {
      displayedAccess = null;
      resetRouteViews();
      resetQueries();
      clearFleet();
      // The chart belongs to the old access: hide it, and fetch it again on the next matching poll.
      history.hide();
      usage.hide();
      alerts.hide();
      activity.hide();
      releases.hide();
      historyPools = "";
      throw new Error("fleet-access-changed");
    }
    const destination = takeDashboardDestination(window);
    if (destination) {
      window.history.replaceState(window.history.state, "", destination);
      route = parseDashboardRoute(destination);
    }
    renderFleet(data);
    displayedAccess = data.access;
    // Refresh the history chart only when the set of visible pools changes.
    const historyChoices = [...data.pools.map(({ id, name }) => ({ id, name })),
      ...(data.archivedPools ?? []).filter((id) => !data.pools.some((pool) => pool.id === id))
        .map((id) => ({ id, name: `${id} (archived)` }))];
    const poolKey = JSON.stringify(historyChoices);
    if (poolKey !== historyPools) {
      if (historyPools) alerts.refresh();
      historyPools = poolKey;
      history.setPools(historyChoices, session.capabilities.installation.includes("view-usage") || session.capabilities.pool.includes("view-usage"));
      usage.show(session, historyChoices);
    }
    openFleetStream(session);
    accountName.textContent = session.login;
    accountRole.textContent = roleLabels[session.role];
    identity.hidden = false;
    if (data.totals.observedPools < data.totals.totalPools) {
      renderNotice("Some pool observations are unavailable. Fleet totals may be unknown.", "warning");
    } else renderNotice();
  } catch {
    if (controller.signal.aborted) return;
    if (fleetStream) closeFleetStream(60_000);
    // Keep the last known fleet rendered during transient blips instead of wiping the screen blank.
    if (!fleetData) clearFleet();
    renderNotice(accountLoaded
      ? (fleetData ? "Live refresh failed — showing last known fleet state. Use Refresh to retry."
        : "Fleet observations are temporarily unavailable. Use Refresh to retry.")
      : "The session is temporarily unavailable. Use Refresh to retry.", "warning");
  } finally {
    inFlight = null;
    refresh.hidden = signedOut;
    refresh.removeAttribute("aria-disabled");
    const refreshNow = forceNextPoll || controller.signal.aborted;
    // When SSE is healthy, check session/access on a slower cadence instead of polling every 10s.
    const nextDelay = refreshNow ? 0 : (fleetStream && streamedFleet ? 60_000 : 10_000);
    if (!document.hidden && !signedOut) schedule(nextDelay);
  }
}

signOutButton.addEventListener("click", () => {
  const session = currentSession;
  if (!session) return;
  signOutButton.disabled = true;
  void send("/auth/logout", session, "POST")
    .then((response) => {
      if (response.ok || response.status === 401) showSignedOut();
      else renderNotice("Could not sign out right now. Try again.", "error");
    })
    .catch(() => {
      renderNotice("Could not sign out right now. Try again.", "error");
    })
    .finally(() => {
      signOutButton.disabled = false;
    });
});

detail.addEventListener("close", () => {
  if (detail.open) return;
  detailContent.render(null);
  runnerActions.clear();
  if (!fleet.hidden && detailKey) restoreRowFocus(detailKey);
  detailKey = null;
});
window.addEventListener("hashchange", () => {
  route = parseDashboardRoute(window.location.hash);
  if (detail.open) {
    detailKey = null;
    detail.close();
  }
  renderPage(true);
});
refresh.addEventListener("click", () => {
  void poll(true);
  usage.refresh();
  if (route.section === "savings") void queries.invalidateQueries({ queryKey: ["savings"] });
  if (route.section === "history") void queries.invalidateQueries({ queryKey: ["manager-history"] });
  alerts.refresh();
  activity.refresh();
  if (route.section === "releases") releases.refresh();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    closeFleetStream();
    clearTimeout(timer);
    inFlight?.abort();
  } else {
    void poll();
  }
});
void poll();

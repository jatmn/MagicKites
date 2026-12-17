import { lazy, Suspense, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { CapacityLimits } from "./limits.tsx";
import { isInvite, startInvite } from "./invite.ts";
import {
  FleetTotals,
  PoolsPanel,
  RunnerTable,
  initialRunnerTableState,
  powerChangeMessage,
  type PoolPowerTarget,
  type PowerControls,
  type RunnerTableState,
} from "./fleet-view.tsx";
import { createRouteDialogs, type openDialog } from "./dialog-view.tsx";
import {
  dashboardHref,
  dashboardSections,
  isShortcutIgnoredTarget,
  parseDashboardRoute,
  resolveDashboardRedirect,
  resolveGoShortcut,
  takeDashboardDestination,
  type FleetPeriod,
} from "./dashboard-navigation.ts";
import {
  CommandStrip,
  DashboardNav,
  FleetAttention,
  PoolDirectory,
  PoolUnavailable,
  SetupPage,
  StreamStatusPill,
  type StreamMode,
} from "./dashboard-pages.tsx";
import {
  classifyTransportError,
  ManagerRequestError,
  parseErrorBody,
  parseRetryAfterSeconds,
  queries,
  read,
  resetQueries,
} from "./queries.ts";

import {
  containerRows,
  describeFleetAuthNotice,
  describeFleetLoadError,
  type ContainerRow,
  type FleetLoadErrorInfo,
  type FleetResponse,
  type Pool,
  type PoolState,
} from "./fleet-model.ts";
import {
  isInstallationAdmin,
  poolCapabilities,
  send,
  type PoolScopes,
} from "./settings.ts";
import { createActivity, createAlerts } from "./activity.tsx";
import type { ActivityView, AlertsPayload } from "./activity-model.ts";
import type {
  JobsResponse,
  PoolQueueSummaryView,
  RunningJobView,
} from "./jobs-model.ts";

type FleetAccess = FleetResponse["access"];
type Session = FleetAccess & {
  scopes?: PoolScopes;
  login: string;
  role: "read-only" | "manager" | "admin";
  csrfToken: string;
  capabilities: { pool: string[]; installation: string[] };
};
type PoolChoice = { id: string; name: string };
type DialogControls = ReturnType<typeof openDialog>;
type HistoryView = ReturnType<typeof import("./history.tsx").createHistory>;
type UsageView = ReturnType<typeof import("./usage.tsx").createUsage>;
type ReleasesView = ReturnType<typeof import("./releases.tsx").createReleases>;
type JobsView = ReturnType<typeof import("./jobs.tsx").createJobs>;
type FleetCapacityView = ReturnType<
  typeof import("./fleet-capacity.tsx").createFleetCapacity
>;
type FleetMaintenanceView = ReturnType<
  typeof import("./fleet-maintenance.tsx").createFleetMaintenance
>;
type RunnerDetailBundle = {
  RunnerDetail: typeof import("./runner-detail.tsx").RunnerDetail;
  actions: ReturnType<
    typeof import("./runner-actions.tsx").createRunnerActions
  >;
};

const roleLabels: Record<Session["role"], string> = {
  "read-only": "Read-only",
  manager: "Manager",
  admin: "Admin",
};
const ApiUsage = lazy(() => import("./api-usage.tsx"));
const GitHubApp = lazy(() => import("./github-app.tsx"));
const Users = lazy(() => import("./users.tsx"));
const Savings = lazy(() =>
  import("./savings.tsx").catch(() => ({
    default: () => (
      <p role="alert">
        Couldn’t load Savings.{" "}
        <a href="./#/savings" onClick={() => location.reload()}>
          Reload
        </a>
      </p>
    ),
  })),
);

function canonicalizeLocationHash(): string {
  const current = window.location.hash;
  const redirected = resolveDashboardRedirect(current);
  if (redirected && redirected !== current) {
    window.history.replaceState(window.history.state, "", redirected);
    return redirected;
  }
  return current;
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing dashboard element ${id}`);
  return element as T;
}

function sameAccess(first: FleetAccess | null, second: FleetAccess): boolean {
  if (!first || first.githubUserId !== second.githubUserId) return false;
  if (first.pools === "*" || second.pools === "*")
    return first.pools === second.pools;
  const firstPools = new Set(first.pools);
  const secondPools = new Set(second.pools);
  return (
    firstPools.size === secondPools.size &&
    [...secondPools].every((id) => firstPools.has(id))
  );
}

function sameCapabilities(first: readonly string[], second: readonly string[]) {
  return (
    first.length === second.length &&
    first.every((capability) => second.includes(capability))
  );
}

function hasUsageAccess(session: Session | null): boolean {
  return (
    !!session &&
    (session.capabilities.installation.includes("view-usage") ||
      session.capabilities.pool.includes("view-usage"))
  );
}

function lazyModule<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    if (!pending) {
      pending = load().catch((error) => {
        pending = null;
        throw error;
      });
    }
    return pending;
  };
}

type DashboardRoot = { render(node: ReactNode): void; unmount(): void };
export interface StartDashboardOptions {
  createContainerRoot?: (container: HTMLElement) => DashboardRoot;
  retryDelayMs?: number;
}

export function startDashboard(options?: StartDashboardOptions) {
  if (isInvite(window.location.hash)) {
    const controller = new AbortController();
    window.addEventListener("hashchange", () => window.location.reload(), {
      signal: controller.signal,
    });
    const notice = byId("notice");
    notice.textContent = "Starting GitHub sign-in…";
    void startInvite(window, controller.signal).catch(() => {
      if (controller.signal.aborted) return;
      notice.dataset.tone = "error";
      notice.textContent =
        "Couldn’t start GitHub sign-in. Reopen the invitation link to try again.";
      byId("sign-in").hidden = false;
    });
    return { stop: () => controller.abort() };
  }
  const makeRoot = options?.createContainerRoot ?? createRoot;
  const retryDelayMs = options?.retryDelayMs ?? 10_000;
  const dialogOptions = options?.createContainerRoot
    ? {
        createDialogRoot: options.createContainerRoot,
        sync: (fn: () => void) => fn(),
      }
    : undefined;
  const fleetLiveSections = new Set([
    "fleet",
    "runners",
    "pools",
    "settings",
    "savings",
  ]);
  const identity = byId("identity");
  const accountName = byId("account-name");
  const accountRole = byId("account-role");
  const signOutButton = byId<HTMLButtonElement>("sign-out");
  const update = byId("fleet-update");
  const updateRoot = makeRoot(update);
  const commandStrip = byId("command-strip");
  const commandStripRoot = makeRoot(commandStrip);
  const shortcutsTrigger = byId<HTMLButtonElement>("shortcuts-trigger");
  const shortcutsDialog = byId<HTMLDialogElement>("shortcuts-dialog");
  const notice = byId("notice");
  const signIn = byId("sign-in");
  const fleet = byId("fleet");
  const totals = makeRoot(byId("totals"));
  const pools = makeRoot(byId("pools-panel"));
  const table = makeRoot(byId("runner-table"));
  const navigation = byId("dashboard-navigation");
  const intro = byId("dashboard-page-intro");
  const heading = byId("dashboard-page-heading");
  const alertsElement = byId("alerts");
  const activityElement = byId("activity");
  const sectionSlots = document.querySelectorAll<HTMLElement>(
    "[data-dashboard-section]",
  );
  const navigationRoot = makeRoot(navigation);
  const introRoot = makeRoot(intro);
  let route = parseDashboardRoute(canonicalizeLocationHash());
  let fleetPeriod: FleetPeriod =
    (route.section === "fleet" || route.section === "pools") && route.period
      ? route.period
      : "24h";
  let lastTotalsPeriod: FleetPeriod = fleetPeriod;
  const deletingPools = new Set<string>();
  const poolPowerChanges = new Map<
    string,
    { pending: boolean; message: string }
  >();
  const powerListeners = new Set<() => void>();
  const notifyPowerListeners = () => {
    for (const listener of powerListeners) listener();
  };
  const poolCreation = createRouteDialogs(
    byId<HTMLDialogElement>("pool-create"),
  );
  const refresh = byId<HTMLButtonElement>("refresh");
  const poolActionStatus = new Map<string, string>();
  let fleetData: FleetResponse | null = null;
  let fleetAccessGeneration = 0;
  const runnerTableStates = new Map<string | undefined, RunnerTableState>();
  const detail = byId<HTMLDialogElement>("details");
  const detailHeading = byId("detail-heading");
  const detailContent = makeRoot(byId("detail-content"));

  let completeCoverage = false;
  let rows: ContainerRow[] = [];
  let rowsForFleetData: FleetResponse | null = null;
  let detailKey: string | null = null;
  let inFlight: AbortController | null = null;
  let forceNextPoll = false;
  let consecutive503s = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let signedOut = false;
  let displayedAccess: FleetAccess | null = null;
  let currentSession: Session | null = null;
  let runnerActionGates: FleetResponse["runnerActions"];
  let capacityLoadingGeneration = -1;
  let capacityLoadedGeneration = -1;
  let usageShownGeneration = -1;
  let usageShownPools = "";
  let historyShownPools = "";
  let historyShownUsage = false;
  let lastRenderedSection: string | null = null;
  let lastNavKey = "";
  let totalsMounted = false;
  let lastTotalsData: FleetResponse["totals"] | null = null;
  let poolsMounted = false;
  let tableMounted = false;
  let introMounted = false;
  let detailMounted = false;
  let updateMounted = false;
  let commandStripMounted = false;
  let streamMode: StreamMode = "polling";
  let lastFleetUpdateAt: number | null = null;
  let editorOpenSeq = 0;
  let creationOpenSeq = 0;
  const poolEditors = createRouteDialogs(byId<HTMLDialogElement>("settings"));
  const maintenanceDialog = byId<HTMLDialogElement>("fleet-maintenance-dialog");
  const alerts = createAlerts(
    alertsElement,
    options?.createContainerRoot
      ? { createContainerRoot: makeRoot }
      : undefined,
  );
  const activity = createActivity(
    activityElement,
    options?.createContainerRoot
      ? { createContainerRoot: makeRoot }
      : undefined,
  );
  let historyPools = "";
  let historyChoicesState: PoolChoice[] | null = null;
  let fleetStream: EventSource | null = null;
  let streamTimeout: ReturnType<typeof setTimeout> | undefined;
  let nextStreamAttempt = 0;
  let streamedFleet: { data: FleetResponse; at: number } | null = null;
  let lastFleetJson: string | null = null;

  let historyView: HistoryView | null = null;
  let usageView: UsageView | null = null;
  let releasesView: ReleasesView | null = null;
  let jobsView: JobsView | null = null;
  let jobsData: JobsResponse | undefined;
  let jobsUnavailable = false;
  let fleetCapacityView: FleetCapacityView | null = null;
  let maintenanceView: FleetMaintenanceView | null = null;
  let runnerDetailBundle: RunnerDetailBundle | null = null;

  const loadPoolSettings = lazyModule(() => import("./pool-settings.tsx"));
  const loadPoolConfiguration = lazyModule(
    () => import("./pool-configuration.tsx"),
  );
  const loadPoolCreation = lazyModule(() => import("./pool-create.tsx"));

  const loadHistory = lazyModule(async () => {
    const { createHistory } = await import("./history.tsx");
    historyView = createHistory(
      byId("history"),
      options?.createContainerRoot
        ? { createContainerRoot: makeRoot }
        : undefined,
    );
    return historyView;
  });
  const loadUsage = lazyModule(async () => {
    const { createUsage } = await import("./usage.tsx");
    usageView = createUsage(
      byId("usage"),
      options?.createContainerRoot
        ? { createContainerRoot: makeRoot }
        : undefined,
    );
    return usageView;
  });
  const loadReleases = lazyModule(async () => {
    const { createReleases } = await import("./releases.tsx");
    releasesView = createReleases(byId("releases"));
    return releasesView;
  });
  const loadJobs = lazyModule(async () => {
    const container = document.getElementById("jobs");
    if (!container) return null;
    const { createJobs } = await import("./jobs.tsx");
    jobsView = createJobs(container, {
      runners: { rows: ensureRows, open: openRunner },
      ...(options?.createContainerRoot
        ? { createContainerRoot: makeRoot }
        : {}),
      onMutated: () => {
        void poll(true);
        activity.refresh();
        alerts.refresh();
      },
      onSelectPool: (poolId) => {
        const nextHash = dashboardHref(
          poolId ? { section: "jobs", poolId } : { section: "jobs" },
        );
        if (window.location.hash !== nextHash) {
          window.history.replaceState(window.history.state, "", nextHash);
          route = parseDashboardRoute(nextHash);
        }
      },
      onData: (next, unavailable) => {
        jobsData = next;
        jobsUnavailable = !!unavailable;
        historyView?.setQueueSummaries(next?.pools);
        if (fleetData && !signedOut) {
          renderPools();
          if (route.section === "pools" || route.section === "fleet")
            renderPage();
          if (detail.open && detailKey) {
            const row = ensureRows().find((c) => c.key === detailKey);
            if (row) renderDetail(row);
          }
        }
      },
    });
    return jobsView;
  });
  const loadFleetCapacityView = lazyModule(async () => {
    const { createFleetCapacity } = await import("./fleet-capacity.tsx");
    fleetCapacityView = createFleetCapacity(
      byId("fleet-capacity"),
      options?.createContainerRoot
        ? { createContainerRoot: makeRoot }
        : undefined,
    );
    return fleetCapacityView;
  });
  const loadMaintenance = lazyModule(async () => {
    const { createFleetMaintenance } = await import("./fleet-maintenance.tsx");
    maintenanceView = createFleetMaintenance(
      byId("fleet-maintenance"),
      maintenanceDialog,
      () => {
        void poll(true);
        activity.refresh();
      },
      options?.createContainerRoot
        ? { createContainerRoot: makeRoot }
        : undefined,
    );
    return maintenanceView;
  });
  const loadRunnerDetail = lazyModule(async () => {
    const [{ RunnerDetail }, { createRunnerActions }] = await Promise.all([
      import("./runner-detail.tsx"),
      import("./runner-actions.tsx"),
    ]);
    runnerDetailBundle = {
      RunnerDetail,
      actions: createRunnerActions(byId("runner-actions"), () => {
        void poll(true);
        activity.refresh();
      }),
    };
    return runnerDetailBundle;
  });

  function activeSection() {
    return currentSession && !signedOut ? route.section : null;
  }

  function currentScopes() {
    const section = activeSection();
    const pool = visiblePool();
    const poolId = route.section === "pools" ? route.poolId : undefined;
    const canCreate =
      currentSession?.capabilities.installation.includes("create-pool") ??
      false;
    const creationScope =
      section === "setup" && canCreate ? "setup" : undefined;
    const editorScope =
      section === "pools" && (pool || !fleetData)
        ? poolId
        : section === "settings" ||
            section === "savings" ||
            section === "fleet" ||
            section === "pools"
          ? section
          : undefined;
    return { creationScope, editorScope };
  }

  function syncHistoryPools(session: Session) {
    if (!historyView || !historyChoicesState) return;
    const canUsage = hasUsageAccess(session);
    historyView.setQueueSummaries(jobsData?.pools);
    if (historyShownPools === historyPools && historyShownUsage === canUsage)
      return;
    historyShownPools = historyPools;
    historyShownUsage = canUsage;
    historyView.setPools(historyChoicesState, canUsage);
  }

  function syncUsagePools(session: Session) {
    if (!usageView || !historyChoicesState || !hasUsageAccess(session)) return;
    if (
      usageShownGeneration === fleetAccessGeneration &&
      usageShownPools === historyPools
    )
      return;
    usageShownGeneration = fleetAccessGeneration;
    usageShownPools = historyPools;
    usageView.show(session, historyChoicesState);
  }

  function ensureHistory() {
    const generation = fleetAccessGeneration;
    void loadHistory()
      .then((view) => {
        if (generation !== fleetAccessGeneration || !currentSession) return;
        syncHistoryPools(currentSession);
        view.setFleet(fleetData);
        if (route.section === "history")
          view.setTab(route.tab ?? "overview", route.poolId, route.period);
        view.setActive(activeSection() === "history");
      })
      .catch(() => {
        if (
          generation === fleetAccessGeneration &&
          activeSection() === "history"
        ) {
          renderNotice(
            "Couldn't load Analytics. Reload the page to try again.",
            "error",
          );
        }
      });
  }

  function ensureUsage() {
    const generation = fleetAccessGeneration;
    void loadUsage()
      .then((view) => {
        if (
          generation !== fleetAccessGeneration ||
          !currentSession ||
          !hasUsageAccess(currentSession)
        )
          return;
        syncUsagePools(currentSession);
        view.setTab(
          route.section === "usage" ? (route.tab ?? "overview") : "overview",
        );
        view.setActive(activeSection() === "usage");
      })
      .catch(() => {
        if (
          generation === fleetAccessGeneration &&
          activeSection() === "usage"
        ) {
          renderNotice(
            "Couldn't load Costs. Reload the page to try again.",
            "error",
          );
        }
      });
  }

  function ensureReleases() {
    const generation = fleetAccessGeneration;
    void loadReleases()
      .then((view) => {
        if (generation !== fleetAccessGeneration || !currentSession) return;
        if (activeSection() === "releases") view.show(currentSession);
      })
      .catch(() => {
        if (
          generation === fleetAccessGeneration &&
          activeSection() === "releases"
        ) {
          renderNotice(
            "Couldn't load Releases. Reload the page to try again.",
            "error",
          );
        }
      });
  }

  function ensureJobs(visible: boolean) {
    const generation = fleetAccessGeneration;
    void loadJobs()
      .then((view) => {
        if (!view || generation !== fleetAccessGeneration || !currentSession)
          return;
        view.setSession(currentSession);
        view.setRoute(route.section === "jobs" ? route : { section: "jobs" });
        view.activate();
        view.setVisible(activeSection() === "jobs" && visible);
      })
      .catch(() => {
        if (
          generation === fleetAccessGeneration &&
          activeSection() === "jobs"
        ) {
          renderNotice(
            "Couldn't load Jobs. Reload the page to try again.",
            "error",
          );
        }
      });
  }

  function poolQueueSummaries():
    ReadonlyMap<string, PoolQueueSummaryView> | undefined {
    if (!jobsData) return undefined;
    return new Map(jobsData.pools.map((entry) => [entry.poolId, entry]));
  }

  function findLiveJobForRow(row: ContainerRow): RunningJobView | undefined {
    if (!jobsData) return undefined;
    const agentId = row.agent?.id;
    const jobId = row.agent?.job?.id;
    return jobsData.running.find(
      (job) =>
        (job.runnerId && job.runnerId === row.runner.id) ||
        (agentId && job.agentId === agentId) ||
        (jobId && job.id === jobId),
    );
  }

  function ensureRows(): ContainerRow[] {
    if (fleetData === null) {
      rows = [];
      rowsForFleetData = null;
    } else if (rowsForFleetData !== fleetData) {
      rows = containerRows(fleetData.pools);
      rowsForFleetData = fleetData;
    }
    return rows;
  }

  function renderStreamStatus() {
    if (signedOut || lastFleetUpdateAt === null) {
      update.hidden = true;
      if (updateMounted) {
        updateRoot.render(null);
        updateMounted = false;
      }
      return;
    }
    update.hidden = false;
    updateMounted = true;
    updateRoot.render(
      <StreamStatusPill mode={streamMode} updatedAt={lastFleetUpdateAt} />,
    );
  }

  function renderCommandStrip() {
    if (!currentSession || !fleetData || signedOut) {
      commandStrip.hidden = true;
      if (commandStripMounted) {
        commandStripRoot.render(null);
        commandStripMounted = false;
      }
      return;
    }
    commandStrip.hidden = false;
    commandStripMounted = true;
    commandStripRoot.render(<CommandStrip data={fleetData} />);
  }

  function ensureMaintenance() {
    const generation = fleetAccessGeneration;
    void loadMaintenance()
      .then((view) => {
        if (
          generation !== fleetAccessGeneration ||
          !currentSession ||
          !fleetData
        )
          return;
        if (activeSection() === "settings")
          view.update(currentSession, fleetData.pools, ensureRows());
      })
      .catch(() => {
        if (
          generation === fleetAccessGeneration &&
          activeSection() === "settings"
        ) {
          renderNotice(
            "Couldn't load Fleet maintenance. Reload the page to try again.",
            "error",
          );
        }
      });
  }

  function closeFleetStream(retryDelay = 0) {
    clearTimeout(streamTimeout);
    fleetStream?.close();
    fleetStream = null;
    streamedFleet = null;
    nextStreamAttempt = Date.now() + retryDelay;
    alerts.setSseActive(false);
    activity.setSseActive(false);
    streamMode =
      retryDelay > 0 || signedOut || document.hidden
        ? "polling"
        : "reconnecting";
    renderStreamStatus();
  }

  function fleetEndpoint(): string {
    return fleetPeriod === "24h"
      ? "/v1/fleet"
      : `/v1/fleet?period=${fleetPeriod}`;
  }

  function changeFleetPeriod(next: FleetPeriod) {
    if (next === fleetPeriod) return;
    fleetPeriod = next;
    const href =
      route.section === "pools"
        ? dashboardHref({
            section: "pools",
            ...(route.poolId ? { poolId: route.poolId } : {}),
            period: next,
          })
        : dashboardHref({ section: "fleet", period: next });
    if (window.location.hash !== href) {
      window.location.hash = href;
    }
    closeFleetStream();
    lastFleetJson = null;
    if (currentSession) openFleetStream(currentSession, true);
    void poll(true);
  }

  function openFleetStream(session: Session, skipInitial = false) {
    if (
      fleetStream ||
      typeof EventSource === "undefined" ||
      Date.now() < nextStreamAttempt
    )
      return;
    const periodParam = fleetPeriod === "24h" ? "" : `&period=${fleetPeriod}`;
    const source = new EventSource(
      skipInitial
        ? `/v1/stream?dedupe=1&skipInitial=1${periodParam}`
        : `/v1/stream?dedupe=1${periodParam}`,
    );
    fleetStream = source;
    streamMode = "reconnecting";
    renderStreamStatus();
    alerts.setSseActive(true);
    activity.setSseActive(true);
    const markLive = () => {
      if (fleetStream !== source || streamMode === "sse") return;
      streamMode = "sse";
      renderStreamStatus();
    };
    const fallback = () => {
      if (fleetStream !== source) return;
      closeFleetStream(60_000);
      alerts.refresh();
      activity.refresh();
      void poll(true);
    };
    const watch = () => {
      clearTimeout(streamTimeout);
      streamTimeout = setTimeout(fallback, 22_000);
    };
    source.addEventListener("open", markLive);
    source.addEventListener("fleet", (event: MessageEvent<string>) => {
      if (fleetStream !== source) return;
      markLive();
      try {
        if (
          fleetData !== null &&
          event.data === lastFleetJson &&
          sameAccess(session, fleetData.access) &&
          sameAccess(currentSession, fleetData.access)
        ) {
          lastFleetUpdateAt = Date.now();
          streamedFleet = { data: fleetData, at: lastFleetUpdateAt };
          renderStreamStatus();
          watch();
          return;
        }
        const data = JSON.parse(event.data) as FleetResponse;
        if (
          !sameAccess(session, data.access) ||
          !sameAccess(currentSession, data.access)
        )
          return fallback();
        lastFleetJson = event.data;
        streamedFleet = { data, at: Date.now() };
        // Render live updates right away instead of waiting for the next 10s poll tick.
        renderFleet(data);
        jobsView?.refresh();
        watch();
      } catch {
        fallback();
      }
    });
    source.addEventListener("heartbeat", () => {
      if (fleetStream !== source) return;
      markLive();
      lastFleetUpdateAt = Date.now();
      if (streamedFleet) streamedFleet.at = lastFleetUpdateAt;
      else if (fleetData)
        streamedFleet = { data: fleetData, at: lastFleetUpdateAt };
      renderStreamStatus();
      watch();
    });
    source.addEventListener("activity", (event: MessageEvent<string>) => {
      if (fleetStream !== source) return;
      markLive();
      try {
        const update = JSON.parse(event.data) as {
          access: FleetAccess;
          activity: ActivityView[];
        };
        if (
          sameAccess(session, update.access) &&
          sameAccess(currentSession, update.access)
        )
          activity.receive(update);
      } catch {
        activity.refresh();
      }
      watch();
    });
    source.addEventListener("activity-unavailable", () => {
      if (fleetStream === source)
        activity.unavailable(
          "Live Activity updates are unavailable right now.",
        );
    });
    source.addEventListener("alerts", (event: MessageEvent<string>) => {
      if (fleetStream !== source) return;
      markLive();
      try {
        const update = JSON.parse(event.data) as AlertsPayload & {
          access?: FleetAccess;
        };
        if (
          update.access &&
          sameAccess(session, update.access) &&
          sameAccess(currentSession, update.access)
        ) {
          alerts.receive({
            alerts: update.alerts,
            ...(update.resolved !== undefined
              ? { resolved: update.resolved }
              : {}),
            ...(update.openCount !== undefined
              ? { openCount: update.openCount }
              : {}),
            ...(update.criticalOpenCount !== undefined
              ? { criticalOpenCount: update.criticalOpenCount }
              : {}),
            ...(update.counts !== undefined ? { counts: update.counts } : {}),
          });
        }
      } catch {
        alerts.refresh();
      }
      watch();
    });
    source.addEventListener("alerts-unavailable", () => {
      if (fleetStream === source)
        alerts.unavailable("Live Alert updates are unavailable right now.");
    });
    source.addEventListener("end", fallback);
    source.addEventListener("error", fallback);
    source.addEventListener("rollover", () => {
      if (
        fleetStream !== source ||
        document.hidden ||
        !sameAccess(currentSession, session)
      )
        return;
      closeFleetStream();
      openFleetStream(session, true);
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
    editorOpenSeq++;
    creationOpenSeq++;
    runnerTableStates.clear();
    poolEditors.clear();
    poolCreation.clear();
  }

  /** Close the settings and admin views when the account changes or signs out, not on a failed poll. */
  function resetAccountViews() {
    currentSession = null;
    alerts.setSession(null);
    maintenanceView?.clear();
    deletingPools.clear();
    poolPowerChanges.clear();
    poolActionStatus.clear();
    resetRouteViews();
    resetQueries();
    closeFleetStream();
    lastFleetJson = null;
    capacityLoadingGeneration = -1;
    capacityLoadedGeneration = -1;
    usageShownGeneration = -1;
    usageShownPools = "";
    historyShownPools = "";
    historyShownUsage = false;
    lastRenderedSection = null;
    runnerDetailBundle?.actions.reset();
    fleetCapacityView?.hide();
    historyView?.hide();
    usageView?.hide();
    alerts.hide();
    activity.hide();
    jobsView?.hide();
    jobsData = undefined;
    releasesView?.hide();
    historyPools = "";
    historyChoicesState = null;
  }

  function renderIdentity() {
    if (!currentSession || signedOut) {
      identity.hidden = true;
      accountName.replaceChildren();
      accountRole.replaceChildren();
      return;
    }
    accountName.textContent = currentSession.login;
    accountRole.textContent = currentSession.scopes
      ? "Custom access"
      : roleLabels[currentSession.role];
    identity.hidden = false;
  }

  /** Clear the fleet display. The account's access is kept, so a failed poll doesn't reset its editors. */
  function clearFleet() {
    maintenanceView?.clear();
    renderIdentity();
    if (detail.open) detail.close();
    detailKey = null;
    runnerDetailBundle?.actions.clear();
    detailHeading.textContent = "Runner details";
    if (detailMounted) {
      detailContent.render(null);
      detailMounted = false;
    }
    completeCoverage = false;
    rows = [];
    rowsForFleetData = null;
    fleet.hidden = true;
    fleetData = null;
    lastFleetJson = null;
    lastFleetUpdateAt = null;
    if (totalsMounted) {
      totals.render(null);
      totalsMounted = false;
      lastTotalsData = null;
    }
    renderCommandStrip();
    historyView?.setFleet(null);
    renderStreamStatus();
    renderPage();
  }

  function showSignedOut() {
    resetAccountViews();
    displayedAccess = null;
    signedOut = true;
    clearFleet();
    refresh.hidden = true;
    shortcutsTrigger.hidden = true;
    if (shortcutsDialog.open) shortcutsDialog.close();
    signIn.hidden = false;
    renderNotice();
  }

  function openEditorDialog(
    scope: string,
    session: Session,
    loadMount: () => Promise<
      (dialog: HTMLDialogElement, onDismiss: () => void) => DialogControls
    >,
    errorMessage: string,
  ) {
    const generation = fleetAccessGeneration;
    const seq = ++editorOpenSeq;
    void loadMount()
      .then((mount) => {
        if (
          seq !== editorOpenSeq ||
          generation !== fleetAccessGeneration ||
          !sameAccess(currentSession, session)
        )
          return;
        if (currentScopes().editorScope !== scope) return;
        poolEditors.open(scope, mount);
      })
      .catch(() => {
        if (seq === editorOpenSeq && generation === fleetAccessGeneration)
          renderNotice(errorMessage, "error");
      });
  }

  function openCreationDialog(session: Session) {
    const generation = fleetAccessGeneration;
    const seq = ++creationOpenSeq;
    void loadPoolCreation()
      .then(({ openPoolCreation }) => {
        if (
          seq !== creationOpenSeq ||
          generation !== fleetAccessGeneration ||
          !sameAccess(currentSession, session)
        )
          return;
        if (currentScopes().creationScope !== "setup") return;
        poolCreation.open("setup", (dialog, onDismiss) =>
          openPoolCreation(
            dialog,
            session,
            (createdId) => {
              void poll(true).then(() => {
                if (createdId && currentSession)
                  window.location.hash = dashboardHref({
                    section: "pools",
                    poolId: createdId,
                  });
              });
            },
            onDismiss,
            dialogOptions,
          ),
        );
      })
      .catch(() => {
        if (seq === creationOpenSeq && generation === fleetAccessGeneration) {
          autoOpenedSetup = false;
          renderNotice(
            "Could not load pool setup. Reload the page to retry.",
            "error",
          );
        }
      });
  }

  function openSettingsDialog(pool: Pool, session: Session, scope: string) {
    let livePoolName = pool.name;
    openEditorDialog(
      scope,
      session,
      async () => {
        const { openPoolSettings } = await loadPoolSettings();
        return (dialog, onDismiss) =>
          openPoolSettings(
            dialog,
            pool.id,
            session,
            () => {
              void poll(true);
            },
            onDismiss,
            {
              poolName: livePoolName,
              power: {
                subscribe: (listener) => {
                  powerListeners.add(listener);
                  return () => {
                    powerListeners.delete(listener);
                  };
                },
                snapshot: () => {
                  const livePool = fleetData?.pools.find(
                    (entry) => entry.id === pool.id,
                  );
                  if (livePool) livePoolName = livePool.name;
                  return {
                    poolName: livePool?.name ?? livePoolName,
                    power: livePool?.power,
                    change: poolPowerChanges.get(pool.id),
                    gates: runnerActionGates,
                  };
                },
                toggle: (target, off, revision) =>
                  changePower(target, off, revision, session),
              },
            },
          );
      },
      "Could not load pool settings. Reload the page to retry.",
    );
  }

  function openConfigurationDialog(
    pool: Pool,
    session: Session,
    scope: string,
  ) {
    openEditorDialog(
      scope,
      session,
      async () => {
        const { openPoolConfiguration } = await loadPoolConfiguration();
        return (dialog, onDismiss) =>
          openPoolConfiguration(
            dialog,
            pool.id,
            session,
            () => {
              void poll(true);
            },
            onDismiss,
          );
      },
      "Could not load pool configuration. Reload the page to retry.",
    );
  }

  function poolPowerControls(
    session: Session | null,
    data: FleetResponse,
  ): PowerControls {
    return {
      changes: poolPowerChanges,
      allowed: (off, id) =>
        !!session &&
        poolCapabilities(session, id).includes(
          off ? "start-pool" : "stop-pool",
        ),
      change: (target, off, revision) => {
        if (session) void changePower(target, off, revision, session);
      },
      gates: data.runnerActions,
    };
  }

  function selectPoolRunners(state: PoolState) {
    const pool = visiblePool();
    if (!pool || !currentSession) return;
    runnerTableStates.set(pool.id, {
      ...initialRunnerTableState,
      filter: {
        ...initialRunnerTableState.filter,
        quickStatus: `pool-${state}`,
      },
    });
    renderRunnerTable();
    fleet.scrollIntoView({ block: "start" });
    document.getElementById("worker-search")?.focus({ preventScroll: true });
  }

  function renderPools() {
    const session = currentSession;
    const data = fleetData;
    const pool = visiblePool();
    if (!session || !data || !pool) {
      if (poolsMounted) {
        pools.render(null);
        poolsMounted = false;
      }
      return;
    }
    const caps = poolCapabilities(session, pool.id);
    poolsMounted = true;
    const jobs =
      !jobsUnavailable && jobsData && sameAccess(session, jobsData.access)
        ? jobsData
        : undefined;
    pools.render(
      <PoolsPanel
        pool={pool}
        writesEnabled={data.runnerActions?.writesEnabled}
        key={fleetAccessGeneration}
        jobs={jobs}
        queueSummary={
          jobs?.queueReadable === false && pool.routingBackend !== "github"
            ? undefined
            : jobs?.pools.find((summary) => summary.poolId === pool.id)
        }
        onRunnerFilter={selectPoolRunners}
        period={fleetPeriod}
        onPeriodChange={changeFleetPeriod}
        status={poolActionStatus.get(pool.id) ?? ""}
        actions={{
          deleting: deletingPools,
          power: poolPowerControls(session, data),
          settings: caps.includes("view-policy")
            ? (pool) => openSettingsDialog(pool, session, pool.id)
            : undefined,
          configure:
            caps.includes("set-runner-resources") ||
            caps.includes("set-runner-name-pattern")
              ? (pool) => openConfigurationDialog(pool, session, pool.id)
              : undefined,
          remove:
            data.poolArchiveEnabled && caps.includes("delete-pool")
              ? (pool) => void removePool(pool, session)
              : undefined,
        }}
      />,
    );
  }

  function visiblePool(): Pool | undefined {
    if (route.section !== "pools" || route.poolId === undefined)
      return undefined;
    const id = route.poolId;
    return fleetData?.pools.find((pool) => pool.id === id);
  }

  async function applyScaleToZeroScaling(
    pool: Pool,
    session: Session,
  ): Promise<string> {
    if (!sameAccess(currentSession, session))
      return "Session changed. Refresh and try again.";
    try {
      const currentRes = await read(
        `/v1/pools/${encodeURIComponent(pool.id)}/settings`,
      );
      if (!currentRes.ok) return "Could not read current pool settings.";
      const { settings } = (await currentRes.json()) as {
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
      if (ceiling < 1)
        return "Set a maximum runners limit of at least 1 in Pool settings first.";
      const busyTarget = Math.min(
        ceiling,
        Math.max(
          1,
          settings.scaling?.busyTarget ??
            settings.scaling?.fixedCount ??
            Math.min(ceiling, 2),
        ),
      );
      const res = await send(
        `/v1/pools/${encodeURIComponent(pool.id)}/scaling-policy`,
        session,
        "PUT",
        {
          revision: settings.policyRevision,
          policy: {
            mode: "queue",
            busyTarget,
            poolIdleMinutes: 2,
            shutdownQuietMinutes: settings.scaling?.shutdownQuietMinutes ?? 10,
            runnerRefreshMinutes:
              settings.scaling?.runnerRefreshMinutes ?? null,
          },
        },
      );
      if (res.ok) {
        void poll(true);
        void queries.invalidateQueries({ queryKey: ["savings"] });
        return `Saved scale-to-zero when idle (up to ${busyTarget} ${busyTarget === 1 ? "runner" : "runners"}, after 2 min idle) for ${pool.name}.`;
      }
      if (res.status === 409)
        return "Pool settings changed while saving. Try again.";
      const problem = (await res.json().catch(() => null)) as {
        message?: string;
      } | null;
      if (problem?.message) return problem.message;
      return "Couldn't save scaling settings. Open Adjust scaling to review.";
    } catch {
      return "MagicKites didn't respond. Try saving again.";
    }
  }

  let autoOpenedSetup = false;

  function renderPage(focus = false) {
    const session = currentSession;
    const data = fleetData;
    const section = activeSection();
    const pool = visiblePool();
    const poolId = route.section === "pools" ? route.poolId : undefined;
    const canCreate =
      session?.capabilities.installation.includes("create-pool") ?? false;
    const title =
      pool?.name ??
      (section === "pools" && poolId
        ? "Pool"
        : dashboardSections.find(({ id }) => id === section)?.label) ??
      "Fleet";
    if (heading.textContent !== title) {
      heading.textContent = title;
      document.title = `${title} · MagicKites`;
    }
    const canSeeUsage = hasUsageAccess(session);
    const manageUsers =
      session?.capabilities.installation.includes("manage-users") ?? false;
    if (section === "history") {
      const analyticsTab =
        route.section === "history" ? (route.tab ?? "overview") : "overview";
      if (historyView) {
        if (session) syncHistoryPools(session);
        historyView.setFleet(data);
        if (route.section === "history")
          historyView.setTab(analyticsTab, route.poolId, route.period);
        historyView.setActive(true);
      } else ensureHistory();
    } else {
      historyView?.setActive(false);
    }
    if (section === "usage" && session && canSeeUsage) {
      const usageTab =
        route.section === "usage" ? (route.tab ?? "overview") : "overview";
      if (usageView) {
        syncUsagePools(session);
        usageView.setTab(usageTab);
        usageView.setActive(true);
      } else {
        ensureUsage();
      }
    } else {
      usageView?.setActive(false);
    }
    // Keep alerts live across all sections so the nav badge and command strip stay current.
    if (section && data) {
      alerts.activate();
      alerts.setVisible(section === "activity");
    } else {
      alerts.hide();
    }
    activity.setEvent(route.section === "activity" ? route.event : undefined);
    if (section === "activity" && activityElement.hidden) activity.show();
    else if (section !== "activity") activity.hide();
    if (section === "releases" && session) {
      if (releasesView) releasesView.show(session);
      else ensureReleases();
    }
    if (
      section &&
      session &&
      (section === "jobs" ||
        section === "pools" ||
        section === "fleet" ||
        section === "history") &&
      document.getElementById("jobs")
    ) {
      if (jobsView) {
        jobsView.setSession(session);
        if (section === "jobs")
          jobsView.setRoute(
            route.section === "jobs" ? route : { section: "jobs" },
          );
        jobsView.activate();
        jobsView.setVisible(section === "jobs");
      } else {
        ensureJobs(section === "jobs");
      }
    } else if (jobsView) {
      jobsView.setVisible(false);
    }
    navigation.hidden = !section;
    const runnerId = route.section === "runners" ? route.runnerId : undefined;
    const navKey = section
      ? `${section}\0${poolId ?? ""}\0${runnerId ?? ""}\0${canCreate ? 1 : 0}\0${canSeeUsage ? 1 : 0}\0${manageUsers}`
      : "";
    if (navKey !== lastNavKey) {
      lastNavKey = navKey;
      navigationRoot.render(
        section ? (
          <DashboardNav
            manageUsers={manageUsers}
            route={route}
            canCreate={canCreate}
            canSeeUsage={canSeeUsage}
          />
        ) : null,
      );
    }
    for (const slot of sectionSlots) {
      slot.hidden =
        !section ||
        slot.dataset.dashboardSection !== section ||
        (section === "pools" && !pool);
    }
    const showTotals =
      section === "fleet" && data !== null && data.pools.length > 0;
    if (showTotals) {
      if (
        !totalsMounted ||
        lastTotalsData !== data.totals ||
        lastTotalsPeriod !== fleetPeriod
      ) {
        totals.render(
          <FleetTotals
            values={data.totals}
            period={fleetPeriod}
            onPeriodChange={changeFleetPeriod}
          />,
        );
        totalsMounted = true;
        lastTotalsData = data.totals;
        lastTotalsPeriod = fleetPeriod;
      }
    } else if (totalsMounted) {
      totals.render(null);
      totalsMounted = false;
      lastTotalsData = null;
    }
    const canViewPolicy =
      session?.capabilities.pool.includes("view-policy") ?? false;
    const canViewSettings = (pool: Pool) =>
      !!session && poolCapabilities(session, pool.id).includes("view-policy");
    const canEditScaling =
      session?.capabilities.pool.includes("edit-scaling-policy") ?? false;
    const canEditConfig = session
      ? session.capabilities.pool.includes("set-runner-resources") ||
        session.capabilities.pool.includes("set-runner-name-pattern")
      : false;
    const powerControls = data ? poolPowerControls(session, data) : undefined;
    let lead: ReactNode = null;
    if ((section === "usage" || section === "savings") && !canSeeUsage)
      lead = <p>This account doesn’t have access to costs.</p>;
    else if (section === "savings" && data && session) {
      lead = (
        <Suspense fallback={<p role="status">Loading savings…</p>}>
          <Savings
            pools={data.pools.filter((pool) =>
              poolCapabilities(session, pool.id).includes("view-usage"),
            )}
            capabilities={(pool) => poolCapabilities(session, pool.id)}
            openSettings={
              canViewPolicy
                ? (target) => openSettingsDialog(target, session, "savings")
                : undefined
            }
            openConfiguration={
              canEditConfig
                ? (target) =>
                    openConfigurationDialog(target, session, "savings")
                : undefined
            }
            applyScaleToZero={
              canEditScaling
                ? (target) => applyScaleToZeroScaling(target, session)
                : undefined
            }
          />
        </Suspense>
      );
    } else if (section === "fleet" && data) {
      const fleetRows = ensureRows();
      lead = (
        <>
          <FleetAttention
            data={data}
            canCreate={canCreate}
            canSeeUsage={canSeeUsage}
          />
          {data.pools.length > 0 && fleetRows.length === 0 && (
            <PoolDirectory
              pools={data.pools}
              canViewSettings={canViewSettings}
              title="Pools (scaled to zero)"
              queueSummaries={poolQueueSummaries()}
              period={fleetPeriod}
              onPeriodChange={changeFleetPeriod}
              power={powerControls}
              settings={
                canViewPolicy && session
                  ? (target) => openSettingsDialog(target, session, "fleet")
                  : undefined
              }
            />
          )}
        </>
      );
    } else if (section === "pools" && data && !pool) {
      lead = poolId ? (
        <PoolUnavailable status={poolActionStatus.get(poolId) ?? ""} />
      ) : (
        <PoolDirectory
          pools={data.pools}
          canViewSettings={canViewSettings}
          title="Runner pools"
          canCreate={canCreate}
          queueSummaries={poolQueueSummaries()}
          period={fleetPeriod}
          onPeriodChange={changeFleetPeriod}
          power={powerControls}
          settings={
            canViewPolicy && session
              ? (target) => openSettingsDialog(target, session, "pools")
              : undefined
          }
        />
      );
    } else if (section === "users" && session) {
      lead = manageUsers ? (
        <Suspense fallback={<p role="status">Loading users…</p>}>
          <Users
            key={session.githubUserId}
            session={session}
            pools={data?.pools ?? []}
          />
        </Suspense>
      ) : (
        <p>Only installation administrators can manage users.</p>
      );
    } else if (section === "setup" && session) {
      const create = canCreate ? () => openCreationDialog(session) : undefined;
      lead = <SetupPage create={create} />;
      if (create && !autoOpenedSetup) {
        autoOpenedSetup = true;
        create();
      }
    } else if (section === "settings" && session && canViewPolicy) {
      const admin = isInstallationAdmin(session);
      const visible = data?.pools.filter(canViewSettings) ?? [];
      lead = (
        <>
          {admin && (
            <Suspense fallback={<p>Loading API usage…</p>}>
              <ApiUsage key={session.githubUserId} />
            </Suspense>
          )}
          {admin && data && (
            <Suspense fallback={<p>Loading GitHub App settings…</p>}>
              <GitHubApp key={session.githubUserId} session={session} />
            </Suspense>
          )}
          {data && (
            <PoolDirectory
              pools={visible}
              power={powerControls}
              settings={(target) =>
                openSettingsDialog(target, session, "settings")
              }
            />
          )}
          {data ? (
            <CapacityLimits
              data={data}
              pools={visible}
              selected={
                route.section === "settings" ? route.limitPool : undefined
              }
              editable={session.capabilities.installation.includes(
                "set-application-quota",
              )}
            />
          ) : (
            <p role="status">
              Limits are unavailable until fleet status loads.
            </p>
          )}
        </>
      );
    }
    if (section !== "setup") autoOpenedSetup = false;
    intro.hidden = lead === null;
    if (lead !== null) {
      introRoot.render(lead);
      introMounted = true;
    } else if (introMounted) {
      introRoot.render(null);
      introMounted = false;
    }
    if (section === "settings" && session) {
      if (
        lastRenderedSection !== "settings" ||
        capacityLoadedGeneration !== fleetAccessGeneration
      ) {
        loadFleetCapacity(session);
      }
      if (data) {
        if (maintenanceView)
          maintenanceView.update(session, data.pools, ensureRows());
        else ensureMaintenance();
      }
    }
    lastRenderedSection = section;
    renderPools();

    renderRunnerTable();
    if (section !== "settings" && maintenanceDialog.open)
      maintenanceDialog.close();
    const { creationScope, editorScope } = currentScopes();
    poolCreation.suspendOutside(creationScope);
    poolEditors.suspendOutside(editorScope);
    // A restored modal records this page's heading as its return focus.
    if (focus && section && !document.querySelector("dialog[open]"))
      heading.focus();
    poolCreation.show(creationScope);
    poolEditors.show(editorScope);
    notifyPowerListeners();
  }

  function renderRunnerTable() {
    const data = fleetData;
    const pool = visiblePool();
    const showRunners =
      data !== null &&
      data.pools.length > 0 &&
      (route.section === "fleet" ||
        route.section === "runners" ||
        pool !== undefined);
    fleet.hidden = !showRunners;
    if (!showRunners) {
      if (tableMounted) {
        table.render(null);
        tableMounted = false;
      }
      return;
    }
    const poolId = pool?.id;
    const generation = fleetAccessGeneration;
    const currentRows = ensureRows();
    tableMounted = true;
    table.render(
      <RunnerTable
        key={`${generation}\0${poolId ?? ""}`}
        pools={pool ? [pool] : data.pools}
        rows={
          pool
            ? currentRows.filter((row) => row.pool.id === pool.id)
            : currentRows
        }
        completeCoverage={pool ? pool.status === "observed" : completeCoverage}
        open={openRunner}
        state={runnerTableStates.get(poolId) ?? initialRunnerTableState}
        onChange={(state) => {
          if (generation !== fleetAccessGeneration) return;
          runnerTableStates.set(poolId, state);
          renderRunnerTable();
        }}
      />,
    );
  }

  function loadFleetCapacity(session: Session) {
    const generation = fleetAccessGeneration;
    if (capacityLoadingGeneration === generation) return;
    capacityLoadingGeneration = generation;
    void loadFleetCapacityView()
      .then((view) => {
        if (
          generation !== fleetAccessGeneration ||
          !sameAccess(currentSession, session)
        )
          return;
        capacityLoadedGeneration = generation;
        return view.update(session);
      })
      .catch(() => {
        if (
          generation === fleetAccessGeneration &&
          activeSection() === "settings"
        ) {
          renderNotice(
            "Could not load Fleet capacity. Reload the page to retry.",
            "error",
          );
        }
      })
      .finally(() => {
        if (capacityLoadingGeneration === generation)
          capacityLoadingGeneration = -1;
      });
  }

  async function changePower(
    pool: PoolPowerTarget,
    off: boolean,
    revision: number,
    session: Session,
  ): Promise<boolean> {
    if (
      !sameAccess(currentSession, session) ||
      poolPowerChanges.get(pool.id)?.pending
    )
      return false;
    if (
      !off &&
      !window.confirm(
        `Turn pool ${pool.name} off? MagicKites will let running jobs finish, then shut down the runners.`,
      )
    )
      return false;
    const change = {
      pending: true,
      message: `Turning pool ${off ? "on" : "off"}…`,
    };
    poolPowerChanges.set(pool.id, change);
    renderPage();
    let shouldReload = false;
    try {
      const response = await send(
        `/v1/pools/${encodeURIComponent(pool.id)}/power`,
        session,
        "PUT",
        { off: !off, revision },
      );
      shouldReload = response.ok || response.status === 409;
      change.message = await powerChangeMessage(response, off);
    } catch {
      change.message =
        "MagicKites didn't confirm the power change. Check the current pool status before trying again.";
    } finally {
      if (poolPowerChanges.get(pool.id) === change) {
        change.pending = false;
        renderPage();
        void poll(true);
        activity.refresh();
      }
    }
    return shouldReload;
  }

  async function removePool(pool: Pool, session: Session) {
    if (
      !sameAccess(currentSession, session) ||
      deletingPools.has(pool.id) ||
      !window.confirm(
        `Remove empty pool ${pool.name} from management? Its history is kept.`,
      )
    )
      return;
    deletingPools.add(pool.id);
    poolActionStatus.set(pool.id, "Deleting pool…");
    renderPools();
    try {
      const response = await send(
        `/v1/pools/${encodeURIComponent(pool.id)}`,
        session,
        "DELETE",
        { revision: pool.revision },
      );
      if (!sameAccess(currentSession, session)) return;
      if (response.status === 204) {
        poolActionStatus.set(pool.id, `Pool ${pool.name} was deleted.`);
        renderPools();
        await poll(true);
        return;
      }
      poolActionStatus.set(
        pool.id,
        response.status === 409
          ? "The pool changed or still has work in progress. Review it before trying again."
          : "The pool could not be deleted.",
      );
    } catch {
      if (sameAccess(currentSession, session))
        poolActionStatus.set(
          pool.id,
          "MagicKites didn't respond. Refresh before trying again.",
        );
    } finally {
      if (sameAccess(currentSession, session)) {
        deletingPools.delete(pool.id);
        renderPools();
      }
    }
  }

  function openRunner(row: ContainerRow) {
    const latest =
      ensureRows().find((container) => container.key === row.key) ?? row;
    detailKey = latest.key;
    detailHeading.textContent = latest.worker;
    if (runnerDetailBundle) {
      renderDetail(latest);
    } else {
      detailMounted = true;
      detailContent.render(<p role="status">Loading runner details…</p>);
      const key = row.key;
      const generation = fleetAccessGeneration;
      void loadRunnerDetail()
        .then(() => {
          if (
            generation !== fleetAccessGeneration ||
            !detail.open ||
            detailKey !== key
          )
            return;
          const latest = ensureRows().find(
            (container) => container.key === key,
          );
          if (latest) renderDetail(latest);
        })
        .catch(() => {
          if (
            generation === fleetAccessGeneration &&
            detail.open &&
            detailKey === key
          ) {
            detailMounted = true;
            detailContent.render(
              <p role="alert">
                Could not load runner details. Close and try again.
              </p>,
            );
          }
        });
    }
    detail.showModal();
  }

  function restoreRowFocus(key: string) {
    const row = [
      ...document.querySelectorAll<HTMLTableRowElement>(
        "#containers tr[data-row-key]",
      ),
    ].find((element) => element.dataset.rowKey === key);
    const control = row?.querySelector<HTMLElement>(".worker-button");
    if (control) control.focus({ preventScroll: true });
    else
      document.getElementById("worker-search")?.focus({ preventScroll: true });
  }

  function renderDetail(row: ContainerRow) {
    if (!runnerDetailBundle) return;
    const { RunnerDetail, actions } = runnerDetailBundle;
    actions.update(row, currentSession, runnerActionGates);
    detailHeading.textContent = row.worker;
    detailMounted = true;
    detailContent.render(
      <RunnerDetail
        key={row.key}
        row={row}
        liveJob={findLiveJobForRow(row)}
        viewLogs={
          !!currentSession &&
          poolCapabilities(currentSession, row.pool.id).includes("view-logs")
        }
      />,
    );
  }

  function renderFleet(data: FleetResponse) {
    const hadFleet = fleetData !== null;
    runnerActionGates = data.runnerActions;
    completeCoverage = data.totals.observedPools === data.totals.totalPools;
    fleetData = data;
    rowsForFleetData = null;
    lastFleetUpdateAt = Date.now();
    poolEditors.retain(
      new Set([
        ...data.pools.map(({ id }) => id),
        "fleet",
        "pools",
        "savings",
        "settings",
      ]),
    );
    renderCommandStrip();
    historyView?.setFleet(data);
    renderStreamStatus();

    const section = activeSection();
    if (
      !hadFleet ||
      section !== lastRenderedSection ||
      (section !== null && fleetLiveSections.has(section))
    ) {
      renderPage();
    } else if (section !== null) {
      alerts.activate();
      alerts.setVisible(section === "activity");
      notifyPowerListeners();
    } else {
      notifyPowerListeners();
    }

    if (detail.open && detailKey) {
      const row = ensureRows().find((container) => container.key === detailKey);
      if (row) renderDetail(row);
      else {
        detail.close();
        if (detailMounted) {
          detailContent.render(null);
          detailMounted = false;
        }
        detailHeading.textContent = "Runner details";
      }
    }
  }

  function schedule(delay: number) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      void poll();
    }, delay);
  }

  async function poll(force = false) {
    if (document.hidden || signedOut) return;
    if (inFlight) {
      if (!force) return;
      // Clicking Refresh while a Fleet request is already in flight aborts and restarts it.
      forceNextPoll = true;
      const previous = inFlight;
      inFlight = null;
      previous.abort();
    } else if (force) {
      forceNextPoll = true;
    }
    const forceFleet = forceNextPoll;
    forceNextPoll = false;
    clearTimeout(timer);
    const controller = new AbortController();
    inFlight = controller;
    refresh.setAttribute("aria-busy", "true");
    let accountLoaded = false;
    let shouldScheduleRetry = true;
    let overrideNextDelay: number | null = null;

    try {
      // On cold boot or forced refresh, fetch session and fleet in parallel to cut an entire roundtrip.
      const readOpts = forceFleet ? { fresh: true } : undefined;
      const useStreamed =
        !forceFleet && streamedFleet && Date.now() - streamedFleet.at < 15_000;
      const fleetPromise = useStreamed
        ? null
        : read(fleetEndpoint(), controller.signal, readOpts);
      fleetPromise?.catch(() => {});
      const sessionResponse = await read(
        "/v1/session",
        controller.signal,
        readOpts,
      );
      if (controller.signal.aborted) return;
      if (sessionResponse.status === 401 || sessionResponse.status === 403) {
        controller.abort();
        showSignedOut();
        return;
      }
      if (!sessionResponse.ok) {
        const body = await parseErrorBody(sessionResponse);
        throw new ManagerRequestError(
          "http",
          "/v1/session",
          sessionResponse.status,
          body.reason,
          parseRetryAfterSeconds(sessionResponse.headers.get("Retry-After")),
        );
      }
      let session: Session;
      try {
        const parsed = (await sessionResponse.json()) as unknown;
        if (
          !parsed ||
          typeof parsed !== "object" ||
          Array.isArray(parsed) ||
          typeof (parsed as Session).login !== "string"
        ) {
          throw new SyntaxError("Malformed session payload");
        }
        session = parsed as Session;
      } catch (parseError) {
        console.error(
          "[MagicKites] Failed to parse /v1/session response:",
          parseError,
        );
        throw new ManagerRequestError(
          "parse",
          "/v1/session",
          sessionResponse.status,
        );
      }
      if (controller.signal.aborted) return;
      signIn.hidden = true;
      accountLoaded = true;
      const previous = currentSession;
      const scopeChanged =
        (previous !== null && !sameAccess(previous, session)) ||
        (displayedAccess !== null && !sameAccess(displayedAccess, session));
      const grantsChanged =
        previous !== null &&
        (previous.role !== session.role ||
          JSON.stringify(previous.scopes) !== JSON.stringify(session.scopes) ||
          !sameCapabilities(
            previous.capabilities.pool,
            session.capabilities.pool,
          ) ||
          !sameCapabilities(
            previous.capabilities.installation,
            session.capabilities.installation,
          ));
      if (scopeChanged || grantsChanged) {
        resetAccountViews();
        displayedAccess = null;
        clearFleet();
        renderNotice("Loading runners…", "loading");
      } else if (previous === null) {
        renderNotice("Loading runners…", "loading");
      }
      // Set after any reset, so the first render's pool cards offer Settings.
      currentSession = session;
      alerts.setSession(session);
      const destination = takeDashboardDestination(window);
      if (destination) {
        window.history.replaceState(window.history.state, "", destination);
        route = parseDashboardRoute(destination);
      }
      renderIdentity();
      refresh.hidden = false;
      shortcutsTrigger.hidden = false;
      if (previous === null || scopeChanged || grantsChanged || destination) {
        renderPage();
      }

      let data: FleetResponse;
      if (useStreamed && streamedFleet) {
        data = streamedFleet.data;
      } else {
        const response = await (fleetPromise ??
          read(fleetEndpoint(), controller.signal, readOpts));
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403) {
          showSignedOut();
          return;
        }
        if (!response.ok) {
          const body = await parseErrorBody(response);
          throw new ManagerRequestError(
            "http",
            "/v1/fleet",
            response.status,
            body.reason,
            parseRetryAfterSeconds(response.headers.get("Retry-After")),
          );
        }
        const text = await response.text();
        try {
          const parsed = JSON.parse(text) as unknown;
          if (
            !parsed ||
            typeof parsed !== "object" ||
            Array.isArray(parsed) ||
            !Array.isArray((parsed as FleetResponse).pools) ||
            !(parsed as FleetResponse).totals ||
            !(parsed as FleetResponse).access
          ) {
            throw new SyntaxError("Malformed fleet payload");
          }
          data = parsed as FleetResponse;
        } catch (parseError) {
          console.error(
            "[MagicKites] Failed to parse /v1/fleet response:",
            parseError,
          );
          throw new ManagerRequestError("parse", "/v1/fleet", response.status);
        }
        lastFleetJson = text;
        // The direct response supersedes any stream snapshot received while this request ran.
        streamedFleet = null;
      }
      if (controller.signal.aborted) return;
      if (!sameAccess(session, data.access)) {
        displayedAccess = null;
        resetRouteViews();
        resetQueries();
        // The chart belongs to the old access: hide it, and fetch it again on the next matching poll.
        fleetCapacityView?.hide();
        capacityLoadedGeneration = -1;
        historyView?.hide();
        usageView?.hide();
        usageShownGeneration = -1;
        usageShownPools = "";
        historyShownPools = "";
        historyShownUsage = false;
        alerts.hide();
        activity.hide();
        jobsView?.hide();
        jobsData = undefined;
        releasesView?.hide();
        historyPools = "";
        historyChoicesState = null;
        clearFleet();
        renderNotice("Updating fleet access…", "loading");
        forceNextPoll = true;
        overrideNextDelay = 0;
        return;
      }
      // Refresh the history choices before rendering so a cold boot on #/history or #/usage has them immediately.
      const historyChoices = [
        ...data.pools.map(({ id, name }) => ({ id, name })),
        ...(data.archivedPools ?? [])
          .filter((id) => !data.pools.some((pool) => pool.id === id))
          .map((id) => ({ id, name: `${id} (archived)` })),
      ];
      const poolKey = JSON.stringify(historyChoices);
      const poolsChanged = poolKey !== historyPools;
      if (poolsChanged) {
        if (historyPools) alerts.refresh();
        historyPools = poolKey;
        historyChoicesState = historyChoices;
      }
      displayedAccess = data.access;
      try {
        if (data !== fleetData || destination) {
          renderFleet(data);
        } else {
          lastFleetUpdateAt = Date.now();
          renderStreamStatus();
        }
      } catch (renderError) {
        console.error(
          "[MagicKites] Failed to render fleet snapshot:",
          renderError,
        );
        throw new ManagerRequestError("render", "/v1/fleet");
      }
      consecutive503s = 0;
      if (poolsChanged) {
        syncHistoryPools(session);
        syncUsagePools(session);
      }
      // After a fresh HTTP fleet read, tell SSE to skip the redundant initial fleet frame.
      openFleetStream(session, !useStreamed);
      renderIdentity();
      const authNotice = describeFleetAuthNotice(data.pools);
      if (authNotice) {
        renderNotice(authNotice, "error");
      } else if (data.pools.some((pool) => Boolean(pool.observationStale))) {
        renderNotice(
          "Showing last known runner status while live updates refresh.",
          "warning",
        );
      } else if (data.totals.observedPools < data.totals.totalPools) {
        renderNotice(
          data.totals.observedPools === 0
            ? "No pools could be checked right now."
            : "Some pools couldn't be checked, so totals may be incomplete.",
          "warning",
        );
      } else renderNotice();
    } catch (error) {
      if (controller.signal.aborted) return;
      if (fleetStream) closeFleetStream(60_000);
      const classified =
        error instanceof ManagerRequestError
          ? error
          : classifyTransportError(
              error,
              accountLoaded ? "/v1/fleet" : "/v1/session",
              controller.signal,
            );
      const info: FleetLoadErrorInfo = {
        kind: classified.kind,
        target:
          classified.endpoint === "/v1/session" || !accountLoaded
            ? "session"
            : "fleet",
        ...(classified.status !== undefined
          ? { status: classified.status }
          : {}),
        ...(classified.reason !== undefined
          ? { reason: classified.reason }
          : {}),
        hasExistingFleet: fleetData !== null,
        ...(classified.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: classified.retryAfterSeconds }
          : {}),
      };
      const noticeInfo = describeFleetLoadError(info);
      // Keep the last known fleet rendered during transient blips instead of wiping the screen blank.
      if (!fleetData) clearFleet();
      renderNotice(noticeInfo.message, noticeInfo.tone);
      if (!noticeInfo.retry) {
        shouldScheduleRetry = false;
      } else if (info.status === 503) {
        consecutive503s++;
        const baseBackoff = options?.retryDelayMs ?? 5_000;
        const backoff = Math.min(
          baseBackoff * 2 ** Math.min(consecutive503s - 1, 3),
          Math.max(baseBackoff, 30_000),
        );
        const retryAfterMs =
          info.retryAfterSeconds !== undefined
            ? info.retryAfterSeconds * 1_000
            : 0;
        overrideNextDelay = Math.max(backoff, retryAfterMs);
      }
    } finally {
      if (inFlight !== controller) return;
      inFlight = null;
      refresh.hidden = signedOut;
      shortcutsTrigger.hidden = signedOut;
      refresh.removeAttribute("aria-busy");
      if (!shouldScheduleRetry) return;
      const refreshNow = forceNextPoll || controller.signal.aborted;
      // When SSE is healthy, check session/access on a slower cadence instead of polling every 10s.
      const nextDelay = refreshNow
        ? 0
        : overrideNextDelay !== null
          ? overrideNextDelay
          : fleetStream && (streamedFleet || streamMode === "sse")
            ? 60_000
            : retryDelayMs;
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
    if (detailMounted) {
      detailContent.render(null);
      detailMounted = false;
    }
    runnerDetailBundle?.actions.clear();
    if (!fleet.hidden && detailKey) restoreRowFocus(detailKey);
    detailKey = null;
  });
  const onHashChange = () => {
    // Following an invite in this tab can be a fragment-only navigation.
    if (isInvite(window.location.hash)) return window.location.reload();
    const previousSection = route.section;
    const previousPeriod = fleetPeriod;
    editorOpenSeq++;
    creationOpenSeq++;
    route = parseDashboardRoute(canonicalizeLocationHash());
    if (route.section === "fleet" || route.section === "pools") {
      fleetPeriod = route.period ?? "24h";
    }
    if (detail.open) {
      detailKey = null;
      detail.close();
    }
    const intraUsageTab =
      previousSection === "usage" && route.section === "usage";
    const intraHistoryTab =
      previousSection === "history" && route.section === "history";
    renderPage(!(intraUsageTab || intraHistoryTab));
    if (fleetPeriod !== previousPeriod && currentSession) {
      closeFleetStream();
      lastFleetJson = null;
      openFleetStream(currentSession, true);
      void poll(true);
    }
  };
  window.addEventListener("hashchange", onHashChange);
  function triggerRefresh() {
    void poll(true);
    usageView?.refresh();
    if (visiblePool())
      void queries.invalidateQueries({ queryKey: ["pool-overview"] });
    void queries.invalidateQueries({ queryKey: ["pool-health"] });
    if (route.section === "savings")
      void queries.invalidateQueries({ queryKey: ["savings"] });
    if (route.section === "history")
      void queries.invalidateQueries({ queryKey: ["manager-history"] });
    if (route.section === "settings" && currentSession) {
      void queries.invalidateQueries({ queryKey: ["manager-capacity"] });
      void queries.invalidateQueries({ queryKey: ["api-usage"] });
      loadFleetCapacity(currentSession);
    }
    alerts.refresh();
    activity.refresh();
    jobsView?.refresh();
    if (route.section === "releases") releasesView?.refresh();
  }

  function focusActiveSearch() {
    for (const id of ["worker-search", "pool-search", "activity-search"]) {
      const input = document.getElementById(id) as HTMLInputElement | null;
      if (input && input.offsetParent !== null) {
        input.focus();
        input.select();
        return;
      }
    }
  }

  let pendingGo = false;
  let pendingGoTimer: ReturnType<typeof setTimeout> | undefined;
  const clearPendingGo = () => {
    pendingGo = false;
    clearTimeout(pendingGoTimer);
    pendingGoTimer = undefined;
  };

  shortcutsTrigger.addEventListener("click", () => {
    if (!shortcutsDialog.open) shortcutsDialog.showModal();
  });

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      !currentSession ||
      signedOut ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    )
      return;
    const openDialogElement = document.querySelector("dialog[open]");
    if (
      isShortcutIgnoredTarget(
        event.target as HTMLElement | null,
        Boolean(openDialogElement),
      )
    ) {
      clearPendingGo();
      return;
    }
    if (pendingGo) {
      const targetSection = resolveGoShortcut(event.key);
      clearPendingGo();
      if (targetSection) {
        event.preventDefault();
        window.location.hash = dashboardHref({ section: targetSection });
        return;
      }
    }
    if (event.repeat) return;
    if (event.key === "g" && !event.shiftKey) {
      pendingGo = true;
      clearTimeout(pendingGoTimer);
      pendingGoTimer = setTimeout(clearPendingGo, 1_000);
      return;
    }
    if (event.key === "/") {
      event.preventDefault();
      focusActiveSearch();
      return;
    }
    if (event.key === "r" && !event.shiftKey) {
      event.preventDefault();
      triggerRefresh();
      return;
    }
    if (event.key === "?") {
      event.preventDefault();
      if (!shortcutsDialog.open) shortcutsDialog.showModal();
    }
  };
  document.addEventListener("keydown", onKeyDown);

  refresh.addEventListener("click", triggerRefresh);
  const onVisibilityChange = () => {
    if (document.hidden) {
      closeFleetStream();
      clearTimeout(timer);
      inFlight?.abort();
    } else {
      void poll();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  void poll();
  return {
    stop() {
      signedOut = true;
      clearTimeout(timer);
      clearPendingGo();
      inFlight?.abort();
      closeFleetStream();
      resetAccountViews();
      window.removeEventListener("hashchange", onHashChange);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    },
  };
}

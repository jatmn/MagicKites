import { lazy, Suspense, type ReactNode, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { EmptyState, UnavailableState } from "./ui/empty-state.tsx";
import { Button } from "./ui/button.tsx";
import { PageHeader } from "./ui/page-header.tsx";
import { jobHistoryHref } from "./job-history.tsx";
import {
  SettingsMenu,
  SettingsContent,
  SettingsTrailingContent,
} from "./installation-settings.tsx";
import { isInvite, startInvite } from "./invite.ts";
import {
  FleetTotals,
  PoolsPanel,
  RunnerTable,
  runnerHref,
  initialRunnerTableState,
  powerChangeMessage,
  type PoolPowerTarget,
  type PowerControls,
  type RunnerTableState,
} from "./fleet-view.tsx";
import {
  PoolTokenWarnings,
  type PoolTokenWarningDetail,
} from "./pool-token-warnings.tsx";
import {
  dashboardHref,
  dashboardSections,
  settingsPages,
  type SettingsPage,
  parseDashboardRoute,
  resolveDashboardRedirect,
  takeDashboardDestination,
  type FleetPeriod,
} from "./dashboard-navigation.ts";
import {
  DashboardNav,
  FleetAttention,
  PoolDirectory,
  PoolUnavailable,
  FleetStatusLinks,
  useAlertsSnapshot,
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
} from "./fleet-model.ts";
import { setDeletedPools } from "./deleted-pools.ts";
import { toast } from "./ui/toast.tsx";
import {
  poolCapabilities,
  poolPageAccess,
  resetActionNotifications,
  send,
  type PoolScopes,
} from "./settings.ts";
import { ActivityHeader, createActivity, createAlerts } from "./activity.tsx";
import { loadRunnerSizeCatalog } from "./runner-size-settings.ts";
import { PoolRolloutNotice } from "./rollout-status.tsx";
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
  RunnerHistoryPage: typeof import("./runner-detail.tsx").RunnerHistoryPage;
  actions: ReturnType<
    typeof import("./runner-actions.tsx").createRunnerActions
  >;
};

const PoolSettings = lazy(() =>
  import("./pool-settings.tsx").then((m) => ({ default: m.PoolSettings })),
);
const RunnerSetup = lazy(() =>
  import("./pool-configuration.tsx").then((m) => ({ default: m.RunnerSetup })),
);
const PoolJobs = lazy(() =>
  import("./jobs.tsx").then((m) => ({ default: m.JobsPanel })),
);

function LivePoolPanel(props: ComponentProps<typeof PoolsPanel>) {
  const alerts = useAlertsSnapshot();
  return <PoolsPanel {...props} alerts={alerts?.data} />;
}

function openPoolSettings(pool: Pool) {
  window.location.hash = dashboardHref({
    section: "pools",
    poolId: pool.id,
    subpage: "settings",
    settingsSection: "scaling",
  });
}

function openRunnerSetup(pool: Pool) {
  window.location.hash = dashboardHref({
    section: "pools",
    poolId: pool.id,
    subpage: "runner-setup",
  });
}

const roleLabels: Record<Session["role"], string> = {
  "read-only": "Read-only",
  manager: "Manager",
  admin: "Admin",
};
const CreatePool = lazy(() =>
  import("./pool-create.tsx")
    .then((module) => ({
      default: module.CreatePool,
    }))
    .catch(() => ({
      default: () => (
        <EmptyState message="Could not load pool setup. Reload the page to retry." />
      ),
    })),
);
const Users = lazy(() => import("./users.tsx"));
const Savings = lazy(() =>
  import("./savings.tsx").catch(() => ({
    default: () => (
      <UnavailableState
        message="Savings failed to load."
        actionLabel="Reload"
        onAction={() => location.reload()}
      />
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
      toast.error("Sign-in failed", notice.textContent);
      byId("sign-in").hidden = false;
    });
    return { stop: () => controller.abort() };
  }
  const makeRoot = options?.createContainerRoot ?? createRoot;
  const retryDelayMs = options?.retryDelayMs ?? 10_000;
  const fleetLiveSections = new Set([
    "fleet",
    "runners",
    "pools",
    "settings",
    "savings",
    "users",
  ]);
  const identity = byId("identity");
  const accountName = byId("account-name");
  const accountRole = byId("account-role");
  const signOutButton = byId<HTMLButtonElement>("sign-out");
  const update = byId("fleet-update");
  const updateRoot = makeRoot(update);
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
  const settingsHeading = makeRoot(byId("settings-heading"));
  const settingsMenu = makeRoot(byId("settings-menu"));
  const settingsContent = byId("settings-content");
  const settingsRoot = makeRoot(settingsContent);
  const settingsTrailing = byId("settings-trailing");
  const settingsTrailingRoot = makeRoot(settingsTrailing);
  let settingsPage: SettingsPage | null = null;
  let route = parseDashboardRoute(canonicalizeLocationHash());
  let routeIndex = window.navigation?.currentEntry?.index;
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
  let creationGeneration = 0;
  let usersGeneration = 0;
  let priceGeneration = 0;
  let creationComplete = false;
  let justCreated:
    { poolId: string; warnings: PoolTokenWarningDetail[] } | undefined;
  const refresh = byId<HTMLButtonElement>("refresh");
  const poolActionStatus = new Map<string, string>();
  let fleetData: FleetResponse | null = null;
  let fleetAccessGeneration = 0;
  const runnerTableStates = new Map<string | undefined, RunnerTableState>();
  const detail = byId("details");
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
  let streamMode: StreamMode = "polling";
  let lastFleetUpdateAt: number | null = null;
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
  let jobsError: string | undefined;
  let fleetCapacityView: FleetCapacityView | null = null;
  let maintenanceView: FleetMaintenanceView | null = null;
  let runnerDetailBundle: RunnerDetailBundle | null = null;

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
      hasGitHubPools: () =>
        fleetData?.pools.some(
          (pool) =>
            pool.routingBackend === "github" ||
            pool.routingBackend === "shared",
        ) ?? false,
      onSelectPool: (poolId) => {
        if (route.section !== "jobs") return;
        const nextHash = dashboardHref({
          section: "jobs",
          ...(route.view ? { view: route.view } : {}),
          ...(poolId ? { poolId } : {}),
        });
        if (window.location.hash !== nextHash) {
          window.history.replaceState(window.history.state, "", nextHash);
          route = parseDashboardRoute(nextHash);
        }
      },
      onData: (next, error) => {
        jobsData = next;
        jobsError = error;
        historyView?.setQueueSummaries(next?.pools);
        if (fleetData && !signedOut) {
          renderPools();
          if (
            route.section === "pools" ||
            route.section === "fleet" ||
            settingsPage === "buildkite"
          )
            renderPage();
          if (route.section === "runners" && route.runnerId)
            renderRunnerTable();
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
    const [{ RunnerDetail, RunnerHistoryPage }, { createRunnerActions }] =
      await Promise.all([
        import("./runner-detail.tsx"),
        import("./runner-actions.tsx"),
      ]);
    runnerDetailBundle = {
      RunnerDetail,
      RunnerHistoryPage,
      actions: createRunnerActions(
        byId("runner-actions"),
        () => {
          void poll(true);
          activity.refresh();
        },
        makeRoot,
      ),
    };
    return runnerDetailBundle;
  });

  function activeSection() {
    return currentSession && !signedOut ? route.section : null;
  }

  function syncHistoryPools(session: Session) {
    if (!historyView || !historyChoicesState) return;
    const canUsage = hasUsageAccess(session);
    historyView.setQueueSummaries(jobsData?.pools);
    if (historyShownPools === historyPools && historyShownUsage === canUsage)
      return;
    historyShownPools = historyPools;
    historyShownUsage = canUsage;
    historyView.setPools(historyChoicesState, canUsage, session);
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

  function invalidatePrices() {
    usageView?.invalidatePrices();
    // Discard old prices even in a pending first read or an inactive report.
    void queries.resetQueries({ queryKey: ["savings"] });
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
    if (
      !jobsData ||
      !currentSession ||
      !sameAccess(currentSession, jobsData.access)
    )
      return undefined;
    return new Map(jobsData.pools.map((entry) => [entry.poolId, entry]));
  }

  function findLiveJobForRow(row: ContainerRow): RunningJobView | undefined {
    if (
      jobsError ||
      !jobsData ||
      !currentSession ||
      !sameAccess(currentSession, jobsData.access)
    )
      return undefined;
    const agentId = row.agent?.id;
    const jobId = row.agent?.job?.id;
    const running = jobsData.running.filter(
      (job) => !job.poolId || job.poolId === row.pool.id,
    );
    if (jobId) return running.find((job) => job.id === jobId);
    return (
      running.find((job) => agentId && job.agentId === agentId) ??
      (row.runner.pods.length <= 1
        ? running.find(
            (job) =>
              job.runnerId === row.runner.id && (!agentId || !job.agentId),
          )
        : undefined)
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
    if (
      !currentSession ||
      !fleetData ||
      signedOut ||
      lastFleetUpdateAt === null
    ) {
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
      <FleetStatusLinks
        data={fleetData}
        mode={streamMode}
        updatedAt={lastFleetUpdateAt}
      />,
    );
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
        if (settingsPage === "maintenance")
          view.update(currentSession, fleetData.pools, ensureRows());
      })
      .catch(() => {
        if (
          generation === fleetAccessGeneration &&
          settingsPage === "maintenance"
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
        activity.unavailable("Live activity updates stopped.");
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
        alerts.unavailable("Live alert updates stopped.");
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

  function resetCreation() {
    creationGeneration++;
    creationComplete = false;
    justCreated = undefined;
  }

  function resetRouteViews() {
    resetActionNotifications();
    usersGeneration++;
    priceGeneration++;
    fleetAccessGeneration++;
    runnerTableStates.clear();
    resetCreation();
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
    detail.hidden = true;
    detailKey = null;
    runnerDetailBundle?.actions.clear();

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
    signIn.hidden = false;
    renderNotice();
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

  function renderPools() {
    const session = currentSession;
    const data = fleetData;
    const pool = visiblePool();
    if (!session || !data || !pool || route.section !== "pools") {
      if (poolsMounted) {
        pools.render(null);
        poolsMounted = false;
      }
      return;
    }
    const caps = poolCapabilities(session, pool.id);
    poolsMounted = true;
    const jobs =
      !jobsError && jobsData && sameAccess(session, jobsData.access)
        ? jobsData
        : undefined;
    const { subpage, settingsSection } = route;
    const generation = fleetAccessGeneration;
    const { settings: canView, configure: canConfigure } = poolPageAccess(
      session,
      pool.id,
    );
    const key = pool.id;
    const onSaved = () => {
      if (generation !== fleetAccessGeneration) return;
      if (
        subpage === "settings" &&
        settingsSection === "scaling" &&
        justCreated?.poolId === key
      ) {
        justCreated = undefined;
        renderPage();
      }
      void poll(true);
    };
    const summary = jobs?.pools.find((entry) => entry.poolId === key);
    const incomplete =
      summary?.sharedQueueIncomplete ||
      (jobs?.queueReadable === false && pool.routingBackend !== "github");
    const queueError =
      jobsError ??
      (jobs && !summary ? "No job data for this queue." : undefined);
    let content: ReactNode = null;
    if (subpage === "runners") {
      content = (
        <>
          <PoolRolloutNotice poolId={key} session={session} />
          <RunnerTable
            pools={[pool]}
            rows={ensureRows().filter((row) => row.pool.id === pool.id)}
            completeCoverage={pool.status === "observed"}
            state={runnerTableStates.get(key) ?? initialRunnerTableState}
            onChange={(state) => {
              if (generation !== fleetAccessGeneration) return;
              runnerTableStates.set(key, state);
              renderPools();
            }}
          />
        </>
      );
    } else if (subpage === "jobs") {
      const jobsHref = dashboardHref({ section: "jobs", poolId: key });
      content =
        jobs && summary ? (
          <>
            <PageHeader
              as="h2"
              title="Jobs"
              status={pool.routingBackend === "github" ? "GitHub" : pool.queue}
              actions={
                <>
                  <Button variant="outline" asChild>
                    <a
                      href={dashboardHref({
                        section: "jobs",
                        view: "failed",
                        poolId: key,
                      })}
                    >
                      Failed &amp; canceled
                    </a>
                  </Button>
                  <Button variant="outline" asChild>
                    <a
                      href={jobHistoryHref(new URLSearchParams({ pool: key }))}
                    >
                      History
                    </a>
                  </Button>
                </>
              }
            />
            {incomplete && (
              <UnavailableState
                message="Buildkite disconnected. Check queue access."
                actionLabel="Check jobs"
                actionHref={jobsHref}
              />
            )}
            <PoolJobs
              data={jobs}
              session={session}
              selectedPoolId={key}
              fixedPool
              partial={!!incomplete}
              onMutated={() => {
                if (generation !== fleetAccessGeneration) return;
                jobsView?.refresh();
                activity.refresh();
                alerts.refresh();
                onSaved();
              }}
            />
          </>
        ) : queueError ? (
          <UnavailableState
            message={queueError}
            actionLabel="Open Jobs"
            actionHref={jobsHref}
          />
        ) : (
          <EmptyState message="Loading jobs…" />
        );
    } else if (subpage === "settings" || subpage === "runner-setup") {
      const allowed = subpage === "settings" ? canView : canConfigure;
      content = !allowed ? (
        <UnavailableState
          message="Ask a pool administrator for access."
          actionLabel="Overview"
          actionHref={dashboardHref({ section: "pools", poolId: key })}
        />
      ) : subpage === "settings" ? (
        <PoolSettings
          poolId={key}
          session={session}
          onSaved={onSaved}
          page={settingsSection ?? "scaling"}
          canContinue={() =>
            generation === fleetAccessGeneration &&
            route.section === "pools" &&
            route.poolId === key &&
            route.subpage === "settings" &&
            route.settingsSection === settingsSection &&
            sameAccess(currentSession, session)
          }
          powerPending={poolPowerChanges.get(key)?.pending === true}
        />
      ) : (
        <RunnerSetup
          poolId={key}
          fleetRevision={pool.revision}
          fleetQueue={pool.queue}
          session={session}
          onSaved={onSaved}
        />
      );
    }
    pools.render(
      <LivePoolPanel
        pool={pool}
        writesEnabled={
          subpage === "jobs" && summary
            ? undefined
            : data.runnerActions?.writesEnabled
        }
        key={`${generation}:${key}`}
        subpage={subpage}
        session={session}
        jobs={jobs}
        queueSummary={summary}
        queueError={queueError}
        period={fleetPeriod}
        onPeriodChange={changeFleetPeriod}
        status={
          poolActionStatus.get(key) ??
          (justCreated?.poolId === key &&
          canView &&
          caps.includes("edit-scaling-policy")
            ? "Runners start after you save scaling settings."
            : "")
        }
        actions={{
          deleting: deletingPools,
          power: poolPowerControls(session, data),
          remove:
            data.poolArchiveEnabled && caps.includes("delete-pool")
              ? (pool) => void removePool(pool, session)
              : undefined,
        }}
      >
        <Suspense fallback={<EmptyState message="Loading pool page…" />}>
          {content}
        </Suspense>
      </LivePoolPanel>,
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

  function renderPage(focus = false) {
    const session = currentSession;
    const data = fleetData;
    const section = activeSection();
    const previousPage = settingsPage;
    settingsPage =
      section === "settings" && route.section === "settings"
        ? (route.page ?? "general")
        : null;
    const pool = visiblePool();
    const poolId = route.section === "pools" ? route.poolId : undefined;
    const canCreate =
      session?.capabilities.installation.includes("create-pool") ?? false;
    const manageUsers =
      session?.capabilities.installation.includes("manage-users") ?? false;
    const activityRoute = route.section === "activity" ? route : undefined;
    const showLog = section === "activity" && activityRoute?.view === "log";
    const canSeeUsage = hasUsageAccess(session);
    const budgetsPage = route.section === "usage" && route.tab === "budgets";
    const sizingPage = route.section === "savings" && route.view === "sizing";
    const title = budgetsPage
      ? "Budgets"
      : sizingPage
        ? "Runner sizing"
        : showLog
          ? "Activity log"
          : (pool?.name ??
            (section === "pools" && poolId
              ? "Pool"
              : dashboardSections.find(({ id }) => id === section)?.label) ??
            "Fleet");
    heading.className =
      section === "releases" ||
      section === "settings" ||
      section === "jobs" ||
      section === "activity" ||
      (canSeeUsage &&
        (section === "usage" || (section === "savings" && data))) ||
      (section === "setup" && canCreate) ||
      (section === "users" && manageUsers) ||
      (data &&
        (section === "fleet" ||
          section === "runners" ||
          (section === "pools" && (!poolId || !!pool))))
        ? "sr-only"
        : "";
    if (heading.textContent !== title) {
      heading.textContent = title;
      document.title = `${title} · MagicKites`;
    }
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
    // Bunny can reveal changed prices even when a previous write completed off-page.
    if (previousPage === "bunny" && settingsPage !== "bunny" && canSeeUsage)
      invalidatePrices();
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
    // Keep alerts live across all sections so the nav and header badges stay current.
    if (section && (data || section === "activity")) {
      alerts.activate();
      alerts.setVisible(section === "activity" && !showLog);
    } else {
      alerts.hide();
    }
    if (showLog) {
      activity.setEvent(activityRoute.event, activityRoute.logQuery);
      if (activityElement.hidden) activity.show();
    } else activity.hide();
    if (section === "releases" && session) {
      if (releasesView) releasesView.show(session);
      else ensureReleases();
    }
    if (
      section &&
      session &&
      (section === "jobs" ||
        (settingsPage === "buildkite" &&
          session.capabilities.pool.includes("view-status")) ||
        section === "pools" ||
        section === "fleet" ||
        (section === "runners" &&
          route.section === "runners" &&
          route.runnerId) ||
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
    const navPools =
      session && data
        ? data.pools.map((entry) => ({
            id: entry.id,
            name: entry.name,
            ...poolPageAccess(session, entry.id),
          }))
        : [];
    const navKey = section
      ? JSON.stringify([route, canSeeUsage, manageUsers, navPools])
      : "";
    if (navKey !== lastNavKey) {
      lastNavKey = navKey;
      navigationRoot.render(
        section ? (
          <DashboardNav
            manageUsers={manageUsers}
            route={route}
            canSeeUsage={canSeeUsage}
            pools={navPools}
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
    let lead: ReactNode = null;
    if (section === "activity") lead = <ActivityHeader log={showLog} />;
    else if ((section === "usage" || section === "savings") && !canSeeUsage)
      lead = (
        <UnavailableState message="This account doesn’t have access to costs." />
      );
    else if (section === "savings" && data && session) {
      lead = (
        <Suspense fallback={<EmptyState message="Loading savings…" />}>
          <Savings
            key={fleetAccessGeneration}
            sizingPage={sizingPage}
            pools={data.pools.filter((pool) =>
              poolCapabilities(session, pool.id).includes("view-usage"),
            )}
            capabilities={(pool) => poolCapabilities(session, pool.id)}
            openSettings={canViewPolicy ? openPoolSettings : undefined}
            openConfiguration={canEditConfig ? openRunnerSetup : undefined}
            applyScaleToZero={
              canEditScaling
                ? (target) => applyScaleToZeroScaling(target, session)
                : undefined
            }
          />
        </Suspense>
      );
    } else if (section === "fleet" && data) {
      lead = (
        <FleetAttention data={data} canCreate={canCreate} session={session} />
      );
    } else if (
      section === "pools" &&
      pool &&
      justCreated?.poolId === pool.id &&
      justCreated.warnings.length &&
      canViewSettings(pool)
    ) {
      lead = <PoolTokenWarnings warningDetails={justCreated.warnings} />;
    } else if (
      section === "pools" &&
      !pool &&
      poolId &&
      justCreated?.poolId === poolId
    ) {
      lead = (
        <>
          <EmptyState message="Pool created. Use Refresh to load scaling settings." />
          <PoolTokenWarnings warningDetails={justCreated.warnings} />
        </>
      );
    } else if (section === "pools" && data && !pool) {
      lead = poolId ? (
        <PoolUnavailable status={poolActionStatus.get(poolId) ?? ""} />
      ) : (
        <PoolDirectory
          pools={data.pools}
          canViewSettings={canViewSettings}
          canCreate={canCreate}
          queueSummaries={poolQueueSummaries()}
          queueReadable={jobsData?.queueReadable}
          queueError={jobsError}
          period={fleetPeriod}
          power={poolPowerControls(session, data)}
        />
      );
    } else if (section === "users" && route.section === "users" && session) {
      const page = route.page ?? "list";
      const generation = usersGeneration;
      lead = manageUsers ? (
        <Suspense fallback={<EmptyState message="Loading users…" />}>
          <Users
            key={`${generation}:${page}`}
            active={() =>
              generation === usersGeneration &&
              currentSession?.csrfToken === session.csrfToken &&
              route.section === "users" &&
              (route.page ?? "list") === page
            }
            page={page}
            session={session}
            pools={data?.pools ?? []}
          />
        </Suspense>
      ) : (
        <EmptyState
          message="Ask an installation administrator to manage users."
          actionLabel="View fleet"
          actionHref="#/fleet"
        />
      );
    } else if (section === "setup" && session) {
      const generation = creationGeneration;
      lead = canCreate ? (
        <Suspense fallback={<EmptyState message="Loading pool form…" />}>
          <CreatePool
            key={generation}
            session={session}
            onCreated={(createdId, warnings) => {
              if (
                generation !== creationGeneration ||
                route.section !== "setup" ||
                !sameAccess(currentSession, session)
              )
                return;
              const grants = poolCapabilities(session, createdId);
              const visible = grants.includes("view-status");
              const openScaling = visible && grants.includes("view-policy");
              creationComplete = true;
              if (openScaling) justCreated = { poolId: createdId, warnings };
              window.location.hash = dashboardHref(
                openScaling
                  ? {
                      section: "pools",
                      poolId: createdId,
                      subpage: "settings",
                      settingsSection: "scaling",
                    }
                  : { section: "pools", ...(visible && { poolId: createdId }) },
              );
              void poll(true);
            }}
          />
        </Suspense>
      ) : (
        <EmptyState
          message="Ask an installation admin to create a pool."
          actionLabel="View pools"
          actionHref={dashboardHref({ section: "pools" })}
        />
      );
    }
    intro.hidden = lead === null;
    if (lead !== null) {
      introRoot.render(lead);
      introMounted = true;
    } else if (introMounted) {
      introRoot.render(null);
      introMounted = false;
    }
    if (settingsPage && session) {
      const generation = fleetAccessGeneration;
      const pageTitle =
        settingsPages.find(({ id }) => id === settingsPage)?.label ??
        "Settings";
      settingsHeading.render(<PageHeader title={pageTitle} as="h2" />);
      settingsMenu.render(<SettingsMenu page={settingsPage} />);
      const { installation } = session.capabilities;
      const canMaintain =
        installation.includes("pause-fleet") ||
        installation.includes("stop-fleet");
      settingsContent.hidden =
        (settingsPage === "domain" &&
          installation.includes("set-application-quota")) ||
        (settingsPage === "maintenance" && canMaintain && !!data);
      settingsRoot.render(
        <SettingsContent
          key={settingsPage === "bunny" ? priceGeneration : generation}
          session={session}
          page={settingsPage}
          data={data}
          jobs={
            jobsData && sameAccess(session, jobsData.access)
              ? jobsData
              : undefined
          }
          jobsError={jobsError}
          selected={route.section === "settings" ? route.limitPool : undefined}
          onPricesSaved={() => {
            // Renewing a sign-in resets drafts, but unchanged grants still permit a fresh read.
            if (
              generation === fleetAccessGeneration &&
              hasUsageAccess(currentSession)
            )
              invalidatePrices();
          }}
          refresh={triggerRefresh}
        />,
      );
      settingsTrailing.hidden = settingsPage !== "bunny";
      settingsTrailingRoot.render(
        settingsPage === "bunny" ? (
          <SettingsTrailingContent
            key={generation}
            session={session}
            page={settingsPage}
            data={data}
            jobs={undefined}
            jobsError={undefined}
            selected={undefined}
            refresh={triggerRefresh}
          />
        ) : null,
      );
      if (settingsPage === "maintenance" && canMaintain && data) {
        if (maintenanceView)
          maintenanceView.update(session, data.pools, ensureRows());
        else ensureMaintenance();
      }
    } else if (previousPage) {
      settingsRoot.render(null);
      settingsTrailing.hidden = true;
      settingsTrailingRoot.render(null);
      settingsHeading.render(null);
      settingsMenu.render(null);
    }
    if (previousPage === "maintenance" && settingsPage !== "maintenance")
      maintenanceView?.clear();
    if (previousPage !== settingsPage)
      fleetCapacityView?.setPage(activePolicyPage());
    if (
      session &&
      activePolicyPage() &&
      (previousPage !== settingsPage ||
        capacityLoadedGeneration !== fleetAccessGeneration)
    )
      loadFleetCapacity(session);
    lastRenderedSection = section;
    renderPools();

    renderRunnerTable();
    if (settingsPage !== "maintenance" && maintenanceDialog.open)
      maintenanceDialog.close();
    if (focus && section && !document.querySelector("dialog[open]"))
      heading.focus();
  }

  function renderRunnerTable() {
    const data = fleetData;
    const target = route.section === "runners" ? route : undefined;
    const id = target?.runnerId;
    detail.hidden = !data || !id;
    if (data && id) {
      const matches = ensureRows().filter(
        (row) =>
          row.runner.id === id &&
          (!target?.pod || target.pod === row.pod.id) &&
          (!target?.container || target.container === row.container.name),
      );
      // History needs only the parent app. A pod alert opens its runner container.
      const row =
        target?.view === "history" || matches.length === 1
          ? matches[0]
          : target?.pod && !target.container
            ? (matches.find(({ container }) => container.name === "runner") ??
              matches[0])
            : undefined;
      if (row) showRunner(row);
      else {
        detailKey = null;
        runnerDetailBundle?.actions.clear();
        detailMounted = true;
        detailContent.render(
          <EmptyState
            message={
              matches.length
                ? "Choose a runner container."
                : "Runner no longer listed"
            }
            actionLabel="View runners"
            actionHref="#/runners"
          />,
        );
      }
    } else if (detailMounted) {
      detailMounted = false;
      detailKey = null;
      runnerDetailBundle?.actions.clear();
      detailContent.render(null);
    }
    const showRunners = data !== null && target !== undefined && !id;
    fleet.hidden = !showRunners;
    if (!showRunners) {
      if (tableMounted) {
        table.render(null);
        tableMounted = false;
      }
      return;
    }
    const generation = fleetAccessGeneration;
    const currentRows = ensureRows();
    tableMounted = true;
    table.render(
      <RunnerTable
        key={generation}
        pools={data.pools}
        rows={currentRows}
        completeCoverage={completeCoverage}
        state={runnerTableStates.get(undefined) ?? initialRunnerTableState}
        onChange={(state) => {
          if (generation !== fleetAccessGeneration) return;
          runnerTableStates.set(undefined, state);
          renderRunnerTable();
        }}
      />,
    );
  }

  function activePolicyPage() {
    const installation = currentSession?.capabilities.installation;
    const editable = installation?.includes("set-application-quota");
    if (
      settingsPage === "bunny" &&
      (editable || installation?.includes("view-policy"))
    )
      return settingsPage;
    if (editable && (settingsPage === "limits" || settingsPage === "domain"))
      return settingsPage;
    return null;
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
        const page = activePolicyPage();
        if (!page) return;
        capacityLoadedGeneration = generation;
        view.setPage(page);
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

  /** Delete a pool the user confirmed in its settings danger zone. */
  async function removePool(pool: Pool, session: Session) {
    if (!sameAccess(currentSession, session) || deletingPools.has(pool.id))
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
      if (response.status === 204 || response.status === 202) {
        poolActionStatus.delete(pool.id);
        // An empty pool is gone now. Otherwise it is listed as Deleting until its runners are removed.
        if (response.status === 204)
          toast.success(`Pool ${pool.name} deleted`, "Its history is kept.");
        else
          toast.info(
            `Deleting pool ${pool.name}`,
            "Its runners shut down after running jobs finish. Its history is kept.",
          );
        if (route.section === "pools" && route.poolId === pool.id)
          window.location.hash = dashboardHref({ section: "pools" });
        await poll(true);
        return;
      }
      poolActionStatus.set(
        pool.id,
        response.status === 409
          ? "The pool changed while you were reviewing it. Check it before trying again."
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
    window.location.hash = runnerHref(row);
  }

  function showRunner(latest: ContainerRow) {
    detailKey = latest.key;
    if (runnerDetailBundle) {
      renderDetail(latest);
    } else {
      detailMounted = true;
      detailContent.render(<EmptyState message="Loading runner details…" />);
      const key = latest.key;
      const generation = fleetAccessGeneration;
      void loadRunnerDetail()
        .then(() => {
          if (
            generation !== fleetAccessGeneration ||
            detail.hidden ||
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
            !detail.hidden &&
            detailKey === key
          ) {
            detailMounted = true;
            detailContent.render(
              <EmptyState
                tone="error"
                message="Couldn’t load runner details. Try again."
                actionHref="#/runners"
                actionLabel="View runners"
              />,
            );
          }
        });
    }
  }

  function renderDetail(row: ContainerRow) {
    if (!runnerDetailBundle) return;
    const { RunnerDetail, RunnerHistoryPage, actions } = runnerDetailBundle;
    detailMounted = true;
    if (route.section === "runners" && route.view === "history") {
      actions.clear();
      detailContent.render(
        <RunnerHistoryPage
          key={row.runner.id}
          pool={row.pool}
          runner={row.runner}
        />,
      );
      return;
    }
    actions.update(row, currentSession, runnerActionGates);
    detailContent.render(
      <RunnerDetail
        key={row.key}
        row={row}
        notice={
          <PoolRolloutNotice
            poolId={row.pool.id}
            session={currentSession ?? undefined}
          />
        }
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
      alerts.setVisible(route.section === "activity" && route.view !== "log");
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
      // Keep admin and creation state local to a sign-in, even for the
      // same account and grants, without putting the token in React keys.
      const signInChanged =
        previous !== null && previous.csrfToken !== session.csrfToken;
      // A price save can complete after the operator has returned to Costs.
      if (signInChanged) {
        priceGeneration++;
        resetActionNotifications();
        releasesView?.hide();
      }
      const usersSessionChanged = signInChanged && route.section === "users";
      const creationSessionChanged =
        signInChanged &&
        (route.section === "setup" || justCreated !== undefined);
      if (scopeChanged || grantsChanged) {
        resetAccountViews();
        displayedAccess = null;
        clearFleet();
        renderNotice("Loading runners…", "loading");
      } else if (usersSessionChanged) {
        usersGeneration++;
      } else if (creationSessionChanged) {
        resetCreation();
      } else if (previous === null) {
        renderNotice("Loading runners…", "loading");
      }
      // Set after any reset, so the first render's pool cards offer Settings.
      currentSession = session;
      if (previous === null || signInChanged)
        void loadRunnerSizeCatalog().catch(() => {});
      alerts.setSession(session);
      const destination = takeDashboardDestination(window);
      if (destination) {
        window.history.replaceState(window.history.state, "", destination);
        route = parseDashboardRoute(destination);
      }
      renderIdentity();
      refresh.hidden = false;
      if (
        previous === null ||
        scopeChanged ||
        grantsChanged ||
        creationSessionChanged ||
        usersSessionChanged ||
        (signInChanged &&
          (settingsPage === "bunny" || route.section === "releases")) ||
        destination
      ) {
        renderPage();
      }

      if (route.section === "releases" && !forceFleet) releasesView?.poll();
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
      const deleted = (data.archivedPools ?? []).filter(
        (id) => !data.pools.some((pool) => pool.id === id),
      );
      setDeletedPools(deleted);
      const historyChoices = [
        ...data.pools.map(({ id, name }) => ({ id, name })),
        ...deleted.map((id) => ({ id, name: `${id} (deleted)` })),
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

  function creationLeaveWarning() {
    if (
      activeSection() !== "setup" ||
      creationComplete ||
      !currentSession?.capabilities.installation.includes("create-pool")
    )
      return;
    const form = intro.querySelector("form");
    if (form?.dataset.busy === "true")
      return "Creation may still finish. Leave without seeing the result?";
    if (form?.dataset.dirty === "true") return "Discard the unsaved pool?";
  }

  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (creationLeaveWarning()) event.preventDefault();
  };

  const onHashChange = () => {
    // Following an invite in this tab can be a fragment-only navigation.
    if (isInvite(window.location.hash)) return window.location.reload();
    const previousSection = route.section;
    const wasBudgets = route.section === "usage" && route.tab === "budgets";
    const previousSettingsPool =
      route.section === "pools" && route.subpage === "settings"
        ? route.poolId
        : undefined;
    const previousPeriod = fleetPeriod;
    const nextRoute = parseDashboardRoute(canonicalizeLocationHash());
    const nextIndex = window.navigation?.currentEntry?.index;
    if (previousSection === "setup" && nextRoute.section === "setup") {
      routeIndex = nextIndex;
      return;
    }
    if (previousSection === "setup" && nextRoute.section !== "setup") {
      const warning = creationLeaveWarning();
      if (warning && !window.confirm(warning)) {
        // Undo Back or Forward without replacing the page the user came from.
        if (routeIndex != null && nextIndex != null && routeIndex !== nextIndex)
          window.history.go(routeIndex - nextIndex);
        else window.history.pushState(null, "", dashboardHref(route));
        return;
      }
      creationComplete = false;
      creationGeneration++;
    }
    routeIndex = nextIndex;
    route = nextRoute;
    if (
      route.section !== "pools" ||
      route.poolId !== justCreated?.poolId ||
      route.subpage !== "settings" ||
      route.settingsSection !== "scaling"
    )
      justCreated = undefined;
    if (route.section === "fleet" || route.section === "pools") {
      fleetPeriod = route.period ?? "24h";
    }
    const intraUsageTab =
      previousSection === "usage" &&
      route.section === "usage" &&
      !wasBudgets &&
      route.tab !== "budgets";
    const intraHistoryTab =
      previousSection === "history" && route.section === "history";
    const intraSettingsTab =
      previousSettingsPool !== undefined &&
      route.section === "pools" &&
      route.subpage === "settings" &&
      route.poolId === previousSettingsPool;
    const activityTabFocused =
      previousSection === "activity" &&
      route.section === "activity" &&
      document.activeElement?.id.startsWith("activity-tab-");
    renderPage(
      !(
        intraUsageTab ||
        intraHistoryTab ||
        intraSettingsTab ||
        activityTabFocused ||
        (previousSection === "settings" && route.section === "settings")
      ),
    );
    if (fleetPeriod !== previousPeriod && currentSession) {
      closeFleetStream();
      lastFleetJson = null;
      openFleetStream(currentSession, true);
      void poll(true);
    }
  };
  window.addEventListener("hashchange", onHashChange);
  window.addEventListener("beforeunload", onBeforeUnload);
  function triggerRefresh() {
    void poll(true);
    void loadRunnerSizeCatalog().catch(() => {});
    usageView?.refresh();
    if (visiblePool())
      void queries.invalidateQueries({ queryKey: ["pool-overview"] });
    if (route.section === "savings")
      void queries.invalidateQueries({ queryKey: ["savings"] });
    if (
      route.section === "history" ||
      (route.section === "runners" && route.view === "history")
    )
      void queries.invalidateQueries({ queryKey: ["manager-history"] });
    if (route.section === "jobs") {
      void queries.invalidateQueries({ queryKey: ["job-history"] });
      void queries.invalidateQueries({ queryKey: ["build-jobs"] });
      void queries.invalidateQueries({ queryKey: ["github-unrouted"] });
    }
    if (route.section === "users")
      void queries.invalidateQueries({ queryKey: ["access"] });
    if (route.section === "pools" && route.subpage === "runner-setup")
      void queries.invalidateQueries({ queryKey: ["settings", "setup"] });
    if (route.section === "settings" && currentSession) {
      void queries.invalidateQueries({ queryKey: ["manager-capacity"] });
      void queries.invalidateQueries({ queryKey: ["api-usage"] });
      void queries.invalidateQueries({ queryKey: ["settings"] });
      if (activePolicyPage()) loadFleetCapacity(currentSession);
    }
    alerts.refresh();
    activity.refresh();
    jobsView?.refresh();
    // Pool pages and runner pages show the pool's rollout from the same read.
    if (route.section === "pools" || route.section === "runners")
      void queries.invalidateQueries({
        queryKey: ["manager-releases", "pools"],
      });
    if (
      route.section === "pools" &&
      route.subpage === "runner-setup" &&
      route.poolId
    )
      void queries.invalidateQueries({
        queryKey: [
          "manager-json",
          `/v1/pools/${encodeURIComponent(route.poolId)}/configuration`,
        ],
      });
    if (route.section === "releases") releasesView?.refresh();
  }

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
      inFlight?.abort();
      closeFleetStream();
      resetAccountViews();
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    },
  };
}

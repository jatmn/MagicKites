import {
  bytes, containerRows, containerStatusLabel, cores, count, poolOverview, safeJobUrl, selectRows,
  type ContainerRow, type FleetResponse, type Job, type Pool, type RunnerState,
  type SortDirection, type SortField,
} from "./fleet-model.ts";
import { cancelFleetCapacity, openPoolSettings, renderFleetCapacity, send } from "./settings.ts";
import { createHistory } from "./history.ts";
import { createUsage } from "./usage.ts";
import { createActivity, createAlerts, loadLogs } from "./activity.ts";
import { createReleases } from "./releases.ts";
import { openPoolConfiguration } from "./pool-configuration.ts";
import { createFleetMaintenance } from "./fleet-maintenance.ts";
import { describePolicyIssues } from "../../packages/control/activity/policy.ts";
import { describeInventoryFailure, type ActivityView } from "./activity-model.ts";
import { createRunnerActions } from "./runner-actions.ts";
import { openPoolCreation } from "./pool-create.ts";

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
const stateStyles: Record<RunnerState, string> = {
  Busy: "active", Idle: "good", Connected: "good", Paused: "attention",
  Draining: "attention", Offline: "inactive", "Not registered": "attention", Unknown: "",
};
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const timeShort = new Intl.DateTimeFormat(undefined, { timeStyle: "medium" });
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K, className?: string, content?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content !== undefined) element.textContent = content;
  return element;
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing dashboard element ${id}`);
  return element as T;
}

const identity = byId("identity");
const accountName = byId("account-name");
const accountRole = byId("account-role");
const update = byId("fleet-update");
const notice = byId("notice");
const signIn = byId("sign-in");
const fleet = byId("fleet");
const totals = byId("totals");
const poolCoverage = byId("pool-coverage");
const poolsList = byId("pools");
const poolEmpty = byId("pool-empty");
const poolActionStatus = byId("pool-action-status");
const deletingPools = new Set<string>();
const poolPowerChanges = new Map<string, { pending: boolean; message: string }>();
const createPoolButton = byId<HTMLButtonElement>("create-pool");
const poolCreation = byId<HTMLDialogElement>("pool-create");
const rowCount = byId("row-count");
const rowEmpty = byId("row-empty");
const tableBody = byId("containers");
const refresh = byId<HTMLButtonElement>("refresh");
const search = byId<HTMLInputElement>("worker-search");
const poolFilter = byId<HTMLSelectElement>("pool-filter");
const regionFilter = byId<HTMLSelectElement>("region-filter");
const stateFilter = byId<HTMLSelectElement>("state-filter");
const releaseFilter = byId<HTMLSelectElement>("release-filter");
const sortButtons = document.querySelectorAll<HTMLButtonElement>("button[data-sort]");
const detail = byId<HTMLDialogElement>("details");
const detailHeading = byId("detail-heading");
const detailContent = byId("detail-content");
const runnerActions = createRunnerActions(byId("runner-actions"), () => { void poll(true); activity.refresh(); });

let completeCoverage = false;
let rows: ContainerRow[] = [];
let detailKey: string | null = null;
let logsView: { key: string; section: HTMLElement } | null = null;
let sortField: SortField = "worker";
let sortDirection: SortDirection = "ascending";
let inFlight: AbortController | null = null;
let forceNextPoll = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let signedOut = false;
let displayedAccess: FleetAccess | null = null;
let currentSession: Session | null = null;
let runnerActionGates: FleetResponse["runnerActions"];
let capacityShownFor: number | null = null;
let capacityLoading = false;
const settingsDialog = byId<HTMLDialogElement>("settings");
const fleetCapacity = byId("fleet-capacity");
const history = createHistory(byId("history"));
const usage = createUsage(byId("usage"));
const alerts = createAlerts(byId("alerts"));
const activity = createActivity(byId("activity"));
const maintenance = createFleetMaintenance(byId("fleet-maintenance"), byId<HTMLDialogElement>("fleet-maintenance-dialog"), () => {
  void poll(true);
  activity.refresh();
});
const releases = createReleases(byId("releases"));
let historyPools = "";
let fleetStream: EventSource | null = null;
let streamTimeout: ReturnType<typeof setTimeout> | undefined;
let nextStreamAttempt = 0;
let streamedFleet: { data: FleetResponse; at: number } | null = null;

createPoolButton.addEventListener("click", () => {
  const session = currentSession;
  if (session?.capabilities.installation.includes("create-pool")) {
    openPoolCreation(poolCreation, session, () => { void poll(true); });
  }
});

function sameAccess(first: FleetAccess | null, second: FleetAccess): boolean {
  if (!first || first.githubUserId !== second.githubUserId) return false;
  if (first.pools === "*" || second.pools === "*") return first.pools === second.pools;
  const firstPools = new Set(first.pools);
  const secondPools = new Set(second.pools);
  return firstPools.size === secondPools.size && [...secondPools].every((id) => firstPools.has(id));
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
  const source = new EventSource("/v1/stream");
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
      watch();
    } catch {
      fallback();
    }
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

function renderNotice(message = "", tone?: "warning") {
  if (notice.textContent !== message) notice.textContent = message;
  if (tone) notice.dataset.tone = tone;
  else delete notice.dataset.tone;
}

/** Close the settings and admin views when the account changes or signs out, not on a failed poll. */
function resetAccountViews() {
  currentSession = null;
  maintenance.clear();
  deletingPools.clear();
  poolPowerChanges.clear();
  poolActionStatus.textContent = "";
  closeFleetStream();
  runnerActions.reset();
  capacityShownFor = null;
  cancelFleetCapacity(fleetCapacity);
  fleetCapacity.replaceChildren();
  delete fleetCapacity.dataset.dirty;
  fleetCapacity.hidden = true;
  if (settingsDialog.open) settingsDialog.close();
  if (poolCreation.open) poolCreation.close();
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
  logsView = null;
  detailHeading.textContent = "Runner container";
  detailContent.replaceChildren();
  completeCoverage = false;
  rows = [];
  fleet.hidden = true;
  update.hidden = true;
  for (const element of [totals, poolsList, tableBody, rowCount, rowEmpty, poolCoverage, update]) {
    element.replaceChildren();
  }
  for (const filter of [poolFilter, regionFilter, stateFilter, releaseFilter]) filter.replaceChildren();
}

function showSignedOut() {
  resetAccountViews();
  displayedAccess = null;
  signedOut = true;
  clearFleet();
  search.value = "";
  refresh.hidden = true;
  signIn.hidden = false;
  renderNotice();
}

function badge(label: string, tone?: string): HTMLElement {
  return node("span", tone ? `badge ${tone}` : "badge", label);
}

function localTime(value: number | null): Node {
  if (value === null || !Number.isFinite(new Date(value).getTime())) return document.createTextNode("Unknown");
  const time = node("time", undefined, dateTime.format(value));
  time.dateTime = new Date(value).toISOString();
  return time;
}

function stat(label: string, value: string | Node): HTMLElement {
  const line = node("div");
  const description = node("dd");
  description.append(value);
  line.append(node("dt", undefined, label), description);
  return line;
}

function totalCard(title: string, value: string, values: Record<string, string>) {
  const card = node("article", "total");
  const items = node("dl");
  for (const [label, entry] of Object.entries(values)) items.append(stat(label, entry));
  card.append(node("h2", undefined, title), node("p", "total-value", value), items);
  return card;
}

function renderTotals(values: FleetResponse["totals"]) {
  totals.replaceChildren(
    totalCard("Ready managed pods", count(values.readyPods), {
      "Desired runners": count(values.desiredRunners),
      "In-flight runners": count(values.inFlightRunners),
      ...(values.desiredRunners !== null && values.desiredRunners !== values.inFlightRunners
        ? { Capacity: values.inFlightRunners < values.desiredRunners ? "Below target" : "Above target" } : {}),
      "Observed runners": count(values.observedRunners),
      Draining: count(values.drainingRunners),
    }),
    totalCard("Connected agents", count(values.connectedAgents), {
      Busy: count(values.busyAgents), Idle: count(values.idleAgents), Paused: count(values.pausedAgents),
      "Unregistered pods": count(values.unregisteredPods),
    }),
    totalCard("Managed CPU in use", cores(values.cpuCores), { "CPU limit": cores(values.cpuLimitCores) }),
    totalCard("Managed RAM in use", bytes(values.ramBytes), { "RAM limit": bytes(values.ramLimitBytes) }),
  );
}

function renderQueueAgents(agents: NonNullable<Pool["queueAgents"]>) {
  const section = node("section", "queue-agents");
  const list = node("ul");
  for (const agent of agents) {
    const item = node("li");
    const state = agent.paused ? "Paused" : agent.activity === "busy" ? "Busy" : agent.activity === "idle" ? "Idle" : "Connected";
    item.append(node("strong", undefined, agent.name), badge(state, stateStyles[state]));
    const location = [agent.podId && "Pod " + agent.podId, agent.region && "Region " + agent.region].filter(Boolean);
    item.append(node("small", "muted", location.length ? location.join(" · ") : "Pod and region unavailable"));
    item.append(node("small", "muted", agent.managed
      ? "Matches a managed app. Its container could not be confirmed."
      : "Unmanaged. Bunny CPU and RAM readings are unavailable."));
    const job = node("small");
    job.append("Current job: ", jobContent(agent));
    item.append(job);
    list.append(item);
  }
  section.append(node("h4", undefined, "Buildkite agents without a managed container"), list);
  return section;
}

function renderPoolPower(pool: Pool, session: Session | null) {
  const { power, revision } = pool;
  if (!power) return null;
  const details = node("div");
  const { off, remaining } = power;
  details.append(node("p", undefined, off
    ? remaining === 0 ? "Pool off. No managed runners remain." : `Pool off. Draining ${remaining} managed ${remaining === 1 ? "runner" : "runners"}.`
    : "Pool on."));
  if (off && remaining > 0) {
    if (runnerActionGates?.writesEnabled === false) {
      details.append(node("p", "notice", "The manager will drain runners when provider writes are enabled."));
    } else if (runnerActionGates?.missingRetirementChecks.length) {
      details.append(node("p", "notice", "The manager needs verified retirement checks before it can drain this pool."));
    }
  }
  if (!session?.capabilities.pool.includes(off ? "start-pool" : "stop-pool") || revision === null) return details;
  const button = node("button", "button secondary", off ? "Turn pool on" : "Turn pool off");
  button.type = "button";
  button.setAttribute("aria-label", `Turn pool ${pool.name} ${off ? "on" : "off"}`);
  const status = node("p", "muted", poolPowerChanges.get(pool.id)?.message);
  status.setAttribute("role", "status");
  button.disabled = poolPowerChanges.get(pool.id)?.pending === true;
  button.addEventListener("click", async () => {
    if (!sameAccess(currentSession, session) || poolPowerChanges.get(pool.id)?.pending) return;
    if (!off && !window.confirm(`Turn pool ${pool.name} off? The manager will let running jobs finish, then remove the managed runners.`)) return;
    const change = { pending: true, message: `Turning pool ${off ? "on" : "off"}…` };
    poolPowerChanges.set(pool.id, change);
    button.disabled = true;
    status.textContent = change.message;
    try {
      const response = await send(`/v1/pools/${encodeURIComponent(pool.id)}/power`, session, "PUT", { off: !off, revision });
      change.message = response.ok
        ? off ? "Pool turned on. Saved settings apply." : "Pool turned off. Follow its drain progress here."
        : response.status === 409 ? "The pool changed. Review its latest state before trying again." : "The manager could not change pool power.";
    } catch {
      change.message = "The manager did not confirm the power change. Check the current pool state before trying again.";
    } finally {
      if (poolPowerChanges.get(pool.id) === change) {
        change.pending = false;
        status.textContent = change.message;
        button.disabled = false;
        void poll(true);
        activity.refresh();
      }
    }
  });
  details.append(button, status);
  return details;
}

function renderPool(pool: Pool, poolArchiveEnabled: boolean) {
  const panel = node("li", "pool-card");
  const head = node("div", "pool-heading");
  const observed = pool.status === "observed";
  const status = !observed ? "Containers unavailable" : pool.observed === 0 ? "No managed runners" : "Observed";
  head.append(node("h3", undefined, pool.name), badge(status, !observed ? "attention" : pool.observed ? "good" : undefined));
  const information = node("dl", "pool-details");
  const overview = poolOverview(pool);
  information.append(
    stat("Desired runners", count(pool.desired)),
    stat("In-flight runners", count(pool.inFlight)),
    stat("Observed runners", count(pool.observed)),
    stat("Connected agents", count(pool.queueAgents?.length ?? null)),
    stat("Managed CPU used / limit", formatUsage(overview.cpuCores, overview.cpuLimitCores, cores)),
    stat("Managed RAM used / limit", formatUsage(overview.ramBytes, overview.ramLimitBytes, bytes)),
    stat("Last observed", localTime(pool.lastObservedAt)),
  );
  panel.append(head, node("p", "muted", `${pool.queue} · ${pool.region}`), information);
  if (pool.desired !== null && pool.inFlight !== pool.desired) {
    panel.append(node("p", "notice", pool.inFlight < pool.desired
      ? "In-flight runner count is below the scaling target."
      : "In-flight runner count is above the scaling target."));
  }
  if (pool.queueAgents === null) {
    panel.append(node("p", "muted", "Buildkite queue data is unavailable. Agent state, current jobs, and runner releases could not be confirmed."));
  }
  if (pool.control?.policyNotice) {
    panel.append(node("p", "notice", describePolicyIssues(pool.control.policyNotice.issues)));
  }
  if (pool.control?.inventoryFailure) {
    panel.append(node("p", "notice", describeInventoryFailure(pool.control.inventoryFailure)));
  }
  const session = currentSession;
  const power = renderPoolPower(pool, session);
  if (power) panel.append(power);
  if (session?.capabilities.pool.includes("view-policy")) {
    const settings = node("button", "button secondary", "Settings");
    settings.type = "button";
    settings.addEventListener("click", () => openPoolSettings(settingsDialog, pool.id, session, () => { void poll(); }));
    panel.append(settings);
  }
  if (session?.capabilities.pool.includes("set-runner-name-pattern")) {
    const configuration = node("button", "button secondary", "Runner configuration");
    configuration.type = "button";
    configuration.addEventListener("click", () => openPoolConfiguration(settingsDialog, pool.id, session, () => { void poll(true); }));
    panel.append(configuration);
  }
  if (poolArchiveEnabled && session?.capabilities.pool.includes("delete-pool") && pool.observed === 0 && pool.revision !== null) {
    const remove = node("button", "button secondary", "Delete empty pool");
    remove.type = "button";
    remove.disabled = deletingPools.has(pool.id);
    remove.addEventListener("click", async () => {
      if (!sameAccess(currentSession, session) || deletingPools.has(pool.id) ||
          !window.confirm(`Remove empty pool ${pool.name} from management? Its history is kept.`)) return;
      deletingPools.add(pool.id);
      remove.disabled = true;
      poolActionStatus.textContent = "Deleting pool…";
      try {
        const response = await send(`/v1/pools/${encodeURIComponent(pool.id)}`, session, "DELETE", { revision: pool.revision });
        if (!sameAccess(currentSession, session)) return;
        if (response.status === 204) {
          poolActionStatus.textContent = `Pool ${pool.name} was deleted.`;
          await poll(true);
          return;
        }
        poolActionStatus.textContent = response.status === 409
          ? "The pool changed or still has work in progress. Review it before trying again."
          : "The pool could not be deleted.";
      } catch {
        if (sameAccess(currentSession, session)) poolActionStatus.textContent = "The manager did not answer. Refresh before trying again.";
      } finally {
        if (sameAccess(currentSession, session)) {
          deletingPools.delete(pool.id);
          if (remove.isConnected) remove.disabled = false;
          else void poll();
        }
      }
    });
    panel.append(remove);
  }
  if (overview.agentsWithoutContainer.length > 0) panel.append(renderQueueAgents(overview.agentsWithoutContainer));
  return panel;
}

function setOptions(select: HTMLSelectElement, label: string, entries: Iterable<readonly [string, string]>) {
  const selected = select.value;
  const options = [...new Map(entries)];
  options.sort((left, right) => left[1].localeCompare(right[1], undefined, { numeric: true }));
  // Preserve both selection and focus when a poll leaves the options unchanged.
  const current = [...select.options];
  if (current.length === options.length + 1 &&
      options.every(([value, name], index) => current[index + 1]?.value === value && current[index + 1]?.text === name)) {
    return;
  }
  select.replaceChildren(new Option(label, ""), ...options.map(([value, name]) => new Option(name, value)));
  if (options.some(([value]) => value === selected)) select.value = selected;
}

function namePairs(values: Iterable<string>): Array<readonly [string, string]> {
  return [...new Set(values)].map((name) => [name, name]);
}

function formatUsage(value: number | null, limit: number | null, format: (n: number | null) => string) {
  const formatted = `${format(value)} / ${format(limit)}`;
  return value !== null && limit !== null && limit > 0 ? `${formatted} (${percent.format(value / limit)})` : formatted;
}

function jobLabel(job: Job): Node {
  const href = safeJobUrl(job.webUrl);
  if (!href) return document.createTextNode(job.label || "Job label unavailable");

  const link = node("a", "job-link", job.label || "Open job in Buildkite");
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function jobContent(agent: ContainerRow["agent"]): string | Node {
  if (agent?.job) return jobLabel(agent.job);
  if (agent?.activity === "busy") return "Job details unavailable";
  if (agent?.activity === "idle") return "No current job";
  return "Job status unavailable";
}

function jobInTable(row: ContainerRow): HTMLTableCellElement {
  const cell = node("td");
  cell.append(jobContent(row.agent));
  return cell;
}

function renderRow(row: ContainerRow): HTMLTableRowElement {
  const tr = node("tr");
  tr.dataset.rowKey = row.key;
  const worker = node("td");
  const heading = node("button", "worker-button", row.worker);
  heading.type = "button";
  heading.setAttribute("aria-haspopup", "dialog");
  heading.addEventListener("click", () => {
    detailKey = row.key;
    renderDetail(row);
    detail.showModal();
  });
  worker.append(heading, node("small", undefined, `${row.pool.name} · ${row.pod.region}`), node("small", undefined, row.container.name));

  const state = node("td");
  state.append(badge(row.state, stateStyles[row.state]));
  if (row.pod.agentStatusUnavailable) {
    state.append(node("small", undefined, "Buildkite status unavailable"));
  } else if (row.pod.agentAmbiguous) {
    state.append(node("small", undefined, "Multiple registrations claim this pod"));
  } else if (row.state === "Draining" && row.pod.agent === "unknown") {
    state.append(node("small", undefined, "Agent registration unknown"));
  }
  state.append(node("small", undefined, containerStatusLabel(row.container)));

  const cpu = node("td", undefined, cores(row.pod.cpuCores));
  cpu.append(node("small", undefined, `Limit ${cores(row.pod.cpuLimitCores)}`));
  const ram = node("td", undefined, bytes(row.pod.ramBytes));
  ram.append(node("small", undefined, `Limit ${bytes(row.pod.ramLimitBytes)}`));
  tr.append(worker, state, jobInTable(row), cpu, ram, node("td", undefined, row.runner.release || "Unknown"));
  return tr;
}

function restoreRowFocus(key: string, selector = ".worker-button"): boolean {
  const row = [...tableBody.querySelectorAll<HTMLTableRowElement>("tr[data-row-key]")]
    .find((element) => element.dataset.rowKey === key);
  const control = row?.querySelector<HTMLElement>(selector);
  control?.focus({ preventScroll: true });
  return control !== null && control !== undefined;
}

function renderRows() {
  const filtered = selectRows(rows, {
    worker: search.value, pool: poolFilter.value, region: regionFilter.value,
    state: stateFilter.value, release: releaseFilter.value,
  }, sortField, sortDirection);

  const focus = document.activeElement;
  const key = tableBody.contains(focus) ? focus?.closest<HTMLTableRowElement>("tr")?.dataset.rowKey : undefined;
  const selector = focus?.classList.contains("job-link") ? ".job-link" : ".worker-button";
  tableBody.replaceChildren(...filtered.map(renderRow));
  if (key && !restoreRowFocus(key, selector) && !restoreRowFocus(key)) search.focus({ preventScroll: true });

  const label = `${count(filtered.length)} of ${count(rows.length)} observed`;
  if (rowCount.textContent !== label) rowCount.textContent = label;
  rowEmpty.hidden = filtered.length !== 0;
  if (!rowEmpty.hidden) {
    rowEmpty.textContent = rows.length ? "No containers match these filters." :
      completeCoverage ? "No managed runner containers have been observed." :
        "Container observations are unavailable for some pools.";
  }
}

function detailSection(title: string, entries: Array<[string, string | Node]>): HTMLElement {
  const section = node("section", "dialog-section");
  const values = node("dl", "dialog-data");
  for (const [label, value] of entries) values.append(stat(label, value));
  section.append(node("h3", undefined, title), values);
  return section;
}

function renderDetail(row: ContainerRow) {
  runnerActions.update(row, currentSession, runnerActionGates);
  detailHeading.textContent = row.worker;
  const { pool, runner, pod, agent, container } = row;
  const agentState = pod.agent === "unknown" ? "Unknown" : row.state;
  const currentJob = agent?.job;
  const restoreJobFocus = document.activeElement?.classList.contains("job-link");

  detailContent.replaceChildren(
    detailSection("Container", [
      ["Pool", pool.name], ["Queue", pool.queue], ["Region", pod.region], ["Runner", runner.name],
      ["Runner ID", runner.id], ["Pod ID", pod.id], ["Container", container.name], ["Container ID", container.id],
      ["Pod state", pod.status], ["Container status", container.status ?? (container.ready ? "Ready" : "Unready")],
      ["Restarts", count(container.restarts)], ["Exit code", count(container.exitCode)],
      ["First seen", localTime(pod.firstSeenAt)], ["Pool last observed", localTime(pool.lastObservedAt)],
      ["Release", runner.release || "Unknown"], ["Image digest", runner.digest ?? "Unknown"],
    ]),
    detailSection("Buildkite agent", [
      ["Status", badge(agentState, stateStyles[agentState])],
      ["Agent ID", agent?.id ?? "Unknown"],
      ["Activity", agent?.activity === "busy" ? "Busy" : agent?.activity === "idle" ? "Idle" : "Unknown"],
      ["Paused", agent?.paused == null ? "Unknown" : agent.paused ? "Yes" : "No"],
      ["Current job", currentJob ? jobLabel(currentJob) : agent?.activity === "idle" ? "No current job" : "Unknown"],
      ["Job started", localTime(currentJob?.startedAt ?? null)],
    ]),
    detailSection("Pod resources", [
      ["CPU used / limit", formatUsage(pod.cpuCores, pod.cpuLimitCores, cores)],
      ["RAM used / limit", formatUsage(pod.ramBytes, pod.ramLimitBytes, bytes)],
      ["Ephemeral storage used / limit", formatUsage(pod.ephemeralBytes, pod.ephemeralLimitBytes, bytes)],
      ["Outbound rate", pod.egressBytesPerSecond === null ? "Unknown" : `${bytes(pod.egressBytesPerSecond)}/s`],
    ]),
    // The runner's own report: job code can change it, so it is labelled and nothing else uses it.
    ...(pod.reported ? [detailSection("Reported by the runner", [
      ["Reported", localTime(pod.reported.receivedAt)],
      ["Current job peak RAM", pod.reported.job?.peakMemoryBytes == null ? "No current job" : bytes(pod.reported.job.peakMemoryBytes)],
      ["Current job CPU", pod.reported.job?.cpuSeconds == null ? "No current job" : `${pod.reported.job.cpuSeconds.toFixed(1)} CPU-seconds`],
      ["Container memory", pod.reported.memoryBytes === null ? "Unknown" : bytes(pod.reported.memoryBytes)],
      ["Memory pressure", pod.reported.memoryPressure === null ? "Unknown" : `${pod.reported.memoryPressure}% (10 s)`],
      ["OOM kills", count(pod.reported.oomKills)],
      ["CPU throttled", pod.reported.throttledSeconds === null ? "Unknown" : `${pod.reported.throttledSeconds.toFixed(1)} s`],
      ["Builds directory", pod.reported.buildsBytes === null ? "Unknown" : bytes(pod.reported.buildsBytes)],
      ["Left running after jobs", pod.reported.leftovers.length ? pod.reported.leftovers.join(", ") : "Nothing"],
    ])] : []),
  );
  // Container logs, read on request for roles that may see them; they can include agent and hook output.
  // They are this row's pod and container only. The section is kept across the view's refreshes, so
  // loaded lines stay until another runner, pod or container is shown.
  if (currentSession?.capabilities.pool.includes("view-logs")) {
    const where = { runnerId: runner.id, pod: pod.id, container: container.name };
    const key = JSON.stringify(where);
    if (logsView?.key !== key) {
      const section = node("section", "dialog-section");
      const button = node("button", "button secondary", "Show recent logs") as HTMLButtonElement;
      button.type = "button";
      const output = node("div");
      button.addEventListener("click", () => void loadLogs(where, output));
      section.append(node("h3", undefined, "Logs"), button, output);
      logsView = { key, section };
    }
    detailContent.append(logsView.section);
  }
  if (restoreJobFocus) detailContent.querySelector<HTMLAnchorElement>(".job-link")?.focus({ preventScroll: true });
}

function renderFleet(data: FleetResponse) {
  runnerActionGates = data.runnerActions;
  completeCoverage = data.totals.observedPools === data.totals.totalPools;
  rows = containerRows(data.pools);
  if (currentSession) maintenance.update(currentSession, data.pools, rows);
  fleet.hidden = false;
  renderTotals(data.totals);

  poolsList.replaceChildren(...data.pools.map((pool) => renderPool(pool, data.poolArchiveEnabled === true)));
  createPoolButton.hidden = !currentSession?.capabilities.installation.includes("create-pool");
  if (createPoolButton.hidden && poolCreation.open) poolCreation.close();
  poolCoverage.textContent = `${count(data.totals.observedPools)} of ${count(data.totals.totalPools)} observed` +
    (data.runnerActions?.writesEnabled === false ? " · Provider writes are off" : "");
  poolEmpty.hidden = data.pools.length !== 0;
  poolEmpty.textContent = "No pools are available to this account.";

  setOptions(poolFilter, "All pools", data.pools.map((pool) => [pool.id, pool.name] as const));
  setOptions(regionFilter, "All regions", namePairs(rows.map((row) => row.pod.region)));
  setOptions(stateFilter, "All states", namePairs(rows.map((row) => row.state)));
  setOptions(releaseFilter, "All releases", namePairs(rows.map((row) => row.runner.release).filter(Boolean)));
  renderRows();

  if (detail.open && detailKey) {
    const row = rows.find((container) => container.key === detailKey);
    if (row) renderDetail(row);
    else {
      detail.close();
      detailContent.replaceChildren();
      detailHeading.textContent = "Runner container";
    }
  }
  update.textContent = `Last fetched ${timeShort.format(new Date())}`;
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
    // Each request gets its own nine seconds, so a slow session lookup
    // doesn't use up the fleet request's time.
    const init = (): RequestInit => ({
      credentials: "same-origin", redirect: "error", cache: "no-store",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]),
    });
    const sessionResponse = await fetch("/v1/session", init());
    if (sessionResponse.status === 401 || sessionResponse.status === 403) {
      showSignedOut();
      return;
    }
    if (!sessionResponse.ok) throw new Error("session-unavailable");
    const session = await sessionResponse.json() as Session;
    if (controller.signal.aborted) return;
    signIn.hidden = true;
    accountLoaded = true;
    if (!sameAccess(displayedAccess, session)) {
      resetAccountViews();
      clearFleet();
      search.value = "";
      renderNotice("Loading fleet observations…");
    }
    // Set after any reset, so the first render's pool cards offer Settings.
    currentSession = session;

    let data: FleetResponse;
    if (!forceFleet && streamedFleet && Date.now() - streamedFleet.at < 15_000) {
      data = streamedFleet.data;
    } else {
      const response = await fetch("/v1/fleet", init());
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
      search.value = "";
      // The chart belongs to the old access: hide it, and fetch it again on the next matching poll.
      history.hide();
      usage.hide();
      alerts.hide();
      activity.hide();
      releases.hide();
      historyPools = "";
      throw new Error("fleet-access-changed");
    }
    renderFleet(data);
    displayedAccess = data.access;
    // Refresh the history chart only when the set of visible pools changes.
    const historyChoices = [...data.pools.map(({ id, name }) => ({ id, name })),
      ...(data.archivedPools ?? []).filter((id) => !data.pools.some((pool) => pool.id === id))
        .map((id) => ({ id, name: `${id} (archived)` }))];
    const poolKey = JSON.stringify(historyChoices);
    if (poolKey !== historyPools) {
      historyPools = poolKey;
      history.setPools(historyChoices);
      usage.show(session, historyChoices);
      alerts.show();
      activity.show();
      releases.show(session);
    } else releases.poll();
    openFleetStream(session);
    // Load the fleet capacity form until it succeeds, then refresh it each poll unless someone is editing it.
    const editing = fleetCapacity.contains(document.activeElement) || fleetCapacity.dataset.dirty === "1";
    if (!capacityLoading && (capacityShownFor !== session.githubUserId || !editing)) {
      const account = session.githubUserId;
      capacityLoading = true;
      void renderFleetCapacity(fleetCapacity, session, undefined, true).then((loaded) => {
        if (loaded && currentSession?.githubUserId === account) capacityShownFor = account;
      }).finally(() => { capacityLoading = false; });
    }
    accountName.textContent = session.login;
    accountRole.textContent = roleLabels[session.role];
    identity.hidden = false;
    if (data.totals.observedPools < data.totals.totalPools) {
      renderNotice("Some pool observations are unavailable. Fleet totals may be unknown.", "warning");
    } else renderNotice();
  } catch {
    if (controller.signal.aborted) return;
    if (fleetStream) closeFleetStream(60_000);
    clearFleet();
    renderNotice(accountLoaded ? "Fleet observations are temporarily unavailable." : "The session is temporarily unavailable.", "warning");
  } finally {
    inFlight = null;
    refresh.hidden = signedOut;
    refresh.removeAttribute("aria-disabled");
    const refreshNow = forceNextPoll || controller.signal.aborted;
    if (!document.hidden && !signedOut) schedule(refreshNow ? 0 : 10_000);
  }
}

search.addEventListener("input", renderRows);
for (const select of [poolFilter, regionFilter, stateFilter, releaseFilter]) {
  select.addEventListener("change", renderRows);
}
for (const button of sortButtons) {
  button.addEventListener("click", () => {
    const selected = button.dataset.sort as SortField;
    sortDirection = sortField === selected && sortDirection === "ascending" ? "descending" : "ascending";
    sortField = selected;
    for (const header of sortButtons) {
      const cell = header.closest("th");
      if (header === button) cell?.setAttribute("aria-sort", sortDirection);
      else cell?.removeAttribute("aria-sort");
    }
    renderRows();
  });
}
detail.addEventListener("close", () => {
  runnerActions.clear();
  if (!fleet.hidden && detailKey && !restoreRowFocus(detailKey)) search.focus();
  detailKey = null;
});
refresh.addEventListener("click", () => {
  void poll(true);
  usage.refresh();
  alerts.refresh();
  activity.refresh();
  releases.refresh();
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

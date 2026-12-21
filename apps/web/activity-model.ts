import {
  isInstallationAdmin,
  poolCapabilities,
  type PoolScopes,
} from "./settings.ts";
/** Activity and alert entries as MagicKites sends them, and their wording. */

import {
  describePolicyIssues,
  type PoolPolicyIssue,
} from "../../packages/control/activity/policy.ts";
import type { InventoryFailure } from "../../packages/control/store/operations.ts";
import {
  dashboardHref,
  settingsPages,
  type SettingsPage,
} from "./dashboard-navigation.ts";
import { activityLabels, humanizeCode } from "./dashboard-labels.ts";
import { csvCell } from "./fleet-model.ts";
import { formatDuration } from "./format.ts";

export type AlertSeverity = "critical" | "warning" | "info";
export type AlertStatus = "open" | "acknowledged" | "resolved";
export type AlertStatusFilter = "open" | "acknowledged" | "resolved";

export interface AlertView {
  key?: string;
  kind: string;
  severity: AlertSeverity;
  status?: AlertStatus;
  message: string;
  count?: number;
  firstSeenAt?: number;
  lastSeenAt?: number;
  acknowledgedBy?: string | null;
  acknowledgedAt?: number | null;
  resolvedAt?: number | null;
  poolId?: string;
  poolName?: string;
  runnerId?: string;
  runnerName?: string;
  podId?: string;
  link?: string;
  technicalDetail?: string;
}

export interface AlertsPayload {
  alerts: AlertView[];
  resolved?: AlertView[];
  openCount?: number;
  criticalOpenCount?: number;
  counts?: {
    open: number;
    acknowledged: number;
    resolved: number;
    info?: number;
  };
}

export interface AlertSession {
  githubUserId?: number;
  scopes?: PoolScopes;
  role?: "read-only" | "manager" | "admin";
  pools?: "*" | readonly string[];
  csrfToken: string;
  capabilities: { pool: readonly string[]; installation: readonly string[] };
}

export function alertKey(alert: AlertView, index: number): string {
  return (
    alert.key ?? `${alert.kind}:${alert.poolId ?? ""}:${alert.podId ?? index}`
  );
}

export function openActionableAlerts(
  payload: AlertsPayload | undefined,
): AlertView[] {
  if (!payload?.alerts) return [];
  return payload.alerts.filter(
    (alert) => (alert.status ?? "open") === "open" && alert.severity !== "info",
  );
}

export function countOpenAlerts(payload: AlertsPayload | undefined): {
  open: number;
  critical: number;
} {
  if (!payload) return { open: 0, critical: 0 };
  if (typeof payload.openCount === "number") {
    const critical =
      typeof payload.criticalOpenCount === "number"
        ? payload.criticalOpenCount
        : openActionableAlerts(payload).filter(
            (alert) => alert.severity === "critical",
          ).length;
    return { open: payload.openCount, critical };
  }
  const openAlerts = openActionableAlerts(payload);
  return {
    open: openAlerts.length,
    critical: openAlerts.filter((alert) => alert.severity === "critical")
      .length,
  };
}

export function alertFilterCounts(payload: AlertsPayload | undefined): {
  open: number;
  acknowledged: number;
  resolved: number;
  info: number;
} {
  if (!payload) return { open: 0, acknowledged: 0, resolved: 0, info: 0 };
  if (payload.counts) {
    return {
      open: payload.counts.open,
      acknowledged: payload.counts.acknowledged,
      resolved: payload.counts.resolved,
      info: payload.counts.info ?? 0,
    };
  }
  let open = 0;
  let acknowledged = 0;
  let info = 0;
  let resolvedFromActive = 0;
  for (const alert of payload.alerts) {
    const status = alert.status ?? "open";
    if (status === "acknowledged") acknowledged++;
    else if (status === "resolved") resolvedFromActive++;
    else if (alert.severity === "info") info++;
    else open++;
  }
  return {
    open,
    acknowledged,
    resolved: payload.resolved ? payload.resolved.length : resolvedFromActive,
    info,
  };
}

export function filterAlertsByStatus(
  payload: AlertsPayload | undefined,
  filter: AlertStatusFilter,
): AlertView[] {
  if (!payload) return [];
  if (filter === "open") {
    return payload.alerts.filter(
      (alert) => (alert.status ?? "open") === "open",
    );
  }
  if (filter === "acknowledged") {
    return payload.alerts.filter((alert) => alert.status === "acknowledged");
  }
  return (
    payload.resolved ??
    payload.alerts.filter((alert) => alert.status === "resolved")
  );
}

export function canManageAlert(
  session: AlertSession | null,
  alert: AlertView,
): boolean {
  if (!session || !alert.key) return false;
  if (alert.poolId) {
    const hasPoolAdmin =
      poolCapabilities(session, alert.poolId).includes("manage-alerts") ||
      (!session.scopes && session.role === "admin");
    const inPoolScope =
      session.pools === undefined ||
      session.pools === "*" ||
      session.pools.includes(alert.poolId);
    return hasPoolAdmin && inPoolScope;
  }
  return (
    session.capabilities.installation.includes("manage-alerts") ||
    (!session.scopes && session.role === "admin" && session.pools === "*")
  );
}

type Access = AlertSession | null | undefined;

function poolAllows(
  session: Access,
  poolId: string,
  actions: readonly string[],
): boolean {
  if (!session) return false;
  const granted = poolCapabilities(session, poolId);
  return actions.some((action) => granted.includes(action));
}

/** A settings page this viewer can open, or null when the page would refuse them. */
export function settingsPageHref(
  page: SettingsPage,
  session: Access,
): string | null {
  const access = session?.capabilities;
  const admin = Boolean(session && isInstallationAdmin(session));
  const fleetPolicy =
    access?.installation.includes("view-policy") ||
    access?.installation.includes("set-application-quota");
  const allowed =
    page === "github" || page === "api-usage"
      ? admin
      : page === "limits"
        ? fleetPolicy || access?.pool.includes("view-policy")
        : page === "bunny"
          ? fleetPolicy
          : page === "buildkite"
            ? access?.installation.includes("create-pool") ||
              access?.pool.includes("view-status")
            : true;
  return allowed ? dashboardHref({ section: "settings", page }) : null;
}

/** The pool page where a pool problem is fixed, or the pool overview when this viewer can't open it. */
export function poolFixHref(
  poolId: string,
  page: "scaling" | "capacity" | "runner-setup",
  session: Access,
): string {
  const overview = dashboardHref({ section: "pools", poolId });
  if (page === "runner-setup")
    return poolAllows(session, poolId, [
      "set-runner-resources",
      "set-runner-name-pattern",
    ])
      ? dashboardHref({ section: "pools", poolId, subpage: "runner-setup" })
      : overview;
  return poolAllows(session, poolId, ["view-policy"])
    ? dashboardHref({
        section: "pools",
        poolId,
        subpage: "settings",
        settingsSection: page,
      })
    : overview;
}

/** Scaling policy problems open Scaling, a missing pool maximum opens Capacity, and a missing fleet maximum opens Limits. */
export function policyIssuesHref(
  poolId: string,
  issues: readonly PoolPolicyIssue[],
  session: Access,
): string {
  const policy = issues.some(
    (issue) =>
      issue === "missing-scaling-policy" || issue === "invalid-scaling-policy",
  );
  if (!policy && issues.includes("missing-pool-ceiling"))
    return poolFixHref(poolId, "capacity", session);
  if (!policy && issues.includes("missing-fleet-ceiling"))
    return (
      settingsPageHref("limits", session) ??
      dashboardHref({ section: "pools", poolId })
    );
  return poolFixHref(poolId, "scaling", session);
}

const policyIssueOrder: readonly PoolPolicyIssue[] = [
  "missing-scaling-policy",
  "invalid-scaling-policy",
  "missing-pool-ceiling",
  "missing-fleet-ceiling",
];

/** A scaling-paused alert names its issues only in its message, which describePolicyIssues writes in this order. */
function alertPolicyIssues(alert: AlertView): readonly PoolPolicyIssue[] {
  for (let mask = 1; mask < 1 << policyIssueOrder.length; mask++) {
    const issues = policyIssueOrder.filter((_, bit) => mask & (1 << bit));
    if (describePolicyIssues(issues, alert.poolName) === alert.message)
      return issues;
  }
  return [];
}

/** Where an alert's problem is inspected or fixed, ahead of the manager's own link. */
function alertFixHref(alert: AlertView, session: Access): string | null {
  const { poolId } = alert;
  if (!poolId) return null;
  if (alert.runnerId)
    return dashboardHref({
      section: "runners",
      runnerId: alert.runnerId,
      ...(alert.podId && { pod: alert.podId }),
    });
  if (alert.kind === "scaling-paused")
    return policyIssuesHref(poolId, alertPolicyIssues(alert), session);
  if (alert.kind === "pod-limits-exceeded")
    return poolFixHref(poolId, "runner-setup", session);
  if (alert.kind === "agents-unknown")
    return settingsPageHref("buildkite", session);
  return null;
}

function alertManagerHref(alert: AlertView, session: Access): string | null {
  let href: string | null = null;
  if (
    typeof alert.link === "string" &&
    // The manager sends the creation URL for alerts on a pool named "new".
    !(alert.poolId === "new" && alert.link === "#/pools/new") &&
    /^#\/[A-Za-z0-9/_%?=&.-]*$/.test(alert.link)
  ) {
    href = alert.link;
  } else if (alert.poolId) {
    href = dashboardHref({ section: "pools", poolId: alert.poolId });
  } else if (alert.kind.startsWith("budget")) {
    href = "#/costs/budgets";
  } else if (
    alert.kind === "quota-hold" ||
    alert.kind === "database-size" ||
    alert.kind === "inventory-startup-failed" ||
    alert.kind === "bunny-statistics-permission-missing"
  ) {
    href = "#/settings";
  } else if (alert.kind === "heartbeat-late") {
    href = "#/activity";
  }
  if (!href) return null;
  if (href === "#/usage/budgets") href = "#/costs/budgets";
  if (href === "#/settings") {
    if (alert.kind === "quota-hold") href = "#/settings/limits";
    if (alert.kind === "github-reconcile-stale") href = "#/settings/github";
    if (
      alert.kind === "inventory-startup-failed" ||
      alert.kind === "bunny-statistics-permission-missing"
    )
      href = "#/settings/bunny";
  }
  const page = settingsPages.find(({ id }) => href === `#/settings/${id}`)?.id;
  if (page === "api-usage" && alert.kind === "buildkite-jobs-unavailable")
    return (
      settingsPageHref(page, session) ??
      (session?.capabilities.pool.includes("view-status")
        ? dashboardHref({ section: "settings", page: "buildkite" })
        : null)
    );
  return page ? settingsPageHref(page, session) : href;
}

function alertLinkLabel(alert: AlertView, href: string): string {
  if (href.startsWith("#/runners/"))
    return alert.runnerName ? `View ${alert.runnerName} →` : "View runner →";
  if (/^#\/pools\/[^/]+\/settings\/scaling$/.test(href))
    return "Open scaling settings →";
  if (/^#\/pools\/[^/]+\/settings\/capacity$/.test(href))
    return "Open capacity settings →";
  if (/^#\/pools\/[^/]+\/runner-setup$/.test(href))
    return "Open runner setup →";
  if (href.startsWith("#/pools/"))
    return alert.runnerName
      ? `View ${alert.runnerName} in pool →`
      : "View pool →";
  if (href.startsWith("#/jobs")) return "View jobs →";
  if (href === "#/costs/budgets") return "View budgets →";
  if (href.startsWith("#/usage")) return "View costs →";
  if (href === "#/settings/api-usage") return "View API usage →";
  if (href.startsWith("#/settings")) return "Open settings →";
  if (href === "#/activity") return "View alerts →";
  return "Open details →";
}

/** The page where an alert is inspected or fixed, checked against what this viewer can open. */
export function safeAlertLink(
  alert: AlertView,
  session: AlertSession | null = null,
): { href: string; label: string } | null {
  const href = alertFixHref(alert, session) ?? alertManagerHref(alert, session);
  return href ? { href, label: alertLinkLabel(alert, href) } : null;
}

/** Names the condition an alert reports, so a page's own notice for that condition and the alert show once. */
export function alertCondition(
  alert: Pick<AlertView, "kind" | "poolId">,
): string {
  return `${alert.kind}:${alert.poolId ?? ""}`;
}

export interface ActivityView {
  at: number;
  kind:
    | "operation"
    | "settings"
    | "capacity"
    | "budget"
    | "release"
    | "control-loop";
  poolId: string | null;
  actor: string;
  action: string;
  detail?: unknown;
  operation?: {
    id: string;
    phase: string;
    reason: string;
    target: unknown;
    errorCode: string | null;
    finished: boolean;
    uncertain: boolean;
    startedAt?: number | null;
    lastOutcome: string | null;
    refusedRunner?: string;
    imageDrift?: { recorded: string; live: string };
    inventoryFailure?: InventoryFailure;
    smokeRetry?: { actor: string; at: number };
  };
}

export type ActivityFilter =
  "all" | "operation" | "settings" | "budget" | "attention";

const rateCardActivityActions = new Set([
  "rate-card-added",
  "rate-card-replaced",
  "rate-card-retired",
  "default-rate-card-updated",
]);

export function matchesActivityFilter(
  entry: ActivityView,
  filter: ActivityFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "operation") return entry.kind === "operation";
  if (filter === "settings") {
    return (
      entry.kind === "settings" ||
      entry.kind === "capacity" ||
      entry.kind === "release" ||
      (entry.kind === "budget" && rateCardActivityActions.has(entry.action))
    );
  }
  if (filter === "budget") return entry.kind === "budget";
  if (entry.kind === "control-loop") return true;
  if (entry.kind === "budget" && entry.action === "hold-latched") return true;
  return (
    entry.kind === "operation" &&
    entry.operation !== undefined &&
    (entry.operation.phase === "needs_attention" ||
      entry.operation.phase === "deferred" ||
      entry.operation.errorCode !== null ||
      entry.operation.inventoryFailure !== undefined)
  );
}

export function hasActivityTime(
  value: number | null | undefined,
): value is number {
  return (
    typeof value === "number" && Number.isFinite(new Date(value).getTime())
  );
}

export function operationDurationMs(entry: ActivityView): number | null {
  if (
    entry.kind !== "operation" ||
    !hasActivityTime(entry.at) ||
    !hasActivityTime(entry.operation?.startedAt)
  )
    return null;
  const delta = entry.at - entry.operation.startedAt;
  return Number.isFinite(delta) && delta >= 0 ? delta : null;
}

export function describeOperationPhase(
  phase: string,
  finished: boolean,
): string {
  if (!finished) {
    if (phase === "queued" || phase === "pending") return "waiting to start";
    if (phase === "deferred") return "postponed";
    if (phase === "needs_attention") return "needs attention";
    return "in progress";
  }
  if (phase === "done") return "done";
  if (phase === "deferred") return "postponed";
  if (phase === "needs_attention") return "needs attention";
  if (phase === "failed") return "failed";
  if (phase === "canceled" || phase === "cancelled") return "canceled";
  return "finished";
}

export function describeEventKind(kind: string): string {
  switch (kind) {
    case "operation":
      return activityLabels.categories.operation;
    case "control-loop":
      return activityLabels.categories["control-loop"];
    case "settings":
      return activityLabels.categories.settings;
    case "capacity":
      return activityLabels.categories.capacity;
    case "release":
      return activityLabels.categories.release;
    case "budget":
      return activityLabels.categories.budget;
    default:
      return "Activity";
  }
}

export function describeOperationAction(action: string): string {
  switch (action) {
    case "pause-agent":
      return "Pause runner";
    case "resume-agent":
      return "Resume runner";
    case "replace-runner":
      return "Replace runner";
    case "retire-runner":
      return "Shut down runner";
    case "scale":
    case "scale-pool":
      return "Scale pool";
    case "scale-up":
      return "Add runners";
    case "scale-down":
      return "Remove runners";
    case "power-off":
      return "Turn pool off";
    case "power-on":
      return "Turn pool on";
    case "rollout":
    case "release-rollout":
      return "Update runner version";
    case "pause-all":
      return "Pause all runners";
    case "drain-all":
    case "stop-all":
      return "Stop all runners";
    case "create-pool":
      return "Create pool";
    case "delete-pool":
      return "Delete pool";
    case "update-pool":
      return "Update runner setup";
    case "cancel-job":
      return "Cancel job";
    case "reorder-job":
      return "Move job in queue";
    case "retry-job":
      return "Retry job";
    case "dismiss-github-job":
      return "Dismiss GitHub job";
    case "retry-build":
      return "Retry failed jobs";
    case "pause-intake":
      return "Pause pool intake";
    case "resume-intake":
      return "Resume pool intake";
    case "set-wait-threshold":
      return "Change wait alert";
    default:
      return action.replace(/[-_]+/g, " ");
  }
}

export function activityCategory(entry: ActivityView): {
  label: string;
  tone?: "attention" | "active" | "good" | "critical";
} {
  switch (entry.kind) {
    case "operation": {
      const op = entry.operation;
      if (
        op &&
        (op.phase === "needs_attention" ||
          op.phase === "deferred" ||
          op.errorCode !== null ||
          op.inventoryFailure)
      ) {
        return {
          label: activityLabels.categories.operation,
          tone: "attention",
        };
      }
      if (op?.finished && op.phase === "done")
        return { label: activityLabels.categories.operation, tone: "good" };
      return { label: activityLabels.categories.operation, tone: "active" };
    }
    case "control-loop":
      return {
        label: activityLabels.categories["control-loop"],
        tone: "attention",
      };
    case "settings":
      return { label: activityLabels.categories.settings };
    case "capacity":
      return { label: activityLabels.categories.capacity };
    case "release":
      return { label: activityLabels.categories.release };
    case "budget":
      return {
        label: activityLabels.categories.budget,
        ...(entry.action === "hold-latched" ? { tone: "critical" } : {}),
      };
  }
}

export function filterActivityEntries(
  entries: readonly ActivityView[],
  filter: ActivityFilter,
  rawQuery = "",
  pool = "",
): ActivityView[] {
  const query = rawQuery.trim().toLowerCase();
  return entries.filter((entry) => {
    if (!matchesActivityFilter(entry, filter)) return false;
    if (pool === "__fleet__") {
      if (entry.poolId !== null) return false;
    } else if (pool && entry.poolId !== pool) {
      return false;
    }
    if (!query) return true;
    return (
      describeActivity(entry).toLowerCase().includes(query) ||
      entry.action.toLowerCase().includes(query) ||
      entry.actor.toLowerCase().includes(query) ||
      (entry.poolId ?? "fleet").toLowerCase().includes(query) ||
      (entry.operation?.id ?? "").toLowerCase().includes(query) ||
      (entry.operation?.phase ?? "").toLowerCase().includes(query) ||
      (entry.operation?.errorCode ?? "").toLowerCase().includes(query)
    );
  });
}

export function activityToCsv(entries: readonly ActivityView[]): string {
  const header = [...activityLabels.csvHeaders];
  const lines = [header.join(",")];
  for (const entry of entries) {
    const duration = operationDurationMs(entry);
    lines.push(
      [
        hasActivityTime(entry.at) ? new Date(entry.at).toISOString() : "",
        activityCategory(entry).label,
        entry.poolId ?? "fleet",
        who(entry.actor),
        describeOperationAction(entry.action),
        duration === null ? "" : (duration / 1_000).toFixed(1),
        describeActivity(entry),
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

export function activityToJson(entries: readonly ActivityView[]): string {
  return JSON.stringify(
    entries.map((entry) => ({
      at: entry.at,
      timestamp: hasActivityTime(entry.at)
        ? new Date(entry.at).toISOString()
        : null,
      kind: entry.kind,
      poolId: entry.poolId,
      actor: entry.actor,
      action: entry.action,
      durationMs: operationDurationMs(entry),
      summary: describeActivity(entry),
      ...(entry.operation ? { operation: entry.operation } : {}),
    })),
    null,
    2,
  );
}

export function describeInventoryFailure({
  kind,
  retries,
}: InventoryFailure): string {
  const cause =
    kind === "forbidden" || kind === "unauthorized"
      ? "Bunny rejected MagicKites' API key"
      : kind === "rate-limited"
        ? "Bunny rate-limited requests"
        : kind === "unavailable"
          ? "Bunny was temporarily unavailable"
          : `Bunny returned an error (${humanizeCode(kind)})`;
  return `Couldn't list runners on Bunny: ${cause} (${retries} failed ${retries === 1 ? "attempt" : "attempts"}).`;
}

function who(actor: string): string {
  if (actor.startsWith("github:")) return `GitHub user ${actor.slice(7)}`;
  if (actor === "system:control-loop") return "automatic scaling";
  if (actor === "system:operation-engine" || actor === "system:manager")
    return "MagicKites";
  return actor.replace(/^system:/, "");
}

const operationCodeMessages: Readonly<Record<string, string>> = {
  "application-quota": "Bunny app limit reached",
  "fleet-stopped": "fleet is stopped",
  "fleet-stop-cleared": "fleet stop was lifted",
  "pool-off": "pool is turned off",
  "runners-not-ready": "existing runners aren't ready yet",
  "runner-not-ready": "runner isn't ready yet",
  "runner-missing": "runner is no longer present",
  "runner-retiring": "runner is already shutting down",
  "runner-name-taken": "runner name is already in use on Bunny",
  deadline: "timed out before finishing",
  "dispatch-late": "took too long before sending to Bunny",
  "authorization-revoked": "permission was removed",
  "capacity-policy-missing": "scaling limits aren't configured yet",
  "capacity-limit": "runner limit was reached",
  "pool-ceiling": "pool maximum runners reached",
  "fleet-ceiling": "fleet maximum runners reached",
  "pool-image-missing": "pool has no runner image configured",
  "agent-token-unreadable": "saved Buildkite token couldn't be read",
  "agent-not-connected": "runner isn't connected to Buildkite",
  "already-paused": "runner was already paused",
  "not-paused": "runner wasn't paused",
  "invalid-target": "invalid scaling target",
  "unsupported-operation": "unsupported action",
  "create-unconfirmed": "Bunny didn't confirm the new runner yet",
  "duplicate-runner-apps": "more than one Bunny app matched this runner name",
  "app-claimed-elsewhere": "Bunny app is already used by another runner",
  "unattributed-create": "new runner couldn't be matched to this pool",
  "pause-unconfirmed": "Buildkite didn't confirm pausing this runner",
  "resume-unconfirmed": "Buildkite didn't confirm resuming this runner",
  "registration-unknown":
    "runner connection to Buildkite couldn't be confirmed",
  "registration-timeout":
    "runner didn't connect to Buildkite within 15 minutes",
  "retirement-not-verified":
    "safety checks before removing runners haven't passed yet",
  "retirement-identity-invalid": "runner identity on Bunny didn't match",
  "retirement-identity-unknown":
    "couldn't confirm which Bunny app belongs to this runner",
  "retirement-image-drift": "runner image was changed outside MagicKites",
  "retirement-pre-existing-pause": "runner was already paused before removal",
  "replacement-headroom":
    "not enough room under the runner limit to start a replacement first",
  "stale-surplus": "extra runner is no longer idle",
  "budget-hold": "spending stop is active",
  "budget-shutdown-active": "budget shutdown is active",
  "budget-shutdown-released": "budget shutdown was lifted",
  "budget-exhausted": "monthly budget is used up",
  "budget-stale": "budget usage is out of date",
  "budget-missing": "budget usage hasn't been measured yet",
  "budget-unverified":
    "budget estimate hasn't been checked against Bunny's bill yet",
  "budget-unpriced": "some recent usage has no price set",
  "quota-hold": "Bunny app limit reached",
  "writes-disabled": "changes to Bunny are turned off",
  "pod-resource-limit-exceeded": "runner size limits are above Bunny's maximum",
  "ephemeral-storage-high": "temporary disk almost full (10 GB limit)",
  "container-unhealthy":
    "an extra service stopped responding; replacing runner",
  "container-unhealthy-rate-limited":
    "too many extra service replacements; runner paused",
  "container-digest-mismatch":
    "deployed runner image doesn't match the pool's chosen version",
  "container-env-unreadable": "saved sidecar environment couldn't be read",
  "invalid-remote-builder": "remote image builder settings aren't valid",
  "remote-builder-credentials-unreadable":
    "saved remote image builder credentials couldn't be read",
  "delete-ownership-unconfirmed":
    "couldn't confirm this pool owns the Bunny app",
  "upgrade-smoke-failed": "test job on the new runner version failed",
  "upgrade-smoke-unconfirmed":
    "test job on the new runner version wasn't confirmed",
  "upgrade-smoke-superseded": "superseded by a newer version change",
  "upgrade-smoke-not-configured": "version test job isn't configured",
  "upgrade-smoke-cluster-mismatch":
    "version test job is on a different Buildkite cluster",
  "upgrade-smoke-trigger-deadline": "timed out starting the version test job",
  "upgrade-smoke-pool-off":
    "pool was turned off before the version test job ran",
};

export function describeOperationCode(
  code: string | null | undefined,
): string | null {
  if (!code) return null;
  const trimmed = code.trim();
  if (!trimmed) return null;
  if (Object.hasOwn(operationCodeMessages, trimmed))
    return operationCodeMessages[trimmed]!;
  if (trimmed.startsWith("registration-unknown-"))
    return "Buildkite didn't respond";
  if (/^delete-app-refused/.test(trimmed))
    return "Bunny refused to delete the runner";
  if (/^pause-agent-refused/.test(trimmed))
    return "Buildkite refused to pause the runner";
  if (/^resume-agent-refused/.test(trimmed))
    return "Buildkite refused to resume the runner";
  if (trimmed.startsWith("create-"))
    return `Bunny couldn't create the runner (${humanizeCode(trimmed.slice("create-".length))})`;
  if (trimmed.startsWith("pause-"))
    return `Buildkite couldn't pause the runner (${humanizeCode(trimmed.slice("pause-".length))})`;
  if (trimmed.startsWith("resume-"))
    return `Buildkite couldn't resume the runner (${humanizeCode(trimmed.slice("resume-".length))})`;
  if (trimmed.startsWith("upgrade-smoke-"))
    return `version test job couldn't run (${humanizeCode(trimmed.slice("upgrade-smoke-".length))})`;
  if (trimmed.startsWith("budget-"))
    return `blocked by budget (${humanizeCode(trimmed.slice("budget-".length))})`;
  if (trimmed.startsWith("retirement-"))
    return `runner removal paused (${humanizeCode(trimmed.slice("retirement-".length))})`;
  const humanized = humanizeCode(trimmed);
  return humanized || null;
}

function describeRawReason(code: string | null | undefined): string | null {
  return describeOperationCode(code);
}

/** One line for an activity entry: what happened, where, its progress and who started it. */
export function describeActivity(entry: ActivityView): string {
  const where = entry.poolId ? `pool ${entry.poolId}` : "the fleet";
  if (entry.kind === "operation" && entry.operation) {
    const {
      phase,
      finished,
      errorCode,
      lastOutcome,
      uncertain,
      target,
      inventoryFailure,
      refusedRunner,
      smokeRetry,
      imageDrift,
    } = entry.operation;
    if (
      entry.action === "cancel-job" ||
      entry.action === "reorder-job" ||
      entry.action === "retry-job" ||
      entry.action === "dismiss-github-job" ||
      entry.action === "retry-build" ||
      entry.action === "pause-intake" ||
      entry.action === "resume-intake" ||
      entry.action === "set-wait-threshold"
    ) {
      const detail =
        typeof target === "object" && target !== null
          ? (target as Record<string, unknown>)
          : {};
      const label =
        typeof detail.label === "string" && detail.label
          ? detail.label
          : typeof detail.jobId === "string"
            ? detail.jobId
            : "job";
      if (entry.action === "cancel-job") {
        return `Canceled job ${label}${detail.replaceRunner === true ? " and replaced runner" : ""} on ${where}, started by ${who(entry.actor)}.`;
      }
      if (entry.action === "reorder-job") {
        const fromPos =
          typeof detail.oldPosition === "number"
            ? `#${detail.oldPosition}`
            : "";
        const toPos =
          typeof detail.newPosition === "number"
            ? `#${detail.newPosition}`
            : "";
        const fallback =
          detail.requeueFailed === true
            ? " (canceled, requeue failed)"
            : detail.fallbackUsed === true
              ? " (cancel and requeue)"
              : "";
        return `Moved job ${label}${fromPos && toPos ? ` from ${fromPos} to ${toPos}` : ""}${fallback} on ${where}, started by ${who(entry.actor)}.`;
      }
      if (entry.action === "retry-job") {
        const hp = detail.highPriority === true ? " with high priority" : "";
        return `Retried job ${label}${hp} on ${where}, started by ${who(entry.actor)}.`;
      }
      if (entry.action === "dismiss-github-job") {
        return `Dismissed ${label} on ${where}, started by ${who(entry.actor)}.`;
      }
      if (entry.action === "retry-build") {
        const count = Array.isArray(detail.retriedJobIds)
          ? detail.retriedJobIds.length
          : 0;
        const buildNum =
          typeof detail.buildNumber === "number"
            ? ` #${detail.buildNumber}`
            : "";
        const hp = detail.highPriority === true ? " with high priority" : "";
        return `Retried ${count} failed ${count === 1 ? "job" : "jobs"} in build${buildNum}${hp} on ${where}, started by ${who(entry.actor)}.`;
      }
      if (entry.action === "pause-intake") {
        return `Requested an intake pause on ${where}, started by ${who(entry.actor)}.`;
      }
      if (entry.action === "set-wait-threshold") {
        const seconds =
          typeof detail.thresholdSeconds === "number"
            ? detail.thresholdSeconds
            : null;
        const duration =
          seconds !== null
            ? formatDuration(seconds * 1_000)
            : "updated threshold";
        return `Set queue wait alert to ${duration} on ${where}, started by ${who(entry.actor)}.`;
      }
      return `Requested intake resumption on ${where}, started by ${who(entry.actor)}.`;
    }
    const runners =
      typeof target === "object" && target !== null && "runners" in target
        ? ` to ${(target as { runners: number }).runners}`
        : "";
    const code = finished ? errorCode : lastOutcome;
    const writeRefusal =
      code && /^(pause-agent|resume-agent|delete-app)-refused-/.exec(code);
    const refusal = writeRefusal
      ? `${
          writeRefusal[1] === "delete-app"
            ? "Bunny refused to delete the runner"
            : writeRefusal[1] === "pause-agent"
              ? "Buildkite refused to pause the runner"
              : "Buildkite refused to resume the runner"
        }${refusedRunner ? ` for ${refusedRunner}` : ""}`
      : null;
    const reason = refusal ?? describeRawReason(code);
    const phaseLabel = describeOperationPhase(phase, finished);
    const state = !finished
      ? `${phaseLabel}${reason ? `: ${reason}` : ""}`
      : phase === "done"
        ? "done"
        : `${phaseLabel}${reason ? `: ${reason}` : ""}`;
    const confirmation = uncertain ? ", still being confirmed" : "";
    const retried = smokeRetry
      ? ` Smoke check retry requested by ${who(smokeRetry.actor)}.`
      : "";
    const activity = `${describeOperationAction(entry.action)}${runners} on ${where}, ${state}${confirmation}, started by ${who(entry.actor)}.${retried}`;
    if (inventoryFailure)
      return `${activity} ${describeInventoryFailure(inventoryFailure)}`;
    if (imageDrift && code === "retirement-image-drift")
      return `${activity} Bunny runs ${imageDrift.live}; MagicKites recorded ${imageDrift.recorded}.`;
    if (lastOutcome === "delete-ownership-unconfirmed") {
      return `${activity} Couldn't confirm this pool owns the Bunny app, so MagicKites didn't delete it.`;
    }
    return activity;
  }
  if (entry.kind === "control-loop" && entry.action === "runner-app-missing") {
    const { runnerName } = (entry.detail ?? {}) as { runnerName?: string };
    return `MagicKites removed ${runnerName ? `runner ${runnerName}` : "a runner"} from ${where} because Bunny no longer has it.`;
  }
  if (entry.kind === "control-loop" && entry.action === "pod-evicted") {
    const { runnerName } = (entry.detail ?? {}) as { runnerName?: string };
    return `${runnerName ? `Runner ${runnerName}` : "A runner"} on ${where} was stopped because it ran out of temporary disk space.`;
  }
  if (entry.kind === "control-loop" && Array.isArray(entry.detail))
    return describePolicyIssues(entry.detail, where);
  if (entry.kind === "release") {
    const { version, previousVersion } = (entry.detail ?? {}) as {
      version?: string;
      previousVersion?: string | null;
    };
    return `Version for ${where} changed${previousVersion ? ` from ${previousVersion}` : ""} to ${version ?? "another version"} by ${who(entry.actor)}.`;
  }
  if (entry.kind === "capacity")
    return `Runner limits or scaling changed for ${where} by ${who(entry.actor)}.`;
  if (
    entry.kind === "settings" &&
    (entry.action === "power-off" || entry.action === "power-on")
  ) {
    return `Pool ${entry.poolId} was turned ${entry.action === "power-off" ? "off" : "on"} by ${who(entry.actor)}.`;
  }
  if (
    entry.kind === "settings" &&
    (entry.detail as { force?: unknown } | null)?.force === true
  )
    return `All runners on ${where} were force stopped by ${who(entry.actor)}.`;
  if (entry.kind === "settings")
    return `${entry.action === "schedule" ? "Schedule" : "Start or stop"} changed on ${where} by ${who(entry.actor)}.`;
  const budget: Record<string, string> = {
    "policy-changed": "Budget changed",
    "hold-latched": "Spending stopped",
    "hold-released": "Spending stop lifted",
    "rate-card-added": "Custom Bunny prices added",
    "rate-card-replaced": "Custom Bunny prices changed",
    "rate-card-retired": "Custom Bunny prices removed",
    "default-rate-card-updated": "Bunny standard prices updated",
  };
  return `${budget[entry.action] ?? describeOperationAction(entry.action)} for ${where} by ${who(entry.actor)}.`;
}

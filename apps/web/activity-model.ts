/** Activity and alert entries as the manager sends them, and their wording. */

import { describePolicyIssues } from "../../packages/control/activity/policy.ts";
import type { InventoryFailure } from "../../packages/control/store/operations.ts";
import { csvCell, formatDuration } from "./fleet-model.ts";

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
  role?: "read-only" | "manager" | "admin";
  pools?: "*" | readonly string[];
  csrfToken: string;
  capabilities: { pool: readonly string[]; installation: readonly string[] };
}

export function alertKey(alert: AlertView, index: number): string {
  return alert.key ?? `${alert.kind}:${alert.poolId ?? ""}:${alert.podId ?? index}`;
}

export function openActionableAlerts(payload: AlertsPayload | undefined): AlertView[] {
  if (!payload?.alerts) return [];
  return payload.alerts.filter((alert) => (alert.status ?? "open") === "open" && alert.severity !== "info");
}

export function countOpenAlerts(payload: AlertsPayload | undefined): { open: number; critical: number } {
  if (!payload) return { open: 0, critical: 0 };
  if (typeof payload.openCount === "number") {
    const critical = typeof payload.criticalOpenCount === "number"
      ? payload.criticalOpenCount
      : openActionableAlerts(payload).filter((alert) => alert.severity === "critical").length;
    return { open: payload.openCount, critical };
  }
  const openAlerts = openActionableAlerts(payload);
  return {
    open: openAlerts.length,
    critical: openAlerts.filter((alert) => alert.severity === "critical").length,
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

export function filterAlertsByStatus(payload: AlertsPayload | undefined, filter: AlertStatusFilter): AlertView[] {
  if (!payload) return [];
  if (filter === "open") {
    return payload.alerts.filter((alert) => (alert.status ?? "open") === "open");
  }
  if (filter === "acknowledged") {
    return payload.alerts.filter((alert) => alert.status === "acknowledged");
  }
  return payload.resolved ?? payload.alerts.filter((alert) => alert.status === "resolved");
}

export function canManageAlert(session: AlertSession | null, alert: AlertView): boolean {
  if (!session || !alert.key) return false;
  if (alert.poolId) {
    const hasPoolAdmin = session.capabilities.pool.includes("manage-alerts") || session.role === "admin";
    const inPoolScope = session.pools === undefined || session.pools === "*" || session.pools.includes(alert.poolId);
    return hasPoolAdmin && inPoolScope;
  }
  return session.capabilities.installation.includes("manage-alerts") ||
    (session.role === "admin" && session.pools === "*");
}

export function safeAlertLink(alert: AlertView): { href: string; label: string } | null {
  let href: string | null = null;
  if (typeof alert.link === "string" && /^#\/[A-Za-z0-9/_%?=&.-]*$/.test(alert.link)) {
    href = alert.link;
  } else if (alert.poolId) {
    href = `#/pools/${encodeURIComponent(alert.poolId)}`;
  } else if (alert.kind.startsWith("budget")) {
    href = "#/usage/budgets";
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
  const label = href.startsWith("#/pools/")
    ? (alert.runnerName ? `View ${alert.runnerName} in pool →` : "View pool →")
    : href.startsWith("#/jobs") ? "View jobs →"
    : href === "#/usage/budgets" ? "View budgets →"
    : href.startsWith("#/usage") ? "View usage →"
    : href === "#/settings" ? "Open settings →"
    : href === "#/activity" ? "View activity →"
    : "Open details →";
  return { href, label };
}

export interface ActivityView {
  at: number;
  kind: "operation" | "settings" | "capacity" | "budget" | "release" | "control-loop";
  poolId: string | null;
  actor: string;
  action: string;
  detail?: unknown;
  operation?: {
    id: string; phase: string; reason: string; target: unknown; errorCode: string | null;
    finished: boolean; uncertain: boolean; startedAt?: number | null; lastOutcome: string | null;
    refusedRunner?: string;
    inventoryFailure?: InventoryFailure;
  };
}

export type ActivityFilter = "all" | "operation" | "settings" | "budget" | "attention";

const rateCardActivityActions = new Set([
  "rate-card-added",
  "rate-card-replaced",
  "rate-card-retired",
  "default-rate-card-updated",
]);

export function matchesActivityFilter(entry: ActivityView, filter: ActivityFilter): boolean {
  if (filter === "all") return true;
  if (filter === "operation") return entry.kind === "operation";
  if (filter === "settings") {
    return entry.kind === "settings" || entry.kind === "capacity" || entry.kind === "release" ||
      (entry.kind === "budget" && rateCardActivityActions.has(entry.action));
  }
  if (filter === "budget") return entry.kind === "budget";
  if (entry.kind === "control-loop") return true;
  if (entry.kind === "budget" && entry.action === "hold-latched") return true;
  return entry.kind === "operation" && entry.operation !== undefined && (
    entry.operation.phase === "needs_attention" ||
    entry.operation.phase === "deferred" ||
    entry.operation.errorCode !== null ||
    entry.operation.inventoryFailure !== undefined
  );
}

export function operationDurationMs(entry: ActivityView): number | null {
  if (entry.kind !== "operation" || typeof entry.operation?.startedAt !== "number") return null;
  const delta = entry.at - entry.operation.startedAt;
  return Number.isFinite(delta) && delta >= 0 ? delta : null;
}

export function formatOperationDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < 1_000) return "<1s";
  return formatDuration(ms);
}

export function activityCategory(entry: ActivityView): { label: string; tone?: string } {
  switch (entry.kind) {
    case "operation": {
      const op = entry.operation;
      if (op && (op.phase === "needs_attention" || op.phase === "deferred" || op.errorCode !== null || op.inventoryFailure)) {
        return { label: "Operation", tone: "attention" };
      }
      if (op?.finished && op.phase === "done") return { label: "Operation", tone: "good" };
      return { label: "Operation", tone: "active" };
    }
    case "control-loop":
      return { label: "Control loop", tone: "attention" };
    case "settings":
      return { label: "Settings" };
    case "capacity":
      return { label: "Capacity" };
    case "release":
      return { label: "Release" };
    case "budget":
      return { label: "Budget", tone: entry.action === "hold-latched" ? "critical" : undefined };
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
    return describeActivity(entry).toLowerCase().includes(query) ||
      entry.action.toLowerCase().includes(query) ||
      entry.actor.toLowerCase().includes(query) ||
      (entry.poolId ?? "fleet").toLowerCase().includes(query) ||
      (entry.operation?.id ?? "").toLowerCase().includes(query) ||
      (entry.operation?.phase ?? "").toLowerCase().includes(query) ||
      (entry.operation?.errorCode ?? "").toLowerCase().includes(query);
  });
}

export function activityToCsv(entries: readonly ActivityView[]): string {
  const header = ["Timestamp", "Category", "Pool", "Actor", "Action", "DurationMs", "Summary"];
  const lines = [header.join(",")];
  for (const entry of entries) {
    const duration = operationDurationMs(entry);
    lines.push([
      new Date(entry.at).toISOString(),
      entry.kind,
      entry.poolId ?? "fleet",
      entry.actor,
      entry.action,
      duration,
      describeActivity(entry),
    ].map(csvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}

export function activityToJson(entries: readonly ActivityView[]): string {
  return JSON.stringify(entries.map((entry) => ({
    at: entry.at,
    timestamp: new Date(entry.at).toISOString(),
    kind: entry.kind,
    poolId: entry.poolId,
    actor: entry.actor,
    action: entry.action,
    durationMs: operationDurationMs(entry),
    summary: describeActivity(entry),
    ...(entry.operation ? { operation: entry.operation } : {}),
  })), null, 2);
}

export function describeInventoryFailure({ kind, retries, status, providerCode }: InventoryFailure): string {
  const details = [kind, status === undefined ? undefined : `HTTP ${status}`, providerCode].filter(Boolean);
  return `Could not read Bunny app inventory (${details.join(", ")}), ${retries} failed ${retries === 1 ? "attempt" : "attempts"}.`;
}

function who(actor: string): string {
  if (actor.startsWith("github:")) return `GitHub user ${actor.slice(7)}`;
  if (actor === "system:control-loop") return "the control loop";
  if (actor === "system:operation-engine") return "the engine";
  return actor.replace(/^system:/, "");
}

export function describeOperationCode(code: string | null | undefined): string | null {
  if (!code) return null;
  if (code === "pool-ceiling") return "pool maximum runners reached";
  if (code === "fleet-ceiling") return "fleet maximum runners reached";
  if (code === "pod-resource-limit-exceeded") return "pod resource limits exceed Bunny's per-pod maximum";
  if (code === "ephemeral-storage-high") return "ephemeral storage near 10 GiB limit";
  if (code === "container-unhealthy") return "extra container unhealthy; replacing runner";
  if (code === "container-unhealthy-rate-limited") return "extra container replacement rate-limited; runner paused";
  if (code === "container-digest-mismatch") return "deployed container digests do not match pool pin";
  if (code === "container-env-unreadable") return "sealed sidecar environment could not be decrypted";
  return null;
}

/** One line for an activity entry: what happened, where, its progress and who started it. */
export function describeActivity(entry: ActivityView): string {
  const where = entry.poolId ? `pool ${entry.poolId}` : "the fleet";
  if (entry.kind === "operation" && entry.operation) {
    const { phase, finished, errorCode, lastOutcome, uncertain, target, inventoryFailure, refusedRunner } = entry.operation;
    if (entry.action === "cancel-job" || entry.action === "reorder-job" || entry.action === "retry-job" ||
        entry.action === "retry-build" || entry.action === "pause-intake" || entry.action === "resume-intake" ||
        entry.action === "set-wait-threshold") {
      const detail = typeof target === "object" && target !== null ? target as Record<string, unknown> : {};
      const label = typeof detail.label === "string" && detail.label ? detail.label : typeof detail.jobId === "string" ? detail.jobId : "job";
      if (entry.action === "cancel-job") {
        return `Canceled job ${label}${detail.replaceRunner === true ? " and replaced runner" : ""} on ${where}, started by ${who(entry.actor)}.`;
      }
      if (entry.action === "reorder-job") {
        const fromPos = typeof detail.oldPosition === "number" ? `#${detail.oldPosition}` : "";
        const toPos = typeof detail.newPosition === "number" ? `#${detail.newPosition}` : "";
        const fallback = detail.requeueFailed === true
          ? " (canceled, requeue failed)"
          : detail.fallbackUsed === true ? " (cancel and requeue)" : "";
        return `Reordered job ${label}${fromPos && toPos ? ` from ${fromPos} to ${toPos}` : ""}${fallback} on ${where}, started by ${who(entry.actor)}.`;
      }
      if (entry.action === "retry-job") {
        const hp = detail.highPriority === true ? " with high priority" : "";
        return `Retried job ${label}${hp} on ${where}, started by ${who(entry.actor)}.`;
      }
      if (entry.action === "retry-build") {
        const count = Array.isArray(detail.retriedJobIds) ? detail.retriedJobIds.length : 0;
        const buildNum = typeof detail.buildNumber === "number" ? ` #${detail.buildNumber}` : "";
        const hp = detail.highPriority === true ? " with high priority" : "";
        return `Retried ${count} failed ${count === 1 ? "job" : "jobs"} in build${buildNum}${hp} on ${where}, started by ${who(entry.actor)}.`;
      }
      if (entry.action === "pause-intake") {
        return `Paused pool intake on ${where}, started by ${who(entry.actor)}.`;
      }
      if (entry.action === "set-wait-threshold") {
        const seconds = typeof detail.thresholdSeconds === "number" ? detail.thresholdSeconds : null;
        const duration = seconds !== null ? formatDuration(seconds * 1_000) : "updated threshold";
        return `Set queue wait alert threshold to ${duration} on ${where}, started by ${who(entry.actor)}.`;
      }
      return `Resumed pool intake on ${where}, started by ${who(entry.actor)}.`;
    }
    const runners = typeof target === "object" && target !== null && "runners" in target ? ` to ${(target as { runners: number }).runners}` : "";
    const code = finished ? errorCode : lastOutcome;
    const registrationError = code?.startsWith("registration-unknown-")
      ? `Buildkite could not be read (${code.slice("registration-unknown-".length)})`
      : code === "registration-timeout" ? "Buildkite registration did not verify within 15 minutes" : null;
    const writeRefusal = code && /^(pause-agent|resume-agent|delete-app)-refused-([a-z-]+?)(?:-http-(\d+))?$/.exec(code);
    const refusal = writeRefusal
      ? `${writeRefusal[1] === "delete-app" ? "Bunny refused to delete the app" : writeRefusal[1] === "pause-agent"
        ? "Buildkite refused to pause the agent" : "Buildkite refused to resume the agent"}${refusedRunner ? ` for ${refusedRunner}` : ""} (${writeRefusal[2]}${writeRefusal[3] ? `, HTTP ${writeRefusal[3]}` : ""})`
      : null;
    const capacityLimit = describeOperationCode(code);
    const latest = registrationError ?? refusal ?? capacityLimit ?? lastOutcome;
    const state = !finished ? `in progress (${phase})${latest ? `: ${latest}` : ""}`
      : phase === "done" ? "done"
      : `${phase.replace("_", " ")}${errorCode ? `: ${registrationError ?? refusal ?? capacityLimit ?? errorCode}` : ""}`;
    const confirmation = uncertain
      ? `, still being confirmed${finished && lastOutcome && lastOutcome !== errorCode ? ` (${lastOutcome})` : ""}`
      : "";
    const activity = `${entry.action}${runners} on ${where}, ${state}${confirmation}, started by ${who(entry.actor)}.`;
    if (inventoryFailure) return `${activity} ${describeInventoryFailure(inventoryFailure)}`;
    if (lastOutcome === "delete-ownership-unconfirmed") {
      return `${activity} Could not confirm the pool still owns the Bunny app. The manager withheld the delete.`;
    }
    return activity;
  }
  if (entry.kind === "control-loop" && entry.action === "runner-app-missing") {
    const { runnerName } = (entry.detail ?? {}) as { runnerName?: string };
    return `The manager removed ${runnerName ? `runner ${runnerName}` : "a runner"} from ${where} after Bunny reported its app missing.`;
  }
  if (entry.kind === "control-loop" && entry.action === "pod-evicted") {
    const { podId, runnerName, reason } = (entry.detail ?? {}) as { podId?: string; runnerName?: string; reason?: string };
    return `Pod ${podId ?? "unknown"} for ${runnerName ? `runner ${runnerName}` : "a runner"} on ${where} was evicted (${reason ?? "ephemeral-storage-evicted"}).`;
  }
  if (entry.kind === "control-loop" && Array.isArray(entry.detail)) return describePolicyIssues(entry.detail, where);
  if (entry.kind === "release") {
    const { version, previousVersion } = (entry.detail ?? {}) as { version?: string; previousVersion?: string | null };
    return `Release for ${where} changed${previousVersion ? ` from ${previousVersion}` : ""} to ${version ?? "another release"} by ${who(entry.actor)}.`;
  }
  if (entry.kind === "capacity") return `Capacity limits or scaling changed for ${where} by ${who(entry.actor)}.`;
  if (entry.kind === "settings" && (entry.action === "power-off" || entry.action === "power-on")) {
    return `Pool ${entry.poolId} was turned ${entry.action === "power-off" ? "off" : "on"} by ${who(entry.actor)}.`;
  }
  if (entry.kind === "settings") return `${entry.action === "schedule" ? "Schedule" : "Start or stop"} changed on ${where} by ${who(entry.actor)}.`;
  const budget: Record<string, string> = {
    "policy-changed": "Budget changed",
    "hold-latched": "Budget hold latched",
    "hold-released": "Budget hold released",
    "rate-card-added": "Custom rate card added",
    "rate-card-replaced": "Custom rate card replaced",
    "rate-card-retired": "Custom rate card retired",
    "default-rate-card-updated": "Bunny default rate card updated",
  };
  return `${budget[entry.action] ?? entry.action} for ${where} by ${who(entry.actor)}.`;
}

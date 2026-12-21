import type { AuthenticatedPrincipal } from "../auth/github.ts";
import {
  allowedPools,
  type GitHubGrants,
  type GrantSummary,
} from "../auth/grants.ts";
import type { PoolSnapshot } from "../fleet/routes.ts";
import { describeBudget } from "../../../packages/control/budget/admission.ts";
import { describePolicyIssues } from "../../../packages/control/activity/policy.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import {
  acknowledgeAlertStates,
  dismissAlertStates,
  fleetOnlyAlertKinds,
  readActivity,
  readAlertFacts,
  readAlertStatesByKeys,
  readDatabaseBytes,
  readRunnerApp,
  reconcileAlertStates,
  type ActiveAlertInput,
  type ActivityEntry,
  type AlertFacts,
  type AlertSeverity,
  type ReconciledAlert,
} from "../../../packages/control/store/activity.ts";
import {
  readBudgets,
  type StoredBudget,
} from "../../../packages/control/store/budget.ts";
import type { BunnyClient } from "../../../packages/providers/bunny.ts";
import type { ProviderFailure } from "../../../packages/providers/http.ts";
import { describeLiveJobsFailure, type PoolQueueAlertSummary } from "./jobs.ts";
import { isBunnyReadyStatus, withFleetDeadline } from "./observe.ts";
import {
  defaultPodResourceCeiling,
  ephemeralStorageCriticalRatio,
  ephemeralStorageWarningRatio,
  validatePoolResources,
  type PodResourceCeiling,
} from "../../../packages/control/store/runner-resources.ts";

/** The alerts request answers within this, like the fleet request. */
const alertsBudgetMs = 7_000;
const responseReserveMs = 500;

export interface CollectionFailures {
  metrics: readonly string[];
  costs: readonly string[];
  metricsForbidden?: readonly string[];
  costsForbidden?: readonly string[];
}

export interface ActivityRoutesOptions {
  readPrincipal(request: Request): Promise<AuthenticatedPrincipal | null>;
  grants: GitHubGrants;
  store: BatchRunner;
  /** The fleet reader: the same shared provider observations the dashboard uses. */
  readPools(
    scope: { allPools: true } | { poolIds: readonly string[] },
  ): Promise<readonly PoolSnapshot[]>;
  readPodCeiling?(): Promise<PodResourceCeiling>;
  /** Optional live queue summaries for oldest-wait threshold alerting. */
  readQueueSummaries?(
    scope: { allPools: true } | { poolIds: readonly string[] },
  ): Promise<ReadonlyMap<string, PoolQueueAlertSummary>>;
  bunny: Pick<BunnyClient, "getLogs">;
  inventoryStartupFailure?: () => ProviderFailure | null;
  /** A Buildkite live jobs read failure that needs an operator. */
  buildkiteJobsFailure?: () => ProviderFailure | null;
  statisticsPermissionMissing?: () => boolean;
  collectionFailures?(): CollectionFailures;
  now?: () => number;
  /** The whole alerts request's budget. Seven seconds by default. */
  alertsBudgetMs?: number;
}

const minute = 60_000;
/** Database size changes slowly; cache the pragma result for five minutes. */
const databaseBytesTtlMs = 5 * minute;
/** Short TTL so concurrent SSE viewers with identical grants share one DB read. */
const scopedCacheTtlMs = 5_000;
const maxScopedCacheEntries = 64;
/** The control loop runs every minute; a heartbeat older than this is late. */
const heartbeatLateMs = 3 * minute;
/** A pool observed longer ago than this is shown as stale. */
const staleMs = 5 * minute;
const maxLogLines = 1_000;
const maxLogRangeMs = 24 * 60 * minute;
const maxLogOffset = 2 ** 31 - 1;
/** Bunny Database's preview limit per database; the alert fires at 70% of it. */
const databaseLimitBytes = 1024 ** 3;
/** Restarts beyond this many show a container restarting repeatedly, even while it is up now. */
const repeatedRestarts = 3;

export interface Alert {
  key: string;
  kind: string;
  severity: AlertSeverity;
  message: string;
  poolId?: string;
  poolName?: string;
  runnerId?: string;
  runnerName?: string;
  podId?: string;
  link?: string;
  technicalDetail?: string;
  eventFingerprint: string;
  count: number;
}

export interface AlertsSnapshot {
  alerts: Array<ReconciledAlert & { technicalDetail?: string }>;
  resolved: ReconciledAlert[];
  openCount: number;
  criticalOpenCount: number;
  counts: {
    open: number;
    acknowledged: number;
    resolved: number;
    info: number;
  };
}

const maxAlertMutationKeys = 200;
const maxAlertKeyLength = 512;
const severityOrder: Record<AlertSeverity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

function poolLink(poolId: string): string {
  return `#/pools/${encodeURIComponent(poolId)}`;
}

function stableAlertKey(parts: readonly (string | undefined)[]): string {
  const joined = parts
    .filter((part): part is string => Boolean(part))
    .join(":");
  return joined.length <= maxAlertKeyLength
    ? joined
    : joined.slice(0, maxAlertKeyLength);
}

interface RawAlert {
  key: string;
  kind: string;
  severity: AlertSeverity;
  message: string;
  poolId?: string;
  poolName?: string;
  runnerId?: string;
  runnerName?: string;
  podId?: string;
  link?: string;
  technicalDetail?: string;
  eventFingerprint: string;
}

function deduplicateAlerts(raw: readonly RawAlert[]): Alert[] {
  const grouped = new Map<
    string,
    { alert: Alert; fingerprints: Set<string> }
  >();
  for (const item of raw) {
    const existing = grouped.get(item.key);
    if (!existing) {
      grouped.set(item.key, {
        alert: { ...item, count: 1 },
        fingerprints: new Set([item.eventFingerprint]),
      });
      continue;
    }
    existing.alert.count += 1;
    existing.fingerprints.add(item.eventFingerprint);
    if (severityOrder[item.severity] < severityOrder[existing.alert.severity]) {
      existing.alert.severity = item.severity;
      existing.alert.message = item.message;
    }
    if (!existing.alert.poolName && item.poolName)
      existing.alert.poolName = item.poolName;
    if (!existing.alert.runnerId && item.runnerId)
      existing.alert.runnerId = item.runnerId;
    if (!existing.alert.runnerName && item.runnerName)
      existing.alert.runnerName = item.runnerName;
    if (!existing.alert.podId && item.podId) existing.alert.podId = item.podId;
    if (!existing.alert.link && item.link) existing.alert.link = item.link;
  }
  return [...grouped.values()].map(({ alert, fingerprints }) => ({
    ...alert,
    eventFingerprint:
      fingerprints.size === 1
        ? alert.eventFingerprint
        : [...fingerprints].sort().join("|"),
  }));
}

function buildAlertsSnapshot(reconciled: {
  active: ReconciledAlert[];
  resolved: ReconciledAlert[];
}): AlertsSnapshot {
  let open = 0;
  let criticalOpen = 0;
  let acknowledged = 0;
  let info = 0;
  for (const alert of reconciled.active) {
    if (alert.status === "acknowledged") {
      acknowledged++;
    } else if (alert.severity === "info") {
      info++;
    } else {
      open++;
      if (alert.severity === "critical") criticalOpen++;
    }
  }
  return {
    alerts: reconciled.active,
    resolved: reconciled.resolved,
    openCount: open,
    criticalOpenCount: criticalOpen,
    counts: {
      open,
      acknowledged,
      resolved: reconciled.resolved.length,
      info,
    },
  };
}

function canSeeEvent(
  grant: GrantSummary,
  event: { kind: string; poolId?: string | null },
) {
  if (event.kind === "api-rate-limit")
    return grant.role === "admin" && grant.pools === "*" && !grant.scopes;
  if (event.kind !== "budget" && !event.kind.startsWith("budget-")) return true;
  const pools = allowedPools(grant, "view-usage");
  return pools === "*" || Boolean(event.poolId && pools.includes(event.poolId));
}

// Filter after reconciliation so hiding an alert from a viewer never resolves it for another user.
function visibleAlerts(grant: GrantSummary, snapshot: AlertsSnapshot) {
  // Explicit pool lists already exclude fleet-only alerts during reconciliation.
  if (!grant.scopes && (grant.pools !== "*" || grant.role === "admin"))
    return snapshot;
  return buildAlertsSnapshot({
    active: snapshot.alerts.filter((alert) => canSeeEvent(grant, alert)),
    resolved: snapshot.resolved.filter((alert) => canSeeEvent(grant, alert)),
  });
}

function reply(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

/**
 * The alerts for what the caller can see, worked out on request: pod and agent
 * trouble from the provider observations, a late control loop, operations past
 * their deadline, budget warnings and holds, and a quota hold. Alerts are shown
 * in the dashboard only.
 */
export function computeAlerts(input: {
  pools: readonly PoolSnapshot[];
  facts: AlertFacts;
  budgets: readonly StoredBudget[] | null;
  podCeiling?: PodResourceCeiling;
  queueSummaries?: ReadonlyMap<string, PoolQueueAlertSummary>;
  inventoryStartupFailure?: ProviderFailure | null;
  buildkiteJobsFailure?: ProviderFailure | null;
  statisticsPermissionMissing?: boolean;
  collectionFailures?: CollectionFailures;
  now: number;
}): Alert[] {
  const alerts: RawAlert[] = [];
  const { facts, now } = input;
  const poolById = new Map(input.pools.map((pool) => [pool.id, pool]));
  const poolInfo = (poolId: string | undefined) => {
    if (!poolId) return {};
    const found = poolById.get(poolId);
    return found ? { poolName: found.name } : {};
  };
  const isPoolOff = (poolId: string) =>
    poolById.get(poolId)?.power?.off === true;
  const isPoolIdleOff = (poolId: string) => {
    const found = poolById.get(poolId);
    return (
      found?.power?.off === true &&
      found.inFlight === 0 &&
      (found.power.remaining ?? 0) === 0
    );
  };

  for (const { provider, api, scope } of facts.apiPressure ?? []) {
    const key = stableAlertKey(["api-rate-limit", provider, api, scope]);
    alerts.push({
      key,
      kind: "api-rate-limit",
      severity: "warning",
      link: "#/settings/api-usage",
      eventFingerprint: key,
      message:
        scope === "limited"
          ? `${provider} ${api} rate-limited the manager in the last five minutes.`
          : `${provider} ${api} has used at least 80% of its ${scope} quota.`,
    });
  }
  if (facts.githubStale) {
    alerts.push({
      key: "github-reconcile-stale",
      kind: "github-reconcile-stale",
      severity: "warning",
      link: "#/settings",
      eventFingerprint: String(facts.githubStale),
      message: `GitHub job reconciliation is over 15 minutes behind for ${facts.githubStale} enabled ${facts.githubStale === 1 ? "repository" : "repositories"}. Check App access, API limits and the number of enabled repositories per installation.`,
    });
  }
  const startupFailure = input.inventoryStartupFailure;
  if (startupFailure) {
    const { kind, status, providerCode } = startupFailure;
    const cause =
      kind === "forbidden" || kind === "unauthorized"
        ? "Bunny rejected the API key. Check that its Bunny key has Read access for all apps."
        : kind === "rate-limited"
          ? "Bunny rate-limited the request. MagicKites will try again."
          : kind === "unavailable"
            ? "Bunny was temporarily unavailable. MagicKites will try again."
            : "Check Settings for Bunny API key permissions.";
    const technicalDetail = [
      kind,
      status !== undefined ? `HTTP ${status}` : null,
      providerCode ?? null,
    ]
      .filter(Boolean)
      .join(" · ");
    alerts.push({
      key: "inventory-startup-failed",
      kind: "inventory-startup-failed",
      severity: "warning",
      link: "#/settings",
      ...(technicalDetail ? { technicalDetail } : {}),
      eventFingerprint: `${kind}:${status ?? ""}:${providerCode ?? ""}`,
      message: `MagicKites couldn't list your Bunny apps: ${cause}`,
    });
  }
  const jobsFailure = input.buildkiteJobsFailure;
  if (jobsFailure) {
    const { kind, status } = jobsFailure;
    alerts.push({
      key: "buildkite-jobs-unavailable",
      kind: "buildkite-jobs-unavailable",
      severity: "warning",
      link: "#/settings/api-usage",
      technicalDetail: [kind, status !== undefined ? `HTTP ${status}` : null]
        .filter(Boolean)
        .join(" · "),
      eventFingerprint: `${kind}:${status ?? ""}`,
      message: describeLiveJobsFailure(jobsFailure),
    });
  }
  const metricsForbidden = new Set(input.collectionFailures?.metricsForbidden);
  const costsForbidden = new Set(input.collectionFailures?.costsForbidden);
  if (
    input.statisticsPermissionMissing ||
    metricsForbidden.size > 0 ||
    costsForbidden.size > 0
  ) {
    alerts.push({
      key: "bunny-statistics-permission-missing",
      kind: "bunny-statistics-permission-missing",
      severity: "warning",
      link: "#/settings",
      eventFingerprint: "bunny-statistics-permission-missing",
      message:
        "MagicKites' Bunny key is missing the Statistics permission, so CPU, memory, and cost readings are turned off. Replace the Bunny API key with one that includes Statistics; see Settings for details.",
    });
  }
  if (facts.heartbeatAt === null || now - facts.heartbeatAt > heartbeatLateMs) {
    const minutesAgo =
      facts.heartbeatAt === null
        ? 0
        : Math.round((now - facts.heartbeatAt) / minute);
    alerts.push({
      key: "heartbeat-late",
      kind: "heartbeat-late",
      severity: "critical",
      link: "#/activity",
      eventFingerprint: `heartbeat:${facts.heartbeatAt ?? "none"}`,
      message:
        facts.heartbeatAt === null
          ? "Automatic scaling hasn't started yet."
          : `Automatic scaling last ran ${minutesAgo} ${minutesAgo === 1 ? "minute" : "minutes"} ago.`,
    });
  }
  if (facts.quotaHold) {
    alerts.push({
      key: "quota-hold",
      kind: "quota-hold",
      severity: "critical",
      link: "#/settings",
      eventFingerprint: "quota-hold",
      message:
        "Bunny refused to start a runner because your account's app limit is reached. No new runner starts until an admin updates the limit in Settings.",
    });
  }
  for (const operation of facts.overdue) {
    const minutesLate = Math.round((now - operation.deadline) / minute);
    alerts.push({
      key: stableAlertKey([
        "operation-overdue",
        operation.poolId,
        operation.kind,
      ]),
      kind: "operation-overdue",
      severity: "warning",
      poolId: operation.poolId,
      ...poolInfo(operation.poolId),
      link: poolLink(operation.poolId),
      eventFingerprint: `op:${operation.id}`,
      message: `A scaling action is ${minutesLate} ${minutesLate === 1 ? "minute" : "minutes"} late.`,
    });
  }
  const registrationReadFailures = new Set<string>();
  for (const { poolId, runnerId, runnerName, outcome } of facts.registration) {
    const targetName = runnerName || runnerId;
    if (outcome === "registration-timeout") {
      alerts.push({
        key: stableAlertKey(["registration-timeout", poolId, targetName]),
        kind: outcome,
        severity: "warning",
        poolId,
        ...poolInfo(poolId),
        runnerId,
        runnerName,
        link: poolLink(poolId),
        eventFingerprint: `timeout:${runnerId}`,
        message: `${runnerName} didn't connect to Buildkite within 15 minutes.`,
      });
    } else {
      const reason = outcome.slice("registration-unknown-".length);
      registrationReadFailures.add(poolId);
      alerts.push({
        key: stableAlertKey(["registration-read-failed", poolId, targetName]),
        kind: "registration-read-failed",
        severity: "warning",
        poolId,
        ...poolInfo(poolId),
        runnerId,
        runnerName,
        link: poolLink(poolId),
        eventFingerprint: `read-failed:${runnerId}:${reason}`,
        message: `Couldn't check Buildkite while verifying ${runnerName}.`,
      });
    }
  }
  for (const { poolId, observation, budget } of facts.controlFailures ?? []) {
    const off = isPoolOff(poolId);
    const loopSeverity: AlertSeverity = off ? "info" : "warning";
    if (observation === "shared-queue")
      alerts.push({
        key: stableAlertKey([
          "loop-buildkite-unavailable",
          poolId,
          observation,
        ]),
        kind: "loop-buildkite-unavailable",
        severity: loopSeverity,
        poolId,
        ...poolInfo(poolId),
        link: poolLink(poolId),
        eventFingerprint: `obs:${observation}`,
        message:
          "Scale-to-zero is paused. Assign this pool a dedicated Buildkite queue or change its scaling mode.",
      });
    if (observation === "queue-metrics")
      alerts.push({
        key: stableAlertKey([
          "loop-buildkite-unavailable",
          poolId,
          observation,
        ]),
        kind: "loop-buildkite-unavailable",
        severity: loopSeverity,
        poolId,
        ...poolInfo(poolId),
        link: poolLink(poolId),
        eventFingerprint: `obs:${observation}`,
        message:
          "Scale-to-zero is paused. Check that this Buildkite queue is active and accessible.",
      });
    if (observation === "agent-list" || observation === "agent-status")
      alerts.push({
        key: stableAlertKey([
          "loop-buildkite-unavailable",
          poolId,
          observation,
        ]),
        kind: "loop-buildkite-unavailable",
        severity: loopSeverity,
        poolId,
        ...poolInfo(poolId),
        link: poolLink(poolId),
        eventFingerprint: `obs:${observation}`,
        message:
          observation === "agent-list"
            ? "Automatic scaling couldn't list this pool's Buildkite agents."
            : "Automatic scaling couldn't confirm this pool's Buildkite job activity.",
      });
    if (
      budget === "budget-unavailable" ||
      budget === "budget-usage-unavailable"
    )
      alerts.push({
        key: stableAlertKey([budget, poolId]),
        kind: budget,
        severity: "warning",
        poolId,
        ...poolInfo(poolId),
        link: "#/costs/budgets",
        eventFingerprint: `budget:${budget}`,
        message:
          budget === "budget-unavailable"
            ? "Automatic scaling couldn't read budgets, so scaling is paused for this pool."
            : "Automatic scaling couldn't check budget spending, so this pool can't start more runners.",
      });
  }
  if (
    facts.databaseBytes !== null &&
    facts.databaseBytes > databaseLimitBytes * 0.7
  ) {
    alerts.push({
      key: "database-size",
      kind: "database-size",
      severity: "warning",
      link: "#/settings",
      eventFingerprint: "database-size",
      message: `MagicKites' database is at ${Math.round((facts.databaseBytes / databaseLimitBytes) * 100)}% of Bunny Database's 1 GB limit.`,
    });
  }
  if (input.budgets === null)
    alerts.push({
      key: "budget-details-unavailable",
      kind: "budget-details-unavailable",
      severity: "warning",
      link: "#/costs/budgets",
      eventFingerprint: "budget-details-unavailable",
      message: "Budget details couldn't be loaded.",
    });
  for (const budget of input.budgets ?? []) {
    const name =
      budget.scope.kind === "fleet"
        ? "The fleet budget"
        : `Pool ${budget.scope.id}'s budget`;
    const poolId = budget.scope.kind === "pool" ? budget.scope.id : undefined;
    const scopeTarget = poolId ?? "fleet";
    if (budget.hold) {
      alerts.push({
        key: stableAlertKey(["budget-hold", scopeTarget]),
        kind: "budget-hold",
        severity: "critical",
        ...(poolId !== undefined ? { poolId } : {}),
        ...poolInfo(poolId),
        link: "#/costs/budgets",
        eventFingerprint: `hold:${budget.holdGeneration}:${budget.hold.mode}:${budget.hold.latchedAtMs}`,
        message:
          budget.hold.mode === "shutdown"
            ? `${name} is used up: its runners are shutting down.`
            : `${name} is used up: no new runners will start.`,
      });
    } else {
      const standing = describeBudget(budget, now);
      if (standing.warning)
        alerts.push({
          key: stableAlertKey(["budget-warning", scopeTarget]),
          kind: "budget-warning",
          severity: "warning",
          ...(poolId !== undefined ? { poolId } : {}),
          ...poolInfo(poolId),
          link: "#/costs/budgets",
          eventFingerprint: `warn:${budget.policy.revision}:${budget.usage?.periodStartMs ?? 0}`,
          message: `${name} has passed its warning level.`,
        });
      // An enforcing budget without current usage stops new runners; that's worth knowing before anyone wonders why.
      const enforcing =
        budget.policy.mode !== "warn" &&
        budget.policy.limitMicrodollars !== null;
      if (enforcing && standing.usageStatus !== "fresh") {
        alerts.push({
          key: stableAlertKey(["budget-usage-stale", scopeTarget]),
          kind: "budget-usage-stale",
          severity: "warning",
          ...(poolId !== undefined ? { poolId } : {}),
          ...poolInfo(poolId),
          link: "#/costs/budgets",
          eventFingerprint: `stale:${standing.usageStatus}:${budget.usage?.coveredThroughMs ?? 0}`,
          message: `${name} has no current usage data, so no new runners start.`,
        });
      }
    }
  }
  const failedMetrics = new Set(input.collectionFailures?.metrics);
  const failedCosts = new Set(input.collectionFailures?.costs);
  for (const pool of input.pools) {
    const poolOff = pool.power?.off === true;
    const poolIdleOff = isPoolIdleOff(pool.id);
    const link = poolLink(pool.id);
    const poolLimitCeiling = input.podCeiling ?? defaultPodResourceCeiling;
    const runnerResources =
      pool.runnerResources ??
      (pool.resourceLimits
        ? { limits: pool.resourceLimits, overrides: [] }
        : undefined);
    const limitIssues = validatePoolResources(
      {
        ...(runnerResources !== undefined ? { runnerResources } : {}),
        ...(pool.extraContainers !== undefined
          ? { extraContainers: pool.extraContainers }
          : {}),
        ...(pool.volumes !== undefined ? { volumes: pool.volumes } : {}),
      },
      poolLimitCeiling,
    );
    if (limitIssues.length > 0) {
      alerts.push({
        key: stableAlertKey(["pod-limits-exceeded", pool.id]),
        kind: "pod-limits-exceeded",
        severity: "critical",
        poolId: pool.id,
        poolName: pool.name,
        link,
        eventFingerprint: limitIssues
          .map((issue) => `${issue.code}:${issue.field}`)
          .sort()
          .join("|"),
        message: `Pool ${pool.name} is above Bunny's maximum (${limitIssues[0]!.message}). New runners are blocked until Runner setup is updated.`,
      });
    }
    const policyNotice = pool.control?.policyNotice;
    const policyIssues = policyNotice?.issues;
    if (policyIssues?.length) {
      alerts.push({
        key: stableAlertKey(["scaling-paused", pool.id]),
        kind: "scaling-paused",
        // Intentionally stopped pools should not pollute open warning alerts with paused-scaling notices.
        severity: poolOff ? "info" : "warning",
        poolId: pool.id,
        poolName: pool.name,
        link,
        eventFingerprint: `policy:${policyNotice!.at}:${[...policyIssues].sort().join(",")}`,
        message: describePolicyIssues(policyIssues, pool.name),
      });
    }
    const inventoryFailure = pool.control?.inventoryFailure;
    if (inventoryFailure) {
      alerts.push({
        key: stableAlertKey(["inventory-unavailable", pool.id]),
        kind: "inventory-unavailable",
        severity: inventoryFailure.retries >= 3 ? "critical" : "warning",
        poolId: pool.id,
        poolName: pool.name,
        link,
        eventFingerprint: `inv:${inventoryFailure.kind}:${inventoryFailure.retries}`,
        message: `Couldn't list ${pool.name}'s runners on Bunny (${inventoryFailure.retries} failed ${inventoryFailure.retries === 1 ? "try" : "tries"}).`,
      });
    }
    if (failedMetrics.has(pool.id) && !metricsForbidden.has(pool.id))
      alerts.push({
        key: stableAlertKey(["metrics-collection-unavailable", pool.id]),
        kind: "metrics-collection-unavailable",
        severity: poolIdleOff ? "info" : "warning",
        poolId: pool.id,
        poolName: pool.name,
        link,
        eventFingerprint: "metrics-collection-unavailable",
        message:
          "Some resource measurements for this pool could not be collected in the last attempt.",
      });
    if (failedCosts.has(pool.id) && !costsForbidden.has(pool.id))
      alerts.push({
        key: stableAlertKey(["cost-collection-unavailable", pool.id]),
        kind: "cost-collection-unavailable",
        severity: poolIdleOff ? "info" : "warning",
        poolId: pool.id,
        poolName: pool.name,
        link: "#/usage/overview",
        eventFingerprint: "cost-collection-unavailable",
        message:
          "Some Bunny cost readings for this pool could not be collected in the last attempt.",
      });
    const queueSummary = input.queueSummaries?.get(pool.id);
    if (
      queueSummary &&
      queueSummary.queueDepth > 0 &&
      queueSummary.oldestWaitSeconds !== null &&
      queueSummary.oldestWaitSeconds >=
        queueSummary.oldestWaitAlertThresholdSeconds
    ) {
      const waitMin = Math.max(
        1,
        Math.round(queueSummary.oldestWaitSeconds / 60),
      );
      const thresholdMin = Math.max(
        1,
        Math.round(queueSummary.oldestWaitAlertThresholdSeconds / 60),
      );
      alerts.push({
        key: stableAlertKey(["queue-wait-high", pool.id]),
        kind: "queue-wait-high",
        severity:
          queueSummary.oldestWaitSeconds >=
          queueSummary.oldestWaitAlertThresholdSeconds * 2
            ? "critical"
            : "warning",
        poolId: pool.id,
        poolName: pool.name,
        link: `#/jobs?pool=${encodeURIComponent(pool.id)}`,
        eventFingerprint: `queue-wait:${pool.id}:${queueSummary.oldestWaitAlertThresholdSeconds}`,
        message: `${pool.name} has ${queueSummary.queueDepth} waiting ${queueSummary.queueDepth === 1 ? "job" : "jobs"} (oldest waiting ${waitMin} min, threshold ${thresholdMin} min).`,
      });
    }
    if (!pool.current) {
      alerts.push({
        key: stableAlertKey(["provider-stale", pool.id]),
        kind: "provider-stale",
        severity: poolIdleOff ? "info" : "warning",
        poolId: pool.id,
        poolName: pool.name,
        link,
        eventFingerprint: "unobserved",
        message: `Pool ${pool.name} can't be checked on Bunny right now.`,
      });
      continue;
    }
    if (pool.lastObservedAt !== null && now - pool.lastObservedAt > staleMs) {
      alerts.push({
        key: stableAlertKey(["provider-stale", pool.id]),
        kind: "provider-stale",
        severity: poolIdleOff ? "info" : "warning",
        poolId: pool.id,
        poolName: pool.name,
        link,
        eventFingerprint: `stale:${pool.lastObservedAt}`,
        message: `Pool ${pool.name}'s status is out of date.`,
      });
    }
    const pods = pool.current.runners.flatMap((runner) =>
      runner.pods.map((pod) => ({ runner, pod })),
    );
    // Whether Buildkite's queue list was read: a read that found no agent for a pod shows the pod has none,
    // while a failed read shows nothing. Observations that don't say are judged by any known agent.
    const agentsReadable =
      pool.current.agentsReadable ??
      pods.some(({ pod }) => pod.agent !== "unknown");
    const hasAffectedRunners =
      pool.current.agentsReadable === false
        ? pool.current.runners.some(
            ({ state }) => state === "starting" || state === "ready",
          )
        : pods.some(({ runner }) => runner.state === "ready");
    if (
      !agentsReadable &&
      hasAffectedRunners &&
      !registrationReadFailures.has(pool.id)
    ) {
      alerts.push({
        key: stableAlertKey(["agents-unknown", pool.id]),
        kind: "agents-unknown",
        severity: poolIdleOff ? "info" : "warning",
        poolId: pool.id,
        poolName: pool.name,
        link,
        eventFingerprint: "agents-unknown",
        message: `Buildkite could not be read for pool ${pool.name}.`,
      });
    }
    for (const { runner, pod } of pods) {
      const where = {
        poolId: pool.id,
        poolName: pool.name,
        runnerId: runner.id,
        runnerName: runner.name,
        podId: pod.id,
        link,
      };
      // Pods of runners being created or retired pass through other states on purpose.
      const settled = runner.state === "ready";
      const evictedContainer = pod.containers.find(
        (container) => container.status && /evict/i.test(container.status),
      );
      const podEvicted =
        /evict/i.test(pod.status) || evictedContainer !== undefined;
      if (podEvicted) {
        const reason = evictedContainer?.status || pod.status;
        alerts.push({
          key: stableAlertKey(["pod-evicted", pool.id, pod.id]),
          kind: "pod-evicted",
          severity: "critical",
          ...where,
          eventFingerprint: `evicted:${reason}`,
          message: `${runner.name} was stopped by Bunny because it ran out of temporary disk or resources.`,
        });
      } else if (settled && !isBunnyReadyStatus(pod.status)) {
        alerts.push({
          key: stableAlertKey(["pod-failing", pool.id, pod.id]),
          kind: "pod-failing",
          severity: "critical",
          ...where,
          eventFingerprint: `status:${pod.status}`,
          message: `${runner.name} is ${pod.status.toLowerCase()}.`,
        });
      }
      const restarts = pod.containers.reduce(
        (sum, { restarts: count }) => sum + (count ?? 0),
        0,
      );
      const unreadyContainers = pod.containers.filter(({ ready }) => !ready);
      const down = unreadyContainers.length > 0;
      if (
        settled &&
        !podEvicted &&
        down &&
        (restarts === 0 || pod.containers.length > 1)
      ) {
        const names = unreadyContainers
          .map(({ name, status }) => (status ? `${name} (${status})` : name))
          .join(", ");
        alerts.push({
          key: stableAlertKey(["container-unhealthy", pool.id, pod.id]),
          kind: "container-unhealthy",
          severity: "critical",
          ...where,
          eventFingerprint: `unready:${unreadyContainers
            .map(({ name, status }) => `${name}:${status ?? "unready"}`)
            .sort()
            .join(",")}`,
          message:
            pod.containers.length > 1
              ? `${runner.name} has ${unreadyContainers.length === 1 ? "a service that isn't ready" : "services that aren't ready"}: ${names}.`
              : `${runner.name} isn't ready.`,
        });
      }
      if (restarts > 0 && (down || restarts >= repeatedRestarts)) {
        alerts.push({
          key: stableAlertKey(["container-restarts", pool.id, pod.id]),
          kind: "container-restarts",
          severity: "warning",
          ...where,
          eventFingerprint: `restarts:${restarts}:${down ? "down" : "up"}`,
          message: down
            ? `${runner.name} is restarting (${restarts} so far).`
            : `${runner.name} has restarted ${restarts} times.`,
        });
      }
      if (
        pod.ephemeralBytes !== null &&
        pod.ephemeralLimitBytes &&
        pod.ephemeralBytes >
          pod.ephemeralLimitBytes * ephemeralStorageWarningRatio
      ) {
        const ratio = pod.ephemeralBytes / pod.ephemeralLimitBytes;
        const pct = Math.round(ratio * 100);
        const critical = ratio >= ephemeralStorageCriticalRatio;
        const scopeNote =
          pod.containers.length > 1
            ? " (Bunny figure — not the sum of all services)"
            : "";
        alerts.push({
          key: stableAlertKey(["storage-high", pool.id, pod.id]),
          kind: "storage-high",
          severity: critical ? "critical" : "warning",
          ...where,
          eventFingerprint: critical ? "storage-critical" : "storage-high",
          message: critical
            ? `${runner.name} has used ${pct}% of its temporary disk${scopeNote} (90% or more); pause and replace it soon.`
            : `${runner.name} has used over 80% (${pct}%) of its temporary disk${scopeNote}.`,
        });
      }
      if (settled && agentsReadable && pod.agentAmbiguous) {
        // Two registrations claiming one pod: it has agents, but none can be attributed to it.
        alerts.push({
          key: stableAlertKey(["agent-ambiguous", pool.id, pod.id]),
          kind: "agent-ambiguous",
          severity: "warning",
          ...where,
          eventFingerprint: "agent-ambiguous",
          message: `Two Buildkite agents are using the name ${runner.name}.`,
        });
      } else if (
        settled &&
        agentsReadable &&
        !pod.agentStatusUnavailable &&
        (pod.agent === null || pod.agent === "unknown")
      ) {
        // The queue list holds only connected agents, so this pod has none: never registered, or gone.
        alerts.push({
          key: stableAlertKey(["unregistered-pod", pool.id, pod.id]),
          kind: "unregistered-pod",
          severity: "warning",
          ...where,
          eventFingerprint: "unregistered-pod",
          message: `${runner.name} hasn't connected to Buildkite.`,
        });
      } else if (
        pod.agent !== null &&
        pod.agent !== "unknown" &&
        pod.agent.connection === "offline"
      ) {
        alerts.push({
          key: stableAlertKey(["agent-disconnected", pool.id, pod.id]),
          kind: "agent-disconnected",
          severity: "warning",
          ...where,
          eventFingerprint: "agent-disconnected",
          message: `${runner.name}'s Buildkite agent is disconnected.`,
        });
      }
    }
  }
  return deduplicateAlerts(alerts);
}

function scopeCacheKey(grant: GrantSummary): string {
  const pools = grant.pools === "*" ? "*" : [...grant.pools].sort().join("\0");
  const poolCaps = [...grant.capabilities.pool].sort().join(",");
  const installCaps = [...grant.capabilities.installation].sort().join(",");
  return `${grant.role}|${pools}|${poolCaps}|${installCaps}`;
}

function setBounded<V>(
  cache: Map<string, V>,
  key: string,
  value: V,
  max = maxScopedCacheEntries,
) {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= max) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function alertsStateSignature(
  startupFailure: ProviderFailure | null | undefined,
  jobsFailure: ProviderFailure | null | undefined,
  statisticsPermissionMissing: boolean,
  collectionFailures: CollectionFailures | undefined,
): string {
  const startup = startupFailure
    ? `${startupFailure.kind}:${startupFailure.status ?? ""}:${startupFailure.providerCode ?? ""}`
    : "";
  const jobs = jobsFailure
    ? `${jobsFailure.kind}:${jobsFailure.status ?? ""}`
    : "";
  const metrics = collectionFailures?.metrics.length
    ? [...collectionFailures.metrics].sort().join(",")
    : "";
  const costs = collectionFailures?.costs.length
    ? [...collectionFailures.costs].sort().join(",")
    : "";
  const metricsForbidden = collectionFailures?.metricsForbidden?.length
    ? [...collectionFailures.metricsForbidden].sort().join(",")
    : "";
  const costsForbidden = collectionFailures?.costsForbidden?.length
    ? [...collectionFailures.costsForbidden].sort().join(",")
    : "";
  return `${startup}|${jobs}|${statisticsPermissionMissing ? 1 : 0}|${metrics}|${costs}|${metricsForbidden}|${costsForbidden}`;
}

/**
 * `GET /v1/activity`, `GET /v1/alerts` and `GET /v1/runners/{id}/logs`.
 * Pools outside the caller's grant are left out before anything is read or
 * shown, and logs need the pool's view-logs capability.
 */
export function createActivityRoutes(options: ActivityRoutesOptions) {
  const now = options.now ?? Date.now;
  let cachedDbBytes: { value: number | null; expiresAt: number } | null = null;
  let dbBytesInFlight: Promise<number | null> | null = null;
  const activityCache = new Map<
    string,
    { value: ActivityEntry[]; expiresAt: number }
  >();
  const activityInFlight = new Map<string, Promise<ActivityEntry[]>>();
  const alertsCache = new Map<
    string,
    { value: AlertsSnapshot; expiresAt: number }
  >();
  const alertsInFlight = new Map<
    string,
    Promise<{ snapshot: AlertsSnapshot; cacheable: boolean }>
  >();
  let generation = 0;

  function invalidate() {
    generation++;
    activityCache.clear();
    alertsCache.clear();
    activityInFlight.clear();
    alertsInFlight.clear();
  }

  function readCachedDatabaseBytes(): Promise<number | null> {
    const time = now();
    if (cachedDbBytes && time < cachedDbBytes.expiresAt)
      return Promise.resolve(cachedDbBytes.value);
    if (!dbBytesInFlight) {
      dbBytesInFlight = readDatabaseBytes(options.store)
        .then((value) => {
          if (value !== null) {
            cachedDbBytes = { value, expiresAt: now() + databaseBytesTtlMs };
          }
          return value;
        })
        .finally(() => {
          dbBytesInFlight = null;
        });
    }
    return dbBytesInFlight;
  }

  function readScopedActivity(
    scopeKey: string,
    poolIds: "*" | readonly string[],
  ): Promise<ActivityEntry[]> {
    const time = now();
    const cached = activityCache.get(scopeKey);
    if (cached && time < cached.expiresAt) return Promise.resolve(cached.value);
    const pending = activityInFlight.get(scopeKey);
    if (pending) return pending;
    const gen = generation;
    const request = readActivity(options.store, poolIds)
      .then((entries) => {
        if (gen === generation) {
          setBounded(activityCache, scopeKey, {
            value: entries,
            expiresAt: now() + scopedCacheTtlMs,
          });
        }
        return entries;
      })
      .finally(() => {
        if (activityInFlight.get(scopeKey) === request)
          activityInFlight.delete(scopeKey);
      });
    activityInFlight.set(scopeKey, request);
    return request;
  }

  function readScopedAlerts(
    scopeKey: string,
    poolIds: "*" | readonly string[],
    deadline: number,
  ): Promise<AlertsSnapshot> {
    const time = now();
    const rawCollectionFailures = options.collectionFailures?.();
    const collectionFailures =
      poolIds === "*"
        ? rawCollectionFailures
        : rawCollectionFailures
          ? {
              metrics: rawCollectionFailures.metrics,
              costs: rawCollectionFailures.costs,
            }
          : undefined;
    const startupFailure =
      poolIds === "*" ? options.inventoryStartupFailure?.() : null;
    const jobsFailure =
      poolIds === "*" ? options.buildkiteJobsFailure?.() : null;
    const statisticsPermissionMissing =
      poolIds === "*"
        ? Boolean(options.statisticsPermissionMissing?.())
        : false;
    const cacheKey = `${scopeKey}#${alertsStateSignature(startupFailure, jobsFailure, statisticsPermissionMissing, collectionFailures)}`;
    const cached = alertsCache.get(cacheKey);
    if (cached && time < cached.expiresAt) return Promise.resolve(cached.value);
    const pending = alertsInFlight.get(cacheKey);
    if (pending) return pending.then(({ snapshot }) => snapshot);
    const gen = generation;
    const request = (async () => {
      const scope = poolIds === "*" ? { allPools: true as const } : { poolIds };
      const [
        pools,
        rawFacts,
        databaseBytes,
        budgets,
        podCeiling,
        queueSummaries,
      ] = await Promise.all([
        // The fleet reader's own budget, so a slow provider can't hold the page past its timeout.
        withFleetDeadline(deadline - responseReserveMs, () =>
          options.readPools(scope),
        ),
        readAlertFacts(options.store, poolIds, time, { databaseBytes: null }),
        readCachedDatabaseBytes(),
        readBudgetDetails(poolIds, deadline),
        options.readPodCeiling
          ? options.readPodCeiling().catch(() => defaultPodResourceCeiling)
          : Promise.resolve(defaultPodResourceCeiling),
        options.readQueueSummaries
          ? options
              .readQueueSummaries(scope)
              .catch(() => new Map<string, PoolQueueAlertSummary>())
          : Promise.resolve(new Map<string, PoolQueueAlertSummary>()),
      ]);
      // The fleet budget covers every pool's spend, so only a caller with every pool sees it.
      const visible = budgets && [
        ...(poolIds === "*" ? [budgets.fleet] : []),
        ...budgets.pools.values(),
      ];
      const computedAlerts = computeAlerts({
        pools,
        facts: { ...rawFacts, databaseBytes },
        budgets: visible,
        podCeiling,
        queueSummaries,
        now: time,
        ...(collectionFailures !== undefined ? { collectionFailures } : {}),
        ...(startupFailure !== undefined
          ? { inventoryStartupFailure: startupFailure }
          : {}),
        ...(jobsFailure !== undefined
          ? { buildkiteJobsFailure: jobsFailure }
          : {}),
        ...(statisticsPermissionMissing !== undefined
          ? { statisticsPermissionMissing }
          : {}),
      });
      const technicalByKey = new Map(
        computedAlerts
          .filter((a) => a.technicalDetail)
          .map((a) => [a.key, a.technicalDetail!]),
      );
      const activeAlerts: ActiveAlertInput[] = computedAlerts;
      const unobservedPoolIds = new Set(
        pools.filter((pool) => pool.current === null).map((pool) => pool.id),
      );
      const unobservedQueuePoolIds = new Set<string>();
      if (options.readQueueSummaries) {
        for (const pool of pools) {
          const summary = queueSummaries.get(pool.id);
          if (!summary || summary.incomplete)
            unobservedQueuePoolIds.add(pool.id);
        }
      }
      const reconciled = await reconcileAlertStates(
        options.store,
        poolIds,
        activeAlerts,
        time,
        {
          budgetsUnavailable: budgets === null,
          databaseBytesUnavailable: databaseBytes === null,
          unobservedPoolIds,
          unobservedQueuePoolIds,
        },
      );
      const snapshot = buildAlertsSnapshot(reconciled);
      if (technicalByKey.size > 0) {
        snapshot.alerts = snapshot.alerts.map((alert) => {
          const detail = technicalByKey.get(alert.key);
          return detail ? { ...alert, technicalDetail: detail } : alert;
        });
      }
      // Don't cache degraded alerts when budgets or pool observations failed to load.
      const cacheable =
        budgets !== null &&
        unobservedPoolIds.size === 0 &&
        unobservedQueuePoolIds.size === 0;
      if (cacheable && gen === generation) {
        setBounded(alertsCache, cacheKey, {
          value: snapshot,
          expiresAt: now() + scopedCacheTtlMs,
        });
      }
      return { snapshot, cacheable };
    })().finally(() => {
      if (alertsInFlight.get(cacheKey) === request)
        alertsInFlight.delete(cacheKey);
    });
    alertsInFlight.set(cacheKey, request);
    return request.then(({ snapshot }) => snapshot);
  }

  async function readBudgetDetails(
    poolIds: "*" | readonly string[],
    deadline: number,
  ) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const remaining = Math.max(0, deadline - now());
    const waitMs =
      remaining - Math.min(responseReserveMs, Math.floor(remaining / 4));
    const expired = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), waitMs);
    });
    try {
      return await Promise.race([readBudgets(options.store, poolIds), expired]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function logs(
    request: Request,
    user: AuthenticatedPrincipal,
    runnerId: string,
  ): Promise<Response> {
    const runner = await readRunnerApp(options.store, runnerId);
    if (
      !runner ||
      !options.grants.allows(user, "view-status", {
        kind: "pool",
        poolId: runner.poolId,
      })
    ) {
      return reply({ error: "not-found" }, 404);
    }
    // Container output can include agent and hook output, so only Managers and Admins see it.
    if (
      !options.grants.allows(user, "view-logs", {
        kind: "pool",
        poolId: runner.poolId,
      })
    )
      return reply({ error: "forbidden" }, 403);
    if (!runner.appId) return reply({ items: [], nextOffset: null });
    const params = new URL(request.url).searchParams;
    const time = now();
    // Whole decimal numbers only; anything else is refused rather than guessed at.
    const number = (name: string, fallback: number) => {
      const value = params.get(name);
      return value === null
        ? fallback
        : /^\d{1,16}$/.test(value)
          ? Number(value)
          : NaN;
    };
    const to = number("to", time);
    const from = number("from", to - 15 * minute);
    const limit = number("limit", 200);
    const offset = number("offset", 0);
    if (
      ![from, to, limit, offset].every(Number.isSafeInteger) ||
      to <= from ||
      to - from > maxLogRangeMs ||
      to > 8_640_000_000_000_000 ||
      limit < 1 ||
      limit > maxLogLines ||
      offset > maxLogOffset
    ) {
      return reply({ error: "invalid-field" }, 400);
    }
    // Filters Bunny would refuse are refused here, with a field.
    const text = (name: string, max: number, filter: boolean) => {
      const value = params.get(name);
      if (value === null || value === "") return undefined;
      if (
        value.length > max ||
        (filter && (!value.trim() || value.includes(",")))
      )
        throw new RangeError(name);
      return value;
    };
    let pod: string | undefined,
      container: string | undefined,
      search: string | undefined;
    try {
      pod = text("pod", 128, true);
      container = text("container", 128, true);
      search = text("search", 256, false);
    } catch (error) {
      return reply(
        {
          error: "invalid-field",
          field: error instanceof RangeError ? error.message : undefined,
        },
        400,
      );
    }
    try {
      // Lines go straight to the caller: never stored, never written to the server's own log.
      const result = await options.bunny.getLogs(runner.appId, {
        from: new Date(from),
        to: new Date(to),
        ...(pod !== undefined ? { pod } : {}),
        ...(container !== undefined ? { container } : {}),
        ...(search !== undefined ? { search } : {}),
        limit,
        offset,
      });
      return reply(result);
    } catch {
      return reply({ error: "logs-unavailable" }, 503);
    }
  }

  async function mutateAlerts(
    request: Request,
    user: AuthenticatedPrincipal,
    grant: GrantSummary,
    action: "acknowledge" | "dismiss",
    deadline: number,
  ): Promise<Response> {
    if (
      !grant.capabilities.pool.includes("manage-alerts") &&
      !grant.capabilities.installation.includes("manage-alerts")
    ) {
      return reply({ error: "forbidden" }, 403);
    }
    if (
      !request.headers
        .get("Content-Type")
        ?.toLowerCase()
        .startsWith("application/json")
    ) {
      return reply({ error: "json-required" }, 415);
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return reply({ error: "invalid-body" }, 400);
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return reply({ error: "invalid-body" }, 400);
    }
    const rawKeys = (body as Record<string, unknown>).keys;
    if (
      !Array.isArray(rawKeys) ||
      rawKeys.length === 0 ||
      rawKeys.length > maxAlertMutationKeys
    ) {
      return reply({ error: "invalid-field", field: "keys" }, 400);
    }
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const key of rawKeys) {
      if (
        typeof key !== "string" ||
        key.length === 0 ||
        key.length > maxAlertKeyLength
      ) {
        return reply({ error: "invalid-field", field: "keys" }, 400);
      }
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }

    const existing = await readAlertStatesByKeys(options.store, keys);
    if (existing.length === 0) return reply({ error: "not-found" }, 404);
    for (const row of existing) {
      if (!canSeeEvent(grant, row)) return reply({ error: "not-found" }, 404);
      if (row.poolId !== null) {
        if (
          !options.grants.allows(user, "view-status", {
            kind: "pool",
            poolId: row.poolId,
          })
        ) {
          return reply({ error: "not-found" }, 404);
        }
        if (
          !options.grants.allows(user, "manage-alerts", {
            kind: "pool",
            poolId: row.poolId,
          })
        ) {
          return reply({ error: "forbidden" }, 403);
        }
      } else {
        if (grant.pools !== "*" && fleetOnlyAlertKinds.has(row.kind)) {
          return reply({ error: "not-found" }, 404);
        }
        if (
          !options.grants.allows(user, "manage-alerts", {
            kind: "installation",
          })
        ) {
          return reply({ error: "forbidden" }, 403);
        }
      }
    }

    const updatedKeys = existing.map((row) => row.key);
    const actor = user.login || `github:${user.githubUserId}`;
    const time = now();
    if (action === "acknowledge") {
      await acknowledgeAlertStates(options.store, updatedKeys, actor, time);
    } else {
      await dismissAlertStates(options.store, updatedKeys, actor, time);
    }
    invalidate();

    const poolIds = grant.pools === "*" ? ("*" as const) : [...grant.pools];
    const scopeKey = scopeCacheKey(grant);
    const access = { githubUserId: user.githubUserId, pools: poolIds };
    const snapshot = visibleAlerts(
      grant,
      await readScopedAlerts(scopeKey, poolIds, deadline),
    );
    return reply({ access, ...snapshot, updated: updatedKeys });
  }

  async function handle(request: Request, deadline: number): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const isAlertMutation =
      path === "/v1/alerts/acknowledge" || path === "/v1/alerts/dismiss";
    if (isAlertMutation) {
      if (request.method !== "POST")
        return reply({ error: "method-not-allowed" }, 405);
    } else if (request.method !== "GET") {
      return reply({ error: "method-not-allowed" }, 405);
    }
    try {
      const user = await options.readPrincipal(request);
      if (!user) return reply({ error: "authentication-required" }, 401);
      const grant = options.grants.summarize(user);
      if (!grant) return reply({ error: "authentication-required" }, 401);
      if (isAlertMutation) {
        return await mutateAlerts(
          request,
          user,
          grant,
          path === "/v1/alerts/acknowledge" ? "acknowledge" : "dismiss",
          deadline,
        );
      }
      const logPath = /^\/v1\/runners\/([A-Za-z0-9-]{1,64})\/logs$/.exec(path);
      if (logPath) return await logs(request, user, logPath[1]!);
      const poolIds = grant.pools === "*" ? ("*" as const) : [...grant.pools];
      const scopeKey = scopeCacheKey(grant);
      const access = { githubUserId: user.githubUserId, pools: poolIds };
      if (path === "/v1/activity")
        return reply({
          access,
          activity: (await readScopedActivity(scopeKey, poolIds)).filter(
            (entry) => canSeeEvent(grant, entry),
          ),
        });
      if (path === "/v1/alerts") {
        const statusParam = url.searchParams.get("status");
        if (
          statusParam !== null &&
          !["open", "acknowledged", "resolved", "all"].includes(statusParam)
        ) {
          return reply({ error: "invalid-field", field: "status" }, 400);
        }
        const snapshot = visibleAlerts(
          grant,
          await readScopedAlerts(scopeKey, poolIds, deadline),
        );
        const alerts =
          statusParam === null
            ? snapshot.alerts
            : statusParam === "open"
              ? snapshot.alerts.filter((alert) => alert.status === "open")
              : statusParam === "acknowledged"
                ? snapshot.alerts.filter(
                    (alert) => alert.status === "acknowledged",
                  )
                : statusParam === "resolved"
                  ? snapshot.resolved
                  : [...snapshot.alerts, ...snapshot.resolved];
        return reply({
          access,
          ...snapshot,
          alerts,
        });
      }
      return reply({ error: "not-found" }, 404);
    } catch {
      return reply({ error: "activity-unavailable" }, 503);
    }
  }

  return Object.assign(
    async function route(request: Request): Promise<Response> {
      const budget = options.alertsBudgetMs ?? alertsBudgetMs;
      const deadline = now() + budget;
      if (new URL(request.url).pathname !== "/v1/alerts")
        return handle(request, deadline);
      // The whole alerts request, from the session lookup to the store reads, answers within its budget,
      // so the dashboard gets a 503 to retry rather than aborting a slow request itself.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<Response>((resolve) => {
        timer = setTimeout(
          () =>
            resolve(
              Response.json(
                { error: "activity-unavailable" },
                {
                  status: 503,
                  headers: {
                    "Cache-Control": "private, no-store",
                    "Retry-After": "5",
                  },
                },
              ),
            ),
          budget,
        );
      });
      try {
        return await Promise.race([handle(request, deadline), expired]);
      } finally {
        clearTimeout(timer);
      }
    },
    { invalidate },
  );
}

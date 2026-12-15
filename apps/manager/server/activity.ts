import type { AuthenticatedPrincipal } from "../auth/github.ts";
import type { GitHubGrants, GrantSummary } from "../auth/grants.ts";
import type { PoolSnapshot } from "../fleet/routes.ts";
import { describeBudget } from "../../../packages/control/budget/admission.ts";
import { describePolicyIssues } from "../../../packages/control/activity/policy.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import {
  readActivity, readAlertFacts, readDatabaseBytes, readRunnerApp, type ActivityEntry, type AlertFacts,
} from "../../../packages/control/store/activity.ts";
import { readBudgets, type StoredBudget } from "../../../packages/control/store/budget.ts";
import type { BunnyClient } from "../../../packages/providers/bunny.ts";
import type { ProviderFailure } from "../../../packages/providers/http.ts";
import { isBunnyReadyStatus, withFleetDeadline } from "./observe.ts";

/** The alerts request answers within this, like the fleet request. */
const alertsBudgetMs = 7_000;
const responseReserveMs = 500;

export interface ActivityRoutesOptions {
  readPrincipal(request: Request): Promise<AuthenticatedPrincipal | null>;
  grants: GitHubGrants;
  store: BatchRunner;
  /** The fleet reader: the same shared provider observations the dashboard uses. */
  readPools(scope: { allPools: true } | { poolIds: readonly string[] }): Promise<readonly PoolSnapshot[]>;
  bunny: Pick<BunnyClient, "getLogs">;
  inventoryStartupFailure?: () => ProviderFailure | null;
  collectionFailures?(): { metrics: readonly string[]; costs: readonly string[] };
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
  kind: string;
  severity: "critical" | "warning";
  message: string;
  poolId?: string;
  runnerId?: string;
  podId?: string;
}

function reply(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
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
  inventoryStartupFailure?: ProviderFailure | null;
  collectionFailures?: ReturnType<NonNullable<ActivityRoutesOptions["collectionFailures"]>>;
  now: number;
}): Alert[] {
  const alerts: Alert[] = [];
  const { facts, now } = input;
  const startupFailure = input.inventoryStartupFailure;
  if (startupFailure) {
    const { kind, status, providerCode } = startupFailure;
    const details = [kind, status === undefined ? undefined : `HTTP ${status}`, providerCode].filter(Boolean);
    alerts.push({
      kind: "inventory-startup-failed", severity: "warning",
      message: `The startup check could not list Bunny apps (${details.join(", ")}). Check the Magic Containers read scope and wildcard app resource.`,
    });
  }
  if (facts.heartbeatAt === null || now - facts.heartbeatAt > heartbeatLateMs) {
    alerts.push({
      kind: "heartbeat-late", severity: "critical",
      message: facts.heartbeatAt === null ? "The control loop hasn't run yet." : `The control loop last ran ${Math.round((now - facts.heartbeatAt) / minute)} minutes ago.`,
    });
  }
  if (facts.quotaHold) {
    alerts.push({ kind: "quota-hold", severity: "critical", message: "Bunny refused a runner at its application limit. No runner starts until an Admin enters the quota again." });
  }
  for (const operation of facts.overdue) {
    alerts.push({
      kind: "operation-overdue", severity: "warning", poolId: operation.poolId,
      message: `A ${operation.kind} operation is still running ${Math.round((now - operation.deadline) / minute)} minutes past its deadline.`,
    });
  }
  const registrationReadFailures = new Set<string>();
  for (const { poolId, runnerId, runnerName, outcome } of facts.registration) {
    if (outcome === "registration-timeout") {
      alerts.push({
        kind: outcome, severity: "warning", poolId, runnerId,
        message: `${runnerName} did not verify its Buildkite registration within 15 minutes.`,
      });
    } else {
      const reason = outcome.slice("registration-unknown-".length);
      registrationReadFailures.add(poolId);
      alerts.push({
        kind: "registration-read-failed", severity: "warning", poolId, runnerId,
        message: `Buildkite could not be read while verifying ${runnerName} (${reason}).`,
      });
    }
  }
  for (const { poolId, observation, budget } of facts.controlFailures ?? []) {
    if (observation === "shared-queue") alerts.push({
      kind: "loop-buildkite-unavailable", severity: "warning", poolId,
      message: "Queue scaling is on hold. Assign this pool a dedicated Buildkite queue or change its scaling mode.",
    });
    if (observation === "queue-metrics") alerts.push({
      kind: "loop-buildkite-unavailable", severity: "warning", poolId,
      message: "Queue scaling is on hold. Check Buildkite advanced queue metrics, dispatch and queue access.",
    });
    if (observation === "agent-list" || observation === "agent-status") alerts.push({
      kind: "loop-buildkite-unavailable", severity: "warning", poolId,
      message: observation === "agent-list"
        ? "The control loop could not list the pool’s Buildkite agents."
        : "The control loop could not confirm the pool’s Buildkite job activity.",
    });
    if (budget === "budget-unavailable" || budget === "budget-usage-unavailable") alerts.push({
      kind: budget, severity: "warning", poolId,
      message: budget === "budget-unavailable"
        ? "The control loop could not read budgets, so it paused scaling decisions for the pool."
        : "The control loop could not check budget usage, so the pool cannot start more runners.",
    });
  }
  if (facts.databaseBytes !== null && facts.databaseBytes > databaseLimitBytes * 0.7) {
    alerts.push({
      kind: "database-size", severity: "warning",
      message: `The manager's database is at ${Math.round(facts.databaseBytes / databaseLimitBytes * 100)}% of Bunny Database's 1 GB limit.`,
    });
  }
  if (input.budgets === null) alerts.push({
    kind: "budget-details-unavailable", severity: "warning", message: "Budget details could not be loaded.",
  });
  for (const budget of input.budgets ?? []) {
    const name = budget.scope.kind === "fleet" ? "The fleet budget" : `Pool ${budget.scope.id}'s budget`;
    const poolId = budget.scope.kind === "pool" ? budget.scope.id : undefined;
    if (budget.hold) {
      alerts.push({
        kind: "budget-hold", severity: "critical", poolId,
        message: budget.hold.mode === "shutdown" ? `${name} is exhausted: its runners are being drained to zero.` : `${name} is exhausted: no new runners start.`,
      });
    } else {
      const standing = describeBudget(budget, now);
      if (standing.warning) alerts.push({ kind: "budget-warning", severity: "warning", poolId, message: `${name} has passed its warning level.` });
      // An enforcing budget without current usage stops new runners; that's worth knowing before anyone wonders why.
      const enforcing = budget.policy.mode !== "warn" && budget.policy.limitMicrodollars !== null;
      if (enforcing && standing.usageStatus !== "fresh") {
        alerts.push({ kind: "budget-usage-stale", severity: "warning", poolId, message: `${name} has no current usage (${standing.usageStatus}), so no new runners start.` });
      }
    }
  }
  const failedMetrics = new Set(input.collectionFailures?.metrics);
  const failedCosts = new Set(input.collectionFailures?.costs);
  for (const pool of input.pools) {
    const policyIssues = pool.control?.policyNotice?.issues;
    if (policyIssues?.length) {
      alerts.push({
        kind: "scaling-paused", severity: "warning", poolId: pool.id,
        message: describePolicyIssues(policyIssues, pool.name),
      });
    }
    const inventoryFailure = pool.control?.inventoryFailure;
    if (inventoryFailure) {
      alerts.push({
        kind: "inventory-unavailable", severity: inventoryFailure.retries >= 3 ? "critical" : "warning", poolId: pool.id,
        message: `Could not read Bunny app inventory for ${pool.name} (${inventoryFailure.kind}, ${inventoryFailure.retries} failed ${inventoryFailure.retries === 1 ? "attempt" : "attempts"}).`,
      });
    }
    if (failedMetrics.has(pool.id)) alerts.push({
      kind: "metrics-collection-unavailable", severity: "warning", poolId: pool.id,
      message: "Some resource measurements for this pool could not be collected in the last attempt.",
    });
    if (failedCosts.has(pool.id)) alerts.push({
      kind: "cost-collection-unavailable", severity: "warning", poolId: pool.id,
      message: "Some Bunny cost readings for this pool could not be collected in the last attempt.",
    });
    if (!pool.current) {
      alerts.push({ kind: "provider-stale", severity: "warning", poolId: pool.id, message: `Pool ${pool.name} can't be observed at Bunny right now.` });
      continue;
    }
    if (pool.lastObservedAt !== null && now - pool.lastObservedAt > staleMs) {
      alerts.push({ kind: "provider-stale", severity: "warning", poolId: pool.id, message: `Pool ${pool.name}'s observations are out of date.` });
    }
    const pods = pool.current.runners.flatMap((runner) => runner.pods.map((pod) => ({ runner, pod })));
    // Whether Buildkite's queue list was read: a read that found no agent for a pod shows the pod has none,
    // while a failed read shows nothing. Observations that don't say are judged by any known agent.
    const agentsReadable = pool.current.agentsReadable ?? pods.some(({ pod }) => pod.agent !== "unknown");
    const hasAffectedRunners = pool.current.agentsReadable === false
      ? pool.current.runners.some(({ state }) => state === "starting" || state === "ready")
      : pods.some(({ runner }) => runner.state === "ready");
    if (!agentsReadable && hasAffectedRunners && !registrationReadFailures.has(pool.id)) {
      alerts.push({ kind: "agents-unknown", severity: "warning", poolId: pool.id, message: `Buildkite could not be read for pool ${pool.name}.` });
    }
    for (const { runner, pod } of pods) {
      const where = { poolId: pool.id, runnerId: runner.id, podId: pod.id };
      // Pods of runners being created or retired pass through other states on purpose.
      const settled = runner.state === "ready";
      if (settled && !isBunnyReadyStatus(pod.status)) {
        alerts.push({ kind: "pod-failing", severity: "critical", ...where, message: `${runner.name}'s pod is ${pod.status.toLowerCase()}.` });
      }
      const restarts = pod.containers.reduce((sum, { restarts: count }) => sum + (count ?? 0), 0);
      const down = pod.containers.some(({ ready }) => !ready);
      if (restarts > 0 && (down || restarts >= repeatedRestarts)) {
        alerts.push({
          kind: "container-restarts", severity: "warning", ...where,
          message: down ? `${runner.name}'s container is restarting (${restarts} so far).` : `${runner.name}'s container has restarted ${restarts} times.`,
        });
      }
      if (pod.ephemeralBytes !== null && pod.ephemeralLimitBytes && pod.ephemeralBytes > pod.ephemeralLimitBytes * 0.8) {
        alerts.push({ kind: "storage-high", severity: "warning", ...where, message: `${runner.name} is using over 80% of its ephemeral storage.` });
      }
      if (settled && agentsReadable && pod.agentAmbiguous) {
        // Two registrations claiming one pod: it has agents, but none can be attributed to it.
        alerts.push({ kind: "agent-ambiguous", severity: "warning", ...where, message: `More than one Buildkite agent claims ${runner.name}'s pod.` });
      } else if (settled && agentsReadable && !pod.agentStatusUnavailable && (pod.agent === null || pod.agent === "unknown")) {
        // The queue list holds only connected agents, so this pod has none: never registered, or gone.
        alerts.push({ kind: "unregistered-pod", severity: "warning", ...where, message: `${runner.name}'s pod has no connected Buildkite agent.` });
      } else if (pod.agent !== null && pod.agent !== "unknown" && pod.agent.connection === "offline") {
        alerts.push({ kind: "agent-disconnected", severity: "warning", ...where, message: `${runner.name}'s agent is disconnected.` });
      }
    }
  }
  return alerts;
}

function scopeCacheKey(grant: GrantSummary): string {
  const pools = grant.pools === "*" ? "*" : [...grant.pools].sort().join("\0");
  const poolCaps = [...grant.capabilities.pool].sort().join(",");
  const installCaps = [...grant.capabilities.installation].sort().join(",");
  return `${grant.role}|${pools}|${poolCaps}|${installCaps}`;
}

function setBounded<V>(cache: Map<string, V>, key: string, value: V, max = maxScopedCacheEntries) {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= max) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function alertsStateSignature(
  startupFailure: ProviderFailure | null | undefined,
  collectionFailures: ReturnType<NonNullable<ActivityRoutesOptions["collectionFailures"]>> | undefined,
): string {
  const startup = startupFailure ? `${startupFailure.kind}:${startupFailure.status ?? ""}:${startupFailure.providerCode ?? ""}` : "";
  const metrics = collectionFailures?.metrics.length ? [...collectionFailures.metrics].sort().join(",") : "";
  const costs = collectionFailures?.costs.length ? [...collectionFailures.costs].sort().join(",") : "";
  return `${startup}|${metrics}|${costs}`;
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
  const activityCache = new Map<string, { value: ActivityEntry[]; expiresAt: number }>();
  const activityInFlight = new Map<string, Promise<ActivityEntry[]>>();
  const alertsCache = new Map<string, { value: Alert[]; expiresAt: number }>();
  const alertsInFlight = new Map<string, Promise<{ alerts: Alert[]; cacheable: boolean }>>();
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
    if (cachedDbBytes && time < cachedDbBytes.expiresAt) return Promise.resolve(cachedDbBytes.value);
    if (!dbBytesInFlight) {
      dbBytesInFlight = readDatabaseBytes(options.store).then((value) => {
        if (value !== null) {
          cachedDbBytes = { value, expiresAt: now() + databaseBytesTtlMs };
        }
        return value;
      }).finally(() => {
        dbBytesInFlight = null;
      });
    }
    return dbBytesInFlight;
  }

  function readScopedActivity(scopeKey: string, poolIds: "*" | readonly string[]): Promise<ActivityEntry[]> {
    const time = now();
    const cached = activityCache.get(scopeKey);
    if (cached && time < cached.expiresAt) return Promise.resolve(cached.value);
    const pending = activityInFlight.get(scopeKey);
    if (pending) return pending;
    const gen = generation;
    const request = readActivity(options.store, poolIds).then((entries) => {
      if (gen === generation) {
        setBounded(activityCache, scopeKey, { value: entries, expiresAt: now() + scopedCacheTtlMs });
      }
      return entries;
    }).finally(() => {
      if (activityInFlight.get(scopeKey) === request) activityInFlight.delete(scopeKey);
    });
    activityInFlight.set(scopeKey, request);
    return request;
  }

  function readScopedAlerts(
    scopeKey: string,
    poolIds: "*" | readonly string[],
    deadline: number,
  ): Promise<Alert[]> {
    const time = now();
    const collectionFailures = options.collectionFailures?.();
    const startupFailure = poolIds === "*" ? options.inventoryStartupFailure?.() : null;
    const cacheKey = `${scopeKey}#${alertsStateSignature(startupFailure, collectionFailures)}`;
    const cached = alertsCache.get(cacheKey);
    if (cached && time < cached.expiresAt) return Promise.resolve(cached.value);
    const pending = alertsInFlight.get(cacheKey);
    if (pending) return pending.then(({ alerts }) => alerts);
    const gen = generation;
    const request = (async () => {
      const [pools, rawFacts, databaseBytes, budgets] = await Promise.all([
        // The fleet reader's own budget, so a slow provider can't hold the page past its timeout.
        withFleetDeadline(deadline - responseReserveMs, () => options.readPools(poolIds === "*" ? { allPools: true } : { poolIds })),
        readAlertFacts(options.store, poolIds, time, { databaseBytes: null }),
        readCachedDatabaseBytes(),
        readBudgetDetails(poolIds, deadline),
      ]);
      // The fleet budget covers every pool's spend, so only a caller with every pool sees it.
      const visible = budgets && [...(poolIds === "*" ? [budgets.fleet] : []), ...budgets.pools.values()];
      const alerts = computeAlerts({
        pools, facts: { ...rawFacts, databaseBytes }, budgets: visible, now: time, collectionFailures,
        inventoryStartupFailure: startupFailure,
      });
      // Don't cache degraded alerts when budgets or pool observations failed to load.
      const cacheable = budgets !== null && pools.every((pool) => pool.current !== null);
      if (cacheable && gen === generation) {
        setBounded(alertsCache, cacheKey, { value: alerts, expiresAt: now() + scopedCacheTtlMs });
      }
      return { alerts, cacheable };
    })().finally(() => {
      if (alertsInFlight.get(cacheKey) === request) alertsInFlight.delete(cacheKey);
    });
    alertsInFlight.set(cacheKey, request);
    return request.then(({ alerts }) => alerts);
  }

  async function readBudgetDetails(poolIds: "*" | readonly string[], deadline: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const remaining = Math.max(0, deadline - now());
    const waitMs = remaining - Math.min(responseReserveMs, Math.floor(remaining / 4));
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

  async function logs(request: Request, user: AuthenticatedPrincipal, runnerId: string): Promise<Response> {
    const runner = await readRunnerApp(options.store, runnerId);
    if (!runner || !options.grants.allows(user.githubUserId, "view-status", { kind: "pool", poolId: runner.poolId })) {
      return reply({ error: "not-found" }, 404);
    }
    // Container output can include agent and hook output, so only Managers and Admins see it.
    if (!options.grants.allows(user.githubUserId, "view-logs", { kind: "pool", poolId: runner.poolId })) return reply({ error: "forbidden" }, 403);
    if (!runner.appId) return reply({ items: [], nextOffset: null });
    const params = new URL(request.url).searchParams;
    const time = now();
    // Whole decimal numbers only; anything else is refused rather than guessed at.
    const number = (name: string, fallback: number) => {
      const value = params.get(name);
      return value === null ? fallback : /^\d{1,16}$/.test(value) ? Number(value) : NaN;
    };
    const to = number("to", time);
    const from = number("from", to - 15 * minute);
    const limit = number("limit", 200);
    const offset = number("offset", 0);
    if (![from, to, limit, offset].every(Number.isSafeInteger) || to <= from || to - from > maxLogRangeMs ||
        to > 8_640_000_000_000_000 || limit < 1 || limit > maxLogLines || offset > maxLogOffset) {
      return reply({ error: "invalid-field" }, 400);
    }
    // Filters Bunny would refuse are refused here, with a field.
    const text = (name: string, max: number, filter: boolean) => {
      const value = params.get(name);
      if (value === null || value === "") return undefined;
      if (value.length > max || (filter && (!value.trim() || value.includes(",")))) throw new RangeError(name);
      return value;
    };
    let pod: string | undefined, container: string | undefined, search: string | undefined;
    try {
      pod = text("pod", 128, true);
      container = text("container", 128, true);
      search = text("search", 256, false);
    } catch (error) {
      return reply({ error: "invalid-field", field: error instanceof RangeError ? error.message : undefined }, 400);
    }
    try {
      // Lines go straight to the caller: never stored, never written to the server's own log.
      const result = await options.bunny.getLogs(runner.appId, {
        from: new Date(from), to: new Date(to), pod, container, search, limit, offset,
      });
      return reply(result);
    } catch {
      return reply({ error: "logs-unavailable" }, 503);
    }
  }

  async function handle(request: Request, deadline: number): Promise<Response> {
    if (request.method !== "GET") return reply({ error: "method-not-allowed" }, 405);
    try {
      const user = await options.readPrincipal(request);
      if (!user) return reply({ error: "authentication-required" }, 401);
      const grant = options.grants.summarize(user.githubUserId);
      if (!grant) return reply({ error: "authentication-required" }, 401);
      const path = new URL(request.url).pathname;
      const logPath = /^\/v1\/runners\/([A-Za-z0-9-]{1,64})\/logs$/.exec(path);
      if (logPath) return await logs(request, user, logPath[1]!);
      const poolIds = grant.pools === "*" ? "*" as const : [...grant.pools];
      const scopeKey = scopeCacheKey(grant);
      const access = { githubUserId: user.githubUserId, pools: poolIds };
      if (path === "/v1/activity") return reply({
        access,
        activity: await readScopedActivity(scopeKey, poolIds),
      });
      if (path === "/v1/alerts") {
        return reply({
          access,
          alerts: await readScopedAlerts(scopeKey, poolIds, deadline),
        });
      }
      return reply({ error: "not-found" }, 404);
    } catch {
      return reply({ error: "activity-unavailable" }, 503);
    }
  }

  return Object.assign(async function route(request: Request): Promise<Response> {
    const budget = options.alertsBudgetMs ?? alertsBudgetMs;
    const deadline = now() + budget;
    if (new URL(request.url).pathname !== "/v1/alerts") return handle(request, deadline);
    // The whole alerts request, from the session lookup to the store reads, answers within its budget,
    // so the dashboard gets a 503 to retry rather than aborting a slow request itself.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<Response>((resolve) => {
      timer = setTimeout(() => resolve(Response.json({ error: "activity-unavailable" }, {
        status: 503, headers: { "Cache-Control": "private, no-store", "Retry-After": "5" },
      })), budget);
    });
    try {
      return await Promise.race([handle(request, deadline), expired]);
    } finally {
      clearTimeout(timer);
    }
  }, { invalidate });
}

import type { AuthenticatedPrincipal } from "../auth/github.ts";
import type { GitHubGrants } from "../auth/grants.ts";
import type { PoolSnapshot } from "../fleet/routes.ts";
import { describeBudget } from "../../../packages/control/budget/admission.ts";
import { describePolicyIssues } from "../../../packages/control/activity/policy.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import { readActivity, readAlertFacts, readRunnerApp, type AlertFacts } from "../../../packages/control/store/activity.ts";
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

/**
 * `GET /v1/activity`, `GET /v1/alerts` and `GET /v1/runners/{id}/logs`.
 * Pools outside the caller's grant are left out before anything is read or
 * shown, and logs need the pool's view-logs capability.
 */
export function createActivityRoutes(options: ActivityRoutesOptions) {
  const now = options.now ?? Date.now;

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
      if (path === "/v1/activity") return reply({
        access: { githubUserId: user.githubUserId, pools: poolIds },
        activity: await readActivity(options.store, poolIds),
      });
      if (path === "/v1/alerts") {
        const time = now();
        const [pools, facts, budgets] = await Promise.all([
          // The fleet reader's own budget, so a slow provider can't hold the page past its timeout.
          withFleetDeadline(deadline - responseReserveMs, () => options.readPools(poolIds === "*" ? { allPools: true } : { poolIds })),
          readAlertFacts(options.store, poolIds, time),
          readBudgetDetails(poolIds, deadline),
        ]);
        // The fleet budget covers every pool's spend, so only a caller with every pool sees it.
        const visible = budgets && [...(poolIds === "*" ? [budgets.fleet] : []), ...budgets.pools.values()];
        return reply({ alerts: computeAlerts({
          pools, facts, budgets: visible, now: time, collectionFailures: options.collectionFailures?.(),
          inventoryStartupFailure: poolIds === "*" ? options.inventoryStartupFailure?.() : null,
        }) });
      }
      return reply({ error: "not-found" }, 404);
    } catch {
      return reply({ error: "activity-unavailable" }, 503);
    }
  }

  return async function route(request: Request): Promise<Response> {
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
  };
}

import type { AuthenticatedPrincipal } from "../auth/github.ts";
import {
  allowedPools,
  type AuthorizationScope,
  type Capability,
  type GitHubGrants,
} from "../auth/grants.ts";
import {
  budgetStateOf,
  budgetUsageMaxAgeMs,
  describeBudget,
} from "../../../packages/control/budget/admission.ts";
import {
  releaseBudgetHold,
  utcBudgetPeriod,
  type BudgetMode,
} from "../../../packages/control/budget/budget.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import {
  clearBudgetHold,
  readBudgetEvents,
  readBudgetEventsForScopes,
  readBudgets,
  setBudgetPolicy,
  type BudgetScopeKey,
  type StoredBudget,
} from "../../../packages/control/store/budget.ts";

export interface BudgetRoutesOptions {
  readPrincipal(request: Request): Promise<AuthenticatedPrincipal | null>;
  grants: GitHubGrants;
  store: BatchRunner;
  now?: () => number;
  /** Called after an accepted change, so the control loop applies it at once. */
  onChanged?: () => void;
}

/** One billion dollars, in microdollars: far above any sensible budget, inside the safe integer range. */
const maxAmount = 1_000_000_000_000_000;

class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly field?: string,
  ) {
    super(code);
  }
}

function reply(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

function amount(
  body: Record<string, unknown>,
  field: string,
  nullable: boolean,
): number | null {
  const value = body[field];
  if (value === null && nullable) return null;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > maxAmount
  ) {
    throw new RequestError(400, "invalid-field", field);
  }
  return value;
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  if (
    !request.headers
      .get("Content-Type")
      ?.toLowerCase()
      .startsWith("application/json")
  )
    throw new RequestError(415, "json-required");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new RequestError(400, "invalid-body");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new RequestError(400, "invalid-body");
  return body as Record<string, unknown>;
}

/** A scope as the caller may see it: policy, hold, the usage it was last judged with and its standing now. */
function present(
  stored: StoredBudget,
  fleet: StoredBudget,
  now: number,
  history: Awaited<ReturnType<typeof readBudgetEvents>>,
) {
  const standing = describeBudget(stored, now);
  const limit = stored.policy.limitMicrodollars;
  const currentUsage =
    stored.usage !== null &&
    stored.usage.periodStartMs === standing.period.startMs &&
    stored.usage.complete === true &&
    Number.isSafeInteger(stored.usage.spendMicrodollars) &&
    stored.usage.spendMicrodollars >= 0
      ? stored.usage
      : null;
  // Effective spend combines complete current-period measured spend with active in-flight runner reservations.
  const effectiveSpend =
    currentUsage !== null
      ? currentUsage.spendMicrodollars + stored.reservedMicrodollars
      : null;
  const utilizationRatio =
    limit !== null && limit > 0 && effectiveSpend !== null
      ? effectiveSpend / limit
      : null;
  // Nonnegative spendable microdollars remaining under the configured limit after subtracting complete
  // current-period spend, active reservations, and — in enforcing modes (block/shutdown) — policy reserve,
  // matching evaluateBudget's headroom arithmetic while still reporting under a prior hold or stale usage.
  const reserve =
    stored.policy.mode === "warn" ? 0 : stored.policy.reserveMicrodollars;
  const remainingMicrodollars =
    limit !== null && currentUsage !== null
      ? Math.max(
          0,
          Math.max(
            0,
            Math.max(0, limit - reserve) - currentUsage.spendMicrodollars,
          ) - stored.reservedMicrodollars,
        )
      : null;
  const holdFromPriorPeriod =
    stored.hold !== null && stored.hold.periodStartMs < standing.period.startMs;
  return {
    scope:
      stored.scope.kind === "fleet"
        ? { kind: "fleet" }
        : { kind: "pool", poolId: stored.scope.id },
    policy: stored.policy,
    hold: stored.hold,
    holdGeneration: stored.holdGeneration,
    holdFromPriorPeriod,
    usage: stored.usage,
    evaluatedAt: stored.evaluatedAt,
    reservedMicrodollars: stored.reservedMicrodollars,
    // Every create reserves the fleet's allowance against both its pool and the fleet.
    effectiveAllowanceMicrodollars: fleet.policy.runnerAllowanceMicrodollars,
    usageStatus: standing.usageStatus,
    warning: standing.warning,
    headroomMicrodollars: standing.headroomMicrodollars,
    utilizationRatio,
    remainingMicrodollars,
    // True when the policy would latch a hold now; the next control-loop pass latches it.
    exhausted: stored.hold === null && standing.hold !== null,
    history,
  };
}

/**
 * Monthly budgets. `GET /v1/budgets` shows the fleet budget to callers with
 * every pool and each granted pool's budget. Admins save a scope's budget
 * with `PUT /v1/budgets/fleet` or `/v1/budgets/pools/{id}`, and release a
 * latched hold with `POST .../release-hold` once usage is fresh and no
 * longer exhausted.
 */
export function createBudgetRoutes(options: BudgetRoutesOptions) {
  const now = options.now ?? Date.now;

  function authorizationScope(scope: BudgetScopeKey): AuthorizationScope {
    return scope.kind === "fleet"
      ? { kind: "installation" }
      : { kind: "pool", poolId: scope.id };
  }

  async function load(
    scope: BudgetScopeKey,
  ): Promise<{ stored: StoredBudget; fleet: StoredBudget }> {
    const { fleet, pools } = await readBudgets(
      options.store,
      scope.kind === "fleet" ? [] : [scope.id],
    );
    const stored = scope.kind === "fleet" ? fleet : pools.get(scope.id);
    if (!stored) throw new RequestError(404, "not-found");
    return { stored, fleet };
  }

  function canView(user: AuthenticatedPrincipal, scope: AuthorizationScope) {
    return (
      options.grants.allows(user, "view-policy", scope) &&
      options.grants.allows(user, "view-usage", scope)
    );
  }

  async function list(user: AuthenticatedPrincipal): Promise<Response> {
    const grant = options.grants.summarize(user);
    if (!grant) throw new RequestError(401, "authentication-required");
    const time = now();
    const visiblePools = allowedPools(grant, "view-policy");
    const { fleet, pools } = await readBudgets(options.store, visiblePools);
    // The fleet's spend covers every pool, so only a caller with every pool sees it.
    const visible = [
      ...(visiblePools === "*" ? [fleet] : []),
      ...pools.values(),
    ].filter((stored) => canView(user, authorizationScope(stored.scope)));
    const period = utcBudgetPeriod(time);
    const eventsByScope = await readBudgetEventsForScopes(
      options.store,
      visible.map((stored) => stored.scope),
    );
    return reply({
      period: { start: period.startMs, end: period.endMs },
      maxUsageAgeMs: budgetUsageMaxAgeMs,
      budgets: visible.map((stored) =>
        present(
          stored,
          fleet,
          time,
          eventsByScope.get(`${stored.scope.kind}:${stored.scope.id}`) ?? [],
        ),
      ),
    });
  }

  async function save(
    request: Request,
    user: AuthenticatedPrincipal,
    scope: BudgetScopeKey,
  ): Promise<Response> {
    const where = authorizationScope(scope);
    const can = (capability: Capability) =>
      options.grants.allows(user, capability, where);
    if (!canView(user, where)) throw new RequestError(404, "not-found");
    if (!can("edit-budget-policy")) throw new RequestError(403, "forbidden");
    const body = await readJson(request);
    const revision = amount(body, "revision", false)!;
    const mode = body.mode;
    if (mode !== "warn" && mode !== "block" && mode !== "shutdown")
      throw new RequestError(400, "invalid-field", "mode");
    const limit = amount(body, "limitMicrodollars", true);
    const reserve = amount(body, "reserveMicrodollars", false)!;
    const warning = amount(body, "warningMicrodollars", true);
    // The allowance is the fleet's: every create reserves it against both scopes.
    const allowance =
      scope.kind === "fleet"
        ? amount(body, "runnerAllowanceMicrodollars", false)!
        : 0;
    if (
      scope.kind === "pool" &&
      body.runnerAllowanceMicrodollars !== undefined &&
      body.runnerAllowanceMicrodollars !== 0
    ) {
      throw new RequestError(
        400,
        "invalid-field",
        "runnerAllowanceMicrodollars",
      );
    }
    const { stored: current } = await load(scope);
    // Loosening a budget is a separate capability from tightening it: a higher or removed limit, a
    // milder exhaustion action, a smaller reserve or a smaller allowance.
    const rank = { warn: 0, block: 1, shutdown: 2 } as const;
    const was = current.policy;
    const loosens =
      (was.limitMicrodollars !== null &&
        (limit === null || limit > was.limitMicrodollars)) ||
      rank[mode as BudgetMode] < rank[was.mode] ||
      reserve < was.reserveMicrodollars ||
      allowance < was.runnerAllowanceMicrodollars;
    if (loosens && !can("raise-budget"))
      throw new RequestError(403, "forbidden");
    const saved = await setBudgetPolicy(options.store, {
      scope,
      expectedRevision: revision,
      mode: mode as BudgetMode,
      limitMicrodollars: limit,
      reserveMicrodollars: reserve,
      warningMicrodollars: warning,
      runnerAllowanceMicrodollars: allowance,
      actorId: String(user.githubUserId),
      now: now(),
    });
    const latest = await load(scope);
    if (saved === null)
      return reply(
        {
          error: "revision-conflict",
          budget: present(latest.stored, latest.fleet, now(), []),
        },
        409,
      );
    // A lower budget is evaluated at once, and its exhaustion action applies on this pass.
    options.onChanged?.();
    return reply({
      budget: present(
        latest.stored,
        latest.fleet,
        now(),
        await readBudgetEvents(options.store, scope),
      ),
    });
  }

  async function release(
    request: Request,
    user: AuthenticatedPrincipal,
    scope: BudgetScopeKey,
  ): Promise<Response> {
    const where = authorizationScope(scope);
    if (!canView(user, where)) throw new RequestError(404, "not-found");
    if (!options.grants.allows(user, "release-hold", where))
      throw new RequestError(403, "forbidden");
    const body = await readJson(request);
    for (const field of ["policyRevision", "holdGeneration"]) {
      if (typeof body[field] !== "number" || !Number.isSafeInteger(body[field]))
        throw new RequestError(400, "invalid-field", field);
    }
    const { stored, fleet } = await load(scope);
    const time = now();
    const outcome = releaseBudgetHold(
      {
        ...budgetStateOf(stored),
        scope:
          scope.kind === "fleet"
            ? { kind: "installation" }
            : { kind: "pool", poolId: scope.id },
      },
      { nowMs: time, maxUsageAgeMs: budgetUsageMaxAgeMs },
      {
        confirmed: body.confirmed === true,
        expectedScope:
          scope.kind === "fleet"
            ? { kind: "installation" }
            : { kind: "pool", poolId: scope.id },
        expectedPolicyRevision: body.policyRevision as number,
        expectedHoldGeneration: body.holdGeneration as number,
      },
      () => options.grants.allows(user, "release-hold", where),
    );
    if (!outcome.released) {
      const status = outcome.reason === "acknowledgement-required" ? 400 : 409;
      return reply(
        { error: outcome.reason, budget: present(stored, fleet, time, []) },
        status,
      );
    }
    const cleared = await clearBudgetHold(options.store, {
      scope,
      expectedVersion: stored.version,
      expectedHoldGeneration: stored.holdGeneration,
      expectedPolicyRevision: stored.policy.revision,
      actorId: String(user.githubUserId),
      now: time,
      detail: {
        hold: stored.hold,
        holdGeneration: stored.holdGeneration,
        policyRevision: stored.policy.revision,
        usage: stored.usage,
      },
    });
    const latest = await load(scope);
    if (!cleared)
      return reply(
        {
          error: "conflict",
          budget: present(latest.stored, latest.fleet, now(), []),
        },
        409,
      );
    options.onChanged?.();
    return reply({
      budget: present(
        latest.stored,
        latest.fleet,
        now(),
        await readBudgetEvents(options.store, scope),
      ),
    });
  }

  return async function route(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    try {
      const user = await options.readPrincipal(request);
      if (path === "/v1/budgets") {
        if (request.method !== "GET")
          throw new RequestError(405, "method-not-allowed");
        if (!user) throw new RequestError(401, "authentication-required");
        return await list(user);
      }
      const match =
        /^\/v1\/budgets\/(?:(fleet)|pools\/([a-z0-9][a-z0-9-]{0,62}))(\/release-hold)?$/.exec(
          path,
        );
      if (!match) throw new RequestError(404, "not-found");
      const scope: BudgetScopeKey = match[1]
        ? { kind: "fleet", id: "*" }
        : { kind: "pool", id: match[2]! };
      const releasing = match[3] !== undefined;
      if (request.method !== (releasing ? "POST" : "PUT"))
        throw new RequestError(405, "method-not-allowed");
      if (!user) throw new RequestError(401, "authentication-required");
      return releasing
        ? await release(request, user, scope)
        : await save(request, user, scope);
    } catch (error) {
      if (error instanceof RequestError) {
        return reply(
          { error: error.code, ...(error.field ? { field: error.field } : {}) },
          error.status,
        );
      }
      return reply({ error: "budget-unavailable" }, 503);
    }
  };
}

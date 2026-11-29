import type { AuthenticatedPrincipal } from "../auth/github.ts";
import type { GitHubGrants } from "../auth/grants.ts";
import type { PilotGate } from "../../../packages/control/engine/engine.ts";
import { utcBudgetPeriod } from "../../../packages/control/budget/budget.ts";
import { estimateUsage, ramBlockBytes } from "../../../packages/control/budget/usage.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import { readWatermark } from "../../../packages/control/store/metrics.ts";
import { addRateCard, latestCostSnapshots, readPodUsage, readRateCards, readUsagePods } from "../../../packages/control/store/usage.ts";

export interface UsageRoutesOptions {
  readPrincipal(request: Request): Promise<AuthenticatedPrincipal | null>;
  grants: GitHubGrants;
  store: BatchRunner;
  verified: ReadonlySet<PilotGate>;
  now?: () => number;
}

/** Hourly buckets are kept 400 days, so a month older than this can't be estimated. */
const oldestMonths = 13;
/** A rate in microdollars may not exceed $1,000 per unit. */
const maxRate = 1_000_000_000;
const hour = 3_600_000;

function reply(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

const assumptions = [
  "CPU is priced per consumed core-hour, from Bunny's CPU percent of each pod's allocation.",
  `Memory is priced per 64 MB block-hour, rounding each measured bucket's average up to whole ${ramBlockBytes / 1024 / 1024} MiB blocks. Bunny's own rounding and overhead are pilot checks.`,
  "Egress is Bunny's traffic chart, priced per decimal GB at one rate for every region. Whether it counts only billable outbound traffic is a pilot check.",
  "Volumes, reserved IPs, Buildkite, the manager and its database are outside the runner estimate.",
  "Missing minutes are reported as gaps and are not priced as zero.",
];

/**
 * `GET /v1/usage` estimates one UTC month's runner cost from stored metric
 * buckets and the rate card, beside Bunny's own monthlyCost figure.
 * `PUT /v1/rate-card` adds an Admin-entered rate card.
 */
export function createUsageRoutes(options: UsageRoutesOptions) {
  const now = options.now ?? Date.now;

  async function usage(request: Request, user: AuthenticatedPrincipal): Promise<Response> {
    const grant = options.grants.summarize(user.githubUserId);
    if (!grant || !grant.capabilities.installation.includes("view-usage") && !grant.capabilities.pool.includes("view-usage")) {
      return reply({ error: "forbidden" }, 403);
    }
    const params = new URL(request.url).searchParams;
    const time = now();
    const current = utcBudgetPeriod(time);
    let period = current;
    const month = params.get("month");
    if (month !== null) {
      const match = /^(\d{4})-(\d{2})$/.exec(month);
      const start = match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, 1) : NaN;
      const oldest = new Date(current.startMs);
      oldest.setUTCMonth(oldest.getUTCMonth() - oldestMonths + 1);
      if (!match || Number(match[2]) < 1 || Number(match[2]) > 12 || start > current.startMs || start < oldest.getTime()) {
        return reply({ error: "invalid-field", field: "month" }, 400);
      }
      period = utcBudgetPeriod(start);
    }
    // Pools outside the grant are left out before anything is summed.
    let poolIds: "*" | string[] = grant.pools === "*" ? "*" : [...grant.pools];
    const pool = params.get("pool");
    if (pool !== null) {
      if (!options.grants.allows(user.githubUserId, "view-usage", { kind: "pool", poolId: pool })) {
        return reply({ error: "not-found" }, 404);
      }
      poolIds = [pool];
    }

    // Measured through the last rolled-up five-minute bucket; hourly buckets cover what the hourly roll-up has closed.
    const fiveMinuteMark = await readWatermark(options.store, "rollup:five-minute");
    const hourlyMark = await readWatermark(options.store, "rollup:hourly") ?? period.startMs;
    const through = Math.max(period.startMs, Math.min(fiveMinuteMark ?? period.startMs, period.endMs, time));
    // Hourly buckets cover whole hours only, so the hour holding `through` always comes from five-minute buckets.
    const split = Math.max(period.startMs, Math.min(hourlyMark, Math.floor(through / hour) * hour));
    const buckets = [
      ...await readPodUsage(options.store, { tier: "hourly", poolIds, from: period.startMs, to: split }),
      ...await readPodUsage(options.store, { tier: "five-minute", poolIds, from: split, to: through }),
    ];
    const rateCards = await readRateCards(options.store);
    const { pods, lastCollectedAt } = await readUsagePods(options.store, { poolIds, from: period.startMs, to: through });
    const estimate = estimateUsage({ buckets, pods, rateCards, from: period.startMs, through, periodEnd: period.endMs });
    const snapshots = await latestCostSnapshots(options.store, { poolIds, from: period.startMs, to: period.endMs });
    return reply({
      period: { start: period.startMs, end: period.endMs, current: period.startMs === current.startMs },
      pool,
      estimate: {
        ...estimate,
        // Until the operator records the usage-estimate pilot check, the estimate is unverified.
        source: options.verified.has("usage-estimate") ? "validated-estimate" : "unverified",
        measured: fiveMinuteMark !== null,
        // The newest successful read of a runner app in these pools.
        lastCollectedAt,
      },
      rateCards: rateCards.map(({ effectiveFrom, cpuCoreHour, ramBlockHour, egressGb, changedAt }) => ({
        effectiveFrom, cpuCoreHour, ramBlockHour, egressGb, changedAt,
      })),
      provider: {
        // The newest sample per app, summed across apps and never across samples.
        monthlyCost: snapshots.length ? snapshots.reduce((sum, { monthlyCost }) => sum + monthlyCost, 0) : null,
        apps: snapshots.length,
        observedAt: snapshots.length ? Math.max(...snapshots.map(({ observedAt }) => observedAt)) : null,
        note: "Bunny's monthlyCost per app. Its currency, period and whether it is accrued spend or a projection are pilot checks, so it is shown beside the estimate and not used for budgets.",
      },
      assumptions,
    });
  }

  async function rateCard(request: Request, user: AuthenticatedPrincipal): Promise<Response> {
    if (!options.grants.allows(user.githubUserId, "edit-budget-policy", { kind: "installation" })) {
      return reply({ error: "forbidden" }, 403);
    }
    if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
      return reply({ error: "json-required" }, 415);
    }
    let body: Record<string, unknown>;
    try {
      const parsed = await request.json();
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      return reply({ error: "invalid-body" }, 400);
    }
    const time = now();
    for (const field of ["cpuCoreHour", "ramBlockHour", "egressGb"]) {
      const value = body[field];
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > maxRate) {
        return reply({ error: "invalid-field", field }, 400);
      }
    }
    // A card starts on the hour, so hourly and five-minute buckets of one hour get the same price. It may
    // start in the past, so a month without one can still be priced, or up to a year ahead. By default it
    // starts at the current hour.
    const effectiveFrom = body.effectiveFrom === undefined ? Math.floor(time / hour) * hour : body.effectiveFrom;
    if (typeof effectiveFrom !== "number" || !Number.isSafeInteger(effectiveFrom) || effectiveFrom < 0 ||
        effectiveFrom % hour !== 0 || effectiveFrom > time + 366 * 86_400_000) {
      return reply({ error: "invalid-field", field: "effectiveFrom" }, 400);
    }
    const added = await addRateCard(options.store, {
      effectiveFrom, cpuCoreHour: body.cpuCoreHour as number, ramBlockHour: body.ramBlockHour as number,
      egressGb: body.egressGb as number, actorId: String(user.githubUserId), changedAt: time,
    });
    if (!added) return reply({ error: "rate-card-exists", field: "effectiveFrom" }, 409);
    return reply({ rateCards: await readRateCards(options.store) });
  }

  return async function route(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    try {
      const expected = path === "/v1/usage" ? "GET" : "PUT";
      if (request.method !== expected) return reply({ error: "method-not-allowed" }, 405);
      const user = await options.readPrincipal(request);
      if (!user) return reply({ error: "authentication-required" }, 401);
      return path === "/v1/usage" ? await usage(request, user) : await rateCard(request, user);
    } catch {
      return reply({ error: "usage-unavailable" }, 503);
    }
  };
}

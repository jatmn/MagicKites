import type { AuthenticatedPrincipal } from "../auth/github.ts";
import { allowedPools, type GitHubGrants } from "../auth/grants.ts";
import type { PilotGate } from "../../../packages/control/engine/engine.ts";
import { utcBudgetPeriod } from "../../../packages/control/budget/budget.ts";
import {
  bunnyDefaultRateCard,
  ramBlockBytes,
} from "../../../packages/control/budget/usage.ts";
import { measurePeriod } from "../../../packages/control/loop/usage.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import { readUsageHistory } from "../../../packages/control/store/usage-history.ts";
import { readPoolJobInsights } from "../../../packages/control/store/job-insights.ts";
import {
  latestCostSnapshots,
  readRateCardHistory,
  readRateCards,
  readVolumeEstimate,
  retireRateCard,
  saveRateCard,
  type RateCard,
  type RateCardHistoryEntry,
} from "../../../packages/control/store/usage.ts";

export interface UsageRoutesOptions {
  readPrincipal(request: Request): Promise<AuthenticatedPrincipal | null>;
  grants: GitHubGrants;
  store: BatchRunner;
  verified: ReadonlySet<PilotGate>;
  now?: () => number;
  /** Called after a custom rate card is added, replaced, or retired. */
  onChanged?: () => void;
}

/** History follows the 400-day retention of hourly pricing buckets and completed jobs. */
const historyRetentionMs = 400 * 86_400_000;
/** Default picker window. Older retained months open through History. */
const oldestMonths = 13;
/** A rate in microdollars may not exceed $1,000 per unit. */
const maxRate = 1_000_000_000;
const hour = 3_600_000;
const jobInsightsWindowDays = 7;
const jobInsightsWindowMs = jobInsightsWindowDays * 86_400_000;

function reply(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

const assumptions = [
  "CPU is priced per consumed core-hour, from Bunny's CPU usage measurements.",
  `Memory is priced per GB-hour, billed by Bunny in ${ramBlockBytes / 1024 / 1024} MB increments.`,
  "Data sent out is measured from Bunny's traffic chart per GB, using Bunny's regional prices by default ($0.01 EU/NA, $0.03 Asia/Oceania, $0.045 South America, $0.06 Middle East/Africa and other regions), or one flat price when custom prices are set.",
  "Persistent volume estimates use requested capacity from app confirmation to deletion. For forced deletions the estimate stops when Bunny accepts the request and flags that month as incomplete. Detached copies and external changes may affect Bunny charges.",
  "Runner totals and budgets exclude volumes, reserved IPs, Buildkite, MagicKites itself and its database.",
  "Missing minutes appear as gaps and aren't priced as zero.",
];

const defaultRateCardPayload = {
  id: bunnyDefaultRateCard.id,
  name: bunnyDefaultRateCard.name,
  effectiveFrom: bunnyDefaultRateCard.effectiveFrom,
  cpuCoreHour: bunnyDefaultRateCard.cpuCoreHour,
  ramBlockHour: bunnyDefaultRateCard.ramBlockHour,
  egressGb: bunnyDefaultRateCard.egressGb,
  regionalEgress: bunnyDefaultRateCard.regionalEgress,
  unknownRegionEgressGb: bunnyDefaultRateCard.unknownRegionEgressGb,
  source: bunnyDefaultRateCard.source,
  updatedAt: bunnyDefaultRateCard.updatedAt,
};

function presentRateCard({
  effectiveFrom,
  cpuCoreHour,
  ramBlockHour,
  egressGb,
  changedAt,
}: RateCard) {
  return { effectiveFrom, cpuCoreHour, ramBlockHour, egressGb, changedAt };
}

function presentRateCardHistory({
  id,
  effectiveFrom,
  cpuCoreHour,
  ramBlockHour,
  egressGb,
  changedAt,
  status,
  retiredAt,
}: RateCardHistoryEntry) {
  return {
    id,
    effectiveFrom,
    cpuCoreHour,
    ramBlockHour,
    egressGb,
    changedAt,
    status,
    retiredAt,
  };
}

/**
 * `GET /v1/usage` estimates one UTC month's runner cost from stored metric
 * buckets using active custom rate cards with the built-in Bunny default rate
 * card as fallback, beside Bunny's own monthlyCost figure.
 * `PUT /v1/rate-card` adds or replaces an Admin-entered custom rate card.
 * `POST /v1/rate-card/retire` retires a custom rate card while preserving audit history.
 */
export function createUsageRoutes(options: UsageRoutesOptions) {
  const now = options.now ?? Date.now;

  async function usage(
    request: Request,
    user: AuthenticatedPrincipal,
  ): Promise<Response> {
    const grant = options.grants.summarize(user);
    if (
      !grant ||
      (!grant.capabilities.installation.includes("view-usage") &&
        !grant.capabilities.pool.includes("view-usage"))
    ) {
      return reply({ error: "forbidden" }, 403);
    }
    const params = new URL(request.url).searchParams;
    const time = now();
    const current = utcBudgetPeriod(time);
    let period = current;
    const month = params.get("month");
    const history = params.get("history") === "1";
    if (params.has("history") && !history)
      return reply({ error: "invalid-field", field: "history" }, 400);
    const retainedFrom = Math.max(0, time - historyRetentionMs);
    const oldest = new Date(current.startMs);
    oldest.setUTCMonth(oldest.getUTCMonth() - oldestMonths + 1);
    if (month !== null) {
      const match = /^(\d{4})-(\d{2})$/.exec(month);
      const start = match
        ? Date.UTC(Number(match[1]), Number(match[2]) - 1, 1)
        : NaN;
      const earliest = history
        ? utcBudgetPeriod(retainedFrom).startMs
        : oldest.getTime();
      if (
        !match ||
        Number(match[2]) < 1 ||
        Number(match[2]) > 12 ||
        start > current.startMs ||
        start < earliest
      ) {
        return reply({ error: "invalid-field", field: "month" }, 400);
      }
      period = utcBudgetPeriod(start);
    }
    // Pools outside the grant are left out before anything is summed.
    let poolIds = allowedPools(grant, "view-usage");
    const pool = params.get("pool");
    if (pool !== null) {
      if (
        !options.grants.allows(user, "view-usage", {
          kind: "pool",
          poolId: pool,
        })
      ) {
        return reply({ error: "not-found" }, 404);
      }
      poolIds = [pool];
    }

    if (history && month === null) {
      const report = await readUsageHistory(
        options.store,
        poolIds,
        retainedFrom,
        time,
      );
      return reply({
        ...report,
        source: options.verified.has("usage-estimate")
          ? "validated-estimate"
          : "unverified",
      });
    }

    // Keep calendar boundaries for the picker and rate editor. Only read
    // retained observations when drilling into the oldest partial month.
    const from = history
      ? Math.max(period.startMs, retainedFrom)
      : period.startMs;
    const insightsTo = Math.min(time, period.endMs);
    const insightsFrom = insightsTo - jobInsightsWindowMs;
    const [
      { estimate, measured, lastCollectedAt, rateCards },
      snapshots,
      volumeEstimate,
      jobInsightPools,
      rateCardHistory,
    ] = await Promise.all([
      measurePeriod(options.store, {
        poolIds,
        period: { ...period, startMs: from },
        now: time,
      }),
      latestCostSnapshots(options.store, { poolIds, from, to: period.endMs }),
      // Allocation records survive telemetry pruning, even in the oldest month.
      readVolumeEstimate(options.store, {
        poolIds,
        from: period.startMs,
        to: insightsTo,
        monthMs: period.endMs - period.startMs,
      }),
      readPoolJobInsights(options.store, {
        poolIds,
        from: insightsFrom,
        to: insightsTo,
      }),
      readRateCardHistory(options.store),
    ]);
    return reply({
      period: {
        start: period.startMs,
        end: period.endMs,
        current: period.startMs === current.startMs,
      },
      pool,
      estimate: {
        ...estimate,
        complete: estimate.complete && from === period.startMs,
        // Until the operator records the usage-estimate pilot check, the estimate is unverified.
        source: options.verified.has("usage-estimate")
          ? "validated-estimate"
          : "unverified",
        measured,
        // The newest successful read of a runner app in these pools.
        lastCollectedAt,
      },
      defaultRateCard: defaultRateCardPayload,
      rateCards: rateCards.map(presentRateCard),
      rateCardHistory: rateCardHistory.map(presentRateCardHistory),
      volumeEstimate,
      provider: {
        // The newest sample per app, summed across apps and never across samples.
        monthlyCost: snapshots.length
          ? snapshots.reduce((sum, { monthlyCost }) => sum + monthlyCost, 0)
          : null,
        apps: snapshots.length,
        observedAt: snapshots.length
          ? Math.max(...snapshots.map(({ observedAt }) => observedAt))
          : null,
        note: "Bunny's monthlyCost per app. Its currency, period and whether it is accrued spend or a projection are pilot checks, so it is shown beside the estimate and not used for budgets.",
      },
      // Runner-reported per-pool telemetry never feeds billing or budgets and never creates or inflates
      // cost or savings estimates; it acts conservatively as an advisory safety veto that can suppress
      // over-provisioned shrink recommendations and savings estimates when OOM kills, CPU throttling,
      // or runner-reported peaks exceed the metric-derived target.
      jobInsights: {
        source: "runner-reported" as const,
        windowDays: jobInsightsWindowDays,
        from: insightsFrom,
        to: insightsTo,
        pools: jobInsightPools,
      },
      assumptions,
    });
  }

  async function rateCard(
    request: Request,
    user: AuthenticatedPrincipal,
  ): Promise<Response> {
    if (
      !options.grants.allows(user, "edit-budget-policy", {
        kind: "installation",
      })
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
    let body: Record<string, unknown>;
    try {
      const parsed = await request.json();
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      )
        throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      return reply({ error: "invalid-body" }, 400);
    }
    const time = now();
    for (const field of ["cpuCoreHour", "ramBlockHour", "egressGb"]) {
      const value = body[field];
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 0 ||
        value > maxRate
      ) {
        return reply({ error: "invalid-field", field }, 400);
      }
    }
    // A card starts on the hour, so hourly and five-minute buckets of one hour get the same price. It may
    // start in the past, so a month without one can still be priced, or up to a year ahead. By default it
    // starts at the current hour.
    const effectiveFrom =
      body.effectiveFrom === undefined
        ? Math.floor(time / hour) * hour
        : body.effectiveFrom;
    if (
      typeof effectiveFrom !== "number" ||
      !Number.isSafeInteger(effectiveFrom) ||
      effectiveFrom < 0 ||
      effectiveFrom % hour !== 0 ||
      effectiveFrom > time + 366 * 86_400_000
    ) {
      return reply({ error: "invalid-field", field: "effectiveFrom" }, 400);
    }
    const replaceEffectiveFrom = body.replaceEffectiveFrom;
    if (
      replaceEffectiveFrom !== undefined &&
      (typeof replaceEffectiveFrom !== "number" ||
        !Number.isSafeInteger(replaceEffectiveFrom) ||
        replaceEffectiveFrom < 0 ||
        replaceEffectiveFrom % hour !== 0)
    ) {
      return reply(
        { error: "invalid-field", field: "replaceEffectiveFrom" },
        400,
      );
    }
    const { action } = await saveRateCard(
      options.store,
      {
        effectiveFrom,
        cpuCoreHour: body.cpuCoreHour as number,
        ramBlockHour: body.ramBlockHour as number,
        egressGb: body.egressGb as number,
        actorId: String(user.githubUserId),
        changedAt: time,
      },
      replaceEffectiveFrom === undefined ? undefined : { replaceEffectiveFrom },
    );
    if (action === "conflict") return reply({ error: "rate-card-exists" }, 409);
    options.onChanged?.();
    const [rateCards, rateCardHistory] = await Promise.all([
      readRateCards(options.store),
      readRateCardHistory(options.store),
    ]);
    return reply({
      action,
      defaultRateCard: defaultRateCardPayload,
      rateCards: rateCards.map(presentRateCard),
      rateCardHistory: rateCardHistory.map(presentRateCardHistory),
    });
  }

  async function retire(
    request: Request,
    user: AuthenticatedPrincipal,
  ): Promise<Response> {
    if (
      !options.grants.allows(user, "edit-budget-policy", {
        kind: "installation",
      })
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
    let body: Record<string, unknown>;
    try {
      const parsed = await request.json();
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      )
        throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      return reply({ error: "invalid-body" }, 400);
    }
    const effectiveFrom = body.effectiveFrom;
    if (
      typeof effectiveFrom !== "number" ||
      !Number.isSafeInteger(effectiveFrom) ||
      effectiveFrom < 0 ||
      effectiveFrom % hour !== 0
    ) {
      return reply({ error: "invalid-field", field: "effectiveFrom" }, 400);
    }
    const retired = await retireRateCard(options.store, {
      effectiveFrom,
      actorId: String(user.githubUserId),
      now: now(),
    });
    if (!retired) return reply({ error: "not-found" }, 404);
    options.onChanged?.();
    const [rateCards, rateCardHistory] = await Promise.all([
      readRateCards(options.store),
      readRateCardHistory(options.store),
    ]);
    return reply({
      retired: presentRateCard(retired),
      defaultRateCard: defaultRateCardPayload,
      rateCards: rateCards.map(presentRateCard),
      rateCardHistory: rateCardHistory.map(presentRateCardHistory),
    });
  }

  return async function route(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    try {
      const expected =
        path === "/v1/usage"
          ? "GET"
          : path === "/v1/rate-card"
            ? "PUT"
            : path === "/v1/rate-card/retire"
              ? "POST"
              : null;
      if (!expected) return reply({ error: "not-found" }, 404);
      if (request.method !== expected)
        return reply({ error: "method-not-allowed" }, 405);
      const user = await options.readPrincipal(request);
      if (!user) return reply({ error: "authentication-required" }, 401);
      if (path === "/v1/usage") return await usage(request, user);
      if (path === "/v1/rate-card") return await rateCard(request, user);
      return await retire(request, user);
    } catch {
      return reply({ error: "usage-unavailable" }, 503);
    }
  };
}

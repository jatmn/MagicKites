import {
  apiWindows,
  readApiUsage,
} from "../../../packages/control/store/api-usage.ts";
import { createGitHubApp } from "./github-app.ts";
import { createAccess } from "./access.ts";
import { AnalyticsLive, liveAnalyticsBucket } from "./analytics-live.ts";
import { GitHubAuth, type SessionStore } from "../auth/github.ts";
import type { Capability } from "../auth/grants.ts";
import {
  defaultMaxReplicasPerAppPerRegion,
  minimumPodResourceCeiling,
  podPackingLimitsFromCeiling,
  type PodPackingLimits,
  type PodResourceCeiling,
} from "../../../packages/control/store/runner-resources.ts";
import {
  createFleetRoutes,
  classifyFleetError,
  fleetPeriodMs,
  type FleetPeriod,
  type PoolPeriodJobs,
  type PoolSnapshot,
} from "../fleet/routes.ts";
import {
  parsePoolPeriodJobCounts,
  poolPeriodJobCountsStatement,
  readPoolPeriodJobCounts,
} from "../../../packages/control/store/analytics.ts";
import {
  missingPilotGates,
  type EngineDependencies,
} from "../../../packages/control/engine/engine.ts";
import { poolObservationFreshnessMs } from "../../../packages/control/loop/loop.ts";
import { bunnyDefaultRateCard } from "../../../packages/control/budget/usage.ts";
import { syncBuiltinRateCard } from "../../../packages/control/store/usage.ts";
import {
  archivedPoolsStatement,
  fleetCapacityStatement,
  parseArchivedPools,
  parseFleetCapacity,
} from "../../../packages/control/store/operations.ts";
import {
  parsePoolControlFacts,
  poolControlFactsStatements,
} from "../../../packages/control/store/activity.ts";
import {
  parsePoolPolicySummaries,
  poolPolicySummariesStatement,
} from "../../../packages/control/store/policy.ts";
import {
  assemblePools,
  listPoolsArgs,
  listPoolsSql,
  listRunnersSql,
  type PoolRecordRow,
  type RunnerRecordRow,
} from "../../../packages/control/store/contracts.ts";
import type { BatchStatement } from "../../../packages/control/store/batch.ts";
import { listActiveRunnerApps } from "../../../packages/control/store/loop.ts";
import { readLiveJobQueues } from "../../../packages/control/store/work-orders.ts";
import { SecretBox } from "../../../packages/control/engine/secrets.ts";
import {
  missingBunnyPermissions,
  probeBunnyPermissions,
  type BunnyPermissionCheck,
  type BunnyPermissionCheckId,
  type BunnyPermissionsReport,
} from "../../../packages/providers/bunny.ts";
import { createManagerApp, RateLimiter, type StaticAsset } from "./app.ts";
import type { ManagerConfig } from "./config.ts";
import { LeaseKeeper, type LeaseStore } from "./lease.ts";
import {
  createFleetReader,
  withFleetDeadline,
  type FleetSources,
} from "./observe.ts";
import {
  createOperationRoutes,
  type OperationRoutesOptions,
} from "./operations.ts";
import { OperationPump } from "./pump.ts";
import { queueWebhook } from "./queue-webhook.ts";
import { ControlLoop } from "./loop.ts";
import { createPolicyRoutes } from "./policies.ts";
import { createMetricsRoutes } from "./metrics.ts";
import { createStreamRoute } from "./stream.ts";
import { createUsageRoutes } from "./usage.ts";
import { createBudgetRoutes } from "./budgets.ts";
import { createRunnerSizeRoutes } from "./runner-sizes.ts";
import { createWorkOrders } from "./work-orders.ts";
import { createTelemetryRoute, TelemetryStore } from "./telemetry.ts";
import { createActivityRoutes } from "./activity.ts";
import { createJobsRoutes } from "./jobs.ts";
import {
  createReleaseRoutes,
  ReleaseWatcher,
  type ReleaseSource,
} from "./releases.ts";
import { GitHubReleaseClient } from "../../../packages/providers/releases.ts";
import {
  BuildkiteReadClient,
  BuildkiteWriteClient,
} from "../../../packages/providers/buildkite.ts";
import { BuildkiteUpgradeSmoke } from "../../../packages/providers/upgrade-smoke.ts";
import {
  providerFailure,
  type ApiMeter,
  type ProviderFailure,
} from "../../../packages/providers/http.ts";

export interface ManagerParts {
  config: Partial<
    Pick<
      ManagerConfig,
      | "webhookSecret"
      | "runnerHttpsProxyIps"
      | "runnerHttpsProxySecret"
      | "extraHosts"
      | "bunnyCnameTarget"
    >
  > &
    Pick<
      ManagerConfig,
      | "publicUrl"
      | "githubClientId"
      | "githubClientSecret"
      | "sessionKey"
      | "secretsKey"
      | "grants"
      | "writesEnabled"
      | "buildkiteOrg"
      | "verified"
    > &
    Partial<
      Pick<
        ManagerConfig,
        | "releaseRepository"
        | "releaseChannel"
        | "managerRelease"
        | "releaseRegistryId"
        | "bunnyZones"
        | "parallelStarts"
        | "maxReplicasPerAppPerRegion"
        | "trimIdleRunners"
        | "poolArchiveEnabled"
        | "sessionIdleTimeoutSeconds"
        | "sessionMaxLifetimeSeconds"
      >
    >;
  store: SessionStore &
    LeaseStore &
    FleetSources["store"] &
    OperationRoutesOptions["store"];
  bunny: FleetSources["bunny"] &
    EngineDependencies["bunny"] &
    Pick<
      import("../../../packages/providers/bunny.ts").BunnyClient,
      "getCharts" | "getSummary" | "getLogs" | "checkKeyScopes"
    > &
    Partial<
      Pick<
        import("../../../packages/providers/bunny.ts").BunnyClient,
        | "listRegistries"
        | "listRegions"
        | "listImageRepositories"
        | "listImageTags"
        | "resolveImageDigest"
        | "getPodLimits"
      >
    >;
  buildkite: FleetSources["buildkite"] &
    EngineDependencies["buildkite"] &
    Pick<BuildkiteReadClient, "preflightAgentToken"> &
    Partial<
      Pick<
        BuildkiteReadClient,
        | "getQueueKey"
        | "getAgentJobs"
        | "getSharedJobs"
        | "listClusters"
        | "listQueues"
        | "listLiveJobs"
      >
    >;
  bunnyWrite: EngineDependencies["bunnyWrite"];
  buildkiteWrite: EngineDependencies["buildkiteWrite"] &
    Partial<
      Pick<
        BuildkiteWriteClient,
        | "createQueueAgentToken"
        | "cancelJob"
        | "reprioritizeJob"
        | "retryJob"
        | "retryFailedJobsInBuild"
      >
    >;
  oldestWaitAlertThresholdSeconds?: number;
  upgradeSmoke?: EngineDependencies["upgradeSmoke"];
  assets: ReadonlyMap<string, StaticAsset>;
  holderId: string;
  log?: (event: string, detail?: Record<string, string | number>) => void;
  /** Test seams for GitHub and the clock. */
  githubFetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  fleetResponseBudgetMs?: number;
  /** The whole fleet request's budget. Seven seconds by default. */
  fleetBudgetMs?: number;
  /** Time allowed for a pool save to reach the persistence step. */
  poolSaveBudgetMs?: number;
  streamIntervalMs?: number;
  /** Test seam for the release check; the project's GitHub releases otherwise. */
  releases?: ReleaseSource;
  /** Warm the observation cache at startup and on sign-in callback (true by default). */
  warmObservations?: boolean;
}

export function buildkiteProviders(
  config: Pick<
    ManagerConfig,
    "buildkiteOrg" | "buildkiteApiToken" | "upgradeSmokePipeline"
  >,
  meter: ApiMeter,
): Pick<ManagerParts, "buildkite" | "buildkiteWrite" | "upgradeSmoke"> {
  if (!config.buildkiteOrg) {
    // The engine requires these methods for legacy agents. Never advertise
    // optional capabilities (live jobs, analytics, discovery or token creation).
    const unavailable = async (): Promise<never> => {
      throw new Error("Buildkite is not configured");
    };
    return {
      buildkite: {
        listAgents: unavailable,
        getAgent: unavailable,
        getAgentStatus: unavailable,
        preflightAgentToken: unavailable,
      },
      buildkiteWrite: { pauseAgent: unavailable, resumeAgent: unavailable },
    };
  }
  const credentials = {
    organization: config.buildkiteOrg,
    token: config.buildkiteApiToken,
    meter,
  };
  return {
    buildkite: new BuildkiteReadClient(credentials),
    buildkiteWrite: new BuildkiteWriteClient(credentials),
    ...(config.upgradeSmokePipeline
      ? {
          upgradeSmoke: new BuildkiteUpgradeSmoke({
            ...credentials,
            pipeline: config.upgradeSmokePipeline,
          }),
        }
      : {}),
  };
}

/** Compose sign-in, the read-only fleet routes, the UI and the lease on one origin. */
export function createManager(parts: ManagerParts) {
  const { config } = parts;
  const warmEnabled = parts.warmObservations ?? true;
  let warmOnSignIn = (
    _scope: { allPools: true } | { poolIds: readonly string[] },
  ) => {};
  const access = createAccess(
    parts.store,
    config.grants,
    parts.now ?? Date.now,
    parts.githubFetch,
  );
  const auth = new GitHubAuth({
    access,
    publicUrl: config.publicUrl,
    clientId: config.githubClientId,
    clientSecret: config.githubClientSecret,
    sessionKey: config.sessionKey,
    grants: config.grants,
    sessions: parts.store,
    ...(config.sessionIdleTimeoutSeconds !== undefined
      ? { idleSeconds: config.sessionIdleTimeoutSeconds }
      : {}),
    ...(config.sessionMaxLifetimeSeconds !== undefined
      ? { maxSeconds: config.sessionMaxLifetimeSeconds }
      : {}),
    ...(parts.githubFetch !== undefined ? { fetch: parts.githubFetch } : {}),
    ...(parts.now !== undefined ? { now: parts.now } : {}),
    ...(parts.log !== undefined ? { log: parts.log } : {}),
    onSignIn: (_, grant) => {
      if (!warmEnabled) return;
      warmOnSignIn(
        grant.pools === "*" ? { allPools: true } : { poolIds: grant.pools },
      );
    },
  });
  const now = parts.now ?? Date.now;
  type BunnyPodLimits = Awaited<
    ReturnType<NonNullable<ManagerParts["bunny"]["getPodLimits"]>>
  >;
  let accountLimits:
    { expiresAt: number; result: Promise<BunnyPodLimits | null> } | undefined;
  const verifiedAccount: Partial<PodResourceCeiling> = {};
  const observedApp: Partial<PodResourceCeiling> = {};
  const podLimitAgeMs = 30_000;

  function rememberPodLimits(
    target: Partial<PodResourceCeiling>,
    values: BunnyPodLimits,
  ) {
    let complete = true;
    for (const key of ["cpuMillis", "memoryBytes"] as const) {
      const value = values[key];
      if (value !== null && Number.isSafeInteger(value) && value > 0)
        target[key] = value;
      else complete = false;
    }
    return complete;
  }

  async function readPodCeiling(
    mode?: "verified" | "refresh",
  ): Promise<PodResourceCeiling> {
    if (
      parts.bunny.getPodLimits &&
      (mode === "refresh" || !accountLimits || accountLimits.expiresAt <= now())
    ) {
      accountLimits = {
        expiresAt: now() + podLimitAgeMs,
        result: parts.bunny
          .getPodLimits(AbortSignal.timeout(1_500))
          .catch(() => null),
      };
    }
    // A slower dashboard read must not overwrite a forced refresh.
    const current = accountLimits;
    const limits = await current?.result;
    const confirmed =
      limits &&
      current === accountLimits &&
      rememberPodLimits(verifiedAccount, limits);
    // Last-known or inferred limits can inform the dashboard, but cannot authorize retirement.
    if (mode && !confirmed) throw new Error("Bunny pod limits unavailable");
    return {
      cpuMillis:
        verifiedAccount.cpuMillis ??
        observedApp.cpuMillis ??
        minimumPodResourceCeiling.cpuMillis,
      memoryBytes:
        verifiedAccount.memoryBytes ??
        observedApp.memoryBytes ??
        minimumPodResourceCeiling.memoryBytes,
    };
  }
  const maxReplicasPerAppPerRegion =
    config.maxReplicasPerAppPerRegion ?? defaultMaxReplicasPerAppPerRegion;
  async function readPodPackingLimits(): Promise<PodPackingLimits> {
    return podPackingLimitsFromCeiling(
      await readPodCeiling(),
      maxReplicasPerAppPerRegion,
    );
  }
  type BunnyOverview = Awaited<
    ReturnType<ManagerParts["bunny"]["getOverview"]>
  >;
  const recentOverviews = new Map<
    string,
    { at: number; overview: BunnyOverview }
  >();
  const overviewCacheTtlMs = 10_000;
  function rememberOverview(
    appId: string,
    overview: BunnyOverview,
  ): BunnyOverview {
    const { cpuCores, ramBytes } = overview.limits;
    rememberPodLimits(observedApp, {
      cpuMillis: cpuCores === null ? null : Math.floor(cpuCores * 1_000),
      memoryBytes: ramBytes,
    });
    recentOverviews.set(appId, { at: now(), overview });
    if (recentOverviews.size > 256) {
      const oldest = recentOverviews.keys().next().value;
      if (oldest !== undefined) recentOverviews.delete(oldest);
    }
    return overview;
  }
  async function readCachedOverview(appId: string): Promise<BunnyOverview> {
    const cached = recentOverviews.get(appId);
    if (cached && now() - cached.at < overviewCacheTtlMs)
      return cached.overview;
    return rememberOverview(appId, await parts.bunny.getOverview(appId));
  }
  // Runners' own reports, kept in memory for the container view only.
  const telemetry = new TelemetryStore(now);
  const analyticsLive = new AnalyticsLive();
  const lastRecordedPool = new Map<
    string,
    { stamp: string; current: PoolSnapshot["current"] }
  >();
  let lastAllPoolsSignature: string | null = null;
  // One fleet reader, so the dashboard and the alerts share provider observations.
  const observePools = createFleetReader({
    store: parts.store,
    buildkite: parts.buildkite,
    ...(parts.now !== undefined ? { now: parts.now } : {}),
    bunny: {
      async getOverview(appId) {
        return rememberOverview(appId, await parts.bunny.getOverview(appId));
      },
    },
    ...(parts.fleetResponseBudgetMs !== undefined
      ? { responseBudgetMs: parts.fleetResponseBudgetMs }
      : {}),
    ...(parts.log !== undefined ? { log: parts.log } : {}),
  });
  warmOnSignIn = (scope) => {
    void observePools.warm(scope);
  };

  async function readFleetBatch(
    scope:
      { readonly allPools: true } | { readonly poolIds: readonly string[] },
    options: { includeTargetLimit: boolean; includeArchived: boolean },
    period?: FleetPeriod,
  ) {
    const poolScope = "allPools" in scope ? "*" : scope.poolIds;
    let facts = new Map<
      string,
      ReturnType<typeof parsePoolControlFacts> extends Map<string, infer V>
        ? V
        : never
    >();
    let policySummaries = new Map<
      string,
      ReturnType<typeof parsePoolPolicySummaries> extends Map<string, infer V>
        ? V
        : never
    >();
    let capacity: ReturnType<typeof parseFleetCapacity> | undefined;
    let archivedPools: string[] | undefined;
    let periodJobs: Map<string, PoolPeriodJobs> | null | undefined;
    let storeMs = 0;

    const observeStart = performance.now();
    const pools = await observePools(scope, async (selection) => {
      const storeStart = performance.now();
      const poolArgs = listPoolsArgs(selection);
      const [obsStmt, failStmt] = poolControlFactsStatements(poolScope);
      const statements: BatchStatement[] = [
        { sql: listPoolsSql, args: poolArgs },
        { sql: listRunnersSql, args: poolArgs },
        obsStmt,
        failStmt,
        poolPolicySummariesStatement(poolScope),
      ];
      const capacityIndex = options.includeTargetLimit
        ? statements.push(fleetCapacityStatement()) - 1
        : -1;
      const archivedIndex = options.includeArchived
        ? statements.push(archivedPoolsStatement(poolScope)) - 1
        : -1;
      const jobsTime = now();
      const jobsIndex = period
        ? statements.push(
            poolPeriodJobCountsStatement(
              poolScope,
              jobsTime - fleetPeriodMs[period],
              jobsTime,
            ),
          ) - 1
        : -1;
      let rows: Awaited<ReturnType<typeof parts.store.runBatch>>;
      let jobsAvailable = jobsIndex !== -1;
      try {
        rows = await parts.store.runBatch(statements);
      } catch (error) {
        if (jobsIndex === -1) throw error;
        // Isolate period job count failures (e.g. broken analytics_jobs) so Fleet still loads.
        rows = await parts.store.runBatch(statements.slice(0, jobsIndex));
        jobsAvailable = false;
        periodJobs = null;
        parts.log?.("fleet-period-jobs-unavailable", {
          level: "warn",
          period: period ?? "24h",
          error: error instanceof Error ? error.name : "unknown",
        });
      }
      storeMs = performance.now() - storeStart;

      facts = parsePoolControlFacts(rows[2]!, rows[3]!);
      policySummaries = parsePoolPolicySummaries(rows[4]!);
      if (capacityIndex !== -1)
        capacity = parseFleetCapacity(rows[capacityIndex]!);
      if (archivedIndex !== -1)
        archivedPools = parseArchivedPools(rows[archivedIndex]!);
      if (jobsAvailable)
        periodJobs = parsePoolPeriodJobCounts(rows[jobsIndex]!);
      return assemblePools(
        rows[0]! as unknown as PoolRecordRow[],
        rows[1]! as unknown as RunnerRecordRow[],
      );
    });
    const observeMs = Math.max(0, performance.now() - observeStart - storeMs);

    const time = now();
    const allPools = "allPools" in scope;
    const bucket = Math.floor(time / liveAnalyticsBucket) * liveAnalyticsBucket;
    let shouldRecord = false;
    const tokens: string[] = [];
    for (const pool of pools) {
      const stamp =
        pool.current && pool.lastObservedAt !== null
          ? `o:${pool.lastObservedAt}`
          : `u:${bucket}`;
      const previous = lastRecordedPool.get(pool.id);
      if (
        !previous ||
        previous.stamp !== stamp ||
        previous.current !== pool.current
      )
        shouldRecord = true;
      tokens.push(`${pool.id}=${stamp}`);
    }
    const allPoolsSignature = allPools
      ? tokens.length
        ? tokens.join("\0")
        : `empty:${bucket}`
      : null;
    if (allPools && allPoolsSignature !== lastAllPoolsSignature)
      shouldRecord = true;
    if (shouldRecord) {
      analyticsLive.record(pools, time, allPools);
      for (const pool of pools) {
        const stamp =
          pool.current && pool.lastObservedAt !== null
            ? `o:${pool.lastObservedAt}`
            : `u:${bucket}`;
        lastRecordedPool.set(pool.id, { stamp, current: pool.current });
      }
      if (allPools) lastAllPoolsSignature = allPoolsSignature;
    }
    const enriched = pools.map((pool) => {
      const { capacityTarget, ...control } = facts.get(pool.id) ?? {};
      const policySummary = policySummaries.get(pool.id);
      // A changed setting or a late control pass must not show a target for older inputs.
      const currentTarget =
        capacityTarget &&
        capacityTarget.revision === pool.revision &&
        capacityTarget.observedAt <= time &&
        time - capacityTarget.observedAt <= poolObservationFreshnessMs;
      return {
        ...pool,
        ...(policySummary
          ? {
              scalingMode: policySummary.scalingMode,
              effectiveOperatingMaximum:
                policySummary.effectiveOperatingMaximum,
              limitingPolicy: policySummary.limitingPolicy,
            }
          : {}),
        ...(pool.power?.off
          ? { desired: 0 }
          : currentTarget
            ? {
                desired: capacityTarget.count,
                ...(capacityTarget.capped
                  ? { capped: capacityTarget.capped }
                  : {}),
              }
            : {}),
        ...(Object.keys(control).length ? { control } : {}),
      };
    });
    // The fleet route starts the capability read alongside this batch.
    if (period) await accountLimits?.result;
    return {
      pools: enriched,
      targetLimit: capacity?.fleetCeiling ?? null,
      limits: {
        maxReplicasPerAppPerRegion,
        // Keep unread dimensions distinguishable from the planner's safe minimum.
        podCeiling: { ...observedApp, ...verifiedAccount },
        ...(capacity
          ? {
              account: {
                fleetCeiling: capacity.fleetCeiling,
                applicationQuota: capacity.applicationQuota,
                pendingCreates: pools.reduce(
                  (sum, pool) => sum + (pool.pendingCreates ?? 0),
                  0,
                ),
                occupiedRunners: pools.reduce(
                  (sum, pool) => sum + (pool.occupiedRunners ?? 0),
                  0,
                ),
                inventory: inventory && {
                  count: inventory.ids.size,
                  at: inventory.at,
                },
              },
            }
          : {}),
      },
      ...(archivedPools !== undefined ? { archivedPools } : {}),
      ...(periodJobs !== undefined ? { periodJobs } : {}),
      timings: { storeMs, observeMs },
    };
  }

  const readPools = async (
    scope:
      { readonly allPools: true } | { readonly poolIds: readonly string[] },
  ): Promise<PoolSnapshot[]> => {
    const result = await readFleetBatch(scope, {
      includeTargetLimit: false,
      includeArchived: false,
    });
    return result.pools;
  };
  const fleetRoutes = createFleetRoutes({
    readPodCeiling,
    readJobCounts: (scope, period) => {
      const time = now();
      const selection = "allPools" in scope ? "*" : scope.poolIds;
      return readPoolPeriodJobCounts(
        parts.store,
        selection,
        time - fleetPeriodMs[period],
        time,
      );
    },
    reported: (podId) => telemetry.latest(podId),
    ...(config.poolArchiveEnabled !== undefined
      ? { poolArchiveEnabled: config.poolArchiveEnabled }
      : {}),
    runnerActions: {
      writesEnabled: config.writesEnabled,
      missingRetirementChecks: missingPilotGates(config.verified),
    },
    async authorize(request) {
      // A store failure rejects here, and the fleet route answers 503.
      const principal = await auth.readPrincipal(request);
      const grant = principal && config.grants.summarize(principal);
      return principal && grant
        ? {
            githubUserId: principal.githubUserId,
            pools: grant.pools,
            canViewFleetPolicy:
              grant.capabilities.installation.includes("view-policy"),
          }
        : null;
    },
    readPools,
    readTargetLimit: async () => null,
    readFleetSnapshot: readFleetBatch,
    ...(parts.log !== undefined ? { log: parts.log } : {}),
  });
  // The dashboard gives each request nine seconds. Answer within seven:
  // provider waits shrink to what the session lookup and pool read left, and
  // if those two use it all, answer 503 so the dashboard retries. Shared
  // observations keep running for the next request.
  const fleetBudgetMs = parts.fleetBudgetMs ?? 7_000;
  const fleet = async (request: Request): Promise<Response> => {
    const startedAt = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lagTimer: ReturnType<typeof setTimeout> | undefined;
    let eventLoopLagMs = 0;
    const lagScheduledAt = performance.now();
    lagTimer = setTimeout(() => {
      eventLoopLagMs = Math.max(
        0,
        Math.round(performance.now() - lagScheduledAt),
      );
    }, 0);
    const { pathname } = new URL(request.url);
    const path =
      pathname === "/v1/fleet" || pathname === "/v1/pools"
        ? pathname
        : /^\/v1\/pools\/[^/]+$/.test(pathname)
          ? "/v1/pools/:id"
          : "other";
    let budgetExceeded = false;
    const expired = new Promise<Response>((resolve) => {
      timer = setTimeout(() => {
        budgetExceeded = true;
        const totalMs = Math.max(
          0,
          Math.round((performance.now() - startedAt) * 10) / 10,
        ).toFixed(1);
        parts.log?.("fleet-unavailable", {
          level: "warn",
          path,
          reason: "budget",
          budgetMs: fleetBudgetMs,
        });
        resolve(
          Response.json(
            { error: "fleet-unavailable", reason: "budget" },
            {
              status: 503,
              headers: {
                "Cache-Control": "private, no-store",
                "Retry-After": "5",
                "Server-Timing": `total;dur=${totalMs}`,
              },
            },
          ),
        );
      }, fleetBudgetMs);
    });
    try {
      const response = await Promise.race([
        withFleetDeadline(now() + fleetBudgetMs, () => fleetRoutes(request)),
        expired,
      ]);
      const outcome = budgetExceeded
        ? "budget"
        : response.status === 200
          ? "ok"
          : response.status === 401
            ? "unauthorized"
            : response.status === 404
              ? "not-found"
              : response.status === 405
                ? "method-not-allowed"
                : "unavailable";
      parts.log?.("fleet-request", {
        path,
        status: response.status,
        outcome,
        durationMs: Math.round(performance.now() - startedAt),
        eventLoopLagMs,
      });
      return response;
    } finally {
      clearTimeout(timer);
      clearTimeout(lagTimer);
    }
  };
  const lease = new LeaseKeeper({
    store: parts.store,
    holderId: parts.holderId,
    ...(parts.log !== undefined ? { log: parts.log } : {}),
    ...(!config.buildkiteOrg
      ? {
          routingReady: async () => {
            const [rows] = await parts.store.runBatch([
              {
                sql: "SELECT 1 FROM pools WHERE archived_at IS NULL AND routing_backend <> 'github' LIMIT 1",
              },
            ]);
            return rows!.length === 0;
          },
        }
      : {}),
    onHeld: (lease, acquired) => {
      void githubApp.reconcile(lease, acquired);
    },
    onSchemaReady: async () => {
      try {
        const result = await syncBuiltinRateCard(
          parts.store,
          bunnyDefaultRateCard,
          now(),
        );
        if (result.status === "updated") {
          invalidateActivity();
          parts.log?.("default-rate-card-updated", {
            updatedAt: bunnyDefaultRateCard.updatedAt,
          });
        }
      } catch (error) {
        parts.log?.("default-rate-card-sync-error", {
          level: "warn",
          error: error instanceof Error ? error.name : "unknown",
        });
      }
      if (warmEnabled) void observePools.warm({ allPools: true });
    },
  });
  const logoutReads = new RateLimiter(120, 60_000, parts.now);
  const secrets = new SecretBox(config.secretsKey);
  const githubApp = createGitHubApp({
    wake: () => loop.wake(),
    store: parts.store,
    secrets,
    auth,
    now,
    adminGuard: access.adminGuard,
    ...(parts.log !== undefined ? { log: parts.log } : {}),
    ...(parts.githubFetch !== undefined ? { fetch: parts.githubFetch } : {}),
  });
  let invalidateActivity = () => {};
  let syncPausedIntake: () => Promise<void> = async () => {};
  let inventoryStartupFailure: ProviderFailure | null = null;
  let inventorySuccesses = 0;
  let inventory: { ids: Set<string>; at: number } | null = null;
  const bunnyRotationRunbookPath =
    "docs/managed-deployment.md#rotating-a-bunny-scoped-api-key";
  let bunnyPermissions: BunnyPermissionsReport | null = null;
  let permissionProbeInFlight: Promise<BunnyPermissionsReport> | null = null;
  const checkVersions: Record<BunnyPermissionCheckId, number> = {
    listApps: 0,
    getApp: 0,
    getCharts: 0,
    getSummary: 0,
    listDnsZones: 0,
    listPullZones: 0,
    getDnsZone: 0,
    dnsApps: 0,
    getPullZone: 0,
    pullApps: 0,
  };

  function defaultPermissionChecks(): BunnyPermissionCheck[] {
    const detail = "Permission check has not run yet.";
    return [
      {
        id: "listApps",
        label: "List apps",
        permission: "Read",
        status: "skipped",
        detail,
      },
      {
        id: "getApp",
        label: "Read app",
        permission: "Read",
        status: "skipped",
        detail,
      },
      {
        id: "getCharts",
        label: "Metrics charts",
        permission: "Statistics",
        status: "skipped",
        detail,
      },
      {
        id: "getSummary",
        label: "Cost summary",
        permission: "Statistics",
        status: "skipped",
        detail,
      },
    ];
  }

  function logMissingBunnyPermissions(
    missing: BunnyPermissionsReport["missingPermissions"],
  ) {
    const zoneGuide = "docs/bunny-api-key.md#optional-custom-domain-keys";
    function warn(
      key: string,
      permissions: readonly string[],
      runbook: string,
    ) {
      parts.log?.("bunny-permissions-missing", {
        level: "warn",
        missing: permissions.join(","),
        runbook,
        message: `${key} is missing ${permissions.join(", ")}. Check the resource selection and permissions. See ${runbook}`,
      });
    }
    const manager = missing.filter((p) => p === "Read" || p === "Statistics");
    if (manager.length)
      warn("BUNNY_API_KEY", manager, bunnyRotationRunbookPath);
    if (missing.includes("DnsZone.Read"))
      warn("BUNNY_DNS_API_KEY", ["DnsZone.Read"], zoneGuide);
    if (missing.includes("PullZone.Read"))
      warn("BUNNY_PULLZONE_API_KEY", ["PullZone.Read"], zoneGuide);
  }

  function updatePermissionFromLive(
    id: BunnyPermissionCheckId,
    update: Pick<BunnyPermissionCheck, "status" | "failure" | "detail">,
    appId?: string,
  ) {
    checkVersions[id]++;
    const hadStatisticsMissing =
      bunnyPermissions?.missingPermissions.includes("Statistics") ?? false;
    const prevMissing = bunnyPermissions?.missingPermissions.join(",") ?? "";
    const existingChecks =
      bunnyPermissions?.checks ?? defaultPermissionChecks();
    const checks = existingChecks.map((check): BunnyPermissionCheck => {
      if (check.id === id) {
        return {
          id: check.id,
          label: check.label,
          permission: check.permission,
          status: update.status,
          ...(update.failure ? { failure: update.failure } : {}),
          ...(update.detail ? { detail: update.detail } : {}),
        };
      }
      // If one Statistics endpoint succeeded with 200, clear any stale missing-permission flag on its sibling.
      if (
        update.status === "ok" &&
        (id === "getCharts" || id === "getSummary") &&
        check.permission === "Statistics" &&
        check.status === "missing-permission"
      ) {
        checkVersions[check.id]++;
        return {
          id: check.id,
          label: check.label,
          permission: check.permission,
          status: "skipped",
          detail: "Pending next check after Statistics read succeeded.",
        };
      }
      return check;
    });
    const missing = missingBunnyPermissions(checks);
    bunnyPermissions = {
      checkedAt: now(),
      probedAppId: appId ?? bunnyPermissions?.probedAppId ?? null,
      checks,
      missingPermissions: missing,
    };
    const hasStatisticsMissing = missing.includes("Statistics");
    if (!hadStatisticsMissing && hasStatisticsMissing) {
      logMissingBunnyPermissions(missing);
    }
    if (prevMissing !== missing.join(",")) {
      invalidateActivity();
    }
  }

  async function listInventory(
    signal?: AbortSignal,
    purpose: "fleet" | "setup" = "fleet",
  ) {
    const previous = inventory;
    const apps = await parts.bunny.listApps(signal, purpose).catch((error) => {
      if (inventory === previous) inventory = null;
      throw error;
    });
    inventory = { ids: new Set(apps.map((app) => app.id)), at: now() };
    inventorySuccesses++;
    updatePermissionFromLive("listApps", { status: "ok" });
    if (inventoryStartupFailure !== null) {
      inventoryStartupFailure = null;
      invalidateActivity();
    }
    return apps;
  }
  // Recheck the initiator's current grant before each new mutation.
  // The control loop acts on stored policy. A person's operation needs their current grant.
  const operationAuthorized: EngineDependencies["authorized"] = async (
    operation,
  ) => {
    if (operation.initiatorType === "system") return true;
    if (operation.initiatorType !== "github") return false;
    const githubUserId = Number(operation.initiatorId);
    const grant = await access.resolve(githubUserId);
    if (!grant) return false;
    const actor = { githubUserId, grant };
    return (
      ((operation.target as { fleetPause?: boolean }).fleetPause !== true ||
        config.grants.allows(actor, "pause-fleet", {
          kind: "installation",
        })) &&
      config.grants.allows(actor, operation.kind as Capability, {
        kind: "pool",
        poolId: operation.poolId,
      })
    );
  };
  const telemetryUrl = new URL("/v1/telemetry", config.publicUrl).href;
  const pump = new OperationPump({
    engine: {
      store: parts.store,
      lease: () => lease.lease,
      bunny: {
        listApps: listInventory,
        getApp: (appId) =>
          parts.bunny.getApp(appId).catch((error) => {
            // Deletion is asynchronous. Only release a slot after confirmed absence.
            if (providerFailure(error).kind === "not-found")
              inventory?.ids.delete(appId);
            throw error;
          }),
        getOverview: (appId) => parts.bunny.getOverview(appId),
      },
      bunnyWrite: {
        async createRunnerApp(request) {
          const app = await parts.bunnyWrite.createRunnerApp(request);
          inventory?.ids.add(app.id);
          return app;
        },
        deleteApp: (appId) => parts.bunnyWrite.deleteApp(appId),
      },
      buildkite: parts.buildkite,
      buildkiteWrite: parts.buildkiteWrite,
      ...(parts.upgradeSmoke !== undefined
        ? { upgradeSmoke: parts.upgradeSmoke }
        : {}),
      openAgentToken: (poolId, sealed) => secrets.open(poolId, sealed),
      openContainerEnv: (poolId, containerName, sealed) =>
        secrets.openContainerEnv(poolId, containerName, sealed),
      openRemoteBuilderCredentials: (poolId, sealed) =>
        secrets.openRemoteBuilderCredentials(poolId, sealed),
      writesEnabled: config.writesEnabled,
      authorized: operationAuthorized,
      verified: config.verified,
      ...(config.parallelStarts !== undefined
        ? { parallelStarts: config.parallelStarts }
        : {}),
      terminationGracePeriodSeconds: 60,
      telemetryUrl,
      readPodCeiling,
      readPodPackingLimits,
      maxReplicasPerAppPerRegion,
      now,
      newId: () => crypto.randomUUID(),
    },
    // Hold off until the schema is ready, as well as holding the lease.
    holdsLease: () => lease.lease !== null && lease.schemaReady,
    ...(parts.log !== undefined ? { log: parts.log } : {}),
  });
  const workOrders = createWorkOrders({
    store: parts.store,
    lease: () => lease.lease,
    writesEnabled: config.writesEnabled,
    now,
    wake: () => loop.wake(),
    readLiveJobs: () => jobs.readLiveJobs(),
    buildkite: parts.buildkiteWrite,
    jit: githubApp.jit,
    ...(parts.log !== undefined ? { log: parts.log } : {}),
  });
  const loop = new ControlLoop({
    loop: {
      refreshSharedJobs: workOrders.refresh,
      store: parts.store,
      lease: () => lease.lease,
      buildkite: parts.buildkite,
      bunny: {
        getOverview: readCachedOverview,
        getApp: (appId) => parts.bunny.getApp(appId),
      },
      telemetryUrl,
      refreshLegacyTelemetry: Boolean(config.extraHosts?.length),
      now,
      ...(parts.log !== undefined ? { log: parts.log } : {}),
      ...(config.trimIdleRunners !== undefined
        ? { trimIdleRunners: config.trimIdleRunners }
        : {}),
      readPodPackingLimits,
      writesEnabled: config.writesEnabled,
      verified: config.verified,
    },
    metrics: {
      store: parts.store,
      lease: () => lease.lease,
      bunny: parts.bunny,
      now,
    },
    usage: {
      store: parts.store,
      lease: () => lease.lease,
      bunny: parts.bunny,
      now,
    },
    ...(parts.buildkite.getAgentJobs
      ? {
          analytics: {
            store: parts.store,
            lease: () => lease.lease,
            now,
            ...(parts.log !== undefined ? { log: parts.log } : {}),
            buildkite: {
              getAgentJobs: (agent, signal) =>
                parts.buildkite.getAgentJobs!(agent, signal),
              ...(parts.buildkite.getSharedJobs
                ? {
                    getSharedJobs: parts.buildkite.getSharedJobs.bind(
                      parts.buildkite,
                    ),
                  }
                : {}),
            },
          },
        }
      : {}),
    holdsLease: () => lease.lease !== null && lease.schemaReady,
    onSubmitted: () => pump.kick(),
    onPass: () => {
      githubApp.resumePending();
      if (config.writesEnabled && lease.lease) {
        void githubApp
          .cleanupJit(lease.lease)
          .catch(() => parts.log?.("github-jit-cleanup-error"));
      }
      return syncPausedIntake();
    },
    onStatisticsObservation: (observation) => {
      updatePermissionFromLive(
        observation.check,
        observation.status === "ok"
          ? { status: "ok" }
          : {
              status: "missing-permission",
              ...(observation.failure !== undefined
                ? { failure: observation.failure }
                : {}),
            },
        observation.appId,
      );
    },
    ...(parts.log !== undefined ? { log: parts.log } : {}),
  });
  const operations = createOperationRoutes({
    adminGuard: access.adminGuard,
    domains: {
      publicUrl: config.publicUrl,
      extraHosts: config.extraHosts ?? [],
      ...(config.bunnyCnameTarget !== undefined
        ? { cnameTarget: config.bunnyCnameTarget }
        : {}),
      callbackUrl: auth.callbackUrl,
    },
    readPrincipal: (request) => auth.readPrincipal(request),
    grants: config.grants,
    store: parts.store,
    secrets,
    writesEnabled: config.writesEnabled,
    operationAuthorized: async (operation) => operationAuthorized(operation),
    ...(config.poolArchiveEnabled !== undefined
      ? { poolArchiveEnabled: config.poolArchiveEnabled }
      : {}),
    verified: config.verified,
    organization: config.buildkiteOrg,
    listApps: listInventory,
    readPodCeiling,
    maxReplicasPerAppPerRegion,
    readBunnyPermissions: async ({ refresh, signal }) => {
      if (refresh) return runPermissionProbe({ signal });
      return bunnyPermissions;
    },
    ...(parts.poolSaveBudgetMs !== undefined
      ? { poolSaveBudgetMs: parts.poolSaveBudgetMs }
      : {}),
    preflightAgentToken: parts.buildkite.preflightAgentToken.bind(
      parts.buildkite,
    ),
    queueKey: (clusterId, queueId, signal) =>
      parts.buildkite.getQueueKey
        ? parts.buildkite.getQueueKey(clusterId, queueId, signal)
        : Promise.reject(new Error("queue-verification-unavailable")),
    setup: {
      ...(config.releaseRegistryId !== undefined
        ? { releaseRegistryId: config.releaseRegistryId }
        : {}),
      ...(parts.buildkite.listClusters
        ? { listClusters: parts.buildkite.listClusters.bind(parts.buildkite) }
        : {}),
      ...(parts.buildkite.listQueues
        ? { listQueues: parts.buildkite.listQueues.bind(parts.buildkite) }
        : {}),
      ...(parts.bunny.listRegistries
        ? { listRegistries: parts.bunny.listRegistries.bind(parts.bunny) }
        : {}),
      ...(parts.bunny.listRegions
        ? { listRegions: parts.bunny.listRegions.bind(parts.bunny) }
        : {}),
      ...(parts.bunny.listImageRepositories
        ? {
            listImageRepositories: parts.bunny.listImageRepositories.bind(
              parts.bunny,
            ),
          }
        : {}),
      ...(parts.bunny.listImageTags
        ? { listImageTags: parts.bunny.listImageTags.bind(parts.bunny) }
        : {}),
      ...(parts.bunny.resolveImageDigest
        ? {
            resolveImageDigest: parts.bunny.resolveImageDigest.bind(
              parts.bunny,
            ),
          }
        : {}),
      ...(parts.buildkiteWrite.createQueueAgentToken
        ? {
            createQueueAgentToken:
              parts.buildkiteWrite.createQueueAgentToken.bind(
                parts.buildkiteWrite,
              ),
          }
        : {}),
    },
    now,
    onSubmitted: () => {
      invalidateActivity();
      pump.kick();
    },
    onFleetCapacityChanged: () => {
      invalidateActivity();
      loop.kick();
    },
    onFleetStopped: () => {
      invalidateActivity();
      loop.kick();
    },
    onPoolPowerChanged: () => {
      invalidateActivity();
      pump.kick();
      loop.kick();
    },
    ...(parts.log !== undefined ? { log: parts.log } : {}),
  });
  const policies = createPolicyRoutes({
    readPrincipal: (request) => auth.readPrincipal(request),
    grants: config.grants,
    store: parts.store,
    now,
    onChanged: () => {
      invalidateActivity();
      loop.kick();
    },
  });
  const metrics = createMetricsRoutes({
    readPrincipal: (request) => auth.readPrincipal(request),
    grants: config.grants,
    store: parts.store,
    now,
    live: analyticsLive,
  });
  const usage = createUsageRoutes({
    readPrincipal: (request) => auth.readPrincipal(request),
    grants: config.grants,
    store: parts.store,
    verified: config.verified,
    now,
    onChanged: () => {
      invalidateActivity();
      loop.kick();
    },
  });
  const budgets = createBudgetRoutes({
    readPrincipal: (request) => auth.readPrincipal(request),
    grants: config.grants,
    store: parts.store,
    now,
    onChanged: () => {
      invalidateActivity();
      loop.kick();
    },
  });
  const releaseWatcher = new ReleaseWatcher({
    source:
      parts.releases ??
      new GitHubReleaseClient({
        repository: config.releaseRepository ?? "jatmn/MagicKites",
      }),
    channel: config.releaseChannel ?? "stable",
    now,
    ...(parts.log !== undefined ? { log: parts.log } : {}),
  });
  async function runPermissionProbe(
    options: { isStartup?: boolean; signal?: AbortSignal } = {},
  ): Promise<BunnyPermissionsReport> {
    if (!options.isStartup && permissionProbeInFlight)
      return permissionProbeInFlight;
    const probe = (async () => {
      const successesBeforeProbe = inventorySuccesses;
      const versionsBeforeProbe = { ...checkVersions };
      const preferredAppId = lease.schemaReady
        ? await listActiveRunnerApps(parts.store).then(
            (apps) => apps[0]?.appId ?? null,
            () => null,
          )
        : null;
      const report = await probeBunnyPermissions(
        {
          listApps: (signal) => listInventory(signal, "setup"),
          getApp: (appId, signal) => parts.bunny.getApp(appId, signal, "setup"),
          getCharts: (appId, query, signal) =>
            parts.bunny.getCharts(appId, query, signal, "setup"),
          getSummary: (appId, signal) =>
            parts.bunny.getSummary(appId, signal, "setup"),
          checkKeyScopes: (zones, signal) =>
            parts.bunny.checkKeyScopes(zones, signal),
        },
        {
          preferredAppId,
          now,
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          ...(config.bunnyZones !== undefined
            ? { zones: config.bunnyZones }
            : {}),
        },
      );

      const listCheck = report.checks.find((check) => check.id === "listApps");
      if (listCheck && listCheck.status !== "ok" && listCheck.failure) {
        if (inventorySuccesses === successesBeforeProbe)
          inventoryStartupFailure = listCheck.failure;
        if (options.isStartup) {
          parts.log?.("inventory-startup-failed", {
            level: "error",
            ...listCheck.failure,
            message:
              "Could not list Bunny apps. Check the Magic Containers read scope and wildcard app resource.",
          });
        }
      }

      const prevMissing = bunnyPermissions?.missingPermissions.join(",") ?? "";
      const existingById = new Map(
        (bunnyPermissions?.checks ?? []).map((check) => [check.id, check]),
      );
      const mergedChecks = report.checks.map((check) => {
        // Keep any newer live observation that occurred while this probe was in flight.
        if (
          checkVersions[check.id] !== versionsBeforeProbe[check.id] &&
          existingById.has(check.id)
        ) {
          return existingById.get(check.id)!;
        }
        checkVersions[check.id]++;
        return check;
      });
      const missing = missingBunnyPermissions(mergedChecks);
      const next: BunnyPermissionsReport = {
        checkedAt: report.checkedAt,
        probedAppId:
          report.probedAppId ?? bunnyPermissions?.probedAppId ?? null,
        checks: mergedChecks,
        missingPermissions: missing,
      };
      const excessiveIds = (checks: readonly BunnyPermissionCheck[]) =>
        checks
          .filter((check) => check.status === "over-broad")
          .map((check) => check.id)
          .join(",");
      const excessive = excessiveIds(mergedChecks);
      if (
        excessive &&
        excessive !== excessiveIds(bunnyPermissions?.checks ?? [])
      ) {
        const names = new Set(
          mergedChecks.flatMap((check) =>
            check.status === "over-broad" && check.keyName
              ? [check.keyName]
              : [],
          ),
        );
        parts.log?.("bunny-permissions-over-broad", {
          level: "warn",
          checks: excessive,
          runbook: "docs/bunny-api-key.md",
          message:
            "Bunny key is broader than MagicKites needs." +
            (names.size ? ` Check ${[...names].join(", ")}.` : ""),
        });
      }
      bunnyPermissions = next;
      if (!missing.includes("Statistics")) {
        loop.clearStatisticsForbidden();
      }
      if (
        missing.length > 0 &&
        (options.isStartup || prevMissing !== missing.join(","))
      ) {
        logMissingBunnyPermissions(missing);
      }
      invalidateActivity();
      return next;
    })();
    if (options.isStartup) return probe;
    permissionProbeInFlight = probe;
    try {
      return await probe;
    } finally {
      permissionProbeInFlight = null;
    }
  }

  async function checkInventoryAtStartup(): Promise<void> {
    await runPermissionProbe({ isStartup: true });
  }

  /** Read live jobs once so missing Buildkite access raises its alert at startup. */
  async function checkJobsAtStartup(): Promise<void> {
    await jobs.readLiveJobs().catch(() => null);
  }
  const jobs = createJobsRoutes({
    liveJobQueues: () => readLiveJobQueues(parts.store),
    approvalGuard: access.approvalGuard,
    onJobDecision: () => loop.wake(),
    readPrincipal: (request) => auth.readPrincipal(request),
    grants: config.grants,
    store: parts.store,
    readPools,
    async refreshSharedJobs(live) {
      if (lease.lease) await workOrders.refresh(lease.lease, live);
    },
    reported: (podId) => telemetry.latest(podId),
    buildkite: parts.buildkite,
    buildkiteWrite: config.buildkiteOrg ? parts.buildkiteWrite : {},
    writesEnabled: config.writesEnabled,
    verified: config.verified,
    ...(parts.oldestWaitAlertThresholdSeconds !== undefined
      ? {
          oldestWaitAlertThresholdSeconds:
            parts.oldestWaitAlertThresholdSeconds,
        }
      : {}),
    now,
    onSubmitted: () => {
      invalidateActivity();
      pump.kick();
    },
    onChanged: () => {
      invalidateActivity();
    },
    ...(parts.log !== undefined ? { log: parts.log } : {}),
  });
  syncPausedIntake = async () => {
    await jobs.syncPausedIntake();
  };
  const activity = createActivityRoutes({
    readPrincipal: (request) => auth.readPrincipal(request),
    grants: config.grants,
    store: parts.store,
    readPools,
    readPodCeiling,
    readQueueSummaries: jobs.readQueueSummaries,
    bunny: parts.bunny,
    now,
    inventoryStartupFailure: () => inventoryStartupFailure,
    buildkiteJobsFailure: () => jobs.liveJobsAlert(),
    statisticsPermissionMissing: () =>
      bunnyPermissions?.missingPermissions.includes("Statistics") ?? false,
    collectionFailures: () => loop.collectionFailures(),
  });
  invalidateActivity = activity.invalidate;
  const app = createManagerApp({
    ...(config.extraHosts !== undefined
      ? { extraHosts: config.extraHosts }
      : {}),
    ...(config.runnerHttpsProxyIps !== undefined
      ? { runnerHttpsProxyIps: config.runnerHttpsProxyIps }
      : {}),
    ...(config.runnerHttpsProxySecret
      ? { runnerHttpsProxySecret: config.runnerHttpsProxySecret }
      : {}),
    runnerFailure: (status) => parts.log?.("runner-request-failed", { status }),
    publicUrl: config.publicUrl,
    access: (request) => access.handle(request, auth),
    githubSettings: githubApp.settings,
    runnerSizes: createRunnerSizeRoutes({
      readPrincipal: (request) => auth.readPrincipal(request),
      grants: config.grants,
      store: parts.store,
      readPodCeiling,
    }),
    apiUsage: async (request) => {
      if (request.method !== "GET")
        return Response.json({ error: "method-not-allowed" }, { status: 405 });
      const user = await auth.readPrincipal(request);
      if (!user)
        return Response.json(
          { error: "authentication-required" },
          { status: 401 },
        );
      const admin = await access.adminGuard(user.githubUserId);
      if (!admin) return Response.json({ error: "forbidden" }, { status: 403 });
      const range = new URL(request.url).searchParams.get("range") ?? "24h";
      if (!Object.hasOwn(apiWindows, range))
        return Response.json({ error: "invalid-range" }, { status: 400 });
      return Response.json(
        await readApiUsage(
          parts.store,
          now(),
          range as keyof typeof apiWindows,
          admin,
        ),
      );
    },
    githubEvent: githubApp.events,
    auth: (request, peer) =>
      auth.handle(request, () => {
        const wait = logoutReads.blockedFor(peer);
        if (!wait) logoutReads.hit(peer);
        return wait;
      }),
    fleet,
    operations,
    policies,
    metrics,
    usage,
    budgets,
    jobs,
    ...(config.webhookSecret
      ? {
          queueEvent: queueWebhook(config.webhookSecret, now, () => {
            jobs.invalidateCache();
            loop.wake();
          }),
        }
      : {}),
    telemetry: createTelemetryRoute({
      store: parts.store,
      telemetry,
      now,
      ...(parts.log !== undefined ? { log: parts.log } : {}),
      workOrders,
      livePods: async (appId) =>
        (await parts.bunny.getOverview(appId)).regions.flatMap(({ pods }) =>
          pods.map(({ name }) => name),
        ),
    }),
    activity,
    stream: createStreamRoute({
      fleet,
      activity,
      alerts: activity,
      async authorize(request) {
        try {
          const principal = await auth.readPrincipal(request);
          const grant = principal && config.grants.summarize(principal);
          if (!principal || !grant) {
            return Response.json(
              { error: "authentication-required" },
              {
                status: 401,
                headers: { "Cache-Control": "private, no-store" },
              },
            );
          }
          return null;
        } catch (error) {
          const { reason } = classifyFleetError(error);
          parts.log?.("fleet-unavailable", {
            level: "warn",
            path: "/v1/stream",
            stage: "authorize",
            reason,
            error: error instanceof Error ? error.name : "unknown",
          });
          return Response.json(
            { error: "fleet-unavailable", reason },
            {
              status: 503,
              headers: {
                "Cache-Control": "private, no-store",
                "Retry-After": "5",
              },
            },
          );
        }
      },
      ...(parts.streamIntervalMs !== undefined
        ? { intervalMs: parts.streamIntervalMs }
        : {}),
      ...(parts.log !== undefined ? { log: parts.log } : {}),
    }),
    releases: createReleaseRoutes({
      readPrincipal: (request) => auth.readPrincipal(request),
      grants: config.grants,
      store: parts.store,
      watcher: releaseWatcher,
      registry: parts.bunny,
      ...(parts.log !== undefined ? { log: parts.log } : {}),
      managerRelease: config.managerRelease ?? "dev",
      ...(config.releaseRegistryId !== undefined
        ? { releaseRegistryId: config.releaseRegistryId }
        : {}),
      now,
      ...(parts.upgradeSmoke !== undefined
        ? { upgradeSmoke: parts.upgradeSmoke }
        : {}),
      onChanged: () => {
        invalidateActivity();
        loop.kick();
      },
    }),
    assets: parts.assets,
    ready: () => lease.schemaReady,
    startupReason: () => lease.startupReason,
    limits: {
      login: new RateLimiter(30, 60_000, parts.now),
      denied: new RateLimiter(120, 60_000, parts.now),
    },
  });
  return {
    app,
    lease,
    pump,
    loop,
    releaseWatcher,
    checkInventoryAtStartup,
    checkJobsAtStartup,
    githubApp,
  };
}

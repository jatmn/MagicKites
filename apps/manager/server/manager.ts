import { AnalyticsLive, liveAnalyticsBucket } from "./analytics-live.ts";
import { GitHubAuth, type SessionStore } from "../auth/github.ts";
import type { Capability } from "../auth/grants.ts";
import { defaultPodResourceCeiling, minimumPodResourceCeiling, type PodResourceCeiling } from "../../../packages/control/store/runner-resources.ts";
import { createFleetRoutes, type PoolSnapshot } from "../fleet/routes.ts";
import { missingPilotGates, type EngineDependencies } from "../../../packages/control/engine/engine.ts";
import { poolObservationFreshnessMs } from "../../../packages/control/loop/loop.ts";
import { bunnyDefaultRateCard } from "../../../packages/control/budget/usage.ts";
import { syncBuiltinRateCard } from "../../../packages/control/store/usage.ts";
import { readArchivedPools, readFleetCapacity } from "../../../packages/control/store/operations.ts";
import { readPoolControlFacts } from "../../../packages/control/store/activity.ts";
import { readPoolPolicySummaries } from "../../../packages/control/store/policy.ts";
import { listActiveRunnerApps } from "../../../packages/control/store/loop.ts";
import { SecretBox } from "../../../packages/control/engine/secrets.ts";
import {
  missingBunnyPermissions, probeBunnyPermissions,
  type BunnyPermissionCheck, type BunnyPermissionCheckId, type BunnyPermissionsReport,
} from "../../../packages/providers/bunny.ts";
import { createManagerApp, RateLimiter, type StaticAsset } from "./app.ts";
import type { ManagerConfig } from "./config.ts";
import { LeaseKeeper, type LeaseStore } from "./lease.ts";
import { createFleetReader, withFleetDeadline, type FleetSources } from "./observe.ts";
import { createOperationRoutes, type OperationRoutesOptions } from "./operations.ts";
import { OperationPump } from "./pump.ts";
import { queueWebhook } from "./queue-webhook.ts";
import { ControlLoop } from "./loop.ts";
import { createPolicyRoutes } from "./policies.ts";
import { createMetricsRoutes } from "./metrics.ts";
import { createStreamRoute } from "./stream.ts";
import { createUsageRoutes } from "./usage.ts";
import { createBudgetRoutes } from "./budgets.ts";
import { createTelemetryRoute, TelemetryStore } from "./telemetry.ts";
import { createActivityRoutes } from "./activity.ts";
import { createReleaseRoutes, ReleaseWatcher, type ReleaseSource } from "./releases.ts";
import { GitHubReleaseClient } from "../../../packages/providers/releases.ts";
import { providerFailure, type ProviderFailure } from "../../../packages/providers/http.ts";

export interface ManagerParts {
  config: Partial<Pick<ManagerConfig, "webhookSecret">> & Pick<ManagerConfig,
    "publicUrl" | "githubClientId" | "githubClientSecret" | "sessionKey" | "secretsKey" | "grants" |
    "writesEnabled" | "buildkiteOrg" | "verified"> &
    Partial<Pick<ManagerConfig,
      "releaseRepository" | "releaseChannel" | "managerRelease" | "releaseRegistryId" |
      "parallelStarts" | "trimIdleRunners" | "poolArchiveEnabled" |
      "sessionIdleTimeoutSeconds" | "sessionMaxLifetimeSeconds">>;
  store: SessionStore & LeaseStore & FleetSources["store"] & OperationRoutesOptions["store"];
  bunny: FleetSources["bunny"] & EngineDependencies["bunny"] & Pick<import("../../../packages/providers/bunny.ts").BunnyClient, "getCharts" | "getSummary" | "getLogs"> &
    Partial<Pick<import("../../../packages/providers/bunny.ts").BunnyClient, "listRegistries" | "listRegions" | "listImageRepositories" | "listImageTags" | "resolveImageDigest" | "getPodLimits">>;
  buildkite: FleetSources["buildkite"] & EngineDependencies["buildkite"] &
    Pick<import("../../../packages/providers/buildkite.ts").BuildkiteReadClient, "preflightAgentToken"> &
    Partial<Pick<import("../../../packages/providers/buildkite.ts").BuildkiteReadClient, "getQueueKey" | "getAgentJobs" | "listClusters" | "listQueues">>;
  bunnyWrite: EngineDependencies["bunnyWrite"];
  buildkiteWrite: EngineDependencies["buildkiteWrite"] &
    Partial<Pick<import("../../../packages/providers/buildkite.ts").BuildkiteWriteClient, "createQueueAgentToken">>;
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
}

/** Compose sign-in, the read-only fleet routes, the UI and the lease on one origin. */
export function createManager(parts: ManagerParts) {
  const { config } = parts;
  const auth = new GitHubAuth({
    publicUrl: config.publicUrl,
    clientId: config.githubClientId,
    clientSecret: config.githubClientSecret,
    sessionKey: config.sessionKey,
    grants: config.grants,
    sessions: parts.store,
    idleSeconds: config.sessionIdleTimeoutSeconds,
    maxSeconds: config.sessionMaxLifetimeSeconds,
    fetch: parts.githubFetch,
    now: parts.now,
  });
  const now = parts.now ?? Date.now;
  type BunnyPodLimits = Awaited<ReturnType<NonNullable<ManagerParts["bunny"]["getPodLimits"]>>>;
  let accountLimits: { expiresAt: number; result: Promise<void> } | undefined;
  const verifiedAccount: Partial<PodResourceCeiling> = {};
  const observedApp: Partial<PodResourceCeiling> = {};
  const podLimitAgeMs = 30_000;

  function rememberPodLimits(target: Partial<PodResourceCeiling>, values: BunnyPodLimits) {
    for (const key of ["cpuMillis", "memoryBytes"] as const) {
      const value = values[key];
      if (value !== null && Number.isSafeInteger(value) && value > 0) target[key] = value;
    }
  }

  async function readPodCeiling(fallback = defaultPodResourceCeiling): Promise<PodResourceCeiling> {
    if (parts.bunny.getPodLimits && (!accountLimits || accountLimits.expiresAt <= now())) {
      accountLimits = {
        expiresAt: now() + podLimitAgeMs,
        result: parts.bunny.getPodLimits(AbortSignal.timeout(1_500))
          .then((limits) => rememberPodLimits(verifiedAccount, limits), () => {}),
      };
    }
    await accountLimits?.result;
    return {
      cpuMillis: verifiedAccount.cpuMillis ?? observedApp.cpuMillis ?? fallback.cpuMillis,
      memoryBytes: verifiedAccount.memoryBytes ?? observedApp.memoryBytes ?? fallback.memoryBytes,
    };
  }
  // Runners' own reports, kept in memory for the container view only.
  const telemetry = new TelemetryStore(now);
  const analyticsLive = new AnalyticsLive();
  const lastRecordedPool = new Map<string, { stamp: string; current: PoolSnapshot["current"] }>();
  let lastAllPoolsSignature: string | null = null;
  // One fleet reader, so the dashboard and the alerts share provider observations.
  const observePools = createFleetReader({
    store: parts.store, buildkite: parts.buildkite, now: parts.now,
    bunny: { async getOverview(appId) {
      const overview = await parts.bunny.getOverview(appId);
      const { cpuCores, ramBytes } = overview.limits;
      rememberPodLimits(observedApp, { cpuMillis: cpuCores === null ? null : Math.floor(cpuCores * 1_000), memoryBytes: ramBytes });
      return overview;
    } },
    responseBudgetMs: parts.fleetResponseBudgetMs, log: parts.log,
  });
  const readPools: typeof observePools = async (scope) => {
    const poolScope = "allPools" in scope ? "*" : scope.poolIds;
    const [pools, facts, policySummaries] = await Promise.all([
      observePools(scope),
      readPoolControlFacts(parts.store, poolScope),
      readPoolPolicySummaries(parts.store, poolScope),
    ]);
    const time = now();
    const allPools = "allPools" in scope;
    const bucket = Math.floor(time / liveAnalyticsBucket) * liveAnalyticsBucket;
    let shouldRecord = false;
    const tokens: string[] = [];
    for (const pool of pools) {
      const stamp = pool.current && pool.lastObservedAt !== null ? `o:${pool.lastObservedAt}` : `u:${bucket}`;
      const previous = lastRecordedPool.get(pool.id);
      if (!previous || previous.stamp !== stamp || previous.current !== pool.current) shouldRecord = true;
      tokens.push(`${pool.id}=${stamp}`);
    }
    const allPoolsSignature = allPools ? (tokens.length ? tokens.join("\0") : `empty:${bucket}`) : null;
    if (allPools && allPoolsSignature !== lastAllPoolsSignature) shouldRecord = true;
    if (shouldRecord) {
      analyticsLive.record(pools, time, allPools);
      for (const pool of pools) {
        const stamp = pool.current && pool.lastObservedAt !== null ? `o:${pool.lastObservedAt}` : `u:${bucket}`;
        lastRecordedPool.set(pool.id, { stamp, current: pool.current });
      }
      if (allPools) lastAllPoolsSignature = allPoolsSignature;
    }
    return pools.map((pool) => {
      const { capacityTarget, ...control } = facts.get(pool.id) ?? {};
      const policySummary = policySummaries.get(pool.id);
      // A changed setting or a late control pass must not show a target for older inputs.
      const currentTarget = capacityTarget && capacityTarget.revision === pool.revision &&
        capacityTarget.observedAt <= time && time - capacityTarget.observedAt <= poolObservationFreshnessMs;
      return {
        ...pool,
        ...(policySummary ? {
          scalingMode: policySummary.scalingMode,
          effectiveOperatingMaximum: policySummary.effectiveOperatingMaximum,
        } : {}),
        ...(pool.power?.off ? { desired: 0 } : currentTarget ? {
          desired: capacityTarget.count, ...(capacityTarget.capped ? { capped: capacityTarget.capped } : {}),
        } : {}),
        ...(Object.keys(control).length ? { control } : {}),
      };
    });
  };
  const fleetRoutes = createFleetRoutes({
    readPodCeiling,
    reported: (podId) => telemetry.latest(podId),
    archived: (scope) => readArchivedPools(parts.store, scope),
    poolArchiveEnabled: config.poolArchiveEnabled,
    runnerActions: { writesEnabled: config.writesEnabled, missingRetirementChecks: missingPilotGates(config.verified) },
    async authorize(request) {
      // A store failure rejects here, and the fleet route answers 503.
      const principal = await auth.readPrincipal(request);
      // Grants come from the environment on every request, not from the session.
      const grant = principal && config.grants.summarize(principal.githubUserId);
      return principal && grant ? { githubUserId: principal.githubUserId, pools: grant.pools } : null;
    },
    readPools,
    readTargetLimit: async () => (await readFleetCapacity(parts.store)).fleetCeiling,
    log: parts.log,
  });
  // The dashboard gives each request nine seconds. Answer within seven:
  // provider waits shrink to what the session lookup and pool read left, and
  // if those two use it all, answer 503 so the dashboard retries. Shared
  // observations keep running for the next request.
  const fleetBudgetMs = parts.fleetBudgetMs ?? 7_000;
  const fleet = async (request: Request): Promise<Response> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { pathname } = new URL(request.url);
    const path = pathname === "/v1/fleet" || pathname === "/v1/pools" ? pathname
      : /^\/v1\/pools\/[^/]+$/.test(pathname) ? "/v1/pools/:id" : "other";
    const expired = new Promise<Response>((resolve) => {
      timer = setTimeout(() => {
        parts.log?.("fleet-unavailable", { level: "warn", path, reason: "budget-exceeded", budgetMs: fleetBudgetMs });
        resolve(Response.json({ error: "fleet-unavailable" }, {
          status: 503, headers: { "Retry-After": "5" },
        }));
      }, fleetBudgetMs);
    });
    try {
      return await Promise.race([withFleetDeadline(now() + fleetBudgetMs, () => fleetRoutes(request)), expired]);
    } finally {
      clearTimeout(timer);
    }
  };
  const lease = new LeaseKeeper({
    store: parts.store,
    holderId: parts.holderId,
    log: parts.log,
    onSchemaReady: async () => {
      try {
        const result = await syncBuiltinRateCard(parts.store, bunnyDefaultRateCard, now());
        if (result.status === "updated") {
          invalidateActivity();
          parts.log?.("default-rate-card-updated", { updatedAt: bunnyDefaultRateCard.updatedAt });
        }
      } catch (error) {
        parts.log?.("default-rate-card-sync-error", { level: "warn", error: error instanceof Error ? error.name : "unknown" });
      }
    },
  });
  const logoutReads = new RateLimiter(120, 60_000, parts.now);
  const secrets = new SecretBox(config.secretsKey);
  let invalidateActivity = () => {};
  let inventoryStartupFailure: ProviderFailure | null = null;
  let inventorySuccesses = 0;
  const bunnyRotationRunbookPath = "docs/managed-deployment.md#rotating-a-bunny-scoped-api-key";
  let bunnyPermissions: BunnyPermissionsReport | null = null;
  let permissionProbeInFlight: Promise<BunnyPermissionsReport> | null = null;
  const checkVersions: Record<BunnyPermissionCheckId, number> = {
    listApps: 0, getApp: 0, getCharts: 0, getSummary: 0,
  };

  function defaultPermissionChecks(): BunnyPermissionCheck[] {
    const detail = "Permission check has not run yet.";
    return [
      { id: "listApps", label: "List apps", permission: "Read", status: "skipped", detail },
      { id: "getApp", label: "Read app", permission: "Read", status: "skipped", detail },
      { id: "getCharts", label: "Metrics charts", permission: "Statistics", status: "skipped", detail },
      { id: "getSummary", label: "Cost summary", permission: "Statistics", status: "skipped", detail },
    ];
  }

  function logMissingBunnyPermissions(missing: readonly string[]) {
    if (missing.length === 0) return;
    parts.log?.("bunny-permissions-missing", {
      level: "warn",
      missing: missing.join(","),
      runbook: bunnyRotationRunbookPath,
      message: `Bunny API key is missing Magic Containers ${missing.join(", ")} permission. Rotate the scoped key: ${bunnyRotationRunbookPath}`,
    });
  }

  function updatePermissionFromLive(
    id: BunnyPermissionCheckId,
    update: Pick<BunnyPermissionCheck, "status" | "failure" | "detail">,
    appId?: string,
  ) {
    checkVersions[id]++;
    const hadStatisticsMissing = bunnyPermissions?.missingPermissions.includes("Statistics") ?? false;
    const prevMissing = bunnyPermissions?.missingPermissions.join(",") ?? "";
    const existingChecks = bunnyPermissions?.checks ?? defaultPermissionChecks();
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

  async function listInventory(signal?: AbortSignal) {
    const apps = await parts.bunny.listApps(signal);
    inventorySuccesses++;
    updatePermissionFromLive("listApps", { status: "ok" });
    if (inventoryStartupFailure !== null) {
      inventoryStartupFailure = null;
      invalidateActivity();
    }
    return apps;
  }
  const pump = new OperationPump({
    engine: {
      store: parts.store,
      lease: () => lease.lease,
      bunny: {
        listApps: listInventory,
        getApp: (appId) => parts.bunny.getApp(appId),
        getOverview: (appId) => parts.bunny.getOverview(appId),
      },
      bunnyWrite: parts.bunnyWrite,
      buildkite: parts.buildkite,
      buildkiteWrite: parts.buildkiteWrite,
      upgradeSmoke: parts.upgradeSmoke,
      openAgentToken: (poolId, sealed) => secrets.open(poolId, sealed),
      writesEnabled: config.writesEnabled,
      // Recheck the initiator's current grant before each new mutation.
      // The control loop acts on stored policy. A person's operation needs their current grant.
      authorized: (operation) => operation.initiatorType === "system" || (operation.initiatorType === "github" &&
        ((operation.target as { fleetPause?: boolean }).fleetPause !== true ||
          config.grants.allows(Number(operation.initiatorId), "pause-fleet", { kind: "installation" })) &&
        config.grants.allows(Number(operation.initiatorId), operation.kind as Capability, { kind: "pool", poolId: operation.poolId })),
      verified: config.verified,
      parallelStarts: config.parallelStarts,
      terminationGracePeriodSeconds: 60,
      telemetryUrl: new URL("/v1/telemetry", config.publicUrl).href,
      now,
      newId: () => crypto.randomUUID(),
    },
    // Hold off until the schema is ready, as well as holding the lease.
    holdsLease: () => lease.lease !== null && lease.schemaReady,
    log: parts.log,
  });
  const loop = new ControlLoop({
    loop: {
      store: parts.store, lease: () => lease.lease, buildkite: parts.buildkite, now, log: parts.log,
      trimIdleRunners: config.trimIdleRunners,
      writesEnabled: config.writesEnabled, verified: config.verified,
    },
    metrics: { store: parts.store, lease: () => lease.lease, bunny: parts.bunny, now },
    usage: { store: parts.store, lease: () => lease.lease, bunny: parts.bunny, now },
    analytics: parts.buildkite.getAgentJobs ? {
      store: parts.store, lease: () => lease.lease, now, log: parts.log,
      buildkite: { getAgentJobs: (agent, signal) => parts.buildkite.getAgentJobs!(agent, signal) },
    } : undefined,
    holdsLease: () => lease.lease !== null && lease.schemaReady,
    onSubmitted: () => pump.kick(),
    onStatisticsObservation: (observation) => {
      updatePermissionFromLive(
        observation.check,
        observation.status === "ok"
          ? { status: "ok" }
          : { status: "missing-permission", failure: observation.failure },
        observation.appId,
      );
    },
    log: parts.log,
  });
  const operations = createOperationRoutes({
    readPrincipal: (request) => auth.readPrincipal(request),
    grants: config.grants,
    store: parts.store,
    secrets,
    writesEnabled: config.writesEnabled,
    poolArchiveEnabled: config.poolArchiveEnabled,
    verified: config.verified,
    organization: config.buildkiteOrg,
    listApps: listInventory,
    readPodCeiling: () => readPodCeiling(minimumPodResourceCeiling),
    readBunnyPermissions: async ({ refresh, signal }) => {
      if (refresh) return runPermissionProbe({ signal });
      return bunnyPermissions;
    },
    poolSaveBudgetMs: parts.poolSaveBudgetMs,
    preflightAgentToken: parts.buildkite.preflightAgentToken.bind(parts.buildkite),
    queueKey: (clusterId, queueId, signal) => parts.buildkite.getQueueKey
      ? parts.buildkite.getQueueKey(clusterId, queueId, signal) : Promise.reject(new Error("queue-verification-unavailable")),
    setup: {
      releaseRegistryId: config.releaseRegistryId,
      listClusters: parts.buildkite.listClusters?.bind(parts.buildkite),
      listQueues: parts.buildkite.listQueues?.bind(parts.buildkite),
      listRegistries: parts.bunny.listRegistries?.bind(parts.bunny),
      listRegions: parts.bunny.listRegions?.bind(parts.bunny),
      listImageRepositories: parts.bunny.listImageRepositories?.bind(parts.bunny),
      listImageTags: parts.bunny.listImageTags?.bind(parts.bunny),
      resolveImageDigest: parts.bunny.resolveImageDigest?.bind(parts.bunny),
      createQueueAgentToken: parts.buildkiteWrite.createQueueAgentToken?.bind(parts.buildkiteWrite),
    },
    now,
    onSubmitted: () => { invalidateActivity(); pump.kick(); },
    onFleetCapacityChanged: () => { invalidateActivity(); loop.kick(); },
    onFleetStopped: () => { invalidateActivity(); loop.kick(); },
    onPoolPowerChanged: () => { invalidateActivity(); pump.kick(); loop.kick(); },
    log: parts.log,
  });
  const policies = createPolicyRoutes({
    readPrincipal: (request) => auth.readPrincipal(request),
    grants: config.grants,
    store: parts.store,
    now,
    onChanged: () => { invalidateActivity(); loop.kick(); },
  });
  const metrics = createMetricsRoutes({
    readPrincipal: (request) => auth.readPrincipal(request), grants: config.grants, store: parts.store, now, live: analyticsLive,
  });
  const usage = createUsageRoutes({
    readPrincipal: (request) => auth.readPrincipal(request), grants: config.grants, store: parts.store,
    verified: config.verified, now,
    onChanged: () => { invalidateActivity(); loop.kick(); },
  });
  const budgets = createBudgetRoutes({
    readPrincipal: (request) => auth.readPrincipal(request), grants: config.grants, store: parts.store, now,
    onChanged: () => { invalidateActivity(); loop.kick(); },
  });
  const releaseWatcher = new ReleaseWatcher({
    source: parts.releases ?? new GitHubReleaseClient({ repository: config.releaseRepository ?? "jatmn/MagicKites" }),
    channel: config.releaseChannel ?? "stable",
    now,
    log: parts.log,
  });
  async function runPermissionProbe(options: { isStartup?: boolean; signal?: AbortSignal } = {}): Promise<BunnyPermissionsReport> {
    if (!options.isStartup && permissionProbeInFlight) return permissionProbeInFlight;
    const probe = (async () => {
      const successesBeforeProbe = inventorySuccesses;
      const versionsBeforeProbe = { ...checkVersions };
      const preferredAppId = lease.schemaReady
        ? await listActiveRunnerApps(parts.store).then((apps) => apps[0]?.appId ?? null, () => null)
        : null;
      const report = await probeBunnyPermissions({
        listApps: (signal) => listInventory(signal),
        getApp: (appId, signal) => parts.bunny.getApp(appId, signal),
        getCharts: (appId, query, signal) => parts.bunny.getCharts(appId, query, signal),
        getSummary: (appId, signal) => parts.bunny.getSummary(appId, signal),
      }, { preferredAppId, now, signal: options.signal });

      const listCheck = report.checks.find((check) => check.id === "listApps");
      if (listCheck && listCheck.status !== "ok" && listCheck.failure) {
        if (inventorySuccesses === successesBeforeProbe) inventoryStartupFailure = listCheck.failure;
        if (options.isStartup) {
          parts.log?.("inventory-startup-failed", {
            level: "error", ...listCheck.failure,
            message: "Could not list Bunny apps. Check the Magic Containers read scope and wildcard app resource.",
          });
        }
      }

      const prevMissing = bunnyPermissions?.missingPermissions.join(",") ?? "";
      const existingById = new Map((bunnyPermissions?.checks ?? []).map((check) => [check.id, check]));
      const mergedChecks = report.checks.map((check) => {
        // Keep any newer live observation that occurred while this probe was in flight.
        if (checkVersions[check.id] !== versionsBeforeProbe[check.id] && existingById.has(check.id)) {
          return existingById.get(check.id)!;
        }
        checkVersions[check.id]++;
        return check;
      });
      const missing = missingBunnyPermissions(mergedChecks);
      const next: BunnyPermissionsReport = {
        checkedAt: report.checkedAt,
        probedAppId: report.probedAppId ?? bunnyPermissions?.probedAppId ?? null,
        checks: mergedChecks,
        missingPermissions: missing,
      };
      bunnyPermissions = next;
      if (!missing.includes("Statistics")) {
        loop.clearStatisticsForbidden();
      }
      if (missing.length > 0 && (options.isStartup || prevMissing !== missing.join(","))) {
        logMissingBunnyPermissions(missing);
      }
      invalidateActivity();
      return next;
    })();
    if (!options.isStartup) {
      permissionProbeInFlight = probe.finally(() => {
        if (permissionProbeInFlight === probe) permissionProbeInFlight = null;
      });
      return permissionProbeInFlight;
    }
    return probe;
  }

  async function checkInventoryAtStartup(): Promise<void> {
    await runPermissionProbe({ isStartup: true });
  }
  const activity = createActivityRoutes({
    readPrincipal: (request) => auth.readPrincipal(request), grants: config.grants, store: parts.store,
    readPools, bunny: parts.bunny, now, inventoryStartupFailure: () => inventoryStartupFailure,
    statisticsPermissionMissing: () => bunnyPermissions?.missingPermissions.includes("Statistics") ?? false,
    collectionFailures: () => loop.collectionFailures(),
  });
  invalidateActivity = activity.invalidate;
  const app = createManagerApp({
    publicUrl: config.publicUrl,
    auth: (request, peer) => auth.handle(request, () => {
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
    queueEvent: config.webhookSecret ? queueWebhook(config.webhookSecret, now, () => loop.wake()) : undefined,
    telemetry: createTelemetryRoute({
      store: parts.store, telemetry, now, log: parts.log,
      livePods: async (appId) => (await parts.bunny.getOverview(appId)).regions.flatMap(({ pods }) => pods.map(({ name }) => name)),
    }),
    activity,
    stream: createStreamRoute({
      fleet,
      activity,
      alerts: activity,
      async authorize(request) {
        try {
          const principal = await auth.readPrincipal(request);
          const grant = principal && config.grants.summarize(principal.githubUserId);
          if (!principal || !grant) {
            return Response.json({ error: "authentication-required" }, { status: 401, headers: { "Cache-Control": "private, no-store" } });
          }
          return null;
        } catch (error) {
          parts.log?.("fleet-unavailable", {
            level: "warn",
            path: "/v1/stream",
            reason: "authorize",
            error: error instanceof Error ? error.name : "unknown",
          });
          return Response.json({ error: "fleet-unavailable" }, { status: 503, headers: { "Cache-Control": "private, no-store" } });
        }
      },
      intervalMs: parts.streamIntervalMs,
      log: parts.log,
    }),
    releases: createReleaseRoutes({
      readPrincipal: (request) => auth.readPrincipal(request), grants: config.grants, store: parts.store,
      watcher: releaseWatcher, managerRelease: config.managerRelease ?? "dev", releaseRegistryId: config.releaseRegistryId, now,
      upgradeSmoke: parts.upgradeSmoke,
      onChanged: () => { invalidateActivity(); loop.kick(); },
    }),
    assets: parts.assets,
    ready: () => lease.schemaReady,
    limits: {
      login: new RateLimiter(30, 60_000, parts.now),
      denied: new RateLimiter(120, 60_000, parts.now),
    },
  });
  return { app, lease, pump, loop, releaseWatcher, checkInventoryAtStartup };
}

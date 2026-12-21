import { leaseGuard, type BatchRow, type BatchRunner } from "./batch";
import {
  runnerRegionSql,
  runnerQueue,
  startupReadback,
  type RunnerQueue,
  type LeaseIdentity,
  type RoutingBackendId,
} from "./contracts";
import {
  occupyingStates,
  runnerCapacitySql,
  type RegistrationTimeout,
} from "./operations";
import type { AnalyticsRunnerSample } from "./analytics-collection.ts";
import { fleetStopPredicate } from "./policy.ts";
import {
  deriveSizeLabel,
  parseStoredRunnerResources,
  type PoolRunnerResources,
  type StoredRunnerLimits,
} from "./runner-resources.ts";

const occupying = occupyingStates.map((state) => `'${state}'`).join(", ");
const latestPolicy = (column: string, kind: string, id: string) => `
  (SELECT ${column} FROM capacity_policy WHERE scope_kind = '${kind}' AND scope_id = ${id}
   ORDER BY revision DESC LIMIT 1)`;

export interface LoopRunner extends RunnerQueue {
  runnerId: string;
  plannedName: string;
  region: string | null;
  appId: string | null;
  state: string;
  /** The image digest the runner was created from. */
  releaseDigest: string;
  telemetryUrl?: string | null;
  legacyTelemetry?: boolean;
  supervised?: boolean;
  supervisorExpired?: boolean;
  supervisorRestartAt?: number | null;
  releaseVersion: string | null;
  sizeLabel: string | null;
  /** The pool's runner setup revision the runner was created from. */
  configRevision: number;
  sidecarPins?: StoredRunnerLimits["sidecarPins"];
  /** Number of runner containers inside each pod of this app (1 for single-runner apps). */
  containersPerPod: number;
  /** Number of pod replicas for this app (1 for single-replica apps). */
  replicas: number;
  /** 1-based planned app index recorded when provisioned by the packing planner, if any. */
  packingAppIndex: number | null;
  /** Planned app role recorded when provisioned by the packing planner, if any. */
  packingRole: "primary" | "remainder" | null;
  registrationTimeout: RegistrationTimeout | null;
  abandonedScale?: boolean;
  powerDrainRetryAt: number | null;
  /** The runner's activity row, if the loop has observed it. */
  activity: {
    generation: number;
    activeJobId: string | null;
    lastJobId: string | null;
    refreshOperationId: string | null;
    lastFinishedAt: number | null;
    refreshedGeneration: number | null;
  } | null;
}

export interface LoopPool {
  routingBackend: RoutingBackendId;
  poolId: string;
  revision: number;
  clusterId: string;
  queueId: string;
  queueKey: string;
  sharedQueue: boolean;
  region: string;
  desiredVersion: string;
  scheduleJson: string | null;
  override: {
    kind: "open" | "stop";
    count: number | null;
    until: number | null;
  } | null;
  fleetStop: boolean;
  powerOff: boolean;
  scalingJson: string | null;
  poolCeiling: number | null;
  operatingMaximum: number | null;
  policyRevision: number;
  /** The last persisted observePool result. */
  activityJson: string | null;
  /** The pool's current release digest; runners on another one are upgraded by replacement. */
  imageDigest: string | null;
  /** The current runner setup revision; runners created from an earlier one are replaced once idle. */
  configRevision: number;
  /** Configured runner resource limits, overrides, and optional maxRunnersPerPod packing cap. */
  runnerResources?: PoolRunnerResources;
  /** Configured extra container names, resource shares, and pinned digests (never secrets), for packing, drift & sidecar health checks. */
  extraContainers?: Array<{
    name: string;
    cpuMillis?: number;
    memoryMiB?: number;
    image: { digest: string };
  }>;
  /** Upgrades may retire a runner before its successor exists when there is no room for one more. */
  reducedCapacityUpgrade: boolean;
  /** An unfinished capacity operation, or one with an unresolved effect, holds the pool. */
  activeCapacityOperation: {
    id: string;
    kind: string;
    target: string;
    initiatorType: string;
    finished: boolean;
    startupReadback: boolean;
    step: string | null;
    rollbackDigest: string | null;
  } | null;
  shutdownRecovery: { idle: string | null; busy: string | null };
  runners: LoopRunner[];
}

export interface LoopState {
  fleetCeiling: number | null;
  fleetOccupied: number;
  pools: LoopPool[];
}

function int(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new Error("Invalid stored integer");
  return value;
}
const optionalInt = (value: unknown) =>
  value === null || value === undefined ? null : int(value);
const optionalText = (value: unknown) =>
  typeof value === "string" ? value : null;

/** Everything one control-loop pass reads, from one consistent snapshot. */
export async function loadLoopState(store: BatchRunner): Promise<LoopState> {
  const [fleet, pools, runners] = await store.runBatch([
    {
      sql: `SELECT ${latestPolicy("admin_ceiling", "fleet", "'*'")} AS fleetCeiling,
        coalesce((SELECT sum(${runnerCapacitySql}) FROM runners WHERE deleted_at IS NULL AND state IN (${occupying})), 0) AS fleetOccupied`,
    },
    {
      sql: `SELECT pools.pool_id AS poolId, pools.routing_backend AS routingBackend, pools.revision, cluster_id AS clusterId, queue_id AS queueId, queue_key AS queueKey, region,
          count(*) OVER (PARTITION BY cluster_id COLLATE NOCASE, queue_id COLLATE NOCASE) AS queueUsers,
          desired_version AS desiredVersion, schedule_json AS scheduleJson, override_kind AS overrideKind, override_count AS overrideCount,
          override_until AS overrideUntil, (${fleetStopPredicate}) AS fleetStop, power_off AS powerOff,
          ${latestPolicy("scaling_json", "pool", "pools.pool_id")} AS scalingJson,
          ${latestPolicy("admin_ceiling", "pool", "pools.pool_id")} AS poolCeiling,
          ${latestPolicy("operating_maximum", "pool", "pools.pool_id")} AS operatingMaximum,
          coalesce(${latestPolicy("revision", "pool", "pools.pool_id")}, 0) AS policyRevision,
          pool_activity.snapshot_json AS activityJson, pools.image_digest AS imageDigest,
          pools.config_revision AS configRevision,
          pools.runner_resources_json AS runnerResourcesJson,
          pools.extra_containers_json AS extraContainersJson,
          coalesce((SELECT reduced_capacity FROM pool_releases WHERE pool_releases.pool_id = pools.pool_id
            ORDER BY revision DESC LIMIT 1), 0) AS reducedCapacity,
          active.id AS activeId, active.kind AS activeKind, active.target_json AS activeTarget,
          active.initiator_type AS activeInitiator, active.finished_at AS activeFinishedAt,
          json_extract(active.progress_json, '$.step') AS activeStep,
          json_extract(active.progress_json, '$.rollbackDigest') AS activeRollbackDigest,
          ${startupReadback("active")} AS startupReadback,
          (SELECT recovery.id FROM runners AS candidate JOIN operations AS recovery USING (runner_id)
            WHERE candidate.pool_id = pools.pool_id AND candidate.deleted_at IS NULL
            AND recovery.reason IN ('budget-shutdown-recovery', 'fleet-stop-recovery')
            AND (recovery.finished_at IS NULL OR recovery.provider_effect_uncertain = 1)
            AND json_extract(recovery.target_json, '$.recoveryLane') IS 'idle' LIMIT 1) AS idleRecovery,
          (SELECT recovery.id FROM runners AS candidate JOIN operations AS recovery USING (runner_id)
            WHERE candidate.pool_id = pools.pool_id AND candidate.deleted_at IS NULL
            AND recovery.reason IN ('budget-shutdown-recovery', 'fleet-stop-recovery')
            AND (recovery.finished_at IS NULL OR recovery.provider_effect_uncertain = 1)
            AND json_extract(recovery.target_json, '$.recoveryLane') IS NOT 'idle' LIMIT 1) AS busyRecovery
        FROM pools LEFT JOIN pool_activity ON pool_activity.pool_id = pools.pool_id
          LEFT JOIN operations AS active ON active.pool_id = pools.pool_id AND active.affects_capacity = 1
            AND (active.finished_at IS NULL OR active.provider_effect_uncertain = 1)
        WHERE pools.archived_at IS NULL
        ORDER BY pools.pool_id`,
    },
    {
      sql: `SELECT runners.pool_id AS poolId, runners.runner_id AS runnerId, runners.planned_name AS plannedName, app_id AS appId, state,
          ${runnerRegionSql("runners")} AS region,
          release_digest AS releaseDigest, release_version AS releaseVersion, registration_timeout AS registrationTimeout,
          supervised, telemetry_url AS telemetryUrl, telemetry_url IS NULL AND telemetry_token_hash IS NOT NULL AS legacyTelemetry,
          EXISTS (SELECT 1 FROM runner_credentials c WHERE c.runner_id = runners.runner_id
            AND c.revoked_at IS NULL AND c.expires_at <= {{now}}) AS supervisorExpired,
          (SELECT c.restart_at FROM runner_credentials c WHERE c.runner_id = runners.runner_id
            AND c.revoked_at IS NULL AND c.restart_at <= {{now}} - 60000) AS supervisorRestartAt,
          power_drain_retry_at AS powerDrainRetryAt, size_label AS sizeLabel, resource_limits_json AS resourceLimitsJson,
          runners.config_revision AS configRevision, previous_queue_json AS previousQueueJson,
          state = 'starting' AND EXISTS (
            SELECT 1 FROM operations o WHERE o.id = substr(runners.create_request_key, 1, instr(runners.create_request_key, ':') - 1)
              AND o.pool_id = runners.pool_id AND o.kind = 'scale' AND o.finished_at IS NOT NULL
          ) AS abandonedScale,
          runner_activity.generation, runner_activity.active_job_id AS activeJobId,
          runner_activity.last_job_id AS lastJobId, runner_activity.refresh_operation_id AS refreshOperationId,
          runner_activity.last_finished_at AS lastFinishedAt,
          runner_activity.refreshed_generation AS refreshedGeneration
        FROM runners LEFT JOIN runner_activity ON runner_activity.runner_id = runners.runner_id
        WHERE runners.deleted_at IS NULL AND runners.state IN (${occupying})
        ORDER BY runners.pool_id, runners.slot`,
    },
  ]);
  const byPool = new Map<string, LoopRunner[]>();
  for (const row of runners!) {
    const list = byPool.get(String(row.poolId)) ?? [];
    const parsedLimits =
      typeof row.resourceLimitsJson === "string"
        ? (JSON.parse(row.resourceLimitsJson) as StoredRunnerLimits)
        : null;
    const containersPerPod =
      typeof parsedLimits?.containersPerPod === "number" &&
      Number.isSafeInteger(parsedLimits.containersPerPod) &&
      parsedLimits.containersPerPod >= 1
        ? parsedLimits.containersPerPod
        : 1;
    const replicas =
      typeof parsedLimits?.replicas === "number" &&
      Number.isSafeInteger(parsedLimits.replicas) &&
      parsedLimits.replicas >= 1
        ? parsedLimits.replicas
        : 1;
    const packingAppIndex =
      typeof parsedLimits?.packingAppIndex === "number" &&
      Number.isSafeInteger(parsedLimits.packingAppIndex) &&
      parsedLimits.packingAppIndex >= 1
        ? parsedLimits.packingAppIndex
        : null;
    const packingRole =
      parsedLimits?.packingRole === "primary" ||
      parsedLimits?.packingRole === "remainder"
        ? parsedLimits.packingRole
        : null;
    list.push({
      ...runnerQueue(row.previousQueueJson),
      runnerId: String(row.runnerId),
      plannedName: String(row.plannedName),
      region: optionalText(row.region),
      appId: optionalText(row.appId),
      state: String(row.state),
      releaseDigest: String(row.releaseDigest),
      telemetryUrl: optionalText(row.telemetryUrl),
      legacyTelemetry: int(row.legacyTelemetry) === 1,
      supervised: row.supervised === 1,
      supervisorExpired: int(row.supervisorExpired) === 1,
      supervisorRestartAt: optionalInt(row.supervisorRestartAt),
      releaseVersion: optionalText(row.releaseVersion),
      sizeLabel:
        optionalText(row.sizeLabel) ??
        (parsedLimits ? deriveSizeLabel(parsedLimits) : null),
      configRevision: int(row.configRevision),
      ...(parsedLimits?.sidecarPins
        ? { sidecarPins: parsedLimits.sidecarPins }
        : {}),
      containersPerPod,
      replicas,
      packingAppIndex,
      packingRole,
      registrationTimeout:
        row.registrationTimeout === "scale" ||
        row.registrationTimeout === "upgrade"
          ? row.registrationTimeout
          : null,
      powerDrainRetryAt: optionalInt(row.powerDrainRetryAt),
      abandonedScale: row.abandonedScale === 1,
      activity:
        row.generation === null || row.generation === undefined
          ? null
          : {
              generation: int(row.generation),
              activeJobId: optionalText(row.activeJobId),
              lastJobId: optionalText(row.lastJobId),
              refreshOperationId: optionalText(row.refreshOperationId),
              lastFinishedAt: optionalInt(row.lastFinishedAt),
              refreshedGeneration: optionalInt(row.refreshedGeneration),
            },
    });
    byPool.set(String(row.poolId), list);
  }
  return {
    fleetCeiling: optionalInt(fleet![0]!.fleetCeiling),
    fleetOccupied: int(fleet![0]!.fleetOccupied),
    pools: pools!.map((row: BatchRow) => ({
      poolId: String(row.poolId),
      routingBackend: row.routingBackend as RoutingBackendId,
      revision: int(row.revision),
      clusterId: String(row.clusterId ?? ""),
      queueId: String(row.queueId ?? row.poolId),
      queueKey: String(row.queueKey ?? row.poolId),
      sharedQueue: row.queueId !== null && int(row.queueUsers) > 1,
      region: String(row.region),
      desiredVersion: String(row.desiredVersion),
      scheduleJson: optionalText(row.scheduleJson),
      override:
        row.overrideKind === "open" || row.overrideKind === "stop"
          ? {
              kind: row.overrideKind,
              count: optionalInt(row.overrideCount),
              until: optionalInt(row.overrideUntil),
            }
          : null,
      fleetStop: Number(row.fleetStop) === 1,
      powerOff: row.powerOff === 1,
      scalingJson: optionalText(row.scalingJson),
      poolCeiling: optionalInt(row.poolCeiling),
      operatingMaximum: optionalInt(row.operatingMaximum),
      policyRevision: int(row.policyRevision),
      activityJson: optionalText(row.activityJson),
      imageDigest: optionalText(row.imageDigest),
      configRevision: int(row.configRevision),
      ...(typeof row.runnerResourcesJson === "string"
        ? {
            runnerResources: parseStoredRunnerResources(
              row.runnerResourcesJson,
            ),
          }
        : {}),
      ...(typeof row.extraContainersJson === "string"
        ? {
            extraContainers: (
              JSON.parse(row.extraContainersJson) as Array<{
                name: string;
                cpuMillis?: number;
                memoryMiB?: number;
                image: { digest: string };
              }>
            ).map(({ name, cpuMillis, memoryMiB, image }) => ({
              name,
              ...(typeof cpuMillis === "number" ? { cpuMillis } : {}),
              ...(typeof memoryMiB === "number" ? { memoryMiB } : {}),
              image: { digest: image.digest },
            })),
          }
        : {}),
      reducedCapacityUpgrade: int(row.reducedCapacity) === 1,
      activeCapacityOperation:
        typeof row.activeId === "string"
          ? {
              id: row.activeId,
              kind: String(row.activeKind),
              target: String(row.activeTarget),
              initiatorType: String(row.activeInitiator),
              finished: row.activeFinishedAt !== null,
              step: optionalText(row.activeStep),
              rollbackDigest: optionalText(row.activeRollbackDigest),
              startupReadback: Number(row.startupReadback) === 1,
            }
          : null,
      shutdownRecovery: {
        idle: optionalText(row.idleRecovery),
        busy: optionalText(row.busyRecovery),
      },
      runners: byPool.get(String(row.poolId)) ?? [],
    })),
  };
}

export interface ActiveRunnerApp {
  poolId: string;
  runnerId: string;
  appId: string;
  state: string;
}

/** Lightweight listing of active runners with a Bunny app across non-archived pools. */
export async function listActiveRunnerApps(
  store: BatchRunner,
): Promise<ActiveRunnerApp[]> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT runners.pool_id AS poolId, runners.runner_id AS runnerId, runners.app_id AS appId, runners.state
      FROM runners JOIN pools ON pools.pool_id = runners.pool_id
      WHERE pools.archived_at IS NULL AND runners.deleted_at IS NULL
        AND runners.app_id IS NOT NULL AND runners.state IN (${occupying})
      ORDER BY runners.pool_id, runners.slot`,
    },
  ]);
  return rows!.map((row) => ({
    poolId: String(row.poolId),
    runnerId: String(row.runnerId),
    appId: String(row.appId),
    state: String(row.state),
  }));
}

export interface RunnerActivityUpdate {
  runnerId: string;
  generation: number;
  activeJobId: string | null;
  lastJobId: string | null;
  lastFinishedAt: number | null;
  refreshedGeneration: number | null;
  refreshOperationId: string | null;
}

/** Persist one pool's observation, its runners' activity and the pass heartbeat under the fence. */
export async function recordObservation(
  store: BatchRunner,
  lease: LeaseIdentity,
  observation: {
    poolId: string;
    activity: {
      generation: number;
      state: string;
      observedAt: number;
      idleSince: number | null;
    };
    runners: readonly RunnerActivityUpdate[];
    analytics?: { region: string; runners: readonly AnalyticsRunnerSample[] };
    abandonedBefore?: number;
    recoveredRegistrations?: readonly { runnerId: string; appId: string }[];
  } & (
    | { snapshot: Record<string, unknown>; snapshotJson?: never }
    | { snapshotJson: string; snapshot?: never }
  ),
): Promise<void> {
  const { activity, analytics } = observation;
  const analyticsAgents = analytics
    ? analytics.runners.flatMap(({ runnerId, region, agent, sizeLabel }) =>
        agent
          ? [
              {
                runnerId,
                region: region ?? analytics.region,
                agent,
                ...(sizeLabel ? { sizeLabel } : {}),
              },
            ]
          : [],
      )
    : undefined;
  const allRunnersLabelled =
    analytics !== undefined &&
    analytics.runners.length > 0 &&
    analytics.runners.every(
      ({ sizeLabel }) => typeof sizeLabel === "string" && sizeLabel.length > 0,
    );
  const distinctSampleSizes = allRunnersLabelled
    ? [
        ...new Set(
          analytics.runners.map(({ sizeLabel }) => sizeLabel as string),
        ),
      ]
    : [];
  const sampleSizeLabel =
    distinctSampleSizes.length === 1 ? distinctSampleSizes[0]! : null;
  const snapshot =
    observation.snapshot !== undefined
      ? JSON.stringify(
          analyticsAgents
            ? { ...observation.snapshot, analyticsAgents }
            : observation.snapshot,
        )
      : analyticsAgents
        ? JSON.stringify({
            ...JSON.parse(observation.snapshotJson),
            analyticsAgents,
          })
        : observation.snapshotJson;
  await store.runBatch([
    leaseGuard(lease),
    {
      sql: `INSERT INTO pool_activity (pool_id, generation, state, observed_at, idle_since, snapshot_json)
        VALUES ($poolId, $generation, $state, $observedAt, $idleSince, $snapshot)
        ON CONFLICT (pool_id) DO UPDATE SET generation = excluded.generation, state = excluded.state,
          observed_at = excluded.observed_at, idle_since = excluded.idle_since, snapshot_json = excluded.snapshot_json`,
      args: {
        $poolId: observation.poolId,
        $generation: activity.generation,
        $state: activity.state,
        $observedAt: activity.observedAt,
        $idleSince: activity.idleSince,
        $snapshot: snapshot,
      },
    },
    ...(analytics
      ? [
          {
            sql: `INSERT INTO analytics_samples (pool_id, slot, observed_at, region, runners_json, size_label)
        VALUES ($poolId, $at / 300000 * 300000, $at, $region, $runners, $sizeLabel)
        ON CONFLICT (pool_id, slot) DO UPDATE SET observed_at = excluded.observed_at,
          region = excluded.region, runners_json = excluded.runners_json, size_label = excluded.size_label
        WHERE excluded.observed_at >= analytics_samples.observed_at`,
            args: {
              $poolId: observation.poolId,
              $at: activity.observedAt,
              $region: analytics.region,
              $sizeLabel: sampleSizeLabel,
              $runners: JSON.stringify(
                analytics.runners.map(
                  ({
                    runnerId,
                    activity,
                    region,
                    agent,
                    state,
                    sizeLabel,
                  }) => ({
                    runnerId,
                    activity,
                    region,
                    agentId: agent?.id,
                    state,
                    ...(sizeLabel ? { sizeLabel } : {}),
                  }),
                ),
              ),
            },
          },
        ]
      : []),
    // A confirmed destination removal can race a late registration. Keep the
    // app out of ready capacity until the operator's request is settled.
    ...(observation.recoveredRegistrations ?? []).map(
      ({ runnerId, appId }) => ({
        sql: `UPDATE runners SET state = 'ready', registration_timeout = NULL
        WHERE pool_id = $poolId AND runner_id = $runnerId AND app_id = $appId
          AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.runner_id = runners.runner_id
            AND o.kind = 'retire-runner' AND (o.finished_at IS NULL OR o.provider_effect_uncertain = 1)
            AND json_extract(o.target_json, '$.removeFailedQueueSuccessor') = 1)
          AND state = 'starting' AND (registration_timeout = 'scale' OR
            (registration_timeout IS NULL AND EXISTS (
              SELECT 1 FROM operations o WHERE o.id || ':' || runners.slot = runners.create_request_key
                AND o.pool_id = runners.pool_id AND o.kind = 'scale' AND o.finished_at IS NOT NULL
            )))`,
        args: {
          $poolId: observation.poolId,
          $runnerId: runnerId,
          $appId: appId,
        },
      }),
    ),
    // A later rejection or a sibling timeout may end a scale with several apps
    // still starting. Keep their own deadlines and the normal late recovery path.
    ...(observation.abandonedBefore === undefined
      ? []
      : [
          {
            sql: `UPDATE runners SET registration_timeout = 'scale'
        WHERE pool_id = $poolId AND state = 'starting' AND registration_timeout IS NULL
          AND coalesce(app_acknowledged_at, created_at) <= $before AND EXISTS (
            SELECT 1 FROM operations o WHERE o.id || ':' || runners.slot = runners.create_request_key
              AND o.pool_id = runners.pool_id AND o.kind = 'scale' AND o.finished_at IS NOT NULL)`,
            args: {
              $poolId: observation.poolId,
              $before: observation.abandonedBefore,
            },
          },
        ]),
    ...observation.runners.map((runner) => ({
      sql: `INSERT INTO runner_activity (runner_id, generation, active_job_id, last_job_id, last_finished_at,
          refreshed_generation, refresh_operation_id, observed_at)
        VALUES ($runnerId, $generation, $activeJobId, $lastJobId, $lastFinishedAt, $refreshed, $refreshOperation, $observedAt)
        ON CONFLICT (runner_id) DO UPDATE SET generation = excluded.generation, active_job_id = excluded.active_job_id,
          last_job_id = excluded.last_job_id, last_finished_at = excluded.last_finished_at,
          refreshed_generation = excluded.refreshed_generation, refresh_operation_id = excluded.refresh_operation_id,
          observed_at = excluded.observed_at`,
      args: {
        $runnerId: runner.runnerId,
        $generation: runner.generation,
        $activeJobId: runner.activeJobId,
        $lastJobId: runner.lastJobId,
        $lastFinishedAt: runner.lastFinishedAt,
        $refreshed: runner.refreshedGeneration,
        $refreshOperation: runner.refreshOperationId,
        $observedAt: activity.observedAt,
      },
    })),
  ]);
}

/** The latest attempt for a control-loop intent, so a pass doesn't repeat one too soon. */
export async function lastIntentAttempt(
  store: BatchRunner,
  poolId: string,
  intentId: string,
  reason?: string,
) {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT id, phase, finished_at AS finishedAt, provider_effect_uncertain AS uncertain,
        (SELECT count(*) FROM operations WHERE pool_id = $poolId AND intent_id = $intent
          AND ($reason IS NULL OR reason = $reason)) AS attempts
      FROM operations WHERE pool_id = $poolId AND intent_id = $intent
        AND ($reason IS NULL OR reason = $reason)
      ORDER BY rowid DESC LIMIT 1`,
      args: { $poolId: poolId, $intent: intentId, $reason: reason ?? null },
    },
  ]);
  const row = rows![0];
  return row
    ? {
        id: String(row.id),
        phase: String(row.phase),
        finishedAt: optionalInt(row.finishedAt),
        attempts: int(row.attempts),
      }
    : null;
}

/** Whether the most recent recovery attempts were all idle retries with unreadable identities. */
export async function idleRecoveryRetriesExhausted(
  store: BatchRunner,
  poolId: string,
  limit: number,
): Promise<boolean> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT count(*) AS failures FROM (
      SELECT target_json, error_code FROM operations
      WHERE pool_id = $poolId AND reason = 'budget-shutdown-recovery' ORDER BY rowid DESC LIMIT $limit
    ) WHERE json_extract(target_json, '$.idleRetry') = 1 AND error_code = 'retirement-identity-unknown'`,
      args: { $poolId: poolId, $limit: limit },
    },
  ]);
  return int(rows![0]!.failures) === limit;
}

/**
 * The pool's recent control-loop operations, newest first, so a pass can back
 * off after repeated deferrals whatever their intent. Superseded operations
 * wound down because the target moved, so they don't count.
 */
export async function recentSystemAttempts(
  store: BatchRunner,
  poolId: string,
  limit = 8,
) {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT id, phase, finished_at AS finishedAt, reason FROM operations
      WHERE pool_id = $poolId AND initiator_type = 'system' AND reason <> 'superseded' ORDER BY rowid DESC LIMIT $limit`,
      args: { $poolId: poolId, $limit: limit },
    },
  ]);
  return rows!.map((row) => ({
    id: String(row.id),
    phase: String(row.phase),
    finishedAt: optionalInt(row.finishedAt),
    reason: String(row.reason),
  }));
}

/** Whether the pool's latest runner setup rollout toward this revision ended needing attention. */
export async function configRolloutNeedsAttention(
  store: BatchRunner,
  poolId: string,
  configRevision: number,
): Promise<boolean> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT phase FROM operations WHERE pool_id = $poolId AND reason = 'config-rollout'
        AND json_extract(target_json, '$.configRevision') = $revision ORDER BY rowid DESC LIMIT 1`,
      args: { $poolId: poolId, $revision: configRevision },
    },
  ]);
  return rows?.[0]?.phase === "needs_attention";
}

/**
 * Bring a control-loop operation's deadline forward to now, so the engine
 * winds it down at its next step: it finishes an in-flight create or
 * retirement safely and starts nothing new. Only unfinished system
 * operations are superseded; a person's request runs as asked.
 */
export async function supersedeOperation(
  store: BatchRunner,
  lease: LeaseIdentity,
  operationId: string,
  now: number,
): Promise<void> {
  await store.runBatch([
    leaseGuard(lease),
    {
      // The reason marks a deliberate supersession, which doesn't count toward retry backoff.
      sql: `UPDATE operations SET deadline = min(deadline, $now), next_at = min(next_at, $now), reason = 'superseded'
        WHERE id = $id AND finished_at IS NULL AND initiator_type = 'system'`,
      args: { $id: operationId, $now: now },
    },
  ]);
}

/** Record that a pass ran. The dashboard shows the heartbeat's age. */
export async function recordHeartbeat(
  store: BatchRunner,
  lease: LeaseIdentity,
  now: number,
): Promise<void> {
  await store.runBatch([
    leaseGuard(lease),
    {
      sql: "UPDATE manager_lease SET last_heartbeat_at = $now WHERE id = 1",
      args: { $now: now },
    },
  ]);
}

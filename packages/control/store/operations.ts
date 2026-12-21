import {
  guard,
  GuardFailedError,
  leaseGuard,
  type BatchRow,
  type BatchRunner,
  type BatchStatement,
} from "./batch";
import { issueRunnerCredential } from "./runner-credentials.ts";
import {
  additionalRegionsFromJson,
  failedQueueSuccessorSql,
  runnerRegionSql,
  runnerQueue,
  type RunnerQueue,
  type LeaseIdentity,
  type RoutingBackendId,
} from "./contracts";
import type { BuildkitePoolQueue } from "../../providers/buildkite.ts";
import {
  deriveSizeLabel,
  parseStoredRunnerResources,
  redactExtraContainers,
  redactRemoteBuilder,
  runnerCapacityFromLimits,
  type PoolExtraContainer,
  type PoolRemoteBuilder,
  type PoolRunnerResources,
  type PoolVolume,
  type StoredRunnerLimits,
} from "./runner-resources.ts";
import {
  fleetForceStopReason,
  fleetStopPredicate,
  poolPowerStatements,
  queueAssignmentGuard,
} from "./policy.ts";
import {
  confirmAfterMs,
  missingAppRevision,
  rewindPodRollups,
} from "./metrics.ts";
import type { ProviderFailure } from "../../providers/http.ts";

/** Runner states that occupy capacity, from creation intent until deletion is confirmed. */
export const occupyingStates = [
  "creating",
  "starting",
  "ready",
  "draining",
  "deleting",
] as const;
const occupying = occupyingStates.map((state) => `'${state}'`).join(", ");
/** Number of Buildkite runner agents represented by one `runners` row (1 for single-runner apps, containersPerPod * replicas for packed apps). */
export const runnerCapacitySql =
  "coalesce(CAST(json_extract(resource_limits_json, '$.containersPerPod') AS INTEGER), 1) * coalesce(CAST(json_extract(resource_limits_json, '$.replicas') AS INTEGER), 1)";

const stoppedPool = `EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND ${fleetStopPredicate})`;
const poweredOffPool =
  "EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND power_off = 1)";
const pendingStep = `(finished_at IS NULL OR provider_effect_uncertain = 1
  OR json_extract(progress_json, '$.pausedForShutdown') = 1
  OR json_extract(progress_json, '$.parkedForPinChange') = 1)`;

/** Called before changing a runner's state, in the same fenced transaction. */
function invalidateMissingRunnerMetrics(
  now: number,
  runnerPredicate: string,
  args: NonNullable<BatchStatement["args"]>,
): BatchStatement[] {
  const runner = `SELECT runner_id FROM runners WHERE ${runnerPredicate}`;
  return [
    ...rewindPodRollups(
      now,
      `FROM pods WHERE runner_id IN (${runner})
      AND last_seen_at + $confirm >= coalesce((
        SELECT position FROM metric_watermarks WHERE name = 'collected:' || app_id
      ), 0)`,
      { ...args, $confirm: confirmAfterMs },
    ),
    {
      sql: `INSERT INTO metric_watermarks (name, position)
        SELECT $revision, 1 WHERE EXISTS (${runner})
        ON CONFLICT (name) DO UPDATE SET position = position + 1`,
      args: { ...args, $revision: missingAppRevision },
    },
  ];
}

/**
 * Stamp `released_at` on reservations already covered by rolled-up budget usage
 * so they exit the `capacity_reservations_open` partial index. Uncovered
 * reservations remain open until measured usage and the five-minute roll-up
 * watermark both catch up.
 */
function releaseCoveredReservations(
  now: number,
  scopePredicate: string,
  args: NonNullable<BatchStatement["args"]>,
): BatchStatement {
  return {
    sql: `UPDATE capacity_reservations SET released_at = max(reserved_at, $now)
      WHERE released_at IS NULL AND (${scopePredicate})
        AND covered_until <= coalesce((SELECT json_extract(usage_json, '$.coveredThroughMs') FROM budget_state
          WHERE scope_kind = capacity_reservations.scope_kind AND scope_id = capacity_reservations.scope_id), 0)
        AND covered_until <= coalesce((SELECT position FROM metric_watermarks WHERE name = 'rollup:five-minute'), -1)`,
    args: { ...args, $now: now },
  };
}

/** Record a confirmed absence if the same app is still available for reconciliation. */
export async function markRunnerAppMissing(
  store: BatchRunner,
  lease: LeaseIdentity,
  runnerId: string,
  appId: string,
  now: number,
): Promise<void> {
  const runner =
    "runner_id = $runnerId AND app_id = $appId AND state IN ('creating', 'starting', 'ready')";
  const args = { $runnerId: runnerId, $appId: appId };
  await store.runBatch([
    leaseGuard(lease),
    ...invalidateMissingRunnerMetrics(now, runner, args),
    {
      sql: `UPDATE runners SET state = 'deleted', deleted_at = $now, app_missing = 1, registration_timeout = NULL
        WHERE ${runner}`,
      args: { ...args, $now: now },
    },
  ]);
}

export type OperationPhase =
  | "inspect"
  | "drain"
  | "apply"
  | "verify"
  | "release"
  | "done"
  | "deferred"
  | "needs_attention";

export interface EnginePool {
  routingBackend: RoutingBackendId;
  poolId: string;
  revision: number;
  clusterId: string;
  queueId: string;
  queueKey: string;
  region: string;
  additionalRegions?: string[];
  registryId: string;
  namePattern: string;
  encryptedAgentToken: Uint8Array;
  desiredVersion: string;
  powerOff: boolean;
  runnerResources?: PoolRunnerResources;
  extraContainers?: PoolExtraContainer[];
  volumes?: PoolVolume[];
  remoteBuilder?: PoolRemoteBuilder;
  image: { namespace: string; name: string; digest: string } | null;
  /** The runner setup revision these settings belong to. */
  configRevision: number;
}

export type RegistrationTimeout = "scale" | "upgrade";

export interface EngineRunner extends RunnerQueue {
  registrationSince: number;
  createRequestKey: string;
  runnerId: string;
  slot: number;
  plannedName: string;
  region: string | null;
  appId: string | null;
  releaseDigest: string;
  /** The release tag the runner was created with, or null for a runner created before it was recorded. */
  releaseVersion: string | null;
  state: string;
  registrationTimeout: RegistrationTimeout | null;
  failedQueueSuccessor?: true;
  powerDrainRetryAt: number | null;
  /** The control loop's activity generation for the runner, or 0 before it observed one. */
  activityGeneration: number;
  /** Effective CPU/memory limits (and optional packing metadata) captured when the runner was created, if any. */
  resourceLimits?: StoredRunnerLimits;
  /** Effective size label captured when the runner was created, if any. */
  sizeLabel?: string;
}

export interface EngineOperation {
  id: string;
  poolId: string;
  initiatorType: string;
  initiatorId: string;
  runnerId: string | null;
  kind: string;
  target: unknown;
  phase: OperationPhase;
  nextAt: number;
  deadline: number;
  generation: number;
  finishedAt: number | null;
  errorCode: string | null;
  uncertain: boolean;
  progress: unknown;
}

/** Consecutive Bunny inventory read failures for an operation. */
export interface InventoryFailure extends ProviderFailure {
  retries: number;
}

export interface CapacityLimits {
  /** The Admin-entered Bunny application quota, or null before it is set. */
  applicationQuota: number | null;
  fleetCeiling: number | null;
  poolCeiling: number | null;
  operatingMaximum: number | null;
  /** Managed runners occupying capacity across every pool. */
  fleetOccupied: number;
  /** Runners whose creation intent is recorded but whose app ID is not yet known. */
  pendingCreates: number;
}

export interface EngineState {
  operation: EngineOperation;
  pool: EnginePool;
  runners: EngineRunner[];
  limits: CapacityLimits;
  /** The explicit retirement target or create-first upgrade original was reconciled as missing. */
  operationRunnerAppMissing: boolean;
  /** The operation's runner used the previous queue, even if its app is gone. */
  operationRunnerOnPreviousQueue: boolean;
}

function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new Error("Invalid stored integer");
  return value;
}

function optionalInteger(value: unknown): number | null {
  return value === null || value === undefined ? null : integer(value);
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid stored text");
  return value;
}

function optionalText(value: unknown): string | null {
  return value === null || value === undefined ? null : text(value);
}

function bytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error("Invalid stored bytes");
}

function readOperation(row: BatchRow): EngineOperation {
  return {
    id: text(row.id),
    poolId: text(row.poolId),
    initiatorType: text(row.initiatorType),
    initiatorId: text(row.initiatorId),
    runnerId: optionalText(row.runnerId),
    kind: text(row.kind),
    target: JSON.parse(text(row.targetJson)),
    phase: text(row.phase) as OperationPhase,
    nextAt: integer(row.nextAt),
    deadline: integer(row.deadline),
    generation: integer(row.generation),
    finishedAt: optionalInteger(row.finishedAt),
    errorCode: optionalText(row.errorCode),
    uncertain: integer(row.uncertain) === 1,
    progress: JSON.parse(text(row.progressJson)),
  };
}

const operationColumns = `
  id, pool_id AS poolId, initiator_type AS initiatorType, initiator_id AS initiatorId, runner_id AS runnerId, kind, target_json AS targetJson, phase,
  next_at AS nextAt, deadline, generation, finished_at AS finishedAt, error_code AS errorCode,
  provider_effect_uncertain AS uncertain, progress_json AS progressJson
`;

const latestPolicy = (column: string, kind: string, id: string) => `
  (SELECT ${column} FROM capacity_policy WHERE scope_kind = '${kind}' AND scope_id = ${id}
   ORDER BY revision DESC LIMIT 1)`;

const poolCount = `coalesce((SELECT sum(${runnerCapacitySql}) FROM runners WHERE deleted_at IS NULL AND pool_id = $poolId AND state IN (${occupying})), 0)`;
const fleetCount = `coalesce((SELECT sum(${runnerCapacitySql}) FROM runners WHERE deleted_at IS NULL AND state IN (${occupying})), 0)`;
const runnerCeilingsAllow = (adding: string) => `
  ${poolCount} + ${adding} <= ${latestPolicy("admin_ceiling", "pool", "$poolId")}
  AND ${poolCount} + ${adding} <= coalesce(${latestPolicy("operating_maximum", "pool", "$poolId")}, ${latestPolicy("admin_ceiling", "pool", "$poolId")})
  AND ${fleetCount} + ${adding} <= ${latestPolicy("admin_ceiling", "fleet", "'*'")}`;
const applicationCount = `$accountApps + (SELECT count(*) FROM runners WHERE deleted_at IS NULL AND state = 'creating' AND app_id IS NULL)
        + (SELECT count(*) FROM runners WHERE deleted_at IS NULL AND state IN (${occupying}) AND app_id IS NOT NULL
          AND $listed IS NOT NULL AND app_id NOT IN (SELECT value FROM json_each($listed)))`;

/** Check the same limits as insertRunner after trading the retiring app for one successor. */
export async function readReplacementLimit(
  store: BatchRunner,
  poolId: string,
  apps: readonly { id: string }[],
  retiringApp: string,
): Promise<string | null> {
  // The original still occupies the runner and fleet slots. Count its app neither
  // as a remaining account app nor as a managed app missing from the inventory.
  const remaining = apps.map(({ id }) => id).filter((id) => id !== retiringApp);
  const [rows] = await store.runBatch([
    {
      sql: `SELECT CASE
        WHEN ${applicationCount} >= coalesce(${latestPolicy("application_quota", "fleet", "'*'")}, 0) THEN 'application-quota'
        WHEN ${fleetCount} > coalesce(${latestPolicy("admin_ceiling", "fleet", "'*'")}, 0) THEN 'fleet-ceiling'
        WHEN ${poolCount} > coalesce(${latestPolicy("admin_ceiling", "pool", "$poolId")}, 0)
          OR ${poolCount} > ${latestPolicy("operating_maximum", "pool", "$poolId")} THEN 'pool-ceiling'
      END AS blocker`,
      args: {
        $poolId: poolId,
        $accountApps: remaining.length,
        $listed: JSON.stringify([...remaining, retiringApp]),
      },
    },
  ]);
  const row = rows?.[0];
  if (!row) throw new Error("Missing replacement limits");
  return optionalText(row.blocker);
}

/** Read an operation with its pool, runners and the capacity limits that apply to it. */
export async function loadEngineState(
  store: BatchRunner,
  operationId: string,
): Promise<EngineState | null> {
  const args = { $id: operationId };
  const [operations, pools, runners, limits] = await store.runBatch([
    { sql: `SELECT ${operationColumns} FROM operations WHERE id = $id`, args },
    {
      sql: `SELECT pools.pool_id AS poolId, routing_backend AS routingBackend, revision, cluster_id AS clusterId, queue_id AS queueId, queue_key AS queueKey, region,
          additional_regions_json AS additionalRegionsJson, registry_id AS registryId, name_pattern AS namePattern, encrypted_agent_token AS token,
          EXISTS (
            SELECT 1 FROM runners WHERE pool_id = pools.pool_id AND app_missing = 1
              AND runner_id = CASE WHEN operations.kind = 'retire-runner' THEN json_extract(operations.target_json, '$.runnerId')
                ELSE json_extract(operations.progress_json, '$.thenRetire') END
          ) AS operationRunnerAppMissing,
          EXISTS (
            SELECT 1 FROM runners WHERE pool_id = pools.pool_id AND runner_id = operations.runner_id
              AND previous_queue_json IS NOT NULL
          ) AS operationRunnerOnPreviousQueue,
          desired_version AS desiredVersion, image_namespace AS imageNamespace, image_name AS imageName,
          image_digest AS imageDigest, power_off AS powerOff, runner_resources_json AS runnerResourcesJson,
          extra_containers_json AS extraContainersJson, volumes_json AS volumesJson,
          remote_builder_json AS remoteBuilderJson, config_revision AS configRevision
        FROM pools JOIN operations ON operations.pool_id = pools.pool_id
        WHERE operations.id = $id`,
      args,
    },
    {
      sql: `SELECT runners.runner_id AS runnerId, coalesce(runners.app_acknowledged_at, runners.created_at) AS registrationSince,
          create_request_key AS createRequestKey, slot, planned_name AS plannedName, app_id AS appId,
          ${runnerRegionSql("runners")} AS region,
          release_digest AS releaseDigest, release_version AS releaseVersion, state,
          (${failedQueueSuccessorSql}) AS failedQueueSuccessor,
          registration_timeout AS registrationTimeout, power_drain_retry_at AS powerDrainRetryAt,
          coalesce(runner_activity.generation, 0) AS activityGeneration,
          runners.resource_limits_json AS resourceLimitsJson,
          runners.size_label AS sizeLabel, previous_queue_json AS previousQueueJson
        FROM runners LEFT JOIN runner_activity ON runner_activity.runner_id = runners.runner_id
        WHERE deleted_at IS NULL
          AND pool_id = (SELECT pool_id FROM operations WHERE id = $id)
        ORDER BY slot`,
      args,
    },
    {
      sql: `SELECT
          ${latestPolicy("application_quota", "fleet", "'*'")} AS applicationQuota,
          ${latestPolicy("admin_ceiling", "fleet", "'*'")} AS fleetCeiling,
          ${latestPolicy("admin_ceiling", "pool", "(SELECT pool_id FROM operations WHERE id = $id)")} AS poolCeiling,
          ${latestPolicy("operating_maximum", "pool", "(SELECT pool_id FROM operations WHERE id = $id)")} AS operatingMaximum,
          coalesce((SELECT sum(${runnerCapacitySql}) FROM runners WHERE deleted_at IS NULL AND state IN (${occupying})), 0) AS fleetOccupied,
          (SELECT count(*) FROM runners WHERE deleted_at IS NULL AND state = 'creating' AND app_id IS NULL) AS pendingCreates`,
      args,
    },
  ]);
  const [operation] = operations!;
  const [pool] = pools!;
  if (!operation || !pool) return null;
  const limit = limits![0]!;
  const imageParts = [pool.imageNamespace, pool.imageName, pool.imageDigest];
  return {
    operation: readOperation(operation),
    operationRunnerAppMissing: pool.operationRunnerAppMissing === 1,
    operationRunnerOnPreviousQueue: pool.operationRunnerOnPreviousQueue === 1,
    pool: {
      poolId: text(pool.poolId),
      routingBackend: pool.routingBackend as RoutingBackendId,
      revision: integer(pool.revision),
      clusterId: optionalText(pool.clusterId) ?? "",
      queueId: optionalText(pool.queueId) ?? text(pool.poolId),
      queueKey: optionalText(pool.queueKey) ?? text(pool.poolId),
      region: text(pool.region),
      ...additionalRegionsFromJson(pool.additionalRegionsJson),
      registryId: text(pool.registryId),
      namePattern: text(pool.namePattern),
      encryptedAgentToken:
        pool.token === null ? new Uint8Array() : bytes(pool.token),
      desiredVersion: text(pool.desiredVersion),
      powerOff: pool.powerOff === 1,
      ...(typeof pool.runnerResourcesJson === "string"
        ? {
            runnerResources: parseStoredRunnerResources(
              pool.runnerResourcesJson,
            ),
          }
        : {}),
      ...(typeof pool.extraContainersJson === "string"
        ? {
            extraContainers: JSON.parse(
              pool.extraContainersJson,
            ) as PoolExtraContainer[],
          }
        : {}),
      ...(typeof pool.volumesJson === "string"
        ? { volumes: JSON.parse(pool.volumesJson) as PoolVolume[] }
        : {}),
      ...(typeof pool.remoteBuilderJson === "string"
        ? {
            remoteBuilder: JSON.parse(
              pool.remoteBuilderJson,
            ) as PoolRemoteBuilder,
          }
        : {}),
      image: imageParts.every((part) => typeof part === "string")
        ? {
            namespace: text(pool.imageNamespace),
            name: text(pool.imageName),
            digest: text(pool.imageDigest),
          }
        : null,
      configRevision: integer(pool.configRevision),
    },
    runners: runners!.map((runner) => ({
      ...runnerQueue(runner.previousQueueJson),
      ...(runner.failedQueueSuccessor ? { failedQueueSuccessor: true } : {}),
      runnerId: text(runner.runnerId),
      registrationSince: integer(runner.registrationSince),
      createRequestKey: text(runner.createRequestKey),
      slot: integer(runner.slot),
      plannedName: text(runner.plannedName),
      region: optionalText(runner.region),
      appId: optionalText(runner.appId),
      releaseDigest: text(runner.releaseDigest),
      releaseVersion: optionalText(runner.releaseVersion),
      state: text(runner.state),
      registrationTimeout:
        runner.registrationTimeout === "scale" ||
        runner.registrationTimeout === "upgrade"
          ? runner.registrationTimeout
          : null,
      powerDrainRetryAt: optionalInteger(runner.powerDrainRetryAt),
      activityGeneration: integer(runner.activityGeneration),
      ...(typeof runner.resourceLimitsJson === "string"
        ? {
            resourceLimits: JSON.parse(
              runner.resourceLimitsJson,
            ) as StoredRunnerLimits,
          }
        : {}),
      ...(typeof runner.sizeLabel === "string"
        ? { sizeLabel: runner.sizeLabel }
        : {}),
    })),
    limits: {
      applicationQuota: optionalInteger(limit.applicationQuota),
      fleetCeiling: optionalInteger(limit.fleetCeiling),
      poolCeiling: optionalInteger(limit.poolCeiling),
      operatingMaximum: optionalInteger(limit.operatingMaximum),
      fleetOccupied: integer(limit.fleetOccupied),
      pendingCreates: integer(limit.pendingCreates),
    },
  };
}

/**
 * Operations whose next step is due, oldest first. Finished operations can
 * still need provider readback or parked smoke verification.
 */
export async function listDueOperations(
  store: BatchRunner,
  now: number,
  limit: number,
): Promise<string[]> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT id FROM operations
      WHERE ${pendingStep} AND next_at <= $now
      ORDER BY next_at, id LIMIT $limit`,
      args: { $now: now, $limit: limit },
    },
  ]);
  return rows!.map((row) => text(row.id));
}

/** Include the nearest future step in the same read used for idle scheduling. */
export async function upcomingOperations(store: BatchRunner, limit: number) {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT id, next_at AS due FROM operations WHERE ${pendingStep} ORDER BY next_at, id LIMIT $limit`,
      args: { $limit: limit },
    },
  ]);
  return rows!.map((row) => ({ id: text(row.id), due: integer(row.due) }));
}

export interface NewRunner {
  runnerId: string;
  slot: number;
  plannedName: string;
  plannedRegion?: string;
  releaseDigest: string;
  releaseVersion: string;
  createRequestKey: string;
  createdAt: number;
  /** The requested pool size. The current ceilings are re-read inside the insert. */
  target: number;
  /** Apps in the Bunny account when the step listed them. */
  accountApps: number;
  listedIds?: string[];
  /** Only one digest is populated: the rotating supervisor token or the Buildkite telemetry token. */
  credentialHash?: Uint8Array;
  telemetryTokenHash?: Uint8Array;
  telemetryUrl?: string;
  resourceLimits?: StoredRunnerLimits;
  sizeLabel?: string | null;
  /** Total provisioned GB across pod replicas, independent of the number of mounts. */
  volumeGb?: number;
  /** The pool's runner setup revision the runner was created from. */
  configRevision?: number;
}

export interface RunnerChange {
  runnerId: string;
  state: string;
  expectedState?: string;
  registrationTimeout?: RegistrationTimeout;
  powerDrainRetryAt?: number;
  appId?: string;
  appAcknowledgedAt?: number;
  deletedAt?: number;
  volumeEndUnconfirmed?: boolean;
  appMissing?: true;
}

export interface OperationStep {
  operationId: string;
  /** The generation read with the state. A concurrent step makes the commit fail. */
  expectedGeneration: number;
  fromPhase: OperationPhase;
  phase: OperationPhase;
  nextAt: number;
  /** After a forced delete settles, allow a bounded window to restore the removed capacity. */
  forcedRestoreDeadline?: number;
  /** Resume an upgrade on the current pin, if no other capacity operation has the pool. */
  resumeUpgrade?: {
    digest: string;
    deadline: number;
  };
  progress: unknown;
  now: number;
  /** Set when the step finishes the operation. */
  finished?: boolean;
  /** Keep this finish time when a finished operation records a later readback. */
  finishedAt?: number;
  errorCode?: string | null;
  /** A provider effect that may have happened and still needs readback. */
  uncertain?: boolean;
  outcome?: string;
  insertRunner?: NewRunner & { poolId: string };
  updateRunner?: RunnerChange;
  /** Recheck the failed destination and source before any forced cleanup effect. */
  failedQueueApp?: string;
  /** A create's budget admission, checked and reserved in the same transaction. */
  budget?: BudgetAdmission;
}

/**
 * The fleet and pool budget states a create was admitted against, and the
 * allowance it reserves. The commit fails with guard "budget" if either
 * scope changed since, or if outstanding reservations plus this allowance
 * no longer fit an enforcing scope's headroom.
 */
export interface BudgetAdmission {
  poolId: string;
  fleetVersion: number;
  poolVersion: number;
  allowance: number;
  coveredUntil: number;
  /** Spendable amount before reservations, or null for a scope that doesn't enforce. */
  fleetGross: number | null;
  poolGross: number | null;
}

function budgetStatements(
  operationId: string,
  now: number,
  admission: BudgetAdmission,
): BatchStatement[] {
  const scopes = [
    {
      kind: "fleet",
      id: "*",
      version: admission.fleetVersion,
      gross: admission.fleetGross,
    },
    {
      kind: "pool",
      id: admission.poolId,
      version: admission.poolVersion,
      gross: admission.poolGross,
    },
  ];
  const statements: BatchStatement[] = [];
  for (const scope of scopes) {
    const args = {
      $kind: scope.kind,
      $id: scope.id,
      $version: scope.version,
      $gross: scope.gross,
      $allowance: admission.allowance,
    };
    statements.push(
      guard(
        "budget",
        `
        coalesce((SELECT version FROM budget_state WHERE scope_kind = $kind AND scope_id = $id), 0) = $version
        AND ($gross IS NULL OR (SELECT coalesce(sum(allowance_microdollars), 0) FROM capacity_reservations
          WHERE scope_kind = $kind AND scope_id = $id AND released_at IS NULL
            AND covered_until > coalesce((SELECT json_extract(usage_json, '$.coveredThroughMs') FROM budget_state
              WHERE scope_kind = $kind AND scope_id = $id), 0)) + $allowance <= $gross)`,
        args,
      ),
      releaseCoveredReservations(now, "scope_kind = $kind AND scope_id = $id", {
        $kind: scope.kind,
        $id: scope.id,
      }),
    );
    if (admission.allowance > 0) {
      // One allowance per runner this operation still has, the new one included, so a create that
      // failed and was retried doesn't reserve twice.
      statements.push({
        sql: `INSERT INTO capacity_reservations (operation_id, scope_kind, scope_id, instances, allowance_microdollars,
            reserved_at, covered_until)
          SELECT $operationId, $kind, $id, live, live * $allowance, $now, $until
          FROM (SELECT max(1, count(*)) AS live FROM runners
            WHERE deleted_at IS NULL AND create_request_key LIKE $operationId || ':%' AND state IN (${occupying}))
          WHERE true
          ON CONFLICT (operation_id, scope_kind, scope_id) DO UPDATE SET instances = excluded.instances,
            allowance_microdollars = excluded.allowance_microdollars,
            covered_until = max(covered_until, excluded.covered_until),
            released_at = NULL`,
        args: {
          $operationId: operationId,
          $kind: scope.kind,
          $id: scope.id,
          $allowance: admission.allowance,
          $now: now,
          $until: admission.coveredUntil,
        },
      });
    }
  }
  return statements;
}

/**
 * Commit one engine step under the manager lease fence. It aborts with a
 * GuardFailedError if the lease moved, the operation advanced elsewhere or a
 * new runner would exceed its limits.
 */
export async function commitOperationStep(
  store: BatchRunner,
  lease: LeaseIdentity,
  step: OperationStep,
): Promise<void> {
  const statements: BatchStatement[] = [
    leaseGuard(lease),
    guard(
      "operation",
      `EXISTS (
      SELECT 1 FROM operations WHERE id = $id AND generation = $generation
        AND ${pendingStep}
    )`,
      { $id: step.operationId, $generation: step.expectedGeneration },
    ),
  ];
  if (step.resumeUpgrade)
    statements.push(
      guard(
        "resume-upgrade",
        `EXISTS (
    SELECT 1 FROM operations AS original JOIN pools USING (pool_id)
    WHERE original.id = $id
      AND pools.image_digest = $digest
      AND ((json_extract(original.progress_json, '$.pausedForShutdown') IS NOT 1
        AND json_extract(original.progress_json, '$.parkedForPinChange') IS NOT 1) OR NOT (${fleetStopPredicate}))
      AND pools.power_off = 0
      AND NOT EXISTS (SELECT 1 FROM budget_state
        WHERE ((scope_kind = 'fleet' AND scope_id = '*') OR (scope_kind = 'pool' AND scope_id = original.pool_id))
          AND json_extract(hold_json, '$.mode') = 'shutdown')
      AND NOT EXISTS (SELECT 1 FROM operations AS other WHERE other.pool_id = original.pool_id
        AND other.id <> original.id AND other.affects_capacity = 1
        AND (other.finished_at IS NULL OR other.provider_effect_uncertain = 1))
  )`,
        {
          $id: step.operationId,
          $digest: step.resumeUpgrade.digest,
        },
      ),
    );
  const runner = step.insertRunner;
  if (runner) {
    // Re-read the current policy here, so a ceiling or quota an Admin lowered
    // since the step started applies, and pools that share the fleet ceiling
    // can't both take its last place.
    const adding = runnerCapacityFromLimits(runner.resourceLimits);
    statements.push(
      guard(
        "capacity",
        `
      ${poolCount} + $adding <= $target
      AND ${runnerCeilingsAllow("$adding")}
      AND ${applicationCount}
        < ${latestPolicy("application_quota", "fleet", "'*'")}
      AND NOT ${stoppedPool}
      AND NOT ${poweredOffPool}
    `,
        {
          $poolId: runner.poolId,
          $target: runner.target,
          $adding: adding,
          $accountApps: runner.accountApps,
          $listed: runner.listedIds ? JSON.stringify(runner.listedIds) : null,
        },
      ),
      {
        sql: `INSERT INTO runners (runner_id, pool_id, slot, planned_name, release_digest, release_version, state,
          create_request_key, created_at, supervised, telemetry_token_hash, telemetry_url, resource_limits_json, size_label, config_revision, volume_gb, planned_region)
        VALUES ($runnerId, $poolId, $slot, $plannedName, $releaseDigest, $releaseVersion, 'creating', $requestKey, $createdAt, $supervised, $tokenHash, $telemetryUrl, $resourceLimits, $sizeLabel, $configRevision, $volumeGb, $plannedRegion)`,
        args: {
          $runnerId: runner.runnerId,
          $poolId: runner.poolId,
          $slot: runner.slot,
          $plannedName: runner.plannedName,
          $releaseDigest: runner.releaseDigest,
          $releaseVersion: runner.releaseVersion,
          $requestKey: runner.createRequestKey,
          $createdAt: runner.createdAt,
          $tokenHash: runner.telemetryTokenHash ?? null,
          $supervised: Number(Boolean(runner.credentialHash)),
          $telemetryUrl: runner.telemetryUrl ?? null,
          $resourceLimits: runner.resourceLimits
            ? JSON.stringify(runner.resourceLimits)
            : null,
          $sizeLabel:
            runner.sizeLabel ?? deriveSizeLabel(runner.resourceLimits),
          $configRevision: runner.configRevision ?? 0,
          $volumeGb: runner.volumeGb ?? null,
          $plannedRegion: runner.plannedRegion ?? null,
        },
      },
    );
    if (runner.credentialHash)
      statements.push(
        issueRunnerCredential(runner.runnerId, runner.credentialHash),
      );
  }
  if (step.budget)
    statements.push(
      ...budgetStatements(step.operationId, step.now, step.budget),
    );
  if (step.failedQueueApp)
    statements.push(
      guard(
        "runner",
        `EXISTS (SELECT 1 FROM runners WHERE runner_id = (SELECT runner_id FROM operations WHERE id = $id)
      AND app_id = $appId AND ${failedQueueSuccessorSql})`,
        { $id: step.operationId, $appId: step.failedQueueApp },
      ),
    );
  const change = step.updateRunner;
  if (change) {
    // An app ID belongs to one runner. Recording one another runner holds aborts.
    if (change.appId) {
      statements.push(
        guard(
          "app-unclaimed",
          "NOT EXISTS (SELECT 1 FROM runners WHERE app_id = $appId AND runner_id != $runnerId)",
          { $appId: change.appId, $runnerId: change.runnerId },
        ),
      );
    }
    if (change.appMissing) {
      statements.push(
        ...invalidateMissingRunnerMetrics(
          change.deletedAt ?? step.now,
          "runner_id = $runnerId AND app_missing = 0",
          { $runnerId: change.runnerId },
        ),
      );
    }
    // A stale step cannot revive a runner removed by background collection.
    statements.push(
      {
        sql: `UPDATE runners SET state = $state, app_id = coalesce($appId, app_id), deleted_at = $deletedAt,
          app_acknowledged_at = coalesce(app_acknowledged_at, $acknowledgedAt),
          volume_end_unconfirmed = $volumeEndUnconfirmed,
          registration_timeout = CASE WHEN $state IN ('ready', 'deleted') THEN NULL
            ELSE coalesce($registrationTimeout, registration_timeout) END,
          power_drain_retry_at = coalesce($powerDrainRetryAt, power_drain_retry_at), app_missing = $appMissing
        WHERE runner_id = $runnerId AND app_missing = 0 AND pool_id = (SELECT pool_id FROM operations WHERE id = $id)
          AND ($expectedState IS NULL OR state = $expectedState)`,
        args: {
          $state: change.state,
          $appId: change.appId ?? null,
          $deletedAt: change.deletedAt ?? null,
          $volumeEndUnconfirmed: change.volumeEndUnconfirmed ? 1 : 0,
          $acknowledgedAt: change.appAcknowledgedAt ?? null,
          $runnerId: change.runnerId,
          $id: step.operationId,
          $expectedState: change.expectedState ?? null,
          $registrationTimeout: change.registrationTimeout ?? null,
          $powerDrainRetryAt: change.powerDrainRetryAt ?? null,
          $appMissing: change.appMissing ? 1 : 0,
        },
      },
      guard("runner", "changes() = 1"),
    );
    if (change.state === "deleted") {
      // A create that never happened (withheld, refused or confirmed absent) gives back its share of the
      // operation's reservation. Created runners keep theirs until usage covers them.
      const never = `EXISTS (SELECT 1 FROM runners WHERE runner_id = $runnerId AND app_id IS NULL)`;
      const live = `(SELECT count(*) FROM runners WHERE create_request_key LIKE $id || ':%' AND deleted_at IS NULL AND state IN (${occupying}))`;
      statements.push(
        {
          sql: `DELETE FROM capacity_reservations WHERE operation_id = $id AND ${never} AND ${live} = 0`,
          args: { $id: step.operationId, $runnerId: change.runnerId },
        },
        {
          sql: `UPDATE capacity_reservations SET allowance_microdollars = allowance_microdollars / instances * ${live},
              instances = ${live}
            WHERE operation_id = $id AND ${never} AND ${live} > 0 AND ${live} < instances`,
          args: { $id: step.operationId, $runnerId: change.runnerId },
        },
        releaseCoveredReservations(
          change.deletedAt ?? step.now,
          "(scope_kind = 'fleet' AND scope_id = '*') OR (scope_kind = 'pool' AND scope_id = (SELECT pool_id FROM operations WHERE id = $id))",
          { $id: step.operationId },
        ),
      );
    }
  }
  statements.push(
    {
      sql: `UPDATE operations SET phase = $phase, next_at = $nextAt, progress_json = $progress,
        generation = generation + 1, finished_at = $finishedAt, error_code = $errorCode,
        provider_effect_uncertain = $uncertain, deadline = coalesce($deadline, deadline)
      WHERE id = $id`,
      args: {
        $id: step.operationId,
        $phase: step.phase,
        $nextAt: step.nextAt,
        $progress: JSON.stringify(step.progress ?? {}),
        $finishedAt: step.finished ? (step.finishedAt ?? step.now) : null,
        $errorCode: step.errorCode ?? null,
        $uncertain: step.uncertain ? 1 : 0,
        $deadline:
          step.resumeUpgrade?.deadline ?? step.forcedRestoreDeadline ?? null,
      },
    },
    {
      sql: `INSERT INTO operation_events (operation_id, sequence, occurred_at, initiator_type, initiator_id,
        from_phase, to_phase, outcome_code)
      SELECT id, generation, $now, 'system', 'operation-engine', $fromPhase, $phase, $outcome
      FROM operations WHERE id = $id`,
      args: {
        $id: step.operationId,
        $now: step.now,
        $fromPhase: step.fromPhase,
        $phase: step.phase,
        $outcome: step.outcome ?? step.errorCode ?? null,
      },
    },
  );
  await store.runBatch(statements);
}

/**
 * Move an operation's next step time without advancing it, for a step that
 * waited or failed before committing anything. Guarded like a step.
 */
export async function rescheduleOperation(
  store: BatchRunner,
  lease: LeaseIdentity,
  operationId: string,
  generation: number,
  nextAt: number,
  now: number,
  outcome: string,
): Promise<void> {
  const args = { $id: operationId, $generation: generation, $outcome: outcome };
  await store.runBatch([
    leaseGuard(lease),
    {
      sql: `UPDATE operations SET next_at = $nextAt, generation = generation + CASE WHEN
          (SELECT outcome_code FROM operation_events WHERE operation_id = $id ORDER BY sequence DESC LIMIT 1)
          IS NOT $outcome THEN 1 ELSE 0 END
        WHERE id = $id AND generation = $generation AND ${pendingStep}`,
      args: { ...args, $nextAt: nextAt },
    },
    {
      sql: `INSERT INTO operation_events (operation_id, sequence, occurred_at, initiator_type, initiator_id,
          from_phase, to_phase, outcome_code)
        SELECT id, generation, $now, 'system', 'operation-engine', phase, phase, $outcome
        FROM operations WHERE changes() = 1 AND id = $id AND generation = $generation + 1`,
      args: { ...args, $now: now },
    },
  ]);
}

/** The event recording who asked for a failed smoke check to run again. */
export const smokeRetryOutcome = "upgrade-smoke-retry-requested";

/**
 * A replacement parked on its failed smoke check, which a person can run again. Releases offers the retry from
 * this same condition. `o` qualifies the operations columns, such as `o.`. It names no write keyword, so a
 * read using it stays a read.
 */
export const smokeRetryEligibleSql = (o = "") =>
  `${o}phase = 'needs_attention' AND ${o}error_code = 'upgrade-smoke-failed'
    AND ${o}finished_at IS NOT NULL AND ${o}provider_effect_uncertain = 1
    AND json_extract(${o}progress_json, '$.step') = 'smoke'
    AND json_extract(${o}progress_json, '$.triggerPending') IS NULL`;

/**
 * A person asks a release upgrade whose smoke check failed to run it again on the same successor. The next
 * engine step sends a new build under a fresh request ID, because Buildkite keeps the failed build and its
 * `magickites-upgrade` tag. Bumping the generation makes any engine step already reading the failed check
 * fail its guard. Returns false unless the operation is still waiting on that failed check.
 */
export async function retryUpgradeSmoke(
  store: BatchRunner,
  operationId: string,
  initiatorId: string,
  now: number,
): Promise<boolean> {
  const args = {
    $id: operationId,
    $requestId: `${operationId}-retry-${crypto.randomUUID().slice(0, 8)}`,
    $now: now,
  };
  const [updated] = await store.runBatch([
    {
      sql: `UPDATE operations SET next_at = $now, generation = generation + 1,
          progress_json = json_set(progress_json, '$.target.requestId', $requestId, '$.triggerPending', json('true'))
        WHERE id = $id AND kind = 'replace-runner' AND ${smokeRetryEligibleSql()}
        RETURNING id`,
      args,
    },
    {
      sql: `INSERT INTO operation_events (operation_id, sequence, occurred_at, initiator_type, initiator_id,
          from_phase, to_phase, outcome_code)
        SELECT id, generation, $now, 'github', $initiatorId, phase, phase, '${smokeRetryOutcome}'
        FROM operations WHERE changes() = 1 AND id = $id`,
      args: { $id: operationId, $now: now, $initiatorId: initiatorId },
    },
  ]);
  return updated?.length === 1;
}

/**
 * Bunny refused a creation at its application limit. Record a system
 * revision of the fleet policy with a quota of zero. That holds admission
 * closed whatever the app count does later, until an Admin enters the quota
 * again as a new revision.
 */
export async function latchApplicationQuota(
  store: BatchRunner,
  lease: LeaseIdentity,
  now: number,
): Promise<void> {
  await store.runBatch([
    leaseGuard(lease),
    {
      sql: `INSERT INTO capacity_policy (scope_kind, scope_id, revision, application_quota, admin_ceiling,
          actor_type, actor_id, changed_at)
        SELECT 'fleet', '*', coalesce(max(revision), 0) + 1, 0, ${latestPolicy("admin_ceiling", "fleet", "'*'")},
          'system', 'bunny-quota-error', $now
        FROM capacity_policy WHERE scope_kind = 'fleet' AND scope_id = '*'`,
      args: { $now: now },
    },
  ]);
}

/** Whether this manager still holds the lease, read just before a provider mutation. */
export async function leaseStillHeld(
  store: BatchRunner,
  lease: LeaseIdentity,
): Promise<boolean> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT 1 AS held FROM manager_lease
      WHERE id = 1 AND holder_id = $holder AND fence = $fence AND lease_until > {{now}}`,
      args: { $holder: lease.holderId, $fence: lease.fence },
    },
  ]);
  return rows!.length === 1;
}

/** Check the current stored ownership before sending a runner deletion or resend. */
export async function ownsRunnerApp(
  store: BatchRunner,
  plan: { poolId: string; runnerId: string; appId: string; appName: string },
): Promise<boolean> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT 1 FROM runners WHERE pool_id = $pool AND runner_id = $runner
      AND app_id = $app AND planned_name = $name AND deleted_at IS NULL`,
      args: {
        $pool: plan.poolId,
        $runner: plan.runnerId,
        $app: plan.appId,
        $name: plan.appName,
      },
    },
  ]);
  return rows!.length === 1;
}

/**
 * The lease and the pool's shutdown hold, read in one statement so both describe the same moment: a
 * shutdown's pause or delete goes out only if this manager still holds the lease and a shutdown hold on the
 * fleet or the pool still stands, or the pool is off.
 */
export async function leaseAndShutdownHold(
  store: BatchRunner,
  lease: LeaseIdentity,
  poolId: string,
): Promise<{ lease: boolean; hold: boolean }>;
export async function leaseAndShutdownHold(
  store: BatchRunner,
  lease: LeaseIdentity,
  poolId: string,
  rollbackDigest: string,
): Promise<{ lease: boolean; hold: boolean; pinMatches: boolean }>;
export async function leaseAndShutdownHold(
  store: BatchRunner,
  lease: LeaseIdentity,
  poolId: string,
  rollbackDigest?: string,
) {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT
        EXISTS (SELECT 1 FROM manager_lease WHERE id = 1 AND holder_id = $holder AND fence = $fence AND lease_until > {{now}}) AS lease,
        ${poweredOffPool} OR EXISTS (SELECT 1 FROM budget_state WHERE ((scope_kind = 'fleet' AND scope_id = '*') OR (scope_kind = 'pool' AND scope_id = $poolId))
          AND json_extract(hold_json, '$.mode') = 'shutdown') AS hold,
        EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId
          AND image_digest = $digest) AS pinMatches`,
      args: {
        $holder: lease.holderId,
        $fence: lease.fence,
        $poolId: poolId,
        $digest: rollbackDigest ?? null,
      },
    },
  ]);
  const row = rows![0]!;
  const result = {
    lease: Number(row.lease) === 1,
    hold: Number(row.hold) === 1,
  };
  return rollbackDigest === undefined
    ? result
    : { ...result, pinMatches: Number(row.pinMatches) === 1 };
}

export async function leaseAndFleetStop(
  store: BatchRunner,
  lease: LeaseIdentity,
  poolId: string,
  operationId?: string,
): Promise<{
  lease: boolean;
  hold: boolean;
  /** The fleet stop is a Force stop all runners. */
  force: boolean;
  powerOff: boolean;
  configRevision: number | null;
  deadline: number | null;
}> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT EXISTS (SELECT 1 FROM manager_lease WHERE id = 1 AND holder_id = $holder
      AND fence = $fence AND lease_until > {{now}}) AS lease, ${stoppedPool} AS hold, ${poweredOffPool} AS powerOff,
      EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND ${fleetStopPredicate} AND stop_reason = $force) AS force,
      (SELECT config_revision FROM pools WHERE pool_id = $poolId) AS configRevision,
      (SELECT deadline FROM operations WHERE id = $operationId) AS deadline`,
      args: {
        $holder: lease.holderId,
        $fence: lease.fence,
        $poolId: poolId,
        $force: fleetForceStopReason,
        $operationId: operationId ?? null,
      },
    },
  ]);
  const row = rows![0]!;
  return {
    lease: Number(row.lease) === 1,
    hold: Number(row.hold) === 1,
    force: Number(row.force) === 1,
    powerOff: row.powerOff === 1,
    configRevision: optionalInteger(row.configRevision),
    deadline: optionalInteger(row.deadline),
  };
}

/** An earlier submission with this request key, so a replay returns it before current limits apply. */
export async function findOperationByKey(
  store: BatchRunner,
  poolId: string,
  requestKey: string,
) {
  const [rows] = await store.runBatch([
    {
      sql: "SELECT id, request_hash AS requestHash FROM operations WHERE pool_id = $poolId AND request_key = $key",
      args: { $poolId: poolId, $key: requestKey },
    },
  ]);
  const row = rows![0];
  return row ? { id: text(row.id), requestHash: text(row.requestHash) } : null;
}

export interface NewPool {
  poolId: string;
  routingBackend?: RoutingBackendId;
  orgSlug: string | null;
  clusterId: string | null;
  queueId: string | null;
  queueKey: string | null;
  region: string;
  additionalRegions?: string[];
  registryId: string;
  namePattern: string;
  encryptedAgentToken: Uint8Array | null;
  desiredVersion: string;
  image: { namespace: string; name: string; digest: string };
  adminCeiling: number;
  runnerResources?: PoolRunnerResources;
  extraContainers?: PoolExtraContainer[];
  volumes?: PoolVolume[];
  remoteBuilder?: PoolRemoteBuilder;
  /** An initial scaling policy, already validated against the ceiling. */
  scalingJson?: string;
  actorId: string;
  now: number;
}

/** The provider may have issued a token that the caller could not save. */
export class UnconfirmedPoolTokenWrite extends Error {
  constructor() {
    super("The pool's token write could not be confirmed");
    this.name = "UnconfirmedPoolTokenWrite";
  }
}

// A crashed manager's claim expires after the seven-second production save deadline.
const poolCreationClaimMs = 30_000;
const poolNamePrefix = "substr(name_pattern, 1, instr(name_pattern, '%') - 1)";
const matchesPrefix = (column: string) =>
  `(substr($prefix, 1, length(${column})) = ${column} OR substr(${column}, 1, length($prefix)) = $prefix)`;
const claimsPrefix = `EXISTS (SELECT 1 FROM pool_creation_claims WHERE expires_at > {{now}} AND ${matchesPrefix("name_prefix")})`;

/**
 * Create a pool and its first capacity policy revision. Check name prefixes
 * in both directions because they determine which app names each pool can use.
 */
export async function createPool(
  store: BatchRunner,
  pool: Omit<NewPool, "encryptedAgentToken"> & {
    namePrefix: string;
    githubRouting?: { guards: BatchStatement[]; changes: BatchStatement[] };
    encryptedAgentToken:
      | NewPool["encryptedAgentToken"]
      | (() => Promise<NewPool["encryptedAgentToken"]>);
  },
  verifyName?: () => Promise<void>,
): Promise<
  | "created"
  | "exists"
  | "prefix-overlap"
  | "queue-in-use"
  | "pool-creation-in-progress"
> {
  const args = { $poolId: pool.poolId };
  const prefix = { $prefix: pool.namePrefix };
  const poolAvailable = [
    ...(pool.githubRouting?.guards ?? []),
    guard(
      "pool-absent",
      "NOT EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId)",
      args,
    ),
    guard(
      "prefix-free",
      `NOT EXISTS (SELECT 1 FROM pools WHERE archived_at IS NULL AND ${matchesPrefix(poolNamePrefix)})`,
      prefix,
    ),
    ...(pool.routingBackend === "github"
      ? []
      : [queueAssignmentGuard(pool.poolId, pool)]),
  ];
  const noClaim = guard(
    "pool-creation-in-progress",
    `NOT ${claimsPrefix} AND NOT EXISTS (
    SELECT 1 FROM pool_creation_claims WHERE pool_id = $poolId AND expires_at > {{now}})`,
    { ...args, ...prefix },
  );
  const prepareToken = pool.encryptedAgentToken;
  const claimArgs = { ...args, $owner: crypto.randomUUID() };
  const releaseClaim = {
    sql: "DELETE FROM pool_creation_claims WHERE pool_id = $poolId AND owner = $owner",
    args: claimArgs,
  };
  let claimed = false;
  let tokenPrepared = false;
  try {
    if (verifyName) {
      await store.runBatch([...poolAvailable, noClaim]);
      await verifyName();
    }
    if (typeof prepareToken === "function") {
      // The provider call happens outside the transaction. A shared store
      // claim outlives the bounded save request and expires after a crash.
      await store.runBatch([
        ...poolAvailable,
        noClaim,
        { sql: "DELETE FROM pool_creation_claims WHERE expires_at <= {{now}}" },
        {
          sql: `INSERT INTO pool_creation_claims (pool_id, name_prefix, owner, expires_at)
          VALUES ($poolId, $prefix, $owner, {{now}} + ${poolCreationClaimMs})`,
          args: { ...claimArgs, ...prefix },
        },
      ]);
      claimed = true;
    }
    const token =
      typeof prepareToken === "function" ? await prepareToken() : prepareToken;
    tokenPrepared = claimed;
    await store.runBatch([
      ...poolAvailable,
      claimed
        ? guard(
            "pool-creation-claim-lost",
            `EXISTS (SELECT 1 FROM pool_creation_claims
        WHERE pool_id = $poolId AND owner = $owner AND expires_at > {{now}})`,
            claimArgs,
          )
        : noClaim,
      {
        sql: `INSERT INTO pools (pool_id, routing_backend, org_slug, cluster_id, queue_id, queue_key, region, additional_regions_json, registry_id,
            name_pattern, encrypted_agent_token, desired_version, image_namespace, image_name, image_digest,
            runner_resources_json, extra_containers_json, volumes_json, remote_builder_json)
          VALUES ($poolId, $routing, $org, $cluster, $queueId, $queueKey, $region, $additionalRegions, $registry, $pattern, $token,
            $version, $namespace, $name, $digest, $runnerResources, $extraContainers, $volumes, $remoteBuilder)`,
        args: {
          ...args,
          $routing: pool.routingBackend ?? "buildkite",
          $org: pool.orgSlug,
          $cluster: pool.clusterId,
          $queueId: pool.queueId,
          $queueKey: pool.queueKey,
          $region: pool.region,
          $additionalRegions: JSON.stringify(pool.additionalRegions ?? []),
          $registry: pool.registryId,
          $pattern: pool.namePattern,
          $token: token,
          $version: pool.desiredVersion,
          $namespace: pool.image.namespace,
          $name: pool.image.name,
          $digest: pool.image.digest,
          $runnerResources: pool.runnerResources
            ? JSON.stringify(pool.runnerResources)
            : null,
          $extraContainers: pool.extraContainers?.length
            ? JSON.stringify(pool.extraContainers)
            : null,
          $volumes: pool.volumes?.length ? JSON.stringify(pool.volumes) : null,
          $remoteBuilder: pool.remoteBuilder
            ? JSON.stringify(pool.remoteBuilder)
            : null,
        },
      },
      {
        sql: `INSERT INTO capacity_policy (scope_kind, scope_id, revision, admin_ceiling, operating_maximum,
            scaling_json, actor_type, actor_id, changed_at)
          VALUES ('pool', $poolId, 1, $ceiling, $ceiling, $scaling, 'github', $actor, $now)`,
        args: {
          ...args,
          $ceiling: pool.adminCeiling,
          $scaling: pool.scalingJson ?? null,
          $actor: pool.actorId,
          $now: pool.now,
        },
      },
      // Never publish a default, unrestricted route before applying the submitted selection.
      ...(pool.githubRouting
        ? [
            ...pool.githubRouting.changes,
            {
              sql: "UPDATE github_app_config SET revision = revision + 1 WHERE id = 1",
            },
          ]
        : []),
      ...(claimed ? [releaseClaim] : []),
    ]);
  } catch (error) {
    // The provider may have issued a token. Keep the shared claim until expiry.
    if (error instanceof UnconfirmedPoolTokenWrite) throw error;
    if (tokenPrepared) throw new UnconfirmedPoolTokenWrite();
    // A definite no-write result can release the claim now. A failed release expires.
    if (claimed) await store.runBatch([releaseClaim]).catch(() => {});
    if (error instanceof GuardFailedError) {
      if (error.guard === "pool-absent") return "exists";
      if (error.guard === "prefix-free") return "prefix-overlap";
      if (
        error.guard === "pool-creation-in-progress" ||
        error.guard === "queue-in-use"
      )
        return error.guard;
    }
    throw error;
  }
  return "created";
}

export async function readPoolConfiguration(
  store: BatchRunner,
  poolId: string,
) {
  // The rotation audit and token are written together. Its committed pool
  // revision stays stable across handoffs, unlike the current pool revision.
  const [rows] = await store.runBatch([
    {
      sql: `SELECT revision, routing_backend AS routingBackend, cluster_id AS clusterId, queue_id AS queueId, queue_key AS queueKey,
      name_pattern AS namePattern, region, additional_regions_json AS additionalRegionsJson, runner_resources_json AS runnerResourcesJson,
      extra_containers_json AS extraContainersJson, volumes_json AS volumesJson,
      remote_builder_json AS remoteBuilderJson,
      (SELECT coalesce(max(expected_revision) + 1, 0) FROM operations
        WHERE pool_id = $poolId AND initiator_type = 'github' AND reason = 'pool-configuration'
          AND kind = 'pool-configuration' AND json_extract(target_json, '$.tokenRotated') = 1) AS agentTokenRevision,
      (SELECT json_set(previous_queue_json, '$.runners', sum(${runnerCapacitySql})) FROM runners
        WHERE pool_id = $poolId AND deleted_at IS NULL AND previous_queue_json IS NOT NULL
        GROUP BY previous_queue_json) AS previousQueueJson
      FROM pools WHERE pool_id = $poolId AND archived_at IS NULL`,
      args: { $poolId: poolId },
    },
  ]);
  const row = rows![0];
  if (!row) return null;
  const {
    revision,
    agentTokenRevision,
    additionalRegionsJson,
    runnerResourcesJson,
    extraContainersJson,
    volumesJson,
    remoteBuilderJson,
    previousQueueJson,
    ...configuration
  } = row;
  return {
    ...configuration,
    revision: integer(revision),
    ...(configuration.routingBackend === "github"
      ? {}
      : { agentTokenRevision: integer(agentTokenRevision) }),
    region: text(configuration.region),
    ...additionalRegionsFromJson(additionalRegionsJson),
    routingBackend: configuration.routingBackend as RoutingBackendId,
    clusterId: optionalText(configuration.clusterId),
    queueId: optionalText(configuration.queueId),
    queueKey: optionalText(configuration.queueKey),
    ...(typeof previousQueueJson === "string"
      ? {
          previousQueue: JSON.parse(previousQueueJson) as BuildkitePoolQueue & {
            runners: number;
          },
        }
      : {}),
    ...(typeof runnerResourcesJson === "string"
      ? { runnerResources: parseStoredRunnerResources(runnerResourcesJson) }
      : {}),
    ...(typeof extraContainersJson === "string"
      ? {
          extraContainers: redactExtraContainers(
            JSON.parse(extraContainersJson) as PoolExtraContainer[],
          ),
        }
      : {}),
    ...(typeof volumesJson === "string"
      ? { volumes: JSON.parse(volumesJson) as PoolVolume[] }
      : {}),
    ...(typeof remoteBuilderJson === "string"
      ? {
          remoteBuilder: redactRemoteBuilder(
            JSON.parse(remoteBuilderJson) as PoolRemoteBuilder,
          ),
        }
      : {}),
  };
}

/**
 * Rollout progress includes the slots a retire-first replacement still owes.
 * A retireFirst request can actually create first, so require a deleted source
 * and its restore target. A terminal failure can clear progress after retirement.
 * Bind $replacement so the store does not mistake the kind for a REPLACE write.
 */
export function rolloutSlotsSql(scope: string): string {
  return `WITH restoring AS (
    SELECT p.pool_id, o.id, ${runnerCapacitySql} AS capacity,
      (p.image_digest IS NOT NULL AND original.release_digest IS NOT p.image_digest) AS release,
      (original.config_revision < p.config_revision) AS setup
    FROM pools p JOIN operations o ON o.rowid = (
      SELECT rowid FROM operations WHERE pool_id = p.pool_id AND affects_capacity = 1
      ORDER BY rowid DESC LIMIT 1)
    JOIN runners original ON original.pool_id = p.pool_id AND original.runner_id = o.runner_id
    WHERE p.archived_at IS NULL AND p.power_off = 0${scope}
      AND o.kind = $replacement AND o.reason IN ('upgrade', 'config-rollout', 'api')
      AND o.phase <> 'done' AND original.deleted_at IS NOT NULL
      AND json_extract(o.progress_json, '$.thenRetire') IS NULL
      AND (json_extract(o.progress_json, '$.restoreTo') > 0 OR
        (o.finished_at IS NOT NULL AND EXISTS (
          SELECT 1 FROM operation_events WHERE operation_id = o.id AND to_phase = 'inspect'
            AND outcome_code IN ('retired', 'forced-retirement', 'runner-app-missing'))))
  ), live AS (
    SELECT r.pool_id, r.runner_id, r.slot, r.state, ${runnerCapacitySql} AS capacity, owed.id AS replaces,
      ((p.image_digest IS NOT NULL AND r.release_digest IS NOT p.image_digest)
        OR (r.state IN ('creating','starting') AND coalesce(owed.release, 0))) AS release,
      (r.config_revision < p.config_revision
        OR (r.state IN ('creating','starting') AND coalesce(owed.setup, 0))) AS setup
    FROM runners r JOIN pools p USING (pool_id)
    LEFT JOIN restoring owed ON owed.pool_id = r.pool_id AND r.create_request_key = owed.id || ':' || r.slot
    WHERE r.deleted_at IS NULL AND r.state IN (${occupying}) AND p.archived_at IS NULL${scope}
  ), rollout_slots AS (
    SELECT pool_id, runner_id, slot, state, capacity, release, setup FROM live
    UNION ALL
    SELECT pool_id, NULL, NULL, NULL, capacity, release, setup FROM restoring
    WHERE (release OR setup) AND NOT EXISTS (SELECT 1 FROM live WHERE replaces = restoring.id)
  )`;
}

/** The pool's setup progress, including capacity still being replaced. */
export async function readConfigurationRollout(
  store: BatchRunner,
  poolId: string,
): Promise<{ runners: number; outdated: number }> {
  const [rows] = await store.runBatch([
    {
      sql: `${rolloutSlotsSql(" AND p.pool_id = $poolId")}
        SELECT coalesce(sum(capacity), 0) AS runners, coalesce(sum(capacity * setup), 0) AS outdated
        FROM rollout_slots`,
      args: { $poolId: poolId, $replacement: "replace-runner" },
    },
  ]);
  const [row] = rows ?? [];
  return { runners: integer(row?.runners), outdated: integer(row?.outdated) };
}

/** Read the raw stored extra containers (including sealedEnvironment ciphertext) for server-side merge on PUT. */
export async function readStoredExtraContainers(
  store: BatchRunner,
  poolId: string,
): Promise<PoolExtraContainer[] | undefined> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT extra_containers_json AS extraContainersJson FROM pools WHERE pool_id = $poolId AND archived_at IS NULL`,
      args: { $poolId: poolId },
    },
  ]);
  const raw = rows![0]?.extraContainersJson;
  return typeof raw === "string"
    ? (JSON.parse(raw) as PoolExtraContainer[])
    : undefined;
}

/** Read the raw stored remote builder config (including sealedCredentials ciphertext) for server-side merge on PUT. */
export async function readStoredRemoteBuilder(
  store: BatchRunner,
  poolId: string,
): Promise<PoolRemoteBuilder | undefined> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT remote_builder_json AS remoteBuilderJson FROM pools WHERE pool_id = $poolId AND archived_at IS NULL`,
      args: { $poolId: poolId },
    },
  ]);
  const raw = rows![0]?.remoteBuilderJson;
  return typeof raw === "string"
    ? (JSON.parse(raw) as PoolRemoteBuilder)
    : undefined;
}

/** Only a settled Buildkite pool can replace its agents onto another queue in the same cluster. */
const canRollQueue = `EXISTS (SELECT 1 FROM pools AS p WHERE p.pool_id = $poolId
  AND p.routing_backend = 'buildkite' AND coalesce($routing, p.routing_backend) = 'buildkite'
  AND p.cluster_id = $cluster COLLATE NOCASE AND p.queue_id <> $queue COLLATE NOCASE
  AND p.queue_key <> $queueKey COLLATE NOCASE AND trim($queue) <> '' AND trim($queueKey) <> ''
  AND $hasToken = 1
  AND p.power_off = 0 AND p.delete_requested_at IS NULL AND NOT (${fleetStopPredicate})
  AND NOT EXISTS (SELECT 1 FROM budget_state WHERE ((scope_kind = 'fleet' AND scope_id = '*') OR (scope_kind = 'pool' AND scope_id = $poolId))
    AND json_extract(hold_json, '$.mode') = 'shutdown')
  AND p.image_digest IS NOT NULL AND p.image_namespace IS NOT NULL AND p.image_name IS NOT NULL
  AND ${latestPolicy("scaling_json", "pool", "$poolId")} IS NOT NULL
  AND EXISTS (SELECT 1 FROM runners WHERE pool_id = $poolId AND deleted_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM runners AS r WHERE r.pool_id = $poolId AND r.deleted_at IS NULL
    AND (r.previous_queue_json IS NOT NULL OR r.state <> 'ready' OR r.supervised OR r.app_missing
      OR r.release_digest <> p.image_digest OR r.config_revision <> p.config_revision)))`;

// Any idle source can go first. Check the largest packed app under the same
// ceilings as creation. The engine rechecks live Bunny inventory before each create.
const queueReplacementFits = `(SELECT ${runnerCeilingsAllow("slots")}
  AND (SELECT count(*) FROM runners WHERE deleted_at IS NULL AND state IN (${occupying}))
    < ${latestPolicy("application_quota", "fleet", "'*'")}
  FROM (SELECT max(${runnerCapacitySql}) AS slots FROM runners
    WHERE pool_id = $poolId AND deleted_at IS NULL))`;

/**
 * Save the runner setup. An explicit live queue move records the original route
 * until each idle app is replaced. Other routing changes require an empty pool.
 */
export async function setPoolConfiguration(
  store: BatchRunner,
  change: {
    poolId: string;
    revision: number;
    actor: string;
    now: number;
    name?: { pattern: string; prefix: string };
    routingBackend?: RoutingBackendId;
    orgSlug?: string;
    queue?: BuildkitePoolQueue;
    rollQueue?: boolean;
    token?: Uint8Array;
    region?: string;
    additionalRegions?: string[];
    runnerResources?: PoolRunnerResources;
    extraContainers?: PoolExtraContainer[];
    volumes?: PoolVolume[];
    remoteBuilder?: PoolRemoteBuilder | null;
  },
  verifyName?: (pattern: string) => Promise<void>,
): Promise<
  | "saved"
  | "not-found"
  | "revision-conflict"
  | "pool-not-empty"
  | "queue-change-capacity"
  | "operation-active"
  | "prefix-overlap"
  | "queue-in-use"
> {
  const args = { $poolId: change.poolId };
  const rolling = change.rollQueue === true;
  const route = {
    ...args,
    $routing: change.routingBackend ?? null,
    $cluster: change.queue?.clusterId ?? null,
    $queue: change.queue?.queueId ?? null,
    $queueKey: change.queue?.queueKey ?? null,
  };
  const movesRoute = `EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND (
    coalesce($routing, routing_backend) IS NOT routing_backend
    OR ($cluster IS NOT NULL AND (cluster_id IS NOT $cluster OR queue_id IS NOT $queue OR queue_key IS NOT $queueKey))))`;
  const auditId = crypto.randomUUID();
  const eligible = [
    guard(
      "not-found",
      "EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND archived_at IS NULL)",
      args,
    ),
    guard(
      "revision-conflict",
      "EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND revision = $revision)",
      { ...args, $revision: change.revision },
    ),
    guard(
      "pool-not-empty",
      rolling
        ? canRollQueue
        : `NOT ${movesRoute} OR NOT EXISTS (SELECT 1 FROM runners WHERE pool_id = $poolId AND deleted_at IS NULL)`,
      rolling ? { ...route, $hasToken: change.token?.length ? 1 : 0 } : route,
    ),
    guard(
      "operation-active",
      `NOT ${movesRoute} OR NOT EXISTS (SELECT 1 FROM operations WHERE pool_id = $poolId
      AND ${rolling ? pendingStep : "(finished_at IS NULL OR provider_effect_uncertain = 1)"})`,
      route,
    ),
    guard(
      "prefix-overlap",
      `$prefix IS NULL OR (NOT ${claimsPrefix} AND NOT EXISTS (
      SELECT 1 FROM pools WHERE pool_id <> $poolId AND archived_at IS NULL AND ${matchesPrefix(poolNamePrefix)}))`,
      { ...args, $prefix: change.name?.prefix ?? null },
    ),
    ...(rolling
      ? [guard("queue-change-capacity", queueReplacementFits, args)]
      : []),
    ...(change.queue
      ? [queueAssignmentGuard(change.poolId, change.queue, rolling)]
      : []),
  ];
  try {
    if (verifyName && change.name) {
      const [current] = await store.runBatch([
        {
          sql: "SELECT name_pattern AS pattern FROM pools WHERE pool_id = $poolId",
          args,
        },
        ...eligible,
      ]);
      if (current![0]!.pattern !== change.name.pattern)
        await verifyName(change.name.pattern);
    }
    const placementChanged = `coalesce($region, region) IS NOT region
            OR coalesce($additionalRegions, additional_regions_json) IS NOT additional_regions_json`;
    const setupChanged = `coalesce($pattern, name_pattern) IS NOT name_pattern
            OR coalesce($routing, routing_backend) IS NOT routing_backend
            OR ($routing IS NOT 'github' AND (coalesce($cluster, cluster_id) IS NOT cluster_id
              OR coalesce($queue, queue_id) IS NOT queue_id OR coalesce($queueKey, queue_key) IS NOT queue_key
              OR $token IS NOT NULL))
            OR coalesce($runnerResources, runner_resources_json) IS NOT runner_resources_json
            OR ($setExtraContainers = 1 AND $extraContainers IS NOT extra_containers_json)
            OR ($setVolumes = 1 AND $volumes IS NOT volumes_json)
            OR ($setRemoteBuilder = 1 AND $remoteBuilder IS NOT remote_builder_json)`;
    const setup = {
      ...route,
      $pattern: change.name?.pattern ?? null,
      $token: change.token ?? null,
      $region: change.region ?? null,
      $additionalRegions: change.additionalRegions
        ? JSON.stringify(change.additionalRegions)
        : null,
      $runnerResources: change.runnerResources
        ? JSON.stringify(change.runnerResources)
        : null,
      $setExtraContainers: change.extraContainers !== undefined ? 1 : 0,
      $extraContainers: change.extraContainers?.length
        ? JSON.stringify(change.extraContainers)
        : null,
      $setVolumes: change.volumes !== undefined ? 1 : 0,
      $volumes: change.volumes?.length ? JSON.stringify(change.volumes) : null,
      $setRemoteBuilder: change.remoteBuilder !== undefined ? 1 : 0,
      $remoteBuilder: change.remoteBuilder
        ? JSON.stringify(change.remoteBuilder)
        : null,
    };
    await store.runBatch([
      ...eligible,
      ...(rolling
        ? [
            {
              sql: `UPDATE runners SET previous_queue_json = (
            SELECT json_object('clusterId', cluster_id, 'queueId', queue_id, 'queueKey', queue_key)
            FROM pools WHERE pool_id = $poolId)
          WHERE pool_id = $poolId AND deleted_at IS NULL`,
              args,
            },
          ]
        : []),
      // A region-only edit changes future placement without invalidating
      // already eligible apps. Never clear an earlier setup change.
      ...(change.region !== undefined || change.additionalRegions !== undefined
        ? [
            {
              sql: `UPDATE runners AS r SET config_revision = config_revision + 1,
           planned_region = coalesce(planned_region, (SELECT region FROM pools WHERE pool_id = $poolId))
         WHERE r.pool_id=$poolId AND r.deleted_at IS NULL AND EXISTS (
           SELECT 1 FROM pools AS p WHERE p.pool_id=$poolId AND p.config_revision=r.config_revision
             AND (${placementChanged}) AND NOT (${setupChanged})
             AND coalesce(${runnerRegionSql("r")},p.region) COLLATE NOCASE IN (
               SELECT coalesce($region,p.region)
               UNION ALL SELECT value FROM json_each(coalesce($additionalRegions,p.additional_regions_json))
             )
         )`,
              args: setup,
            },
          ]
        : []),
      // Capture the departing queue before changing the pool. Other pools may
      // become its sole owner without a configuration edit of their own.
      {
        sql: `INSERT INTO operations (id, pool_id, request_key, request_hash, expected_revision, kind,
          affects_capacity, target_json, initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline, finished_at, activity_at, progress_json)
          VALUES ($id, $poolId, $id, $id, $revision, 'pool-configuration', 0,
            $target, 'github', $actor, 'pool-configuration', 0, 'done', $now, $now, $now, $now,
            CASE WHEN ${movesRoute} THEN
              (SELECT json_object('previousQueueKey', queue_key, 'previousQueueId', queue_id)
                FROM pools WHERE pool_id = $poolId)
              ELSE '{"queueUnchanged":true}' END)`,
        args: {
          ...route,
          $id: auditId,
          $revision: change.revision,
          $actor: change.actor,
          $now: change.now,
          $target: JSON.stringify({
            namePattern: change.name?.pattern,
            routingBackend: change.routingBackend,
            queue: change.queue,
            rollQueue: rolling || undefined,
            region: change.region,
            additionalRegions: change.additionalRegions,
            runnerResources: change.runnerResources,
            extraContainers: redactExtraContainers(change.extraContainers),
            volumes: change.volumes,
            ...(change.remoteBuilder !== undefined
              ? {
                  remoteBuilder:
                    change.remoteBuilder === null
                      ? null
                      : redactRemoteBuilder(change.remoteBuilder),
                }
              : {}),
            tokenRotated: !!change.token,
          }),
        },
      },
      {
        sql: `UPDATE pools SET revision = revision + 1,
          config_revision = config_revision + (${setupChanged} OR ${placementChanged}),
          name_pattern = coalesce($pattern, name_pattern),
          routing_backend = coalesce($routing, routing_backend),
          org_slug = CASE WHEN $routing = 'github' THEN NULL ELSE coalesce($org, org_slug) END,
          cluster_id = CASE WHEN $routing = 'github' THEN NULL ELSE coalesce($cluster, cluster_id) END,
          queue_id = CASE WHEN $routing = 'github' THEN NULL ELSE coalesce($queue, queue_id) END,
          queue_key = CASE WHEN $routing = 'github' THEN NULL ELSE coalesce($queueKey, queue_key) END,
          encrypted_agent_token = CASE WHEN $routing = 'github' THEN NULL ELSE coalesce($token, encrypted_agent_token) END,
          region = coalesce($region, region),
          additional_regions_json = coalesce($additionalRegions, additional_regions_json),
          runner_resources_json = coalesce($runnerResources, runner_resources_json),
          extra_containers_json = CASE WHEN $setExtraContainers = 1 THEN $extraContainers ELSE extra_containers_json END,
          volumes_json = CASE WHEN $setVolumes = 1 THEN $volumes ELSE volumes_json END,
          remote_builder_json = CASE WHEN $setRemoteBuilder = 1 THEN $remoteBuilder ELSE remote_builder_json END
          WHERE pool_id = $poolId`,
        args: { ...setup, $org: change.orgSlug ?? null },
      },
    ]);
    return "saved";
  } catch (error) {
    if (
      error instanceof GuardFailedError &&
      (error.guard === "not-found" ||
        error.guard === "revision-conflict" ||
        error.guard === "pool-not-empty" ||
        error.guard === "queue-change-capacity" ||
        error.guard === "operation-active" ||
        error.guard === "prefix-overlap" ||
        error.guard === "queue-in-use")
    )
      return error.guard;
    throw error;
  }
}

/** A pool is drained once no runner row remains and no operation is unfinished or uncertain. */
const drainedPool = `NOT EXISTS (SELECT 1 FROM runners WHERE runners.pool_id = pools.pool_id AND runners.deleted_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM operations WHERE operations.pool_id = pools.pool_id
    AND (operations.finished_at IS NULL OR operations.provider_effect_uncertain = 1))`;

/** Archiving keeps the row, its ID and all history, and removes the stored agent credential. */
const archiveColumns = (
  actor: string,
) => `archived_at = $now, archived_by = ${actor},
  revision = revision + 1, encrypted_agent_token = CASE WHEN routing_backend = 'github' THEN NULL ELSE X'00' END,
  remote_builder_json = NULL`;

/**
 * Delete a pool. A drained pool is archived at once. Otherwise the pool is
 * turned off, so the Off drain stops and removes its runners and their apps,
 * and `archiveDeletedPools` archives it once it is drained.
 */
export async function archivePool(
  store: BatchRunner,
  poolId: string,
  expectedRevision: number,
  actorId: string,
  now: number,
): Promise<"archived" | "deleting" | "not-found" | "revision-conflict"> {
  const args = { $poolId: poolId, $now: now, $actor: actorId };
  const live = "pool_id = $poolId AND archived_at IS NULL";
  try {
    const results = await store.runBatch([
      guard(
        "not-found",
        "EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND archived_at IS NULL)",
        { $poolId: poolId },
      ),
      guard(
        "revision-conflict",
        "EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND revision = $revision)",
        { $poolId: poolId, $revision: expectedRevision },
      ),
      {
        sql: `UPDATE pools SET ${archiveColumns("$actor")} WHERE ${live} AND ${drainedPool}`,
        args,
      },
      // Record the request. Turning the pool off below bumps the revision, so bump it here only when it is
      // already off.
      {
        sql: `UPDATE pools SET revision = revision + power_off,
            delete_requested_at = coalesce(delete_requested_at, $now),
            delete_requested_by = coalesce(delete_requested_by, $actor)
          WHERE ${live}`,
        args,
      },
      // Turn the pool off exactly as the power switch does.
      ...poolPowerStatements({
        poolId,
        off: true,
        actorId,
        now,
        where: "archived_at IS NULL",
      }),
      {
        sql: "SELECT archived_at IS NOT NULL AS archived FROM pools WHERE pool_id = $poolId",
        args: { $poolId: poolId },
      },
    ]);
    return results.at(-1)?.[0]?.archived === 1 ? "archived" : "deleting";
  } catch (error) {
    if (
      error instanceof GuardFailedError &&
      (error.guard === "not-found" || error.guard === "revision-conflict")
    )
      return error.guard;
    throw error;
  }
}

/** Archive each pool whose deletion was requested once it is drained, under the control loop's lease. */
export async function archiveDeletedPools(
  store: BatchRunner,
  lease: LeaseIdentity,
  now: number,
): Promise<void> {
  await store.runBatch([
    leaseGuard(lease),
    {
      sql: `UPDATE pools SET ${archiveColumns("delete_requested_by")}
        WHERE archived_at IS NULL AND delete_requested_at IS NOT NULL AND ${drainedPool}`,
      args: { $now: now },
    },
  ]);
}

export function archivedPoolsStatement(poolIds: "*" | readonly string[]) {
  return {
    sql: `SELECT pool_id FROM pools WHERE archived_at IS NOT NULL
      AND ($all OR pool_id IN (SELECT value FROM json_each($ids))) ORDER BY pool_id`,
    args: {
      $all: poolIds === "*" ? 1 : 0,
      $ids: JSON.stringify(poolIds === "*" ? [] : poolIds),
    },
  };
}

export function parseArchivedPools(
  rows: readonly Record<string, unknown>[],
): string[] {
  return rows.map(({ pool_id }) => String(pool_id));
}

export async function readArchivedPools(
  store: BatchRunner,
  poolIds: "*" | readonly string[],
) {
  const [rows] = await store.runBatch([archivedPoolsStatement(poolIds)]);
  return parseArchivedPools(rows!);
}

export interface FleetCapacity {
  applicationQuota: number;
  fleetCeiling: number;
  /** The revision the editor read; zero before the first one. */
  expectedRevision: number;
  actorId: string;
  now: number;
}

/** The pool's current runner count and the most it may have, for submission checks. */
export async function readPoolCapacity(store: BatchRunner, poolId: string) {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT
        (SELECT count(*) FROM runners WHERE pool_id = $poolId AND state IN (${occupying})) AS occupied,
        ${latestPolicy("admin_ceiling", "pool", "$poolId")} AS ceiling,
        ${latestPolicy("operating_maximum", "pool", "$poolId")} AS operatingMaximum`,
      args: { $poolId: poolId },
    },
  ]);
  const row = rows![0]!;
  return {
    occupied: integer(row.occupied),
    ceiling: optionalInteger(row.ceiling),
    operatingMaximum: optionalInteger(row.operatingMaximum),
  };
}

export function fleetCapacityStatement() {
  return {
    sql: `SELECT revision, application_quota AS applicationQuota, admin_ceiling AS fleetCeiling,
        actor_id AS actorId, changed_at AS changedAt
      FROM capacity_policy WHERE scope_kind = 'fleet' AND scope_id = '*' ORDER BY revision DESC LIMIT 1`,
  };
}

export function parseFleetCapacity(rows: readonly Record<string, unknown>[]) {
  const row = rows[0];
  return row
    ? {
        revision: integer(row.revision),
        applicationQuota: optionalInteger(row.applicationQuota),
        fleetCeiling: optionalInteger(row.fleetCeiling),
        actorId: text(row.actorId),
        changedAt: integer(row.changedAt),
      }
    : {
        revision: 0,
        applicationQuota: null,
        fleetCeiling: null,
        actorId: null,
        changedAt: null,
      };
}

export async function readFleetCapacity(store: BatchRunner) {
  const [rows] = await store.runBatch([fleetCapacityStatement()]);
  return parseFleetCapacity(rows!);
}

/** Record a new fleet capacity revision if the editor saw the current one. */
export async function setFleetCapacity(
  store: BatchRunner,
  change: FleetCapacity,
): Promise<number | null> {
  const current = `coalesce((SELECT max(revision) FROM capacity_policy WHERE scope_kind = 'fleet' AND scope_id = '*'), 0)`;
  try {
    await store.runBatch([
      guard("revision", `${current} = $expected`, {
        $expected: change.expectedRevision,
      }),
      {
        sql: `INSERT INTO capacity_policy (scope_kind, scope_id, revision, application_quota, admin_ceiling,
            actor_type, actor_id, changed_at)
          VALUES ('fleet', '*', $expected + 1, $quota, $ceiling, 'github', $actor, $now)`,
        args: {
          $expected: change.expectedRevision,
          $quota: change.applicationQuota,
          $ceiling: change.fleetCeiling,
          $actor: change.actorId,
          $now: change.now,
        },
      },
      // Every pool's target is clamped by the fleet ceiling, so advance every pool revision: an
      // operation a control-loop pass computed from the old ceiling then fails admission.
      {
        sql: "UPDATE pools SET revision = revision + 1 WHERE archived_at IS NULL",
      },
    ]);
  } catch (error) {
    if (error instanceof GuardFailedError) return null;
    throw error;
  }
  return change.expectedRevision + 1;
}

export interface OperationView {
  id: string;
  poolId: string;
  kind: string;
  phase: OperationPhase;
  errorCode: string | null;
  finishedAt: number | null;
  uncertain: boolean;
  nextAt: number;
}

/** One operation as the engine reads it, with its initiator, or null when there is none. */
export async function readOperationRecord(
  store: BatchRunner,
  operationId: string,
): Promise<EngineOperation | null> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT ${operationColumns} FROM operations WHERE id = $id`,
      args: { $id: operationId },
    },
  ]);
  const row = rows?.[0];
  return row ? readOperation(row) : null;
}

export async function readOperationView(
  store: BatchRunner,
  operationId: string,
): Promise<OperationView | null> {
  const operation = await readOperationRecord(store, operationId);
  if (!operation) return null;
  return {
    id: operation.id,
    poolId: operation.poolId,
    kind: operation.kind,
    phase: operation.phase,
    errorCode: operation.errorCode,
    finishedAt: operation.finishedAt,
    uncertain: operation.uncertain,
    nextAt: operation.nextAt,
  };
}

/** A deferred move may already own the only available app slot. Reconnect
 * the destination app to the exact replacement that created it. */
export async function readyQueueReplacements(
  store: BatchRunner,
  poolId: string,
  original?: string,
) {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT source.runner_id AS original, dest.runner_id AS successor
      FROM runners dest JOIN operations o
        ON o.id = substr(dest.create_request_key, 1, instr(dest.create_request_key, ':') - 1)
        AND dest.create_request_key = o.id || ':' || dest.slot AND o.pool_id = dest.pool_id
      JOIN runners source ON source.runner_id = o.runner_id AND source.pool_id = o.pool_id
      WHERE dest.pool_id = $pool AND dest.previous_queue_json IS NULL
        AND dest.deleted_at IS NULL AND dest.state = 'ready' AND dest.app_id IS NOT NULL
        AND o.kind = 'replace-runner' AND o.finished_at IS NOT NULL AND o.provider_effect_uncertain = 0
        AND source.previous_queue_json IS NOT NULL AND source.deleted_at IS NULL
        AND source.state = 'ready' AND source.app_id IS NOT NULL
        AND ($original IS NULL OR source.runner_id = $original)
      ORDER BY source.slot, dest.slot`,
      args: { $pool: poolId, $original: original ?? null },
    },
  ]);
  return (rows ?? []).map((row) => ({
    original: text(row.original),
    successor: text(row.successor),
  }));
}

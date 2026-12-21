/// <reference path="./sql.d.ts" />
import { Buffer } from "node:buffer";
import type { BuildkitePoolQueue } from "../../providers/buildkite.ts";
import {
  parseStoredRunnerResources,
  redactExtraContainers,
  redactRemoteBuilder,
  type PoolExtraContainer,
  type PoolRemoteBuilder,
  type PoolRunnerResources,
  type PoolVolume,
  type RunnerResourceLimits,
} from "./runner-resources.ts";
import { fleetStopPredicate } from "./policy.ts";
// A text import keeps the SQL inside a bundled manager.
import migration001 from "../migrations/001.sql" with { type: "text" };
import migration002 from "../migrations/002.sql" with { type: "text" };
import migration003 from "../migrations/003.sql" with { type: "text" };
import migration004 from "../migrations/004.sql" with { type: "text" };
import migration005 from "../migrations/005.sql" with { type: "text" };
import migration006 from "../migrations/006.sql" with { type: "text" };
import migration007 from "../migrations/007.sql" with { type: "text" };
import migration008 from "../migrations/008.sql" with { type: "text" };
import migration009 from "../migrations/009.sql" with { type: "text" };
import migration010 from "../migrations/010.sql" with { type: "text" };
import migration011 from "../migrations/011.sql" with { type: "text" };
import migration012 from "../migrations/012.sql" with { type: "text" };

import migration013 from "../migrations/013.sql" with { type: "text" };
import migration014 from "../migrations/014.sql" with { type: "text" };
import migration015 from "../migrations/015.sql" with { type: "text" };
import migration016 from "../migrations/016.sql" with { type: "text" };
import migration017 from "../migrations/017.sql" with { type: "text" };
import migration018 from "../migrations/018.sql" with { type: "text" };
import migration019 from "../migrations/019.sql" with { type: "text" };
import migration020 from "../migrations/020.sql" with { type: "text" };
import migration021 from "../migrations/021.sql" with { type: "text" };
import migration022 from "../migrations/022.sql" with { type: "text" };
import migration023 from "../migrations/023.sql" with { type: "text" };
import migration024 from "../migrations/024.sql" with { type: "text" };
import migration025 from "../migrations/025.sql" with { type: "text" };
import migration026 from "../migrations/026.sql" with { type: "text" };
import migration027 from "../migrations/027.sql" with { type: "text" };
import migration028 from "../migrations/028.sql" with { type: "text" };
import migration029 from "../migrations/029.sql" with { type: "text" };
import migration030 from "../migrations/030.sql" with { type: "text" };
import migration031 from "../migrations/031.sql" with { type: "text" };
import migration032 from "../migrations/032.sql" with { type: "text" };
import migration033 from "../migrations/033.sql" with { type: "text" };
import migration034 from "../migrations/034.sql" with { type: "text" };
import migration035 from "../migrations/035.sql" with { type: "text" };
import migration036 from "../migrations/036.sql" with { type: "text" };
import migration037 from "../migrations/037.sql" with { type: "text" };
import migration038 from "../migrations/038.sql" with { type: "text" };
import migration039 from "../migrations/039.sql" with { type: "text" };
import migration040 from "../migrations/040.sql" with { type: "text" };
import migration041 from "../migrations/041.sql" with { type: "text" };
import migration042 from "../migrations/042.sql" with { type: "text" };
import migration043 from "../migrations/043.sql" with { type: "text" };
import migration044 from "../migrations/044.sql" with { type: "text" };
import migration045 from "../migrations/045.sql" with { type: "text" };
import migration046 from "../migrations/046.sql" with { type: "text" };
import migration047 from "../migrations/047.sql" with { type: "text" };
import migration048 from "../migrations/048.sql" with { type: "text" };
import migration049 from "../migrations/049.sql" with { type: "text" };
import migration050 from "../migrations/050.sql" with { type: "text" };
import migration051 from "../migrations/051.sql" with { type: "text" };
import migration052 from "../migrations/052.sql" with { type: "text" };
import migration053 from "../migrations/053.sql" with { type: "text" };

export const migrations = [
  { version: 1, sql: migration001 },
  { version: 2, sql: migration002 },
  { version: 3, sql: migration003 },
  { version: 4, sql: migration004 },
  { version: 5, sql: migration005 },
  { version: 6, sql: migration006 },
  { version: 7, sql: migration007 },
  { version: 8, sql: migration008 },
  { version: 9, sql: migration009 },
  { version: 10, sql: migration010 },
  { version: 11, sql: migration011 },
  { version: 12, sql: migration012 },
  { version: 13, sql: migration013 },
  { version: 14, sql: migration014 },
  { version: 15, sql: migration015 },
  { version: 16, sql: migration016 },
  { version: 17, sql: migration017 },
  { version: 18, sql: migration018 },
  { version: 19, sql: migration019 },
  { version: 20, sql: migration020 },
  { version: 21, sql: migration021 },
  { version: 22, sql: migration022 },
  { version: 23, sql: migration023 },
  { version: 24, sql: migration024 },
  { version: 25, sql: migration025 },
  { version: 26, sql: migration026 },
  { version: 27, sql: migration027 },
  { version: 28, sql: migration028 },
  { version: 29, sql: migration029 },
  { version: 30, sql: migration030 },
  { version: 31, sql: migration031 },
  { version: 32, sql: migration032 },
  { version: 33, sql: migration033 },
  { version: 34, sql: migration034 },
  { version: 35, sql: migration035 },
  { version: 36, sql: migration036 },
  { version: 37, sql: migration037 },
  { version: 38, sql: migration038 },
  { version: 39, sql: migration039 },
  { version: 40, sql: migration040 },
  { version: 41, sql: migration041 },
  { version: 42, sql: migration042 },
  { version: 43, sql: migration043 },
  { version: 44, sql: migration044 },
  { version: 45, sql: migration045 },
  { version: 46, sql: migration046 },
  { version: 47, sql: migration047 },
  { version: 48, sql: migration048 },
  { version: 49, sql: migration049 },
  { version: 50, sql: migration050 },
  { version: 51, sql: migration051 },
  { version: 52, sql: migration052 },
  { version: 53, sql: migration053 },
];

// The lease must exist before a manager can fence the application migrations.
export const bootstrap = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER NOT NULL PRIMARY KEY CHECK (version > 0),
    applied_at INTEGER NOT NULL CHECK (applied_at >= 0)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS manager_lease (
    id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
    holder_id TEXT CHECK (length(holder_id) > 0),
    lease_until INTEGER CHECK (lease_until >= 0),
    fence INTEGER NOT NULL CHECK (fence >= 0),
    last_heartbeat_at INTEGER CHECK (last_heartbeat_at >= 0),
    CHECK ((holder_id IS NULL) = (lease_until IS NULL))
  ) STRICT;
  INSERT INTO manager_lease (id, fence) VALUES (1, 0) ON CONFLICT (id) DO NOTHING;
`;

export interface ManagerLease {
  readonly holderId: string;
  readonly fence: number;
  readonly leaseUntil: number;
}

export type LeaseIdentity = Pick<ManagerLease, "holderId" | "fence">;

export interface SessionRecord {
  tokenHash: string;
  githubUserId: number;
  login: string;
  csrfVerifier: string;
  expiresAt: number;
  absoluteExpiresAt: number;
  revokedAt: number | null;
  accessRevision?: number;
}

export interface SessionStore {
  create(record: SessionRecord, signal?: AbortSignal): Promise<void>;
  find(tokenHash: string, signal?: AbortSignal): Promise<SessionRecord | null>;
  touch(
    tokenHash: string,
    expiresAt: number,
    signal?: AbortSignal,
  ): Promise<void>;
  revoke(
    tokenHash: string,
    revokedAt: number,
    signal?: AbortSignal,
  ): Promise<void>;
}

export type SessionRow = Omit<SessionRecord, "tokenHash" | "csrfVerifier"> & {
  tokenHash: Uint8Array;
  csrfVerifier: Uint8Array;
};

export const insertSessionSql = `
  INSERT INTO web_sessions (
    token_hash, github_user_id, github_login, csrf_verifier, expires_at, absolute_expires_at, revoked_at
  )
  VALUES (?, ?, ?, ?, ?, ?, ?)
`;

export const findSessionSql = `
  SELECT token_hash AS tokenHash, github_user_id AS githubUserId, github_login AS login,
    csrf_verifier AS csrfVerifier, expires_at AS expiresAt, absolute_expires_at AS absoluteExpiresAt,
    revoked_at AS revokedAt, (SELECT revision FROM access_policy WHERE id = 1) AS accessRevision
  FROM web_sessions WHERE token_hash = ?
`;

export const touchSessionSql = `
  UPDATE web_sessions SET expires_at = ? WHERE token_hash = ? AND revoked_at IS NULL
`;

export const revokeSessionSql = `
  UPDATE web_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL
`;

function sessionTime(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("Invalid session timestamp");
  }
  return value;
}

export function sessionDigest(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value))
    throw new RangeError("Invalid session digest");
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value)
    throw new RangeError("Invalid session digest");
  return bytes;
}

export function insertSessionArgs(record: SessionRecord) {
  if (
    !Number.isSafeInteger(record.githubUserId) ||
    record.githubUserId < 1 ||
    !record.login.trim()
  ) {
    throw new RangeError("Invalid GitHub session identity");
  }
  return [
    sessionDigest(record.tokenHash),
    record.githubUserId,
    record.login,
    sessionDigest(record.csrfVerifier),
    sessionTime(record.expiresAt),
    sessionTime(record.absoluteExpiresAt),
    record.revokedAt === null ? null : sessionTime(record.revokedAt),
  ] as const;
}

export function touchSessionArgs(tokenHash: string, expiresAt: number) {
  return [sessionTime(expiresAt), sessionDigest(tokenHash)] as const;
}

export function revokeSessionArgs(tokenHash: string, revokedAt: number) {
  return [sessionTime(revokedAt), sessionDigest(tokenHash)] as const;
}

export function readSession(
  row: SessionRow | undefined | null,
): SessionRecord | null {
  if (!row) return null;
  if (row.tokenHash.byteLength !== 32 || row.csrfVerifier.byteLength !== 32) {
    throw new Error("Invalid stored session digest");
  }
  return {
    tokenHash: Buffer.from(row.tokenHash).toString("base64url"),
    githubUserId: row.githubUserId,
    login: row.login,
    csrfVerifier: Buffer.from(row.csrfVerifier).toString("base64url"),
    expiresAt: sessionTime(row.expiresAt),
    absoluteExpiresAt: sessionTime(row.absoluteExpiresAt),
    ...(row.accessRevision ? { accessRevision: row.accessRevision } : {}),
    revokedAt: row.revokedAt === null ? null : sessionTime(row.revokedAt),
  };
}

export interface OperationSubmission {
  poolId: string;
  runnerId?: string;
  /** A current proof clears the restart hint without changing the pool revision. */
  expectedRestartAt?: number;
  requestKey: string;
  requestHash: string;
  expectedRevision: number;
  kind: string;
  affectsCapacity: boolean;
  targetJson: string;
  previousImage?: string;
  initiatorType: string;
  initiatorId: string;
  reason: string;
  intentId?: string;
  retryOf?: string;
  policyRevision: number;
  deadline: number;
  /** The control loop's lease. When given, the insert commits only while it is still held. */
  fence?: LeaseIdentity;
}

export type OperationSubmissionResult =
  | { status: "accepted"; operationId: string; replayed: boolean }
  | {
      status: "conflict";
      reason: "request_key" | "revision" | "pool_off";
      currentRevision: number;
    }
  | {
      status: "conflict";
      reason: "active_operation";
      currentRevision: number;
      activeOperationId: string;
    }
  | { status: "not_found"; resource: "pool" | "runner" }
  | { status: "lease_lost" };

export class ControlStoreBusyError extends Error {
  constructor() {
    super("The control store is busy");
    this.name = "ControlStoreBusyError";
  }
}

export class IncompatibleMigrationHistoryError extends Error {
  constructor() {
    super("The control store migration history is incompatible");
    this.name = "IncompatibleMigrationHistoryError";
  }
}

export const databaseTime = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
export const pruneExpiredSessionsSql = `
  DELETE FROM web_sessions WHERE expires_at <= ${databaseTime}
`;

export interface SubmissionState {
  revision: number;
  priorId: string | null;
  priorHash: string | null;
  runnerExists: 0 | 1;
  blockedByPower: 0 | 1;
  activeId: string | null;
}

export function isShutdownRecovery(reason: string): boolean {
  return (
    reason === "budget-shutdown-recovery" || reason === "fleet-stop-recovery"
  );
}

/** A drain can use the recovery lane while another operation only reads startup evidence. */
export function startupReadback(operation: string): string {
  return `(
    (${operation}.finished_at IS NOT NULL AND ${operation}.provider_effect_uncertain = 1
      AND json_extract(${operation}.progress_json, '$.step') IS 'create')
    OR (pools.power_off = 1 AND ${operation}.finished_at IS NULL
      AND json_extract(${operation}.progress_json, '$.step') IS 'verify')
  )`;
}

export const submissionStateSql = `
  SELECT pools.revision, prior.id AS priorId, prior.request_hash AS priorHash,
    (pools.power_off = 1 AND $requiresPower = 1) AS blockedByPower,
    ($runnerId IS NULL OR EXISTS(
      SELECT 1 FROM runners WHERE pool_id = $poolId AND runner_id = $runnerId
        AND ($expectedRestartAt IS NULL OR EXISTS (
          SELECT 1 FROM runner_credentials WHERE runner_id = $runnerId
            AND revoked_at IS NULL AND restart_at = $expectedRestartAt))
    )) AS runnerExists,
    coalesce(
      (SELECT id FROM operations
       WHERE pool_id = $poolId AND affects_capacity = 1
         AND (finished_at IS NULL OR provider_effect_uncertain = 1)
         AND ($affectsCapacity = 1 OR ($recoveryLane IS NOT NULL AND (
           NOT ${startupReadback("operations")}
           OR json_extract(progress_json, '$.runnerId') IS $runnerId
         )))),
      (SELECT recovery.id FROM runners AS candidate JOIN operations AS recovery USING (runner_id)
       WHERE candidate.pool_id = $poolId AND candidate.deleted_at IS NULL
         AND recovery.reason IN ('budget-shutdown-recovery', 'fleet-stop-recovery')
         AND ($affectsCapacity = 1 OR coalesce(json_extract(recovery.target_json, '$.recoveryLane'), 'busy') IS $recoveryLane)
         AND (recovery.finished_at IS NULL OR recovery.provider_effect_uncertain = 1) LIMIT 1),
      (SELECT parked.id FROM operations AS parked
       WHERE parked.pool_id = $poolId AND parked.affects_capacity = 1 AND $affectsCapacity = 1
         AND json_extract(parked.progress_json, '$.pausedForShutdown') = 1
         AND CASE WHEN pools.power_off = 1 OR EXISTS (SELECT 1 FROM budget_state
           WHERE ((scope_kind = 'fleet' AND scope_id = '*') OR (scope_kind = 'pool' AND scope_id = $poolId))
             AND json_extract(hold_json, '$.mode') = 'shutdown')
           THEN $budgetShutdown = 0
           WHEN $fleetStopScaleToZero = 1 AND (${fleetStopPredicate}) THEN 0
           ELSE $explicitScaleToZero = 0 OR EXISTS (SELECT 1 FROM runners AS original
             WHERE original.pool_id = $poolId AND original.deleted_at IS NULL
               AND original.runner_id = json_extract(parked.progress_json, '$.thenRetire'))
         END LIMIT 1),
      (SELECT id FROM operations
       WHERE pool_id = $poolId AND runner_id = $runnerId
         AND (finished_at IS NULL OR provider_effect_uncertain = 1))
    ) AS activeId
  FROM pools LEFT JOIN operations AS prior
    ON prior.pool_id = pools.pool_id AND prior.request_key = $requestKey
  WHERE pools.pool_id = $poolId AND pools.archived_at IS NULL
`;

export function submissionStateArgs(command: OperationSubmission) {
  const recoveryLane = isShutdownRecovery(command.reason)
    ? ((JSON.parse(command.targetJson) as { recoveryLane?: string })
        .recoveryLane ?? "busy")
    : null;
  const scale =
    command.kind === "scale"
      ? (JSON.parse(command.targetJson) as {
          shutdown?: boolean;
          fleetStop?: boolean;
          runners?: number;
        } | null)
      : null;
  return {
    $poolId: command.poolId,
    $runnerId: command.runnerId ?? null,
    $expectedRestartAt: command.expectedRestartAt ?? null,
    $requestKey: command.requestKey,
    $affectsCapacity: Number(command.affectsCapacity),
    $budgetShutdown: Number(
      command.initiatorType === "system" && scale?.shutdown === true,
    ),
    $fleetStopScaleToZero: Number(
      command.initiatorType === "system" &&
        scale?.fleetStop === true &&
        scale.runners === 0,
    ),
    $explicitScaleToZero: Number(
      command.initiatorType !== "system" && scale?.runners === 0,
    ),
    $recoveryLane: recoveryLane,
    $requiresPower: Number(
      command.kind === "replace-runner" ||
        (command.kind === "scale" &&
          !(command.initiatorType === "system" && scale?.shutdown === true)),
    ),
  };
}

export function alreadyDecided(
  command: OperationSubmission,
  state: SubmissionState | undefined,
): OperationSubmissionResult | null {
  if (!state) return { status: "not_found", resource: "pool" };
  const {
    revision: currentRevision,
    priorId,
    priorHash,
    runnerExists,
    blockedByPower,
    activeId,
  } = state;
  if (!Number.isSafeInteger(currentRevision))
    throw new Error("Invalid pool revision");
  if (priorId !== null) {
    if (priorHash !== command.requestHash) {
      return { status: "conflict", reason: "request_key", currentRevision };
    }
    return { status: "accepted", operationId: priorId, replayed: true };
  }
  if (currentRevision !== command.expectedRevision) {
    return { status: "conflict", reason: "revision", currentRevision };
  }
  if (blockedByPower === 1)
    return { status: "conflict", reason: "pool_off", currentRevision };
  if (!runnerExists) return { status: "not_found", resource: "runner" };
  if (activeId !== null) {
    return {
      status: "conflict",
      reason: "active_operation",
      currentRevision,
      activeOperationId: activeId,
    };
  }
  if (!Number.isSafeInteger(currentRevision + 1))
    throw new Error("The pool revision cannot advance");
  return null;
}

export const insertOperationSql = `
  INSERT INTO operations (
    id, pool_id, runner_id, request_key, request_hash, expected_revision, kind,
    affects_capacity, target_json, previous_image, initiator_type, initiator_id,
    reason, intent_id, retry_of, policy_revision, phase, next_at, deadline
  )
  SELECT $id, $poolId, $runnerId, $requestKey, $requestHash, $expectedRevision, $kind,
    $affectsCapacity, $targetJson, $previousImage, $initiatorType, $initiatorId,
    $reason, $intentId, $retryOf, $policyRevision, 'inspect',
    coalesce($nextAt, ${databaseTime}), $deadline
  WHERE EXISTS (
    SELECT 1 FROM (${submissionStateSql}) AS state
    WHERE state.priorId IS NULL AND state.revision = $expectedRevision
      AND state.revision < ${Number.MAX_SAFE_INTEGER}
      AND state.runnerExists = 1 AND state.blockedByPower = 0 AND state.activeId IS NULL
  )
`;

export function insertOperationArgs(
  command: OperationSubmission,
  id: string,
  nextAt: number | null,
) {
  return {
    ...submissionStateArgs(command),
    $id: id,
    $requestHash: command.requestHash,
    $expectedRevision: command.expectedRevision,
    $kind: command.kind,
    $targetJson: command.targetJson,
    $previousImage: command.previousImage ?? null,
    $initiatorType: command.initiatorType,
    $initiatorId: command.initiatorId,
    $reason: command.reason,
    $intentId: command.intentId ?? null,
    $retryOf: command.retryOf ?? null,
    $policyRevision: command.policyRevision,
    $nextAt: nextAt,
    $deadline: command.deadline,
  };
}

// This must follow the guarded INSERT on the same SQLite connection.
// A missing revision match attempts NULL and aborts the transaction.
export const advanceRevisionSql = `
  UPDATE pools
  SET revision = CASE WHEN revision = $expectedRevision THEN revision + 1 ELSE NULL END
  WHERE pool_id = $poolId AND changes() = 1
`;

/** A provider observation takes precedence over the region pinned at create. */
export const runnerRegionSql = (alias: "runners" | "r") =>
  `coalesce((SELECT region FROM pods WHERE runner_id = ${alias}.runner_id
    ORDER BY first_seen_at DESC LIMIT 1), ${alias}.planned_region)`;

export function additionalRegionsFromJson(value: unknown) {
  return typeof value === "string" && value !== "[]"
    ? { additionalRegions: JSON.parse(value) as string[] }
    : {};
}

/** A live Buildkite app still registered on the source queue during a move. */
export interface RunnerQueue {
  previousQueue?: BuildkitePoolQueue;
}

export function runnerQueue(json: unknown): RunnerQueue {
  return typeof json === "string"
    ? { previousQueue: JSON.parse(json) as BuildkitePoolQueue }
    : {};
}

export interface RunnerRecord extends RunnerQueue {
  runnerId: string;
  slot: number;
  plannedName: string;
  plannedRegion?: string;
  appId: string | null;
  releaseDigest: string;
  releaseVersion?: string;
  state: string;
  upgradeRegistrationTimedOut?: true;
  failedQueueSuccessor?: true;
  resourceLimits?: RunnerResourceLimits;
  sizeLabel?: string;
}

export type RunnerRecordRow = Omit<
  RunnerRecord,
  | "plannedRegion"
  | "previousQueue"
  | "upgradeRegistrationTimedOut"
  | "failedQueueSuccessor"
  | "resourceLimits"
  | "sizeLabel"
  | "releaseVersion"
> & {
  plannedRegion: string | null;
  previousQueueJson: string | null;
  releaseVersion: string | null;
  poolId: string;
  upgradeRegistrationTimedOut: number | null;
  failedQueueSuccessor: number;
  resourceLimitsJson: string | null;
  sizeLabel: string | null;
};

export type RoutingBackendId = "buildkite" | "github" | "shared";

/** Pool settings without the encrypted agent token, and its runners that are not yet deleted. */
export interface PoolRecord {
  poolId: string;
  /** Operation submissions must name this revision. */
  revision: number;
  routingBackend?: RoutingBackendId;
  queueId: string | null;
  queueKey: string | null;
  region: string;
  additionalRegions?: string[];
  namePattern: string;
  desiredVersion: string;
  powerOff?: true;
  /** Set once deletion was requested: the pool is off and is archived when its runners are gone. */
  deleting?: true;
  runnerResources?: PoolRunnerResources;
  extraContainers?: PoolExtraContainer[];
  volumes?: PoolVolume[];
  remoteBuilder?: PoolRemoteBuilder;
  runners: RunnerRecord[];
}

export type PoolRecordRow = Omit<
  PoolRecord,
  | "runners"
  | "additionalRegions"
  | "powerOff"
  | "deleting"
  | "runnerResources"
  | "extraContainers"
  | "volumes"
  | "remoteBuilder"
> & {
  additionalRegionsJson: string;
  powerOff: number;
  deleting: number;
  runnerResourcesJson: string | null;
  extraContainersJson: string | null;
  volumesJson: string | null;
  remoteBuilderJson: string | null;
};

/** Every pool, or only the listed pool IDs. */
export type PoolSelection = "*" | readonly string[];

const selectedPool =
  "($all = 1 OR pool_id IN (SELECT value FROM json_each($poolIds)))";

export const listPoolsSql = `
  SELECT pool_id AS poolId, revision, routing_backend AS routingBackend, queue_id AS queueId, queue_key AS queueKey, region,
    additional_regions_json AS additionalRegionsJson, name_pattern AS namePattern, desired_version AS desiredVersion,
    power_off AS powerOff, delete_requested_at IS NOT NULL AS deleting,
    runner_resources_json AS runnerResourcesJson,
    extra_containers_json AS extraContainersJson,
    volumes_json AS volumesJson,
    remote_builder_json AS remoteBuilderJson
  FROM pools WHERE archived_at IS NULL AND ${selectedPool}
  ORDER BY pool_id
`;

/** Only a failed create-first replacement of an app still on the source queue.
 * A pool can have unrelated starts, and a digest failure has no timeout marker. */
export const failedQueueSuccessorSql = `runners.state = 'starting' AND runners.app_id IS NOT NULL
  AND runners.previous_queue_json IS NULL AND runners.supervised = 0 AND EXISTS (
    SELECT 1 FROM operations o JOIN runners source ON source.runner_id = o.runner_id AND source.pool_id = o.pool_id
    WHERE o.id = substr(runners.create_request_key, 1, length(runners.create_request_key) - length(runners.slot) - 1)
      AND runners.create_request_key = o.id || ':' || runners.slot AND o.pool_id = runners.pool_id
      AND o.kind = 'replace-runner' AND o.phase = 'needs_attention' AND o.provider_effect_uncertain = 0
      AND o.error_code IN ('registration-timeout', 'container-digest-mismatch')
      AND source.previous_queue_json IS NOT NULL AND source.deleted_at IS NULL AND source.state = 'ready'
      AND source.app_id IS NOT NULL AND source.app_id <> runners.app_id)`;

export const listRunnersSql = `
  SELECT pool_id AS poolId, runner_id AS runnerId, slot, planned_name AS plannedName,
    planned_region AS plannedRegion,
    app_id AS appId, release_digest AS releaseDigest, release_version AS releaseVersion, state,
    nullif(json_remove(resource_limits_json, '$.sidecarPins'), '{}') AS resourceLimitsJson,
    size_label AS sizeLabel,
    previous_queue_json AS previousQueueJson,
    (${failedQueueSuccessorSql}) AS failedQueueSuccessor,
    CASE WHEN state = 'starting' AND registration_timeout = 'upgrade' THEN 1 END AS upgradeRegistrationTimedOut
  FROM runners WHERE deleted_at IS NULL AND ${selectedPool}
  ORDER BY pool_id, slot
`;

export function listPoolsArgs(selection: PoolSelection) {
  if (
    selection !== "*" &&
    (!Array.isArray(selection) ||
      selection.some((id) => typeof id !== "string"))
  ) {
    throw new TypeError("Select every pool with * or pass a list of pool IDs");
  }
  return {
    $all: selection === "*" ? 1 : 0,
    $poolIds: JSON.stringify(selection === "*" ? [] : selection),
  };
}

export function assemblePools(
  pools: readonly PoolRecordRow[],
  runners: readonly RunnerRecordRow[],
): PoolRecord[] {
  const byPool = new Map(
    pools.map(
      ({
        powerOff,
        deleting,
        additionalRegionsJson,
        runnerResourcesJson,
        extraContainersJson,
        volumesJson,
        remoteBuilderJson,
        ...pool
      }) => [
        pool.poolId,
        {
          ...pool,
          ...additionalRegionsFromJson(additionalRegionsJson),
          ...(powerOff === 1 ? { powerOff: true as const } : {}),
          ...(deleting === 1 ? { deleting: true as const } : {}),
          ...(runnerResourcesJson
            ? {
                runnerResources:
                  parseStoredRunnerResources(runnerResourcesJson),
              }
            : {}),
          ...(extraContainersJson
            ? (() => {
                const extraContainers = redactExtraContainers(
                  JSON.parse(extraContainersJson) as PoolExtraContainer[],
                );
                return extraContainers ? { extraContainers } : {};
              })()
            : {}),
          ...(volumesJson
            ? { volumes: JSON.parse(volumesJson) as PoolVolume[] }
            : {}),
          ...(remoteBuilderJson
            ? (() => {
                const remoteBuilder = redactRemoteBuilder(
                  JSON.parse(remoteBuilderJson) as PoolRemoteBuilder,
                );
                return remoteBuilder ? { remoteBuilder } : {};
              })()
            : {}),
          runners: [] as RunnerRecord[],
        },
      ],
    ),
  );
  for (const {
    poolId,
    plannedRegion,
    upgradeRegistrationTimedOut,
    failedQueueSuccessor,
    previousQueueJson,
    resourceLimitsJson,
    sizeLabel,
    releaseVersion,
    ...runner
  } of runners) {
    byPool.get(poolId)?.runners.push({
      ...runner,
      ...(plannedRegion ? { plannedRegion } : {}),
      ...runnerQueue(previousQueueJson),
      ...(releaseVersion ? { releaseVersion } : {}),
      ...(failedQueueSuccessor ? { failedQueueSuccessor: true } : {}),
      ...(upgradeRegistrationTimedOut
        ? { upgradeRegistrationTimedOut: true }
        : {}),
      ...(resourceLimitsJson
        ? {
            resourceLimits: JSON.parse(
              resourceLimitsJson,
            ) as RunnerResourceLimits,
          }
        : {}),
      ...(sizeLabel ? { sizeLabel } : {}),
    });
  }
  return [...byPool.values()];
}

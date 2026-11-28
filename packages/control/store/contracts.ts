import { readFileSync } from "node:fs";

export const migrations = [{
  version: 1,
  sql: readFileSync(new URL("../migrations/001.sql", import.meta.url), "utf8"),
}];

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

export interface OperationSubmission {
  poolId: string;
  runnerId?: string;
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
}

export type OperationSubmissionResult =
  | { status: "accepted"; operationId: string; replayed: boolean }
  | { status: "conflict"; reason: "request_key" | "revision"; currentRevision: number }
  | { status: "conflict"; reason: "active_operation"; currentRevision: number; activeOperationId: string }
  | { status: "not_found"; resource: "pool" | "runner" };

export class ControlStoreBusyError extends Error {
  constructor() {
    super("The control store is busy");
    this.name = "ControlStoreBusyError";
  }
}

export const databaseTime = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

export interface SubmissionState {
  revision: number;
  priorId: string | null;
  priorHash: string | null;
  runnerExists: 0 | 1;
  activeId: string | null;
}

export const submissionStateSql = `
  SELECT pools.revision, prior.id AS priorId, prior.request_hash AS priorHash,
    ($runnerId IS NULL OR EXISTS(
      SELECT 1 FROM runners WHERE pool_id = $poolId AND runner_id = $runnerId
    )) AS runnerExists,
    (SELECT id FROM operations
     WHERE pool_id = $poolId AND (finished_at IS NULL OR provider_effect_uncertain = 1)
       AND ((affects_capacity = 1 AND $affectsCapacity = 1) OR runner_id = $runnerId)
     LIMIT 1) AS activeId
  FROM pools LEFT JOIN operations AS prior
    ON prior.pool_id = pools.pool_id AND prior.request_key = $requestKey
  WHERE pools.pool_id = $poolId
`;

export function submissionStateArgs(command: OperationSubmission) {
  return {
    $poolId: command.poolId,
    $runnerId: command.runnerId ?? null,
    $requestKey: command.requestKey,
    $affectsCapacity: Number(command.affectsCapacity),
  };
}

export function alreadyDecided(
  command: OperationSubmission,
  state: SubmissionState | undefined,
): OperationSubmissionResult | null {
  if (!state) return { status: "not_found", resource: "pool" };
  const { revision: currentRevision, priorId, priorHash, runnerExists, activeId } = state;
  if (!Number.isSafeInteger(currentRevision)) throw new Error("Invalid pool revision");
  if (priorId !== null) {
    if (priorHash !== command.requestHash) {
      return { status: "conflict", reason: "request_key", currentRevision };
    }
    return { status: "accepted", operationId: priorId, replayed: true };
  }
  if (currentRevision !== command.expectedRevision) {
    return { status: "conflict", reason: "revision", currentRevision };
  }
  if (!runnerExists) return { status: "not_found", resource: "runner" };
  if (activeId !== null) {
    return { status: "conflict", reason: "active_operation", currentRevision, activeOperationId: activeId };
  }
  if (!Number.isSafeInteger(currentRevision + 1)) throw new Error("The pool revision cannot advance");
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
      AND state.runnerExists = 1 AND state.activeId IS NULL
  )
`;

export function insertOperationArgs(command: OperationSubmission, id: string, nextAt: number | null) {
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

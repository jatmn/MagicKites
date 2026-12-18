import {
  guard,
  GuardFailedError,
  type BatchRunner,
  type BatchStatement,
} from "./batch.ts";
import {
  advanceRevisionSql,
  insertOperationArgs,
  insertOperationSql,
  type OperationSubmission,
  type PoolRecord,
} from "./contracts.ts";
import { fleetForceStopReason, fleetStopReason } from "./policy.ts";

/**
 * `pause` pauses every runner for an hour, `stop` sets a lasting stop on every pool that drains idle runners,
 * and `force-stop` sets that stop so its drains remove every runner at once, ending running jobs.
 */
export type FleetMaintenanceAction = "pause" | "stop" | "force-stop";

export async function applyFleetMaintenance(
  store: BatchRunner,
  action: FleetMaintenanceAction,
  pools: readonly PoolRecord[],
  actor: string,
  now: number,
): Promise<"saved" | "fleet-changed" | "operation-active"> {
  const statements: BatchStatement[] = [
    guard(
      "fleet-changed",
      `(SELECT count(*) FROM pools WHERE archived_at IS NULL) = $count AND NOT EXISTS (
      SELECT 1 FROM json_each($pools) AS selected
      WHERE NOT EXISTS (SELECT 1 FROM pools
        WHERE archived_at IS NULL AND pool_id = json_extract(selected.value, '$.poolId')
          AND revision = json_extract(selected.value, '$.revision'))
    )`,
      {
        $count: pools.length,
        $pools: JSON.stringify(
          pools.map(({ poolId, revision }) => ({ poolId, revision })),
        ),
      },
    ),
  ];

  for (const { poolId, runners } of pools) {
    statements.push(
      guard(
        "fleet-changed",
        `(SELECT count(*) FROM runners WHERE pool_id = $poolId AND deleted_at IS NULL) = $count
      AND NOT EXISTS (SELECT 1 FROM runners WHERE pool_id = $poolId AND deleted_at IS NULL
        AND runner_id NOT IN (SELECT value FROM json_each($runnerIds)))`,
        {
          $poolId: poolId,
          $count: runners.length,
          $runnerIds: JSON.stringify(runners.map(({ runnerId }) => runnerId)),
        },
      ),
    );
  }

  if (action === "pause") {
    for (const pool of pools) {
      statements.push(
        guard(
          "operation-active",
          `NOT EXISTS (SELECT 1 FROM operations WHERE pool_id = $poolId
          AND affects_capacity = 1 AND (finished_at IS NULL OR provider_effect_uncertain = 1))`,
          { $poolId: pool.poolId },
        ),
      );
      let revision = pool.revision;
      for (const runner of pool.runners) {
        const id = crypto.randomUUID();
        const command: OperationSubmission = {
          poolId: pool.poolId,
          runnerId: runner.runnerId,
          requestKey: `fleet:${id}`,
          requestHash: id,
          expectedRevision: revision,
          kind: "pause-agent",
          affectsCapacity: false,
          targetJson: JSON.stringify({
            runnerId: runner.runnerId,
            timeoutMinutes: 60,
            fleetPause: true,
          }),
          initiatorType: "github",
          initiatorId: actor,
          reason: "fleet-pause",
          policyRevision: revision,
          deadline: now + 15 * 60_000,
        };
        statements.push(
          guard(
            "fleet-changed",
            "EXISTS (SELECT 1 FROM runners WHERE pool_id = $poolId AND runner_id = $runnerId AND state = 'ready')",
            { $poolId: pool.poolId, $runnerId: runner.runnerId },
          ),
          {
            sql: insertOperationSql,
            args: insertOperationArgs(command, id, now),
          },
          {
            sql: advanceRevisionSql,
            args: { $poolId: pool.poolId, $expectedRevision: revision },
          },
          guard("operation-active", "changes() = 1"),
        );
        revision++;
      }
    }
  } else {
    const force = action === "force-stop";
    for (const { poolId } of pools) {
      const args = { $poolId: poolId };
      statements.push(
        {
          sql: `INSERT INTO pool_events (pool_id, occurred_at, actor_type, actor_id, kind, before_json, after_json)
          SELECT pool_id, $now, 'github', $actor, 'override',
            json_object('schedule', json(schedule_json), 'override',
              CASE WHEN override_kind IS NULL THEN NULL ELSE json_object('kind', override_kind, 'count', override_count, 'until', override_until) END),
            json_object('schedule', json(schedule_json), 'override', json_object('kind', 'stop', 'count', NULL, 'until', NULL)${force ? ", 'force', json('true')" : ""})
          FROM pools WHERE pool_id = $poolId`,
          args: { ...args, $now: now, $actor: actor },
        },
        {
          sql: `UPDATE pools SET override_kind = 'stop', override_count = NULL, override_until = NULL, revision = revision + 1,
            stop_reason = $reason, stop_intent_at = $now
          WHERE pool_id = $poolId`,
          args: {
            ...args,
            $reason: force ? fleetForceStopReason : fleetStopReason,
            $now: now,
          },
        },
      );
    }
  }

  try {
    await store.runBatch(statements);
    return "saved";
  } catch (error) {
    if (
      error instanceof GuardFailedError &&
      (error.guard === "fleet-changed" || error.guard === "operation-active")
    )
      return error.guard;
    throw error;
  }
}

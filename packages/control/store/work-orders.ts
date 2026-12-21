import type {
  BuildkiteLiveJobsSnapshot,
  LiveJobQueue,
} from "../../providers/buildkite.ts";
import {
  GuardFailedError,
  guard,
  leaseGuard,
  type BatchRunner,
} from "./batch.ts";
import type { LeaseIdentity } from "./contracts.ts";
import { readHolds, toHeldJob } from "./github-approvals.ts";
import { runnerGuard, type RunnerProof } from "./runner-credentials.ts";
import { activePoolQueues } from "./policy.ts";

// A long-running job can outlive the last queue observation. Keep its
// dispatched claim for the entire reconciliation window after it closes.
export const sharedHistoryWindowMs = 86_400_000;
const startWindow = 60_000;
const registrationRetry = 30_000;
// The listener can spend its first minute waiting for GitHub to assign work.
// Allow another minute for the event or reconciliation to confirm the match.
const githubStartGrace = 120_000;

/** Include both queues while a live Buildkite pool changes queues. */
export async function readLiveJobQueues(
  store: BatchRunner,
): Promise<LiveJobQueue[]> {
  const [rows] = await store.runBatch([
    {
      sql: `SELECT DISTINCT lower(cluster_id) AS clusterId, lower(queue_id) AS queueId FROM ${activePoolQueues}`,
    },
  ]);
  return rows as unknown as LiveJobQueue[];
}

/** Resolve ownership across the installation before applying dashboard grants.
 * A queue key may be shared by different clusters, or an ID by fixed pools. */
const ownedJobQueues = `(
  SELECT * FROM (
    SELECT pool_id AS poolId, lower(queue_id) AS queueId, queue_key AS queueKey,
      count(*) OVER (PARTITION BY lower(queue_id)) AS idOwners,
      count(*) OVER (PARTITION BY queue_key) AS keyOwners
    FROM ${activePoolQueues}
  ) WHERE idOwners = 1
)`;

export async function readJobQueueOwners(store: BatchRunner) {
  const [rows] = await store.runBatch([
    { sql: `SELECT * FROM ${ownedJobQueues}` },
  ]);
  return rows as unknown as {
    poolId: string;
    queueId: string;
    queueKey: string;
    keyOwners: number;
  }[];
}

/** A single provider snapshot serves every shared pool. Never acquire a job
 * with an extra tag constraint or infer a pool from an ambiguous queue key. */
export async function syncBuildkiteJobs(
  store: BatchRunner,
  lease: LeaseIdentity,
  snapshot: BuildkiteLiveJobsSnapshot,
) {
  const rows = [...snapshot.waiting, ...snapshot.running]
    .filter(
      (job) =>
        job.queuedAt !== null &&
        (job.acquisitionOrder !== undefined || job.state === "running"),
    )
    // The dashboard sorts waiting jobs by priority. Restore provider receipt order before assigning IDs.
    .sort(
      (a, b) =>
        (a.acquisitionOrder ?? Infinity) - (b.acquisitionOrder ?? Infinity),
    )
    .map((job) => ({
      id: job.id,
      queueId: job.queueId?.toLowerCase(),
      queue: job.queue ?? (job.agentQueryRules.length === 0 ? "default" : null),
      at: job.queuedAt,
      priority: job.priority,
      state: job.state === "running" ? "running" : "waiting",
    }));
  await store.runBatch([
    leaseGuard(lease),
    {
      sql: `UPDATE queue_receipts SET state = 'expired'
            WHERE buildkite_id IS NOT NULL AND state IN ('waiting', 'running')`,
    },
    {
      sql: `INSERT INTO queue_receipts (buildkite_id, pool_id, queue_key, arrived_at, priority, observed_at, state)
            SELECT item.value ->> '$.id', p.pool_id, p.queue_key, item.value ->> '$.at', item.value ->> '$.priority',
              {{now}}, item.value ->> '$.state'
            FROM json_each($rows) item JOIN ${ownedJobQueues} q ON q.queueKey = item.value ->> '$.queue'
              AND q.keyOwners = 1
              AND (item.value ->> '$.queueId' IS NULL OR q.queueId = item.value ->> '$.queueId')
            JOIN pools p ON p.pool_id = q.poolId AND lower(p.queue_id) = q.queueId
            WHERE p.routing_backend = 'shared' AND p.archived_at IS NULL
            ORDER BY item.key
            ON CONFLICT(buildkite_id) DO UPDATE SET pool_id = excluded.pool_id, queue_key = excluded.queue_key, priority = excluded.priority,
              observed_at = excluded.observed_at, state = excluded.state`,
      args: { $rows: JSON.stringify(rows) },
    },
    {
      sql: `DELETE FROM queue_receipts WHERE id IN (SELECT id FROM queue_receipts
              WHERE buildkite_id IS NOT NULL AND observed_at < {{now}} - ${sharedHistoryWindowMs}
              AND NOT EXISTS (SELECT 1 FROM runner_claims WHERE job_id = queue_receipts.id
                AND (finished_at IS NULL OR (dispatched_at IS NOT NULL AND finished_at >= {{now}} - ${sharedHistoryWindowMs})))
              LIMIT 64)`,
    },
  ]);
}

export const expireOrders = {
  sql: `UPDATE runner_claims SET finished_at = coalesce(finished_at, {{now}}), released = 1
        WHERE released = 0 AND expires_at <= {{now}}`,
};

const accepting = `coalesce(r.supervisor_paused_at + r.supervisor_pause_minutes * 60000, 0) <= {{now}}
  AND r.state IN ('starting','ready') AND (r.supervised = 0 OR r.state = 'ready') AND p.power_off = 0
  AND (p.override_kind IS NOT 'stop' OR p.override_until <= {{now}})
  AND (SELECT kind FROM operations WHERE pool_id = p.pool_id AND kind IN ('pause-intake', 'resume-intake')
       ORDER BY coalesce(activity_at, finished_at, next_at) DESC, rowid DESC LIMIT 1) IS NOT 'pause-intake'`;

// Use the adapter clock for both the Jobs page and reservation transaction.
// A receipt ages once, regardless of how many refreshes or retries it sees.
const waitingQueue = `SELECT *, base_priority + coalesce({{now}} > age_at, 0) AS priority
                      FROM queue_priorities WHERE state = 'waiting'`;
const queueOrder = "j.priority DESC, j.order_at, j.order_seq, j.order_offset";

// The trigger evidence the policy used, shown in the Jobs detail view.
const trigger = `g.event AS trigger_event, g.trigger_actor, g.trigger_association, g.is_fork,
  g.head_repository`;

export async function dashboardOrders(store: BatchRunner, pools: string[]) {
  const args = { $pools: JSON.stringify(pools) };
  const [jobs, running, holds, assignments] = await store.runBatch([
    {
      sql: `SELECT j.*, g.run_id, g.workflow, g.label, g.labels, g.pull_number, ${trigger}, r.full_name, a.approved_at
          FROM (${waitingQueue}) j
          LEFT JOIN github_jobs g ON j.source = 'github' AND g.job_id = j.external_id
          LEFT JOIN github_repositories r ON r.repository_id = g.repository_id
          LEFT JOIN github_approvals a ON a.receipt_id = j.id AND a.pool_id = j.pool_id
          WHERE j.pool_id IN (SELECT value FROM json_each($pools))
          ORDER BY j.pool_id, ${queueOrder}`,
      args,
    },
    {
      // A JIT runner can be assigned a different job from its original reservation.
      sql: `SELECT c.pool_id, c.runner_id, r.planned_name, g.job_id, g.run_id, g.workflow, g.label,
                 g.started_at, g.created_at, g.pull_number, ${trigger}, repo.full_name
          FROM github_jobs g JOIN runner_claims c ON c.actual_github_id = g.job_id
          JOIN runners r USING (runner_id) JOIN github_repositories repo ON repo.repository_id = g.repository_id
          WHERE g.status = 'in_progress' AND c.pool_id IN (SELECT value FROM json_each($pools))`,
      args,
    },
    readHolds(pools),
    {
      // Provider status can outlive the claim. Attribute live readings only
      // while this supervisor still owns the actual job.
      sql: `SELECT c.claim_id, c.runner_id, c.pool_id, c.pod_id, c.dispatched_at, c.actual_github_id, q.buildkite_id
          FROM runner_claims c JOIN runners r USING (runner_id, pool_id)
          JOIN queue_receipts q ON q.id = c.job_id
          LEFT JOIN github_jobs g ON g.job_id = c.actual_github_id
          WHERE c.pool_id IN (SELECT value FROM json_each($pools))
            AND r.supervised = 1 AND r.deleted_at IS NULL AND r.app_id IS NOT NULL AND r.app_missing = 0
            AND c.dispatched_at IS NOT NULL AND c.finished_at IS NULL AND c.released = 0 AND c.expires_at > {{now}}
            AND ((g.status = 'in_progress' AND g.runner_name = c.jit_runner_name AND g.repository_id = c.repository_id)
              OR (q.buildkite_id IS NOT NULL AND q.pool_id = c.pool_id AND q.state = 'running' AND c.wrapper_started_at IS NOT NULL))`,
      args,
    },
  ]);
  return {
    assignments: new Map(
      (assignments ?? []).map((row) => [
        String(row.actual_github_id ?? row.buildkite_id),
        row,
      ]),
    ),
    waiting: jobs!,
    running: running!,
    held: (holds ?? []).map(toHeldJob),
  };
}

export async function moveWaitingOrder(
  store: BatchRunner,
  poolId: string,
  receiptId: number,
  direction: "up" | "down" | "top",
  actor: number,
) {
  const queue = `SELECT json_group_array(json_array(id, priority, base_priority, order_at, order_seq, order_offset)) AS snapshot
                 FROM (SELECT * FROM (${waitingQueue}) j WHERE pool_id = $pool AND priority_enabled
                       ORDER BY ${queueOrder})`;
  const [rows] = await store.runBatch([
    { sql: queue, args: { $pool: poolId } },
  ]);
  const snapshot = String(rows![0]!.snapshot);
  const jobs = (JSON.parse(snapshot) as number[][]).map(
    ([id, priority, base, at, seq, offset]) => ({
      id: id!,
      priority: priority!,
      base: base!,
      at: at!,
      seq: seq!,
      offset: offset!,
    }),
  );
  const index = jobs.findIndex((job) => job.id === receiptId);
  if (index < 0) return null;
  const step = direction === "down" ? 1 : -1;
  const target = direction === "top" ? 0 : index + step;
  const current = jobs[index]!;
  if (!jobs[target] || target === index) {
    return {
      moved: false,
      oldPosition: index + 1,
      newPosition: index + 1,
      priority: current.priority,
    };
  }

  // Natural receipts occupy offset zero at their own FIFO position. Insert
  // beside the target, moving only existing manual offsets away from zero.
  // Copy the unaged priority and order time together so the two positions
  // age at the same instant, even if the target already has its increment.
  const neighbor = jobs[target]!;
  const side = Math.sign(neighbor.offset) || step;
  const offset = neighbor.offset + (side === step ? step : 0);
  const position = {
    $pool: poolId,
    $at: neighbor.at,
    $seq: neighbor.seq,
    $offset: offset,
  };
  try {
    await store.runBatch([
      guard("queue", `(${queue}) = $snapshot`, {
        $pool: poolId,
        $snapshot: snapshot,
      }),
      {
        sql: `UPDATE queue_receipts SET manual_offset = manual_offset + $side
              WHERE manual_pool_id = $pool AND manual_order_at = $at AND manual_order_seq = $seq
                AND manual_offset * $side >= $offset * $side`,
        args: { ...position, $side: side },
      },
      {
        sql: `UPDATE queue_receipts SET manual_priority = $base, priority_set_by = $actor, manual_pool_id = $pool,
                manual_order_at = $at, manual_order_seq = $seq, manual_offset = $offset
              WHERE id = $id`,
        args: {
          ...position,
          $base: neighbor.base,
          $actor: actor,
          $id: receiptId,
        },
      },
    ]);
  } catch (error) {
    if (error instanceof GuardFailedError && error.guard === "queue")
      return null;
    throw error;
  }
  return {
    moved: true,
    oldPosition: index + 1,
    newPosition: target + 1,
    priority: neighbor.priority,
  };
}

export async function reserveOrder(
  store: BatchRunner,
  lease: LeaseIdentity,
  proof: RunnerProof,
  backend: string,
) {
  const claim = crypto.randomUUID();
  const [, , , , rows] = await store.runBatch([
    leaseGuard(lease),
    runnerGuard(proof, "work-order:claim"),
    expireOrders,
    {
      sql: `INSERT INTO runner_claims (claim_id, runner_id, pool_id, job_id, repository_id, claimed_at, expires_at, jit_runner_name)
            SELECT $claim, r.runner_id, r.pool_id, j.id, j.repository_id, {{now}}, {{now}} + ${startWindow},
              CASE WHEN j.source = 'github' THEN 'mk-' || $claim END
            FROM runners r JOIN pools p USING (pool_id) JOIN (${waitingQueue}) j USING (pool_id)
            WHERE r.runner_id = $runnerId AND p.routing_backend = $backend AND ${accepting}
              AND NOT EXISTS (SELECT 1 FROM queue_receipts q WHERE q.id = j.id AND q.retry_after > {{now}})
              AND NOT EXISTS (
                SELECT 1 FROM runner_claims WHERE runner_id = r.runner_id AND finished_at IS NULL)
            ORDER BY ${queueOrder} LIMIT 1`,
      args: { $claim: claim, $runnerId: proof.runnerId, $backend: backend },
    },
    {
      sql: `SELECT c.claim_id, c.jit_runner_name, c.repository_id, q.buildkite_id AS external_id,
              CASE WHEN g.unique_label IS NULL THEN g.matched_labels
                ELSE json_insert(g.matched_labels, '$[#]', g.unique_label) END AS labels_json, repo.full_name,
              p.queue_id, p.cluster_id, p.revision, a.revision AS app_revision
            FROM runner_claims c JOIN queue_receipts q ON q.id = c.job_id JOIN pools p ON p.pool_id = c.pool_id
            LEFT JOIN github_dispatch g ON g.job_id = q.github_id
            CROSS JOIN github_app_config a LEFT JOIN github_repositories repo ON repo.repository_id = c.repository_id
            WHERE c.claim_id = $claim`,
      args: { $claim: claim },
    },
  ]);
  return rows![0];
}

/** A provider call may outlive the lease, credential, permission or job.
 * Withhold the order unless this exact reservation can still be dispatched. */
export async function dispatchOrder(
  store: BatchRunner,
  lease: LeaseIdentity,
  proof: RunnerProof,
  reservation: Record<string, unknown>,
  jitId: number | null,
  podId: string | null = null,
) {
  const [, , rows] = await store.runBatch([
    leaseGuard(lease),
    runnerGuard(proof, "work-order:claim"),
    {
      sql: `UPDATE runner_claims SET dispatched_at = {{now}}, pod_id = $podId, expires_at = {{now}} + ${startWindow}, jit_runner_id = $jit
            WHERE claim_id = $claim AND runner_id = $runnerId AND finished_at IS NULL AND expires_at > {{now}}
              AND dispatched_at IS NULL AND EXISTS (
                SELECT 1 FROM runners r JOIN pools p USING (pool_id) JOIN dispatch_queue j USING (pool_id)
                WHERE r.runner_id = $runnerId AND p.revision = $revision AND ${accepting}
                  AND j.id = runner_claims.job_id AND j.state = 'claimed' AND j.runner_id = r.runner_id
                  AND (j.source = 'buildkite' OR (j.labels_json = $labels
                    AND (SELECT revision FROM github_app_config) = $appRevision
                    AND EXISTS (SELECT 1 FROM github_dispatch WHERE job_id = j.external_id AND allowed))))
            RETURNING claim_id`,
      args: {
        $claim: reservation.claim_id,
        $podId: podId,
        $runnerId: proof.runnerId,
        $revision: reservation.revision,
        $labels: reservation.labels_json,
        $appRevision: reservation.app_revision,
        $jit: jitId,
      },
    },
  ]);
  return rows!.length > 0;
}

export async function releaseOrder(
  store: BatchRunner,
  lease: LeaseIdentity,
  claim: string,
  jitId: number | null,
  retry: boolean,
) {
  // Defer only the failed receipt, preserving arrival order across provider refreshes.
  const defer = {
    sql: `UPDATE queue_receipts SET retry_after = {{now}} + ${registrationRetry}
          WHERE id = (SELECT job_id FROM runner_claims WHERE claim_id = $claim
            AND dispatched_at IS NULL AND released = 0 AND expires_at > {{now}})`,
    args: { $claim: claim },
  };
  // A registration may already exist even when its order cannot be delivered.
  await store
    .runBatch([
      leaseGuard(lease),
      ...(retry ? [defer] : []),
      jitId === null
        ? {
            sql: "DELETE FROM runner_claims WHERE claim_id = $claim AND dispatched_at IS NULL",
            args: { $claim: claim },
          }
        : {
            sql: `UPDATE runner_claims SET released = 1, finished_at = {{now}}, jit_runner_id = $jit
          WHERE claim_id = $claim AND dispatched_at IS NULL`,
            args: { $claim: claim, $jit: jitId },
          },
    ])
    .catch(async (error) => {
      if (
        jitId !== null &&
        error instanceof GuardFailedError &&
        error.guard === "lease"
      ) {
        // The old holder is no longer allowed to release or dispatch anything.
        // Preserve only the immutable provider receipt against the exact intent.
        // A cleanup timestamp survives deletion, so replay cannot restore the ID.
        // The next holder expires the reservation and owns provider cleanup.
        await store.runBatch([
          {
            sql: `UPDATE runner_claims SET jit_runner_id = $jit WHERE claim_id = $claim
                AND jit_runner_name = 'mk-' || $claim AND jit_runner_id IS NULL
                AND jit_cleanup_after IS NULL AND dispatched_at IS NULL`,
            args: { $claim: claim, $jit: jitId },
          },
        ]);
      }
      throw error;
    });
}

export async function reportOrder(
  store: BatchRunner,
  lease: LeaseIdentity,
  proof: RunnerProof,
  claim: string,
  event: "started" | "heartbeat" | "finished",
) {
  const finished = event === "finished";
  const args = { $claim: claim, $runnerId: proof.runnerId };
  const result = await store.runBatch([
    leaseGuard(lease),
    runnerGuard(proof, "work-order:report"),
    // Avoid handing out the same cached Buildkite job before the next provider refresh.
    ...(finished
      ? [
          {
            sql: `UPDATE queue_receipts SET state = 'completed' WHERE buildkite_id IS NOT NULL AND id = (
              SELECT job_id FROM runner_claims WHERE claim_id = $claim AND runner_id = $runnerId
                AND dispatched_at IS NOT NULL AND finished_at IS NULL AND expires_at > {{now}})`,
            args,
          },
        ]
      : []),
    {
      sql: `UPDATE runner_claims SET ${
        finished
          ? `finished_at = coalesce(finished_at, {{now}}),
        released = CASE WHEN jit_runner_name IS NULL OR actual_github_id IS NOT NULL THEN 1 ELSE released END`
          : `expires_at = CASE
          WHEN jit_runner_name IS NULL OR actual_github_id IS NOT NULL THEN {{now}} + ${startWindow}
          WHEN $started AND wrapper_started_at IS NULL THEN {{now}} + ${githubStartGrace}
          ELSE expires_at END,
        wrapper_started_at = coalesce(wrapper_started_at, CASE WHEN $started THEN {{now}} END)`
      }
            WHERE claim_id = $claim AND runner_id = $runnerId AND dispatched_at IS NOT NULL
              ${finished ? "" : "AND finished_at IS NULL AND expires_at > {{now}}"}
            RETURNING runner_id`,
      args: finished
        ? args
        : { ...args, $started: Number(event === "started") },
    },
  ]);
  return result.at(-1)!.length > 0;
}

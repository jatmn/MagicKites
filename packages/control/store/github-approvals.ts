import { guard, type BatchRunner, type BatchStatement } from "./batch.ts";
import { revisionGuard } from "./github-app.ts";

export async function heldJobs(
  store: BatchRunner,
  pools: "*" | readonly string[],
  before: number | null,
) {
  const [, rows] = await store.runBatch([
    guard(
      "github-policy",
      "EXISTS (SELECT 1 FROM github_app_config WHERE id = 1)",
    ),
    {
      sql: `SELECT g.job_id AS id, g.run_id AS runId, g.pool_id AS poolId, g.full_name AS repository,
            g.trigger_event AS event, g.trigger_actor AS actor, g.trigger_association AS association, g.is_fork AS fork,
            g.policy, g.approved_by AS approvedBy, g.approved_at AS approvedAt,
            g.rejected_by AS rejectedBy, g.rejected_at AS rejectedAt, app.revision, q.id AS receipt,
            CASE WHEN g.policy_result <> 'allowed' THEN g.policy_result
              WHEN g.strict_fifo = 1 THEN 'strict-labels' ELSE 'overlap' END AS reason
          FROM github_policy g JOIN queue_receipts q ON q.github_id = g.job_id CROSS JOIN github_app_config app
          WHERE g.job_id <= $max AND ($pools IS NULL OR g.pool_id IN (SELECT value FROM json_each($pools)))
            AND (g.policy_result <> 'allowed' OR EXISTS (
              SELECT 1 FROM github_dispatch d WHERE d.job_id = g.job_id AND NOT d.allowed))
          ORDER BY g.job_id DESC LIMIT 51`,
      args: {
        $max: before === null ? Number.MAX_SAFE_INTEGER : before - 1,
        $pools: pools === "*" ? null : JSON.stringify(pools),
      },
    },
  ]);
  return {
    jobs: rows!.slice(0, 50),
    next: rows!.length > 50 ? Number(rows![49]!.id) : null,
  };
}

export interface JobDecision {
  id: number;
  receipt: number;
  poolId: string;
  revision: number;
  action: "approve" | "reject";
}

export async function decideJob(
  store: BatchRunner,
  access: BatchStatement,
  actor: number,
  decision: JobDecision,
) {
  // Check the current route and hold in the same primary transaction as the
  // write. A concurrent rejection, reroute or grant change invalidates it.
  await store.runBatch([
    access,
    revisionGuard(decision.revision),
    guard(
      "github-approval",
      `EXISTS (SELECT 1 FROM github_policy g JOIN queue_receipts q ON q.github_id = g.job_id
      WHERE q.id = $receipt AND g.job_id = $job AND g.pool_id = $pool AND g.status = 'queued'
        AND g.policy_result = 'needs-approval')`,
      { $receipt: decision.receipt, $job: decision.id, $pool: decision.poolId },
    ),
    decision.action === "approve"
      ? {
          sql: `INSERT INTO github_approvals (receipt_id, pool_id, approved_by, approved_at)
            VALUES ($receipt, $pool, $actor, {{now}})`,
          args: {
            $receipt: decision.receipt,
            $pool: decision.poolId,
            $actor: actor,
          },
        }
      : {
          sql: "INSERT INTO github_rejections (job_id, rejected_by, rejected_at) VALUES ($job, $actor, {{now}})",
          args: { $job: decision.id, $actor: actor },
        },
  ]);
}

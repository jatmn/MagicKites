import {
  guard,
  type BatchRow,
  type BatchRunner,
  type BatchStatement,
} from "./batch.ts";
import { revisionGuard } from "./github-app.ts";
import { githubJobUrl, githubPullUrl } from "./github-jobs.ts";

/** A queued job that withholds a registration from the held job. */
export interface HeldBlocker {
  id: number;
  runId: number;
  name: string | null;
  labels: string[];
  poolId: string | null;
  /** Its own policy result, or `unrouted` when no pool matches it. */
  reason: string;
  url: string;
  pullUrl: string | null;
}

export interface HeldJob {
  id: number;
  runId: number;
  poolId: string;
  repository: string;
  status: "queued" | "waiting";
  name: string | null;
  workflow: string | null;
  queuedAt: number | null;
  labels: string[];
  event: string | null;
  actor: string | null;
  association: string | null;
  fork: number | null;
  headRepository: string | null;
  policy: string;
  reason: string;
  /** Which `github_dispatch` label check failed, if any. */
  labelHold: "reserved-label" | "unique-label" | "label-limit" | null;
  approvedAt: number | null;
  approvedBy: number | null;
  rejectedAt: number | null;
  rejectedBy: number | null;
  revision: number;
  receipt: number;
  url: string;
  pullUrl: string | null;
  blockerCount: number;
  blockers: HeldBlocker[];
}

const blockerLimit = 10;

/** Every job the policy or the dispatch checks withhold, with the parts of
 * `github_dispatch` that decided it. Blockers are only reported for jobs the
 * policy itself allows, because nothing else can release them. */
function holdsStatement(
  pools: "*" | readonly string[],
  options: { before?: number | null; limit?: number; approvals?: boolean },
): BatchStatement {
  return {
    sql: `WITH candidates AS MATERIALIZED (
            SELECT g.job_id AS id, g.run_id AS runId, g.pool_id AS poolId, g.full_name AS repository,
              g.status, g.created_at AS queuedAt, j.workflow, j.label AS name, g.labels,
              g.trigger_event AS event, g.trigger_actor AS actor, g.trigger_association AS association, g.is_fork AS fork,
              j.head_repository AS headRepository, j.pull_number AS pullNumber, g.policy, g.policy_result,
              g.approved_by AS approvedBy, g.approved_at AS approvedAt,
              g.rejected_by AS rejectedBy, g.rejected_at AS rejectedAt, app.revision, q.id AS receipt,
              d.label_hold AS labelHold, CASE WHEN g.policy_result = 'allowed' THEN d.blockers END AS blockerIds
            FROM github_policy g JOIN github_jobs j USING (job_id) JOIN queue_receipts q ON q.github_id = g.job_id
            CROSS JOIN github_app_config app LEFT JOIN github_dispatch d ON d.job_id = g.job_id
            WHERE g.job_id <= $max AND ($pools IS NULL OR g.pool_id IN (SELECT value FROM json_each($pools)))
              AND ($approvals = 0 OR g.policy_result = 'needs-approval')
          )
          SELECT c.*, CASE WHEN c.policy_result <> 'allowed' THEN c.policy_result
              WHEN c.labelHold IS NOT NULL THEN 'strict-labels' ELSE 'overlap' END AS reason,
            coalesce(json_array_length(c.blockerIds), 0) AS blockerCount,
            (SELECT json_group_array(json(item)) FROM (
              SELECT json_object('id', b.job_id, 'runId', b.run_id, 'name', b.label, 'labels', json(b.labels),
                'poolId', bp.pool_id, 'reason', coalesce(bp.policy_result, 'unrouted'), 'pullNumber', b.pull_number) AS item
              FROM json_each(c.blockerIds) x JOIN github_jobs b ON b.job_id = x.value
              LEFT JOIN github_policy bp ON bp.job_id = b.job_id
              ORDER BY b.job_id LIMIT ${blockerLimit})) AS blockers
          FROM candidates c
          WHERE c.policy_result <> 'allowed' OR c.labelHold IS NOT NULL OR c.blockerIds <> '[]'
          ORDER BY c.id DESC LIMIT $limit`,
    args: {
      $max:
        options.before == null ? Number.MAX_SAFE_INTEGER : options.before - 1,
      $pools: pools === "*" ? null : JSON.stringify(pools),
      $approvals: options.approvals ? 1 : 0,
      $limit: options.limit ?? -1,
    },
  };
}

function nullable(value: unknown) {
  return value == null ? null : Number(value);
}

function text(value: unknown) {
  return value == null ? null : String(value);
}

export function toHeldJob(row: BatchRow): HeldJob {
  const repository = String(row.repository);
  const blockers = JSON.parse(String(row.blockers ?? "[]")) as Array<{
    id: number;
    runId: number;
    name: string | null;
    labels: string[];
    poolId: string | null;
    reason: string;
    pullNumber: number | null;
  }>;
  return {
    id: Number(row.id),
    runId: Number(row.runId),
    poolId: String(row.poolId),
    repository,
    status: row.status === "waiting" ? "waiting" : "queued",
    name: text(row.name),
    workflow: text(row.workflow),
    queuedAt: nullable(row.queuedAt),
    labels: JSON.parse(String(row.labels)) as string[],
    event: text(row.event),
    actor: text(row.actor),
    association: text(row.association),
    fork: nullable(row.fork),
    headRepository: text(row.headRepository),
    policy: String(row.policy),
    reason: String(row.reason),
    labelHold: text(row.labelHold) as HeldJob["labelHold"],
    approvedAt: nullable(row.approvedAt),
    approvedBy: nullable(row.approvedBy),
    rejectedAt: nullable(row.rejectedAt),
    rejectedBy: nullable(row.rejectedBy),
    revision: Number(row.revision),
    receipt: Number(row.receipt),
    url: githubJobUrl(repository, row.runId, row.id),
    pullUrl: githubPullUrl(repository, row.pullNumber),
    blockerCount: Number(row.blockerCount),
    blockers: blockers.map((blocker) => ({
      id: blocker.id,
      runId: blocker.runId,
      name: blocker.name,
      labels: blocker.labels,
      poolId: blocker.poolId,
      reason: blocker.reason,
      url: githubJobUrl(repository, blocker.runId, blocker.id),
      pullUrl: githubPullUrl(repository, blocker.pullNumber),
    })),
  };
}

/** All holds in the given pools for the Jobs snapshot, newest first. */
export function readHolds(pools: readonly string[]): BatchStatement {
  return holdsStatement(pools, {});
}

export async function heldJobs(
  store: BatchRunner,
  pools: "*" | readonly string[],
  before: number | null,
  approvals = false,
) {
  const [, rows = []] = await store.runBatch([
    guard(
      "github-policy",
      "EXISTS (SELECT 1 FROM github_app_config WHERE id = 1)",
    ),
    holdsStatement(pools, { before, limit: 51, approvals }),
  ]);
  const jobs = rows.slice(0, 50).map(toHeldJob);
  return {
    jobs,
    next: rows.length > 50 ? (jobs.at(-1)?.id ?? null) : null,
  };
}

export interface JobDecision {
  id: number;
  receipt: number;
  poolId: string;
  revision: number;
  action: "approve" | "reject" | "dismiss";
}

export async function decideJob(
  store: BatchRunner,
  access: BatchStatement,
  actor: number,
  decision: JobDecision,
  audit: readonly BatchStatement[] = [],
) {
  // Check the current route and hold in the same primary transaction as the
  // write. A concurrent rejection, reroute or grant change invalidates it.
  // A dismissal applies to any job still withheld, not only one awaiting a decision.
  const held =
    decision.action === "dismiss"
      ? `g.rejected_at IS NULL AND (g.policy_result <> 'allowed' OR NOT EXISTS (
          SELECT 1 FROM github_dispatch d WHERE d.job_id = g.job_id AND d.allowed))`
      : "g.status = 'queued' AND g.policy_result = 'needs-approval'";
  await store.runBatch([
    access,
    revisionGuard(decision.revision),
    guard(
      "github-approval",
      `EXISTS (SELECT 1 FROM github_policy g JOIN queue_receipts q ON q.github_id = g.job_id
      WHERE q.id = $receipt AND g.job_id = $job AND g.pool_id = $pool AND ${held})`,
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
    ...audit,
  ]);
}

import { guard, type BatchRunner, type BatchStatement } from "./batch.ts";

export const routeDirectory: BatchStatement = {
  sql: `SELECT p.pool_id AS poolId, p.revision AS poolRevision, p.strict_fifo AS strictFifo, p.fork_policy AS forkPolicy, l.position,
          p.priority_enabled AS priorityEnabled, p.honor_buildkite_priority AS honorBuildkitePriority,
          p.priority_aging_minutes AS priorityAgingMinutes,
          (SELECT json_group_array(json(labels_json)) FROM
            (SELECT labels_json FROM pool_label_routes WHERE pool_id = p.pool_id ORDER BY ordinal)) AS sets,
          (SELECT json_group_array(repository_id) FROM pool_repositories WHERE pool_id = p.pool_id) AS repos
        FROM pools p JOIN pool_label_routes l USING (pool_id)
        WHERE l.ordinal = 0 AND p.routing_backend IN ('github', 'shared') AND p.archived_at IS NULL
        ORDER BY l.position, p.pool_id`,
};

export function labelKeys(labels: string[]) {
  return labels.some((label) => /[^\x00-\x7f]/.test(label))
    ? labels.map((label) => label.toLowerCase())
    : null;
}

// Per-job labels cannot make a pool more specific.
const reserved =
  /^(?:(?:ubuntu|windows|macos|xcode|magickites-job|magickites-issue)-|magickites-priority-(?:high|low)$)/i;

export function validForkPolicy(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === "string" &&
      [
        "block-forks",
        "contributors-only",
        "require-approval",
        "allow-all",
      ].includes(value))
  );
}

export function routeChanges(
  body: Record<string, unknown>,
): BatchStatement[] | null {
  const { poolId, poolRevision, position, labelSets, repositories } = body;
  if (body.forkPolicy !== undefined && !validForkPolicy(body.forkPolicy))
    return null;
  const {
    strictFifo,
    priorityEnabled,
    honorBuildkitePriority,
    priorityAgingMinutes,
  } = body;
  if (
    [strictFifo, priorityEnabled, honorBuildkitePriority].some(
      (value) => value !== undefined && typeof value !== "boolean",
    )
  )
    return null;
  if (
    priorityAgingMinutes != null &&
    (typeof priorityAgingMinutes !== "number" ||
      !Number.isSafeInteger(priorityAgingMinutes) ||
      priorityAgingMinutes <= 0)
  )
    return null;
  if (
    typeof poolId !== "string" ||
    !poolId ||
    !Number.isSafeInteger(poolRevision) ||
    typeof position !== "number" ||
    !Number.isSafeInteger(position) ||
    position < 0 ||
    !Array.isArray(repositories) ||
    !repositories.every((id) => Number.isSafeInteger(id) && id > 0) ||
    new Set(repositories).size !== repositories.length ||
    !Array.isArray(labelSets) ||
    !labelSets.length
  )
    return null;
  for (const labels of labelSets) {
    if (
      !Array.isArray(labels) ||
      !labels.length ||
      labels.length > 100 ||
      !labels.every(
        (label) =>
          typeof label === "string" &&
          label &&
          label === label.trim() &&
          !/[\x00-\x1f\x7f,]/.test(label) &&
          !reserved.test(label),
      ) ||
      new Set(labels.map((label) => label.toLowerCase())).size !== labels.length
    )
      return null;
  }
  const args = { $pool: poolId };
  const selection = { ...args, $repositories: JSON.stringify(repositories) };
  return [
    guard(
      "github-route-pool",
      `EXISTS (SELECT 1 FROM pools WHERE pool_id = $pool AND revision = $revision
      AND routing_backend IN ('github', 'shared') AND archived_at IS NULL)`,
      { ...args, $revision: poolRevision },
    ),
    guard(
      "github-route-repositories",
      `NOT EXISTS (
      SELECT 1 FROM json_each($repositories) WHERE value NOT IN (SELECT repository_id FROM github_repositories)
      AND value NOT IN (SELECT repository_id FROM pool_repositories WHERE pool_id = $pool))`,
      selection,
    ),
    ...(body.forkPolicy === undefined
      ? []
      : [
          {
            sql: "UPDATE pools SET fork_policy = $policy WHERE pool_id = $pool",
            args: { ...args, $policy: body.forkPolicy },
          },
        ]),
    {
      sql: `UPDATE pools SET strict_fifo = coalesce($strict, strict_fifo),
              priority_enabled = coalesce($enabled, priority_enabled),
              honor_buildkite_priority = coalesce($honor, honor_buildkite_priority),
              priority_aging_minutes = CASE WHEN $setAge THEN $age ELSE priority_aging_minutes END
            WHERE pool_id = $pool`,
      args: {
        ...args,
        $strict: strictFifo === undefined ? null : Number(strictFifo),
        $enabled:
          priorityEnabled === undefined ? null : Number(priorityEnabled),
        $honor:
          honorBuildkitePriority === undefined
            ? null
            : Number(honorBuildkitePriority),
        $setAge: Number(priorityAgingMinutes !== undefined),
        $age: priorityAgingMinutes ?? null,
      },
    },
    {
      sql: "DELETE FROM pool_label_route_settings WHERE pool_id = $pool",
      args,
    },
    {
      sql: `INSERT INTO pool_label_route_settings (pool_id, position, ordinal, labels_json, label_keys)
            SELECT $pool, $position, key, value -> '$.labels', value ->> '$.keys' FROM json_each($sets)`,
      args: {
        ...args,
        $position: position,
        $sets: JSON.stringify(
          labelSets.map((labels) => ({ labels, keys: labelKeys(labels) })),
        ),
      },
    },
    { sql: "DELETE FROM pool_repositories WHERE pool_id = $pool", args },
    {
      sql: `INSERT INTO pool_repositories (pool_id, repository_id)
            SELECT $pool, value FROM json_each($repositories)`,
      args: selection,
    },
  ];
}

/** Recheck the expected pool and repository eligibility before preparing JIT inputs.
 * Claiming the job and minting credentials are separate dispatch operations. */
export async function githubRegistration(
  store: BatchRunner,
  poolId: string,
  jobId: number,
) {
  const [, rows] = await store.runBatch([
    guard(
      "github-routing",
      "EXISTS (SELECT 1 FROM github_app_config WHERE id = 1)",
    ),
    {
      sql: `SELECT repository_id, matched_labels FROM github_job_routes WHERE job_id = $job AND pool_id = $pool`,
      args: { $job: jobId, $pool: poolId },
    },
  ]);
  const job = rows![0];
  return job
    ? {
        repositoryId: Number(job.repository_id),
        labels: JSON.parse(String(job.matched_labels)) as string[],
        name: "mk-" + crypto.randomUUID(),
      }
    : null;
}

export async function unroutedJobs(
  store: BatchRunner,
  admin: BatchStatement,
  before: number | null,
  includeHosted: boolean,
) {
  const [, rows] = await store.runBatch([
    admin,
    {
      sql: `SELECT job_id AS id, run_id AS runId, full_name AS repository, labels FROM github_job_routes
          WHERE routing = 'unrouted' AND job_id <= $max
            AND ($includeHosted OR NOT hosted OR EXISTS (
              SELECT 1 FROM json_each(labels) WHERE value = 'self-hosted' COLLATE NOCASE))
          ORDER BY job_id DESC LIMIT 51`,
      args: {
        $includeHosted: Number(includeHosted),
        $max: before === null ? Number.MAX_SAFE_INTEGER : before - 1,
      },
    },
  ]);
  const jobs = rows!.slice(0, 50).map((row) => ({
    ...row,
    labels: JSON.parse(String(row.labels)) as string[],
  }));
  return { jobs, next: rows!.length > 50 ? Number(rows![49]!.id) : null };
}

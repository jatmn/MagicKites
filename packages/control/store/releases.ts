import {
  GuardFailedError,
  guard,
  type BatchRow,
  type BatchRunner,
  type BatchStatement,
} from "./batch";
import { occupyingStates, runnerCapacitySql } from "./operations";

const occupying = occupyingStates.map((state) => `'${state}'`).join(", ");

const replacementNeeded = `EXISTS (SELECT 1 FROM runners JOIN pools USING (pool_id)
  WHERE runners.pool_id = $poolId AND runners.deleted_at IS NULL AND runners.state IN (${occupying})
    AND $digest IS NOT NULL AND runners.release_digest IS NOT $digest)`;

function poolReleasesSql(
  filterP: string,
  filterP2: string,
  extraRunnerSelect = "",
  extraOuterSelect = "",
): string {
  return `SELECT p.pool_id AS poolId, p.cluster_id AS clusterId, p.routing_backend AS routingBackend, p.power_off AS powerOff, p.revision, p.desired_version AS version, p.image_digest AS digest,
      p.image_namespace AS imageNamespace, p.image_name AS imageName, p.registry_id AS registryId,
      r.previous_version AS previousVersion, r.previous_digest AS previousDigest, r.reduced_capacity AS reduced,
      r.actor_id AS actor, r.changed_at AS changedAt,
      rc.liveDigest, coalesce(rc.runners, 0) AS runners,
      coalesce(rc.outdated, 0) AS outdated${extraOuterSelect}
    FROM pools AS p
      LEFT JOIN pool_releases AS r ON r.pool_id = p.pool_id
        AND r.revision = (SELECT max(revision) FROM pool_releases WHERE pool_id = p.pool_id)
      LEFT JOIN (
        SELECT rn.pool_id,
          sum(${runnerCapacitySql}) AS runners,
          CASE WHEN count(rn.release_digest) = count(*) AND min(rn.release_digest) = max(rn.release_digest) THEN min(rn.release_digest) END AS liveDigest,
          sum(CASE WHEN p2.image_digest IS NOT NULL AND rn.release_digest IS NOT p2.image_digest THEN ${runnerCapacitySql} ELSE 0 END) AS outdated${extraRunnerSelect}
        FROM runners AS rn
        JOIN pools AS p2 ON p2.pool_id = rn.pool_id
        WHERE rn.deleted_at IS NULL AND rn.state IN (${occupying})
          AND p2.archived_at IS NULL${filterP2}
        GROUP BY rn.pool_id
      ) AS rc ON rc.pool_id = p.pool_id
    WHERE p.archived_at IS NULL${filterP}
    ORDER BY p.pool_id`;
}

const allPoolReleasesSql = poolReleasesSql("", "");
const singlePoolReleaseSql = poolReleasesSql(
  " AND p.pool_id = $poolId",
  " AND rn.pool_id = $poolId",
);
const selectedPoolReleasesSql = poolReleasesSql(
  " AND p.pool_id IN (SELECT value FROM json_each($pools))",
  " AND rn.pool_id IN (SELECT value FROM json_each($pools))",
);
const singlePoolReleaseWithReplacementSql = poolReleasesSql(
  " AND p.pool_id = $poolId",
  " AND rn.pool_id = $poolId",
  `,\n          max(CASE WHEN $digest IS NOT NULL AND rn.release_digest IS NOT $digest THEN 1 ELSE 0 END) AS needsReplacement`,
  ",\n      coalesce(rc.needsReplacement, 0) AS needsReplacement",
);

function parsePoolRelease(row: BatchRow): PoolRelease {
  return {
    poolId: String(row.poolId),
    clusterId: String(row.clusterId),
    routingBackend:
      row.routingBackend === "github" || row.routingBackend === "shared"
        ? row.routingBackend
        : "buildkite",
    powerOff: Number(row.powerOff) === 1,
    revision: Number(row.revision),
    version: String(row.version),
    digest: row.digest === null ? null : String(row.digest),
    previous:
      typeof row.previousVersion === "string" &&
      typeof row.previousDigest === "string"
        ? { version: row.previousVersion, digest: row.previousDigest }
        : null,
    reducedCapacity: Number(row.reduced) === 1,
    changedBy:
      row.actor === null || row.actor === undefined
        ? null
        : `github:${String(row.actor)}`,
    changedAt:
      row.changedAt === null || row.changedAt === undefined
        ? null
        : Number(row.changedAt),
    liveDigest: typeof row.liveDigest === "string" ? row.liveDigest : null,
    runners: Number(row.runners),
    outdated: Number(row.outdated),
    image:
      typeof row.digest === "string" &&
      typeof row.imageNamespace === "string" &&
      typeof row.imageName === "string"
        ? { namespace: row.imageNamespace, name: row.imageName }
        : null,
    registryId: String(row.registryId),
  };
}

export interface PoolReleaseChange {
  poolId: string;
  expectedRevision: number;
  version: string;
  digest: string;
  reducedCapacity: boolean;
  actorId: string;
  now: number;
  requireNoReplacement?: boolean;
}

function poolReleaseWriteStatements(
  change: PoolReleaseChange,
): BatchStatement[] {
  const args = { $poolId: change.poolId };
  return [
    guard(
      "revision",
      "EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND archived_at IS NULL AND revision = $expected)",
      { ...args, $expected: change.expectedRevision },
    ),
    ...(change.requireNoReplacement
      ? [
          guard("runner-inventory-changed", `NOT ${replacementNeeded}`, {
            ...args,
            $digest: change.digest,
          }),
        ]
      : []),
    {
      sql: `INSERT INTO pool_releases (pool_id, revision, version, digest, previous_version, previous_digest, reduced_capacity, actor_id, changed_at)
        SELECT $poolId, coalesce((SELECT max(revision) FROM pool_releases WHERE pool_id = $poolId), 0) + 1, $version, $digest,
          desired_version, image_digest, $reduced, $actor, $now
        FROM pools WHERE pool_id = $poolId`,
      args: {
        ...args,
        $version: change.version,
        $digest: change.digest,
        $reduced: change.reducedCapacity ? 1 : 0,
        $actor: change.actorId,
        $now: change.now,
      },
    },
    {
      sql: "UPDATE pools SET desired_version = $version, image_digest = $digest, revision = revision + 1 WHERE pool_id = $poolId",
      args: { ...args, $version: change.version, $digest: change.digest },
    },
  ];
}

/**
 * Change a pool's release, if the editor saw the pool's current revision.
 * New runners are created from it, and the control loop replaces runners on
 * the old one. The release it replaces is recorded, so a rollback can name
 * it. A runner already being created keeps the release it was created with
 * and is verified against that, so a change can land mid-upgrade.
 */
export async function setPoolRelease(
  store: BatchRunner,
  change: PoolReleaseChange,
): Promise<"saved" | "revision-conflict" | "runner-inventory-changed"> {
  try {
    await store.runBatch(poolReleaseWriteStatements(change));
  } catch (error) {
    if (error instanceof GuardFailedError)
      return error.guard === "runner-inventory-changed"
        ? error.guard
        : "revision-conflict";
    throw error;
  }
  return "saved";
}

/** Commit a pool release change and read back the updated pool release in the same transaction. */
export async function applyPoolRelease(
  store: BatchRunner,
  change: PoolReleaseChange,
): Promise<
  | { status: "saved"; pool: PoolRelease }
  | { status: "revision-conflict" | "runner-inventory-changed" }
> {
  try {
    const results = await store.runBatch([
      ...poolReleaseWriteStatements(change),
      { sql: singlePoolReleaseSql, args: { $poolId: change.poolId } },
    ]);
    return { status: "saved", pool: parsePoolRelease(results.at(-1)![0]!) };
  } catch (error) {
    if (error instanceof GuardFailedError) {
      return {
        status:
          error.guard === "runner-inventory-changed"
            ? "runner-inventory-changed"
            : "revision-conflict",
      };
    }
    throw error;
  }
}

export interface PoolRelease {
  poolId: string;
  clusterId: string;
  /** Where the pool's runners take jobs from. */
  routingBackend: "buildkite" | "github" | "shared";
  powerOff: boolean;
  revision: number;
  version: string;
  digest: string | null;
  /** The release the last change replaced, for a rollback. */
  previous: { version: string; digest: string } | null;
  reducedCapacity: boolean;
  changedBy: string | null;
  changedAt: number | null;
  /** A pin that needs no replacements, only when every occupying runner agrees. */
  liveDigest: string | null;
  /** Live runners, and how many still run another release. */
  runners: number;
  outdated: number;
  /** The pool's image repository path, `namespace/name`, when pinned to a digest. */
  image: { namespace: string; name: string } | null;
  /** The Bunny registry the pool's images are pulled through. */
  registryId: string;
}

/** Read one pool's release state and whether moving to `digest` needs runner replacement in one query. */
export async function readPoolReleaseWithReplacement(
  store: BatchRunner,
  poolId: string,
  digest: string,
): Promise<{ pool: PoolRelease; needsReplacement: boolean } | null> {
  const [rows] = await store.runBatch([
    {
      sql: singlePoolReleaseWithReplacementSql,
      args: { $poolId: poolId, $digest: digest },
    },
  ]);
  const row = rows![0];
  if (!row) return null;
  return {
    pool: parsePoolRelease(row),
    needsReplacement: Number(row.needsReplacement) === 1,
  };
}

function poolReleasesStatement(
  poolIds: "*" | readonly string[],
): BatchStatement {
  return poolIds === "*"
    ? { sql: allPoolReleasesSql, args: {} }
    : poolIds.length === 1
      ? { sql: singlePoolReleaseSql, args: { $poolId: poolIds[0]! } }
      : {
          sql: selectedPoolReleasesSql,
          args: { $pools: JSON.stringify(poolIds) },
        };
}

export async function readPoolReleases(
  store: BatchRunner,
  poolIds: "*" | readonly string[],
): Promise<PoolRelease[]> {
  if (poolIds !== "*" && poolIds.length === 0) return [];
  const [rows] = await store.runBatch([poolReleasesStatement(poolIds)]);
  return rows!.map(parsePoolRelease);
}

/** Each app is replaced as a unit even when it hosts multiple runners. */
export interface RolloutRunner {
  runnerId: string;
  capacity: number;
  state: string;
  /** Still runs another release than the pool's pin. */
  release: boolean;
  /** Still runs an older runner setup. */
  setup: boolean;
  /** From the control loop's latest observation of the pool, when it has one. */
  activity: "idle" | "busy" | "paused" | null;
  /** A job the control loop last saw running. */
  busy: boolean;
  /** That job's ID, when the control loop saw one. */
  jobId: string | null;
}

export function rolloutCapacity(runners: readonly RolloutRunner[]): number {
  return runners.reduce((total, runner) => total + runner.capacity, 0);
}

/** The pool's latest replacement that moves runners to a new release or runner setup. */
export interface RolloutOperation {
  id: string;
  /** The original app's capacity remains due between retirement and creation. */
  capacity: number;
  restoring: boolean;
  runnerId: string | null;
  phase: string;
  errorCode: string | null;
  finishedAt: number | null;
  /** When the operation last took a step. */
  at: number | null;
}

export interface PoolRollout {
  waitReason?: string;
  runners: RolloutRunner[];
  operation: RolloutOperation | null;
}

const time = (value: unknown) =>
  value === null || value === undefined ? null : Number(value);

const rolloutScope = (column: string, poolIds: "*" | readonly string[]) =>
  poolIds === "*"
    ? ""
    : ` AND ${column} IN (SELECT value FROM json_each($pools))`;

/**
 * Each pool's release state with the stored facts its rollout status is read from, in one batch: live runners
 * with what they still need and their last observed activity, and the latest rollout replacement.
 */
export async function readPoolReleaseRollouts(
  store: BatchRunner,
  poolIds: "*" | readonly string[],
): Promise<{ pools: PoolRelease[]; rollouts: Map<string, PoolRollout> }> {
  if (poolIds !== "*" && poolIds.length === 0)
    return { pools: [], rollouts: new Map() };
  const scoped = poolIds === "*" ? {} : { $pools: JSON.stringify(poolIds) };
  const [poolRows, runnerRows, operationRows] = await store.runBatch([
    poolReleasesStatement(poolIds),
    {
      sql: `SELECT rn.pool_id AS poolId, rn.runner_id AS runnerId, rn.state, ${runnerCapacitySql} AS capacity,
          (p.image_digest IS NOT NULL AND rn.release_digest IS NOT p.image_digest) AS release,
          (rn.config_revision < p.config_revision) AS setup,
          CASE WHEN json_extract(a.snapshot_json, '$.rolloutWait.revision') = p.revision
            THEN json_extract(a.snapshot_json, '$.rolloutWait.reason') END AS waitReason,
          ra.active_job_id AS activeJob,
          (SELECT json_extract(entry.value, '$.activity') FROM analytics_samples AS s, json_each(s.runners_json) AS entry
            WHERE s.pool_id = rn.pool_id
              AND s.slot = (SELECT max(slot) FROM analytics_samples WHERE pool_id = rn.pool_id)
              AND json_extract(entry.value, '$.runnerId') = rn.runner_id) AS activity
        FROM runners AS rn JOIN pools AS p ON p.pool_id = rn.pool_id
          LEFT JOIN runner_activity AS ra ON ra.runner_id = rn.runner_id
          LEFT JOIN pool_activity AS a ON a.pool_id = rn.pool_id
        WHERE rn.deleted_at IS NULL AND rn.state IN (${occupying}) AND p.archived_at IS NULL${rolloutScope("rn.pool_id", poolIds)}
        ORDER BY rn.pool_id, rn.slot`,
      args: scoped,
    },
    {
      sql: `SELECT p.pool_id AS poolId, o.id, o.runner_id AS runnerId, o.phase, o.error_code AS errorCode,
          o.finished_at AS finishedAt, coalesce(o.activity_at, o.finished_at, o.next_at) AS at,
          ${runnerCapacitySql} AS capacity,
          (json_extract(o.target_json, '$.upgrade') = 1 AND json_extract(o.target_json, '$.retireFirst') = 1
            AND o.phase <> 'done' AND NOT EXISTS (SELECT 1 FROM operations newer
              WHERE newer.pool_id = p.pool_id AND newer.affects_capacity = 1 AND newer.rowid > o.rowid)) AS restoring
        FROM pools AS p JOIN operations AS o ON o.rowid = (
          SELECT rowid FROM operations WHERE pool_id = p.pool_id AND kind = 'replace-runner'
            AND reason IN ('upgrade', 'config-rollout', 'api')
          ORDER BY rowid DESC LIMIT 1)
        LEFT JOIN runners original ON original.pool_id = p.pool_id AND original.runner_id = o.runner_id
        WHERE p.archived_at IS NULL${rolloutScope("p.pool_id", poolIds)}`,
      args: scoped,
    },
  ]);
  const rollouts = new Map<string, PoolRollout>();
  const rollout = (poolId: string) => {
    let found = rollouts.get(poolId);
    if (!found)
      rollouts.set(poolId, (found = { runners: [], operation: null }));
    return found;
  };
  for (const row of runnerRows ?? []) {
    const activity = row.activity;
    const current = rollout(String(row.poolId));
    if (typeof row.waitReason === "string") current.waitReason = row.waitReason;
    current.runners.push({
      runnerId: String(row.runnerId),
      capacity: Number(row.capacity),
      state: String(row.state),
      release: Number(row.release) === 1,
      setup: Number(row.setup) === 1,
      activity:
        activity === "idle" || activity === "busy" || activity === "paused"
          ? activity
          : null,
      busy: typeof row.activeJob === "string",
      jobId: typeof row.activeJob === "string" ? row.activeJob : null,
    });
  }
  for (const row of operationRows ?? []) {
    const current = rollout(String(row.poolId));
    // A sole successor already has the new digest, but registration and smoke must still pass.
    const restoring = Number(row.restoring) === 1;
    const [successor] = current.runners;
    if (
      restoring &&
      current.runners.length === 1 &&
      successor &&
      (successor.state === "starting" || successor.state === "creating")
    )
      successor.release = true;
    current.operation = {
      id: String(row.id),
      capacity: Number(row.capacity),
      restoring,
      runnerId: typeof row.runnerId === "string" ? row.runnerId : null,
      phase: String(row.phase),
      errorCode: typeof row.errorCode === "string" ? row.errorCode : null,
      finishedAt: time(row.finishedAt),
      at: time(row.at),
    };
  }
  const pools = (poolRows ?? []).map(parsePoolRelease);
  for (const pool of pools) {
    const current = rollouts.get(pool.poolId);
    if (current)
      pool.outdated = rolloutCapacity(
        current.runners.filter((runner) => runner.release),
      );
  }
  return { pools, rollouts };
}

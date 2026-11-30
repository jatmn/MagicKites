import { GuardFailedError, guard, type BatchRunner } from "./batch";
import { occupyingStates } from "./operations";

const occupying = occupyingStates.map((state) => `'${state}'`).join(", ");

const replacementNeeded = `EXISTS (SELECT 1 FROM runners WHERE pool_id = $poolId
  AND state IN (${occupying}) AND release_digest IS NOT $digest)`;

export async function releaseNeedsReplacement(store: BatchRunner, poolId: string, digest: string): Promise<boolean> {
  const [rows] = await store.runBatch([{
    sql: `SELECT ${replacementNeeded} AS needed`, args: { $poolId: poolId, $digest: digest },
  }]);
  return Number(rows![0]!.needed) === 1;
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
  change: { poolId: string; expectedRevision: number; version: string; digest: string; reducedCapacity: boolean; actorId: string; now: number;
    requireNoReplacement?: boolean },
): Promise<"saved" | "revision-conflict" | "runner-inventory-changed"> {
  const args = { $poolId: change.poolId };
  try {
    await store.runBatch([
      guard("revision", "EXISTS (SELECT 1 FROM pools WHERE pool_id = $poolId AND archived_at IS NULL AND revision = $expected)",
        { ...args, $expected: change.expectedRevision }),
      ...(change.requireNoReplacement ? [guard("runner-inventory-changed", `NOT ${replacementNeeded}`,
        { ...args, $digest: change.digest })] : []),
      {
        sql: `INSERT INTO pool_releases (pool_id, revision, version, digest, previous_version, previous_digest, reduced_capacity, actor_id, changed_at)
          SELECT $poolId, coalesce((SELECT max(revision) FROM pool_releases WHERE pool_id = $poolId), 0) + 1, $version, $digest,
            desired_version, image_digest, $reduced, $actor, $now
          FROM pools WHERE pool_id = $poolId`,
        args: { ...args, $version: change.version, $digest: change.digest, $reduced: change.reducedCapacity ? 1 : 0, $actor: change.actorId, $now: change.now },
      },
      {
        sql: "UPDATE pools SET desired_version = $version, image_digest = $digest, revision = revision + 1 WHERE pool_id = $poolId",
        args: { ...args, $version: change.version, $digest: change.digest },
      },
    ]);
  } catch (error) {
    if (error instanceof GuardFailedError) return error.guard === "runner-inventory-changed" ? error.guard : "revision-conflict";
    throw error;
  }
  return "saved";
}

export interface PoolRelease {
  poolId: string;
  clusterId: string;
  revision: number;
  version: string;
  digest: string | null;
  /** The release the last change replaced, for a rollback. */
  previous: { version: string; digest: string } | null;
  reducedCapacity: boolean;
  changedBy: string | null;
  changedAt: number | null;
  /** Live runners, and how many still run another release. */
  runners: number;
  outdated: number;
  /** The pool's image repository path, `namespace/name`, when pinned to a digest. */
  image: string | null;
  /** The Bunny registry the pool's images are pulled through. */
  registryId: string;
}

export async function readPoolReleases(store: BatchRunner, poolIds: "*" | readonly string[]): Promise<PoolRelease[]> {
  const [rows] = await store.runBatch([{
    sql: `SELECT p.pool_id AS poolId, p.cluster_id AS clusterId, p.revision, p.desired_version AS version, p.image_digest AS digest,
        p.image_namespace AS imageNamespace, p.image_name AS imageName, p.registry_id AS registryId,
        r.previous_version AS previousVersion, r.previous_digest AS previousDigest, r.reduced_capacity AS reduced,
        r.actor_id AS actor, r.changed_at AS changedAt,
        (SELECT count(*) FROM runners WHERE pool_id = p.pool_id AND state IN (${occupying})) AS runners,
        (SELECT count(*) FROM runners WHERE pool_id = p.pool_id AND state IN (${occupying})
          AND release_digest IS NOT p.image_digest) AS outdated
      FROM pools AS p
        LEFT JOIN pool_releases AS r ON r.pool_id = p.pool_id
          AND r.revision = (SELECT max(revision) FROM pool_releases WHERE pool_id = p.pool_id)
      WHERE p.archived_at IS NULL AND ($all OR p.pool_id IN (SELECT value FROM json_each($pools)))
      ORDER BY p.pool_id`,
    args: { $all: poolIds === "*" ? 1 : 0, $pools: JSON.stringify(poolIds === "*" ? [] : poolIds) },
  }]);
  return rows!.map((row) => ({
    poolId: String(row.poolId), clusterId: String(row.clusterId), revision: Number(row.revision), version: String(row.version),
    digest: row.digest === null ? null : String(row.digest),
    previous: typeof row.previousVersion === "string" && typeof row.previousDigest === "string"
      ? { version: row.previousVersion, digest: row.previousDigest } : null,
    reducedCapacity: Number(row.reduced) === 1,
    changedBy: row.actor === null || row.actor === undefined ? null : `github:${String(row.actor)}`,
    changedAt: row.changedAt === null || row.changedAt === undefined ? null : Number(row.changedAt),
    runners: Number(row.runners), outdated: Number(row.outdated),
    image: typeof row.digest === "string" && typeof row.imageNamespace === "string" && typeof row.imageName === "string"
      ? `${row.imageNamespace}/${row.imageName}` : null,
    registryId: String(row.registryId),
  }));
}

import {
  GuardFailedError,
  guard,
  type BatchRow,
  type BatchRunner,
  type BatchStatement,
} from "./batch";
import { effectivePoolPinSql, occupyingStates } from "./operations";
import {
  isRunnerImageVariant,
  type RunnerImageVariantId,
  type VariantPinOverrides,
} from "./runner-resources.ts";

const occupying = occupyingStates.map((state) => `'${state}'`).join(", ");

const targetReplacementPinExpr = effectivePoolPinSql(
  "pools.image_variant",
  "$version",
  "$digest",
);
const replacementNeeded = `EXISTS (SELECT 1 FROM runners JOIN pools USING (pool_id)
  WHERE runners.pool_id = $poolId AND runners.deleted_at IS NULL AND runners.state IN (${occupying})
    AND (${targetReplacementPinExpr}) IS NOT NULL AND runners.release_digest IS NOT (${targetReplacementPinExpr}))`;

const effectiveDigestExpr = effectivePoolPinSql(
  "p2.image_variant",
  "p2.desired_version",
  "p2.image_digest",
);
const nextReleasePinExpr = effectivePoolPinSql(
  "p2.image_variant",
  "coalesce($version, p2.desired_version)",
  "$digest",
);

function poolReleasesSql(
  filterP: string,
  filterP2: string,
  extraRunnerSelect = "",
  extraOuterSelect = "",
): string {
  return `SELECT p.pool_id AS poolId, p.cluster_id AS clusterId, p.revision, p.desired_version AS version, p.image_digest AS digest,
      p.image_variant AS imageVariant,
      p.image_namespace AS imageNamespace, p.image_name AS imageName, p.registry_id AS registryId,
      r.previous_version AS previousVersion, r.previous_digest AS previousDigest, r.reduced_capacity AS reduced,
      r.actor_id AS actor, r.changed_at AS changedAt,
      coalesce(rc.runners, 0) AS runners,
      coalesce(rc.outdated, 0) AS outdated${extraOuterSelect}
    FROM pools AS p
      LEFT JOIN pool_releases AS r ON r.pool_id = p.pool_id
        AND r.revision = (SELECT max(revision) FROM pool_releases WHERE pool_id = p.pool_id)
      LEFT JOIN (
        SELECT rn.pool_id,
          count(*) AS runners,
          sum(CASE WHEN (${effectiveDigestExpr}) IS NOT NULL AND rn.release_digest IS NOT (${effectiveDigestExpr}) THEN 1 ELSE 0 END) AS outdated${extraRunnerSelect}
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
  `,\n          max(CASE WHEN (${nextReleasePinExpr}) IS NOT NULL AND rn.release_digest IS NOT (${nextReleasePinExpr}) THEN 1 ELSE 0 END) AS needsReplacement`,
  ",\n      coalesce(rc.needsReplacement, 0) AS needsReplacement",
);

function parsePoolRelease(row: BatchRow): PoolRelease {
  return {
    poolId: String(row.poolId),
    clusterId: String(row.clusterId),
    revision: Number(row.revision),
    version: String(row.version),
    digest: row.digest === null ? null : String(row.digest),
    ...(isRunnerImageVariant(row.imageVariant)
      ? { imageVariant: row.imageVariant }
      : {}),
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
    runners: Number(row.runners),
    outdated: Number(row.outdated),
    image:
      typeof row.digest === "string" &&
      typeof row.imageNamespace === "string" &&
      typeof row.imageName === "string"
        ? `${row.imageNamespace}/${row.imageName}`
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
  variantPins?: VariantPinOverrides,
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
            $version: change.version,
            $digest: change.digest,
            $variantPins: variantPins ? JSON.stringify(variantPins) : null,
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
  variantPins?: VariantPinOverrides,
): Promise<
  | { status: "saved"; pool: PoolRelease }
  | { status: "revision-conflict" | "runner-inventory-changed" }
> {
  try {
    const results = await store.runBatch([
      ...poolReleaseWriteStatements(change, variantPins),
      {
        sql: singlePoolReleaseSql,
        args: {
          $poolId: change.poolId,
          $variantPins: variantPins ? JSON.stringify(variantPins) : null,
        },
      },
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
  revision: number;
  version: string;
  digest: string | null;
  imageVariant?: RunnerImageVariantId;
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

/** Read one pool's release state and whether moving to `digest` (and `version`) needs runner replacement in one query. */
export async function readPoolReleaseWithReplacement(
  store: BatchRunner,
  poolId: string,
  digest: string,
  version?: string,
  variantPins?: VariantPinOverrides,
): Promise<{ pool: PoolRelease; needsReplacement: boolean } | null> {
  const [rows] = await store.runBatch([
    {
      sql: singlePoolReleaseWithReplacementSql,
      args: {
        $poolId: poolId,
        $digest: digest,
        $version: version ?? null,
        $variantPins: variantPins ? JSON.stringify(variantPins) : null,
      },
    },
  ]);
  const row = rows![0];
  if (!row) return null;
  return {
    pool: parsePoolRelease(row),
    needsReplacement: Number(row.needsReplacement) === 1,
  };
}

export async function readPoolReleases(
  store: BatchRunner,
  poolIds: "*" | readonly string[],
  variantPins?: VariantPinOverrides,
): Promise<PoolRelease[]> {
  if (poolIds !== "*" && poolIds.length === 0) return [];
  const $variantPins = variantPins ? JSON.stringify(variantPins) : null;
  const statement: BatchStatement =
    poolIds === "*"
      ? { sql: allPoolReleasesSql, args: { $variantPins } }
      : poolIds.length === 1
        ? {
            sql: singlePoolReleaseSql,
            args: { $poolId: poolIds[0]!, $variantPins },
          }
        : {
            sql: selectedPoolReleasesSql,
            args: { $pools: JSON.stringify(poolIds), $variantPins },
          };
  const [rows] = await store.runBatch([statement]);
  return rows!.map(parsePoolRelease);
}

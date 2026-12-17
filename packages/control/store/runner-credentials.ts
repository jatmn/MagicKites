import { guard, type BatchRunner, type BatchStatement } from "./batch.ts";

const scopes = [
  "work-order:claim",
  "work-order:report",
  "telemetry:write",
] as const;
export type RunnerScope = (typeof scopes)[number];
const lifetimeMs = 15 * 60_000;

export function mintRunnerToken() {
  const token = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString("base64url");
  return {
    token,
    hash: new Uint8Array(new Bun.CryptoHasher("sha256").update(token).digest()),
  };
}

/** Commit the digest alongside its runner, before the provider call. */
export function issueRunnerCredential(
  runnerId: string,
  hash: Uint8Array,
): BatchStatement {
  return {
    sql: `INSERT INTO runner_credentials (runner_id, token_hash, bootstrap_hash, scopes, issued_at, expires_at)
      VALUES ($runnerId, $hash, $hash, $scopes, {{now}}, {{now}} + ${lifetimeMs})`,
    args: { $runnerId: runnerId, $hash: hash, $scopes: JSON.stringify(scopes) },
  };
}

export interface RunnerProof {
  runnerId: string;
  appId: string;
  hash: Uint8Array;
}

const valid = `runner_id = $runnerId AND token_hash = $hash AND revoked_at IS NULL
  AND issued_at <= {{now}} AND expires_at > {{now}}
  AND EXISTS (SELECT 1 FROM runners r JOIN pools p USING (pool_id)
    WHERE r.runner_id = $runnerId AND r.app_id = $appId AND r.app_missing = 0
      AND r.state IN ('starting', 'ready', 'draining')
      AND p.routing_backend IN ('github', 'shared') AND p.archived_at IS NULL)`;

function proofArgs(proof: RunnerProof) {
  return { $runnerId: proof.runnerId, $appId: proof.appId, $hash: proof.hash };
}

const scoped = `EXISTS (SELECT 1 FROM runner_credentials WHERE ${valid}
  AND EXISTS (SELECT 1 FROM json_each(scopes) WHERE value = $scope))`;

/** Recheck inside each fenced transaction, including after provider calls. */
export function runnerGuard(proof: RunnerProof, scope: RunnerScope) {
  return guard("runner", scoped, { ...proofArgs(proof), $scope: scope });
}

/** A stale bootstrap is only a restart hint. Never revoke or authenticate with it. */
export async function noteRejectedBootstrap(
  store: BatchRunner,
  proof: RunnerProof,
) {
  await store.runBatch([
    {
      sql: `UPDATE runner_credentials SET restart_at = {{now}}
      WHERE runner_id = $runnerId AND bootstrap_hash = $hash AND token_hash <> $hash
        AND restart_at IS NULL AND revoked_at IS NULL AND expires_at > {{now}}
        AND EXISTS (SELECT 1 FROM runners WHERE runner_id = $runnerId AND app_id = $appId
          AND supervised = 1 AND app_missing = 0 AND state IN ('starting','ready'))`,
      args: proofArgs(proof),
    },
  ]);
}

/** Never cache this result. Rotation and revocation take effect at commit. */
export async function authenticateRunner(
  store: BatchRunner,
  proof: RunnerProof,
  scope: RunnerScope,
) {
  const args = { ...proofArgs(proof), $scope: scope };
  const [rows] = await store.runBatch([
    {
      sql: `SELECT pool_id AS poolId, routing_backend AS backend, state, restart_at
        FROM runners JOIN pools USING (pool_id) JOIN runner_credentials USING (runner_id)
        WHERE runner_id = $runnerId AND ${scoped}`,
      args,
    },
  ]);
  const row = rows![0];
  // Keep normal authentication read-only. Only a current, scoped proof
  // can clear a suspected restart between rotations.
  if (row?.restart_at != null)
    await store.runBatch([
      {
        sql: `UPDATE runner_credentials SET restart_at = NULL
        WHERE runner_id = $runnerId AND restart_at = $at AND ${scoped}`,
        args: { ...args, $at: row.restart_at },
      },
    ]);
  return row
    ? {
        runnerId: proof.runnerId,
        appId: proof.appId,
        poolId: String(row.poolId),
        backend: String(row.backend),
        state: String(row.state),
      }
    : null;
}

/** Compare and swap in one statement. A concurrent renewal cannot replay the old token or enlarge its scopes. */
export async function rotateRunnerCredential(
  store: BatchRunner,
  proof: RunnerProof,
) {
  const next = mintRunnerToken();
  const [rows] = await store.runBatch([
    {
      sql: `UPDATE runner_credentials SET rotated_from = token_hash, token_hash = $next, restart_at = NULL,
        issued_at = {{now}}, expires_at = {{now}} + ${lifetimeMs}
      WHERE ${valid} RETURNING runner_id`,
      args: { ...proofArgs(proof), $next: next.hash },
    },
  ]);
  return rows!.length ? next.token : null;
}

import { routeDirectory } from "./github-routes.ts";
import type { Installation, Repository } from "../../providers/github-app.ts";
import { guard, type BatchRunner, type BatchStatement } from "./batch.ts";

// Guards force primary reads on Bunny, including decisions about cached credentials.
const primary = guard(
  "github-app",
  "EXISTS (SELECT 1 FROM github_app_config WHERE id = 1)",
);
export const revisionGuard = (revision: number) =>
  guard(
    "github-revision",
    "(SELECT revision FROM github_app_config WHERE id = 1) = $revision",
    { $revision: revision },
  );

export const inventoryGuard = (revision: number) =>
  guard(
    "github-inventory",
    "(SELECT inventory_revision FROM github_app_config WHERE id = 1) = $revision",
    { $revision: revision },
  );

export async function readApp(store: BatchRunner, repository?: number) {
  const [, rows] = await store.runBatch([
    primary,
    {
      sql:
        repository === undefined
          ? "SELECT revision, inventory_revision, encrypted_config FROM github_app_config WHERE id = 1"
          : `SELECT revision, inventory_revision, encrypted_config, installation_id, account_type
         FROM github_app_config CROSS JOIN github_repositories JOIN github_installations USING (installation_id)
         WHERE repository_id = $repo AND enabled = 1 AND suspended_at IS NULL`,
      args: repository === undefined ? {} : { $repo: repository },
    },
  ]);
  const row = rows![0];
  if (!row?.encrypted_config) return null;
  return {
    revision: Number(row.revision),
    inventoryRevision: Number(row.inventory_revision),
    sealed: new Uint8Array(row.encrypted_config as ArrayBuffer),
    installationId: Number(row.installation_id),
    personal: row.account_type === "User",
  };
}

export async function appDirectory(store: BatchRunner, admin: BatchStatement) {
  const [, config, installations, repositories, pools] = await store.runBatch([
    admin,
    {
      sql: "SELECT revision, encrypted_config IS NOT NULL AS configured FROM github_app_config WHERE id = 1",
    },
    {
      sql: `SELECT installation_id AS id, account_login AS login, account_type AS type, suspended_at AS suspendedAt
            FROM github_installations ORDER BY account_login COLLATE NOCASE`,
    },
    {
      sql: `SELECT repository_id AS id, installation_id AS installationId, full_name AS fullName, private, enabled, fork_policy_override AS forkPolicyOverride
            FROM github_repositories ORDER BY installation_id, full_name COLLATE NOCASE`,
    },
    routeDirectory,
  ]);
  const routes = pools!.map(({ sets, repos, ...pool }) => ({
    ...pool,
    strictFifo: !!pool.strictFifo,
    priorityEnabled: !!pool.priorityEnabled,
    honorBuildkitePriority: !!pool.honorBuildkitePriority,
    labelSets: JSON.parse(String(sets)),
    repositories: JSON.parse(String(repos)),
  }));
  return {
    routes,
    revision: Number(config![0]!.revision),
    configured: !!config![0]!.configured,
    installations,
    repositories,
  };
}

export async function changeApp(
  store: BatchRunner,
  expected: BatchStatement,
  changes: BatchStatement[],
  kind: "inventory" | "selection" = "inventory",
) {
  // Every write invalidates credentials and stale forms. Inventory upserts preserve the latest selection.
  const results = await store.runBatch([
    expected,
    ...changes,
    {
      sql: `UPDATE github_app_config SET revision = revision + 1, inventory_revision = inventory_revision + $increment
          WHERE id = 1 RETURNING inventory_revision`,
      args: { $increment: kind === "selection" ? 0 : 1 },
    },
  ]);
  return Number(results.at(-1)![0]!.inventory_revision);
}

/** Apply complete snapshots only. A suspended installation retains its visible, disabled repository list. */
export function syncInventory(
  installations: Installation[],
  repositories: Repository[],
  single?: number,
): BatchStatement[] {
  const apps = JSON.stringify(installations);
  const repos = JSON.stringify(repositories);
  return [
    ...(single === undefined
      ? [
          {
            sql: "DELETE FROM github_installations WHERE installation_id NOT IN (SELECT value ->> '$.id' FROM json_each($apps))",
            args: { $apps: apps },
          },
        ]
      : []),
    {
      sql: `INSERT INTO github_installations (installation_id, account_login, account_type, suspended_at)
        SELECT value ->> '$.id', value ->> '$.login', value ->> '$.type', value ->> '$.suspendedAt'
        FROM json_each($apps) WHERE true
        ON CONFLICT(installation_id) DO UPDATE SET account_login = excluded.account_login,
          account_type = excluded.account_type, suspended_at = excluded.suspended_at`,
      args: { $apps: apps },
    },
    {
      sql: `UPDATE github_repositories SET enabled = 0
            WHERE enabled = 1 AND installation_id IN (SELECT installation_id FROM github_installations WHERE suspended_at IS NOT NULL)`,
    },
    {
      sql: `DELETE FROM github_repositories WHERE ($single IS NULL OR installation_id = $single)
        AND installation_id IN (SELECT installation_id FROM github_installations WHERE suspended_at IS NULL)
        AND repository_id NOT IN (SELECT value ->> '$.id' FROM json_each($repos))`,
      args: { $single: single ?? null, $repos: repos },
    },
    {
      sql: `INSERT INTO github_repositories (repository_id, installation_id, full_name, private)
        SELECT value ->> '$.id', value ->> '$.installationId', value ->> '$.fullName', value ->> '$.private'
        FROM json_each($repos) WHERE true
        ON CONFLICT(repository_id) DO UPDATE SET full_name = excluded.full_name, private = excluded.private,
          installation_id = excluded.installation_id,
          enabled = enabled AND installation_id = excluded.installation_id AND private = excluded.private,
          fork_policy_override = CASE WHEN installation_id = excluded.installation_id AND private = excluded.private
            THEN fork_policy_override END`,
      args: { $repos: repos },
    },
  ];
}

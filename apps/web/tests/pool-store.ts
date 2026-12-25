import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubGrants } from "../../manager/auth/grants.ts";
import { createOperationRoutes } from "../../manager/server/operations.ts";
import { createPool } from "../../../packages/control/store/operations.ts";
import { SqliteControlStore } from "../../../packages/control/store/sqlite.ts";

/** The signed-in administrator every sample route answers. */
export const adminAccess = {
  readPrincipal: async () =>
    ({ githubUserId: 1234, login: "admin", role: "admin" }) as const,
  grants: new GitHubGrants("1234:admin:*"),
};

/** A migrated store in its own directory, removed by the pushed cleanup steps. */
export function openStore(name: string, cleanup: Array<() => void>) {
  const directory = mkdtempSync(join(tmpdir(), `${name}-`));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "store.sqlite");
  const store = new SqliteControlStore(file, undefined, { synchronous: "OFF" });
  cleanup.push(() => store.close());
  const lease = store.claimLease(name, 60_000);
  if (!lease) throw new Error("No lease");
  store.applyMigrations(lease);
  return { store, file };
}

/** Store pool-a, a Buildkite pool without scaling settings. */
export const createSamplePool = (
  store: SqliteControlStore,
  adminCeiling: number,
) =>
  createPool(store, {
    poolId: "pool-a",
    orgSlug: "org",
    clusterId: "cluster",
    queueId: "queue",
    queueKey: "ci-linux",
    region: "DE",
    registryId: "1",
    namePattern: "ci-%02d",
    encryptedAgentToken: new Uint8Array([1]),
    desiredVersion: "0.2.0",
    image: {
      namespace: "jatmn",
      name: "runner",
      digest: `sha256:${"b".repeat(64)}`,
    },
    adminCeiling,
    actorId: "1234",
    now: Date.now(),
    namePrefix: "ci-",
  });

/** Operation routes for the administrator; a route that needs a provider names it in `options`. */
export const operationRoutes = (
  store: SqliteControlStore,
  options: Partial<Parameters<typeof createOperationRoutes>[0]> = {},
) =>
  createOperationRoutes({
    ...adminAccess,
    store,
    writesEnabled: true,
    operationAuthorized: async () => true,
    verified: new Set(),
    organization: "org",
    secrets: undefined as never,
    listApps: async () => [],
    preflightAgentToken: undefined as never,
    queueKey: undefined as never,
    ...options,
  });

export const jsonRequest = (method: string, path: string, body: unknown) =>
  new Request(`https://example.invalid${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

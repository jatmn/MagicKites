import { createPool } from "../operations.ts";
import type { SqliteControlStore } from "../sqlite.ts";

/** Create pool-a, a Buildkite pool, or the pool a test describes in `changes`. */
export const createTestPool = (
  store: SqliteControlStore,
  now: number,
  changes: Partial<Parameters<typeof createPool>[1]> = {},
) =>
  createPool(store, {
    poolId: "pool-a",
    orgSlug: "org",
    clusterId: "cluster",
    queueId: "4f7a3c2e-1b2d-4e5f-8a9b-0c1d2e3f4a5b",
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
    adminCeiling: 3,
    actorId: "1234",
    now,
    namePrefix: "ci-",
    ...changes,
  });

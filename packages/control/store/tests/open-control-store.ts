import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteControlStore } from "../sqlite.ts";

let migrated: Uint8Array | undefined;

/** An empty store after every migration, with its lease unclaimed. Built once per test process. */
function migratedDatabase(): Uint8Array {
  const directory = mkdtempSync(join(tmpdir(), "migrated-store-"));
  try {
    const file = join(directory, "store.sqlite");
    const store = new SqliteControlStore(file, () => 0, { synchronous: "OFF" });
    const lease = store.claimLease("migrations", 1);
    if (!lease || !store.applyMigrations(lease))
      throw new Error("The store did not migrate");
    store.close();
    const database = new Database(file);
    database.run(
      "UPDATE manager_lease SET holder_id = NULL, lease_until = NULL, fence = 0",
    );
    database.close();
    return readFileSync(file);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * A store in its own directory, and a second connection to inspect it. The pushed
 * cleanup steps close both and remove the directory. The store is already migrated,
 * unless a test about migration itself asks for an empty one.
 */
export function openControlStore(
  name: string,
  clock: () => number,
  cleanup: Array<() => unknown>,
  { empty = false } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), `${name}-`));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, "store.sqlite");
  if (!empty) writeFileSync(filename, (migrated ??= migratedDatabase()));
  const store = new SqliteControlStore(filename, clock, {
    synchronous: "OFF",
    journalMode: "MEMORY",
  });
  const observe = new Database(filename);
  observe.run("PRAGMA synchronous = OFF");
  observe.run("UPDATE schema_migrations SET applied_at = ?", [clock()]);
  cleanup.push(
    () => observe.close(),
    () => store.close(),
  );
  return { directory, filename, store, observe };
}

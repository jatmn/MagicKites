import { expect, test } from "bun:test";
import {
  readRunnerSizeSettings,
  saveRunnerSizeSettings,
} from "./runner-sizes.ts";
import { SqliteControlStore } from "./sqlite.ts";

test("runner size settings persist with a revision and refuse a stale save", async () => {
  const store = new SqliteControlStore(":memory:", () => 1_000);
  try {
    const lease = store.claimLease("leader", 60_000);
    if (!lease) throw new Error("lease not claimed");
    expect(store.applyMigrations(lease)).toBe(true);
    expect(await readRunnerSizeSettings(store)).toEqual({
      revision: 0,
      namedSizes: [],
      hiddenPresets: [],
    });
    const settings = {
      namedSizes: [{ name: "Builder", cpuMillis: 3_000, memoryMiB: 6_144 }],
      hiddenPresets: ["xl" as const],
    };
    expect(await saveRunnerSizeSettings(store, 0, settings)).toBe(1);
    expect(await readRunnerSizeSettings(store)).toEqual({
      revision: 1,
      ...settings,
    });
    expect(
      await saveRunnerSizeSettings(store, 0, {
        namedSizes: [],
        hiddenPresets: [],
      }),
    ).toBeNull();
    expect(await readRunnerSizeSettings(store)).toEqual({
      revision: 1,
      ...settings,
    });
  } finally {
    store.close();
  }
});

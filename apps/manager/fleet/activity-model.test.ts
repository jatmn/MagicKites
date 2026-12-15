import { expect, test } from "bun:test";
import {
  activityToCsv, activityToJson, describeActivity, filterActivityEntries,
  formatOperationDuration, matchesActivityFilter, operationDurationMs, type ActivityView,
} from "../../web/activity-model.ts";

test("describes operations with their progress and who started them, and settings and budget events", () => {
  const operation = (overrides: object) => ({
    at: 1, kind: "operation" as const, poolId: "pool-a", actor: "github:1234", action: "scale",
    operation: { id: "op", phase: "apply", reason: "manual", target: { runners: 2 }, errorCode: null, finished: false, uncertain: false, lastOutcome: null, ...overrides },
  });
  expect(describeActivity(operation({}))).toBe("scale to 2 on pool pool-a, in progress (apply), started by GitHub user 1234.");
  expect(describeActivity({ ...operation({ phase: "deferred", finished: true, errorCode: "budget-hold" }), actor: "system:control-loop" }))
    .toBe("scale to 2 on pool pool-a, deferred: budget-hold, started by the control loop.");
  expect(describeActivity(operation({ phase: "verify", lastOutcome: "registration-unknown-forbidden" })))
    .toContain("in progress (verify): Buildkite could not be read (forbidden)");
  expect(describeActivity(operation({ phase: "needs_attention", finished: true, errorCode: "registration-timeout" })))
    .toContain("needs attention: Buildkite registration did not verify within 15 minutes");
  expect(describeActivity({ ...operation({ phase: "needs_attention", finished: true, uncertain: true }) }))
    .toContain("needs attention, still being confirmed");
  expect(describeActivity({ at: 1, kind: "settings", poolId: "pool-a", actor: "github:7", action: "override" }))
    .toBe("Start or stop changed on pool pool-a by GitHub user 7.");
  expect(describeActivity({ at: 1, kind: "budget", poolId: null, actor: "system:control-loop", action: "hold-latched" }))
    .toBe("Budget hold latched for the fleet by the control loop.");
});

test("describes a capacity change", () => {
  expect(describeActivity({ at: 1, kind: "capacity", poolId: null, actor: "github:7", action: "fleet-capacity" }))
    .toBe("Capacity limits or scaling changed for the fleet by GitHub user 7.");
});

test("matches control-loop entries under Needs attention and filters by search and pool", () => {
  const entries: ActivityView[] = [
    {
      at: 1_800_000_045_000, kind: "operation", poolId: "pool-a", actor: "github:1", action: "scale",
      operation: {
        id: "op-1", phase: "done", reason: "manual", target: { runners: 2 }, errorCode: null,
        finished: true, uncertain: false, startedAt: 1_800_000_000_000, lastOutcome: "scaled",
      },
    },
    {
      at: 1_800_000_020_000, kind: "control-loop", poolId: "pool-a", actor: "system:manager", action: "runner-app-missing",
      detail: { runnerName: "ci-01" },
    },
    {
      at: 1_800_000_010_000, kind: "control-loop", poolId: "pool-b", actor: "system:control-loop", action: "scaling-paused",
      detail: ["missing-scaling-policy"],
    },
    {
      at: 1_800_000_005_000, kind: "budget", poolId: null, actor: "system:control-loop", action: "hold-latched",
    },
  ];

  expect(matchesActivityFilter(entries[1]!, "attention")).toBe(true);
  expect(matchesActivityFilter(entries[2]!, "attention")).toBe(true);
  expect(matchesActivityFilter(entries[3]!, "attention")).toBe(true);
  expect(matchesActivityFilter(entries[0]!, "attention")).toBe(false);

  expect(filterActivityEntries(entries, "attention", "", "pool-a").map((e) => e.action)).toEqual(["runner-app-missing"]);
  expect(filterActivityEntries(entries, "all", "ci-01", "").map((e) => e.action)).toEqual(["runner-app-missing"]);
  expect(filterActivityEntries(entries, "all", "", "__fleet__").map((e) => e.action)).toEqual(["hold-latched"]);

  expect(operationDurationMs(entries[0]!)).toBe(45_000);
  expect(formatOperationDuration(45_000)).toBe("45s");
  expect(formatOperationDuration(250)).toBe("<1s");
  expect(operationDurationMs(entries[1]!)).toBeNull();

  const csv = activityToCsv(entries.slice(0, 2));
  expect(csv).toContain("45000");
  expect(csv).toContain("runner-app-missing");
  const json = JSON.parse(activityToJson(entries.slice(0, 1))) as Array<{ durationMs: number; action: string }>;
  expect(json[0]).toMatchObject({ durationMs: 45_000, action: "scale" });
});

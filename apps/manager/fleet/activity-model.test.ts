import { expect, test } from "bun:test";
import { describeActivity } from "../../web/activity-model.ts";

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

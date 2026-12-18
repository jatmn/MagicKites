import { expect, test } from "bun:test";
import { workflowIdentity } from "./github-app.ts";

const steps = [
  { name: "Set up job", conclusion: "success" },
  { name: "Build", conclusion: "cancelled" },
  { name: "Run tests", conclusion: "failure" },
  { name: "Upload logs", conclusion: "skipped" },
];

const step = (conclusion: string | null, list: unknown) =>
  workflowIdentity({ conclusion, steps: list }).failedStep;

test("workflowIdentity names the step that ended the job the way the job ended", () => {
  expect(step("failure", steps)).toBe("Run tests");
  expect(step("cancelled", steps)).toBe("Build");
  expect(step("timed_out", steps)).toBe("Build");
  expect(step("success", steps)).toBeNull();
  expect(step(null, steps)).toBeNull();
  // Deliveries without steps, or with unnamed steps, report no step.
  expect(step("failure", undefined)).toBeNull();
  expect(step("failure", [{ conclusion: "failure" }])).toBeNull();
  expect(step("failure", [null, "step"])).toBeNull();
});

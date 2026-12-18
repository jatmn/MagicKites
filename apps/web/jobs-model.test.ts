import { expect, test } from "bun:test";
import {
  canManagePoolJobs,
  classifyWaitingReason,
  computeReorderPlan,
  groupFailedJobsByBuild,
  safeExternalJobUrl,
  sortWaitingJobs,
  waitingReasonTone,
  type JobsSession,
  type RecentFailedJobView,
} from "./jobs-model.ts";
import { formatWaitSeconds } from "./format.ts";

test("classifyWaitingReason maps every queue condition to plain-language wording", () => {
  expect(
    classifyWaitingReason({
      hasMatchingPool: false,
      intakePaused: false,
      overBudget: false,
      startingRunner: false,
      atMaximum: false,
    }),
  ).toBe("No pool matches this job's tags");
  expect(
    classifyWaitingReason({
      hasMatchingPool: true,
      intakePaused: true,
      overBudget: false,
      startingRunner: false,
      atMaximum: false,
    }),
  ).toBe("Pool intake paused");
  expect(
    classifyWaitingReason({
      hasMatchingPool: true,
      intakePaused: false,
      overBudget: true,
      startingRunner: false,
      atMaximum: false,
    }),
  ).toBe("Over budget");
  expect(
    classifyWaitingReason({
      hasMatchingPool: true,
      intakePaused: false,
      overBudget: false,
      startingRunner: true,
      atMaximum: false,
    }),
  ).toBe("Starting a runner");
  expect(
    classifyWaitingReason({
      hasMatchingPool: true,
      intakePaused: false,
      overBudget: false,
      startingRunner: false,
      atMaximum: true,
    }),
  ).toBe("Pool at its maximum runners");
  expect(
    classifyWaitingReason({
      hasMatchingPool: true,
      intakePaused: false,
      overBudget: false,
      startingRunner: false,
      atMaximum: false,
    }),
  ).toBe("All runners busy");
});

test("waitingReasonTone classifies severities consistently", () => {
  expect(waitingReasonTone("Over budget")).toBe("critical");
  expect(waitingReasonTone("No pool matches this job's tags")).toBe("critical");
  expect(waitingReasonTone("Pool intake paused")).toBe("attention");
  expect(waitingReasonTone("Pool at its maximum runners")).toBe("attention");
  expect(waitingReasonTone("Starting a runner")).toBe("active");
  expect(waitingReasonTone("All runners busy")).toBe("inactive");
});

test("computeReorderPlan orders by priority then queuedAt and plans up, down, and top moves", () => {
  const jobs = [
    { id: "j-3", priority: 0, queuedAt: 300 },
    { id: "j-1", priority: 10, queuedAt: 100 },
    { id: "j-2", priority: 5, queuedAt: 200 },
  ];
  expect(sortWaitingJobs(jobs).map((j) => j.id)).toEqual(["j-1", "j-2", "j-3"]);
  expect(computeReorderPlan(jobs, "j-3", "up")).toEqual({
    oldPosition: 3,
    newPosition: 2,
    targetPriority: 6,
    moved: true,
  });
  expect(computeReorderPlan(jobs, "j-3", "top")).toEqual({
    oldPosition: 3,
    newPosition: 1,
    targetPriority: 11,
    moved: true,
  });
  expect(computeReorderPlan(jobs, "j-1", "down")).toEqual({
    oldPosition: 1,
    newPosition: 2,
    targetPriority: 4,
    moved: true,
  });
  expect(computeReorderPlan(jobs, "j-1", "up")).toEqual({
    oldPosition: 1,
    newPosition: 1,
    targetPriority: 10,
    moved: false,
  });
  expect(computeReorderPlan(jobs, "j-3", "down")).toEqual({
    oldPosition: 3,
    newPosition: 3,
    targetPriority: 0,
    moved: false,
  });
  expect(computeReorderPlan(jobs, "missing", "up")).toBeNull();
});

test("formatWaitSeconds, safeExternalJobUrl, and groupFailedJobsByBuild handle edge cases", () => {
  expect(formatWaitSeconds(null)).toBe("—");
  expect(formatWaitSeconds(42)).toBe("42 s");
  expect(formatWaitSeconds(120)).toBe("2 min");
  expect(formatWaitSeconds(312)).toBe("5 min 12 s");
  expect(formatWaitSeconds(3660)).toBe("1 h 1 min");
  expect(formatWaitSeconds(null, "compact")).toBe("—");
  expect(formatWaitSeconds(0, "compact")).toBe("0s");
  expect(formatWaitSeconds(59.9, "compact")).toBe("59s");
  expect(formatWaitSeconds(60, "compact")).toBe("1m");
  expect(formatWaitSeconds(3599, "compact")).toBe("59m59s");
  expect(formatWaitSeconds(3600, "compact")).toBe("1h");
  expect(formatWaitSeconds(3660, "compact")).toBe("1h1m");

  expect(
    safeExternalJobUrl("https://buildkite.com/org/pipe/builds/1#job"),
  ).toBe("https://buildkite.com/org/pipe/builds/1#job");
  expect(safeExternalJobUrl("https://evil.example/phish")).toBeNull();
  expect(safeExternalJobUrl("javascript:alert(1)")).toBeNull();

  const failed: RecentFailedJobView[] = [
    {
      id: "f1",
      buildId: "b1",
      buildNumber: 7,
      pipelineSlug: "app",
      pipelineName: "App",
      repository: "acme/app",
      label: "Unit",
      state: "failed",
      webUrl: null,
      poolId: "pool-a",
      poolName: "Linux",
      queue: "ci-linux",
      finishedAt: 1000,
      exitStatus: 1,
      failureReason: "Exited with status 1",
      retriedInJobId: null,
      retriedInJobUrl: null,
    },
    {
      id: "f2",
      buildId: "b1",
      buildNumber: 7,
      pipelineSlug: "app",
      pipelineName: "App",
      repository: "acme/app",
      label: "E2E",
      state: "canceled",
      webUrl: null,
      poolId: "pool-a",
      poolName: "Linux",
      queue: "ci-linux",
      finishedAt: 1100,
      exitStatus: null,
      failureReason: "Canceled",
      retriedInJobId: null,
      retriedInJobUrl: null,
    },
  ];
  const groups = groupFailedJobsByBuild(failed);
  expect(groups).toHaveLength(1);
  expect(groups[0]?.jobs.map((j) => j.id)).toEqual(["f1", "f2"]);
});

test("canManagePoolJobs enforces role capabilities and pool scope", () => {
  const manager: JobsSession = {
    role: "manager",
    pools: ["pool-a"],
    csrfToken: "tok",
    capabilities: {
      pool: ["view-status", "pause-agent", "scale", "replace-runner"],
      installation: [],
    },
  };
  expect(canManagePoolJobs(manager, "pool-a", "pause-agent")).toBe(true);
  expect(canManagePoolJobs(manager, "pool-b", "pause-agent")).toBe(false);
  expect(canManagePoolJobs(manager, null, "pause-agent")).toBe(false);

  const readOnly: JobsSession = {
    role: "read-only",
    pools: "*",
    csrfToken: "tok",
    capabilities: { pool: ["view-status"], installation: [] },
  };
  expect(canManagePoolJobs(readOnly, "pool-a", "pause-agent")).toBe(false);
});

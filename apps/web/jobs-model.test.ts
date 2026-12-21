import { expect, test } from "bun:test";
import {
  canManagePoolJobs,
  classifyWaitingReason,
  computeReorderPlan,
  diagnoseJob,
  endedJob,
  groupFailedJobsByBuild,
  safeExternalJobUrl,
  sortWaitingJobs,
  waitingReasonTone,
  type EndedJob,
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
  expect(formatWaitSeconds(0)).toBe("0 s");
  expect(formatWaitSeconds(59.9)).toBe("59 s");
  expect(formatWaitSeconds(60)).toBe("1 min");
  expect(formatWaitSeconds(3599)).toBe("59 min 59 s");
  expect(formatWaitSeconds(3600)).toBe("1 h");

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
      retryEligible: true,
      retriedInJobId: null,
      retriedInJobUrl: null,
      conclusion: null,
      failedStep: null,
      signal: null,
      signalReason: null,
      canceledBy: null,
      memoryKills: null,
      canceledInMagicKites: null,
      endingRecorded: true,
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
      retryEligible: true,
      retriedInJobId: null,
      retriedInJobUrl: null,
      conclusion: null,
      failedStep: null,
      signal: null,
      signalReason: null,
      canceledBy: null,
      memoryKills: null,
      canceledInMagicKites: null,
      endingRecorded: true,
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

const buildkiteUrl =
  "https://buildkite.com/example/app/builds/7#00000000-0000-4000-8000-000000000001";
const githubUrl = "https://github.com/example/app/actions/runs/9/job/71";
const ended = (fields: Partial<EndedJob>): EndedJob => ({
  source: "buildkite",
  outcome: "failed",
  label: "Unit tests",
  exitStatus: null,
  webUrl: buildkiteUrl,
  conclusion: null,
  failedStep: null,
  signal: null,
  signalReason: null,
  canceledBy: null,
  memoryKills: null,
  canceledInMagicKites: null,
  endingRecorded: true,
  ...fields,
});
const github = (fields: Partial<EndedJob>) =>
  ended({ source: "github", webUrl: githubUrl, label: "test", ...fields });
const canceled = (fields: Partial<EndedJob>) =>
  ended({ outcome: "canceled", ...fields });
const summary = (job: EndedJob) => {
  const d = diagnoseJob(job);
  return [d.reason, d.cause, d.status.value, d.step.value, d.canceledBy];
};

test("diagnoseJob explains failed GitHub jobs from the conclusion and failed step", () => {
  expect(
    summary(github({ conclusion: "failure", failedStep: "Run tests" })),
  ).toEqual([
    "Step “Run tests” failed",
    "Job step",
    "failure",
    "Run tests",
    null,
  ]);
  const failed = diagnoseJob(github({ conclusion: "failure" }));
  expect(failed.status).toEqual({ label: "Conclusion", value: "failure" });
  expect(failed.logs).toEqual({
    href: githubUrl,
    label: "Open job logs in GitHub",
  });
  expect(summary(github({ conclusion: "failure" }))).toEqual([
    "Failed outside any step GitHub reported",
    "Not reported by GitHub",
    "failure",
    "Not reported by GitHub",
    null,
  ]);
  expect(
    summary(github({ outcome: "timed-out", conclusion: "timed_out" })),
  ).toEqual([
    "Ran past its time limit",
    "Time limit",
    "timed_out",
    "Not reported by GitHub",
    null,
  ]);
  expect(summary(github({ conclusion: "startup_failure" }))[0]).toBe(
    "The workflow failed to start",
  );
  // A row collected before these details existed says so instead of blaming GitHub.
  expect(summary(github({ endingRecorded: false }))).toEqual([
    "Failed, with no details recorded for this job",
    "Not recorded for this job",
    "Not recorded for this job",
    "Not recorded for this job",
    null,
  ]);
});

test("diagnoseJob tells runner-level Buildkite failures from step failures", () => {
  expect(summary(ended({ exitStatus: 1 }))).toEqual([
    "Exited with status 1",
    "Job step",
    "1",
    "Unit tests",
    null,
  ]);
  expect(
    summary(ended({ exitStatus: 137, memoryKills: 2 })).slice(0, 2),
  ).toEqual([
    "Out of memory: MagicKites stopped 2 processes over the job's memory limit",
    "Runner (memory limit)",
  ]);
  expect(
    summary(ended({ exitStatus: -1, signalReason: "agent_stop" })).slice(0, 2),
  ).toEqual(["The runner's Buildkite agent stopped during the job", "Runner"]);
  expect(summary(ended({ signalReason: "process_run_error" }))[1]).toBe(
    "Runner",
  );
  const killed = diagnoseJob(ended({ exitStatus: -1, signal: "SIGKILL" }));
  expect([killed.reason, killed.cause, killed.signal]).toEqual([
    "Killed by SIGKILL from outside the agent, such as by the operating system",
    "Runner",
    "SIGKILL",
  ]);
  // Collected after migration 048: Buildkite sent no signal or exit status.
  expect(summary(ended({ endingRecorded: true }))).toEqual([
    "Buildkite reported the job failed without details",
    "Not reported by Buildkite",
    "Not reported by Buildkite",
    "Unit tests",
    null,
  ]);
  expect(
    diagnoseJob(ended({ webUrl: "https://buildkite.example.org/x" })).logs,
  ).toBeNull();
});

test("diagnoseJob tells a Buildkite row collected before the details existed from one Buildkite left empty", () => {
  const before = (fields: Partial<EndedJob>) =>
    ended({ endingRecorded: false, ...fields });
  expect(summary(before({}))).toEqual([
    "Failed, with no details recorded for this job",
    "Not recorded for this job",
    "Not recorded for this job",
    "Unit tests",
    null,
  ]);
  expect(summary(before({ outcome: "canceled" }))).toEqual([
    "Canceled in Buildkite",
    "Not recorded for this job",
    "Not recorded for this job",
    "Unit tests",
    "Not recorded for this job",
  ]);
  expect(summary(ended({ outcome: "canceled" }))).toEqual([
    "Canceled in Buildkite",
    "Not reported by Buildkite",
    "Not reported by Buildkite",
    "Unit tests",
    "Not reported by Buildkite",
  ]);
  // A stored exit status still shows on an older row.
  expect(diagnoseJob(before({ exitStatus: 2 })).status.value).toBe("2");
});

test("diagnoseJob says how, why and by whom a job was canceled", () => {
  expect(
    summary(
      canceled({
        canceledBy: "Example User",
        canceledInMagicKites: { githubUserId: "200", replacedRunner: true },
      }),
    ).slice(0, 2),
  ).toEqual([
    "Canceled from the MagicKites Jobs page, which also replaced the runner",
    "MagicKites action",
  ]);
  expect(
    diagnoseJob(
      canceled({
        canceledInMagicKites: { githubUserId: "200", replacedRunner: false },
      }),
    ).canceledBy,
  ).toBe("GitHub user 200 in MagicKites");
  expect(summary(canceled({ canceledBy: "Example User" }))).toEqual([
    "Canceled by Example User in Buildkite",
    "Canceled by a user",
    "Not reported by Buildkite",
    "Unit tests",
    "Example User",
  ]);
  expect(summary(canceled({ signalReason: "agent_stop" })).slice(0, 2)).toEqual(
    ["Canceled when the runner's Buildkite agent stopped", "Runner"],
  );
  expect(summary(canceled({})).slice(0, 2)).toEqual([
    "Canceled in Buildkite",
    "Not reported by Buildkite",
  ]);
  expect(
    summary(
      canceled({
        source: "github",
        webUrl: githubUrl,
        conclusion: "cancelled",
        failedStep: "Deploy",
      }),
    ),
  ).toEqual([
    "Canceled in GitHub",
    "Not reported by GitHub, which doesn't say why a job was canceled",
    "cancelled",
    "Deploy",
    "Not reported by GitHub",
  ]);
  expect(diagnoseJob(canceled({})).step.label).toBe("Running step");
});

test("endedJob reads a recent Buildkite failure like a history row", () => {
  const job = {
    state: "timed_out",
    exitStatus: null,
    webUrl: buildkiteUrl,
    label: "Unit tests",
    conclusion: null,
    failedStep: null,
    signal: null,
    signalReason: null,
    canceledBy: null,
    memoryKills: null,
    canceledInMagicKites: null,
    endingRecorded: true,
  } as unknown as RecentFailedJobView;
  expect(endedJob(job)).toMatchObject({
    source: "buildkite",
    outcome: "timed-out",
  });
  expect(endedJob({ ...job, state: "canceled" }).outcome).toBe("canceled");
  expect(endedJob({ ...job, state: "failed" }).outcome).toBe("failed");
});

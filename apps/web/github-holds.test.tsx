import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { describeActivity } from "./activity-model.ts";
import {
  GitHubHolds,
  HeldJobs,
  holdCause,
  holdDetails,
  JobDetailsBody,
  type Hold,
} from "./github-holds.tsx";
import { JobHistoryTable } from "./job-history.tsx";
import type { JobsResponse, JobsSession } from "./jobs-model.ts";
import { JobsPanel } from "./jobs.tsx";
import { queries } from "./queries.ts";
import { Sheet } from "./ui/index.ts";

const actions = (run: number, job: number) =>
  `https://github.com/example/app/actions/runs/${run}/job/${job}`;
const labels = ["self-hosted", "linux", "x64", "magickites"];

// A fork PR blocked by policy holds two push jobs requesting the same labels.
const fork: Hold = {
  id: 201,
  runId: 501,
  poolId: "pool-a",
  repository: "example/app",
  status: "queued",
  name: "test",
  workflow: "CI",
  queuedAt: 1_700_000_000_000,
  labels,
  event: "pull_request",
  actor: "contributor",
  association: "NONE",
  fork: 1,
  headRepository: "contributor/app",
  policy: "block-forks",
  reason: "blocked-fork",
  labelHold: null,
  approvedAt: null,
  approvedBy: null,
  rejectedAt: null,
  rejectedBy: null,
  revision: 3,
  receipt: 11,
  url: actions(501, 201),
  pullUrl: "https://github.com/example/app/pull/7",
  blockerCount: 0,
  blockers: [],
};
const blocker = {
  id: 201,
  runId: 501,
  name: "test",
  labels,
  poolId: "pool-a",
  reason: "blocked-fork",
  url: fork.url,
  pullUrl: fork.pullUrl,
};
const overlap = (id: number, pullUrl: string | null): Hold => ({
  ...fork,
  id,
  runId: id + 300,
  name: "build",
  event: "push",
  actor: "owner",
  association: "OWNER",
  fork: 0,
  headRepository: "example/app",
  reason: "overlap",
  receipt: id - 190,
  url: actions(id + 300, id),
  pullUrl,
  blockerCount: 1,
  blockers: [blocker],
});
const holds = [
  overlap(203, "https://github.com/example/app/pull/8"),
  overlap(202, null),
  fork,
];

const approver: JobsSession = {
  role: "manager",
  pools: "*",
  scopes: { "approve-github-job": ["pool-a"] },
  csrfToken: "",
  capabilities: { pool: ["approve-github-job"], installation: [] },
};

const snapshot: JobsResponse = {
  githubPolicy: true,
  access: { githubUserId: 100, pools: "*" },
  running: [],
  waiting: [],
  holds,
  recentFailed: [],
  pools: [
    {
      poolId: "pool-a",
      poolName: "Mixed",
      queue: "ci-linux",
      awaitingApproval: 0,
      held: 3,
      runningCount: 0,
      queueDepth: 0,
      oldestWaitSeconds: null,
      intakePaused: false,
      oldestWaitAlertThresholdSeconds: 300,
      waitThresholdExceeded: false,
      canStartRunner: false,
      inFlight: 0,
      effectiveOperatingMaximum: 1,
      currentJobs: [],
    },
  ],
  writesEnabled: true,
  missingRetirementChecks: [],
  generatedAt: 1_700_000_600_000,
};

const link = (href: string, label: string) =>
  `href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;

test("Jobs lists a blocked fork and the overlap jobs it holds with statuses, counts and GitHub links", () => {
  const html = renderToStaticMarkup(
    <JobsPanel session={approver} data={snapshot} />,
  );
  expect(html).not.toContain("No jobs in this queue.");
  expect(html).toMatch(/>Held<.*?data-slot="stat-value"[^>]*>3</);
  expect(html.match(/>Blocked</g)).toHaveLength(1);
  // The two overlap rows and the Held stat card.
  expect(html.match(/>Held</g)).toHaveLength(3);
  expect(html).toContain("Head repository contributor/app is a fork");
  expect(
    html.match(
      /Held behind job #201 \(self-hosted, linux, x64, magickites · Fork or unknown head repository\)/g,
    ),
  ).toHaveLength(2);
  // A PR-related job links its pull request. Others link the Actions job.
  expect(html).toContain(
    link("https://github.com/example/app/pull/7", "PR #7"),
  );
  expect(html).toContain(
    link("https://github.com/example/app/pull/8", "PR #8"),
  );
  expect(html).toContain(link(actions(502, 202), "Actions job"));
  expect(html).not.toContain(link(actions(503, 203), "Actions job"));
  expect(html).toContain('aria-label="Details for example/app #201"');
  expect(html).not.toContain(">Review<");
  // Trigger evidence moved into the detail view.
  expect(html).not.toContain('data-slot="technical-details"');

  const filtered = renderToStaticMarkup(
    <JobsPanel
      session={approver}
      data={{ ...snapshot, holds: [] }}
      selectedPoolId="pool-a"
    />,
  );
  expect(filtered).toContain("No jobs in this queue.");
});

test("the job detail view shows the blocker chain, policy evidence and GitHub links", () => {
  const held = renderToStaticMarkup(
    <Sheet open>
      <JobDetailsBody {...holdDetails(overlap(202, null), holds)} />
    </Sheet>,
  );
  expect(held).toContain("Blocked by 1 queued job");
  expect(held).toContain(link(actions(501, 201), "test #201"));
  expect(held).toContain(
    link("https://github.com/example/app/pull/7", "PR #7"),
  );
  expect(held).toContain("self-hosted, linux, x64, magickites");
  expect(held).toContain("Fork or unknown head repository");
  expect(held).toContain(link(actions(502, 202), "Actions job"));
  // Only the blocking fork job is PR-related.
  expect(held.match(/>PR #/g)).toHaveLength(1);
  expect(held).toContain(
    link("https://github.com/example/app/actions/runs/502", "Cancel in GitHub"),
  );

  const blocked = renderToStaticMarkup(
    <Sheet open>
      <JobDetailsBody {...holdDetails(fork, holds)} />
    </Sheet>,
  );
  expect(blocked).toContain(">Blocked<");
  expect(blocked).toContain("Holding 2 jobs");
  expect(blocked).toContain(link(actions(502, 202), "build #202"));
  expect(blocked).toContain(link(actions(503, 203), "build #203"));
  expect(blocked).toContain(
    link("https://github.com/example/app/pull/7", "PR #7"),
  );
  for (const evidence of [
    "block-forks",
    "pull_request",
    "contributor",
    "NONE",
    "contributor/app",
    ">Fork<",
  ])
    expect(blocked).toContain(evidence);
  expect(blocked).not.toContain("Blocked by");
});

test("label holds name the reserved label", () => {
  expect(
    holdCause({
      ...fork,
      reason: "strict-labels",
      labelHold: "reserved-label",
      labels: [...labels, "magickites-job-lint"],
    }),
  ).toBe(
    "Best-effort pools hold jobs requesting a reserved label: magickites-job-lint",
  );
});

test("Approvals lists pending decisions with plain trigger text and PR or Actions links", () => {
  const pending = (id: number, pullUrl: string | null): Hold => ({
    ...fork,
    id,
    url: actions(501, id),
    event: "issue_comment",
    actor: "octo",
    policy: "require-approval",
    reason: "needs-approval",
    pullUrl,
  });
  const render = (pool: string) =>
    renderToStaticMarkup(
      <HeldJobs
        jobs={[
          pending(42, "https://github.com/example/app/pull/7"),
          pending(43, null),
        ]}
        session={{ ...approver, scopes: { "approve-github-job": [pool] } }}
        busy={false}
        writesEnabled={true}
        decide={() => {}}
      />,
    );
  const html = render("pool-a");
  expect(html).toContain("octo · issue_comment");
  expect(html).not.toContain('data-slot="technical-details"');
  expect(html.match(/>Awaiting approval</g)).toHaveLength(2);
  expect(html).toContain(link(actions(501, 42), "example/app #42"));
  expect(html).toContain(
    link("https://github.com/example/app/pull/7", "PR #7"),
  );
  expect(html).toContain(link(actions(501, 43), "example/app #43"));
  expect(html.match(/>PR #/g)).toHaveLength(1);
  expect(html.match(/>Approve</g)).toHaveLength(2);
  expect(render("other")).not.toContain(">Approve<");

  // The tab asks the manager for pending decisions only.
  const queryKey = [
    "github-holds",
    100,
    "*",
    "/v1/jobs/github-policy?reason=needs-approval&pool=",
  ];
  queries.setQueryData(queryKey, {
    jobs: [pending(44, null)],
    next: null,
    writesEnabled: true,
  });
  try {
    expect(
      renderToStaticMarkup(
        <GitHubHolds
          session={{ ...approver, githubUserId: 100 }}
          poolId=""
          onDecision={() => {}}
        />,
      ),
    ).toContain("example/app #44");
  } finally {
    queries.removeQueries({ queryKey });
  }
});

test("History links a finished GitHub job's pull request, or its Actions job without one", () => {
  const job = {
    id: "github-202",
    source: "github" as const,
    pipelineName: "CI",
    pipelineSlug: null,
    buildNumber: null,
    buildId: "502",
    repository: "example/app",
    branch: "main",
    label: "build",
    webUrl: actions(502, 202),
    pullUrl: null,
    poolId: "pool-a",
    runnerId: "runner-1",
    sizeLabel: null,
    queuedAt: 100,
    startedAt: 600,
    finishedAt: 700,
    waitMs: 500,
    durationMs: 100,
    outcome: "passed" as const,
    exitStatus: null,
    conclusion: null,
    failedStep: null,
    signal: null,
    signalReason: null,
    canceledBy: null,
    memoryKills: null,
    canceledInMagicKites: null,
    endingRecorded: true,
  };
  const html = renderToStaticMarkup(
    <JobHistoryTable
      jobs={[
        {
          ...job,
          id: "github-203",
          buildId: "503",
          webUrl: actions(503, 203),
          pullUrl: "https://github.com/example/app/pull/8",
        },
        job,
      ]}
    />,
  );
  expect(html).toContain(
    link("https://github.com/example/app/pull/8", "GitHub PR #8"),
  );
  expect(html).not.toContain(actions(503, 203));
  expect(html).toContain(link(actions(502, 202), "GitHub"));
});

test("Activity names the manager who dismissed a held GitHub job", () => {
  expect(
    describeActivity({
      at: 1,
      kind: "operation",
      poolId: "pool-a",
      actor: "github:200",
      action: "dismiss-github-job",
      operation: {
        id: "op-1",
        phase: "succeeded",
        reason: "api",
        target: { jobId: "201", receiptId: "r", label: "GitHub job #201" },
        errorCode: null,
        finished: true,
        uncertain: false,
        lastOutcome: "ok",
      },
    }),
  ).toBe(
    "Dismissed GitHub job #201 on pool pool-a, started by GitHub user 200.",
  );
});

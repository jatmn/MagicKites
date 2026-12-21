import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { BuildJob } from "../../packages/control/store/job-history.ts";
import { buildReport } from "./build-model.ts";
import {
  BuildReport,
  BuildView,
  buildRunners,
  runnerContainers,
  loadBuild,
} from "./build-view.tsx";
import {
  buildHref,
  dashboardHref,
  parseDashboardRoute,
  type BuildRef,
} from "./dashboard-navigation.ts";
import type { ContainerRow } from "./fleet-model.ts";
import type { JobsResponse } from "./jobs-model.ts";
import { queries } from "./queries.ts";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
const build: BuildRef = { source: "buildkite", id: "run+1" };
const access = { githubUserId: 100, pools: ["pool-a", "pool-b"] };
const job: BuildJob = {
  id: "attempt-1",
  source: "buildkite",
  buildId: build.id,
  buildNumber: 42,
  pipelineName: "App CI",
  pipelineSlug: "app",
  repository: "acme/app",
  branch: "main",
  label: "Test",
  webUrl: "https://buildkite.com/acme/app/builds/42#attempt-1",
  pullUrl: null,
  runnerId: "runner-a",
  poolId: "pool-a",
  sizeLabel: "Small",
  outcome: "failed",
  exitStatus: 1,
  conclusion: null,
  failedStep: null,
  signal: null,
  signalReason: null,
  canceledBy: null,
  memoryKills: null,
  canceledInMagicKites: null,
  endingRecorded: true,
  queuedAt: 0,
  startedAt: 2000,
  finishedAt: 10000,
  waitMs: 2000,
  durationMs: 8000,
  podId: "pod-a",
  connectedAt: 1500,
  startupMs: 1000,
  checkoutMs: 250,
  artifactMs: 750,
};
const parallel: BuildJob = {
  ...job,
  id: "other-job",
  poolId: "pool-b",
  runnerId: "runner-b",
  outcome: "passed",
  label: "Lint",
  webUrl: null,
  queuedAt: 5000,
  startedAt: 8000,
  finishedAt: 20000,
  waitMs: 3000,
  durationMs: 12000,
  connectedAt: 2000,
  exitStatus: 0,
};

test("build links round trip provider and encoded build ID alone", () => {
  const href = buildHref("buildkite", build.id);
  expect(href).toBe("#/jobs/build?source=buildkite&build=run%2B1");
  expect(parseDashboardRoute(href)).toEqual({ section: "jobs", build });
  expect(dashboardHref(parseDashboardRoute(href))).toBe(href);
  expect(parseDashboardRoute("#/jobs/build?build=123")).toEqual({
    section: "jobs",
  });
});

test("parallel pools share a waterfall origin, registration is nested, totals count each interval once", () => {
  const report = buildReport(build, [parallel, job]);
  expect(report).toMatchObject({
    elapsed: 20000,
    wait: { total: 5000 },
    run: { total: 20000 },
  });
  expect(report.rows[0]).toMatchObject({
    id: job.id,
    startup: 1000,
    checkout: 250,
    running: 7000,
    artifacts: 750,
  });
  expect(report.rows[1]?.startup).toBe("Already connected");
  for (const timeline of [false, true]) {
    const html = renderToStaticMarkup(
      <BuildReport build={build} report={report} timeline={timeline} />,
    );
    for (const text of [
      "App CI #42",
      "pool-a",
      "pool-b",
      "Passed",
      "Failed",
      "Timing and IDs",
      'href="' + job.webUrl + '"',
      'href="#/jobs/history?pool=pool-a&amp;runner=runner-a"',
      'data-tone="good"',
      'data-tone="critical"',
      'data-slot="table"',
    ]) {
      expect(html).toContain(text);
    }
    expect(html.match(/<th\b/g)?.length).toBeLessThanOrEqual(7);
    if (timeline) {
      for (const text of [
        "Code download",
        "Running",
        "250 ms",
        "750 ms",
        "7 s",
        "Runner startup",
        "File transfer",
      ])
        expect(html).toContain(text);
      expect(html).toContain('x="25%" width="15%"');
      expect(html).toContain('x="2.5%" width="5%"');
      expect(html).toContain('x="40%" width="60%"');
    } else expect(html).not.toContain('data-slot="phase-timeline"');
  }
});

function runnerRow(pod: string, name: string, pool = job.poolId) {
  return {
    key: [pool, pod, name].join("/"),
    worker: pod + "-" + name,
    runner: { id: job.runnerId, sizeLabel: "Small" },
    pool: { id: pool },
    pod: { id: pod },
    container: { name },
    agent: { id: pod, job: { id: pod + "-job" } },
  } as ContainerRow;
}

test("runner links respect the recorded pod, exclude sidecars and offer a choice for packed runners", () => {
  const rows = [
    runnerRow("pod-a", "runner-1"),
    runnerRow("pod-a", "cache"),
    runnerRow("pod-b", "runner"),
    runnerRow("pod-a", "runner", "other-pool"),
  ];
  const render = (attempt: BuildJob) =>
    renderToStaticMarkup(
      <BuildReport
        build={build}
        timeline
        report={buildReport(build, [attempt])}
        runners={{ rows: () => rows, open() {} }}
      />,
    );
  expect(render(job)).toContain("pod-a-runner-1");
  expect(render({ ...job, podId: "retired" })).toContain("Runner job history");
  rows.push(runnerRow("pod-a", "runner-2"));
  const packed = render(job);
  expect(packed).toContain("2 containers");
  const attempt = buildReport(build, [job]).rows[0];
  if (!attempt) throw new Error("Expected recorded attempt");
  expect(
    buildRunners(attempt, runnerContainers(rows)).map((row) => row.worker),
  ).toEqual(["pod-a-runner-1", "pod-a-runner-2"]);
  expect(packed).not.toContain("cache");
  expect(packed).not.toContain("pod-b");
});

test("retries remain distinct and take precedence over stale live data while waiting and running use snapshot time", () => {
  const base = {
    id: job.id,
    poolId: job.poolId,
    poolName: "A",
    queue: null,
    repository: null,
    webUrl: null,
    pipelineName: "CI",
    label: "Test",
    pipelineSlug: "ci",
    buildNumber: 42,
    buildId: build.id,
  };
  const queued = { ...base, graphqlId: null, queuedAt: 10000 };
  const live = {
    ...queued,
    runnerId: job.runnerId,
    agentId: null,
    agentName: null,
    runnerName: "Runner",
    runnerUsage: null,
    startedAt: 11000,
  };
  const snapshot: JobsResponse = {
    access,
    pools: [],
    writesEnabled: false,
    missingRetirementChecks: [],
    generatedAt: 15000,
    running: [
      live,
      { ...live, id: "retry" },
      { ...live, id: "foreign", buildId: "elsewhere" },
      { ...live, id: "external", poolId: null },
    ],
    waiting: [
      {
        ...queued,
        id: "waiting",
        poolId: "pool-b",
        priority: 0,
        position: 1,
        agentQueryRules: [],
        waitingReason: "Starting a runner",
        waitSeconds: 5,
      },
    ],
    recentFailed: [],
  };
  const github = { source: "github" as const, id: build.id };
  const partial: JobsResponse = {
    ...snapshot,
    queueReadable: false,
    running: [
      {
        ...live,
        id: "2",
        source: "github",
        label: "Live GitHub job",
        webUrl: "https://github.com/org/project/actions/runs/1/job/2",
      },
      live,
    ],
  };
  const completed = {
    ...job,
    source: github.source,
    id: "github-2",
    buildNumber: null,
  };
  expect(
    buildReport(github, [completed], partial).rows.map((row) => row.id),
  ).toEqual(["github-2"]);
  expect(buildReport(github, [], partial).rows.map((row) => row.id)).toEqual([
    "2",
  ]);
  const queryKey = ["build-jobs", github, access.githubUserId, access.pools];
  queries.setQueryData(queryKey, {
    pages: [{ jobs: [], next: null }],
    pageParams: [null],
  });
  try {
    const render = (data: JobsResponse) =>
      renderToStaticMarkup(
        <BuildView build={github} access={access} snapshot={data} />,
      );
    expect(render(partial)).toContain("Live GitHub job");
    expect(
      render({ ...partial, access: { ...access, pools: "*" } }),
    ).not.toContain("Live GitHub job");
  } finally {
    queries.removeQueries({ queryKey });
  }
  const running = buildReport(build, [], {
    ...snapshot,
    waiting: [],
    running: [
      { ...live, id: "pod-a-job" },
      { ...live, id: "retry", agentId: "pod-b" },
      {
        ...live,
        id: "unmapped",
        runnerId: null,
        runnerName: null,
        agentName: "Known agent",
      },
    ],
  });
  const html = renderToStaticMarkup(
    <BuildReport
      build={build}
      timeline={false}
      report={running}
      runners={{
        rows: () => [
          runnerRow("pod-a", "runner"),
          runnerRow("pod-b", "runner"),
        ],
        open() {},
      }}
    />,
  );
  expect(html).toContain("pod-a-runner");
  expect(html).toContain("pod-b-runner");
  expect(html).toContain("Known agent");
  const report = buildReport(build, [job], snapshot);
  expect(report.rows.map((row) => row.id)).toEqual([
    job.id,
    "retry",
    "waiting",
  ]);
  expect(report.rows[0]?.outcome).toBe("failed");
  expect(report.rows[1]).toMatchObject({
    startup: "Runner reused",
    run: 4000,
    wait: 1000,
  });
  expect(report.rows[2]).toMatchObject({ wait: 5000, run: null });
  expect(report).toMatchObject({
    active: true,
    elapsed: 15000,
    wait: { total: 8000 },
    run: { total: 12000 },
  });
  expect(
    buildReport({ ...build, source: "github" }, [job], snapshot).rows,
  ).toHaveLength(0);
  for (const startedAt of [null, 9000]) {
    const uncertain = buildReport(build, [], {
      ...snapshot,
      running: [{ ...live, startedAt }],
      waiting: [],
    });
    expect(uncertain.elapsed).toBe(startedAt === null ? 5000 : null);
    expect(uncertain.rows[0]?.wait).toBeNull();
    if (startedAt === null)
      expect(uncertain.rows[0]?.startup).toBe("Unknown · missing start time");
    else expect(uncertain.origin).toBe(startedAt);
  }
  const failed = {
    ...base,
    id: "late",
    state: "timed_out" as const,
    finishedAt: 12000,
    exitStatus: null,
    failureReason: null,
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
  };
  const withFailure = buildReport(build, [job], {
    ...snapshot,
    recentFailed: [failed],
  });
  expect(withFailure.rows.at(-1)).toMatchObject({
    id: "late",
    outcome: "timed-out",
    run: null,
    wait: null,
  });
  expect(withFailure.elapsed).toBeNull();
});

test("missing measurements stay unknown and inconsistent measurements do not produce negative times", () => {
  const report = buildReport(build, [
    {
      ...job,
      queuedAt: null,
      waitMs: null,
      connectedAt: null,
      checkoutMs: null,
      artifactMs: null,
    },
    { ...parallel, checkoutMs: 19000 },
  ]);
  expect(report.elapsed).toBeNull();
  expect(report.wait).toEqual({ total: 3000, known: 1 });
  expect(report.rows[0]).toMatchObject({
    wait: null,
    startup: "Unknown · no registration",
    running: null,
  });
  expect(report.rows[1]).toMatchObject({
    running: null,
    checkout: null,
    artifacts: null,
  });
  const html = renderToStaticMarkup(
    <BuildReport build={build} report={report} timeline />,
  );
  expect(html).toContain("Unknown · no telemetry");
  expect(html).toContain("Unknown · phases exceed run");
  expect(html).toContain("1 of 2 jobs timed");
  expect(html).not.toContain("<title>Code download</title>");
  expect(html).not.toContain("NaN");
});

test("each page checks grants, automatic reads are bounded and a saved cursor can continue", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (path: string) => {
    requests.push(path);
    const n = requests.length;
    return Response.json({
      access: n === 12 ? { ...access, pools: ["pool-a"] } : access,
      jobs: [job],
      next: n + ":cursor",
    });
  }) as typeof fetch;
  const signal = new AbortController().signal;
  const page = await loadBuild(build, access, signal, null);
  expect(requests).toHaveLength(10);
  expect(requests[0]).toBe("/v1/jobs/build?source=buildkite&build=run%2B1");
  expect(page.next).toBe("10:cursor");
  await expect(loadBuild(build, access, signal, page.next)).rejects.toThrow(
    "Session changed",
  );
  expect(requests[10]).toEndWith("&before=10%3Acursor");
});

import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { FinishedJob } from "../../packages/control/store/job-history.ts";
import { dashboardHref, parseDashboardRoute } from "./dashboard-navigation.ts";
import {
  historyCsv,
  JobHistory,
  jobEndingItems,
  jobHistoryHref,
  JobHistoryTable,
} from "./job-history.tsx";
import { DetailList } from "./ui/index.ts";

const fetchOriginal = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = fetchOriginal;
});
const access = { githubUserId: 100, pools: ["pool-a"] };
const job: FinishedJob = {
  id: "job-1",
  source: "github",
  pipelineName: "App CI",
  pipelineSlug: null,
  buildNumber: 5,
  buildId: "run-5",
  repository: "org/repo",
  branch: "feature/foo & bar",
  label: "Test",
  webUrl: "https://github.com/org/repo/actions/runs/5/job/1",
  pullUrl: null,
  poolId: "pool-a",
  runnerId: "ci-01",
  sizeLabel: "Small",
  queuedAt: 0,
  startedAt: 3000,
  finishedAt: 72000,
  waitMs: 3000,
  durationMs: 69000,
  outcome: "passed",
  exitStatus: 0,
  conclusion: null,
  failedStep: null,
  signal: null,
  signalReason: null,
  canceledBy: null,
  memoryKills: null,
  canceledInMagicKites: null,
  endingRecorded: false,
};

test("history route round trips all filters including special characters and cursor and restores controls", () => {
  const params = new URLSearchParams({
    pool: "pool-a",
    pipeline: "App CI",
    branch: job.branch!,
    repository: "org/repo",
    state: "passed",
    source: "github",
    runner: job.runnerId,
    size: "Small",
    q: "test+#",
    from: "2026-09-27",
    to: "2026-10-01",
    build: "run-5",
    before: "72000:job-1",
  });
  const href = jobHistoryHref(params);
  const route = parseDashboardRoute(href);
  expect(route).toEqual({ section: "jobs", historyQuery: params.toString() });
  expect(dashboardHref(route)).toBe(href);
  expect(dashboardHref(parseDashboardRoute("#/jobs/history"))).toBe(
    "#/jobs/history",
  );
  const html = renderToStaticMarkup(
    <JobHistory query={params.toString()} access={access} pools={[]} />,
  );
  for (const [name, value] of params) {
    if (name === "before") continue;
    expect(html).toContain('name="' + name + '"');
    expect(html).toContain('value="' + value.replaceAll("&", "&amp;") + '"');
  }
  expect(html).toContain("Newest jobs");
  expect(html).not.toContain("before=");
});

test("history shows known job and build links, refuses foreign origins and distinguishes missing values from zero", () => {
  const rows = [
    job,
    { ...job, id: "2", webUrl: "https://github.com.example.com/" },
    {
      ...job,
      id: "3",
      source: null,
      pipelineName: null,
      repository: null,
      branch: null,
      buildNumber: null,
      buildId: null,
      label: null,
      webUrl: null,
      queuedAt: null,
      waitMs: null,
      exitStatus: null,
    },
  ];
  const html = renderToStaticMarkup(<JobHistoryTable jobs={rows} />);
  expect(html.match(/<th\b/g)).toHaveLength(7);
  expect(html).toContain('data-slot="table"');
  const times = [...html.matchAll(/<td([^>]*)><time [^>]*>/g)];
  expect(times).toHaveLength(3);
  for (const [tag] of times) {
    expect(tag).toContain("whitespace-nowrap");
    expect(tag).toContain("w-52");
  }
  // Multi-field row details open in the shared Sheet, never a disclosure inside the cell.
  expect(html.match(/data-slot="details-sheet-trigger"/g)).toHaveLength(3);
  expect(html).not.toContain('data-slot="technical-details"');
  expect(html).toContain('title="Exit status 0"');
  expect(html).toContain("text-right tabular-nums");
  expect(html).toContain("overflow-x-auto");
  for (const value of [
    "App CI",
    "GitHub",
    "pool-a",
    "3 s",
    "1 min 9 s",
    "Passed",
    "Some build or timing details weren’t recorded.",
    "—",
  ])
    expect(html).toContain(value);
  expect(html).toContain('href="' + job.webUrl + '"');
  expect(html).toContain('href="#/jobs/build?source=github&amp;build=run-5"');
  expect(html).not.toContain("github.com.example.com");
  const withoutNumber = renderToStaticMarkup(
    <JobHistoryTable jobs={[{ ...job, buildNumber: null }]} />,
  );
  expect(withoutNumber).toContain(
    'href="#/jobs/build?source=github&amp;build=run-5"',
  );
});

test("history CSV resets the cursor, follows each scoped page, preserves filters and escapes provider data", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (url: string) => {
    requests.push(url);
    const first = requests.length === 1;
    return Response.json({
      access,
      jobs: [
        first
          ? { ...job, branch: " =1+1", label: '@Test,"one"\nnext' }
          : { ...job, id: "job-2", queuedAt: null, waitMs: null },
      ],
      next: first ? "72000:job-1" : null,
    });
  }) as unknown as typeof fetch;
  const csv = await historyCsv(
    "pool=pool-a&q=Test&before=3%3Aother",
    access,
    new AbortController().signal,
  );
  expect(requests).toEqual([
    "/v1/jobs/history?pool=pool-a&q=Test",
    "/v1/jobs/history?pool=pool-a&q=Test&before=72000%3Ajob-1",
  ]);
  expect(csv).toContain(
    `job-1,github,"'@Test,""one""\nnext",App CI,,5,run-5,org/repo,' =1+1`,
  );
  expect(csv).toContain("job-2,github,Test");
  expect(csv).toContain("1970-01-01T00:01:12.000Z,,69000,passed,0,");
  expect(csv?.endsWith("\r\n")).toBe(true);
});

test("history export rejects scope changes and stops at the page budget without returning a partial file", async () => {
  let page = 0;
  globalThis.fetch = (async () =>
    Response.json({
      access: ++page === 2 ? { ...access, pools: "*" } : access,
      jobs: [job],
      next: page + ":id",
    })) as unknown as typeof fetch;
  const signal = new AbortController().signal;
  await expect(historyCsv("", access, signal)).rejects.toThrow(
    "Session changed",
  );
  expect(page).toBe(2);
  expect(await historyCsv("", access, signal)).toBeNull();
  expect(page).toBe(52);
});

const details = (row: FinishedJob) =>
  renderToStaticMarkup(<DetailList items={jobEndingItems(row)} />);

test("failed and canceled history rows explain how they ended in the row details", () => {
  const failed: FinishedJob = {
    ...job,
    id: "github-71",
    outcome: "failed",
    exitStatus: null,
    conclusion: "failure",
    failedStep: "Run tests",
    endingRecorded: true,
  };
  const canceled: FinishedJob = {
    ...job,
    id: "00000000-0000-4000-8000-000000000072",
    source: "buildkite",
    webUrl: "javascript:alert(1)",
    outcome: "canceled",
    exitStatus: -1,
    signal: "SIGTERM",
    signalReason: "cancel",
    canceledInMagicKites: { githubUserId: "200", replacedRunner: true },
    endingRecorded: true,
  };
  const table = renderToStaticMarkup(
    <JobHistoryTable jobs={[failed, canceled]} />,
  );
  // The status badge names the reason, and details stay in the row's sheet.
  expect(table).toContain('title="Step “Run tests” failed"');
  expect(table).toContain(
    'title="Canceled from the MagicKites Jobs page, which also replaced the runner"',
  );
  expect(table).not.toContain('data-slot="technical-details"');
  const github = details(failed);
  for (const text of [
    "Reason",
    "Cause",
    "Job step",
    "Conclusion",
    "failure",
    "Failed step",
    "Run tests",
    '<a href="' +
      job.webUrl +
      '" target="_blank" rel="noopener noreferrer">Open job logs in GitHub</a>',
  ])
    expect(github).toContain(text);
  expect(github).not.toContain("Canceled by");
  const buildkite = details(canceled);
  for (const text of [
    "Exit status",
    "-1",
    "Signal",
    "SIGTERM",
    "Running step",
    "Canceled by",
    "GitHub user 200 in MagicKites",
    "No log link was recorded",
  ])
    expect(buildkite).toContain(text);
  expect(buildkite).not.toContain("javascript:");
  expect(details(job)).toContain("Not recorded for this job");
  expect(details(job)).not.toContain("Reason");
});

test("the History pool filter is a dropdown of known pools with All pools", () => {
  const pools = [
    { poolId: "pool-a", poolName: "Linux CI" },
    { poolId: "pool-b", poolName: "GPU" },
  ] as unknown as Parameters<typeof JobHistory>[0]["pools"];
  const html = renderToStaticMarkup(
    <JobHistory query="pool=pool-b" access={access} pools={pools} />,
  );
  expect(html).not.toContain("<datalist");
  expect(html).toMatch(
    /<select[^>]*id="history-pool"[^>]*name="pool"[^>]*><option value="">All pools<\/option><option value="pool-a">Linux CI<\/option><option value="pool-b" selected="">GPU<\/option><\/select>/,
  );
});

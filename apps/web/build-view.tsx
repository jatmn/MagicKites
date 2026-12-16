import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import type { BuildJob } from "../../packages/control/store/job-history.ts";
import { buildReport, type BuildRow } from "./build-model.ts";
import type { BuildRef } from "./dashboard-navigation.ts";
import {
  formatDuration,
  runnerSizeLabel,
  type ContainerRow,
} from "./fleet-model.ts";
import { Badge, LocalTime } from "./fleet-view.tsx";
import {
  jobHistoryHref,
  sameJobsAccess,
  sources,
  states,
} from "./job-history.tsx";
import { safeExternalJobUrl, type JobsResponse } from "./jobs-model.ts";
import { fetchJson, queries } from "./queries.ts";
import { Button } from "./ui/button.tsx";
import { Card, CardTitle } from "./ui/card.tsx";

type Access = JobsResponse["access"];
type Page = { jobs: BuildJob[]; next: string | null; access: Access };
export interface RunnerLookup {
  rows(): ContainerRow[];
  open(row: ContainerRow): void;
}

const outcomes = { ...states, running: "Running", waiting: "Waiting" };
const tones = {
  passed: "good",
  failed: "critical",
  canceled: "inactive",
  "timed-out": "critical",
  "soft-failed": "attention",
  running: "active",
  waiting: "attention",
};

// Bound automatic reads and let users continue exceptionally large builds.
// Validate every page before exposing any part of the batch.
export async function loadBuild(
  build: BuildRef,
  access: Access,
  signal: AbortSignal,
  before: string | null,
) {
  const params = new URLSearchParams({ source: build.source, build: build.id });
  const jobs: BuildJob[] = [];
  for (let page = 0; page < 10; page++) {
    signal.throwIfAborted();
    if (before) params.set("before", before);
    const result = await fetchJson<Page>("/v1/jobs/build?" + params, signal);
    if (!sameJobsAccess(result.access, access))
      throw new Error("Session changed");
    jobs.push(...result.jobs);
    before = result.next;
    if (!before) break;
  }
  return { jobs, next: before };
}

function duration(ms: number | null, fallback = "Unknown") {
  if (ms === null) return fallback;
  if (ms > 0 && ms < 1000) return ms < 1 ? "<1 ms" : Math.round(ms) + " ms";
  if (ms < 60_000 && ms % 1000) return Number((ms / 1000).toFixed(3)) + " s";
  return formatDuration(ms);
}

function phaseLabels(job: BuildRow) {
  return [
    [
      "Waiting",
      duration(job.wait, "Unknown · missing or inconsistent wait times"),
    ],
    [
      "Runner startup",
      typeof job.startup === "number" ? duration(job.startup) : job.startup,
    ],
    ["Code download", duration(job.checkout, job.reason)],
    [
      "Running",
      duration(
        job.running,
        job.checkout !== null || job.artifacts !== null
          ? "Unknown · incomplete telemetry"
          : job.reason,
      ),
    ],
    ["File transfer", duration(job.artifacts, job.reason)],
  ] as const;
}

function Waterfall({
  job,
  origin,
  span,
}: {
  job: BuildRow;
  origin: number;
  span: number | null;
}) {
  const bar = (phase: string, start: number | null, length: number | null) => {
    if (start === null || !length || !span) return null;
    return (
      <rect
        className={"phase-" + phase}
        x={(100 * (start - origin)) / span + "%"}
        width={(100 * length) / span + "%"}
        y="1"
        height="12"
      />
    );
  };
  // Draw startup over its wait. Only the outer run interval is timestamped.
  const start = job.startedAt;
  const connected = job.telemetry?.connectedAt;
  return (
    <>
      <svg className="build-track" width="100%" height="14" aria-hidden="true">
        {bar("wait", job.queuedAt, job.wait)}
        {typeof job.startup === "number" &&
          connected != null &&
          bar("startup", connected - job.startup, job.startup)}
        {bar(
          job.running !== null || job.outcome === "running" ? "run" : "unknown",
          start,
          job.run,
        )}
        {bar("checkout", start, job.checkout)}
        {job.end !== null &&
          job.artifacts !== null &&
          bar("transfer", job.end - job.artifacts, job.artifacts)}
      </svg>
      <small className="build-phases">
        {phaseLabels(job).map(([name, value]) => (
          <span key={name}>
            {name} {value}
          </span>
        ))}
      </small>
    </>
  );
}

function runnerContainers(fleet?: ContainerRow[]) {
  const index = new Map<string, ContainerRow[]>();
  for (const row of fleet ?? []) {
    if (!/^runner(?:-[1-9]\d*)?$/.test(row.container.name)) continue;
    const rows = index.get(row.runner.id);
    if (rows) rows.push(row);
    else index.set(row.runner.id, [row]);
  }
  return index;
}

function buildRunners(job: BuildRow, index: Map<string, ContainerRow[]>) {
  const rows = job.runnerId
    ? (index.get(job.runnerId)?.filter((row) => row.pool.id === job.poolId) ??
      [])
    : [];
  const pod = job.telemetry?.podId;
  if (pod) return rows.filter((row) => row.pod.id === pod);
  if (job.outcome !== "running") return rows;
  const active = rows.filter((row) => row.agent?.job?.id === job.id);
  if (active.length) return active;
  return job.agentId
    ? rows.filter((row) => row.agent?.id === job.agentId)
    : rows;
}

const pageSize = 100;

export function BuildReport({
  build,
  report,
  timeline,
  runners,
  partial = false,
}: {
  build: BuildRef;
  report: ReturnType<typeof buildReport>;
  timeline: boolean;
  runners?: RunnerLookup | undefined;
  partial?: boolean | undefined;
}) {
  const { rows, origin, span, elapsed, wait, run, active } = report;
  const [offset, setOffset] = useState(0);
  const page = Math.min(
    offset,
    Math.max(0, Math.floor((rows.length - 1) / pageSize) * pageSize),
  );
  const fleet = runners?.rows();
  const byId = useMemo(() => runnerContainers(fleet), [fleet]);
  const first = rows[0];
  if (!first)
    return (
      <p className="muted">
        No jobs found for this build in the pools you can view.
      </p>
    );
  const summary = (value: typeof wait) => (
    <>
      {duration(value.total)}
      {value.known < rows.length && (
        <small>
          {value.known} of {rows.length} jobs timed
        </small>
      )}
    </>
  );
  const pools = new Set(rows.map((row) => row.poolId)).size;
  return (
    <>
      <div className="jobs-toolbar">
        <strong className="build-heading">
          {sources[build.source]} · {first.pipelineName ?? "Build"}{" "}
          {first.buildNumber === null ? build.id : "#" + first.buildNumber}
        </strong>
        <span>
          {rows.length} {rows.length === 1 ? "job" : "jobs"} across {pools}{" "}
          {pools === 1 ? "pool" : "pools"}
        </span>
      </div>
      {partial ? (
        <p role="status">
          Showing part of the build. Load the remaining jobs for totals and the
          full time range.
        </p>
      ) : (
        <dl className="stat-tiles">
          <div>
            <dt>{active ? "Elapsed so far" : "Build elapsed"}</dt>
            <dd>
              {duration(elapsed)}
              {elapsed === null && (
                <small>Missing or inconsistent timestamps</small>
              )}
            </dd>
          </div>
          <div>
            <dt>Total wait</dt>
            <dd>{summary(wait)}</dd>
          </div>
          <div>
            <dt>Total run</dt>
            <dd>{summary(run)}</dd>
          </div>
        </dl>
      )}
      <p className="muted">
        Totals cover visible attempts, including retries. Wait includes runner
        startup during the first recorded wait. Run includes code download and
        file transfers.
        {timeline &&
          " Transfer positions are approximate. Only their durations are reported."}
      </p>
      {timeline && (
        <div className="build-legend">
          <span className="phase-wait">Waiting</span>
          <span className="phase-startup">Runner startup</span>
          <span className="phase-checkout">Code download</span>
          <span className="phase-run">Running</span>
          <span className="phase-transfer">File transfer</span>
          <span className="phase-unknown">Run without phase detail</span>
        </div>
      )}
      <div
        className="table-wrap"
        role="region"
        aria-label="Build attempts"
        tabIndex={0}
      >
        <table
          className="jobs-table build-table"
          aria-label={timeline ? "Build timeline" : "Build jobs"}
        >
          <thead>
            <tr>
              <th scope="col">Job</th>
              <th scope="col">Pool · runner · size</th>
              <th scope="col">Outcome</th>
              {timeline ? (
                <th scope="col">
                  <div className="build-axis">
                    <LocalTime
                      value={Number.isFinite(origin) ? origin : null}
                    />
                    <span>
                      {span === null
                        ? "Time range unknown"
                        : "+" + duration(span)}
                    </span>
                  </div>
                </th>
              ) : (
                phaseLabels(first).map(([name]) => (
                  <th key={name} scope="col">
                    {name}
                  </th>
                ))
              )}
            </tr>
          </thead>
          <tbody>
            {rows.slice(page, page + pageSize).map((job) => {
              const url = safeExternalJobUrl(job.webUrl, build.source);
              const matches = buildRunners(job, byId);
              const runner = matches[0];
              const label = job.label || job.id;
              return (
                <tr key={job.id}>
                  <td>
                    {url ? (
                      <a href={url} target="_blank" rel="noopener noreferrer">
                        {label}
                      </a>
                    ) : (
                      label
                    )}
                    {label !== job.id && <small>{job.id}</small>}
                    <small>
                      {job.queuedAt === null ? (
                        "Queued time unknown"
                      ) : (
                        <>
                          Queued <LocalTime value={job.queuedAt} />
                        </>
                      )}
                    </small>
                  </td>
                  <td>
                    {job.poolId}
                    <div>
                      {runner && runners && matches.length === 1 ? (
                        <Button
                          variant="ghost"
                          onClick={() => runners.open(runner)}
                        >
                          {runner.worker}
                        </Button>
                      ) : job.runnerId ? (
                        <details>
                          <summary>
                            {job.runnerId}
                            {matches.length > 1 &&
                              ` · ${matches.length} containers`}
                          </summary>
                          {runners && matches.length ? (
                            matches.map((row) => (
                              <Button
                                key={row.key}
                                variant="ghost"
                                onClick={() => runners.open(row)}
                              >
                                {row.pod.id} · {row.container.name}
                              </Button>
                            ))
                          ) : (
                            <small>Live details unavailable.</small>
                          )}
                          {job.telemetry?.connectedAt != null && (
                            <small>
                              Connected{" "}
                              <LocalTime value={job.telemetry.connectedAt} />{" "}
                              after {duration(job.telemetry.startupMs)}
                            </small>
                          )}
                          <a
                            href={jobHistoryHref(
                              new URLSearchParams({
                                pool: job.poolId,
                                runner: job.runnerId,
                              }),
                            )}
                          >
                            Runner job history
                          </a>
                        </details>
                      ) : job.outcome === "waiting" ? (
                        "Unassigned"
                      ) : (
                        (job.runnerName ?? job.agentName ?? "Runner unknown")
                      )}
                    </div>
                    <small>
                      {job.sizeLabel ??
                        (runner && !job.telemetry
                          ? runnerSizeLabel(runner)
                          : "Size unknown")}
                    </small>
                  </td>
                  <td>
                    <Badge
                      label={outcomes[job.outcome]}
                      tone={tones[job.outcome]}
                    />
                    <small>
                      {job.outcome === "waiting"
                        ? "Not started"
                        : "Run " +
                          duration(job.run, "unknown · check timestamps")}
                    </small>
                  </td>
                  {timeline ? (
                    <td>
                      <Waterfall job={job} origin={origin} span={span} />
                    </td>
                  ) : (
                    phaseLabels(job).map(([name, value]) => (
                      <td key={name}>{value}</td>
                    ))
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {rows.length > pageSize && (
        <div className="jobs-toolbar">
          <Button disabled={!page} onClick={() => setOffset(page - pageSize)}>
            Previous jobs
          </Button>
          <span>
            {page + 1}–{Math.min(page + pageSize, rows.length)} of {rows.length}
          </span>
          <Button
            disabled={page + pageSize >= rows.length}
            onClick={() => setOffset(page + pageSize)}
          >
            Next jobs
          </Button>
        </div>
      )}
    </>
  );
}

export function BuildView({
  build,
  access,
  snapshot,
  runners,
}: {
  build: BuildRef;
  access: Access;
  snapshot?: JobsResponse | undefined;
  runners?: RunnerLookup | undefined;
}) {
  const [timeline, setTimeline] = useState(false);
  const live =
    snapshot &&
    snapshot.queueReadable !== false &&
    sameJobsAccess(snapshot.access, access)
      ? snapshot
      : undefined;
  const query = useInfiniteQuery(
    {
      queryKey: ["build-jobs", build, access.githubUserId, access.pools],
      initialPageParam: null as string | null,
      queryFn: ({ signal, pageParam }) =>
        loadBuild(build, access, signal, pageParam),
      getNextPageParam: (page) => page.next,
      refetchInterval: (query) =>
        build.source === "buildkite" &&
        query.state.data?.pages.length === 1 &&
        !query.state.data.pages[0]?.next
          ? 60_000
          : false,
      gcTime: 0,
    },
    queries,
  );
  const report = useMemo(
    () =>
      buildReport(
        build,
        query.data?.pages.flatMap((page) => page.jobs) ?? [],
        live,
      ),
    [build, query.data, live],
  );
  return (
    <Card className="jobs-section">
      <div className="jobs-toolbar">
        <CardTitle>Build</CardTitle>
        <div role="group" aria-label="Build view" className="build-switch">
          <Button aria-pressed={!timeline} onClick={() => setTimeline(false)}>
            List
          </Button>
          <Button aria-pressed={timeline} onClick={() => setTimeline(true)}>
            Timeline
          </Button>
        </div>
        <a
          href={jobHistoryHref(
            new URLSearchParams({ source: build.source, build: build.id }),
          )}
        >
          Job history →
        </a>
        <Button
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Refresh
        </Button>
      </div>
      {build.source === "buildkite" && !live && (
        <p className="muted" role="status">
          Live jobs unavailable. Showing recorded jobs only.
        </p>
      )}
      {query.isError ? (
        <p role="alert">Couldn’t load build jobs. Refresh to try again.</p>
      ) : query.isPending ? (
        <p role="status">Loading build jobs…</p>
      ) : (
        <>
          {query.hasNextPage && (
            <Button
              disabled={query.isFetching}
              onClick={() => void query.fetchNextPage()}
            >
              Load more jobs
            </Button>
          )}
          <BuildReport
            build={build}
            report={report}
            timeline={timeline}
            runners={runners}
            partial={query.hasNextPage}
          />
        </>
      )}
    </Card>
  );
}

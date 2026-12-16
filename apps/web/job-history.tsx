import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type {
  FinishedJob,
  JobHistoryPage,
} from "../../packages/control/store/job-history.ts";
import { buildHref, dashboardHref } from "./dashboard-navigation.ts";
import { csvCell, downloadTextFile, formatDuration } from "./fleet-model.ts";
import { LocalTime } from "./fleet-view.tsx";
import { safeExternalJobUrl, type JobsResponse } from "./jobs-model.ts";
import { fetchJson, queries } from "./queries.ts";
import { Button } from "./ui/button.tsx";
import { Card, CardTitle } from "./ui/card.tsx";

type Access = JobsResponse["access"];
type HistoryResponse = JobHistoryPage & { access: Access };
export const states = {
  passed: "Passed",
  failed: "Failed",
  "soft-failed": "Soft-failed",
  "timed-out": "Timed out",
  canceled: "Canceled",
};
export const sources = { buildkite: "Buildkite", github: "GitHub" };
const missing = "Not recorded";

export function jobHistoryHref(params: URLSearchParams) {
  return dashboardHref({ section: "jobs", historyQuery: params.toString() });
}

function pageLink(query: string, cursor?: string) {
  const params = new URLSearchParams(query);
  if (cursor) params.set("before", cursor);
  else params.delete("before");
  return jobHistoryHref(params);
}

export function sameJobsAccess(actual: Access, access: Access) {
  return (
    actual.githubUserId === access.githubUserId &&
    JSON.stringify(actual.pools) === JSON.stringify(access.pools)
  );
}

async function loadPage(
  params: URLSearchParams,
  access: Access,
  signal: AbortSignal,
) {
  const response = await fetchJson<HistoryResponse>(
    "/v1/jobs/history?" + params,
    signal,
  );
  if (!sameJobsAccess(response.access, access)) {
    throw new Error("Session changed");
  }
  return response;
}

/** Start at the newest match even from a later page. A failed or over-limit export never downloads a partial file. */
export async function historyCsv(
  query: string,
  access: Access,
  signal: AbortSignal,
) {
  const params = new URLSearchParams(query);
  params.delete("before");
  const lines = [
    "job_id,source,label,pipeline_or_workflow,pipeline_slug,build_number,build_id,repository,branch,pool,runner,size,queued_utc,started_utc,finished_utc,wait_ms,duration_ms,outcome,exit_status,url",
  ];
  const iso = (ms: number | null) =>
    ms === null ? null : new Date(ms).toISOString();
  let length = 0;
  for (let page = 0; page < 50; page++) {
    signal.throwIfAborted();
    const { jobs, next } = await loadPage(params, access, signal);
    for (const job of jobs) {
      const line = [
        job.id,
        job.source,
        job.label,
        job.pipelineName,
        job.pipelineSlug,
        job.buildNumber,
        job.buildId,
        job.repository,
        job.branch,
        job.poolId,
        job.runnerId,
        job.sizeLabel,
        iso(job.queuedAt),
        iso(job.startedAt),
        iso(job.finishedAt),
        job.waitMs,
        job.durationMs,
        job.outcome,
        job.exitStatus,
        job.webUrl,
      ]
        .map(csvCell)
        .join(",");
      length += line.length;
      if (length > 8_000_000) return null;
      lines.push(line);
    }
    if (!next) return lines.join("\r\n") + "\r\n";
    params.set("before", next);
  }
  return null;
}

export function JobHistoryTable({ jobs }: { jobs: FinishedJob[] }) {
  return (
    <div className="table-wrap">
      <table className="jobs-table" aria-label="Finished jobs">
        <thead>
          <tr>
            {[
              "Job",
              "Source",
              "Pipeline or workflow",
              "Build",
              "Repository",
              "Branch",
              "Pool",
              "Runner",
              "Size",
              "Queued",
              "Started",
              "Finished",
              "Wait",
              "Duration",
              "Outcome",
              "Exit status",
            ].map((title) => (
              <th key={title} scope="col">
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {jobs.map((job) => {
            const url =
              job.source && safeExternalJobUrl(job.webUrl, job.source);
            const build =
              job.buildNumber === null
                ? (job.buildId ?? missing)
                : "#" + job.buildNumber;
            return (
              <tr key={job.id}>
                <td>
                  {url ? (
                    <a href={url} target="_blank" rel="noopener noreferrer">
                      {job.label ?? job.id}
                    </a>
                  ) : (
                    (job.label ?? missing)
                  )}
                </td>
                <td>{job.source ? sources[job.source] : missing}</td>
                <td>{job.pipelineName ?? job.pipelineSlug ?? missing}</td>
                <td>
                  {job.source && job.buildId ? (
                    <a href={buildHref(job.source, job.buildId)}>{build}</a>
                  ) : (
                    build
                  )}
                </td>
                <td>{job.repository ?? missing}</td>
                <td>{job.branch ?? missing}</td>
                <td>{job.poolId}</td>
                <td>{job.runnerId}</td>
                <td>{job.sizeLabel ?? missing}</td>
                <td>
                  {job.queuedAt === null ? (
                    missing
                  ) : (
                    <LocalTime value={job.queuedAt} />
                  )}
                </td>
                <td>
                  <LocalTime value={job.startedAt} />
                </td>
                <td>
                  <LocalTime value={job.finishedAt} />
                </td>
                <td>
                  {job.waitMs === null ? missing : formatDuration(job.waitMs)}
                </td>
                <td>{formatDuration(job.durationMs)}</td>
                <td>{states[job.outcome]}</td>
                <td>{job.exitStatus ?? missing}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function JobHistory({
  query,
  access,
  pools,
}: {
  query: string;
  access: Access;
  pools: JobsResponse["pools"];
}) {
  const params = new URLSearchParams(query);
  const { data, isError, refetch } = useQuery(
    {
      queryKey: ["job-history", query, access.githubUserId, access.pools],
      queryFn: ({ signal }) => loadPage(params, access, signal),
      gcTime: 0,
    },
    queries,
  );
  const exporting = useRef<AbortController | null>(null);
  useEffect(() => () => exporting.current?.abort(), []);
  const [message, setMessage] = useState("");
  async function exportJobs() {
    if (exporting.current) return;
    const controller = new AbortController();
    exporting.current = controller;
    setMessage("Preparing CSV…");
    try {
      const csv = await historyCsv(query, access, controller.signal);
      if (controller.signal.aborted) return;
      if (csv === null)
        setMessage(
          "Too many results to export. Narrow the filters and try again.",
        );
      else {
        downloadTextFile("magickites-jobs.csv", csv, "text/csv;charset=utf-8");
        setMessage("");
      }
    } catch {
      if (!controller.signal.aborted)
        setMessage("Couldn’t export job history. Try again.");
    } finally {
      exporting.current = null;
    }
  }
  const poolFilter = params.get("pool");
  return (
    <Card className="jobs-section">
      <div className="jobs-toolbar">
        <CardTitle>Job history</CardTitle>
        <a
          href={dashboardHref({
            section: "jobs",
            ...(poolFilter ? { poolId: poolFilter } : {}),
          })}
        >
          Live jobs →
        </a>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const filters = new URLSearchParams();
          for (const [name, value] of new FormData(event.currentTarget))
            if (typeof value === "string" && value) filters.set(name, value);
          location.hash = jobHistoryHref(filters);
        }}
      >
        <div className="filters panel-filters">
          <label>
            Search job label or branch
            <input
              type="search"
              name="q"
              defaultValue={params.get("q") ?? ""}
            />
          </label>
          <label>
            Pool
            <input
              name="pool"
              list="history-pools"
              defaultValue={params.get("pool") ?? ""}
              placeholder="All pools"
            />
          </label>
          <datalist id="history-pools">
            {pools.map((pool) => (
              <option key={pool.poolId} value={pool.poolId}>
                {pool.poolName}
              </option>
            ))}
          </datalist>
          {Object.entries({
            pipeline: "Pipeline or workflow",
            repository: "Repository",
            branch: "Branch",
            runner: "Runner ID",
            size: "Size",
            build: "Build ID",
          }).map(([name, label]) => (
            <label key={name}>
              {label}
              <input name={name} defaultValue={params.get(name) ?? ""} />
            </label>
          ))}
          {(
            [
              ["state", "Outcome", states],
              ["source", "Source", sources],
            ] as const
          ).map(([name, label, options]) => (
            <label key={name}>
              {label}
              <select name={name} defaultValue={params.get(name) ?? ""}>
                <option value="">All</option>
                {Object.entries(options).map(([value, text]) => (
                  <option key={value} value={value}>
                    {text}
                  </option>
                ))}
              </select>
            </label>
          ))}
          <label>
            Finished from (UTC)
            <input
              type="date"
              name="from"
              defaultValue={params.get("from") ?? ""}
            />
          </label>
          <label>
            Through (UTC)
            <input
              type="date"
              name="to"
              defaultValue={params.get("to") ?? ""}
            />
          </label>
        </div>
        <div className="jobs-toolbar">
          <div className="jobs-heading-badges">
            <Button type="submit" variant="default">
              Apply filters
            </Button>
            {query ? (
              <a href="#/jobs/history">Clear filters</a>
            ) : (
              <Button type="reset">Clear filters</Button>
            )}
            <Button onClick={() => void refetch()}>Refresh</Button>
          </div>
          <Button
            onClick={exportJobs}
            disabled={!data?.jobs.length || !!exporting.current}
          >
            Export CSV
          </Button>
        </div>
      </form>
      {message && <p role="status">{message}</p>}
      {isError ? (
        <p role="alert">
          Couldn’t load job history. Check the filters and try again.
        </p>
      ) : !data ? (
        <p role="status">Loading job history…</p>
      ) : data.jobs.length ? (
        <JobHistoryTable jobs={data.jobs} />
      ) : (
        <p>No finished jobs match these filters.</p>
      )}
      <nav className="jobs-toolbar" aria-label="Job history pages">
        {params.has("before") && <a href={pageLink(query)}>Newest jobs</a>}
        {data?.next && <a href={pageLink(query, data.next)}>Older jobs →</a>}
      </nav>
    </Card>
  );
}

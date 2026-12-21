import type { DataTableColumn } from "./ui/table.tsx";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type {
  FinishedJob,
  JobHistoryPage,
} from "../../packages/control/store/job-history.ts";
import { buildHref, dashboardHref } from "./dashboard-navigation.ts";
import { csvCell, downloadTextFile } from "./fleet-model.ts";
import { LocalTime } from "./fleet-view.tsx";
import {
  diagnoseJob,
  githubJobLink,
  safeExternalJobUrl,
  type EndedJob,
  type JobsResponse,
} from "./jobs-model.ts";
import { fetchResponse, queries } from "./queries.ts";
import { Button } from "./ui/button.tsx";
import {
  DataTable,
  EmptyState,
  FormField,
  Input,
  NativeSelect,
  PageHeader,
  PageShell,
  StatusBadge,
  DetailsSheet,
  type TechnicalDetailItem,
} from "./ui/index.ts";
import { formatDisplaySizeLabel, formatDuration } from "./format.ts";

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
export const historyAccessChanged =
  "Job history access changed. Check your session and retry.";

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
  const response = await fetchResponse("/v1/jobs/history?" + params, signal);
  // A thrown refresh error preserves old rows. Replace them on access loss,
  // including a pool hidden by the manager's 404 response.
  if ([401, 403, 404].includes(response.status)) return null;
  if (!response.ok) throw new Error("unavailable");
  const page = (await response.json()) as HistoryResponse;
  return page?.access && sameJobsAccess(page.access, access) ? page : null;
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
    const result = await loadPage(params, access, signal);
    if (!result) throw new Error("Session changed");
    const { jobs, next } = result;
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

export const timeColumn = "w-52 min-w-52 whitespace-nowrap tabular-nums";

/** How a finished job ended, for its row details. */
export function jobEndingItems(job: EndedJob): TechnicalDetailItem[] {
  const diagnosis = diagnoseJob(job);
  if (job.outcome === "passed") return [diagnosis.status];
  return [
    { label: "Reason", value: diagnosis.reason },
    { label: "Cause", value: diagnosis.cause },
    diagnosis.status,
    ...(diagnosis.signal ? [{ label: "Signal", value: diagnosis.signal }] : []),
    diagnosis.step,
    ...(diagnosis.canceledBy
      ? [{ label: "Canceled by", value: diagnosis.canceledBy }]
      : []),
    {
      label: "Logs",
      value: diagnosis.logs ? (
        <a href={diagnosis.logs.href} target="_blank" rel="noopener noreferrer">
          {diagnosis.logs.label}
        </a>
      ) : (
        "No log link was recorded"
      ),
    },
  ];
}

function historyColumns(
  names: Map<string, string>,
): DataTableColumn<FinishedJob>[] {
  return [
    {
      id: "job",
      header: "Job",
      cell: (job) => {
        const label = job.label || job.pipelineName || "Job";
        const build =
          job.source && job.buildId ? buildHref(job.source, job.buildId) : null;
        return build ? (
          <a href={build} title={job.pipelineName ?? undefined}>
            {label}
          </a>
        ) : (
          label
        );
      },
    },
    {
      id: "source",
      header: "Source",
      cell: (job) => {
        // GitHub jobs link their pull request when the run had one.
        const pull =
          job.source === "github" ? githubJobLink(job.pullUrl, null) : null;
        const url = job.source && safeExternalJobUrl(job.webUrl, job.source);
        const source = job.source ? sources[job.source] : "—";
        return pull ? (
          <a href={pull.href} target="_blank" rel="noopener noreferrer">
            {`${source} ${pull.label}`}
          </a>
        ) : url ? (
          <a href={url} target="_blank" rel="noopener noreferrer">
            {source}
          </a>
        ) : (
          source
        );
      },
    },
    {
      id: "state",
      header: "Status",
      cell: (job) => (
        <StatusBadge
          tone={
            job.outcome === "passed"
              ? "good"
              : job.outcome === "canceled" || job.outcome === "soft-failed"
                ? "attention"
                : "critical"
          }
          title={
            job.outcome !== "passed"
              ? diagnoseJob(job).reason
              : job.exitStatus === null
                ? undefined
                : "Exit status " + job.exitStatus
          }
        >
          {states[job.outcome]}
        </StatusBadge>
      ),
    },
    {
      id: "pool",
      header: "Pool & details",
      cell: (job) => (
        <DetailsSheet
          label={names.get(job.poolId) ?? job.poolId}
          triggerLabel={`Details for ${job.label || job.pipelineName || "job"} in ${names.get(job.poolId) ?? job.poolId}`}
          title={job.label || job.pipelineName || "Job"}
          description={names.get(job.poolId) ?? job.poolId}
          items={[
            { label: "Pool ID", value: job.poolId },
            { label: "Job ID", value: job.id },
            {
              label: "Pipeline or workflow",
              value: job.pipelineName ?? job.pipelineSlug ?? "—",
            },
            {
              label: "Build",
              value:
                job.buildNumber === null
                  ? (job.buildId ?? "—")
                  : "#" + job.buildNumber,
            },
            { label: "Repository", value: job.repository ?? "—" },
            { label: "Branch", value: job.branch ?? "—" },
            { label: "Runner", value: job.runnerId },
            { label: "Size", value: formatDisplaySizeLabel(job.sizeLabel) },
            {
              label: "Queued",
              value: (
                <span className="whitespace-nowrap">
                  <LocalTime value={job.queuedAt} />
                </span>
              ),
            },
            {
              label: "Started",
              value: (
                <span className="whitespace-nowrap">
                  <LocalTime value={job.startedAt} />
                </span>
              ),
            },
            ...jobEndingItems(job),
          ]}
        />
      ),
    },
    {
      id: "finished",
      header: "Finished",
      cellClassName: timeColumn,
      cell: (job) => <LocalTime value={job.finishedAt} />,
    },
    {
      id: "wait",
      header: "Wait",
      align: "right",
      cellClassName: "whitespace-nowrap",
      cell: (job) => (job.waitMs === null ? "—" : formatDuration(job.waitMs)),
    },
    {
      id: "duration",
      header: "Duration",
      align: "right",
      cellClassName: "whitespace-nowrap",
      cell: (job) => formatDuration(job.durationMs),
    },
  ];
}

export function JobHistoryTable({
  jobs,
  pools,
}: {
  jobs: FinishedJob[];
  pools?: JobsResponse["pools"];
}) {
  const names = new Map(pools?.map((pool) => [pool.poolId, pool.poolName]));
  return (
    <DataTable
      rows={jobs}
      rowKey={(job) => job.id}
      caption="Finished jobs"
      empty={{ message: "No finished jobs match these filters." }}
      unavailableNote={
        jobs.some((job) => !job.source || !job.buildId || job.waitMs === null)
          ? { message: "Some build or timing details weren’t recorded." }
          : undefined
      }
      columns={historyColumns(names)}
    />
  );
}

export function useJobHistoryPage(
  query: string,
  access: Access,
  enabled = true,
  refetchInterval: number | false = false,
) {
  return useQuery(
    {
      queryKey: ["job-history", query, access.githubUserId, access.pools],
      queryFn: ({ signal }) =>
        loadPage(new URLSearchParams(query), access, signal),
      gcTime: 0,
      enabled,
      refetchInterval,
    },
    queries,
  );
}

export function JobHistory({
  query,
  access,
  pools,
  subNav,
}: {
  subNav?: ReactNode;
  query: string;
  access: Access;
  pools: JobsResponse["pools"];
}) {
  const params = new URLSearchParams(query);
  const { data, isError, refetch } = useJobHistoryPage(query, access);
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

  const extraFilters = {
    pipeline: "Pipeline or workflow",
    repository: "Repository",
    branch: "Branch",
    runner: "Runner ID",
    size: "Size",
    build: "Build ID",
    from: "Finished from (UTC)",
    to: "Through (UTC)",
  };
  const [more, setMore] = useState(() =>
    Object.keys(extraFilters).some((key) => params.has(key)),
  );
  const poolFilter = params.get("pool") ?? "";
  return (
    <PageShell
      header={
        <PageHeader
          as="h2"
          title="History"
          actions={
            <Button
              onClick={exportJobs}
              disabled={!data?.jobs.length || !!exporting.current}
            >
              Export CSV
            </Button>
          }
        />
      }
      subNav={subNav}
    >
      <div
        className="grid min-w-0 gap-4"
        id="jobs-content"
        role="tabpanel"
        aria-labelledby="jobs-tab-history"
      >
        <form
          className="flex flex-wrap items-end gap-3"
          aria-label="History filters"
          onSubmit={(event) => {
            event.preventDefault();
            const filters = new URLSearchParams();
            for (const [name, value] of new FormData(event.currentTarget))
              if (typeof value === "string" && value) filters.set(name, value);
            location.hash = jobHistoryHref(filters);
          }}
        >
          <FormField label="Search" htmlFor="history-search">
            <Input
              id="history-search"
              type="search"
              name="q"
              placeholder="Job or branch"
              defaultValue={params.get("q") ?? ""}
            />
          </FormField>
          <FormField label="Pool" htmlFor="history-pool">
            <NativeSelect
              id="history-pool"
              name="pool"
              defaultValue={poolFilter}
            >
              <option value="">All pools</option>
              {poolFilter &&
                !pools.some((pool) => pool.poolId === poolFilter) && (
                  <option value={poolFilter}>{poolFilter}</option>
                )}
              {pools.map((pool) => (
                <option key={pool.poolId} value={pool.poolId}>
                  {pool.poolName}
                </option>
              ))}
            </NativeSelect>
          </FormField>
          {(
            [
              [
                "state",
                "Outcome",
                { ...states, unsuccessful: "Failed, timed out or canceled" },
              ],
              ["source", "Source", sources],
            ] as const
          ).map(([name, label, options]) => (
            <FormField key={name} label={label} htmlFor={"history-" + name}>
              <NativeSelect
                id={"history-" + name}
                name={name}
                defaultValue={params.get(name) ?? ""}
              >
                <option value="">All</option>
                {Object.entries(options).map(([value, text]) => (
                  <option key={value} value={value}>
                    {text}
                  </option>
                ))}
              </NativeSelect>
            </FormField>
          ))}
          <Button
            aria-expanded={more}
            aria-controls="history-extra"
            onClick={() => setMore(!more)}
          >
            More filters
          </Button>
          <Button type="submit" variant="default">
            Apply filters
          </Button>
          {query ? (
            <Button asChild>
              <a href="#/jobs/history">Clear filters</a>
            </Button>
          ) : (
            <Button type="reset">Clear filters</Button>
          )}
          <div
            id="history-extra"
            hidden={!more}
            className="flex basis-full flex-wrap gap-3"
          >
            {Object.entries(extraFilters).map(([name, label]) => (
              <FormField key={name} label={label} htmlFor={"history-" + name}>
                <Input
                  id={"history-" + name}
                  name={name}
                  type={name === "from" || name === "to" ? "date" : "text"}
                  defaultValue={params.get(name) ?? ""}
                />
              </FormField>
            ))}
          </div>
        </form>
        {message && <EmptyState message={message} />}
        {data === null || isError ? (
          <EmptyState
            tone="error"
            message={
              data === null
                ? historyAccessChanged
                : "Couldn’t load job history. Check the filters and try again."
            }
            actionLabel="Retry"
            onAction={() => void refetch()}
          />
        ) : !data ? (
          <EmptyState message="Loading job history…" />
        ) : (
          <JobHistoryTable jobs={data.jobs} pools={pools} />
        )}
        {(params.has("before") || data?.next) && (
          <nav className="flex flex-wrap gap-2" aria-label="Job history pages">
            {params.has("before") && (
              <Button asChild>
                <a href={pageLink(query)}>Newest jobs</a>
              </Button>
            )}
            {data?.next && (
              <Button asChild>
                <a href={pageLink(query, data.next)}>Older jobs</a>
              </Button>
            )}
          </nav>
        )}
      </div>
    </PageShell>
  );
}

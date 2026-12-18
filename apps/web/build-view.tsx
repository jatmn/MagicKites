import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import type { BuildJob } from "../../packages/control/store/job-history.ts";
import { buildReport, type BuildRow } from "./build-model.ts";
import type { BuildRef } from "./dashboard-navigation.ts";
import {
  bytes,
  formatDuration,
  runnerSizeLabel,
  type ContainerRow,
} from "./fleet-model.ts";
import { LocalTime, formatUsage } from "./fleet-view.tsx";
import {
  jobHistoryHref,
  sameJobsAccess,
  sources,
  states,
} from "./job-history.tsx";
import { safeExternalJobUrl, type JobsResponse } from "./jobs-model.ts";
import { fetchJson, queries } from "./queries.ts";
import { Button } from "./ui/button.tsx";
import {
  DataTable,
  EmptyState,
  InfoTip,
  MissingDash,
  PageHeader,
  PageShell,
  PhaseTimeline,
  StatCard,
  StatCardGrid,
  StatusBadge,
  DetailsSheet,
  SheetClose,
  type DataTableColumn,
} from "./ui/index.ts";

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
} as const;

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

function duration(ms: number | null, fallback = "—") {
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
  const connected = job.telemetry?.connectedAt;
  const startup = typeof job.startup === "number" ? job.startup : null;
  const phases = phaseLabels(job);
  const timedRun = job.running !== null || job.outcome === "running";
  return (
    <PhaseTimeline
      origin={origin}
      span={span}
      label={phases.map(([name, value]) => name + " " + value).join(", ")}
      phases={[
        {
          label: "Waiting",
          tone: "warn-border",
          start: job.queuedAt,
          duration: job.wait,
        },
        {
          label: "Runner startup",
          tone: "warn",
          start:
            connected != null && startup != null ? connected - startup : null,
          duration: startup,
        },
        {
          label: timedRun ? "Running" : "Run without phase detail",
          tone: timedRun ? "accent-border" : "quiet-border",
          start: job.startedAt,
          duration: job.run,
        },
        {
          label: "Code download",
          tone: "info",
          start: job.startedAt,
          duration: job.checkout,
        },
        {
          label: "File transfer",
          tone: "metric-ram",
          start:
            job.end !== null && job.artifacts !== null
              ? job.end - job.artifacts
              : null,
          duration: job.artifacts,
        },
      ]}
    />
  );
}

export function runnerContainers(fleet?: ContainerRow[]) {
  const index = new Map<string, ContainerRow[]>();
  for (const row of fleet ?? []) {
    if (!/^runner(?:-[1-9]\d*)?$/.test(row.container.name)) continue;
    const rows = index.get(row.runner.id);
    if (rows) rows.push(row);
    else index.set(row.runner.id, [row]);
  }
  return index;
}

export function buildRunners(
  job: BuildRow,
  index: Map<string, ContainerRow[]>,
) {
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

function buildColumns(
  build: BuildRef,
  byId: Map<string, ContainerRow[]>,
  timeline: boolean,
  origin: number,
  span: number | null,
  runners?: RunnerLookup,
) {
  const columns: DataTableColumn<BuildRow>[] = [
    {
      id: "job",
      header: "Job",
      cell: (job) => {
        const url = safeExternalJobUrl(job.webUrl, build.source);
        const label = job.label || "Open job";
        return url ? (
          <a href={url} target="_blank" rel="noopener noreferrer">
            {label}
          </a>
        ) : (
          (job.label ?? "Untitled job")
        );
      },
    },
    { id: "pool", header: "Pool", cell: (job) => job.poolId },
    {
      id: "outcome",
      header: "Status",
      cell: (job) => (
        <StatusBadge tone={tones[job.outcome]}>
          {outcomes[job.outcome]}
        </StatusBadge>
      ),
    },
    {
      id: "runner",
      header: "Runner",
      cell: (job) => {
        const matches = buildRunners(job, byId);
        const runner = matches[0];
        const history = job.runnerId ? (
          <a
            href={jobHistoryHref(
              new URLSearchParams({ pool: job.poolId, runner: job.runnerId }),
            )}
          >
            Runner job history
          </a>
        ) : null;
        if (runner && runners) {
          if (matches.length === 1)
            return (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => runners.open(runner)}
              >
                {runner.worker}
              </Button>
            );
          return (
            <DetailsSheet
              label={`${matches.length} containers`}
              triggerLabel={`${matches.length} containers for ${job.label ?? "untitled job"}`}
              title={job.label ?? "Untitled job"}
              description={`${matches.length} containers`}
            >
              <div className="flex flex-wrap gap-2">
                {matches.map((row) => (
                  <SheetClose asChild key={row.key}>
                    <Button size="sm" onClick={() => runners.open(row)}>
                      {row.pod.id} · {row.container.name}
                    </Button>
                  </SheetClose>
                ))}
              </div>
              {history}
            </DetailsSheet>
          );
        }
        return (
          history ??
          (job.outcome === "waiting"
            ? "Unassigned"
            : (job.runnerName ?? job.agentName ?? "—"))
        );
      },
    },
  ];
  if (timeline) {
    columns.push({
      id: "timeline",
      header: (
        <div className="flex min-w-64 justify-between gap-3">
          <LocalTime value={Number.isFinite(origin) ? origin : null} />
          <span>
            {span === null ? (
              <MissingDash reason="Incomplete timestamps" />
            ) : (
              "+" + duration(span)
            )}
          </span>
        </div>
      ),
      cell: (job) => <Waterfall job={job} origin={origin} span={span} />,
    });
  } else {
    columns.push(
      {
        id: "wait",
        header: "Wait",
        align: "right",
        cellClassName: "whitespace-nowrap",
        cell: (job) => duration(job.wait),
      },
      {
        id: "run",
        header: "Run",
        align: "right",
        cellClassName: "whitespace-nowrap",
        cell: (job) => duration(job.run),
      },
    );
  }
  columns.push({
    id: "details",
    header: "Details",
    cell: (job) => {
      const runner = buildRunners(job, byId)[0];
      return (
        <DetailsSheet
          label="Timing and IDs"
          triggerLabel={`Timing and IDs for ${job.label ?? "untitled job"}`}
          title={job.label ?? "Untitled job"}
          items={[
            { label: "Job ID", value: job.id },
            { label: "Build ID", value: build.id },
            { label: "Runner ID", value: job.runnerId ?? "—" },
            {
              label: "Size",
              value:
                job.sizeLabel ??
                (runner && !job.telemetry ? runnerSizeLabel(runner) : "—"),
            },
            { label: "Queued", value: <LocalTime value={job.queuedAt} /> },
            { label: "Started", value: <LocalTime value={job.startedAt} /> },
            {
              label: "Finished",
              value: (
                <LocalTime
                  value={
                    job.outcome === "waiting" || job.outcome === "running"
                      ? null
                      : job.end
                  }
                />
              ),
            },
            {
              label: "Connected",
              value: <LocalTime value={job.telemetry?.connectedAt ?? null} />,
            },
            ...phaseLabels(job).map(([label, value]) => ({ label, value })),
            {
              label: "Exit status",
              value: job.telemetry?.exitStatus ?? job.exitStatus ?? "—",
            },
            ...(job.failureReason
              ? [{ label: "Failure reason", value: job.failureReason }]
              : []),
            ...(job.waitingReason
              ? [{ label: "Waiting reason", value: job.waitingReason }]
              : []),
            ...(job.policyState
              ? [{ label: "Policy", value: job.policyState }]
              : []),
            ...(job.priority !== undefined
              ? [
                  {
                    label: "Priority",
                    value:
                      job.priorityEnabled === false ? "FIFO" : job.priority,
                  },
                ]
              : []),
            ...(job.agentQueryRules?.length
              ? [
                  {
                    label: build.source === "github" ? "Labels" : "Tags",
                    value: job.agentQueryRules.join(", "),
                  },
                ]
              : []),
            ...(job.runnerUsage
              ? [
                  {
                    label: "Memory",
                    value: formatUsage(
                      job.runnerUsage.memoryBytes,
                      job.runnerUsage.memoryLimitBytes,
                      bytes,
                    ),
                  },
                  {
                    label: "Disk",
                    value: formatUsage(
                      job.runnerUsage.diskBytes,
                      job.runnerUsage.diskLimitBytes,
                      bytes,
                    ),
                  },
                ]
              : []),
            {
              label: "Repository",
              value: job.telemetry?.repository ?? job.repository ?? "—",
            },
            { label: "Branch", value: job.telemetry?.branch ?? "—" },
          ]}
        />
      );
    },
  });
  return columns;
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
    return <EmptyState message="No jobs found for this build in your pools." />;
  const summary = (value: typeof wait) =>
    value.known < rows.length
      ? `${value.known} of ${rows.length} jobs timed`
      : undefined;
  const columns = buildColumns(build, byId, timeline, origin, span, runners);
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge>{sources[build.source]}</StatusBadge>
        <strong>
          {first.pipelineName ?? "Build"}
          {first.buildNumber === null ? "" : " #" + first.buildNumber}
        </strong>
        <InfoTip text="Totals include all visible attempts, including retries." />
      </div>
      {partial ? (
        <EmptyState message="Load remaining jobs for totals and the full timeline." />
      ) : (
        <StatCardGrid>
          <StatCard
            label={active ? "Elapsed so far" : "Build elapsed"}
            value={duration(elapsed)}
            detail={
              elapsed === null
                ? "Missing or inconsistent timestamps"
                : undefined
            }
          />
          <StatCard
            label="Total wait"
            value={duration(wait.total)}
            detail={summary(wait)}
            help="Waiting includes runner startup during the first recorded wait."
          />
          <StatCard
            label="Total run"
            value={duration(run.total)}
            detail={summary(run)}
            help="Running includes code download and file transfers."
          />
        </StatCardGrid>
      )}
      {timeline && (
        <div className="flex flex-wrap items-center gap-3 text-[length:var(--text-xs)]">
          {(
            [
              ["Waiting", "bg-[var(--warn-border)]"],
              ["Runner startup", "bg-[var(--warn)]"],
              ["Code download", "bg-[var(--info)]"],
              ["Running", "bg-[var(--accent-border)]"],
              ["File transfer", "bg-[var(--metric-ram)]"],
              ["Run without phase detail", "bg-[var(--quiet-border)]"],
            ] as const
          ).map(([label, color]) => (
            <span key={label} className="inline-flex items-center gap-1">
              <span className={"size-2.5 rounded-sm " + color} />
              {label}
            </span>
          ))}
          <InfoTip text="Transfer positions are approximate because only durations are reported." />
        </div>
      )}
      <DataTable
        columns={columns}
        caption={timeline ? "Build timeline" : "Build jobs"}
        rows={rows.slice(page, page + pageSize)}
        rowKey={(job) => job.id}
        unavailableNote={
          rows.some((job) => job.wait === null || job.run === null)
            ? { message: "Some jobs are pending or missing timestamps." }
            : undefined
        }
      />
      {rows.length > pageSize && (
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={!page} onClick={() => setOffset(page - pageSize)}>
            Previous jobs
          </Button>
          <span>
            {`${page + 1}–${Math.min(page + pageSize, rows.length)} of ${rows.length} jobs`}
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
  subNav,
  notice,
}: {
  build: BuildRef;
  access: Access;
  subNav?: ReactNode;
  notice?: ReactNode;
  snapshot?: JobsResponse | undefined;
  runners?: RunnerLookup | undefined;
}) {
  const [timeline, setTimeline] = useState(false);
  const live =
    snapshot && sameJobsAccess(snapshot.access, access) ? snapshot : undefined;
  const query = useInfiniteQuery(
    {
      queryKey: ["build-jobs", build, access.githubUserId, access.pools],
      initialPageParam: null as string | null,
      queryFn: ({ signal, pageParam }) =>
        loadBuild(build, access, signal, pageParam),
      getNextPageParam: (page) => page.next,
      refetchInterval: (query) =>
        query.state.data?.pages.length === 1 && !query.state.data.pages[0]?.next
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
    <PageShell
      header={
        <PageHeader
          as="h2"
          title="Build detail"
          actions={
            <>
              <fieldset
                className="m-0 flex gap-1 border-0 p-0"
                aria-label="Build view"
              >
                <Button
                  variant={!timeline ? "default" : "outline"}
                  aria-pressed={!timeline}
                  onClick={() => setTimeline(false)}
                >
                  List
                </Button>
                <Button
                  variant={timeline ? "default" : "outline"}
                  aria-pressed={timeline}
                  onClick={() => setTimeline(true)}
                >
                  Timeline
                </Button>
              </fieldset>
              <Button
                disabled={query.isFetching}
                onClick={() => void query.refetch()}
              >
                Refresh
              </Button>
            </>
          }
        />
      }
      subNav={subNav}
    >
      <div
        id="jobs-content"
        role="tabpanel"
        aria-labelledby="jobs-tab-build"
        className="grid min-w-0 gap-4"
      >
        {notice}
        {query.isError && (
          <EmptyState
            tone="error"
            message="Couldn’t load build jobs. Refresh to try again."
          />
        )}
        {query.isPending && !report.rows.length ? (
          <EmptyState message="Loading build jobs…" />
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
            {(!query.isError || report.rows.length > 0) && (
              <BuildReport
                build={build}
                report={report}
                timeline={timeline}
                runners={runners}
                partial={query.hasNextPage || query.isError || query.isPending}
              />
            )}
          </>
        )}
      </div>
    </PageShell>
  );
}

import type { FinishedJob } from "../../packages/control/store/job-history.ts";
import type { DataTableColumn } from "./ui/table.tsx";
import { QueryObserver } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { jobsLabels, shellLabels } from "./dashboard-labels.ts";
import { UnroutedSection } from "./github-app.tsx";
import {
  GitHubHolds,
  GitHubJobDetails,
  GitHubJobLink,
  heldBehind,
  holdCause,
  holdDetails,
  holdStatus,
  triggerEvidence,
  type Hold,
} from "./github-holds.tsx";
import {
  JobHistory,
  historyAccessChanged,
  jobEndingItems,
  jobHistoryHref,
  sameJobsAccess,
  states,
  timeColumn,
  useJobHistoryPage,
} from "./job-history.tsx";
import { BuildView, type RunnerLookup } from "./build-view.tsx";
import {
  buildHref,
  dashboardHref,
  type BuildRef,
  type DashboardRoute,
} from "./dashboard-navigation.ts";
import { useDeletedPools } from "./deleted-pools.ts";
import { LocalTime, useSecondClock } from "./fleet-view.tsx";
import {
  canManagePoolJobs,
  diagnoseJob,
  endedJob,
  filterJobsByPool,
  groupFailedJobsByBuild,
  safeExternalJobUrl,
  waitingReasonTone,
  type FailedBuildGroup,
  type JobsResponse,
  type JobsSession,
  type PoolQueueSummaryView,
  type RecentFailedJobView,
  type RunningJobView,
  type WaitingJobView,
} from "./jobs-model.ts";
import {
  classifyTransportError,
  fetchResponse,
  ManagerRequestError,
  queries,
} from "./queries.ts";
import {
  failure,
  formatFailure,
  isInstallationAdmin,
  send,
  type FailureBody,
} from "./settings.ts";

import {
  Alert,
  Button,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  EntityLink,
  FormField,
  Input,
  NativeSelect,
  MissingDash,
  PageHeader,
  PageShell,
  SheetClose,
  StatCard,
  StatCardGrid,
  StatusBadge,
  TabBar,
  DetailsSheet,
  InfoTip,
  TooltipHint,
  UnavailableState,
} from "./ui/index.ts";
import {
  bytes,
  count,
  formatDuration,
  formatUsage,
  formatWaitSeconds,
  numericDateTime,
  timeWithSeconds,
} from "./format.ts";

function LiveElapsedCell({ since }: { since: number | null }) {
  const now = useSecondClock();
  if (since === null) return <MissingDash reason="No start time reported" />;
  return (
    <span
      className="whitespace-nowrap tabular-nums"
      title={numericDateTime.format(since)}
    >
      {formatDuration(Math.max(0, now - since))}
    </span>
  );
}

function LiveWaitCell({
  queuedAt,
  fallbackSeconds,
}: {
  queuedAt: number | null;
  fallbackSeconds: number | null;
}) {
  const now = useSecondClock();
  const seconds =
    queuedAt !== null
      ? Math.max(0, Math.floor((now - queuedAt) / 1_000))
      : fallbackSeconds;
  return (
    <span
      className="whitespace-nowrap tabular-nums"
      title={queuedAt ? numericDateTime.format(queuedAt) : undefined}
    >
      {formatWaitSeconds(seconds)}
    </span>
  );
}

interface PendingConfirmation {
  title: string;
  description: string;
  confirmLabel: string;
  tone: "danger" | "default";
  execute: () => Promise<void>;
}

export type ReorderOutcome =
  | {
      kind: "requires-fallback";
      message?: string;
      oldPosition?: number;
      newPosition?: number;
    }
  | {
      kind: "error";
      message: string;
      canceled: boolean;
    }
  | {
      kind: "ok";
      oldPosition?: number;
      newPosition?: number;
      fallbackUsed: boolean;
    };

/** Parse a POST /v1/jobs/reorder response in a single JSON read so server error codes are never lost. */
export async function readReorderResponse(
  response: Response,
): Promise<ReorderOutcome> {
  const body = (await response.json().catch(() => null)) as
    | (FailureBody & {
        requiresFallback?: boolean;
        canceled?: boolean;
        oldPosition?: number;
        newPosition?: number;
        fallbackUsed?: boolean;
      })
    | null;
  if (response.status === 409 && body?.requiresFallback) {
    return {
      kind: "requires-fallback",
      ...(body.message !== undefined ? { message: body.message } : {}),
      ...(body.oldPosition !== undefined
        ? { oldPosition: body.oldPosition }
        : {}),
      ...(body.newPosition !== undefined
        ? { newPosition: body.newPosition }
        : {}),
    };
  }
  if (!response.ok) {
    return {
      kind: "error",
      message: formatFailure(response.status, body),
      canceled: body?.canceled === true,
    };
  }
  return {
    kind: "ok",
    ...(body?.oldPosition !== undefined
      ? { oldPosition: body.oldPosition }
      : {}),
    ...(body?.newPosition !== undefined
      ? { newPosition: body.newPosition }
      : {}),
    fallbackUsed: body?.fallbackUsed === true,
  };
}

function sessionForSend(session: JobsSession) {
  return {
    csrfToken: session.csrfToken,
    capabilities: {
      pool: [...session.capabilities.pool],
      installation: [...session.capabilities.installation],
    },
  };
}

const waitThresholdChoices = [
  { seconds: 60, label: "1 min" },
  { seconds: 120, label: "2 min" },
  { seconds: 300, label: "5 min" },
  { seconds: 600, label: "10 min" },
  { seconds: 900, label: "15 min" },
  { seconds: 1_800, label: "30 min" },
  { seconds: 3_600, label: "1 h" },
] as const;

function QueueControls({
  pool,
  session,
  writesEnabled,
  busyKey,
  onStartRunner,
  onToggleIntake,
  onSetWaitThreshold,
}: {
  pool: PoolQueueSummaryView;
  session: JobsSession | null;
  writesEnabled: boolean;
  busyKey: string | null;
  onStartRunner: (pool: PoolQueueSummaryView) => void;
  onToggleIntake: (pool: PoolQueueSummaryView, paused: boolean) => void;
  onSetWaitThreshold: (
    pool: PoolQueueSummaryView,
    thresholdSeconds: number,
  ) => void;
}) {
  const canScale =
    writesEnabled && canManagePoolJobs(session, pool.poolId, "scale");
  const pauseRequested = pool.intakePauseRequested ?? pool.intakePaused;
  const canPause =
    writesEnabled &&
    canManagePoolJobs(
      session,
      pool.poolId,
      pauseRequested ? "resume-agent" : "pause-agent",
    );
  const canEditThreshold = canManagePoolJobs(
    session,
    pool.poolId,
    "edit-scaling-policy",
  );
  const startBusy = busyKey === `start:${pool.poolId}`;
  const intakeBusy = busyKey === `intake:${pool.poolId}`;
  const thresholdBusy = busyKey === `threshold:${pool.poolId}`;
  const startDisabled = !canScale || !pool.canStartRunner || busyKey !== null;
  const startTooltip = !writesEnabled
    ? shellLabels.writesOff
    : !canManagePoolJobs(session, pool.poolId, "scale")
      ? "Manager access required to start a runner"
      : !pool.canStartRunner
        ? "Pool is already at its maximum runners or turned off"
        : `Start a runner now in ${pool.poolName}`;
  const intakeLabel = pauseRequested
    ? `Resume intake for ${pool.poolName}`
    : `Pause intake for ${pool.poolName}`;
  const intakeDisabled = !canPause || busyKey !== null;
  const intakeBlocked = !writesEnabled
    ? `${shellLabels.writesOff}.`
    : !canPause
      ? "Manager access required to change intake."
      : "";
  const intakeTooltip = [
    intakeBlocked,
    pauseRequested ? jobsLabels.resumeIntakeHelp : jobsLabels.pauseIntakeHelp,
  ]
    .filter(Boolean)
    .join(" ");
  const hasCurrentChoice = waitThresholdChoices.some(
    (c) => c.seconds === pool.oldestWaitAlertThresholdSeconds,
  );

  return (
    <>
      <TooltipHint text={startTooltip}>
        <Button
          size="sm"
          variant="default"
          disabled={startDisabled}
          onClick={() => onStartRunner(pool)}
        >
          {startBusy ? "Starting…" : "Start runner"}
        </Button>
      </TooltipHint>
      <TooltipHint text={intakeTooltip}>
        <Button
          size="sm"
          disabled={intakeDisabled}
          aria-label={intakeLabel}
          onClick={() => onToggleIntake(pool, !pauseRequested)}
        >
          {intakeBusy
            ? "Updating…"
            : pauseRequested
              ? "Resume intake"
              : "Pause intake"}
        </Button>
      </TooltipHint>
      <FormField label="Wait alert" htmlFor="jobs-threshold">
        <NativeSelect
          id="jobs-threshold"
          aria-label={`Oldest wait alert threshold for ${pool.poolName}`}
          value={String(pool.oldestWaitAlertThresholdSeconds)}
          disabled={!canEditThreshold || thresholdBusy || busyKey !== null}
          onChange={(event) => {
            const next = Number(event.target.value);
            if (
              Number.isSafeInteger(next) &&
              next !== pool.oldestWaitAlertThresholdSeconds
            ) {
              onSetWaitThreshold(pool, next);
            }
          }}
        >
          {!hasCurrentChoice && (
            <option value={String(pool.oldestWaitAlertThresholdSeconds)}>
              {formatWaitSeconds(pool.oldestWaitAlertThresholdSeconds)}
            </option>
          )}
          {waitThresholdChoices.map(({ seconds, label }) => (
            <option key={seconds} value={String(seconds)}>
              {label}
            </option>
          ))}
        </NativeSelect>
      </FormField>
    </>
  );
}

type LiveJob = RunningJobView | WaitingJobView | Hold;
type GitHubFailure = FinishedJob & {
  source: "github";
  label: string;
  poolName: string | null;
};
type FailedRow = {
  job: RecentFailedJobView | GitHubFailure;
  group: FailedBuildGroup | null;
};
type Job = RunningJobView | WaitingJobView | FailedRow["job"];

function JobLink({ job }: { job: Job }) {
  const source =
    "source" in job && job.source === "github" ? "github" : "buildkite";
  const url =
    job.buildId && job.poolId
      ? buildHref(source, job.buildId)
      : safeExternalJobUrl(job.webUrl, source);
  const title = [
    source === "github" ? "GitHub" : "Buildkite",
    job.pipelineName,
    job.repository,
    "agentQueryRules" in job && job.agentQueryRules.length
      ? (source === "github" ? "Labels: " : "Tags: ") +
        job.agentQueryRules.join(", ")
      : null,
    "runnerName" in job ? job.runnerName : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return url ? (
    <a href={url} title={title}>
      {job.label}
    </a>
  ) : (
    job.label
  );
}

/** GitHub rows link the pull request, or the Actions job without one. */
function JobWithSourceLink({ job }: { job: LiveJob | GitHubFailure }) {
  if ("reason" in job)
    return (
      <span className="flex flex-wrap gap-x-2">
        {`${job.repository} #${job.id}`}
        <GitHubJobLink pullUrl={job.pullUrl} url={job.url} />
      </span>
    );
  if (job.source !== "github") return <JobLink job={job} />;
  return (
    <span className="flex flex-wrap gap-x-2">
      <JobLink job={job} />
      <GitHubJobLink pullUrl={job.pullUrl} url={job.webUrl} />
    </span>
  );
}

function PoolLink({ job }: { job: Job }) {
  const deletedPools = useDeletedPools();
  return job.poolId ? (
    <EntityLink
      href={dashboardHref({ section: "pools", poolId: job.poolId })}
      deleted={deletedPools.has(job.poolId) ? "pool" : undefined}
    >
      {job.poolName ?? job.poolId}
    </EntityLink>
  ) : (
    "No matching pool"
  );
}

function JobActions({ job, children }: { job: Job; children?: ReactNode }) {
  const github = "source" in job && job.source === "github";
  const url = safeExternalJobUrl(job.webUrl, github ? "github" : "buildkite");
  const retried =
    "retriedInJobUrl" in job && safeExternalJobUrl(job.retriedInJobUrl);
  if (github && "startedAt" in job)
    return url ? (
      <Button asChild size="sm">
        <a href={url} target="_blank" rel="noopener noreferrer">
          Open GitHub
        </a>
      </Button>
    ) : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" aria-label={`Actions for ${job.label}`}>
          Actions
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {url && (
          <DropdownMenuItem asChild>
            <a target="_blank" rel="noopener noreferrer" href={url}>
              {github ? "Open GitHub" : "Open Buildkite"}
            </a>
          </DropdownMenuItem>
        )}
        {retried && (
          <DropdownMenuItem asChild>
            <a target="_blank" rel="noopener noreferrer" href={retried}>
              View retried job
            </a>
          </DropdownMenuItem>
        )}
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// Positions refer to the entire pool queue, even while search hides other jobs.
// The supervisor orders all receipts together. Buildkite orders each queue independently.
function queueOrderKey(job: WaitingJobView) {
  return JSON.stringify([job.poolId, job.receiptId == null ? job.queue : null]);
}

export function waitingQueueSizes(jobs: readonly WaitingJobView[]) {
  const sizes = new Map<string, number>();
  for (const job of jobs) {
    if (job.providerOnly) continue;
    const bucket = queueOrderKey(job);
    sizes.set(bucket, (sizes.get(bucket) ?? 0) + 1);
  }
  return (job: WaitingJobView) => sizes.get(queueOrderKey(job)) ?? 1;
}

export function reorderAvailability(
  job: WaitingJobView,
  session: JobsSession | null,
  writesEnabled: boolean,
  bucketSize: number,
) {
  const enabled =
    writesEnabled &&
    job.poolId !== null &&
    canManagePoolJobs(session, job.poolId, "pause-agent") &&
    !job.providerOnly &&
    (!job.receiptId || (job.priorityEnabled && session?.role !== "read-only"));
  return {
    top: !!enabled && job.position > 1,
    up: !!enabled && job.position > 1,
    down: !!enabled && job.position < bucketSize,
  };
}

function waitingPolicy(job: WaitingJobView) {
  return [
    job.policyState === "approved"
      ? "Approved"
      : job.policyState === "allowed"
        ? "Allowed"
        : null,
    job.priorityEnabled === false
      ? "FIFO"
      : job.prioritySource
        ? `Priority ${job.priority} (${job.prioritySource})`
        : `Priority ${job.priority}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function liveStatus(job: LiveJob) {
  if ("reason" in job) {
    const status = holdStatus(job);
    return <StatusBadge tone={status.tone}>{status.label}</StatusBadge>;
  }
  if ("startedAt" in job)
    return <StatusBadge tone="active">Running</StatusBadge>;
  return (
    <StatusBadge
      title={waitingPolicy(job)}
      tone={waitingReasonTone(job.waitingReason)}
    >
      {job.waitingReason === "Starting a runner" ? "Starting" : "Waiting"}
    </StatusBadge>
  );
}
function LiveDetails({ job }: { job: LiveJob }) {
  if ("reason" in job) return holdCause(job);
  const github = job.source === "github";
  const build = [
    { label: "Source", value: github ? "GitHub" : "Buildkite" },
    { label: "Pipeline or workflow", value: job.pipelineName },
    {
      label: github ? "Run" : "Build",
      value: job.buildNumber > 0 ? "#" + job.buildNumber : job.buildId || "—",
    },
    { label: "Repository", value: job.repository ?? "—" },
  ];
  if ("startedAt" in job) {
    const usage = job.runnerUsage;
    const runner = job.runnerName ?? job.agentName ?? "Runner details";
    return (
      <DetailsSheet
        label={runner}
        triggerLabel={`${runner}, runner details for ${job.label}`}
        title={job.label}
        description={runner}
        items={[
          ...build,
          {
            label: "Memory",
            value: usage
              ? formatUsage(usage.memoryBytes, usage.memoryLimitBytes, bytes)
              : "—",
          },
          {
            label: "Disk",
            value: usage
              ? formatUsage(usage.diskBytes, usage.diskLimitBytes, bytes)
              : "—",
          },
        ]}
      />
    );
  }
  const position = job.providerOnly
    ? job.waitingReason
    : `#${count(job.position)} · ${job.waitingReason}`;
  const queue =
    job.queue && job.receiptId == null
      ? `${job.queue} · ${position}`
      : position;
  return (
    <DetailsSheet
      label={queue}
      triggerLabel={`${queue}, queue details for ${job.label}`}
      title={job.label}
      description={queue}
      items={[
        {
          label: job.source === "github" ? "Labels" : "Tags",
          value: job.agentQueryRules.join(", ") || "—",
        },
        { label: "Policy and priority", value: waitingPolicy(job) },
        ...build,
      ]}
    />
  );
}

function matchesJob(job: Job | Hold, query: string) {
  if (!query) return true;
  const values =
    "reason" in job
      ? [
          job.repository,
          job.name,
          job.actor,
          job.poolId,
          job.runId,
          job.id,
          holdStatus(job).label,
          holdCause(job),
        ]
      : [
          job.label,
          job.repository,
          job.pipelineName,
          job.poolName,
          "queue" in job ? job.queue : null,
          job.buildNumber,
          "failedStep" in job ? job.failedStep : null,
          "runnerName" in job ? job.runnerName : null,
          "waitingReason" in job ? job.waitingReason : null,
          "failureReason" in job ? job.failureReason : null,
        ];
  return values.some(
    (value) => value != null && String(value).toLowerCase().includes(query),
  );
}

function PoolFilter({
  pools,
  selected,
  onChange,
}: {
  pools: JobsResponse["pools"];
  selected: string;
  onChange: (id: string) => void;
}) {
  return (
    <FormField label="Pool" htmlFor="jobs-filter">
      <NativeSelect
        id="jobs-filter"
        value={selected}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">All pools</option>
        {selected && !pools.some((pool) => pool.poolId === selected) && (
          <option value={selected}>Selected pool</option>
        )}
        {pools.map((pool) => (
          <option key={pool.poolId} value={pool.poolId}>
            {pool.poolName}
          </option>
        ))}
      </NativeSelect>
    </FormField>
  );
}

export function retryBuildLabel(
  group: FailedBuildGroup,
  highPriority: boolean,
) {
  const target =
    group.jobs.length === 0
      ? "failed jobs"
      : group.jobs.length === 1
        ? "1 failed job"
        : `all ${group.jobs.length} failed jobs`;
  return `Retry ${target} in ${group.pipelineName} #${group.buildNumber}${highPriority ? " with high priority" : ""}`;
}

function failedColumns(
  controlsDisabled: boolean,
  canRetry: (job: RecentFailedJobView) => boolean,
  executeRetry: (job: RecentFailedJobView, high: boolean) => void,
  executeRetryBuild: (group: FailedBuildGroup, high: boolean) => void,
): DataTableColumn<FailedRow>[] {
  return [
    {
      id: "job",
      header: "Job",
      cell: ({ job }) =>
        "outcome" in job && job.pullUrl ? (
          <JobWithSourceLink job={job} />
        ) : (
          <JobLink job={job} />
        ),
    },
    {
      id: "build",
      header: "Build",
      cell: ({ job }) => {
        const label =
          "outcome" in job
            ? (job.pipelineName ?? "GitHub Actions")
            : `${job.pipelineName} #${job.buildNumber}`;
        return job.repository ? (
          <>
            {label}
            <small>{job.repository}</small>
          </>
        ) : (
          label
        );
      },
    },
    {
      id: "status",
      header: "Status",
      cell: ({ job }) => {
        const { outcome } = "outcome" in job ? job : endedJob(job);
        return (
          <StatusBadge tone={outcome === "canceled" ? "attention" : "critical"}>
            {states[outcome]}
          </StatusBadge>
        );
      },
    },
    {
      id: "pool",
      header: "Pool",
      cell: ({ job }) => <PoolLink job={job} />,
    },
    {
      id: "reason",
      header: "Failure reason",
      cell: ({ job }) => {
        const ended = "outcome" in job ? job : endedJob(job);
        const { reason } = diagnoseJob(ended);
        return (
          <DetailsSheet
            label={reason}
            triggerLabel={`${reason}, failure details for ${job.label}`}
            title={job.label}
            description={reason}
            items={jobEndingItems(ended)}
          />
        );
      },
    },
    {
      id: "finished",
      header: "Finished",
      cellClassName: timeColumn,
      cell: ({ job }) => <LocalTime value={job.finishedAt} />,
    },
    {
      id: "actions",
      header: "Actions",
      cell: ({ job, group }) =>
        "outcome" in job ? (
          <JobActions job={job} />
        ) : (
          <JobActions job={job}>
            <DropdownMenuItem
              disabled={controlsDisabled || !canRetry(job)}
              onSelect={() => void executeRetry(job, false)}
            >
              Retry job
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={controlsDisabled || !canRetry(job)}
              onSelect={() => void executeRetry(job, true)}
            >
              Retry with high priority
            </DropdownMenuItem>
            {group && (
              <>
                <DropdownMenuItem
                  disabled={controlsDisabled || !group.jobs.length}
                  onSelect={() => void executeRetryBuild(group, false)}
                >
                  {retryBuildLabel(group, false)}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={controlsDisabled || !group.jobs.length}
                  onSelect={() => void executeRetryBuild(group, true)}
                >
                  {retryBuildLabel(group, true)}
                </DropdownMenuItem>
              </>
            )}
          </JobActions>
        ),
    },
  ];
}

function liveColumns(
  data: JobsResponse,
  liveActions: (job: LiveJob) => ReactNode,
): DataTableColumn<LiveJob>[] {
  return [
    {
      id: "job",
      header: "Job",
      cell: (job) => <JobWithSourceLink job={job} />,
    },
    { id: "status", header: "Status", cell: liveStatus },
    {
      id: "pool",
      header: "Pool",
      cell: (job) =>
        "reason" in job ? (
          (data.pools.find((pool) => pool.poolId === job.poolId)?.poolName ??
          job.poolId)
        ) : (
          <PoolLink job={job} />
        ),
    },
    {
      id: "details",
      header: "Queue or runner",
      cell: (job) => <LiveDetails job={job} />,
    },
    {
      id: "at",
      header: "Queued or started",
      cellClassName: timeColumn,
      cell: (job) => (
        <LocalTime value={"startedAt" in job ? job.startedAt : job.queuedAt} />
      ),
    },
    {
      id: "time",
      header: "Wait or elapsed",
      align: "right",
      cell: (job) =>
        "startedAt" in job ? (
          <LiveElapsedCell since={job.startedAt} />
        ) : (
          <LiveWaitCell
            queuedAt={job.queuedAt}
            fallbackSeconds={"reason" in job ? null : job.waitSeconds}
          />
        ),
    },
    { id: "actions", header: "Actions", cell: liveActions },
  ];
}

/** The detail view for a running or waiting GitHub job. */
function GitHubDetails({
  job,
  data,
}: {
  job: RunningJobView | WaitingJobView;
  data: JobsResponse;
}) {
  const running = "startedAt" in job;
  return (
    <GitHubJobDetails
      title={job.label}
      status={
        running
          ? { label: "Running", tone: "active" }
          : { label: "Waiting", tone: waitingReasonTone(job.waitingReason) }
      }
      cause={running ? (job.runnerName ?? undefined) : job.waitingReason}
      pullUrl={job.pullUrl}
      url={job.webUrl}
      evidence={[
        { label: "Pool", value: job.poolName ?? job.poolId ?? "—" },
        ...(running
          ? [{ label: "Runner", value: job.runnerName ?? "—" }]
          : [
              { label: "Queue position", value: `#${count(job.position)}` },
              { label: "Policy and priority", value: waitingPolicy(job) },
              { label: "Labels", value: job.agentQueryRules.join(", ") },
            ]),
        ...(job.trigger ? triggerEvidence(job.trigger) : []),
        { label: "Workflow", value: job.pipelineName },
        { label: "Run ID", value: job.buildId },
        { label: "Job ID", value: job.id },
      ]}
      dependents={heldBehind(data.holds ?? [], job.id)}
    />
  );
}

function incompleteQueue(data: JobsResponse, pools: JobsResponse["pools"]) {
  // GitHub-only installations do not need a Buildkite jobs reader.
  return (
    pools.some((pool) => pool.sharedQueueIncomplete) ||
    (data.queueReadable === false &&
      pools.some((pool) => pool.awaitingApproval === undefined))
  );
}

export function JobsPanel({
  data: input,
  session,
  selectedPoolId = "",
  view = "live",
  fixedPool = false,
  partial = false,
  onSelectPool,
  onMutated,
}: {
  data: JobsResponse | Pick<JobsResponse, "access" | "generatedAt">;
  session: JobsSession | null;
  selectedPoolId?: string;
  view?: "live" | "failed";
  fixedPool?: boolean;
  partial?: boolean;
  onSelectPool?: (poolId: string) => void;
  onMutated?: () => void;
}) {
  const data = "pools" in input ? input : undefined;
  const [search, setSearch] = useState("");
  const [localPoolFilter, setLocalPoolFilter] = useState(selectedPoolId);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    message: string;
    tone?: "error" | "warning";
  } | null>(null);
  const [confirmation, setConfirmation] = useState<PendingConfirmation | null>(
    null,
  );

  const activePoolId =
    fixedPool || onSelectPool ? selectedPoolId : localPoolFilter;
  const setPoolFilter = (next: string) => {
    if (onSelectPool) onSelectPool(next);
    else setLocalPoolFilter(next);
  };

  const scoped = useMemo(
    () =>
      data
        ? filterJobsByPool(data, activePoolId)
        : { running: [], waiting: [], holds: [], recentFailed: [], pools: [] },
    [data, activePoolId],
  );
  const failedGroups = useMemo(
    () => groupFailedJobsByBuild(scoped.recentFailed),
    [scoped.recentFailed],
  );

  const oldestWaitingSeconds = useMemo(() => {
    let oldest: number | null = null;
    for (const job of scoped.waiting) {
      if (job.waitSeconds !== null) {
        oldest =
          oldest === null ? job.waitSeconds : Math.max(oldest, job.waitSeconds);
      }
    }
    return oldest;
  }, [scoped.waiting]);

  const queueSize = useMemo(
    () => waitingQueueSizes(scoped.waiting),
    [scoped.waiting],
  );

  async function runAction(key: string, task: () => Promise<void>) {
    setBusyKey(key);
    setFeedback(null);
    try {
      await task();
    } catch {
      setFeedback({
        message: "MagicKites didn't respond. Try that action again.",
        tone: "error",
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function executeCancel(job: {
    id: string;
    pipelineSlug: string;
    buildNumber: number;
    poolId: string | null;
    graphqlId?: string | null;
    label: string;
  }) {
    if (!session) return;
    await runAction(`cancel:${job.id}`, async () => {
      const res = await send(
        "/v1/jobs/cancel",
        sessionForSend(session),
        "POST",
        {
          jobId: job.id,
          pipelineSlug: job.pipelineSlug,
          buildNumber: job.buildNumber,
          poolId: job.poolId,
          graphqlId: job.graphqlId ?? null,
          label: job.label,
        },
      );
      if (!res.ok) {
        setFeedback({ message: await failure(res), tone: "error" });
        return;
      }
      setFeedback({ message: `Canceled job ${job.label}.` });
      onMutated?.();
    });
  }

  async function executeCancelAndReplace(job: RunningJobView) {
    if (!session || !job.poolId || !job.runnerId) return;
    await runAction(`replace:${job.id}`, async () => {
      const res = await send(
        "/v1/jobs/cancel-and-replace",
        sessionForSend(session),
        "POST",
        {
          jobId: job.id,
          pipelineSlug: job.pipelineSlug,
          buildNumber: job.buildNumber,
          poolId: job.poolId,
          runnerId: job.runnerId,
          graphqlId: job.graphqlId,
          label: job.label,
        },
      );
      if (!res.ok) {
        setFeedback({ message: await failure(res), tone: "error" });
        return;
      }
      setFeedback({
        message: `Canceled ${job.label} and started runner replacement for ${job.runnerName ?? job.runnerId}.`,
      });
      onMutated?.();
    });
  }

  async function executeStartRunner(pool: PoolQueueSummaryView) {
    if (!session) return;
    await runAction(`start:${pool.poolId}`, async () => {
      const res = await send(
        "/v1/jobs/start-runner",
        sessionForSend(session),
        "POST",
        { poolId: pool.poolId },
      );
      if (!res.ok) {
        setFeedback({ message: await failure(res), tone: "error" });
        return;
      }
      setFeedback({ message: `Starting a runner in ${pool.poolName}.` });
      onMutated?.();
    });
  }

  async function executeToggleIntake(
    pool: PoolQueueSummaryView,
    paused: boolean,
  ) {
    if (!session) return;
    await runAction(`intake:${pool.poolId}`, async () => {
      const res = await send(
        "/v1/jobs/intake",
        sessionForSend(session),
        "POST",
        { poolId: pool.poolId, paused },
      );
      if (!res.ok) {
        setFeedback({ message: await failure(res), tone: "error" });
        return;
      }
      setFeedback({
        message: paused
          ? `Requested an intake pause for ${pool.poolName}.`
          : `Requested intake resumption for ${pool.poolName}.`,
      });
      onMutated?.();
    });
  }

  async function executeSetWaitThreshold(
    pool: PoolQueueSummaryView,
    thresholdSeconds: number,
  ) {
    if (!session) return;
    await runAction(`threshold:${pool.poolId}`, async () => {
      const res = await send(
        "/v1/jobs/wait-threshold",
        sessionForSend(session),
        "POST",
        {
          poolId: pool.poolId,
          thresholdSeconds,
        },
      );
      if (!res.ok) {
        setFeedback({ message: await failure(res), tone: "error" });
        return;
      }
      setFeedback({
        message: `Updated oldest-wait alert threshold for ${pool.poolName} to ${formatWaitSeconds(thresholdSeconds)}.`,
      });
      onMutated?.();
    });
  }

  async function executeReorder(
    job: WaitingJobView,
    direction: "up" | "down" | "top",
    allowFallback = false,
  ) {
    if (!session) return;
    await runAction(`reorder:${job.id}`, async () => {
      const res = await send(
        "/v1/jobs/reorder",
        sessionForSend(session),
        "POST",
        job.receiptId
          ? {
              receiptId: job.receiptId,
              poolId: job.poolId,
              direction,
            }
          : {
              jobId: job.id,
              pipelineSlug: job.pipelineSlug,
              buildNumber: job.buildNumber,
              poolId: job.poolId,
              graphqlId: job.graphqlId,
              label: job.label,
              direction,
              allowFallback,
            },
      );
      const outcome = await readReorderResponse(res);
      if (outcome.kind === "requires-fallback") {
        setConfirmation({
          title: "Cancel and requeue to change queue order?",
          description: `${outcome.message ?? "Buildkite cannot change the priority of an already-queued job in place."} Moving "${job.label}" from #${outcome.oldPosition ?? job.position} to #${outcome.newPosition ?? 1} will cancel the waiting job and requeue it with the new priority.`,
          confirmLabel: "Cancel and requeue",
          tone: "danger",
          execute: () => executeReorder(job, direction, true),
        });
        return;
      }
      if (outcome.kind === "error") {
        setFeedback({ message: outcome.message, tone: "error" });
        if (outcome.canceled) onMutated?.();
        return;
      }
      setFeedback({
        message: outcome.fallbackUsed
          ? `Canceled and requeued "${job.label}" from #${outcome.oldPosition ?? job.position} to #${outcome.newPosition ?? 1}.`
          : `Moved "${job.label}" from #${outcome.oldPosition ?? job.position} to #${outcome.newPosition ?? job.position}.`,
      });
      onMutated?.();
    });
  }

  async function executeRetry(job: RecentFailedJobView, highPriority: boolean) {
    if (!session) return;
    await runAction(
      `retry:${job.id}:${highPriority ? "high" : "normal"}`,
      async () => {
        const res = await send(
          "/v1/jobs/retry",
          sessionForSend(session),
          "POST",
          {
            jobId: job.id,
            pipelineSlug: job.pipelineSlug,
            buildNumber: job.buildNumber,
            poolId: job.poolId,
            label: job.label,
            failureReason: job.failureReason,
            highPriority,
          },
        );
        if (!res.ok) {
          setFeedback({ message: await failure(res), tone: "error" });
          return;
        }
        setFeedback({
          message: highPriority
            ? `Retried "${job.label}" with high priority.`
            : `Retried "${job.label}".`,
        });
        onMutated?.();
      },
    );
  }

  async function executeRetryBuild(
    group: {
      pipelineSlug: string;
      pipelineName: string;
      buildNumber: number;
      poolId: string | null;
      jobs: RecentFailedJobView[];
    },
    highPriority: boolean,
  ) {
    if (!session) return;
    await runAction(
      `retry-build:${group.pipelineSlug}:${group.buildNumber}:${highPriority ? "high" : "normal"}`,
      async () => {
        const res = await send(
          "/v1/jobs/retry-build",
          sessionForSend(session),
          "POST",
          {
            pipelineSlug: group.pipelineSlug,
            buildNumber: group.buildNumber,
            poolId: group.poolId,
            jobIds: group.jobs.map((j) => j.id),
            highPriority,
          },
        );
        if (!res.ok) {
          setFeedback({ message: await failure(res), tone: "error" });
          return;
        }
        const body = (await res.json().catch(() => null)) as {
          retried?: unknown[];
        } | null;
        const n = body?.retried?.length ?? group.jobs.length;
        setFeedback({
          message: `Retried ${n} failed ${n === 1 ? "job" : "jobs"} in ${group.pipelineName} #${group.buildNumber}${highPriority ? " with high priority" : ""}.`,
        });
        onMutated?.();
      },
    );
  }

  function requestCancelRunning(job: RunningJobView) {
    setConfirmation({
      title: `Cancel running job "${job.label}"?`,
      description: `This stops ${job.pipelineName} #${job.buildNumber}${job.runnerName ? ` on runner ${job.runnerName}` : ""} in Buildkite.`,
      confirmLabel: "Cancel job",
      tone: "danger",
      execute: () => executeCancel(job),
    });
  }

  function requestCancelAndReplace(job: RunningJobView) {
    setConfirmation({
      title: `Cancel job and replace runner ${job.runnerName ?? ""}?`,
      description: `This cancels "${job.label}" in Buildkite and starts replacing runner ${job.runnerName ?? job.runnerId ?? ""} with a fresh runner.`,
      confirmLabel: "Cancel & replace runner",
      tone: "danger",
      execute: () => executeCancelAndReplace(job),
    });
  }

  function requestCancelWaiting(job: WaitingJobView) {
    setConfirmation({
      title: `Cancel waiting job "${job.label}"?`,
      description: `This cancels ${job.pipelineName} #${job.buildNumber} before a runner picks it up.`,
      confirmLabel: "Cancel waiting job",
      tone: "danger",
      execute: () => executeCancel(job),
    });
  }

  async function executeDismiss(job: Hold) {
    if (!session) return;
    await runAction(`dismiss:${job.id}`, async () => {
      const res = await send(
        "/v1/jobs/github-policy",
        sessionForSend(session),
        "POST",
        {
          id: job.id,
          poolId: job.poolId,
          receipt: job.receipt,
          revision: job.revision,
          action: "dismiss",
        },
      );
      if (!res.ok) {
        setFeedback({
          message:
            res.status === 409
              ? `Job #${job.id} changed. Check its current status.`
              : await failure(res),
          tone: "error",
        });
        return;
      }
      setFeedback({ message: `Dismissed GitHub job #${job.id}.` });
      onMutated?.();
    });
  }

  function requestDismiss(job: Hold) {
    setConfirmation({
      title: `Dismiss GitHub job #${job.id}?`,
      description:
        "MagicKites will never give this job a runner. GitHub keeps it queued, and it can still hold matching jobs, until you cancel the run in GitHub.",
      confirmLabel: "Dismiss job",
      tone: "danger",
      execute: () => executeDismiss(job),
    });
  }

  const selectedPool = activePoolId ? scoped.pools[0] : undefined;
  const query = search.trim().toLowerCase();
  const approvalsHref = dashboardHref({
    section: "jobs",
    view: "approvals",
    ...(activePoolId ? { poolId: activePoolId } : {}),
  });
  const running = scoped.running.filter((job) => matchesJob(job, query));
  const waiting = scoped.waiting.filter((job) => matchesJob(job, query));
  const holds = scoped.holds.filter((job) => matchesJob(job, query));
  const live: LiveJob[] = [...running, ...waiting, ...holds];
  function canRetry(job: RecentFailedJobView) {
    return job.retryEligible && canManage(job);
  }
  const failed: FailedRow[] = failedGroups.flatMap((group) => {
    // A build can span pools. Its first row may no longer have a retry route.
    const retry = {
      ...group,
      poolId: activePoolId || null,
      jobs: group.jobs.filter(canRetry),
    };
    return group.jobs
      .filter((job) => matchesJob(job, query))
      .map((job, index) => ({ job, group: index === 0 ? retry : null }));
  });
  const github = selectedPool
    ? selectedPool.awaitingApproval !== undefined
    : data?.githubPolicy;
  // History can outlive a routing change and does not require a live queue.
  const includeGitHub = view === "failed";
  const githubFilters = {
    source: "github",
    state: "unsuccessful",
    ...(activePoolId ? { pool: activePoolId } : {}),
  };
  const history = useJobHistoryPage(
    includeGitHub
      ? new URLSearchParams({
          ...githubFilters,
          from: new Date(input.generatedAt - 6 * 86_400_000)
            .toISOString()
            .slice(0, 10),
        }).toString()
      : "",
    input.access,
    includeGitHub,
    jobsRefreshMs,
  );
  if (includeGitHub && history.data) {
    const names = new Map(
      scoped.pools.map((pool) => [pool.poolId, pool.poolName]),
    );
    for (const row of history.data.jobs) {
      if (row.source !== "github") continue;
      const job: GitHubFailure = {
        ...row,
        source: row.source,
        label: row.label ?? "GitHub job",
        poolName: names.get(row.poolId) ?? null,
      };
      if (matchesJob(job, query)) failed.push({ job, group: null });
    }
  }
  const controlsDisabled = busyKey !== null;
  function canManage(job: Job) {
    return (
      !!data?.writesEnabled &&
      job.poolId !== null &&
      canManagePoolJobs(session, job.poolId, "pause-agent")
    );
  }
  function liveActions(job: LiveJob) {
    if (!data) return null;
    if ("reason" in job) {
      const canDismiss =
        data.writesEnabled &&
        job.rejectedAt == null &&
        canManagePoolJobs(session, job.poolId, "approve-github-job");
      return (
        <div className="flex flex-wrap gap-2">
          {job.reason === "needs-approval" && (
            <Button size="sm" asChild>
              <a href={approvalsHref}>Review</a>
            </Button>
          )}
          <GitHubJobDetails
            {...holdDetails(
              job,
              data.holds,
              canDismiss ? (
                <SheetClose asChild>
                  <Button
                    variant="destructive"
                    disabled={controlsDisabled}
                    onClick={() => requestDismiss(job)}
                  >
                    Dismiss job
                  </Button>
                </SheetClose>
              ) : undefined,
            )}
          />
        </div>
      );
    }
    const details =
      job.source === "github" ? <GitHubDetails job={job} data={data} /> : null;
    const canCancel = canManage(job);
    if ("startedAt" in job) {
      const canReplace =
        data.writesEnabled &&
        data.missingRetirementChecks.length === 0 &&
        !!job.poolId &&
        !!job.runnerId &&
        canManagePoolJobs(session, job.poolId, "replace-runner");
      return (
        <div className="flex flex-wrap gap-2">
          <JobActions job={job}>
            {job.source !== "github" && (
              <>
                <DropdownMenuItem
                  variant="destructive"
                  disabled={!canCancel || controlsDisabled}
                  onSelect={() => requestCancelRunning(job)}
                >
                  Cancel job
                </DropdownMenuItem>
                <DropdownMenuItem
                  variant="destructive"
                  disabled={!canReplace || controlsDisabled}
                  onSelect={() => requestCancelAndReplace(job)}
                >
                  Cancel and replace runner
                </DropdownMenuItem>
              </>
            )}
          </JobActions>
          {details}
        </div>
      );
    }
    const moves = reorderAvailability(
      job,
      session,
      data.writesEnabled,
      queueSize(job),
    );
    return (
      <div className="flex flex-wrap gap-2">
        <JobActions job={job}>
          {(["top", "up", "down"] as const).map((direction) => (
            <DropdownMenuItem
              key={direction}
              disabled={controlsDisabled || !moves[direction]}
              onSelect={() => void executeReorder(job, direction)}
            >
              {
                { top: "Move to top", up: "Move up", down: "Move down" }[
                  direction
                ]
              }
            </DropdownMenuItem>
          ))}
          {job.source !== "github" && (
            <DropdownMenuItem
              variant="destructive"
              disabled={!canCancel || controlsDisabled}
              onSelect={() => requestCancelWaiting(job)}
            >
              Cancel waiting job
            </DropdownMenuItem>
          )}
        </JobActions>
        {details}
      </div>
    );
  }
  const incomplete = !data || partial || incompleteQueue(data, scoped.pools);
  const awaiting = scoped.pools.reduce(
    (total, entry) => total + (entry.awaitingApproval ?? 0),
    0,
  );
  const historyFailed = history.data === null || history.isError;
  const historyNotice = !includeGitHub
    ? undefined
    : historyFailed
      ? {
          tone: "error" as const,
          message:
            history.data === null
              ? historyAccessChanged
              : history.data
                ? "Couldn’t refresh GitHub failures. Showing the last update."
                : "Couldn’t load recent GitHub failures.",
          actionLabel: "Retry",
          onAction: () => void history.refetch(),
        }
      : !history.data
        ? { message: "Loading recent GitHub failures…" }
        : undefined;
  const emptyMessage = query
    ? "No jobs match this search."
    : view === "failed"
      ? "No recent failures or cancellations."
      : "No jobs in this queue.";
  const empty = {
    message:
      incomplete && !query
        ? "No matching jobs in the known results."
        : emptyMessage,
  };
  return (
    <>
      <fieldset
        className="m-0 flex min-w-0 flex-wrap items-end gap-3 border-0 p-0"
        aria-label="Job filters"
      >
        {!fixedPool && (
          <PoolFilter
            pools={data?.pools ?? []}
            selected={activePoolId}
            onChange={setPoolFilter}
          />
        )}
        <FormField
          label="Search"
          htmlFor="jobs-search"
          className="w-72 max-w-full"
        >
          <Input
            type="search"
            id="jobs-search"
            placeholder="Job, pipeline or repository"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </FormField>
        {includeGitHub && (
          <TooltipHint text="This table includes the latest 100 GitHub failures, timeouts and cancellations over seven UTC days. Open history for older jobs.">
            <Button asChild size="sm">
              <a href={jobHistoryHref(new URLSearchParams(githubFilters))}>
                GitHub failure history
              </a>
            </Button>
          </TooltipHint>
        )}
        {view === "live" && data && selectedPool && (
          <QueueControls
            pool={selectedPool}
            session={session}
            writesEnabled={data.writesEnabled}
            busyKey={busyKey}
            onStartRunner={executeStartRunner}
            onToggleIntake={executeToggleIntake}
            onSetWaitThreshold={executeSetWaitThreshold}
          />
        )}
        {view === "live" && awaiting > 0 && (
          <Button asChild size="sm">
            <a href={approvalsHref}>{count(awaiting)} awaiting approval</a>
          </Button>
        )}
        {data && !data.writesEnabled && (
          <StatusBadge tone="attention" title={shellLabels.writesOffTooltip}>
            {shellLabels.writesOff}
          </StatusBadge>
        )}
      </fieldset>
      {view === "live" && selectedPool?.intakeResumePending && (
        <Alert tone="attention">
          Intake resume pending. Some Buildkite agents may stay paused until
          MagicKites verifies their holds or the holds expire.
        </Alert>
      )}
      {view === "live" && selectedPool?.buildkiteHoldUntil !== undefined && (
        <Alert tone="attention">
          {selectedPool.buildkiteHoldUntil === null
            ? "Intake pause requested. Buildkite holds are unconfirmed. Agents may take jobs."
            : `The earliest Buildkite hold expires at ${numericDateTime.format(selectedPool.buildkiteHoldUntil)}. Agents may take jobs before MagicKites can pause them again.`}
        </Alert>
      )}
      {feedback && (
        <Alert tone={feedback.tone === "error" ? "critical" : "info"}>
          {feedback.message}
        </Alert>
      )}
      {confirmation && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setConfirmation(null);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{confirmation.title}</DialogTitle>
              <DialogDescription>{confirmation.description}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                disabled={controlsDisabled}
                onClick={() => setConfirmation(null)}
              >
                Keep as is
              </Button>
              <Button
                variant={
                  confirmation.tone === "danger" ? "destructive" : "default"
                }
                disabled={controlsDisabled}
                onClick={() => {
                  setConfirmation(null);
                  void confirmation.execute();
                }}
              >
                {confirmation.confirmLabel}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {view === "failed" ? (
        <DataTable
          caption="Failed and canceled jobs"
          rows={failed.toSorted(
            (a, b) => (b.job.finishedAt ?? 0) - (a.job.finishedAt ?? 0),
          )}
          rowKey={({ job }) => job.id}
          empty={historyNotice ?? empty}
          unavailableNote={
            !historyFailed &&
            !incomplete &&
            failed.some(({ job }) => job.finishedAt === null)
              ? { message: "Buildkite didn’t report when some jobs finished." }
              : historyNotice
          }
          columns={failedColumns(
            controlsDisabled,
            canRetry,
            executeRetry,
            executeRetryBuild,
          )}
        />
      ) : data ? (
        <>
          <StatCardGrid>
            <StatCard
              label="Running"
              value={
                incomplete && !scoped.running.length
                  ? "—"
                  : count(scoped.running.length)
              }
              detail={incomplete ? "Known jobs only" : null}
            />
            <StatCard
              label="Waiting"
              value={
                incomplete && !scoped.waiting.length
                  ? "—"
                  : count(scoped.waiting.length)
              }
              detail={incomplete ? "Known jobs only" : null}
            />
            <StatCard
              label="Oldest wait"
              value={formatWaitSeconds(oldestWaitingSeconds)}
              detail={
                oldestWaitingSeconds === null
                  ? scoped.waiting.length
                    ? "No queue time reported"
                    : incomplete
                      ? "No known waiting jobs"
                      : "No waiting jobs"
                  : null
              }
              tone={
                scoped.pools.some((pool) => pool.waitThresholdExceeded)
                  ? "attention"
                  : "default"
              }
            />
            {github && (
              <StatCard
                label="Held"
                value={count(scoped.holds.length)}
                detail={
                  awaiting ? `${count(awaiting)} awaiting approval` : null
                }
                help="GitHub jobs the pool's fork policy or queue checks withhold."
                tone={scoped.holds.length ? "attention" : "default"}
              />
            )}
          </StatCardGrid>
          <DataTable
            caption="Live jobs"
            rows={live}
            rowKey={(job) =>
              "reason" in job
                ? "held-" + job.id
                : (job.source ?? "buildkite") + "-" + job.id
            }
            empty={empty}
            unavailableNote={
              !incomplete &&
              live.some(
                (job) =>
                  ("startedAt" in job ? job.startedAt : job.queuedAt) === null,
              )
                ? { message: "Some job times weren’t reported." }
                : undefined
            }
            columns={liveColumns(data, liveActions)}
          />
        </>
      ) : null}
    </>
  );
}

type PanelRoot = { render(node: ReactNode): void };

// The manager includes a safe, operator-facing message for live job failures.
// Keep a single short cause and next step when this poll also feeds Pools.
function queueFailureCause(error: Error) {
  if (!(error instanceof ManagerRequestError))
    return "Queue request failed. Check your connection or retry.";
  const message = error.reason;
  if (message?.includes("GraphQL access"))
    return "Buildkite denied access. Enable GraphQL on the manager token.";
  if (message?.includes("rejected"))
    return "Buildkite rejected the API token. Replace it.";
  if (message?.includes("organization"))
    return "Buildkite denied organization access. Check the manager token.";
  if (message?.includes("quota"))
    return "Buildkite rate limit reached. Retrying after reset.";
  if (message?.includes("Buildkite")) {
    if (message.includes("didn't respond"))
      return "Buildkite didn't respond (timeout or network error). Retrying.";
    // Only an error status names the cause. An unreadable body can arrive with 200.
    const status = Number(/HTTP (\d{3})/.exec(message)?.[1]);
    if (message.includes("temporarily unavailable") || status >= 400)
      return status >= 400
        ? `Buildkite returned HTTP ${status}. Retrying.`
        : "Buildkite was temporarily unavailable. Retrying.";
    return "Buildkite returned jobs MagicKites couldn't read. Retrying.";
  }
  if (error.kind === "timeout") return "The jobs request timed out. Retrying.";
  if (error.kind === "network")
    return "Network error while loading jobs. Check your connection.";
  if (error.kind === "http" && error.status)
    return `Jobs request failed with HTTP ${error.status}. Retrying.`;
  return "Queue request failed. Check your connection or retry.";
}

/** Access problems need an operator change, so even one failure is shown. */
function needsAccessChange(error: Error) {
  const message =
    error instanceof ManagerRequestError ? (error.reason ?? "") : "";
  return /GraphQL access|rejected|organization/.test(message);
}

function queueFailure(error: Error, lastSuccessAt: number | null) {
  return `${queueFailureCause(error)} ${
    lastSuccessAt
      ? `Last successful update ${timeWithSeconds.format(lastSuccessAt)}.`
      : "No successful update yet."
  }`;
}

const jobsQueryKey = ["manager-panel", "/v1/jobs"] as const;
const jobsRefreshMs = 10_000;

export function createJobs(
  container: HTMLElement,
  options?: {
    createContainerRoot?: (container: HTMLElement) => PanelRoot;
    onMutated?: () => void;
    onSelectPool?: (poolId: string) => void;
    runners?: RunnerLookup;
    hasGitHubPools?: () => boolean;
    onData?: (data: JobsResponse | undefined, error?: string) => void;
  },
) {
  const root = (options?.createContainerRoot ?? createRoot)(container);
  let visible = false;
  let active = false;
  let currentSession: (JobsSession & JobsResponse["access"]) | null = null;
  let view: "failed" | "approvals" | undefined;
  let historyQuery: string | undefined;
  let build: BuildRef | undefined;
  let selectedPoolId = "";
  let lastData: JobsResponse | undefined;
  let lastStatus = "";
  // A single failed poll that the next poll may fix shows no warning.
  let failuresSinceSuccess = 0;
  let countedErrorAt = 0;

  const queryOptions = () => ({
    queryKey: jobsQueryKey,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const response = await fetchResponse("/v1/jobs", signal).catch(
        (error: unknown) => {
          throw classifyTransportError(error, "/v1/jobs", signal);
        },
      );
      if (!response.ok) {
        const body = (await response
          .json()
          .catch(() => null)) as FailureBody | null;
        throw new ManagerRequestError(
          "http",
          "/v1/jobs",
          response.status,
          typeof body?.message === "string" ? body.message : undefined,
        );
      }
      return (await response.json()) as JobsResponse;
    },
    staleTime: 5_000,
    enabled: active,
    refetchInterval: active ? jobsRefreshMs : (false as const),
  });

  const observer = new QueryObserver<JobsResponse>(queries, queryOptions());
  let unsubscribe: (() => void) | undefined;

  function draw() {
    if (!visible || !currentSession) return;
    const session = currentSession;
    const data =
      lastData && sameJobsAccess(lastData.access, session)
        ? lastData
        : undefined;
    const github =
      data?.githubPolicy ||
      data?.pools.some((pool) => pool.awaitingApproval !== undefined) ||
      options?.hasGitHubPools?.();
    const poolId =
      historyQuery !== undefined
        ? (new URLSearchParams(historyQuery).get("pool") ?? "")
        : selectedPoolId;
    const scope = poolId ? { poolId } : {};
    const tabs = [
      {
        id: "live",
        label: "Jobs",
        href: dashboardHref({ section: "jobs", ...scope }),
      },
      {
        id: "failed",
        label: "Failed & canceled",
        href: dashboardHref({ section: "jobs", view: "failed", ...scope }),
      },
      {
        id: "history",
        label: "History",
        href: jobHistoryHref(
          new URLSearchParams(
            historyQuery ??
              (build
                ? { build: build.id, source: build.source }
                : poolId
                  ? { pool: poolId }
                  : {}),
          ),
        ),
      },
      ...(github
        ? [
            {
              id: "approvals",
              label: "Approvals",
              href: dashboardHref({
                section: "jobs",
                view: "approvals",
                ...scope,
              }),
            },
          ]
        : []),
      ...(build
        ? [
            {
              id: "build",
              label: "Build detail",
              href: buildHref(build.source, build.id),
            },
          ]
        : []),
    ];
    const activeTab = build
      ? "build"
      : historyQuery !== undefined
        ? "history"
        : view === "approvals" && !github
          ? "live"
          : (view ?? "live");
    const hrefFor = (id: string) =>
      tabs.find((tab) => tab.id === id)?.href ?? "#/jobs";
    const subNav = (
      <TabBar
        tabs={tabs}
        activeTab={activeTab}
        hrefFor={hrefFor}
        idPrefix="jobs"
        ariaLabel="Jobs pages"
        panelIdFor={() => "jobs-content"}
        onSelectTab={(id) => {
          window.location.hash = hrefFor(id);
        }}
      />
    );
    const selectPool = (id: string) => {
      selectedPoolId = id;
      options?.onSelectPool?.(id);
      draw();
    };
    const failureMessage =
      lastStatus ||
      (lastData && !data
        ? "Job access changed. Refresh to reload your pools."
        : data &&
            incompleteQueue(data, filterJobsByPool(data, selectedPoolId).pools)
          ? "Buildkite jobs aren’t configured. Check the manager token."
          : "");
    const notice = failureMessage ? (
      <UnavailableState
        message={failureMessage}
        action={
          <>
            {isInstallationAdmin(session) && (
              <Button asChild>
                <a href="#/settings/api-usage">API usage</a>
              </Button>
            )}
            <Button onClick={() => void observer.refetch()}>Retry</Button>
          </>
        }
      />
    ) : null;
    const key = JSON.stringify([
      session.githubUserId,
      session.pools,
      activeTab,
      build,
      historyQuery,
    ]);
    if (build) {
      root.render(
        <BuildView
          key={key}
          subNav={subNav}
          notice={notice}
          build={build}
          access={session}
          runners={options?.runners}
          snapshot={lastStatus ? undefined : data}
        />,
      );
      return;
    }
    if (historyQuery !== undefined) {
      root.render(
        <JobHistory
          key={key}
          subNav={subNav}
          query={historyQuery}
          access={session}
          pools={data?.pools ?? []}
        />,
      );
      return;
    }
    root.render(
      <PageShell
        header={
          <PageHeader
            as="h2"
            title={tabs.find((tab) => tab.id === activeTab)?.label ?? "Jobs"}
            status={
              activeTab === "approvals" ? (
                <InfoTip text={jobsLabels.approvalsHelp} />
              ) : undefined
            }
          />
        }
        subNav={subNav}
      >
        <div
          id="jobs-content"
          role="tabpanel"
          aria-labelledby={"jobs-tab-" + activeTab}
          className="grid min-w-0 gap-4"
        >
          {activeTab === "approvals" ? (
            <>
              {data && (
                <PoolFilter
                  pools={data.pools.filter(
                    (pool) => pool.awaitingApproval !== undefined,
                  )}
                  selected={selectedPoolId}
                  onChange={selectPool}
                />
              )}
              <GitHubHolds
                key={key + selectedPoolId}
                session={session}
                poolId={selectedPoolId}
                onDecision={() => void observer.refetch()}
              />
            </>
          ) : (
            <>
              {notice}
              {!data && !notice && <EmptyState message="Loading jobs…" />}
              {(data || activeTab === "failed") && (
                <JobsPanel
                  key={key}
                  session={session}
                  data={data ?? { access: session, generatedAt: Date.now() }}
                  view={activeTab === "failed" ? "failed" : "live"}
                  selectedPoolId={selectedPoolId}
                  onSelectPool={selectPool}
                  partial={!!failureMessage}
                  onMutated={() => {
                    void observer.refetch();
                    options?.onMutated?.();
                  }}
                />
              )}
              {activeTab === "live" &&
                !selectedPoolId &&
                isInstallationAdmin(session) && (
                  <UnroutedSection
                    key={session.githubUserId}
                    viewer={session.githubUserId}
                  />
                )}
            </>
          )}
        </div>
      </PageShell>,
    );
  }

  function update(result: ReturnType<typeof observer.getCurrentResult>) {
    const { data, error, errorUpdatedAt, dataUpdatedAt } = result;
    if (!error) failuresSinceSuccess = 0;
    else if (errorUpdatedAt !== countedErrorAt) {
      countedErrorAt = errorUpdatedAt;
      failuresSinceSuccess += 1;
    }
    const transient =
      error &&
      data !== undefined &&
      failuresSinceSuccess < 2 &&
      !needsAccessChange(error);
    lastData = data;
    lastStatus =
      error && !transient
        ? queueFailure(error, data ? dataUpdatedAt : null)
        : "";
    if (data || error) {
      const scoped =
        data && currentSession && sameJobsAccess(data.access, currentSession);
      options?.onData?.(
        scoped && !lastStatus ? data : undefined,
        lastStatus || undefined,
      );
    }
    draw();
  }

  function activate() {
    if (active) return;
    active = true;
    observer.setOptions(queryOptions());
    unsubscribe = observer.subscribe(update);
    update(observer.getCurrentResult());
  }

  return {
    activate,
    setSession(session: (JobsSession & JobsResponse["access"]) | null) {
      const changed =
        currentSession &&
        (!session || !sameJobsAccess(currentSession, session));
      currentSession = session;
      if (changed) {
        lastData = undefined;
        lastStatus = "";
        failuresSinceSuccess = 0;
        options?.onData?.(undefined);
        root.render(null);
        if (session && active) void observer.refetch();
      }
      if (visible) draw();
    },
    setRoute(route: Extract<DashboardRoute, { section: "jobs" }>) {
      const poolId = route.poolId ?? "";
      if (
        view === route.view &&
        selectedPoolId === poolId &&
        historyQuery === route.historyQuery &&
        build?.source === route.build?.source &&
        build?.id === route.build?.id
      )
        return;
      view = route.view;
      build = route.build;
      historyQuery = route.historyQuery;
      selectedPoolId = poolId;
      if (visible) draw();
    },
    setVisible(next: boolean) {
      if (visible === next && container.hidden === !next) return;
      visible = next;
      container.hidden = !next;
      if (next) {
        activate();
        draw();
      } else {
        root.render(null);
      }
    },
    refresh() {
      if (active) void observer.refetch();
    },
    getData() {
      return !lastStatus &&
        currentSession &&
        lastData &&
        sameJobsAccess(lastData.access, currentSession)
        ? lastData
        : undefined;
    },
    hide() {
      unsubscribe?.();
      unsubscribe = undefined;
      active = false;
      visible = false;
      container.hidden = true;
      lastData = undefined;
      lastStatus = "";
      failuresSinceSuccess = 0;
      observer.setOptions(queryOptions());
      options?.onData?.(undefined);
      root.render(null);
    },
  };
}

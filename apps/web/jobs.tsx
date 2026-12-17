import { QueryObserver } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { shellLabels } from "./dashboard-labels.ts";
import { UnroutedSection } from "./github-app.tsx";
import { GitHubHolds } from "./github-holds.tsx";
import { JobHistory, jobHistoryHref } from "./job-history.tsx";
import { BuildView, type RunnerLookup } from "./build-view.tsx";
import {
  buildHref,
  dashboardHref,
  type BuildRef,
  type DashboardRoute,
} from "./dashboard-navigation.ts";
import { bytes, count, formatDuration } from "./fleet-model.ts";
import {
  Badge,
  formatUsage,
  LocalTime,
  useSecondClock,
} from "./fleet-view.tsx";
import {
  canManagePoolJobs,
  filterJobsByPool,
  formatWaitSeconds,
  groupFailedJobsByBuild,
  safeExternalJobUrl,
  waitingReasonTone,
  type JobsResponse,
  type JobsSession,
  type PoolQueueSummaryView,
  type RecentFailedJobView,
  type RunningJobView,
  type WaitingJobView,
} from "./jobs-model.ts";
import { fetchResponse, ManagerRequestError, queries } from "./queries.ts";
import {
  failure,
  formatFailure,
  isInstallationAdmin,
  send,
  type FailureBody,
} from "./settings.ts";
import { Card, CardTitle } from "./ui/card.tsx";
import { ActionButton, IconButton } from "./ui/icon-button.tsx";
import { MissingDash } from "./ui/info-tip.tsx";
import { OverflowMenu } from "./ui/overflow-menu.tsx";

function LiveElapsedCell({ since }: { since: number | null }) {
  const now = useSecondClock();
  if (since === null) return <span>—</span>;
  return (
    <span className="elapsed-time" title={new Date(since).toLocaleString()}>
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
      className="elapsed-time"
      title={queuedAt ? new Date(queuedAt).toLocaleString() : undefined}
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

function ConfirmationBanner({
  confirmation,
  busy,
  onCancel,
  onConfirm,
}: {
  confirmation: PendingConfirmation;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      className="jobs-confirm-dialog"
      role="alertdialog"
      aria-labelledby="jobs-confirm-title"
      aria-describedby="jobs-confirm-desc"
    >
      <div className="jobs-confirm-body">
        <h3 id="jobs-confirm-title">{confirmation.title}</h3>
        <p id="jobs-confirm-desc">{confirmation.description}</p>
      </div>
      <div className="jobs-confirm-actions">
        <ActionButton
          icon="close"
          variant="outline"
          disabled={busy}
          onClick={onCancel}
        >
          Keep as is
        </ActionButton>
        <ActionButton
          icon={confirmation.tone === "danger" ? "cancel" : "check"}
          variant={confirmation.tone === "danger" ? "destructive" : "default"}
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? "Working…" : confirmation.confirmLabel}
        </ActionButton>
      </div>
    </div>
  );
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

function PoolQueueCard({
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
  const canPause =
    writesEnabled &&
    canManagePoolJobs(
      session,
      pool.poolId,
      pool.intakePaused ? "resume-agent" : "pause-agent",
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
  const intakeLabel = pool.intakePaused
    ? `Resume intake for ${pool.poolName}`
    : `Pause intake for ${pool.poolName}`;
  const hasCurrentChoice = waitThresholdChoices.some(
    (c) => c.seconds === pool.oldestWaitAlertThresholdSeconds,
  );

  return (
    <article className="jobs-pool-card">
      <div className="jobs-pool-card-head">
        <div>
          <a
            className="jobs-pool-name"
            href={dashboardHref({ section: "pools", poolId: pool.poolId })}
          >
            {pool.poolName}
          </a>
          <p className="muted jobs-pool-sub">
            {pool.queue} · {count(pool.inFlight)}/
            {pool.effectiveOperatingMaximum === null
              ? "—"
              : count(pool.effectiveOperatingMaximum)}{" "}
            runners
          </p>
        </div>
        <div className="job-actions-cell icon-group icon-group-card">
          <IconButton
            icon="start"
            size="card"
            label={`Start runner now in ${pool.poolName}`}
            tooltip={startTooltip}
            tone="primary"
            disabled={startDisabled}
            busy={startBusy}
            onClick={() => onStartRunner(pool)}
          />
          <IconButton
            icon={pool.intakePaused ? "resume" : "pause"}
            size="card"
            label={intakeLabel}
            tooltip={
              canPause
                ? intakeLabel
                : "Manager access required to change pool intake"
            }
            disabled={!canPause || busyKey !== null}
            busy={intakeBusy}
            onClick={() => onToggleIntake(pool, !pool.intakePaused)}
          />
        </div>
      </div>
      <div className="jobs-pool-stats">
        <Badge
          label={`${count(pool.runningCount)} running`}
          tone={pool.runningCount > 0 ? "active" : undefined}
        />
        <Badge
          label={`${count(pool.queueDepth)} waiting`}
          tone={pool.queueDepth > 0 ? "attention" : "good"}
        />
        {!!pool.awaitingApproval && (
          <Badge
            label={`${count(pool.awaitingApproval)} awaiting approval`}
            tone="attention"
          />
        )}
        {pool.oldestWaitSeconds !== null && (
          <Badge
            label={`Oldest wait ${formatWaitSeconds(pool.oldestWaitSeconds)}`}
            tone={pool.waitThresholdExceeded ? "critical" : undefined}
            title={`Alert threshold: ${formatWaitSeconds(pool.oldestWaitAlertThresholdSeconds)}`}
          />
        )}
        {pool.intakePaused && <Badge label="Intake paused" tone="attention" />}
      </div>
      <label className="jobs-threshold-control">
        <span>Wait alert</span>
        <select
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
        </select>
      </label>
    </article>
  );
}

function BuildLink({
  job,
}: {
  job: { buildId: string; buildNumber: number; poolId: string | null };
}) {
  if (!job.buildId) return null;
  const label = `Build #${job.buildNumber}`;
  return job.poolId ? (
    <a href={buildHref("buildkite", job.buildId)}>{label}</a>
  ) : (
    label
  );
}

export function JobsPanel({
  data,
  session,
  selectedPoolId = "",
  onSelectPool,
  onMutated,
}: {
  data: JobsResponse;
  session: JobsSession | null;
  selectedPoolId?: string;
  onSelectPool?: (poolId: string) => void;
  onMutated?: () => void;
}) {
  const [localPoolFilter, setLocalPoolFilter] = useState(selectedPoolId);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    message: string;
    tone?: "error" | "warning";
  } | null>(null);
  const [confirmation, setConfirmation] = useState<PendingConfirmation | null>(
    null,
  );

  const activePoolId = onSelectPool ? selectedPoolId : localPoolFilter;
  const setPoolFilter = (next: string) => {
    if (onSelectPool) onSelectPool(next);
    else setLocalPoolFilter(next);
  };

  const scoped = useMemo(
    () => filterJobsByPool(data, activePoolId),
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

  const waitingCountByPool = useMemo(() => {
    const counts = new Map<string, number>();
    for (const job of scoped.waiting) {
      if (job.providerOnly) continue;
      const key = job.poolId ?? "__unmatched__";
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [scoped.waiting]);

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
          ? `Paused pool intake for ${pool.poolName}.`
          : `Resumed pool intake for ${pool.poolName}.`,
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

  return (
    <div className="jobs-page">
      <div className="jobs-toolbar">
        <div
          className="quick-filters"
          role="group"
          aria-label="Filter jobs by pool"
        >
          <button
            type="button"
            className="filter-pill"
            aria-pressed={activePoolId === ""}
            onClick={() => setPoolFilter("")}
          >
            All pools{" "}
            <span className="pill-count">
              {count(data.running.length + data.waiting.length)}
            </span>
          </button>
          {data.pools.map((pool) => (
            <button
              key={pool.poolId}
              type="button"
              className={`filter-pill${pool.waitThresholdExceeded ? " filter-pill-attention" : ""}`}
              aria-pressed={activePoolId === pool.poolId}
              onClick={() => setPoolFilter(pool.poolId)}
            >
              {pool.poolName}{" "}
              <span className="pill-count">
                {count(pool.runningCount + pool.queueDepth)}
              </span>
            </button>
          ))}
        </div>
        {!data.writesEnabled && (
          <Badge
            tone="attention"
            label={shellLabels.writesOff}
            title={shellLabels.writesOffTooltip}
          />
        )}
      </div>

      {scoped.pools.some((pool) => pool.sharedQueueIncomplete) && (
        <p className="notice" data-tone="warning">
          Buildkite is unavailable. Shared pool counts and positions show only
          known jobs.
        </p>
      )}
      {feedback && (
        <p className="notice" data-tone={feedback.tone} role="status">
          {feedback.message}
        </p>
      )}

      {confirmation && (
        <ConfirmationBanner
          confirmation={confirmation}
          busy={busyKey !== null}
          onCancel={() => setConfirmation(null)}
          onConfirm={() => {
            const pending = confirmation;
            setConfirmation(null);
            void pending.execute();
          }}
        />
      )}

      {scoped.pools.length > 0 && (
        <section className="jobs-section" aria-labelledby="jobs-pools-heading">
          <h2 id="jobs-pools-heading" className="jobs-section-title">
            Pool queues
          </h2>
          <div className="jobs-summary-grid">
            {scoped.pools.map((pool) => (
              <PoolQueueCard
                key={pool.poolId}
                pool={pool}
                session={session}
                writesEnabled={data.writesEnabled}
                busyKey={busyKey}
                onStartRunner={(p) => void executeStartRunner(p)}
                onToggleIntake={(p, paused) =>
                  void executeToggleIntake(p, paused)
                }
                onSetWaitThreshold={(p, seconds) =>
                  void executeSetWaitThreshold(p, seconds)
                }
              />
            ))}
          </div>
        </section>
      )}

      <Card className="jobs-section" aria-labelledby="running-jobs-heading">
        <div className="panel-section-heading">
          <CardTitle id="running-jobs-heading">Running jobs</CardTitle>
          <Badge
            label={`${count(scoped.running.length)} running`}
            tone={scoped.running.length > 0 ? "active" : undefined}
          />
        </div>
        {scoped.running.length === 0 ? (
          <p className="muted">No jobs are currently running.</p>
        ) : (
          <div className="table-wrap">
            <table className="jobs-table">
              <thead>
                <tr>
                  <th>Job</th>
                  <th>Pipeline / Repo</th>
                  <th>Pool &amp; Runner</th>
                  <th>Started &amp; Elapsed</th>
                  <th>Runner memory &amp; disk</th>
                  <th className="jobs-actions-col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {scoped.running.map((job) => {
                  const github = job.source === "github";
                  const provider = github ? "GitHub" : "Buildkite";
                  const extUrl = safeExternalJobUrl(job.webUrl, job.source);
                  const canCancel =
                    data.writesEnabled &&
                    job.poolId !== null &&
                    canManagePoolJobs(session, job.poolId, "pause-agent");
                  const canReplace =
                    data.writesEnabled &&
                    data.missingRetirementChecks.length === 0 &&
                    Boolean(job.poolId && job.runnerId) &&
                    canManagePoolJobs(session, job.poolId, "replace-runner");
                  const usage = job.runnerUsage;
                  return (
                    <tr key={job.id}>
                      <td>
                        <div className="job-title-cell">
                          <strong>{job.label}</strong>
                          {job.source && <Badge label={provider} />}
                          <small className="muted">
                            {github ? (
                              `GitHub run #${job.buildId}`
                            ) : (
                              <BuildLink job={job} />
                            )}
                          </small>
                        </div>
                      </td>
                      <td>
                        <div className="job-title-cell">
                          <span>{job.pipelineName}</span>
                          {job.repository && (
                            <small className="muted">{job.repository}</small>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="job-title-cell">
                          {job.poolId ? (
                            <a
                              href={dashboardHref({
                                section: "pools",
                                poolId: job.poolId,
                              })}
                            >
                              {job.poolName ?? job.poolId}
                            </a>
                          ) : (
                            <span className="muted">Unmatched</span>
                          )}
                          <small className="muted">
                            {job.runnerName ?? job.agentName ?? (
                              <MissingDash reason="Buildkite didn't report a runner" />
                            )}
                          </small>
                        </div>
                      </td>
                      <td>
                        <div className="job-title-cell">
                          <LocalTime value={job.startedAt} />
                          <LiveElapsedCell since={job.startedAt} />
                        </div>
                      </td>
                      <td>
                        {usage ? (
                          <div className="job-usage-cell">
                            <small>
                              Memory:{" "}
                              {formatUsage(
                                usage.memoryBytes,
                                usage.memoryLimitBytes,
                                bytes,
                              )}
                            </small>
                            <small>
                              Disk:{" "}
                              {formatUsage(
                                usage.diskBytes,
                                usage.diskLimitBytes,
                                bytes,
                              )}
                            </small>
                          </div>
                        ) : (
                          <MissingDash reason="Runner usage isn't available right now" />
                        )}
                      </td>
                      <td>
                        <div className="job-actions-cell icon-group icon-group-row">
                          {extUrl && (
                            <IconButton
                              icon="external"
                              size="row"
                              label={`Open ${job.label} in ${provider}`}
                              tooltip={`Open in ${provider}`}
                              href={extUrl}
                            />
                          )}
                          {!github && (
                            <IconButton
                              icon="cancel"
                              size="row"
                              label={`Cancel running job ${job.label}`}
                              tooltip={
                                canCancel
                                  ? "Cancel job"
                                  : "Manager access required to cancel jobs"
                              }
                              tone="danger"
                              disabled={!canCancel || busyKey !== null}
                              busy={busyKey === `cancel:${job.id}`}
                              onClick={() => requestCancelRunning(job)}
                            />
                          )}
                          {!github && (
                            <IconButton
                              icon="replace"
                              size="row"
                              label={`Cancel ${job.label} and replace runner ${job.runnerName ?? ""}`.trim()}
                              tooltip={
                                canReplace
                                  ? "Cancel job and replace runner"
                                  : "Requires runner replacement access and verified safety checks"
                              }
                              tone="danger"
                              disabled={!canReplace || busyKey !== null}
                              busy={busyKey === `replace:${job.id}`}
                              onClick={() => requestCancelAndReplace(job)}
                            />
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card className="jobs-section" aria-labelledby="waiting-jobs-heading">
        <div className="panel-section-heading">
          <CardTitle id="waiting-jobs-heading">Waiting queue</CardTitle>
          <div className="jobs-heading-badges">
            <Badge
              label={`Queue depth ${count(scoped.waiting.length)}`}
              tone={scoped.waiting.length > 0 ? "attention" : "good"}
            />
            {oldestWaitingSeconds !== null && (
              <Badge
                label={`Oldest wait ${formatWaitSeconds(oldestWaitingSeconds)}`}
              />
            )}
          </div>
        </div>
        {scoped.waiting.length === 0 ? (
          <p className="muted">No jobs are waiting in the queue.</p>
        ) : (
          <div className="table-wrap">
            <table className="jobs-table">
              <thead>
                <tr>
                  <th>Pos</th>
                  <th>Job</th>
                  <th>Pipeline / Repo</th>
                  <th>Pool</th>
                  <th>Queued &amp; Wait</th>
                  <th>Waiting reason</th>
                  <th className="jobs-actions-col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {scoped.waiting.map((job) => {
                  const github = job.source === "github";
                  const provider = github ? "GitHub" : "Buildkite";
                  const extUrl = safeExternalJobUrl(job.webUrl, job.source);
                  const bucketSize =
                    waitingCountByPool.get(job.poolId ?? "__unmatched__") ?? 1;
                  const canManage =
                    data.writesEnabled &&
                    job.poolId !== null &&
                    canManagePoolJobs(session, job.poolId, "pause-agent");
                  const canReorder =
                    canManage &&
                    !job.providerOnly &&
                    (!job.receiptId ||
                      (job.priorityEnabled && session?.role !== "read-only"));
                  const atTop = job.position <= 1;
                  const atBottom = job.position >= bucketSize;
                  return (
                    <tr key={job.id}>
                      <td>
                        <strong>
                          {job.providerOnly ? "—" : `#${job.position}`}
                        </strong>
                      </td>
                      <td>
                        <div className="job-title-cell">
                          <strong>{job.label}</strong>
                          {job.source && <Badge label={provider} />}
                          <small className="muted">
                            {github ? (
                              `GitHub run #${job.buildId}`
                            ) : (
                              <BuildLink job={job} />
                            )}
                            {job.priorityEnabled === false
                              ? " · FIFO"
                              : job.prioritySource
                                ? ` · Priority ${job.priority} (${job.prioritySource})`
                                : job.priority !== 0
                                  ? ` · Priority ${job.priority}`
                                  : ""}
                          </small>
                        </div>
                      </td>
                      <td>
                        <div className="job-title-cell">
                          <span>{job.pipelineName}</span>
                          {job.repository && (
                            <small className="muted">{job.repository}</small>
                          )}
                          {job.source && (
                            <small className="muted">
                              {github ? "Labels" : "Tags"} ·{" "}
                              {job.agentQueryRules.join(", ") || "None"}
                            </small>
                          )}
                        </div>
                      </td>
                      <td>
                        {job.poolId ? (
                          <a
                            href={dashboardHref({
                              section: "pools",
                              poolId: job.poolId,
                            })}
                          >
                            {job.poolName ?? job.poolId}
                          </a>
                        ) : (
                          <span className="muted">No matching pool</span>
                        )}
                      </td>
                      <td>
                        <div className="job-title-cell">
                          <LocalTime value={job.queuedAt} />
                          <LiveWaitCell
                            queuedAt={job.queuedAt}
                            fallbackSeconds={job.waitSeconds}
                          />
                        </div>
                      </td>
                      <td>
                        {github && job.policyState && (
                          <Badge
                            label={
                              job.policyState === "approved"
                                ? "Approved"
                                : "Allowed"
                            }
                            tone="good"
                          />
                        )}
                        <Badge
                          label={job.waitingReason}
                          tone={waitingReasonTone(job.waitingReason)}
                        />
                      </td>
                      <td>
                        <div className="job-actions-cell icon-group icon-group-row">
                          {extUrl && (
                            <IconButton
                              icon="external"
                              size="row"
                              label={`Open ${job.label} in ${provider}`}
                              tooltip={`Open in ${provider}`}
                              href={extUrl}
                            />
                          )}
                          <IconButton
                            icon="move-top"
                            size="row"
                            label={`Move ${job.label} to top of queue`}
                            tooltip={
                              job.providerOnly
                                ? "Outside the managed queue"
                                : job.priorityEnabled === false
                                  ? "Priority is off for this pool"
                                  : atTop
                                    ? "Already at top of queue"
                                    : "Move to top"
                            }
                            disabled={!canReorder || atTop || busyKey !== null}
                            busy={busyKey === `reorder:${job.id}`}
                            onClick={() => void executeReorder(job, "top")}
                          />
                          {!github && (
                            <IconButton
                              icon="cancel"
                              size="row"
                              label={`Cancel waiting job ${job.label}`}
                              tooltip={
                                canManage
                                  ? "Cancel waiting job"
                                  : "Manager access required to cancel jobs"
                              }
                              tone="danger"
                              disabled={!canManage || busyKey !== null}
                              busy={busyKey === `cancel:${job.id}`}
                              onClick={() => requestCancelWaiting(job)}
                            />
                          )}
                          <OverflowMenu
                            size="row"
                            label={`More queue actions for ${job.label}`}
                            tooltip="More queue actions"
                            busy={busyKey === `reorder:${job.id}`}
                            items={[
                              {
                                id: "move-up",
                                icon: "move-up",
                                label: "Move up in queue",
                                tooltip: atTop
                                  ? "Already at top of queue"
                                  : `Move ${job.label} up in queue`,
                                disabled:
                                  !canReorder || atTop || busyKey !== null,
                                onSelect: () => {
                                  void executeReorder(job, "up");
                                },
                              },
                              {
                                id: "move-down",
                                icon: "move-down",
                                label: "Move down in queue",
                                tooltip: atBottom
                                  ? "Already at bottom of queue"
                                  : `Move ${job.label} down in queue`,
                                disabled:
                                  !canReorder || atBottom || busyKey !== null,
                                onSelect: () => {
                                  void executeReorder(job, "down");
                                },
                              },
                            ]}
                          />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card className="jobs-section" aria-labelledby="failed-jobs-heading">
        <div className="panel-section-heading">
          <CardTitle id="failed-jobs-heading">
            Recent failed &amp; canceled jobs
          </CardTitle>
          <Badge label={`${count(scoped.recentFailed.length)} recent`} />
        </div>
        {failedGroups.length === 0 ? (
          <p className="muted">No recent failed or canceled jobs.</p>
        ) : (
          <div className="failed-build-groups">
            {failedGroups.map((group) => {
              const canRetryBuild =
                data.writesEnabled &&
                group.jobs.some(
                  (j) =>
                    j.poolId !== null &&
                    canManagePoolJobs(session, j.poolId, "pause-agent"),
                );
              return (
                <div key={group.key} className="failed-build-group">
                  <div className="failed-build-head">
                    <div>
                      <strong>
                        {group.pipelineName} #{group.buildNumber}
                      </strong>
                      {group.repository && (
                        <span className="muted"> · {group.repository}</span>
                      )}
                    </div>
                    <div className="job-actions-cell icon-group icon-group-card">
                      <IconButton
                        icon="retry"
                        size="card"
                        label={`Retry all ${group.jobs.length} failed jobs in ${group.pipelineName} #${group.buildNumber}`}
                        tooltip={`Retry all failed (${group.jobs.length})`}
                        disabled={!canRetryBuild || busyKey !== null}
                        busy={
                          busyKey ===
                          `retry-build:${group.pipelineSlug}:${group.buildNumber}:normal`
                        }
                        onClick={() => void executeRetryBuild(group, false)}
                      />
                      <IconButton
                        icon="retry-high"
                        size="card"
                        label={`Retry all failed jobs in ${group.pipelineName} #${group.buildNumber} with high priority`}
                        tooltip="Retry all failed with high priority"
                        tone="primary"
                        disabled={!canRetryBuild || busyKey !== null}
                        busy={
                          busyKey ===
                          `retry-build:${group.pipelineSlug}:${group.buildNumber}:high`
                        }
                        onClick={() => void executeRetryBuild(group, true)}
                      />
                    </div>
                  </div>
                  <div className="table-wrap">
                    <table className="jobs-table">
                      <thead>
                        <tr>
                          <th>Job</th>
                          <th>Status</th>
                          <th>Failure reason</th>
                          <th>Finished</th>
                          <th className="jobs-actions-col">Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.jobs.map((job) => {
                          const extUrl = safeExternalJobUrl(job.webUrl);
                          const retriedUrl = safeExternalJobUrl(
                            job.retriedInJobUrl,
                          );
                          const canRetry =
                            data.writesEnabled &&
                            job.poolId !== null &&
                            canManagePoolJobs(
                              session,
                              job.poolId,
                              "pause-agent",
                            );
                          return (
                            <tr key={job.id}>
                              <td>
                                <div className="job-title-cell">
                                  <strong>{job.label}</strong>
                                  <small>
                                    <BuildLink job={job} />
                                  </small>
                                  {retriedUrl && (
                                    <small>
                                      <a
                                        href={retriedUrl}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                      >
                                        View retried job →
                                      </a>
                                    </small>
                                  )}
                                </div>
                              </td>
                              <td>
                                <Badge
                                  label={
                                    job.state === "canceled"
                                      ? "Canceled"
                                      : job.state === "timed_out"
                                        ? "Timed out"
                                        : "Failed"
                                  }
                                  tone={
                                    job.state === "canceled"
                                      ? "attention"
                                      : "critical"
                                  }
                                />
                              </td>
                              <td>
                                {job.failureReason ?? (
                                  <MissingDash reason="Buildkite didn't report a failure reason" />
                                )}
                              </td>
                              <td>
                                <LocalTime value={job.finishedAt} />
                              </td>
                              <td>
                                <div className="job-actions-cell icon-group icon-group-row">
                                  {extUrl && (
                                    <IconButton
                                      icon="external"
                                      size="row"
                                      label={`Open original job ${job.label} in Buildkite`}
                                      tooltip="Open original job in Buildkite"
                                      href={extUrl}
                                    />
                                  )}
                                  <IconButton
                                    icon="retry"
                                    size="row"
                                    label={`Retry job ${job.label}`}
                                    tooltip={
                                      canRetry
                                        ? "Retry job"
                                        : "Manager access required to retry jobs"
                                    }
                                    disabled={!canRetry || busyKey !== null}
                                    busy={busyKey === `retry:${job.id}:normal`}
                                    onClick={() =>
                                      void executeRetry(job, false)
                                    }
                                  />
                                  <IconButton
                                    icon="retry-high"
                                    size="row"
                                    label={`Retry job ${job.label} with high priority`}
                                    tooltip={
                                      canRetry
                                        ? "Retry with high priority"
                                        : "Manager access required to retry jobs"
                                    }
                                    tone="primary"
                                    disabled={!canRetry || busyKey !== null}
                                    busy={busyKey === `retry:${job.id}:high`}
                                    onClick={() => void executeRetry(job, true)}
                                  />
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}

type PanelRoot = { render(node: ReactNode): void };

// The manager includes a safe, operator-facing message for live job failures.
// Keep a single short cause and next step when this poll also feeds Pools.
function queueFailure(error: Error) {
  const message =
    error instanceof ManagerRequestError ? error.reason : undefined;
  if (message?.includes("GraphQL access"))
    return "Buildkite denied access. Enable GraphQL on the manager token.";
  if (message?.includes("rejected"))
    return "Buildkite rejected the API token. Replace it.";
  if (message?.includes("organization"))
    return "Buildkite denied organization access. Check the manager token.";
  if (message?.includes("quota"))
    return "Buildkite quota exhausted. Retrying after reset.";
  if (message?.includes("Buildkite"))
    return "Buildkite did not return usable jobs. Retrying.";
  return "Queue request failed. Check your connection or retry.";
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
    onData?: (data: JobsResponse | undefined, error?: string) => void;
  },
) {
  const root = (options?.createContainerRoot ?? createRoot)(container);
  let visible = false;
  let active = false;
  let currentSession: (JobsSession & JobsResponse["access"]) | null = null;
  let historyQuery: string | undefined;
  let build: BuildRef | undefined;
  let selectedPoolId = "";
  let lastData: JobsResponse | undefined;
  let lastStatus = "";

  const queryOptions = () => ({
    queryKey: jobsQueryKey,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const response = await fetchResponse("/v1/jobs", signal);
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
    if (!visible) return;
    if (build && currentSession) {
      const key = JSON.stringify([
        currentSession.githubUserId,
        currentSession.pools,
        build,
      ]);
      root.render(
        <BuildView
          key={key}
          build={build}
          access={currentSession}
          runners={options?.runners}
          snapshot={lastStatus ? undefined : lastData}
        />,
      );
      return;
    }
    if (historyQuery !== undefined && currentSession) {
      const key = JSON.stringify([
        currentSession.githubUserId,
        currentSession.pools,
        historyQuery,
      ]);
      root.render(
        <JobHistory
          key={key}
          query={historyQuery}
          access={currentSession}
          pools={lastData?.pools ?? []}
        />,
      );
      return;
    }
    const githubPool = selectedPoolId
      ? lastData?.pools.some(
          (pool) =>
            pool.poolId === selectedPoolId &&
            pool.awaitingApproval !== undefined,
        )
      : lastData?.githubPolicy;
    root.render(
      <>
        <div className="jobs-toolbar">
          <CardTitle>Running jobs &amp; waiting queue</CardTitle>
          <a
            href={jobHistoryHref(
              new URLSearchParams(
                selectedPoolId ? { pool: selectedPoolId } : {},
              ),
            )}
          >
            Job history →
          </a>
        </div>
        {lastStatus && (
          <p className="muted" role="status">
            {lastStatus}
          </p>
        )}
        {currentSession && (lastStatus || githubPool) && (
          <GitHubHolds
            key={JSON.stringify([
              currentSession.githubUserId,
              currentSession.pools,
              selectedPoolId,
            ])}
            session={currentSession}
            poolId={selectedPoolId}
            onDecision={() => void observer.refetch()}
          />
        )}
        {currentSession &&
          lastData?.githubPolicy &&
          !selectedPoolId &&
          isInstallationAdmin(currentSession) && (
            <UnroutedSection
              key={currentSession.githubUserId}
              viewer={currentSession.githubUserId}
            />
          )}
        {lastData ? (
          <JobsPanel
            data={lastData}
            session={currentSession}
            selectedPoolId={selectedPoolId}
            onSelectPool={(poolId) => {
              selectedPoolId = poolId;
              options?.onSelectPool?.(poolId);
              draw();
            }}
            onMutated={() => {
              void observer.refetch();
              options?.onMutated?.();
            }}
          />
        ) : (
          !lastStatus && (
            <p className="muted" role="status">
              Loading live jobs and queue…
            </p>
          )
        )}
      </>,
    );
  }

  function update(result: ReturnType<typeof observer.getCurrentResult>) {
    const { data, error } = result;
    lastData = data;
    lastStatus = error ? queueFailure(error) : "";
    if (data || error) options?.onData?.(data, lastStatus || undefined);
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
      currentSession = session;
      if (visible) draw();
    },
    setRoute(route: Extract<DashboardRoute, { section: "jobs" }>) {
      const poolId = route.poolId ?? "";
      if (
        selectedPoolId === poolId &&
        historyQuery === route.historyQuery &&
        build?.source === route.build?.source &&
        build?.id === route.build?.id
      )
        return;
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
      return lastData;
    },
    hide() {
      unsubscribe?.();
      unsubscribe = undefined;
      active = false;
      visible = false;
      container.hidden = true;
      lastData = undefined;
      lastStatus = "";
      observer.setOptions(queryOptions());
      options?.onData?.(undefined);
      root.render(null);
    },
  };
}

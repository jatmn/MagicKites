import type { BuildJob } from "../../packages/control/store/job-history.ts";
import type { BuildRef } from "./dashboard-navigation.ts";
import type { JobsResponse } from "./jobs-model.ts";

interface Attempt {
  id: string;
  label: string | null;
  webUrl: string | null;
  pipelineName: string | null;
  buildNumber: number | null;
  poolId: string;
  runnerId: string | null;
  agentId?: string | null;
  agentName?: string | null;
  runnerName?: string | null;
  sizeLabel: string | null;
  queuedAt: number | null;
  startedAt: number | null;
  end: number | null;
  outcome: BuildJob["outcome"] | "running" | "waiting";
  telemetry?: BuildJob;
  repository?: string | null;
  runnerUsage?: JobsResponse["running"][number]["runnerUsage"];
  agentQueryRules?: readonly string[];
  waitingReason?: string;
  priority?: number;
  priorityEnabled?: boolean;
  policyState?: string;
  failureReason?: string | null;
  exitStatus?: number | null;
}

function interval(start: number | null, end: number | null) {
  return start !== null && end !== null && end >= start ? end - start : null;
}

function phases(job: Attempt, firstOnRunner: boolean) {
  const { queuedAt, startedAt, end, outcome, telemetry } = job;
  const wait = interval(queuedAt, outcome === "waiting" ? end : startedAt);
  const run = interval(startedAt, end);
  const {
    connectedAt = null,
    startupMs = null,
    checkoutMs = null,
    artifactMs = null,
  } = telemetry ?? {};
  // Registration is per runner. Only place it inside the first attempt's
  // wait when the entire observed startup fits. A warm runner adds no phase.
  const startup =
    outcome === "waiting"
      ? "Awaiting runner"
      : startedAt === null
        ? "Unknown · missing start time"
        : !firstOnRunner
          ? "Runner reused"
          : connectedAt === null || startupMs === null
            ? "Unknown · no registration"
            : queuedAt === null
              ? "Unknown · incomplete wait"
              : connectedAt <= queuedAt
                ? "Already connected"
                : connectedAt - startupMs < queuedAt
                  ? "Started before queue"
                  : connectedAt > startedAt
                    ? "Unknown · inconsistent times"
                    : startupMs;
  const inconsistent =
    run !== null && (checkoutMs ?? 0) + (artifactMs ?? 0) > run;
  const reason =
    outcome === "waiting"
      ? "Not started"
      : outcome === "running"
        ? "Pending completion"
        : inconsistent
          ? "Unknown · phases exceed run"
          : "Unknown · no telemetry";
  const checkout = inconsistent ? null : checkoutMs;
  const artifacts = inconsistent ? null : artifactMs;
  const running =
    run !== null && checkout !== null && artifacts !== null
      ? run - checkout - artifacts
      : null;
  return { ...job, wait, run, startup, checkout, artifacts, running, reason };
}

export type BuildRow = ReturnType<typeof phases>;

function sumKnown(rows: BuildRow[], key: "wait" | "run") {
  let total = 0;
  let known = 0;
  for (const row of rows) {
    if (row[key] === null) continue;
    total += row[key];
    known++;
  }
  return { total: known ? total : null, known };
}

/** Buildkite's live feed can still contain an attempt after collection.
 * Match provider job IDs, never step labels, so retries remain distinct. */
export function buildReport(
  build: BuildRef,
  finished: BuildJob[],
  live?: JobsResponse,
) {
  const attempts = new Map<string, Attempt>();
  if (live) {
    for (const job of [
      ...live.waiting,
      ...live.running,
      ...live.recentFailed,
    ]) {
      const source =
        "source" in job ? (job.source ?? "buildkite") : "buildkite";
      if (!job.poolId || job.buildId !== build.id || source !== build.source)
        continue;
      const outcome =
        "state" in job
          ? job.state === "timed_out"
            ? "timed-out"
            : job.state
          : "startedAt" in job
            ? "running"
            : "waiting";
      attempts.set(job.id, {
        ...job,
        poolId: job.poolId,
        outcome,
        sizeLabel: null,
        runnerId: "runnerId" in job ? job.runnerId : null,
        queuedAt: "queuedAt" in job ? job.queuedAt : null,
        startedAt: "startedAt" in job ? job.startedAt : null,
        end: "finishedAt" in job ? job.finishedAt : live.generatedAt,
      });
    }
  }
  for (const job of finished) {
    if (job.source !== build.source || job.buildId !== build.id) continue;
    // Stored GitHub IDs are namespaced, while the live API uses the numeric job ID.
    const key =
      job.source === "github" ? job.id.replace(/^github-(\d+)$/, "$1") : job.id;
    attempts.set(key, { ...job, end: job.finishedAt, telemetry: job });
  }

  const ordered = [...attempts.values()];
  const start = (job: Attempt) =>
    Math.min(
      job.queuedAt ?? Infinity,
      job.startedAt ?? Infinity,
      job.end ?? Infinity,
    );
  const earliest = new Map<string, number>();
  for (const job of ordered) {
    if (job.runnerId && job.startedAt !== null) {
      earliest.set(
        job.runnerId,
        Math.min(earliest.get(job.runnerId) ?? Infinity, job.startedAt),
      );
    }
  }
  ordered.sort((a, b) => start(a) - start(b) || a.id.localeCompare(b.id));
  let end = -Infinity;
  const rows = ordered.map((job) => {
    if (job.end !== null) end = Math.max(end, job.end);
    const first =
      job.runnerId === null || job.startedAt === earliest.get(job.runnerId);
    if (first && job.runnerId) earliest.delete(job.runnerId);
    return phases(job, first);
  });
  const origin = ordered.length ? start(ordered[0]!) : Infinity;
  const span = end >= origin ? end - origin : null;
  const elapsed = rows.every(
    (row) =>
      row.queuedAt !== null &&
      row.end !== null &&
      row.end >= row.queuedAt &&
      (row.startedAt === null || (row.wait !== null && row.run !== null)),
  )
    ? span
    : null;
  return {
    rows,
    origin,
    span,
    elapsed,
    wait: sumKnown(rows, "wait"),
    run: sumKnown(rows, "run"),
    active: rows.some(
      (row) => row.outcome === "running" || row.outcome === "waiting",
    ),
  };
}

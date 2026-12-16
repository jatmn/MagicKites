import { useQuery } from "@tanstack/react-query";
import { lazy, memo, Suspense } from "react";
import type { PoolAnalyticsOverview } from "../../packages/metrics/analytics.ts";
import { formatDurationSeconds } from "./analytics-model.ts";
import { dashboardHref, type FleetPeriod } from "./dashboard-navigation.ts";
import {
  count,
  poolDetailCounts,
  poolStateLabels,
  type Pool,
  type PoolState,
} from "./fleet-model.ts";
import { formatWaitSeconds, type JobsResponse } from "./jobs-model.ts";
import { fetchJson, queries } from "./queries.ts";

const AnalyticsChart = lazy(() =>
  import("./analytics-chart.tsx")
    .then(({ AnalyticsChart }) => ({ default: AnalyticsChart }))
    .catch(() => ({
      default: () => (
        <p role="alert">Chart unavailable. Reload the page to retry.</p>
      ),
    })),
);

export function poolOverviewPath(poolId: string, period: FleetPeriod) {
  return `/v1/analytics?${new URLSearchParams({ poolOverview: "1", pool: poolId, range: period })}`;
}

const PoolActivity = memo(function PoolActivity({
  data,
  status,
}: {
  data?: PoolAnalyticsOverview | undefined;
  status: string;
}) {
  if (!data) return <p className="muted">{status}</p>;
  const measured = data.current.filter((series) =>
    series.points.some((point) => point.value !== null),
  );
  const runners = measured.some((series) => series.id !== "waiting");
  const waiting = measured.some((series) => series.id === "waiting");
  return (
    <>
      {(runners || waiting || data.events.length > 0) && (
        <Suspense fallback={<p>Loading activity chart…</p>}>
          <AnalyticsChart
            data={data}
            label="Runner states and peak waiting jobs"
            unit="count"
            stacked
            overlay="waiting"
            fullRange
          />
        </Suspense>
      )}
      {runners ? (
        <p>
          Bars show average runner counts. Starting and shutting down take
          priority over job activity.
        </p>
      ) : (
        <p>No complete runner observations in this period.</p>
      )}
      {waiting ? (
        <p>
          The line shows peak waiting jobs from completed jobs with recorded
          queue times. It excludes jobs still waiting or running. Gaps mean no
          recorded waits.
        </p>
      ) : (
        <p>No completed jobs with recorded queue times for this period.</p>
      )}
      {data.events.length > 0 && (
        <p>Triangles link to scaling actions in Activity.</p>
      )}
      {data.moreEvents && (
        <p>
          Only the newest activity markers are available. Choose a shorter
          period to see earlier actions.
        </p>
      )}
    </>
  );
});

// The bar partitions managed runners, while a paused connection can still
// be finishing a job. Never sum overlapping counts or include the total twice.
export function runnerSegments(pool: Pool) {
  const segments = {
    busy: 0,
    idle: 0,
    paused: 0,
    starting: 0,
    draining: 0,
    unknown: 0,
  };
  for (const runner of pool.runners ?? []) {
    if (runner.state === "creating" || runner.state === "starting")
      segments.starting++;
    else if (runner.state === "draining" || runner.state === "deleting")
      segments.draining++;
    else {
      const connected = runner.pods.flatMap(({ agent }) =>
        agent && agent !== "unknown" && agent.connection === "connected"
          ? [agent]
          : [],
      );
      if (connected.some((agent) => agent.activity === "busy" || agent.job))
        segments.busy++;
      else if (connected.some((agent) => agent.paused)) segments.paused++;
      else if (
        connected.length &&
        connected.every(
          (agent) => agent.activity === "idle" && agent.paused === false,
        )
      )
        segments.idle++;
      else segments.unknown++;
    }
  }
  return segments;
}

function Metric({
  label,
  value,
  reason,
  href,
  alert,
  sources,
}: {
  label: string;
  value?: string | null | undefined;
  reason: string;
  href: string;
  alert?: string | undefined;
  sources?: string | undefined;
}) {
  return (
    <a
      className="pool-tile"
      href={href}
      data-alert={alert ? "true" : undefined}
    >
      <span>{label}</span>
      {value != null ? <strong>{value}</strong> : <small>{reason}</small>}
      {sources && <small>{sources}</small>}
      {alert && <small>{alert}</small>}
    </a>
  );
}

export const PoolOverview = memo(function PoolOverview({
  pool,
  jobs,
  period,
  onRunnerFilter,
}: {
  pool: Pool;
  jobs?: JobsResponse | undefined;
  period: FleetPeriod;
  onRunnerFilter?: ((state: PoolState) => void) | undefined;
}) {
  const path = poolOverviewPath(pool.id, period);
  const result = useQuery(
    {
      queryKey: ["pool-overview", path],
      queryFn: ({ signal }) => fetchJson<PoolAnalyticsOverview>(path, signal),
      staleTime: 60_000,
      refetchInterval: 5 * 60_000,
    },
    queries,
  );
  const data = result.isError ? undefined : result.data;
  const status = result.isError
    ? "Analytics unavailable"
    : "Loading analytics…";
  const summary = jobs?.pools.find((entry) => entry.poolId === pool.id);
  const shared = pool.routingBackend === "shared";
  const github = pool.routingBackend === "github";
  const queue = jobs?.queueReadable === false && !github ? undefined : summary;
  const running =
    jobs?.queueReadable === false && !github && !shared
      ? pool.jobs?.runningNow
      : queue?.runningCount;
  const waiting = jobs?.waiting.filter((job) => job.poolId === pool.id);
  const starting = waiting?.filter(
    (job) => job.waitingReason === "Starting a runner",
  );
  function sources(rows?: { source?: string }[]) {
    if (!shared || !summary || !rows) return;
    const actions = rows.filter((job) => job.source === "github").length;
    return `Buildkite ${queue ? count(rows.length - actions) : "unavailable"} · GitHub ${count(actions)}`;
  }
  const jobsHref = dashboardHref({ section: "jobs", poolId: pool.id });
  const waitsHref = dashboardHref({
    section: "history",
    tab: "jobs",
    poolId: pool.id,
    period,
  });
  const missingWait = data ? "No recorded waits" : status;
  const counts = poolDetailCounts(pool);
  const segments = runnerSegments(pool);
  const segmentLabels = { ...poolStateLabels, unknown: "Status unavailable" };
  return (
    <div className="pool-overview">
      <section>
        <h3>
          {pool.queueAgents
            ? "Queue registrations and managed runners"
            : "Managed runners by state"}
        </h3>
        {pool.queueAgents && (
          <p>
            Connected, busy, idle and paused count queue registrations,
            including unmanaged agents. A busy agent can also be paused.
            Starting and shutting down count managed runners.
          </p>
        )}
        <div className="pool-tiles">
          {(Object.keys(poolStateLabels) as PoolState[]).map((state) => {
            const value = counts[state];
            const lifecycle = state === "starting" || state === "draining";
            return (
              <button
                type="button"
                key={state}
                className="pool-tile"
                data-state={state}
                onClick={() => onRunnerFilter?.(state)}
                aria-controls="containers"
              >
                <span>{poolStateLabels[state]}</span>
                {value != null ? (
                  <strong>{count(value)}</strong>
                ) : (
                  <small>
                    {pool.runners === null && (lifecycle || !pool.queueAgents)
                      ? "Pool not reporting"
                      : "Agent status unavailable"}
                  </small>
                )}
              </button>
            );
          })}
        </div>
        {!!pool.runners?.length && (
          <div
            className="pool-stack"
            role="img"
            aria-label={`Managed runners. ${Object.entries(segments)
              .filter(([, total]) => total)
              .map(
                ([key, total]) =>
                  `${segmentLabels[key as keyof typeof segments]} ${total}`,
              )
              .join(", ")}`}
          >
            {Object.entries(segments).map(
              ([key, total]) =>
                total > 0 && (
                  <span
                    key={key}
                    data-state={key}
                    title={`${segmentLabels[key as keyof typeof segments]} · ${total}`}
                    style={{ flexGrow: total }}
                  />
                ),
            )}
          </div>
        )}
        {!!pool.runners?.length && (
          <p>
            The bar counts each managed runner once.
            {segments.unknown > 0 &&
              ` Status unavailable for ${count(segments.unknown)}.`}
          </p>
        )}
      </section>
      <div className="pool-live">
        <section>
          <h3>Jobs now</h3>
          <div className="pool-tiles">
            <Metric
              label="Running"
              value={running != null ? count(running) : null}
              reason="Jobs unavailable"
              href={jobsHref}
              sources={sources(summary?.currentJobs)}
            />
            <Metric
              label="Waiting"
              value={queue && count(queue.queueDepth)}
              reason="Queue unavailable"
              href={jobsHref}
              sources={sources(waiting)}
            />
            <Metric
              label="Starting"
              value={queue && starting && count(starting.length)}
              reason="Queue unavailable"
              href={jobsHref}
              sources={sources(starting)}
            />
            {(shared || github) && (
              <Metric
                label="Awaiting approval"
                href={jobsHref}
                reason="Approvals unavailable"
                value={
                  summary?.awaitingApproval != null
                    ? count(summary.awaitingApproval)
                    : null
                }
              />
            )}
          </div>
          <p>
            Starting jobs are included in waiting while a runner starts.
            {summary?.intakePaused && " Intake paused."}
          </p>
        </section>
        <section>
          <h3>Queue wait</h3>
          <div className="pool-tiles">
            <Metric
              label="Oldest now"
              href={jobsHref}
              value={
                queue?.oldestWaitSeconds != null
                  ? formatWaitSeconds(queue.oldestWaitSeconds)
                  : null
              }
              reason={
                !queue
                  ? "Queue unavailable"
                  : queue.queueDepth
                    ? "Queue time unknown"
                    : "No jobs waiting"
              }
              alert={
                queue?.waitThresholdExceeded
                  ? `Alert at ${formatWaitSeconds(queue.oldestWaitAlertThresholdSeconds)}`
                  : undefined
              }
            />
            <Metric
              label="Median"
              href={waitsHref}
              reason={missingWait}
              value={
                data?.queueWaitP50Seconds != null
                  ? formatDurationSeconds(data.queueWaitP50Seconds)
                  : null
              }
            />
            <Metric
              label="95th percentile"
              href={waitsHref}
              reason={missingWait}
              value={
                data?.queueWaitP95Seconds != null
                  ? formatDurationSeconds(data.queueWaitP95Seconds)
                  : null
              }
            />
          </div>
          <p>
            Median and 95th percentile cover completed jobs over the last{" "}
            {period}.
          </p>
        </section>
      </div>
      <section>
        <div className="pool-heading">
          <h3>Pool activity · {period}</h3>
          <a
            href={dashboardHref({
              section: "history",
              tab: "runners",
              poolId: pool.id,
              period,
            })}
          >
            View Analytics →
          </a>
        </div>
        <PoolActivity data={data} status={status} />
      </section>
    </div>
  );
});

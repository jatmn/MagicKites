import { useQuery } from "@tanstack/react-query";
import { lazy, memo, Suspense } from "react";
import type { PoolAnalyticsOverview } from "../../packages/metrics/analytics.ts";
import { dashboardHref, type FleetPeriod } from "./dashboard-navigation.ts";
import {
  describeProviderAuthIssue,
  poolLimitEnforcement,
  poolOverview,
  type Pool,
} from "./fleet-model.ts";
import { describePolicyIssues } from "../../packages/control/activity/policy.ts";
import {
  describeInventoryFailure,
  openActionableAlerts,
  type AlertsPayload,
} from "./activity-model.ts";
import { type JobsResponse, type PoolQueueSummaryView } from "./jobs-model.ts";
import { fetchJson, queries } from "./queries.ts";
import {
  Alert,
  AttentionList,
  type AttentionListItem,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  InfoTip,
  StatCard,
  StatCardGrid,
  UnavailableState,
  usageReading,
} from "./ui/index.ts";
import {
  bytes,
  cores,
  coresValue,
  count,
  formatWaitSeconds,
} from "./format.ts";

const AnalyticsChart = lazy(() =>
  import("./analytics-chart.tsx")
    .then(({ AnalyticsChart }) => ({ default: AnalyticsChart }))
    .catch(() => ({
      default: () => (
        <UnavailableState message="Chart failed to load. Reload to retry." />
      ),
    })),
);

export function poolOverviewPath(poolId: string, period: FleetPeriod) {
  return `/v1/analytics?${new URLSearchParams({ poolOverview: "1", pool: poolId, range: period })}`;
}

/** Pool activity draws one line per runner state with the peak waiting jobs on top. */
export const poolActivityChart = {
  label: "Runner states and peak waiting jobs",
  unit: "count",
  stacked: false,
  overlay: "waiting",
  fullRange: true,
} as const;

const PoolActivity = memo(function PoolActivity({
  data,
  status,
}: {
  data?: PoolAnalyticsOverview | undefined;
  status: string;
}) {
  if (!data) return <Alert>{status}</Alert>;
  if (
    !data.events.length &&
    !data.current.some((series) =>
      series.points.some((point) => point.value !== null),
    )
  )
    return <EmptyState message="No activity recorded. Try a longer period." />;
  return (
    <Suspense fallback={<Alert>Loading activity chart…</Alert>}>
      <AnalyticsChart data={data} {...poolActivityChart} />
    </Suspense>
  );
});

// Count each managed runner once, including paused agents finishing a job.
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
    if (runner.state === "draining" || runner.state === "deleting")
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
      else if (runner.state === "creating" || runner.state === "starting")
        segments.starting++;
      else segments.unknown++;
    }
  }
  return segments;
}

function poolWarnings(
  pool: Pool,
  queue: PoolQueueSummaryView | undefined,
  alerts: AlertsPayload | undefined,
  canConfigure: boolean,
  canViewPolicy: boolean,
) {
  const items: AttentionListItem[] = [];
  const settings = canViewPolicy
    ? dashboardHref({
        section: "pools",
        poolId: pool.id,
        subpage: "settings",
        settingsSection: "scaling",
      })
    : undefined;
  const setup = canConfigure
    ? dashboardHref({
        section: "pools",
        poolId: pool.id,
        subpage: "runner-setup",
      })
    : undefined;
  const jobs = dashboardHref({
    section: "pools",
    poolId: pool.id,
    subpage: "jobs",
  });
  if (pool.podLimitsExceeded?.length)
    items.push({
      id: "resources",
      severity: "critical",
      label: "Saved limits exceed Bunny’s maximum",
      detail: pool.podLimitsExceeded[0],
      href: setup,
    });
  if (poolLimitEnforcement(pool)?.status === "not-enforced")
    items.push({
      id: "enforcement",
      severity: "critical",
      label: "Limits not enforced",
      href: setup,
    });
  if (pool.control?.inventoryFailure)
    items.push({
      id: "inventory",
      severity: "critical",
      label: describeInventoryFailure(pool.control.inventoryFailure),
    });
  else if (!pool.runners || pool.status !== "observed")
    items.push({
      id: "read",
      severity: "attention",
      label: "Couldn’t check runners. Refresh to retry.",
    });
  if (pool.observationStale)
    items.push({
      id: "stale",
      severity: "attention",
      label: "Runner data is stale. Refresh to retry.",
    });
  for (const issue of pool.providerAuthErrors ?? [])
    items.push({
      id: issue.provider,
      severity: "critical",
      label: describeProviderAuthIssue(issue),
      href: "#/activity",
    });
  if (pool.control?.policyNotice) {
    const issues = pool.control.policyNotice.issues;
    items.push({
      id: "policy",
      severity: "attention",
      label: describePolicyIssues(issues),
      href: issues.some((issue) => issue !== "missing-fleet-ceiling")
        ? settings
        : undefined,
    });
  }
  if (pool.capped)
    items.push({
      id: "cap",
      severity: "attention",
      label: `Scaling requested ${count(pool.capped.requested)} runners, but the ${pool.limitingPolicy === "adminCeiling" ? "maximum runners" : "maximum runners right now"} is ${count(pool.capped.maximum)}`,
      actions: canViewPolicy ? (
        <Button variant="outline" asChild>
          <a href={dashboardHref({ section: "settings", limitPool: pool.id })}>
            View limit
          </a>
        </Button>
      ) : undefined,
    });
  if (queue?.intakePaused)
    items.push({
      id: "paused",
      severity: "attention",
      label: "Job intake paused",
      href: jobs,
    });
  if (queue?.waitThresholdExceeded)
    items.push({
      id: "delay",
      severity: "attention",
      label: `Queue wait exceeds ${formatWaitSeconds(queue.oldestWaitAlertThresholdSeconds)}`,
      href: jobs,
    });
  if (queue?.awaitingApproval)
    items.push({
      id: "approvals",
      severity: "attention",
      label: `${count(queue.awaitingApproval)} awaiting approval`,
      href: dashboardHref({
        section: "jobs",
        view: "approvals",
        poolId: pool.id,
      }),
    });
  if (queue?.held)
    items.push({
      id: "held",
      severity: "attention",
      label: `${count(queue.held)} held GitHub ${queue.held === 1 ? "job" : "jobs"}`,
      href: jobs,
    });
  if (alerts)
    for (const alert of openActionableAlerts(alerts)) {
      if (
        alert.poolId !== pool.id ||
        items.some((item) => item.label === alert.message)
      )
        continue;
      items.push({
        id: alert.key ?? alert.message,
        severity: alert.severity === "critical" ? "critical" : "attention",
        label: alert.message,
        href: "#/activity",
      });
    }
  return items;
}

export const PoolOverview = memo(function PoolOverview({
  pool,
  jobs,
  period,
  alerts,
  canViewPolicy = false,
  canConfigure = false,
  queueError,
  queueSummary,
}: {
  pool: Pool;
  jobs?: JobsResponse | undefined;
  period: FleetPeriod;
  alerts?: AlertsPayload | undefined;
  canViewPolicy?: boolean;
  canConfigure?: boolean;
  queueError?: string | undefined;
  queueSummary?: PoolQueueSummaryView | undefined;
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
  const queue =
    queueSummary ?? jobs?.pools.find((entry) => entry.poolId === pool.id);
  const incomplete =
    queue?.sharedQueueIncomplete ||
    (jobs?.queueReadable === false && pool.routingBackend !== "github");
  const live = incomplete ? undefined : queue;
  const shared = pool.routingBackend === "shared";
  const waiting = jobs?.waiting.filter((job) => job.poolId === pool.id);
  function breakdown(rows?: readonly { source?: string }[]) {
    if (!shared || !queue || !rows) return undefined;
    const github = rows.filter((row) => row.source === "github").length;
    return incomplete
      ? `GitHub ${count(github)}`
      : `Buildkite ${count(rows.length - github)} · GitHub ${count(github)}`;
  }
  const running =
    live?.runningCount ??
    (pool.routingBackend === "shared" || pool.routingBackend === "github"
      ? undefined
      : pool.jobs?.runningNow);
  const jobsHref = dashboardHref({
    section: "pools",
    poolId: pool.id,
    subpage: "jobs",
  });
  const runnersHref = dashboardHref({
    section: "pools",
    poolId: pool.id,
    subpage: "runners",
  });
  const analytics = (tab: "jobs" | "runners" | "resources") =>
    dashboardHref({ section: "history", tab, poolId: pool.id, period });
  const totals = pool.jobs?.period === period ? pool.jobs : undefined;
  const stats = poolOverview(pool);
  const states = runnerSegments(pool);
  const cpuMeter = usageReading(
    "Pool CPU use",
    stats.cpuCores,
    stats.cpuLimitCores,
    cores,
  );
  const ramMeter = usageReading(
    "Pool memory use",
    stats.ramBytes,
    stats.ramLimitBytes,
    bytes,
  );
  const problem =
    queueError ||
    (incomplete
      ? "Buildkite disconnected. Check queue access."
      : !queue && jobs
        ? "No job data for this queue."
        : undefined);
  return (
    <>
      <StatCardGrid columns={6}>
        <StatCard
          wrapDetail
          label="Runners"
          value={pool.runners ? count(pool.runners.length) : "—"}
          detail={
            pool.runners && !states.unknown
              ? `${count(states.busy)} busy · ${count(states.idle)} idle`
              : undefined
          }
          href={runnersHref}
          help="Each managed runner counts once, including those starting or stopping."
        />
        <StatCard
          wrapDetail
          label="Running jobs"
          value={running == null ? "—" : count(running)}
          detail={breakdown(queue?.currentJobs)}
          href={jobsHref}
        />
        <StatCard
          wrapDetail
          label="Waiting"
          value={live ? count(live.queueDepth) : "—"}
          detail={
            live?.queueDepth && live.oldestWaitSeconds != null
              ? `Oldest ${formatWaitSeconds(live.oldestWaitSeconds)}`
              : breakdown(waiting)
          }
          href={jobsHref}
          help={breakdown(waiting) ?? "Jobs starting a runner are included."}
        />
        <StatCard
          wrapDetail
          label="Jobs in period"
          value={totals?.jobsRun == null ? "—" : count(totals.jobsRun)}
          href={analytics("jobs")}
          detail={
            totals?.passed != null && totals.failed != null
              ? `${count(totals.passed)} passed, ${count(totals.failed)} failed${totals.canceled ? `, ${count(totals.canceled)} canceled` : ""}`
              : undefined
          }
        />
        <StatCard
          wrapDetail
          label="CPU"
          value={coresValue(stats.cpuCores)}
          utilization={cpuMeter}
          detail={
            cpuMeter?.valueText ??
            (stats.cpuCores === null ? undefined : cores(stats.cpuCores))
          }
          href={analytics("resources")}
        />
        <StatCard
          wrapDetail
          label="Memory"
          value={stats.ramBytes === null ? "—" : bytes(stats.ramBytes)}
          utilization={ramMeter}
          detail={ramMeter?.valueText}
          href={analytics("resources")}
        />
      </StatCardGrid>
      {problem && (
        <UnavailableState
          message={problem}
          actionLabel="Check jobs"
          actionHref={jobsHref}
        />
      )}
      <Card>
        <CardHeader>
          <CardTitle>
            Pool activity{" "}
            <InfoTip
              text={`Bars average runner counts, the line shows peak waiting jobs from completed jobs and triangles open ${data?.moreEvents ? `the newest ${count(data.events.length)} ` : ""}scaling events.`}
            />
          </CardTitle>
          <Button variant="outline" asChild>
            <a href={analytics("runners")}>View Analytics</a>
          </Button>
        </CardHeader>
        <CardContent>
          <PoolActivity
            data={data}
            status={
              result.isError
                ? "Activity failed to load. Refresh to retry."
                : "Loading activity…"
            }
          />
        </CardContent>
      </Card>
      <AttentionList
        items={poolWarnings(pool, queue, alerts, canConfigure, canViewPolicy)}
      />
    </>
  );
});

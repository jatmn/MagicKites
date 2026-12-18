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
  alertCondition,
  describeInventoryFailure,
  openActionableAlerts,
  policyIssuesHref,
  poolFixHref,
  safeAlertLink,
  settingsPageHref,
  type AlertSession,
  type AlertsPayload,
} from "./activity-model.ts";
import {
  AlertAttentionList,
  type AlertAttentionItem,
} from "./alert-actions.tsx";
import { type JobsResponse, type PoolQueueSummaryView } from "./jobs-model.ts";
import { fetchJson, queries } from "./queries.ts";
import {
  Alert,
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
  session: AlertSession | null | undefined,
) {
  const items: AlertAttentionItem[] = [];
  // The pool's own item and the open alert for the same condition show once.
  const conditions = new Map<string, number>();
  const add = (item: AlertAttentionItem, kind?: string) => {
    const condition = kind && alertCondition({ kind, poolId: pool.id });
    if (condition && !conditions.has(condition))
      conditions.set(condition, items.length);
    items.push(item);
  };
  const overview = dashboardHref({ section: "pools", poolId: pool.id });
  const setup = poolFixHref(pool.id, "runner-setup", session);
  const jobs = dashboardHref({
    section: "pools",
    poolId: pool.id,
    subpage: "jobs",
  });
  if (pool.podLimitsExceeded?.length)
    add(
      {
        id: "resources",
        severity: "critical",
        label: "Saved limits exceed Bunny’s maximum",
        detail: pool.podLimitsExceeded[0],
        href: setup === overview ? undefined : setup,
      },
      "pod-limits-exceeded",
    );
  if (poolLimitEnforcement(pool)?.status === "not-enforced")
    add({
      id: "enforcement",
      severity: "critical",
      label: "Limits not enforced",
      href: setup === overview ? undefined : setup,
    });
  if (pool.control?.inventoryFailure)
    add(
      {
        id: "inventory",
        severity: "critical",
        label: describeInventoryFailure(pool.control.inventoryFailure),
      },
      "inventory-unavailable",
    );
  else if (!pool.runners || pool.status !== "observed")
    add(
      {
        id: "read",
        severity: "attention",
        label: "Couldn’t check runners. Refresh to retry.",
      },
      "provider-stale",
    );
  if (pool.observationStale)
    add(
      {
        id: "stale",
        severity: "attention",
        label: "Runner data is stale. Refresh to retry.",
      },
      "provider-stale",
    );
  for (const issue of pool.providerAuthErrors ?? [])
    add({
      id: issue.provider,
      severity: "critical",
      label: describeProviderAuthIssue(issue),
      href: settingsPageHref(issue.provider, session) ?? undefined,
    });
  if (pool.control?.policyNotice) {
    const issues = pool.control.policyNotice.issues;
    const href = policyIssuesHref(pool.id, issues, session);
    add(
      {
        id: "policy",
        severity: "attention",
        label: describePolicyIssues(issues),
        href: href === overview ? undefined : href,
      },
      "scaling-paused",
    );
  }
  if (pool.capped) {
    const href = poolFixHref(pool.id, "capacity", session);
    add({
      id: "cap",
      severity: "attention",
      label: `Scaling requested ${count(pool.capped.requested)} runners, but the ${pool.limitingPolicy === "adminCeiling" ? "maximum runners" : "maximum runners right now"} is ${count(pool.capped.maximum)}`,
      href: href === overview ? undefined : href,
    });
  }
  if (queue?.intakePaused)
    add({
      id: "paused",
      severity: "attention",
      label: "Job intake paused",
      href: jobs,
    });
  if (queue?.waitThresholdExceeded)
    add(
      {
        id: "delay",
        severity: "attention",
        label: `Queue wait exceeds ${formatWaitSeconds(queue.oldestWaitAlertThresholdSeconds)}`,
        href: jobs,
      },
      "queue-wait-high",
    );
  if (queue?.awaitingApproval)
    add({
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
    add({
      id: "held",
      severity: "attention",
      label: `${count(queue.held)} held GitHub ${queue.held === 1 ? "job" : "jobs"}`,
      href: jobs,
    });
  if (alerts)
    for (const alert of openActionableAlerts(alerts)) {
      if (alert.poolId !== pool.id) continue;
      const index = conditions.get(alertCondition(alert));
      const same = index === undefined ? undefined : items[index];
      if (index !== undefined && same) {
        if (!same.alert)
          items[index] = {
            ...same,
            alert,
            severity:
              alert.severity === "critical" ? "critical" : same.severity,
          };
        continue;
      }
      const link = safeAlertLink(alert, session)?.href;
      items.push({
        id: alert.key ?? alert.message,
        severity: alert.severity === "critical" ? "critical" : "attention",
        label: alert.message,
        // This page is the pool overview, so those alerts open Alerts instead.
        href: link && link !== overview ? link : "#/activity",
        alert,
      });
    }
  return items;
}

export const PoolOverview = memo(function PoolOverview({
  pool,
  jobs,
  period,
  alerts,
  session,
  queueError,
  queueSummary,
}: {
  pool: Pool;
  jobs?: JobsResponse | undefined;
  period: FleetPeriod;
  alerts?: AlertsPayload | undefined;
  /** Opens fix pages this viewer can use and acknowledges or dismisses alerts. */
  session?: AlertSession | null | undefined;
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
      <AlertAttentionList
        items={poolWarnings(pool, queue, alerts, session)}
        session={session}
      />
    </>
  );
});

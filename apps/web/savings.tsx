import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AnalyticsDashboardResponse } from "../../packages/metrics/analytics.ts";
import type { Pool } from "./fleet-model.ts";
import type { UsageResponse } from "./usage.tsx";
import { fetchJson, queries } from "./queries.ts";
import {
  activeRateCard,
  bunnyDefaultRateCardFallback,
  coveragePercent,
  parseDollars,
  type PoolJobInsightsView,
} from "./usage-model.ts";
import {
  spendReduction,
  buildPoolLeaderboard,
  costPerPass,
  evaluateRightSizing,
  evaluateScaleToZeroAction,
  poolIdleTotal,
  sizing,
  type PoolEfficiencyRow,
} from "./savings-model.ts";
import { savingsLabels } from "./dashboard-labels.ts";
import { dashboardHref } from "./dashboard-navigation.ts";
import { useDeletedPools } from "./deleted-pools.ts";
import {
  ActionButton,
  Alert,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  DataTable,
  type DataTableColumn,
  EmptyState,
  EntityLink,
  FormField,
  InfoTip,
  Input,
  NativeSelect,
  PageHeader,
  PageShell,
  StatCard,
  StatCardGrid,
  StatusBadge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  DetailsSheet,
  TechnicalDetails,
  TooltipHint,
  UnavailableState,
  type TechnicalDetailItem,
} from "./ui/index.ts";
import {
  formatMicrodollars,
  formatDollars,
  formatMebibytesAsGb,
  formatMillicores,
} from "./format.ts";

function useReport<T>(path: string, enabled = true) {
  return useQuery(
    {
      queryKey: ["savings", path],
      queryFn: ({ signal }) => fetchJson<T>(path, signal),
      enabled,
      staleTime: 30_000,
      refetchInterval: 300_000,
    },
    queries,
  );
}

const price = (n: number | null) => (n === null ? "—" : formatDollars(n));
const bytesPerMiB = 1024 * 1024;
const alignedDay = () => Math.floor(Date.now() / 86_400_000) * 86_400_000;

export function planSavingsRefresh(
  currentTo: number,
  nextTo: number,
  poolCount: number,
) {
  const rolledOver = nextTo !== currentTo;
  return {
    updateTo: rolledOver ? nextTo : null,
    refetchUsage: true,
    refetchWeek: !rolledOver,
    refetchPoolWeek: !rolledOver && poolCount > 0,
  };
}

export function projectMonthlyRunnerHours(
  data: UsageResponse | undefined,
  poolId: string | undefined,
): number | null {
  if (!data || !poolId || data.estimate.forecastUnavailable !== null)
    return null;
  const entry = data.estimate.pools.find((p) => p.poolId === poolId);
  const elapsedMs = data.estimate.through - data.period.start;
  const periodMs = data.period.end - data.period.start;
  if (!entry || elapsedMs <= 0 || periodMs <= 0) return null;
  return entry.runnerHours * (Math.max(elapsedMs, periodMs) / elapsedMs);
}

/** Savings projects the month only from the manager's forecast, never from a month with measurement gaps. */
export function forecastMonthEnd(data: UsageResponse | undefined) {
  return data?.estimate.forecast?.monthEndMicrodollars ?? null;
}

export async function runScaleToZeroApply(
  target: { name: string },
  apply: () => Promise<string>,
): Promise<string> {
  try {
    return await apply();
  } catch {
    return `Could not save scale-to-zero policy for ${target.name}.`;
  }
}

interface LeaderboardProps {
  rows: readonly PoolEfficiencyRow[];
  pools: readonly Pool[];
  capabilities?: ((pool: Pool) => readonly string[]) | undefined;
  applyScaleToZero?: ((pool: Pool) => Promise<string>) | undefined;
  openSettings?: ((pool: Pool) => void) | undefined;
  busyPoolId?: string | null | undefined;
  onApplyScaleToZero?: ((pool: Pool) => void) | undefined;
  fraction?: number;
  statusText?: string | undefined;
}

/** Per-pool efficiency figures shown in the leaderboard row's details sheet. */
export function efficiencyDetails(r: PoolEfficiencyRow): TechnicalDetailItem[] {
  return [
    { label: "Region", value: r.region },
    {
      label: "Measured idle cost as % of spend",
      value: r.idlePercent === null ? "—" : r.idlePercent + "%",
    },
    { label: "Passed jobs", value: r.passedJobs ?? "—" },
    { label: "Failed jobs", value: r.failedJobs ?? "—" },
    { label: "Cost per job", value: price(r.costPerJobUsd) },
    {
      label: savingsLabels.costPerBuildMinute,
      value: price(r.costPerBuildMinuteUsd),
    },
  ];
}

function leaderboardColumns({
  pools,
  capabilities,
  applyScaleToZero,
  openSettings,
  busyPoolId,
  onApplyScaleToZero,
  fraction = 50,
}: LeaderboardProps): DataTableColumn<PoolEfficiencyRow>[] {
  const poolMap = new Map(pools.map((p) => [p.id, p]));
  const canScale = (target: Pool) => {
    const allowed = capabilities?.(target);
    return Boolean(
      applyScaleToZero &&
      onApplyScaleToZero &&
      (!allowed || allowed.includes("edit-scaling-policy")),
    );
  };
  const scaleStatusColumn: DataTableColumn<PoolEfficiencyRow> = {
    id: "scale-status",
    header: "Scale to zero",
    cell: (r) => {
      const target = poolMap.get(r.poolId);
      if (!target || !canScale(target)) return null;
      const action =
        r.scaleToZeroAction ?? evaluateScaleToZeroAction(target, r);
      if (action.kind === "action") return null;
      return (
        <StatusBadge
          tone={action.reason === "maximum-zero" ? "attention" : "inactive"}
        >
          {action.text}
        </StatusBadge>
      );
    },
  };
  return [
    {
      id: "pool",
      header: "Pool",
      cell: (r) => (
        <EntityLink
          href={dashboardHref({ section: "pools", poolId: r.poolId })}
          deleted={poolMap.has(r.poolId) ? undefined : "pool"}
        >
          {r.poolName}
        </EntityLink>
      ),
    },
    {
      id: "status",
      header: "Scaling",
      cell: (r) => (
        <StatusBadge
          tone={
            r.scalingSummary === "Invalid policy" ? "attention" : "inactive"
          }
        >
          {r.scalingSummary}
        </StatusBadge>
      ),
    },
    {
      id: "spent",
      header: savingsLabels.spent7d,
      align: "right",
      cell: (r) => price(r.spendUsd),
    },
    {
      id: "idle",
      header: savingsLabels.idleCost,
      align: "right",
      cell: (r) => price(r.idleWasteUsd),
    },
    {
      id: "potential",
      header: "Opportunity",
      align: "right",
      cell: (r) =>
        r.idleWasteUsd === null
          ? "—"
          : formatDollars((r.idleWasteUsd * fraction) / 100),
    },
    {
      id: "details",
      header: "Details",
      cell: (r) => (
        <DetailsSheet
          label="Efficiency"
          triggerLabel={"Efficiency for " + r.poolName}
          title={"Efficiency · " + r.poolName}
          items={efficiencyDetails(r)}
        />
      ),
    },
    ...(applyScaleToZero && onApplyScaleToZero ? [scaleStatusColumn] : []),
    {
      id: "action",
      header: "Actions",
      cell: (r) => {
        const target = poolMap.get(r.poolId);
        if (!target) return null;
        const allowed = capabilities?.(target);
        const action =
          r.scaleToZeroAction ?? evaluateScaleToZeroAction(target, r);
        // Settings comes first so every row's buttons start in the same place.
        return (
          <div className="flex flex-wrap items-center gap-2">
            {openSettings && (!allowed || allowed.includes("view-policy")) && (
              <ActionButton
                icon="settings"
                variant="outline"
                size="sm"
                aria-label={"Settings for " + r.poolName}
                onClick={() => openSettings(target)}
              >
                Settings
              </ActionButton>
            )}
            {canScale(target) && action.kind === "action" && (
              <TooltipHint text={action.label + " " + action.detail}>
                <ActionButton
                  icon="apply"
                  variant="outline"
                  size="sm"
                  disabled={!!busyPoolId}
                  aria-label={
                    (busyPoolId === r.poolId ? "Saving…" : action.label) +
                    " for " +
                    r.poolName
                  }
                  onClick={() => onApplyScaleToZero?.(target)}
                >
                  {busyPoolId === r.poolId ? "Saving…" : action.label}
                </ActionButton>
              </TooltipHint>
            )}
          </div>
        );
      },
    },
  ];
}

export function PoolEfficiencyLeaderboard(props: LeaderboardProps) {
  const { rows, statusText } = props;
  return (
    <>
      {statusText && <Alert>{statusText}</Alert>}
      <DataTable
        rows={rows}
        rowKey={(r) => r.poolId}
        caption="Savings by pool"
        empty={{ message: "No pools with usage access." }}
        unavailableNote={
          rows.some((r) => r.idleWasteUsd === null || r.spendUsd === null)
            ? { message: "Dashes indicate missing prices or usage readings." }
            : undefined
        }
        columns={leaderboardColumns(props)}
      />
    </>
  );
}

interface SavingsProps {
  pools: readonly Pool[];
  sizingPage?: boolean;
  capabilities?: ((pool: Pool) => readonly string[]) | undefined;
  openSettings?: ((pool: Pool) => void) | undefined;
  openConfiguration?: ((pool: Pool) => void) | undefined;
  applyScaleToZero?: ((pool: Pool) => Promise<string>) | undefined;
}

export default function Savings(props: SavingsProps) {
  const { pools, sizingPage, applyScaleToZero } = props;
  // Keep writes locked across scope and sizing changes. Projection inputs reset by scope.
  const [scaleBusyPoolId, setScaleBusyPoolId] = useState<string | null>(null);
  const [scaleStatus, setScaleStatus] = useState("");
  function triggerApplyScaleToZero(target: Pool) {
    if (!applyScaleToZero || scaleBusyPoolId) return;
    if (
      !window.confirm(
        `Switch ${target.name} to scale to zero when idle (after 2 min idle)?`,
      )
    )
      return;
    setScaleBusyPoolId(target.id);
    setScaleStatus(`Saving scale-to-zero policy for ${target.name}…`);
    void runScaleToZeroApply(target, () => applyScaleToZero(target))
      .then((msg) => setScaleStatus(msg))
      .finally(() => setScaleBusyPoolId(null));
  }

  const [selected, select] = useState<string | null>(null);
  const pool =
    selected === null && pools.length === 1
      ? pools[0]
      : pools.find((p) => p.id === selected);
  const visible = pool ? [pool] : pools;
  const scope = pool ? "&pool=" + encodeURIComponent(pool.id) : "";
  const usage = useReport<UsageResponse>("/v1/usage?" + scope.slice(1));
  const link = (
    <Button asChild variant="outline">
      <a href={sizingPage ? "#/savings" : "#/savings/sizing"}>
        {sizingPage ? "Savings" : "Runner sizing"}
      </a>
    </Button>
  );
  const controls = (
    <div className="flex max-w-full min-w-0 flex-wrap items-end gap-2">
      <div className="max-w-52 min-w-0">
        <FormField label="Scope" htmlFor="savings-pool">
          <NativeSelect
            id="savings-pool"
            value={pool?.id ?? ""}
            onChange={(event) => select(event.target.value)}
          >
            <option value="">All visible pools</option>
            {pools.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </NativeSelect>
        </FormField>
      </div>
      {link}
    </div>
  );
  if (sizingPage) {
    const data = usage.data;
    const rate = data && activeRateCard(data.rateCards, usage.dataUpdatedAt);
    return (
      <PageShell
        header={<PageHeader as="h2" title="Runner sizing" actions={controls} />}
      >
        {usage.isPending && <EmptyState message="Loading job insights…" />}
        {usage.isError && (
          <UnavailableState
            message="Job insights failed to refresh."
            actionLabel="Retry"
            onAction={() => void usage.refetch()}
          />
        )}
        {!visible.length ? (
          <EmptyState message="No pools with usage access." />
        ) : (
          <Card>
            <CardHeader>
              <CardTitle>
                Runner limits · 7 days{" "}
                <InfoTip text="Suggestions add 25% above measured peaks and account for reported job pressure." />
              </CardTitle>
            </CardHeader>
            <CardContent>
              <Table aria-label="Runner sizing by pool">
                <TableHeader>
                  <TableRow>
                    <TableHead>Pool</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead align="right">Current CPU</TableHead>
                    <TableHead align="right">Suggested CPU</TableHead>
                    <TableHead align="right">Current memory</TableHead>
                    <TableHead align="right">Suggested memory</TableHead>
                    <TableHead>Details</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visible.map((p) => {
                    const caps = props.capabilities?.(p);
                    return (
                      <RunnerSizing
                        key={p.id}
                        poolId={p.id}
                        name={p.name}
                        runners={p.runners}
                        resourceLimits={p.resourceLimits}
                        podCeiling={p.podCeiling}
                        insightsMissing={usage.isError || !data?.jobInsights}
                        jobInsights={
                          data?.jobInsights?.pools.find(
                            (entry) => entry.poolId === p.id,
                          ) ?? null
                        }
                        rateCard={
                          rate ??
                          data?.defaultRateCard ??
                          bunnyDefaultRateCardFallback
                        }
                        monthlyRunnerHours={projectMonthlyRunnerHours(
                          data,
                          p.id,
                        )}
                        action={
                          props.openConfiguration &&
                          (!caps ||
                            caps.includes("set-runner-resources") ||
                            caps.includes("set-runner-name-pattern")) && (
                            <Button
                              variant="outline"
                              onClick={() => props.openConfiguration?.(p)}
                            >
                              Open runner limits
                            </Button>
                          )
                        }
                      />
                    );
                  })}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )}
      </PageShell>
    );
  }
  return (
    <SavingsReport
      key={scope}
      {...props}
      scale={{
        busyPoolId: scaleBusyPoolId,
        statusText: scaleStatus,
        onApplyScaleToZero: triggerApplyScaleToZero,
      }}
      scope={scope}
      visible={visible}
      controls={controls}
      usage={usage}
    />
  );
}

function SavingsReport({
  pools,
  capabilities,
  openSettings,
  applyScaleToZero,
  scope,
  scale,
  visible,
  controls,
  usage,
}: SavingsProps & {
  scope: string;
  scale: Pick<
    LeaderboardProps,
    "busyPoolId" | "statusText" | "onApplyScaleToZero"
  >;
  visible: readonly Pool[];
  controls: ReactNode;
  usage: ReturnType<typeof useReport<UsageResponse>>;
}) {
  const [fraction, setFraction] = useState(50);
  const [overhead, setOverhead] = useState("");
  // Stabilize the 7-day analytics window boundary so slider interactions never shift React Query keys,
  // while advancing automatically when a UTC day boundary crosses and the tab is visible.
  const [to, setTo] = useState(alignedDay);
  useEffect(() => {
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      const next = alignedDay();
      setTo((current) => (current === next ? current : next));
    }, 60_000);
    return () => clearInterval(id);
  }, []);

  const week = useReport<AnalyticsDashboardResponse>(
    `/v1/analytics?from=${to - 7 * 86_400_000}&to=${to}&group=fleet&metrics=cost,passed&compare=1` +
      scope,
  );
  const poolWeek = useReport<AnalyticsDashboardResponse>(
    `/v1/analytics?from=${to - 7 * 86_400_000}&to=${to}&group=pool&metrics=cost,idleCost,busyCost,passed,failed,perJob,perBuildMinute`,
    pools.length > 0,
  );
  const data = usage.data;
  const totals = data?.estimate.totals;
  const coverage = totals && coveragePercent(totals);
  const reports = week.data?.seriesLimited.length
    ? undefined
    : week.data?.reports;
  const unit = costPerPass(reports?.cost, reports?.passed);
  const extra = parseDollars(overhead);
  const projected = forecastMonthEnd(data);
  const failed = [usage, week, poolWeek].filter((q) => q.isError);

  const saved = spendReduction(reports?.cost);
  const deletedPools = useDeletedPools();
  // Across all pools, a deleted pool with spend in these 7 days stays listed under its stored name.
  const pastPools = scope
    ? []
    : [...deletedPools]
        .filter((id) =>
          poolWeek.data?.reports.cost?.current.some(
            (series) => series.id === id,
          ),
        )
        .map((id) => ({ id, name: id, region: "—", deleted: true as const }));
  const leaderboardRows = buildPoolLeaderboard(
    [...visible, ...pastPools],
    poolWeek.data?.reports,
  );
  // The headline idle cost is the sum of the pool rows below, for the same 7 days.
  const idle = poolIdleTotal(leaderboardRows);
  function refreshAll() {
    const plan = planSavingsRefresh(to, alignedDay(), pools.length);
    if (plan.refetchUsage) void usage.refetch();
    if (plan.updateTo !== null) setTo(plan.updateTo);
    if (plan.refetchWeek) void week.refetch();
    if (plan.refetchPoolWeek) void poolWeek.refetch();
  }

  return (
    <PageShell
      header={
        <PageHeader
          as="h2"
          title={savingsLabels.pageTitle}
          actions={controls}
        />
      }
    >
      {(usage.isPending ||
        week.isPending ||
        (pools.length > 0 && poolWeek.isPending)) && (
        <EmptyState message="Loading savings…" />
      )}
      {failed.length > 0 && (
        <UnavailableState
          message="Some estimates failed to refresh."
          actionLabel="Retry"
          onAction={refreshAll}
        />
      )}
      <StatCardGrid>
        <StatCard
          label="Savings so far"
          value={saved === null ? "—" : formatDollars(saved)}
          detail={
            saved === null
              ? "Needs two fully priced weeks"
              : saved < 0
                ? "Spend rose vs prior 7 days"
                : "Last 7 days vs prior 7"
          }
          help="Measured against the prior 7 days: their estimated spend minus the last 7 days’, reflecting changes in workload and prices, including saved custom prices."
        />
        <StatCard
          label="Savings opportunity"
          value={idle ? formatDollars((idle.amount * fraction) / 100) : "—"}
          detail={
            idle
              ? fraction + "% of idle time removed"
              : "Needs measured idle costs"
          }
          help={
            "Measured against the last 7 days’ idle cost: what removing the Idle reduction share of idle runner time would have saved. " +
            savingsLabels.coldStartsNote
          }
        />
        <StatCard
          label={savingsLabels.idleCost7d}
          value={idle ? formatDollars(idle.amount) : "—"}
          detail={
            idle
              ? idle.pools === idle.listed
                ? "Sum of pools below"
                : "Sum of " + idle.pools + " of " + idle.listed + " pools"
              : "No priced idle time"
          }
          help="Idle and paused runner time in the last 7 days. It is the sum of the idle costs in Savings by pool."
        />
        <StatCard
          label={savingsLabels.costPerSuccess7d}
          value={unit ? formatDollars(unit.amount) : "—"}
          detail={
            unit
              ? unit.count + " matched successful jobs"
              : "Needs matched spend and jobs"
          }
        />
      </StatCardGrid>
      <Card>
        <CardHeader>
          <CardTitle>Savings by pool</CardTitle>
          <FormField
            htmlFor="idle-share"
            label={"Idle reduction · " + fraction + "%"}
            help="Models removing this share of the idle runner time measured in the last 7 days. Each opportunity is this share of that idle cost."
          >
            <Input
              id="idle-share"
              type="range"
              min="0"
              max="100"
              step="5"
              value={fraction}
              onChange={(e) => setFraction(e.target.valueAsNumber)}
            />
          </FormField>
        </CardHeader>
        <CardContent>
          <PoolEfficiencyLeaderboard
            rows={leaderboardRows}
            pools={visible}
            fraction={fraction}
            capabilities={capabilities}
            applyScaleToZero={applyScaleToZero}
            openSettings={openSettings}
            {...scale}
          />
        </CardContent>
      </Card>
      <TechnicalDetails
        label="Monthly projection"
        items={[
          {
            label: "Month to date",
            value: totals?.pricedMinutes.any
              ? formatMicrodollars(totals.cost.total)
              : "—",
          },
          {
            label: "Measured time",
            value: coverage == null ? "—" : coverage + "%",
          },
          {
            label: "Projected month",
            value: projected === null ? "—" : formatMicrodollars(projected),
          },
        ]}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <FormField
            htmlFor="hosting"
            label={savingsLabels.hostingCostLabel}
            help="Hosting is added to the monthly runner forecast for this scope."
            error={
              overhead && extra === null
                ? "Enter a nonnegative dollar amount."
                : undefined
            }
          >
            <Input
              id="hosting"
              inputMode="decimal"
              placeholder={savingsLabels.hostingCostPlaceholder}
              value={overhead}
              aria-invalid={!!overhead && extra === null}
              onChange={(e) => setOverhead(e.target.value)}
            />
          </FormField>
          <FormField htmlFor="projected" label={savingsLabels.totalMonthlyCost}>
            <output id="projected">
              {projected !== null && extra !== null
                ? formatMicrodollars(projected + extra)
                : "—"}
            </output>
          </FormField>
        </div>
        <a href="#/usage/overview">Costs and coverage</a>
      </TechnicalDetails>
    </PageShell>
  );
}

export interface RunnerSizingProps {
  poolId: string;
  name?: string;
  action?: ReactNode;
  runners: Pool["runners"];
  resourceLimits?: Pool["resourceLimits"];
  podCeiling?: Pool["podCeiling"];
  insightsMissing?: boolean;
  jobInsights?: PoolJobInsightsView | null;
  rateCard?: { cpuCoreHour: number; ramBlockHour: number } | null;
  monthlyRunnerHours?: number | null;
}

export function RunnerSizing(props: RunnerSizingProps) {
  if (props.runners === null)
    return (
      <SizingRow
        {...props}
        status={<StatusBadge tone="attention">Runner list missing</StatusBadge>}
      />
    );
  return <ObservedSizing {...props} runners={props.runners} />;
}

function SizingRow({
  name,
  poolId,
  resourceLimits,
  action,
  status,
  cpu,
  ram,
  children,
}: RunnerSizingProps & {
  status: ReactNode;
  cpu?: ReactNode;
  ram?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <TableRow>
      <TableCell>
        <a href={dashboardHref({ section: "pools", poolId })}>
          {name ?? poolId}
        </a>
      </TableCell>
      <TableCell>{status}</TableCell>
      <TableCell align="right">
        {resourceLimits?.cpuMillis == null
          ? "Bunny maximum"
          : formatMillicores(resourceLimits.cpuMillis)}
      </TableCell>
      <TableCell align="right">{cpu ?? "—"}</TableCell>
      <TableCell align="right">
        {resourceLimits?.memoryMiB == null
          ? "Bunny maximum"
          : formatMebibytesAsGb(resourceLimits.memoryMiB)}
      </TableCell>
      <TableCell align="right">{ram ?? "—"}</TableCell>
      <TableCell>
        <div className="grid gap-2">
          {children}
          {action}
        </div>
      </TableCell>
    </TableRow>
  );
}

/** Right-sizing evidence for one observed pool, including the row's detail items. */
export function sizingEvidence(
  props: RunnerSizingProps & { runners: NonNullable<Pool["runners"]> },
  report: AnalyticsDashboardResponse | undefined,
) {
  const {
    runners,
    resourceLimits,
    podCeiling,
    jobInsights,
    rateCard,
    monthlyRunnerHours,
  } = props;
  const seriesLimited = (report?.seriesLimited.length ?? 0) > 0;
  const cpuTelemetryPeak =
    jobInsights?.maxCpuCores != null ? jobInsights.maxCpuCores * 1000 : null;
  const ramTelemetryPeak =
    jobInsights?.maxPeakMemoryBytes != null
      ? jobInsights.maxPeakMemoryBytes / bytesPerMiB
      : null;

  const cpu = sizing(report?.reports.cpuPeak, runners, 1000, 100, {
    telemetryPeak: cpuTelemetryPeak,
    ...(jobInsights?.jobCount !== undefined
      ? { telemetryJobs: jobInsights.jobCount }
      : {}),
    seriesLimited,
  });
  const ram = sizing(report?.reports.ramPeak, runners, 1024, 64, {
    telemetryPeak: ramTelemetryPeak,
    ...(jobInsights?.jobCount !== undefined
      ? { telemetryJobs: jobInsights.jobCount }
      : {}),
    seriesLimited,
  });

  const advice = evaluateRightSizing({
    cpu,
    ram,
    ...(resourceLimits !== undefined ? { limits: resourceLimits } : {}),
    ...(podCeiling !== undefined ? { podCeiling } : {}),
    ...(jobInsights !== undefined ? { insights: jobInsights } : {}),
    ...(rateCard !== undefined ? { rateCard } : {}),
    ...(monthlyRunnerHours !== undefined ? { monthlyRunnerHours } : {}),
  });

  const throttled = advice.cpu.status === "cpu-throttled";
  const oom = advice.ram.status === "oom-risk";
  const stats = (item: typeof advice.cpu | typeof advice.ram) =>
    [
      incomplete
        ? "Job evidence missing"
        : item.confidence === "high"
          ? savingsLabels.highConfidence
          : savingsLabels.lowConfidence,
      item.metricSamples + " readings",
      item.jobSamples + " jobs",
      item.headroomPercent === null ? "" : item.headroomPercent + "% spare",
    ]
      .filter(Boolean)
      .join(" · ");
  // A failed or pending usage read can hide pressure vetoes, even with good peak samples.
  const incomplete = props.insightsMissing;
  const savings = incomplete
    ? null
    : advice.estimatedMonthlySavingsMicrodollars;
  const details: TechnicalDetailItem[] = [
    ...(cpu
      ? [
          {
            label: "CPU peak",
            value: formatMillicores(Math.ceil(cpu.peak)),
          },
          { label: "CPU evidence", value: stats(advice.cpu) },
        ]
      : []),
    ...(ram
      ? [
          {
            label: "Memory peak",
            value: formatMebibytesAsGb(Math.ceil(ram.peak)),
          },
          { label: "Memory evidence", value: stats(advice.ram) },
        ]
      : []),
    ...(advice.cpu.warning
      ? [{ label: "CPU pressure", value: advice.cpu.warning }]
      : []),
    ...(advice.ram.warning
      ? [{ label: "Memory pressure", value: advice.ram.warning }]
      : []),
    ...(savings !== null
      ? [
          {
            label: "Potential monthly savings",
            value: formatMicrodollars(savings),
          },
        ]
      : []),
  ];
  return {
    seriesLimited,
    cpu,
    ram,
    advice,
    throttled,
    oom,
    incomplete,
    details,
  };
}

function ObservedSizing(
  props: RunnerSizingProps & { runners: NonNullable<Pool["runners"]> },
) {
  const resources = useReport<AnalyticsDashboardResponse>(
    "/v1/analytics?range=7d&group=runner&metrics=cpuPeak,ramPeak&pool=" +
      encodeURIComponent(props.poolId),
  );
  if (resources.isPending)
    return (
      <SizingRow
        {...props}
        status={<StatusBadge tone="active">Loading runner usage…</StatusBadge>}
      />
    );
  const {
    seriesLimited,
    cpu,
    ram,
    advice,
    throttled,
    oom,
    incomplete,
    details,
  } = sizingEvidence(props, resources.data);
  const label = props.name ?? props.poolId;
  return (
    <SizingRow
      {...props}
      status={
        <div className="grid justify-items-start gap-1">
          {resources.isError && (
            <StatusBadge tone="attention">Refresh failed</StatusBadge>
          )}
          {oom && (
            <StatusBadge tone="critical">
              {advice.ram.atCeiling
                ? savingsLabels.atMaxMemory
                : "Memory may run out"}
            </StatusBadge>
          )}
          {throttled && (
            <StatusBadge tone="attention">
              {advice.cpu.atCeiling
                ? savingsLabels.atMaxCpu
                : "CPU is the limit"}
            </StatusBadge>
          )}
          {seriesLimited && (
            <StatusBadge tone="attention">
              Runner series limit reached
            </StatusBadge>
          )}
          {incomplete && !oom && !throttled && !seriesLimited && (
            <StatusBadge tone="attention">Needs job data</StatusBadge>
          )}
          {!throttled &&
            !oom &&
            !resources.isError &&
            !seriesLimited &&
            !incomplete && (
              <StatusBadge
                tone={
                  cpu &&
                  ram &&
                  cpu.confidence === "high" &&
                  ram.confidence === "high"
                    ? "good"
                    : "inactive"
                }
              >
                {!cpu && !ram
                  ? "Missing readings"
                  : !cpu
                    ? "Missing CPU"
                    : !ram
                      ? "Missing memory"
                      : cpu.confidence === "partial" ||
                          ram.confidence === "partial"
                        ? savingsLabels.lowConfidence
                        : savingsLabels.highConfidence}
              </StatusBadge>
            )}
        </div>
      }
      cpu={
        incomplete || advice.cpu.recommendedMillis === null
          ? null
          : formatMillicores(advice.cpu.recommendedMillis)
      }
      ram={
        incomplete || advice.ram.recommendedMiB === null
          ? null
          : formatMebibytesAsGb(advice.ram.recommendedMiB)
      }
    >
      {resources.isError && (
        <Button variant="outline" onClick={() => void resources.refetch()}>
          Retry
        </Button>
      )}
      {(cpu || ram || oom || throttled) && (
        <DetailsSheet
          label="Peaks and advice"
          triggerLabel={"Peaks and advice for " + label}
          title={"Peaks and advice · " + label}
          items={details}
        />
      )}
    </SizingRow>
  );
}

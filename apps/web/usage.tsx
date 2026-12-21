import { useState, type ReactNode } from "react";
import { CancelledError, useQuery } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import type { UsageTotals } from "../../packages/control/budget/usage.ts";
import type { VolumeEstimate } from "../../packages/control/store/usage.ts";
import type { AnalyticsDashboardResponse } from "../../packages/metrics/analytics.ts";
import { costsLabels } from "./dashboard-labels.ts";
import {
  dashboardHref,
  usageTabs,
  type UsageTab,
} from "./dashboard-navigation.ts";
import { Budgets, type BudgetEditor } from "./budgets.tsx";
import { RegionalTransferCard } from "./regional-transfer.tsx";
import {
  buildRegionalTransferComparison,
  formatTransferGb,
  poolIdleCosts,
  poolIdleTotal,
} from "./savings-model.ts";
import {
  Alert,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  DataTable,
  type DataTableColumn,
  EmptyState,
  FormField,
  IconButton,
  InfoTip,
  NativeSelect,
  PageHeader,
  PageShell,
  ShareBar,
  StatCard,
  StatCardGrid,
  StatusBadge,
  TabBar,
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
  DetailsSheet,
  TechnicalDetails,
  UnavailableState,
} from "./ui/index.ts";
import type { EditorSession } from "./settings.ts";
import {
  classifyTransportError,
  fetchJson,
  fetchResponse,
  ManagerRequestError,
  queries,
} from "./queries.ts";
import {
  activeRateCard,
  buildUsageCsv,
  buildUsageJson,
  computeBudgetRunway,
  coveragePercent,
  dailyBurnRate,
  describePricingSource,
  detectSpendAnomaly,
  formatSpendAxisTick,
  minimumProjectionCoverage,
  projectMonth,
  recentMonths,
  regionalEgressForCode,
  spendAxisTicks,
  type BudgetView,
  type DefaultRateCardView,
  type PoolJobInsightsView,
  type PricingSource,
  type RateCardHistoryView,
  type SpendAnomaly,
} from "./usage-model.ts";
import {
  buildUsageHistoryCsv,
  UsageHistoryPanel,
  type HistoryReport,
} from "./usage-history.tsx";
import { AnalyticsDashboard } from "./history.tsx";
import {
  formatDisplaySizeLabel,
  formatDollars,
  formatHours,
  formatMicrodollars,
  formatMicrodollarsPrecise,
  dateTime,
  twoDecimals,
  wholeNumber,
} from "./format.ts";

export interface UsagePoolEntry extends UsageTotals {
  poolId: string;
  sizes?: Array<{ size: string } & UsageTotals>;
}

export interface UsageSizeEntry extends UsageTotals {
  size: string;
  pools?: Array<{ poolId: string } & UsageTotals>;
}

export interface UsageResponse {
  period: { start: number; end: number; current: boolean };
  estimate: {
    from?: number;
    through: number;
    totals: UsageTotals;
    pools: UsagePoolEntry[];
    sizes?: UsageSizeEntry[];
    regions?: Array<{ region: string } & UsageTotals>;
    days?: Array<{ dayStart: number } & UsageTotals>;
    complete: boolean;
    pricingSource?: PricingSource;
    forecast: {
      monthEndMicrodollars: number;
      lookbackDays: number;
      dailyAverageMicrodollars?: number;
    } | null;
    forecastUnavailable:
      "too-early" | "insufficient-coverage" | "unpriced" | null;
    source: "unverified" | "validated-estimate";
    measured: boolean;
    lastCollectedAt: number | null;
  };
  defaultRateCard?: DefaultRateCardView;
  rateCards: Array<{
    effectiveFrom: number;
    cpuCoreHour: number;
    ramBlockHour: number;
    egressGb: number;
    changedAt?: number;
  }>;
  rateCardHistory?: RateCardHistoryView[];
  volumeEstimate?: VolumeEstimate;
  provider: {
    monthlyCost: number | null;
    apps: number;
    observedAt: number | null;
    note: string;
  };
  jobInsights?: {
    source: "runner-reported";
    windowDays: number;
    from: number;
    to: number;
    pools: PoolJobInsightsView[];
  };
  assumptions: string[];
}

const runnerHours = (minutes: number) =>
  `${twoDecimals.format(minutes / 60)} runner hour${minutes === 60 ? "" : "s"}`;
function hasTransfer(totals: UsageTotals) {
  return (
    totals.pricedMinutes.egress > 0 ||
    totals.completePodMinutes > 0 ||
    totals.egressGb > 0
  );
}

function UsageRow({
  name,
  totals,
  priced,
  showJobs,
  shareOf,
  parent = false,
  subrow = false,
  expandable = false,
  expanded = false,
  onToggle,
}: {
  name: string;
  totals: UsageTotals;
  priced: boolean;
  showJobs: boolean;
  /** Total spend this row is a share of; the totals row leaves it out. */
  shareOf?: number;
  /** A pool or size row whose child rows are shown under it. */
  parent?: boolean;
  subrow?: boolean;
  expandable?: boolean;
  expanded?: boolean;
  onToggle?: () => void;
}) {
  const cost = (metric: keyof UsageTotals["cost"]) => {
    const minutes = totals.pricedMinutes[metric === "total" ? "any" : metric];
    return minutes ? formatMicrodollars(totals.cost[metric]) : "—";
  };
  return (
    <TableRow variant={parent ? "group" : "default"}>
      <TableCell>
        {expandable && onToggle ? (
          <Button variant="ghost" aria-expanded={expanded} onClick={onToggle}>
            {expanded ? "−" : "+"} {name}
          </Button>
        ) : subrow ? (
          <span className="ps-4 text-[var(--muted)]">{name}</span>
        ) : (
          name
        )}
      </TableCell>
      <TableCell>
        <StatusBadge
          tone={
            totals.unpricedPodMinutes
              ? "attention"
              : totals.pricedMinutes.any
                ? "good"
                : "inactive"
          }
        >
          {totals.unpricedPodMinutes
            ? totals.pricedMinutes.any
              ? "Partly priced"
              : costsLabels.noPriceSet
            : totals.pricedMinutes.any
              ? "Priced"
              : "No measurements"}
        </StatusBadge>
      </TableCell>
      <TableCell align="right">{formatHours(totals.runnerHours)}</TableCell>
      {showJobs && (
        <TableCell align="right">
          {totals.jobs === undefined ? "—" : twoDecimals.format(totals.jobs)}
        </TableCell>
      )}
      {priced && <TableCell align="right">{cost("total")}</TableCell>}
      {priced && (
        <TableCell>
          {shareOf !== undefined && totals.pricedMinutes.any > 0 && (
            <ShareBar value={totals.cost.total} total={shareOf} />
          )}
        </TableCell>
      )}
      <TableCell>
        <DetailsSheet
          label="Resources"
          triggerLabel={"Resources for " + name}
          title={"Resources · " + name}
          items={[
            {
              label: costsLabels.columns.cpuHours.label,
              value: twoDecimals.format(totals.coreHours),
            },
            {
              label: costsLabels.columns.memoryGbHours.label,
              value: twoDecimals.format(totals.ramGbHours),
            },
            {
              label: sentLabel,
              value: hasTransfer(totals)
                ? formatTransferGb(totals.egressGb)
                : "—",
            },
            ...(priced
              ? [
                  { label: "CPU cost", value: cost("cpu") },
                  { label: "Memory cost", value: cost("ram") },
                  { label: "Transfer cost", value: cost("egress") },
                ]
              : []),
          ]}
        />
      </TableCell>
    </TableRow>
  );
}

function buildSizeGroupsFromPools(
  pools: readonly UsagePoolEntry[],
): UsageSizeEntry[] {
  const map = new Map<string, Array<{ poolId: string } & UsageTotals>>();
  for (const pool of pools) {
    for (const sizeEntry of pool.sizes ?? []) {
      const list = map.get(sizeEntry.size) ?? [];
      list.push({ ...sizeEntry, poolId: pool.poolId });
      map.set(sizeEntry.size, list);
    }
  }
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([size, poolEntries]) => {
      const sum: UsageTotals = {
        coreHours: 0,
        ramBlockHours: 0,
        ramGbHours: 0,
        egressGb: 0,
        runnerHours: 0,
        jobs: 0,
        expectedPodMinutes: 0,
        completePodMinutes: 0,
        unpricedPodMinutes: 0,
        pricedMinutes: { any: 0, cpu: 0, ram: 0, egress: 0 },
        cost: { cpu: 0, ram: 0, egress: 0, total: 0 },
      };
      for (const entry of poolEntries) {
        sum.coreHours += entry.coreHours;
        sum.ramBlockHours += entry.ramBlockHours;
        sum.ramGbHours += entry.ramGbHours;
        sum.egressGb += entry.egressGb;
        sum.jobs = (sum.jobs ?? 0) + (entry.jobs ?? 0);
        sum.expectedPodMinutes += entry.expectedPodMinutes;
        sum.completePodMinutes += entry.completePodMinutes;
        sum.unpricedPodMinutes += entry.unpricedPodMinutes;
        sum.pricedMinutes.any += entry.pricedMinutes.any;
        sum.pricedMinutes.cpu += entry.pricedMinutes.cpu;
        sum.pricedMinutes.ram += entry.pricedMinutes.ram;
        sum.pricedMinutes.egress += entry.pricedMinutes.egress;
        sum.cost.cpu += entry.cost.cpu;
        sum.cost.ram += entry.cost.ram;
        sum.cost.egress += entry.cost.egress;
        sum.cost.total += entry.cost.total;
      }
      sum.runnerHours = sum.expectedPodMinutes / 60;
      return { size, ...sum, pools: poolEntries };
    });
}

export type UsageGroupBy = "pool" | "size";

export function UsageTable({
  estimate,
  initialGroupBy = "pool",
}: {
  estimate: UsageResponse["estimate"];
  initialGroupBy?: UsageGroupBy;
}) {
  const [groupBy, setGroupBy] = useState<UsageGroupBy>(initialGroupBy);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const { totals } = estimate;
  const priced = totals.pricedMinutes.any > 0;
  const sizeGroups =
    estimate.sizes && estimate.sizes.length > 0
      ? estimate.sizes
      : buildSizeGroupsFromPools(estimate.pools);
  const hasSizes =
    sizeGroups.length > 0 ||
    estimate.pools.some((entry) => (entry.sizes?.length ?? 0) > 0);
  const showJobs =
    totals.jobs !== undefined ||
    estimate.pools.some((entry) => entry.jobs !== undefined);
  const toggleGroup = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const activeGroupBy: UsageGroupBy = hasSizes ? groupBy : "pool";
  // Shares are of the rows shown, so top-level rows add up to 100%.
  const shareOf = (activeGroupBy === "pool" ? estimate.pools : sizeGroups)
    .filter((entry) => entry.pricedMinutes.any > 0)
    .reduce((sum, entry) => sum + entry.cost.total, 0);

  return (
    <Card>
      <CardContent>
        {hasSizes && (
          <div
            role="group"
            aria-label="Group costs by"
            className="flex flex-wrap gap-2"
          >
            {(["pool", "size"] as const).map((group) => (
              <Button
                key={group}
                aria-pressed={group === activeGroupBy}
                variant={group === activeGroupBy ? "default" : "outline"}
                onClick={() => setGroupBy(group)}
              >
                {group === "pool" ? "By pool" : "By size"}
              </Button>
            ))}
          </div>
        )}
        {!priced ? (
          <EmptyState
            message={
              totals.unpricedPodMinutes
                ? "No Bunny prices cover this usage."
                : "No runner measurements to price yet."
            }
          />
        ) : totals.unpricedPodMinutes > 0 ? (
          <UnavailableState
            message={
              runnerHours(totals.unpricedPodMinutes) + " without prices."
            }
          />
        ) : null}
        <Table
          aria-label={
            activeGroupBy === "size" ? "Costs by size" : "Costs by pool"
          }
        >
          <TableHeader>
            <TableRow>
              <TableHead>
                {activeGroupBy === "size" ? "Size and pool" : "Pool and size"}
              </TableHead>
              <TableHead>Status</TableHead>
              <TableHead align="right">
                Runner hours{" "}
                <InfoTip text={costsLabels.columns.runnerHours.tooltip} />
              </TableHead>
              {showJobs && <TableHead align="right">Jobs</TableHead>}
              {priced && <TableHead align="right">Total</TableHead>}
              {priced && <TableHead>Share of spend</TableHead>}
              <TableHead>Details</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {activeGroupBy === "pool"
              ? estimate.pools.flatMap((entry) => {
                  const subSizes = entry.sizes ?? [];
                  const expandable = subSizes.length > 0;
                  const key = `pool:${entry.poolId}`;
                  const expanded = expandable && !collapsed.has(key);
                  return [
                    <UsageRow
                      key={key}
                      name={entry.poolId}
                      totals={entry}
                      priced={priced}
                      showJobs={showJobs}
                      shareOf={shareOf}
                      parent={expanded}
                      expandable={expandable}
                      expanded={expanded}
                      onToggle={() => toggleGroup(key)}
                    />,
                    ...(expanded
                      ? subSizes.map((sub) => (
                          <UsageRow
                            key={`${key}:${sub.size}`}
                            name={formatDisplaySizeLabel(sub.size)}
                            totals={sub}
                            priced={priced}
                            showJobs={showJobs}
                            shareOf={shareOf}
                            subrow
                          />
                        ))
                      : []),
                  ];
                })
              : sizeGroups.flatMap((entry) => {
                  const subPools = entry.pools ?? [];
                  const expandable = subPools.length > 0;
                  const key = `size:${entry.size}`;
                  const expanded = expandable && !collapsed.has(key);
                  return [
                    <UsageRow
                      key={key}
                      name={formatDisplaySizeLabel(entry.size)}
                      totals={entry}
                      priced={priced}
                      showJobs={showJobs}
                      shareOf={shareOf}
                      parent={expanded}
                      expandable={expandable}
                      expanded={expanded}
                      onToggle={() => toggleGroup(key)}
                    />,
                    ...(expanded
                      ? subPools.map((sub) => (
                          <UsageRow
                            key={`${key}:${sub.poolId}`}
                            name={sub.poolId}
                            totals={sub}
                            priced={priced}
                            showJobs={showJobs}
                            shareOf={shareOf}
                            subrow
                          />
                        ))
                      : []),
                  ];
                })}
          </TableBody>
          {(activeGroupBy === "pool"
            ? estimate.pools.length !== 1
            : sizeGroups.length !== 1) && (
            <TableFooter>
              <UsageRow
                name="All shown pools"
                totals={totals}
                priced={priced}
                showJobs={showJobs}
              />
            </TableFooter>
          )}
        </Table>
      </CardContent>
    </Card>
  );
}

function usageQuery<T>(path: string, ...key: string[]) {
  const endpoint = path.replace(/\?.*/, "");
  return {
    queryKey: ["manager-usage", ...key],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      try {
        const response = await fetchResponse(path, signal);
        if (!response.ok)
          throw new ManagerRequestError("http", endpoint, response.status);
        return (await response.json()) as T;
      } catch (error) {
        if (error instanceof SyntaxError)
          throw new ManagerRequestError("parse", endpoint);
        throw classifyTransportError(error, endpoint, signal);
      }
    },
    retry: (attempt: number, error: Error) =>
      attempt === 0 &&
      error instanceof ManagerRequestError &&
      (error.kind === "timeout" || error.kind === "network"),
    retryDelay: 0,
  };
}

function usageFailure(error: unknown) {
  if (error instanceof ManagerRequestError) {
    if (error.kind === "http") return `HTTP ${error.status}`;
    if (error.kind === "timeout") return "Request timed out.";
    if (error.kind === "network") return "Network error.";
  }
  return "Invalid response.";
}

function historyQuery(scope: string) {
  const params = new URLSearchParams({ history: "1" });
  if (scope) params.set("pool", scope);
  return usageQuery<HistoryReport>("/v1/usage?" + params, "history", scope);
}

/** Each pool's idle spend over a range, totalled per pool as Savings does. */
export function idleCostQuery(scope: string, from: number, to: number) {
  const params = new URLSearchParams({
    from: String(from),
    to: String(to),
    group: "pool",
    metrics: "idleCost",
  });
  if (scope) params.set("pool", scope);
  return {
    queryKey: ["manager-usage", "idle", scope, from, to],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      fetchJson<AnalyticsDashboardResponse>("/v1/analytics?" + params, signal),
  };
}

/** The current month's idle cost so far, from its start to the measured-through time. */
export function idleCostRange(data: UsageResponse) {
  const to =
    Math.floor(Math.min(data.estimate.through, data.period.end) / 300_000) *
    300_000;
  return { from: data.period.start, to };
}

function UsageSummary({ data, pool }: { data: UsageResponse; pool: string }) {
  const { estimate, provider, period, volumeEstimate } = data;
  const volumes =
    volumeEstimate?.gbHours || volumeEstimate?.unknownApps
      ? volumeEstimate
      : null;
  const { totals } = estimate;
  const coverage = coveragePercent(totals);
  const priced = totals.pricedMinutes.any > 0;
  // A finished month's idle spend comes from the history service for the same UTC month and grant.
  const history = useQuery(
    {
      ...historyQuery(pool),
      enabled: priced && !period.current,
      staleTime: 60_000,
    },
    queries,
  );
  const month = utcDate(period.start).slice(0, 7);
  const row = history.data?.months?.find((m) => m.month === month);
  // The month in progress is always partial there, so measure its idle spend so far instead.
  const range = idleCostRange(data);
  const sofar = useQuery(
    {
      ...idleCostQuery(pool, range.from, range.to),
      enabled: priced && period.current && range.to > range.from,
      staleTime: 60_000,
    },
    queries,
  );
  const idleReport = sofar.data?.reports.idleCost;
  const idleSoFar = poolIdleTotal(
    poolIdleCosts(
      idleReport,
      estimate.pools.map((entry) => entry.poolId),
    ),
  );
  const projection = projectMonth(data);
  const pricing = describePricingSource(
    estimate.pricingSource,
    Boolean(activeRateCard(data.rateCards, estimate.through)),
  );
  return (
    <>
      {coverage === null && provider.monthlyCost === null && !volumes ? (
        <EmptyState message="No runner measurements for this month." />
      ) : (
        <StatCardGrid>
          <StatCard
            label={
              period.current
                ? "Estimated month to date"
                : "Estimated month total"
            }
            value={priced ? formatMicrodollars(totals.cost.total) : "—"}
            detail={
              priced
                ? runnerHours(totals.pricedMinutes.any) + " priced"
                : totals.unpricedPodMinutes
                  ? "Missing prices"
                  : "No measured usage"
            }
            help={pricing}
          />
          {period.current && (
            <StatCard
              label="Projected month"
              value={
                projection.kind === "unavailable"
                  ? "—"
                  : formatMicrodollars(projection.microdollars)
              }
              detail={
                projection.kind === "forecast"
                  ? "Last " + projection.lookbackDays + " complete UTC days"
                  : projection.kind === "measured-pace"
                    ? projection.coverage + "% measured"
                    : projection.reason === "unpriced"
                      ? "Missing recent prices"
                      : projection.reason === "too-early"
                        ? "Needs one full day"
                        : projection.reason === "insufficient-coverage"
                          ? "Too many measurement gaps" +
                            (projection.coverage === null
                              ? ""
                              : " · " + projection.coverage + "% measured")
                          : "Needs one measured full day"
              }
              help={
                projection.kind === "measured-pace"
                  ? "Spend so far plus the recent daily average for the rest of the month. Unmeasured minutes aren’t priced, so it may run low."
                  : projection.kind === "unavailable" &&
                      projection.reason === "insufficient-coverage"
                    ? "A projection needs at least " +
                      minimumProjectionCoverage +
                      "% of runner time measured."
                    : undefined
              }
            />
          )}
          {priced &&
            (period.current ? (
              <StatCard
                label="Idle cost month to date"
                value={idleSoFar ? formatDollars(idleSoFar.amount) : "—"}
                detail={
                  sofar.isError
                    ? "Idle cost failed to refresh"
                    : sofar.isPending && range.to > range.from
                      ? "Loading idle cost…"
                      : sofar.data?.seriesLimited.includes("idleCost")
                        ? "Too many pools to total"
                        : idleReport?.rateCardMissing
                          ? "Missing prices"
                          : !idleSoFar
                            ? "No activity records yet"
                            : idleSoFar.pools === idleSoFar.listed
                              ? "Sum of pools"
                              : "Sum of " +
                                idleSoFar.pools +
                                " of " +
                                idleSoFar.listed +
                                " pools"
                }
                help="Idle and paused runner time so far this UTC month: the sum of each pool’s idle cost in its fully measured intervals, as on Savings. Intervals without activity records are left out."
              />
            ) : (
              <StatCard
                label="Idle cost"
                value={
                  row?.idleCost == null ? "—" : formatMicrodollars(row.idleCost)
                }
                detail={
                  history.isError
                    ? "History failed to refresh"
                    : history.isPending
                      ? "Loading history…"
                      : row?.partial
                        ? "Partial month"
                        : row?.idleCost == null
                          ? "Missing activity records"
                          : month + " UTC"
                }
                help="Idle and busy estimates require recorded activity."
              />
            ))}
          {coverage !== null && (
            <StatCard
              label="Measured"
              value={coverage + "%"}
              detail={
                estimate.complete
                  ? "Of runner minutes"
                  : "Measurement gaps excluded"
              }
            />
          )}
          {!priced && coverage !== null && (
            <StatCard
              label="Runner hours"
              value={formatHours(totals.runnerHours)}
            />
          )}
          {volumes && (
            <StatCard
              label="Volume estimate"
              value={
                volumes.costMicrodollars === null
                  ? "—"
                  : formatMicrodollars(volumes.costMicrodollars)
              }
              detail={
                volumes.gbHours === null
                  ? "Missing allocation records"
                  : twoDecimals.format(volumes.gbHours) +
                    " GB-hours" +
                    (volumes.unknownApps ? " · gaps" : "")
              }
              tone={volumes.unknownApps ? "attention" : "default"}
              help={`Requested storage at ${formatMicrodollarsPrecise(volumes.microdollarsPerGbMonth)}/GB-month per replica, separate from runner totals and budgets. Gaps include missing records and forced deletions, where the estimate stops when Bunny accepts the request.`}
            />
          )}
          {provider.monthlyCost !== null && (
            <StatCard
              label="Bunny reported"
              value={formatDollars(provider.monthlyCost)}
              detail={provider.apps + " app" + (provider.apps === 1 ? "" : "s")}
              help={costsLabels.bunnyBillTooltip}
            />
          )}
        </StatCardGrid>
      )}
      {totals.unpricedPodMinutes > 0 && (
        <UnavailableState
          message={runnerHours(totals.unpricedPodMinutes) + " without prices."}
        />
      )}
      <TechnicalDetails
        label="Estimate details"
        items={[
          { label: "Price source", value: pricing },
          {
            label: "Bill comparison",
            value:
              estimate.source === "validated-estimate"
                ? costsLabels.matchesBillTesting
                : costsLabels.notCheckedAgainstBill,
          },
          {
            label: "Usage through",
            value: estimate.measured
              ? dateTime.format(estimate.through)
              : "No measurements",
          },
          { label: "CPU hours", value: twoDecimals.format(totals.coreHours) },
          {
            label: "Memory GB-hours",
            value: twoDecimals.format(totals.ramGbHours),
          },
          ...(volumes
            ? [
                {
                  label: "Volume estimate through",
                  value: dateTime.format(volumes.through),
                },
                {
                  label: "Apps missing volume data",
                  value: wholeNumber.format(volumes.unknownApps),
                },
              ]
            : []),
          { label: "Provider", value: provider.note },
          ...data.assumptions.map((text, index) => ({
            label: "Assumption " + (index + 1),
            value: text,
          })),
        ]}
      />
    </>
  );
}

function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function downloadText(filename: string, content: string, type: string) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/** Spend anomaly alert when the newest complete UTC day spikes >= 2x baseline and >= $0.50. */
export function SpendAnomalyBanner({
  anomaly,
}: {
  anomaly: SpendAnomaly | null;
}) {
  if (!anomaly) return null;
  return (
    <Alert
      tone="attention"
      role="alert"
      badge="Spend spike"
      time={utcDate(anomaly.dayStart) + " UTC"}
    >
      {formatMicrodollars(anomaly.spendMicrodollars)} ·{" "}
      {anomaly.multiplier.toFixed(1)}× average (+
      {formatMicrodollars(anomaly.deltaMicrodollars)})
      <InfoTip
        text={
          "The prior " +
          anomaly.baselineDays +
          " days averaged " +
          formatMicrodollars(anomaly.baselineAverageMicrodollars) +
          "."
        }
      />
    </Alert>
  );
}

/** Daily burn rate and budget runway strip for the current UTC month. */
export function BudgetRunwayStrip({
  data,
  budget,
}: {
  data: UsageResponse;
  budget: BudgetView | null;
}) {
  if (!data.period.current) return null;
  const burn = dailyBurnRate(data.estimate);
  const limit = budget?.policy.limitMicrodollars ?? null;
  if (burn === null && limit === null) return null;

  const runway = computeBudgetRunway({
    limitMicrodollars: limit,
    spendMicrodollars: data.estimate.totals.cost.total,
    dailyAverageMicrodollars: burn,
    projectedMonthEndMicrodollars:
      data.estimate.forecast?.monthEndMicrodollars ?? null,
    nowMs: data.estimate.through,
    periodEndMs: data.period.end,
  });

  const daysLeftText =
    runway.status === "exceeded"
      ? "Budget used up"
      : runway.daysUntilExhaustion === null
        ? limit === null
          ? "No limit set"
          : burn === 0
            ? "No daily spending"
            : "Needs 1 complete day"
        : `${twoDecimals.format(runway.daysUntilExhaustion)} day${runway.daysUntilExhaustion === 1 ? "" : "s"}`;

  const exceeded = runway.status === "exceeded";
  const overrun = runway.status === "projected-overrun";
  return (
    <Card aria-label={costsLabels.spendingPaceHeading}>
      <CardHeader>
        <CardTitle>{costsLabels.spendingPaceHeading}</CardTitle>
        {(exceeded || overrun) && (
          <StatusBadge tone={exceeded ? "critical" : "attention"}>
            {exceeded ? "Over budget" : "Over pace"}
          </StatusBadge>
        )}
      </CardHeader>
      <CardContent>
        <StatCardGrid>
          <StatCard
            label={costsLabels.spentPerDay}
            value={burn === null ? "—" : formatMicrodollars(burn) + "/day"}
            detail={
              burn === null
                ? "Needs one complete day"
                : "Recent complete UTC days"
            }
          />
          <StatCard
            label={
              budget?.scope.kind === "pool"
                ? "Pool monthly limit"
                : "Fleet monthly limit"
            }
            value={limit === null ? "—" : formatMicrodollars(limit)}
            detail={
              !budget
                ? "Budget not reported"
                : limit === null
                  ? "No limit set"
                  : twoDecimals.format(runway.daysRemainingInPeriod) +
                    " days left this month"
            }
          />
          {limit !== null && (
            <StatCard
              label={costsLabels.daysUntilRunsOut}
              value={daysLeftText}
              tone={exceeded ? "critical" : overrun ? "attention" : "default"}
              detail={
                exceeded
                  ? "Over by " +
                    formatMicrodollars(
                      Math.max(0, data.estimate.totals.cost.total - limit),
                    )
                  : overrun
                    ? "Projected overrun " +
                      formatMicrodollars(runway.projectedOverrunMicrodollars)
                    : runway.status === "on-track"
                      ? "On track"
                      : undefined
              }
            />
          )}
        </StatCardGrid>
      </CardContent>
    </Card>
  );
}

/** Lightweight SVG bar visualization of daily estimated spend with anomaly highlighting. */
export function DailySpendChart({
  days,
  anomaly,
}: {
  days: ReadonlyArray<{ dayStart: number } & UsageTotals>;
  anomaly: SpendAnomaly | null;
}) {
  if (!days.length) return null;
  const maxCost = Math.max(...days.map((d) => d.cost.total), 1);
  const ticks = spendAxisTicks(maxCost);
  const top = ticks.at(-1) ?? maxCost;
  const width = 640;
  const height = 148;
  const padTop = 14;
  const padBottom = 22;
  const padLeft = 76;
  const plotHeight = height - padTop - padBottom;
  const plotWidth = width - padLeft;
  const slotWidth = plotWidth / days.length;
  const barWidth = Math.max(4, Math.min(28, slotWidth * 0.72));
  const firstLabel = utcDate(days[0]!.dayStart).slice(5);
  const lastLabel = utcDate(days[days.length - 1]!.dayStart).slice(5);
  return (
    <Card aria-label="Daily spend trend">
      <CardHeader>
        <CardTitle>Daily spending (UTC)</CardTitle>
        <InfoTip
          text={
            "The highest daily estimate was " +
            formatMicrodollars(maxCost) +
            "."
          }
        />
      </CardHeader>
      <CardContent>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="block h-36 w-full"
          role="img"
          aria-label={`Daily estimated spending across ${days.length} UTC day${days.length === 1 ? "" : "s"}, peaking at ${formatMicrodollars(maxCost)}`}
        >
          {ticks.map((tick) => {
            const y = padTop + plotHeight - (tick / top) * plotHeight;
            return (
              <g key={tick} data-axis-tick={tick}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={width}
                  y2={y}
                  stroke="var(--border)"
                  strokeWidth={1}
                  strokeDasharray={tick === 0 ? undefined : "3 3"}
                />
                <text
                  x={padLeft - 6}
                  y={y + 4}
                  className="text-[length:var(--text-xs)] tabular-nums"
                  textAnchor="end"
                  fill="var(--muted)"
                >
                  {formatSpendAxisTick(tick, top)}
                </text>
              </g>
            );
          })}
          {days.map((entry, index) => {
            const ratio = entry.cost.total / top;
            const barHeight =
              entry.cost.total > 0 ? Math.max(3, ratio * plotHeight) : 1;
            const x = padLeft + index * slotWidth + (slotWidth - barWidth) / 2;
            const y = padTop + plotHeight - barHeight;
            const isAnomaly =
              anomaly !== null && entry.dayStart === anomaly.dayStart;
            const date = utcDate(entry.dayStart);
            const tooltip = `${date} UTC · Total ${formatMicrodollars(entry.cost.total)} (CPU ${formatMicrodollars(entry.cost.cpu)}, Memory ${formatMicrodollars(entry.cost.ram)}, Data sent out ${formatMicrodollars(entry.cost.egress)})${isAnomaly ? ` · Spike (${anomaly.multiplier.toFixed(1)}× usual)` : ""}`;
            return (
              <g key={entry.dayStart}>
                <rect
                  x={x}
                  y={y}
                  width={barWidth}
                  height={barHeight}
                  rx={2}
                  fill={isAnomaly ? "var(--warn)" : "var(--accent)"}
                  opacity={entry.cost.total > 0 ? 0.92 : 0.25}
                  data-anomaly={isAnomaly ? "true" : undefined}
                >
                  <title>{tooltip}</title>
                </rect>
              </g>
            );
          })}
          <text
            x={padLeft}
            y={height - 4}
            className="text-[length:var(--text-xs)]"
            fill="var(--muted)"
          >
            {firstLabel}
          </text>
          {days.length > 1 && (
            <text
              x={width - 2}
              y={height - 4}
              className="text-[length:var(--text-xs)]"
              textAnchor="end"
              fill="var(--muted)"
            >
              {lastLabel}
            </text>
          )}
        </svg>
      </CardContent>
    </Card>
  );
}

const sentLabel = "Data sent out";

function regionalColumns(
  priced: boolean,
  shareOf: number,
): DataTableColumn<UsageTotals & { region: string }>[] {
  return [
    { id: "region", header: "Region", cell: (r) => r.region },
    {
      id: "cpu",
      header: "CPU",
      align: "right",
      cell: (r) =>
        priced && r.pricedMinutes.cpu
          ? formatMicrodollars(r.cost.cpu)
          : twoDecimals.format(r.coreHours) + " core-h",
    },
    {
      id: "memory",
      header: "Memory",
      align: "right",
      cell: (r) =>
        priced && r.pricedMinutes.ram
          ? formatMicrodollars(r.cost.ram)
          : twoDecimals.format(r.ramGbHours) + " GB-h",
    },
    {
      id: "sent",
      header: (
        <>
          {sentLabel}{" "}
          <InfoTip text={costsLabels.columns.dataSentOutGb.tooltip} />
        </>
      ),
      align: "right",
      cell: (r) => (hasTransfer(r) ? formatTransferGb(r.egressGb) : "—"),
    },
    ...(priced
      ? [
          {
            id: "estimated",
            header: "Estimated cost",
            align: "right" as const,
            cell: (r: UsageTotals) =>
              r.pricedMinutes.any ? formatMicrodollars(r.cost.total) : "—",
          },
          {
            id: "share",
            header: "Share of spend",
            cell: (r: UsageTotals) =>
              r.pricedMinutes.any ? (
                <ShareBar value={r.cost.total} total={shareOf} />
              ) : (
                "—"
              ),
          },
        ]
      : []),
    {
      id: "price",
      header: "Bunny price",
      align: "right",
      cell: (r) => {
        const tier = regionalEgressForCode(r.region);
        return tier ? (
          <span title={tier.zone}>
            {`${formatMicrodollarsPrecise(tier.microdollarsPerGb)}/GB`}
          </span>
        ) : (
          "—"
        );
      },
    },
  ];
}

/** Regional cost and data sent out breakdown with Bunny published regional prices. */
export function RegionalUsageTable({
  regions,
  priced,
}: {
  regions: ReadonlyArray<{ region: string } & UsageTotals>;
  priced: boolean;
}) {
  if (!regions.length) return null;
  const sorted = [...regions].sort(
    (a, b) => b.cost.total - a.cost.total || a.region.localeCompare(b.region),
  );
  const shareOf = regions
    .filter((r) => r.pricedMinutes.any > 0)
    .reduce((sum, r) => sum + r.cost.total, 0);
  return (
    <Card aria-label="Costs by region">
      <CardHeader>
        <CardTitle>Costs by region</CardTitle>
      </CardHeader>
      <CardContent>
        <DataTable
          caption="Regional breakdown"
          rows={sorted}
          rowKey={(r) => r.region}
          unavailableNote={
            regions.some(
              (r) =>
                !regionalEgressForCode(r.region) ||
                (priced && !r.pricedMinutes.any),
            )
              ? {
                  message:
                    "Dashes indicate missing prices or unmapped regions.",
                }
              : undefined
          }
          columns={regionalColumns(priced, shareOf)}
        />
      </CardContent>
    </Card>
  );
}

export function UsageTabs({
  activeTab,
  onSelectTab,
}: {
  activeTab: UsageTab;
  onSelectTab: (tab: UsageTab) => void;
}) {
  return (
    <TabBar
      tabs={usageTabs}
      activeTab={activeTab}
      onSelectTab={onSelectTab}
      hrefFor={(id) => dashboardHref({ section: "usage", tab: id })}
      idPrefix="usage"
      ariaLabel="Costs sections"
    />
  );
}

function CostOverTimeDisclosure({
  pools,
  billing,
}: {
  pools: readonly { id: string; name: string }[];
  billing: { from: number; to: number; pool: string; live: boolean };
}) {
  const [open, setOpen] = useState(false);
  return (
    <TechnicalDetails label="Cost over time" open={open} onOpenChange={setOpen}>
      {open && (
        <AnalyticsDashboard pools={pools} active canSeeCost billing={billing} />
      )}
    </TechnicalDetails>
  );
}

export function UsageDetails({
  data,
  budgets,
  pool,
  tab,
  costOverTime,
}: {
  data: UsageResponse;
  budgets: BudgetView[] | null;
  pool: string;
  tab: UsageTab;
  costOverTime?:
    | {
        pools: readonly { id: string; name: string }[];
        billing: { from: number; to: number; pool: string; live: boolean };
      }
    | undefined;
}) {
  const { estimate } = data;
  const { totals } = estimate;
  const priced = totals.pricedMinutes.any > 0;
  const days = estimate.days ?? [];
  const regions = estimate.regions ?? [];
  const anomaly = priced ? detectSpendAnomaly(days, estimate.through) : null;
  const activeBudget =
    budgets?.find((b) =>
      pool
        ? b.scope.kind === "pool" && b.scope.poolId === pool
        : b.scope.kind === "fleet",
    ) ?? null;
  if (tab === "by-pool")
    return totals.expectedPodMinutes > 0 ? (
      <UsageTable estimate={estimate} />
    ) : (
      <EmptyState message="No runner usage for this month." />
    );
  if (tab === "by-region")
    return (
      <>
        {regions.length > 0 && (
          <RegionalUsageTable regions={regions} priced={priced} />
        )}
        {estimate.measured && hasTransfer(totals) && !estimate.complete && (
          <UnavailableState message="Partial coverage. Some usage measurements are missing." />
        )}
        {!estimate.measured || !hasTransfer(totals) ? (
          <EmptyState message="No transfer measurements for this month." />
        ) : (
          <RegionalTransferCard
            comparison={buildRegionalTransferComparison({
              totalEgressGb: totals.egressGb,
              regions,
              savedEgressMicrodollarsPerGb:
                activeRateCard(
                  data.rateCards,
                  Math.min(estimate.through, data.period.end - 1),
                )?.egressGb ?? null,
            })}
          />
        )}
      </>
    );
  return (
    <>
      {estimate.from != null && estimate.from > data.period.start && (
        <Alert tone="attention" badge="Partial month">
          Measurements start {dateTime.format(estimate.from)}.
        </Alert>
      )}
      <SpendAnomalyBanner anomaly={anomaly} />
      <UsageSummary data={data} pool={pool} />
      {priced && <BudgetRunwayStrip data={data} budget={activeBudget} />}
      {priced && <DailySpendChart days={days} anomaly={anomaly} />}
      {priced && costOverTime && <CostOverTimeDisclosure {...costOverTime} />}
    </>
  );
}

type UsageRoot = { render(node: ReactNode): void; unmount(): void };
export interface CreateUsageOptions {
  createContainerRoot?: (container: HTMLElement) => UsageRoot;
}

/** Usage refreshes in the background only while nobody is editing the current response. */
export function createUsage(
  container: HTMLElement,
  options?: CreateUsageOptions,
) {
  const root = (options?.createContainerRoot ?? createRoot)(container);
  let session: EditorSession | null = null;
  let pools: readonly { id: string; name: string }[] = [];
  let months: string[] = [];
  let month = "";
  let pool = "";
  let tab: UsageTab = "overview";
  let status = "";
  let failure = "";
  let notice: { text: string; warning: boolean } | null = null;
  let history: HistoryReport | null = null;
  let report: { data: UsageResponse; pool: string } | null = null;
  type BudgetReport = { period?: { start: number }; budgets: BudgetView[] };
  let budgetReport: BudgetReport | null = null;
  let request = 0;
  let editorGeneration = 0;
  let foreground = 0;
  let editing = false;
  let refreshAfterEdit = false;
  let active = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  function setTab(next: UsageTab) {
    if (tab === next) return;
    const changeReport =
      tab === "history" ||
      next === "history" ||
      tab === "budgets" ||
      next === "budgets";
    tab = next;
    if (changeReport) {
      editorGeneration++;
      editing = false;
      notice = null;
      if (refreshAfterEdit) clearReports();
      if (active && session) {
        void load();
        return;
      }
    }
    render();
  }

  function selectTab(next: UsageTab) {
    const href = dashboardHref({ section: "usage", tab: next });
    if (typeof window !== "undefined" && window.location.hash !== href) {
      window.location.hash = href;
    }
    setTab(next);
  }

  function exportReport(format: "csv" | "json") {
    if (!report) return;
    const monthSlug = new Date(report.data.period.start)
      .toISOString()
      .slice(0, 7);
    const scopeSlug = report.pool ? `-${report.pool}` : "";
    if (format === "csv") {
      downloadText(
        `usage-${monthSlug}${scopeSlug}.csv`,
        buildUsageCsv(report.data),
        "text/csv;charset=utf-8",
      );
    } else {
      downloadText(
        `usage-${monthSlug}${scopeSlug}.json`,
        buildUsageJson(report.data),
        "application/json;charset=utf-8",
      );
    }
  }

  function render() {
    if (!session || !active) {
      root.render(null);
      return;
    }
    const lifetime = editorGeneration;
    const currentEditor = () =>
      active && editing && editorGeneration === lifetime;
    const editor: BudgetEditor = {
      session,
      active: currentEditor,
      open: () => {
        editing = true;
      },
      reload: (message, conflict = false) => {
        if (!currentEditor()) return;
        editing = false;
        editorGeneration++;
        clearReports();
        void load(false, { message, conflict });
      },
      discard: () => {
        if (!currentEditor()) return;
        editing = false;
        editorGeneration++;
        if (refreshAfterEdit) invalidatePrices();
        else render();
      },
    };
    const isBudget = tab === "budgets";
    const isHistory = tab === "history";
    const costOverTime = report
      ? {
          pools,
          billing: {
            from: report.data.estimate.from ?? report.data.period.start,
            to: Math.min(
              Math.floor(Date.now() / 300_000) * 300_000,
              report.data.period.end,
            ),
            pool: report.pool,
            live: report.data.period.current,
          },
        }
      : undefined;
    const controls = (
      <div className="flex max-w-full min-w-0 flex-wrap items-end gap-2">
        {!isHistory && !isBudget && (
          <FormField label="Month (UTC)" htmlFor="usage-month">
            <NativeSelect
              id="usage-month"
              value={month}
              onChange={(e) => {
                month = e.target.value;
                void load();
              }}
            >
              {months.map((value) => (
                <option key={value}>{value}</option>
              ))}
              {month && !months.includes(month) && (
                <option value={month}>{month} · History</option>
              )}
            </NativeSelect>
          </FormField>
        )}
        <div className="max-w-52 min-w-0">
          <FormField label="Pool" htmlFor="usage-pool">
            <NativeSelect
              id="usage-pool"
              value={pool}
              onChange={(e) => {
                pool = e.target.value;
                void load();
              }}
            >
              <option value="">All pools</option>
              {pools.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </NativeSelect>
          </FormField>
        </div>
        {isHistory ? (
          <IconButton
            icon="export-csv"
            size="toolbar"
            label="Export usage history as CSV"
            tooltip="Export history CSV"
            disabled={!history?.months.length}
            onClick={() => {
              if (history)
                downloadText(
                  "usage-history" + (pool ? "-" + pool : "") + ".csv",
                  buildUsageHistoryCsv(history),
                  "text/csv;charset=utf-8",
                );
            }}
          />
        ) : (
          !isBudget && (
            <>
              <IconButton
                icon="export-csv"
                size="toolbar"
                label="Export costs as CSV"
                tooltip="Export CSV"
                disabled={!report}
                onClick={() => exportReport("csv")}
              />
              <IconButton
                icon="export-json"
                size="toolbar"
                label="Export costs as JSON"
                tooltip="Export JSON"
                disabled={!report}
                onClick={() => exportReport("json")}
              />
            </>
          )
        )}
        <Button variant="outline" asChild>
          <a href={isBudget ? "#/usage/overview" : "#/costs/budgets"}>
            {isBudget ? "Costs" : "Budgets"}
          </a>
        </Button>
      </div>
    );
    root.render(
      <PageShell
        header={
          <PageHeader
            as="h2"
            title={isBudget ? "Budgets" : costsLabels.pageTitle}
            actions={controls}
            status={
              !failure && status ? (
                <span role="status" className="text-xs text-[var(--muted)]">
                  {status}
                </span>
              ) : undefined
            }
          />
        }
        subNav={
          !isBudget && <UsageTabs activeTab={tab} onSelectTab={selectTab} />
        }
      >
        {notice && (
          <Alert tone={notice.warning ? "attention" : "good"}>
            {notice.text}
          </Alert>
        )}
        {failure && (
          <UnavailableState
            message={status}
            reason={failure}
            actionLabel="Retry"
            onAction={() => void load(true)}
          />
        )}
        {isBudget
          ? budgetReport && (
              <Budgets
                key={editorGeneration}
                budgets={budgetReport.budgets}
                currentPeriodStart={budgetReport.period?.start}
                pool={pool}
                editor={editor}
              />
            )
          : usageTabs.map(({ id }) => (
              <div
                role="tabpanel"
                id={"usage-panel-" + id}
                aria-labelledby={"usage-tab-" + id}
                key={id}
                hidden={id !== tab}
              >
                {id === tab && (
                  <div className="grid min-w-0 gap-4">
                    {isHistory
                      ? history && (
                          <UsageHistoryPanel
                            key={pool}
                            data={history}
                            open={(selected, poolId) => {
                              month = selected;
                              if (poolId) pool = poolId;
                              selectTab("overview");
                            }}
                          />
                        )
                      : report && (
                          <UsageDetails
                            {...report}
                            tab={tab}
                            budgets={budgetReport?.budgets ?? null}
                            costOverTime={costOverTime}
                          />
                        )}
                  </div>
                )}
              </div>
            ))}
      </PageShell>,
    );
  }

  async function load(
    force = false,
    write?: { message: string; conflict: boolean },
  ) {
    if (!active || !session || editing || (force && foreground)) return;
    const current = ++request;
    const scope = pool;
    const isHistory = tab === "history";
    const isBudget = tab === "budgets";
    if (force) {
      queries.removeQueries({ queryKey: ["manager-usage"] });
    } else {
      foreground = current;
      failure = "";
      status = "Loading…";
      notice = null;
      if (isHistory) history = null;
      if (isBudget) budgetReport = null;
      if (
        report &&
        (report.pool !== pool ||
          utcDate(report.data.period.start).slice(0, 7) !== month)
      )
        report = null;
      render();
    }
    try {
      if (isHistory) {
        const data = await queries.fetchQuery({
          ...historyQuery(scope),
          staleTime: force ? 0 : 60_000,
        });
        if (current !== request) return;
        history = data;
        status = "";
      } else {
        const params = new URLSearchParams({ month });
        if (!months.includes(month)) params.set("history", "1");
        if (scope) params.set("pool", scope);
        const [data, budgets] = await Promise.all([
          isBudget
            ? null
            : queries.fetchQuery({
                ...usageQuery<UsageResponse>(
                  "/v1/usage?" + params,
                  month,
                  scope,
                ),
                staleTime: force ? 0 : 30_000,
              }),
          queries
            .fetchQuery({
              ...usageQuery<BudgetReport>("/v1/budgets", "budgets"),
              staleTime: force ? 0 : 30_000,
            })
            .catch((error) => {
              if (isBudget) throw error;
              return null;
            }),
        ]);
        if (current !== request || editing) return;
        if (isBudget && !budgets) throw new Error("Budget read failed");
        budgetReport = budgets;
        if (data) report = { data, pool: scope };
        notice = write
          ? { text: write.message, warning: write.conflict }
          : null;
        status = data?.estimate.lastCollectedAt
          ? "Last collected " + dateTime.format(data.estimate.lastCollectedAt)
          : "";
      }
      failure = "";
      render();
    } catch (error) {
      if (current !== request || editing) return;
      // A shared observer can unmount and cancel a read this page still needs.
      if (error instanceof CancelledError) {
        void load(force, write);
        return;
      }
      failure = usageFailure(error);
      if (isBudget) budgetReport = null;
      if (write)
        notice = {
          text: write.conflict
            ? "Budget changed elsewhere. Refresh before editing."
            : "Change saved. Refresh to see current values.",
          warning: true,
        };
      status =
        (isBudget ? "Budgets" : isHistory ? "Cost history" : "Costs") +
        " failed to refresh.";
      render();
    } finally {
      if (foreground === current) foreground = 0;
    }
  }

  function cancelReads(clearCache = false) {
    request++;
    foreground = 0;
    if (clearCache) queries.removeQueries({ queryKey: ["manager-usage"] });
    else void queries.cancelQueries({ queryKey: ["manager-usage"] });
  }

  function clearReports() {
    refreshAfterEdit = false;
    cancelReads(true);
    report = null;
    budgetReport = null;
    failure = "";
    history = null;
    status = "";
    notice = null;
  }

  function invalidatePrices() {
    if (!session) return;
    if (active && editing) {
      refreshAfterEdit = true;
      return;
    }
    // History drill-down and exports also reuse the last rendered month.
    clearReports();
    if (active) void load();
    else render();
  }

  function refresh() {
    if (active && !container.hidden && session && !editing) void load(true);
  }

  return {
    refresh,
    setTab,
    invalidatePrices,
    setActive(next: boolean) {
      if (active === next) return;
      active = next;
      clearInterval(timer);
      if (!active) {
        if (refreshAfterEdit) clearReports();
        else cancelReads(false);
        editorGeneration++;
        editing = false;
      } else {
        timer = setInterval(() => {
          if (!document.hidden) refresh();
        }, 60_000);
      }
      if (active && session && !foreground && !editing) void load();
      else render();
    },
    show(next: EditorSession, choices: typeof pools) {
      const allowed =
        next.capabilities.installation.includes("view-usage") ||
        next.capabilities.pool.includes("view-usage");
      if (!allowed) {
        this.hide();
        return;
      }
      session = next;
      pools = choices;
      months = recentMonths(Date.now());
      if (
        !months.includes(month) &&
        !history?.months.some((row) => row.month === month)
      )
        month = months[0]!;
      if (!pools.some(({ id }) => id === pool)) pool = "";
      container.hidden = false;
      if (active) {
        void load();
        clearInterval(timer);
        timer = setInterval(() => {
          if (!document.hidden) refresh();
        }, 60_000);
      }
    },
    hide() {
      clearInterval(timer);
      clearReports();
      editorGeneration++;
      editing = false;
      session = null;
      container.hidden = true;
      root.render(null);
    },
  };
}

import { lazy, Suspense, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AnalyticsDashboardResponse } from "../../packages/metrics/analytics.ts";
import type { Pool } from "./fleet-model.ts";
import type { UsageResponse } from "./usage.tsx";
import { fetchJson, queries } from "./queries.ts";
import {
  activeRateCard, bunnyDefaultRateCardFallback, coveragePercent, describeForecast, formatMicrodollars, parseDollars, regionalEgress,
  type PoolJobInsightsView,
} from "./usage-model.ts";
import {
  LOW_TRANSFER_THRESHOLD_GB, buildPoolLeaderboard, buildRegionalTransferComparison, costPerPass,
  evaluateRightSizing, evaluateScaleToZeroAction, formatTransferGb, idleSpend, sizing,
  type PoolEfficiencyRow, type RegionalTransferComparison,
} from "./savings-model.ts";
import { dashboardHref } from "./dashboard-navigation.ts";
import { Badge } from "./fleet-view.tsx";
import { Card, CardTitle } from "./ui/card.tsx";
import { Button } from "./ui/button.tsx";

const LazyRegionalTransferDonut = lazy(() => import("./analytics-chart.tsx")
  .then(({ RegionalTransferDonut }) => ({ default: RegionalTransferDonut }))
  .catch(() => ({ default: () => <p role="alert" className="muted">Chart unavailable. Reload the page to retry.</p> })));
const lowTransferThresholdLabel = formatTransferGb(LOW_TRANSFER_THRESHOLD_GB);

function useReport<T>(path: string, enabled = true) {
  return useQuery({
    queryKey: ["savings", path],
    queryFn: ({ signal }) => fetchJson<T>(path, signal),
    enabled,
    staleTime: 30_000,
    refetchInterval: 300_000,
  }, queries);
}

const money = (usd: number) => formatMicrodollars(Math.round(usd * 1_000_000));
const formatCores = (mcpu: number) => `${Number((mcpu / 1000).toFixed(2))} cores`;
const formatGiB = (mib: number) => `${Number((mib / 1024).toFixed(2))} GiB`;
const bytesPerMiB = 1024 * 1024;
const alignedHour = () => Math.floor(Date.now() / 3_600_000) * 3_600_000;

export function planSavingsRefresh(currentTo: number, nextTo: number, poolCount: number) {
  const rolledOver = nextTo !== currentTo;
  return {
    updateTo: rolledOver ? nextTo : null,
    refetchUsage: true,
    refetchWeek: !rolledOver,
    refetchPoolWeek: !rolledOver && poolCount > 0,
  };
}

export function projectMonthlyRunnerHours(data: UsageResponse | undefined, poolId: string | undefined): number | null {
  if (!data || !poolId || data.estimate.forecastUnavailable !== null) return null;
  const entry = data.estimate.pools.find((p) => p.poolId === poolId);
  const elapsedMs = data.estimate.through - data.period.start;
  const periodMs = data.period.end - data.period.start;
  if (!entry || elapsedMs <= 0 || periodMs <= 0) return null;
  return entry.runnerHours * (Math.max(elapsedMs, periodMs) / elapsedMs);
}

export async function runScaleToZeroApply(target: { name: string }, apply: () => Promise<string>): Promise<string> {
  try {
    return await apply();
  } catch {
    return `Could not save scale-to-zero policy for ${target.name}.`;
  }
}

export function PoolEfficiencyLeaderboard({
  rows,
  pools,
  applyScaleToZero,
  openSettings,
  busyPoolId,
  onApplyScaleToZero,
  statusText,
}: {
  rows: readonly PoolEfficiencyRow[];
  pools: readonly Pool[];
  applyScaleToZero?: (pool: Pool) => Promise<string>;
  openSettings?: (pool: Pool) => void;
  busyPoolId?: string | null;
  onApplyScaleToZero?: (pool: Pool) => void;
  statusText?: string;
}) {
  if (!rows.length) return null;
  const poolMap = new Map(pools.map((p) => [p.id, p]));
  return <Card>
    <div className="panel-section-heading">
      <div>
        <CardTitle>Pool efficiency leaderboard · 7 days</CardTitle>
        <p className="muted">Ranked by observed idle waste descending to highlight pools that would benefit from scaling to zero when idle.</p>
      </div>
    </div>
    {statusText && <p className="muted" role="status">{statusText}</p>}
    <div className="table-wrap" tabIndex={0} role="region" aria-label="Pool efficiency leaderboard">
      <table className="data-table">
        <thead><tr>
          <th scope="col">Pool</th>
          <th scope="col">Scaling</th>
          <th scope="col" className="numeric">7d spend</th>
          <th scope="col" className="numeric">Idle waste</th>
          <th scope="col" className="numeric">Jobs (pass / fail)</th>
          <th scope="col" className="numeric">Cost / job</th>
          <th scope="col" className="numeric">Cost / build-min</th>
          {(applyScaleToZero || openSettings) && <th scope="col">Actions</th>}
        </tr></thead>
        <tbody>
          {rows.map((row) => {
            const target = poolMap.get(row.poolId);
            const busy = busyPoolId === row.poolId;
            const action = row.scaleToZeroAction ?? (target ? evaluateScaleToZeroAction(target, row) : undefined);
            return <tr key={row.poolId}>
              <th scope="row">
                {row.poolName}
                <small>{row.region}</small>
              </th>
              <td>{row.scalingSummary}</td>
              <td className="numeric">{row.spendUsd !== null ? money(row.spendUsd) : "—"}</td>
              <td className="numeric">
                {row.idleWasteUsd !== null ? money(row.idleWasteUsd) : "—"}
                {row.idlePercent !== null && <small>{row.idlePercent}% idle</small>}
              </td>
              <td className="numeric">
                {row.passedJobs !== null || row.failedJobs !== null
                  ? `${Math.round(row.passedJobs ?? 0)} / ${Math.round(row.failedJobs ?? 0)}`
                  : "—"}
              </td>
              <td className="numeric">{row.costPerJobUsd !== null ? money(row.costPerJobUsd) : "—"}</td>
              <td className="numeric">{row.costPerBuildMinuteUsd !== null ? money(row.costPerBuildMinuteUsd) : "—"}</td>
              {(applyScaleToZero || openSettings) && <td>
                {target && <div className="row-actions items-center">
                  {applyScaleToZero && onApplyScaleToZero && action && (
                    action.kind === "action" ? <span className="inline-flex flex-col items-end gap-0.5">
                      <Button
                        variant="default"
                        disabled={busy}
                        aria-label={`Scale ${row.poolName} to zero when idle (${action.detail})`}
                        onClick={() => onApplyScaleToZero(target)}
                      >
                        {busy ? "Saving…" : action.label}
                      </Button>
                      <small className="muted">{action.detail}</small>
                    </span> : <span className="muted text-xs">{action.text}</span>
                  )}
                  {openSettings && <Button onClick={() => openSettings(target)}>Settings</Button>}
                </div>}
              </td>}
            </tr>;
          })}
        </tbody>
      </table>
    </div>
  </Card>;
}

export default function Savings({
  pools,
  openSettings,
  openConfiguration,
  applyScaleToZero,
}: {
  pools: readonly Pool[];
  openSettings?: (pool: Pool) => void;
  openConfiguration?: (pool: Pool) => void;
  applyScaleToZero?: (pool: Pool) => Promise<string>;
}) {
  const [selected, select] = useState<string | null>(null);
  const [fraction, setFraction] = useState(50);
  const [overhead, setOverhead] = useState("");
  const [scaleBusyPoolId, setScaleBusyPoolId] = useState<string | null>(null);
  const [scaleStatus, setScaleStatus] = useState("");
  // Stabilize the 7-day analytics window boundary so slider interactions never shift React Query keys,
  // while advancing automatically when an hour boundary crosses and the tab is visible.
  const [to, setTo] = useState(alignedHour);
  useEffect(() => {
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      const next = alignedHour();
      setTo((current) => (current === next ? current : next));
    }, 60_000);
    return () => clearInterval(id);
  }, []);

  const pool = selected === null
    ? (pools.length === 1 ? pools[0] : undefined)
    : pools.find(p => p.id === selected);
  const scope = pool ? "&pool=" + encodeURIComponent(pool.id) : "";
  const usage = useReport<UsageResponse>("/v1/usage?" + scope.slice(1));
  const week = useReport<AnalyticsDashboardResponse>(`/v1/analytics?from=${to - 7 * 86_400_000}&to=${to}&group=fleet&metrics=cost,idleCost,passed` + scope);
  const poolWeek = useReport<AnalyticsDashboardResponse>(
    `/v1/analytics?from=${to - 7 * 86_400_000}&to=${to}&group=pool&metrics=cost,idleCost,busyCost,passed,failed,perJob,perBuildMinute`,
    pools.length > 0,
  );
  const data = usage.data;
  const totals = data?.estimate.totals;
  const savedRate = data && activeRateCard(data.rateCards, to);
  const effectiveRate = savedRate ?? data?.defaultRateCard ?? bunnyDefaultRateCardFallback;
  const regionalTransfer = totals ? buildRegionalTransferComparison({
    totalEgressGb: totals.egressGb,
    regions: data?.estimate.regions,
    savedEgressMicrodollarsPerGb: savedRate?.egressGb ?? null,
  }) : null;
  const coverage = totals && coveragePercent(totals);
  const reports = week.data?.seriesLimited.length ? undefined : week.data?.reports;
  const idle = idleSpend(reports?.idleCost);
  const partialIdle = idle && idle.buckets < idle.expected;
  const unit = costPerPass(reports?.cost, reports?.passed);
  const extra = parseDollars(overhead);
  const forecast = data?.estimate.forecast;
  const failed = [usage, week].filter(q => q.isError);

  const leaderboardRows = buildPoolLeaderboard(pools, poolWeek.data?.reports);
  const selectedAction = pool
    ? leaderboardRows.find((row) => row.poolId === pool.id)?.scaleToZeroAction
    : undefined;
  const selectedPoolInsights = pool
    ? data?.jobInsights?.pools.find((entry) => entry.poolId === pool.id) ?? null
    : null;
  const projectedMonthlyRunnerHours = projectMonthlyRunnerHours(data, pool?.id);

  function triggerApplyScaleToZero(target: Pool) {
    if (!applyScaleToZero) return;
    if (!window.confirm(`Switch ${target.name} to scale to zero when idle (after 2 min idle)?`)) return;
    setScaleBusyPoolId(target.id);
    setScaleStatus(`Saving scale-to-zero policy for ${target.name}…`);
    void runScaleToZeroApply(target, () => applyScaleToZero(target))
      .then((msg) => setScaleStatus(msg))
      .finally(() => setScaleBusyPoolId(null));
  }

  function refreshAll() {
    const plan = planSavingsRefresh(to, alignedHour(), pools.length);
    if (plan.refetchUsage) void usage.refetch();
    if (plan.updateTo !== null) setTo(plan.updateTo);
    if (plan.refetchWeek) void week.refetch();
    if (plan.refetchPoolWeek) void poolWeek.refetch();
  }

  return <div className="savings">
    <Card>
      <div className="savings-header"><CardTitle>Runner economics</CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          <label>Scope <select value={pool?.id ?? ""} onChange={event => {
            select(event.target.value); setOverhead(""); setFraction(50); setScaleStatus("");
          }}>
            <option value="">All visible pools</option>
            {pools.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select></label>
          <Button type="button" onClick={refreshAll}>Refresh</Button>
        </div>
      </div>
      {(week.isPending || usage.isPending) && <p role="status">Reading usage…</p>}
      {failed.length > 0 && <p role="alert">Some readings could not refresh. Showing available data.{" "}
        <Button onClick={refreshAll}>Retry</Button></p>}
      <dl className="stat-tiles">
        <div><dt>Month to date</dt><dd>{totals?.pricedMinutes.any ? formatMicrodollars(totals.cost.total) : "—"}
          <small>{coverage == null ? "No measured runner time" : coverage + "% measured · priced minutes only"}</small></dd></div>
        <div><dt>Observed idle cost · 7 days</dt><dd>{idle ? money(idle.amount) : "—"}
          <small>{idle ? idle.buckets + " of " + idle.expected + " hours priced · includes paused time" : "Needs activity and prices"}</small></dd></div>
        <div><dt>Cost per success · 7 days</dt><dd>{unit ? money(unit.amount) : "—"}
          <small>{unit ? unit.count + " successful jobs in matched intervals" : "Needs matched costs and successful jobs"}</small></dd></div>
      </dl>
      {data && <p className="muted">{describeForecast(data.estimate)}. Estimates exclude unmeasured time.
        {" "}<a href="#/usage">View rates and coverage</a></p>}
      {data?.provider.monthlyCost != null && <details><summary>Bunny reported {data.provider.monthlyCost.toLocaleString()} across {data.provider.apps} apps</summary>
        <p className="muted">{data.provider.note}</p></details>}
    </Card>
    {pools.length > 0 && <PoolEfficiencyLeaderboard
      rows={leaderboardRows}
      pools={pools}
      applyScaleToZero={applyScaleToZero}
      openSettings={openSettings}
      busyPoolId={scaleBusyPoolId}
      onApplyScaleToZero={triggerApplyScaleToZero}
      statusText={scaleStatus}
    />}
    <div className="savings-grid">
      <Card><CardTitle>What if idle time fell?</CardTitle>
        <label>Share of observed idle cost removed <strong>{fraction}%</strong>
          <input type="range" min="0" max="100" step="5" value={fraction} onChange={e => setFraction(e.target.valueAsNumber)} /></label>
        <output>{idle ? money(idle.amount * fraction / 100) : "—"}</output>
        <p className="muted">{partialIdle
          ? `Partial estimate based on ${idle.buckets} of ${idle.expected} hours. Gaps are excluded.`
          : "Potential reduction over the past seven days."} Cold starts, cache misses and drain time can reduce savings.</p>
        <div className="dashboard-page-actions">
          {pool && applyScaleToZero && selectedAction && (
            selectedAction.kind === "action" ? <span className="inline-flex flex-wrap items-center gap-2">
              <Button
                variant="default"
                disabled={scaleBusyPoolId === pool.id}
                aria-label={`Scale ${pool.name} to zero when idle (${selectedAction.detail})`}
                onClick={() => triggerApplyScaleToZero(pool)}
              >
                {scaleBusyPoolId === pool.id ? "Saving…" : selectedAction.label}
              </Button>
              <small className="muted">{selectedAction.detail}</small>
            </span> : <span className="muted text-xs">{selectedAction.text}</span>
          )}
          {pool && openSettings ? <Button onClick={() => openSettings(pool)}>Tune scaling policy</Button>
            : <a href="#/settings">Review scaling profiles →</a>}
        </div>
        {scaleStatus && <p className="muted" role="status">{scaleStatus}</p>}
      </Card>
      <Card><CardTitle>Monthly operating cost</CardTitle>
        <label className="field">Manager and database share (USD)
          <input inputMode="decimal" placeholder="Enter monthly overhead" value={overhead}
            aria-invalid={!!overhead && extra === null} onChange={e => setOverhead(e.target.value)} /></label>
        <output>{forecast && extra !== null ? formatMicrodollars(forecast.monthEndMicrodollars + extra) : "—"}</output>
        <p className="muted">{overhead && extra === null ? "Enter a nonnegative dollar amount." :
          "Runner forecast plus your overhead for this scope. Inputs stay in this view."}</p>
      </Card>
    </div>
    <Card><CardTitle>Runner sizing</CardTitle>
      {!pool ? <p>Select a pool to review individual runner peaks.</p> : <>
        <p>{pool.name} · {pool.region} · last seven days
          {pool.resourceLimits ? ` · current limits: ${pool.resourceLimits.cpuMillis != null ? formatCores(pool.resourceLimits.cpuMillis) : "pod max"} CPU, ${pool.resourceLimits.memoryMiB != null ? formatGiB(pool.resourceLimits.memoryMiB) : "pod max"} RAM` : " · using full Bunny pod maximum"}</p>
        <RunnerSizing
          poolId={pool.id}
          runners={pool.runners}
          resourceLimits={pool.resourceLimits}
          podCeiling={pool.podCeiling}
          jobInsights={selectedPoolInsights}
          rateCard={effectiveRate}
          monthlyRunnerHours={projectedMonthlyRunnerHours}
        />
        <div className="dashboard-page-actions">
          {openConfiguration && <Button onClick={() => openConfiguration(pool)}>Open runner limits</Button>}
          <a href={dashboardHref({ section: "pools", poolId: pool.id })}>Open pool →</a>
        </div>
      </>}
    </Card>
    {regionalTransfer && <RegionalTransferCard comparison={regionalTransfer} />}
  </div>;
}

function RegionalTransferFootnote() {
  return <p className="usage-footnote transfer-footnote">
    <a href={regionalEgress.source} target="_blank" rel="noopener noreferrer">Bunny regional prices</a> checked {regionalEgress.checked}.
    {" "}Assumes all observed traffic is billable. Bunny bills CDN traffic separately.
    Check latency and residency before moving a workload.
  </p>;
}

function TransferAmount({
  text,
  exact,
  subCent,
  exactPrefix,
  className,
  prefix = "",
  suffix = "",
  asSmall = false,
}: {
  text: string;
  exact: string;
  subCent: boolean;
  exactPrefix: string;
  className: string;
  prefix?: string;
  suffix?: string;
  asSmall?: boolean;
}) {
  const hasDetail = exact !== text;
  const content = `${prefix}${text}${suffix}`;
  if (!hasDetail) {
    return asSmall
      ? <small className={className}>{content}</small>
      : <span className={className}>{content}</span>;
  }
  const detailText = `${exactPrefix}: ${exact}`;
  const combinedClass = `${className}${subCent ? " transfer-cost-subcent" : ""} transfer-exact-trigger`;
  const props = {
    className: combinedClass,
    tabIndex: 0,
    title: detailText,
    "aria-label": `${text}${suffix} (${detailText})`,
    "data-exact": detailText,
  };
  return asSmall
    ? <small {...props}>{content}</small>
    : <span {...props}>{content}</span>;
}

export function RegionalTransferCard({ comparison }: { comparison: RegionalTransferComparison }) {
  if (comparison.state !== "active") {
    const cost = comparison.currentEstimatedCost;
    return <Card className="transfer-card">
      <div className="panel-section-heading">
        <div>
          <CardTitle>Regional transfer comparison</CardTitle>
          <p className="muted">Outbound traffic split and Bunny regional egress rates for this month so far.</p>
        </div>
      </div>
      <div className="transfer-empty" data-state={comparison.state}>
        <div className="transfer-empty-metric">
          <strong className="transfer-empty-value">{comparison.formattedTotal}</strong>
          <span className="muted">outbound this month</span>
          {comparison.state === "low" && cost && (
            <TransferAmount
              text={cost.text}
              exact={cost.exact}
              subCent={cost.subCent}
              exactPrefix="Exact"
              className="transfer-cost"
              prefix="· "
            />
          )}
        </div>
        <p className="muted">
          {comparison.state === "empty"
            ? "No outbound transfer recorded this month yet."
            : `Low outbound traffic this month (under ${lowTransferThresholdLabel}). Regional charts and per-tier cost comparisons appear once transfer reaches ${lowTransferThresholdLabel}.`}
          {comparison.savedRateMicrodollarsPerGb !== null
            ? ` Active custom rate: ${formatMicrodollars(comparison.savedRateMicrodollarsPerGb)}/GB.`
            : " Using built-in Bunny regional egress rates."}
        </p>
      </div>
      <RegionalTransferFootnote />
    </Card>;
  }

  return <Card className="transfer-card">
    <div className="panel-section-heading">
      <div>
        <CardTitle>Regional transfer comparison</CardTitle>
        <p className="muted">
          Estimated egress cost for this month’s <strong>{comparison.formattedTotal}</strong> outbound so far across Bunny regional pricing tiers.
        </p>
      </div>
    </div>
    <div className="transfer-comparison-grid">
      <section className="transfer-chart-panel" aria-label="Outbound traffic by pricing region">
        <h3 className="transfer-subhead">Outbound traffic by region</h3>
        <Suspense fallback={<div className="transfer-donut-frame">
          <div className="transfer-donut-chart" />
          <p className="analytics-chart-empty" role="status">Loading chart…</p>
        </div>}>
          <LazyRegionalTransferDonut
            slices={comparison.trafficSlices}
            totalLabel={comparison.formattedTotal}
          />
        </Suspense>
        <ul className="transfer-slice-legend">
          {comparison.trafficSlices.map((slice) => (
            <li key={slice.zone}>
              <span
                className="transfer-swatch"
                data-series={slice.seriesIndex + 1}
                aria-hidden="true"
              />
              <span className="transfer-slice-name">
                {slice.zone}
                {slice.regions.length > 0 && <small className="muted"> ({slice.regions.join(", ")})</small>}
              </span>
              <span className="transfer-slice-metrics">
                <strong>{slice.formattedVolume}</strong>
                <small className="muted">{slice.shareLabel}</small>
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section className="transfer-rates-panel" aria-label="Per-region rate comparison">
        <div className="transfer-rates-head">
          <h3 className="transfer-subhead">Per-region rate comparison</h3>
          <span className="muted transfer-baseline-note">
            {comparison.baselineKind === "saved"
              ? `Compared to saved rate (${formatMicrodollars(comparison.baselineRateMicrodollarsPerGb)}/GB)`
              : `Compared to lowest tier (${formatMicrodollars(comparison.baselineRateMicrodollarsPerGb)}/GB)`}
          </span>
        </div>
        <div className="table-wrap" tabIndex={0} role="region" aria-label="Regional egress rate comparison">
          <table className="data-table transfer-rates-table">
            <thead>
              <tr>
                <th scope="col">Pricing region</th>
                <th scope="col">Rate / GB</th>
                <th scope="col" className="numeric">vs. {comparison.baselineKind === "saved" ? "current" : "lowest"}</th>
                <th scope="col" className="numeric">Est. cost to date</th>
              </tr>
            </thead>
            <tbody>
              {comparison.rateComparisons.map((row) => (
                <tr
                  key={row.id}
                  className={row.isCurrentRate ? "transfer-rate-current" : undefined}
                  data-current={row.isCurrentRate ? "true" : undefined}
                >
                  <th scope="row">
                    <span className="transfer-tier-label">
                      {row.seriesIndex !== null && (
                        <span className="transfer-swatch" data-series={row.seriesIndex + 1} aria-hidden="true" />
                      )}
                      <span>{row.label}</span>
                      {row.isCurrentRate && <Badge label="Current rate" tone="good" />}
                    </span>
                  </th>
                  <td>
                    <div className="transfer-rate-cell">
                      <span className="transfer-rate-value">{row.formattedRate}</span>
                      <span className="transfer-rate-track" aria-hidden="true">
                        <span
                          className="transfer-rate-bar"
                          data-series={row.seriesIndex !== null ? row.seriesIndex + 1 : undefined}
                          data-current={row.isCurrentRate ? "true" : undefined}
                          style={{ width: `${row.barPercent}%` }}
                        />
                      </span>
                    </div>
                  </td>
                  <td className="numeric">
                    <span className={row.diffTone === "higher" ? "transfer-diff-higher" : row.diffTone === "lower" ? "transfer-diff-lower" : "muted"}>
                      {row.diffPerGbLabel}
                    </span>
                    {row.diffCostToDate && (
                      <TransferAmount
                        text={row.diffCostToDate.text}
                        exact={row.diffCostToDate.exact}
                        subCent={row.diffCostToDate.subCent}
                        exactPrefix="Exact difference to date"
                        className="transfer-diff-to-date"
                        suffix=" to date"
                        asSmall
                      />
                    )}
                  </td>
                  <td className="numeric">
                    <TransferAmount
                      text={row.estimatedCost.text}
                      exact={row.estimatedCost.exact}
                      subCent={row.estimatedCost.subCent}
                      exactPrefix="Exact"
                      className="transfer-cost"
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
    <RegionalTransferFootnote />
  </Card>;
}

export interface RunnerSizingProps {
  poolId: string;
  runners: Pool["runners"];
  resourceLimits?: Pool["resourceLimits"];
  podCeiling?: Pool["podCeiling"];
  jobInsights?: PoolJobInsightsView | null;
  rateCard?: { cpuCoreHour: number; ramBlockHour: number } | null;
  monthlyRunnerHours?: number | null;
}

export function RunnerSizing(props: RunnerSizingProps) {
  if (props.runners === null) return <p role="status">Sizing is paused because the current runner list is unavailable.</p>;
  return <ObservedSizing {...props} runners={props.runners} />;
}

function formatSampleCounts(metricSamples: number, jobSamples: number): string {
  const parts: string[] = [];
  if (metricSamples > 0) parts.push(`${metricSamples} bucket${metricSamples === 1 ? "" : "s"}`);
  if (jobSamples > 0) parts.push(`${jobSamples} job${jobSamples === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

function ConfidenceBadge({
  confidence,
  metricSamples,
  jobSamples,
}: {
  confidence: "high" | "partial";
  metricSamples: number;
  jobSamples: number;
}) {
  const counts = formatSampleCounts(metricSamples, jobSamples);
  return <Badge
    label={`${confidence === "high" ? "High" : "Partial"}${counts ? ` · ${counts}` : ""}`}
    tone={confidence === "high" ? "good" : "attention"}
  />;
}

function ObservedSizing({
  poolId,
  runners,
  resourceLimits,
  podCeiling,
  jobInsights,
  rateCard,
  monthlyRunnerHours,
}: Omit<RunnerSizingProps, "runners"> & { runners: NonNullable<Pool["runners"]> }) {
  const resources = useReport<AnalyticsDashboardResponse>(
    "/v1/analytics?range=7d&group=runner&metrics=cpuPeak,ramPeak&pool=" + encodeURIComponent(poolId),
  );
  if (resources.isPending) return <p role="status">Reading runner peaks…</p>;
  const report = resources.data;
  const failure = resources.isError && <p role="alert">
    {report ? "Couldn’t refresh runner peaks. Showing the last readings." : "Couldn’t load runner peaks."}{" "}
    <Button onClick={() => void resources.refetch()}>Retry</Button>
  </p>;
  if (!report && !jobInsights) return failure;

  const seriesLimited = (report?.seriesLimited.length ?? 0) > 0;
  const cpuTelemetryPeak = jobInsights?.maxCpuCores != null ? jobInsights.maxCpuCores * 1000 : null;
  const ramTelemetryPeak = jobInsights?.maxPeakMemoryBytes != null ? jobInsights.maxPeakMemoryBytes / bytesPerMiB : null;

  const cpu = sizing(report?.reports.cpuPeak, runners, 1000, 100, {
    telemetryPeak: cpuTelemetryPeak,
    telemetryJobs: jobInsights?.jobCount,
    seriesLimited,
  });
  const ram = sizing(report?.reports.ramPeak, runners, 1024, 64, {
    telemetryPeak: ramTelemetryPeak,
    telemetryJobs: jobInsights?.jobCount,
    seriesLimited,
  });

  const advice = evaluateRightSizing({
    cpu,
    ram,
    limits: resourceLimits,
    podCeiling,
    insights: jobInsights,
    rateCard,
    monthlyRunnerHours,
  });

  return <>
    {failure}
    {seriesLimited && <p className="muted">Runner series were truncated for high-churn ephemeral runners; showing available peak coverage{jobInsights ? " combined with runner-reported job telemetry" : ""}.</p>}
    {runners.length === 0 && (cpu || ram) && <p>No runners are active. Use peaks from retired runners to size the next scale-up.</p>}
    {advice.ram.warning && <div className="notice" data-tone="error" role="alert">{advice.ram.warning}</div>}
    {advice.cpu.warning && <div className="notice" data-tone="warning" role="alert">{advice.cpu.warning}</div>}
    {advice.estimatedMonthlySavingsMicrodollars !== null && (
      <p className="notice" role="status">
        Estimated envelope reduction: up to <strong>{formatMicrodollars(advice.estimatedMonthlySavingsMicrodollars)}/mo</strong> from tightening over-provisioned limits (actual Bunny charges follow consumed usage).
      </p>
    )}
    <ul className="grid gap-2 pl-5 my-2">
      <li>
        {advice.cpu.status === "cpu-throttled" ? <>
          <strong>CPU throttled:</strong>{" "}
          {cpu ? `CPU peaked at ${Math.ceil(cpu.peak)} mCPU (${formatCores(Math.ceil(cpu.peak))}). ` : ""}
          {advice.cpu.atCeiling
            ? "Already at the Bunny pod maximum CPU — split jobs or reduce per-job concurrency."
            : advice.cpu.recommendedMillis !== null
              ? `Consider raising CPU to ${formatCores(advice.cpu.recommendedMillis)} (${advice.cpu.recommendedMillis} mCPU).`
              : "Do not shrink CPU."}
          {" "}{advice.cpu.confidence && <ConfidenceBadge confidence={advice.cpu.confidence} metricSamples={advice.cpu.metricSamples} jobSamples={advice.cpu.jobSamples} />}
        </> : cpu ? <>
          CPU peaked at {Math.ceil(cpu.peak)} mCPU ({formatCores(Math.ceil(cpu.peak))}). Review a{" "}
          {formatCores(advice.cpu.recommendedMillis ?? cpu.suggested)} ({advice.cpu.recommendedMillis ?? cpu.suggested} mCPU) limit
          {advice.cpu.status === "advisory-only"
            ? (advice.cpu.metricSamples > 0 ? " (advisory — runner telemetry peaked above metric target)" : " (advisory from runner-reported jobs only)")
            : advice.cpu.headroomPercent !== null ? ` (${advice.cpu.headroomPercent}% headroom)` : ""}.
          {" "}<ConfidenceBadge confidence={cpu.confidence} metricSamples={cpu.metricSamples} jobSamples={cpu.jobSamples} />
        </> : "Insufficient CPU samples."}
      </li>
      <li>
        {advice.ram.status === "oom-risk" ? <>
          <strong>OOM risk:</strong>{" "}
          {ram ? `Memory peaked at ${Math.ceil(ram.peak)} MiB (${formatGiB(Math.ceil(ram.peak))}). ` : ""}
          {advice.ram.atCeiling
            ? "Already at the Bunny pod maximum memory — split jobs or reduce per-job memory usage."
            : advice.ram.recommendedMiB !== null
              ? `Do not shrink memory — raise limit to ${formatGiB(advice.ram.recommendedMiB)} (${advice.ram.recommendedMiB} MiB).`
              : "Do not shrink memory."}
          {" "}{advice.ram.confidence && <ConfidenceBadge confidence={advice.ram.confidence} metricSamples={advice.ram.metricSamples} jobSamples={advice.ram.jobSamples} />}
        </> : ram ? <>
          Memory peaked at {Math.ceil(ram.peak)} MiB ({formatGiB(Math.ceil(ram.peak))}). Review a{" "}
          {formatGiB(advice.ram.recommendedMiB ?? ram.suggested)} ({advice.ram.recommendedMiB ?? ram.suggested} MiB) limit
          {advice.ram.status === "advisory-only"
            ? (advice.ram.metricSamples > 0 ? " (advisory — runner telemetry peaked above metric target)" : " (advisory from runner-reported jobs only)")
            : advice.ram.headroomPercent !== null ? ` (${advice.ram.headroomPercent}% headroom)` : ""}.
          {" "}<ConfidenceBadge confidence={ram.confidence} metricSamples={ram.metricSamples} jobSamples={ram.jobSamples} />
        </> : "Insufficient memory samples."}
      </li>
    </ul>
    <p className="muted">
      Over-provisioned savings estimates are sized from Bunny metric buckets (adding 25% headroom) and are never created or inflated by runner-reported job telemetry, which never feeds billing or budgets. Runner-reported telemetry acts conservatively as an advisory safety veto that can suppress shrink recommendations and savings estimates when OOM kills, CPU throttling, or runner-reported peaks exceed the metric-derived target.
      Compare with pod limits before changing new runners. A lower CPU limit can extend builds.
    </p>
  </>;
}

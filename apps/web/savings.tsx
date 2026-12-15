import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AnalyticsDashboardResponse } from "../../packages/metrics/analytics.ts";
import type { Pool } from "./fleet-model.ts";
import type { UsageResponse } from "./usage.tsx";
import { fetchJson, queries } from "./queries.ts";
import {
  activeRateCard, coveragePercent, describeForecast, formatMicrodollars, parseDollars, regionalEgress,
  type PoolJobInsightsView,
} from "./usage-model.ts";
import {
  buildPoolLeaderboard, costPerPass, evaluateRightSizing, idleSpend, sizing,
  type PoolEfficiencyRow,
} from "./savings-model.ts";
import { dashboardHref } from "./dashboard-navigation.ts";
import { Badge } from "./fleet-view.tsx";
import { Card, CardTitle } from "./ui/card.tsx";
import { Button } from "./ui/button.tsx";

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

export async function runEconomyApply(target: { name: string }, apply: () => Promise<string>): Promise<string> {
  try {
    return await apply();
  } catch {
    return `Could not apply Economy scaling policy for ${target.name}.`;
  }
}

export function PoolEfficiencyLeaderboard({
  rows,
  pools,
  applyEconomy,
  openSettings,
  busyPoolId,
  onApplyEconomy,
  statusText,
}: {
  rows: readonly PoolEfficiencyRow[];
  pools: readonly Pool[];
  applyEconomy?: (pool: Pool) => Promise<string>;
  openSettings?: (pool: Pool) => void;
  busyPoolId?: string | null;
  onApplyEconomy?: (pool: Pool) => void;
  statusText?: string;
}) {
  if (!rows.length) return null;
  const poolMap = new Map(pools.map((p) => [p.id, p]));
  return <Card>
    <div className="panel-section-heading">
      <div>
        <CardTitle>Pool efficiency leaderboard · 7 days</CardTitle>
        <p className="muted">Ranked by observed idle waste descending to highlight the highest-impact pools for Economy scale-to-zero.</p>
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
          {(applyEconomy || openSettings) && <th scope="col">Actions</th>}
        </tr></thead>
        <tbody>
          {rows.map((row) => {
            const target = poolMap.get(row.poolId);
            const busy = busyPoolId === row.poolId;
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
              {(applyEconomy || openSettings) && <td>
                {target && <div className="row-actions">
                  {applyEconomy && onApplyEconomy && <Button variant="default" disabled={busy} onClick={() => onApplyEconomy(target)}>
                    {busy ? "Applying…" : "Apply Economy"}
                  </Button>}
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
  applyEconomy,
}: {
  pools: readonly Pool[];
  openSettings?: (pool: Pool) => void;
  openConfiguration?: (pool: Pool) => void;
  applyEconomy?: (pool: Pool) => Promise<string>;
}) {
  const [selected, select] = useState<string | null>(null);
  const [fraction, setFraction] = useState(50);
  const [overhead, setOverhead] = useState("");
  const [economyBusyPoolId, setEconomyBusyPoolId] = useState<string | null>(null);
  const [economyStatus, setEconomyStatus] = useState("");
  // Stabilize the 7-day analytics window boundary so slider interactions never shift React Query keys.
  const [to, setTo] = useState(alignedHour);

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
  const transferRates: [string, number][] = Object.entries(regionalEgress.microdollarsPerGb);
  if (savedRate) transferRates.unshift(["Current saved rate", savedRate.egressGb]);
  const coverage = totals && coveragePercent(totals);
  const reports = week.data?.seriesLimited.length ? undefined : week.data?.reports;
  const idle = idleSpend(reports?.idleCost);
  const partialIdle = idle && idle.buckets < idle.expected;
  const unit = costPerPass(reports?.cost, reports?.passed);
  const extra = parseDollars(overhead);
  const forecast = data?.estimate.forecast;
  const failed = [usage, week].filter(q => q.isError);

  const leaderboardRows = buildPoolLeaderboard(pools, poolWeek.data?.reports);
  const selectedPoolInsights = pool
    ? data?.jobInsights?.pools.find((entry) => entry.poolId === pool.id) ?? null
    : null;
  const selectedPoolEstimate = pool
    ? data?.estimate.pools.find((entry) => entry.poolId === pool.id) ?? null
    : null;
  const elapsedMs = data ? Math.max(1, data.estimate.through - data.period.start) : 0;
  const periodMs = data ? Math.max(elapsedMs, data.period.end - data.period.start) : 0;
  const projectedMonthlyRunnerHours = selectedPoolEstimate && elapsedMs > 0 && periodMs > 0
    ? selectedPoolEstimate.runnerHours * (periodMs / elapsedMs)
    : null;

  function triggerApplyEconomy(target: Pool) {
    if (!applyEconomy) return;
    if (!window.confirm(`Switch ${target.name} to Economy (scale to zero after 2 min idle)?`)) return;
    setEconomyBusyPoolId(target.id);
    setEconomyStatus(`Saving Economy scale-to-zero policy for ${target.name}…`);
    void runEconomyApply(target, () => applyEconomy(target))
      .then((msg) => setEconomyStatus(msg))
      .finally(() => setEconomyBusyPoolId(null));
  }

  function refreshAll() {
    const plan = planSavingsRefresh(to, alignedHour(), pools.length);
    if (plan.refetchUsage) void usage.refetch();
    if (plan.updateTo !== null) setTo(plan.updateTo);
    if (plan.refetchWeek) void week.refetch();
    if (plan.refetchPoolWeek) void poolWeek.refetch();
  }

  return <div className="savings">
    {data && !savedRate && <Card>
      <div className="panel-section-heading">
        <div>
          <CardTitle>Add Bunny rate card to unlock cost estimates</CardTitle>
          <p className="muted">Save your Bunny CPU, memory, and egress rates once to see live spend, idle waste, and savings estimates.</p>
        </div>
        <Button variant="default" asChild><a href="#/usage">Set up rate card →</a></Button>
      </div>
    </Card>}
    <Card>
      <div className="savings-header"><CardTitle>Runner economics</CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          <label>Scope <select value={pool?.id ?? ""} onChange={event => {
            select(event.target.value); setOverhead(""); setFraction(50); setEconomyStatus("");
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
      applyEconomy={applyEconomy}
      openSettings={openSettings}
      busyPoolId={economyBusyPoolId}
      onApplyEconomy={triggerApplyEconomy}
      statusText={economyStatus}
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
          {pool && applyEconomy && <Button variant="default" disabled={economyBusyPoolId === pool.id} onClick={() => triggerApplyEconomy(pool)}>
            {economyBusyPoolId === pool.id ? "Applying…" : "Apply Economy (2 min scale-to-zero)"}
          </Button>}
          {pool && openSettings ? <Button onClick={() => openSettings(pool)}>Tune scaling policy</Button>
            : <a href="#/settings">Review scaling profiles →</a>}
        </div>
        {economyStatus && <p className="muted" role="status">{economyStatus}</p>}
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
          {pool.resourceLimits ? ` · current limits: ${pool.resourceLimits.cpuMillis != null ? formatCores(pool.resourceLimits.cpuMillis) : "pod max"} CPU, ${pool.resourceLimits.memoryMiB != null ? formatGiB(pool.resourceLimits.memoryMiB) : "pod max"} RAM` : " · using full Bunny pod ceiling"}</p>
        <RunnerSizing
          poolId={pool.id}
          runners={pool.runners}
          resourceLimits={pool.resourceLimits}
          podCeiling={pool.podCeiling}
          jobInsights={selectedPoolInsights}
          rateCard={savedRate ?? null}
          monthlyRunnerHours={projectedMonthlyRunnerHours}
        />
        <div className="dashboard-page-actions">
          {openConfiguration && <Button onClick={() => openConfiguration(pool)}>Open runner limits</Button>}
          <a href={dashboardHref({ section: "pools", poolId: pool.id })}>Open pool →</a>
        </div>
      </>}
    </Card>
    {totals && totals.egressGb > 0 && <Card><CardTitle>Regional transfer comparison</CardTitle>
      <p>Estimated cost for this month’s {totals.egressGb.toFixed(2)} GB outbound at each rate.</p>
      <dl className="savings-rates">
        {transferRates.map(([name, rate]) =>
          <div key={name}><dt>{name} · {formatMicrodollars(rate)}/GB</dt>
            <dd>{formatMicrodollars(Math.round(rate * totals.egressGb))}</dd></div>)}
      </dl>
      <p className="muted"><a href={regionalEgress.source}>Bunny regional prices</a> checked {regionalEgress.checked}.
        Assumes all observed traffic is billable. Bunny bills CDN traffic separately.
        Check latency and residency before moving a workload.</p>
    </Card>}
  </div>;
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

function ConfidenceBadge({ confidence, samples }: { confidence: "high" | "partial"; samples: number }) {
  return <Badge
    label={`${confidence === "high" ? "High" : "Partial"} · ${samples} sample${samples === 1 ? "" : "s"}`}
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
        {advice.cpu.status === "cpu-throttled" && advice.cpu.recommendedMillis !== null ? <>
          <strong>CPU throttled:</strong>{" "}
          {cpu ? `CPU peaked at ${Math.ceil(cpu.peak)} mCPU (${formatCores(Math.ceil(cpu.peak))}). ` : ""}
          Consider raising CPU to {formatCores(advice.cpu.recommendedMillis)} ({advice.cpu.recommendedMillis} mCPU).
          {" "}{advice.cpu.confidence && <ConfidenceBadge confidence={advice.cpu.confidence} samples={advice.cpu.samples} />}
        </> : cpu ? <>
          CPU peaked at {Math.ceil(cpu.peak)} mCPU ({formatCores(Math.ceil(cpu.peak))}). Review a{" "}
          {formatCores(advice.cpu.recommendedMillis ?? cpu.suggested)} ({advice.cpu.recommendedMillis ?? cpu.suggested} mCPU) limit
          {advice.cpu.headroomPercent !== null ? ` (${advice.cpu.headroomPercent}% headroom)` : ""}.
          {" "}<ConfidenceBadge confidence={cpu.confidence} samples={cpu.samples} />
        </> : "Insufficient CPU samples."}
      </li>
      <li>
        {advice.ram.status === "oom-risk" && advice.ram.recommendedMiB !== null ? <>
          <strong>OOM risk:</strong>{" "}
          {ram ? `Memory peaked at ${Math.ceil(ram.peak)} MiB (${formatGiB(Math.ceil(ram.peak))}). ` : ""}
          Do not shrink memory — raise limit to {formatGiB(advice.ram.recommendedMiB)} ({advice.ram.recommendedMiB} MiB).
          {" "}{advice.ram.confidence && <ConfidenceBadge confidence={advice.ram.confidence} samples={advice.ram.samples} />}
        </> : ram ? <>
          Memory peaked at {Math.ceil(ram.peak)} MiB ({formatGiB(Math.ceil(ram.peak))}). Review a{" "}
          {formatGiB(advice.ram.recommendedMiB ?? ram.suggested)} ({advice.ram.recommendedMiB ?? ram.suggested} MiB) limit
          {advice.ram.headroomPercent !== null ? ` (${advice.ram.headroomPercent}% headroom)` : ""}.
          {" "}<ConfidenceBadge confidence={ram.confidence} samples={ram.samples} />
        </> : "Insufficient memory samples."}
      </li>
    </ul>
    <p className="muted">
      Suggestions add 25% headroom above observed peaks across available runner metrics and runner-reported job telemetry (advisory only) over the last seven days.
      Compare with pod limits before changing new runners. A lower CPU limit can extend builds.
    </p>
  </>;
}

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AnalyticsDashboardResponse } from "../../packages/metrics/analytics.ts";
import type { Pool } from "./fleet-model.ts";
import type { UsageResponse } from "./usage.tsx";
import { fetchJson, queries } from "./queries.ts";
import { activeRateCard, coveragePercent, describeForecast, formatMicrodollars, parseDollars, regionalEgress } from "./usage-model.ts";
import { costPerPass, idleSpend, sizing } from "./savings-model.ts";
import { dashboardHref } from "./dashboard-navigation.ts";
import { Card, CardTitle } from "./ui/card.tsx";
import { Button } from "./ui/button.tsx";

function useReport<T>(path: string) {
  return useQuery({
    queryKey: ["savings", path], queryFn: ({ signal }) => fetchJson<T>(path, signal),
    staleTime: 30_000,
    refetchInterval: 300_000,
  }, queries);
}

const money = (usd: number) => formatMicrodollars(Math.round(usd * 1_000_000));
const formatCores = (mcpu: number) => `${Number((mcpu / 1000).toFixed(2))} cores`;
const formatGiB = (mib: number) => `${Number((mib / 1024).toFixed(2))} GiB`;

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
  const [economyBusy, setEconomyBusy] = useState(false);
  const [economyStatus, setEconomyStatus] = useState("");
  const pool = selected === null
    ? (pools.length === 1 ? pools[0] : undefined)
    : pools.find(p => p.id === selected);
  const scope = pool ? "&pool=" + encodeURIComponent(pool.id) : "";
  const usage = useReport<UsageResponse>("/v1/usage?" + scope.slice(1));
  // Align the 30-minute job series with the hourly price buckets.
  const to = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const week = useReport<AnalyticsDashboardResponse>(`/v1/analytics?from=${to - 7 * 86_400_000}&to=${to}&group=fleet&metrics=cost,idleCost,passed` + scope);
  const data = usage.data;
  const totals = data?.estimate.totals;
  const savedRate = data && activeRateCard(data.rateCards, Date.now());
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
        <label>Scope <select value={pool?.id ?? ""} onChange={event => {
          select(event.target.value); setOverhead(""); setFraction(50); setEconomyStatus("");
        }}>
          <option value="">All visible pools</option>
          {pools.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select></label>
      </div>
      {(week.isPending || usage.isPending) && <p role="status">Reading usage…</p>}
      {failed.length > 0 && <p role="alert">Some readings could not refresh. Showing available data.{" "}
        <Button onClick={() => failed.forEach(q => void q.refetch())}>Retry</Button></p>}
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
    <div className="savings-grid">
      <Card><CardTitle>What if idle time fell?</CardTitle>
        <label>Share of observed idle cost removed <strong>{fraction}%</strong>
          <input type="range" min="0" max="100" step="5" value={fraction} onChange={e => setFraction(e.target.valueAsNumber)} /></label>
        <output>{idle ? money(idle.amount * fraction / 100) : "—"}</output>
        <p className="muted">{partialIdle
          ? `Partial estimate based on ${idle.buckets} of ${idle.expected} hours. Gaps are excluded.`
          : "Potential reduction over the past seven days."} Cold starts, cache misses and drain time can reduce savings.</p>
        <div className="dashboard-page-actions">
          {pool && applyEconomy && <Button variant="default" disabled={economyBusy} onClick={() => {
            if (!window.confirm(`Switch ${pool.name} to Economy (scale to zero after 2 min idle)?`)) return;
            setEconomyBusy(true);
            setEconomyStatus("Saving Economy scale-to-zero policy…");
            void applyEconomy(pool).then((msg) => setEconomyStatus(msg)).finally(() => setEconomyBusy(false));
          }}>{economyBusy ? "Applying…" : "Apply Economy (2 min scale-to-zero)"}</Button>}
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
        <RunnerSizing poolId={pool.id} runners={pool.runners} />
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

export function RunnerSizing({ poolId, runners }: { poolId: string; runners: Pool["runners"] }) {
  if (runners === null) return <p role="status">Sizing is paused because the current runner list is unavailable.</p>;
  return <ObservedSizing poolId={poolId} runners={runners} />;
}

function ObservedSizing({ poolId, runners }: { poolId: string; runners: NonNullable<Pool["runners"]> }) {
  const resources = useReport<AnalyticsDashboardResponse>(
    "/v1/analytics?range=7d&group=runner&metrics=cpuPeak,ramPeak&pool=" + encodeURIComponent(poolId),
  );
  if (resources.isPending) return <p role="status">Reading runner peaks…</p>;
  const report = resources.data;
  const failure = resources.isError && <p role="alert">
    {report ? "Couldn’t refresh runner peaks. Showing the last readings." : "Couldn’t load runner peaks."}{" "}
    <Button onClick={() => void resources.refetch()}>Retry</Button>
  </p>;
  if (!report) return failure;
  if (report.seriesLimited.length) return <>{failure}<p>Too many runner series for a reliable comparison.</p></>;
  const cpu = sizing(report.reports.cpuPeak, runners, 1000, 100);
  const ram = sizing(report.reports.ramPeak, runners, 1024, 64);
  return <>
    {failure}
    {runners.length === 0 && (cpu || ram) && <p>No runners are active. Use peaks from retired runners to size the next scale-up.</p>}
    <ul>
      <li>{cpu ? `CPU peaked at ${Math.ceil(cpu.peak)} mCPU (${formatCores(Math.ceil(cpu.peak))}). Review a ${formatCores(cpu.suggested)} (${cpu.suggested} mCPU) limit.` : "Insufficient CPU samples."}</li>
      <li>{ram ? `Memory peaked at ${Math.ceil(ram.peak)} MiB (${formatGiB(Math.ceil(ram.peak))}). Review a ${formatGiB(ram.suggested)} (${ram.suggested} MiB) limit.` : "Insufficient memory samples."}</li>
    </ul>
    <p className="muted">Suggestions add 25% to peak usage and require six measured intervals per runner over the last seven days. Brief spikes may be missed.
      Compare with pod limits before changing new runners. A lower CPU limit can extend builds.</p>
  </>;
}

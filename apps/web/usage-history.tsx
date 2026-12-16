import { Fragment, useState } from "react";
import type {
  UsageHistory,
  UsageHistoryTotals,
} from "../../packages/control/store/usage-history.ts";
import { Icon } from "./icons.tsx";
import { Button } from "./ui/button.tsx";
import { csvCell, formatMicrodollars } from "./usage-model.ts";

export type HistoryReport = UsageHistory & {
  source: "validated-estimate" | "unverified";
};
type HistoryRow = UsageHistoryTotals & {
  month: string;
  poolId?: string;
  change: number | null;
};
const day = 86_400_000;
const utc = (at: number) =>
  new Date(at).toISOString().slice(0, 16).replace("T", " ");
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
const money = (value: number | null) =>
  value === null ? "—" : formatMicrodollars(value);

function rows(data: HistoryReport) {
  const months = new Map(data.months.map((row) => [row.month, row]));
  return data.months.map((month) => {
    const prior = new Date(month.month + "-01T00:00:00Z");
    prior.setUTCMonth(prior.getUTCMonth() - 1);
    const previous = months.get(prior.toISOString().slice(0, 7));
    const previousPools = new Map(
      previous?.pools.map((pool) => [pool.poolId, pool]),
    );
    const change = (current: UsageHistoryTotals, last?: UsageHistoryTotals) =>
      current.partial ||
      last?.partial ||
      current.cost === null ||
      last?.cost == null
        ? null
        : current.cost - last.cost;
    return {
      ...month,
      change: change(month, previous),
      pools: month.pools.map((pool) => ({
        ...pool,
        month: month.month,
        change: change(pool, previousPools.get(pool.poolId)),
      })),
    };
  });
}

const headings = [
  "Runner hours",
  "Jobs",
  "Job minutes",
  "Peak runners",
  "First peak (UTC)",
  "Estimated USD",
  "Change (USD)",
  "Idle USD",
  "Busy USD",
  "Coverage",
];

export function buildUsageHistoryCsv(report: HistoryReport) {
  const lines = [["Month (UTC)", "Pool", ...headings].join(",")];
  const usd = (amount: number | null) =>
    amount === null ? null : (amount / 1_000_000).toFixed(6);
  function add(row: HistoryRow) {
    lines.push(
      [
        row.month,
        row.poolId ?? "",
        row.runnerHours?.toFixed(4),
        row.jobs,
        row.jobMinutes.toFixed(4),
        row.peak,
        row.peakAt === null ? null : utc(row.peakAt),
        usd(row.cost),
        usd(row.change),
        usd(row.idleCost),
        usd(row.busyCost),
        row.partial ? "Partial" : "Complete",
      ]
        .map(csvCell)
        .join(","),
    );
  }
  for (const month of rows(report)) {
    add(month);
    month.pools.forEach(add);
  }
  return lines.join("\r\n") + "\r\n";
}

function Concurrency({ data }: { data: HistoryReport }) {
  const [selected, setSelected] = useState("");
  const month = data.months.find((row) => row.month === selected)?.month ?? "";
  const points = month
    ? data.series.filter((point) => utc(point.at).startsWith(month))
    : data.series;
  const peak = points.length
    ? points.reduce((best, p) => (p.count > best.count ? p : best))
    : null;
  const start = Date.parse(
    (month || data.months.at(-1)!.month) + "-01T00:00:00Z",
  );
  const end = new Date((month || data.months[0]!.month) + "-01T00:00:00Z");
  end.setUTCMonth(end.getUTCMonth() + 1);
  const width = 720;
  const step = (width * day) / (end.getTime() - start);
  const x = (at: number) => (Math.floor((at - start) / day) + 0.5) * step;
  const bar = Math.min(24, step * 0.85);
  return (
    <section className="panel-section">
      <div className="panel-section-heading">
        <h3>Daily peak runners</h3>
        <label>
          Chart range{" "}
          <select value={month} onChange={(e) => setSelected(e.target.value)}>
            <option value="">All months</option>
            {data.months.map((row) => (
              <option key={row.month}>{row.month}</option>
            ))}
          </select>
        </label>
      </div>
      {peak ? (
        <>
          <p>
            <strong>Peak {peak.count}</strong> · {utc(peak.at)} UTC
          </p>
          <svg
            viewBox="0 0 720 148"
            role="img"
            className="block h-36 w-full"
            aria-label={`Daily concurrent runners, peak ${peak.count} at ${utc(peak.at)} UTC`}
          >
            <line x1="0" x2={width} y1="124" y2="124" stroke="var(--border)" />
            {points.map((point) => {
              const h = Math.max(1, (point.count / peak.count) * 110);
              return (
                <rect
                  key={point.at}
                  x={x(point.at) - bar / 2}
                  y={124 - h}
                  height={h}
                  width={bar}
                  fill="var(--accent)"
                >
                  <title>{`${utc(point.at)} UTC · ${point.count} running`}</title>
                </rect>
              );
            })}
            <circle
              cx={x(peak.at)}
              cy="14"
              r="5"
              fill="var(--ink)"
              stroke="var(--surface)"
            />
            <text x="0" y="144" fontSize="12" fill="var(--muted)">
              {utc(start).slice(0, 10)}
            </text>
            <text
              x={width}
              y="144"
              textAnchor="end"
              fontSize="12"
              fill="var(--muted)"
            >
              {utc(end.getTime() - day).slice(0, 10)}
            </text>
          </svg>
        </>
      ) : (
        <p className="muted">No observed pod lifetimes in this range.</p>
      )}
      <p className="muted">
        Daily maxima use observed pod lifetimes at minute resolution. Gaps have
        no recorded runners.
      </p>
    </section>
  );
}

export function UsageHistoryPanel({
  data,
  open,
}: {
  data: HistoryReport;
  open(month: string, poolId?: string): void;
}) {
  const [expanded, setExpanded] = useState<string[]>([]);
  if (!data.months.length)
    return <p className="muted">No usage recorded in this period.</p>;
  function renderRow(row: HistoryRow, summary: boolean) {
    const expandedNow = expanded.includes(row.month);
    return (
      <tr
        key={row.poolId ?? row.month}
        className={summary ? undefined : "usage-subrow"}
      >
        <th scope="row" className={summary ? undefined : "usage-subrow-label"}>
          {summary && (
            <button
              type="button"
              className="usage-expand-toggle"
              aria-label={`Pools in ${row.month}`}
              aria-expanded={expandedNow}
              onClick={() =>
                setExpanded((values) =>
                  values.includes(row.month)
                    ? values.filter((m) => m !== row.month)
                    : [...values, row.month],
                )
              }
            >
              <Icon
                name={expandedNow ? "chevron-down" : "chevron-right"}
                size={14}
              />
            </button>
          )}
          <Button
            variant="ghost"
            onClick={() => open(row.month, row.poolId)}
            aria-label={`Open ${row.month} overview${row.poolId ? " for " + row.poolId : ""}`}
          >
            {row.poolId ?? row.month}
          </Button>
        </th>
        <td className="numeric">
          {row.runnerHours === null ? "—" : number.format(row.runnerHours)}
        </td>
        <td className="numeric">{number.format(row.jobs)}</td>
        <td className="numeric">{number.format(row.jobMinutes)}</td>
        <td className="numeric">{row.peak ?? "—"}</td>
        <td className="numeric">
          {row.peakAt === null ? "—" : utc(row.peakAt)}
        </td>
        <td className="numeric">{money(row.cost)}</td>
        <td className="numeric">
          {row.change !== null && row.change > 0 ? "+" : ""}
          {money(row.change)}
        </td>
        <td className="numeric">{money(row.idleCost)}</td>
        <td className="numeric">{money(row.busyCost)}</td>
        <td>{row.partial ? "Partial" : "Complete"}</td>
      </tr>
    );
  }
  return (
    <>
      <Concurrency data={data} />
      <section className="panel-section">
        <h3>Monthly usage (UTC)</h3>
        <p className="muted">
          Select a month for its overview. Jobs count in the month they
          finished. Cost change compares measured estimates with the previous
          calendar month.{" "}
          {data.source === "unverified" && "Estimates are unverified."}
        </p>
        <div
          className="table-wrap"
          role="region"
          tabIndex={0}
          aria-label="Monthly usage"
        >
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Month · pool</th>
                {headings.map((title) => (
                  <th scope="col" className="numeric" key={title}>
                    {title}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows(data).map((month) => (
                <Fragment key={month.month}>
                  {renderRow(month, true)}
                  {expanded.includes(month.month) &&
                    month.pools.map((pool) => renderRow(pool, false))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
        <p className="usage-footnote">
          Partial months have missing measurements or start at the 400-day
          retention cutoff. Dashes indicate unavailable values. Idle and busy
          estimates require recorded activity. The current month covers usage so
          far.
        </p>
      </section>
    </>
  );
}

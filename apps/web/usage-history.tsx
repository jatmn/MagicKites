import { Fragment, useState } from "react";
import type {
  UsageHistory,
  UsageHistoryTotals,
} from "../../packages/control/store/usage-history.ts";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  FormField,
  InfoTip,
  NativeSelect,
  StatusBadge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  DetailsSheet,
} from "./ui/index.ts";
import { csvCell } from "./usage-model.ts";
import {
  formatHours,
  formatMicrodollars,
  formatMinutes,
  csvDollars,
  csvQuantity,
  wholeNumber,
} from "./format.ts";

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
  function add(row: HistoryRow) {
    lines.push(
      [
        row.month,
        row.poolId ?? "",
        row.runnerHours === null ? null : csvQuantity(row.runnerHours),
        row.jobs,
        csvQuantity(row.jobMinutes),
        row.peak,
        row.peakAt === null ? null : utc(row.peakAt),
        csvDollars(row.cost),
        csvDollars(row.change),
        csvDollars(row.idleCost),
        csvDollars(row.busyCost),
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
    <Card>
      <CardHeader>
        <CardTitle>
          Daily peak runners{" "}
          <InfoTip text="Daily maxima use observed pod lifetimes at minute resolution." />
        </CardTitle>
        <FormField htmlFor="usage-chart-range" label="Chart range">
          <NativeSelect
            id="usage-chart-range"
            value={month}
            onChange={(e) => setSelected(e.target.value)}
          >
            <option value="">All months</option>
            {data.months.map((row) => (
              <option key={row.month}>{row.month}</option>
            ))}
          </NativeSelect>
        </FormField>
      </CardHeader>
      <CardContent>
        {peak ? (
          <>
            <StatusBadge tone="active">
              Peak {peak.count} · {utc(peak.at)} UTC
            </StatusBadge>
            <svg
              viewBox="0 0 720 148"
              role="img"
              className="block h-36 w-full"
              aria-label={`Daily concurrent runners, peak ${peak.count} at ${utc(peak.at)} UTC`}
            >
              <line
                x1="0"
                x2={width}
                y1="124"
                y2="124"
                stroke="var(--border)"
              />
              {points.map((point) => {
                const h = Math.max(
                  1,
                  (point.count / Math.max(1, peak.count)) * 110,
                );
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
              <text
                x="0"
                y="144"
                className="text-[length:var(--text-xs)]"
                fill="var(--muted)"
              >
                {utc(start).slice(0, 10)}
              </text>
              <text
                x={width}
                y="144"
                textAnchor="end"
                className="text-[length:var(--text-xs)]"
                fill="var(--muted)"
              >
                {utc(end.getTime() - day).slice(0, 10)}
              </text>
            </svg>
          </>
        ) : (
          <EmptyState message="No observed pod lifetimes in this range." />
        )}
      </CardContent>
    </Card>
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
    return <EmptyState message="No usage recorded in this period." />;
  function renderRow(row: HistoryRow, summary: boolean) {
    const expandedNow = expanded.includes(row.month);
    return (
      <TableRow
        key={row.poolId ?? row.month}
        variant={summary && expandedNow ? "group" : "default"}
      >
        <TableCell>
          <Button
            variant="ghost"
            onClick={() => open(row.month, row.poolId)}
            aria-label={
              "Open " +
              row.month +
              " overview" +
              (row.poolId ? " for " + row.poolId : "")
            }
          >
            {row.poolId ?? row.month}
          </Button>
        </TableCell>
        <TableCell>
          <StatusBadge tone={row.partial ? "attention" : "good"}>
            {row.partial ? "Partial" : "Complete"}
          </StatusBadge>
        </TableCell>
        <TableCell align="right">
          {row.runnerHours === null ? "—" : formatHours(row.runnerHours)}
        </TableCell>
        <TableCell align="right">{money(row.cost)}</TableCell>
        <TableCell align="right">
          {row.change !== null && row.change > 0 ? "+" : ""}
          {money(row.change)}
        </TableCell>
        <TableCell>
          <DetailsSheet
            label="Usage"
            triggerLabel={"Usage for " + (row.poolId ?? row.month)}
            title={
              "Usage · " + (row.poolId ? row.poolId + " · " : "") + row.month
            }
            items={[
              { label: "Jobs", value: wholeNumber.format(row.jobs) },
              { label: "Job minutes", value: formatMinutes(row.jobMinutes) },
              { label: "Peak runners", value: row.peak ?? "—" },
              {
                label: "First peak (UTC)",
                value:
                  row.peakAt === null ? (
                    "—"
                  ) : (
                    <span className="whitespace-nowrap">{utc(row.peakAt)}</span>
                  ),
              },
              { label: "Idle cost", value: money(row.idleCost) },
              { label: "Busy cost", value: money(row.busyCost) },
            ]}
          />
        </TableCell>
        <TableCell>
          {summary && (
            <Button
              variant="outline"
              aria-label={"Pools in " + row.month}
              aria-expanded={expandedNow}
              onClick={() =>
                setExpanded((values) =>
                  values.includes(row.month)
                    ? values.filter((m) => m !== row.month)
                    : [...values, row.month],
                )
              }
            >
              {expandedNow ? "Hide pools" : "Show pools"}
            </Button>
          )}
        </TableCell>
      </TableRow>
    );
  }
  return (
    <>
      <Concurrency data={data} />
      <Card>
        <CardHeader>
          <CardTitle>
            Monthly usage (UTC){" "}
            <InfoTip text="Partial months have measurement gaps or start at the retention cutoff." />
          </CardTitle>
          {data.source === "unverified" && (
            <StatusBadge tone="attention">Unverified estimates</StatusBadge>
          )}
        </CardHeader>
        <CardContent>
          <EmptyState message="Dashes indicate missing measurements, activity or comparable months." />
          <Table aria-label="Monthly usage">
            <TableHeader>
              <TableRow>
                <TableHead>Month or pool</TableHead>
                <TableHead>Coverage</TableHead>
                <TableHead align="right">Runner hours</TableHead>
                <TableHead align="right">Estimated USD</TableHead>
                <TableHead align="right">
                  Change{" "}
                  <InfoTip text="Cost change compares complete estimates with the previous calendar month." />
                </TableHead>
                <TableHead>
                  Details{" "}
                  <InfoTip text="Jobs count in the month they finished." />
                </TableHead>
                <TableHead>Pools</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows(data).map((month) => (
                <Fragment key={month.month}>
                  {renderRow(month, true)}
                  {expanded.includes(month.month) &&
                    month.pools.map((pool) => renderRow(pool, false))}
                </Fragment>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </>
  );
}

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { ApiUsageReport } from "../../packages/control/store/api-usage.ts";
import { fetchJson, queries } from "./queries.ts";
import { Card, CardTitle } from "./ui/card.tsx";

type Bucket = ApiUsageReport["buckets"][number];
const purposes = {
  fleet: "Fleet observation",
  logs: "Runner logs",
  jobs: "Jobs",
  analytics: "Analytics",
  scaling: "Scaling writes",
  releases: "Releases",
  setup: "Setup",
};
const number = new Intl.NumberFormat();
const date = new Intl.DateTimeFormat(undefined, {
  dateStyle: "short",
  timeStyle: "medium",
});
const percentage = new Intl.NumberFormat(undefined, {
  style: "percent",
  maximumFractionDigits: 1,
});

function Quotas({ data }: { data: ApiUsageReport }) {
  return (
    <div className="grid gap-4 md:grid-cols-2">
      {(["Buildkite", "Bunny"] as const).map((provider) => {
        const rows = data.quotas.filter((row) => row.provider === provider);
        return (
          <div key={provider}>
            <h3>{provider}</h3>
            {!rows.some((row) => row.scope !== "query") && (
              <p className="muted">No rate-limit headers reported.</p>
            )}
            {rows.map(
              ({
                api,
                scope,
                observedAt,
                limit,
                remaining,
                resetAt,
                complexity,
              }) => {
                const expired = (resetAt ?? observedAt + 300_000) <= data.to;
                const used =
                  limit && remaining !== null && remaining <= limit
                    ? (limit - remaining) / limit
                    : null;
                if (scope === "query")
                  return (
                    <p key={api + scope}>
                      Latest GraphQL complexity · {complexity} points at{" "}
                      {date.format(observedAt)}
                    </p>
                  );
                return (
                  <div key={api + scope}>
                    <strong>
                      {api} · {scope}
                    </strong>{" "}
                    {expired && <span>Last observed · </span>}
                    {used !== null && (
                      <>
                        <meter
                          min="0"
                          max="1"
                          high={0.8}
                          optimum={0}
                          value={used}
                          aria-label={`${provider} ${api} ${scope} used`}
                        />{" "}
                        {percentage.format(used)} used ·{" "}
                      </>
                    )}
                    {remaining === null ? "Unknown" : number.format(remaining)}
                    {limit !== null && ` of ${number.format(limit)}`} remaining
                    <p className="muted">
                      Observed {date.format(observedAt)} ·{" "}
                      {resetAt === null
                        ? "Reset unknown"
                        : `Reset ${date.format(resetAt)}`}
                    </p>
                  </div>
                );
              },
            )}
          </div>
        );
      })}
    </div>
  );
}

function trend(rows: Bucket[], data: ApiUsageReport) {
  const step = 300 / (Math.floor((data.to - data.from) / data.width) + 1);
  const scale = 36 / Math.max(...rows.map((row) => row.requests));
  return (
    <svg
      viewBox="0 0 300 44"
      width="300"
      height="44"
      role="img"
      aria-label={`${purposes[rows[0]!.purpose]} requests over time`}
    >
      <line x1="0" y1="44" x2="300" y2="44" stroke="var(--border)" />
      {rows.map(({ at, requests, errors, limited }) => (
        <g
          key={at}
          transform={`translate(${((at - data.from) / data.width) * step} 0)`}
        >
          <title>{`${date.format(at)} · ${requests} requests · ${limited} rate-limited · ${errors} errors`}</title>
          <rect
            y={44 - requests * scale}
            width={step - 1}
            height={requests * scale}
            fill="var(--accent)"
          />
          {limited > 0 && (
            <circle cx={step / 2} cy="3" r="2" fill="var(--warn-border)" />
          )}
          {errors > 0 && (
            <rect
              x={step / 2 - 2}
              y="6"
              width="4"
              height="4"
              fill="var(--danger)"
            />
          )}
        </g>
      ))}
    </svg>
  );
}

export function ApiReport({ data }: { data: ApiUsageReport }) {
  const [filter, setFilter] = useState("");
  const groups = new Map<Bucket["purpose"], Map<number, Bucket>>();
  const causes = (purpose: Bucket["purpose"]) =>
    [
      ...new Set(
        data.errorCauses
          .filter(
            (row) =>
              row.purpose === purpose &&
              (!filter || filter === row.provider + " " + row.api),
          )
          .map((row) => row.cause),
      ),
    ].join(", ");
  let total = 0;
  for (const row of data.buckets) {
    if (filter && filter !== row.provider + " " + row.api) continue;
    if (!groups.has(row.purpose)) groups.set(row.purpose, new Map());
    const series = groups.get(row.purpose)!;
    const bucket = series.get(row.at);
    if (bucket) {
      bucket.requests += row.requests;
      bucket.limited += row.limited;
      bucket.errors += row.errors;
    } else series.set(row.at, { ...row });
    total += row.requests;
  }
  return (
    <>
      <Quotas data={data} />
      <div className="panel-section-heading">
        <h3>{number.format(total)} requests</h3>
        <label>
          API{" "}
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">All APIs</option>
            {["Buildkite REST", "Buildkite GraphQL", "Bunny REST"].map(
              (name) => (
                <option key={name}>{name}</option>
              ),
            )}
          </select>
        </label>
      </div>
      <p className="muted">
        {date.format(data.from)} – {date.format(data.to)} · Counts include
        retries. Each row shows its own peak. Circles mark rate limits and
        squares mark errors.
      </p>
      {total ? (
        <div
          className="table-wrap"
          role="region"
          tabIndex={0}
          aria-label="API requests by purpose"
        >
          <table className="data-table">
            <thead>
              <tr>
                <th>Purpose</th>
                <th>
                  Requests per{" "}
                  {data.width === 60_000
                    ? "minute"
                    : data.width === 3_600_000
                      ? "hour"
                      : "day"}
                </th>
                {["Requests", "Share", "Rate-limited", "Errors"].map(
                  (label) => (
                    <th key={label} className="numeric">
                      {label}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {[...groups].map(([purpose, series]) => {
                const rows = [...series.values()];
                const sum = (key: "requests" | "limited" | "errors") =>
                  rows.reduce((n, row) => n + row[key], 0);
                const cause = causes(purpose);
                return (
                  <tr key={purpose}>
                    <th scope="row">{purposes[purpose]}</th>
                    <td>{trend(rows, data)}</td>
                    <td className="numeric">
                      {number.format(sum("requests"))}
                    </td>
                    <td className="numeric">
                      {percentage.format(sum("requests") / total)}
                    </td>
                    <td className="numeric">{number.format(sum("limited"))}</td>
                    <td className="numeric">
                      {number.format(sum("errors"))}
                      {cause && <span className="muted">{` · ${cause}`}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p>No requests recorded in this range.</p>
      )}
    </>
  );
}

export default function ApiUsage() {
  const [range, setRange] = useState("24h");
  const query = useQuery(
    {
      queryKey: ["api-usage", range],
      gcTime: 0,
      refetchInterval: 30_000,
      queryFn: ({ signal }) =>
        fetchJson<ApiUsageReport>(
          `/v1/settings/api-usage?range=${range}`,
          signal,
        ),
    },
    queries,
  );
  return (
    <Card>
      <div className="panel-section-heading">
        <CardTitle>API usage</CardTitle>
        <label>
          Range{" "}
          <select value={range} onChange={(e) => setRange(e.target.value)}>
            <option value="1h">Last hour</option>
            <option value="24h">Last 24 hours</option>
            <option value="30d">Last 30 days</option>
          </select>
        </label>
      </div>
      {query.isError ? (
        <p role="alert">API usage is unavailable. Use Refresh to try again.</p>
      ) : query.data ? (
        <ApiReport data={query.data} />
      ) : (
        <p role="status">Loading API usage…</p>
      )}
    </Card>
  );
}

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { ApiUsageReport } from "../../packages/control/store/api-usage.ts";
import { fetchJson, queries } from "./queries.ts";
import {
  DataTable,
  EmptyState,
  FormSection,
  Label,
  NativeSelect,
  StatCard,
  StatCardGrid,
  StatusBadge,
  TechnicalDetails,
  UnavailableState,
} from "./ui/index.ts";
import {
  hourMinute,
  percentOneDecimal,
  shortDateTime,
  threeDecimals,
} from "./format.ts";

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
function Quotas({ data }: { data: ApiUsageReport }) {
  return (
    <StatCardGrid>
      {(["Buildkite", "Bunny"] as const).map((provider) => {
        const rows = data.quotas.filter(
          (row) => row.provider === provider && row.scope !== "query",
        );
        if (!rows.length)
          return (
            <StatCard
              key={provider}
              label={provider + " remaining"}
              value="—"
              detail="No rate-limit headers reported"
            />
          );
        return rows.map(
          ({ api, scope, limit, remaining, observedAt, resetAt }) => {
            const stale = (resetAt ?? observedAt + 300_000) <= data.to;
            const share =
              limit && remaining !== null && remaining <= limit
                ? remaining / limit
                : null;
            const label = provider + " " + api + " " + scope;
            const amount =
              remaining === null
                ? limit === null
                  ? "No remaining count"
                  : "Maximum " +
                    threeDecimals.format(limit) +
                    ", remaining count not reported"
                : threeDecimals.format(remaining) +
                  (limit === null ? "" : " of " + threeDecimals.format(limit)) +
                  " remaining";
            return (
              <StatCard
                key={label}
                label={label + (stale ? " last remaining" : " remaining")}
                value={
                  share === null
                    ? remaining === null
                      ? "—"
                      : threeDecimals.format(remaining)
                    : percentOneDecimal.format(share)
                }
                help={
                  amount + " observed " + shortDateTime.format(observedAt) + "."
                }
                tone={
                  stale
                    ? "default"
                    : share === 0
                      ? "critical"
                      : share !== null && share <= 0.2
                        ? "attention"
                        : "default"
                }
                detail={
                  resetAt === null
                    ? stale
                      ? "Reading expired"
                      : "No reset time reported"
                    : (stale ? "Reset at " : "Resets at ") +
                      hourMinute.format(resetAt)
                }
                sparkline={
                  share !== null && (
                    <meter
                      className="w-full"
                      min={0}
                      max={1}
                      high={0.8}
                      optimum={0}
                      value={1 - share}
                      aria-label={
                        label +
                        " " +
                        percentOneDecimal.format(1 - share) +
                        " used"
                      }
                    />
                  )
                }
              />
            );
          },
        );
      })}
      {data.quotas.map(
        (row) =>
          row.scope === "query" &&
          row.complexity !== null && (
            <StatCard
              key={row.provider + row.api}
              label={row.provider + " GraphQL complexity"}
              value={threeDecimals.format(row.complexity) + " points"}
              help={
                "Last observed " + shortDateTime.format(row.observedAt) + "."
              }
            />
          ),
      )}
    </StatCardGrid>
  );
}

function trend(rows: Bucket[], data: ApiUsageReport) {
  if (!rows[0]) return null;
  const step = 300 / (Math.floor((data.to - data.from) / data.width) + 1);
  const scale = 36 / Math.max(...rows.map((row) => row.requests));
  return (
    <svg
      className="min-w-28"
      viewBox="0 0 300 44"
      width="100%"
      height="44"
      role="img"
      aria-label={`${purposes[rows[0].purpose]} requests over time`}
    >
      <line x1="0" y1="44" x2="300" y2="44" stroke="var(--border)" />
      {rows.map(({ at, requests, errors, limited }) => (
        <g
          key={at}
          transform={`translate(${((at - data.from) / data.width) * step} 0)`}
        >
          <title>{`${shortDateTime.format(at)} · ${requests} requests · ${limited} rate-limited · ${errors} errors`}</title>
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

function requestStatus(r: {
  errors: number;
  requests: number;
  limited: number;
  cause: string;
}) {
  return r.errors ? (
    <StatusBadge tone={r.errors / r.requests >= 0.2 ? "critical" : "attention"}>
      {r.cause || "Request failed"}
    </StatusBadge>
  ) : r.limited ? (
    <StatusBadge tone="attention">Rate limited</StatusBadge>
  ) : (
    <StatusBadge tone="good">OK</StatusBadge>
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
    let series = groups.get(row.purpose);
    if (!series) {
      series = new Map();
      groups.set(row.purpose, series);
    }
    const bucket = series.get(row.at);
    if (bucket) {
      bucket.requests += row.requests;
      bucket.limited += row.limited;
      bucket.errors += row.errors;
    } else series.set(row.at, { ...row });
    total += row.requests;
  }
  const rows = [...groups].map(([purpose, series]) => {
    const values = [...series.values()];
    const sum = (key: "requests" | "limited" | "errors") =>
      values.reduce((n, row) => n + row[key], 0);
    return {
      purpose,
      values,
      requests: sum("requests"),
      limited: sum("limited"),
      errors: sum("errors"),
      cause: causes(purpose),
    };
  });
  const interval =
    data.width === 60_000
      ? "minute"
      : data.width === 3_600_000
        ? "hour"
        : "day";
  return (
    <>
      <Quotas data={data} />
      <FormSection
        title={threeDecimals.format(total) + " requests"}
        help="Counts include retries, with rate limits marked by circles and errors by squares."
        headerAction={
          <Label>
            API
            <NativeSelect
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            >
              <option value="">All APIs</option>
              {["Buildkite REST", "Buildkite GraphQL", "Bunny REST"].map(
                (name) => (
                  <option key={name}>{name}</option>
                ),
              )}
            </NativeSelect>
          </Label>
        }
      >
        <DataTable
          caption="API requests by purpose"
          rows={rows}
          rowKey={(row) => row.purpose}
          empty={{ message: "No requests recorded in this range." }}
          columns={[
            {
              id: "purpose",
              header: "Purpose",
              cell: (r) => purposes[r.purpose],
            },
            {
              id: "trend",
              header: "Requests per " + interval,
              cell: (r) => trend(r.values, data),
            },
            {
              id: "requests",
              header: "Requests",
              align: "right",
              cell: (r) => threeDecimals.format(r.requests),
            },
            {
              id: "share",
              header: "Share",
              align: "right",
              cell: (r) => percentOneDecimal.format(r.requests / total),
            },
            {
              id: "limited",
              header: "Rate-limited",
              align: "right",
              cell: (r) => threeDecimals.format(r.limited),
            },
            {
              id: "errors",
              header: "Errors",
              align: "right",
              cell: (r) => threeDecimals.format(r.errors),
            },
            {
              id: "status",
              header: "Status",
              cell: (r) => requestStatus(r),
            },
          ]}
        />
        <TechnicalDetails
          label="Reporting period"
          items={[
            { label: "From", value: shortDateTime.format(data.from) },
            { label: "To", value: shortDateTime.format(data.to) },
          ]}
        />
      </FormSection>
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
    <div className="grid min-w-0 gap-4">
      <div className="flex justify-end">
        <Label>
          Range
          <NativeSelect
            value={range}
            onChange={(e) => setRange(e.target.value)}
          >
            <option value="1h">Last hour</option>
            <option value="24h">Last 24 hours</option>
            <option value="30d">Last 30 days</option>
          </NativeSelect>
        </Label>
      </div>
      {query.isError ? (
        <UnavailableState
          message="Couldn’t load API usage."
          actionLabel="Retry"
          onAction={() => void query.refetch()}
        />
      ) : query.data ? (
        <ApiReport data={query.data} />
      ) : (
        <EmptyState message="Loading API usage…" />
      )}
    </div>
  );
}

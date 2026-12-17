import { useQuery } from "@tanstack/react-query";
import { memo } from "react";
import type {
  PoolHealth,
  PoolHealthResponse,
} from "../../packages/metrics/analytics.ts";
import {
  analyticsDate,
  computeTrendDelta,
  formatDurationSeconds,
  formatPercent,
} from "./analytics-model.ts";
import { dashboardHref, type FleetPeriod } from "./dashboard-navigation.ts";
import { count } from "./fleet-model.ts";
import { fetchJson, queries } from "./queries.ts";
import { InfoTip } from "./ui/info-tip.tsx";

function indexHealth(data: PoolHealthResponse) {
  return {
    byPool: new Map(data.pools.map((pool) => [pool.poolId, pool])),
    bucketCount: data.bucketCount,
    caption: `Job health through ${analyticsDate.format(data.to)} · Success excludes canceled jobs`,
  };
}

function usePoolHealth(period: FleetPeriod, poolId: string) {
  const params = new URLSearchParams({
    poolHealth: "1",
    range: period,
    pool: poolId,
  });
  const path = `/v1/analytics?${params}`;
  const result = useQuery(
    {
      queryKey: ["pool-health", path],
      queryFn: ({ signal }) => fetchJson<PoolHealthResponse>(path, signal),
      select: indexHealth,
      staleTime: 60_000,
      refetchInterval: 5 * 60_000,
    },
    queries,
  );
  return {
    data: result.isError ? undefined : result.data,
    status: result.isError ? "Job history unavailable" : "Loading job history…",
  };
}

// A constant number of SVG paths per row, even for a busy month. Omitted
// buckets leave gaps, and a measured zero wait gets a baseline mark.
function Spark({
  buckets,
  bins,
  wait = false,
}: {
  buckets: PoolHealth["buckets"];
  bins: number;
  wait?: boolean;
}) {
  const peak = Math.max(
    1,
    ...buckets.map((b) =>
      wait ? (b.waitSeconds ?? 0) : b.passed + b.failed + b.canceled,
    ),
  );
  function bars(field: "passed" | "failed" | "canceled" | "waitSeconds") {
    return buckets
      .map((b) => {
        const value = b[field];
        if (value === null || (value === 0 && !wait)) return "";
        const below =
          field === "failed"
            ? b.passed
            : field === "canceled"
              ? b.passed + b.failed
              : 0;
        const y = 24 - (24 * below) / peak;
        const height = wait
          ? Math.max(1, (24 * value) / peak)
          : (24 * value) / peak;
        return `M${4 * b.index} ${y}v-${height}h3V${y}Z`;
      })
      .join("");
  }
  return (
    <svg
      viewBox={`0 0 ${bins * 4} 24`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {wait ? (
        <path fill="var(--info)" d={bars("waitSeconds")} />
      ) : (
        <>
          <path fill="var(--accent)" d={bars("passed")} />
          <path fill="var(--error)" d={bars("failed")} />
          <path fill="var(--quiet)" d={bars("canceled")} />
        </>
      )}
    </svg>
  );
}

const points = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 1,
  signDisplay: "exceptZero",
});

const PoolHealthRow = memo(function PoolHealthRow({
  poolId,
  period,
  health,
  bins,
  status,
}: {
  poolId: string;
  period: FleetPeriod;
  health?: PoolHealth | undefined;
  bins?: number | undefined;
  status: string;
}) {
  if (!bins || !health)
    return (
      <p className="pool-health-note muted">
        {!bins ? status : `No finished jobs recorded in the last ${period}`}
      </p>
    );
  const href = dashboardHref({
    section: "history",
    tab: "jobs",
    poolId,
    period,
  });
  const trend = computeTrendDelta(
    health.successRate,
    health.previousSuccessRate,
    "higher-is-better",
  );
  const buckets = health.buckets;
  const total = (field: "passed" | "failed" | "canceled") =>
    count(buckets.reduce((n, b) => n + b[field], 0));
  const outcomes = `${total("passed")} passed, ${total("failed")} failed, ${total("canceled")} canceled`;
  return (
    <div
      className="pool-health"
      role="group"
      aria-label={`Job health over ${period}`}
    >
      <a
        href={href}
        title={outcomes}
        aria-label={`Finished jobs for ${poolId} over ${period}. ${outcomes}. Open Jobs in Analytics`}
      >
        <span>
          Finished <strong>{count(health.totalJobs)}</strong>
        </span>
        <Spark buckets={buckets} bins={bins} />
      </a>
      <div>
        <span>
          Success{" "}
          <strong>
            {health.successRate === null
              ? "All canceled"
              : formatPercent(health.successRate)}
          </strong>
        </span>
        {trend ? (
          <span data-trend={trend.sentiment}>
            {points.format(trend.absolute)} pts vs prior {period}
          </span>
        ) : (
          <span>
            {health.successRate === null ? "No success rate" : "No prior rate"}
          </span>
        )}
      </div>
      <div>
        <span>
          Median duration{" "}
          <InfoTip
            text={`95th percentile duration · ${formatDurationSeconds(health.durationP95Seconds)}`}
          />
        </span>
        <strong>{formatDurationSeconds(health.durationP50Seconds)}</strong>
      </div>
      {health.queueWaitP50Seconds === null ? (
        <div>
          <span>Queue wait</span>
          <span>No recorded waits</span>
        </div>
      ) : (
        <a
          href={href}
          title="Average queue wait by completion interval. Gaps mean no recorded waits."
        >
          <span>
            Wait p50 / p95{" "}
            <strong>
              {formatDurationSeconds(health.queueWaitP50Seconds)} /{" "}
              {formatDurationSeconds(health.queueWaitP95Seconds)}
            </strong>
          </span>
          <Spark buckets={buckets} bins={bins} wait />
        </a>
      )}
    </div>
  );
});

export const PoolHealthDetail = memo(function PoolHealthDetail({
  poolId,
  period,
}: {
  poolId: string;
  period: FleetPeriod;
}) {
  const { data, status } = usePoolHealth(period, poolId);
  return (
    <>
      {data && <p className="pool-health-note muted">{data.caption}</p>}
      <PoolHealthRow
        poolId={poolId}
        period={period}
        health={data?.byPool.get(poolId)}
        bins={data?.bucketCount}
        status={status}
      />
    </>
  );
});

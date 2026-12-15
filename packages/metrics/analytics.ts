export const analyticsDimensions = {
  fleet: "Fleet", pool: "Pool", runner: "Runner", region: "Region", release: "Release",
} as const;

export type AnalyticsDimension = keyof typeof analyticsDimensions;
export type AnalyticsFilter = Exclude<AnalyticsDimension, "fleet">;
export type AnalyticsFilters = Partial<Record<AnalyticsFilter, string>>;

export const analyticsMetrics = {
  runners: { label: "Runner count", unit: "runners", type: "utilization", field: "runners" },
  running: { label: "Running", unit: "runners", type: "utilization", field: "running" },
  starting: { label: "Starting", unit: "runners", type: "utilization", field: "starting" },
  draining: { label: "Draining", unit: "runners", type: "utilization", field: "draining" },
  busy: { label: "Busy runners", unit: "runners", type: "utilization", field: "busy" },
  idle: { label: "Idle runners", unit: "runners", type: "utilization", field: "idle" },
  paused: { label: "Paused idle runners", unit: "runners", type: "utilization", field: "paused" },
  queueWait: { label: "Queue wait", unit: "s", type: "jobs", field: "wait" },
  registration: { label: "Time to registration", unit: "s", type: "registration", field: "duration" },
  jobs: { label: "Completed jobs", unit: "jobs", type: "jobs", field: "jobs" },
  duration: { label: "Job duration", unit: "s", type: "jobs", field: "duration" },
  passed: { label: "Successful jobs", unit: "jobs", type: "jobs", field: "passed" },
  failed: { label: "Failed jobs", unit: "jobs", type: "jobs", field: "failed" },
  successRate: { label: "Job success rate", unit: "%", type: "jobs", field: "successRate" },
  timedOutJobs: { label: "Timed-out jobs", unit: "jobs", type: "jobs", field: "timedOut" },
  canceled: { label: "Canceled jobs", unit: "jobs", type: "jobs", field: "canceled" },
  cpuCores: { label: "CPU average", unit: "cores", type: "resources", field: "cpuCores" },
  cpuPeak: { label: "CPU peak", unit: "cores", type: "resources", field: "cpuCores", peak: true },
  ramBytes: { label: "Memory average", unit: "GiB", type: "resources", field: "ramBytes" },
  ramPeak: { label: "Memory peak", unit: "GiB", type: "resources", field: "ramBytes", peak: true },
  ephemeralStorageBytes: { label: "Ephemeral storage", unit: "GiB", type: "resources", field: "ephemeralStorageBytes" },
  outboundBytes: { label: "Egress", unit: "GB", type: "resources", field: "outboundBytes" },
  scale: { label: "Scale operations", unit: "operations", type: "operations", field: "scale" },
  succeeded: { label: "Successful operations", unit: "operations", type: "operations", field: "succeeded" },
  deferred: { label: "Deferred operations", unit: "operations", type: "operations", field: "deferred" },
  errors: { label: "Failed operations", unit: "operations", type: "operations", field: "errors" },
  timeouts: { label: "Timed-out operations", unit: "operations", type: "operations", field: "timeouts" },
  providerCost: { label: "Bunny monthly cost", unit: "provider value", type: "cost", field: "providerCost" },
  activePods: { label: "Observed running pods", unit: "pods", type: "lifetime", field: "active" },
  runnerHours: { label: "Observed runner-hours", unit: "h", type: "lifetime", field: "hours" },
  lifetime: { label: "Completed container lifetime", unit: "h", type: "lifetime", field: "lifetime" },
  cost: { label: "Estimated period cost", unit: "USD", type: "cost", field: "cost" },
  cumulativeCost: { label: "Cumulative estimated cost", unit: "USD", type: "cost", field: "cumulativeCost" },
  busyCost: { label: "Estimated busy cost", unit: "USD", type: "cost", field: "busyCost" },
  idleCost: { label: "Estimated idle cost", unit: "USD", type: "cost", field: "idleCost" },
  perJob: { label: "Estimated cost per observed job", unit: "USD", type: "cost", field: "perJob" },
  perBuildMinute: { label: "Estimated cost per observed build minute", unit: "USD", type: "cost", field: "perBuildMinute" },
  oomKills: { label: "OOM kills", unit: "kills", type: "jobTelemetry", field: "oomKills", runnerReported: true },
  cpuThrottled: { label: "CPU throttled", unit: "s", type: "jobTelemetry", field: "cpuThrottled", runnerReported: true },
  checkoutSeconds: { label: "Checkout time", unit: "s", type: "jobTelemetry", field: "checkoutSeconds", runnerReported: true },
  artifactSeconds: { label: "Artifact time", unit: "s", type: "jobTelemetry", field: "artifactSeconds", runnerReported: true },
  jobPeakMemory: { label: "Job peak memory", unit: "GiB", type: "jobTelemetry", field: "jobPeakMemory", runnerReported: true },
  jobDiskGrowth: { label: "Job disk growth", unit: "GiB", type: "jobTelemetry", field: "jobDiskGrowth", runnerReported: true },
} as const;

export type AnalyticsMetric = keyof typeof analyticsMetrics;

export function isRunnerReportedMetric(metric: AnalyticsMetric): boolean {
  const definition = analyticsMetrics[metric];
  return "runnerReported" in definition && definition.runnerReported === true;
}

export type TrendPolarity = "higher-is-better" | "lower-is-better" | "neutral";

export interface TrendDelta {
  current: number;
  previous: number;
  absolute: number;
  percent: number | null;
  direction: "up" | "down" | "flat";
  sentiment: "good" | "bad" | "neutral";
}

export function computeTrendDelta(
  current: number | null | undefined,
  previous: number | null | undefined,
  polarity: TrendPolarity = "neutral",
): TrendDelta | null {
  if (current == null || previous == null || !Number.isFinite(current) || !Number.isFinite(previous)) return null;
  const absolute = current - previous;
  const percent = previous === 0 ? (current === 0 ? 0 : null) : (absolute / Math.abs(previous)) * 100;
  const direction: TrendDelta["direction"] = Math.abs(absolute) < 1e-9 ? "flat" : absolute > 0 ? "up" : "down";
  const sentiment: TrendDelta["sentiment"] =
    direction === "flat" || polarity === "neutral" ? "neutral"
      : (direction === "up") === (polarity === "higher-is-better") ? "good" : "bad";
  return { current, previous, absolute, percent, direction, sentiment };
}

export interface AnalyticsPoint {
  at: number;
  /** Exclusive display bound, clipped to the selected period. */
  to?: number;
  /** Actual read bounds for measurements built from stored intervals. */
  sourceFrom?: number;
  sourceTo?: number;
  value: number | null;
  samples: number;
}

export interface AnalyticsSeries {
  id: string;
  label: string;
  points: AnalyticsPoint[];
}

export interface AnalyticsEvent {
  id: string;
  at: number;
  poolId: string;
  kind: "scale" | "upgrade" | "pause" | "drain" | "error";
  action: string;
  outcome: string | null;
}

export type AnalyticsChoices = Record<AnalyticsFilter, Array<{ id: string; label: string }>>;

export interface AnalyticsResponse {
  from: number;
  to: number;
  width: number;
  alignment?: "elapsed" | "native";
  source?: "live" | "stored";
  current: AnalyticsSeries[];
  previous: { from: number; to: number; series: AnalyticsSeries[] } | null;
  events: AnalyticsEvent[];
  moreEvents: boolean;
  rateCardMissing: boolean;
  /** A runner present during this pool resource report has no series. */
  missingRunners?: boolean;
}

export interface AnalyticsDashboardResponse {
  reports: Partial<Record<AnalyticsMetric, AnalyticsResponse>>;
  seriesLimited: AnalyticsMetric[];
  events: AnalyticsEvent[];
  moreEvents: boolean;
}

export interface AnalyticsContainerTime {
  podId: string;
  runner: string;
  poolId: string;
  hours: number;
  ended: boolean;
}

export interface AnalyticsSummaryKpis {
  totalJobs: number;
  passedJobs: number;
  failedJobs: number;
  timedOutJobs: number;
  canceledJobs: number;
  successRate: number | null;
  averageJobSeconds: number | null;
  durationP50Seconds: number | null;
  durationP95Seconds: number | null;
  queueWaitP50Seconds: number | null;
  queueWaitP95Seconds: number | null;
  registrationP50Seconds: number | null;
  registrationP95Seconds: number | null;
  idleShare: number | null;
  /** Runner-reported totals over the selected range (diagnostic only). */
  oomKills: number | null;
  throttledSeconds: number | null;
}

export interface AnalyticsSummary extends Partial<AnalyticsSummaryKpis> {
  containers: number | null;
  todayCost: number | null;
  todayCostIncomplete: boolean;
  monthCost: number | null;
  monthCostIncomplete: boolean;
  averageJobSeconds: number | null;
  previous?: AnalyticsSummaryKpis | null;
  observedRunnerHours?: number | null;
  containersList?: AnalyticsContainerTime[];
  moreContainers?: boolean;
  lifetimeCounts?: number[];
}

export const analyticsDimensions = {
  fleet: "Fleet", pool: "Pool", runner: "Runner", size: "Size", region: "Region", release: "Release",
} as const;

export type AnalyticsDimension = keyof typeof analyticsDimensions;
export type AnalyticsFilter = Exclude<AnalyticsDimension, "fleet">;
export type AnalyticsFilters = Partial<Record<AnalyticsFilter, string>>;

export const analyticsMetrics = {
  runners: { label: "Runner count", unit: "runners", type: "utilization", field: "runners" },
  running: { label: "Running", unit: "runners", type: "utilization", field: "running" },
  starting: { label: "Starting", unit: "runners", type: "utilization", field: "starting" },
  draining: { label: "Shutting down", unit: "runners", type: "utilization", field: "draining" },
  busy: { label: "Busy runners", unit: "runners", type: "utilization", field: "busy" },
  idle: { label: "Idle runners", unit: "runners", type: "utilization", field: "idle" },
  paused: { label: "Paused runners", unit: "runners", type: "utilization", field: "paused" },
  queueWait: { label: "Queue wait", unit: "s", type: "jobs", field: "wait" },
  registration: { label: "Time until a runner is ready", unit: "s", type: "registration", field: "duration" },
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
  ephemeralStorageBytes: { label: "Runner disk (temporary)", unit: "GiB", type: "resources", field: "ephemeralStorageBytes" },
  outboundBytes: { label: "Data sent out", unit: "GB", type: "resources", field: "outboundBytes" },
  scale: { label: "Scaling changes", unit: "operations", type: "operations", field: "scale" },
  succeeded: { label: "Completed actions", unit: "operations", type: "operations", field: "succeeded" },
  deferred: { label: "Delayed actions", unit: "operations", type: "operations", field: "deferred" },
  errors: { label: "Failed actions", unit: "operations", type: "operations", field: "errors" },
  timeouts: { label: "Timed-out actions", unit: "operations", type: "operations", field: "timeouts" },
  providerCost: { label: "Bunny bill so far this month", unit: "provider value", type: "cost", field: "providerCost" },
  activePods: { label: "Running containers", unit: "pods", type: "lifetime", field: "active" },
  runnerHours: { label: "Runner hours", unit: "h", type: "lifetime", field: "hours" },
  lifetime: { label: "How long containers lasted", unit: "h", type: "lifetime", field: "lifetime" },
  cost: { label: "Spend per period", unit: "USD", type: "cost", field: "cost" },
  cumulativeCost: { label: "Total spend over time", unit: "USD", type: "cost", field: "cumulativeCost" },
  busyCost: { label: "Active job spend", unit: "USD", type: "cost", field: "busyCost" },
  idleCost: { label: "Idle spend", unit: "USD", type: "cost", field: "idleCost" },
  perJob: { label: "Spend per job", unit: "USD", type: "cost", field: "perJob" },
  perBuildMinute: { label: "Spend per build minute", unit: "USD", type: "cost", field: "perBuildMinute" },
  oomKills: { label: "Jobs stopped for running out of memory", unit: "kills", type: "jobTelemetry", field: "oomKills", runnerReported: true },
  cpuThrottled: { label: "Time slowed by the CPU limit", unit: "s", type: "jobTelemetry", field: "cpuThrottled", runnerReported: true },
  checkoutSeconds: { label: "Code download time", unit: "s", type: "jobTelemetry", field: "checkoutSeconds", runnerReported: true },
  artifactSeconds: { label: "File upload and download time", unit: "s", type: "jobTelemetry", field: "artifactSeconds", runnerReported: true },
  jobPeakMemory: { label: "Most memory a job used", unit: "GiB", type: "jobTelemetry", field: "jobPeakMemory", runnerReported: true },
  jobDiskGrowth: { label: "Disk a job added", unit: "GiB", type: "jobTelemetry", field: "jobDiskGrowth", runnerReported: true },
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

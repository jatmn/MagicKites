export const analyticsDimensions = {
  fleet: "Fleet", pool: "Pool", runner: "Runner", region: "Region", release: "Release",
} as const;

export type AnalyticsDimension = keyof typeof analyticsDimensions;
export type AnalyticsFilter = Exclude<AnalyticsDimension, "fleet">;
export type AnalyticsFilters = Partial<Record<AnalyticsFilter, string>>;

export const analyticsMetrics = {
  runners: { label: "Runner count", unit: "runners", type: "utilization", field: "runners" },
  busy: { label: "Busy runners", unit: "runners", type: "utilization", field: "busy" },
  idle: { label: "Idle runners", unit: "runners", type: "utilization", field: "idle" },
  paused: { label: "Paused idle runners", unit: "runners", type: "utilization", field: "paused" },
  queueWait: { label: "Queue wait", unit: "s", type: "jobs", field: "wait" },
  registration: { label: "Time to registration", unit: "s", type: "registration", field: "duration" },
  jobs: { label: "Completed jobs", unit: "jobs", type: "jobs", field: "jobs" },
  duration: { label: "Job duration", unit: "s", type: "jobs", field: "duration" },
  passed: { label: "Successful jobs", unit: "jobs", type: "jobs", field: "passed" },
  failed: { label: "Failed jobs", unit: "jobs", type: "jobs", field: "failed" },
  timedOutJobs: { label: "Timed-out jobs", unit: "jobs", type: "jobs", field: "timedOut" },
  canceled: { label: "Canceled jobs", unit: "jobs", type: "jobs", field: "canceled" },
  cpuCores: { label: "CPU", unit: "cores", type: "resources" },
  ramBytes: { label: "Memory", unit: "GiB", type: "resources" },
  ephemeralStorageBytes: { label: "Ephemeral storage", unit: "GiB", type: "resources" },
  outboundBytes: { label: "Egress", unit: "GB", type: "resources" },
  scale: { label: "Scale operations", unit: "operations", type: "operations", field: "scale" },
  succeeded: { label: "Successful operations", unit: "operations", type: "operations", field: "succeeded" },
  deferred: { label: "Deferred operations", unit: "operations", type: "operations", field: "deferred" },
  errors: { label: "Failed operations", unit: "operations", type: "operations", field: "errors" },
  timeouts: { label: "Timed-out operations", unit: "operations", type: "operations", field: "timeouts" },
  providerCost: { label: "Bunny monthly cost", unit: "provider value", type: "cost", field: "providerCost" },
  cost: { label: "Estimated cost", unit: "USD", type: "cost", field: "cost" },
  idleCost: { label: "Estimated idle cost", unit: "USD", type: "cost", field: "idleCost" },
  perJob: { label: "Estimated cost per observed job", unit: "USD", type: "cost", field: "perJob" },
  perBuildMinute: { label: "Estimated cost per observed build minute", unit: "USD", type: "cost", field: "perBuildMinute" },
} as const;

export type AnalyticsMetric = keyof typeof analyticsMetrics;

export interface AnalyticsPoint {
  at: number;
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
  current: AnalyticsSeries[];
  previous: { from: number; to: number; series: AnalyticsSeries[] } | null;
  events: AnalyticsEvent[];
  moreEvents: boolean;
  rateCardMissing: boolean;
}

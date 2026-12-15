import { analyticsMetrics, type AnalyticsMetric } from "../../packages/metrics/analytics.ts";

export interface LabelSpec {
  label: string;
  tooltip?: string;
}

/**
 * Centralized plain-language labels and explanatory tooltips for Analytics,
 * Fleet totals, and the global CommandStrip (Issue #159).
 *
 * Displayed labels intentionally avoid infrastructure jargon (ephemeral, egress,
 * p50, p95, OOM, throttled, registration, pod, drain, observed, in flight).
 * Tooltips may clarify technical terms for operators who want the exact definition.
 */
export const metricDisplay: Record<AnalyticsMetric, LabelSpec> = {
  runners: {
    label: analyticsMetrics.runners.label,
    tooltip: "Total managed runners tracked across visible pools.",
  },
  running: {
    label: analyticsMetrics.running.label,
    tooltip: "Runners whose containers are active and running.",
  },
  starting: {
    label: analyticsMetrics.starting.label,
    tooltip: "Runners being created, starting, or connecting to Buildkite.",
  },
  draining: {
    label: analyticsMetrics.draining.label,
    tooltip: "Runners finishing their current job before shutting down (draining).",
  },
  busy: {
    label: analyticsMetrics.busy.label,
    tooltip: "Connected runners currently running a Buildkite job.",
  },
  idle: {
    label: analyticsMetrics.idle.label,
    tooltip: "Connected runners waiting for a Buildkite job.",
  },
  paused: {
    label: analyticsMetrics.paused.label,
    tooltip: "Connected runners paused from taking new jobs.",
  },
  queueWait: {
    label: analyticsMetrics.queueWait.label,
    tooltip: "Time jobs waited in Buildkite before a runner picked them up.",
  },
  registration: {
    label: analyticsMetrics.registration.label,
    tooltip: "Time from creating a runner until its first verified Buildkite connection (registration).",
  },
  jobs: {
    label: analyticsMetrics.jobs.label,
    tooltip: "Completed Buildkite command jobs in the selected range.",
  },
  duration: {
    label: analyticsMetrics.duration.label,
    tooltip: "How long completed Buildkite jobs ran.",
  },
  passed: {
    label: analyticsMetrics.passed.label,
    tooltip: "Completed jobs that passed.",
  },
  failed: {
    label: analyticsMetrics.failed.label,
    tooltip: "Completed jobs that failed.",
  },
  successRate: {
    label: analyticsMetrics.successRate.label,
    tooltip: "Share of non-canceled completed jobs that passed.",
  },
  timedOutJobs: {
    label: analyticsMetrics.timedOutJobs.label,
    tooltip: "Jobs that hit their Buildkite timeout.",
  },
  canceled: {
    label: analyticsMetrics.canceled.label,
    tooltip: "Jobs canceled before finishing.",
  },
  cpuCores: {
    label: analyticsMetrics.cpuCores.label,
    tooltip: "Average CPU cores used across running containers.",
  },
  cpuPeak: {
    label: analyticsMetrics.cpuPeak.label,
    tooltip: "Highest CPU cores recorded in each time bucket.",
  },
  ramBytes: {
    label: analyticsMetrics.ramBytes.label,
    tooltip: "Average memory used across running containers.",
  },
  ramPeak: {
    label: analyticsMetrics.ramPeak.label,
    tooltip: "Highest memory recorded in each time bucket.",
  },
  ephemeralStorageBytes: {
    label: analyticsMetrics.ephemeralStorageBytes.label,
    tooltip: "Scratch disk used by jobs (checkout, build files, caches); wiped when the runner stops.",
  },
  outboundBytes: {
    label: analyticsMetrics.outboundBytes.label,
    tooltip: "Outbound network traffic (egress) sent from runners.",
  },
  scale: {
    label: analyticsMetrics.scale.label,
    tooltip: "Scale-up and scale-down actions triggered by the manager.",
  },
  succeeded: {
    label: analyticsMetrics.succeeded.label,
    tooltip: "Manager lifecycle actions that completed successfully.",
  },
  deferred: {
    label: analyticsMetrics.deferred.label,
    tooltip: "Manager actions postponed by a pool or fleet limit, budget, or cooldown.",
  },
  errors: {
    label: analyticsMetrics.errors.label,
    tooltip: "Manager lifecycle actions that failed.",
  },
  timeouts: {
    label: analyticsMetrics.timeouts.label,
    tooltip: "Manager lifecycle actions that timed out before finishing.",
  },
  providerCost: {
    label: analyticsMetrics.providerCost.label,
    tooltip: "Latest Bunny monthly billing figure reported per app. Separate from rate-card estimates.",
  },
  activePods: {
    label: analyticsMetrics.activePods.label,
    tooltip: "Active Bunny runner containers seen during each interval.",
  },
  runnerHours: {
    label: analyticsMetrics.runnerHours.label,
    tooltip: "Total hours runner containers were running during the selected range.",
  },
  lifetime: {
    label: analyticsMetrics.lifetime.label,
    tooltip: "Elapsed runtime of containers that finished during the selected range.",
  },
  cost: {
    label: analyticsMetrics.cost.label,
    tooltip: "Estimated spend from measured runner usage and the active rate card.",
  },
  cumulativeCost: {
    label: analyticsMetrics.cumulativeCost.label,
    tooltip: "Running total of estimated spend across measured periods. Gaps are not filled.",
  },
  busyCost: {
    label: analyticsMetrics.busyCost.label,
    tooltip: "Estimated spend while runners were actively running jobs.",
  },
  idleCost: {
    label: analyticsMetrics.idleCost.label,
    tooltip: "Estimated spend while runners were idle or paused.",
  },
  perJob: {
    label: analyticsMetrics.perJob.label,
    tooltip: "Estimated spend divided by completed jobs in each period.",
  },
  perBuildMinute: {
    label: analyticsMetrics.perBuildMinute.label,
    tooltip: "Estimated spend divided by completed build minutes in each period.",
  },
  oomKills: {
    label: analyticsMetrics.oomKills.label,
    tooltip: "Jobs stopped by the Linux out-of-memory (OOM) killer, as reported by the runner. Diagnostic only; never used for billing or scaling.",
  },
  cpuThrottled: {
    label: analyticsMetrics.cpuThrottled.label,
    tooltip: "Time jobs spent CPU-throttled by the container CPU limit, as reported by the runner. Diagnostic only.",
  },
  checkoutSeconds: {
    label: analyticsMetrics.checkoutSeconds.label,
    tooltip: "Time spent downloading repository code (git checkout), as reported by the runner.",
  },
  artifactSeconds: {
    label: analyticsMetrics.artifactSeconds.label,
    tooltip: "Time spent uploading and downloading Buildkite artifacts, as reported by the runner.",
  },
  jobPeakMemory: {
    label: analyticsMetrics.jobPeakMemory.label,
    tooltip: "Highest memory used by a job, as reported by the runner.",
  },
  jobDiskGrowth: {
    label: analyticsMetrics.jobDiskGrowth.label,
    tooltip: "Temporary disk space added while a job ran, as reported by the runner.",
  },
};

export const metricGroupLabels: Record<typeof analyticsMetrics[AnalyticsMetric]["type"], string> = {
  utilization: "Runners",
  registration: "Startup speed",
  jobs: "Buildkite jobs",
  jobTelemetry: "Job health (reported by the runner)",
  resources: "Resources",
  operations: "Operations",
  lifetime: "Container runtime",
  cost: "Cost",
};

export const analyticsPanelTitles = {
  cpu: "CPU",
  memory: "Memory",
  runnerStatus: "Runners by status",
  runnersBySize: "Runners by size",
  runnerActivity: "Busy vs idle runners",
  dataSentOut: "Data sent out",
  runnerDisk: "Runner disk (temporary)",
  jobOutcomes: "Job outcomes",
  jobsOverTime: "Jobs over time",
  timedOutJobs: "Timed-out jobs",
  jobDurationWait: "Job duration and queue wait",
  timeUntilReady: "Time until a runner is ready",
  jobSuccessRate: "Job success rate",
  oomStops: "Jobs stopped for running out of memory",
  cpuSlowed: "Time slowed by the CPU limit",
  jobSetupTime: "Job setup time (code download and files)",
  jobPeakMemoryDisk: "Most memory and disk a job used",
  scalingResults: "Scaling changes and results",
  actionFailures: "Failed and timed-out actions",
  runningContainers: "Running containers",
  runnerHours: "Runner hours",
  containerLifetime: "How long containers lasted",
  spendPerPeriod: "Spend per period",
  totalSpendOverTime: "Total spend over time",
  idleVsBusySpend: "Idle vs active job spend",
  unitSpend: "Unit spend",
  bunnyBill: "Bunny bill so far this month",
  containersByRegion: "Running containers by region",
  cpuByRegion: "CPU by region",
  memoryByRegion: "Memory by region",
  dataSentByRegion: "Data sent out by region",
  spendByRegion: "Spend by region",
} as const;

export const analyticsKpiLabels = {
  fleetHealth: {
    label: "Fleet health",
    tooltip: "Overall status from open alerts and pools needing attention.",
  },
  runners: {
    label: "Runners",
    tooltip: "Live runner count across visible pools.",
  },
  runnersBySize: {
    label: "Runners by size",
    tooltip: "Active runners grouped by their configured runner size.",
  },
  queueDepth: {
    label: "Queue depth",
    tooltip: "Runners needed to reach target, alongside typical (p50) and slowest 5% (p95) wait for a runner.",
  },
  jobs: {
    label: "Jobs",
    tooltip: "Completed Buildkite command jobs in the selected range.",
  },
  jobsRun: {
    label: "Jobs run",
    tooltip: "Completed Buildkite command jobs in the selected range.",
  },
  alerts: {
    label: "Alerts",
    tooltip: "Open alerts across visible pools. Opens Activity.",
  },
  cost: {
    label: "Cost",
    tooltip: "Estimated Bunny usage priced by the active rate card for the current UTC month and today.",
  },
  costToday: {
    label: "Cost today",
    tooltip: "Estimated Bunny usage priced by the active rate card since 00:00 UTC.",
  },
  costMonth: {
    label: "Cost this month so far",
    tooltip: "Estimated Bunny usage priced by the active rate card for the current UTC month.",
  },
  successRate: {
    label: "Success rate",
    tooltip: "Share of non-canceled completed jobs that passed. Excludes canceled jobs.",
  },
  jobDuration: {
    label: "Job duration (typical / slowest 5%)",
    tooltip: "Median (p50) and 95th-percentile (p95) runtime of completed jobs in this range.",
  },
  queueWait: {
    label: "Queue wait (typical / slowest 5%)",
    tooltip: "Median (p50) and 95th-percentile (p95) time jobs waited for a runner.",
  },
  timeUntilReady: {
    label: "Time until a runner is ready (typical / slowest 5%)",
    tooltip: "Median (p50) and 95th-percentile (p95) time from runner creation to first Buildkite registration.",
  },
  timeSpentIdle: {
    label: "Time spent idle",
    tooltip: "Share of five-minute runner activity samples spent idle or paused.",
  },
  limitHits: {
    label: "Memory and CPU limit hits",
    tooltip: "Out-of-memory (OOM) kills and CPU-throttled time self-reported by runners. Diagnostic only; never used for billing or scaling.",
  },
  runningContainers: {
    label: "Running containers",
    tooltip: "Ready runner containers currently active across live pools.",
  },
  runnerHours: {
    label: "Runner hours",
    tooltip: "Total hours runner containers were running in the selected range.",
  },
  cpuAverage: {
    label: "CPU average",
    tooltip: "Latest average CPU cores used across running containers.",
  },
  memoryAverage: {
    label: "Memory average",
    tooltip: "Latest average memory used across running containers.",
  },
  runnerDisk: {
    label: "Runner disk (temporary)",
    tooltip: "Scratch disk used by jobs (checkout, build files, caches); wiped when the runner stops.",
  },
  activeRegions: {
    label: "Active regions",
    tooltip: "Distinct Bunny regions with runner activity in the selected range.",
  },
  dataSentOut: {
    label: "Data sent out",
    tooltip: "Total outbound network traffic (egress) in the selected range.",
  },
  scalingChanges: {
    label: "Scaling changes",
    tooltip: "Scale actions recorded during the selected range.",
  },
  completedActions: {
    label: "Completed actions",
    tooltip: "Lifecycle actions that completed without error in the selected range.",
  },
  delayedActions: {
    label: "Delayed actions",
    tooltip: "Lifecycle actions deferred by limits, budgets, or cooldowns.",
  },
  failedActions: {
    label: "Failed and timed-out actions",
    tooltip: "Lifecycle actions that errored or timed out in the selected range.",
  },
} as const satisfies Record<string, LabelSpec>;

export const analyticsMetaLabels = {
  runnerReportedBadge: "Reported by the runner",
  runnerReportedTooltip: "Self-reported by the runner after each job finishes. Shown for diagnostics only and never used for billing or scaling.",
  gapsNote: "Gaps mean no data was collected",
  pointInterval: (bucket: string) => `Each point = ${bucket}`,
  noMeasurements: "No measurements for this range",
  fullRangeToggle: "Full range",
  partialBadge: "Partial",
  partialCostTooltip: "Partial cost: some usage is missing measurements or a rate card.",
  missingCostTooltip: "Cost unavailable: missing usage measurements or a rate card.",
} as const;

export const fleetSummaryLabels = {
  readyRunners: "Ready runners",
  activeRunners: "Active runners",
  targetRunners: "Target runners",
  startingOrStopping: "Starting or stopping",
  starting: "Starting",
  runnersSeen: "Runners seen",
  shuttingDown: "Shutting down",
  waitingForBuildkite: "Waiting for Buildkite",
  connectedRunners: "Connected runners",
  jobsRunningNow: "Jobs running now",
  jobsRun: "Jobs run",
  cpuInUse: "CPU in use",
  memoryInUse: "Memory in use",
  allocated: "Configured limit",
  noLimitSet: "No limit set",
  busy: "Busy",
  idle: "Idle",
  paused: "Paused",
} as const;

export const commandStripLabels = {
  health: "Fleet health",
  runners: "Runners",
  fleetCpu: "Fleet CPU",
  fleetRam: "Fleet RAM",
  shuttingDown: "Shutting down",
  poolsNeedingAttention: "Pools needing attention",
  unavailableRunnersTooltip: "Runner activity is unavailable right now because Buildkite agent status could not be read.",
  unavailableCpuTooltip: "Fleet CPU usage is unavailable right now.",
  unavailableRamTooltip: "Fleet RAM usage is unavailable right now.",
  unavailableShuttingDownTooltip: "Shutdown count is unavailable right now.",
  noPoolsReportingTooltip: "No pools are reporting right now.",
} as const;

export const runnerCsvDiskLabels = {
  tempDiskUsed: "Temp disk used",
  tempDiskLimit: "Temp disk limit",
} as const;

/** Plain-language display unit for chart axes and tooltips (keeps API/CSV units intact). */
export function displayUnit(unit: string): string {
  switch (unit) {
    case "pods": return "containers";
    case "kills": return "jobs";
    case "operations": return "actions";
    case "provider value": return "USD";
    default: return unit;
  }
}

/** Collect all displayed labels from the catalog for automated jargon audits. */
export function allDisplayedAnalyticsLabels(): string[] {
  return [
    ...Object.values(metricDisplay).map((m) => m.label),
    ...Object.values(metricGroupLabels),
    ...Object.values(analyticsPanelTitles),
    ...Object.values(analyticsKpiLabels).map((k) => k.label),
    analyticsMetaLabels.runnerReportedBadge,
    analyticsMetaLabels.gapsNote,
    analyticsMetaLabels.pointInterval("5 min"),
    analyticsMetaLabels.noMeasurements,
    analyticsMetaLabels.fullRangeToggle,
    analyticsMetaLabels.partialBadge,
    ...Object.values(fleetSummaryLabels),
    commandStripLabels.health,
    commandStripLabels.runners,
    commandStripLabels.fleetCpu,
    commandStripLabels.fleetRam,
    commandStripLabels.shuttingDown,
    commandStripLabels.poolsNeedingAttention,
    ...Object.values(runnerCsvDiskLabels),
  ];
}

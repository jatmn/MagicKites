import {
  analyticsMetrics,
  type AnalyticsMetric,
} from "../../packages/metrics/analytics.ts";

export interface LabelSpec {
  label: string;
  tooltip?: string;
}

/**
 * Centralized plain-language labels and explanatory tooltips for Analytics,
 * Fleet totals, and the global CommandStrip (Issues #159, #165).
 *
 * Plain-language dashboard copy policy (#165): displayed labels avoid
 * technical/vendor jargon; tooltips may explain technical terms and name the
 * data source for operators who want details.
 */
export const metricDisplay: Record<AnalyticsMetric, LabelSpec> = {
  runners: {
    label: analyticsMetrics.runners.label,
    tooltip: "Total managed runners tracked across visible pools.",
  },
  running: {
    label: analyticsMetrics.running.label,
    tooltip: "Runners currently active and running on Bunny.",
  },
  starting: {
    label: analyticsMetrics.starting.label,
    tooltip: "Runners being created, starting, or connecting to Buildkite.",
  },
  draining: {
    label: analyticsMetrics.draining.label,
    tooltip:
      "Runners finishing their current job before shutting down (draining).",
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
    tooltip: "Time a job waited in Buildkite before a runner picked it up.",
  },
  registration: {
    label: analyticsMetrics.registration.label,
    tooltip:
      "Time from creating a runner until its first verified Buildkite connection (registration time).",
  },
  jobs: {
    label: analyticsMetrics.jobs.label,
    tooltip: "Completed Buildkite jobs in the selected range.",
  },
  duration: {
    label: analyticsMetrics.duration.label,
    tooltip: "How long completed Buildkite jobs ran.",
  },
  passed: {
    label: analyticsMetrics.passed.label,
    tooltip: "Completed jobs that passed, from Buildkite.",
  },
  failed: {
    label: analyticsMetrics.failed.label,
    tooltip: "Completed jobs that failed, from Buildkite.",
  },
  successRate: {
    label: analyticsMetrics.successRate.label,
    tooltip:
      "Share of non-canceled completed jobs that passed, from Buildkite.",
  },
  timedOutJobs: {
    label: analyticsMetrics.timedOutJobs.label,
    tooltip: "Jobs that hit their Buildkite timeout.",
  },
  canceled: {
    label: analyticsMetrics.canceled.label,
    tooltip: "Jobs canceled before finishing, from Buildkite.",
  },
  cpuCores: {
    label: analyticsMetrics.cpuCores.label,
    tooltip: "Average CPU cores used across running runners, from Bunny.",
  },
  cpuPeak: {
    label: analyticsMetrics.cpuPeak.label,
    tooltip: "Highest CPU cores recorded in each time period, from Bunny.",
  },
  ramBytes: {
    label: analyticsMetrics.ramBytes.label,
    tooltip: "Average memory used across running runners, from Bunny.",
  },
  ramPeak: {
    label: analyticsMetrics.ramPeak.label,
    tooltip: "Highest memory recorded in each time period, from Bunny.",
  },
  ephemeralStorageBytes: {
    label: analyticsMetrics.ephemeralStorageBytes.label,
    tooltip:
      "Scratch disk used by jobs (ephemeral storage, 10 GB per container, wiped when the runner stops). Bunny reports a single per-pod figure, not the sum of all containers in a multi-container pod.",
  },
  outboundBytes: {
    label: analyticsMetrics.outboundBytes.label,
    tooltip: "Network traffic leaving the runners (egress), from Bunny.",
  },
  scale: {
    label: analyticsMetrics.scale.label,
    tooltip: "Scale-up and scale-down actions triggered by MagicKites.",
  },
  succeeded: {
    label: analyticsMetrics.succeeded.label,
    tooltip: "Scaling and runner actions that finished without error.",
  },
  deferred: {
    label: analyticsMetrics.deferred.label,
    tooltip:
      "Actions postponed by a pool or fleet limit, budget, or wait timer.",
  },
  errors: {
    label: analyticsMetrics.errors.label,
    tooltip: "Scaling and runner actions that failed.",
  },
  timeouts: {
    label: analyticsMetrics.timeouts.label,
    tooltip: "Scaling and runner actions that timed out before finishing.",
  },
  providerCost: {
    label: analyticsMetrics.providerCost.label,
    tooltip: "Bunny's own figure; separate from our estimates.",
  },
  activePods: {
    label: analyticsMetrics.activePods.label,
    tooltip: "Active Bunny runners seen during each period.",
  },
  runnerHours: {
    label: analyticsMetrics.runnerHours.label,
    tooltip:
      "Total hours runners were running during the selected range, from Bunny.",
  },
  lifetime: {
    label: analyticsMetrics.lifetime.label,
    tooltip: "How long runners ran before stopping during the selected range.",
  },
  cost: {
    label: analyticsMetrics.cost.label,
    tooltip: "Estimated from Bunny usage and your prices.",
  },
  cumulativeCost: {
    label: analyticsMetrics.cumulativeCost.label,
    tooltip:
      "Running total of estimated cost across measured periods. Gaps are not filled.",
  },
  busyCost: {
    label: analyticsMetrics.busyCost.label,
    tooltip: "Estimated cost while runners were actively running jobs.",
  },
  idleCost: {
    label: analyticsMetrics.idleCost.label,
    tooltip: "Estimated cost while runners were idle or paused.",
  },
  perJob: {
    label: analyticsMetrics.perJob.label,
    tooltip: "Estimated cost divided by completed jobs in each period.",
  },
  perBuildMinute: {
    label: analyticsMetrics.perBuildMinute.label,
    tooltip:
      "Estimated cost divided by completed build minutes in each period.",
  },
  oomKills: {
    label: analyticsMetrics.oomKills.label,
    tooltip:
      "Jobs stopped by the Linux out-of-memory (OOM) killer, as reported by the runner. For diagnosis only; never used for billing or scaling.",
  },
  cpuThrottled: {
    label: analyticsMetrics.cpuThrottled.label,
    tooltip:
      "Time jobs spent CPU-throttled by the CPU limit, as reported by the runner. For diagnosis only.",
  },
  checkoutSeconds: {
    label: analyticsMetrics.checkoutSeconds.label,
    tooltip:
      "Time spent downloading repository code (git checkout), as reported by the runner.",
  },
  artifactSeconds: {
    label: analyticsMetrics.artifactSeconds.label,
    tooltip:
      "Time spent uploading and downloading Buildkite artifacts, as reported by the runner.",
  },
  jobPeakMemory: {
    label: analyticsMetrics.jobPeakMemory.label,
    tooltip: "Highest memory used by a job, as reported by the runner.",
  },
  jobDiskGrowth: {
    label: analyticsMetrics.jobDiskGrowth.label,
    tooltip:
      "Temporary disk space added while a job ran, as reported by the runner.",
  },
};

export const metricGroupLabels: Record<
  (typeof analyticsMetrics)[AnalyticsMetric]["type"],
  string
> = {
  utilization: "Runners",
  registration: "Startup time",
  jobs: "Jobs",
  jobTelemetry: "Job resource problems",
  resources: "Resources",
  operations: "Scaling actions",
  lifetime: "Runner lifetime",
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
  jobDurationWait: "Job duration and wait for a runner",
  timeUntilReady: "Time until a runner is ready",
  jobSuccessRate: "Job success rate",
  oomStops: "Jobs stopped for running out of memory",
  cpuSlowed: "Time slowed by the CPU limit",
  jobSetupTime: "Job setup time (code download and files)",
  jobPeakMemoryDisk: "Most memory and disk a job used",
  scalingResults: "Scaling actions and results",
  actionFailures: "Failed and timed-out actions",
  runningContainers: "Running runners",
  runnerHours: "Runner hours",
  containerLifetime: "How long runners lasted",
  spendPerPeriod: "Cost",
  totalSpendOverTime: "Total cost so far",
  idleVsBusySpend: "Cost while idle vs while busy",
  unitSpend: "Cost per job and build minute",
  bunnyBill: "Bunny bill so far this month",
  containersByRegion: "Running runners by region",
  cpuByRegion: "CPU by region",
  memoryByRegion: "Memory by region",
  dataSentByRegion: "Data sent out by region",
  spendByRegion: "Cost by region",
} as const;

export const analyticsKpiLabels = {
  fleetHealth: {
    label: "Fleet health",
    tooltip: "Overall status from open alerts and pools needing attention.",
  },
  runners: {
    label: "Runners",
    tooltip: "Live runner count across visible pools, from Bunny.",
  },
  runnersBySize: {
    label: "Runners by size",
    tooltip: "Active runners grouped by their configured runner size.",
  },
  queueDepth: {
    label: "Jobs waiting",
    tooltip:
      "Waiting jobs across queues, alongside typical (p50) and slowest 5% (p95) wait for a runner.",
  },
  jobs: {
    label: "Jobs in this period",
    tooltip: "Completed Buildkite jobs in the selected range.",
  },
  jobsRun: {
    label: "Jobs run",
    tooltip: "Completed Buildkite jobs in the selected range.",
  },
  alerts: {
    label: "Alerts",
    tooltip: "Open alerts across visible pools. Opens Activity.",
  },
  cost: {
    label: "Cost",
    tooltip:
      "Estimated Bunny usage priced by your active prices for the current UTC month and today.",
  },
  costToday: {
    label: "Cost today (UTC)",
    tooltip:
      "Estimated Bunny usage priced by your active prices since 00:00 UTC.",
  },
  costMonth: {
    label: "Cost this month so far",
    tooltip:
      "Estimated Bunny usage priced by your active prices for the current UTC month.",
  },
  successRate: {
    label: "Success rate",
    tooltip:
      "Share of non-canceled completed jobs that passed, from Buildkite.",
  },
  jobDuration: {
    label: "Job duration (typical / slowest 5%)",
    tooltip:
      "p50 = typical (median); p95 = the slowest 5% of completed jobs in this period.",
  },
  queueWait: {
    label: "Wait for a runner (typical / slowest 5%)",
    tooltip:
      "p50 = typical (median); p95 = the slowest 5% of time jobs waited in Buildkite.",
  },
  timeUntilReady: {
    label: "Time until a runner is ready (typical / slowest 5%)",
    tooltip:
      "p50 = typical (median); p95 = the slowest 5% of registration time from runner creation to Buildkite connection.",
  },
  timeSpentIdle: {
    label: "Time spent idle",
    tooltip: "Share of time runners were idle or paused.",
  },
  limitHits: {
    label: "Memory and CPU limit hits",
    tooltip:
      "Out-of-memory (OOM) kills and CPU-throttled time reported by runners. For diagnosis only; never used for billing or scaling.",
  },
  runningContainers: {
    label: "Runners now",
    tooltip: "Ready runners currently active across live pools, from Bunny.",
  },
  runnerHours: {
    label: "Runner hours in this period",
    tooltip:
      "Total hours runners were running in the selected range, from Bunny.",
  },
  cpuAverage: {
    label: "CPU average",
    tooltip:
      "Latest average CPU cores used across running runners, from Bunny.",
  },
  memoryAverage: {
    label: "Memory average",
    tooltip: "Latest average memory used across running runners, from Bunny.",
  },
  runnerDisk: {
    label: "Runner disk (temporary)",
    tooltip:
      "Scratch disk used by jobs (ephemeral storage, 10 GB per container, wiped when the runner stops). Bunny reports a single per-pod figure, not the sum of all containers in a multi-container pod.",
  },
  activeRegions: {
    label: "Active regions",
    tooltip:
      "Distinct Bunny regions with runner activity in the selected range.",
  },
  dataSentOut: {
    label: "Data sent out",
    tooltip:
      "Total network traffic leaving the runners (egress) in the selected range, from Bunny.",
  },
  scalingChanges: {
    label: "Scale-up and scale-down actions",
    tooltip: "Scale actions recorded during the selected range.",
  },
  completedActions: {
    label: "Completed actions",
    tooltip:
      "Scaling and runner actions that finished without error in the selected range.",
  },
  delayedActions: {
    label: "Postponed actions",
    tooltip:
      "Actions postponed by pool or fleet limits, budgets, or wait timers.",
  },
  failedActions: {
    label: "Failed and timed-out actions",
    tooltip: "Actions that failed or timed out in the selected range.",
  },
} as const satisfies Record<string, LabelSpec>;

export const analyticsMetaLabels = {
  runnerReportedBadge: "Reported by the runner",
  runnerReportedTooltip:
    "Measured inside the job, for diagnosis only; never used for billing or scaling.",
  gapsNote: "Gaps mean no data was collected",
  pointInterval: (bucket: string) => `Each point = ${bucket}`,
  noMeasurements: "No measurements for this range",
  fullRangeToggle: "Full range",
  someUsageNotPriced: "some usage not priced",
  partialCostTooltip:
    "Some usage in this period didn't have a price set or measurements yet.",
  missingCostTooltip:
    "Cost isn't available yet: missing usage measurements or Bunny prices.",
  eventMarkersLabel: "Show activity markers",
  eventMarkersTooltip: "Dots for scaling, setting and version changes.",
  recentDataPoints: "Recent data points",
  liveData: "Live data",
  savedHistory: "Saved history",
  singleChart: "Single chart",
  previousPeriodSuffix: " (previous period)",
  separatePeriodsNote:
    "Current and previous periods are shown separately because they cover different lengths of time.",
  addPricesLink: "Add your Bunny prices in Costs to see costs",
} as const;

export const fleetSummaryLabels = {
  readyRunners: "Ready runners",
  activeRunners: "Active runners",
  targetRunners: "Target runners",
  startingOrStopping: "Starting or stopping",
  starting: "Starting",
  runnersSeen: "Runners seen",
  shuttingDown: "Shutting down",
  waitingForBuildkite: "Runners not connected to Buildkite",
  connectedRunners: "Runners connected to Buildkite",
  jobsRunningNow: "Jobs running now",
  jobsRun: "Jobs run",
  cpuInUse: "CPU in use",
  memoryInUse: "Memory in use",
  allocated: "Limit",
  noLimitSet: "No limit set",
  busy: "Busy",
  idle: "Idle",
  paused: "Paused",
} as const;

export const commandStripLabels = {
  health: "Fleet health",
  runners: "Runners working",
  runnersTooltip: "Busy / idle / connected, as Buildkite reports them.",
  fleetCpu: "CPU in use",
  fleetCpuTooltip:
    "CPU used across running runners compared to their configured limit, from Bunny.",
  fleetRam: "Memory in use",
  fleetRamTooltip:
    "Memory used across running runners compared to their configured limit, from Bunny.",
  shuttingDown: "Shutting down",
  shuttingDownTooltip: "Finishing current jobs, then stopping (draining).",
  poolsNeedingAttention: "Pools needing attention",
  unavailableRunnersTooltip: "Buildkite status couldn't be read.",
  unavailableCpuTooltip: "CPU use isn't available right now.",
  unavailableRamTooltip: "Memory use isn't available right now.",
  unavailableShuttingDownTooltip: "Shutdown count isn't available right now.",
  noPoolsReportingTooltip: "No pools could be checked right now.",
} as const;

export const runnerCsvDiskLabels = {
  tempDiskUsed: "Temporary Disk Used (bytes)",
  tempDiskLimit: "Temporary Disk Limit (bytes)",
} as const;

/** Plain-language display unit for chart axes and tooltips. */
export function displayUnit(unit: string): string {
  switch (unit) {
    case "pods":
      return "runners";
    case "kills":
      return "jobs";
    case "operations":
      return "actions";
    case "provider value":
      return "USD";
    case "GiB":
      return "GB";
    case "MiB":
      return "MB";
    default:
      return unit;
  }
}

/** Collect all displayed labels from the Analytics catalog for automated jargon audits. */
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
    analyticsMetaLabels.someUsageNotPriced,
    analyticsMetaLabels.eventMarkersLabel,
    analyticsMetaLabels.recentDataPoints,
    analyticsMetaLabels.liveData,
    analyticsMetaLabels.savedHistory,
    analyticsMetaLabels.singleChart,
    analyticsMetaLabels.separatePeriodsNote,
    analyticsMetaLabels.addPricesLink,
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

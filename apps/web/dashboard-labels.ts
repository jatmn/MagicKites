/**
 * Centralized plain-language labels, tooltips, and error messages for the
 * MagicKites web dashboard (Issue #165).
 *
 * Copy rules:
 * - Visible labels use plain CI language; technical terms belong only in tooltips.
 * - No internal codes, HTTP statuses, event kinds, env vars, or bare "Unknown".
 * - Consistent units: GB / MB, cores, "5 min" / "2 h", USD.
 */

export const streamLabels = {
  live: "Live",
  liveTooltip: "Updates arrive as they happen (live SSE connection).",
  polling: "Refreshing every few seconds",
  pollingTooltip:
    "The live connection isn't available, so the page checks for updates on a timer.",
  outOfDate: "Out of date",
  outOfDateTooltip: "No update has arrived recently (stale).",
  reconnecting: "Reconnecting…",
} as const;

export const shellLabels = {
  checkingSignIn: "Checking your sign-in…",
  runnerDetailsTitle: "Runner details",
  loadingRunners: "Loading runners…",
  somePoolsUnavailable:
    "Some pools couldn't be checked, so totals may be incomplete.",
  noPoolsReporting: "No pools could be checked right now.",
  showingLastKnown:
    "Showing last known runner status while live updates refresh.",
  runnersLoadFailed:
    "Runner status couldn't be loaded. Use Refresh to try again.",
  sessionUnavailable:
    "Your sign-in couldn't be checked. Use Refresh to try again.",
  enableJavaScript: "Turn on JavaScript to use the dashboard.",
  writesOff: "Changes to Bunny are turned off",
  writesOffTooltip:
    "MagicKites can read Bunny but can't create, change or delete runners until an admin turns this on (provider writes).",
} as const;

export const fleetLabels = {
  runnerSetup: "Runner setup",
  runnerSetupTooltip:
    "Queue, region, name template, size limits and remote image builder.",
  targetRunnersTooltip: "The number the scaling settings aim for.",
  runnersSeenTooltip: "Runners Bunny currently reports.",
  lastChecked: "Last checked",
  busyShareTooltip: "Share of connected runners that are busy.",
  poolCpuUse: "Pool CPU use",
  poolMemoryUse: "Pool memory use",
  cantCheckRunners: "Can't check runners",
  runnersChecked: "Runners checked",
  noRunners: "No runners",
  scalingNeedsAttention: "Scaling settings need attention",
  bunnyListFailed: "Couldn't list this pool's runners on Bunny",
  unmanagedHeading: "Buildkite agents not started by MagicKites",
  unmanagedBadge: "Not managed by MagicKites",
  unmanagedMetricsUnavailable: "CPU and memory use isn't available.",
  buildkiteQueueUnavailable:
    "Couldn't read this queue from Buildkite, so runner status, current jobs and versions may be missing.",
  belowTarget: "Fewer runners are starting or running than the target.",
  aboveTarget: "More runners are starting or running than the target.",
  tableAriaLabel: "Runners table",
  searchPlaceholder: "Search runner, job, pool, version…",
  noRunnersMatch: "No runners match these filters.",
  noRunnersRunning: "No runners are running.",
  somePoolsCantCheck: "Couldn't check runners in some pools.",
  useRefreshAgain: "Use Refresh to check again.",
  statusUnavailable: "Runner status unavailable",
  offOrShuttingDown: "Off / Shutting down",
  needsAttention: "Needs attention",
  busyConnected: "Busy / connected:",
  columns: {
    runner: {
      label: "Runner",
      tooltip: "Runner name, pool, region, and how long it has been up.",
    },
    size: {
      label: "Size",
      tooltip: "CPU and memory size set for this runner.",
    },
    status: {
      label: "Status",
      tooltip: "Current lifecycle state from Bunny and Buildkite.",
    },
    job: {
      label: "Current job",
      tooltip: "The Buildkite job running right now, if any.",
    },
    cpu: {
      label: "CPU",
      tooltip:
        "Live CPU cores in use compared to the runner's CPU limit, from Bunny.",
    },
    memory: {
      label: "Memory",
      tooltip:
        "Live memory in use compared to the runner's memory limit, from Bunny.",
    },
    version: {
      label: "Version",
      tooltip:
        "Recorded runner version, or the version reported to Buildkite for older runners.",
    },
  },
} as const;

export const capacityLabels = {
  bunnyAppLimit: "Bunny app limit",
  bunnyAppLimitTooltip:
    "How many apps your Bunny account allows. Each runner is one app.",
  maxAllPools: "Maximum runners (all pools)",
  maxNotSet: "Maximum not set",
  maxZero: "Maximum set to 0",
  atMaximum: "At the maximum",
  closeToMaximum: "Close to the maximum (85% or more)",
  roomToAdd: "Room to add runners",
  runnersYouCanAdd: "Runners you can still add",
  noLimit: "No limit",
  used: "Used",
  startingOrRunning: "starting or running",
} as const;

export const maintenanceLabels = {
  pauseAll: "Pause all runners",
  pauseAllExplanation:
    "Pause every runner for one hour. Running jobs can finish.",
  stopAll: "Finish jobs and stop all runners",
  stopAllExplanation:
    "Stops every pool. Runners shut down as soon as they're idle.",
  sending: "Sending…",
  somePoolsCantCheck: "Some pools couldn't be checked",
  safetyChecksPending:
    "The safety checks before removing runners aren't finished yet.",
  jobsFinishBeforeStop: "Running jobs finish before runners shut down",
  noJobsStopNow: "No running jobs; idle runners shut down right away",
  noJobsPauseNow: "No running jobs; runners pause right away",
  jobsFinishBeforePause: "Running jobs finish before runners pause",
} as const;

export const runnerActionLabels = {
  "pause-agent": "Pause runner",
  "resume-agent": "Resume runner",
  "replace-runner": "Replace runner",
  "retire-runner": "Shut down runner",
  requiresChecks:
    "Replacing or shutting down a runner needs the Bunny and Buildkite checks to pass first.",
  requiresConnected: "The runner must be connected to Buildkite.",
  requiresVersionTag:
    "Shutting down a runner needs it to be connected to Buildkite with a version tag.",
  requestReceived: "Request received. Waiting for the result…",
  rateLimited: "Too many requests. Wait a moment and try again.",
  refused: "MagicKites didn't allow this action.",
  noResponse: "MagicKites didn't respond. Retry to check the same request.",
} as const;

export const runnerDetailLabels = {
  resourcesHeading: "Runner resources",
  cpuUsedLimit: "CPU used / limit",
  cpuLimit: "CPU limit",
  memoryUsedLimit: "Memory used / limit",
  memoryLimit: "Memory limit",
  tempDiskUsedLimit: "Temporary disk used / limit",
  tempDiskTooltip:
    "10 GB temporary disk per container, wiped when the runner stops (ephemeral storage). Bunny's API reports a single per-pod figure, not the sum of all containers in a multi-container pod.",
  runnerTempDiskTooltip:
    "Temporary disk used inside the runner container, measured on disk (not df) and reported by the runner for diagnosis.",
  dataSentOut: "Data sent out",
  dataSentOutTooltip: "Network traffic leaving the runner (egress).",
  runnerHeading: "Runner",
  runnerState: "Bunny runner status",
  status: "Bunny service status",
  lastExitCode: "Last exit code",
  lastExitCodeTooltip: "0 means it stopped normally.",
  poolLastChecked: "Pool last checked",
  version: "Version",
  runnerImageId: "Runner image ID",
  runnerImageIdTooltip:
    "The exact image version the runner started from (its digest).",
  technicalDetails: "Technical details",
  servicesHeading: "Services",
  reportedHeading: "Reported by the runner",
  jobPeakMemory: "Most memory this job used",
  jobCpuTime: "CPU time this job used",
  jobMemoryInUse: "Job memory in use",
  runnerMemoryInUse: "Runner memory in use",
  memoryUse10s: "Memory pressure (10 s)",
  oomStops: "Jobs stopped for running out of memory",
  oomStopsTooltip: "Out-of-memory (OOM) kills reported inside the runner.",
  cpuSlowed: "Time slowed by the CPU limit",
  cpuSlowedTooltip: "Time the job was CPU-throttled by its CPU limit.",
  buildFilesSize: "Build files size",
  leftRunning: "Programs still running after the last job",
  liveLogsLabel: "Live (refresh every 5 s)",
} as const;

export const poolSettingsLabels = {
  presetScaleToZero2Min: "Scale to zero · 2 min idle",
  presetScaleToZero2MinTooltip:
    "Removes every runner after 2 minutes with no jobs. Lowest cost.",
  presetTuned: "Scale to zero · tuned to your jobs",
  presetTunedTooltip:
    "Waits as long as the usual gap between your job bursts over the last 24 hours.",
  presetKeep1: "Keep 1 runner ready",
  presetKeep1Tooltip: "Jobs start instantly, at the cost of one idle runner.",
  presetWorkingHours: "Working hours",
  presetWorkingHoursTooltip:
    "Keep runners open during scheduled working hours.",
  modeFixed: "Always N runners",
  modeActivity: "Follow running jobs",
  modeQueue: "Follow waiting jobs, down to zero",
  numberOfRunners: "Number of runners",
  keptReadyWhenIdle: "Runners kept ready when idle",
  runnersWhileBusy: "Runners while busy",
  waitBeforeScalingDown: "Wait before scaling down (minutes)",
  waitBeforeShutdown: "Wait before shutting down (minutes)",
  replaceIdleAfter: "Replace idle runners after (minutes)",
  replaceIdleHint:
    "Leave blank to keep idle runners, and their caches, running.",
  notEnoughHistory: "Not enough history yet (needs 12 hours)",
  goodFitScaleToZero: "Good fit for scale to zero",
  steadyWorkload: "Steady workload",
  mixedWorkload: "Mixed workload",
  last24Hours: "Last 24 hours",
  activePeriods: "Active periods",
  longestNoJobs: "Longest time with no jobs",
  busySpells: "Busy spells",
  idleHoursSavedPerDay: "Idle hours you could save per day",
  scaleToZeroVsAlwaysOn: "Scale to zero vs always on",
  idleCostPerHour: "Cost of one idle runner per hour (USD)",
  keptReadyWhileOpen: "Runners kept ready while open",
  excludesWaitAndStartup:
    "Doesn't include the wait before scaling down or startup time.",
  timeZoneHint:
    "Pick your time zone, for example Europe/Berlin or America/New_York.",
  runnersAllowedNow: "Runners allowed now",
  limitsAppliedNotice:
    "Some saved values are above the current limits, so the limits are used instead.",
} as const;

export const resourceFieldLabels = {
  resultingSize: "Resulting runner size",
  goodSize: "Good size",
  closeToMax: "Close to Bunny's maximum",
  aboveMax: "Above Bunny's maximum",
  invalidLimit: "Invalid limit",
  cpuEachGets: "CPU each runner gets",
  memoryEachGets: "Memory each runner gets",
  useBunnyMax: "Use Bunny's maximum",
  memoryLimitMb: "Memory limit (MB)",
  cpuLimitCores: "CPU limit (cores)",
  tempDiskLabel: "Temporary disk",
  tempDiskTooltip:
    "10 GB temporary disk per container (service), wiped when the runner stops (ephemeral storage). Sidecars each get their own 10 GB; Bunny's API reports one per-pod disk figure.",
  limitsForOneRunner: "Limits for one runner",
  runnerNumber: "Runner number",
  runnerNumberHint: "Applies to the runner with this number in its name.",
  leaveBlankMaxHint: "Leave blank to use Bunny's maximum for that resource.",
  runnerLimitsNote:
    "Sizes set each runner's CPU and memory limits; temporary disk is 10 GB per runner.",
  runnerLimitsGuideLink: "Runner limits guide",
} as const;

export const remoteBuilderLabels = {
  heading: "Remote image builder",
  noLocalDockerNote:
    "Bunny runners have no local Docker daemon. Point image builds to a remote BuildKit or Docker builder here, or leave blank if this pool doesn't build images.",
  buildkitHostLabel: "BuildKit builder endpoint (BUILDKIT_HOST, optional)",
  buildkitHostHint:
    "Remote BuildKit address (tcp://, tls://, or ssh://). Don't include passwords in the URL.",
  dockerHostLabel: "Docker builder endpoint (DOCKER_HOST, optional)",
  dockerHostHint:
    "Remote Docker address (tcp://, tls://, or ssh://). Don't include passwords in the URL.",
  credentialsHeading: "Builder credentials (encrypted, write-only)",
  credentialsHint:
    "Saved credentials are encrypted at rest and never shown again after saving.",
  savedCredentialsLabel:
    "Saved credentials (values hidden; kept unless removed or replaced):",
  addCredential: "Add builder credential",
  clearBuilder: "Clear remote image builder",
  variableLabel: "Credential variable",
  valueLabel: "Secret value",
} as const;

export const packingPlanLabels = {
  heading: "Planned layout",
  headingTooltip:
    "How MagicKites packs your requested runners into Bunny apps, multi-container pods, and replicas. Each runner container runs one Buildkite agent with its own 10 GB temporary disk.",
  maxRunnersPerGroupLabel: "Max runners per group (optional)",
  maxRunnersPerGroupTooltip:
    "Limit how many runner containers share one pod. Packing more runners into one pod uses fewer Bunny apps, while keeping fewer runners per pod lets idle runners spin down sooner because a pod stays up while any runner inside it is busy.",
  maxRunnersPerGroupHint:
    "Leave blank to pack as many runners as fit. Lower values scale down in smaller steps.",
  maxRunnersPerGroupPlaceholder: "Auto (pack full)",
  appsLabel: "Bunny apps",
  scaleStepLabel: "Scale step",
  scaleStepTooltip:
    "Scaling adds or removes one whole pod at a time. A pod spins down only when every runner container inside it is idle. Any smaller remainder app scales up first and spins down last.",
  totalUnitsLabel: "Total units",
  totalResourcesLabel: "Planned CPU & memory",
  cannotFitBadge: "Won't fit in one unit",
  readyBadge: "Ready to plan",
  emptyHint: "Set maximum runners to 1 or more to preview the planned layout.",
} as const;

export const activityLabels = {
  categories: {
    operation: "Runner action",
    "control-loop": "Automatic scaling",
    settings: "Settings",
    capacity: "Capacity",
    release: "Version",
    budget: "Budget",
  },
  filterAll: "All",
  filterActions: "Runner actions",
  filterSettings: "Settings",
  filterBudgets: "Budgets",
  filterAttention: "Needs attention",
  searchPlaceholder: "Search activity",
  csvHeaders: [
    "Timestamp",
    "Category",
    "Pool",
    "Who",
    "Action",
    "Duration (seconds)",
    "Summary",
  ] as const,
} as const;

export const costsLabels = {
  pageTitle: "Costs",
  pageTooltip: "Monthly cost and budgets.",
  bunnyPrices: "Bunny prices",
  bunnyPricesTooltip:
    "The per-hour and per-GB prices MagicKites uses to estimate your bill (rate card).",
  addPrices: "Add custom prices",
  changePrices: "Change custom prices",
  fillStandardPrices: "Fill in Bunny's standard prices",
  cpuPerCoreHour: "CPU, per core-hour (USD)",
  memoryPerGbHour: "Memory, per GB-hour (USD)",
  memoryConversionHint:
    "MagicKites converts this to Bunny's 64 MB billing increments automatically.",
  dataSentOutPerGb: "Data sent out, per GB (USD)",
  dataSentOutTooltip: "Network traffic leaving the runners (egress).",
  budgetStatusColumn: "Status",
  budgetStates: {
    shutdownHold: "Spending stopped, runners shutting down",
    blockHold: "Spending stopped",
    noBudget: "No budget",
    exhausted: "Budget used up",
    pastWarning: "Past warning level",
    missingUsage: "Cost data missing",
    waiting: "New runners waiting",
    withinBudget: "Within budget",
  },
  budgetModes: {
    warn: "Warn only",
    block: "Stop new runners",
    shutdown: "Shut all runners down",
  },
  liftStop: "Lift the stop",
  stopLifted: "Stop lifted. Scaling resumes on its next check.",
  budgetSaved: "Budget saved. It applies right away.",
  safetyMargin: "Safety margin (USD)",
  safetyMarginTooltip:
    "Counted as already spent so the budget runs out a little early.",
  setAsidePerRunner: "Set aside per new runner (USD)",
  setAsideTooltip:
    "Counted as already spent for each new runner until usage measures it.",
  bunnyBillThisMonth: "Bunny bill so far this month",
  bunnyBillTooltip: "Bunny's own figure; separate from our estimates.",
  noDataYet: "No data yet",
  spendingPaceHeading: "Spending pace and budget",
  spentPerDay: "Spent per day",
  daysUntilRunsOut: "Days until the budget runs out",
  regionalHeading: "Cost and data sent out by region",
  regionalSubtext:
    "Your saved price is used for every region. Bunny's regional prices are shown for comparison.",
  bunnyPriceByRegion: "Bunny's price per GB by region",
  matchesBillTesting: "Matches Bunny's bill in testing",
  notCheckedAgainstBill: "Not yet checked against Bunny's bill",
  noPriceSet: "No price set",
  needsBunnyPrices: "Needs Bunny prices",
  columns: {
    runnerHours: {
      label: "Runner hours",
      tooltip: "Total hours runners ran in this period, from Bunny.",
    },
    cpuHours: {
      label: "CPU hours",
      tooltip: "Total CPU core-hours used across runners, from Bunny.",
    },
    memoryGbHours: {
      label: "Memory GB-hours",
      tooltip: "Total memory gigabyte-hours used across runners, from Bunny.",
    },
    dataSentOutGb: {
      label: "Data sent out (GB)",
      tooltip: "Network traffic leaving the runners (egress), from Bunny.",
    },
  },
} as const;

export const savingsLabels = {
  pageTitle: "Savings",
  leaderboardTitle: "Pools ranked by idle cost (last 7 days)",
  leaderboardSubtext:
    "Pools that spent the most on idle runners come first. They're the best candidates for scale to zero.",
  spent7d: "Spent (7 days)",
  idleCost: "Idle cost",
  costPerBuildMinute: "Cost per build minute",
  addPricesNotice: "Add Bunny prices to see cost estimates",
  idleCost7d: "Idle cost (last 7 days)",
  costPerSuccess7d: "Cost per successful job (last 7 days)",
  shareIdleRemoved: "Share of idle cost removed",
  coldStartsNote:
    "Slower job starts, empty caches and shutdown time can reduce savings.",
  totalMonthlyCost: "Total monthly cost",
  hostingCostLabel: "MagicKites hosting cost (USD)",
  hostingCostPlaceholder: "Enter monthly hosting cost",
  reviewPresetsLink: "Review scaling presets →",
  adjustScaling: "Adjust scaling",
  loadingRunnerUsage: "Loading runner usage…",
  couldntLoadRunnerUsage: "Couldn't load runner usage.",
  cpuIsTheLimit: "CPU is the limit:",
  memoryMayRunOut: "Memory may run out:",
  atMaxCpu: "Already at Bunny's maximum CPU",
  atMaxMemory: "Already at Bunny's maximum memory",
  highConfidence: "High confidence",
  lowConfidence: "Low confidence",
  basedOnJobsReported: "(based on what jobs reported)",
  shortLivedOmitted: "Short-lived runners are left out of this chart.",
  dataSentByRegionTitle: "Data sent out, by region",
} as const;

export const releasesLabels = {
  runnerVersions: "Runner versions",
  onPoolChosenVersion: "On the pool's chosen version",
  updateProgress: "Update progress",
  notSetToVersion: "Not set to a version",
  versionSet: "Version set",
  customVersion: "Custom version",
  noVersionSet: "No version set",
  sameAsLatest: "Same as latest",
  runnersByUpdateStatus: "Runners by update status",
  updatesInProgress: "Updates in progress",
  updating: "Updating",
  imageIdLabel: "Image ID (digest), Linux AMD64",
  imageIdTooltip: "The exact image version, from your registry.",
  customVersionHint:
    "Any version and image ID, for example a build you haven't published.",
  magicKitesVersion: "MagicKites version",
  couldntCheckVersions: "Couldn't check for new versions.",
} as const;

/** Plain-language explanations for known server error codes (used by settings.ts). */
export const serverErrorReasons: Readonly<Record<string, string>> = {
  forbidden: "Your role doesn't allow this change.",
  unauthorized: "Sign in again to make this change.",
  "authentication-required": "Sign in again to make this change.",
  "revision-conflict":
    "Someone else changed these settings. They have been reloaded.",
  conflict: "Someone else changed these settings. They have been reloaded.",
  "pool-not-empty":
    "Wait for all runners in this pool to stop before making this change.",
  "operation-active":
    "Wait for the current action to finish before trying again.",
  "writes-disabled": "Changes to Bunny are turned off.",
  "retirement-not-verified":
    "The safety checks before removing runners aren't finished yet.",
  "invalid-body": "Check the values you entered and try again.",
  "invalid-field": "Check the highlighted value and try again.",
  "invalid-remote-builder":
    "Check the remote image builder endpoint and credentials.",
  "remote-builder-credentials-unreadable":
    "Saved remote image builder credentials couldn't be read.",
  "invalid-image-variant": "Choose a supported runner image variant.",
  "pool-exists": "A pool with that ID already exists.",
  "pool-creation-in-progress":
    "A pool with this ID or name template is still being saved. Check Pools, then try again.",
  "name-pattern-overlaps":
    "Choose a name template that doesn't overlap another pool.",
  "name-pattern-app-conflict":
    "Choose a name template that doesn't match an existing Bunny app.",
  "queue-key-mismatch":
    "MagicKites couldn't confirm this Buildkite cluster and queue together.",
  "queue-in-use": "Another pool already uses this Buildkite queue.",
  "queue-verification-unavailable":
    "Couldn't check this queue in Buildkite right now. Try again.",
  "app-inventory-unavailable":
    "Couldn't check existing Bunny apps right now. Try again.",
  "exceeds-operating-maximum":
    "The value is above this pool's maximum runners right now.",
  "exceeds-pod-ceiling": "The value is above Bunny's maximum.",
  "still-exhausted": "Spending is still at the limit; raise the budget first.",
  "usage-unavailable":
    "Cost data isn't current yet; try again once it updates.",
  unchanged: "No changes were needed.",
  "rate-limited": "Too many requests. Wait a moment and try again.",
  "agent-token-creation-refused":
    "Buildkite couldn't create the token. Check that your Buildkite API token can manage clusters, or paste an existing token.",
  "agent-token-generation-disabled":
    "Automatic token creation is turned off. Paste an existing token instead.",
  "not-found": "That item could not be found.",
  "job-not-found": "That job could not be found. It may have already finished.",
  "reorder-requeue-failed":
    "The job was canceled, but Buildkite couldn't put it back in the queue.",
  "json-required": "The request couldn't be read. Refresh and try again.",
};

/** Default plain-language field labels for server validation responses (fallback when caller doesn't pass a map). */
export const serverFieldLabels: Readonly<Record<string, string>> = {
  id: "Pool ID",
  namePattern: "Runner name template",
  region: "Region",
  clusterId: "Buildkite cluster",
  queueId: "Buildkite queue",
  queueKey: "Queue name",
  agentToken: "Buildkite agent token",
  registryId: "Image registry",
  repository: "Image repository",
  namespace: "Image owner",
  imageName: "Image name",
  tag: "Image version name",
  digest: "Exact image version",
  imageVariant: "Runner image variant",
  timeZone: "Time zone",
  weekdays: "Working days",
  startMinute: "Opens",
  endMinute: "Closes",
  openingTarget: "Runners at opening",
  count: "Runners while started",
  operatingMaximum: "Maximum runners right now",
  adminCeiling: "Maximum runners",
  applicationQuota: "Bunny app limit",
  fleetCeiling: "Maximum runners (all pools)",
  mode: "Scaling mode",
  fixedCount: "Number of runners",
  idleMin: "Runners kept ready when idle",
  busyTarget: "Runners while busy",
  poolIdleMinutes: "Wait before scaling down (minutes)",
  shutdownQuietMinutes: "Wait before shutting down (minutes)",
  runnerRefreshMinutes: "Replace idle runners after (minutes)",
  cpuMillis: "CPU limit",
  memoryMiB: "Memory limit",
  limitMicrodollars: "Monthly limit",
  warningMicrodollars: "Warn at",
  reserveMicrodollars: "Safety margin",
  runnerAllowanceMicrodollars: "Set aside per new runner",
  cpuCoreHour: "CPU price",
  ramBlockHour: "Memory price",
  egressGb: "Data sent out price",
  version: "Version",
  thresholdSeconds: "Wait alert threshold",
  remoteBuilder: "Remote image builder",
  "remoteBuilder.dockerHost": "Docker builder endpoint",
  "remoteBuilder.buildkitHost": "BuildKit builder endpoint",
  "remoteBuilder.credentials": "Builder credentials",
  "remoteBuilder.keepCredentialKeys": "Saved builder credentials",
};

/**
 * Normalize any legacy runner size label (e.g. from older stored history rows)
 * so visible UI never displays "GiB", "MiB", "vCPU", or bare "Unknown".
 */
export function formatDisplaySizeLabel(raw: string | null | undefined): string {
  if (!raw || !raw.trim() || raw.trim().toLowerCase() === "unknown") return "—";
  return raw
    .replace(/\b1\s*vCPU\b/g, "1 core")
    .replace(/\bvCPU\b/g, "cores")
    .replace(/\bGiB\b/g, "GB")
    .replace(/\bMiB\b/g, "MB");
}

function collectStrings(value: unknown, skipTooltipKeys: boolean): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value))
    return value.flatMap((item) => collectStrings(item, skipTooltipKeys));
  if (value && typeof value === "object") {
    const results: string[] = [];
    for (const [key, nested] of Object.entries(value)) {
      if (skipTooltipKeys && /tooltip$/i.test(key)) continue;
      results.push(...collectStrings(nested, skipTooltipKeys));
    }
    return results;
  }
  return [];
}

/**
 * Convert an unmapped internal code or identifier (`camelCase`, `kebab-case`, `snake_case`,
 * or dotted path) into plain, readable words while substituting banned technical terms (#165)
 * so fallback messages never silently drop failure causes or leak jargon.
 */
export function humanizeCode(code: string | null | undefined): string {
  if (!code) return "";
  const trimmed = code.trim();
  if (!trimmed) return "";
  const leaf = trimmed.includes(".")
    ? trimmed.slice(trimmed.lastIndexOf(".") + 1)
    : trimmed;
  let text = leaf
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_:/-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const substitutions: ReadonlyArray<[RegExp, string]> = [
    [/\bhttp\s+\d{3}\b/g, "server error"],
    [/\bcontrol\s+loop\b/g, "automatic scaling"],
    [/\bprovider\s+writes\b/g, "changes to Bunny"],
    [/\brate\s+cards?\b/g, "prices"],
    [/\bin[\s-]+flight\b/g, "active"],
    [/\bpods\b/g, "runners"],
    [/\bpod\b/g, "runner"],
    [/\bcontainers\b/g, "services"],
    [/\bcontainer\b/g, "service"],
    [/\bdraining\b/g, "shutting down"],
    [/\bdrain\b/g, "shut down"],
    [/\bretirement\b/g, "removal"],
    [/\bephemeral\b/g, "temporary"],
    [/\begress\b/g, "data sent out"],
    [/\bceilings\b/g, "maximums"],
    [/\bceiling\b/g, "maximum"],
    [/\bheadroom\b/g, "room"],
    [/\benvelopes\b/g, "sizes"],
    [/\benvelope\b/g, "size"],
    [/\bregistrations\b/g, "connections"],
    [/\bregistration\b/g, "connection"],
    [/\bregisters\b/g, "connects"],
    [/\bobservations\b/g, "checks"],
    [/\bobservation\b/g, "check"],
    [/\bobserved\b/g, "checked"],
    [/\bunobserved\b/g, "unchecked"],
    [/\btelemetry\b/g, "readings"],
    [/\brollout\b/g, "update"],
    [/\binventory\b/g, "runner list"],
    [/\bpreflight\b/g, "check"],
    [/\bholds\b/g, "spending stops"],
    [/\bhold\b/g, "spending stop"],
    [/\bstale\b/g, "out of date"],
    [/\bpartial\b/g, "incomplete"],
    [/\bclamped\b/g, "limited"],
    [/\bburstiness\b/g, "activity"],
    [/\beconomy\b/g, "scale to zero"],
    [/\bdrift\b/g, "version difference"],
    [/\boom\b/g, "out of memory"],
    [/\bthrottled?\b/g, "slowed"],
    [/\bmcpu\b/g, "CPU"],
    [/\bmib\b/g, "MB"],
    [/\bgib\b/g, "GB"],
    [/\bsse\b/g, "live stream"],
    [/\bunknown\b/g, "unavailable"],
  ];
  for (const [pattern, replacement] of substitutions) {
    text = text.replace(pattern, replacement);
  }
  return text.replace(/\s+/g, " ").trim();
}

/** Collect all displayed labels (excluding tooltip-only strings) for automated plain-language policy (#165) audits. */
export function allDisplayedDashboardLabels(): string[] {
  return collectStrings(
    [
      streamLabels,
      shellLabels,
      fleetLabels,
      capacityLabels,
      maintenanceLabels,
      runnerActionLabels,
      runnerDetailLabels,
      poolSettingsLabels,
      resourceFieldLabels,
      remoteBuilderLabels,
      packingPlanLabels,
      activityLabels,
      costsLabels,
      savingsLabels,
      releasesLabels,
      serverErrorReasons,
      serverFieldLabels,
    ],
    true,
  );
}

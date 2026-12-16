import type { RoutingBackendId } from "../../packages/control/store/contracts.ts";
import type { RunnerImageVariantId } from "../../packages/control/store/runner-resources.ts";
import type { AnalyticsResponse } from "../../packages/metrics/analytics.ts";

/** What `GET /v1/pools/{id}/settings` returns. */
export interface SettingsView {
  routingBackend?: RoutingBackendId;
  poolId: string;
  revision: number;
  /** Schedule and override edits name this; capacity edits name policyRevision. */
  settingsVersion: string;
  policyRevision: number;
  powerOff?: boolean;
  imageVariant?: RunnerImageVariantId | null;
  schedule: {
    timeZone: string;
    weekdays: number[];
    startMinute: number;
    endMinute: number;
    openingTarget: number;
  } | null;
  override: {
    kind: "open" | "stop";
    count: number | null;
    until: number | null;
  } | null;
  availability: { open: boolean; source: string; target?: number | null };
  /** The availability target after today's limits, or null. */
  effectiveTarget: number | null;
  nextTransition: { kind: "open" | "close"; at: number } | null;
  adminCeiling: number | null;
  operatingMaximum: number | null;
  effectiveOperatingMaximum: number;
  scaling: Record<string, unknown> | null;
  scalingInvalid?: boolean;
  effectiveScaling: Record<string, unknown> | null;
  changedBy: string | null;
  changedAt: number | null;
  history: Array<{ occurredAt: number; actor: string; kind: string }>;
}

export type FieldResult<T> = { value: T } | { error: string; field: string };

export function timeToMinutes(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function minutesToTime(value: number): string {
  return `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
}

function whole(value: string, field: string, min: number): FieldResult<number> {
  const number = Number(value);
  return value.trim() !== "" && Number.isSafeInteger(number) && number >= min
    ? { value: number }
    : { error: `Enter a whole number of at least ${min}.`, field };
}

/** Build a schedule payload from the form, or name the field to fix. */
export function scheduleFromFields(fields: {
  timeZone: string;
  weekdays: number[];
  start: string;
  end: string;
  openingTarget: string;
}): FieldResult<NonNullable<SettingsView["schedule"]>> {
  if (!fields.timeZone.trim())
    return { error: "Choose a time zone.", field: "timeZone" };
  if (!fields.weekdays.length)
    return { error: "Choose at least one working day.", field: "weekdays" };
  const startMinute = timeToMinutes(fields.start);
  if (startMinute === null)
    return { error: "Enter a start time such as 08:00.", field: "startMinute" };
  const endMinute = timeToMinutes(fields.end);
  if (endMinute === null || endMinute <= startMinute) {
    return {
      error: "Enter an end time later the same day.",
      field: "endMinute",
    };
  }
  const target = whole(fields.openingTarget, "openingTarget", 1);
  if ("error" in target) return target;
  return {
    value: {
      timeZone: fields.timeZone.trim(),
      weekdays: [...new Set(fields.weekdays)].sort(),
      startMinute,
      endMinute,
      openingTarget: target.value,
    },
  };
}

export function scalingFields(scaling: Record<string, unknown> | null) {
  return {
    mode: typeof scaling?.mode === "string" ? scaling.mode : "",
    fixedCount: String(scaling?.fixedCount ?? 1),
    idleMin: String(scaling?.idleMin ?? 1),
    busyTarget: String(scaling?.busyTarget ?? 2),
    poolIdleMinutes: String(scaling?.poolIdleMinutes ?? 60),
    shutdownQuietMinutes: String(scaling?.shutdownQuietMinutes ?? 10),
    runnerRefreshMinutes: String(scaling?.runnerRefreshMinutes ?? ""),
  };
}

export type ScalingDraft = Partial<ReturnType<typeof scalingFields>>;
export type ScalingProfile =
  "economy" | "balanced" | "performance" | "scheduled";
export const defaultBalancedMinutes = 10;

/** Change only capacity and idle timing. Leave untouched advanced fields tied to the saved policy. */
export function scalingProfileDraft(
  profile: ScalingProfile,
  current: Pick<
    SettingsView,
    "effectiveOperatingMaximum" | "scaling" | "schedule"
  >,
  draft: ScalingDraft,
  cooldown: number | null | undefined,
): ScalingDraft {
  const maximum = current.effectiveOperatingMaximum;
  // Only a successful report with too few observations (null) can use the default.
  if (maximum < 1 || (profile === "balanced" && cooldown === undefined))
    return draft;
  const next: ScalingDraft = {};
  if (draft.runnerRefreshMinutes !== undefined)
    next.runnerRefreshMinutes = draft.runnerRefreshMinutes;
  if (draft.shutdownQuietMinutes !== undefined)
    next.shutdownQuietMinutes = draft.shutdownQuietMinutes;
  if (profile === "scheduled") {
    if (!current.schedule) return draft;
    return {
      ...next,
      mode: "fixed",
      fixedCount: String(Math.min(maximum, current.schedule.openingTarget)),
    };
  }
  const target = Number(
    current.scaling?.busyTarget ?? current.scaling?.fixedCount ?? 2,
  );
  next.busyTarget = String(Math.max(1, Math.min(maximum, target)));
  if (profile === "performance")
    return { ...next, mode: "activity", idleMin: "1", poolIdleMinutes: "20" };
  const minutes =
    profile === "economy" ? 2 : (cooldown ?? defaultBalancedMinutes);
  return { ...next, mode: "queue", poolIdleMinutes: String(minutes) };
}

export function queueScalingHint(route?: string) {
  const hint =
    "Starts one runner for each eligible waiting or running job, up to the maximum, and shuts them all down after the idle time. The next build waits for a runner to start.";
  return route === "github"
    ? hint
    : hint + " Needs a dedicated Buildkite queue.";
}

/** Build a scaling policy payload. Refresh left blank means off. */
export function policyFromFields(fields: {
  mode: string;
  fixedCount: string;
  idleMin: string;
  busyTarget: string;
  poolIdleMinutes: string;
  shutdownQuietMinutes: string;
  runnerRefreshMinutes: string;
}): FieldResult<Record<string, unknown>> {
  if (
    fields.mode !== "fixed" &&
    fields.mode !== "activity" &&
    fields.mode !== "queue"
  ) {
    return { error: "Choose a scaling mode before saving.", field: "mode" };
  }
  const quiet = whole(fields.shutdownQuietMinutes, "shutdownQuietMinutes", 0);
  if ("error" in quiet) return quiet;
  let runnerRefreshMinutes: number | null = null;
  if (fields.runnerRefreshMinutes.trim() !== "") {
    const refresh = whole(
      fields.runnerRefreshMinutes,
      "runnerRefreshMinutes",
      1,
    );
    if ("error" in refresh) return refresh;
    runnerRefreshMinutes = refresh.value;
  }
  const common = { shutdownQuietMinutes: quiet.value, runnerRefreshMinutes };
  if (fields.mode === "fixed") {
    const fixed = whole(fields.fixedCount, "fixedCount", 1);
    return "error" in fixed
      ? fixed
      : { value: { mode: "fixed", fixedCount: fixed.value, ...common } };
  }
  const queue = fields.mode === "queue";
  const idleMin = whole(queue ? "1" : fields.idleMin, "idleMin", 1);
  if ("error" in idleMin) return idleMin;
  const busyTarget = whole(fields.busyTarget, "busyTarget", idleMin.value);
  if ("error" in busyTarget) return busyTarget;
  const poolIdle = whole(fields.poolIdleMinutes, "poolIdleMinutes", 1);
  if ("error" in poolIdle) return poolIdle;
  return {
    value: {
      ...(queue
        ? { mode: "queue" }
        : { mode: "activity", idleMin: idleMin.value }),
      busyTarget: busyTarget.value,
      poolIdleMinutes: poolIdle.value,
      ...common,
    },
  };
}

/** Name which saved scaling values are currently clamped and which limit enforces them. */
export function describeScalingClamps(
  view: Pick<
    SettingsView,
    | "scaling"
    | "effectiveScaling"
    | "operatingMaximum"
    | "adminCeiling"
    | "effectiveOperatingMaximum"
  >,
  labels: Readonly<Record<string, string>> = {},
): string[] {
  const {
    scaling,
    effectiveScaling,
    operatingMaximum,
    adminCeiling,
    effectiveOperatingMaximum,
  } = view;
  if (!scaling || !effectiveScaling) return [];
  const opAtEffective =
    operatingMaximum !== null && operatingMaximum <= effectiveOperatingMaximum;
  const ceilingAtEffective =
    adminCeiling !== null && adminCeiling <= effectiveOperatingMaximum;
  const limitReason =
    opAtEffective && ceilingAtEffective
      ? "by both Maximum runners and Maximum runners right now"
      : opAtEffective
        ? "by Maximum runners right now"
        : ceilingAtEffective
          ? "by Maximum runners"
          : "by Runners allowed now";
  const orderedKeys = [
    "fixedCount",
    "idleMin",
    "busyTarget",
    ...Object.keys(scaling).filter(
      (key) =>
        key !== "fixedCount" && key !== "idleMin" && key !== "busyTarget",
    ),
  ];
  const messages: string[] = [];
  for (const key of orderedKeys) {
    const saved = scaling[key];
    const effective = effectiveScaling[key];
    if (
      typeof saved === "number" &&
      typeof effective === "number" &&
      effective !== saved
    ) {
      const label = labels[key] ?? key;
      const reason =
        effective === effectiveOperatingMaximum
          ? limitReason
          : `(runners allowed now: ${effectiveOperatingMaximum})`;
      messages.push(
        `${label} is saved as ${saved}, limited to ${effective} ${reason}.`,
      );
    }
  }
  return messages;
}

/** One line describing whether the pool is open, why, and until when. */
export function describeAvailability(
  view: SettingsView,
  format: (at: number) => string,
): string {
  const { availability, override, nextTransition } = view;
  const source =
    availability.source === "override"
      ? "manual"
      : availability.source === "always"
        ? "no schedule"
        : "schedule";
  // Show the target the pool runs at after today's limits.
  const target =
    availability.open && view.effectiveTarget !== null
      ? `, ${view.effectiveTarget} runners`
      : "";
  const until =
    availability.source === "override" && override?.until
      ? ` until ${format(override.until)}`
      : availability.source === "schedule" && nextTransition
        ? ` until ${format(nextTransition.at)}`
        : "";
  return `${availability.open ? "Open" : "Stopped"} (${source}${target})${until}`;
}

/** Minimum observed activity window (12h) required before extrapolating daily scale-to-zero savings. */
export const minBurstinessBaselineMinutes = 12 * 60;

export interface PoolBurstinessSummary {
  measuredBuckets: number;
  activeBuckets: number;
  /** Integer percentage (0..100) of measured buckets with at least one busy runner. */
  activePercent: number;
  /** Longest continuous streak of measured idle buckets (value === 0), in minutes. */
  longestIdleGapMinutes: number;
  /** Count of distinct contiguous busy bursts. */
  burstCount: number;
  peakBusy: number;
  observedHours: number;
  /** Estimated daily idle runner-hours saved by Queue/Economy scale-to-zero vs Fixed mode, or null until >= 12h observed. */
  estimatedIdleHoursSavedPerDay: number | null;
  baselineRunners: number;
}

/** Format a duration in whole minutes concisely (e.g. "0 min", "45 min", "2 h", "2 h 15 min"). */
export function formatDurationMinutes(minutes: number): string {
  const whole = Math.max(0, Math.round(minutes));
  if (whole < 60) return `${whole} min`;
  const hours = Math.floor(whole / 60);
  const rem = whole % 60;
  return rem === 0 ? `${hours} h` : `${hours} h ${rem} min`;
}

/** Summarize 24h job activity burstiness and estimated daily idle runner-hours saved by scale-to-zero. */
export function summarizePoolBurstiness(
  report: AnalyticsResponse | undefined,
  baselineRunners = 1,
  cooldownMinutes = 2,
): PoolBurstinessSummary | null {
  if (
    !report ||
    !Number.isFinite(report.width) ||
    report.width <= 0 ||
    report.current.length !== 1
  )
    return null;
  const widthMinutes = report.width / 60_000;
  const baseline =
    Number.isFinite(baselineRunners) && baselineRunners >= 1
      ? Math.floor(baselineRunners)
      : 1;
  const cooldown =
    Number.isFinite(cooldownMinutes) && cooldownMinutes >= 0
      ? cooldownMinutes
      : 2;

  let measuredBuckets = 0;
  let activeBuckets = 0;
  let burstCount = 0;
  let peakBusy = 0;
  let inBurst = false;
  let currentIdleBuckets = 0;
  let longestIdleBuckets = 0;
  let pendingPostBurstCooldown = 0;
  let savedIdleMinutesPerRunner = 0;

  for (const point of report.current[0]!.points) {
    if (point.value === null || point.samples <= 0) {
      inBurst = false;
      currentIdleBuckets = 0;
      pendingPostBurstCooldown = 0;
      continue;
    }
    measuredBuckets++;
    if (point.value > 0) {
      activeBuckets++;
      if (point.value > peakBusy) peakBusy = point.value;
      if (!inBurst) {
        burstCount++;
        inBurst = true;
      }
      currentIdleBuckets = 0;
      pendingPostBurstCooldown = 0;
    } else {
      if (inBurst) {
        inBurst = false;
        pendingPostBurstCooldown = cooldown;
      }
      currentIdleBuckets++;
      if (currentIdleBuckets > longestIdleBuckets)
        longestIdleBuckets = currentIdleBuckets;
      const cooldownUsed = Math.min(widthMinutes, pendingPostBurstCooldown);
      pendingPostBurstCooldown -= cooldownUsed;
      savedIdleMinutesPerRunner += Math.max(0, widthMinutes - cooldownUsed);
    }
  }

  if (measuredBuckets === 0) return null;
  const observedMinutes = measuredBuckets * widthMinutes;
  const observedHours = Math.round((observedMinutes / 60) * 10) / 10;
  const observedSavedHours = (savedIdleMinutesPerRunner / 60) * baseline;
  const dailyScale = observedMinutes > 0 ? (24 * 60) / observedMinutes : 0;
  const estimatedIdleHoursSavedPerDay =
    observedMinutes >= minBurstinessBaselineMinutes
      ? Math.round(
          Math.min(
            24 * baseline,
            Math.max(0, observedSavedHours * dailyScale),
          ) * 10,
        ) / 10
      : null;

  return {
    measuredBuckets,
    activeBuckets,
    activePercent: Math.round((activeBuckets / measuredBuckets) * 100),
    longestIdleGapMinutes: Math.round(longestIdleBuckets * widthMinutes),
    burstCount,
    peakBusy: Math.round(peakBusy * 10) / 10,
    observedHours,
    estimatedIdleHoursSavedPerDay,
    baselineRunners: baseline,
  };
}

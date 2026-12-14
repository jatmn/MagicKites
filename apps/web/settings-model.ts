/** What `GET /v1/pools/{id}/settings` returns. */
export interface SettingsView {
  poolId: string;
  revision: number;
  /** Schedule and override edits name this; capacity edits name policyRevision. */
  settingsVersion: string;
  policyRevision: number;
  powerOff?: boolean;
  schedule: {
    timeZone: string; weekdays: number[]; startMinute: number; endMinute: number; openingTarget: number;
  } | null;
  override: { kind: "open" | "stop"; count: number | null; until: number | null } | null;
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
  timeZone: string; weekdays: number[]; start: string; end: string; openingTarget: string;
}): FieldResult<NonNullable<SettingsView["schedule"]>> {
  if (!fields.timeZone.trim()) return { error: "Choose a time zone.", field: "timeZone" };
  if (!fields.weekdays.length) return { error: "Choose at least one working day.", field: "weekdays" };
  const startMinute = timeToMinutes(fields.start);
  if (startMinute === null) return { error: "Enter a start time such as 08:00.", field: "startMinute" };
  const endMinute = timeToMinutes(fields.end);
  if (endMinute === null || endMinute <= startMinute) {
    return { error: "Enter an end time later the same day.", field: "endMinute" };
  }
  const target = whole(fields.openingTarget, "openingTarget", 1);
  if ("error" in target) return target;
  return {
    value: {
      timeZone: fields.timeZone.trim(), weekdays: [...new Set(fields.weekdays)].sort(), startMinute, endMinute,
      openingTarget: target.value,
    },
  };
}

export function scalingFields(scaling: Record<string, unknown> | null) {
  return {
    mode: String(scaling?.mode ?? "fixed"),
    fixedCount: String(scaling?.fixedCount ?? 1),
    idleMin: String(scaling?.idleMin ?? 1),
    busyTarget: String(scaling?.busyTarget ?? 2),
    poolIdleMinutes: String(scaling?.poolIdleMinutes ?? 60),
    shutdownQuietMinutes: String(scaling?.shutdownQuietMinutes ?? 10),
    runnerRefreshMinutes: String(scaling?.runnerRefreshMinutes ?? ""),
  };
}

export type ScalingDraft = Partial<ReturnType<typeof scalingFields>>;
export type ScalingProfile = "economy" | "balanced" | "performance" | "scheduled";
export const defaultBalancedMinutes = 10;

/** Change only capacity and idle timing. Leave untouched advanced fields tied to the saved policy. */
export function scalingProfileDraft(
  profile: ScalingProfile,
  current: Pick<SettingsView, "effectiveOperatingMaximum" | "scaling" | "schedule">,
  draft: ScalingDraft,
  cooldown: number | null | undefined,
): ScalingDraft {
  const maximum = current.effectiveOperatingMaximum;
  // Only a successful report with too few observations (null) can use the default.
  if (maximum < 1 || (profile === "balanced" && cooldown === undefined)) return draft;
  const next: ScalingDraft = {};
  if (draft.runnerRefreshMinutes !== undefined) next.runnerRefreshMinutes = draft.runnerRefreshMinutes;
  if (draft.shutdownQuietMinutes !== undefined) next.shutdownQuietMinutes = draft.shutdownQuietMinutes;
  if (profile === "scheduled") {
    if (!current.schedule) return draft;
    return { ...next, mode: "fixed", fixedCount: String(Math.min(maximum, current.schedule.openingTarget)) };
  }
  const target = Number(current.scaling?.busyTarget ?? current.scaling?.fixedCount ?? 2);
  next.busyTarget = String(Math.max(1, Math.min(maximum, target)));
  if (profile === "performance") return { ...next, mode: "activity", idleMin: "1", poolIdleMinutes: "20" };
  const minutes = profile === "economy" ? 2 : cooldown ?? defaultBalancedMinutes;
  return { ...next, mode: "queue", poolIdleMinutes: String(minutes) };
}

export const queueScalingHint = "For a dedicated queue with Buildkite advanced queue metrics. Start one runner per scheduled or running job, up to the target. After continuous idle time, drain to zero. The next build waits for startup. Missing metrics hold capacity.";

/** Build a scaling policy payload. Refresh left blank means off. */
export function policyFromFields(fields: {
  mode: string; fixedCount: string; idleMin: string; busyTarget: string; poolIdleMinutes: string;
  shutdownQuietMinutes: string; runnerRefreshMinutes: string;
}): FieldResult<Record<string, unknown>> {
  const quiet = whole(fields.shutdownQuietMinutes, "shutdownQuietMinutes", 0);
  if ("error" in quiet) return quiet;
  let runnerRefreshMinutes: number | null = null;
  if (fields.runnerRefreshMinutes.trim() !== "") {
    const refresh = whole(fields.runnerRefreshMinutes, "runnerRefreshMinutes", 1);
    if ("error" in refresh) return refresh;
    runnerRefreshMinutes = refresh.value;
  }
  const common = { shutdownQuietMinutes: quiet.value, runnerRefreshMinutes };
  if (fields.mode === "fixed") {
    const fixed = whole(fields.fixedCount, "fixedCount", 1);
    return "error" in fixed ? fixed : { value: { mode: "fixed", fixedCount: fixed.value, ...common } };
  }
  const queue = fields.mode === "queue";
  const idleMin = whole(queue ? "1" : fields.idleMin, "idleMin", 1);
  if ("error" in idleMin) return idleMin;
  const busyTarget = whole(fields.busyTarget, "busyTarget", idleMin.value);
  if ("error" in busyTarget) return busyTarget;
  const poolIdle = whole(fields.poolIdleMinutes, "poolIdleMinutes", 1);
  if ("error" in poolIdle) return poolIdle;
  return {
    value: { ...queue ? { mode: "queue" } : { mode: "activity", idleMin: idleMin.value },
      busyTarget: busyTarget.value, poolIdleMinutes: poolIdle.value, ...common },
  };
}

/** One line describing whether the pool is open, why, and until when. */
export function describeAvailability(view: SettingsView, format: (at: number) => string): string {
  const { availability, override, nextTransition } = view;
  const source = availability.source === "override" ? "manual" : availability.source === "always" ? "no schedule" : "schedule";
  // Show the target the pool runs at after today's limits.
  const target = availability.open && view.effectiveTarget !== null ? `, ${view.effectiveTarget} runners` : "";
  const until = availability.source === "override" && override?.until ? ` until ${format(override.until)}`
    : availability.source === "schedule" && nextTransition ? ` until ${format(nextTransition.at)}` : "";
  return `${availability.open ? "Open" : "Stopped"} (${source}${target})${until}`;
}

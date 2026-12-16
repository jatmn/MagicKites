export interface WeeklySchedule {
  readonly timeZone: string;
  /** ISO weekdays, Monday = 1 and Sunday = 7. */
  readonly weekdays: readonly number[];
  readonly startMinute: number;
  readonly endMinute: number;
  readonly openingTarget: number;
}

export class ScheduleFieldError extends Error {
  constructor(
    readonly field: keyof WeeklySchedule,
    message: string,
  ) {
    super(message);
    this.name = "ScheduleFieldError";
  }
}

function isIntegerInRange(
  value: unknown,
  minimum: number,
  maximum: number,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= minimum &&
    value <= maximum
  );
}

function requiredInteger(
  value: unknown,
  field: keyof WeeklySchedule,
  minimum: number,
  maximum: number,
): number {
  if (!isIntegerInRange(value, minimum, maximum)) {
    throw new ScheduleFieldError(
      field,
      `Enter a whole number between ${minimum} and ${maximum}.`,
    );
  }
  return value;
}

const timeZonePattern = /^[a-z][a-z0-9/_+-]*$/i;
const maxCacheEntries = 256;
const canonicalTimeZones = new Map<string, string>();
const evaluatedSchedules = new Map<string, ScheduleState>();

function setBounded<K, V>(cache: Map<K, V>, key: K, value: V): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxCacheEntries) {
    cache.delete(cache.keys().next().value!);
  }
  cache.set(key, value);
}

export function parseSchedule(value: unknown): WeeklySchedule {
  const input =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  const { timeZone, weekdays } = input;
  if (typeof timeZone !== "string" || !timeZonePattern.test(timeZone)) {
    throw new ScheduleFieldError("timeZone", "Enter an IANA time zone.");
  }
  let canonicalZone = canonicalTimeZones.get(timeZone);
  if (canonicalZone !== undefined) {
    canonicalTimeZones.delete(timeZone);
    canonicalTimeZones.set(timeZone, canonicalZone);
  } else {
    try {
      canonicalZone = new Intl.DateTimeFormat("en", {
        timeZone,
      }).resolvedOptions().timeZone;
    } catch {
      throw new ScheduleFieldError("timeZone", "Enter an IANA time zone.");
    }
    setBounded(canonicalTimeZones, timeZone, canonicalZone);
  }
  if (!Array.isArray(weekdays) || weekdays.length < 1 || weekdays.length > 7) {
    throw new ScheduleFieldError(
      "weekdays",
      "Select one or more working days.",
    );
  }
  const days = Array.from(weekdays, (day) =>
    requiredInteger(day, "weekdays", 1, 7),
  );
  if (new Set(days).size !== days.length) {
    throw new ScheduleFieldError("weekdays", "Select each working day once.");
  }
  const startMinute = requiredInteger(
    input.startMinute,
    "startMinute",
    0,
    1439,
  );
  const endMinute = requiredInteger(input.endMinute, "endMinute", 0, 1439);
  if (endMinute <= startMinute) {
    throw new ScheduleFieldError(
      "endMinute",
      "The same-day end must follow the start.",
    );
  }
  return {
    timeZone: canonicalZone,
    weekdays: days.sort((left, right) => left - right),
    startMinute,
    endMinute,
    openingTarget: requiredInteger(
      input.openingTarget,
      "openingTarget",
      1,
      Number.MAX_SAFE_INTEGER,
    ),
  };
}

export interface ScheduleTransition {
  readonly kind: "open" | "close";
  /** UTC epoch milliseconds. */
  readonly at: number;
  /** Scheduled local date and kind, scoped by the caller to a pool and schedule revision. */
  readonly key: string;
}

export interface ScheduleState {
  readonly open: boolean;
  readonly openingTarget: number | null;
  readonly currentTransition: ScheduleTransition;
  readonly nextTransition: ScheduleTransition;
}

function boundary(
  date: Temporal.PlainDate,
  minute: number,
  zone: string,
  kind: ScheduleTransition["kind"],
): ScheduleTransition {
  const local = date.toPlainDateTime({
    hour: Math.floor(minute / 60),
    minute: minute % 60,
  });
  let zoned = local.toZonedDateTime(zone, {
    disambiguation: kind === "open" ? "earlier" : "later",
  });

  if (!zoned.toPlainDateTime().equals(local)) {
    // Clamp nonexistent local minutes to the first instant after the gap.
    const beforeGap = local.toZonedDateTime(zone, {
      disambiguation: "earlier",
    });
    const firstValid = beforeGap.getTimeZoneTransition("next");
    if (!firstValid)
      throw new RangeError(
        "Missing time zone transition for skipped local time.",
      );
    zoned = firstValid;
  }

  return {
    kind,
    at: zoned.epochMilliseconds,
    key: `${date.toString()}:${kind}`,
  };
}

function scheduleCacheKey(schedule: WeeklySchedule): string {
  return `${schedule.timeZone}|${schedule.weekdays.join(",")}|${schedule.startMinute}|${schedule.endMinute}|${schedule.openingTarget}`;
}

export function evaluateSchedule(
  schedule: WeeklySchedule,
  now: number,
): ScheduleState {
  const key = scheduleCacheKey(schedule);
  const cached = evaluatedSchedules.get(key);
  if (
    cached !== undefined &&
    Number.isInteger(now) &&
    now >= cached.currentTransition.at &&
    now < cached.nextTransition.at
  ) {
    evaluatedSchedules.delete(key);
    evaluatedSchedules.set(key, cached);
    return cached;
  }

  const today = Temporal.Instant.fromEpochMilliseconds(now)
    .toZonedDateTimeISO(schedule.timeZone)
    .toPlainDate();
  const windows: { open: ScheduleTransition; close: ScheduleTransition }[] = [];

  // The extra week covers an occurrence whose entire window fell in a clock gap.
  for (let offset = -14; offset <= 14; offset++) {
    const date = today.add({ days: offset });
    if (!schedule.weekdays.includes(date.dayOfWeek)) continue;
    const open = boundary(
      date,
      schedule.startMinute,
      schedule.timeZone,
      "open",
    );
    const close = boundary(
      date,
      schedule.endMinute,
      schedule.timeZone,
      "close",
    );
    if (open.at < close.at) windows.push({ open, close });
  }

  // A clock change across midnight can make adjacent windows overlap or touch in UTC.
  const transitions: ScheduleTransition[] = [];
  windows.sort((left, right) => left.open.at - right.open.at);
  for (const { open, close } of windows) {
    const previousClose = transitions.at(-1);
    if (!previousClose || open.at > previousClose.at) {
      transitions.push(open, close);
    } else if (close.at > previousClose.at) {
      transitions[transitions.length - 1] = close;
    }
  }

  const nextIndex = transitions.findIndex((transition) => transition.at > now);
  const current = transitions[nextIndex - 1];
  const next = transitions[nextIndex];
  if (!current || !next)
    throw new RangeError("No schedule transition in the surrounding weeks.");

  const open = current.kind === "open";
  const state: ScheduleState = Object.freeze({
    open,
    openingTarget: open ? schedule.openingTarget : null,
    currentTransition: Object.freeze(current),
    nextTransition: Object.freeze(next),
  });
  setBounded(evaluatedSchedules, key, state);
  return state;
}

export type ManualOverride =
  | {
      readonly kind: "open";
      readonly until: number | null;
      readonly count: number | null;
    }
  | { readonly kind: "stop"; readonly until: number | null };

export type Availability =
  | { readonly open: false; readonly source: "schedule" | "override" }
  | {
      readonly open: true;
      readonly source: "schedule" | "override" | "always";
      readonly target: number | null;
    };

export function resolveAvailability(
  schedule: ScheduleState | null,
  override: ManualOverride | null,
  now: number,
): Availability {
  if (override && (override.until === null || now < override.until)) {
    if (override.kind === "stop") return { open: false, source: "override" };
    if (
      override.count !== null &&
      !isIntegerInRange(override.count, 1, Number.MAX_SAFE_INTEGER)
    ) {
      throw new RangeError("Override count must be a positive safe integer.");
    }
    return { open: true, source: "override", target: override.count };
  }
  if (!schedule) return { open: true, source: "always", target: null };
  if (!schedule.open) return { open: false, source: "schedule" };
  return { open: true, source: "schedule", target: schedule.openingTarget };
}

export function preserveAvailabilityWhenDisabling(
  scheduleAvailability: Availability,
): ManualOverride {
  return scheduleAvailability.open
    ? { kind: "open", until: null, count: null }
    : { kind: "stop", until: null };
}

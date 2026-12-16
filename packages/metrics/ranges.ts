export const MINUTE_MS = 60_000;
export const MAX_SERIES_POINTS = 720;

const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
export const MINUTE_RETENTION_MS = 2 * DAY_MS;

type Interval = { from: number; to: number };
export type MetricsTier =
  "live" | "minute" | "five-minute" | "hourly" | "daily";

const tiers: Record<MetricsTier, { width: number; retention: number }> = {
  live: { width: 10_000, retention: 10 * MINUTE_MS },
  minute: { width: MINUTE_MS, retention: MINUTE_RETENTION_MS },
  "five-minute": { width: 5 * MINUTE_MS, retention: 35 * DAY_MS },
  hourly: { width: HOUR_MS, retention: 400 * DAY_MS },
  daily: { width: DAY_MS, retention: 5 * 366 * DAY_MS },
};

type Resolution = { bucketMilliseconds: number; readTier: MetricsTier };
export type MetricsRange = Interval & Resolution;
export type MetricsReadSpan = Interval & { readTier: MetricsTier | null };

const storedTiers = ["daily", "hourly", "five-minute", "minute"] as const;

const minute = { bucketMilliseconds: MINUTE_MS, readTier: "minute" } as const;
const fiveMinutes = {
  bucketMilliseconds: 5 * MINUTE_MS,
  readTier: "five-minute",
} as const;
const halfHour = {
  bucketMilliseconds: 30 * MINUTE_MS,
  readTier: "five-minute",
} as const;
const twoHours = {
  bucketMilliseconds: 2 * HOUR_MS,
  readTier: "hourly",
} as const;
const sixHours = {
  bucketMilliseconds: 6 * HOUR_MS,
  readTier: "hourly",
} as const;
const day = { bucketMilliseconds: DAY_MS, readTier: "daily" } as const;
const week = { bucketMilliseconds: 7 * DAY_MS, readTier: "daily" } as const;

const rolling = {
  "1m": [MINUTE_MS, minute],
  "5m": [5 * MINUTE_MS, minute],
  "10m": [10 * MINUTE_MS, minute],
  "30m": [30 * MINUTE_MS, minute],
  "1h": [HOUR_MS, minute],
  "5h": [5 * HOUR_MS, minute],
  "8h": [8 * HOUR_MS, minute],
  "12h": [12 * HOUR_MS, minute],
  "24h": [DAY_MS, fiveMinutes],
  "3d": [3 * DAY_MS, halfHour],
  "5d": [5 * DAY_MS, halfHour],
  "7d": [7 * DAY_MS, halfHour],
  "30d": [30 * DAY_MS, twoHours],
  "90d": [90 * DAY_MS, sixHours],
  "1y": [365 * DAY_MS, day],
} as const satisfies Record<string, readonly [number, Resolution]>;

const calendar = {
  today: fiveMinutes,
  "this-week": halfHour,
  "this-month": twoHours,
  "this-year": day,
} as const;

export type MetricsRangeRequest =
  | { preset: keyof typeof rolling; liveAvailable?: boolean; now: number }
  | { preset: keyof typeof calendar; timeZone: string; now: number }
  | (Interval & { now: number });

export function bucketStart(timestamp: number, width: number): number {
  return Math.floor(timestamp / width) * width;
}

export function isTimestamp(value: number): boolean {
  return (
    Number.isSafeInteger(value) && Math.abs(value) <= 8_640_000_000_000_000
  );
}

function chartPointCount({ from, to }: Interval, width: number): number {
  return Math.ceil((to - bucketStart(from, width)) / width);
}

function selectCustomRange({
  from,
  to,
  now,
}: Interval & { now: number }): MetricsRange {
  if (!isTimestamp(from) || !isTimestamp(to) || from >= to || to > now) {
    throw new RangeError("invalid custom metrics range");
  }
  const resolution = [
    minute,
    fiveMinutes,
    halfHour,
    twoHours,
    sixHours,
    day,
    week,
  ].find(
    ({ bucketMilliseconds, readTier }) =>
      from >= now - tiers[readTier].retention &&
      chartPointCount({ from, to }, bucketMilliseconds) <= MAX_SERIES_POINTS,
  );
  if (!resolution)
    throw new RangeError("metrics range exceeds history retention");
  return { from, to, ...resolution };
}

export function selectMetricsRange(request: MetricsRangeRequest): MetricsRange {
  if (!isTimestamp(request.now))
    throw new RangeError("invalid metrics current time");
  if (!("preset" in request)) return selectCustomRange(request);

  if ("timeZone" in request) {
    if (/^[+-]/.test(request.timeZone))
      throw new RangeError("use a named time zone");
    if (!Object.hasOwn(calendar, request.preset))
      throw new RangeError("unknown calendar preset");
    const local = Temporal.Instant.fromEpochMilliseconds(
      request.now,
    ).toZonedDateTimeISO(request.timeZone);
    let startDate = local.toPlainDate();
    switch (request.preset) {
      case "this-week":
        startDate = startDate.subtract({ days: startDate.dayOfWeek - 1 });
        break;
      case "this-month":
        startDate = startDate.with({ day: 1 });
        break;
      case "this-year":
        startDate = startDate.with({ month: 1, day: 1 });
        break;
    }
    return {
      from: startDate.toZonedDateTime(request.timeZone).epochMilliseconds,
      to: request.now,
      ...calendar[request.preset],
    };
  }

  if (!Object.hasOwn(rolling, request.preset))
    throw new RangeError("unknown rolling preset");
  const [duration, defaultResolution] = rolling[request.preset];
  const liveTo = bucketStart(request.now, tiers.live.width);
  const liveFrom = liveTo - duration;
  if (request.liveAvailable && liveFrom >= request.now - tiers.live.retention) {
    return {
      from: liveFrom,
      to: liveTo,
      bucketMilliseconds: tiers.live.width,
      readTier: "live",
    };
  }
  const to = bucketStart(request.now, tiers[defaultResolution.readTier].width);
  return { from: to - duration, to, ...defaultResolution };
}

/** Plan whole UTC source rows. Live spans are read from the manager's snapshot buffer. */
export function planMetricsReads(
  range: MetricsRange,
  now: number,
): MetricsReadSpan[] {
  const { from, to, readTier } = range;
  if (
    !isTimestamp(from) ||
    !isTimestamp(to) ||
    !isTimestamp(now) ||
    from > to ||
    to > now ||
    !Object.hasOwn(tiers, readTier)
  ) {
    throw new RangeError("invalid metrics read range");
  }
  const readTiers: readonly MetricsTier[] =
    readTier === "live"
      ? ["live"]
      : storedTiers.slice(storedTiers.indexOf(readTier));
  const spans: MetricsReadSpan[] = [];

  function plan(start: number, end: number, tierIndex: number): void {
    if (start >= end) return;
    const tier = readTiers[tierIndex];
    if (!tier) {
      spans.push({ from: start, to: end, readTier: null });
      return;
    }
    const { width, retention } = tiers[tier];
    const firstRow =
      Math.ceil(Math.max(start, now - retention) / width) * width;
    const endOfRows = bucketStart(end, width);
    if (firstRow >= endOfRows) {
      plan(start, end, tierIndex + 1);
      return;
    }
    plan(start, firstRow, tierIndex + 1);
    spans.push({ from: firstRow, to: endOfRows, readTier: tier });
    plan(endOfRows, end, tierIndex + 1);
  }

  plan(from, to, 0);
  return spans;
}

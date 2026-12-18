/**
 * The dashboard's one formatting module: every `Intl` number and date
 * formatter, plus the shared currency, duration, hour, count and runner-size
 * formatters. `scripts/check-web-rules.ts` rejects `Intl` formatters,
 * `toLocale*String` calls and hand-built `$` amounts anywhere else in
 * `apps/web/`.
 */

export {
  formatCores,
  formatMemoryMiB,
} from "../../packages/control/store/runner-resources.ts";

// Numbers in the viewer's locale.
export const wholeNumber = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 0,
});
export const oneDecimal = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 1,
});
export const twoDecimals = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 2,
});
export const threeDecimals = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 3,
});
export const sixDecimals = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 6,
});
export const fixedTwoDecimals = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
export const percentOneDecimal = new Intl.NumberFormat(undefined, {
  style: "percent",
  maximumFractionDigits: 1,
});

// US dollars in the viewer's locale.
export const usdCents = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 2,
});
export const usdUpToThreeDecimals = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 3,
});
export const usdUpToFourDecimals = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});

// Fixed en-US formats used by Costs and Savings.
export const enUsWholeNumber = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 0,
});
export const enUsOneDecimal = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 1,
});
export const enUsTwoDecimals = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 2,
});
export const enUsUsdCents = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const enUsUsdSubCent = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

// Dates and times in the viewer's locale and time zone.
export const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
export const preciseDateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
});
export const shortDateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "short",
  timeStyle: "medium",
});
export const timeWithSeconds = new Intl.DateTimeFormat(undefined, {
  timeStyle: "medium",
});
export const hourMinute = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});
export const chartTimeTick = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});
export const chartDayTimeTick = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
export const chartDayTick = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
});
/** The browser default for `Date#toLocaleString()`: numeric date and time. */
export const numericDateTime = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
});
/** The browser default for `Date#toLocaleTimeString()`. */
export const numericTime = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
});
export const utcMonthYear = new Intl.DateTimeFormat(undefined, {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

/** The viewer's IANA time zone. */
export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Dollars from microdollars, with sub-cent precision only for amounts under a dollar (such as rates). */
export function formatMicrodollars(amount: number): string {
  return (Math.abs(amount) < 1_000_000 ? enUsUsdSubCent : enUsUsdCents).format(
    amount / 1_000_000,
  );
}

/** Dollars from a dollar amount, formatted like `formatMicrodollars`. */
export function formatDollars(usd: number): string {
  return formatMicrodollars(Math.round(usd * 1_000_000));
}

/** A `$` amount with a fixed number of decimals and no grouping. */
export function formatUsdFixed(usd: number, digits: number): string {
  return `$${usd.toFixed(digits)}`;
}

/** Dollars from microdollars for CSV exports (six decimals, no symbol). */
export function csvDollars(microdollars: number): string;
export function csvDollars(microdollars: number | null): string | null;
export function csvDollars(microdollars: number | null): string | null {
  return microdollars === null ? null : (microdollars / 1_000_000).toFixed(6);
}

/** Hours, GB and other measured quantities for CSV exports (four decimals). */
export function csvQuantity(value: number): string {
  return value.toFixed(4);
}

export function count(value: number | null): string {
  return value === null ? "—" : wholeNumber.format(value);
}

export function cores(value: number | null): string {
  return value === null
    ? "—"
    : `${twoDecimals.format(value)} ${value === 1 ? "core" : "cores"}`;
}

export function bytes(value: number | null): string {
  if (value === null) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let scaled = value;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  return `${twoDecimals.format(scaled)} ${units[unit]}`;
}

/** CPU from millicores, as on the Savings sizing page. */
export function formatMillicores(mcpu: number): string {
  return `${Number((mcpu / 1000).toFixed(2))} ${mcpu === 1000 ? "core" : "cores"}`;
}

/** Memory from MiB in GB, as on the Savings sizing page. */
export function formatMebibytesAsGb(mib: number): string {
  return `${Number((mib / 1024).toFixed(2))} GB`;
}

/** A value against its limit, with the percentage used. */
export function formatUsage(
  value: number | null,
  limit: number | null,
  format: (n: number | null) => string,
) {
  if (limit === null) return value === null ? "—" : format(value);
  const formatted = `${value === null ? "—" : format(value)} / ${format(limit)}`;
  return value !== null && limit > 0
    ? `${formatted} (${percentOneDecimal.format(value / limit)})`
    : formatted;
}

/** A whole percentage of a limit, or a dash when either side is unknown. */
export function formatShareOfLimit(
  value: number | null,
  limit: number | null,
): string {
  if (
    value === null ||
    limit === null ||
    !Number.isFinite(value) ||
    !Number.isFinite(limit) ||
    value < 0 ||
    limit <= 0
  ) {
    return "—";
  }
  return `${Math.round((value / limit) * 100)}%`;
}

export function formatPercent(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${oneDecimal.format(value)}%`;
}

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

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 s";
  const totalSeconds = Math.floor(ms / 1_000);
  if (totalSeconds < 60) return `${totalSeconds} s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60)
    return seconds > 0
      ? `${totalMinutes} min ${seconds} s`
      : `${totalMinutes} min`;
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24)
    return minutes > 0 ? `${totalHours} h ${minutes} min` : `${totalHours} h`;
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
}

export function formatOperationDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0 s";
  if (ms < 1_000) return "<1 s";
  return formatDuration(ms);
}

export function formatDurationSeconds(
  seconds: number | null | undefined,
): string {
  if (seconds == null || !Number.isFinite(seconds)) return "—";
  if (seconds < 60) return `${oneDecimal.format(seconds)} s`;
  if (seconds < 3600) {
    const mins = Math.floor(seconds / 60);
    const secs = Math.round(seconds % 60);
    return secs === 60
      ? `${mins + 1} min`
      : secs === 0
        ? `${mins} min`
        : `${mins} min ${secs} s`;
  }
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.round((seconds % 3600) / 60);
  return mins === 60
    ? `${hrs + 1} h`
    : mins === 0
      ? `${hrs} h`
      : `${hrs} h ${mins} min`;
}

export function formatDurationPair(
  p50: number | null | undefined,
  p95: number | null | undefined,
): string | null {
  const first =
    p50 != null && Number.isFinite(p50) ? formatDurationSeconds(p50) : null;
  const second =
    p95 != null && Number.isFinite(p95) ? formatDurationSeconds(p95) : null;
  if (first === null && second === null) return null;
  return `${first ?? "—"} / ${second ?? "—"}`;
}

/** Format a duration in whole minutes concisely (e.g. "0 min", "45 min", "2 h", "2 h 15 min"). */
export function formatDurationMinutes(minutes: number): string {
  const whole = Math.max(0, Math.round(minutes));
  if (whole < 60) return `${whole} min`;
  const hours = Math.floor(whole / 60);
  const rem = whole % 60;
  return rem === 0 ? `${hours} h` : `${hours} h ${rem} min`;
}

export function formatWaitSeconds(
  seconds: number | null,
  style: "default" | "compact" = "default",
): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "—";
  const gap = style === "compact" ? "" : " ";
  const minute = style === "compact" ? "m" : "min";
  const total = Math.floor(seconds);
  if (total < 60) return total + gap + "s";
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  if (minutes < 60) {
    const value = minutes + gap + minute;
    return secs === 0 ? value : value + gap + secs + gap + "s";
  }
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  const value = hours + gap + "h";
  return mins === 0 ? value : value + gap + mins + gap + minute;
}

/** A metrics bucket width (e.g. "5 min"). */
export function formatBucket(milliseconds: number): string {
  if (milliseconds < 60_000) return `${milliseconds / 1000} s`;
  if (milliseconds < 3_600_000) return `${milliseconds / 60_000} min`;
  if (milliseconds < 86_400_000) return `${milliseconds / 3_600_000} h`;
  return `${milliseconds / 86_400_000} d`;
}

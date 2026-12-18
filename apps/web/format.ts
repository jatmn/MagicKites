/**
 * The dashboard's one formatting module: every `Intl` number and date
 * formatter, plus the shared currency, duration, hour, count and runner-size
 * formatters. `scripts/check-web-rules.ts` rejects `Intl` formatters,
 * `toLocale*String` calls and hand-built `$` amounts anywhere else in
 * `apps/web/`.
 */

import {
  canonicalRunnerSize,
  canonicalRunnerSizeLabel,
  deriveRunnerSize,
  groupRunnerSizeCounts,
  summarizeRunnerSizes,
  type RunnerResourceLimits,
} from "../../packages/control/store/runner-resources.ts";
import { runnerSizeCatalog } from "./runner-size-catalog.ts";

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
export const percentOneDecimal = new Intl.NumberFormat(undefined, {
  style: "percent",
  maximumFractionDigits: 1,
});

// Every amount is billed in US dollars, so currency is always written the
// en-US way ("$1,234.56") whatever the viewer's locale. Other numbers, dates
// and times follow the viewer's locale.
const usdAmount = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const usdPrecise = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});
const minusSign = "\u2212";

/**
 * A dollar amount with exactly two decimals ("$1,234.50"). A non-zero amount
 * under one cent shows "< $0.01" (or "−< $0.01"). Round only here, after
 * summing precise values.
 */
export function formatDollars(usd: number): string {
  if (!Number.isFinite(usd)) return "—";
  const sign = usd < 0 ? minusSign : "";
  const magnitude = Math.abs(usd);
  if (magnitude > 0 && magnitude < 0.01) return `${sign}< $0.01`;
  return sign + usdAmount.format(magnitude);
}

/** A dollar amount from microdollars, formatted like `formatDollars`. */
export function formatMicrodollars(microdollars: number): string {
  return formatDollars(microdollars / 1_000_000);
}

/**
 * A unit price ("$0.005008" per GB-hour) or an exact value behind a rounded
 * amount, with two to six decimals. Use `formatDollars` for amounts.
 */
export function formatDollarsPrecise(usd: number): string {
  if (!Number.isFinite(usd)) return "—";
  const sign = usd < 0 ? minusSign : "";
  const magnitude = Math.abs(usd);
  if (magnitude > 0 && magnitude < 0.000_001) return `${sign}< $0.000001`;
  return sign + usdPrecise.format(magnitude);
}

/** A unit price from microdollars, formatted like `formatDollarsPrecise`. */
export function formatMicrodollarsPrecise(microdollars: number): string {
  return formatDollarsPrecise(microdollars / 1_000_000);
}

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
    : `${coresValue(value)} ${value === 1 ? "core" : "cores"}`;
}

/** CPU cores without the unit, for a KPI headline whose detail names the unit. */
export function coresValue(value: number | null): string {
  return value === null ? "—" : twoDecimals.format(value);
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

/** A value against its limit with the share used ("39.9 MB / 1 GB · 4%"). */
export function formatUsage(
  value: number | null,
  limit: number | null,
  format: (n: number | null) => string,
) {
  if (limit === null) return value === null ? "—" : format(value);
  const formatted = `${value === null ? "—" : format(value)} / ${format(limit)}`;
  return value !== null && limit > 0
    ? `${formatted} · ${percentOneDecimal.format(value / limit)}`
    : formatted;
}

/** Network transfer volume (in decimal GB) with adaptive KB/MB/GB units. Never renders "0.00 GB" for nonzero traffic. */
export function formatTransferGb(egressGb: number): string {
  if (!Number.isFinite(egressGb) || egressGb <= 0) return "0 MB";
  const kb = egressGb * 1_000_000;
  if (kb < 1) return "< 1 KB";
  if (kb < 10) return `${oneDecimal.format(kb)} KB`;
  const roundedKb = Math.round(kb);
  if (roundedKb < 1_000) return `${wholeNumber.format(roundedKb)} KB`;

  const mb = egressGb * 1_000;
  if (mb < 100) {
    const roundedMb = Math.round(mb * 10) / 10;
    if (roundedMb < 100) return `${oneDecimal.format(roundedMb)} MB`;
  }
  const roundedMb = Math.round(mb);
  if (roundedMb < 1_000) return `${wholeNumber.format(roundedMb)} MB`;

  if (egressGb < 10) return `${twoDecimals.format(egressGb)} GB`;
  if (egressGb < 100) return `${oneDecimal.format(egressGb)} GB`;
  return `${wholeNumber.format(Math.round(egressGb))} GB`;
}

export function formatPercent(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${oneDecimal.format(value)}%`;
}

/**
 * The canonical runner size label for any stored label, current or legacy
 * ("Custom · 1 vCPU / 1 GiB" shows as "Custom · 1 core / 1 GB"), named after
 * the matching preset or Settings size, or a dash for a missing or "Unknown" size.
 */
export function formatDisplaySizeLabel(raw: string | null | undefined): string {
  if (!raw || !raw.trim() || raw.trim().toLowerCase() === "unknown") return "—";
  return canonicalRunnerSizeLabel(raw, runnerSizeCatalog().namedSizes);
}

/** The size descriptor for runner limits, named after the matching preset or Settings size. */
export function displayRunnerSize(limits?: RunnerResourceLimits | null) {
  return deriveRunnerSize(limits, undefined, runnerSizeCatalog().namedSizes);
}

/** The canonical key and display label for a stored size label (see `formatDisplaySizeLabel`). */
export function displaySizeKey(raw: string) {
  return canonicalRunnerSize(raw, runnerSizeCatalog().namedSizes);
}

/** Runner counts per display size; unnamed custom specs share one "Custom" entry. */
export function groupDisplaySizeCounts(
  entries: Iterable<{ label: string | null | undefined; count: number }>,
) {
  return groupRunnerSizeCounts(entries, runnerSizeCatalog().namedSizes);
}

/** Display sizes summarized as "3 × Slim, 1 × Standard". */
export function summarizeDisplaySizes(
  labels: readonly (string | null | undefined)[],
) {
  return summarizeRunnerSizes(labels, runnerSizeCatalog().namedSizes);
}

/** Hours with up to two decimals ("12.35 h"); a non-zero amount below that shows as "< 0.01 h". */
export function formatHours(hours: number): string {
  if (hours > 0 && hours < 0.005) return `< ${twoDecimals.format(0.01)} h`;
  return `${twoDecimals.format(hours)} h`;
}

/** Minutes with up to one decimal ("42.5 min"); a non-zero amount below that shows as "< 0.1 min". */
export function formatMinutes(minutes: number): string {
  if (minutes > 0 && minutes < 0.05) return `< ${oneDecimal.format(0.1)} min`;
  return `${oneDecimal.format(minutes)} min`;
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

export function formatWaitSeconds(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "—";
  const total = Math.floor(seconds);
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  if (minutes < 60)
    return secs === 0 ? `${minutes} min` : `${minutes} min ${secs} s`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return mins === 0 ? `${hours} h` : `${hours} h ${mins} min`;
}

/** A metrics bucket width (e.g. "5 min"). */
export function formatBucket(milliseconds: number): string {
  if (milliseconds < 60_000) return `${milliseconds / 1000} s`;
  if (milliseconds < 3_600_000) return `${milliseconds / 60_000} min`;
  if (milliseconds < 86_400_000) return `${milliseconds / 3_600_000} h`;
  return `${milliseconds / 86_400_000} d`;
}

/** One series value under an analytics chart's axis tooltip. */
export interface ChartTooltipRow {
  /** The series color dot (ECharts `params.marker`). */
  marker: string;
  name: string;
  value: number;
  /** Bucket bounds. */
  at: number;
  to: number;
  /** Read bounds of the stored measurement, when they differ from the bucket. */
  sourceFrom?: number | null;
  sourceTo?: number | null;
}

/**
 * An axis tooltip: each distinct time range once as a header, then one compact
 * row per series (color dot, name, value). Zero-value rows are folded into one
 * "N more at 0" line unless every row is zero. Text is ECharts rich text, so
 * braces in series names are dropped.
 */
export function formatChartTooltip(
  rows: readonly ChartTooltipRow[],
  options: {
    clock: Intl.DateTimeFormat;
    formatValue: (value: number) => string;
  },
): string {
  const groups = new Map<string, { header: string; rows: ChartTooltipRow[] }>();
  for (const row of rows) {
    const source =
      row.sourceFrom != null &&
      row.sourceTo != null &&
      (row.sourceFrom !== row.at || row.sourceTo !== row.to)
        ? ` · source ${options.clock.formatRange(row.sourceFrom, row.sourceTo)}`
        : "";
    const header = options.clock.formatRange(row.at, row.to) + source;
    const group = groups.get(header);
    if (group) group.rows.push(row);
    else groups.set(header, { header, rows: [row] });
  }
  return [...groups.values()]
    .map(({ header, rows: groupRows }) => {
      const shown = groupRows.some(({ value }) => value !== 0)
        ? groupRows.filter(({ value }) => value !== 0)
        : groupRows;
      const zero = groupRows.length - shown.length;
      return [
        header.replace(/[{}]/g, ""),
        ...shown.map(
          ({ marker, name, value }) =>
            `${marker}${name.replace(/[{}]/g, "")}  ${options.formatValue(value).replace(/[{}]/g, "")}`,
        ),
        ...(zero > 0 ? [`${zero} more at 0`] : []),
      ].join("\n");
    })
    .join("\n\n");
}

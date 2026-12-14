import type { AnalyticsResponse } from "../../packages/metrics/analytics.ts";

export function measured(report?: AnalyticsResponse) {
  return report?.current.flatMap(series => series.points.filter(p => p.value !== null && p.samples > 0)) ?? [];
}

/** Only divide observations covering the same intervals. Empty and missing are distinct. */
export function costPerPass(cost?: AnalyticsResponse, passed?: AnalyticsResponse) {
  if (!cost || !passed || cost.rateCardMissing || cost.width % passed.width !== 0 ||
      cost.from !== passed.from || cost.to !== passed.to) return null;
  const jobs = new Map(measured(passed).map(p => [p.at, p]));
  let spend = 0;
  let count = 0;
  let buckets = 0;
  for (const point of measured(cost)) {
    const end = point.to ?? point.at + cost.width;
    let cursor = point.at;
    let successes = 0;
    while (cursor < end) {
      const job = jobs.get(cursor);
      if (!job) break;
      const next = job.to ?? cursor + passed.width;
      if (next <= cursor || next > end) break;
      successes += job.value!;
      cursor = next;
    }
    if (cursor !== end) continue;
    spend += point.value!;
    count += successes;
    buckets++;
  }
  return count > 0 ? { amount: spend / count, buckets, count } : null;
}

/** The fleet request spans whole hours. Count gaps even if an interval is omitted. */
export function idleSpend(report?: AnalyticsResponse) {
  if (!report || report.rateCardMissing || report.current.length !== 1) return null;
  const points = measured(report);
  if (!points.length) return null;
  const expected = Math.ceil((report.to - report.from) / report.width);
  return { amount: points.reduce((sum, p) => sum + p.value!, 0), buckets: points.length, expected };
}

/** Use individual runners' peaks, never the peak of an entire pool. */
export function sizing(
  report: AnalyticsResponse | undefined, runners: readonly { id: string }[] | null | undefined, units: number, step: number,
) {
  if (!report || report.missingRunners || !runners) return null;
  // Fleet membership can change after the historical report was fetched.
  const measuredIds = new Set(report.current.map(series => series.id));
  if (runners.some(runner => !measuredIds.has(runner.id))) return null;
  let peak = 0;
  for (const series of report.current) {
    let buckets = 0;
    for (const point of series.points) {
      if (point.value === null || point.samples <= 0) continue;
      buckets++;
      peak = Math.max(peak, point.value);
    }
    // A sparse runner could have the highest demand. Never drop it from a pool recommendation.
    if (buckets < 6) return null;
  }
  peak *= units;
  return peak > 0 ? { peak, suggested: Math.ceil(peak * 1.25 / step) * step } : null;
}

/** Estimate short gaps between bursts. Missing observations split the history. */
export function suggestedCooldown(report?: AnalyticsResponse) {
  if (!report || report.width !== 300_000 || report.current.length !== 1) return null;
  const gaps: number[] = [];
  let lastBusy: number | undefined;
  for (const p of report.current[0]!.points) {
    if (p.value === null || !p.samples) lastBusy = undefined;
    else if (p.value > 0) {
      if (lastBusy !== undefined) {
        const minutes = (p.at - lastBusy - report.width) / 60_000;
        if (minutes > 0 && minutes <= 60) gaps.push(minutes);
      }
      lastBusy = p.at;
    }
  }
  if (gaps.length < 3) return null;
  gaps.sort((a, b) => a - b);
  const middle = Math.floor(gaps.length / 2);
  const median = gaps.length % 2 ? gaps[middle]! : (gaps[middle - 1]! + gaps[middle]!) / 2;
  return Math.min(30, Math.ceil(median + 5));
}

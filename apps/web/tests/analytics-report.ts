import type { AnalyticsResponse } from "../../../packages/metrics/analytics.ts";

/** An analytics report without data; each test names the range and series it checks. */
export const analyticsReport = (
  report: Partial<AnalyticsResponse> = {},
): AnalyticsResponse => ({
  from: 0,
  to: 0,
  width: 300_000,
  current: [],
  previous: null,
  events: [],
  moreEvents: false,
  rateCardMissing: false,
  ...report,
});

/** One series with a single-sample point per value, `width` apart from `from`. A null is a gap. */
export const analyticsSeries = (
  id: string,
  values: Array<number | null>,
  { label = id, from = 0, width = 300_000 } = {},
) => ({
  id,
  label,
  points: values.map((value, index) => ({
    at: from + index * width,
    value,
    samples: value === null ? 0 : 1,
  })),
});

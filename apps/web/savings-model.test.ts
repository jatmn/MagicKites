import { expect, test } from "bun:test";
import type { AnalyticsResponse } from "../../packages/metrics/analytics.ts";
import { costPerPass, idleSpend, sizing, suggestedCooldown } from "./savings-model.ts";

function series(width: number, values: (number | null)[]): AnalyticsResponse {
  return {
    from: 0, to: width * values.length, width, rateCardMissing: false, previous: null, events: [], moreEvents: false,
    current: [{ id: "*", label: "Fleet", points: values.map((value, i) => ({
      value, at: width * i, to: width * (i + 1), samples: value === null ? 0 : 1,
    })) }],
  };
}

test("match whole hourly price buckets to both half-hour job counts and keep zero distinct from unknown", () => {
  expect(costPerPass(series(60, [9, 12]), series(30, [2, 1, null, 6]))).toEqual({ amount: 3, buckets: 1, count: 3 });
  expect(costPerPass(series(60, [9]), series(30, [0, 0]))).toBeNull();
  expect(idleSpend(series(60, [null]))).toBeNull();
  expect(idleSpend(series(60, [0]))?.amount).toBe(0);
  expect(sizing(series(60, [1, 1, 1, 1, 1, 2]), 1024, 64)?.suggested).toBe(2560);
});

test("a cooldown recommendation requires several observed gaps and never bridges missing activity", () => {
  expect(suggestedCooldown(series(300_000, [1, 0, 1, 0, 1, null, 1]))).toBeNull();
  expect(suggestedCooldown(series(300_000, [1, 0, 1, 0, 1, 0, 0, 1]))).toBe(10);
});

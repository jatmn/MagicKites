import { expect, test } from "bun:test";
import type { AnalyticsResponse } from "../../packages/metrics/analytics.ts";
import { costPerPass, idleSpend, sizing, suggestedCooldown } from "./savings-model.ts";
import { activeRateCard } from "./usage-model.ts";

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
});

test("idle coverage counts measured zeroes and leaves missing hours out of the estimate", () => {
  const idle = series(60, [2, null, 0, 3]);
  expect(idleSpend(idle)).toEqual({ amount: 5, buckets: 3, expected: 4 });
  idle.current[0]!.points.splice(1, 1);
  expect(idleSpend(idle)).toEqual({ amount: 5, buckets: 3, expected: 4 });
  expect(idleSpend({ ...idle, rateCardMissing: true })).toBeNull();
});

test("sizing requires six measured intervals per runner and a positive peak", () => {
  const runners = [{ id: "*" }];
  expect(sizing(series(60, [0, 0, 0, 0, 0, 0]), runners, 1024, 64)).toBeNull();
  const pool = series(60, [1, 1, 1, 1, 1, 2]);
  expect(sizing(pool, runners, 1024, 64)?.suggested).toBe(2560);
  expect(sizing(pool, null, 1024, 64)).toBeNull();
  expect(sizing({ ...pool, missingRunners: true }, runners, 1024, 64)).toBeNull();
  runners.push({ id: "second" });
  expect(sizing(pool, runners, 1024, 64)).toBeNull();
  const sparse = series(60, [1, 1, 1, 1, 3, null]);
  expect(sizing(sparse, [{ id: "*" }], 1024, 64)).toBeNull();
  pool.current.push({ ...sparse.current[0]!, id: "second" });
  expect(sizing(pool, runners, 1024, 64)).toBeNull();
  const last = pool.current[1]!.points[5]!;
  last.value = 1;
  expect(sizing(pool, runners, 1024, 64)).toBeNull();
  last.samples = 1;
  expect(sizing(pool, runners, 1024, 64)).toEqual({ peak: 3072, suggested: 3840 });
});

test("the rate comparison uses the current saved rate, including free egress", () => {
  const cards = [{ effectiveFrom: 10, egressGb: 0 }, { effectiveFrom: 20, egressGb: 25_000 }];
  expect(activeRateCard(cards, 9)).toBeUndefined();
  expect(activeRateCard(cards, 19)?.egressGb).toBe(0);
  expect(activeRateCard(cards, 20)?.egressGb).toBe(25_000);
});

test("a cooldown recommendation requires several observed gaps and never bridges missing activity", () => {
  expect(suggestedCooldown(series(300_000, [1, 0, 1, 0, 1, null, 1]))).toBeNull();
  expect(suggestedCooldown(series(300_000, [1, 0, 1, 0, 1, 0, 0, 1]))).toBe(10);
  // Gaps of 5, 5, 10 and 10 minutes give 7.5 + 5, rounded up for a whole-minute policy.
  expect(suggestedCooldown(series(300_000, [1, 0, 1, 0, 1, 0, 0, 1, 0, 0, 1]))).toBe(13);
});

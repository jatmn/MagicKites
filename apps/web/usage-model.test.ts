import { expect, test } from "bun:test";
import {
  describeActivity,
  matchesActivityFilter,
  type ActivityView,
} from "./activity-model.ts";
import {
  activeRateCard,
  bunnyDefaultRateCardFallback,
  describePricingSource,
  formatSpendAxisTick,
  gbHourToRamBlock,
  parseDollars,
  minimumProjectionCoverage,
  projectMonth,
  ramBlockToGbHour,
  spendAxisTicks,
} from "./usage-model.ts";
import { formatMicrodollarsPrecise } from "./format.ts";

test("describePricingSource labels Bunny standard, custom, mixed, and unpriced periods clearly", () => {
  expect(describePricingSource("default", false)).toBe(
    "Priced with Bunny standard prices",
  );
  expect(describePricingSource("custom", true)).toBe(
    "Priced with custom prices",
  );
  expect(describePricingSource("mixed", true)).toBe(
    "Priced with Bunny standard & custom prices",
  );
  expect(describePricingSource("none", false)).toBe("No price set");
  expect(describePricingSource(undefined, false)).toBe(
    "Priced with Bunny standard prices",
  );
  expect(describePricingSource(undefined, true)).toBe(
    "Priced with custom prices",
  );
});

test("bunnyDefaultRateCardFallback matches published Bunny USD rates and formats cleanly", () => {
  expect(bunnyDefaultRateCardFallback).toMatchObject({
    id: "bunny-default",
    name: "Bunny default",
    effectiveFrom: 0,
    cpuCoreHour: 20_000,
    ramBlockHour: 313,
    egressGb: 10_000,
    source: "https://bunny.net/docs/magic-containers/pricing",
  });
  expect(
    formatMicrodollarsPrecise(bunnyDefaultRateCardFallback.cpuCoreHour),
  ).toBe("$0.02");
  expect(
    formatMicrodollarsPrecise(bunnyDefaultRateCardFallback.ramBlockHour),
  ).toBe("$0.000313");
  expect(formatMicrodollarsPrecise(bunnyDefaultRateCardFallback.egressGb)).toBe(
    "$0.01",
  );
  expect(parseDollars("0.02")).toBe(20_000);
  expect(parseDollars("0.000313")).toBe(313);
  expect(parseDollars("0.01")).toBe(10_000);
  expect(ramBlockToGbHour(313)).toBe(5_000);
  expect(ramBlockToGbHour(400)).toBe(6_400);
  expect(gbHourToRamBlock(5_000)).toBe(313);
  expect(activeRateCard([], 1_000)).toBeUndefined();
});

test("custom price and Bunny standard price update audit events appear in settings and budget activity with readable wording", () => {
  const cases: Array<[string, string, string]> = [
    [
      "rate-card-added",
      "github:42",
      "Custom Bunny prices added for the fleet by GitHub user 42.",
    ],
    [
      "rate-card-replaced",
      "github:42",
      "Custom Bunny prices changed for the fleet by GitHub user 42.",
    ],
    [
      "rate-card-retired",
      "github:42",
      "Custom Bunny prices removed for the fleet by GitHub user 42.",
    ],
    [
      "default-rate-card-updated",
      "system:manager",
      "Bunny standard prices updated for the fleet by MagicKites.",
    ],
  ];
  for (const [action, actor, expected] of cases) {
    const entry: ActivityView = {
      at: 1_800_000_000_000,
      kind: "budget",
      poolId: null,
      actor,
      action,
    };
    expect(describeActivity(entry)).toBe(expected);
    expect(matchesActivityFilter(entry, "settings")).toBe(true);
    expect(matchesActivityFilter(entry, "budget")).toBe(true);
  }
});

test("projectMonth falls back to the measured daily pace with its coverage when gaps block the forecast", () => {
  const day = 86_400_000;
  const start = Date.UTC(2026, 10, 1);
  const end = Date.UTC(2026, 11, 1);
  const through = start + 10 * day + 3 * 3_600_000;
  const days = Array.from({ length: 10 }, (_, index) => ({
    dayStart: start + index * day,
    cost: { total: 2_000_000 },
    pricedMinutes: { any: 60 },
    unpricedPodMinutes: 0,
  }));
  const data = {
    period: { end },
    estimate: {
      through,
      totals: {
        cost: { total: 21_000_000 },
        expectedPodMinutes: 1_000,
        completePodMinutes: 860,
      },
      days,
      forecast: null,
      forecastUnavailable: "insufficient-coverage" as const,
    },
  };
  // $21 so far plus $2/day for the remaining 19.875 days.
  expect(projectMonth(data)).toEqual({
    kind: "measured-pace",
    microdollars: 60_750_000,
    coverage: 86,
  });
  expect(
    projectMonth({
      ...data,
      estimate: {
        ...data.estimate,
        forecast: { monthEndMicrodollars: 70_000_000, lookbackDays: 7 },
        forecastUnavailable: null,
      },
    }),
  ).toEqual({ kind: "forecast", microdollars: 70_000_000, lookbackDays: 7 });
  for (const reason of ["too-early", "unpriced"] as const)
    expect(
      projectMonth({
        ...data,
        estimate: { ...data.estimate, forecastUnavailable: reason },
      }),
    ).toEqual({ kind: "unavailable", reason, coverage: 86 });
  // Only today has measurements: no complete day sets a pace.
  expect(
    projectMonth({
      ...data,
      estimate: {
        ...data.estimate,
        days: [
          {
            dayStart: start + 10 * day,
            cost: { total: 2_000_000 },
            pricedMinutes: { any: 60 },
            unpricedPodMinutes: 0,
          },
        ],
      },
    }),
  ).toEqual({ kind: "unavailable", reason: "no-day", coverage: 86 });
});

test("projectMonth needs at least 75% measured before projecting a pace past measurement gaps", () => {
  const day = 86_400_000;
  const start = Date.UTC(2026, 10, 1);
  const withCoverage = (completePodMinutes: number) =>
    projectMonth({
      period: { end: Date.UTC(2026, 11, 1) },
      estimate: {
        through: start + 10 * day,
        totals: {
          cost: { total: 20_000_000 },
          expectedPodMinutes: 1_000,
          completePodMinutes,
        },
        days: Array.from({ length: 10 }, (_, index) => ({
          dayStart: start + index * day,
          cost: { total: 2_000_000 },
        })),
        forecast: null,
        forecastUnavailable: "insufficient-coverage",
      },
    });
  expect(minimumProjectionCoverage).toBe(75);
  // Exactly 75% measured still projects $20 + $2/day for the remaining 20 days.
  expect(withCoverage(750)).toEqual({
    kind: "measured-pace",
    microdollars: 60_000_000,
    coverage: 75,
  });
  // 74.9% rounds down to 74%, just below the threshold.
  expect(withCoverage(749)).toEqual({
    kind: "unavailable",
    reason: "insufficient-coverage",
    coverage: 74,
  });
  expect(withCoverage(0)).toEqual({
    kind: "unavailable",
    reason: "insufficient-coverage",
    coverage: 0,
  });
});

test("daily spending axis ticks start at zero and end on a round amount at or above the peak", () => {
  expect(spendAxisTicks(2_400_000)).toEqual([
    0, 1_000_000, 2_000_000, 3_000_000,
  ]);
  expect(spendAxisTicks(7_300_000)).toEqual([
    0, 2_000_000, 4_000_000, 6_000_000, 8_000_000,
  ]);
  // Below a cent the scale still spans one cent in readable steps.
  expect(spendAxisTicks(0)).toEqual([0, 2_500, 5_000, 7_500, 10_000]);
  expect(formatSpendAxisTick(2_000_000, 3_000_000)).toBe("$2.00");
  expect(formatSpendAxisTick(7_500, 10_000)).toBe("$0.0075");
});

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
  gbHourToRamBlock,
  parseDollars,
  ramBlockToGbHour,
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

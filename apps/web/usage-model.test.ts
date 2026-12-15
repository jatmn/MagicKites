import { expect, test } from "bun:test";
import { describeActivity, matchesActivityFilter, type ActivityView } from "./activity-model.ts";
import {
  activeRateCard, bunnyDefaultRateCardFallback, describePricingSource, formatMicrodollars, parseDollars,
} from "./usage-model.ts";

test("describePricingSource labels Bunny default, custom, mixed, and unpriced periods clearly", () => {
  expect(describePricingSource("default", false)).toBe("Priced with Bunny default rates");
  expect(describePricingSource("custom", true)).toBe("Priced with custom rate card");
  expect(describePricingSource("mixed", true)).toBe("Priced with Bunny default & custom rate card");
  expect(describePricingSource("none", false)).toBe("Not priced");
  expect(describePricingSource(undefined, false)).toBe("Priced with Bunny default rates");
  expect(describePricingSource(undefined, true)).toBe("Priced with custom rate card");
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
  expect(formatMicrodollars(bunnyDefaultRateCardFallback.cpuCoreHour)).toBe("$0.02");
  expect(formatMicrodollars(bunnyDefaultRateCardFallback.ramBlockHour)).toBe("$0.000313");
  expect(formatMicrodollars(bunnyDefaultRateCardFallback.egressGb)).toBe("$0.01");
  expect(parseDollars("0.02")).toBe(20_000);
  expect(parseDollars("0.000313")).toBe(313);
  expect(parseDollars("0.01")).toBe(10_000);
  expect(activeRateCard([], 1_000)).toBeUndefined();
});

test("rate-card and built-in default update audit events appear in settings and budget activity with readable wording", () => {
  const cases: Array<[string, string, string]> = [
    ["rate-card-added", "github:42", "Custom rate card added for the fleet by GitHub user 42."],
    ["rate-card-replaced", "github:42", "Custom rate card replaced for the fleet by GitHub user 42."],
    ["rate-card-retired", "github:42", "Custom rate card retired for the fleet by GitHub user 42."],
    ["default-rate-card-updated", "system:manager", "Bunny default rate card updated for the fleet by manager."],
  ];
  for (const [action, actor, expected] of cases) {
    const entry: ActivityView = { at: 1_800_000_000_000, kind: "budget", poolId: null, actor, action };
    expect(describeActivity(entry)).toBe(expected);
    expect(matchesActivityFilter(entry, "settings")).toBe(true);
    expect(matchesActivityFilter(entry, "budget")).toBe(true);
  }
});

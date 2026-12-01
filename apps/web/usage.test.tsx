import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { UsageTotals } from "../../packages/control/budget/usage.ts";
import { UsageTable } from "./usage.tsx";

const unpriced: UsageTotals = {
  coreHours: 1.5, ramBlockHours: 48, ramGbHours: 3, egressGb: 0.2, runnerHours: 2,
  expectedPodMinutes: 120, completePodMinutes: 120, unpricedPodMinutes: 120,
  pricedMinutes: { any: 0, cpu: 0, ram: 0, egress: 0 }, cost: { cpu: 0, ram: 0, egress: 0, total: 0 },
};
const priced: UsageTotals = {
  ...unpriced, unpricedPodMinutes: 0,
  pricedMinutes: { any: 120, cpu: 120, ram: 120, egress: 120 }, cost: { cpu: 30_000, ram: 24_000, egress: 2_000, total: 56_000 },
};
const sum = (first: UsageTotals, second: UsageTotals): UsageTotals => ({
  ...first,
  runnerHours: first.runnerHours + second.runnerHours,
  expectedPodMinutes: first.expectedPodMinutes + second.expectedPodMinutes,
  unpricedPodMinutes: first.unpricedPodMinutes + second.unpricedPodMinutes,
  pricedMinutes: { any: 120, cpu: 120, ram: 120, egress: 120 },
  cost: priced.cost,
});
const estimate = (pools: Array<{ poolId: string } & UsageTotals>, totals: UsageTotals) =>
  ({ pools, totals } as Parameters<typeof UsageTable>[0]["estimate"]);

test("usage without a rate card says so once instead of filling cost cells with dashes", () => {
  const html = renderToStaticMarkup(<UsageTable estimate={estimate([{ poolId: "pool-a", ...unpriced }], unpriced)} />);
  expect(html).not.toContain(">Total</th>");
  expect(html).not.toContain("—");
  expect(html.match(/no rate card covers this usage/g)).toHaveLength(1);
});

test("an unpriced pool beside a priced one gets one note in its row", () => {
  const html = renderToStaticMarkup(<UsageTable estimate={estimate(
    [{ poolId: "pool-a", ...priced }, { poolId: "pool-b", ...unpriced }], sum(priced, unpriced))} />);
  expect(html).toContain(">Total</th>");
  expect(html).toContain('<td colSpan="4" class="table-note">Not priced</td>');
  expect(html).not.toContain("—");
  expect(html).toContain("2 runner-hours had no rate card and are not priced.");
});

test("runners without measurements aren't reported as missing a rate card", () => {
  const unmeasured = { ...unpriced, completePodMinutes: 0, unpricedPodMinutes: 0 };
  const html = renderToStaticMarkup(<UsageTable estimate={estimate([{ poolId: "pool-a", ...unmeasured }], unmeasured)} />);
  expect(html).toContain("these runners have no measurements to price yet");
  expect(html).not.toContain("no rate card");
});

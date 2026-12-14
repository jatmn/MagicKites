/** Usage figures for display. Amounts arrive as integer USD microdollars. */

/** Usage returns installation rates in ascending effective order, including future changes. */
export function activeRateCard<T extends { effectiveFrom: number }>(cards: readonly T[], now: number) {
  return cards.findLast(card => card.effectiveFrom <= now);
}

/** Public comparison only. Saved rates apply installation-wide and have no regional breakdown. */
export const regionalEgress = {
  source: "https://bunny.net/docs/magic-containers/pricing",
  checked: "2026-12-14",
  microdollarsPerGb: {
    "Europe and North America": 10_000,
    "Asia and Oceania": 30_000,
    "South America": 45_000,
    "Middle East and Africa": 60_000,
  },
} as const;

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const smallUsd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6 });

/** Dollars from microdollars, with sub-cent precision only for amounts under a dollar (such as rates). */
export function formatMicrodollars(amount: number): string {
  return (Math.abs(amount) < 1_000_000 ? smallUsd : usd).format(amount / 1_000_000);
}

/** Microdollars from a dollar amount typed into a form, or null when it isn't one. */
export function parseDollars(text: string): number | null {
  const match = /^\s*\$?(\d{1,9})(?:\.(\d{1,6}))?\s*$/.exec(text);
  if (!match) return null;
  return Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0"));
}

/** The share of expected pod-minutes that was measured, as a whole percent, or null when nothing ran. */
export function coveragePercent(totals: { expectedPodMinutes: number; completePodMinutes: number }): number | null {
  if (totals.expectedPodMinutes === 0) return null;
  return Math.floor(totals.completePodMinutes / totals.expectedPodMinutes * 100);
}

export function describeForecast(estimate: {
  forecast: { monthEndMicrodollars: number; lookbackDays: number } | null;
  forecastUnavailable: "too-early" | "insufficient-coverage" | "unpriced" | null;
}): string {
  if (estimate.forecast) {
    const { monthEndMicrodollars, lookbackDays } = estimate.forecast;
    return `${formatMicrodollars(monthEndMicrodollars)} by month end, if the last ${lookbackDays} complete day${lookbackDays === 1 ? "" : "s"} continue`;
  }
  switch (estimate.forecastUnavailable) {
    case "too-early": return "No forecast until a full day of this month is measured";
    case "unpriced": return "No forecast: some recent usage has no rate card";
    default: return "No forecast: recent days have too many measurement gaps";
  }
}

/** The current and previous twelve UTC months as `YYYY-MM`, newest first. */
export function recentMonths(now: number): string[] {
  const date = new Date(now);
  return Array.from({ length: 13 }, (_, back) => {
    const month = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - back, 1));
    return `${month.getUTCFullYear()}-${String(month.getUTCMonth() + 1).padStart(2, "0")}`;
  });
}

export interface BudgetView {
  scope: { kind: "fleet" } | { kind: "pool"; poolId: string };
  policy: { revision: number; mode: "warn" | "block" | "shutdown"; limitMicrodollars: number | null; reserveMicrodollars: number; warningMicrodollars: number | null; runnerAllowanceMicrodollars: number };
  hold: { mode: "block" | "shutdown"; latchedAtMs: number; reason: "zero-limit" | "exhausted"; spendMicrodollars: number | null } | null;
  /** The fleet's per-runner allowance, which every create reserves. */
  effectiveAllowanceMicrodollars: number;
  holdGeneration: number;
  usage: { spendMicrodollars: number; coveredThroughMs: number; complete: boolean; source: string } | null;
  usageStatus: "fresh" | "stale" | "missing" | "incomplete" | "wrong-period" | "unverified";
  warning: boolean;
  headroomMicrodollars: number | null;
  exhausted: boolean;
}

const usageStatusText: Record<BudgetView["usageStatus"], string> = {
  fresh: "usage is current",
  stale: "usage is out of date",
  missing: "no usage measured yet",
  incomplete: "usage has gaps",
  "wrong-period": "usage is from another month",
  unverified: "the estimate isn't verified in the pilot yet",
};

/** One line on where a budget stands and what it is doing to its runners. */
export function describeBudgetStanding(budget: BudgetView): string {
  const spent = budget.usage ? formatMicrodollars(budget.usage.spendMicrodollars) : "unknown";
  const limit = budget.policy.limitMicrodollars === null ? "no limit" : formatMicrodollars(budget.policy.limitMicrodollars);
  // A latched hold stays in force whatever the policy now says, until an Admin releases it.
  if (budget.hold) {
    return budget.hold.mode === "shutdown"
      ? `Shutdown hold since ${new Date(budget.hold.latchedAtMs).toISOString().slice(0, 16).replace("T", " ")} UTC: draining runners to zero. Spent ${spent} of ${limit}.`
      : `Hold since ${new Date(budget.hold.latchedAtMs).toISOString().slice(0, 16).replace("T", " ")} UTC: no new runners; running ones keep working. Spent ${spent} of ${limit}.`;
  }
  if (budget.policy.limitMicrodollars === null) return "No limit set.";
  if (budget.exhausted) return `Spent ${spent} of ${limit}: exhausted; the next pass applies ${budget.policy.mode === "warn" ? "a warning" : "a hold"}.`;
  const enforcing = budget.policy.mode !== "warn";
  if (enforcing && budget.usageStatus !== "fresh") return `Spent ${spent} of ${limit}. New runners wait: ${usageStatusText[budget.usageStatus]}.`;
  const headroom = budget.headroomMicrodollars === null ? "" : ` · ${formatMicrodollars(budget.headroomMicrodollars)} left for new runners`;
  // Without an allowance nothing is reserved, so several runners can start before usage measures them.
  const unreserved = enforcing && budget.effectiveAllowanceMicrodollars === 0 ? " No per-runner reservation is set, so runners started before the next measurement aren't counted yet." : "";
  return `Spent ${spent} of ${limit}${budget.warning ? " · past its warning" : ""}${headroom}.${unreserved}`;
}

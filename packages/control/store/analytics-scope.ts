import type {
  AnalyticsDimension,
  AnalyticsFilter,
  AnalyticsFilters,
} from "../../metrics/analytics.ts";
import type { PoolSelection } from "./contracts.ts";

export interface AnalyticsSelection {
  pools: PoolSelection;
  filters: AnalyticsFilters;
  group: AnalyticsDimension;
}

type Dimensions = Partial<Record<AnalyticsFilter, string>> & { pool: string };
export const releaseValue = "coalesce(r.release_version, r.release_digest)";
export const sizeValue = "coalesce(r.size_label, 'Unknown')";

export function analyticFilter(
  selection: AnalyticsSelection,
  columns: Dimensions,
) {
  const args: Record<string, unknown> = {
    $all: selection.pools === "*" ? 1 : 0,
    $pools: JSON.stringify(selection.pools === "*" ? [] : selection.pools),
  };
  const predicates = [
    `($all = 1 OR ${columns.pool} IN (SELECT value FROM json_each($pools)))`,
  ];
  for (const [filter, value] of Object.entries(selection.filters) as [
    AnalyticsFilter,
    string,
  ][]) {
    const column = columns[filter];
    if (column) {
      predicates.push(`${column} = $${filter}`);
      args[`$${filter}`] = value;
    } else {
      predicates.push("0");
    }
  }
  return { sql: predicates.join(" AND "), args };
}

export function analyticGroup(
  selection: AnalyticsSelection,
  columns: Dimensions,
): string {
  return selection.group === "fleet"
    ? "'*'"
    : (columns[selection.group] ?? "NULL");
}

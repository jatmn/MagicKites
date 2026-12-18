import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  AnalyticsDashboardResponse,
  AnalyticsResponse,
} from "../../packages/metrics/analytics.ts";
import type { FleetResponse } from "./fleet-model.ts";
import { FleetTotals } from "./fleet-view.tsx";
import { AnalyticsDashboard } from "./history.tsx";
import { sumMeasuredPoints } from "./analytics-model.ts";
import { NetworkTrafficCard, trafficRows } from "./network-traffic.tsx";
import { queries } from "./queries.ts";

afterEach(() => {
  queries.clear();
});

function visibleText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function outbound(values: Array<number | null>): AnalyticsResponse {
  return {
    from: 0,
    to: values.length * 60_000,
    width: 60_000,
    current: [
      {
        id: "fleet",
        label: "Fleet",
        points: values.map((value, index) => ({
          at: index * 60_000,
          value,
          samples: value === null ? 0 : 1,
        })),
      },
    ],
    previous: null,
    events: [],
    moreEvents: false,
    rateCardMissing: false,
  };
}

function dashboard(
  reports: AnalyticsDashboardResponse["reports"],
): AnalyticsDashboardResponse {
  return { reports, seriesLimited: [], events: [], moreEvents: false };
}

function reasons(outboundGb: number | null | undefined, failed = false) {
  return renderToStaticMarkup(
    <NetworkTrafficCard outboundGb={outboundGb} failed={failed} />,
  );
}

function renderOverview() {
  return renderToStaticMarkup(
    <AnalyticsDashboard pools={[]} active canSeeCost={false} />,
  );
}

const totals: FleetResponse["totals"] = {
  desiredRunners: 1,
  inFlightRunners: 1,
  observedRunners: 1,
  activeRunners: 1,
  observedPools: 1,
  totalPools: 1,
  readyPods: 1,
  connectedAgents: 1,
  busyAgents: 0,
  idleAgents: 1,
  pausedAgents: 0,
  startingRunners: 0,
  drainingRunners: 0,
  unregisteredPods: 0,
  totalRestarts: 0,
  cpuCores: 0.5,
  cpuLimitCores: 8,
  cpuUtilizationRatio: 0.5 / 8,
  ramBytes: 2 ** 30,
  ramLimitBytes: 32 * 2 ** 30,
  ramUtilizationRatio: 1 / 32,
  egressBytesPerSecond: 0,
};

test("traffic rows split outbound into billable and non-billable and keep unreported inbound volume unavailable", () => {
  const [sent, received] = trafficRows(1.25);
  expect(sent?.direction).toBe("Sent out (outbound)");
  expect(sent?.billable).toBe("1.25 GB");
  expect(sent?.total).toBe("1.25 GB");
  expect(received?.direction).toBe("Received (inbound)");

  const html = renderToStaticMarkup(
    <NetworkTrafficCard outboundGb={0.0125} period="24 h" />,
  );
  const text = visibleText(html);
  expect(text).toContain("Network traffic (24 h)");
  expect(text).toContain(
    "Direction Billable Non-billable Total Sent out (outbound) 12.5 MB 0 MB 12.5 MB Received (inbound) 0 MB — —",
  );
  expect(html).toContain(
    'aria-label="Runner apps have no CDN endpoint, so Bunny bills all data they send out."',
  );
  expect(html).toContain(
    'aria-label="Runner apps have no public endpoints, and Bunny doesn&#x27;t bill data received, so none of it is billable."',
  );
  expect(html).toContain(
    'aria-label="Bunny measures only the data runners send out, and bills it except traffic through its CDN. Data runners receive isn&#x27;t measured or billed."',
  );
  expect(
    html.match(/aria-label="Bunny doesn&#x27;t report data received"/g),
  ).toHaveLength(2);
  // The inbound note is fine print under the table with an inline pricing link, not a notice block.
  expect(html).not.toContain('data-slot="empty-state"');
  expect(html).not.toContain('data-slot="button"');
  expect(html).toMatch(
    /<\/table><\/div><p data-slot="data-table-footnote" class="[^"]*text-\[length:var\(--text-xs\)\][^"]*">Data received isn’t reported by Bunny\. It is never billed\. <a href="https:\/\/bunny\.net\/docs\/magic-containers\/pricing" target="_blank" rel="noopener noreferrer">Bunny pricing<\/a><\/p>/,
  );

  // Without a reading every outbound cell, including non-billable, shows the same reason instead of a zero.
  for (const [missing, reason] of [
    [reasons(undefined), "Loading traffic readings"],
    [reasons(null), "No Bunny traffic readings in this period"],
    [reasons(3, true), "Couldn’t load traffic readings"],
  ] as const) {
    expect(visibleText(missing)).toContain(
      "Sent out (outbound) — — — Received (inbound) 0 MB — —",
    );
    expect(
      missing.match(new RegExp(`aria-label="${reason}"`, "g")),
    ).toHaveLength(3);
  }
  expect(visibleText(reasons(null))).toMatch(
    /^Network traffic Network traffic by direction/,
  );
});

test("Fleet overview totals outbound traffic over the selected period", () => {
  queries.setQueryData(
    [
      "manager-history",
      "/v1/analytics?range=7d&metrics=running,jobs,cpuCores,ramBytes,outboundBytes&group=fleet",
    ],
    dashboard({ outboundBytes: outbound([0.5, null, 0.75]) }),
  );
  const text = visibleText(
    renderToStaticMarkup(
      <FleetTotals values={totals} period="7d" onPeriodChange={() => {}} />,
    ),
  );
  expect(text).toContain("Network traffic (7 d)");
  // One bucket had no reading, so the measured total is marked partial.
  expect(text).toContain(
    "Sent out (outbound) 1.25 GB (partial) 0 MB 1.25 GB (partial)",
  );
  expect(text).toContain("Received (inbound) 0 MB — —");
  expect(text).toContain(
    "Data received isn’t reported by Bunny. It is never billed. Bunny pricing",
  );
});

test("measured totals are partial only when a bucket in the period has no reading", () => {
  expect(sumMeasuredPoints(outbound([0.5, null, 0.75]))).toEqual({
    total: 1.25,
    partial: true,
  });
  expect(sumMeasuredPoints(outbound([0.5, 0.75]))).toEqual({
    total: 1.25,
    partial: false,
  });
  expect(sumMeasuredPoints(outbound([null, null]))).toEqual({
    total: null,
    partial: false,
  });
  expect(sumMeasuredPoints(undefined)).toEqual({ total: null, partial: false });
  const html = renderToStaticMarkup(
    <NetworkTrafficCard outboundGb={1.25} partial />,
  );
  expect(html.match(/1\.25 GB \(partial\)/g)).toHaveLength(2);
  expect(
    html.match(
      /aria-label="Some periods have no Bunny traffic readings, so this total may be low\."/g,
    ),
  ).toHaveLength(2);
});

test("Analytics overview requests outbound traffic and shows the billable split", () => {
  expect(visibleText(renderOverview())).toContain(
    "Sent out (outbound) — — — Received (inbound) 0 MB — —",
  );
  const series = queries
    .getQueryCache()
    .getAll()
    .find(({ queryKey }) => {
      const path = queryKey[1];
      return (
        typeof path === "string" &&
        new URLSearchParams(path.split("?")[1])
          .get("metrics")
          ?.split(",")
          .includes("outboundBytes")
      );
    });
  if (!series) throw new Error("Expected the overview analytics query");
  queries.setQueryData(
    series.queryKey,
    dashboard({ outboundBytes: outbound([2, 0.5]) }),
  );
  const overview = renderOverview();
  expect(visibleText(overview)).toContain(
    "Sent out (outbound) 2.5 GB 0 MB 2.5 GB Received (inbound) 0 MB — — Data received isn’t reported by Bunny. It is never billed. Bunny pricing",
  );
  expect(overview).toContain('data-slot="data-table-footnote"');
});

import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ApiUsageReport } from "../../packages/control/store/api-usage.ts";
import { safeAlertLink } from "./activity-model.ts";
import { parseDashboardRoute } from "./dashboard-navigation.ts";
import { ApiReport } from "./api-usage.tsx";
import { shows } from "./tests/markup.ts";

const graphql = { provider: "Buildkite", api: "GraphQL" } as const;
const agentRest = { provider: "Buildkite", api: "REST" } as const;
const bunny = { provider: "Bunny", api: "REST" } as const;

type Quota = ApiUsageReport["quotas"][number];
type Bucket = ApiUsageReport["buckets"][number];
const quota = (
  fields: Pick<Quota, "provider" | "api" | "scope" | "observedAt"> &
    Partial<Quota>,
): Quota => ({
  limit: null,
  remaining: null,
  resetAt: null,
  complexity: null,
  ...fields,
});
const bucket = (
  fields: Pick<Bucket, "provider" | "api" | "purpose" | "requests"> &
    Partial<Bucket>,
): Bucket => ({ at: 0, limited: 0, errors: 0, ...fields });
const render = (to: number, rows: Partial<ApiUsageReport>) =>
  renderToStaticMarkup(
    <ApiReport
      data={{
        from: 0,
        to,
        width: 60_000,
        quotas: [],
        buckets: [],
        errorCauses: [],
        ...rows,
      }}
    />,
  );
test("API usage links to Settings and shows quota headroom, missing headers, combined purposes and failures with their causes", () => {
  const link = safeAlertLink(
    {
      kind: "api-rate-limit",
      severity: "warning",
      message: "Limited",
      link: "#/settings/api-usage",
    },
    {
      githubUserId: 100,
      role: "admin",
      pools: "*",
      csrfToken: "t",
      capabilities: { pool: [], installation: [] },
    },
  );
  expect(link?.label).toContain("API usage");
  expect(parseDashboardRoute(link!.href)).toEqual({
    section: "settings",
    page: "api-usage",
  });
  const html = render(119_000, {
    quotas: [
      quota({
        ...graphql,
        scope: "organization",
        observedAt: 1_000,
        limit: 100,
        remaining: 20,
        resetAt: 301_000,
      }),
      quota({ ...graphql, scope: "query", observedAt: 1_000, complexity: 42 }),
    ],
    buckets: [
      bucket({ ...graphql, purpose: "fleet", requests: 3, limited: 1 }),
      bucket({ ...bunny, purpose: "fleet", requests: 3, errors: 2 }),
      bucket({ ...agentRest, at: 60_000, purpose: "jobs", requests: 2 }),
    ],
    errorCauses: [
      { ...bunny, purpose: "fleet", cause: "HTTP 503", lastAt: 30_000 },
      { ...bunny, purpose: "fleet", cause: "No response", lastAt: 20_000 },
    ],
  });
  shows(html, "80% used", "20 of 100 remaining", "Resets at ", "20%");
  shows(html, 'data-slot="stat-card"', "42 points");
  shows(html, "No rate-limit headers reported", "8 requests");
  shows(html, "Fleet observation", "Jobs");
  shows(html, "6 requests · 1 rate-limited · 2 errors", "75%", "25%");
  shows(html, "Requests per minute", "HTTP 503, No response");
  shows(html, 'data-slot="status-badge" data-tone="critical"');
});

test("API usage labels log reads separately from fleet observations", () => {
  const html = render(1_000, {
    buckets: [bucket({ ...bunny, purpose: "logs", requests: 1 })],
  });
  expect(html).toContain("Runner logs");
  expect(html).not.toContain("Fleet observation");
});

test("API usage keeps known maxima without inventing percentages or current quota pressure", () => {
  const html = render(310_000, {
    quotas: [
      quota({ ...bunny, scope: "account", limit: 257, observedAt: 310_000 }),
      quota({
        ...agentRest,
        scope: "organization",
        limit: 100,
        remaining: 0,
        resetAt: 300_000,
        observedAt: 1_000,
      }),
    ],
  });
  expect(html).toContain("Maximum 257");
  expect(html.match(/<meter/g)).toHaveLength(1);
  expect(html).toContain("last remaining");
  expect(html).not.toContain('data-tone="critical"');
  expect(html.replace(/<[^>]+>/g, " ")).not.toContain("observed");
});

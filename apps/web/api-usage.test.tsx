import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { safeAlertLink } from "./activity-model.ts";
import { parseDashboardRoute } from "./dashboard-navigation.ts";
import { ApiReport } from "./api-usage.tsx";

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
  const html = renderToStaticMarkup(
    <ApiReport
      data={{
        from: 0,
        to: 119_000,
        width: 60_000,
        quotas: [
          {
            provider: "Buildkite",
            api: "GraphQL",
            scope: "organization",
            observedAt: 1_000,
            limit: 100,
            remaining: 20,
            resetAt: 301_000,
            complexity: null,
          },
          {
            provider: "Buildkite",
            api: "GraphQL",
            scope: "query",
            observedAt: 1_000,
            limit: null,
            remaining: null,
            resetAt: null,
            complexity: 42,
          },
        ],
        buckets: [
          {
            at: 0,
            provider: "Buildkite",
            api: "GraphQL",
            purpose: "fleet",
            requests: 3,
            limited: 1,
            errors: 0,
          },
          {
            at: 0,
            provider: "Bunny",
            api: "REST",
            purpose: "fleet",
            requests: 3,
            limited: 0,
            errors: 2,
          },
          {
            at: 60_000,
            provider: "Buildkite",
            api: "REST",
            purpose: "jobs",
            requests: 2,
            limited: 0,
            errors: 0,
          },
        ],
        errorCauses: [
          {
            provider: "Bunny",
            api: "REST",
            purpose: "fleet",
            cause: "HTTP 503",
            lastAt: 30_000,
          },
          {
            provider: "Bunny",
            api: "REST",
            purpose: "fleet",
            cause: "No response",
            lastAt: 20_000,
          },
        ],
      }}
    />,
  );
  for (const text of [
    "80% used",
    "20 of 100 remaining",
    "Resets at ",
    "20%",
    'data-slot="stat-card"',
    "42 points",
    "No rate-limit headers reported",
    "8 requests",
    "Fleet observation",
    "Jobs",
    "6 requests · 1 rate-limited · 2 errors",
    "75%",
    "25%",
    "Requests per minute",
    "HTTP 503, No response",
    'data-slot="status-badge" data-tone="critical"',
  ]) {
    expect(html).toContain(text);
  }
});

test("API usage labels log reads separately from fleet observations", () => {
  const html = renderToStaticMarkup(
    <ApiReport
      data={{
        from: 0,
        to: 1_000,
        width: 60_000,
        quotas: [],
        buckets: [
          {
            at: 0,
            provider: "Bunny",
            api: "REST",
            purpose: "logs",
            requests: 1,
            limited: 0,
            errors: 0,
          },
        ],
        errorCauses: [],
      }}
    />,
  );
  expect(html).toContain("Runner logs");
  expect(html).not.toContain("Fleet observation");
});

test("API usage keeps known maxima without inventing percentages or current quota pressure", () => {
  const html = renderToStaticMarkup(
    <ApiReport
      data={{
        from: 0,
        to: 310000,
        width: 60000,
        buckets: [],
        errorCauses: [],
        quotas: [
          {
            provider: "Bunny",
            api: "REST",
            scope: "account",
            limit: 257,
            remaining: null,
            resetAt: null,
            observedAt: 310000,
            complexity: null,
          },
          {
            provider: "Buildkite",
            api: "REST",
            scope: "organization",
            limit: 100,
            remaining: 0,
            resetAt: 300000,
            observedAt: 1000,
            complexity: null,
          },
        ],
      }}
    />,
  );
  expect(html).toContain("Maximum 257");
  expect(html.match(/<meter/g)).toHaveLength(1);
  expect(html).toContain("last remaining");
  expect(html).not.toContain('data-tone="critical"');
  expect(html.replace(/<[^>]+>/g, " ")).not.toContain("observed");
});

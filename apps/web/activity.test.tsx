import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { clearToasts, getToastSnapshot } from "./ui/toast.tsx";
import { AlertsPanel, sendAlertMutation } from "./activity.tsx";
import {
  activityToCsv,
  activityToJson,
  safeAlertLink,
  type AlertSession,
  type AlertsPayload,
} from "./activity-model.ts";
import { collectFleetAttentionItems } from "./dashboard-pages.tsx";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  clearToasts();
});

const basePayload: AlertsPayload = {
  alerts: [
    {
      key: "container-restarts:pool-a:pod-1",
      kind: "container-restarts",
      severity: "warning",
      status: "open",
      message: "ci-01's container has restarted 4 times.",
      count: 3,
      firstSeenAt: 1_800_000_000_000,
      lastSeenAt: 1_800_000_120_000,
      acknowledgedBy: null,
      acknowledgedAt: null,
      resolvedAt: null,
      poolId: "pool-a",
      poolName: "Linux AMD64",
      runnerId: "runner-1",
      runnerName: "ci-01",
      podId: "pod-1",
      link: "#/pools/pool-a",
    },
    {
      key: "heartbeat-late",
      kind: "heartbeat-late",
      severity: "critical",
      status: "open",
      message: "The control loop last ran 5 minutes ago.",
      count: 1,
      firstSeenAt: 1_800_000_060_000,
      lastSeenAt: 1_800_000_060_000,
      acknowledgedBy: null,
      acknowledgedAt: null,
      resolvedAt: null,
      link: "#/activity",
    },
    {
      key: "scaling-paused:pool-off",
      kind: "scaling-paused",
      severity: "info",
      status: "open",
      message:
        "Automatic scaling for Stopped Pool is paused because no scaling policy is saved.",
      count: 1,
      firstSeenAt: 1_800_000_000_000,
      lastSeenAt: 1_800_000_000_000,
      acknowledgedBy: null,
      acknowledgedAt: null,
      resolvedAt: null,
      poolId: "pool-off",
      poolName: "Stopped Pool",
      link: "#/pools/pool-off",
    },
    {
      key: "budget-warning:fleet",
      kind: "budget-warning",
      severity: "warning",
      status: "acknowledged",
      message: "The fleet budget has passed its warning level.",
      count: 1,
      firstSeenAt: 1_800_000_000_000,
      lastSeenAt: 1_800_000_000_000,
      acknowledgedBy: "alice",
      acknowledgedAt: 1_800_000_090_000,
      resolvedAt: null,
      link: "#/usage/budgets",
    },
  ],
  resolved: [
    {
      key: "provider-stale:pool-b",
      kind: "provider-stale",
      severity: "warning",
      status: "resolved",
      message: "Pool ARM64's observations are out of date.",
      count: 2,
      firstSeenAt: 1_799_999_000_000,
      lastSeenAt: 1_799_999_500_000,
      acknowledgedBy: null,
      acknowledgedAt: null,
      resolvedAt: 1_800_000_030_000,
      poolId: "pool-b",
      poolName: "ARM64",
      link: "#/pools/pool-b",
    },
  ],
  openCount: 2,
  criticalOpenCount: 1,
  counts: { open: 2, acknowledged: 1, resolved: 1, info: 1 },
};

const fleetAdmin: AlertSession = {
  role: "admin",
  pools: "*",
  csrfToken: "csrf-123",
  capabilities: { pool: ["manage-alerts"], installation: ["manage-alerts"] },
};

const poolAdmin: AlertSession = {
  role: "admin",
  pools: ["pool-a"],
  csrfToken: "csrf-456",
  capabilities: { pool: ["manage-alerts"], installation: [] },
};

const viewer: AlertSession = {
  role: "read-only",
  pools: "*",
  csrfToken: "csrf-789",
  capabilities: { pool: ["view-status"], installation: [] },
};

test("pool alerts open the existing pool named new, never the creation form", () => {
  const alert = {
    kind: "container-restarts",
    severity: "warning" as const,
    message: "Runner restarted.",
    poolId: "new",
  };
  for (const entry of [alert, { ...alert, link: "#/pools/new" }]) {
    expect(safeAlertLink(entry)?.href).toBe("#/pools/%6Eew");
    expect(collectFleetAttentionItems(null, { alerts: [entry] })[0]?.href).toBe(
      "#/pools/%6Eew",
    );
  }
});

test("heartbeat links name the Alerts destination", () => {
  const heartbeat = {
    kind: "heartbeat-late",
    severity: "critical" as const,
    message: "Control loop delayed.",
  };
  for (const alert of [heartbeat, { ...heartbeat, link: "#/activity" }]) {
    expect(safeAlertLink(alert)).toEqual({
      href: "#/activity",
      label: "View alerts →",
    });
  }
});

test("repeated alerts label the first observation without inventing a second time", () => {
  const alert = { kind: "test", message: "Example", severity: "info" as const };
  function render(times: { firstSeenAt?: number; lastSeenAt?: number }) {
    return renderToStaticMarkup(
      <AlertsPanel
        data={{ alerts: [{ ...alert, count: 2, ...times }] }}
        session={viewer}
        onUpdated={() => {}}
      />,
    );
  }
  for (const times of [
    { firstSeenAt: 0 },
    { firstSeenAt: 0, lastSeenAt: 0 },
    { firstSeenAt: 0, lastSeenAt: Number.NaN },
  ]) {
    const html = render(times);
    expect(html).toContain("First seen");
    expect(html).not.toContain("Last seen");
    expect(html.match(/<time /g)).toHaveLength(1);
    expect(html).toContain("1970-01-01T00:00:00.000Z");
  }
  const lastOnly = render({ lastSeenAt: 0 });
  expect(lastOnly).not.toContain("First seen");
  expect(lastOnly).toContain("Last seen");
  expect(render({})).toContain("Alert time not reported");
});

test("AlertsPanel renders status filter counts, occurrence badges, pool/runner pills, links, and admin actions", () => {
  const html = renderToStaticMarkup(
    <AlertsPanel
      data={basePayload}
      session={fleetAdmin}
      onUpdated={() => {}}
    />,
  );
  expect(html).toContain("Open 2 · 1 info");
  expect(html).toContain("Acknowledged 1");
  expect(html).toContain("Resolved 1");
  expect(html).toContain('data-tone="attention"');
  expect(html).toContain('data-tone="critical"');
  expect(html).toContain('data-tone="neutral"');
  expect(html).toContain("×3");
  expect(html).toContain("First seen");
  expect(html).toContain("Last seen");
  expect(html).toContain("Linux AMD64");
  expect(html).toContain("ci-01");
  expect(html).toContain('href="#/pools/pool-a"');
  expect(html).toContain("View ci-01 in pool →");
  expect(html).toContain("Info");
  expect(html).toContain("Stopped Pool");
  expect(html).toContain("Acknowledge all");
  expect(html).toContain("Dismiss all");
  expect(html).toContain(
    "Acknowledge alert: ci-01&#x27;s container has restarted 4 times.",
  );
  expect(html).toContain(
    "Dismiss alert: The control loop last ran 5 minutes ago.",
  );
  // Info alert offers Dismiss, not Acknowledge.
  expect(html).not.toContain(
    "Acknowledge alert: Automatic scaling for Stopped Pool",
  );
  expect(html).toContain("Dismiss alert: Automatic scaling for Stopped Pool");
});

test("AlertsPanel hides mutation buttons for read-only viewers and scopes them for pool admins", () => {
  const viewerHtml = renderToStaticMarkup(
    <AlertsPanel data={basePayload} session={viewer} onUpdated={() => {}} />,
  );
  expect(viewerHtml).not.toContain("Acknowledge all");
  expect(viewerHtml).not.toContain("Dismiss all");
  expect(viewerHtml).not.toContain("alert-actions");
  expect(viewerHtml).toContain("View ci-01 in pool →");

  const poolAdminHtml = renderToStaticMarkup(
    <AlertsPanel data={basePayload} session={poolAdmin} onUpdated={() => {}} />,
  );
  expect(poolAdminHtml).toContain(
    "Acknowledge alert: ci-01&#x27;s container has restarted 4 times.",
  );
  expect(poolAdminHtml).not.toContain(
    "Acknowledge alert: The control loop last ran 5 minutes ago.",
  );
  expect(poolAdminHtml).not.toContain(
    "Dismiss alert: Automatic scaling for Stopped Pool",
  );
});

test("AlertsPanel renders Acknowledged and Resolved views with actor, timestamps, and contextual links", () => {
  const ackHtml = renderToStaticMarkup(
    <AlertsPanel
      data={basePayload}
      session={fleetAdmin}
      onUpdated={() => {}}
      initialFilter="acknowledged"
    />,
  );
  expect(ackHtml).toContain("The fleet budget has passed its warning level.");
  expect(ackHtml).toContain("Acknowledged by alice");
  expect(ackHtml).toContain('href="#/usage/budgets"');
  expect(ackHtml).toContain("View budgets →");
  expect(ackHtml).toContain('data-tone="muted"');
  expect(ackHtml).toContain("Dismiss all");
  expect(ackHtml).not.toContain("Acknowledge all");

  const resolvedHtml = renderToStaticMarkup(
    <AlertsPanel
      data={basePayload}
      session={fleetAdmin}
      onUpdated={() => {}}
      initialFilter="resolved"
    />,
  );
  expect(resolvedHtml).toContain(
    "Pool ARM64&#x27;s observations are out of date.",
  );
  expect(resolvedHtml).toContain('data-tone="muted"');
  expect(resolvedHtml).toContain("Resolved");
  expect(resolvedHtml).toContain("×2");
  expect(resolvedHtml).toContain('href="#/pools/pool-b"');
  expect(resolvedHtml).not.toContain("alert-actions");
});

test("sendAlertMutation sends CSRF-protected POST requests for single and bulk actions and surfaces failures", async () => {
  const requests: Array<{
    url: string;
    method: string;
    csrf: string | null;
    body: unknown;
  }> = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const headers = new Headers(init?.headers);
    requests.push({
      url,
      method: init?.method ?? "GET",
      csrf: headers.get("X-CSRF-Token"),
      body: JSON.parse(String(init?.body)),
    });
    if (url === "/v1/alerts/dismiss")
      return Response.json({ error: "forbidden" }, { status: 403 });
    return Response.json({ ...basePayload, openCount: 0 });
  }) as unknown as typeof fetch;

  const ok = await sendAlertMutation("acknowledge", fleetAdmin, [
    "container-restarts:pool-a:pod-1",
    "heartbeat-late",
  ]);
  expect(ok).toEqual({ ok: true, data: { ...basePayload, openCount: 0 } });
  expect(requests[0]).toEqual({
    url: "/v1/alerts/acknowledge",
    method: "POST",
    csrf: "csrf-123",
    body: { keys: ["container-restarts:pool-a:pod-1", "heartbeat-late"] },
  });

  expect(getToastSnapshot()).toHaveLength(0);
  const denied = await sendAlertMutation("dismiss", viewer, ["heartbeat-late"]);
  expect(getToastSnapshot()).toMatchObject([
    { tone: "critical", description: "Your role doesn't allow this change." },
  ]);
  expect(denied).toEqual({
    ok: false,
    message: "Your role doesn't allow this change.",
  });
});

test("AlertsPanel renders collapsed technical details disclosure when technicalDetail is provided", () => {
  const html = renderToStaticMarkup(
    <AlertsPanel
      data={{
        alerts: [
          {
            key: "inventory-startup-failed",
            kind: "inventory-startup-failed",
            severity: "warning",
            status: "open",
            message:
              "MagicKites couldn't list your Bunny apps: Bunny rejected the API key. Check that its Bunny key has Read access for all apps.",
            technicalDetail: "forbidden · HTTP 403 · scopedApiKey.forbidden",
            link: "#/settings",
          },
        ],
        openCount: 1,
        criticalOpenCount: 0,
        counts: { open: 1, acknowledged: 0, resolved: 0, info: 0 },
      }}
      session={fleetAdmin}
      onUpdated={() => {}}
    />,
  );
  expect(html).toContain('data-slot="technical-details-trigger"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain("Technical details");
  expect(html).toContain("forbidden · HTTP 403 · scopedApiKey.forbidden");
});

test("Alerts and exports distinguish a timestamp of zero from a missing time", () => {
  const alert = { kind: "test", message: "Example", severity: "info" as const };
  const html = renderToStaticMarkup(
    <AlertsPanel
      data={{ alerts: [{ ...alert, lastSeenAt: 0 }, alert] }}
      session={viewer}
      onUpdated={() => {}}
    />,
  );
  expect(html.match(/<time /g)).toHaveLength(1);
  expect(html).toContain("1970-01-01T00:00:00.000Z");
  expect(html).toContain("Alert time not reported");
  const event = {
    at: Number.NaN,
    actor: "system:manager",
    kind: "settings" as const,
    poolId: null,
    action: "schedule",
  };
  expect(activityToCsv([event]).split("\n")[1]).toStartWith(",");
  expect(JSON.parse(activityToJson([event]))[0].timestamp).toBeNull();
});

test("Alerts renders a single empty state with no write controls", () => {
  const html = renderToStaticMarkup(
    <AlertsPanel
      session={fleetAdmin}
      data={{ alerts: [] }}
      onUpdated={() => {}}
    />,
  );
  expect(html).toContain(">No open alerts<");
  expect(html).not.toContain("Dismiss");
  expect(html).not.toContain("Acknowledge all");
});

test("Settings alerts offer only destinations available to this viewer", () => {
  const alerts = [
    "github-reconcile-stale",
    "quota-hold",
    "inventory-startup-failed",
    "bunny-statistics-permission-missing",
    "buildkite-jobs-unavailable",
  ].map((kind) => ({
    kind,
    message: kind,
    severity: "warning" as const,
    link:
      kind === "buildkite-jobs-unavailable"
        ? "#/settings/api-usage"
        : "#/settings",
  }));
  const admin = {
    ...fleetAdmin,
    githubUserId: 100,
    capabilities: {
      pool: ["view-status"],
      installation: ["set-application-quota"],
    },
  };
  const scoped = {
    ...admin,
    pools: ["pool-a"],
    capabilities: { pool: ["view-status", "view-policy"], installation: [] },
  };
  const policy = {
    ...viewer,
    capabilities: { pool: ["view-status"], installation: ["view-policy"] },
  };
  const check = (session: AlertSession | null, pages: (string | null)[]) => {
    const expected = pages.map((page) => (page ? "#/settings/" + page : null));
    expect(
      alerts.map((alert) => safeAlertLink(alert, session)?.href ?? null),
    ).toEqual(expected);
    const items = collectFleetAttentionItems(
      null,
      { alerts },
      undefined,
      session,
    );
    expect(items.map((item) => item.href)).toEqual(
      expected.map((href) => href ?? "#/activity"),
    );
    const html = renderToStaticMarkup(
      <AlertsPanel data={{ alerts }} session={session} onUpdated={() => {}} />,
    );
    for (const alert of alerts) expect(html).toContain(alert.message);
    expect(
      [...html.matchAll(/href="(#\/settings[^"]*)"/g)].map((m) => m[1]),
    ).toEqual(expected.filter((href) => href !== null));
  };
  check(admin, ["github", "limits", "bunny", "bunny", "api-usage"]);
  check(scoped, [null, "limits", null, null, "buildkite"]);
  check(policy, [null, "limits", "bunny", "bunny", "buildkite"]);
  check({ ...viewer, scopes: { "view-status": "*" } }, [
    null,
    null,
    null,
    null,
    "buildkite",
  ]);
  check(null, [null, null, null, null, null]);
});

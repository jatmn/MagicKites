import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { clearToasts, getToastSnapshot } from "./ui/toast.tsx";
import { isValidElement, type ReactElement } from "react";
import {
  describePolicyIssues,
  type PoolPolicyIssue,
} from "../../packages/control/activity/policy.ts";
import { AlertsPanel } from "./activity.tsx";
import {
  AlertRowActions,
  sendAlertMutation,
  storeAlerts,
} from "./alert-actions.tsx";
import {
  activityToCsv,
  activityToJson,
  safeAlertLink,
  type AlertSession,
  type AlertsPayload,
  type AlertView,
} from "./activity-model.ts";
import {
  collectFleetAttentionItems,
  FleetAttention,
} from "./dashboard-pages.tsx";
import type { FleetResponse, Pool } from "./fleet-model.ts";
import { queries } from "./queries.ts";
import { setDeletedPools } from "./deleted-pools.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  clearToasts();
  setDeletedPools([]);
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
  // A runner problem opens that runner's details.
  expect(html).toContain('href="#/runners/runner-1?pod=pod-1"');
  expect(html).toContain("View ci-01 →");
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
  // Bulk actions keep their text; each row has icon-only ✓ and ✕ with a tooltip and a full accessible name.
  const rowButtons = [
    ...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g),
  ].filter(([, attrs = ""]) =>
    /aria-label="(Acknowledge|Dismiss) alert: /.test(attrs),
  );
  expect(rowButtons).toHaveLength(5);
  for (const [, attrs, inner = ""] of rowButtons) {
    expect(attrs).toContain("data-icon-button");
    expect(attrs).toMatch(/title="(Acknowledge|Dismiss)"/);
    expect(inner.replace(/<[^>]*>/g, "")).toBe("");
  }
});

test("AlertsPanel names a deleted pool and its runner as labels with a tip, not dead links", () => {
  setDeletedPools(["pool-a"]);
  const html = renderToStaticMarkup(
    <AlertsPanel
      data={basePayload}
      session={fleetAdmin}
      onUpdated={() => {}}
    />,
  );
  expect(html).not.toContain('href="#/pools/pool-a"');
  expect(html).not.toContain('href="#/runners/runner-1');
  expect(html).not.toContain("View ci-01 →");
  expect(html).toMatch(
    /data-hint="Pool deleted"[^>]*><span[^>]*data-deleted="pool"[^>]*>Linux AMD64<\/span>/,
  );
  expect(html).toMatch(
    /data-hint="Runner deleted"[^>]*><span[^>]*data-deleted="runner"[^>]*>ci-01<\/span>/,
  );
  // Live pools keep their links.
  expect(html).toContain('href="#/pools/pool-off');
  expect(html).toContain("Stopped Pool</a>");
});

test("AlertsPanel hides mutation buttons for read-only viewers and scopes them for pool admins", () => {
  const viewerHtml = renderToStaticMarkup(
    <AlertsPanel data={basePayload} session={viewer} onUpdated={() => {}} />,
  );
  expect(viewerHtml).not.toContain("Acknowledge all");
  expect(viewerHtml).not.toContain("Dismiss all");
  expect(viewerHtml).not.toContain("alert-actions");
  expect(viewerHtml).toContain("View ci-01 →");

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
  expect(ackHtml).toContain('href="#/costs/budgets"');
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

const fixer: AlertSession = {
  role: "manager",
  pools: "*",
  csrfToken: "csrf-fix",
  capabilities: {
    pool: [
      "view-status",
      "view-policy",
      "set-runner-resources",
      "manage-alerts",
    ],
    installation: ["view-policy"],
  },
};

function poolAlert(kind: string, extra: Partial<AlertView> = {}): AlertView {
  return {
    key: `${kind}:pool-a`,
    kind,
    severity: "warning",
    status: "open",
    message: `${kind} on Linux AMD64.`,
    poolId: "pool-a",
    poolName: "Linux AMD64",
    link: "#/pools/pool-a",
    ...extra,
  };
}

const policyAlert = (...issues: PoolPolicyIssue[]) =>
  poolAlert("scaling-paused", {
    message: describePolicyIssues(issues, "Linux AMD64"),
  });

test("each alert type opens the exact page where it is inspected or fixed, within the viewer's access", () => {
  const cases: Array<[AlertView, string, string]> = [
    [
      policyAlert("missing-scaling-policy", "missing-pool-ceiling"),
      "#/pools/pool-a/settings/scaling",
      "#/pools/pool-a",
    ],
    [
      policyAlert("invalid-scaling-policy"),
      "#/pools/pool-a/settings/scaling",
      "#/pools/pool-a",
    ],
    [
      policyAlert("missing-pool-ceiling", "missing-fleet-ceiling"),
      "#/pools/pool-a/settings/capacity",
      "#/pools/pool-a",
    ],
    [
      policyAlert("missing-fleet-ceiling"),
      "#/settings/limits",
      "#/pools/pool-a",
    ],
    [
      poolAlert("pod-limits-exceeded"),
      "#/pools/pool-a/runner-setup",
      "#/pools/pool-a",
    ],
    [
      poolAlert("container-restarts", {
        runnerId: "runner-1",
        runnerName: "ci-01",
        podId: "pod-1",
      }),
      "#/runners/runner-1?pod=pod-1",
      "#/runners/runner-1?pod=pod-1",
    ],
    [
      poolAlert("registration-timeout", { runnerId: "runner-2" }),
      "#/runners/runner-2",
      "#/runners/runner-2",
    ],
    [
      poolAlert("agents-unknown"),
      "#/settings/buildkite",
      "#/settings/buildkite",
    ],
    [
      poolAlert("queue-wait-high", { link: "#/jobs?pool=pool-a" }),
      "#/jobs?pool=pool-a",
      "#/jobs?pool=pool-a",
    ],
    [
      {
        kind: "quota-hold",
        severity: "critical",
        message: "Quota.",
        link: "#/settings",
      },
      "#/settings/limits",
      "#/activity",
    ],
    [
      {
        kind: "inventory-startup-failed",
        severity: "warning",
        message: "Bunny key.",
        link: "#/settings",
      },
      "#/settings/bunny",
      "#/activity",
    ],
  ];
  for (const [alert, fix, viewing] of cases) {
    expect(safeAlertLink(alert, fixer)?.href).toBe(fix);
    // Viewers without access to the fix page get the pool, or Alerts, never a refusal.
    expect(
      collectFleetAttentionItems(
        null,
        { alerts: [alert] },
        undefined,
        viewer,
      )[0]?.href,
    ).toBe(viewing);
  }
  expect(
    safeAlertLink(policyAlert("missing-scaling-policy"), fixer)?.label,
  ).toBe("Open scaling settings →");
  expect(
    safeAlertLink(
      poolAlert("pod-failing", { runnerId: "runner-1", runnerName: "ci-01" }),
      fixer,
    )?.label,
  ).toBe("View ci-01 →");
});

const basePool: Pool = {
  id: "pool-a",
  revision: 1,
  name: "Linux AMD64",
  queue: "ci-linux",
  region: "DE",
  podCeiling: { cpuMillis: 2_000, memoryBytes: 2 * 1024 ** 3 },
  desired: 1,
  inFlight: 1,
  observed: 1,
  status: "observed",
  lastObservedAt: 1_800_000_000_000,
  agentsReadable: true,
  queueAgents: [],
  runners: [],
};

function fleetOf(pools: Pool[]): FleetResponse {
  return {
    access: { githubUserId: 1, pools: "*" },
    totals: {
      desiredRunners: 1,
      inFlightRunners: 1,
      observedRunners: 1,
      observedPools: pools.length,
      totalPools: pools.length,
      readyPods: 1,
      connectedAgents: 1,
      busyAgents: 0,
      idleAgents: 1,
      pausedAgents: 0,
      startingRunners: 0,
      drainingRunners: 0,
      unregisteredPods: 0,
      totalRestarts: 0,
      cpuCores: 1,
      cpuLimitCores: 2,
      cpuUtilizationRatio: 0.5,
      ramBytes: 1024 ** 3,
      ramLimitBytes: 2 * 1024 ** 3,
      ramUtilizationRatio: 0.5,
      egressBytesPerSecond: 0,
    },
    pools,
  };
}

const poolC = { ...basePool, id: "pool-c", name: "Capped" };
const cappedPool = { ...poolC, capped: { requested: 4, maximum: 2 } };

const problemFleet = fleetOf([
  {
    ...basePool,
    control: { policyNotice: { at: 1, issues: ["missing-scaling-policy"] } },
  },
  {
    ...basePool,
    id: "pool-b",
    name: "Fleet capped",
    control: { policyNotice: { at: 1, issues: ["missing-fleet-ceiling"] } },
  },
  cappedPool,
  {
    ...basePool,
    id: "pool-d",
    name: "Too big",
    podLimitsExceeded: ["CPU above 2 cores"],
  },
  {
    ...basePool,
    id: "pool-e",
    name: "Bunny key",
    providerAuthErrors: [{ provider: "bunny", status: 401 }],
  },
  { ...basePool, id: "pool-f", name: "No agents", agentsReadable: false },
]);

const fixHrefs = (session: AlertSession | null) =>
  Object.fromEntries(
    collectFleetAttentionItems(problemFleet, undefined, undefined, session).map(
      (item) => [item.id, item.href],
    ),
  );

test("Fleet Needs attention items open the page that fixes each pool problem", () => {
  expect(fixHrefs(fixer)).toMatchObject({
    "pool-policy:pool-a": "#/pools/pool-a/settings/scaling",
    "pool-policy:pool-b": "#/settings/limits",
    "pool-capped:pool-c": "#/pools/pool-c/settings/capacity",
    "pool-limits:pool-d": "#/pools/pool-d/runner-setup",
    "pool-bunny:pool-e": "#/settings/bunny",
    "pool-buildkite:pool-f": "#/settings/buildkite",
  });
  // Without access to a fix page, the item still opens the pool.
  expect(fixHrefs(null)).toMatchObject({
    "pool-policy:pool-a": "#/pools/pool-a",
    "pool-capped:pool-c": "#/pools/pool-c",
    "pool-limits:pool-d": "#/pools/pool-d",
    "pool-bunny:pool-e": "#/pools/pool-e",
  });
});

test("unreadable agents merge with their alert, keeping Bunny access separate", () => {
  const fleet = fleetOf([
    {
      ...basePool,
      agentsReadable: false,
      providerAuthErrors: [
        { provider: "bunny", status: 401 },
        { provider: "buildkite", status: 403 },
      ],
    },
  ]);
  const alert = poolAlert("agents-unknown");
  const items = collectFleetAttentionItems(
    fleet,
    { alerts: [alert] },
    undefined,
    fixer,
  );
  expect(items.map((item) => [item.label, item.href, item.alert?.key])).toEqual(
    [
      ["Linux AMD64: Bunny API token rejected", "#/settings/bunny", undefined],
      [
        "Linux AMD64: Buildkite API permission denied",
        "#/settings/buildkite",
        alert.key,
      ],
    ],
  );
});

function findButtons(
  node: unknown,
  found: ReactElement[] = [],
): ReactElement[] {
  if (Array.isArray(node)) for (const child of node) findButtons(child, found);
  else if (isValidElement(node)) {
    const props = node.props as { onClick?: unknown; children?: unknown };
    if (typeof props.onClick === "function") found.push(node);
    findButtons(props.children, found);
  }
  return found;
}

test("Fleet Needs attention acknowledges and dismisses alerts like Alerts, merged with the pool's own item", () => {
  const policy = policyAlert("missing-scaling-policy");
  const runnerKey = "container-restarts:pool-a:pod-1";
  const runner = poolAlert("container-restarts", {
    key: runnerKey,
    severity: "critical",
    runnerId: "runner-1",
    runnerName: "ci-01",
    podId: "pod-1",
    message: "ci-01 is restarting.",
  });
  const fleet = fleetOf(problemFleet.pools.slice(0, 1));
  const items = collectFleetAttentionItems(
    fleet,
    { alerts: [policy, runner] },
    undefined,
    fixer,
  );
  // The pool's policy item and its alert show once, carrying the alert for its actions.
  expect(items.map((item) => [item.id, item.alert?.key])).toEqual([
    ["alert:container-restarts:pool-a:pod-1", runner.key],
    ["pool-policy:pool-a", policy.key],
  ]);

  queries.setQueryData(["manager-panel", "/v1/alerts"], {
    alerts: [policy, runner],
  });
  try {
    const render = (session: AlertSession, data = fleet) =>
      renderToStaticMarkup(
        <FleetAttention data={data} canCreate={false} session={session} />,
      );
    const html = render(fixer);
    for (const name of [
      "ci-01 is restarting.",
      "Linux AMD64: scaling settings need review",
    ]) {
      expect(html).toContain(
        `aria-label="Acknowledge alert: ${name}" title="Acknowledge"`,
      );
      expect(html).toContain(
        `aria-label="Dismiss alert: ${name}" title="Dismiss"`,
      );
    }
    expect(html).not.toContain(">Acknowledge<");
    // The same permission check as Alerts: read-only viewers and other pools' admins get no actions.
    expect(render(viewer)).not.toContain("Acknowledge alert");
    expect(
      render({
        ...poolAdmin,
        pools: ["pool-b"],
        capabilities: { pool: ["manage-alerts"], installation: [] },
      }),
    ).not.toContain("Acknowledge alert");

    // ✓ and ✕ send the alert's key, and the manager's answer updates Fleet at once.
    const sent: Array<[string, readonly string[]]> = [];
    const buttons = findButtons(
      AlertRowActions({
        alert: runner,
        actionKey: runnerKey,
        busy: false,
        mutate: async (action, keys) => {
          sent.push([action, keys]);
        },
      }),
    );
    for (const button of buttons)
      (button.props as { onClick: () => void }).onClick();
    expect(sent).toEqual([
      ["acknowledge", [runnerKey]],
      ["dismiss", [runnerKey]],
    ]);
    storeAlerts({ alerts: [{ ...runner, status: "acknowledged" }, policy] });
    const mixed = render(fixer, fleetOf([...fleet.pools, cappedPool]));
    expect(mixed).toContain("Alerts (1)");
    const status = mixed.split("Pool status (1)")[1];
    expect(status).toContain('href="#/pools/pool-c/settings/capacity"');
    expect(status).toContain("Capped: limited to 2 of 4 runners");
    expect(status).not.toContain("<button");
    const after = render(fixer, fleetOf([...fleet.pools, poolC]));
    expect(after).not.toContain("Pool status");
    expect(after).not.toContain("limited to");
    expect(after).not.toContain("ci-01 is restarting.");
    expect(after).toContain("Linux AMD64: scaling settings need review");
  } finally {
    queries.removeQueries({ queryKey: ["manager-panel", "/v1/alerts"] });
  }
});

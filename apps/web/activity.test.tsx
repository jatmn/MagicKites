import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { clearToasts, getToastSnapshot } from "./ui/toast.tsx";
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
import { reactElements } from "./tests/find-react-element.ts";
import { hides, shows } from "./tests/markup.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  clearToasts();
  setDeletedPools([]);
});

const seenOnce = {
  status: "open",
  count: 1,
  firstSeenAt: 1_800_000_000_000,
  lastSeenAt: 1_800_000_000_000,
  acknowledgedBy: null,
  acknowledgedAt: null,
  resolvedAt: null,
} as const;
const basePayload: AlertsPayload = {
  alerts: [
    {
      ...seenOnce,
      key: "container-restarts:pool-a:pod-1",
      kind: "container-restarts",
      severity: "warning",
      message: "ci-01's container has restarted 4 times.",
      count: 3,
      lastSeenAt: 1_800_000_120_000,
      poolId: "pool-a",
      poolName: "Linux AMD64",
      runnerId: "runner-1",
      runnerName: "ci-01",
      podId: "pod-1",
      link: "#/pools/pool-a",
    },
    {
      ...seenOnce,
      key: "heartbeat-late",
      kind: "heartbeat-late",
      severity: "critical",
      message: "The control loop last ran 5 minutes ago.",
      firstSeenAt: 1_800_000_060_000,
      lastSeenAt: 1_800_000_060_000,
      link: "#/activity",
    },
    {
      ...seenOnce,
      key: "scaling-paused:pool-off",
      kind: "scaling-paused",
      severity: "info",
      message:
        "Automatic scaling for Stopped Pool is paused because no scaling policy is saved.",
      poolId: "pool-off",
      poolName: "Stopped Pool",
      link: "#/pools/pool-off",
    },
    {
      ...seenOnce,
      key: "budget-warning:fleet",
      kind: "budget-warning",
      severity: "warning",
      status: "acknowledged",
      message: "The fleet budget has passed its warning level.",
      acknowledgedBy: "alice",
      acknowledgedAt: 1_800_000_090_000,
      link: "#/usage/budgets",
    },
  ],
  resolved: [
    {
      ...seenOnce,
      key: "provider-stale:pool-b",
      kind: "provider-stale",
      severity: "warning",
      status: "resolved",
      message: "Pool ARM64's observations are out of date.",
      count: 2,
      firstSeenAt: 1_799_999_000_000,
      lastSeenAt: 1_799_999_500_000,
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

const renderAlerts = (
  data: AlertsPayload = basePayload,
  session: AlertSession | null = fleetAdmin,
  initialFilter?: "acknowledged" | "resolved",
) =>
  renderToStaticMarkup(
    <AlertsPanel
      data={data}
      session={session}
      onUpdated={() => {}}
      {...(initialFilter && { initialFilter })}
    />,
  );

const attentionItems = (
  alerts: AlertView[],
  session: AlertSession | null,
  fleet: FleetResponse | null = null,
) => collectFleetAttentionItems(fleet, { alerts }, undefined, session);

const anyAlert = {
  kind: "test",
  message: "Example",
  severity: "info" as const,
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

const renderRepeated = (times: { firstSeenAt?: number; lastSeenAt?: number }) =>
  renderAlerts({ alerts: [{ ...anyAlert, count: 2, ...times }] }, viewer);

test("repeated alerts label the first observation without inventing a second time", () => {
  for (const times of [
    { firstSeenAt: 0 },
    { firstSeenAt: 0, lastSeenAt: 0 },
    { firstSeenAt: 0, lastSeenAt: Number.NaN },
  ]) {
    const html = renderRepeated(times);
    expect(html).toContain("First seen");
    expect(html).not.toContain("Last seen");
    expect(html.match(/<time /g)).toHaveLength(1);
    expect(html).toContain("1970-01-01T00:00:00.000Z");
  }
  const lastOnly = renderRepeated({ lastSeenAt: 0 });
  expect(lastOnly).not.toContain("First seen");
  expect(lastOnly).toContain("Last seen");
  expect(renderRepeated({})).toContain("Alert time not reported");
});

test("AlertsPanel renders status filter counts, occurrence badges, pool/runner pills, links, and admin actions", () => {
  const html = renderAlerts();
  shows(html, "Open 2 · 1 info", "Acknowledged 1", "Resolved 1");
  shows(html, 'data-tone="attention"', 'data-tone="critical"');
  shows(html, 'data-tone="neutral"', "×3", "First seen", "Last seen");
  shows(html, "Linux AMD64", "ci-01", 'href="#/pools/pool-a"');
  // A runner problem opens that runner's details.
  shows(html, 'href="#/runners/runner-1?pod=pod-1"', "View ci-01 →", "Info");
  shows(html, "Stopped Pool", "Acknowledge all", "Dismiss all");
  expect(html).toContain(
    "Acknowledge alert: ci-01&#x27;s container has restarted 4 times.",
  );
  shows(html, "Dismiss alert: The control loop last ran 5 minutes ago.");
  // Info alert offers Dismiss, not Acknowledge.
  hides(html, "Acknowledge alert: Automatic scaling for Stopped Pool");
  shows(html, "Dismiss alert: Automatic scaling for Stopped Pool");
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
  const html = renderAlerts();
  hides(html, 'href="#/pools/pool-a"', 'href="#/runners/runner-1');
  hides(html, "View ci-01 →");
  expect(html).toMatch(
    /data-hint="Pool deleted"[^>]*><span[^>]*data-deleted="pool"[^>]*>Linux AMD64<\/span>/,
  );
  expect(html).toMatch(
    /data-hint="Runner deleted"[^>]*><span[^>]*data-deleted="runner"[^>]*>ci-01<\/span>/,
  );
  // Live pools keep their links.
  shows(html, 'href="#/pools/pool-off', "Stopped Pool</a>");
});

test("AlertsPanel hides mutation buttons for read-only viewers and scopes them for pool admins", () => {
  const viewerHtml = renderAlerts(basePayload, viewer);
  hides(viewerHtml, "Acknowledge all", "Dismiss all", "alert-actions");
  shows(viewerHtml, "View ci-01 →");

  const poolAdminHtml = renderAlerts(basePayload, poolAdmin);
  expect(poolAdminHtml).toContain(
    "Acknowledge alert: ci-01&#x27;s container has restarted 4 times.",
  );
  expect(poolAdminHtml).not.toContain(
    "Acknowledge alert: The control loop last ran 5 minutes ago.",
  );
  hides(poolAdminHtml, "Dismiss alert: Automatic scaling for Stopped Pool");
});

test("AlertsPanel renders Acknowledged and Resolved views with actor, timestamps, and contextual links", () => {
  const ackHtml = renderAlerts(basePayload, fleetAdmin, "acknowledged");
  shows(ackHtml, "The fleet budget has passed its warning level.");
  shows(ackHtml, "Acknowledged by alice", 'href="#/costs/budgets"');
  shows(ackHtml, "View budgets →", 'data-tone="muted"', "Dismiss all");
  hides(ackHtml, "Acknowledge all");

  const resolvedHtml = renderAlerts(basePayload, fleetAdmin, "resolved");
  shows(resolvedHtml, "Pool ARM64&#x27;s observations are out of date.");
  shows(resolvedHtml, 'data-tone="muted"', "Resolved", "×2");
  shows(resolvedHtml, 'href="#/pools/pool-b"');
  hides(resolvedHtml, "alert-actions");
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
    const url = String(input);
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
  const html = renderAlerts({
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
  });
  shows(html, 'data-slot="technical-details-trigger"', 'aria-expanded="false"');
  shows(html, "Technical details");
  shows(html, "forbidden · HTTP 403 · scopedApiKey.forbidden");
});

test("Alerts and exports distinguish a timestamp of zero from a missing time", () => {
  const html = renderAlerts(
    { alerts: [{ ...anyAlert, lastSeenAt: 0 }, anyAlert] },
    viewer,
  );
  expect(html.match(/<time /g)).toHaveLength(1);
  shows(html, "1970-01-01T00:00:00.000Z", "Alert time not reported");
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
  const html = renderAlerts({ alerts: [] });
  shows(html, ">No open alerts<");
  hides(html, "Dismiss", "Acknowledge all");
});

test("Settings alerts offer only destinations available to this viewer", () => {
  const alerts = [
    ["github-reconcile-stale", "#/settings"],
    ["quota-hold", "#/settings"],
    ["inventory-startup-failed", "#/settings"],
    ["bunny-statistics-permission-missing", "#/settings"],
    ["buildkite-jobs-unavailable", "#/settings/api-usage"],
  ].map(([kind = "", link = ""]) => ({
    kind,
    message: kind,
    severity: "warning" as const,
    link,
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
    expect(attentionItems(alerts, session).map((item) => item.href)).toEqual(
      expected.map((href) => href ?? "#/activity"),
    );
    const html = renderAlerts({ alerts }, session);
    shows(html, ...alerts.map((alert) => alert.message));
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
  const pool = "#/pools/pool-a";
  const scaling = `${pool}/settings/scaling`;
  const settingsAlert = {
    severity: "warning",
    message: "Bunny key.",
    link: "#/settings",
  } as const;
  const cases: Array<[AlertView, string, string]> = [
    [
      policyAlert("missing-scaling-policy", "missing-pool-ceiling"),
      scaling,
      pool,
    ],
    [policyAlert("invalid-scaling-policy"), scaling, pool],
    [
      policyAlert("missing-pool-ceiling", "missing-fleet-ceiling"),
      `${pool}/settings/capacity`,
      pool,
    ],
    [policyAlert("missing-fleet-ceiling"), "#/settings/limits", pool],
    [poolAlert("pod-limits-exceeded"), `${pool}/runner-setup`, pool],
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
        ...settingsAlert,
        kind: "quota-hold",
        severity: "critical",
        message: "Quota.",
      },
      "#/settings/limits",
      "#/activity",
    ],
    [
      { ...settingsAlert, kind: "inventory-startup-failed" },
      "#/settings/bunny",
      "#/activity",
    ],
  ];
  for (const [alert, fix, viewing] of cases) {
    expect(safeAlertLink(alert, fixer)?.href).toBe(fix);
    // Viewers without access to the fix page get the pool, or Alerts, never a refusal.
    expect(attentionItems([alert], viewer)[0]?.href).toBe(viewing);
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

const poolOf = (
  id: string,
  name: string,
  problem: Partial<Pool> = {},
): Pool => ({ ...basePool, id, name, ...problem });
const poolC = poolOf("pool-c", "Capped");
const cappedPool = { ...poolC, capped: { requested: 4, maximum: 2 } };

const problemFleet = fleetOf([
  poolOf("pool-a", "Linux AMD64", {
    control: { policyNotice: { at: 1, issues: ["missing-scaling-policy"] } },
  }),
  poolOf("pool-b", "Fleet capped", {
    control: { policyNotice: { at: 1, issues: ["missing-fleet-ceiling"] } },
  }),
  cappedPool,
  poolOf("pool-d", "Too big", { podLimitsExceeded: ["CPU above 2 cores"] }),
  poolOf("pool-e", "Bunny key", {
    providerAuthErrors: [{ provider: "bunny", status: 401 }],
  }),
  poolOf("pool-f", "No agents", { agentsReadable: false }),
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
  const items = attentionItems([alert], fixer, fleet);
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
  const items = attentionItems([policy, runner], fixer, fleet);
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
      shows(html, `aria-label="Dismiss alert: ${name}" title="Dismiss"`);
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
    const actions = AlertRowActions({
      alert: runner,
      actionKey: runnerKey,
      busy: false,
      mutate: async (action, keys) => {
        sent.push([action, keys]);
      },
    });
    for (const { props } of reactElements(actions))
      if (typeof props.onClick === "function") props.onClick();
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
    hides(after, "Pool status", "limited to", "ci-01 is restarting.");
    shows(after, "Linux AMD64: scaling settings need review");
  } finally {
    queries.removeQueries({ queryKey: ["manager-panel", "/v1/alerts"] });
  }
});

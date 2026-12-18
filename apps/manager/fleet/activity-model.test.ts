import { expect, test } from "bun:test";
import { formatOperationDuration } from "../../web/format.ts";
import {
  activityToCsv,
  activityToJson,
  alertFilterCounts,
  canManageAlert,
  countOpenAlerts,
  describeActivity,
  filterActivityEntries,
  filterAlertsByStatus,
  matchesActivityFilter,
  operationDurationMs,
  safeAlertLink,
  type ActivityView,
  type AlertsPayload,
} from "../../web/activity-model.ts";

test("describes operations with their progress and who started them, and settings and budget events", () => {
  const operation = (overrides: object) => ({
    at: 1,
    kind: "operation" as const,
    poolId: "pool-a",
    actor: "github:1234",
    action: "scale",
    operation: {
      id: "op",
      phase: "apply",
      reason: "manual",
      target: { runners: 2 },
      errorCode: null,
      finished: false,
      uncertain: false,
      lastOutcome: null,
      ...overrides,
    },
  });
  expect(describeActivity(operation({}))).toBe(
    "Scale pool to 2 on pool pool-a, in progress, started by GitHub user 1234.",
  );
  expect(
    describeActivity({
      ...operation({
        phase: "deferred",
        finished: true,
        errorCode: "budget-hold",
      }),
      actor: "system:control-loop",
    }),
  ).toBe(
    "Scale pool to 2 on pool pool-a, postponed: spending stop is active, started by automatic scaling.",
  );
  expect(
    describeActivity({
      ...operation({
        phase: "deferred",
        finished: true,
        errorCode: "pool-ceiling",
      }),
      actor: "system:control-loop",
    }),
  ).toBe(
    "Scale pool to 2 on pool pool-a, postponed: pool maximum runners reached, started by automatic scaling.",
  );
  expect(
    describeActivity({
      ...operation({
        phase: "deferred",
        finished: true,
        errorCode: "fleet-ceiling",
      }),
      actor: "system:control-loop",
    }),
  ).toBe(
    "Scale pool to 2 on pool pool-a, postponed: fleet maximum runners reached, started by automatic scaling.",
  );
  expect(
    describeActivity({
      ...operation({
        phase: "deferred",
        finished: true,
        errorCode: "application-quota",
      }),
      actor: "system:control-loop",
    }),
  ).toBe(
    "Scale pool to 2 on pool pool-a, postponed: Bunny app limit reached, started by automatic scaling.",
  );
  expect(
    describeActivity({
      ...operation({
        phase: "deferred",
        finished: true,
        errorCode: "fleet-stopped",
      }),
      actor: "system:control-loop",
    }),
  ).toBe(
    "Scale pool to 2 on pool pool-a, postponed: fleet is stopped, started by automatic scaling.",
  );
  expect(
    describeActivity({
      ...operation({
        phase: "deferred",
        finished: true,
        errorCode: "runners-not-ready",
      }),
      actor: "system:control-loop",
    }),
  ).toBe(
    "Scale pool to 2 on pool pool-a, postponed: existing runners aren't ready yet, started by automatic scaling.",
  );
  expect(
    describeActivity({
      ...operation({
        phase: "needs_attention",
        finished: true,
        errorCode: "unexpected-custom_code",
      }),
      actor: "system:control-loop",
    }),
  ).toBe(
    "Scale pool to 2 on pool pool-a, needs attention: unexpected custom code, started by automatic scaling.",
  );
  expect(
    describeActivity(
      operation({
        phase: "verify",
        lastOutcome: "registration-unknown-forbidden",
      }),
    ),
  ).toContain("in progress: Buildkite didn't respond");
  expect(
    describeActivity(
      operation({
        phase: "needs_attention",
        finished: true,
        errorCode: "registration-timeout",
      }),
    ),
  ).toContain(
    "needs attention: runner didn't connect to Buildkite within 15 minutes",
  );
  expect(
    describeActivity({
      ...operation({
        phase: "needs_attention",
        finished: true,
        uncertain: true,
      }),
    }),
  ).toContain("needs attention, still being confirmed");
  expect(
    describeActivity({
      at: 1,
      kind: "settings",
      poolId: "pool-a",
      actor: "github:7",
      action: "override",
    }),
  ).toBe("Start or stop changed on pool pool-a by GitHub user 7.");
  expect(
    describeActivity({
      at: 1,
      kind: "budget",
      poolId: null,
      actor: "system:control-loop",
      action: "hold-latched",
    }),
  ).toBe("Spending stopped for the fleet by automatic scaling.");
});

test("describes a capacity change", () => {
  expect(
    describeActivity({
      at: 1,
      kind: "capacity",
      poolId: null,
      actor: "github:7",
      action: "fleet-capacity",
    }),
  ).toBe("Runner limits or scaling changed for the fleet by GitHub user 7.");
});

test("matches control-loop entries under Needs attention and filters by search and pool", () => {
  const entries: ActivityView[] = [
    {
      at: 1_800_000_045_000,
      kind: "operation",
      poolId: "pool-a",
      actor: "github:1",
      action: "scale",
      operation: {
        id: "op-1",
        phase: "done",
        reason: "manual",
        target: { runners: 2 },
        errorCode: null,
        finished: true,
        uncertain: false,
        startedAt: 1_800_000_000_000,
        lastOutcome: "scaled",
      },
    },
    {
      at: 1_800_000_020_000,
      kind: "control-loop",
      poolId: "pool-a",
      actor: "system:manager",
      action: "runner-app-missing",
      detail: { runnerName: "ci-01" },
    },
    {
      at: 1_800_000_010_000,
      kind: "control-loop",
      poolId: "pool-b",
      actor: "system:control-loop",
      action: "scaling-paused",
      detail: ["missing-scaling-policy"],
    },
    {
      at: 1_800_000_005_000,
      kind: "budget",
      poolId: null,
      actor: "system:control-loop",
      action: "hold-latched",
    },
  ];

  expect(matchesActivityFilter(entries[1]!, "attention")).toBe(true);
  expect(matchesActivityFilter(entries[2]!, "attention")).toBe(true);
  expect(matchesActivityFilter(entries[3]!, "attention")).toBe(true);
  expect(matchesActivityFilter(entries[0]!, "attention")).toBe(false);

  expect(
    filterActivityEntries(entries, "attention", "", "pool-a").map(
      (e) => e.action,
    ),
  ).toEqual(["runner-app-missing"]);
  expect(
    filterActivityEntries(entries, "all", "ci-01", "").map((e) => e.action),
  ).toEqual(["runner-app-missing"]);
  expect(
    filterActivityEntries(entries, "all", "", "__fleet__").map((e) => e.action),
  ).toEqual(["hold-latched"]);

  expect(operationDurationMs(entries[0]!)).toBe(45_000);
  expect(formatOperationDuration(45_000)).toBe("45 s");
  expect(formatOperationDuration(250)).toBe("<1 s");
  expect(operationDurationMs(entries[1]!)).toBeNull();

  const csv = activityToCsv(entries.slice(0, 2));
  expect(csv).toContain("45.0");
  expect(csv).toContain("runner app missing");
  const json = JSON.parse(activityToJson(entries.slice(0, 1))) as Array<{
    durationMs: number;
    action: string;
  }>;
  expect(json[0]).toMatchObject({ durationMs: 45_000, action: "scale" });
});

test("alert lifecycle model counts only open non-info alerts, gates admin scope, and validates contextual links", () => {
  const payload: AlertsPayload = {
    alerts: [
      {
        key: "pod-failing:pool-a:pod-1",
        kind: "pod-failing",
        severity: "critical",
        status: "open",
        message: "Pod failed",
        poolId: "pool-a",
        runnerName: "ci-01",
        count: 3,
      },
      {
        key: "scaling-paused:pool-off",
        kind: "scaling-paused",
        severity: "info",
        status: "open",
        message: "Paused",
        poolId: "pool-off",
      },
      {
        key: "heartbeat-late",
        kind: "heartbeat-late",
        severity: "critical",
        status: "acknowledged",
        message: "Late",
        acknowledgedBy: "alice",
        acknowledgedAt: 1000,
      },
    ],
    resolved: [
      {
        key: "budget-warning:fleet",
        kind: "budget-warning",
        severity: "warning",
        status: "resolved",
        message: "Warn",
        resolvedAt: 2000,
      },
    ],
  };

  expect(countOpenAlerts(payload)).toEqual({ open: 1, critical: 1 });
  expect(alertFilterCounts(payload)).toEqual({
    open: 1,
    acknowledged: 1,
    resolved: 1,
    info: 1,
  });
  expect(filterAlertsByStatus(payload, "open").map((a) => a.key)).toEqual([
    "pod-failing:pool-a:pod-1",
    "scaling-paused:pool-off",
  ]);
  expect(
    filterAlertsByStatus(payload, "acknowledged").map((a) => a.key),
  ).toEqual(["heartbeat-late"]);
  expect(filterAlertsByStatus(payload, "resolved").map((a) => a.key)).toEqual([
    "budget-warning:fleet",
  ]);

  const viewer = {
    role: "read-only" as const,
    pools: "*" as const,
    csrfToken: "t",
    capabilities: { pool: ["view-status"], installation: [] },
  };
  const poolAdmin = {
    role: "admin" as const,
    pools: ["pool-a"],
    csrfToken: "t",
    capabilities: { pool: ["manage-alerts"], installation: [] },
  };
  const fleetAdmin = {
    role: "admin" as const,
    pools: "*" as const,
    csrfToken: "t",
    capabilities: { pool: ["manage-alerts"], installation: ["manage-alerts"] },
  };

  expect(canManageAlert(viewer, payload.alerts[0]!)).toBe(false);
  expect(canManageAlert(poolAdmin, payload.alerts[0]!)).toBe(true);
  expect(canManageAlert(poolAdmin, payload.alerts[1]!)).toBe(false);
  expect(canManageAlert(poolAdmin, payload.alerts[2]!)).toBe(false);
  expect(canManageAlert(fleetAdmin, payload.alerts[2]!)).toBe(true);

  expect(safeAlertLink(payload.alerts[0]!)).toEqual({
    href: "#/pools/pool-a",
    label: "View ci-01 in pool →",
  });
  expect(
    safeAlertLink({
      kind: "budget-hold",
      severity: "critical",
      message: "Exhausted",
    }),
  ).toEqual({ href: "#/costs/budgets", label: "View budgets →" });
  expect(
    safeAlertLink(
      {
        kind: "quota-hold",
        severity: "critical",
        message: "Quota",
        link: "javascript:alert(1)",
      },
      { ...viewer, capabilities: { pool: ["view-policy"], installation: [] } },
    ),
  ).toEqual({ href: "#/settings/limits", label: "Open settings →" });
});
